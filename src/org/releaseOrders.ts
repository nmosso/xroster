// Alta de órdenes de release (War Room, cpanel-roster y API M2M). Solo crea la work_order para Skipper: preflight, RiskGate HIGH, dictamen de
// Cerverus y aprobación humana siguen siendo obligatorios (REQ-2026-017).
import type { JsonObject } from '../db/store';
import { neutralize } from '../core/text';
import { isEmptyPlan, isHealthUrl } from '../tools/deployTools';
import { APPROVED_PROJECT_ID, APPROVED_TEMPLATES } from '../tools/semaphoreClient';
import type { ReleaseCatalog } from './releaseCatalog';
import { buildReleasePlan, type ReleasePlan, type ReleasePlanInput } from './releasePlanner';
import type { WorkOrderService } from './workOrderService';
import type { WorkOrder } from './workOrderStore';

export const MAX_ROLLBACK_PLAN = 2000;
const MAX_TITLE = 200;
const MAX_MESSAGE = 1000;
const MAX_URL = 500;

export interface ReleaseScope {
    projectId: number;
    allowedTemplates: readonly number[];
}

export const DEFAULT_RELEASE_SCOPE: ReleaseScope = { projectId: APPROVED_PROJECT_ID, allowedTemplates: Object.keys(APPROVED_TEMPLATES).map(Number) };

export type ReleaseField = 'template_id' | 'rollback_plan' | 'title' | 'smoke_test_url' | 'message';
type ReleaseInput = Partial<Record<ReleaseField, unknown>>;

export class InvalidReleaseError extends Error {
    constructor(readonly field: ReleaseField) {
        super(`release inválido: ${field}`);
        this.name = 'InvalidReleaseError';
    }
}

/** El plan incluye proyectos todavía sin template en Semaphore: la orden no se crea. */
export class MissingTemplatesError extends Error {
    constructor(readonly missing: ReleasePlan['missing_templates']) {
        super(`templates sin dar de alta en Semaphore: ${missing.map((m) => m.project_id).join(', ')}`);
        this.name = 'MissingTemplatesError';
    }
}

/** Templates habilitados: inventario aprobado ∩ configuración (el entorno acota, nunca amplía). */
export function releaseTemplates(scope: ReleaseScope): { id: number; name: string }[] {
    return scope.allowedTemplates.filter((id) => Object.hasOwn(APPROVED_TEMPLATES, id)).map((id) => ({ id, name: APPROVED_TEMPLATES[id]!.name }));
}

function text(input: ReleaseInput, field: ReleaseField, max: number): string {
    const v = input[field] ?? '';
    if (typeof v !== 'string' || v.trim().length > max) throw new InvalidReleaseError(field);
    return v.trim();
}

function rollbackPlan(input: ReleaseInput): string {
    const plan = text(input, 'rollback_plan', MAX_ROLLBACK_PLAN);
    if (isEmptyPlan(plan)) throw new InvalidReleaseError('rollback_plan');
    return plan;
}

/** Valida y crea la orden; no confía en el tipo de ningún campo recibido. */
export async function createReleaseOrder(
    workOrders: Pick<WorkOrderService, 'create'>, scope: ReleaseScope, by: { requestedBy: string; channel: 'whatsapp' | 'cpanel' }, input: ReleaseInput
): Promise<WorkOrder> {
    const template = releaseTemplates(scope).find((t) => t.id === input.template_id);
    if (!template) throw new InvalidReleaseError('template_id');
    const plan = rollbackPlan(input);
    const title = text(input, 'title', MAX_TITLE) || `Release [${template.id}] ${template.name}`;
    const message = text(input, 'message', MAX_MESSAGE);
    const url = text(input, 'smoke_test_url', MAX_URL);
    // Una URL no puede neutralizarse sin cambiar su destino: se rechaza.
    if (url && (!isHealthUrl(url) || neutralize(url) !== url)) throw new InvalidReleaseError('smoke_test_url');
    const payload: JsonObject = {
        kind: 'release', project_id: scope.projectId, template_id: template.id, rollback_plan: neutralize(plan),
        ...(url ? { smoke_test_url: url } : {}), ...(message ? { message: neutralize(message) } : {}),
        requested_by: by.requestedBy, channel: by.channel
    };
    // Jarvis es el enlace con Dirección (wo.create); el solicitante humano queda en el payload.
    return workOrders.create({ createdBy: 'jarvis', assignedTo: 'skipper', title: neutralize(title).slice(0, MAX_TITLE), payload });
}

/** Pipeline multi-etapa (REQ-2026-020): planifica contra el catálogo y crea la orden solo si todos los templates existen. */
export async function createPipelineOrder(
    workOrders: Pick<WorkOrderService, 'create'>, catalog: ReleaseCatalog, by: { requestedBy: string; channel: 'm2m' },
    input: ReleasePlanInput & Pick<ReleaseInput, 'rollback_plan' | 'title' | 'message'>
): Promise<{ order: WorkOrder; plan: ReleasePlan }> {
    const plan = buildReleasePlan(catalog, input);
    const rollback = rollbackPlan(input);
    const title = text(input, 'title', MAX_TITLE) || `Release ${plan.mode}: ${plan.targets.join(', ')}`;
    const message = text(input, 'message', MAX_MESSAGE);
    if (!plan.ready) throw new MissingTemplatesError(plan.missing_templates);
    const payload: JsonObject = {
        kind: 'release', project_id: catalog.projectId, mode: plan.mode, targets: plan.targets, tenants: plan.tenants, steps: plan.steps, rollback_plan: neutralize(rollback),
        ...(plan.git_branch !== null ? { git_branch: plan.git_branch } : {}), ...(plan.previous_ref !== null ? { previous_ref: plan.previous_ref } : {}),
        ...(message ? { message: neutralize(message) } : {}), requested_by: neutralize(by.requestedBy), channel: by.channel
    };
    const order = await workOrders.create({ createdBy: 'jarvis', assignedTo: 'skipper', title: neutralize(title).slice(0, MAX_TITLE), payload });
    return { order, plan };
}

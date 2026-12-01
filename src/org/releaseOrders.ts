// Alta de órdenes de release (War Room y cpanel-roster). Solo crea la work_order para Skipper: preflight, RiskGate HIGH, dictamen de
// Cerverus y aprobación humana siguen siendo obligatorios (REQ-2026-017).
import type { JsonObject } from '../db/store';
import { neutralize } from '../core/text';
import { isEmptyPlan, isHealthUrl } from '../tools/deployTools';
import { APPROVED_PROJECT_ID, APPROVED_TEMPLATES } from '../tools/semaphoreClient';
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

export class InvalidReleaseError extends Error {
    constructor(readonly field: ReleaseField) {
        super(`release inválido: ${field}`);
        this.name = 'InvalidReleaseError';
    }
}

/** Templates habilitados: inventario aprobado ∩ configuración (el entorno acota, nunca amplía). */
export function releaseTemplates(scope: ReleaseScope): { id: number; name: string }[] {
    return scope.allowedTemplates.filter((id) => Object.hasOwn(APPROVED_TEMPLATES, id)).map((id) => ({ id, name: APPROVED_TEMPLATES[id]!.name }));
}

/** Valida y crea la orden; no confía en el tipo de ningún campo recibido. */
export async function createReleaseOrder(
    workOrders: Pick<WorkOrderService, 'create'>, scope: ReleaseScope, by: { requestedBy: string; channel: 'whatsapp' | 'cpanel' },
    input: Partial<Record<ReleaseField, unknown>>
): Promise<WorkOrder> {
    const template = releaseTemplates(scope).find((t) => t.id === input.template_id);
    if (!template) throw new InvalidReleaseError('template_id');
    const text = (field: ReleaseField, max: number): string => {
        const v = input[field] ?? '';
        if (typeof v !== 'string' || v.trim().length > max) throw new InvalidReleaseError(field);
        return v.trim();
    };
    const plan = text('rollback_plan', MAX_ROLLBACK_PLAN);
    if (isEmptyPlan(plan)) throw new InvalidReleaseError('rollback_plan');
    const title = text('title', MAX_TITLE) || `Release [${template.id}] ${template.name}`;
    const message = text('message', MAX_MESSAGE);
    const url = text('smoke_test_url', MAX_URL);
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

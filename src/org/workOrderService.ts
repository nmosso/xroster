// WorkOrderService (REQ-2026-014 RF-03 · T-05): colaboración estructurada y finita entre funcionarios.
// RBAC vía ToolRegistry (wo.create / wo.assign / wo.comment / wo.update_status), anti-bucle max_hops y cierre formal.
import type { JsonObject } from '../db/store';
import type { ToolRegistry } from './toolRegistry';
import { isPriority, isRoleId, type OrgDefinition, type Priority } from './types';
import {
    ACTIVE_STATUSES, CLOSED_STATUSES, type WorkOrder, type WorkOrderEvent, type WorkOrderListFilter, type WorkOrderStatus,
    type WorkOrderStore, type WorkOrderSummary
} from './workOrderStore';

export class MaxHopsExceededError extends Error {
    constructor(readonly code: string, readonly maxHops: number) {
        super(`${code} alcanzó max_hops = ${maxHops}: traspaso rechazado y orden bloqueada (anti-bucle)`);
        this.name = 'MaxHopsExceededError';
    }
}

export class WorkOrderNotFoundError extends Error {
    constructor(readonly code: string) {
        super(`No existe la work_order ${code}`);
        this.name = 'WorkOrderNotFoundError';
    }
}

export class WorkOrderStateError extends Error {
    constructor(readonly code: string, readonly status: WorkOrderStatus, action: string) {
        super(`${code} está ${status}: no admite ${action}`);
        this.name = 'WorkOrderStateError';
    }
}

export interface CreateWorkOrderInput {
    createdBy: string;
    assignedTo: string;
    title: string;
    priority?: Priority;
    payload?: JsonObject;
    maxHops?: number;
}

/** Estados que `updateStatus` puede fijar; el cierre va por `close()`. */
export type ManualStatus = 'open' | 'in_progress' | 'awaiting_risk_approval' | 'blocked';
const MANUAL_STATUSES: readonly ManualStatus[] = ['open', 'in_progress', 'awaiting_risk_approval', 'blocked'];

export interface WorkOrderServiceOptions {
    store: WorkOrderStore;
    org: OrgDefinition;
    registry: ToolRegistry;
    clock?: () => Date;
    random?: () => number;
}

const MAX_TITLE = 200;
const MAX_TEXT = 4000;
const CODE_ATTEMPTS_PER_WIDTH = 25;

export class WorkOrderService {
    private readonly clock: () => Date;
    private readonly random: () => number;

    constructor(private readonly opts: WorkOrderServiceOptions) {
        this.clock = opts.clock ?? (() => new Date());
        this.random = opts.random ?? Math.random;
    }

    async create(input: CreateWorkOrderInput): Promise<WorkOrder> {
        this.opts.registry.authorize(input.createdBy, 'wo.create');
        if (!isRoleId(input.assignedTo)) throw new Error(`asignado desconocido: ${input.assignedTo}`);
        const title = (input.title ?? '').trim();
        if (!title || title.length > MAX_TITLE) throw new Error(`título obligatorio (1..${MAX_TITLE} caracteres)`);
        const priority = input.priority ?? 'P2';
        if (!isPriority(priority)) throw new Error(`prioridad inválida: ${String(priority)}`);
        const maxHops = input.maxHops ?? this.opts.org.limits.maxHops;
        if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 10) throw new Error('max_hops debe ser entero entre 1 y 10');
        const now = this.clock();
        // WO-NNNN; si el espacio se satura se amplía a 5 y 6 dígitos (nunca recicla códigos: trazabilidad).
        for (const width of [4, 5, 6]) {
            const min = 10 ** (width - 1);
            for (let i = 0; i < CODE_ATTEMPTS_PER_WIDTH; i++) {
                const code = `WO-${min + Math.floor(this.random() * 9 * min)}`;
                const wo = await this.opts.store.insert({
                    code, title, created_by: input.createdBy, assigned_to: input.assignedTo, priority, max_hops: maxHops, payload: input.payload ?? {}
                }, now);
                if (wo) return wo;
            }
        }
        throw new Error('No se pudo generar un código de work_order único');
    }

    async claimNext(agentId: string): Promise<WorkOrder | null> {
        if (!isRoleId(agentId)) throw new Error(`funcionario desconocido: ${agentId}`);
        return this.opts.store.claimNext(agentId, this.clock());
    }

    /** Reclama esa orden puntual si sigue `open` y asignada al funcionario; null si no. */
    async claim(code: string, agentId: string): Promise<WorkOrder | null> {
        if (!isRoleId(agentId)) throw new Error(`funcionario desconocido: ${agentId}`);
        return this.opts.store.claimNext(agentId, this.clock(), code);
    }

    async handoff(code: string, h: { actor: string; to: string; note?: string }): Promise<WorkOrder> {
        this.opts.registry.authorize(h.actor, 'wo.assign');
        if (!isRoleId(h.to)) throw new Error(`destino desconocido: ${h.to}`);
        const current = await this.mustGet(code);
        if (CLOSED_STATUSES.includes(current.status)) throw new WorkOrderStateError(code, current.status, 'traspasos');
        if (current.assigned_to === h.to) throw new Error(`${code} ya está asignada a ${h.to}`);
        const now = this.clock();
        const r = await this.opts.store.handoff(code, h.actor, h.to, h.note ? { note: h.note.slice(0, MAX_TEXT) } : {}, now);
        if (r.ok) return r.order;
        if (r.reason === 'not_found') throw new WorkOrderNotFoundError(code);
        if (r.reason === 'closed') throw new WorkOrderStateError(code, r.order?.status ?? 'done', 'traspasos');
        await this.opts.store.transition(code, ACTIVE_STATUSES, { status: 'blocked' }, {
            actor_id: h.actor, event_type: 'status_changed',
            details: { from: r.order?.status ?? null, to: 'blocked', reason: 'max_hops_exceeded', attempted_to: h.to, max_hops: r.order?.max_hops ?? null }
        }, now);
        throw new MaxHopsExceededError(code, r.order?.max_hops ?? this.opts.org.limits.maxHops);
    }

    /** `data`: evidencia estructurada que acompaña al texto en el timeline. */
    async comment(code: string, actor: string, text: string, data: JsonObject = {}): Promise<WorkOrderEvent> {
        this.opts.registry.authorize(actor, 'wo.comment');
        const body = (text ?? '').trim();
        if (!body) throw new Error('el comentario no puede estar vacío');
        const wo = await this.mustGet(code);
        return this.opts.store.appendEvent({
            work_order_id: wo.id, actor_id: actor, event_type: 'comment', from_agent: null, to_agent: null, details: { ...data, text: body.slice(0, MAX_TEXT) }
        }, this.clock());
    }

    async updateStatus(code: string, actor: string, status: ManualStatus, note?: string): Promise<WorkOrder> {
        this.opts.registry.authorize(actor, 'wo.update_status');
        if (!MANUAL_STATUSES.includes(status)) throw new Error(`estado ${String(status)} no admitido: para cerrar usar close()`);
        const wo = await this.mustGet(code);
        if (CLOSED_STATUSES.includes(wo.status)) throw new WorkOrderStateError(code, wo.status, 'cambios de estado');
        const updated = await this.opts.store.transition(code, [wo.status], { status }, {
            actor_id: actor, event_type: 'status_changed', details: { from: wo.status, to: status, ...(note ? { note: note.slice(0, MAX_TEXT) } : {}) }
        }, this.clock());
        if (!updated) throw new WorkOrderStateError(code, (await this.mustGet(code)).status, 'cambios concurrentes');
        return updated;
    }

    async close(code: string, actor: string, c: { status: 'done' | 'cancelled'; result?: JsonObject; reason?: string }): Promise<WorkOrder> {
        this.opts.registry.authorize(actor, 'wo.update_status');
        const reason = (c.reason ?? '').trim();
        if (c.status === 'cancelled' && !reason) throw new Error('cancelar exige un motivo explícito');
        const wo = await this.mustGet(code);
        if (CLOSED_STATUSES.includes(wo.status)) throw new WorkOrderStateError(code, wo.status, 'un nuevo cierre');
        const closed = await this.opts.store.transition(code, ACTIVE_STATUSES, { status: c.status, ...(c.result !== undefined ? { result: c.result } : {}) }, {
            actor_id: actor, event_type: 'closed', details: { from: wo.status, to: c.status, ...(reason ? { reason: reason.slice(0, MAX_TEXT) } : {}) }
        }, this.clock());
        if (!closed) throw new WorkOrderStateError(code, (await this.mustGet(code)).status, 'un nuevo cierre');
        return closed;
    }

    async get(code: string): Promise<{ order: WorkOrder; events: WorkOrderEvent[] } | null> {
        const order = await this.opts.store.getByCode(code);
        if (!order) return null;
        return { order, events: await this.opts.store.listEvents(order.id) };
    }

    list(filter: WorkOrderListFilter): Promise<WorkOrderSummary[]> {
        return this.opts.store.list(filter);
    }

    /** Pre-check determinista típico de rutinas (`wo.count(assigned = X, status = open) > 0`). */
    countOpen(agentId: string): Promise<number> {
        return this.opts.store.count({ assignedTo: agentId, statuses: ['open'] });
    }

    private async mustGet(code: string): Promise<WorkOrder> {
        const wo = await this.opts.store.getByCode(code);
        if (!wo) throw new WorkOrderNotFoundError(code);
        return wo;
    }
}

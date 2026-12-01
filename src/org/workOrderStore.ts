// Persistencia de work_orders + work_order_events (REQ-2026-014 §5.1 tablas 2-3 · RF-03 · T-05).
// PgWorkOrderStore: claim atómico con FOR UPDATE SKIP LOCKED y transiciones compare-and-set en transacción.
// MemoryWorkOrderStore: implementación fiel para tests (mutaciones síncronas = atómicas en el event loop).
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { JsonObject } from '../db/store';
import { clampLimit } from '../db/store';
import type { Priority } from './types';

export const WORK_ORDER_STATUSES = ['open', 'in_progress', 'awaiting_risk_approval', 'blocked', 'done', 'cancelled'] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];
export const CLOSED_STATUSES: readonly WorkOrderStatus[] = ['done', 'cancelled'];
export const ACTIVE_STATUSES: readonly WorkOrderStatus[] = ['open', 'in_progress', 'awaiting_risk_approval', 'blocked'];

export function isWorkOrderStatus(v: unknown): v is WorkOrderStatus {
    return typeof v === 'string' && (WORK_ORDER_STATUSES as readonly string[]).includes(v);
}

export type WorkOrderEventType = 'created' | 'claimed' | 'handoff' | 'comment' | 'security_review' | 'risk_requested' | 'status_changed' | 'closed';

export interface WorkOrder {
    id: string;
    code: string;
    title: string;
    created_by: string;
    assigned_to: string;
    priority: Priority;
    status: WorkOrderStatus;
    hop_count: number;
    max_hops: number;
    payload: JsonObject;
    result: JsonObject | null;
    claimed_at: Date | null;
    closed_at: Date | null;
    created_at: Date;
    updated_at: Date;
}

export type NewWorkOrder = Pick<WorkOrder, 'code' | 'title' | 'created_by' | 'assigned_to' | 'priority' | 'max_hops' | 'payload'>;
export type WorkOrderSummary = WorkOrder & { event_count: number };

export interface WorkOrderEvent {
    id: string;
    work_order_id: string;
    actor_id: string;
    event_type: WorkOrderEventType;
    from_agent: string | null;
    to_agent: string | null;
    details: JsonObject;
    created_at: Date;
}

export type NewWorkOrderEvent = Omit<WorkOrderEvent, 'id' | 'created_at'>;
export type TransitionEvent = Pick<WorkOrderEvent, 'actor_id' | 'event_type' | 'details'>;

export interface WorkOrderListFilter {
    assignedTo?: string;
    status?: WorkOrderStatus;
    priority?: Priority;
    /** Contención de payload (`payload @> filtro`, índice GIN): claves de primer nivel con valores escalares. */
    payload?: Record<string, string | number | boolean>;
    limit: number;
}

export interface WorkOrderCountFilter {
    assignedTo?: string;
    statuses?: readonly WorkOrderStatus[];
    /** Cerradas (done/cancelled) desde esta fecha inclusive. */
    closedSince?: Date;
}

export type HandoffResult =
    | { ok: true; order: WorkOrder }
    | { ok: false; reason: 'not_found' | 'closed' | 'max_hops'; order: WorkOrder | null };

export interface WorkOrderStore {
    /** Inserta la orden y su evento `created`; null si el código ya existe. */
    insert(order: NewWorkOrder, now: Date): Promise<WorkOrder | null>;
    getByCode(code: string): Promise<WorkOrder | null>;
    /** created_at DESC, code DESC; limit 1..200. */
    list(filter: WorkOrderListFilter): Promise<WorkOrderSummary[]>;
    /** Timeline en orden cronológico. */
    listEvents(workOrderId: string): Promise<WorkOrderEvent[]>;
    appendEvent(event: NewWorkOrderEvent, now: Date): Promise<WorkOrderEvent>;
    /** Reclama la orden `open` más prioritaria/antigua del agente (SKIP LOCKED), o solo la indicada por `code`; null si no hay o la tomó otro worker. */
    claimNext(agentId: string, now: Date, code?: string): Promise<WorkOrder | null>;
    /** Reasigna validando hop_count < max_hops y que no esté cerrada; registra `handoff`. */
    handoff(code: string, actorId: string, toAgent: string, details: JsonObject, now: Date): Promise<HandoffResult>;
    /** Compare-and-set: aplica el cambio solo si el estado actual está en `from`; registra el evento. */
    transition(code: string, from: readonly WorkOrderStatus[], patch: { status: WorkOrderStatus; result?: JsonObject | null },
        event: TransitionEvent, now: Date): Promise<WorkOrder | null>;
    count(filter: WorkOrderCountFilter): Promise<number>;
}

const PRIORITY_RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export class MemoryWorkOrderStore implements WorkOrderStore {
    private readonly orders = new Map<string, WorkOrder>();
    private readonly byCode = new Map<string, string>();
    private readonly events: (WorkOrderEvent & { seq: number })[] = [];
    private seq = 0;

    private push(e: NewWorkOrderEvent, now: Date): WorkOrderEvent {
        const ev = { ...structuredClone(e), id: randomUUID(), created_at: new Date(now), seq: this.seq++ };
        this.events.push(ev);
        const { seq: _seq, ...out } = ev;
        return structuredClone(out);
    }

    async insert(o: NewWorkOrder, now: Date): Promise<WorkOrder | null> {
        if (this.byCode.has(o.code)) return null;
        const wo: WorkOrder = {
            ...structuredClone(o), id: randomUUID(), status: 'open', hop_count: 0, result: null, claimed_at: null, closed_at: null,
            created_at: new Date(now), updated_at: new Date(now)
        };
        this.orders.set(wo.id, wo);
        this.byCode.set(wo.code, wo.id);
        this.push({ work_order_id: wo.id, actor_id: o.created_by, event_type: 'created', from_agent: o.created_by, to_agent: o.assigned_to,
            details: { priority: o.priority, title: o.title } }, now);
        return structuredClone(wo);
    }

    private find(code: string): WorkOrder | undefined {
        const id = this.byCode.get(code);
        return id ? this.orders.get(id) : undefined;
    }

    async getByCode(code: string): Promise<WorkOrder | null> {
        const o = this.find(code);
        return o ? structuredClone(o) : null;
    }

    async list(f: WorkOrderListFilter): Promise<WorkOrderSummary[]> {
        return [...this.orders.values()]
            .filter((o) => (!f.assignedTo || o.assigned_to === f.assignedTo) && (!f.status || o.status === f.status) && (!f.priority || o.priority === f.priority))
            .filter((o) => Object.entries(f.payload ?? {}).every(([k, v]) => o.payload[k] === v))
            .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || cmp(b.code, a.code))
            .slice(0, clampLimit(f.limit))
            .map((o) => ({ ...structuredClone(o), event_count: this.events.filter((e) => e.work_order_id === o.id).length }));
    }

    async listEvents(workOrderId: string): Promise<WorkOrderEvent[]> {
        return this.events
            .filter((e) => e.work_order_id === workOrderId)
            .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.seq - b.seq)
            .map(({ seq: _seq, ...e }) => structuredClone(e));
    }

    async appendEvent(e: NewWorkOrderEvent, now: Date): Promise<WorkOrderEvent> {
        if (!this.orders.has(e.work_order_id)) throw new Error(`work_order inexistente: ${e.work_order_id}`);
        return this.push(e, now);
    }

    async claimNext(agentId: string, now: Date, code?: string): Promise<WorkOrder | null> {
        const next = [...this.orders.values()]
            .filter((o) => o.assigned_to === agentId && o.status === 'open' && (code === undefined || o.code === code))
            .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.created_at.getTime() - b.created_at.getTime() || cmp(a.id, b.id))[0];
        if (!next) return null;
        next.status = 'in_progress';
        next.claimed_at = new Date(now);
        next.updated_at = new Date(now);
        this.push({ work_order_id: next.id, actor_id: agentId, event_type: 'claimed', from_agent: null, to_agent: agentId, details: {} }, now);
        return structuredClone(next);
    }

    async handoff(code: string, actorId: string, toAgent: string, details: JsonObject, now: Date): Promise<HandoffResult> {
        const o = this.find(code);
        if (!o) return { ok: false, reason: 'not_found', order: null };
        if (CLOSED_STATUSES.includes(o.status)) return { ok: false, reason: 'closed', order: structuredClone(o) };
        if (o.hop_count >= o.max_hops) return { ok: false, reason: 'max_hops', order: structuredClone(o) };
        const from = o.assigned_to;
        o.assigned_to = toAgent;
        o.hop_count += 1;
        o.status = 'open';
        o.claimed_at = null;
        o.updated_at = new Date(now);
        this.push({ work_order_id: o.id, actor_id: actorId, event_type: 'handoff', from_agent: from, to_agent: toAgent, details: { ...details, hop_count: o.hop_count } }, now);
        return { ok: true, order: structuredClone(o) };
    }

    async transition(code: string, from: readonly WorkOrderStatus[], patch: { status: WorkOrderStatus; result?: JsonObject | null },
        event: TransitionEvent, now: Date): Promise<WorkOrder | null> {
        const o = this.find(code);
        if (!o || !from.includes(o.status)) return null;
        o.status = patch.status;
        if (patch.result !== undefined) o.result = structuredClone(patch.result);
        if (CLOSED_STATUSES.includes(patch.status)) o.closed_at = new Date(now);
        o.updated_at = new Date(now);
        this.push({ work_order_id: o.id, from_agent: null, to_agent: null, ...event }, now);
        return structuredClone(o);
    }

    async count(f: WorkOrderCountFilter): Promise<number> {
        return [...this.orders.values()].filter((o) => (!f.assignedTo || o.assigned_to === f.assignedTo)
            && (!f.statuses || f.statuses.includes(o.status))
            && (!f.closedSince || (o.closed_at !== null && o.closed_at.getTime() >= f.closedSince.getTime()))).length;
    }
}

const WO_COLS = 'id, code, title, created_by, assigned_to, priority, status, hop_count, max_hops, payload, result, claimed_at, closed_at, created_at, updated_at';
const EV_COLS = 'id, work_order_id, actor_id, event_type, from_agent, to_agent, details, created_at';

function toOrder(r: Record<string, unknown>): WorkOrder {
    return { ...(r as unknown as WorkOrder), hop_count: Number(r['hop_count']), max_hops: Number(r['max_hops']) };
}

/** PostgreSQL (xrosterdb). Requiere que staff_profiles esté sincronizado (FK de created_by / assigned_to). */
export class PgWorkOrderStore implements WorkOrderStore {
    constructor(private readonly pool: Pool) {}

    private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const out = await fn(client);
            await client.query('COMMIT');
            return out;
        } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
        } finally {
            client.release();
        }
    }

    /** created_at estrictamente creciente por orden (desempate determinista del timeline). */
    private async insertEvent(c: PoolClient, e: NewWorkOrderEvent, now: Date): Promise<WorkOrderEvent> {
        const { rows } = await c.query<WorkOrderEvent>(
            `INSERT INTO public.work_order_events (work_order_id, actor_id, event_type, from_agent, to_agent, details, created_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb,
                     GREATEST($7::timestamptz, (SELECT MAX(created_at) + INTERVAL '1 microsecond' FROM public.work_order_events WHERE work_order_id = $1)))
             RETURNING ${EV_COLS}`,
            [e.work_order_id, e.actor_id, e.event_type, e.from_agent, e.to_agent, JSON.stringify(e.details ?? {}), now]
        );
        return rows[0]!;
    }

    async insert(o: NewWorkOrder, now: Date): Promise<WorkOrder | null> {
        return this.tx(async (c) => {
            const { rows } = await c.query<Record<string, unknown>>(
                `INSERT INTO public.work_orders (code, title, created_by, assigned_to, priority, max_hops, payload, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)
                 ON CONFLICT (code) DO NOTHING
                 RETURNING ${WO_COLS}`,
                [o.code, o.title, o.created_by, o.assigned_to, o.priority, o.max_hops, JSON.stringify(o.payload ?? {}), now]
            );
            if (!rows[0]) return null;
            const wo = toOrder(rows[0]);
            await this.insertEvent(c, { work_order_id: wo.id, actor_id: o.created_by, event_type: 'created', from_agent: o.created_by, to_agent: o.assigned_to,
                details: { priority: o.priority, title: o.title } }, now);
            return wo;
        });
    }

    async getByCode(code: string): Promise<WorkOrder | null> {
        const { rows } = await this.pool.query<Record<string, unknown>>(`SELECT ${WO_COLS} FROM public.work_orders WHERE code = $1`, [code]);
        return rows[0] ? toOrder(rows[0]) : null;
    }

    async list(f: WorkOrderListFilter): Promise<WorkOrderSummary[]> {
        const { rows } = await this.pool.query<Record<string, unknown>>(
            `SELECT ${WO_COLS.split(', ').map((c) => `w.${c}`).join(', ')},
                    (SELECT COUNT(*) FROM public.work_order_events e WHERE e.work_order_id = w.id)::int AS event_count
               FROM public.work_orders w
              WHERE ($1::text IS NULL OR w.assigned_to = $1)
                AND ($2::text IS NULL OR w.status = $2)
                AND ($3::text IS NULL OR w.priority = $3)
                AND ($4::jsonb IS NULL OR w.payload @> $4::jsonb)
              ORDER BY w.created_at DESC, w.code DESC
              LIMIT $5`,
            [f.assignedTo ?? null, f.status ?? null, f.priority ?? null, f.payload ? JSON.stringify(f.payload) : null, clampLimit(f.limit)]
        );
        return rows.map((r) => ({ ...toOrder(r), event_count: Number(r['event_count']) }));
    }

    async listEvents(workOrderId: string): Promise<WorkOrderEvent[]> {
        const { rows } = await this.pool.query<WorkOrderEvent>(
            `SELECT ${EV_COLS} FROM public.work_order_events WHERE work_order_id = $1 ORDER BY created_at, id`, [workOrderId]
        );
        return rows;
    }

    async appendEvent(e: NewWorkOrderEvent, now: Date): Promise<WorkOrderEvent> {
        return this.tx(async (c) => {
            await c.query(`SELECT 1 FROM public.work_orders WHERE id = $1 FOR UPDATE`, [e.work_order_id]);
            return this.insertEvent(c, e, now);
        });
    }

    async claimNext(agentId: string, now: Date, code?: string): Promise<WorkOrder | null> {
        return this.tx(async (c) => {
            const { rows } = await c.query<Record<string, unknown>>(
                `WITH next AS (
                    SELECT id FROM public.work_orders
                     WHERE assigned_to = $1 AND status = 'open' AND ($3::text IS NULL OR code = $3)
                     ORDER BY priority, created_at, id
                     LIMIT 1
                     FOR UPDATE SKIP LOCKED
                 )
                 UPDATE public.work_orders w
                    SET status = 'in_progress', claimed_at = $2, updated_at = $2
                   FROM next
                  WHERE w.id = next.id
              RETURNING ${WO_COLS.split(', ').map((col) => `w.${col}`).join(', ')}`,
                [agentId, now, code ?? null]
            );
            if (!rows[0]) return null;
            const wo = toOrder(rows[0]);
            await this.insertEvent(c, { work_order_id: wo.id, actor_id: agentId, event_type: 'claimed', from_agent: null, to_agent: agentId, details: {} }, now);
            return wo;
        });
    }

    async handoff(code: string, actorId: string, toAgent: string, details: JsonObject, now: Date): Promise<HandoffResult> {
        return this.tx(async (c): Promise<HandoffResult> => {
            const { rows } = await c.query<Record<string, unknown>>(`SELECT ${WO_COLS} FROM public.work_orders WHERE code = $1 FOR UPDATE`, [code]);
            if (!rows[0]) return { ok: false, reason: 'not_found', order: null };
            const cur = toOrder(rows[0]);
            if (CLOSED_STATUSES.includes(cur.status)) return { ok: false, reason: 'closed', order: cur };
            if (cur.hop_count >= cur.max_hops) return { ok: false, reason: 'max_hops', order: cur };
            const upd = await c.query<Record<string, unknown>>(
                `UPDATE public.work_orders
                    SET assigned_to = $2, hop_count = hop_count + 1, status = 'open', claimed_at = NULL, updated_at = $3
                  WHERE id = $1
              RETURNING ${WO_COLS}`,
                [cur.id, toAgent, now]
            );
            const order = toOrder(upd.rows[0]!);
            await this.insertEvent(c, { work_order_id: order.id, actor_id: actorId, event_type: 'handoff', from_agent: cur.assigned_to, to_agent: toAgent,
                details: { ...details, hop_count: order.hop_count } }, now);
            return { ok: true, order };
        });
    }

    async transition(code: string, from: readonly WorkOrderStatus[], patch: { status: WorkOrderStatus; result?: JsonObject | null },
        event: TransitionEvent, now: Date): Promise<WorkOrder | null> {
        return this.tx(async (c) => {
            const { rows } = await c.query<Record<string, unknown>>(
                `UPDATE public.work_orders
                    SET status = $3,
                        result = CASE WHEN $4::boolean THEN $5::jsonb ELSE result END,
                        closed_at = CASE WHEN $3 IN ('done', 'cancelled') THEN $6::timestamptz ELSE closed_at END,
                        updated_at = $6
                  WHERE code = $1 AND status = ANY($2::text[])
              RETURNING ${WO_COLS}`,
                [code, [...from], patch.status, patch.result !== undefined, patch.result === undefined || patch.result === null ? null : JSON.stringify(patch.result), now]
            );
            if (!rows[0]) return null;
            const wo = toOrder(rows[0]);
            await this.insertEvent(c, { work_order_id: wo.id, from_agent: null, to_agent: null, ...event }, now);
            return wo;
        });
    }

    async count(f: WorkOrderCountFilter): Promise<number> {
        const { rows } = await this.pool.query<{ n: string }>(
            `SELECT COUNT(*)::bigint AS n FROM public.work_orders
              WHERE ($1::text IS NULL OR assigned_to = $1) AND ($2::text[] IS NULL OR status = ANY($2::text[]))
                AND ($3::timestamptz IS NULL OR closed_at >= $3)`,
            [f.assignedTo ?? null, f.statuses ? [...f.statuses] : null, f.closedSince ?? null]
        );
        return Number(rows[0]?.n ?? 0);
    }
}

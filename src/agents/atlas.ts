// Atlas — N2 Jefe de Operaciones & PM (REQ-2026-016 T-03 · RF-01). 100% determinista (0 tokens), sin mensajes a WhatsApp:
// todo queda en work_order_events y en system_flags['atlas_last_audit'] (consumido por el digest de Jarvis).
import type { JsonObject, RosterStore } from '../db/store';
import type { Queryable } from '../db/tenantsRepo';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize } from '../core/text';
import type { OrgCore } from '../org/core';
import type { RiskApproval } from '../org/riskApprovalStore';
import type { PrecheckResult, RoutineRunOutcome, RoutineScheduler } from '../org/routineScheduler';
import type { Priority, RoleId } from '../org/types';
import { MaxHopsExceededError } from '../org/workOrderService';
import { ACTIVE_STATUSES, type WorkOrder, type WorkOrderEvent, type WorkOrderSummary } from '../org/workOrderStore';
import { DAY_MS, HOUR_MS, PAUSED_REASON, RESOLVED_MARK, isPaused, lastComment, listByStatus, oneLine } from './routineSupport';

export const ATLAS_AUDIT_FLAG = 'atlas_last_audit';

const STALE_MS = 2 * HOUR_MS;
const FOLLOW_UP_MS = DAY_MS;
/** SLA de resolución por prioridad, desde la creación. */
const SLA_MS: Record<Priority, number> = { P0: HOUR_MS, P1: 4 * HOUR_MS, P2: DAY_MS, P3: 3 * DAY_MS };
const MAX_FAILURES = 3;
const LIST_MAX = 200;
const MAX_CODES = 10;
const INFRA_KINDS: ReadonlySet<unknown> = new Set(['qos_incident', 'exposure', 'auth_failures', 'preventive']);
const RELEASE_KINDS: ReadonlySet<unknown> = new Set(['release', 'deploy', 'rollback']);

export interface TicketsSummary {
    open: number;
    critical: number;
}
/** incident_tickets (Kanban de xBackend, RO); null = no disponible. */
export type TicketsReader = () => Promise<TicketsSummary | null>;

const TICKETS_SQL = `SELECT COUNT(*)::int AS open, COUNT(*) FILTER (WHERE status = 'critico')::int AS critical
  FROM public.incident_tickets
 WHERE is_archived = false AND status <> 'terminado'`;

export function createTicketsReader(db: Queryable): TicketsReader {
    return async () => {
        const row = (await db.query(TICKETS_SQL)).rows[0] as Record<string, unknown> | undefined;
        return row ? { open: Number(row['open'] ?? 0), critical: Number(row['critical'] ?? 0) } : null;
    };
}

export interface AtlasAudit {
    generated_at: string;
    active: number;
    open: number;
    in_progress: number;
    awaiting_risk_approval: number;
    blocked: number;
    blocked_codes: string[];
    stale: number;
    stale_codes: string[];
    sla_overdue: number;
    sla_codes: string[];
    closed_24h: number;
    risk_pending: number;
    risk_confirmed_24h: number;
    tickets: TicketsSummary | null;
}

export interface AtlasOptions {
    core: Pick<OrgCore, 'org' | 'registry' | 'workOrders' | 'stores'>;
    store: Pick<RosterStore, 'getFlag' | 'setFlag'>;
    tickets?: TicketsReader;
    clock?: () => Date;
    logger?: Logger;
}

export interface DerivedOrder {
    assignedTo: RoleId;
    title: string;
    priority: Priority;
    payload: JsonObject;
    /** Orden de origen: la derivada hereda sus saltos restantes (max_hops no se reinicia). */
    parentCode?: string;
}

interface Action {
    code: string;
    label: string;
    apply: () => Promise<unknown>;
}

export class Atlas {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    private plan: Action[] = [];
    private cut: AtlasAudit | null = null;

    constructor(private readonly o: AtlasOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        scheduler.register('atlas', 'work-orders-triage', { deterministic: true, precheck: () => this.triagePrecheck(), run: () => this.runTriage() });
        scheduler.register('atlas', 'sla-and-backlog-audit', { deterministic: true, precheck: () => this.auditPrecheck(), run: () => this.runAudit() });
    }

    // ---------------- Servicios para funcionarios sin wo.create / wo.update_status ----------------

    /** Abre una orden a pedido de otro funcionario; null si la de origen agotó sus saltos. */
    async openFor(requestedBy: RoleId, d: DerivedOrder): Promise<WorkOrder | null> {
        let maxHops: number | undefined;
        if (d.parentCode) {
            const parent = await this.o.core.workOrders.get(d.parentCode);
            if (!parent) throw new Error(`orden de origen inexistente: ${d.parentCode}`);
            maxHops = parent.order.max_hops - parent.order.hop_count - 1;
            if (maxHops < 1) {
                await this.o.core.workOrders.comment(d.parentCode, 'atlas', `No se deriva a ${d.assignedTo}: la cadena alcanzó max_hops = ${parent.order.max_hops} (anti-bucle).`);
                return null;
            }
        }
        return this.o.core.workOrders.create({
            createdBy: 'atlas', assignedTo: d.assignedTo, title: neutralize(oneLine(d.title, 200)).slice(0, 200), priority: d.priority,
            payload: { ...d.payload, requested_by: requestedBy, ...(d.parentCode ? { parent_code: d.parentCode } : {}) },
            ...(maxHops !== undefined ? { maxHops } : {})
        });
    }

    /** Devuelve a la cola una orden cuyo procesamiento falló; tras MAX_FAILURES queda bloqueada (una orden defectuosa no monopoliza la cola). */
    async release(code: string, agent: RoleId, reason: string): Promise<void> {
        const detail = await this.o.core.workOrders.get(code);
        if (!detail || detail.order.status !== 'in_progress') return;
        const failures = detail.events.filter((e) => e.event_type === 'status_changed' && String(e.details['note'] ?? '').startsWith(FAILURE_NOTE)).length + 1;
        await this.o.core.workOrders.updateStatus(code, 'atlas', failures >= MAX_FAILURES ? 'blocked' : 'open',
            `${FAILURE_NOTE} ${failures}/${MAX_FAILURES} (${agent}): ${neutralize(oneLine(reason, 300))}`);
    }

    async awaitRisk(code: string, agent: RoleId, approvalCode: string): Promise<void> {
        await this.o.core.workOrders.updateStatus(code, 'atlas', 'awaiting_risk_approval', `${agent} solicitó ${approvalCode}`);
    }

    // ---------------- work-orders-triage ----------------

    private async triagePrecheck(): Promise<PrecheckResult> {
        this.plan = [];
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        const now = this.clock().getTime();
        const approvals = await this.o.core.stores.riskApprovals.list({ limit: LIST_MAX });
        for (const wo of await listByStatus(this.o.core, ACTIVE_STATUSES)) {
            const action = await this.decide(wo, approvals, now);
            if (action) this.plan.push(action);
        }
        return this.plan.length > 0
            ? { hasWork: true, context: { work_orders: this.plan.map((a) => a.code) } }
            : { hasWork: false, reason: 'sin órdenes estancadas, bloqueadas ni por conciliar' };
    }

    /** A lo sumo una acción por orden y ciclo. */
    private async decide(wo: WorkOrderSummary, approvals: RiskApproval[], now: number): Promise<Action | null> {
        const wos = this.o.core.workOrders;
        const age = now - wo.updated_at.getTime();
        const act = (label: string, apply: () => Promise<unknown>): Action => ({ code: wo.code, label, apply });

        if (wo.status === 'open') {
            const to = this.routeFor(wo, age);
            if (to) return act(`derivada a ${to}`, () => wos.handoff(wo.code, { actor: 'atlas', to, note: 'triaje de Atlas según ROLE.md' }));
        }
        // Más recientes primero: la última solicitud de la orden es la que manda.
        const approval = approvals.find((a) => a.work_order_id === wo.id);
        const live = approval?.status === 'pending' && approval.expires_at.getTime() >= now;
        const events = await this.o.core.stores.workOrders.listEvents(wo.id);
        if (wo.status !== 'open' && !live) {
            const evidence = resolvedEvidence(wo, events);
            if (evidence) return act('cerrada con evidencia', () => wos.close(wo.code, 'atlas', { status: 'done', result: { verified_by: 'atlas', evidence } }));
        }
        if (wo.status === 'awaiting_risk_approval' && approval && !live) {
            return approval.status === 'confirmed'
                ? act('acción ejecutada', () => wos.updateStatus(wo.code, 'atlas', 'in_progress', `${approval.code} confirmada por Dirección y ejecutada: pendiente de verificar la recuperación.`))
                : act('aprobación no concedida', () => wos.updateStatus(wo.code, 'atlas', 'blocked', `${approval.code} ${APPROVAL_OUTCOME[approval.status]}: requiere decisión de Dirección.`));
        }
        const lastAt = events.findLast((e) => e.event_type === 'comment' && e.actor_id === 'atlas')?.created_at.getTime() ?? 0;
        const followed = lastAt >= wo.updated_at.getTime();
        if (wo.status === 'blocked') {
            if (followed) return null;
            const reason = events.findLast((e) => e.event_type === 'status_changed' && e.details['to'] === 'blocked')?.details;
            const why = oneLine(String(reason?.['note'] ?? reason?.['reason'] ?? 'sin motivo registrado'), 300);
            return act('elevada a jarvis', () => wos.comment(wo.code, 'atlas', `⛔ Bloqueada, elevada a jarvis para decisión gerencial. Motivo: ${why}`));
        }
        if (age <= STALE_MS || live || (followed && now - lastAt < FOLLOW_UP_MS)) return null;
        const hours = Math.floor(age / HOUR_MS);
        const what = wo.status === 'open' ? `sin reclamar por ${wo.assigned_to}` : `sin avance de ${wo.assigned_to}`;
        return act('seguimiento', () => wos.comment(wo.code, 'atlas', `⏳ Seguimiento: ${wo.priority} ${what} hace ${hours} h.`));
    }

    private routeFor(wo: WorkOrderSummary, age: number): RoleId | null {
        // Sentinel no reclama órdenes: si una quedó estancada a su nombre, la toma el especialista.
        if (wo.assigned_to !== 'atlas' && !(wo.assigned_to === 'sentinel' && age > STALE_MS)) return null;
        const kind = wo.payload['kind'];
        const to: RoleId | null = RELEASE_KINDS.has(kind) ? 'skipper' : INFRA_KINDS.has(kind) || typeof wo.payload['component'] === 'string' ? 'tank' : null;
        return to && this.o.core.org.roles.atlas.canDelegateTo.includes(to) ? to : null;
    }

    private async runTriage(): Promise<RoutineRunOutcome> {
        const done: string[] = [];
        const errors: string[] = [];
        for (const a of this.plan) {
            try {
                await a.apply();
                done.push(`${a.code}: ${a.label}`);
            } catch (err) {
                if (err instanceof MaxHopsExceededError) done.push(`${a.code}: bloqueada por max_hops`);
                else errors.push(`${a.code}: ${errorMessage(err)}`);
            }
        }
        if (errors.length > 0) throw new Error(`triaje incompleto: ${errors.join(' · ')}`);
        return { llmInvoked: false, tokensUsed: 0, summary: done.join('\n') };
    }

    // ---------------- sla-and-backlog-audit ----------------

    private async auditPrecheck(): Promise<PrecheckResult> {
        this.cut = await this.buildAudit();
        if (this.cut.active > 0 || (this.cut.tickets?.open ?? 0) > 0) return { hasWork: true, context: { active: this.cut.active, tickets: this.cut.tickets?.open ?? null } };
        await this.save(this.cut); // un corte viejo con pendientes no debe sobrevivir a una operación en calma
        return { hasWork: false, reason: 'sin work_orders activas ni tickets abiertos' };
    }

    private async runAudit(): Promise<RoutineRunOutcome> {
        const c = this.cut!;
        await this.save(c);
        return {
            llmInvoked: false, tokensUsed: 0,
            summary: `activas ${c.active} · bloqueadas ${c.blocked} · estancadas ${c.stale} · SLA vencido ${c.sla_overdue} · cerradas 24h ${c.closed_24h} · tickets ${c.tickets ? c.tickets.open : 'n/d'}`
        };
    }

    private async save(c: AtlasAudit): Promise<void> {
        await this.o.store.setFlag(ATLAS_AUDIT_FLAG, JSON.stringify(c));
    }

    private async buildAudit(): Promise<AtlasAudit> {
        const now = this.clock().getTime();
        const [orders, closed, approvals, tickets] = await Promise.all([
            listByStatus(this.o.core, ACTIVE_STATUSES), this.o.core.stores.workOrders.count({ closedSince: new Date(now - DAY_MS) }),
            this.o.core.stores.riskApprovals.list({ limit: LIST_MAX }), this.tickets()
        ]);
        const by = (s: WorkOrderSummary['status']): WorkOrderSummary[] => orders.filter((w) => w.status === s);
        const codes = (l: WorkOrderSummary[]): string[] => l.slice(0, MAX_CODES).map((w) => w.code);
        const stale = orders.filter((w) => w.status !== 'blocked' && now - w.updated_at.getTime() > STALE_MS);
        const overdue = orders.filter((w) => now - w.created_at.getTime() > SLA_MS[w.priority]);
        return {
            generated_at: new Date(now).toISOString(), active: orders.length, open: by('open').length, in_progress: by('in_progress').length,
            awaiting_risk_approval: by('awaiting_risk_approval').length, blocked: by('blocked').length, blocked_codes: codes(by('blocked')),
            stale: stale.length, stale_codes: codes(stale), sla_overdue: overdue.length, sla_codes: codes(overdue), closed_24h: closed,
            risk_pending: approvals.filter((a) => a.status === 'pending' && a.expires_at.getTime() >= now).length,
            risk_confirmed_24h: approvals.filter((a) => a.status === 'confirmed' && (a.decided_at?.getTime() ?? 0) >= now - DAY_MS).length,
            tickets
        };
    }

    private async tickets(): Promise<TicketsSummary | null> {
        if (!this.o.tickets) return null;
        try {
            this.o.core.registry.authorize('atlas', 'xbackend.tickets_read');
            return await this.o.tickets();
        } catch (err) {
            this.logger.warn('atlas: incident_tickets no disponible', { error: errorMessage(err) });
            return null;
        }
    }
}

const FAILURE_NOTE = 'fallo de procesamiento';
const APPROVAL_OUTCOME: Record<RiskApproval['status'], string> = {
    pending: 'venció sin decisión', expired: 'venció sin decisión', cancelled: 'fue cancelada por Dirección', failed: 'se ejecutó y falló', confirmed: 'fue confirmada'
};

/** Recuperación asentada por quien detectó el problema (payload.source), nunca por quien lo resolvió. */
function resolvedEvidence(wo: WorkOrder, events: WorkOrderEvent[]): string | null {
    const source = wo.payload['source'];
    if (typeof source !== 'string') return null;
    const text = lastComment(events, source);
    return text?.startsWith(RESOLVED_MARK) ? oneLine(text, 500) : null;
}

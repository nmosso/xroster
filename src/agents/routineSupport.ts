// Utilidades compartidas por las rutinas de los funcionarios (REQ-2026-016).
import { FLAG_PAUSED, type RosterStore } from '../db/store';
import { SIGNATURES } from '../core/jarvis';
import { errorMessage, type Logger } from '../core/logger';
import { neutralize } from '../core/text';
import type { OrgCore } from '../org/core';
import type { RiskApproval } from '../org/riskApprovalStore';
import type { ToolRegistry } from '../org/toolRegistry';
import type { WorkOrder, WorkOrderEvent,WorkOrderStatus, WorkOrderSummary } from '../org/workOrderStore';

export const MIN_MS = 60_000;
export const HOUR_MS = 60 * MIN_MS;
export const DAY_MS = 24 * HOUR_MS;
/** Un comentario con este prefijo de quien detectó el problema indica que ya se resolvió (Atlas puede cerrar con evidencia). */
export const RESOLVED_MARK = '✅';
export const PAUSED_REASON = 'agentes en pausa (PAUSAR)';

const MAX_FIELD = 160;
const LIST_MAX = 200;

/** Una sola línea acotada: los datos externos no pueden inflar el largo del mensaje. */
export const oneLine = (s: string, max = MAX_FIELD): string => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export async function isPaused(store: Pick<RosterStore, 'getFlag'>): Promise<boolean> {
    return (await store.getFlag(FLAG_PAUSED)) === 'true';
}

/** JSON persistido en system_flags; null si falta o es ilegible. */
export async function readJsonFlag<T>(store: Pick<RosterStore, 'getFlag'>, key: string): Promise<T | null> {
    const raw = await store.getFlag(key);
    if (!raw) return null;
    try {
        const v: unknown = JSON.parse(raw);
        return typeof v === 'object' && v !== null ? (v as T) : null;
    } catch {
        return null;
    }
}

export async function listByStatus(core: Pick<OrgCore, 'workOrders'>, statuses: readonly WorkOrderStatus[]): Promise<WorkOrderSummary[]> {
    return (await Promise.all(statuses.map((status) => core.workOrders.list({ status, limit: LIST_MAX })))).flat();
}

/**
 * Presenta una ficha de riesgo a Dirección por medio de Jarvis (las propuestas vencen en 5 min: no pueden esperar al próximo ciclo).
 * Si el envío falla, la ficha sigue visible en cpanel-roster y pending-approvals-check la reintenta.
 */
export async function presentApproval(
    ctx: { registry: Pick<ToolRegistry, 'authorize'>; notify: (text: string) => Promise<void>; now: Date; logger: Logger },
    wo: Pick<WorkOrder, 'code' | 'title'>, a: RiskApproval
): Promise<void> {
    ctx.registry.authorize('jarvis', 'approval.present');
    ctx.registry.authorize('jarvis', 'whatsapp.send_war_room');
    const minutes = Math.max(0, Math.ceil((a.expires_at.getTime() - ctx.now.getTime()) / MIN_MS));
    const lines = [
        `${SIGNATURES.jarvis} → Dirección`, `🔐 ${a.code} · ${a.risk_level} · ${a.agent_id} → ${a.tool_id} · vence en ${minutes} min`, `   ${oneLine(a.summary)}`,
        `   Origen: ${wo.code} ${oneLine(wo.title, 100)}`
    ];
    if (a.security_review) lines.push(`   Cerverus: ${a.security_review.verdict}`);
    lines.push(`Decidir: CONFIRMAR ${a.code} / CANCELAR ${a.code}, o en cpanel-roster › Work Orders & Risk Gate.`);
    try {
        await ctx.notify(neutralize(lines.join('\n')));
    } catch (err) {
        ctx.logger.warn('no se pudo presentar la propuesta en el War Room', { code: a.code, error: errorMessage(err) });
    }
}

/** Texto del último comentario del actor en el timeline. */
export function lastComment(events: readonly WorkOrderEvent[], actor: string): string | null {
    const e = events.findLast((x) => x.event_type === 'comment' && x.actor_id === actor);
    return e ? String(e.details['text'] ?? '') : null;
}

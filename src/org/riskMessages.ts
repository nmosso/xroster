// Textos de las decisiones del Risk Gate compartidos por WhatsApp (Jarvis) y cpanel-roster.
import { neutralize, truncate } from '../core/text';
import type { RiskDecisionResult } from './riskGate';

const MAX_RESULT_CHARS = 600;

/** Decisión resuelta: executed, failed o cancelled. */
export function decisionMessage(r: RiskDecisionResult, vetoed: boolean): string {
    const what = r.approval ? `${r.approval.agent_id} → ${r.approval.tool_id}` : r.code;
    const veto = vetoed ? ' · veto de Cerverus superado por Dirección' : '';
    const result = r.result ? `\n${truncate(neutralize(r.result), MAX_RESULT_CHARS)}` : '';
    if (r.outcome === 'executed') return `✅ Ejecutada: ${what}${veto}${result}`;
    if (r.outcome === 'failed') return `❌ Falló: ${what}${veto}${result}`;
    return `🚫 Cancelada: ${what}`;
}

/** Respuesta en el War Room para cualquier desenlace de CONFIRMAR/CANCELAR RK-. */
export function whatsappDecision(r: RiskDecisionResult, action: 'confirm' | 'cancel'): string {
    const review = r.approval?.security_review;
    switch (r.outcome) {
        case 'not_found':
            return `❓ No existe la solicitud ${r.code}.`;
        case 'not_pending':
            return `ℹ️ ${r.code} ya fue decidida (${r.approval?.status ?? 'sin dato'}); no se ejecuta de nuevo.`;
        case 'expired':
            return `⌛ ${r.code} venció (TTL 5 min). No se ejecutó nada.`;
        case 'security_review_required':
            return `🔒 ${r.code} es HIGH y falta el dictamen de seguridad de Cerverus: no se puede confirmar todavía.`;
        case 'veto_override_required':
            return `⛔ Cerverus vetó ${r.code}: ${truncate(neutralize(review?.notes ?? 'sin notas'), MAX_RESULT_CHARS)}\nPara anular el veto: CONFIRMAR ${r.code} OVERRIDE`;
        default:
            return `${r.code} · ${decisionMessage(r, action === 'confirm' && review?.verdict === 'VETO_REQUIRES_HUMAN_OVERRIDE')}`;
    }
}

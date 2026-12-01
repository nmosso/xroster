// RiskGate (REQ-2026-014 RF-07 · T-07): evolución de ApprovalManager para xRoster v2.
//   LOW (L0) → ejecuta · MEDIUM (L1) / HIGH (L1+) → risk_approvals pending con ficha de 5 dimensiones, TTL 5 min y
//   confirmación exclusiva del Humano (compare-and-set: el handler corre exactamente una vez) · PROHIBITED (L2) → bloqueo.
//   HIGH exige dictamen de seguridad de Cerverus; un VETO solo se supera con override humano explícito.
import type { JsonObject } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import type { ToolRegistry } from './toolRegistry';
import type { WorkOrderStore } from './workOrderStore';
import { isRoleId, maxRisk, type RiskLevel } from './types';
import { SECURITY_VERDICTS, type RiskApproval, type RiskApprovalStore, type SecurityReview, type SecurityVerdict } from './riskApprovalStore';

export const RISK_TTL_MS = 5 * 60_000;

export type DimensionLevel = 'LOW' | 'MEDIUM' | 'HIGH';
export interface RiskDimension {
    level: DimensionLevel;
    note: string;
}

/** Las 5 dimensiones de la Matriz de Riesgo (RFC-2026-004 §4.3). */
export interface RiskAnalysis {
    impact: RiskDimension;
    reversibility: RiskDimension;
    exposure: RiskDimension;
    security: RiskDimension;
    budget: RiskDimension;
}

const DIMENSIONS: readonly (keyof RiskAnalysis)[] = ['impact', 'reversibility', 'exposure', 'security', 'budget'];
const DIMENSION_LEVELS: readonly DimensionLevel[] = ['LOW', 'MEDIUM', 'HIGH'];

/** Nivel efectivo = máximo entre el mínimo de la herramienta y las 5 dimensiones; valida la ficha completa. */
export function assessRisk(toolLevel: RiskLevel, analysis: RiskAnalysis): { level: RiskLevel; analysis: RiskAnalysis } {
    for (const d of DIMENSIONS) {
        const dim = (analysis as unknown as Record<string, Partial<RiskDimension> | undefined>)?.[d];
        if (!dim || !DIMENSION_LEVELS.includes(dim.level as DimensionLevel) || typeof dim.note !== 'string') {
            throw new Error(`ficha de riesgo incompleta: falta la dimensión ${d} (level LOW|MEDIUM|HIGH + note)`);
        }
    }
    return { level: maxRisk(toolLevel, ...DIMENSIONS.map((d) => analysis[d].level)), analysis };
}

export interface RiskExecuteRequest {
    agentId: string;
    toolId: string;
    input: JsonObject;
    summary: string;
    analysis?: RiskAnalysis;
    workOrderId?: string;
}

export type RiskExecuteResult =
    | { status: 'executed'; result: unknown }
    | { status: 'awaiting_approval'; approval: RiskApproval };

export interface HumanDecision {
    /** Identificador del operador humano (nunca un funcionario digital). */
    decidedBy: string;
    channel: 'whatsapp' | 'cpanel' | 'm2m';
    /** OVERRIDE explícito: requerido sobre un VETO de Cerverus; la tool lo recibe como `humanOverride` (p. ej. cooldown de REQ-2026-021 RF-06). */
    overrideVeto?: boolean;
}

export type RiskDecisionOutcome =
    | 'executed' | 'failed' | 'cancelled' | 'expired' | 'not_found' | 'not_pending' | 'security_review_required' | 'veto_override_required';

export interface RiskDecisionResult {
    code: string;
    outcome: RiskDecisionOutcome;
    result?: string;
    approval: RiskApproval | null;
}

export interface RiskGateOptions {
    store: RiskApprovalStore;
    registry: ToolRegistry;
    /** Opcional: registra risk_requested / security_review en el timeline de la work_order vinculada. */
    workOrders?: Pick<WorkOrderStore, 'appendEvent'>;
    clock?: () => Date;
    random?: () => number;
    ttlMs?: number;
    logger?: Logger;
}

const CODE_ATTEMPTS_PER_WIDTH = 25;
const MAX_NOTES = 4000;
const MAX_FINDINGS = 20;

export class RiskGate {
    private readonly clock: () => Date;
    private readonly random: () => number;
    private readonly ttlMs: number;
    private readonly logger: Logger;
    private reviewer: ((a: RiskApproval) => Promise<unknown>) | null = null;

    constructor(private readonly opts: RiskGateOptions) {
        this.clock = opts.clock ?? (() => new Date());
        this.logger = opts.logger ?? silentLogger;
        this.random = opts.random ?? Math.random;
        this.ttlMs = opts.ttlMs ?? RISK_TTL_MS;
    }

    async execute(req: RiskExecuteRequest): Promise<RiskExecuteResult> {
        const spec = this.opts.registry.authorize(req.agentId, req.toolId); // L2 + RBAC primero (auditado)
        if (spec.minRiskLevel === 'LOW' && !req.analysis) {
            return { status: 'executed', result: await this.opts.registry.invoke(req.agentId, req.toolId, req.input) };
        }
        if (!req.analysis) throw new Error(`${req.toolId} es ${spec.minRiskLevel}: la ficha de riesgo (5 dimensiones) es obligatoria`);
        const { level } = assessRisk(spec.minRiskLevel, req.analysis);
        if (level === 'LOW') return { status: 'executed', result: await this.opts.registry.invoke(req.agentId, req.toolId, req.input) };
        if (level === 'PROHIBITED') throw new Error('inalcanzable: PROHIBITED se rechaza en authorize');
        const summary = (req.summary ?? '').trim();
        if (!summary) throw new Error('summary obligatorio para presentar la ficha al Humano');

        const now = this.clock();
        const expires_at = new Date(now.getTime() + this.ttlMs);
        for (const width of [4, 5, 6]) {
            const min = 10 ** (width - 1);
            for (let i = 0; i < CODE_ATTEMPTS_PER_WIDTH; i++) {
                const code = `RK-${min + Math.floor(this.random() * 9 * min)}`;
                const row = {
                    code, agent_id: req.agentId, work_order_id: req.workOrderId ?? null, tool_id: req.toolId, risk_level: level,
                    summary: summary.slice(0, MAX_NOTES), risk_analysis: req.analysis as unknown as JsonObject, action_payload: req.input,
                    expires_at, created_at: now
                };
                if (await this.opts.store.insert(row)) {
                    await this.woEvent(req.workOrderId, req.agentId, 'risk_requested', { approval_code: code, tool_id: req.toolId, risk_level: level });
                    if (level === 'HIGH') await this.requestSecurityReview(code);
                    const approval = await this.opts.store.get(code);
                    if (!approval) throw new Error(`risk_approval ${code} no encontrada tras crearla`);
                    return { status: 'awaiting_approval', approval };
                }
            }
        }
        throw new Error('No se pudo generar un código de aprobación de riesgo único');
    }

    /** Revisor automático de solicitudes HIGH (Cerverus, REQ-2026-016 RF-06). Debe adjuntar su dictamen con `attachSecurityReview`. */
    onHighRisk(reviewer: (a: RiskApproval) => Promise<unknown>): void {
        this.reviewer = reviewer;
    }

    /** Fail-closed: si el revisor falla, la solicitud queda sin dictamen y `confirm` responde security_review_required. */
    private async requestSecurityReview(code: string): Promise<void> {
        const a = this.reviewer ? await this.opts.store.get(code) : null;
        if (!this.reviewer || !a) return;
        try {
            await this.reviewer(a);
        } catch (err) {
            this.logger.error('risk-gate: dictamen de seguridad no disponible', { code, error: errorMessage(err) });
        }
    }

    /** Dictamen de seguridad de Cerverus (RBAC: risk.attach_security_review). */
    async attachSecurityReview(code: string, reviewerId: string, r: { verdict: SecurityVerdict; notes: string; findings?: string[] }): Promise<RiskApproval> {
        this.opts.registry.authorize(reviewerId, 'risk.attach_security_review');
        if (!SECURITY_VERDICTS.includes(r.verdict)) throw new Error(`veredicto inválido: ${String(r.verdict)} (${SECURITY_VERDICTS.join(' | ')})`);
        const review: SecurityReview = {
            reviewer: reviewerId, verdict: r.verdict, notes: String(r.notes ?? '').slice(0, MAX_NOTES),
            ...(r.findings ? { findings: r.findings.slice(0, MAX_FINDINGS) } : {}), reviewed_at: this.clock().toISOString()
        };
        if (!(await this.opts.store.attachSecurityReview(code, review))) {
            throw new Error(`${code} no existe o no está pendiente: el dictamen solo aplica a aprobaciones pendientes`);
        }
        const a = (await this.opts.store.get(code))!;
        await this.woEvent(a.work_order_id, reviewerId, 'security_review', { approval_code: code, verdict: review.verdict, notes: review.notes });
        return a;
    }

    async confirm(code: string, d: HumanDecision): Promise<RiskDecisionResult> {
        assertHuman(d.decidedBy);
        const a = await this.opts.store.get(code);
        if (!a) return { code, outcome: 'not_found', approval: null };
        if (a.status !== 'pending') return { code, outcome: 'not_pending', approval: a };
        const now = this.clock();
        if (now.getTime() > a.expires_at.getTime()) {
            await this.opts.store.transition(code, 'pending', { status: 'expired', decided_at: now });
            return { code, outcome: 'expired', approval: await this.opts.store.get(code) };
        }
        if (a.risk_level === 'HIGH' && !a.security_review) return { code, outcome: 'security_review_required', approval: a };
        if (a.security_review?.verdict === 'VETO_REQUIRES_HUMAN_OVERRIDE' && d.overrideVeto !== true) {
            return { code, outcome: 'veto_override_required', approval: a };
        }
        const won = await this.opts.store.transition(code, 'pending', { status: 'confirmed', decided_by: d.decidedBy, decided_channel: d.channel, decided_at: now });
        if (!won) return { code, outcome: 'not_pending', approval: await this.opts.store.get(code) };
        try {
            const result = await this.opts.registry.executeApproved(a.agent_id, a.tool_id, a.action_payload, {
                code, status: 'confirmed', agent_id: a.agent_id, tool_id: a.tool_id,
                // Solo Dirección por sus canales interactivos: un cliente M2M no puede levantar salvaguardas de una tool.
                override: d.overrideVeto === true && d.channel !== 'm2m'
            });
            return { code, outcome: 'executed', result: typeof result === 'string' ? result : JSON.stringify(result ?? null), approval: await this.opts.store.get(code) };
        } catch (err) {
            await this.opts.store.transition(code, 'confirmed', { status: 'failed' });
            return { code, outcome: 'failed', result: errorMessage(err), approval: await this.opts.store.get(code) };
        }
    }

    async cancel(code: string, d: HumanDecision): Promise<RiskDecisionResult> {
        assertHuman(d.decidedBy);
        const a = await this.opts.store.get(code);
        if (!a) return { code, outcome: 'not_found', approval: null };
        if (a.status !== 'pending') return { code, outcome: 'not_pending', approval: a };
        const now = this.clock();
        const expired = now.getTime() > a.expires_at.getTime();
        const ok = await this.opts.store.transition(code, 'pending', expired
            ? { status: 'expired', decided_at: now }
            : { status: 'cancelled', decided_by: d.decidedBy, decided_channel: d.channel, decided_at: now });
        if (!ok) return { code, outcome: 'not_pending', approval: await this.opts.store.get(code) };
        return { code, outcome: expired ? 'expired' : 'cancelled', approval: await this.opts.store.get(code) };
    }

    private async woEvent(workOrderId: string | null | undefined, actor: string, type: 'risk_requested' | 'security_review', details: JsonObject): Promise<void> {
        if (!workOrderId || !this.opts.workOrders) return;
        await this.opts.workOrders.appendEvent({ work_order_id: workOrderId, actor_id: actor, event_type: type, from_agent: null, to_agent: null, details }, this.clock());
    }
}

/** Constitución v2 §4: ningún funcionario ni jefe digital puede auto-aprobar riesgo L1/L1+. */
function assertHuman(decidedBy: string): void {
    const who = String(decidedBy ?? '').trim();
    if (!who || isRoleId(who.toLowerCase())) throw new Error(`Solo el Humano (Dirección) puede decidir sobre riesgo L1/L1+ (decidedBy: ${who || 'vacío'})`);
}

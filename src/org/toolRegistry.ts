// ToolRegistry (REQ-2026-014 RF-02 · T-04): único punto de ejecución de herramientas tipadas. Enforce en runtime de
// `allowed_tools` (ROLE.md) y bloqueo duro L2. Orden de evaluación: herramienta desconocida → PROHIBITED → RBAC → riesgo.
// Las herramientas MEDIUM/HIGH nunca se ejecutan por `invoke`: solo vía RiskGate tras confirmación humana.
import { randomUUID } from 'node:crypto';
import type { RosterStore } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { assertPosition } from '../tools/ssh';
import { isChannelId, isChannelSearch, type ChannelQuery } from '../tools/xmanagerClient';
import { TOOL_CATALOG, toolCatalogMap, type ToolSpec } from './toolCatalog';
import { isRoleId, type OrgDefinition, type RiskLevel } from './types';

export class UnknownToolError extends Error {
    constructor(readonly toolId: string) {
        super(`Herramienta no registrada: ${toolId}`);
        this.name = 'UnknownToolError';
    }
}

export class ProhibitedActionError extends Error {
    constructor(readonly agentId: string, readonly toolId: string) {
        super(`Acción PROHIBITED (L2) bloqueada en código: ${toolId} (solicitada por ${agentId})`);
        this.name = 'ProhibitedActionError';
    }
}

export class ToolPermissionError extends Error {
    constructor(readonly agentId: string, readonly toolId: string) {
        super(`${agentId} no tiene permiso para ${toolId} (allowed_tools del ROLE.md)`);
        this.name = 'ToolPermissionError';
    }
}

export class RiskApprovalRequiredError extends Error {
    constructor(readonly agentId: string, readonly toolId: string, readonly riskLevel: RiskLevel) {
        super(`${toolId} es ${riskLevel}: requiere Risk Gate y confirmación humana`);
        this.name = 'RiskApprovalRequiredError';
    }
}

export class ToolNotImplementedError extends Error {
    constructor(readonly toolId: string) {
        super(`Herramienta ${toolId} sin implementación registrada`);
        this.name = 'ToolNotImplementedError';
    }
}

export type ToolAuditOutcome = 'allowed' | 'denied_unknown_tool' | 'denied_prohibited' | 'denied_rbac' | 'risk_required' | 'approved_execution';

export interface ToolAuditEvent {
    at: Date;
    agent_id: string;
    tool_id: string;
    outcome: ToolAuditOutcome;
    risk_level: RiskLevel | null;
    detail: string;
    approval_code?: string;
}

export type ToolAuditSink = (event: ToolAuditEvent) => void | Promise<void>;

export interface ToolContext<I = unknown> {
    agentId: string;
    toolId: string;
    input: I;
    approvalCode: string | null;
    /** OVERRIDE explícito de Dirección al confirmar (p. ej. cooldown de reinicio de canal). */
    humanOverride: boolean;
}

export type ToolHandler = (ctx: ToolContext) => Promise<unknown>;

/** Aprobación confirmada que habilita `executeApproved` (fila de risk_approvals). */
export interface ApprovedAction {
    code: string;
    status: 'confirmed';
    agent_id: string;
    tool_id: string;
    override?: boolean;
}

export interface ToolRegistryOptions {
    org: OrgDefinition;
    catalog?: readonly ToolSpec[];
    audit?: ToolAuditSink;
    clock?: () => Date;
    logger?: Logger;
}

export class ToolRegistry {
    private readonly specs: Map<string, ToolSpec>;
    private readonly handlers = new Map<string, ToolHandler>();
    private readonly clock: () => Date;
    private readonly logger: Logger;

    constructor(private readonly opts: ToolRegistryOptions) {
        this.specs = toolCatalogMap(opts.catalog ?? TOOL_CATALOG);
        this.clock = opts.clock ?? (() => new Date());
        this.logger = opts.logger ?? silentLogger;
    }

    spec(toolId: string): ToolSpec | undefined {
        return this.specs.get(toolId);
    }

    register(toolId: string, handler: ToolHandler): void {
        const spec = this.specs.get(toolId);
        if (!spec) throw new UnknownToolError(toolId);
        if (spec.minRiskLevel === 'PROHIBITED') throw new ProhibitedActionError('registry', toolId);
        this.handlers.set(toolId, handler);
    }

    /** Verifica existencia, L2 y RBAC (auditando el rechazo). No evalúa el nivel de riesgo. */
    authorize(agentId: string, toolId: string): ToolSpec {
        const spec = this.specs.get(toolId);
        if (!spec) {
            this.audit(agentId, toolId, 'denied_unknown_tool', null, 'herramienta no registrada');
            throw new UnknownToolError(toolId);
        }
        if (spec.minRiskLevel === 'PROHIBITED') {
            this.audit(agentId, toolId, 'denied_prohibited', spec.minRiskLevel, 'acción L2 inaprobable');
            throw new ProhibitedActionError(agentId, toolId);
        }
        const allowed = isRoleId(agentId) && this.opts.org.roles[agentId].allowedTools.includes(toolId);
        if (!allowed) {
            this.audit(agentId, toolId, 'denied_rbac', spec.minRiskLevel, 'fuera de allowed_tools');
            throw new ToolPermissionError(agentId, toolId);
        }
        return spec;
    }

    /** Ejecución directa: solo herramientas LOW (L0). */
    async invoke(agentId: string, toolId: string, input: unknown): Promise<unknown> {
        const spec = this.authorize(agentId, toolId);
        if (spec.minRiskLevel !== 'LOW') {
            this.audit(agentId, toolId, 'risk_required', spec.minRiskLevel, 'requiere Risk Gate');
            throw new RiskApprovalRequiredError(agentId, toolId, spec.minRiskLevel);
        }
        const handler = this.handlers.get(toolId);
        if (!handler) throw new ToolNotImplementedError(toolId);
        this.audit(agentId, toolId, 'allowed', spec.minRiskLevel, 'ejecución L0');
        return handler({ agentId, toolId, input, approvalCode: null, humanOverride: false });
    }

    /** Ejecución de una acción MEDIUM/HIGH ya confirmada por el Humano (uso exclusivo de RiskGate). */
    async executeApproved(agentId: string, toolId: string, input: unknown, approval: ApprovedAction): Promise<unknown> {
        if (approval.status !== 'confirmed' || approval.tool_id !== toolId || approval.agent_id !== agentId) {
            throw new Error(`La aprobación ${approval.code} no habilita ${toolId} para ${agentId}`);
        }
        const spec = this.authorize(agentId, toolId);
        const handler = this.handlers.get(toolId);
        if (!handler) throw new ToolNotImplementedError(toolId);
        this.audit(agentId, toolId, 'approved_execution', spec.minRiskLevel, 'ejecución tras confirmación humana', approval.code);
        return handler({ agentId, toolId, input, approvalCode: approval.code, humanOverride: approval.override === true });
    }

    private audit(agentId: string, toolId: string, outcome: ToolAuditOutcome, risk: RiskLevel | null, detail: string, approvalCode?: string): void {
        const event: ToolAuditEvent = {
            at: this.clock(), agent_id: agentId, tool_id: toolId, outcome, risk_level: risk, detail,
            ...(approvalCode ? { approval_code: approvalCode } : {})
        };
        if (outcome !== 'allowed') this.logger.warn('tool-registry', { ...event, at: event.at.toISOString() });
        const sink = this.opts.audit;
        if (!sink) return;
        // La auditoría nunca habilita ni bloquea por sí misma: la decisión ya se tomó (fail-closed en el llamador).
        try {
            Promise.resolve(sink(event)).catch((err: unknown) => this.logger.error('tool-registry: auditoría no registrada', { error: errorMessage(err) }));
        } catch (err) {
            this.logger.error('tool-registry: auditoría no registrada', { error: errorMessage(err) });
        }
    }
}

// ---------------- Canales vía xManager (REQ-2026-021) ----------------

export const XMANAGER_DIAGNOSE_TOOL = 'xmanager_diagnose_channel';
export const XMANAGER_RESTART_TOOL = 'xmanager_restart_channel';

export interface ChannelRestartRequest {
    position: string;
    channelid: number;
    reason: string;
    humanOverride: boolean;
}

export interface XManagerToolHandlers {
    diagnose: (position: string, query: ChannelQuery) => Promise<unknown>;
    /** Responsable del cooldown de 15 min por (position, channelid). */
    restart: (req: ChannelRestartRequest) => Promise<unknown>;
}

/** Único punto de alta de las tools xmanager_*: valida la entrada antes de llegar al handler. */
export function registerXManagerTools(registry: Pick<ToolRegistry, 'register'>, h: XManagerToolHandlers): void {
    const parse = (input: unknown): { position: string; fields: Record<string, unknown> } => {
        const fields = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
        const raw = fields['position'];
        if (typeof raw !== 'string') throw new Error('position obligatoria (texto)');
        return { position: String(assertPosition(raw)), fields };
    };
    registry.register(XMANAGER_DIAGNOSE_TOOL, async ({ input }) => {
        const { position, fields } = parse(input);
        const { channelid, q } = fields;
        if (channelid !== undefined) {
            if (!isChannelId(channelid)) throw new Error('channelid inválido');
            return h.diagnose(position, { channelid });
        }
        if (!isChannelSearch(q)) throw new Error('q inválida (2..60 caracteres)');
        return h.diagnose(position, { q });
    });
    registry.register(XMANAGER_RESTART_TOOL, async ({ input, humanOverride }) => {
        const { position, fields } = parse(input);
        const { channelid, reason } = fields;
        if (!isChannelId(channelid)) throw new Error('channelid inválido');
        return h.restart({ position, channelid, reason: typeof reason === 'string' ? reason : '', humanOverride });
    });
}

/** Sink en memoria (tests / inspección). */
export function memoryAuditSink(): { events: ToolAuditEvent[]; sink: ToolAuditSink } {
    const events: ToolAuditEvent[] = [];
    return { events, sink: (e) => { events.push(e); } };
}

/** Persiste rechazos y ejecuciones de riesgo en agent_audit_log (fuente de la rutina auth-and-l2-sentinel de Cerverus). */
export function rosterAuditSink(store: Pick<RosterStore, 'claimMessage' | 'completeMessage'>): ToolAuditSink {
    return async (e) => {
        if (e.outcome === 'allowed') return;
        const messageId = `toolreg:${randomUUID()}`;
        await store.claimMessage({ message_id: messageId, sender_phone: null, input_text: `${e.agent_id} → ${e.tool_id}` });
        await store.completeMessage(messageId, {
            agent_name: e.agent_id,
            output_text: e.detail,
            duration_ms: 0,
            status: e.outcome.startsWith('denied_') ? 'unauthorized' : 'ok',
            metadata: { kind: 'tool_registry', ...e, at: e.at.toISOString() }
        });
    };
}

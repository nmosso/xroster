// Rutinas colaborativas de Tank N3 (REQ-2026-016 T-04 · RF-02). 100% deterministas (0 tokens).
//   work-order-pickup: reclama → diagnóstico L0 → propuesta con ficha de riesgo en RiskGate (jamás ejecuta cambios directos).
//   preventive-headend-check: umbrales de telemetría y degradación sostenida.
// Tank no tiene wo.create: las órdenes derivadas las abre Atlas a su pedido.
import type { RosterStore } from '../db/store';
import { COMPONENT_LABEL, NODES, type Component } from '../core/health';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize, truncate } from '../core/text';
import type { OrgCore } from '../org/core';
import type { RiskAnalysis } from '../org/riskGate';
import type { PrecheckResult, RoutineRunOutcome, RoutineScheduler } from '../org/routineScheduler';
import { ACTIVE_STATUSES, type WorkOrder, type WorkOrderSummary } from '../org/workOrderStore';
import type { MonitoringSource } from '../tools/monitoringSource';
import type { Atlas } from './atlas';
import { DAY_MS, HOUR_MS, PAUSED_REASON, RESOLVED_MARK, isPaused, lastComment, oneLine, plural, presentApproval } from './routineSupport';
import type { Tank, TankDiagnosis } from './tank';

const REPEAT_THRESHOLD = 3;
const REPEAT_WINDOW_MS = 7 * DAY_MS;
const DISK_MAX_PCT = 85;
const MEMORY_MAX_PCT = 90;
const SUSTAINED_MS = 6 * HOUR_MS;
/** Telemetría más vieja que esto no describe el estado actual del nodo. */
const METRICS_FRESH_SEC = 5 * 60;
const LIST_MAX = 200;
const SERVICE_STATE = /^(active|inactive|failed|activating|deactivating|unknown)$/m;

export interface TankRoutinesOptions {
    core: Pick<OrgCore, 'registry' | 'workOrders' | 'riskGate' | 'stores'>;
    store: Pick<RosterStore, 'getFlag' | 'listAlertStates'>;
    tank: Pick<Tank, 'inspect' | 'executeRestart'>;
    monitoring: Pick<MonitoringSource, 'listSnapshots'>;
    atlas: Pick<Atlas, 'openFor' | 'release'>;
    /** Envío al War Room vía Jarvis. */
    notify: (text: string) => Promise<void>;
    clock?: () => Date;
    logger?: Logger;
}

interface PreventiveFinding {
    signature: string;
    position: string;
    component: string;
    text: string;
}

interface PreventiveScan {
    findings: PreventiveFinding[];
    normalized: WorkOrderSummary[];
}

export class TankRoutines {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    private scan: PreventiveScan = { findings: [], normalized: [] };

    constructor(private readonly o: TankRoutinesOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        // Único efecto L1 disponible: se ejecuta solo vía RiskGate.confirm (Humano) y Tank revalida catálogo y destino.
        this.o.core.registry.register('ssh.xworker_action', async ({ input }) => {
            const payload = (input ?? {}) as Record<string, unknown>;
            if (payload['action'] !== 'restart_service') throw new Error(`acción fuera de catálogo: ${oneLine(String(payload['action']), 40)}`);
            return this.o.tank.executeRestart({ payload });
        });
        scheduler.register('tank', 'work-order-pickup', { deterministic: true, precheck: () => this.pickupPrecheck(), run: () => this.runPickup() });
        scheduler.register('tank', 'preventive-headend-check', { deterministic: true, precheck: () => this.preventivePrecheck(), run: () => this.runPreventive() });
    }

    // ---------------- work-order-pickup ----------------

    private async pickupPrecheck(): Promise<PrecheckResult> {
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        const open = await this.o.core.workOrders.countOpen('tank');
        return open > 0 ? { hasWork: true, context: { open } } : { hasWork: false, reason: 'sin work_orders abiertas para tank' };
    }

    private async runPickup(): Promise<RoutineRunOutcome> {
        const wo = await this.o.core.workOrders.claimNext('tank');
        if (!wo) return { llmInvoked: false, tokensUsed: 0, summary: 'la orden ya fue reclamada' };
        try {
            return { llmInvoked: false, tokensUsed: 0, summary: `${wo.code}: ${await this.attend(wo)}` };
        } catch (err) {
            await this.o.atlas.release(wo.code, 'tank', errorMessage(err));
            throw new Error(`${wo.code}: ${errorMessage(err)}`);
        }
    }

    private async attend(wo: WorkOrder): Promise<string> {
        const position = typeof wo.payload['tenant_position'] === 'string' ? wo.payload['tenant_position'] : null;
        if (!position) return this.block(wo, 'sin cabecera asociada: fuera del catálogo de diagnóstico L0, requiere intervención manual.');

        this.o.core.registry.authorize('tank', 'pg_xserver.tenants_ro');
        this.o.core.registry.authorize('tank', 'ssh.xworker_ro');
        const d = await this.o.tank.inspect(position);
        if (!d) return this.block(wo, `el tenant ${oneLine(position, 20)} no existe en public.tenants.`);
        const evidence = d.ssh.map((s) => `--- ${s.target.node} ${s.target.host}:${s.target.port}\n${s.output}`).join('\n');
        await this.o.core.workOrders.comment(wo.code, 'tank', truncate(neutralize(`🔎 Diagnóstico L0\n${d.report}\n${evidence}`)));
        await this.escalateRepeated(wo);

        const component = String(wo.payload['component'] ?? '');
        const isDown = d.health.some((h) => h.component === component && h.state === 'down');
        if (needsRestart(d, component, isDown)) return this.propose(wo, d, component);
        if (wo.payload['kind'] === 'preventive' || isDown) return this.block(wo, 'sin acción correctiva en el catálogo L1: requiere intervención manual.');
        return 'diagnóstico registrado, en observación';
    }

    private async block(wo: WorkOrder, reason: string): Promise<string> {
        await this.o.core.workOrders.updateStatus(wo.code, 'tank', 'blocked', reason);
        return `bloqueada — ${reason}`;
    }

    /** Propuesta formal: ficha de 5 dimensiones + rollback. La ejecución queda en manos del Humano. */
    private async propose(wo: WorkOrder, d: TankDiagnosis, service: string): Promise<string> {
        const { position } = d.tenant;
        const now = this.clock();
        const live = (await this.o.core.stores.riskApprovals.list({ status: 'pending', limit: LIST_MAX })).find((a) =>
            a.expires_at.getTime() >= now.getTime() && a.tool_id === 'ssh.xworker_action' && a.action_payload['service'] === service && a.action_payload['position'] === position);
        if (live) {
            await this.o.core.workOrders.comment(wo.code, 'tank', `Ya hay una propuesta vigente para ${service} en ${position}: ${live.code}. No se duplica.`);
            return `propuesta vigente ${live.code}`;
        }
        this.o.core.registry.authorize('tank', 'risk.request_approval');
        const r = await this.o.core.riskGate.execute({
            agentId: 'tank', toolId: 'ssh.xworker_action', workOrderId: wo.id, analysis: restartAnalysis(service, position),
            summary: neutralize(`Reiniciar ${service} en ${position} · ${oneLine(d.tenant.name ?? d.tenant.tenantid, 60)} — ${wo.code}`),
            input: {
                action: 'restart_service', service, position,
                rollback_plan: `Si el post-check de ${service} no queda activo: no reintentar, conservar la configuración previa (el reinicio no la modifica) y escalar a intervención manual sobre ${position}.`
            }
        });
        if (r.status !== 'awaiting_approval') throw new Error('el reinicio no puede ejecutarse sin aprobación');
        await this.o.core.workOrders.updateStatus(wo.code, 'tank', 'awaiting_risk_approval', `propuesta ${r.approval.code} (${r.approval.risk_level})`);
        await presentApproval({ registry: this.o.core.registry, notify: this.o.notify, now: this.clock(), logger: this.logger }, wo, r.approval);
        return `propuesta ${r.approval.code} (${r.approval.risk_level}) a Dirección`;
    }

    /** ≥3 incidentes similares en 7 días → análisis estructural a Shikamaru (una orden por ventana). */
    private async escalateRepeated(wo: WorkOrder): Promise<void> {
        const { tenant_position: position, component, source } = wo.payload;
        if (source !== 'sentinel' || typeof position !== 'string' || typeof component !== 'string') return;
        const since = this.clock().getTime() - REPEAT_WINDOW_MS;
        const recent = async (payload: Record<string, string>): Promise<WorkOrderSummary[]> =>
            (await this.o.core.workOrders.list({ payload: { ...payload, tenant_position: position, component }, limit: LIST_MAX })).filter((w) => w.created_at.getTime() >= since);
        const similar = await recent({ source: 'sentinel' });
        if (similar.length < REPEAT_THRESHOLD || (await recent({ kind: 'structural_analysis' })).length > 0) return;
        const label = COMPONENT_LABEL[component as Component] ?? component;
        const derived = await this.o.atlas.openFor('tank', {
            assignedTo: 'shikamaru', priority: 'P2', parentCode: wo.code, title: `Análisis estructural: ${label} de ${position} (${plural(similar.length, 'incidente', 'incidentes')} en 7 días)`,
            payload: { source: 'tank', kind: 'structural_analysis', tenant_position: position, component, related: similar.slice(0, 10).map((w) => w.code) }
        });
        if (derived) await this.o.core.workOrders.comment(wo.code, 'tank', `Falla repetitiva (${similar.length} en 7 días): análisis estructural derivado a shikamaru en ${derived.code}.`);
    }

    // ---------------- preventive-headend-check ----------------

    private async preventivePrecheck(): Promise<PrecheckResult> {
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        const now = this.clock().getTime();
        const findings: PreventiveFinding[] = [];
        /** Firmas con dato vigente: solo ellas pueden darse por normalizadas. */
        const observed = new Set<string>();
        const check = (position: string, component: string, metric: string, value: number | null, max: number): void => {
            if (value === null) return;
            const signature = `${position}:${component}:${metric}`;
            observed.add(signature);
            if (value > max) findings.push({ signature, position, component, text: `${metric} ${value}% (umbral ${max}%)` });
        };
        for (const snap of await this.o.monitoring.listSnapshots()) {
            for (const node of NODES) {
                const ts = Number(snap.hash[`${node}_ts`]);
                if (!Number.isFinite(ts) || now / 1000 - ts > METRICS_FRESH_SEC) continue;
                const m = parseMetrics(snap.hash[`${node}_metrics`]);
                check(snap.position, node, 'disco', pct(m['disk_pct']), DISK_MAX_PCT);
                check(snap.position, node, 'memoria', pct(m['ram_pct'] ?? m['mem_pct']), MEMORY_MAX_PCT);
            }
        }
        for (const a of await this.o.store.listAlertStates()) {
            const signature = `${a.tenant_position}:${a.component}:degradado`;
            observed.add(signature);
            const age = now - a.first_seen_at.getTime();
            if (a.state === 'degraded' && age > SUSTAINED_MS) {
                findings.push({ signature, position: a.tenant_position, component: a.component, text: `degradación sostenida hace ${Math.floor(age / HOUR_MS)} h — ${oneLine(a.last_detail ?? '', 100)}` });
            }
        }
        const firing = new Set(findings.map((f) => f.signature));
        const normalized: WorkOrderSummary[] = [];
        for (const wo of await this.activePreventive()) {
            const signature = String(wo.payload['signature']);
            if (firing.has(signature) || !observed.has(signature)) continue;
            if (!lastComment((await this.o.core.workOrders.get(wo.code))?.events ?? [], 'tank')?.startsWith(RESOLVED_MARK)) normalized.push(wo);
        }
        this.scan = { findings, normalized };
        return findings.length + normalized.length > 0
            ? { hasWork: true, context: { findings: findings.map((f) => f.signature), normalized: normalized.map((w) => w.code) } }
            : { hasWork: false, reason: 'cabeceras dentro de umbrales' };
    }

    private async activePreventive(): Promise<WorkOrderSummary[]> {
        return (await this.o.core.workOrders.list({ payload: { source: 'tank', kind: 'preventive' }, limit: LIST_MAX })).filter((w) => ACTIVE_STATUSES.includes(w.status));
    }

    private async runPreventive(): Promise<RoutineRunOutcome> {
        const { findings, normalized } = this.scan;
        const active = new Map((await this.activePreventive()).map((w) => [String(w.payload['signature']), w]));
        let opened = 0;
        for (const f of findings) {
            const existing = active.get(f.signature);
            if (existing) {
                await this.o.core.workOrders.comment(existing.code, 'tank', neutralize(`Persiste: ${f.text}`));
                continue;
            }
            await this.o.atlas.openFor('tank', {
                assignedTo: 'tank', priority: 'P2', title: `Preventivo: ${f.position} · ${COMPONENT_LABEL[f.component as Component] ?? f.component} · ${f.text}`,
                payload: { source: 'tank', kind: 'preventive', signature: f.signature, tenant_position: f.position, component: f.component, detail: neutralize(f.text) }
            });
            opened++;
        }
        for (const wo of normalized) await this.o.core.workOrders.comment(wo.code, 'tank', `${RESOLVED_MARK} NORMALIZADO · ${String(wo.payload['signature'])} volvió a estar dentro de umbral.`);
        return { llmInvoked: false, tokensUsed: 0, summary: `hallazgos ${findings.length} · órdenes nuevas ${opened} · normalizados ${normalized.length}` };
    }
}

/** Servicio del catálogo alcanzable por SSH y caído según systemd o según el heartbeat. */
function needsRestart(d: TankDiagnosis, component: string, isDown: boolean): boolean {
    if (!RESTARTABLE.has(component)) return false;
    const ssh = d.ssh.find((s) => s.target.node === component);
    if (!ssh || ssh.timedOut || ssh.code === null || ssh.code === 255) return false;
    const state = SERVICE_STATE.exec(ssh.output)?.[1];
    return state === 'failed' || state === 'inactive' || isDown;
}

const RESTARTABLE: ReadonlySet<string> = new Set(['xmanager', 'multicast', 'streamer']);

function restartAnalysis(service: string, position: string): RiskAnalysis {
    const onAir = service !== 'xmanager'; // multicast y streamer cortan la grilla completa del tenant
    return {
        impact: { level: onAir ? 'HIGH' : 'MEDIUM', note: onAir ? `corte momentáneo de la grilla de ${position}` : `panel de ${position} no disponible durante el reinicio` },
        reversibility: { level: 'LOW', note: 'el reinicio no modifica configuración ni datos' },
        exposure: { level: 'LOW', note: `alcance: un servicio de un tenant (${position})` },
        security: { level: 'LOW', note: 'sin cambios de credenciales, puertos ni permisos' },
        budget: { level: 'LOW', note: 'sin consumo LLM' }
    };
}

function parseMetrics(raw: string | undefined): Record<string, unknown> {
    try {
        const v: unknown = JSON.parse(raw ?? '{}');
        return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

function pct(v: unknown): number | null {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

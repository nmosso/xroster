// Cerverus — N2 CISO / Oficial de Seguridad (REQ-2026-016 T-02 · RF-04/RF-05/RF-06). 100% determinista (0 tokens) y estrictamente L0:
// audita, dictamina, abre work_orders y escala; jamás modifica infraestructura, firewall ni BD.
import type { JsonObject, RosterStore } from '../db/store';
import { SIGNATURES } from '../core/jarvis';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize } from '../core/text';
import type { OrgCore } from '../org/core';
import type { RiskApproval, SecurityVerdict } from '../org/riskApprovalStore';
import { DB_BACKUP_PROJECT_ID, findProject, templatesOf, type ReleaseCatalog } from '../org/releaseCatalog';
import type { PrecheckResult, RoutineRunOutcome, RoutineScheduler } from '../org/routineScheduler';
import type { ToolAuditOutcome } from '../org/toolRegistry';
import { isRoleId, type Priority, type RoleId } from '../org/types';
import { ACTIVE_STATUSES, type WorkOrderSummary } from '../org/workOrderStore';
import type { ProbeResult, SecurityProbes } from '../tools/securityProbes';
import { APPROVED_TEMPLATES } from '../tools/semaphoreClient';
import type { AuthFailureCounts } from '../web/auth';
import { DAY_MS, HOUR_MS, MIN_MS, RESOLVED_MARK, isPaused, lastComment, oneLine, readJsonFlag } from './routineSupport';

export const CERVERUS_AUDIT_FLAG = 'cerverus_last_audit';
export const CERVERUS_POSTURE_FLAG = 'cerverus_weekly_posture';
const STATE_FLAG = 'cerverus_sentinel_state';

const WINDOW_MS = 15 * MIN_MS;
/** Retraso máximo recuperable (reinicio, scheduler detenido, PAUSAR). */
const MAX_LOOKBACK_MS = DAY_MS;
const RATE_LIMIT_THRESHOLD = 3;
/** Una misma ráfaga de fuerza bruta no repite el P0 dentro de este plazo. */
const AUTH_P0_COOLDOWN_MS = HOUR_MS;
/** Una orden más vieja ya no representa el mismo incidente de accesos: se abre otra. */
const INCIDENT_ORDER_MS = DAY_MS;
const AUDIT_PAGE = 200;
const AUDIT_MAX_PAGES = 10;
const LIST_MAX = 200;
const MAX_LISTED = 5;

type DeniedOutcome = Extract<ToolAuditOutcome, 'denied_prohibited' | 'denied_rbac' | 'denied_unknown_tool'>;
interface DeniedEvent {
    id: string;
    at: number;
    agent: string;
    tool: string;
    l2: boolean;
}

interface SentinelState {
    /** Desde aquí debe volver a mirar el próximo tick (no avanza mientras haya un P0 sin entregar). */
    scan_from: number;
    /** id → instante: eventos ya asentados en una work_order / ya escalados. */
    reported: Record<string, number>;
    escalated: Record<string, number>;
    auth_reported_at: number;
    auth_p0_at: number;
}

interface Scan {
    state: SentinelState;
    since: number;
    /** Eventos sin asentar en work_order. */
    fresh: DeniedEvent[];
    /** Eventos L2 sin escalar. */
    toEscalate: DeniedEvent[];
    auth: AuthFailureCounts;
    authNew: boolean;
    authP0: boolean;
}

export interface CerverusAudit {
    generated_at: string;
    status: 'ok' | 'findings' | 'error';
    probes: { probe: string; status: string; detail: string }[];
    findings: { probe: string; severity: string; detail: string }[];
    errors: string[];
    work_orders: string[];
    l2_events_24h: number;
}

export interface CerverusPosture {
    generated_at: string;
    since: string;
    l2_events: number;
    rbac_denied: number;
    /** Contadores en memoria: desde el último arranque si fue hace menos de 7 días. */
    auth_401: number;
    auth_429: number;
    tls: string | null;
    open_findings: number;
    open_work_orders: number;
    verdicts: Partial<Record<SecurityVerdict, number>>;
}

export interface SecurityEvaluation {
    verdict: SecurityVerdict;
    findings: string[];
}

export interface CerverusOptions {
    core: Pick<OrgCore, 'org' | 'registry' | 'workOrders' | 'riskGate' | 'stores'>;
    store: Pick<RosterStore, 'getFlag' | 'setFlag' | 'listAudit'>;
    probes: SecurityProbes;
    /** Catálogo de releases: sin él, todo pipeline se veta (fail-closed). */
    catalog?: ReleaseCatalog;
    /** Hook de WebAuth: 401/429 de login en la ventana. */
    authFailures: (windowMs: number) => AuthFailureCounts;
    /** Envío al War Room vía Jarvis (Messenger con guardrail de destino). */
    notify: (text: string) => Promise<void>;
    authFailThreshold?: number;
    authP0Threshold?: number;
    clock?: () => Date;
    logger?: Logger;
}

const ZERO = { llmInvoked: false, tokensUsed: 0 } as const;

export class Cerverus {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    private readonly authFail: number;
    private readonly authP0: number;
    private scan: Scan | null = null;
    private exposure: { results: ProbeResult[]; errors: string[]; resolved: WorkOrderSummary[]; audit: CerverusAudit } | null = null;

    constructor(private readonly o: CerverusOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
        this.authFail = o.authFailThreshold ?? 10;
        this.authP0 = o.authP0Threshold ?? 20;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        scheduler.register('cerverus', 'auth-and-l2-sentinel', { deterministic: true, precheck: () => this.authPrecheck(), run: () => this.runAuth() });
        scheduler.register('cerverus', 'tls-and-exposure-audit', { deterministic: true, precheck: () => this.exposurePrecheck(), run: () => this.runExposure() });
        scheduler.register('cerverus', 'weekly-security-posture', { deterministic: true, precheck: () => this.posturePrecheck(), run: () => this.runPosture() });
    }

    // ---------------- Dictamen automático HIGH (RF-06) ----------------

    /** Handler de RiskGate.onHighRisk. */
    async review(a: RiskApproval): Promise<void> {
        const { verdict, findings } = this.evaluate(a);
        const notes = findings.length > 0 ? `Dictamen automático: ${findings.join(' · ')}` : 'Dictamen automático: sin hallazgos; plan de rollback presente.';
        await this.o.core.riskGate.attachSecurityReview(a.code, 'cerverus', { verdict, notes, findings });
    }

    /** Evaluación determinista. Los hallazgos nombran la ubicación, nunca el contenido sensible. */
    evaluate(a: Pick<RiskApproval, 'agent_id' | 'tool_id' | 'work_order_id' | 'summary' | 'action_payload' | 'risk_analysis'>): SecurityEvaluation {
        const veto: string[] = [];
        const notes: string[] = [];
        const spec = this.o.core.registry.spec(a.tool_id);
        const allowed = isRoleId(a.agent_id) && this.o.core.org.roles[a.agent_id].allowedTools.includes(a.tool_id);
        if (!spec || spec.minRiskLevel === 'PROHIBITED' || !allowed) veto.push(`herramienta fuera de norma para ${oneLine(a.agent_id, 40)}: ${oneLine(a.tool_id, 60)}`);

        const leaves: Leaf[] = [];
        const complete = collectLeaves(a.action_payload, 'action_payload', leaves) && collectLeaves(a.risk_analysis, 'risk_analysis', leaves);
        leaves.push({ path: 'summary', key: '', value: a.summary });
        if (!complete) veto.push('action_payload demasiado grande o anidado para auditarse');
        for (const leaf of leaves) {
            if (SECRET_KEY.test(leaf.key) || SECRET_VALUE.some((re) => re.test(leaf.value))) veto.push(`posible secreto o credencial en ${oneLine(leaf.path, 80)}`);
            if (DESTRUCTIVE.some((re) => re.test(leaf.value))) veto.push(`contenido destructivo o encadenado en ${oneLine(leaf.path, 80)}`);
        }

        const rollback = rollbackPlan(a.action_payload) || rollbackPlan(a.risk_analysis);
        if (!rollback) veto.push('falta rollback_plan');
        else if (rollback.length < MIN_ROLLBACK_CHARS) notes.push('rollback_plan poco detallado');
        for (const [dim, label] of [['security', 'seguridad'], ['reversibility', 'reversibilidad'], ['exposure', 'exposición']] as const) {
            if ((a.risk_analysis[dim] as { level?: unknown } | undefined)?.level === 'HIGH') notes.push(`dimensión de ${label} declarada HIGH`);
        }
        const templateId = a.tool_id.startsWith('deploy.') ? a.action_payload['template_id'] : undefined;
        if (templateId !== undefined) {
            // REQ-2026-017 §1: énfasis propio en red y flota completa, sin depender de la ficha que declara Skipper.
            const t = typeof templateId === 'number' ? APPROVED_TEMPLATES[templateId] : undefined;
            if (!t) veto.push('template de Semaphore fuera del inventario aprobado');
            else if (t.kind === 'network') notes.push(`cambio de red/firewall (${t.name}): verificar acceso de gestión antes y después`);
            else if (t.fleet) notes.push(`despliegue sobre flota completa (${t.name})`);
        }
        if (a.tool_id.startsWith('deploy.') && a.action_payload['steps'] !== undefined) this.reviewSteps(a.action_payload['steps'], a.tool_id === 'deploy.execute', veto, notes);
        if (!a.work_order_id) notes.push('solicitud sin work_order vinculada');

        const findings = [...new Set([...veto, ...notes])];
        return { verdict: veto.length > 0 ? 'VETO_REQUIRES_HUMAN_OVERRIDE' : notes.length > 0 ? 'PASS_WITH_NOTES' : 'PASS', findings };
    }

    /** Pipeline (REQ-2026-020): cada paso debe ser del catálogo y todo cambio sobre xserverdb va precedido por su backup. */
    private reviewSteps(steps: unknown, deploying: boolean, veto: string[], notes: string[]): void {
        if (!Array.isArray(steps) || steps.length === 0) {
            veto.push('pipeline sin pasos válidos');
            return;
        }
        let backedUp = false;
        for (const raw of steps as unknown[]) {
            const step = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
            const project = this.o.catalog ? findProject(this.o.catalog, String(step['project_id'])) : undefined;
            const templateId = step['template_id'];
            if (!project || typeof templateId !== 'number' || !templatesOf(project).includes(templateId)) {
                veto.push(`paso fuera del catálogo de releases: ${oneLine(String(step['project_id'] ?? 'sin dato'), 60)}`);
                continue;
            }
            if (project.id === DB_BACKUP_PROJECT_ID) backedUp = true;
            else if (deploying && project.requiresDbBackup && !backedUp) veto.push(`${project.id} sin backup preventivo previo`);
            const t = APPROVED_TEMPLATES[templateId];
            if (t?.kind === 'network') notes.push(`cambio de red/firewall (${t.name}): verificar acceso de gestión antes y después`);
            else if (project.supportsTenantLimit && step['limit'] === null) notes.push(`despliegue sobre flota completa (${project.name})`);
        }
    }

    // ---------------- auth-and-l2-sentinel (RF-04) ----------------

    private async authPrecheck(): Promise<PrecheckResult> {
        this.o.core.registry.authorize('cerverus', 'audit.read_logs');
        this.o.core.registry.authorize('cerverus', 'security.check_auth_failures');
        const now = this.clock().getTime();
        const state = await this.loadState(now);
        const since = Math.max(now - MAX_LOOKBACK_MS, Math.min(now - WINDOW_MS, state.scan_from));
        const events = await this.deniedSince(since);
        const auth = this.o.authFailures(WINDOW_MS);
        const total = auth.unauthorized + auth.rate_limited;
        const spike = auth.unauthorized >= this.authFail || auth.rate_limited >= RATE_LIMIT_THRESHOLD || total >= this.authP0;
        this.scan = {
            state, since, auth,
            fresh: events.filter((e) => !(e.id in state.reported)),
            toEscalate: events.filter((e) => e.l2 && !(e.id in state.escalated)),
            authNew: spike && (auth.last_at?.getTime() ?? 0) > state.auth_reported_at,
            authP0: total >= this.authP0 && now - state.auth_p0_at >= AUTH_P0_COOLDOWN_MS
        };
        const s = this.scan;
        return s.fresh.length > 0 || s.toEscalate.length > 0 || s.authNew || s.authP0
            ? { hasWork: true, context: { events: s.fresh.length, l2: s.toEscalate.length, auth_401: auth.unauthorized, auth_429: auth.rate_limited } }
            : { hasWork: false, reason: 'sin eventos L2, rechazos RBAC ni picos de 401/429' };
    }

    private async runAuth(): Promise<RoutineRunOutcome> {
        const s = this.scan!;
        const now = this.clock().getTime();
        const codes: string[] = [];
        const groups = new Map<string, DeniedEvent[]>();
        for (const e of s.fresh) groups.set(`${e.l2 ? 'l2' : 'rbac'}|${e.agent}|${e.tool}`, [...(groups.get(`${e.l2 ? 'l2' : 'rbac'}|${e.agent}|${e.tool}`) ?? []), e]);
        for (const list of groups.values()) {
            const { agent, tool, l2 } = list[0]!;
            const what = `${oneLine(agent, 40)} → ${oneLine(tool, 60)}`;
            codes.push(await this.openOrComment({
                kind: l2 ? 'l2_violation' : 'rbac_denied', signature: `${agent}|${tool}`, assignedTo: 'atlas', priority: 'P1', maxAgeMs: INCIDENT_ORDER_MS,
                title: `${l2 ? 'Intento L2 bloqueado' : 'Rechazo RBAC'}: ${what}`,
                payload: { agent, tool, events: list.length, first_at: new Date(list[0]!.at).toISOString() },
                comment: `${list.length} evento(s) nuevo(s): ${what}`
            }));
            for (const e of list) s.state.reported[e.id] = e.at;
            await this.saveState(s.state, now);
        }
        if (s.authNew) {
            const detail = `${s.auth.unauthorized} × 401 y ${s.auth.rate_limited} × 429 en 15 min`;
            codes.push(await this.openOrComment({
                kind: 'auth_failures', signature: 'cpanel-roster', assignedTo: 'tank', priority: 'P1', maxAgeMs: INCIDENT_ORDER_MS,
                title: 'Pico de accesos fallidos en cpanel-roster', comment: `Continúa: ${detail}`,
                payload: { detail, unauthorized: s.auth.unauthorized, rate_limited: s.auth.rate_limited, top_ips: s.auth.top_ips }
            }));
            s.state.auth_reported_at = s.auth.last_at?.getTime() ?? now;
        }

        const p0 = s.toEscalate.length > 0 || s.authP0;
        let queued = false;
        if (p0 && (await isPaused(this.o.store))) {
            queued = true; // kill-switch: se reintenta en cada tick hasta REANUDAR
        } else if (p0) {
            try {
                this.o.core.registry.authorize('cerverus', 'whatsapp.escalate_p0_security');
                await this.o.notify(this.p0Message(s, codes));
            } catch (err) {
                await this.saveState({ ...s.state, scan_from: s.since }, now);
                throw new Error(`escalamiento P0 sin entregar (se reintenta): ${errorMessage(err)}`);
            }
            for (const e of s.toEscalate) s.state.escalated[e.id] = e.at;
            if (s.authP0) s.state.auth_p0_at = now;
        }
        s.state.scan_from = queued ? s.since : now;
        await this.saveState(s.state, now);
        const parts = [`eventos ${s.fresh.length}`, `401: ${s.auth.unauthorized}`, `429: ${s.auth.rate_limited}`];
        if (codes.length > 0) parts.push(`órdenes: ${[...new Set(codes)].join(', ')}`);
        if (p0) parts.push(queued ? 'P0 en cola por PAUSAR' : 'P0 escalado al War Room');
        return { ...ZERO, summary: parts.join(' · ') };
    }

    private p0Message(s: Scan, codes: string[]): string {
        const lines = [`${SIGNATURES.jarvis} → Dirección`, '🚨 *Cerverus* · P0 de seguridad'];
        const byWhat = new Map<string, number>();
        for (const e of s.toEscalate) {
            const what = `${oneLine(e.agent, 40)} → ${oneLine(e.tool, 60)}`;
            byWhat.set(what, (byWhat.get(what) ?? 0) + 1);
        }
        for (const [what, n] of [...byWhat].slice(0, MAX_LISTED)) lines.push(`• Intento L2 bloqueado: ${what}${n > 1 ? ` (×${n})` : ''}`);
        if (byWhat.size > MAX_LISTED) lines.push(`• +${byWhat.size - MAX_LISTED} más`);
        if (s.authP0) {
            const ips = s.auth.top_ips.map((t) => `${t.ip} (${t.count})`).join(', ');
            lines.push(`• Fuerza bruta en cpanel-roster: ${s.auth.unauthorized} × 401 · ${s.auth.rate_limited} × 429 en 15 min${ips ? ` · origen: ${ips}` : ''}`);
        }
        if (codes.length > 0) lines.push(`• Work orders: ${[...new Set(codes)].join(', ')}`);
        return neutralize(lines.join('\n'));
    }

    private async loadState(now: number): Promise<SentinelState> {
        const s = await readJsonFlag<Partial<SentinelState>>(this.o.store, STATE_FLAG);
        return {
            scan_from: s?.scan_from ?? now - WINDOW_MS, reported: s?.reported ?? {}, escalated: s?.escalated ?? {},
            auth_reported_at: s?.auth_reported_at ?? 0, auth_p0_at: s?.auth_p0_at ?? 0
        };
    }

    private async saveState(s: SentinelState, now: number): Promise<void> {
        const prune = (m: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(m).filter(([, at]) => at >= now - MAX_LOOKBACK_MS));
        await this.o.store.setFlag(STATE_FLAG, JSON.stringify({ ...s, reported: prune(s.reported), escalated: prune(s.escalated) }));
    }

    /** Rechazos del ToolRegistry en agent_audit_log, en orden cronológico. */
    private async deniedSince(since: number): Promise<DeniedEvent[]> {
        const out: DeniedEvent[] = [];
        for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
            const { rows } = await this.o.store.listAudit({ status: 'unauthorized', search: 'toolreg:', limit: AUDIT_PAGE, offset: page * AUDIT_PAGE });
            let reachedOld = rows.length < AUDIT_PAGE;
            for (const r of rows) {
                const m = r.metadata;
                const outcome = m['outcome'] as DeniedOutcome;
                const parsed = Date.parse(String(m['at'] ?? ''));
                const at = Number.isNaN(parsed) ? r.created_at.getTime() : parsed;
                if (at < since) { reachedOld = true; continue; }
                if (m['kind'] !== 'tool_registry' || !DENIED.includes(outcome)) continue;
                out.push({ id: r.message_id, at, agent: String(m['agent_id'] ?? ''), tool: String(m['tool_id'] ?? ''), l2: outcome === 'denied_prohibited' });
            }
            if (reachedOld) break;
        }
        return out.sort((a, b) => a.at - b.at);
    }

    // ---------------- tls-and-exposure-audit (RF-05) ----------------

    private async exposurePrecheck(): Promise<PrecheckResult> {
        const p = this.o.probes;
        const checks: [label: string, tool: string, probe: () => Promise<ProbeResult>][] = [
            ['tls', 'security.check_tls', p.tls], ['internal_403', 'security.check_http_headers', p.internal],
            ['env_perms', 'audit.read_logs', p.envPerms], ['db_role', 'security.check_db_privileges_ro', p.dbRole]
        ];
        const results: ProbeResult[] = [];
        const errors: string[] = [];
        for (const [label, tool, probe] of checks) {
            try {
                this.o.core.registry.authorize('cerverus', tool);
                results.push(await probe());
            } catch (err) {
                errors.push(`${label}: ${oneLine(errorMessage(err))}`);
            }
        }
        const now = this.clock();
        const findings = results.filter((r) => r.status === 'finding');
        const resolved: WorkOrderSummary[] = [];
        for (const r of results.filter((x) => x.status === 'ok')) {
            const wo = await this.findActive('exposure', r.probe);
            if (wo && !(await this.markedResolved(wo))) resolved.push(wo);
        }
        const audit: CerverusAudit = {
            generated_at: now.toISOString(), status: findings.length > 0 ? 'findings' : errors.length > 0 ? 'error' : 'ok',
            probes: results.map((r) => ({ probe: r.probe, status: r.status, detail: neutralize(r.detail) })),
            findings: findings.map((r) => ({ probe: r.probe, severity: r.severity ?? 'high', detail: neutralize(r.detail) })),
            errors, work_orders: [], l2_events_24h: (await this.deniedSince(now.getTime() - DAY_MS)).filter((e) => e.l2).length
        };
        this.exposure = { results, errors, resolved, audit };
        // El corte se persiste siempre: sin hallazgos también es información para el digest.
        await this.o.store.setFlag(CERVERUS_AUDIT_FLAG, JSON.stringify(audit));
        return findings.length + errors.length + resolved.length > 0
            ? { hasWork: true, context: { findings: findings.map((r) => r.probe), errors } }
            : { hasWork: false, reason: 'superficie expuesta en norma' };
    }

    private async runExposure(): Promise<RoutineRunOutcome> {
        const { results, errors, resolved, audit } = this.exposure!;
        for (const r of results.filter((x) => x.status === 'finding')) {
            audit.work_orders.push(await this.openOrComment({
                kind: 'exposure', signature: r.probe, assignedTo: 'tank', priority: r.severity === 'critical' ? 'P1' : 'P2',
                title: `Seguridad: ${oneLine(neutralize(r.detail), 180)}`, payload: { detail: neutralize(r.detail), severity: r.severity, metrics: r.metrics }
            }));
        }
        for (const wo of resolved) await this.o.core.workOrders.comment(wo.code, 'cerverus', `${RESOLVED_MARK} RESUELTO · el control ${String(wo.payload['signature'])} volvió a estar en norma. Verificar y cerrar la orden.`);
        await this.o.store.setFlag(CERVERUS_AUDIT_FLAG, JSON.stringify(audit));
        if (errors.length > 0) throw new Error(`controles sin evaluar: ${errors.join(' · ')}`);
        return { ...ZERO, summary: `hallazgos ${audit.findings.length} · resueltos ${resolved.length}${audit.work_orders.length > 0 ? ` · órdenes: ${audit.work_orders.join(', ')}` : ''}` };
    }

    // ---------------- weekly-security-posture ----------------

    private async posturePrecheck(): Promise<PrecheckResult> {
        const p = await this.posture();
        await this.o.store.setFlag(CERVERUS_POSTURE_FLAG, JSON.stringify(p));
        const activity = p.l2_events + p.rbac_denied + p.auth_401 + p.auth_429 + p.open_findings + p.open_work_orders + Object.keys(p.verdicts).length;
        return activity > 0 ? { hasWork: true } : { hasWork: false, reason: 'semana sin hallazgos ni desvíos' };
    }

    private async runPosture(): Promise<RoutineRunOutcome> {
        const p = await this.posture();
        await this.o.store.setFlag(CERVERUS_POSTURE_FLAG, JSON.stringify(p));
        const verdicts = Object.entries(p.verdicts).map(([v, n]) => `${v} ${n}`).join(', ') || 'ninguno';
        return { ...ZERO, summary: `7 días · L2 ${p.l2_events} · RBAC ${p.rbac_denied} · 401 ${p.auth_401} · 429 ${p.auth_429} · TLS: ${p.tls ?? 'sin dato'} · dictámenes: ${verdicts} · órdenes abiertas ${p.open_work_orders}` };
    }

    private async posture(): Promise<CerverusPosture> {
        const now = this.clock().getTime();
        const since = now - 7 * DAY_MS;
        const [events, approvals, audit, orders] = await Promise.all([
            this.deniedSince(since), this.o.core.stores.riskApprovals.list({ limit: LIST_MAX }),
            readJsonFlag<CerverusAudit>(this.o.store, CERVERUS_AUDIT_FLAG), this.o.core.workOrders.list({ payload: { source: 'cerverus' }, limit: LIST_MAX })
        ]);
        const auth = this.o.authFailures(7 * DAY_MS);
        const verdicts: CerverusPosture['verdicts'] = {};
        for (const a of approvals) {
            const v = a.security_review?.verdict;
            if (v && a.created_at.getTime() >= since) verdicts[v] = (verdicts[v] ?? 0) + 1;
        }
        return {
            generated_at: new Date(now).toISOString(), since: new Date(since).toISOString(),
            l2_events: events.filter((e) => e.l2).length, rbac_denied: events.filter((e) => !e.l2).length,
            auth_401: auth.unauthorized, auth_429: auth.rate_limited,
            tls: audit?.probes.find((x) => x.probe === 'tls')?.detail ?? null, open_findings: audit?.findings.length ?? 0,
            open_work_orders: orders.filter((w) => ACTIVE_STATUSES.includes(w.status)).length, verdicts
        };
    }

    // ---------------- work_orders deduplicadas ----------------

    private async findActive(kind: string, signature: string, maxAgeMs = Infinity): Promise<WorkOrderSummary | undefined> {
        const now = this.clock().getTime();
        return (await this.o.core.workOrders.list({ payload: { source: 'cerverus', kind, signature }, limit: LIST_MAX }))
            .find((w) => ACTIVE_STATUSES.includes(w.status) && now - w.created_at.getTime() <= maxAgeMs);
    }

    private async markedResolved(wo: WorkOrderSummary): Promise<boolean> {
        const detail = await this.o.core.workOrders.get(wo.code);
        return lastComment(detail?.events ?? [], 'cerverus')?.startsWith(RESOLVED_MARK) ?? false;
    }

    /** Una orden activa por (kind, signature): si ya existe se comenta (o se calla si no hay novedad) en lugar de duplicar. */
    private async openOrComment(r: {
        kind: string; signature: string; assignedTo: RoleId; priority: Priority; title: string; payload: JsonObject; comment?: string; maxAgeMs?: number;
    }): Promise<string> {
        const active = await this.findActive(r.kind, r.signature, r.maxAgeMs);
        if (active) {
            const text = r.comment ?? ((await this.markedResolved(active)) ? `⚠️ El hallazgo reaparece: ${String(r.payload['detail'] ?? r.title)}` : null);
            if (text) await this.o.core.workOrders.comment(active.code, 'cerverus', neutralize(text));
            return active.code;
        }
        const wo = await this.o.core.workOrders.create({
            createdBy: 'cerverus', assignedTo: r.assignedTo, priority: r.priority, title: neutralize(oneLine(r.title, 200)).slice(0, 200),
            payload: { source: 'cerverus', kind: r.kind, signature: r.signature, ...r.payload }
        });
        this.logger.warn('cerverus: hallazgo de seguridad', { code: wo.code, kind: r.kind });
        return wo.code;
    }
}

// ---------------- Reglas del dictamen ----------------

const DENIED: readonly DeniedOutcome[] = ['denied_prohibited', 'denied_rbac', 'denied_unknown_tool'];
const MIN_ROLLBACK_CHARS = 20;
const MAX_LEAVES = 500;
const MAX_DEPTH = 12;
const MAX_LEAF_CHARS = 20_000;

const SECRET_KEY = /pass(word|wd|phrase)?$|contrase|secret|(^|[_-])token$|[a-z]Token$|^token|api[_-]?key|private[_-]?key|credential|authorization/i;
const SECRET_VALUE: readonly RegExp[] = [
    /-----BEGIN [A-Z ]*PRIVATE KEY/,
    /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16})/,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./,
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    /(password|passwd|pwd|contraseña|secret|token|api[_-]?key)["']?\s*[=:]\s*["']?[^\s"']{4,}/i,
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:[^\s@/]+@/i
];
const DESTRUCTIVE: readonly RegExp[] = [
    /\brm\s+-[a-z]*[rf]/i, /\b(drop|truncate)\s+(table|database|schema|role|user)\b/i, /\btruncate\s+public\./i, /\bdelete\s+from\b/i,
    /\biptables\s+(-F|--flush)\b/i, /\bufw\s+disable\b/i, /\bchmod\s+(-R\s+)?[0-7]?777\b/i, /\|\s*(ba|z)?sh\b/i, /\bmkfs|\bdd\s+if=/i,
    /\bpush\b.*(--force\b|-f\b|--mirror\b)/i, /\bqm\s+destroy\b/i
];
const EMPTY_ROLLBACK = /^(n\/?a|no aplica|ningun[oa]?|none|sin rollback|no|-+|\.+)$/i;

interface Leaf {
    path: string;
    key: string;
    value: string;
}

/** Hojas string del objeto; false si excede los límites (no se puede afirmar que esté limpio). */
function collectLeaves(value: unknown, path: string, out: Leaf[], key = '', depth = 0): boolean {
    if (depth > MAX_DEPTH || out.length > MAX_LEAVES) return false;
    if (typeof value === 'string') {
        if (value.length > 0) out.push({ path, key, value });
        return value.length <= MAX_LEAF_CHARS;
    }
    if (typeof value !== 'object' || value === null) return true;
    return Object.entries(value).every(([k, v]) => collectLeaves(v, `${path}.${k}`, out, Array.isArray(value) || SECRET_KEY.test(key) ? key : k, depth + 1));
}

function rollbackPlan(o: JsonObject): string {
    const plan = typeof o['rollback_plan'] === 'string' ? o['rollback_plan'].trim() : '';
    return EMPTY_ROLLBACK.test(plan) ? '' : plan;
}

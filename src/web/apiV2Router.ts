// API REST v2 (REQ-2026-014 §6 · T-09 + REQ-2026-015 RF-05 · T-06): thin controllers sobre el núcleo organizacional.
// Misma sesión fail-closed que cpanel-roster (WebAuth): sin credenciales configuradas → 503; sin sesión → 401.
// Mutaciones: además Origin == Host obligatorio (403) y Content-Type application/json (415).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { clampLimit } from '../db/store';
import { SIGNATURES } from '../core/jarvis';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import type { OrgCore } from '../org/core';
import { DEFAULT_RELEASE_SCOPE, InvalidReleaseError, createReleaseOrder, type ReleaseScope } from '../org/releaseOrders';
import type { RiskDecisionOutcome } from '../org/riskGate';
import { decisionMessage } from '../org/riskMessages';
import type { StaffBudgetPatch } from '../org/staffStore';
import { PROVIDERS, isPriority, isRoleId, type ProviderName } from '../org/types';
import { isWorkOrderStatus } from '../org/workOrderStore';
import type { Session, WebAuth } from './auth';
import { DEFAULT_MAX_BODY, HttpError, asObject, assertSameOrigin, readJson, sendJson } from './apiRouter';

export interface ApiV2Deps {
    auth: WebAuth;
    core: OrgCore;
    /** Aviso al War Room (EvolutionClient con guardrail de destino). */
    notify: (text: string) => Promise<void>;
    /** Alcance de releases; por defecto, el inventario aprobado de Semaphore. */
    releases?: ReleaseScope;
    clock?: () => Date;
    logger?: Logger;
    maxBodyBytes?: number;
}

const WO_CODE_RE = /^WO-\d{4,6}$/;
const RK_CODE_RE = /^RK-\d{4,6}$/;
const RECENT_ALERTS = 20;
/** CHECK de budget_policies.emergency_reserve_pct (sql/002); el mínimo lo fija la reserva del organigrama. */
const MAX_RESERVE_PCT = 50;
const MAX_SHARE_PCT = 80;

/** Decisiones que no resolvieron la aprobación → error HTTP. */
const DECISION_ERRORS: Partial<Record<RiskDecisionOutcome, [status: number, code: string]>> = {
    not_found: [404, 'risk_approval_not_found'],
    not_pending: [409, 'not_pending'],
    security_review_required: [409, 'security_review_required'],
    veto_override_required: [409, 'veto_override_required'],
    expired: [410, 'expired']
};

function intParam(v: string | null, def: number): number {
    if (v === null || v.trim() === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
}

function optionalAgent(url: URL, name: string): string | undefined {
    const v = (url.searchParams.get(name) ?? '').trim();
    if (!v) return undefined;
    if (!isRoleId(v)) throw new HttpError(400, `invalid_${name}`);
    return v;
}

function codeParam(raw: string | undefined, re: RegExp): string {
    let code: string;
    try {
        code = decodeURIComponent(raw ?? '').trim().toUpperCase();
    } catch {
        throw new HttpError(400, 'invalid_code');
    }
    if (!re.test(code)) throw new HttpError(400, 'invalid_code');
    return code;
}

/** Porcentaje finito dentro de rango con hasta 2 decimales (NUMERIC(5,2)). */
function isPct(v: unknown, min: number, max: number): v is number {
    return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && Math.round(v * 100) / 100 === v;
}

function isTokenLimit(v: unknown): v is number {
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

type Method = 'GET' | 'PUT' | 'POST';
type Handler = (ctx: { req: IncomingMessage; res: ServerResponse; url: URL; session: Session; params: string[] }) => Promise<void>;

export function createApiV2Router(d: ApiV2Deps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    const clock = d.clock ?? (() => new Date());
    const logger = d.logger ?? silentLogger;
    const maxBody = d.maxBodyBytes ?? DEFAULT_MAX_BODY;
    const { core } = d;
    const routes: { method: Method; pattern: RegExp; handler: Handler }[] = [];
    const on = (method: Method, pattern: RegExp, handler: Handler): void => { routes.push({ method, pattern, handler }); };
    const body = async (req: IncomingMessage): Promise<Record<string, unknown>> => asObject(await readJson(req, maxBody));

    /** Techo de la suma de cuotas: 100 − la mayor reserva vigente (80% con la reserva estándar del 20%). */
    async function shareCapPct(override?: { provider: ProviderName; reservePct: number }): Promise<number> {
        let reserve = core.org.budget.emergencyReservePct;
        for (const p of PROVIDERS) {
            const pct = override?.provider === p ? override.reservePct : (await core.stores.budget.getPolicy(p))?.emergency_reserve_pct;
            reserve = Math.max(reserve, pct ?? 0);
        }
        return round2(100 - reserve);
    }

    // ---------------- Organización ----------------
    on('GET', /^\/api\/v2\/org$/, async ({ res }) => {
        const org = core.org;
        sendJson(res, 200, {
            generated_at: clock().toISOString(),
            share_cap_pct: await shareCapPct(),
            org_chart: {
                version: org.version,
                name: org.name,
                budget: org.budget,
                limits: org.limits,
                roles: org.roleIds.map((id) => {
                    const r = org.roles[id];
                    return {
                        id: r.id, display_name: r.displayName, level: r.level, title: r.title, reports_to: r.reportsTo,
                        can_delegate_to: r.canDelegateTo, budget_share_pct: r.budgetSharePct, preferred_provider: r.preferredProvider,
                        max_risk_autonomous: r.maxRiskAutonomous, max_llm_turns: r.maxLlmTurns, skills: r.skills, allowed_tools: r.allowedTools,
                        routines: r.routines.map((rt) => ({ id: rt.id, trigger: rt.trigger, every_ms: rt.everyMs, at: rt.at, days: rt.days, priority: rt.priority, precheck: rt.precheck })),
                        role_hash: r.hash
                    };
                })
            },
            staff_profiles: await core.stores.staff.list(),
            skills: Object.values(org.skills).map((s) => ({ id: s.id, name: s.name, owners: s.owners, max_risk: s.maxRisk, description: s.description }))
        });
    });

    on('PUT', /^\/api\/v2\/org\/staff\/([^/]+)\/budget$/, async ({ req, res, session, params }) => {
        const b = await body(req);
        const agentId = params[0];
        if (!isRoleId(agentId)) throw new HttpError(400, 'invalid_agentId');
        const patch: StaffBudgetPatch = {};
        const share = b['budget_share_pct'];
        const status = b['status'];
        if (share !== undefined) {
            if (!isPct(share, 0, MAX_SHARE_PCT)) throw new HttpError(400, 'invalid_budget_share_pct');
            patch.budget_share_pct = share;
        }
        if (status !== undefined) {
            if (status !== 'active' && status !== 'paused') throw new HttpError(400, 'invalid_status');
            patch.status = status;
        }
        if (share === undefined && status === undefined) throw new HttpError(400, 'empty_patch');
        const capPct = await shareCapPct();
        const r = await core.stores.staff.updateBudget(agentId, patch, capPct);
        if (!r.ok) {
            if (r.reason === 'not_found') throw new HttpError(404, 'staff_not_found');
            sendJson(res, 400, { error: 'budget_cap_exceeded', total_share_pct: r.total_share_pct, cap_pct: capPct });
            return;
        }
        logger.info('cpanel-roster: cuota de funcionario', { agent: agentId, ...patch, user: session.user });
        const staff = (await core.stores.staff.list()).find((p) => p.agent_id === agentId) ?? null;
        sendJson(res, 200, { staff, total_share_pct: r.total_share_pct, cap_pct: capPct });
    });

    // ---------------- Work orders y rutinas ----------------
    on('GET', /^\/api\/v2\/work-orders$/, async ({ res, url }) => {
        const assignedTo = optionalAgent(url, 'assignedTo');
        const status = (url.searchParams.get('status') ?? '').trim();
        if (status && !isWorkOrderStatus(status)) throw new HttpError(400, 'invalid_status');
        const priority = (url.searchParams.get('priority') ?? '').trim();
        if (priority && !isPriority(priority)) throw new HttpError(400, 'invalid_priority');
        const limit = clampLimit(intParam(url.searchParams.get('limit'), 50));
        const workOrders = await core.workOrders.list({
            limit,
            ...(assignedTo ? { assignedTo } : {}),
            ...(status && isWorkOrderStatus(status) ? { status } : {}),
            ...(priority && isPriority(priority) ? { priority } : {})
        });
        sendJson(res, 200, { limit, work_orders: workOrders });
    });

    on('GET', /^\/api\/v2\/work-orders\/([^/]+)$/, async ({ res, params }) => {
        const code = codeParam(params[0], WO_CODE_RE);
        const detail = await core.workOrders.get(code);
        if (!detail) throw new HttpError(404, 'work_order_not_found');
        sendJson(res, 200, { work_order: detail.order, events: detail.events });
    });

    on('POST', /^\/api\/v2\/releases$/, async ({ req, res, session }) => {
        const b = await body(req);
        try {
            const wo = await createReleaseOrder(core.workOrders, d.releases ?? DEFAULT_RELEASE_SCOPE, { requestedBy: session.user, channel: 'cpanel' }, {
                template_id: b['template_id'], rollback_plan: b['rollback_plan'], title: b['title'], smoke_test_url: b['smoke_test_url'], message: b['message']
            });
            logger.info('cpanel-roster: release solicitado', { code: wo.code, template_id: wo.payload['template_id'], user: session.user });
            sendJson(res, 201, { work_order: wo });
        } catch (err) {
            if (err instanceof InvalidReleaseError) throw new HttpError(400, `invalid_${err.field}`);
            throw err;
        }
    });

    on('GET', /^\/api\/v2\/routines$/, async ({ res, url }) => {
        const agentId = optionalAgent(url, 'agentId');
        const limit = clampLimit(intParam(url.searchParams.get('limit'), 50));
        const runs = await core.stores.routineRuns.list({ limit, ...(agentId ? { agentId } : {}) });
        sendJson(res, 200, { limit, runs });
    });

    // ---------------- Presupuesto ----------------
    on('GET', /^\/api\/v2\/budget$/, async ({ res }) => {
        const [snapshot, recent] = await Promise.all([core.budget.snapshot(), core.stores.budget.listAlerts(RECENT_ALERTS)]);
        sendJson(res, 200, { ...snapshot, recent_alerts: recent });
    });

    on('PUT', /^\/api\/v2\/budget\/policies$/, async ({ req, res, session }) => {
        const b = await body(req);
        const provider = PROVIDERS.find((p) => p === b['provider']);
        if (!provider) throw new HttpError(400, 'invalid_provider');
        const w5 = b['window_5h_token_limit'];
        const w24 = b['window_24h_token_limit'];
        if (!isTokenLimit(w5) || !isTokenLimit(w24) || w24 < w5) throw new HttpError(400, 'invalid_token_limit');
        const current = await core.stores.budget.getPolicy(provider);
        const minReserve = core.org.budget.emergencyReservePct; // la reserva intangible nunca baja del piso del organigrama
        const given = b['emergency_reserve_pct'];
        const reserve = given === undefined ? (current?.emergency_reserve_pct ?? minReserve) : given;
        if (!isPct(reserve, minReserve, MAX_RESERVE_PCT)) throw new HttpError(400, 'invalid_emergency_reserve_pct');
        const t = core.org.budget.thresholds;
        // La reserva empieza donde termina el pool operativo: el umbral de contención la acompaña.
        const policy = {
            provider, window_5h_token_limit: w5, window_24h_token_limit: w24, emergency_reserve_pct: reserve,
            warn_pct: current?.warn_pct ?? t.warnPct, alert_pct: current?.alert_pct ?? t.alertPct, contention_pct: round2(100 - reserve)
        };
        if (policy.alert_pct >= policy.contention_pct) throw new HttpError(400, 'invalid_emergency_reserve_pct');
        const capPct = await shareCapPct({ provider, reservePct: reserve });
        const total = round2((await core.stores.staff.list()).reduce((acc, p) => acc + p.budget_share_pct, 0));
        if (total > capPct) {
            sendJson(res, 400, { error: 'budget_cap_exceeded', total_share_pct: total, cap_pct: capPct });
            return;
        }
        await core.stores.budget.upsertPolicy(policy);
        logger.info('cpanel-roster: budget_policies', { ...policy, user: session.user });
        sendJson(res, 200, { policy: await core.stores.budget.getPolicy(provider) });
    });

    // ---------------- Risk Gate ----------------
    on('GET', /^\/api\/v2\/risk-approvals$/, async ({ res, url }) => {
        const status = url.searchParams.get('status') ?? 'pending';
        if (status !== 'pending' && status !== 'all') throw new HttpError(400, 'invalid_status');
        const limit = clampLimit(intParam(url.searchParams.get('limit'), 50));
        const approvals = await core.stores.riskApprovals.list({ limit, ...(status === 'pending' ? { status } : {}) });
        sendJson(res, 200, { server_time: clock().toISOString(), status, limit, approvals });
    });

    on('POST', /^\/api\/v2\/risk-approvals\/([^/]+)\/(confirm|cancel)$/, async ({ req, res, session, params }) => {
        const b = await body(req);
        const code = codeParam(params[0], RK_CODE_RE);
        const overrideVeto = b['overrideVeto'] ?? false;
        if (typeof overrideVeto !== 'boolean') throw new HttpError(400, 'invalid_overrideVeto');
        // Constitución v2 §4: un usuario web homónimo de un funcionario no es el Humano (RiskGate también lo rechaza).
        if (isRoleId(session.user.trim().toLowerCase())) throw new HttpError(403, 'human_required');
        const action = params[1] === 'confirm' ? 'confirm' : 'cancel';
        const human = { decidedBy: session.user, channel: 'cpanel' as const };
        const r = action === 'confirm' ? await core.riskGate.confirm(code, { ...human, overrideVeto }) : await core.riskGate.cancel(code, human);
        logger.info('cpanel-roster: risk gate', { code, action, outcome: r.outcome, overrideVeto, user: session.user });
        const error = DECISION_ERRORS[r.outcome];
        if (error) throw new HttpError(error[0], error[1]);

        const vetoed = action === 'confirm' && r.approval?.security_review?.verdict === 'VETO_REQUIRES_HUMAN_OVERRIDE';
        const message = decisionMessage(r, vetoed);
        let notified = false;
        try {
            await d.notify(`${SIGNATURES.jarvis}\n🖥️ Risk Gate · ${code} desde cpanel-roster (${session.user}):\n${message}`);
            notified = true;
        } catch (err) {
            // L3: la decisión ya se aplicó; el fallo de Evolution no la revierte ni devuelve 500.
            logger.warn('cpanel-roster: no se pudo avisar al War Room', { code, error: errorMessage(err) });
        }
        sendJson(res, 200, { code, action, outcome: r.outcome, notified, message, approval: r.approval });
    });

    return async (req, res) => {
        try {
            if (!d.auth.configured) throw new HttpError(503, 'web_auth_not_configured');
            const session = d.auth.sessionFromCookie(req.headers.cookie);
            if (!session) throw new HttpError(401, 'unauthorized');
            const url = new URL(req.url ?? '/', 'http://localhost');
            const path = url.pathname.replace(/\/+$/, '') || '/';
            let pathMatched = false;
            for (const r of routes) {
                const m = r.pattern.exec(path);
                if (!m) continue;
                pathMatched = true;
                if (r.method !== req.method) continue;
                if (r.method !== 'GET') {
                    if (!req.headers.origin) throw new HttpError(403, 'forbidden_origin');
                    assertSameOrigin(req);
                }
                await r.handler({ req, res, url, session, params: m.slice(1) });
                return;
            }
            throw pathMatched ? new HttpError(405, 'method_not_allowed') : new HttpError(404, 'not_found');
        } catch (err) {
            if (err instanceof HttpError) {
                if (!req.readableEnded) req.resume();
                sendJson(res, err.status, { error: err.code }, err.headers);
                return;
            }
            logger.error('api v2: error', { path: req.url });
            throw err;
        }
    };
}


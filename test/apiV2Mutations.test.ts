// T-06 (REQ-2026-015 RF-05 · §6.1.5): mutaciones /api/v2 — presupuesto, cuotas de staff y Risk Gate (sesión + CSRF + JSON).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createServer } from '../src/server';
import { createApiRouter } from '../src/web/apiRouter';
import { createApiV2Router } from '../src/web/apiV2Router';
import { WebAuth } from '../src/web/auth';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { ApprovalManager } from '../src/core/approvals';
import { Sentinel } from '../src/agents/sentinel';
import { createOrgCore } from '../src/org/core';
import type { RiskAnalysis } from '../src/org/riskGate';
import type { WebConfig } from '../src/config';
import { fixedClock } from './helpers';

const PASSWORD = 'S3cret-pass!';
const WEB: WebConfig = { user: 'admin', password: PASSWORD, sessionSecret: 'k'.repeat(64), cookieSecure: false };
const servers: Server[] = [];
after(async () => { await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))); });

async function harness(web: WebConfig = WEB) {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const auth = new WebAuth(web, { clock: clock.clock });
    const sentinel = new Sentinel({
        store, clock: clock.clock, notify: async () => {}, pollMs: 60_000, cooldownMs: 0, stormThreshold: 3,
        source: { async listSnapshots() { return []; }, async getSnapshot() { return null; } }
    });
    const sent: string[] = [];
    const state = { failNotify: false };
    const notify = async (t: string): Promise<void> => { if (state.failNotify) throw new Error('Evolution 500'); sent.push(t); };
    const api = createApiRouter({ auth, store, approvals: new ApprovalManager({ store, clock: clock.clock }), sentinel, notify, clock: clock.clock });
    const apiV2 = createApiV2Router({ auth, core, notify, clock: clock.clock });
    const server = createServer({ secret: 'webhook-secret-long', onMessage: async () => {}, api, apiV2 });
    servers.push(server);
    const base = await new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    return { base, core, clock, sent, state };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function login(base: string, user = 'admin'): Promise<string> {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, password: PASSWORD }) });
    assert.equal(res.status, 200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

const get = (base: string, path: string, cookie?: string) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T;
const send = (base: string, method: string, path: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
        method, body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}), ...headers }
    });

const ANALYSIS: RiskAnalysis = {
    impact: { level: 'MEDIUM', note: 'corte < 30 s' }, reversibility: { level: 'LOW', note: 'start inmediato' }, exposure: { level: 'LOW', note: 'un tenant' },
    security: { level: 'LOW', note: 'sin cambios' }, budget: { level: 'LOW', note: 'sin LLM' }
};
const POLICY = { provider: 'gemini', window_5h_token_limit: 2_000_000, window_24h_token_limit: 8_000_000, emergency_reserve_pct: 20 };
const MUTATIONS: [string, string, unknown][] = [
    ['PUT', '/api/v2/budget/policies', POLICY],
    ['PUT', '/api/v2/org/staff/tank/budget', { budget_share_pct: 10 }],
    ['POST', '/api/v2/risk-approvals/RK-1234/confirm', {}],
    ['POST', '/api/v2/risk-approvals/RK-1234/cancel', {}]
];

async function pendingRisk(h: Harness, level: 'MEDIUM' | 'HIGH' = 'MEDIUM', handler: () => Promise<string> = async () => 'reinicio ok'): Promise<string> {
    h.core.registry.register('ssh.xworker_action', handler);
    const r = await h.core.riskGate.execute({
        agentId: 'tank', toolId: 'ssh.xworker_action', input: { unit: 'streamer' }, summary: 'Reiniciar streamer en 43',
        analysis: { ...ANALYSIS, impact: { level, note: 'impacto' } }
    });
    assert.equal(r.status, 'awaiting_approval');
    return r.status === 'awaiting_approval' ? r.approval.code : '';
}

test('mutaciones v2: 503 sin credenciales, 401 sin sesión, 403 sin Origin coincidente, 415 sin JSON, 400 body inválido, 405', async () => {
    const closed = await harness({ ...WEB, password: '' });
    const h = await harness();
    const cookie = await login(h.base);
    for (const [m, p, b] of MUTATIONS) {
        assert.equal((await send(closed.base, m, p, b)).status, 503, p);
        assert.equal((await send(h.base, m, p, b)).status, 401, p);
        assert.equal((await send(h.base, m, p, b, cookie, { origin: 'https://evil.example' })).status, 403, p);
        assert.equal((await send(h.base, m, p, b, cookie, { origin: 'null' })).status, 403, p);
        const noOrigin = await fetch(`${h.base}${p}`, { method: m, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(b) });
        assert.equal(noOrigin.status, 403, `${p} sin Origin`);
        assert.equal((await send(h.base, m, p, b, cookie, { 'content-type': 'text/plain' })).status, 415, p);
        assert.equal((await send(h.base, m, p, '{roto', cookie)).status, 400, p);
        assert.equal((await send(h.base, m, p, [], cookie)).status, 400, p);
        assert.equal((await send(h.base, 'DELETE', p, b, cookie)).status, 405, p);
    }
    assert.equal(await h.core.stores.budget.getPolicy('gemini'), null);
});

test('PUT /api/v2/budget/policies: crea y actualiza, conserva reserva y umbrales omitidos, valida', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const put = (b: unknown) => send(h.base, 'PUT', '/api/v2/budget/policies', b, cookie);
    const res = await put(POLICY);
    assert.equal(res.status, 200);
    assert.equal((await json<{ policy: { contention_pct: number } }>(res)).policy.contention_pct, 80);
    assert.equal((await put({ provider: 'gemini', window_5h_token_limit: 3_000_000, window_24h_token_limit: 8_000_000 })).status, 200);
    const p = (await h.core.stores.budget.getPolicy('gemini'))!;
    assert.deepEqual([p.window_5h_token_limit, p.emergency_reserve_pct, p.warn_pct, p.alert_pct], [3_000_000, 20, 60, 75]);
    const bads: Record<string, unknown>[] = [
        { provider: 'openai' }, { window_5h_token_limit: 0 }, { window_5h_token_limit: 1.5 }, { window_24h_token_limit: '8' }, { window_24h_token_limit: 1 },
        { window_24h_token_limit: Number.MAX_SAFE_INTEGER + 1 }, { emergency_reserve_pct: 19 }, { emergency_reserve_pct: 51 }, { emergency_reserve_pct: 30 }, { emergency_reserve_pct: null }
    ];
    for (const bad of bads) assert.equal((await put({ ...POLICY, ...bad })).status, 400, JSON.stringify(bad));
    assert.equal((await h.core.stores.budget.getPolicy('gemini'))!.window_5h_token_limit, 3_000_000);
});

test('reserva mayor al 20%: baja el umbral de contención y el techo de cuotas; nunca deja cuotas por encima del techo', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const policy = (reserve: number) => send(h.base, 'PUT', '/api/v2/budget/policies', { ...POLICY, emergency_reserve_pct: reserve }, cookie);
    const tank = (pct: number) => send(h.base, 'PUT', '/api/v2/org/staff/tank/budget', { budget_share_pct: pct }, cookie);
    assert.equal((await policy(22)).status, 200);
    assert.equal((await h.core.stores.budget.getPolicy('gemini'))!.contention_pct, 78);
    assert.equal((await tank(30)).status, 400); // suma 79 > 78
    assert.equal((await tank(29)).status, 200); // suma 78
    const res = await policy(23);
    assert.equal(res.status, 400);
    assert.equal((await json(res))['error'], 'budget_cap_exceeded');
});

test('PUT /api/v2/org/staff/:agentId/budget: suma 80% ok, 81% → 400, pausa y validaciones', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const put = (id: string, b: unknown) => send(h.base, 'PUT', `/api/v2/org/staff/${id}/budget`, b, cookie);
    const over = await put('tank', { budget_share_pct: 32 });
    assert.equal(over.status, 400);
    assert.deepEqual(await json(over), { error: 'budget_cap_exceeded', total_share_pct: 81, cap_pct: 80 });
    const ok = await put('tank', { budget_share_pct: 31, status: 'paused' });
    assert.equal(ok.status, 200);
    const body = await json<{ staff: { agent_id: string; budget_share_pct: number; status: string }; total_share_pct: number; cap_pct: number }>(ok);
    assert.deepEqual([body.staff.agent_id, body.staff.budget_share_pct, body.staff.status, body.total_share_pct, body.cap_pct], ['tank', 31, 'paused', 80, 80]);
    assert.equal((await put('tank', { status: 'active' })).status, 200);
    const bads: unknown[] = [{}, { budget_share_pct: -1 }, { budget_share_pct: 81 }, { budget_share_pct: '7' }, { budget_share_pct: 7.001 }, { status: 'throttled' }, { status: 'x' }];
    for (const bad of bads) assert.equal((await put('tank', bad)).status, 400, JSON.stringify(bad));
    assert.equal((await put('intruso', { budget_share_pct: 1 })).status, 400);
});

test('GET /api/v2/risk-approvals: pending por defecto, all, validación', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    assert.equal((await get(h.base, '/api/v2/risk-approvals')).status, 401);
    const code = await pendingRisk(h);
    const body = await json<{ server_time: string; status: string; limit: number; approvals: { code: string; risk_analysis: Record<string, unknown> }[] }>(
        await get(h.base, '/api/v2/risk-approvals?limit=5', cookie));
    assert.deepEqual([body.status, body.limit, body.approvals.map((a) => a.code)], ['pending', 5, [code]]);
    assert.equal(Object.keys(body.approvals[0]!.risk_analysis).length, 5);
    assert.equal(body.server_time, '2026-11-30T12:00:00.000Z');
    await h.core.riskGate.cancel(code, { decidedBy: 'admin', channel: 'cpanel' });
    assert.equal((await json<{ approvals: unknown[] }>(await get(h.base, '/api/v2/risk-approvals', cookie))).approvals.length, 0);
    assert.equal((await json<{ approvals: unknown[] }>(await get(h.base, '/api/v2/risk-approvals?status=all', cookie))).approvals.length, 1);
    assert.equal((await get(h.base, '/api/v2/risk-approvals?status=x', cookie)).status, 400);
});

test('confirm: ejecuta una vez, decide el usuario de la sesión y avisa al War Room', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const code = await pendingRisk(h);
    const res = await send(h.base, 'POST', `/api/v2/risk-approvals/${code.toLowerCase()}/confirm`, { overrideVeto: false }, cookie);
    assert.equal(res.status, 200);
    const b = await json<{ outcome: string; notified: boolean; approval: { decided_by: string; decided_channel: string; status: string } }>(res);
    assert.deepEqual([b.outcome, b.notified, b.approval.decided_by, b.approval.decided_channel, b.approval.status], ['executed', true, 'admin', 'cpanel', 'confirmed']);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0]!, new RegExp(code));
    const again = await send(h.base, 'POST', `/api/v2/risk-approvals/${code}/confirm`, {}, cookie);
    assert.equal(again.status, 409);
    assert.equal((await json(again))['error'], 'not_pending');
    assert.equal(h.sent.length, 1);
});

test('confirm: fallo del handler → 200 con outcome failed y aviso', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const code = await pendingRisk(h, 'MEDIUM', async () => { throw new Error('unidad inexistente'); });
    const res = await send(h.base, 'POST', `/api/v2/risk-approvals/${code}/confirm`, {}, cookie);
    assert.equal(res.status, 200);
    const b = await json<{ outcome: string; message: string }>(res);
    assert.equal(b.outcome, 'failed');
    assert.match(b.message, /unidad inexistente/);
    assert.equal(h.sent.length, 1);
});

test('veto de Cerverus → 409 sin overrideVeto:true; HIGH sin dictamen → 409; códigos inválidos', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const code = await pendingRisk(h, 'HIGH');
    const confirm = (b: unknown) => send(h.base, 'POST', `/api/v2/risk-approvals/${code}/confirm`, b, cookie);
    const noReview = await confirm({});
    assert.equal(noReview.status, 409);
    assert.equal((await json(noReview))['error'], 'security_review_required');
    await h.core.riskGate.attachSecurityReview(code, 'cerverus', { verdict: 'VETO_REQUIRES_HUMAN_OVERRIDE', notes: 'expone credenciales' });
    const veto = await confirm({});
    assert.equal(veto.status, 409);
    assert.equal((await json(veto))['error'], 'veto_override_required');
    assert.equal((await confirm({ overrideVeto: 'true' })).status, 400);
    assert.equal(h.sent.length, 0);
    assert.equal((await confirm({ overrideVeto: true })).status, 200);
    assert.match(h.sent[0]!, /veto/i);
    assert.equal((await send(h.base, 'POST', '/api/v2/risk-approvals/RK-0000/confirm', {}, cookie)).status, 404);
    assert.equal((await send(h.base, 'POST', '/api/v2/risk-approvals/TK-123/cancel', {}, cookie)).status, 400);
});

test('cancel: avisa; un fallo de Evolution no revierte; vencida → 410', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const a = await pendingRisk(h);
    h.state.failNotify = true;
    const res = await send(h.base, 'POST', `/api/v2/risk-approvals/${a}/cancel`, {}, cookie);
    assert.equal(res.status, 200);
    const b = await json<{ outcome: string; notified: boolean }>(res);
    assert.deepEqual([b.outcome, b.notified], ['cancelled', false]);
    assert.equal((await h.core.stores.riskApprovals.get(a))?.status, 'cancelled');
    h.state.failNotify = false;
    for (const action of ['confirm', 'cancel']) {
        const code = await pendingRisk(h);
        h.clock.advance(5 * 60_000 + 1);
        const late = await send(h.base, 'POST', `/api/v2/risk-approvals/${code}/${action}`, {}, cookie);
        assert.equal(late.status, 410, action);
        assert.equal((await json(late))['error'], 'expired');
    }
});

test('usuario web homónimo de un funcionario → 403: solo el Humano decide', async () => {
    const h = await harness({ ...WEB, user: 'jarvis' });
    const code = await pendingRisk(h);
    const cookie = await login(h.base, 'jarvis');
    assert.equal((await send(h.base, 'POST', `/api/v2/risk-approvals/${code}/confirm`, {}, cookie)).status, 403);
    assert.equal((await h.core.stores.riskApprovals.get(code))?.status, 'pending');
});

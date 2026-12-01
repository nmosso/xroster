// T-09 (REQ-2026-014 §6): /api/v2/* de solo lectura, protegido por la misma sesión fail-closed de cpanel-roster.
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
import { createOrgCore, type OrgCore } from '../src/org/core';
import type { WebConfig } from '../src/config';
import { fixedClock } from './helpers';

const PASSWORD = 'S3cret-pass!';
const WEB: WebConfig = { user: 'admin', password: PASSWORD, sessionSecret: 'k'.repeat(64), cookieSecure: false };
const servers: Server[] = [];
after(async () => { await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))); });

async function harness(web: WebConfig = WEB): Promise<{ base: string; core: OrgCore; store: MemoryRosterStore }> {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const auth = new WebAuth(web, { clock: clock.clock });
    const sentinel = new Sentinel({
        store, clock: clock.clock, notify: async () => {}, pollMs: 60_000, cooldownMs: 0, stormThreshold: 3,
        source: { async listSnapshots() { return []; }, async getSnapshot() { return null; } }
    });
    const api = createApiRouter({ auth, store, approvals: new ApprovalManager({ store, clock: clock.clock }), sentinel, notify: async () => {}, clock: clock.clock,
        probes: { redis: async () => true, evolution: async () => true } });
    const apiV2 = createApiV2Router({ auth, core, notify: async () => {}, clock: clock.clock });
    const server = createServer({ secret: 'webhook-secret-long', onMessage: async () => {}, api, apiV2 });
    servers.push(server);
    const base = await new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    return { base, core, store };
}

async function login(base: string): Promise<string> {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'admin', password: PASSWORD }) });
    assert.equal(res.status, 200);
    return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

const get = (base: string, path: string, cookie?: string) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
const json = async <T = Record<string, unknown>>(res: Response): Promise<T> => (await res.json()) as T;
const ENDPOINTS = ['/api/v2/org', '/api/v2/work-orders', '/api/v2/work-orders/WO-1234', '/api/v2/routines', '/api/v2/budget'];

test('fail-closed: sin credenciales configuradas /api/v2/* responde 503', async () => {
    const h = await harness({ ...WEB, password: '' });
    for (const p of ENDPOINTS) assert.equal((await get(h.base, p)).status, 503, p);
});

test('sin sesión válida → 401 en los 5 endpoints (cookie forjada incluida)', async () => {
    const h = await harness();
    for (const p of ENDPOINTS) {
        assert.equal((await get(h.base, p)).status, 401, p);
        assert.equal((await get(h.base, p, 'xroster_session=abc.def')).status, 401, p);
    }
});

test('GET /api/v2/org: organigrama, 8 staff_profiles sincronizados y skills', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const res = await get(h.base, '/api/v2/org', cookie);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await json<{ org_chart: { roles: { id: string; level: number; skills: string[]; routines: unknown[] }[]; budget: Record<string, unknown> };
        staff_profiles: { agent_id: string; role_hash: string }[]; skills: { id: string }[] }>(res);
    assert.equal(body.org_chart.roles.length, 8);
    assert.equal(body.org_chart.roles[0]!.id, 'jarvis');
    assert.equal(body.org_chart.budget['flexiblePct'], 24);
    assert.equal(body.staff_profiles.length, 8);
    assert.ok(body.staff_profiles.every((p) => /^[0-9a-f]{64}$/.test(p.role_hash)));
    assert.equal(body.skills.length, 23);
});

test('GET /api/v2/work-orders: filtros, validación y conteo de eventos; detalle con timeline', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const a = await h.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'Streamer caído 43', priority: 'P1' });
    await h.core.workOrders.create({ createdBy: 'atlas', assignedTo: 'skipper', title: 'Release v2.0.1' });
    await h.core.workOrders.comment(a.code, 'tank', 'diagnóstico en curso');

    const list = await json<{ work_orders: { code: string; event_count: number }[]; limit: number }>(
        await get(h.base, '/api/v2/work-orders?assignedTo=tank&status=open&priority=P1&limit=10', cookie));
    assert.deepEqual(list.work_orders.map((w) => w.code), [a.code]);
    assert.equal(list.work_orders[0]!.event_count, 2);
    assert.equal(list.limit, 10);
    assert.equal((await json<{ work_orders: unknown[] }>(await get(h.base, '/api/v2/work-orders', cookie))).work_orders.length, 2);
    for (const bad of ['status=borrado', 'priority=P7', 'assignedTo=intruso']) {
        assert.equal((await get(h.base, `/api/v2/work-orders?${bad}`, cookie)).status, 400, bad);
    }

    const detail = await get(h.base, `/api/v2/work-orders/${a.code}`, cookie);
    assert.equal(detail.status, 200);
    const d = await json<{ work_order: { code: string }; events: { event_type: string }[] }>(detail);
    assert.equal(d.work_order.code, a.code);
    assert.deepEqual(d.events.map((e) => e.event_type), ['created', 'comment']);
    assert.equal((await get(h.base, '/api/v2/work-orders/WO-0001', cookie)).status, 404);
    assert.equal((await get(h.base, '/api/v2/work-orders/drop%20table', cookie)).status, 400);
});

test('GET /api/v2/routines: historial con evidencia de pre-check y 0 tokens', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    h.core.scheduler.register('tank', 'work-order-pickup', { precheck: () => ({ hasWork: false, reason: 'nada abierto' }), run: async () => ({ llmInvoked: true, tokensUsed: 9 }) });
    await h.core.scheduler.runNow('tank', 'work-order-pickup');
    const body = await json<{ runs: { routine_id: string; precheck_passed: boolean; llm_invoked: boolean; tokens_used: number; status: string }[] }>(
        await get(h.base, '/api/v2/routines?agentId=tank&limit=5', cookie));
    assert.equal(body.runs.length, 1);
    assert.deepEqual({ ...body.runs[0], }, { ...body.runs[0], routine_id: 'work-order-pickup', precheck_passed: false, llm_invoked: false, tokens_used: 0, status: 'skipped_no_work' });
    assert.equal((await get(h.base, '/api/v2/routines?agentId=intruso', cookie)).status, 400);
});

test('GET /api/v2/budget: esquema 56/24/20, ventanas por proveedor y fail-closed sin política', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    await h.core.stores.budget.upsertPolicy({ provider: 'gemini', window_5h_token_limit: 1_000_000, window_24h_token_limit: 5_000_000,
        emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
    const body = await json<{ scheme: Record<string, number>; providers: { provider: string; fail_closed: boolean; windows: { window: string; by_agent: unknown[] }[] }[]; recent_alerts: unknown[] }>(
        await get(h.base, '/api/v2/budget', cookie));
    assert.deepEqual(body.scheme, { base_total_pct: 56, flexible_pct: 24, operational_cap_pct: 80, emergency_reserve_pct: 20, agent_base_pct: 7 });
    const gem = body.providers.find((p) => p.provider === 'gemini')!;
    assert.equal(gem.fail_closed, false);
    assert.deepEqual(gem.windows.map((w) => w.window), ['5h', '24h']);
    assert.equal(gem.windows[0]!.by_agent.length, 8);
    assert.equal(body.providers.find((p) => p.provider === 'claude')!.fail_closed, true);
    assert.deepEqual(body.recent_alerts, []);
});

test('métodos no-GET → 405; rutas desconocidas → 404; v1 sigue operativo', async () => {
    const h = await harness();
    const cookie = await login(h.base);
    const post = await fetch(`${h.base}/api/v2/org`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(post.status, 405);
    assert.equal((await get(h.base, '/api/v2/inexistente', cookie)).status, 404);
    assert.equal((await get(h.base, '/api/overview', cookie)).status, 200);
    assert.equal((await get(h.base, '/health')).status, 200);
});

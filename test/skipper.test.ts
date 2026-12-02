// T-03 (REQ-2026-017 RF-01..RF-05 · §7.1.2-5 · §7.3): Skipper — cola de releases, doble control, ejecución y contingencia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Atlas } from '../src/agents/atlas';
import { Cerverus } from '../src/agents/cerverus';
import { SKIPPER_RELEASE_FLAG, Skipper, type SkipperRelease } from '../src/agents/skipper';
import { createOrgCore } from '../src/org/core';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED } from '../src/db/store';
import { DeployTools } from '../src/tools/deployTools';
import { SemaphoreClient } from '../src/tools/semaphoreClient';
import type { ProbeResult } from '../src/tools/securityProbes';
import { fixedClock } from './helpers';

const FORBIDDEN = ['as', 'tra'].join('');
const HUMAN = { decidedBy: 'director', channel: 'cpanel' as const };
const ROLLBACK = 'Redesplegar la versión previa con el template 13 y verificar salud';
/** Inventario aprobado del stack xManager; 12 (Proxmox Iptables) y 14 (xServerSQL) quedaron fuera del alcance de Skipper. */
const ALLOWED = [9, 10, 11, 13, 15];

async function setup(o: { dryRun?: boolean; taskTimeoutMs?: number } = {}) {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const http = {
        posts: [] as Record<string, unknown>[], calls: [] as string[], statuses: ['success'], output: 'PLAY RECAP ok', smoke: 200, down: false,
        active: [] as object[], post: null as null | (() => Response | Promise<Response>)
    };
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
        const url = String(u);
        http.calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (!url.startsWith('http://sem')) return new Response('', { status: http.smoke });
        if (http.down) throw new Error('connect ETIMEDOUT 100.64.0.14:3000');
        if (init?.method === 'POST') {
            http.posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
            return http.post ? http.post() : json({ id: 500 + http.posts.length, status: 'waiting' }, 201);
        }
        const tpl = /templates\/(\d+)$/.exec(url);
        if (tpl) return json({ id: Number(tpl[1]), project_id: 1, name: `T${tpl[1]}`, playbook: 'tools/deploy_xmanager.yml' });
        if (url.endsWith('/tasks/last')) return json(http.active);
        if (url.endsWith('/output')) return json([{ output: http.output }]);
        return json({ id: 501, template_id: 13, status: http.statuses.length > 1 ? http.statuses.shift() : http.statuses[0] });
    }) as typeof fetch;
    const semaphore = new SemaphoreClient({ baseUrl: 'http://sem', token: 'ficticio-123456', allowedProjectId: 1, allowedTemplates: ALLOWED, fetchImpl });
    let now = 0;
    const tools = new DeployTools({ semaphore, projectId: 1, allowedTemplates: ALLOWED, fetchImpl, now: () => now, sleep: async (ms) => { now += ms; } });
    const probe = (id: ProbeResult['probe']) => async (): Promise<ProbeResult> => ({ probe: id, status: 'skipped', severity: null, detail: '', metrics: {} });
    const cerverus = new Cerverus({
        core, store, clock: clock.clock, notify: async () => {}, authFailures: () => ({ unauthorized: 0, rate_limited: 0, last_at: null, top_ips: [] }),
        probes: { tls: probe('tls'), internal: probe('internal_403'), envPerms: probe('env_perms'), dbRole: probe('db_role') }
    });
    core.riskGate.onHighRisk((a) => cerverus.review(a));
    const atlas = new Atlas({ core, store, clock: clock.clock });
    atlas.register(core.scheduler);
    const sent: string[] = [];
    const state = { failNotify: false };
    new Skipper({
        core, store, tools, semaphore, atlas, clock: clock.clock, dryRun: o.dryRun ?? false, taskTimeoutMs: o.taskTimeoutMs ?? 60_000, pollIntervalMs: 1000,
        notify: async (m) => { if (state.failNotify) throw new Error('Evolution 500'); sent.push(m); }
    }).register(core.scheduler);
    const order = (over: Record<string, unknown> = {}) => core.workOrders.create({
        createdBy: 'atlas', assignedTo: 'skipper', title: 'Release xManager 2.1', payload: { kind: 'release', project_id: 1, template_id: 13, rollback_plan: ROLLBACK, ...over }
    });
    const check = () => core.scheduler.runNow('skipper', 'release-queue-check');
    const detail = async (code: string) => (await core.workOrders.get(code))!;
    const status = async (code: string) => (await detail(code)).order.status;
    const timeline = async (code: string) => JSON.stringify((await detail(code)).events);
    const risks = () => core.stores.riskApprovals.list({ limit: 50 });
    const flag = async () => JSON.parse((await store.getFlag(SKIPPER_RELEASE_FLAG)) ?? 'null') as SkipperRelease | null;
    /** Orden + ciclo de Skipper → solicitud HIGH pendiente. */
    const proposed = async (over: Record<string, unknown> = {}) => {
        const wo = await order(over);
        const run = await check();
        assert.equal(run.status, 'ok', run.summary ?? '');
        const rk = (await risks()).find((r) => r.work_order_id === wo.id && r.tool_id === 'deploy.execute')!;
        assert.ok(rk, run.summary ?? '');
        return { wo, rk };
    };
    const rollbackOf = async (wo: { id: string }) => (await risks()).find((r) => r.work_order_id === wo.id && r.tool_id === 'deploy.rollback');
    return { clock, store, core, http, sent, state, order, check, detail, status, timeline, risks, flag, proposed, rollbackOf };
}

test('RF-05: sin work_orders abiertas → skipped_no_work, 0 tokens, 0 HTTP', async () => {
    const t = await setup();
    const r = await t.check();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used, t.http.calls.length], ['skipped_no_work', false, 0, 0]);
});

test('PAUSAR: no reclama órdenes', async () => {
    const t = await setup();
    const wo = await t.order();
    await t.store.setFlag(FLAG_PAUSED, 'true');
    assert.equal((await t.check()).status, 'skipped_no_work');
    assert.equal(await t.status(wo.code), 'open');
});

test('RF-01/RF-02: preflight fallido → blocked con evidencia en el timeline, sin WhatsApp, sin solicitud ni POST', async () => {
    const t = await setup();
    t.http.active = [{ id: 77, template_id: 9, status: 'running' }];
    const cases: [Record<string, unknown>, RegExp][] = [
        [{ project_id: 2, template_id: 3 }, /project_id/], [{ template_id: 99 }, /template_id/], [{ template_id: 12 }, /template_id/], [{ template_id: 14 }, /template_id/],
        [{ rollback_template_id: 14 }, /rollback_template_id/], [{ rollback_plan: '' }, /rollback_plan/],
        [{ sql_preview: 'DROP TABLE public.x' }, /SQL destructivo/], [{ template_id: 9 }, /tarea 77/]
    ];
    for (const [over, re] of cases) {
        const wo = await t.order(over);
        const r = await t.check();
        assert.deepEqual([r.status, r.tokens_used], ['ok', 0]);
        assert.equal(await t.status(wo.code), 'blocked');
        assert.match((await t.detail(wo.code)).events.filter((e) => e.event_type === 'comment').map((e) => String(e.details['text'])).join(), re);
    }
    assert.deepEqual([t.sent.length, (await t.risks()).length, t.http.posts.length], [0, 0, 0]);
});

test('RF-03: preflight OK → HIGH con ficha completa, dictamen automático, awaiting_risk_approval y aviso a Dirección; 0 POST', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ rollback_template_id: 13, limit: 'server43' });
    assert.deepEqual([rk.risk_level, rk.agent_id, rk.status, rk.security_review?.reviewer, rk.security_review?.verdict], ['HIGH', 'skipper', 'pending', 'cerverus', 'PASS']);
    for (const d of ['impact', 'reversibility', 'exposure', 'security', 'budget']) assert.ok(rk.risk_analysis[d], d);
    for (const src of [rk.risk_analysis, rk.action_payload]) {
        assert.deepEqual([src['template_id'], src['template_name'], src['playbook'], src['rollback_plan'], src['dryRun']], [13, 'T13', 'tools/deploy_xmanager.yml', ROLLBACK, false]);
    }
    assert.equal(await t.status(wo.code), 'awaiting_risk_approval');
    assert.equal(t.http.posts.length, 0);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!, new RegExp(`Jarvis[\\s\\S]*${rk.code}.*HIGH[\\s\\S]*${wo.code}[\\s\\S]*PASS`));
});

test('Cerverus: énfasis en flota completa [10, 11]; template ajeno al inventario o retirado (12, 14) → veto', async () => {
    const t = await setup();
    for (const template_id of [10, 11]) {
        const { rk } = await t.proposed({ template_id });
        assert.equal(rk.security_review?.verdict, 'PASS_WITH_NOTES', String(template_id));
        assert.match((rk.security_review?.findings ?? []).join(), /flota completa/);
    }
    for (const template_id of [99, 12, 14]) {
        const r = await t.core.riskGate.execute({ agentId: 'skipper', toolId: 'deploy.execute', summary: 'x', input: { template_id, rollback_plan: ROLLBACK },
            analysis: Object.fromEntries(['impact', 'reversibility', 'exposure', 'security', 'budget'].map((d) => [d, { level: 'LOW', note: '' }])) as never });
        assert.equal(r.status === 'awaiting_approval' && r.approval.security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', String(template_id));
    }
});

test('RF-03: sin dictamen no se ejecuta; con VETO exige overrideVeto', async () => {
    const t = await setup();
    t.core.riskGate.onHighRisk(async () => { throw new Error('cerverus caído'); });
    const { rk } = await t.proposed();
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'security_review_required');
    await t.core.riskGate.attachSecurityReview(rk.code, 'cerverus', { verdict: 'VETO_REQUIRES_HUMAN_OVERRIDE', notes: 'x' });
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'veto_override_required');
    assert.equal(t.http.posts.length, 0);
    assert.equal((await t.core.riskGate.confirm(rk.code, { ...HUMAN, overrideVeto: true })).outcome, 'executed');
    assert.equal(t.http.posts.length, 1);
});

test('defensa en profundidad: el handler exige una risk_approval real, confirmada por un humano y con dictamen', async () => {
    const t = await setup();
    const { rk } = await t.proposed();
    for (const code of ['RK-0000', rk.code]) {
        await assert.rejects(t.core.registry.executeApproved('skipper', 'deploy.execute', rk.action_payload, { code, status: 'confirmed', agent_id: 'skipper', tool_id: 'deploy.execute' }));
    }
    await assert.rejects(t.core.registry.invoke('skipper', 'deploy.execute', rk.action_payload));
    assert.equal(t.http.posts.length, 0);
});

test('§7.1.3 dry-run: simula sin POST, cierra done con dryRun y asienta skipper_last_release', async () => {
    const t = await setup({ dryRun: true });
    const { wo, rk } = await t.proposed({ rollback_template_id: 13, smoke_test_url: 'http://app/health' });
    assert.match(rk.summary, /DRY-RUN/);
    const r = await t.core.riskGate.confirm(rk.code, HUMAN);
    assert.equal(r.outcome, 'executed', r.result);
    const { order } = await t.detail(wo.code);
    assert.deepEqual([order.status, order.result?.['dryRun']], ['done', true]);
    const f = await t.flag();
    assert.deepEqual([f?.work_order, f?.template_id, f?.dryRun, f?.kind], [wo.code, 13, true, 'deploy']);
    assert.equal(t.http.calls.filter((c) => c.startsWith('POST') || c.includes('/health')).length, 0);
});

test('una solicitud aprobada como dry-run nunca se ejecuta en real aunque cambie la configuración', async () => {
    const t = await setup();
    const { rk } = await t.proposed();
    const row = (t.core.stores.riskApprovals as unknown as { rows: Map<string, { action_payload: Record<string, unknown> }> }).rows.get(rk.code)!;
    row.action_payload['dryRun'] = true;
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'executed');
    assert.equal(t.http.posts.length, 0);
});

test('§7.1.4 real OK: POST template 13 → waiting → running → success → smoke 200 → done', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ smoke_test_url: 'http://app/health', limit: 'server43', git_branch: 'main' });
    t.http.statuses = ['waiting', 'running', 'success'];
    t.http.output = `ok ${FORBIDDEN} ${'x'.repeat(9000)}`;
    const r = await t.core.riskGate.confirm(rk.code, HUMAN);
    assert.equal(r.outcome, 'executed', r.result);
    assert.equal(t.http.posts.length, 1);
    const post = t.http.posts[0]!;
    assert.deepEqual([post['template_id'], post['limit'], post['git_branch']], [13, 'server43', 'main']);
    assert.match(String(post['message']), new RegExp(`${wo.code}.*${rk.code}`));
    assert.ok(t.http.calls.includes('POST http://sem/api/project/1/tasks'));
    const { order } = await t.detail(wo.code);
    assert.deepEqual([order.status, order.result?.['dryRun'], order.result?.['task_id'], order.result?.['task_status']], ['done', false, 501, 'success']);
    assert.ok(String(order.result?.['output']).length <= 4000);
    assert.doesNotMatch(JSON.stringify(order) + (await t.timeline(wo.code)), new RegExp(FORBIDDEN, 'i'));
    assert.deepEqual([(await t.flag())?.task_id, (await t.flag())?.smoke], [501, 'HTTP 200']);
    assert.equal(t.sent.length, 1, 'el éxito no agrega ruido');
    // La confirmación es única.
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'not_pending');
    assert.equal(t.http.posts.length, 1);
});

test('§7.1.5 Semaphore error → blocked + P0 con extracto + deploy.rollback HIGH dictaminado; sin flag', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ rollback_template_id: 13, previous_ref: 'v2.0', limit: 'server43', git_branch: 'main' });
    t.http.statuses = ['running', 'error'];
    t.http.output = `${'x'.repeat(9000)}\nfatal: ${FORBIDDEN} no levanta`;
    const r = await t.core.riskGate.confirm(rk.code, HUMAN);
    assert.equal(r.outcome, 'failed');
    assert.equal(await t.status(wo.code), 'blocked');
    const p0 = t.sent.find((m) => /P0/.test(m))!;
    assert.match(p0, new RegExp(`Jarvis[\\s\\S]*P0[\\s\\S]*${wo.code}[\\s\\S]*fatal: Servidor de Streaming no levanta`));
    assert.ok(p0.length < 1500, `${p0.length}`);
    const rb = (await t.rollbackOf(wo))!;
    assert.deepEqual([rb.risk_level, rb.status, rb.agent_id, rb.security_review?.reviewer], ['HIGH', 'pending', 'skipper', 'cerverus']);
    assert.deepEqual([rb.action_payload['template_id'], rb.action_payload['git_branch'], rb.action_payload['limit']], [13, 'v2.0', 'server43']);
    assert.ok(t.sent.some((m) => m.includes(rb.code)));
    assert.equal(t.http.posts.length, 1, 'el rollback jamás se ejecuta solo');
    assert.equal(await t.flag(), null);
    for (const m of t.sent) assert.doesNotMatch(m, new RegExp(FORBIDDEN, 'i'));
});

test('§7.1.5 smoke 500, tarea stopped y timeout de polling → contingencia', async () => {
    for (const arm of ['smoke', 'stopped', 'timeout'] as const) {
        const t = await setup({ taskTimeoutMs: 5000 });
        const { wo, rk } = await t.proposed({ rollback_template_id: 13, smoke_test_url: 'http://app/health' });
        if (arm === 'smoke') t.http.smoke = 500; else t.http.statuses = [arm === 'stopped' ? 'stopped' : 'running'];
        assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'failed', arm);
        assert.equal(await t.status(wo.code), 'blocked');
        assert.ok(t.sent.some((m) => /P0/.test(m)), arm);
        assert.ok(await t.rollbackOf(wo), arm);
    }
});

test('sin rollback_template_id: P0 igual, sin solicitud; con solo previous_ref se propone el mismo template en esa referencia', async () => {
    const t = await setup();
    t.http.statuses = ['error'];
    const a = await t.proposed();
    await t.core.riskGate.confirm(a.rk.code, HUMAN);
    assert.equal(await t.rollbackOf(a.wo), undefined);
    assert.match(t.sent.at(-1)!, /P0[\s\S]*rollback manual/i);
    const b = await t.proposed({ previous_ref: 'v2.0' });
    await t.core.riskGate.confirm(b.rk.code, HUMAN);
    const rb = await t.rollbackOf(b.wo);
    assert.deepEqual([rb?.action_payload['template_id'], rb?.action_payload['git_branch']], [13, 'v2.0']);
});

test('rollback aprobado OK → ejecuta, cierra la orden cancelled con motivo y asienta el corte', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ rollback_template_id: 10, smoke_test_url: 'http://app/health' });
    t.http.statuses = ['error'];
    await t.core.riskGate.confirm(rk.code, HUMAN);
    t.http.statuses = ['error', 'success']; // la tarea fallida ya terminó; luego el rollback
    const rb = (await t.rollbackOf(wo))!;
    const r = await t.core.riskGate.confirm(rb.code, HUMAN);
    assert.equal(r.outcome, 'executed', r.result);
    assert.equal(t.http.posts[1]?.['template_id'], 10);
    const { order, events } = await t.detail(wo.code);
    assert.equal(order.status, 'cancelled');
    assert.match(String(events.at(-1)!.details['reason']), new RegExp(rb.code));
    assert.deepEqual([(await t.flag())?.kind, (await t.flag())?.template_id], ['rollback', 10]);
});

test('rollback: no se dispara mientras la tarea fallida siga activa en Semaphore', async () => {
    const t = await setup({ taskTimeoutMs: 3000 });
    const { wo, rk } = await t.proposed({ rollback_template_id: 10 });
    t.http.statuses = ['running'];
    await t.core.riskGate.confirm(rk.code, HUMAN);
    const r = await t.core.riskGate.confirm((await t.rollbackOf(wo))!.code, HUMAN);
    assert.equal(r.outcome, 'failed');
    assert.match(r.result ?? '', /501/);
    assert.equal(t.http.posts.length, 1);
    assert.equal(await t.status(wo.code), 'blocked');
});

test('rollback fallido → blocked + P0, sin encadenar otro rollback', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ rollback_template_id: 10 });
    t.http.statuses = ['error'];
    await t.core.riskGate.confirm(rk.code, HUMAN);
    const before = (await t.risks()).length;
    t.sent.length = 0;
    assert.equal((await t.core.riskGate.confirm((await t.rollbackOf(wo))!.code, HUMAN)).outcome, 'failed');
    assert.equal((await t.risks()).length, before);
    assert.equal(await t.status(wo.code), 'blocked');
    assert.match(t.sent.join(), /P0/);
});

test('L3: Semaphore inalcanzable en preflight → blocked sin tumbar la rutina; tras aprobar → blocked sin P0 (nada se disparó)', async () => {
    const t = await setup();
    t.http.down = true;
    const a = await t.order();
    assert.equal((await t.check()).status, 'ok');
    assert.equal(await t.status(a.code), 'blocked');
    t.http.down = false;
    const { wo, rk } = await t.proposed({ rollback_template_id: 13 });
    t.http.down = true;
    const r = await t.core.riskGate.confirm(rk.code, HUMAN);
    assert.equal(r.outcome, 'failed');
    assert.match(r.result ?? '', /inalcanzable/);
    assert.equal(await t.status(wo.code), 'blocked');
    assert.equal(t.sent.some((m) => /P0/.test(m)), false);
    assert.equal(t.http.posts.length, 0);
});

test('revalidación: una tarea del mismo template iniciada entre la propuesta y la aprobación impide el disparo', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed();
    t.http.active = [{ id: 88, template_id: 13, status: 'running' }];
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'failed');
    assert.equal(await t.status(wo.code), 'blocked');
    assert.equal(t.http.posts.length, 0);
});

test('disparo rechazado por Semaphore (4xx) → P0 sin rollback; resultado incierto (red/5xx) → P0 con rollback', async () => {
    for (const [post, expectRollback] of [[() => new Response('{}', { status: 400 }), false], [() => new Response('{}', { status: 502 }), true], [() => { throw new Error('socket hang up'); }, true]] as const) {
        const t = await setup();
        const { wo, rk } = await t.proposed({ rollback_template_id: 13 });
        t.http.post = post;
        assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'failed');
        assert.equal(await t.status(wo.code), 'blocked');
        assert.ok(t.sent.some((m) => /P0/.test(m)));
        assert.equal(Boolean(await t.rollbackOf(wo)), expectRollback);
    }
});

test('dos aprobaciones simultáneas del mismo template disparan una sola tarea', async () => {
    const t = await setup();
    const a = await t.proposed();
    const b = await t.proposed();
    const r = await Promise.all([a, b].map((x) => t.core.riskGate.confirm(x.rk.code, HUMAN)));
    assert.deepEqual(r.map((x) => x.outcome).sort(), ['executed', 'failed']);
    assert.equal(t.http.posts.length, 1);
    assert.deepEqual([await t.status(a.wo.code), await t.status(b.wo.code)].sort(), ['blocked', 'done']);
});

test('L3: Evolution caído no pierde la contingencia (blocked + rollback) y queda asentado', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ rollback_template_id: 13 });
    t.http.statuses = ['error'];
    t.state.failNotify = true;
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'failed');
    assert.equal(await t.status(wo.code), 'blocked');
    assert.ok(await t.rollbackOf(wo));
    assert.match(await t.timeline(wo.code), /P0 sin entregar/);
});

test('L3: con la tarea ya disparada, un fallo al comentar no interrumpe el seguimiento ni provoca contingencia', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed();
    const append = t.core.stores.workOrders.appendEvent.bind(t.core.stores.workOrders);
    t.core.stores.workOrders.appendEvent = async (e, n) => { if (e.event_type === 'comment') throw new Error('pg caído'); return append(e, n); };
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'executed');
    assert.equal(await t.status(wo.code), 'done');
    assert.equal(t.sent.some((m) => /P0/.test(m)), false);
});

test('orden cerrada antes de la decisión: no se ejecuta', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed();
    await t.core.workOrders.close(wo.code, 'atlas', { status: 'cancelled', reason: 'se descarta' });
    assert.equal((await t.core.riskGate.confirm(rk.code, HUMAN)).outcome, 'failed');
    assert.equal(t.http.posts.length, 0);
});

test('aprobación vencida: Atlas bloquea la orden (sin tareas huérfanas)', async () => {
    const t = await setup();
    const { wo } = await t.proposed();
    t.clock.advance(6 * 60_000);
    await t.core.scheduler.runNow('atlas', 'work-orders-triage');
    assert.equal(await t.status(wo.code), 'blocked');
});

test('error inesperado al proponer: la orden vuelve a la cola y la rutina queda en error', async () => {
    const t = await setup();
    const wo = await t.order();
    const insert = t.core.stores.riskApprovals.insert.bind(t.core.stores.riskApprovals);
    t.core.stores.riskApprovals.insert = async () => { throw new Error('pg caído'); };
    assert.equal((await t.check()).status, 'error');
    assert.equal(await t.status(wo.code), 'open');
    t.core.stores.riskApprovals.insert = insert;
    assert.equal((await t.check()).status, 'ok');
    assert.equal(await t.status(wo.code), 'awaiting_risk_approval');
});

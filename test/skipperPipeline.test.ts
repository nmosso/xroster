// T-02 (REQ-2026-020 RF-03 · §7.3): Skipper multi-etapa — preflight total, fail-fast, rollback estructurado, processNow y whitelist dinámica.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Atlas } from '../src/agents/atlas';
import { Cerverus } from '../src/agents/cerverus';
import { SKIPPER_RELEASE_FLAG, Skipper, type SkipperRelease } from '../src/agents/skipper';
import { createOrgCore } from '../src/org/core';
import { parseReleaseCatalog } from '../src/org/releaseCatalog';
import { DEFAULT_RELEASE_SCOPE, InvalidReleaseError, MissingTemplatesError, createPipelineOrder } from '../src/org/releaseOrders';
import { ReleasePlanError } from '../src/org/releasePlanner';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED } from '../src/db/store';
import { DeployTools } from '../src/tools/deployTools';
import { SemaphoreClient, SemaphoreForbiddenTemplateError } from '../src/tools/semaphoreClient';
import type { ProbeResult } from '../src/tools/securityProbes';
import { BACKUP_SATELLITES, STACK_ORDER, fixedClock } from './helpers';

// Catálogo del repo = stack xManager (xclientsql 11 → xmanager 10 → cpanel-client 19 en production). El backup preventivo (16),
// el satélite con BD (17) y su smoke_test_url se ejercitan anexando BACKUP_SATELLITES: la lógica sigue siendo genérica.
const FORBIDDEN = ['as', 'tra'].join('');
const HUMAN = { decidedBy: 'director', channel: 'm2m' as const };
const ROLLBACK = 'Revertir xmanager y cpanel-client al tag anterior y reaplicar la migración inversa de xclientsql a mano';
const ALLOWED = [9, 10, 11, 13, 15];
const SOURCE = readFileSync(join(__dirname, '..', 'org', 'release_catalog.yaml'), 'utf8');
const CATALOG = parseReleaseCatalog(SOURCE + BACKUP_SATELLITES, {
    SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19', SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL: '16', SEMAPHORE_TEMPLATE_SAT_DB: '17'
});
const FULL = { mode: 'production', targets: ['xclientsql', 'xmanager', 'cpanel-client'], rollback_plan: ROLLBACK, git_branch: 'devel' };
/** Pipeline con backup inyectado y smoke: xclientsql (11) → backup_xserversql (16) → sat-db (17). */
const WITH_DB = { targets: ['xclientsql', 'sat-db'] };

async function setup(o: { dryRun?: boolean; allowed?: number[]; catalog?: typeof CATALOG | null; taskTimeoutMs?: number } = {}) {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const http = {
        posts: [] as Record<string, unknown>[], down: false, active: [] as object[], smoke: 200, output: 'PLAY RECAP ok',
        /** template_id → estado terminal de su tarea. */
        fail: new Map<number, string>(), missing: new Set<number>(), playbook: new Map<number, string>(),
        onPost: null as null | ((b: Record<string, unknown>) => Response | void)
    };
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
        const url = String(u);
        if (!url.startsWith('http://sem')) return new Response('', { status: http.smoke });
        if (http.down) throw new Error('connect ETIMEDOUT');
        if (init?.method === 'POST') {
            const b = JSON.parse(String(init.body)) as Record<string, unknown>;
            http.posts.push(b);
            return http.onPost?.(b) ?? json({ id: 500 + http.posts.length, status: 'waiting' }, 201);
        }
        const tpl = /templates\/(\d+)$/.exec(url);
        if (tpl) {
            const id = Number(tpl[1]);
            if (http.missing.has(id)) return json({}, 404);
            return json({ id, project_id: 1, name: `T${id}`, playbook: http.playbook.get(id) ?? CATALOG.projects.find((p) => p.templateId === id || p.productionTemplateId === id)?.playbook ?? 'x.yml' });
        }
        if (url.endsWith('/tasks/last')) return json(http.active);
        if (url.endsWith('/output')) return json([{ output: http.output }]);
        const task = Number(/tasks\/(\d+)$/.exec(url)![1]);
        return json({ id: task, status: http.fail.get(Number(http.posts[task - 501]?.['template_id'])) ?? 'success' });
    }) as typeof fetch;
    const allowedTemplates = o.allowed ?? ALLOWED;
    const catalog = o.catalog === null ? undefined : (o.catalog ?? CATALOG);
    const semaphore = new SemaphoreClient({ baseUrl: 'http://sem', token: 'ficticio-123456', allowedProjectId: 1, allowedTemplates, catalogTemplates: CATALOG.templateIds, fetchImpl });
    let now = 0;
    const tools = new DeployTools({ semaphore, projectId: 1, allowedTemplates, catalog, fetchImpl, now: () => now, sleep: async (ms) => { now += ms; clock.advance(ms); } });
    const probe = (id: ProbeResult['probe']) => async (): Promise<ProbeResult> => ({ probe: id, status: 'skipped', severity: null, detail: '', metrics: {} });
    const cerverus = new Cerverus({
        core, store, clock: clock.clock, catalog, notify: async () => {}, authFailures: () => ({ unauthorized: 0, rate_limited: 0, last_at: null, top_ips: [] }),
        probes: { tls: probe('tls'), internal: probe('internal_403'), envPerms: probe('env_perms'), dbRole: probe('db_role') }
    });
    core.riskGate.onHighRisk((a) => cerverus.review(a));
    const atlas = new Atlas({ core, store, clock: clock.clock });
    const sent: string[] = [];
    const skipper = new Skipper({
        core, store, tools, semaphore, atlas, clock: clock.clock, dryRun: o.dryRun ?? false, taskTimeoutMs: o.taskTimeoutMs ?? 60_000, pollIntervalMs: 1000,
        notify: async (m) => { sent.push(m); }
    });
    skipper.register(core.scheduler);
    const order = (over: Record<string, unknown> = {}) =>
        createPipelineOrder(core.workOrders, CATALOG, { requestedBy: 'ide:test', channel: 'm2m' }, { ...FULL, ...over }).then((r) => r.order);
    const raw = (payload: Record<string, unknown>) => core.workOrders.create({ createdBy: 'jarvis', assignedTo: 'skipper', title: 'x', payload });
    const detail = async (code: string) => (await core.workOrders.get(code))!;
    const risks = () => core.stores.riskApprovals.list({ limit: 50 });
    const proposed = async (over: Record<string, unknown> = {}) => {
        const wo = await order(over);
        const r = await skipper.processNow(wo.code);
        assert.ok(r.approval, JSON.stringify(r));
        return { wo, rk: r.approval! };
    };
    const steps = async (code: string) => (await detail(code)).events.flatMap((e) => (e.details['step_result'] ? [e.details['step_result'] as Record<string, unknown>] : []));
    const flag = async () => JSON.parse((await store.getFlag(SKIPPER_RELEASE_FLAG)) ?? 'null') as SkipperRelease | null;
    const confirm = (code: string, over: object = {}) => core.riskGate.confirm(code, { ...HUMAN, ...over });
    const rollbackOf = async (wo: { id: string }) => (await risks()).find((r) => r.work_order_id === wo.id && r.tool_id === 'deploy.rollback');
    return { clock, store, core, http, sent, skipper, semaphore, cerverus, tools, order, raw, detail, risks, proposed, steps, flag, confirm, rollbackOf };
}
const templates = (posts: Record<string, unknown>[]) => posts.map((p) => p['template_id']);

// ---------------- Alta ----------------

test('createPipelineOrder: persiste pasos, alcance y solicitante; texto neutralizado', async () => {
    const t = await setup();
    const wo = await t.order({ message: `Ventana ${FORBIDDEN}`, previous_ref: 'v2.0' });
    assert.deepEqual([wo.assigned_to, wo.status, wo.payload['mode'], wo.payload['project_id'], wo.payload['channel'], wo.payload['requested_by'], wo.payload['template_id']],
        ['skipper', 'open', 'production', 1, 'm2m', 'ide:test', undefined]);
    assert.deepEqual((wo.payload['steps'] as { template_id: number }[]).map((s) => s.template_id), [11, 10, 19]);
    assert.doesNotMatch(JSON.stringify(wo), new RegExp(FORBIDDEN, 'i'));
});

test('createPipelineOrder: plan inválido, rollback vacío o templates faltantes no crean nada', async () => {
    const t = await setup();
    await assert.rejects(t.order({ mode: 'x' }), ReleasePlanError);
    for (const rollback_plan of ['', 'n/a', undefined, 5, 'x'.repeat(2001)]) await assert.rejects(t.order({ rollback_plan }), InvalidReleaseError);
    await assert.rejects(t.order({ message: 5 }), InvalidReleaseError);
    const bare = parseReleaseCatalog(SOURCE + BACKUP_SATELLITES, {});
    await assert.rejects(createPipelineOrder(t.core.workOrders, bare, { requestedBy: 'x', channel: 'm2m' }, FULL),
        (e: unknown) => e instanceof MissingTemplatesError && e.missing.map((m) => m.project_id).join() === 'cpanel-client');
    await assert.rejects(createPipelineOrder(t.core.workOrders, bare, { requestedBy: 'x', channel: 'm2m' }, { ...FULL, ...WITH_DB }),
        (e: unknown) => e instanceof MissingTemplatesError && e.missing.map((m) => m.project_id).join() === 'backup_xserversql,sat-db');
    await assert.rejects(t.order({ targets: ['xbackend'] }), ReleasePlanError, 'fuera del alcance de Skipper');
    assert.equal((await t.core.workOrders.list({ limit: 10 })).length, 0);
});

// ---------------- processNow ----------------

test('processNow: preflight de todos los pasos → HIGH dictaminado al instante, sin disparar nada', async () => {
    const t = await setup();
    const wo = await t.order();
    const r = await t.skipper.processNow(wo.code);
    assert.deepEqual([r.order.status, r.failures, r.approval?.risk_level, r.approval?.status, r.approval?.security_review?.reviewer], ['awaiting_risk_approval', [], 'HIGH', 'pending', 'cerverus']);
    assert.notEqual(r.approval?.security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', JSON.stringify(r.approval?.security_review));
    assert.equal(t.http.posts.length, 0);
    assert.deepEqual((r.approval!.action_payload['steps'] as { project_id: string }[]).map((s) => s.project_id), STACK_ORDER);
    assert.ok(t.sent.some((m) => m.includes(r.approval!.code)));
});

test('processNow: solo reclama la orden indicada, una única vez y solo si está abierta para skipper', async () => {
    const t = await setup();
    const a = await t.order();
    const b = await t.order();
    await Promise.all([t.skipper.processNow(b.code), t.skipper.processNow(b.code)]);
    assert.deepEqual([(await t.detail(a.code)).order.status, (await t.detail(b.code)).order.status, (await t.risks()).length], ['open', 'awaiting_risk_approval', 1]);
    assert.ok((await t.detail(b.code)).order.claimed_at);
    const again = await t.skipper.processNow(b.code);
    assert.deepEqual([(await t.risks()).length, again.order.status], [1, 'awaiting_risk_approval']);
    await assert.rejects(t.skipper.processNow('WO-0000'), /WO-0000/);
    const other = await t.core.workOrders.create({ createdBy: 'jarvis', assignedTo: 'tank', title: 'ajena' });
    assert.equal((await t.skipper.processNow(other.code)).order.status, 'open');
});

test('processNow: respeta PAUSAR y la pausa del funcionario; la orden queda en cola', async () => {
    const t = await setup();
    const wo = await t.order();
    await t.store.setFlag(FLAG_PAUSED, 'true');
    assert.equal((await t.skipper.processNow(wo.code)).order.status, 'open');
    await t.store.setFlag(FLAG_PAUSED, 'false');
    await t.core.stores.staff.setStatus('skipper', 'paused');
    assert.equal((await t.skipper.processNow(wo.code)).order.status, 'open');
    await t.core.stores.staff.setStatus('skipper', 'active');
    assert.equal((await t.skipper.processNow(wo.code)).order.status, 'awaiting_risk_approval');
});

test('processNow: un error inesperado devuelve la orden a la cola sin lanzar', async () => {
    const t = await setup();
    const wo = await t.order();
    t.core.stores.riskApprovals.insert = async () => { throw new Error('pg caído'); };
    const r = await t.skipper.processNow(wo.code);
    assert.deepEqual([r.order.status, r.approval], ['open', null]);
    assert.match(r.detail, /pg caído/);
});

test('retrocompatibilidad: processNow también atiende órdenes legacy de un solo template y la cola de 30 min procesa pipelines', async () => {
    const t = await setup();
    const legacy = await t.raw({ kind: 'release', project_id: 1, template_id: 13, rollback_plan: ROLLBACK });
    const r = await t.skipper.processNow(legacy.code);
    assert.deepEqual([r.approval?.action_payload['template_id'], r.approval?.action_payload['steps']], [13, undefined]);
    assert.equal((await t.confirm(r.approval!.code)).outcome, 'executed');
    const wo = await t.order();
    assert.equal((await t.core.scheduler.runNow('skipper', 'release-queue-check')).status, 'ok');
    assert.equal((await t.detail(wo.code)).order.status, 'awaiting_risk_approval');
});

// ---------------- Preflight ----------------

test('preflight: basta un paso con problemas para bloquear todo el pipeline', async () => {
    const t = await setup();
    const blocked = async (re: RegExp, wo = t.order()) => {
        const r = await t.skipper.processNow((await wo).code);
        assert.deepEqual([r.order.status, r.approval], ['blocked', null]);
        assert.match(r.failures.join(' | '), re);
    };
    t.http.active = [{ id: 77, template_id: 19, status: 'running' }];
    await blocked(/cpanel-client.*tarea 77/);
    t.http.active = [];
    t.http.missing.add(10);
    await blocked(/xmanager.*404/);
    t.http.missing.clear();
    t.http.down = true;
    await blocked(/inalcanzable/);
    t.http.down = false;
    const good = (await t.order()).payload;
    const steps = good['steps'] as Record<string, unknown>[];
    for (const [over, re] of [
        [{ steps: steps.slice(1) }, /pasos no coinciden/], [{ steps: [...steps].reverse() }, /pasos no coinciden/], [{ steps: steps.map((s) => ({ ...s, limit: 'all' })) }, /pasos no coinciden/],
        [{ steps: steps.map((s) => ({ ...s, template_id: 12 })) }, /pasos no coinciden/], [{ steps: steps.map((s) => ({ ...s, template_id: 14 })) }, /pasos no coinciden/],
        [{ steps: [...steps, { order: 4, project_id: 'xbackend', template_id: 17, limit: null }] }, /pasos no coinciden/], [{ steps: [] }, /pasos/], [{ steps: 'x' }, /pasos/], [{ steps: [null] }, /pasos/], [{ action: 'rollback', steps: steps.slice(1) }, /pasos no coinciden/],
        [{ template_id: 13 }, /excluyentes/], [{ project_id: 2 }, /project_id/], [{ mode: 'production', tenants: ['server1'] }, /production/], [{ rollback_plan: 'n/a' }, /rollback_plan/],
        [{ sql_preview: 'DROP TABLE x' }, /SQL destructivo/], [{ git_branch: '--x' }, /git/]
    ] as [Record<string, unknown>, RegExp][]) await blocked(re, t.raw({ ...good, ...over }));
    assert.equal(t.http.posts.length, 0);
});

test('preflight: SEMAPHORE_ALLOWED_TEMPLATES sigue acotando los templates aprobados; sin catálogo no hay pipelines', async () => {
    const t = await setup({ allowed: [13] });
    const r = await t.skipper.processNow((await t.order()).code);
    assert.equal(r.order.status, 'blocked');
    assert.match(r.failures.join(), /xclientsql.*11.*whitelist/);
    assert.match(r.failures.join(), /xmanager.*10.*whitelist/);
    const u = await setup({ catalog: null });
    const s = await u.skipper.processNow((await u.order()).code);
    assert.equal(s.order.status, 'blocked');
    assert.match(s.failures.join(), /catálogo/);
});

test('preflight: playbook distinto al del catálogo → advertencia visible', async () => {
    const t = await setup();
    t.http.playbook.set(19, 'otro.yml');
    const { wo } = await t.proposed();
    assert.match(JSON.stringify((await t.detail(wo.code)).events), /cpanel-client.*otro\.yml/);
});

test('whitelist dinámica: el cliente solo dispara templates aprobados habilitados o del catálogo; nunca los retirados (12, 14)', async () => {
    const t = await setup({ allowed: [13] });
    for (const id of [13, 16, 17, 19]) assert.ok(await t.semaphore.runTask(1, id, { message: 'x' }));
    for (const id of [11, 12, 14, 20, 99, 17.5]) await assert.rejects(t.semaphore.runTask(1, id, { message: 'x' }), SemaphoreForbiddenTemplateError);
});

// ---------------- Ejecución ----------------

test('pipeline OK: pasos en orden con su rama, step_results por etapa, smoke y cierre', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed({ targets: ['xmanager', 'sat-db', 'xclientsql'] });
    const r = await t.confirm(rk.code);
    assert.equal(r.outcome, 'executed', r.result);
    assert.deepEqual(t.http.posts.map((p) => [p['template_id'], p['limit'], p['git_branch']]), [
        [11, undefined, 'devel'], [10, undefined, 'devel'], [16, undefined, 'devel'], [17, undefined, 'devel']
    ]);
    assert.match(String(t.http.posts[1]!['message']), new RegExp(`${wo.code}.*${rk.code}.*2/4.*xmanager`));
    const { order } = await t.detail(wo.code);
    assert.equal(order.status, 'done');
    const results = order.result?.['step_results'] as Record<string, unknown>[];
    assert.deepEqual(results.map((s) => [s['order'], s['project_id'], s['task_id'], s['status']]), [[1, 'xclientsql', 501, 'success'], [2, 'xmanager', 502, 'success'], [3, 'backup_xserversql', 503, 'success'], [4, 'sat-db', 504, 'success']]);
    assert.deepEqual(results.map((s) => s['smoke_test']), [null, null, null, 'HTTP 200']);
    assert.ok(results.every((s) => typeof s['duration_ms'] === 'number' && typeof s['output'] === 'string'));
    assert.deepEqual((await t.steps(wo.code)).map((s) => s['project_id']), ['xclientsql', 'xmanager', 'backup_xserversql', 'sat-db']);
    const f = await t.flag();
    assert.deepEqual([f?.work_order, f?.dryRun, f?.kind], [wo.code, false, 'deploy']);
    assert.match(String(f?.template_name), /production.*4 etapas/);
    assert.equal(t.sent.some((m) => /P0/.test(m)), false);
});

test('la salida de cada etapa queda acotada y sin el término restringido', async () => {
    const t = await setup();
    t.http.output = `${'x'.repeat(9000)} ${FORBIDDEN} fin`;
    const { wo, rk } = await t.proposed();
    assert.equal((await t.confirm(rk.code)).outcome, 'executed');
    for (const s of await t.steps(wo.code)) {
        assert.ok(String(s['output']).length <= 1500);
        assert.match(String(s['output']), /fin$/);
    }
    assert.doesNotMatch(JSON.stringify(await t.detail(wo.code)), new RegExp(FORBIDDEN, 'i'));
});

test('§7.3.1 falla el backup (paso 1): 0 pasos siguientes, P0, blocked con evidencia y sin rollback', async () => {
    const t = await setup();
    t.http.fail.set(16, 'error');
    t.http.output = 'fatal: sin espacio en disco';
    const { wo, rk } = await t.proposed({ previous_ref: 'v2.0', targets: ['sat-db'] });
    assert.equal((await t.confirm(rk.code)).outcome, 'failed');
    assert.deepEqual(templates(t.http.posts), [16]);
    assert.equal((await t.detail(wo.code)).order.status, 'blocked');
    const [only, ...rest] = await t.steps(wo.code);
    assert.deepEqual([only?.['project_id'], only?.['status'], rest.length], ['backup_xserversql', 'error', 0]);
    const p0 = t.sent.find((m) => /P0/.test(m))!;
    assert.match(p0, /1\/2[\s\S]*backup_xserversql[\s\S]*sin cambios aplicados[\s\S]*sin espacio en disco/);
    assert.match(p0, /No ejecutados: sat-db/);
    assert.equal(await t.rollbackOf(wo), undefined);
    assert.equal(await t.flag(), null);
});

test('§7.3.1 falla un paso intermedio: se detiene y propone rollback HIGH inverso, solo de lo disparado y sin SQL', async () => {
    const t = await setup();
    t.http.fail.set(19, 'error');
    const { wo, rk } = await t.proposed({ previous_ref: 'v2.0' });
    assert.equal((await t.confirm(rk.code)).outcome, 'failed');
    assert.deepEqual(templates(t.http.posts), [11, 10, 19]);
    assert.equal((await t.detail(wo.code)).order.status, 'blocked');
    const rb = (await t.rollbackOf(wo))!;
    assert.deepEqual([rb.risk_level, rb.status, rb.security_review?.reviewer], ['HIGH', 'pending', 'cerverus']);
    assert.notEqual(rb.security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', JSON.stringify(rb.security_review));
    assert.deepEqual((rb.action_payload['steps'] as { project_id: string; limit: string | null }[]).map((s) => [s.project_id, s.limit]), [['cpanel-client', null], ['xmanager', null]]);
    assert.deepEqual([rb.action_payload['git_branch'], rb.action_payload['manual_steps'], rb.action_payload['failed_task_id']], ['v2.0', ['xclientsql'], 503]);
    assert.ok(t.sent.some((m) => /P0/.test(m) && /xclientsql.*manual/.test(m)));

    t.http.posts.length = 0;
    t.http.fail.clear();
    // La tarea fallida 503 ya no existe en este doble: se consulta como terminada.
    assert.equal((await t.confirm(rb.code)).outcome, 'executed');
    assert.deepEqual(t.http.posts.map((p) => [p['template_id'], p['git_branch']]), [[19, 'v2.0'], [10, 'v2.0']]);
    const { order, events } = await t.detail(wo.code);
    assert.equal(order.status, 'blocked', 'queda pendiente la reversión manual del SQL');
    assert.match(JSON.stringify(events.at(-1)!.details), /xclientsql/);
});

test('§7.3.1 el backup preventivo de un satélite nunca entra en el rollback', async () => {
    const t = await setup();
    t.http.fail.set(17, 'error');
    const { wo, rk } = await t.proposed({ previous_ref: 'v2.0', ...WITH_DB });
    assert.equal((await t.confirm(rk.code)).outcome, 'failed');
    assert.deepEqual(templates(t.http.posts), [11, 16, 17]);
    const rb = (await t.rollbackOf(wo))!;
    assert.deepEqual((rb.action_payload['steps'] as { project_id: string }[]).map((s) => s.project_id), ['sat-db']);
    assert.deepEqual(rb.action_payload['manual_steps'], ['xclientsql']);
});

test('rollback completo sin SQL pendiente → la orden se cierra cancelled', async () => {
    const t = await setup();
    t.http.fail.set(10, 'error');
    const { wo, rk } = await t.proposed({ targets: ['xmanager'], previous_ref: 'v2.0' });
    await t.confirm(rk.code);
    t.http.fail.clear();
    const rb = (await t.rollbackOf(wo))!;
    assert.equal((await t.confirm(rb.code)).outcome, 'executed');
    assert.equal((await t.detail(wo.code)).order.status, 'cancelled');
    assert.equal((await t.flag())?.kind, 'rollback');
});

test('rollback fallido → blocked + P0, sin encadenar otro', async () => {
    const t = await setup();
    t.http.fail.set(10, 'error');
    const { wo, rk } = await t.proposed({ targets: ['xmanager'], previous_ref: 'v2.0' });
    await t.confirm(rk.code);
    const before = (await t.risks()).length;
    t.sent.length = 0;
    assert.equal((await t.confirm((await t.rollbackOf(wo))!.code)).outcome, 'failed');
    assert.deepEqual([(await t.risks()).length, (await t.detail(wo.code)).order.status], [before, 'blocked']);
    assert.match(t.sent.join(), /P0/);
});

test('sin previous_ref: P0 con reversión manual, sin solicitud automática', async () => {
    const t = await setup();
    t.http.fail.set(10, 'stopped');
    const { wo, rk } = await t.proposed();
    await t.confirm(rk.code);
    assert.equal(await t.rollbackOf(wo), undefined);
    assert.match(t.sent.find((m) => /P0/.test(m))!, /rollback manual/);
});

test('smoke fallido, timeout y rechazo del disparo también cortan el pipeline', async () => {
    for (const arm of ['smoke', 'timeout', 'rejected'] as const) {
        const t = await setup({ taskTimeoutMs: 3000 });
        const { wo, rk } = await t.proposed(WITH_DB);
        if (arm === 'smoke') t.http.smoke = 500;
        if (arm === 'timeout') t.http.fail.set(17, 'running');
        if (arm === 'rejected') t.http.onPost = (b) => b['template_id'] === 17 ? new Response('{}', { status: 400 }) : undefined;
        assert.equal((await t.confirm(rk.code)).outcome, 'failed', arm);
        assert.deepEqual(templates(t.http.posts), [11, 16, 17], arm);
        assert.equal((await t.detail(wo.code)).order.status, 'blocked', arm);
        assert.ok(t.sent.some((m) => /P0/.test(m)), arm);
    }
});

test('anti-concurrencia: otra tarea toma el template de un paso posterior con el pipeline en marcha → se detiene antes de dispararlo', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed();
    t.http.onPost = (b) => { if (b['template_id'] === 10) t.http.active = [{ id: 88, template_id: 19, status: 'running' }]; };
    assert.equal((await t.confirm(rk.code)).outcome, 'failed');
    assert.deepEqual(templates(t.http.posts), [11, 10]);
    assert.match(JSON.stringify(await t.steps(wo.code)), /tarea 88/);
});

test('anti-concurrencia: dos pipelines aprobados a la vez que comparten template → solo uno se ejecuta', async () => {
    const t = await setup();
    const a = await t.proposed();
    const b = await t.proposed({ targets: ['xmanager'] });
    const r = await Promise.all([a, b].map((x) => t.confirm(x.rk.code)));
    assert.deepEqual(r.map((x) => x.outcome).sort(), ['executed', 'failed']);
    assert.ok(new Set(templates(t.http.posts)).size === t.http.posts.length);
});

test('revalidación al aprobar: si el preflight ya no pasa no se dispara nada ni hay P0', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed();
    t.http.down = true;
    assert.equal((await t.confirm(rk.code)).outcome, 'failed');
    assert.deepEqual([t.http.posts.length, (await t.detail(wo.code)).order.status, t.sent.some((m) => /P0/.test(m))], [0, 'blocked', false]);
});

test('dry-run: simula todas las etapas sin un solo POST', async () => {
    const t = await setup({ dryRun: true });
    const { wo, rk } = await t.proposed();
    assert.match(rk.summary, /DRY-RUN/);
    assert.equal((await t.confirm(rk.code)).outcome, 'executed');
    const { order } = await t.detail(wo.code);
    assert.deepEqual([order.status, order.result?.['dryRun'], t.http.posts.length], ['done', true, 0]);
    assert.deepEqual((order.result?.['step_results'] as { status: string }[]).map((s) => s.status), ['simulated', 'simulated', 'simulated']);
    assert.equal((await t.flag())?.dryRun, true);
});

test('L3: un fallo al comentar o de Evolution no interrumpe el pipeline ni pierde la contingencia', async () => {
    const t = await setup();
    const { wo, rk } = await t.proposed();
    const append = t.core.stores.workOrders.appendEvent.bind(t.core.stores.workOrders);
    t.core.stores.workOrders.appendEvent = async (e, n) => { if (e.event_type === 'comment') throw new Error('pg caído'); return append(e, n); };
    assert.equal((await t.confirm(rk.code)).outcome, 'executed');
    assert.equal(((await t.detail(wo.code)).order.result?.['step_results'] as unknown[]).length, 3);
});

// ---------------- Cerverus ----------------

test('Cerverus: énfasis en flota y SQL; veta pasos ajenos al catálogo (incl. retirados), sin backup o malformados', async () => {
    const t = await setup();
    const { rk } = await t.proposed({ mode: 'production', targets: ['xmanager', 'xclientsql', 'sat-db'] });
    assert.match((rk.security_review?.findings ?? []).join(), /flota completa/);
    assert.doesNotMatch((rk.security_review?.findings ?? []).join(), /firewall/);
    const evaluate = (action_payload: Record<string, unknown>, tool_id = 'deploy.execute') => t.cerverus.evaluate({ ...rk, tool_id, action_payload: { ...rk.action_payload, ...action_payload } });
    const steps = rk.action_payload['steps'] as Record<string, unknown>[];
    for (const [over, re] of [
        [{ steps: steps.filter((s) => s['project_id'] !== 'backup_xserversql') }, /sat-db sin backup/], [{ steps: [] }, /pasos/], [{ steps: 'x' }, /pasos/],
        [{ steps: [{ project_id: 'nope', template_id: 13 }] }, /catálogo/], [{ steps: [{ project_id: 'xmanager', template_id: 12 }] }, /catálogo/],
        [{ steps: [{ project_id: 'xmanager', template_id: 14 }] }, /catálogo/], [{ steps: [{ project_id: 'xbackend', template_id: 17 }] }, /catálogo/], [{ steps: [null] }, /catálogo/]
    ] as [Record<string, unknown>, RegExp][]) {
        const v = evaluate(over);
        assert.equal(v.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', JSON.stringify(over));
        assert.match(v.findings.join(), re);
    }
    assert.notEqual(evaluate({ steps: steps.filter((s) => s['project_id'] === 'xmanager') }, 'deploy.rollback').verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE');
    const bare = await setup({ catalog: null });
    assert.equal(bare.cerverus.evaluate(rk).verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE');
});

test('alcance por defecto: inventario aprobado del stack xManager, sin Proxmox Iptables (12) ni xServerSQL (14)', () => {
    assert.deepEqual(DEFAULT_RELEASE_SCOPE, { projectId: 1, allowedTemplates: ALLOWED });
});

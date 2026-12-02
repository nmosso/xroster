// T-02 (REQ-2026-017 RF-01/RF-02/RF-04 · §7.1.2 · §7.3): preflight, polling acotado y smoke test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeployTools, findDestructiveSql } from '../src/tools/deployTools';
import type { SemaphoreTask, SemaphoreTemplate } from '../src/tools/semaphoreClient';

const ROLLBACK = 'Redesplegar la versión previa con el template 13 y verificar salud';
const payload = (over: Record<string, unknown> = {}) => ({ kind: 'release', project_id: 1, template_id: 13, rollback_plan: ROLLBACK, ...over });

function setup(over: { fetchImpl?: typeof fetch; allowedTemplates?: number[] } = {}) {
    const calls: string[] = [];
    const state = {
        tasks: [] as SemaphoreTask[], statuses: ['success'] as (string | Error)[], output: 'PLAY RECAP' as string | Error,
        template: (id: number): SemaphoreTemplate | Error => ({ id, project_id: 1, name: `1: xManager Limited`, playbook: 'tools/deploy_xmanager.yml' })
    };
    const unwrap = <T>(v: T | Error): T => { if (v instanceof Error) throw v; return v; };
    let now = 0;
    const tools = new DeployTools({
        projectId: 1, allowedTemplates: over.allowedTemplates ?? [9, 10, 11, 13, 15], smokeTimeoutMs: 30, fetchImpl: over.fetchImpl,
        now: () => now, sleep: async (ms) => { now += ms; },
        semaphore: {
            async getTemplate(p, id) { calls.push(`template ${p}/${id}`); return unwrap(state.template(id)); },
            async listTasks(p) { calls.push(`tasks ${p}`); return state.tasks; },
            async getTask(p, id) { calls.push(`task ${p}/${id}`); return { id, status: unwrap(state.statuses.length > 1 ? state.statuses.shift()! : state.statuses[0]!) }; },
            async getTaskOutput() { return unwrap(state.output); }
        }
    });
    return { tools, state, calls, now: () => now };
}
const fails = async (p: Record<string, unknown>, re: RegExp, t = setup()) => {
    const r = await t.tools.runPreflight(p);
    assert.equal(r.ok, false, JSON.stringify(p));
    assert.match(r.failures.join(' | '), re);
    return { r, t };
};

test('preflight OK: consulta template y tareas en Semaphore y normaliza el release', async () => {
    const t = setup();
    const r = await t.tools.runPreflight(payload({ rollback_template_id: 13, smoke_test_url: 'http://100.64.43.10/health', limit: 'server43', git_branch: 'main' }));
    assert.deepEqual([r.ok, r.failures, r.warnings], [true, [], []]);
    assert.deepEqual(r.template, { id: 13, name: '1: xManager Limited', playbook: 'tools/deploy_xmanager.yml' });
    assert.deepEqual([r.release?.rollbackTemplateId, r.release?.smokeTestUrl, r.release?.limit, r.release?.gitBranch], [13, 'http://100.64.43.10/health', 'server43', 'main']);
    assert.deepEqual(t.calls, ['template 1/13', 'tasks 1']);
});

test('RF-01: proyecto o template fuera de whitelist → rechazo sin consultar Semaphore', async () => {
    for (const p of [payload({ project_id: 2, template_id: 3 }), payload({ project_id: 2 }), payload({ project_id: undefined }), payload({ template_id: 99 }), payload({ template_id: '13' }), payload({ template_id: undefined }), payload({ rollback_template_id: 3 })]) {
        const { t } = await fails(p, /project_id|template_id/);
        assert.deepEqual(t.calls, []);
    }
    await fails(payload(), /template_id/, setup({ allowedTemplates: [9] }));
});

test('rollback_plan explícito obligatorio', async () => {
    for (const v of [undefined, '', '   ', 'N/A', 'no aplica', 'ninguno', '-', 5]) await fails(payload({ rollback_plan: v }), /rollback_plan/);
});

test('RF-02: otra tarea activa del mismo template bloquea; otro template o tareas terminadas no', async () => {
    for (const status of ['running', 'waiting', 'starting', 'waiting_confirmation', 'stopping', 'estado-desconocido']) {
        const t = setup();
        t.state.tasks = [{ id: 77, template_id: 13, status }];
        await fails(payload(), /77/, t);
    }
    const t = setup();
    t.state.tasks = [{ id: 76, template_id: 9, status: 'running' }, ...['success', 'error', 'stopped', 'rejected'].map((status, i) => ({ id: i + 1, template_id: 13, status }))];
    assert.equal((await t.tools.runPreflight(payload())).ok, true);
});

test('template inexistente o devuelto con otro id/proyecto → bloqueo', async () => {
    const t = setup();
    t.state.template = () => new Error('Semaphore respondió 404');
    await fails(payload(), /404/, t);
    t.state.template = () => ({ id: 14, project_id: 1 });
    await fails(payload(), /no coincide/, t);
    t.state.template = (id) => ({ id, project_id: 2 });
    await fails(payload(), /no coincide/, t);
});

test('template con playbook distinto al inventario aprobado → advertencia', async () => {
    const t = setup();
    t.state.template = (id) => ({ id, project_id: 1, name: 'x', playbook: 'otro.yml' });
    const r = await t.tools.runPreflight(payload());
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(), /otro\.yml/);
});

test('L3: Semaphore inalcanzable → preflight falla controlado, sin lanzar', async () => {
    const t = setup();
    t.state.template = () => new Error('Semaphore inalcanzable: timeout de 8000 ms');
    await fails(payload(), /inalcanzable/, t);
});

test('rollback_template_id distinto: también debe existir en Semaphore', async () => {
    const t = setup();
    t.state.template = (id) => id === 10 ? new Error('Semaphore respondió 404') : { id, project_id: 1, name: 'n', playbook: 'p' };
    await fails(payload({ rollback_template_id: 10 }), /rollback.*404/, t);
    // Templates retirados del alcance de Skipper (12 Proxmox Iptables, 14 xServerSQL): ni como deploy ni como rollback.
    for (const over of [{ template_id: 12 }, { template_id: 14 }, { rollback_template_id: 12 }, { rollback_template_id: 14 }]) await fails(payload(over), /template_id/);
});

test('campos opcionales con formato inválido → bloqueo', async () => {
    for (const over of [{ git_branch: '--upload-pack=x' }, { git_branch: 'a b' }, { previous_ref: 'a;b' }, { limit: '@/etc/hosts' }, { limit: '-e x' }, { limit: 5 }, { debug: 'si' },
        { smoke_test_url: 'file:///etc/passwd' }, { smoke_test_url: 'http://u:p@host/' }, { smoke_test_url: 'nope' }, { smoke_test_url: 1 }]) {
        await fails(payload(over), new RegExp(Object.keys(over)[0]!));
    }
});

test('arguments se audita pero no viaja a Semaphore: queda advertido', async () => {
    const r = await setup().tools.runPreflight(payload({ arguments: ['--check'] }));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(), /arguments/);
});

test('RF-02: SQL destructivo en sql_preview, arguments o archivos declarados → bloqueo', async () => {
    for (const over of [
        { sql_preview: 'DROP TABLE public.x' }, { sql_preview: 'drop\n schema if exists a cascade' }, { arguments: ['-e', 'sql=DROP DATABASE x'] }, { arguments: ['DROP', 'TABLE x'] },
        { sql_preview: 'TRUNCATE public.logs' }, { sql_preview: 'DELETE FROM public.logs;' }, { sql_files: [{ name: 'a.sql', content: 'DROP TABLE y' }] }
    ]) await fails(payload(over), /SQL destructivo/);
});

test('findDestructiveSql: casos límite', () => {
    for (const bad of [
        'DROP/* x */TABLE t', 'DROP -- c\n TABLE t', "SELECT '--'; DROP TABLE t", 'DELETE FROM t -- WHERE id=1', "DELETE FROM t RETURNING 'where'", 'DELETE FROM a; DELETE FROM b WHERE id=1',
        'DELETE FROM a WHERE id=1; DELETE FROM b', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d WHERE id=1', 'DELETE FROM t USING (SELECT 1 WHERE true) s', 'DELETE FROM t WHERE 1=1', 'delete from t where TRUE',
        'TRUNCATE TABLE ONLY t', 'truncate "t"', 'DROP FOREIGN TABLE t', 'DELETE FROM "t"'
    ]) assert.ok(findDestructiveSql(bad), bad);
    for (const ok of [
        'DELETE FROM t WHERE id = 1', 'delete from t using b where t.id = b.id', 'ALTER TABLE t DROP COLUMN c', 'DROP INDEX i', 'CREATE TABLE t(id int)', 'salida truncada a 4000', 'DELETE FROM t WHERE (a=1 OR b=2)',
        'UPDATE t SET dropped = true', "DELETE FROM t WHERE id IN (SELECT id FROM x)", 'GRANT SELECT, DELETE ON t TO x'
    ]) assert.equal(findDestructiveSql(ok), null, ok);
});

test('payload demasiado anidado no se puede auditar → bloqueo', async () => {
    let deep: unknown = 'DROP TABLE x';
    for (let i = 0; i < 40; i++) deep = { deep };
    await fails(payload({ deep }), /anidado/);
});

test('polling: waiting → running → success, con salida', async () => {
    const t = setup();
    t.state.statuses = ['waiting', 'running', 'success'];
    const r = await t.tools.pollTaskUntilDone(1, 501, { pollIntervalMs: 1000, timeoutMs: 60_000 });
    assert.deepEqual(r, { status: 'success', output: 'PLAY RECAP' });
    assert.equal(t.calls.length, 3);
    assert.equal(t.now(), 2000);
});

test('polling: error y stopped son terminales', async () => {
    for (const s of ['error', 'stopped', 'rejected']) {
        const t = setup();
        t.state.statuses = [s];
        assert.equal((await t.tools.pollTaskUntilDone(1, 1, { pollIntervalMs: 1, timeoutMs: 100 })).status, s);
    }
});

test('L3 polling: timeout → status timeout acotado; un fallo transitorio de lectura no aborta', async () => {
    const t = setup();
    t.state.statuses = ['running'];
    assert.equal((await t.tools.pollTaskUntilDone(1, 1, { pollIntervalMs: 1000, timeoutMs: 5000 })).status, 'timeout');
    assert.ok(t.now() <= 5000, `${t.now()}`);
    const u = setup();
    u.state.statuses = [new Error('ECONNRESET'), 'success'];
    assert.equal((await u.tools.pollTaskUntilDone(1, 1, { pollIntervalMs: 1000, timeoutMs: 5000 })).status, 'success');
});

test('polling: salida no disponible no oculta el estado; siempre ≤4000 chars', async () => {
    const t = setup();
    t.state.output = new Error('Semaphore respondió 500');
    const r = await t.tools.pollTaskUntilDone(1, 1, { pollIntervalMs: 1, timeoutMs: 100 });
    assert.equal(r.status, 'success');
    assert.match(r.output, /no disponible/);
    t.state.output = 'x'.repeat(9000);
    assert.ok((await t.tools.pollTaskUntilDone(1, 1, { pollIntervalMs: 1, timeoutMs: 100 })).output.length <= 4000);
});

test('smoke test: solo HTTP 200 es éxito; sin seguir redirecciones; errores y timeouts controlados', async () => {
    const seen: RequestInit[] = [];
    const smoke = (f: () => Response | Promise<Response>) => setup({ fetchImpl: (async (_u: string, init: RequestInit) => { seen.push(init); return f(); }) as typeof fetch }).tools.runSmokeTest('http://h/health');
    assert.deepEqual(await smoke(() => new Response('ok')), { ok: true, status: 200, detail: 'HTTP 200' });
    assert.deepEqual([seen[0]?.method, seen[0]?.redirect], ['GET', 'manual']);
    for (const s of [204, 302, 404, 500]) assert.deepEqual(await smoke(() => new Response(null, { status: s })), { ok: false, status: s, detail: `HTTP ${s}` });
    assert.deepEqual((await smoke(() => { throw new Error('ECONNREFUSED'); })).ok, false);
    assert.match((await smoke(() => new Promise<Response>(() => {}))).detail, /timeout de 30 ms/);
});

test('smoke test: URL inválida o con credenciales → fallo sin HTTP', async () => {
    let n = 0;
    const t = setup({ fetchImpl: (async () => { n++; return new Response('ok'); }) as typeof fetch });
    for (const u of ['ftp://x', 'http://u:p@h/', 'x']) assert.equal((await t.tools.runSmokeTest(u)).ok, false);
    assert.equal(n, 0);
});

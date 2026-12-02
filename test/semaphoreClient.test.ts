// T-01 (REQ-2026-017 RF-01/RF-04 · §7.1.1 · §7.3): cliente REST de Semaphore — whitelist, truncado, timeouts y sanitización del token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import { join } from 'node:path';
import { loadConfig } from '../src/config';
import { SemaphoreClient, SemaphoreForbiddenTemplateError, SemaphoreHttpError, type SemaphoreClientOptions } from '../src/tools/semaphoreClient';
import { VALID_ENV } from './helpers';

const FORBIDDEN = ['as', 'tra'].join('');
const TOKEN = 'token-ficticio-de-prueba';

interface Call { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> | null }

function setup(respond: (c: Call) => Response | Promise<Response>, over: Partial<SemaphoreClientOptions> = {}) {
    const calls: Call[] = [];
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
        const call: Call = {
            method: init?.method ?? 'GET', url: String(u), headers: (init?.headers ?? {}) as Record<string, string>,
            body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null
        };
        calls.push(call);
        return respond(call);
    }) as typeof fetch;
    const client = new SemaphoreClient({
        baseUrl: 'http://semaphore:3000/', token: TOKEN, allowedProjectId: 1, allowedTemplates: [9, 10, 11, 13, 15], fetchImpl, ...over
    });
    return { client, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

test('runTask: proyecto DEMO o template fuera de whitelist → SemaphoreForbiddenTemplateError con 0 llamadas HTTP', async () => {
    const t = setup(() => json({}));
    for (const [p, tpl] of [[2, 3], [2, 13], [1, 99], [1, 8], [1, 13.5], [1, NaN], [1, '13' as unknown as number], ['1' as unknown as number, 13]] as const) {
        await assert.rejects(t.client.runTask(p, tpl, { message: 'x' }), SemaphoreForbiddenTemplateError, `${p}/${tpl}`);
    }
    assert.equal(t.calls.length, 0);
});

test('runTask: POST /api/project/1/tasks con bearer y solo los campos admitidos', async () => {
    const t = setup(() => json({ id: 501, template_id: 13, status: 'waiting' }, 201));
    const task = await t.client.runTask(1, 13, { message: 'WO-1234', git_branch: 'main', limit: 'server43', debug: true, playbook: 'otro.yml', environment: '{}' } as never);
    assert.deepEqual([task.id, task.status], [501, 'waiting']);
    assert.equal(t.calls.length, 1);
    assert.deepEqual([t.calls[0]!.method, t.calls[0]!.url], ['POST', 'http://semaphore:3000/api/project/1/tasks']);
    assert.equal(t.calls[0]!.headers['authorization'], `Bearer ${TOKEN}`);
    assert.deepEqual(t.calls[0]!.body, { template_id: 13, message: 'WO-1234', git_branch: 'main', limit: 'server43', debug: true });
});

test('runTask: una respuesta sin id de tarea se rechaza', async () => {
    const t = setup(() => json({ status: 'waiting' }, 201));
    await assert.rejects(t.client.runTask(1, 13, { message: 'x' }), /respuesta/);
});

test('lecturas L0: rutas GET del contrato; otro proyecto o ids inválidos se rechazan sin HTTP', async () => {
    const t = setup((c) => c.url.endsWith('/ping') ? new Response('pong') : json(c.url.endsWith('/templates') || c.url.endsWith('/last') ? [{ id: 3 }, { id: 2 }, { id: 1 }] : { id: 7, status: 'running' }));
    assert.equal(await t.client.ping(), true);
    assert.equal((await t.client.listTemplates(1)).length, 3);
    assert.equal((await t.client.getTemplate(1, 13)).id, 7);
    assert.deepEqual((await t.client.listTasks(1, 2)).map((x) => x.id), [3, 2]);
    assert.equal((await t.client.getTask(1, 7)).status, 'running');
    assert.deepEqual(t.calls.map((c) => `${c.method} ${c.url.replace('http://semaphore:3000', '')}`), [
        'GET /api/ping', 'GET /api/project/1/templates', 'GET /api/project/1/templates/13', 'GET /api/project/1/tasks/last', 'GET /api/project/1/tasks/7'
    ]);
    await assert.rejects(t.client.listTemplates(2), SemaphoreForbiddenTemplateError);
    await assert.rejects(t.client.getTask(1, '7/../../users' as unknown as number));
    await assert.rejects(t.client.getTaskOutput(1, -1));
    assert.equal(t.calls.length, 5);
});

test('getTaskOutput: >4000 chars → truncado conservando el final, neutralizado, sin ANSI ni credenciales', async () => {
    const lines = [
        ...Array.from({ length: 2000 }, () => ({ output: 'ok: [server43] linea' })),
        { output: `\u001b[31mfatal: ${FORBIDDEN} caído\u001b[0m` },
        { output: `${FORBIDDEN} `.repeat(30) },
        { output: `db_password=hunter22 token: abcd1234 Authorization: Bearer ${TOKEN} postgres://u:clave@db/x eco ${TOKEN}` }
    ];
    const t = setup(() => json(lines));
    const out = await t.client.getTaskOutput(1, 501);
    assert.ok(out.length <= 4000, `${out.length}`);
    assert.match(out, /truncado/);
    assert.match(out, /fatal: Servidor de Streaming caído/);
    assert.doesNotMatch(out, new RegExp(FORBIDDEN, 'i'));
    assert.doesNotMatch(out, /\u001b|hunter22|abcd1234|clave@/);
    assert.ok(!out.includes(TOKEN));
});

test('getTaskOutput: salida corta queda igual', async () => {
    assert.equal(await setup(() => json([{ output: 'a' }, { output: 'b' }])).client.getTaskOutput(1, 1), 'a\nb');
});

test('el token nunca aparece en errores HTTP, de red ni al inspeccionar el cliente', async () => {
    const failures: (() => Response)[] = [
        () => json({ error: `bad ${TOKEN}` }, 500), () => { throw new Error(`connect ECONNREFUSED ${TOKEN}`); }, () => new Response('no-json', { status: 200 })
    ];
    for (const f of failures) {
        const t = setup(f);
        await assert.rejects(t.client.getTask(1, 5), (e: Error) => !inspect(e, { depth: 5 }).includes(TOKEN) && e.message.length > 5);
        assert.ok(!inspect(t.client, { depth: 5, showHidden: true }).includes(TOKEN));
        assert.ok(!JSON.stringify(t.client).includes(TOKEN));
    }
});

test('errores HTTP conservan el código de estado; redirecciones no se siguen', async () => {
    await assert.rejects(setup(() => json({}, 404)).client.getTask(1, 5), (e: unknown) => e instanceof SemaphoreHttpError && e.status === 404);
    await assert.rejects(setup(() => new Response(null, { status: 302, headers: { location: 'http://otro/' } })).client.getTask(1, 5), SemaphoreHttpError);
});

test('L3: timeout HTTP acotado aunque fetch ignore la señal', async () => {
    const t = setup(() => new Promise<Response>(() => {}), { timeoutMs: 20 });
    await assert.rejects(t.client.getTask(1, 5), /timeout de 20 ms/);
});

test('sin token ni credenciales → error controlado sin HTTP', async () => {
    const t = setup(() => json({}), { token: null });
    await assert.rejects(t.client.getTask(1, 5), /SEMAPHORE_API_TOKEN/);
    assert.equal(t.calls.length, 0);
});

test('fallback por login: sesión por cookie reutilizada y renovada una vez ante 401', async () => {
    let session = 0;
    let expired = false;
    const t = setup((c) => {
        if (c.url.endsWith('/api/auth/login')) {
            session++;
            expired = false;
            return new Response(null, { status: 204, headers: { 'set-cookie': `semaphore=s${session}; Path=/; HttpOnly` } });
        }
        return expired ? json({}, 401) : json({ id: 5, status: 'success' });
    }, { token: null, user: 'skipper', password: 'clave-ficticia' });
    await t.client.getTask(1, 5);
    await t.client.getTask(1, 5);
    assert.equal(session, 1);
    assert.deepEqual(t.calls[0]!.body, { auth: 'skipper', password: 'clave-ficticia' });
    assert.equal(t.calls[1]!.headers['cookie'], 'semaphore=s1');
    assert.equal(t.calls[1]!.headers['authorization'], undefined);
    expired = true;
    await t.client.getTask(1, 5);
    assert.equal(session, 2);
});

test('L2: el cliente no expone ninguna operación de escritura fuera de runTask', () => {
    const methods = Object.getOwnPropertyNames(SemaphoreClient.prototype).filter((m) => m !== 'constructor').sort();
    assert.deepEqual(methods, ['getTask', 'getTaskOutput', 'getTemplate', 'listTasks', 'listTemplates', 'ping', 'runTask']);
    const src = readFileSync(join(__dirname, '..', 'src', 'tools', 'semaphoreClient.ts'), 'utf8');
    assert.doesNotMatch(src, /'(PUT|DELETE|PATCH)'|\/(inventory|keys|repositories|users|environment)\b/);
});

test('loadConfig (Ola 4): defaults fail-safe y whitelist cerrada que el entorno solo puede acotar', () => {
    const c = loadConfig(VALID_ENV);
    assert.deepEqual(c.semaphore, { url: 'http://100.64.0.14:3000', apiToken: null, user: null, password: null, projectId: 1, allowedTemplates: [9, 10, 11, 13, 15] });
    assert.deepEqual(c.ignoredLegacyEnv, []);
    assert.deepEqual(c.skipper, { dryRun: true, taskTimeoutMs: 300_000, smokeTimeoutMs: 8000 });
    for (const v of ['true', '0', 'no', 'FALSE ', '']) assert.equal(loadConfig({ ...VALID_ENV, SKIPPER_DRY_RUN: v }).skipper.dryRun, true, v);
    assert.equal(loadConfig({ ...VALID_ENV, SKIPPER_DRY_RUN: 'false' }).skipper.dryRun, false);
    assert.deepEqual(loadConfig({ ...VALID_ENV, SEMAPHORE_ALLOWED_TEMPLATES: ' 13, 9,13 ' }).semaphore.allowedTemplates, [13, 9]);
    const bad = (over: Record<string, string>) => () => loadConfig({ ...VALID_ENV, ...over });
    // .env viejo con 12/14 (fuera del alcance de Skipper): se ignoran con aviso, no abortan y nunca reabren el inventario completo.
    const legacy = loadConfig({ ...VALID_ENV, SEMAPHORE_ALLOWED_TEMPLATES: '9,10,11,12,13,14,15' });
    assert.deepEqual([legacy.semaphore.allowedTemplates, legacy.ignoredLegacyEnv], [
        [9, 10, 11, 13, 15], ['SEMAPHORE_ALLOWED_TEMPLATES=12 (Proxmox Iptables)', 'SEMAPHORE_ALLOWED_TEMPLATES=14 (1: xServerSQL)']
    ]);
    assert.deepEqual(loadConfig({ ...VALID_ENV, SEMAPHORE_ALLOWED_TEMPLATES: '12,14' }).semaphore.allowedTemplates, []);
    // Variables SEMAPHORE_TEMPLATE_* legadas tampoco abortan aquí: las filtra el catálogo (ver releaseCatalog.test.ts).
    assert.equal(loadConfig({ ...VALID_ENV, SEMAPHORE_TEMPLATE_XBACKEND: '17' }).releaseTemplateEnv['SEMAPHORE_TEMPLATE_XBACKEND'], '17');
    assert.throws(bad({ SEMAPHORE_ALLOWED_TEMPLATES: '9,16' }), /SEMAPHORE_ALLOWED_TEMPLATES/);
    assert.throws(bad({ SEMAPHORE_ALLOWED_TEMPLATES: '9,x' }), /SEMAPHORE_ALLOWED_TEMPLATES/);
    assert.throws(bad({ SEMAPHORE_PROJECT_ID: '2' }), /SEMAPHORE_PROJECT_ID/);
    assert.throws(bad({ SEMAPHORE_URL: 'semaphore:3000' }), /SEMAPHORE_URL/);
    assert.throws(bad({ SEMAPHORE_URL: 'http://u:p@semaphore:3000' }), (e: Error) => /SEMAPHORE_URL/.test(e.message) && !e.message.includes('u:p'));
    assert.throws(bad({ SKIPPER_TASK_TIMEOUT_MS: 'x' }), /SKIPPER_TASK_TIMEOUT_MS/);
});

test('.env.example documenta las variables de Ola 4 sin secretos', () => {
    const example = readFileSync(join(__dirname, '..', '.env.example'), 'utf8');
    for (const line of ['SEMAPHORE_URL=http://100.64.0.14:3000', 'SEMAPHORE_API_TOKEN=', 'SEMAPHORE_PROJECT_ID=1', 'SEMAPHORE_ALLOWED_TEMPLATES=9,10,11,13,15',
        'SKIPPER_DRY_RUN=true', 'SKIPPER_TASK_TIMEOUT_MS=300000', 'SKIPPER_SMOKE_TIMEOUT_MS=8000']) {
        assert.match(example, new RegExp(`^${line.replace(/[.]/g, '\\.')}$`, 'm'), line);
    }
    // Overrides del catálogo: solo cpanel-client (stack xManager); los legados no se documentan como configurables.
    assert.match(example, /^SEMAPHORE_TEMPLATE_CPANEL_CLIENT=$/m);
    assert.doesNotMatch(example, /^SEMAPHORE_TEMPLATE_(BACKUP_XSERVERSQL|XSERVERSQL|XBACKEND|CPANEL_ADMIN|PROXMOX_IPTABLES)=/m);
});

// POST /api/v2/releases: alta de órdenes de release desde cpanel-roster (sesión + CSRF + JSON).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPROVED_TEMPLATES } from '../src/tools/semaphoreClient';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createServer } from '../src/server';
import { createApiV2Router } from '../src/web/apiV2Router';
import { WebAuth } from '../src/web/auth';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { createOrgCore } from '../src/org/core';

const FORBIDDEN = ['as', 'tra'].join('');
const PASSWORD = 'S3cret-pass!';
const RELEASE = { template_id: 13, rollback_plan: 'Redesplegar la referencia v2.0 con el mismo template' };
const servers: Server[] = [];
after(async () => { await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))); });

async function harness(over: { password?: string; releases?: { projectId: number; allowedTemplates: readonly number[] } } = {}) {
    const core = createOrgCore({ store: new MemoryRosterStore() });
    const auth = new WebAuth({ user: 'admin', password: over.password ?? PASSWORD, sessionSecret: 'k'.repeat(64), cookieSecure: false });
    const apiV2 = createApiV2Router({ auth, core, notify: async () => {}, ...(over.releases ? { releases: over.releases } : {}) });
    const server = createServer({ secret: 'webhook-secret-long', onMessage: async () => {}, apiV2 });
    servers.push(server);
    const base = await new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    const r = auth.login('10.0.0.1', 'admin', PASSWORD);
    const cookie = r.ok ? r.cookie.split(';')[0]! : '';
    const send = (body: unknown, headers: Record<string, string> = {}, method = 'POST') => fetch(`${base}/api/v2/releases`, {
        method, body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', origin: base, cookie, ...headers }
    });
    const orders = () => core.workOrders.list({ limit: 50 });
    return { base, core, cookie, send, orders };
}

interface Created { work_order: { code: string; title: string; assigned_to: string; status: string; payload: Record<string, unknown> } }

test('releases: 503 sin credenciales, 401 sin sesión, 403 sin Origin coincidente, 415 sin JSON, 400 body inválido, 405', async () => {
    assert.equal((await (await harness({ password: '' })).send(RELEASE)).status, 503);
    const h = await harness();
    assert.equal((await h.send(RELEASE, { cookie: '' })).status, 401);
    assert.equal((await h.send(RELEASE, { origin: 'https://evil.example' })).status, 403);
    const noOrigin = await fetch(`${h.base}/api/v2/releases`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: h.cookie }, body: JSON.stringify(RELEASE) });
    assert.equal(noOrigin.status, 403);
    assert.equal((await h.send(RELEASE, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await h.send('{roto')).status, 400);
    assert.equal((await h.send([])).status, 400);
    assert.equal((await h.send(RELEASE, {}, 'PUT')).status, 405);
    assert.equal((await h.orders()).length, 0);
});

test('releases: 201 con la orden abierta para skipper y payload listo para preflight', async () => {
    const h = await harness();
    const res = await h.send({ ...RELEASE, title: ' xManager 2.1 ', smoke_test_url: 'https://app.example/health', message: 'Ventana 03:00' });
    assert.equal(res.status, 201);
    const { work_order: wo } = (await res.json()) as Created;
    assert.deepEqual([wo.title, wo.assigned_to, wo.status], ['xManager 2.1', 'skipper', 'open']);
    assert.deepEqual(wo.payload, {
        kind: 'release', project_id: 1, template_id: 13, rollback_plan: RELEASE.rollback_plan, smoke_test_url: 'https://app.example/health',
        message: 'Ventana 03:00', requested_by: 'admin', channel: 'cpanel'
    });
    assert.equal((await h.core.workOrders.get(wo.code))?.order.status, 'open');
    assert.equal(await h.core.workOrders.countOpen('skipper'), 1);
});

test('releases: título por defecto y opcionales vacíos se omiten; se admite cada template del stack xManager', async () => {
    const h = await harness();
    for (const id of [9, 10, 11, 13, 15]) {
        const res = await h.send({ ...RELEASE, template_id: id, title: '', smoke_test_url: '', message: '  ' });
        assert.equal(res.status, 201);
        const { work_order: wo } = (await res.json()) as Created;
        assert.ok(wo.title.includes(`[${id}]`));
        assert.ok(!('smoke_test_url' in wo.payload) && !('message' in wo.payload));
    }
});

test('releases: 400 con template fuera de whitelist, rollback vacío o campos inválidos; no crea nada', async () => {
    const h = await harness();
    const cases: [field: string, values: unknown[]][] = [
        ['template_id', [8, 12, 14, 16, '13', 13.5, null, undefined]],
        ['rollback_plan', ['', '   ', 'n/a', 'ninguno', 5, undefined, 'x'.repeat(2001)]],
        ['title', [5, 'x'.repeat(201)]],
        ['smoke_test_url', [5, 'no-url', 'ftp://x/y', 'https://u:p@x/', `https://${FORBIDDEN}.example/h`]], // neutralizar la URL cambiaría el destino
        ['message', [5, 'x'.repeat(1001)]]
    ];
    for (const [field, values] of cases) {
        for (const v of values) {
            const res = await h.send({ ...RELEASE, [field]: v });
            assert.equal(res.status, 400, `${field}=${String(v).slice(0, 20)}`);
            assert.deepEqual(await res.json(), { error: `invalid_${field}` });
        }
    }
    assert.equal((await h.orders()).length, 0);
});

test('releases: la whitelist del entorno solo acota', async () => {
    const h = await harness({ releases: { projectId: 1, allowedTemplates: [13, 99] } });
    const post = async (id: number) => (await h.send({ ...RELEASE, template_id: id })).status;
    assert.deepEqual([await post(13), await post(9), await post(99)], [201, 400, 400]);
});

test('releases: el selector de cpanel-roster ofrece exactamente el inventario aprobado', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'src', 'views', 'WorkOrdersView.tsx'), 'utf8');
    const offered = [...src.matchAll(/\{ id: (\d+), name: '([^']+)' \}/g)].map((m) => [Number(m[1]), m[2]]);
    assert.deepEqual(offered, Object.entries(APPROVED_TEMPLATES).map(([id, t]) => [Number(id), t.name]));
});

test('releases: el texto persistido queda neutralizado y dentro de los límites', async () => {
    const h = await harness();
    const res = await h.send({ ...RELEASE, title: `${FORBIDDEN} `.repeat(30).trim(), rollback_plan: `Volver ${FORBIDDEN} a v2.0`, message: FORBIDDEN });
    assert.equal(res.status, 201);
    const text = await res.text();
    assert.doesNotMatch(text, new RegExp(FORBIDDEN, 'i'));
    assert.ok((JSON.parse(text) as Created).work_order.title.length <= 200);
});

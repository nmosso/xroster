// REQ-2026-021 T-04: POST /internal/support-ticket — auth fail-closed, contrato §6.1 e idempotencia por ticket_id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer, SUPPORT_TICKET_PATH, type ServerOptions } from '../src/server';
import { parseSupportTicket, type SupportTicket } from '../src/core/webhook';
import { SupportTicketIntake } from '../src/core/supportTickets';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { TICKET } from './xmanagerFixtures';

const SECRET = 'a-very-long-secret-value';

async function harness(over: Partial<ServerOptions> = {}, attendImpl?: (t: SupportTicket) => Promise<string>) {
    const attended: SupportTicket[] = [];
    const store = new MemoryRosterStore();
    const intake = new SupportTicketIntake({
        store,
        attend: async (t) => { attended.push(t); return attendImpl ? attendImpl(t) : 'atendido'; }
    });
    const server = createServer({ secret: SECRET, onMessage: async () => {}, onSupportTicket: (t) => intake.accept(t), ...over });
    const base = await new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    const post = (body: unknown, headers: Record<string, string> = { 'x-internal-secret': SECRET }) => fetch(`${base}/internal/support-ticket`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    const settle = () => new Promise((r) => setTimeout(r, 30));
    return { base, post, attended, store, settle, close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

test('ruta canónica', () => assert.equal(SUPPORT_TICKET_PATH, '/internal/support-ticket'));

test('401 fail-closed: sin header, vacío o incorrecto; no atiende nada', async () => {
    const h = await harness();
    try {
        for (const headers of [{}, { 'x-internal-secret': '' }, { 'x-internal-secret': 'nope' }, { 'x-internal-secret': `${SECRET}x` }] as Record<string, string>[]) {
            const res = await h.post(TICKET, headers);
            assert.equal(res.status, 401);
        }
        await h.settle();
        assert.equal(h.attended.length, 0);
        assert.equal(await h.store.getAudit('support-ticket:tk-812'), null);
    } finally { await h.close(); }
});

test('401 fail-closed: servidor sin secreto configurado rechaza incluso un header vacío', async () => {
    const h = await harness({ secret: '' });
    try {
        assert.equal((await h.post(TICKET, { 'x-internal-secret': '' })).status, 401);
        assert.equal((await h.post(TICKET, { 'x-internal-secret': 'x' })).status, 401);
    } finally { await h.close(); }
});

test('202 la primera vez y 200 duplicate después; un solo diagnóstico', async () => {
    const h = await harness();
    try {
        const a = await h.post(TICKET);
        assert.equal(a.status, 202);
        assert.deepEqual(await a.json(), { accepted: true, duplicate: false });
        const b = await h.post({ ...TICKET, summary: 'otro texto' });
        assert.equal(b.status, 200);
        assert.deepEqual(await b.json(), { accepted: true, duplicate: true });
        await h.settle();
        assert.equal(h.attended.length, 1);
        const audit = await h.store.getAudit('support-ticket:tk-812');
        assert.equal(audit?.status, 'ok');
        assert.equal(audit?.agent_name, 'sentinel');
        assert.equal(audit?.output_text, 'atendido');
    } finally { await h.close(); }
});

test('10 entregas concurrentes del mismo ticket: exactamente una 202', async () => {
    const h = await harness();
    try {
        const statuses = (await Promise.all(Array.from({ length: 10 }, () => h.post(TICKET)))).map((r) => r.status);
        assert.equal(statuses.filter((s) => s === 202).length, 1);
        assert.equal(statuses.filter((s) => s === 200).length, 9);
        await h.settle();
        assert.equal(h.attended.length, 1);
    } finally { await h.close(); }
});

test('responde sin esperar el diagnóstico (xBackend corta a los 3 s)', async () => {
    const h = await harness({}, () => new Promise<string>(() => {}));
    try {
        const t0 = Date.now();
        assert.equal((await h.post(TICKET)).status, 202);
        assert.ok(Date.now() - t0 < 1500);
    } finally { await h.close(); }
});

test('fallo del flujo: queda auditado como error y no tumba el servidor', async () => {
    const h = await harness({}, async () => { throw new Error('boom'); });
    try {
        assert.equal((await h.post(TICKET)).status, 202);
        await h.settle();
        assert.equal((await h.store.getAudit('support-ticket:tk-812'))?.status, 'error');
        assert.equal((await fetch(`${h.base}/health`)).status, 200);
    } finally { await h.close(); }
});

test('BD caída al reclamar: 503 (no se acepta lo que no puede deduplicarse)', async () => {
    const h = await harness({ onSupportTicket: async () => { throw new Error('db'); } });
    try {
        const res = await h.post(TICKET);
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { error: 'unavailable' });
    } finally { await h.close(); }
});

test('400 JSON/contrato inválido, 413 cuerpo gigante, 404 método o handler ausente', async () => {
    const h = await harness();
    try {
        assert.equal((await h.post('{no')).status, 400);
        assert.equal((await h.post({ ...TICKET, ticket_id: ' ' })).status, 400);
        assert.equal((await h.post({ ...TICKET, summary: 3 })).status, 400);
        assert.equal((await h.post({ ...TICKET, summary: 'x'.repeat(300 * 1024) })).status, 413);
        assert.equal((await fetch(`${h.base}/internal/support-ticket`, { headers: { 'x-internal-secret': SECRET } })).status, 404);
        assert.equal(h.attended.length, 0);
    } finally { await h.close(); }
    const off = await harness({ onSupportTicket: undefined });
    try { assert.equal((await off.post(TICKET)).status, 404); } finally { await off.close(); }
});

test('parseSupportTicket: nulos, ids numéricos y límites', () => {
    assert.deepEqual(parseSupportTicket(TICKET), TICKET);
    const min = parseSupportTicket({ ticket_id: 812, tenant_id: null, tenant_tag: 43, summary: 'x' });
    assert.equal(min?.ticket_id, '812');
    assert.equal(min?.tenant_id, null);
    assert.equal(min?.tenant_tag, '43');
    assert.equal(min?.group_name, null);
    for (const bad of [null, [], 'x', {}, { ...TICKET, ticket_id: 'x'.repeat(129) }, { ...TICKET, ticket_id: {} }, { ...TICKET, tenant_id: {} }, { ...TICKET, summary: undefined }]) {
        assert.equal(parseSupportTicket(bad), null, JSON.stringify(bad));
    }
    assert.ok(parseSupportTicket({ ...TICKET, summary: 'y'.repeat(9000) })!.summary.length <= 2000);
});

// REQ-2026-021 T-04: cliente HTTP M2M hacia xManager (contrato §6.2/§6.3, timeouts 8 s / 12 s, higiene de secretos).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DIAGNOSE_TIMEOUT_MS, RESTART_TIMEOUT_MS, XManagerClient, XManagerError, type XManagerErrorKind } from '../src/tools/xmanagerClient';
import { diagnoseBody, FORBIDDEN_TERM, restartBody, XM_KEY } from './xmanagerFixtures';

interface Call { url: string; init: RequestInit }

function setup(reply: (call: Call) => Response | Promise<Response>, opts: { apiKey?: string | null; port?: number } = {}) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
        const call = { url: String(url), init };
        calls.push(call);
        return reply(call);
    }) as typeof fetch;
    const client = new XManagerClient({ apiKey: opts.apiKey === undefined ? XM_KEY : opts.apiKey, port: opts.port ?? 3000, fetchImpl });
    return { client, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const isKind = (kind: XManagerErrorKind, status?: number) => (e: unknown): boolean =>
    e instanceof XManagerError && e.kind === kind && (status === undefined || e.status === status) && !e.message.includes(XM_KEY);

test('constantes: diagnose 8 s y restart 12 s (> 10 s internos de xManager)', () => {
    assert.equal(DIAGNOSE_TIMEOUT_MS, 8000);
    assert.equal(RESTART_TIMEOUT_MS, 12_000);
});

test('diagnose por q: GET a 100.64.N.8:puerto con apikey, q codificada y sin seguir redirects', async () => {
    const t = setup(() => json(diagnoseBody()), { port: 3010 });
    const q = `A&E %_'${String.fromCharCode(92)} 😀`;
    const d = await t.client.diagnose('43', { q: `  ${q} ` });
    const { url, init } = t.calls[0]!;
    const u = new URL(url);
    assert.equal(u.origin, 'http://100.64.43.8:3010');
    assert.equal(u.pathname, '/v3/ops/channels/diagnose');
    assert.deepEqual([...u.searchParams], [['q', q]]);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('apikey'), XM_KEY);
    assert.equal(d.matches[0]!.channelid, 124);
    assert.equal(d.matches[0]!.diagnosis, 'STREAM_DOWN');
    assert.equal(d.ird.tunersLocked, 6);
});

test('diagnose por channelid', async () => {
    const t = setup(() => json(diagnoseBody()));
    await t.client.diagnose('43', { channelid: 124 });
    assert.equal(new URL(t.calls[0]!.url).search, '?channelid=124');
});

test('diagnose: entradas inválidas se rechazan ANTES de HTTP', async () => {
    const t = setup(() => json(diagnoseBody()));
    for (const q of ['', ' ', 'a', ' a ', 'x'.repeat(61)]) await assert.rejects(t.client.diagnose('43', { q }), isKind('invalid_input'), `q="${q}"`);
    for (const channelid of [0, -5, 1.5, Number.NaN, 2 ** 40]) await assert.rejects(t.client.diagnose('43', { channelid }), isKind('invalid_input'));
    await assert.rejects(t.client.diagnose('43', {}), isKind('invalid_input'));
    for (const pos of ['0', '255', '43;x', '1.2', '']) await assert.rejects(t.client.diagnose(pos, { q: 'ESPN' }), /Posición/);
    assert.equal(t.calls.length, 0);
});

test('sin XMANAGER_APIKEY: fail-closed sin tocar la red', async () => {
    const t = setup(() => json(diagnoseBody()), { apiKey: null });
    await assert.rejects(t.client.diagnose('43', { q: 'ESPN' }), isKind('not_configured'));
    await assert.rejects(t.client.restart('43', 124, { reason: 'x' }), isKind('not_configured'));
    assert.equal(t.calls.length, 0);
});

test('respuesta sanitizada: solo campos del contrato (secretos extra descartados) y texto neutral', async () => {
    const t = setup(() => json(diagnoseBody({ match: { name: `${FORBIDDEN_TERM} Uno`, params: { password: 'hunter2' }, Authorization: 'Basic abc' }, extra: { FASTAPIKEY: 'zzz' } })));
    const out = JSON.stringify(await t.client.diagnose('43', { channelid: 124 }));
    assert.doesNotMatch(out, /hunter2|Basic abc|zzz|FASTAPIKEY|params/);
    assert.doesNotMatch(out, new RegExp(FORBIDDEN_TERM, 'i'));
});

test('diagnose: máximo 5 coincidencias, restartable estricto e ird_summary ausente tolerado', async () => {
    const many = { ...diagnoseBody(), matches: Array.from({ length: 9 }, (_, i) => ({ ...diagnoseBody().matches[0]!, channelid: i + 1, restartable: 'true' })), ird_summary: undefined };
    const d = await setup(() => json(many)).client.diagnose('43', { q: 'ESPN' });
    assert.equal(d.matches.length, 5);
    assert.ok(d.matches.every((m) => m.restartable === false));
    assert.equal(d.ird.available, false);
});

test('diagnose: contrato inválido → invalid_response', async () => {
    const bad: unknown[] = [null, [], {}, { success: false, matches: [] }, { success: true }, diagnoseBody({ match: { diagnosis: 'WAT' } }), diagnoseBody({ match: { channelid: 'x' } })];
    for (const b of bad) await assert.rejects(setup(() => json(b)).client.diagnose('43', { q: 'ESPN' }), isKind('invalid_response'), JSON.stringify(b));
    await assert.rejects(setup(() => new Response('<html>')).client.diagnose('43', { q: 'ESPN' }), isKind('invalid_response'));
});

test('códigos HTTP: se tipifican sin volcar el cuerpo remoto', async () => {
    for (const status of [400, 401, 403, 404, 409, 500, 502, 504]) {
        await assert.rejects(setup(() => json({ error: `pw=hunter2 ${FORBIDDEN_TERM}` }, status)).client.restart('43', 124, { reason: 'x' }), (e: unknown) => {
            assert.ok(isKind('http', status)(e));
            assert.doesNotMatch((e as Error).message, new RegExp(`hunter2|${FORBIDDEN_TERM}`, 'i'));
            return true;
        });
    }
});

test('nodo offline (ECONNREFUSED): unreachable', async () => {
    const t = setup(() => { throw new TypeError('fetch failed'); });
    await assert.rejects(t.client.diagnose('43', { q: 'ESPN' }), isKind('unreachable'));
});

test('restart: POST atómico con body de trazabilidad', async () => {
    const t = setup(() => json(restartBody()));
    const r = await t.client.restart('43', 124, { reason: `Ticket\n812 ${FORBIDDEN_TERM}`, workOrderId: 'wo-1' });
    const { url, init } = t.calls[0]!;
    assert.equal(url, 'http://100.64.43.8:3000/v3/ops/channels/124/restart');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('apikey'), XM_KEY);
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    assert.equal(body['requested_by'], 'xroster:tank');
    assert.equal(body['work_order_id'], 'wo-1');
    assert.match(body['reason']!, /^Ticket 812/);
    assert.doesNotMatch(body['reason']!, new RegExp(FORBIDDEN_TERM, 'i'));
    assert.deepEqual(r, { channelid: 124, name: 'ESPN HD' });
});

test('restart: 200 sin success o con otro channelid → invalid_response', async () => {
    for (const b of [restartBody({ success: false }), restartBody({ channelid: 125 })]) {
        await assert.rejects(setup(() => json(b)).client.restart('43', 124, { reason: 'x' }), isKind('invalid_response'));
    }
});

/** Captura el temporizador real del cliente: verifica su plazo exacto y lo dispara sin esperar (portable entre versiones de Node). */
async function assertCutsAt(t: TestContext, ms: number, run: (c: XManagerClient) => Promise<unknown>, fetchImpl: typeof fetch): Promise<void> {
    const timers: { fire: () => void; ms: number | undefined }[] = [];
    const original = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((fire: () => void, delay?: number) => {
        timers.push({ fire, ms: delay });
        return original(() => undefined, 0);
    }) as unknown as typeof setTimeout);
    const client = new XManagerClient({ apiKey: XM_KEY, port: 3000, fetchImpl });
    let error: unknown = null;
    const p = run(client).catch((e: unknown) => { error = e; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(error, null, 'sin vencer el plazo, la petición sigue en curso');
    assert.deepEqual(timers.map((x) => x.ms), [ms]);
    timers[0]!.fire();
    await p;
    assert.ok(isKind('timeout')(error), String(error));
    assert.match(String(error),new RegExp(`${ms / 1000} s`));
}
const hung = (() => new Promise<Response>(() => {})) as typeof fetch;
// Responde cabeceras pero nunca termina el cuerpo: el plazo cubre también la lectura.
const hungBody = (async () => new Response(new ReadableStream({ start() {} }))) as typeof fetch;

test('L3: diagnose corta exactamente a los 8 s aunque fetch ignore la señal', (t) => assertCutsAt(t, 8000, (c) => c.diagnose('43', { q: 'ESPN' }), hung));
test('L3: diagnose corta a los 8 s con cuerpo colgado', (t) => assertCutsAt(t, 8000, (c) => c.diagnose('43', { q: 'ESPN' }), hungBody));
test('L3: restart corta exactamente a los 12 s', (t) => assertCutsAt(t, 12_000, (c) => c.restart('43', 124, { reason: 'x' }), hung));

test('timeout: aborta la petición en curso', async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl = ((_u: string, init: RequestInit) => { signal = init.signal ?? undefined; return new Promise(() => {}); }) as unknown as typeof fetch;
    const client = new XManagerClient({ apiKey: XM_KEY, port: 3000, fetchImpl, diagnoseTimeoutMs: 5 });
    await assert.rejects(client.diagnose('43', { q: 'ESPN' }), isKind('timeout'));
    assert.equal(signal?.aborted, true);
});

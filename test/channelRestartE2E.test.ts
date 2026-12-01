// REQ-2026-021 T-05 (L2/L3): ticket HTTP → Sentinel → War Room → CONFIRMAR → Tank → post-check, con createApp real y red simulada.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { POST_CHECK_DELAY_MS } from '../src/agents/tank';
import { scriptedRunner, VALID_ENV } from './helpers';
import { channel, diagnoseBody, FORBIDDEN_TERM, OK_CHANNEL, restartBody, TICKET, XM_KEY } from './xmanagerFixtures';

const GROUP = VALID_ENV['WHATSAPP_COMMAND_GROUP_ID']!;
const SECRET = VALID_ENV['XROSTER_WEBHOOK_SECRET']!;
const OWNER_PHONE = '541122334455';
type Json = Record<string, unknown>;

interface XmState {
    diagnose: () => Response | Promise<Response>;
    restart: () => Response | Promise<Response>;
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

async function harness(o: { postCheckDelayMs?: number; env?: Record<string, string> } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'xroster-chan-'));
    const sent: { number: string; text: string }[] = [];
    const xm: { method: string; url: string; apikey: string | null; body: Json | null }[] = [];
    const state: XmState = { diagnose: () => reply(diagnoseBody()), restart: () => reply(restartBody()) };
    const fetchImpl = (async (url: string | URL, init: RequestInit = {}) => {
        const u = String(url);
        if (u.startsWith('http://100.64.')) {
            xm.push({ method: init.method ?? 'GET', url: u, apikey: new Headers(init.headers).get('apikey'), body: init.body ? JSON.parse(String(init.body)) as Json : null });
            return u.includes('/restart') ? state.restart() : state.diagnose();
        }
        sent.push(JSON.parse(String(init.body ?? '{}')) as { number: string; text: string });
        return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const store = new MemoryRosterStore();
    const app = createApp(loadConfig({ ...VALID_ENV, PORT: '0', XPLANNING_LOCAL_DIR: join(dir, 'xPlanning'), SENTINEL_POLL_MS: '3600000', XMANAGER_APIKEY: XM_KEY, ...o.env }), {
        store,
        redis: { async scan() { return ['0', []]; }, async hgetall() { return {}; }, async quit() { return 'OK'; } },
        tenantsDb: {
            async query(_sql: string, params: unknown[] = []) {
                return { rows: params[0] === '43' ? [{ tenantid: 'server43', name: 'Frentones', position: '43', status: 'enabled', options: {}, exact: true }] : [] };
            },
            async end() {}
        },
        runner: scriptedRunner(() => ({ code: 0 })), fetchImpl, webStaticDir: null, postCheckDelayMs: o.postCheckDelayMs ?? 5
    });
    const port = await app.start();
    const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-secret': SECRET }, body: JSON.stringify(body)
    });
    let n = 0;
    const ticket = (over: Json = {}) => post('/internal/support-ticket', { ...TICKET, ...over });
    const say = (text: string) => app.jarvis.handle({ message_id: `M-${++n}`, group_id: GROUP, sender_phone: OWNER_PHONE, from_me: false, text });
    const waitFor = async (re: RegExp, count = 1): Promise<string> => {
        const t0 = Date.now();
        for (;;) {
            const hits = sent.filter((m) => re.test(m.text));
            if (hits.length >= count) return hits[count - 1]!.text;
            if (Date.now() - t0 > 3000) throw new Error(`timeout esperando ${re}\n${sent.map((m) => m.text).join('\n---\n')}`);
            await new Promise((r) => setTimeout(r, 5));
        }
    };
    const proposal = async (over: Json = {}, count = 1): Promise<string> => {
        assert.equal((await ticket(over)).status, 202);
        return /CONFIRMAR (RK-\d+)/.exec(await waitFor(/CONFIRMAR RK-/, count))![1]!;
    };
    const restarts = () => xm.filter((c) => c.method === 'POST');
    const close = async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); };
    return { app, store, sent, xm, state, ticket, say, waitFor, proposal, restarts, close, post };
}

async function run(fn: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>, o: Parameters<typeof harness>[0] = {}): Promise<void> {
    const h = await harness(o);
    try {
        await fn(h);
        // Invariantes de todo escenario: único destino War Room, sin secretos ni término prohibido, sin tocar otros canales.
        for (const m of h.sent) {
            assert.equal(m.number, GROUP);
            assert.doesNotMatch(m.text, new RegExp(`${FORBIDDEN_TERM}|${XM_KEY}|hunter2`, 'i'));
        }
        for (const r of h.restarts()) assert.equal(r.url, 'http://100.64.43.8:3000/v3/ops/channels/124/restart');
        for (const c of h.xm) assert.equal(c.apikey, XM_KEY);
    } finally {
        await h.close();
    }
}

test('post-check por defecto: 20 s', () => assert.equal(POST_CHECK_DELAY_MS, 20_000));

test('E2E 1 — STREAM_DOWN → CONFIRMAR → reinicio único → RECOVERED', () => run(async (h) => {
    const code = await h.proposal();
    assert.equal(h.restarts().length, 0, 'nada se ejecuta sin CONFIRMAR');
    const risk = await h.app.orgCore.stores.riskApprovals.get(code);
    assert.equal(risk?.risk_level, 'MEDIUM');
    assert.equal(risk?.agent_id, 'tank');
    assert.equal(risk?.tool_id, 'xmanager_restart_channel');
    assert.equal(risk!.expires_at.getTime() - risk!.created_at.getTime(), 5 * 60_000);

    h.state.diagnose = () => reply(diagnoseBody({ match: OK_CHANNEL }));
    const r = await h.say(`CONFIRMAR ${code}`);
    assert.match(r.reply ?? '', /Reinicio despachado/);
    const final = await h.waitFor(/RECOVERED/);
    assert.match(final, /Tank/);
    assert.match(final, /4200 kbps/);
    assert.equal(h.restarts().length, 1);
    assert.equal(h.restarts()[0]!.body?.['requested_by'], 'xroster:tank');
    assert.match(String(h.restarts()[0]!.body?.['reason']), /tk-812/);
    const last = h.xm.at(-1)!;
    assert.equal(last.method, 'GET');
    assert.match(last.url, /channelid=124$/);
    assert.equal((await h.store.getAudit('support-ticket:tk-812'))?.status, 'ok');
}));

test('E2E 2 — persiste caído → STILL_DOWN, escala a humano y no reintenta', () => run(async (h) => {
    const code = await h.proposal();
    await h.say(`CONFIRMAR ${code}`);
    const final = await h.waitFor(/STILL_DOWN/);
    assert.match(final, /intervención humana/);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.restarts().length, 1);
}));

test('E2E 3 — SOURCE_OR_IRD_DOWN: informa, sin aprobación ni reinicio', () => run(async (h) => {
    h.state.diagnose = () => reply(diagnoseBody({ match: { diagnosis: 'SOURCE_OR_IRD_DOWN', restartable: false }, ird: { tuners_locked: 2 } }));
    await h.ticket();
    const text = await h.waitFor(/SOURCE_OR_IRD_DOWN/);
    assert.match(text, /IRD: 2\/6/);
    assert.doesNotMatch(text, /CONFIRMAR/);
    assert.equal((await h.app.orgCore.stores.riskApprovals.list({ limit: 10 })).length, 0);
    assert.equal(h.restarts().length, 0);
}));

test('E2E 4 — ambiguo: lista candidatos; el channelid exacto vía @Sentinel habilita la propuesta', () => run(async (h) => {
    h.state.diagnose = () => reply(diagnoseBody({ matches: [channel(), channel({ channelid: 125, chnumber: '12.2', name: 'ESPN 2 HD' })] }));
    await h.ticket();
    assert.doesNotMatch(await h.waitFor(/channelid 125/), /CONFIRMAR/);
    assert.equal((await h.app.orgCore.stores.riskApprovals.list({ limit: 10 })).length, 0);
    h.state.diagnose = () => reply(diagnoseBody());
    const r = await h.say('@Sentinel diagnosticar 43 124');
    assert.match(r.reply ?? '', /CONFIRMAR RK-\d+/);
    assert.match(h.xm.at(-1)!.url, /channelid=124$/);
}));

test('idempotencia E2E: el mismo ticket no duplica diagnóstico ni mensaje', () => run(async (h) => {
    await h.proposal();
    const res = await h.ticket();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { accepted: true, duplicate: true });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.sent.length, 1);
    assert.equal(h.xm.length, 1);
}));

test('L3 — dos CONFIRMAR simultáneos del mismo código: exactamente 1 reinicio', () => run(async (h) => {
    const code = await h.proposal();
    h.state.restart = async () => { await new Promise((r) => setTimeout(r, 20)); return reply(restartBody()); };
    const replies = await Promise.all([1, 2, 3].map(() => h.say(`CONFIRMAR ${code}`)));
    assert.equal(replies.filter((r) => /Reinicio despachado/.test(r.reply ?? '')).length, 1);
    await h.waitFor(/STILL_DOWN/);
    assert.equal(h.restarts().length, 1);
}));

test('segundo ticket del mismo canal: reutiliza la propuesta vigente', () => run(async (h) => {
    const a = await h.proposal();
    const b = await h.proposal({ ticket_id: 'tk-813' }, 2);
    assert.equal(a, b);
    assert.equal((await h.app.orgCore.stores.riskApprovals.list({ limit: 10 })).length, 1);
}));

test('RF-06 — cooldown 15 min: segundo CONFIRMAR rechazado con minutos; OVERRIDE de Dirección lo permite', () => run(async (h) => {
    await h.say(`CONFIRMAR ${await h.proposal()}`);
    await h.waitFor(/STILL_DOWN/);

    const second = await h.proposal({ ticket_id: 'tk-813' }, 2);
    assert.match(await h.waitFor(/CONFIRMAR RK-/, 2), /Cooldown activo/);
    const rejected = await h.say(`CONFIRMAR ${second}`);
    assert.match(rejected.reply ?? '', /Cooldown activo.*quedan 15 min/);
    assert.equal(h.restarts().length, 1);

    const third = await h.proposal({ ticket_id: 'tk-814' }, 3);
    const m2m = await h.app.orgCore.riskGate.confirm(third, { decidedBy: 'bot', channel: 'm2m', overrideVeto: true });
    assert.equal(m2m.outcome, 'failed', 'M2M no puede saltar el cooldown');
    const fourth = await h.proposal({ ticket_id: 'tk-815' }, 4);
    assert.match((await h.say(`CONFIRMAR ${fourth} OVERRIDE`)).reply ?? '', /Reinicio despachado/);
    assert.equal(h.restarts().length, 2);
    await h.waitFor(/STILL_DOWN/, 2);
}));

test('RF-06 — dos códigos distintos del mismo canal confirmados a la vez: 1 reinicio', () => run(async (h) => {
    const propose = () => h.app.orgCore.riskGate.execute({
        agentId: 'tank', toolId: 'xmanager_restart_channel', input: { position: '43', channelid: 124, reason: 'x' }, summary: 's',
        analysis: { impact: { level: 'MEDIUM', note: '' }, reversibility: { level: 'LOW', note: '' }, exposure: { level: 'LOW', note: '' }, security: { level: 'LOW', note: '' }, budget: { level: 'LOW', note: '' } }
    });
    const codes = (await Promise.all([propose(), propose()])).map((r) => (r.status === 'awaiting_approval' ? r.approval.code : ''));
    await Promise.all(codes.map((c) => h.say(`CONFIRMAR ${c}`)));
    assert.equal(h.restarts().length, 1);
    await h.waitFor(/STILL_DOWN/);
}));

test('reinicio rechazado por xManager (409): falla informada, sin post-check y sin consumir cooldown', () => run(async (h) => {
    h.state.restart = () => reply({ error: 'hunter2' }, 409);
    const r = await h.say(`CONFIRMAR ${await h.proposal()}`);
    assert.match(r.reply ?? '', /Falló[\s\S]*409/);
    assert.equal(h.xm.filter((c) => c.method === 'GET').length, 1);
    h.state.restart = () => reply(restartBody());
    const again = await h.say(`CONFIRMAR ${await h.proposal({ ticket_id: 'tk-813' }, 2)}`);
    assert.match(again.reply ?? '', /Reinicio despachado/);
    await h.waitFor(/STILL_DOWN/);
}));

test('reinicio con resultado incierto (504): no reintenta y conserva el cooldown', () => run(async (h) => {
    h.state.restart = () => reply({}, 504);
    const r = await h.say(`CONFIRMAR ${await h.proposal()}`);
    assert.match(r.reply ?? '', /Falló[\s\S]*[Rr]esultado incierto/);
    assert.ok((await h.store.getFlag('xmanager_restart:43:124')) !== null);
    assert.equal(h.restarts().length, 1);
}));

test('post-check imposible (nodo offline): se informa sin afirmar recuperación', () => run(async (h) => {
    const code = await h.proposal();
    h.state.diagnose = () => { throw new TypeError('fetch failed'); };
    await h.say(`CONFIRMAR ${code}`);
    const text = await h.waitFor(/post-check/i);
    assert.match(text, /STILL_DOWN/);
    assert.match(text, /no se pudo verificar/i);
    assert.doesNotMatch(text, /RECOVERED/);
}));

test('L3 — nodo offline en un ticket no bloquea otros pedidos', () => run(async (h) => {
    h.state.diagnose = () => new Promise<Response>(() => {});
    assert.equal((await h.ticket()).status, 202);
    assert.match((await h.say('STATUS')).reply ?? '', /STATUS/);
}));

test('L3 — nodo inalcanzable: reportado en War Room', () => run(async (h) => {
    h.state.diagnose = () => { throw new TypeError('ECONNREFUSED'); };
    await h.ticket();
    assert.match(await h.waitFor(/inalcanzable/), /Sentinel/);
}));

test('sin XMANAGER_APIKEY: informa y nunca sale a la red', () => run(async (h) => {
    await h.ticket();
    await h.waitFor(/XMANAGER_APIKEY no está configurada/);
    assert.equal(h.xm.length, 0);
}, { env: { XMANAGER_APIKEY: '' } }));

test('CANCELAR: no ejecuta nada', () => run(async (h) => {
    const code = await h.proposal();
    assert.match((await h.say(`CANCELAR ${code}`)).reply ?? '', /Cancelada/);
    assert.match((await h.say(`CONFIRMAR ${code}`)).reply ?? '', /ya fue decidida/);
    assert.equal(h.restarts().length, 0);
}));

test('no autorizado: un teléfono ajeno no puede confirmar', () => run(async (h) => {
    const code = await h.proposal();
    const r = await h.app.jarvis.handle({ message_id: 'X1', group_id: GROUP, sender_phone: '549000000000', from_me: false, text: `CONFIRMAR ${code}` });
    assert.equal(r.status, 'unauthorized');
    assert.equal(h.restarts().length, 0);
}));

test('shutdown durante la espera: cierra sin demorar y avisa que falta verificar', async () => {
    const h = await harness({ postCheckDelayMs: 60_000 });
    const t0 = Date.now();
    try {
        await h.say(`CONFIRMAR ${await h.proposal()}`);
    } finally {
        await h.close();
    }
    assert.ok(Date.now() - t0 < 5000);
    assert.match(h.sent.at(-1)!.text, /verificación interrumpida/i);
});

test('Regla de terminología neutra: cero apariciones en el código y tests del requerimiento', () => {
    const root = join(__dirname, '..');
    const files = [
        'src/tools/xmanagerClient.ts', 'src/core/restartCooldown.ts', 'src/core/supportTickets.ts', 'src/agents/channelTriage.ts', 'src/agents/tank.ts',
        'src/agents/sentinel.ts', 'src/server.ts', 'src/app.ts', 'src/config.ts', 'org/roles/tank/ROLE.md', 'org/roles/sentinel/ROLE.md', '.env.example',
        'test/xmanagerFixtures.ts', 'test/xmanagerClient.test.ts', 'test/xmanagerTools.test.ts', 'test/supportTicketWebhook.test.ts', 'test/channelTriage.test.ts',
        'test/channelRestartE2E.test.ts'
    ];
    for (const f of files) assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), new RegExp(FORBIDDEN_TERM, 'i'), f);
});

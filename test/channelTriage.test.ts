// REQ-2026-021 T-05 (L1): extracción de canal, resolución de tenant y clasificación de Sentinel (sin red ni HTTP).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelTriage, extractChannelQueries } from '../src/agents/channelTriage';
import type { TenantRecord } from '../src/db/tenantsRepo';
import type { SupportTicket } from '../src/core/webhook';
import { XManagerError, type ChannelDiagnosis, type ChannelMatch, type ChannelQuery } from '../src/tools/xmanagerClient';
import { FORBIDDEN_TERM, TICKET } from './xmanagerFixtures';

test('extractChannelQueries: aísla el canal del reclamo', () => {
    const cases: [string, ChannelQuery[]][] = [
        ['Cliente reporta ESPN HD congelado / sin señal', [{ q: 'ESPN HD' }]],
        ['No anda el canal TNT Sports, por favor revisar', [{ q: 'TNT Sports' }]],
        ['espn 2 pixelado', [{ q: 'espn 2' }]],
        ['Se cayó el canal 9', [{ q: 'canal 9' }]],
        ['Canal 12.1 sin audio desde hace 2 horas', [{ q: 'Canal 12.1' }]],
        ['A&E y Disney+ caídos', [{ q: 'A&E' }, { q: 'Disney+' }]],
        ['channelid: 124 caído (ESPN HD)', [{ channelid: 124 }]],
        ['Hay problemas con el servicio, no funciona nada', []],
        ['HD', []],
        ['', []],
        ['😀😀', []]
    ];
    for (const [summary, expected] of cases) assert.deepEqual(extractChannelQueries(summary), expected, summary);
});

test('extractChannelQueries: ignora el nombre del tenant/grupo, acota a 4 consultas y descarta tramos fuera de 2..60', () => {
    assert.deepEqual(extractChannelQueries('Frentones: ESPN HD caído', ['Frentones [43]', null]), [{ q: 'ESPN HD' }]);
    assert.equal(extractChannelQueries('AA1, BB2, CC3, DD4, EE5, FF6').length, 4);
    assert.deepEqual(extractChannelQueries('x'.repeat(61)), []);
    assert.deepEqual(extractChannelQueries('ESPN, espn'), [{ q: 'ESPN' }]);
});

const T43: TenantRecord = { tenantid: 'server43', name: 'Frentones', position: '43', status: 'enabled', options: {} };
const T44: TenantRecord = { tenantid: 'acme', name: 'Acme Cable', position: '44', status: 'enabled', options: {} };
const match = (over: Partial<ChannelMatch> = {}): ChannelMatch => ({
    channelid: 124, chnumber: '12.1', name: 'ESPN HD', kind: 'live', active: true, online: false, bitrateKbps: 0, sourceError: 'no_signal_or_zero_bitrate',
    diagnosis: 'STREAM_DOWN', restartable: true, ...over
});

function setup(o: {
    tenants?: Record<string, TenantRecord[]>;
    diagnose?: (position: string, q: ChannelQuery) => ChannelDiagnosis;
    cooldownRemainingMs?: number;
} = {}) {
    const tenants = o.tenants ?? { server43: [T43], '43': [T43], acme: [T44] };
    const asked: string[] = [];
    const diagnosed: { agent: string; tool: string; input: Record<string, unknown> }[] = [];
    const proposals: { position: string; channelid: number; reason: string }[] = [];
    const triage = new ChannelTriage({
        tenants: {
            async find(ref) { asked.push(ref); return tenants[ref] ?? []; }
        },
        registry: {
            async invoke(agent, tool, input) {
                const i = input as Record<string, unknown>;
                diagnosed.push({ agent, tool, input: i });
                return (o.diagnose ?? (() => ({ ird: { available: true, tunersTotal: 6, tunersLocked: 6 }, matches: [match()] })))(String(i['position']), i as ChannelQuery);
            }
        },
        propose: async (r) => { proposals.push(r); return { code: 'RK-1234', expiresInMs: 300_000, cooldownRemainingMs: o.cooldownRemainingMs ?? 0, reused: false }; }
    });
    const attend = (over: Partial<SupportTicket> = {}) => triage.attend({ ...TICKET, ...over });
    return { triage, attend, asked, diagnosed, proposals };
}
const withMatches = (...matches: ChannelMatch[]) => ({ diagnose: () => ({ ird: { available: true, tunersTotal: 6, tunersLocked: 6 }, matches }) });

test('tenant: tenant_id resuelve; tag no se consulta', async () => {
    const t = setup();
    await t.attend();
    assert.deepEqual(t.asked, ['server43']);
    assert.deepEqual(t.diagnosed[0], { agent: 'sentinel', tool: 'xmanager_diagnose_channel', input: { position: '43', q: 'ESPN HD' } });
});

test('tenant: fallback a tenant_tag numérico, serverN o alfanumérico', async () => {
    for (const [tag, pos] of [['43', '43'], ['server43', '43'], ['acme', '44']] as const) {
        const t = setup();
        await t.attend({ tenant_id: null, tenant_tag: tag });
        assert.equal(t.diagnosed[0]?.input['position'], pos, tag);
    }
    const t = setup();
    await t.attend({ tenant_id: 'desconocido', tenant_tag: 'acme' });
    assert.deepEqual(t.asked, ['desconocido', 'acme']);
    assert.equal(t.diagnosed[0]?.input['position'], '44');
});

test('tenant: 0 coincidencias, ambiguo, sin referencias o posición inválida → informa y no diagnostica ni propone', async () => {
    const cases: [Partial<SupportTicket>, Record<string, TenantRecord[]>, RegExp][] = [
        [{ tenant_id: 'nope', tenant_tag: 'nada' }, {}, /0 coincidencias/],
        [{ tenant_id: null, tenant_tag: 'acme' }, { acme: [T43, T44] }, /2 coincidencias/],
        // id ambiguo: no se "arregla" adivinando con el tag
        [{ tenant_id: 'server43', tenant_tag: 'acme' }, { server43: [T43, T44], acme: [T44] }, /2 coincidencias/],
        [{ tenant_id: null, tenant_tag: null }, {}, /sin tenant_id ni tenant_tag/],
        [{}, { server43: [{ ...T43, position: '999' }] }, /osición/]
    ];
    for (const [over, tenants, re] of cases) {
        const t = setup({ tenants });
        const text = await t.attend(over);
        assert.match(text, re);
        assert.match(text, /No se diagnosticó ni reinició nada/);
        assert.doesNotMatch(text, /CONFIRMAR/);
        assert.equal(t.diagnosed.length + t.proposals.length, 0);
    }
});

test('RF-04: STREAM_DOWN único y restartable → diagnóstico + CONFIRMAR', async () => {
    const t = setup();
    const text = await t.attend();
    assert.deepEqual(t.proposals.map(({ position, channelid }) => ({ position, channelid })), [{ position: '43', channelid: 124 }]);
    assert.match(t.proposals[0]!.reason, /tk-812/);
    for (const re of [/Sentinel/, /ESPN HD/, /channelid 124/, /STREAM_DOWN/, /IRD: 6\/6/, /CONFIRMAR RK-1234/, /5 min/]) assert.match(text, re);
});

test('RF-04: IRD sin datos se advierte en la propuesta', async () => {
    const t = setup({ diagnose: () => ({ ird: { available: false, tunersTotal: 0, tunersLocked: 0 }, matches: [match()] }) });
    assert.match(await t.attend(), /IRD: sin datos/);
});

test('RF-03 y estados no reiniciables: informan sin proponer', async () => {
    for (const diagnosis of ['SOURCE_OR_IRD_DOWN', 'OK', 'CHANNEL_DISABLED', 'STREAMER_UNREACHABLE'] as const) {
        const t = setup(withMatches(match({ diagnosis, restartable: true })));
        const text = await t.attend();
        assert.match(text, new RegExp(diagnosis));
        assert.doesNotMatch(text, /CONFIRMAR/);
        assert.equal(t.proposals.length, 0, diagnosis);
    }
    const t = setup(withMatches(match({ restartable: false })));
    assert.doesNotMatch(await t.attend(), /CONFIRMAR/);
    assert.equal(t.proposals.length, 0);
});

test('RF-08: >1 candidato lista channelid/chnumber/nombre/estado sin CONFIRMAR', async () => {
    const t = setup(withMatches(match(), match({ channelid: 125, chnumber: '12.2', name: 'ESPN 2', diagnosis: 'OK' })));
    const text = await t.attend();
    for (const re of [/channelid 124 · 12\.1 · ESPN HD — STREAM_DOWN/, /channelid 125 · 12\.2 · ESPN 2 — OK/, /@Sentinel diagnosticar 43 <channelid>/]) assert.match(text, re);
    assert.doesNotMatch(text, /CONFIRMAR/);
    assert.equal(t.proposals.length, 0);
});

test('RF-08: dos canales distintos mencionados también desambiguan; el mismo canal repetido no', async () => {
    const byQ = (same: boolean) => setup({
        diagnose: (_p, q) => ({ ird: { available: true, tunersTotal: 6, tunersLocked: 6 }, matches: [match(q.q === 'Fox' && !same ? { channelid: 200, name: 'Fox' } : {})] })
    });
    const two = byQ(false);
    assert.doesNotMatch(await two.attend({ summary: 'ESPN HD y Fox caídos' }), /CONFIRMAR/);
    assert.equal(two.proposals.length, 0);
    const one = byQ(true);
    assert.match(await one.attend({ summary: 'ESPN HD y Fox caídos' }), /CONFIRMAR/);
});

test('sin canal en el summary o sin coincidencias: informa sin proponer', async () => {
    const none = setup();
    assert.match(await none.attend({ summary: 'no funciona nada' }), /canal/i);
    assert.equal(none.diagnosed.length, 0);
    const zero = setup(withMatches());
    assert.match(await zero.attend(), /No encontré/);
    const http404 = setup({ diagnose: () => { throw new XManagerError('http', 'x', 404); } });
    assert.match(await http404.attend({ summary: 'channelid 99999' }), /No encontré/);
    for (const t of [none, zero, http404]) assert.equal(t.proposals.length, 0);
});

test('channelid pedido ≠ channelid devuelto: se descarta', async () => {
    const t = setup(withMatches(match({ channelid: 999 })));
    assert.match(await t.attend({ summary: 'channelid 124 caído' }), /No encontré/);
    assert.equal(t.proposals.length, 0);
});

test('L3: nodo inalcanzable o timeout → lo informa y no sigue consultando', async () => {
    for (const kind of ['timeout', 'unreachable', 'not_configured', 'invalid_response'] as const) {
        const t = setup({ diagnose: () => { throw new XManagerError(kind, `detalle ${kind}`); } });
        const text = await t.attend({ summary: 'ESPN HD y Fox caídos' });
        assert.match(text, new RegExp(`detalle ${kind}`));
        assert.doesNotMatch(text, /CONFIRMAR/);
        assert.equal(t.diagnosed.length, 1);
    }
});

test('L3: BD de tenants caída → informa', async () => {
    const t = setup();
    (t.triage as unknown as { o: { tenants: { find: () => Promise<never> } } }).o.tenants.find = async () => { throw new Error('pg'); };
    assert.match(await t.attend(), /No se pudo consultar/);
});

test('cooldown vigente: la propuesta avisa minutos y cómo lo salta Dirección', async () => {
    const text = await setup({ cooldownRemainingMs: 7 * 60_000 }).attend();
    assert.match(text, /[Cc]ooldown/);
    assert.match(text, /7 min/);
    assert.match(text, /CONFIRMAR RK-1234 OVERRIDE/);
});

test('datos externos: una línea, acotados y neutrales (incluso con formato WhatsApp)', async () => {
    const t = setup();
    const text = await t.attend({ summary: `ESPN HD caído\n*_${FORBIDDEN_TERM}_* ${'z'.repeat(1500)}`, ticket_id: `T_${FORBIDDEN_TERM}`, group_name: `${FORBIDDEN_TERM.toUpperCase()}SERVER` });
    assert.doesNotMatch(text, new RegExp(FORBIDDEN_TERM, 'i'));
    assert.ok(text.length < 1200, String(text.length));
    assert.doesNotMatch(t.proposals[0]!.reason, new RegExp(FORBIDDEN_TERM, 'i'));
});

test('consulta en War Room: "diagnosticar <tenant> <channelid|nombre>" cierra la desambiguación', async () => {
    const t = setup();
    assert.match((await t.triage.command('diagnosticar 43 124'))!, /CONFIRMAR RK-1234/);
    assert.deepEqual(t.diagnosed[0]!.input, { position: '43', channelid: 124 });
    await t.triage.command('diagnosticá server43 ESPN HD');
    assert.deepEqual(t.diagnosed[1]!.input, { position: '43', q: 'ESPN HD' });
    assert.match((await t.triage.command('diagnosticar 99 ESPN'))!, /0 coincidencias/);
    for (const other of ['qué está caído?', 'hay canales caídos en 43?', 'diagnosticar', 'diagnosticar 43']) assert.equal(await t.triage.command(other), null, other);
});

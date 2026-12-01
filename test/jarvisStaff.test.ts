// Jarvis: menciones a los funcionarios v2 y decisión de códigos RK- desde WhatsApp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { ApprovalManager } from '../src/core/approvals';
import { Jarvis, detectMention, parseCommand, type SpecialistAgent, type SpecialistName } from '../src/core/jarvis';
import type { WebhookPayload } from '../src/core/webhook';
import { createOrgCore } from '../src/org/core';
import type { RiskAnalysis } from '../src/org/riskGate';
import { ProviderRouter } from '../src/providers/providerRouter';
import { GROUP, OWNER, completion, fakeAdapter, fakeMessenger, fixedClock } from './helpers';

function agent(name: SpecialistName): SpecialistAgent & { calls: string[] } {
    const calls: string[] = [];
    return { name, calls, async handle(req) { calls.push(req.text); return `respuesta de ${name}`; } };
}

function setup(opts: { classify?: string; withoutRiskGate?: boolean } = {}) {
    const store = new MemoryRosterStore();
    const messenger = fakeMessenger();
    const { clock, advance } = fixedClock();
    const gemini = fakeAdapter('gemini', () => completion(opts.classify ?? 'ninguno'));
    const core = createOrgCore({ store, clock });
    const agents = {
        sentinel: agent('sentinel'), tank: agent('tank'), shikamaru: agent('shikamaru'), axelrod: agent('axelrod'), atlas: agent('atlas'),
        cerverus: agent('cerverus'), skipper: agent('skipper')
    };
    const jarvis = new Jarvis({
        commandGroupId: GROUP, ownerPhones: new Set([OWNER]), store, messenger, approvals: new ApprovalManager({ store, clock }),
        router: new ProviderRouter({ store, adapters: { gemini }, clock }), agents, clock,
        sentinelControl: { async silence() { return ''; }, async activeAlertCount() { return 0; } },
        ...(opts.withoutRiskGate ? {} : { riskGate: core.riskGate })
    });
    const last = (): string => messenger.sent.at(-1)!.text;
    return { core, messenger, gemini, agents, jarvis, advance, last };
}

let seq = 0;
function msg(text: string, over: Partial<WebhookPayload> = {}): WebhookPayload {
    return { message_id: `S${++seq}`, group_id: GROUP, sender_phone: OWNER, sender_name: 'Op', from_me: false, text, timestamp: 1763980000, ...over };
}

const RISK: RiskAnalysis = {
    impact: { level: 'MEDIUM', note: 'corte breve' }, reversibility: { level: 'LOW', note: 'start' }, exposure: { level: 'LOW', note: 'un tenant' },
    security: { level: 'LOW', note: 'sin cambios' }, budget: { level: 'LOW', note: 'sin LLM' }
};

async function riskRequest(t: ReturnType<typeof setup>, level: 'MEDIUM' | 'HIGH' = 'MEDIUM', impl: () => Promise<string> = async () => 'reinicio ok'): Promise<string> {
    t.core.registry.register('ssh.xworker_action', impl);
    const r = await t.core.riskGate.execute({
        agentId: 'tank', toolId: 'ssh.xworker_action', input: { unit: 'streamer' }, summary: 'Reiniciar streamer',
        analysis: { ...RISK, impact: { level, note: 'impacto' } }
    });
    assert.equal(r.status, 'awaiting_approval');
    return r.status === 'awaiting_approval' ? r.approval.code : '';
}
const status = async (t: ReturnType<typeof setup>, code: string) => (await t.core.stores.riskApprovals.get(code))?.status;

test('menciones a Axelrod/Atlas/Cerverus/Skipper: enrutan sin LLM, con y sin @, y firman', async () => {
    const t = setup();
    const cases = [['axelrod', /^📊 \*Axelrod\*/], ['atlas', /^📋 \*Atlas\*/], ['cerverus', /^🔒 \*Cerverus\*/], ['skipper', /^🚀 \*Skipper\*/]] as const;
    for (const [name, signature] of cases) {
        assert.equal(detectMention(`che @${name} hola`)?.agent, name);
        await t.jarvis.handle(msg(`@${name.toUpperCase()} resumen`));
        assert.match(t.last(), signature);
        await t.jarvis.handle(msg(`${name}, resumen`));
        assert.deepEqual(t.agents[name].calls, ['resumen', 'resumen']);
    }
    assert.equal(t.gemini.seen.length, 0);
});

test('mensaje ambiguo: el clasificador conoce a los funcionarios nuevos', async () => {
    const t = setup({ classify: 'Axelrod' });
    await t.jarvis.handle(msg('cuánto llevamos gastado'));
    assert.equal(t.agents.axelrod.calls.length, 1);
    for (const n of ['axelrod', 'atlas', 'cerverus', 'skipper']) assert.match(t.gemini.seen[0]!.system ?? '', new RegExp(`${n} =`));
});

test('AYUDA y respuesta sin agente nombran a los funcionarios nuevos y los códigos RK-', async () => {
    const t = setup();
    await t.jarvis.handle(msg('AYUDA'));
    await t.jarvis.handle(msg('hola'));
    for (const { text } of t.messenger.sent) for (const n of ['@Axelrod', '@Atlas', '@Cerverus', '@Skipper']) assert.ok(text.includes(n), n);
    assert.match(t.messenger.sent[0]!.text, /RK-/);
    assert.match(t.messenger.sent[0]!.text, /OVERRIDE/);
});

test('parseCommand: OVERRIDE solo como segundo argumento exacto de CONFIRMAR', () => {
    assert.deepEqual(parseCommand('confirmar rk-1234 override'), { type: 'confirm', code: 'RK-1234', override: true });
    assert.deepEqual(parseCommand('CONFIRMAR RK-1234 dale'), { type: 'confirm', code: 'RK-1234' });
    assert.deepEqual(parseCommand('CONFIRMAR RK-1234 sin override'), { type: 'confirm', code: 'RK-1234' });
    assert.deepEqual(parseCommand('CANCELAR RK-1234 OVERRIDE'), { type: 'cancel', code: 'RK-1234' });
});

test('CONFIRMAR RK-: ejecuta una sola vez por RiskGate y registra al humano y el canal', async () => {
    const t = setup();
    let runs = 0;
    const code = await riskRequest(t, 'MEDIUM', async () => { runs++; return 'reinicio ok'; });
    await t.jarvis.handle(msg(`CONFIRMAR ${code}`));
    assert.match(t.last(), /✅[\s\S]*reinicio ok/);
    await t.jarvis.handle(msg(`CONFIRMAR ${code}`));
    assert.match(t.last(), /ya fue decidida/);
    assert.equal(runs, 1);
    const a = (await t.core.stores.riskApprovals.get(code))!;
    assert.deepEqual([a.status, a.decided_by, a.decided_channel], ['confirmed', OWNER, 'whatsapp']);
});

test('CONFIRMAR RK-: un fallo del handler se informa', async () => {
    const t = setup();
    const code = await riskRequest(t, 'MEDIUM', async () => { throw new Error('unidad inexistente'); });
    await t.jarvis.handle(msg(`CONFIRMAR ${code}`));
    assert.match(t.last(), /❌[\s\S]*unidad inexistente/);
});

test('CONFIRMAR RK- HIGH: OVERRIDE no reemplaza el dictamen; con veto hace falta OVERRIDE explícito', async () => {
    const t = setup();
    const code = await riskRequest(t, 'HIGH');
    await t.jarvis.handle(msg(`CONFIRMAR ${code} OVERRIDE`));
    assert.match(t.last(), /dictamen/);
    await t.core.riskGate.attachSecurityReview(code, 'cerverus', { verdict: 'VETO_REQUIRES_HUMAN_OVERRIDE', notes: 'expone credenciales' });
    await t.jarvis.handle(msg(`CONFIRMAR ${code}`));
    assert.match(t.last(), new RegExp(`expone credenciales[\\s\\S]*CONFIRMAR ${code} OVERRIDE`));
    assert.equal(await status(t, code), 'pending');
    await t.jarvis.handle(msg(`confirmar ${code.toLowerCase()} override`));
    assert.match(t.last(), /✅[\s\S]*veto/);
    assert.equal(await status(t, code), 'confirmed');
});

test('CANCELAR RK-: cancela; vencida, inexistente y malformada responden sin ejecutar', async () => {
    const t = setup();
    const a = await riskRequest(t);
    await t.jarvis.handle(msg(`CANCELAR ${a}`));
    assert.equal(await status(t, a), 'cancelled');
    assert.match(t.last(), /🚫/);
    for (const verb of ['CONFIRMAR', 'CANCELAR']) {
        const b = await riskRequest(t);
        t.advance(5 * 60_000 + 1);
        await t.jarvis.handle(msg(`${verb} ${b}`));
        assert.match(t.last(), /venci/);
        assert.equal(await status(t, b), 'expired');
    }
    await t.jarvis.handle(msg('CONFIRMAR RK-0000'));
    assert.match(t.last(), /No existe la solicitud RK-0000/);
    await t.jarvis.handle(msg('CONFIRMAR RK-X'));
    assert.match(t.last(), /Código inválido/);
});

test('remitente no autorizado no puede decidir un RK-', async () => {
    const t = setup();
    const code = await riskRequest(t);
    assert.equal((await t.jarvis.handle(msg(`CONFIRMAR ${code}`, { sender_phone: '5491199999999' }))).status, 'unauthorized');
    assert.equal(await status(t, code), 'pending');
});

test('sin riskGate conectado, RK- no se decide', async () => {
    const t = setup({ withoutRiskGate: true });
    const code = await riskRequest(t);
    await t.jarvis.handle(msg(`CONFIRMAR ${code}`));
    assert.match(t.last(), /Código inválido/);
    assert.equal(await status(t, code), 'pending');
});

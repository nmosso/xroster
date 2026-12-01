// T-03 (REQ-2026-016 RF-01 · §6.1.1): Atlas N2 — triaje, conciliación con el Risk Gate, cierre con evidencia y corte operativo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATLAS_AUDIT_FLAG, Atlas, createTicketsReader, type AtlasAudit, type TicketsReader } from '../src/agents/atlas';
import { createOrgCore } from '../src/org/core';
import type { RiskAnalysis } from '../src/org/riskGate';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED } from '../src/db/store';
import { fixedClock } from './helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ANALYSIS: RiskAnalysis = {
    impact: { level: 'MEDIUM', note: 'x' }, reversibility: { level: 'LOW', note: 'x' }, exposure: { level: 'LOW', note: 'x' },
    security: { level: 'LOW', note: 'x' }, budget: { level: 'LOW', note: 'x' }
};
const HUMAN = { decidedBy: 'director', channel: 'cpanel' as const };

async function setup(tickets?: TicketsReader) {
    const clock = fixedClock('2026-11-30T11:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const atlas = new Atlas({ core, store, clock: clock.clock, ...(tickets ? { tickets } : {}) });
    atlas.register(core.scheduler);
    const triage = () => core.scheduler.runNow('atlas', 'work-orders-triage');
    const cut = () => core.scheduler.runNow('atlas', 'sla-and-backlog-audit');
    const order = async (code: string) => (await core.workOrders.get(code))!.order;
    const comments = async (code: string, actor = 'atlas') => (await core.workOrders.get(code))!.events
        .filter((e) => e.event_type === 'comment' && e.actor_id === actor).map((e) => String(e.details['text']));
    const audit = async () => JSON.parse((await store.getFlag(ATLAS_AUDIT_FLAG))!) as AtlasAudit;
    const incident = () => core.workOrders.create({
        createdBy: 'sentinel', assignedTo: 'tank', title: 'CAÍDO 43', priority: 'P1', payload: { source: 'sentinel', kind: 'qos_incident', component: 'streamer', tenant_position: '43' }
    });
    const awaiting = async () => {
        core.registry.register('ssh.xworker_action', async () => 'ok');
        const wo = await incident();
        await core.workOrders.claimNext('tank');
        const r = await core.riskGate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: ANALYSIS, workOrderId: wo.id });
        await core.workOrders.updateStatus(wo.code, 'tank', 'awaiting_risk_approval');
        return { wo, code: r.status === 'awaiting_approval' ? r.approval.code : '' };
    };
    return { clock, store, core, atlas, triage, cut, order, comments, audit, incident, awaiting };
}

test('triaje: sin órdenes o solo recientes → skipped_no_work (0 tokens)', async () => {
    const t = await setup();
    assert.equal((await t.triage()).status, 'skipped_no_work');
    await t.incident();
    t.clock.advance(30 * MIN);
    const r = await t.triage();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used], ['skipped_no_work', false, 0]);
});

test('triaje: open > 2 h → comentario de seguimiento una vez por día, sin duplicar', async () => {
    const t = await setup();
    const wo = await t.incident();
    t.clock.advance(3 * HOUR);
    const r = await t.triage();
    assert.deepEqual([r.status, r.llm_invoked], ['ok', false]);
    const c = await t.comments(wo.code);
    assert.equal(c.length, 1);
    assert.match(c[0]!, /sin reclamar.*tank/i);
    t.clock.advance(30 * MIN);
    assert.equal((await t.triage()).status, 'skipped_no_work');
    t.clock.advance(24 * HOUR);
    assert.equal((await t.triage()).status, 'ok');
    assert.equal((await t.comments(wo.code)).length, 2);
});

test('triaje: in_progress estancada > 2 h se comenta', async () => {
    const t = await setup();
    const wo = await t.incident();
    await t.core.workOrders.claimNext('tank');
    t.clock.advance(2 * HOUR + MIN);
    await t.triage();
    assert.match((await t.comments(wo.code))[0]!, /sin avance/i);
});

test('triaje: blocked → elevada a jarvis en el timeline una sola vez y reflejada en atlas_last_audit', async () => {
    const t = await setup();
    const wo = await t.incident();
    await t.core.workOrders.updateStatus(wo.code, 'tank', 'blocked', 'sin acceso');
    await t.triage();
    assert.match((await t.comments(wo.code))[0]!, /jarvis/);
    t.clock.advance(3 * HOUR);
    assert.equal((await t.triage()).status, 'skipped_no_work');
    await t.cut();
    const a = await t.audit();
    assert.deepEqual([a.blocked, a.blocked_codes], [1, [wo.code]]);
});

test('triaje: orden abierta asignada a atlas se deriva al especialista según ROLE.md', async () => {
    const t = await setup();
    const infra = await t.core.workOrders.create({ createdBy: 'cerverus', assignedTo: 'atlas', title: 'infra', payload: { kind: 'exposure' } });
    const release = await t.core.workOrders.create({ createdBy: 'jarvis', assignedTo: 'atlas', title: 'release', payload: { kind: 'release' } });
    const other = await t.core.workOrders.create({ createdBy: 'cerverus', assignedTo: 'atlas', title: 'l2', payload: { kind: 'l2_violation' } });
    await t.triage();
    assert.deepEqual([(await t.order(infra.code)).assigned_to, (await t.order(release.code)).assigned_to, (await t.order(other.code)).assigned_to], ['tank', 'skipper', 'atlas']);
    assert.equal((await t.order(infra.code)).hop_count, 1);
});

test('triaje: respeta max_hops — la derivación excedida bloquea la orden sin tumbar la rutina', async () => {
    const t = await setup();
    const wo = await t.core.workOrders.create({ createdBy: 'cerverus', assignedTo: 'tank', title: 'x', payload: { kind: 'exposure' }, maxHops: 1 });
    await t.core.workOrders.handoff(wo.code, { actor: 'atlas', to: 'atlas' });
    const fine = await t.core.workOrders.create({ createdBy: 'cerverus', assignedTo: 'atlas', title: 'y', payload: { kind: 'exposure' } });
    assert.equal((await t.triage()).status, 'ok');
    assert.equal((await t.order(wo.code)).status, 'blocked');
    assert.equal((await t.order(fine.code)).assigned_to, 'tank');
});

test('conciliación: RK vigente → no toca; confirmada → in_progress; vencida o cancelada → blocked', async () => {
    const t = await setup();
    const a = await t.awaiting();
    assert.equal((await t.triage()).status, 'skipped_no_work');
    assert.equal((await t.core.riskGate.confirm(a.code, HUMAN)).outcome, 'executed');
    await t.triage();
    assert.equal((await t.order(a.wo.code)).status, 'in_progress');

    const b = await t.awaiting();
    t.clock.advance(6 * MIN);
    await t.triage();
    assert.equal((await t.order(b.wo.code)).status, 'blocked');
    const ev = (await t.core.workOrders.get(b.wo.code))!.events.at(-1)!;
    assert.match(String(ev.details['note']), new RegExp(`${b.code}.*venció`));

    const c = await t.awaiting();
    await t.core.riskGate.cancel(c.code, HUMAN);
    await t.triage();
    assert.equal((await t.order(c.wo.code)).status, 'blocked');
});

test('cierre: recuperación confirmada por quien detectó → done con evidencia; sin ella no se cierra', async () => {
    const t = await setup();
    const wo = await t.incident();
    await t.core.workOrders.claimNext('tank');
    await t.core.workOrders.comment(wo.code, 'tank', '✅ todo bien según yo');
    assert.equal((await t.triage()).status, 'skipped_no_work', 'el ejecutor no verifica su propio trabajo');
    await t.core.workOrders.comment(wo.code, 'sentinel', '✅ RECUPERADO · streamer');
    await t.core.workOrders.comment(wo.code, 'sentinel', 'Actualización: CAÍDO');
    assert.equal((await t.triage()).status, 'skipped_no_work', 'recayó');
    await t.core.workOrders.comment(wo.code, 'sentinel', '✅ RECUPERADO · streamer');
    await t.triage();
    const o = await t.order(wo.code);
    assert.equal(o.status, 'done');
    assert.equal(o.result?.['verified_by'], 'atlas');
    assert.match(String(o.result?.['evidence']), /RECUPERADO/);
});

test('cierre: con una aprobación de riesgo vigente no se cierra', async () => {
    const t = await setup();
    const a = await t.awaiting();
    await t.core.workOrders.comment(a.wo.code, 'sentinel', '✅ RECUPERADO');
    await t.triage();
    assert.equal((await t.order(a.wo.code)).status, 'awaiting_risk_approval');
});

test('PAUSAR: el triaje no actúa', async () => {
    const t = await setup();
    const wo = await t.incident();
    t.clock.advance(3 * HOUR);
    await t.store.setFlag(FLAG_PAUSED, 'true');
    assert.equal((await t.triage()).status, 'skipped_no_work');
    assert.equal((await t.comments(wo.code)).length, 0);
});

test('corte: métricas de órdenes, SLA, Risk Gate y tickets persistidas en atlas_last_audit', async () => {
    const t = await setup(async () => ({ open: 7, critical: 2 }));
    const wo = await t.core.workOrders.create({ createdBy: 'cerverus', assignedTo: 'skipper', title: 'P1', priority: 'P1' }); // SLA 4 h
    const done = await t.incident();
    await t.core.workOrders.close(done.code, 'tank', { status: 'done' });
    t.clock.advance(5 * HOUR);
    const a = await t.awaiting();
    await t.core.riskGate.confirm(a.code, HUMAN);
    const r = await t.cut();
    assert.deepEqual([r.status, r.llm_invoked], ['ok', false]);
    const s = await t.audit();
    assert.deepEqual([s.active, s.open, s.closed_24h, s.stale, s.sla_overdue], [2, 1, 1, 1, 1]);
    assert.deepEqual(s.sla_codes, [wo.code]);
    assert.deepEqual([s.risk_pending, s.risk_confirmed_24h], [0, 1]);
    assert.deepEqual(s.tickets, { open: 7, critical: 2 });
    assert.equal(s.generated_at, t.clock.clock().toISOString());
});

test('corte: sin actividad → skipped_no_work y el corte anterior se reemplaza por uno vacío', async () => {
    const t = await setup();
    const wo = await t.incident();
    await t.cut();
    await t.core.workOrders.close(wo.code, 'tank', { status: 'done' });
    t.clock.advance(14 * HOUR);
    assert.equal((await t.cut()).status, 'skipped_no_work');
    assert.equal((await t.audit()).active, 0);
});

test('corte: tickets abiertos sin órdenes es trabajo; fuente de tickets caída o inexistente degrada limpio', async () => {
    const t = await setup(async () => ({ open: 1, critical: 0 }));
    assert.equal((await t.cut()).status, 'ok');
    const u = await setup(async () => { throw new Error('relation "incident_tickets" does not exist'); });
    await u.incident();
    assert.equal((await u.cut()).status, 'ok');
    assert.equal((await u.audit()).tickets, null);
});

test('createTicketsReader: solo lectura; excluye archivados y terminados', async () => {
    let sql = '';
    const read = createTicketsReader({ async query(s: string) { sql = s; return { rows: [{ open: '4', critical: 1 }] }; } });
    assert.deepEqual(await read(), { open: 4, critical: 1 });
    assert.match(sql, /^\s*SELECT/i);
    assert.match(sql, /incident_tickets[\s\S]*is_archived = false[\s\S]*<> 'terminado'/);
    assert.equal(await createTicketsReader({ async query() { return { rows: [] }; } })(), null);
});

// ---------------- Servicios a otros funcionarios ----------------

test('openFor: crea la orden derivada heredando los saltos restantes; agotados → no deriva y lo deja asentado', async () => {
    const t = await setup();
    const parent = await t.incident();
    const child = await t.atlas.openFor('tank', { assignedTo: 'shikamaru', title: 'Análisis', priority: 'P2', payload: { source: 'tank' }, parentCode: parent.code });
    assert.deepEqual([child?.created_by, child?.assigned_to, child?.max_hops, child?.payload['requested_by'], child?.payload['parent_code']], ['atlas', 'shikamaru', 3, 'tank', parent.code]);
    const last = await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'x', maxHops: 1 });
    assert.equal(await t.atlas.openFor('tank', { assignedTo: 'shikamaru', title: 'x', priority: 'P2', payload: {}, parentCode: last.code }), null);
    assert.match((await t.comments(last.code))[0]!, /max_hops/);
});

test('release: devuelve a open tras un fallo; al tercero queda blocked', async () => {
    const t = await setup();
    const wo = await t.incident();
    for (const expected of ['open', 'open', 'blocked']) {
        await t.core.workOrders.claimNext('tank');
        await t.atlas.release(wo.code, 'tank', 'timeout SSH');
        assert.equal((await t.order(wo.code)).status, expected);
    }
});

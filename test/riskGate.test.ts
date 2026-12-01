// T-07 (REQ-2026-014 RF-07 · §7.1.6): Risk Gate con ficha de 5 dimensiones, dictamen de Cerverus, TTL 5 min e idempotencia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import { ProhibitedActionError, ToolPermissionError, ToolRegistry } from '../src/org/toolRegistry';
import { MemoryRiskApprovalStore } from '../src/org/riskApprovalStore';
import { RISK_TTL_MS, RiskGate, assessRisk, type RiskAnalysis } from '../src/org/riskGate';
import { MemoryWorkOrderStore } from '../src/org/workOrderStore';
import { fixedClock } from './helpers';

const org = loadOrg();

const analysis = (over: Partial<RiskAnalysis> = {}): RiskAnalysis => ({
    impact: { level: 'MEDIUM', note: 'reinicio de streamer en 43 (corte < 30 s)' },
    reversibility: { level: 'LOW', note: 'systemctl start inmediato' },
    exposure: { level: 'LOW', note: 'un tenant' },
    security: { level: 'LOW', note: 'sin cambios de credenciales ni puertos' },
    budget: { level: 'LOW', note: 'sin LLM' },
    ...over
});

function setup() {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const registry = new ToolRegistry({ org });
    const executed: { tool: string; input: unknown; code: string | null }[] = [];
    for (const id of ['ssh.xworker_action', 'deploy.execute', 'wo.list']) {
        registry.register(id, async (ctx) => {
            executed.push({ tool: ctx.toolId, input: ctx.input, code: ctx.approvalCode });
            await new Promise((r) => setTimeout(r, 5));
            if ((ctx.input as { fail?: boolean }).fail) throw new Error('unidad inexistente');
            return `${ctx.toolId} ok`;
        });
    }
    const store = new MemoryRiskApprovalStore();
    const workOrders = new MemoryWorkOrderStore();
    let n = 0;
    const gate = new RiskGate({ store, registry, workOrders, clock: clock.clock, random: () => (n++ % 7) / 7 });
    return { clock, registry, store, gate, executed, workOrders };
}

const human = { decidedBy: 'director', channel: 'whatsapp' as const };

test('assessRisk: el nivel efectivo es el máximo entre la herramienta y las 5 dimensiones', () => {
    assert.equal(assessRisk('LOW', analysis()).level, 'MEDIUM');
    assert.equal(assessRisk('MEDIUM', analysis({ security: { level: 'HIGH', note: 'abre puerto' } })).level, 'HIGH');
    assert.equal(assessRisk('HIGH', analysis({ impact: { level: 'LOW', note: '' } })).level, 'HIGH');
    assert.throws(() => assessRisk('MEDIUM', { impact: { level: 'LOW', note: '' } } as unknown as RiskAnalysis), /ficha de riesgo/);
});

test('LOW (L0): se ejecuta directo sin crear aprobación', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'wo.list', input: {}, summary: 'listar órdenes' });
    assert.equal(r.status, 'executed');
    assert.equal(t.executed.length, 1);
    assert.equal((await t.store.list({ limit: 10 })).length, 0);
});

test('MEDIUM (L1): no ejecuta; persiste risk_approval pending con ficha de riesgo JSONB y TTL de 5 min', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: { unit: 'streamer', position: '43' }, summary: 'Reiniciar streamer en 43', analysis: analysis() });
    assert.equal(r.status, 'awaiting_approval');
    assert.equal(t.executed.length, 0);
    const a = r.status === 'awaiting_approval' ? r.approval : null;
    assert.ok(a);
    assert.match(a.code, /^RK-\d{4,6}$/);
    assert.equal(a.risk_level, 'MEDIUM');
    assert.equal(a.status, 'pending');
    assert.equal(a.expires_at.getTime() - t.clock.nowMs(), RISK_TTL_MS);
    assert.equal(RISK_TTL_MS, 5 * 60_000);
    assert.deepEqual(Object.keys(a.risk_analysis).sort(), ['budget', 'exposure', 'impact', 'reversibility', 'security']);
    assert.deepEqual(a.action_payload, { unit: 'streamer', position: '43' });
    assert.equal(a.security_review, null);
});

test('MEDIUM: ficha de riesgo obligatoria', async () => {
    const t = setup();
    await assert.rejects(t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x' }), /ficha de riesgo/);
});

test('PROHIBITED y RBAC se rechazan antes de crear la aprobación', async () => {
    const t = setup();
    await assert.rejects(t.gate.execute({ agentId: 'tank', toolId: 'db.destructive_sql', input: {}, summary: 'x', analysis: analysis() }), ProhibitedActionError);
    await assert.rejects(t.gate.execute({ agentId: 'sentinel', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: analysis() }), ToolPermissionError);
    assert.equal((await t.store.list({ limit: 10 })).length, 0);
});

test('confirmación humana dentro del TTL: ejecuta el handler exactamente una vez', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: { unit: 'streamer' }, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    t.clock.advance(4 * 60_000);
    const d = await t.gate.confirm(code, human);
    assert.equal(d.outcome, 'executed');
    assert.equal(d.result, 'ssh.xworker_action ok');
    assert.deepEqual(t.executed, [{ tool: 'ssh.xworker_action', input: { unit: 'streamer' }, code }]);
    const a = await t.store.get(code);
    assert.equal(a?.status, 'confirmed');
    assert.equal(a?.decided_by, 'director');
    assert.equal(a?.decided_channel, 'whatsapp');
    const again = await t.gate.confirm(code, human);
    assert.equal(again.outcome, 'not_pending');
    assert.equal(t.executed.length, 1);
});

test('doble confirmación simultánea → el handler se ejecuta exactamente 1 vez', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    const results = await Promise.all([t.gate.confirm(code, human), t.gate.confirm(code, { decidedBy: 'director', channel: 'cpanel' })]);
    assert.equal(results.filter((x) => x.outcome === 'executed').length, 1);
    assert.equal(t.executed.length, 1);
});

test('TTL: confirmar una aprobación vencida (> 5 min) no ejecuta y la marca expired', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    t.clock.advance(5 * 60_000 + 1);
    const d = await t.gate.confirm(code, human);
    assert.equal(d.outcome, 'expired');
    assert.equal(t.executed.length, 0);
    assert.equal((await t.store.get(code))?.status, 'expired');
});

test('cancelación idempotente; tras cancelar no se ejecuta', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    assert.equal((await t.gate.cancel(code, human)).outcome, 'cancelled');
    assert.equal((await t.gate.cancel(code, human)).outcome, 'not_pending');
    assert.equal((await t.gate.confirm(code, human)).outcome, 'not_pending');
    assert.equal(t.executed.length, 0);
    assert.equal((await t.gate.confirm('RK-0000', human)).outcome, 'not_found');
});

test('solo el Humano aprueba: un funcionario digital no puede confirmar ni cancelar', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    await assert.rejects(t.gate.confirm(code, { decidedBy: 'jarvis', channel: 'whatsapp' }), /Humano/);
    await assert.rejects(t.gate.cancel(code, { decidedBy: 'tank', channel: 'cpanel' }), /Humano/);
    assert.equal((await t.store.get(code))?.status, 'pending');
});

test('fallo del handler: estado failed con el detalle', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: { fail: true }, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    const d = await t.gate.confirm(code, human);
    assert.equal(d.outcome, 'failed');
    assert.match(d.result ?? '', /unidad inexistente/);
    assert.equal((await t.store.get(code))?.status, 'failed');
});

test('HIGH (L1+): exige dictamen de Cerverus antes de confirmar; el dictamen persiste', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'skipper', toolId: 'deploy.execute', input: { release: 'v2.0.1' }, summary: 'Deploy xRoster v2.0.1',
        analysis: analysis({ reversibility: { level: 'MEDIUM', note: 'rollback a v2.0.0 probado' } }) });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    assert.equal(r.status === 'awaiting_approval' && r.approval.risk_level, 'HIGH');
    assert.equal((await t.gate.confirm(code, human)).outcome, 'security_review_required');
    assert.equal(t.executed.length, 0);

    await assert.rejects(t.gate.attachSecurityReview(code, 'tank', { verdict: 'PASS', notes: 'x' }), ToolPermissionError);
    await assert.rejects(t.gate.attachSecurityReview(code, 'cerverus', { verdict: 'MAYBE' as never, notes: 'x' }), /veredicto/);
    const reviewed = await t.gate.attachSecurityReview(code, 'cerverus', { verdict: 'PASS_WITH_NOTES', notes: 'sin puertos nuevos; rotar token tras deploy' });
    assert.deepEqual(reviewed.security_review, {
        reviewer: 'cerverus', verdict: 'PASS_WITH_NOTES', notes: 'sin puertos nuevos; rotar token tras deploy', reviewed_at: '2026-11-30T12:00:00.000Z'
    });
    assert.deepEqual((await t.store.get(code))?.security_review, reviewed.security_review);
    const d = await t.gate.confirm(code, human);
    assert.equal(d.outcome, 'executed');
    assert.equal(t.executed.length, 1);
});

test('HIGH con VETO de Cerverus: el Humano solo puede confirmar con override explícito', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'skipper', toolId: 'deploy.execute', input: {}, summary: 'Deploy', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    await t.gate.attachSecurityReview(code, 'cerverus', { verdict: 'VETO_REQUIRES_HUMAN_OVERRIDE', notes: 'expone puerto 5432' });
    assert.equal((await t.gate.confirm(code, human)).outcome, 'veto_override_required');
    assert.equal(t.executed.length, 0);
    assert.equal((await t.gate.confirm(code, { ...human, overrideVeto: true })).outcome, 'executed');
});

test('dictamen solo sobre aprobaciones pendientes', async () => {
    const t = setup();
    const r = await t.gate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'x', analysis: analysis() });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    await t.gate.cancel(code, human);
    await assert.rejects(t.gate.attachSecurityReview(code, 'cerverus', { verdict: 'PASS', notes: '' }), /pendiente/);
});

test('vinculación con work_order: eventos risk_requested y security_review en el timeline', async () => {
    const t = setup();
    const wo = await t.workOrders.insert({ code: 'WO-1055', title: 'TLS por vencer', created_by: 'cerverus', assigned_to: 'skipper', priority: 'P1', max_hops: 4, payload: {} }, new Date(t.clock.nowMs()));
    const r = await t.gate.execute({ agentId: 'skipper', toolId: 'deploy.execute', input: {}, summary: 'Renovar cert', analysis: analysis(), workOrderId: wo!.id });
    const code = r.status === 'awaiting_approval' ? r.approval.code : '';
    assert.equal(r.status === 'awaiting_approval' && r.approval.work_order_id, wo!.id);
    await t.gate.attachSecurityReview(code, 'cerverus', { verdict: 'PASS', notes: 'ok' });
    const ev = await t.workOrders.listEvents(wo!.id);
    assert.deepEqual(ev.map((e) => e.event_type), ['created', 'risk_requested', 'security_review']);
    assert.equal(ev[1]!.details['approval_code'], code);
    assert.equal(ev[2]!.details['verdict'], 'PASS');
});

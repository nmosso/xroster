// T-05 (REQ-2026-014 RF-03 · §7.1.3 · §7.3): WorkOrderService (handoffs finitos, cierre formal, RBAC) + contrato del store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import { ToolPermissionError, ToolRegistry } from '../src/org/toolRegistry';
import { MemoryWorkOrderStore } from '../src/org/workOrderStore';
import { MaxHopsExceededError, WorkOrderNotFoundError, WorkOrderService, WorkOrderStateError } from '../src/org/workOrderService';
import { runWorkOrderStoreContract } from './workOrderStoreContract';
import { fixedClock } from './helpers';

const org = loadOrg();

runWorkOrderStoreContract('memory', async () => new MemoryWorkOrderStore());

function setup() {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const store = new MemoryWorkOrderStore();
    const registry = new ToolRegistry({ org });
    let seq = 0;
    const svc = new WorkOrderService({ store, org, registry, clock: clock.clock, random: () => (seq++ % 10) / 10 });
    return { clock, store, svc };
}

test('create: código WO-NNNN, open, hop 0, max_hops = 4 del organigrama y evento created', async () => {
    const { svc } = setup();
    const wo = await svc.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'Caída de streamer en 43', priority: 'P1', payload: { tenant: '43' } });
    assert.match(wo.code, /^WO-\d{4,6}$/);
    assert.equal(wo.status, 'open');
    assert.equal(wo.hop_count, 0);
    assert.equal(wo.max_hops, 4);
    assert.equal(wo.priority, 'P1');
    const detail = await svc.get(wo.code);
    assert.deepEqual(detail?.events.map((e) => e.event_type), ['created']);
});

test('create: códigos únicos ante colisión del generador', async () => {
    const clock = fixedClock();
    const store = new MemoryWorkOrderStore();
    const svc = new WorkOrderService({ store, org, registry: new ToolRegistry({ org }), clock: clock.clock, random: () => 0.5 });
    const a = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'a' });
    const b = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'b' });
    assert.notEqual(a.code, b.code);
});

test('create: RBAC (wo.create) — tank no puede abrir órdenes', async () => {
    const { svc } = setup();
    await assert.rejects(svc.create({ createdBy: 'tank', assignedTo: 'atlas', title: 'x' }), ToolPermissionError);
});

test('create: valida asignado, título, prioridad y max_hops', async () => {
    const { svc } = setup();
    await assert.rejects(svc.create({ createdBy: 'atlas', assignedTo: 'nadie', title: 'x' }), /asignado/);
    await assert.rejects(svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: '  ' }), /título/);
    await assert.rejects(svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'x', priority: 'P9' as never }), /prioridad/);
    await assert.rejects(svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'x', maxHops: 11 }), /max_hops/);
});

test('anti-bucle: 4 handoffs OK; el 5to → MaxHopsExceededError y la orden queda blocked', async () => {
    const { svc } = setup();
    const wo = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'Diagnóstico cruzado' });
    const chain = ['skipper', 'sentinel', 'tank', 'skipper'] as const;
    for (const [i, to] of chain.entries()) {
        const r = await svc.handoff(wo.code, { actor: 'atlas', to, note: `paso ${i + 1}` });
        assert.equal(r.hop_count, i + 1);
        assert.equal(r.assigned_to, to);
    }
    await assert.rejects(svc.handoff(wo.code, { actor: 'atlas', to: 'tank' }), (e: unknown) => e instanceof MaxHopsExceededError && e.maxHops === 4);
    const detail = await svc.get(wo.code);
    assert.equal(detail?.order.status, 'blocked');
    assert.equal(detail?.order.assigned_to, 'skipper');
    assert.equal(detail?.order.hop_count, 4);
    const last = detail!.events.at(-1)!;
    assert.equal(last.event_type, 'status_changed');
    assert.equal(last.details['reason'], 'max_hops_exceeded');
    assert.equal(detail!.events.filter((e) => e.event_type === 'handoff').length, 4);
});

test('handoff: RBAC (wo.assign), destino válido y distinto del actual', async () => {
    const { svc } = setup();
    const wo = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'x' });
    await assert.rejects(svc.handoff(wo.code, { actor: 'sentinel', to: 'skipper' }), ToolPermissionError);
    await assert.rejects(svc.handoff(wo.code, { actor: 'atlas', to: 'intruso' }), /destino/);
    await assert.rejects(svc.handoff(wo.code, { actor: 'atlas', to: 'tank' }), /ya está asignada/);
    await assert.rejects(svc.handoff('WO-9999', { actor: 'atlas', to: 'skipper' }), WorkOrderNotFoundError);
});

test('claimNext + L3: 5 workers concurrentes sobre 1 orden → 1 claim, 4 null', async () => {
    const { svc } = setup();
    await svc.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'x' });
    const r = await Promise.all(Array.from({ length: 5 }, () => svc.claimNext('tank')));
    assert.equal(r.filter(Boolean).length, 1);
    await assert.rejects(svc.claimNext('intruso'), /desconocido/);
});

test('comment y updateStatus registran eventos con RBAC', async () => {
    const { svc } = setup();
    const wo = await svc.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'x' });
    await svc.comment(wo.code, 'tank', 'Revisando moduladores');
    await assert.rejects(svc.comment(wo.code, 'tank', '   '), /comentario/);
    const updated = await svc.updateStatus(wo.code, 'tank', 'awaiting_risk_approval', 'reinicio de streamer propuesto');
    assert.equal(updated.status, 'awaiting_risk_approval');
    await assert.rejects(svc.updateStatus(wo.code, 'sentinel', 'blocked'), ToolPermissionError);
    await assert.rejects(svc.updateStatus(wo.code, 'tank', 'done' as never), /close/);
    const ev = (await svc.get(wo.code))!.events;
    assert.deepEqual(ev.map((e) => e.event_type), ['created', 'comment', 'status_changed']);
    assert.deepEqual(ev[2]!.details, { from: 'open', to: 'awaiting_risk_approval', note: 'reinicio de streamer propuesto' });
});

test('close: done con resultado; cancelled exige motivo; una orden cerrada no se reabre ni se traspasa', async () => {
    const { svc } = setup();
    const a = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'a' });
    const done = await svc.close(a.code, 'atlas', { status: 'done', result: { evidence: 'servicio active' } });
    assert.equal(done.status, 'done');
    assert.ok(done.closed_at);
    await assert.rejects(svc.close(a.code, 'atlas', { status: 'done' }), WorkOrderStateError);
    await assert.rejects(svc.handoff(a.code, { actor: 'atlas', to: 'skipper' }), WorkOrderStateError);
    await assert.rejects(svc.updateStatus(a.code, 'atlas', 'open'), WorkOrderStateError);

    const b = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'b' });
    await assert.rejects(svc.close(b.code, 'atlas', { status: 'cancelled' }), /motivo/);
    const c = await svc.close(b.code, 'atlas', { status: 'cancelled', reason: 'duplicada de ' + a.code });
    assert.equal(c.status, 'cancelled');
    const closed = (await svc.get(b.code))!.events.at(-1)!;
    assert.equal(closed.event_type, 'closed');
    assert.equal(closed.details['reason'], 'duplicada de ' + a.code);
});

test('list: filtros y event_count', async () => {
    const { svc } = setup();
    await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'a', priority: 'P0' });
    await svc.create({ createdBy: 'atlas', assignedTo: 'skipper', title: 'b' });
    const list = await svc.list({ assignedTo: 'tank', limit: 50 });
    assert.equal(list.length, 1);
    assert.equal(list[0]!.event_count, 1);
    assert.equal(await svc.countOpen('skipper'), 1);
});

test('memoria: los objetos devueltos son copias (sin aliasing)', async () => {
    const { svc } = setup();
    const wo = await svc.create({ createdBy: 'atlas', assignedTo: 'tank', title: 'a', payload: { k: 1 } });
    wo.payload['k'] = 2;
    assert.deepEqual((await svc.get(wo.code))?.order.payload, { k: 1 });
});

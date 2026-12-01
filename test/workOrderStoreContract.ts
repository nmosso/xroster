// Contrato de WorkOrderStore: lo ejecutan MemoryWorkOrderStore (npm test) y PgWorkOrderStore (npm run test:sql).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NewWorkOrder, WorkOrderStore } from '../src/org/workOrderStore';

const T0 = new Date('2026-11-30T12:00:00Z');
const at = (min: number): Date => new Date(T0.getTime() + min * 60_000);

export function woFixture(code: string, over: Partial<NewWorkOrder> = {}): NewWorkOrder {
    return { code, title: `Orden ${code}`, created_by: 'sentinel', assigned_to: 'tank', priority: 'P2', max_hops: 4, payload: { tenant: '43' }, ...over };
}

export function runWorkOrderStoreContract(label: string, factory: () => Promise<WorkOrderStore>): void {
    test(`[${label}] insert: crea la orden con evento created; código duplicado → null`, async () => {
        const s = await factory();
        const wo = await s.insert(woFixture('WO-1001'), at(0));
        assert.ok(wo);
        assert.equal(wo.status, 'open');
        assert.equal(wo.hop_count, 0);
        assert.equal(wo.max_hops, 4);
        assert.deepEqual(wo.payload, { tenant: '43' });
        assert.equal(await s.insert(woFixture('WO-1001'), at(1)), null);
        const events = await s.listEvents(wo.id);
        assert.deepEqual(events.map((e) => e.event_type), ['created']);
        assert.equal(events[0]!.to_agent, 'tank');
    });

    test(`[${label}] claimNext: prioridad y antigüedad; marca in_progress + evento claimed`, async () => {
        const s = await factory();
        await s.insert(woFixture('WO-2001', { priority: 'P2' }), at(0));
        await s.insert(woFixture('WO-2002', { priority: 'P0' }), at(5));
        await s.insert(woFixture('WO-2003', { priority: 'P2', assigned_to: 'skipper' }), at(1));
        const first = await s.claimNext('tank', at(10));
        assert.equal(first?.code, 'WO-2002');
        assert.equal(first?.status, 'in_progress');
        assert.equal(first?.claimed_at?.getTime(), at(10).getTime());
        assert.equal((await s.claimNext('tank', at(11)))?.code, 'WO-2001');
        assert.equal(await s.claimNext('tank', at(12)), null);
        const ev = await s.listEvents(first!.id);
        assert.deepEqual(ev.map((e) => e.event_type), ['created', 'claimed']);
    });

    test(`[${label}] L3: 5 workers reclaman 1 orden en simultáneo → exactamente 1 claim`, async () => {
        const s = await factory();
        await s.insert(woFixture('WO-3001'), at(0));
        const results = await Promise.all(Array.from({ length: 5 }, () => s.claimNext('tank', at(1))));
        assert.equal(results.filter((r) => r !== null).length, 1);
        assert.equal(results.filter((r) => r === null).length, 4);
        const wo = await s.getByCode('WO-3001');
        const claims = (await s.listEvents(wo!.id)).filter((e) => e.event_type === 'claimed');
        assert.equal(claims.length, 1);
    });

    test(`[${label}] handoff: reasigna, incrementa hop_count, vuelve a open; respeta max_hops y cierre`, async () => {
        const s = await factory();
        await s.insert(woFixture('WO-4001', { max_hops: 2 }), at(0));
        await s.claimNext('tank', at(1));
        const r1 = await s.handoff('WO-4001', 'atlas', 'skipper', { note: 'release' }, at(2));
        assert.ok(r1.ok);
        assert.equal(r1.order.assigned_to, 'skipper');
        assert.equal(r1.order.hop_count, 1);
        assert.equal(r1.order.status, 'open');
        assert.equal(r1.order.claimed_at, null);
        const r2 = await s.handoff('WO-4001', 'atlas', 'tank', {}, at(3));
        assert.ok(r2.ok);
        const r3 = await s.handoff('WO-4001', 'atlas', 'skipper', {}, at(4));
        assert.equal(r3.ok, false);
        assert.equal(!r3.ok && r3.reason, 'max_hops');
        assert.equal((await s.getByCode('WO-4001'))?.hop_count, 2);
        const missing = await s.handoff('WO-0000', 'atlas', 'tank', {}, at(5));
        assert.equal(!missing.ok && missing.reason, 'not_found');
        const ev = await s.listEvents(r1.order.id);
        const handoffs = ev.filter((e) => e.event_type === 'handoff');
        assert.deepEqual(handoffs.map((e) => [e.from_agent, e.to_agent]), [['tank', 'skipper'], ['skipper', 'tank']]);
        assert.deepEqual(handoffs[0]!.details, { note: 'release', hop_count: 1 });
    });

    test(`[${label}] transition: compare-and-set sobre estados permitidos + evento; done fija closed_at`, async () => {
        const s = await factory();
        await s.insert(woFixture('WO-5001'), at(0));
        const blocked = await s.transition('WO-5001', ['open', 'in_progress'], { status: 'blocked' },
            { actor_id: 'atlas', event_type: 'status_changed', details: { reason: 'x' } }, at(1));
        assert.equal(blocked?.status, 'blocked');
        const done = await s.transition('WO-5001', ['blocked'], { status: 'done', result: { evidence: 'ok' } },
            { actor_id: 'atlas', event_type: 'closed', details: {} }, at(2));
        assert.equal(done?.status, 'done');
        assert.deepEqual(done?.result, { evidence: 'ok' });
        assert.equal(done?.closed_at?.getTime(), at(2).getTime());
        assert.equal(await s.transition('WO-5001', ['open'], { status: 'cancelled' }, { actor_id: 'atlas', event_type: 'closed', details: {} }, at(3)), null);
        const closedHandoff = await s.handoff('WO-5001', 'atlas', 'skipper', {}, at(4));
        assert.equal(!closedHandoff.ok && closedHandoff.reason, 'closed');
        const ev = await s.listEvents(done!.id);
        assert.deepEqual(ev.map((e) => e.event_type), ['created', 'status_changed', 'closed']);
    });

    test(`[${label}] list: filtros, conteo de eventos y límite; count por estado`, async () => {
        const s = await factory();
        await s.insert(woFixture('WO-6001', { priority: 'P1' }), at(0));
        await s.insert(woFixture('WO-6002', { assigned_to: 'skipper' }), at(1));
        const o3 = await s.insert(woFixture('WO-6003', { priority: 'P1' }), at(2));
        await s.appendEvent({ work_order_id: o3!.id, actor_id: 'tank', event_type: 'comment', from_agent: null, to_agent: null, details: { text: 'mirando' } }, at(3));
        const tankP1 = await s.list({ assignedTo: 'tank', priority: 'P1', limit: 50 });
        assert.deepEqual(tankP1.map((o) => o.code), ['WO-6003', 'WO-6001']); // created_at DESC
        assert.equal(tankP1[0]!.event_count, 2);
        assert.equal((await s.list({ limit: 1 })).length, 1);
        assert.equal(await s.count({ assignedTo: 'tank', statuses: ['open'] }), 2);
        assert.equal(await s.count({ statuses: ['done'] }), 0);
    });

    test(`[${label}] count closedSince y list por contenido de payload (Ola 2)`, async () => {
        const s = await factory();
        await s.insert(woFixture('WO-7101', { payload: { tenant_position: '43', component: 'proxmox', extra: 1 } }), at(0));
        await s.insert(woFixture('WO-7102', { payload: { tenant_position: '43', component: 'ird' } }), at(1));
        await s.transition('WO-7101', ['open'], { status: 'done' }, { actor_id: 'atlas', event_type: 'closed', details: {} }, at(10));
        assert.equal(await s.count({ closedSince: at(5) }), 1);
        assert.equal(await s.count({ closedSince: at(11) }), 0);
        const match = await s.list({ payload: { tenant_position: '43', component: 'proxmox' }, limit: 10 });
        assert.deepEqual(match.map((o) => o.code), ['WO-7101']);
        assert.deepEqual((await s.list({ payload: { tenant_position: '44' }, limit: 10 })).map((o) => o.code), []);
    });
}

// T-05 (REQ-2026-015 RF-04 · §6.1.4): Sentinel abre work_orders deduplicadas hacia tank post-gracia y comenta la recuperación.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sentinel } from '../src/agents/sentinel';
import { createOrgCore } from '../src/org/core';
import { MemoryRosterStore } from '../src/db/memoryStore';
import type { Component } from '../src/core/health';
import type { MonitoringSource } from '../src/tools/monitoringSource';
import { fixedClock } from './helpers';

const MIN = 60_000;

async function setup() {
    const clock = fixedClock();
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const down = new Set<Component>();
    const degraded = new Set<'multicast' | 'streamer'>();
    const nowSec = () => Math.floor(clock.nowMs() / 1000);
    const source: MonitoringSource = {
        async listSnapshots() {
            const hash: Record<string, string> = {};
            for (const n of ['proxmox', 'xmanager', 'multicast', 'streamer'] as const) hash[`${n}_ts`] = String(nowSec() - (down.has(n) ? 900 : 10));
            for (const n of degraded) hash[`${n}_errors`] = JSON.stringify({ down_channels: 3, total_channels: 10 });
            hash['ird_summary'] = JSON.stringify({ signal_status: down.has('ird') ? 'red' : 'green', bitrate_status: 'green' });
            return [{ position: '43', hash }];
        },
        async getSnapshot() { return null; }
    };
    const sent: string[] = [];
    const build = () => new Sentinel({
        store, source, clock: clock.clock, notify: async (t) => { sent.push(t); }, resolveName: async () => 'Norte',
        cooldownMs: 30 * MIN, stormThreshold: 3, pollMs: 60_000, workOrders: core.workOrders
    });
    const ref = { sentinel: build() };
    const run = async (min: number) => { for (let i = 0; i < min; i++) { clock.advance(MIN); await ref.sentinel.tick(); } };
    const orders = () => core.workOrders.list({ limit: 50 });
    const events = async (code: string) => (await core.workOrders.get(code))!.events;
    return { clock, store, core, down, degraded, sent, ref, restart: () => { ref.sentinel = build(); }, run, orders, events };
}

test('proxmox caído: dentro de la gracia no abre; confirmado a los 2 min crea WO P1 para tank con evidencia', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(2);
    assert.equal((await t.orders()).length, 0, 'first_seen + 1 min');
    await t.run(1);
    const [wo] = await t.orders();
    assert.ok(wo);
    assert.match(wo.code, /^WO-\d{4}$/);
    assert.equal(wo.created_by, 'sentinel');
    assert.equal(wo.assigned_to, 'tank');
    assert.equal(wo.priority, 'P1');
    assert.equal(wo.status, 'open');
    assert.match(wo.title, /43 Norte.*Proxmox/);
    assert.equal(wo.payload['tenant_position'], '43');
    assert.equal(wo.payload['component'], 'proxmox');
    assert.equal(wo.payload['state'], 'down');
    assert.ok(wo.payload['detail']);
    assert.ok(wo.payload['first_seen_at']);
    assert.equal(t.sent.length, 1, 'el push de WhatsApp no cambia');
});

test('ticks siguientes en caída: ni segunda orden ni spam de comentarios', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(30);
    const list = await t.orders();
    assert.equal(list.length, 1);
    assert.deepEqual((await t.events(list[0]!.code)).map((e) => e.event_type), ['created']);
});

test('prioridades y gracias: nodo VM down = P1 aunque no notifique por WhatsApp; IRD = P2 tras 10 min; degraded = P2', async () => {
    const t = await setup();
    t.down.add('xmanager');
    t.down.add('ird');
    t.degraded.add('multicast');
    await t.run(3);
    const early = await t.orders();
    assert.deepEqual(early.map((w) => [w.payload['component'], w.priority]).sort(), [['multicast', 'P2'], ['xmanager', 'P1']]);
    await t.run(8);
    const ird = (await t.orders()).find((w) => w.payload['component'] === 'ird');
    assert.equal(ird?.priority, 'P2');
    assert.equal(t.sent.length, 0, 'solo proxmox hace push');
});

test('recuperación: comentario automático en la orden abierta (una vez); no la cierra', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(5);
    t.down.clear();
    await t.run(3);
    const [wo] = await t.orders();
    assert.equal(wo!.status, 'open');
    const ev = await t.events(wo!.code);
    assert.deepEqual(ev.map((e) => e.event_type), ['created', 'comment']);
    assert.equal(ev[1]!.actor_id, 'sentinel');
    assert.match(String(ev[1]!.details['text']), /RECUPERADO/);
});

test('reincidencia con orden activa (in_progress): comentario de actualización en vez de duplicado', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(3);
    await t.core.workOrders.claimNext('tank');
    t.down.clear();
    await t.run(1);
    t.down.add('proxmox');
    await t.run(10);
    const list = await t.orders();
    assert.equal(list.length, 1);
    const texts = (await t.events(list[0]!.code)).filter((e) => e.event_type === 'comment').map((e) => String(e.details['text']));
    assert.equal(texts.length, 2);
    assert.match(texts[1]!, /CAÍDO/);
});

test('cambio de severidad: comentario único en la orden activa', async () => {
    const t = await setup();
    t.degraded.add('streamer');
    await t.run(3);
    t.down.add('streamer');
    await t.run(5);
    const list = await t.orders();
    assert.equal(list.length, 1);
    const comments = (await t.events(list[0]!.code)).filter((e) => e.event_type === 'comment');
    assert.equal(comments.length, 1);
    assert.match(String(comments[0]!.details['text']), /CAÍDO/);
});

test('orden cerrada: el mismo incidente no la reabre; un incidente nuevo crea otra', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(3);
    const [first] = await t.orders();
    await t.core.workOrders.close(first!.code, 'tank', { status: 'cancelled', reason: 'mantenimiento programado' });
    await t.run(3);
    t.restart();
    await t.run(3);
    assert.equal((await t.orders()).length, 1, 'ni siquiera tras reiniciar el proceso');
    t.down.clear();
    await t.run(1);
    t.down.add('proxmox');
    await t.run(3);
    assert.equal((await t.orders()).length, 2);
});

test('reinicio del proceso con la orden abierta: sin duplicados ni comentario repetido', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(3);
    t.restart();
    await t.run(3);
    const list = await t.orders();
    assert.equal(list.length, 1);
    assert.deepEqual((await t.events(list[0]!.code)).map((e) => e.event_type), ['created']);
});

test('micro-corte dentro de la gracia: ni orden ni comentario de recuperación', async () => {
    const t = await setup();
    t.down.add('proxmox');
    await t.run(1);
    t.down.clear();
    await t.run(3);
    assert.equal((await t.orders()).length, 0);
});

test('SILENCIAR: no abre la orden mientras dure el silencio; al vencer la abre', async () => {
    const t = await setup();
    await t.ref.sentinel.silence('43', 10);
    t.down.add('proxmox');
    await t.run(8);
    assert.equal((await t.orders()).length, 0);
    await t.run(4);
    assert.equal((await t.orders()).length, 1);
});

test('L3: fallo de work_orders no rompe el tick ni la alerta; se reintenta', async () => {
    const t = await setup();
    const create = t.core.workOrders.create.bind(t.core.workOrders);
    t.core.workOrders.create = async () => { throw new Error('pg caído'); };
    t.down.add('proxmox');
    await t.run(4);
    assert.equal(t.sent.length, 1);
    t.core.workOrders.create = create;
    await t.run(1);
    assert.equal((await t.orders()).length, 1);
});

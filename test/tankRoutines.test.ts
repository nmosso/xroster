// T-04 (REQ-2026-016 RF-02 · §6.1.2 · §6.3): Tank colaborativo — pickup con diagnóstico L0, propuesta RiskGate, derivación y preventivo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Atlas } from '../src/agents/atlas';
import { Cerverus } from '../src/agents/cerverus';
import { Tank } from '../src/agents/tank';
import { TankRoutines } from '../src/agents/tankRoutines';
import { ApprovalManager } from '../src/core/approvals';
import { createOrgCore } from '../src/org/core';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED } from '../src/db/store';
import { SshTool } from '../src/tools/ssh';
import type { ProbeResult } from '../src/tools/securityProbes';
import { fixedClock, scriptedRunner, type RunnerCall } from './helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const HUMAN = { decidedBy: 'director', channel: 'cpanel' as const };
const isRestart = (c: RunnerCall): boolean => c.args.join(' ').includes('restart');

function out(service: string): string {
    return [' 12:00:00 up 10 days, load average: 0.10, 0.20, 0.30', '/dev/sda1 50G 20G 30G 40% /', 'Mem: 7976 2000 3000 100 2976 5600', service].join('\n');
}

async function setup() {
    const clock = fixedClock('2026-11-30T10:00:00Z'); // 07:00 UTC-3
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const ssh = { service: 'failed', extra: '', timedOut: false, reject: false };
    const runner = scriptedRunner((c) => {
        if (ssh.reject) throw new Error('spawn ssh EMFILE');
        if (isRestart(c)) return { code: 0 };
        if (ssh.timedOut) return { code: null, timedOut: true };
        return { code: ssh.service === 'active' ? 0 : 3, stdout: ssh.extra + out(ssh.service) };
    });
    const nowSec = () => Math.floor(clock.nowMs() / 1000);
    const redis = { down: ['streamer'] as string[], metrics: {} as Record<string, object> };
    const hash = (): Record<string, string> => Object.fromEntries([
        ...['proxmox', 'xmanager', 'multicast', 'streamer'].map((n) => [`${n}_ts`, String(nowSec() - (redis.down.includes(n) ? 900 : 5))] as const),
        ...Object.entries(redis.metrics).map(([n, m]) => [`${n}_metrics`, JSON.stringify(m)] as const)
    ]);
    const monitoring = {
        async listSnapshots() { return [{ position: '43', hash: hash() }]; },
        async getSnapshot(position: string) { return position === '43' ? { position, hash: hash() } : null; }
    };
    const T43 = { tenantid: 'server43', name: 'Norte', position: '43', status: 'enabled', options: {} };
    const tank = new Tank({
        tenants: { async find(r) { return r === '43' ? [T43] : []; }, async findByPosition(p) { return p === '43' ? T43 : null; } },
        monitoring, ssh: new SshTool({ runner, user: 'root', keyPath: '/k' }), approvals: new ApprovalManager({ store, clock: clock.clock }),
        fetchImpl: (async () => new Response('LOCK')) as typeof fetch, clock: clock.clock
    });
    const skip = (probe: ProbeResult['probe']) => async (): Promise<ProbeResult> => ({ probe, status: 'skipped', severity: null, detail: '', metrics: {} });
    const cerverus = new Cerverus({
        core, store, clock: clock.clock, notify: async () => {}, authFailures: () => ({ unauthorized: 0, rate_limited: 0, last_at: null, top_ips: [] }),
        probes: { tls: skip('tls'), internal: skip('internal_403'), envPerms: skip('env_perms'), dbRole: skip('db_role') }
    });
    core.riskGate.onHighRisk((a) => cerverus.review(a));
    const atlas = new Atlas({ core, store, clock: clock.clock });
    const sent: string[] = [];
    const state = { fail: false };
    new TankRoutines({
        core, store, tank, monitoring, atlas, clock: clock.clock, notify: async (m) => { if (state.fail) throw new Error('Evolution 500'); sent.push(m); }
    }).register(core.scheduler);
    const incident = (component = 'streamer', over: Record<string, unknown> = {}) => core.workOrders.create({
        createdBy: 'sentinel', assignedTo: 'tank', title: `CAÍDO · 43 Norte · ${component}`, priority: 'P1',
        payload: { source: 'sentinel', kind: 'qos_incident', tenant_position: '43', component, state: 'down', ...over }
    });
    const pickup = () => core.scheduler.runNow('tank', 'work-order-pickup');
    const preventive = () => core.scheduler.runNow('tank', 'preventive-headend-check');
    const detail = async (code: string) => (await core.workOrders.get(code))!;
    const comments = async (code: string) => (await detail(code)).events.filter((e) => e.event_type === 'comment' && e.actor_id === 'tank').map((e) => String(e.details['text']));
    const risks = () => core.stores.riskApprovals.list({ limit: 50 });
    return { clock, store, core, ssh, runner, redis, sent, state, incident, pickup, preventive, detail, comments, risks };
}

test('pickup: sin órdenes abiertas → skipped_no_work (0 tokens, sin SSH)', async () => {
    const t = await setup();
    const r = await t.pickup();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used, t.runner.calls.length], ['skipped_no_work', false, 0, 0]);
});

test('pickup: reclama la orden de Sentinel, registra diagnóstico L0, crea RiskGate HIGH con rollback y dictamen PASS, y avisa a Dirección', async () => {
    const t = await setup();
    const low = await t.incident('streamer', { tenant_position: '99' });
    await t.core.workOrders.close(low.code, 'tank', { status: 'done' });
    const wo = await t.incident();
    const r = await t.pickup();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used], ['ok', false, 0], r.summary ?? '');
    const d = await t.detail(wo.code);
    assert.equal(d.order.status, 'awaiting_risk_approval');
    assert.deepEqual(d.events.map((e) => e.event_type), ['created', 'claimed', 'comment', 'risk_requested', 'security_review', 'status_changed']);
    assert.match((await t.comments(wo.code))[0]!, /Diagnóstico L0[\s\S]*Norte[\s\S]*Streamer/);
    const [rk] = await t.risks();
    assert.deepEqual([rk?.risk_level, rk?.tool_id, rk?.work_order_id, rk?.security_review?.verdict], ['HIGH', 'ssh.xworker_action', wo.id, 'PASS']);
    assert.deepEqual(Object.keys(rk!.risk_analysis).sort(), ['budget', 'exposure', 'impact', 'reversibility', 'security']);
    assert.ok(String(rk!.action_payload['rollback_plan']).length > 20);
    assert.equal(t.runner.calls.some(isRestart), false, 'sin ejecución directa');
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!, new RegExp(`Jarvis[\\s\\S]*${rk!.code}.*HIGH[\\s\\S]*${wo.code}[\\s\\S]*PASS[\\s\\S]*cpanel-roster`));
});

test('pickup: la confirmación humana ejecuta el reinicio whitelisted exactamente una vez', async () => {
    const t = await setup();
    await t.incident();
    await t.pickup();
    const [rk] = await t.risks();
    const r = await t.core.riskGate.confirm(rk!.code, HUMAN);
    assert.equal(r.outcome, 'executed', r.result);
    assert.equal(t.runner.calls.filter(isRestart).length, 1);
    assert.match(r.result ?? '', /streamer reiniciado en 43/);
});

test('handler ssh.xworker_action: revalida catálogo y acción aunque la aprobación esté confirmada', async () => {
    const t = await setup();
    for (const input of [{ action: 'restart_service', service: 'sshd', position: '43' }, { action: 'restart_service', service: 'streamer', position: '43; reboot' }, { action: 'reboot', service: 'streamer', position: '43' }]) {
        await assert.rejects(t.core.registry.executeApproved('tank', 'ssh.xworker_action', input, { code: 'RK-1', status: 'confirmed', agent_id: 'tank', tool_id: 'ssh.xworker_action' }));
    }
    assert.equal(t.runner.calls.length, 0);
});

test('pickup: xmanager caído → MEDIUM', async () => {
    const t = await setup();
    t.redis.down = ['xmanager'];
    await t.incident('xmanager');
    await t.pickup();
    assert.equal((await t.risks())[0]?.risk_level, 'MEDIUM');
});

test('pickup: atiende por prioridad, una orden por ciclo', async () => {
    const t = await setup();
    const p2 = await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'x', priority: 'P2', payload: { tenant_position: '43' } });
    const p1 = await t.incident();
    await t.pickup();
    assert.equal((await t.detail(p2.code)).order.status, 'open');
    assert.equal((await t.detail(p1.code)).order.status, 'awaiting_risk_approval');
});

test('pickup: salida SSH > 4000 caracteres queda truncada en el timeline', async () => {
    const t = await setup();
    t.ssh.extra = `${'x'.repeat(50_000)}\n`;
    const wo = await t.incident();
    await t.pickup();
    for (const c of await t.comments(wo.code)) assert.ok(c.length <= 4000, `${c.length}`);
    assert.match((await t.comments(wo.code))[0]!, /truncado/);
});

test('pickup: servicio activo y telemetría OK → en observación, sin propuesta', async () => {
    const t = await setup();
    t.ssh.service = 'active';
    t.redis.down = [];
    const wo = await t.incident();
    await t.pickup();
    assert.equal((await t.detail(wo.code)).order.status, 'in_progress');
    assert.equal((await t.risks()).length, 0);
    assert.equal(t.sent.length, 0);
});

test('pickup: sin acción de catálogo (Proxmox caído, sin tenant o tenant inexistente) → blocked con motivo', async () => {
    const t = await setup();
    t.redis.down = ['proxmox'];
    t.ssh.timedOut = true;
    const a = await t.incident('proxmox');
    const b = await t.core.workOrders.create({ createdBy: 'cerverus', assignedTo: 'tank', title: 'Pico 401', payload: { source: 'cerverus', kind: 'auth_failures' } });
    const c = await t.incident('streamer', { tenant_position: '77' });
    for (let i = 0; i < 3; i++) assert.equal((await t.pickup()).status, 'ok');
    for (const wo of [a, b, c]) {
        const d = await t.detail(wo.code);
        assert.equal(d.order.status, 'blocked', wo.title);
        assert.ok(String(d.events.at(-1)!.details['note']).length > 10);
    }
    assert.equal((await t.risks()).length, 0);
});

test('pickup: no duplica una propuesta vigente para el mismo servicio', async () => {
    const t = await setup();
    await t.incident();
    await t.pickup();
    const second = await t.incident();
    await t.pickup();
    assert.equal((await t.risks()).length, 1);
    assert.match((await t.comments(second.code)).join('\n'), /RK-\d+/);
});

test('pickup: ≥3 incidentes similares en 7 días → análisis estructural a shikamaru, una sola vez y heredando saltos', async () => {
    const t = await setup();
    const structural = () => t.core.workOrders.list({ assignedTo: 'shikamaru', limit: 50 });
    for (let i = 0; i < 4; i++) {
        await t.incident();
        await t.pickup();
        assert.equal((await structural()).length, i >= 2 ? 1 : 0, `incidente ${i + 1}`);
        t.clock.advance(6 * MIN);
    }
    const [wo] = await structural();
    assert.deepEqual([wo?.payload['kind'], wo?.payload['requested_by'], wo?.payload['component'], wo?.max_hops], ['structural_analysis', 'tank', 'streamer', 3]);
});

test('pickup: incidentes fuera de 7 días u otro componente no cuentan', async () => {
    const t = await setup();
    await t.incident(); await t.incident();
    t.clock.advance(8 * 24 * HOUR);
    await t.incident('xmanager');
    await t.incident();
    for (let i = 0; i < 4; i++) await t.pickup();
    assert.equal((await t.core.workOrders.list({ assignedTo: 'shikamaru', limit: 50 })).length, 0);
});

test('pickup L3: error de SSH → routine_runs error, la orden vuelve a open y al tercer fallo queda blocked', async () => {
    const t = await setup();
    const wo = await t.incident();
    t.ssh.reject = true;
    for (const expected of ['open', 'open', 'blocked']) {
        assert.equal((await t.pickup()).status, 'error');
        assert.equal((await t.detail(wo.code)).order.status, expected);
    }
    t.ssh.reject = false;
    await t.incident();
    assert.equal((await t.pickup()).status, 'ok');
});

test('pickup L3: Evolution caído no pierde la propuesta', async () => {
    const t = await setup();
    t.state.fail = true;
    const wo = await t.incident();
    assert.equal((await t.pickup()).status, 'ok');
    assert.equal((await t.detail(wo.code)).order.status, 'awaiting_risk_approval');
});

test('PAUSAR: Tank no reclama órdenes', async () => {
    const t = await setup();
    const wo = await t.incident();
    await t.store.setFlag(FLAG_PAUSED, 'true');
    assert.equal((await t.pickup()).status, 'skipped_no_work');
    assert.equal((await t.detail(wo.code)).order.status, 'open');
});

test('preventivo: dentro de umbrales (o telemetría ilegible) → skipped_no_work', async () => {
    const t = await setup();
    t.redis.metrics = { proxmox: { disk_pct: 85, ram_pct: 90 }, xmanager: { disk_pct: 'x' } };
    const r = await t.preventive();
    assert.deepEqual([r.status, r.tokens_used], ['skipped_no_work', 0]);
});

test('preventivo: disco > 85%, memoria > 90% y degradación sostenida → una orden por hallazgo vía Atlas, deduplicada', async () => {
    const t = await setup();
    t.redis.metrics = { proxmox: { disk_pct: 91.5, ram_pct: 95 } };
    await t.store.upsertAlertState({
        alert_key: '43:ird', tenant_position: '43', tenant_name: 'Norte', component: 'ird', state: 'degraded', first_seen_at: new Date(t.clock.nowMs() - 8 * HOUR),
        last_notified_at: null, silenced_until: null, last_detail: 'BER alto', metrics: {}
    });
    assert.equal((await t.preventive()).status, 'ok');
    const orders = () => t.core.workOrders.list({ payload: { source: 'tank', kind: 'preventive' }, limit: 50 });
    assert.deepEqual((await orders()).map((o) => o.payload['signature']).sort(), ['43:ird:degradado', '43:proxmox:disco', '43:proxmox:memoria']);
    assert.ok((await orders()).every((o) => o.assigned_to === 'tank' && o.created_by === 'atlas'));
    t.clock.advance(24 * HOUR);
    await t.preventive();
    assert.equal((await orders()).length, 3);
});

test('preventivo: vuelta a la normalidad → ✅ una vez (Atlas puede cerrarla)', async () => {
    const t = await setup();
    t.redis.metrics = { proxmox: { disk_pct: 92 } };
    await t.preventive();
    const [wo] = await t.core.workOrders.list({ payload: { kind: 'preventive' }, limit: 5 });
    t.redis.metrics = { proxmox: { disk_pct: 60 } };
    assert.equal((await t.preventive()).status, 'ok');
    assert.match((await t.comments(wo!.code)).at(-1)!, /^✅/);
    assert.equal((await t.preventive()).status, 'skipped_no_work');
});

test('preventivo: telemetría vieja no cuenta como hallazgo ni como normalización', async () => {
    const t = await setup();
    t.redis.metrics = { proxmox: { disk_pct: 92 } };
    await t.preventive();
    t.redis.down = ['proxmox'];
    t.redis.metrics = { proxmox: { disk_pct: 10 } };
    assert.equal((await t.preventive()).status, 'skipped_no_work');
});

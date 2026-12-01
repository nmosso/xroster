// T-04 (REQ-2026-015 RF-03 · §6.1.3 · §6.3): rutinas de Jarvis N1 — digest ejecutivo ≤15 líneas y pending-approvals-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Axelrod } from '../src/agents/axelrod';
import { JarvisRoutines } from '../src/agents/jarvisRoutines';
import { createOrgCore } from '../src/org/core';
import type { RiskAnalysis } from '../src/org/riskGate';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED, type AlertStateRow } from '../src/db/store';
import { fixedClock } from './helpers';

const FORBIDDEN = ['as', 'tra'].join('');
const MIN = 60_000;

const ANALYSIS: RiskAnalysis = {
    impact: { level: 'MEDIUM', note: 'corte < 30 s' }, reversibility: { level: 'LOW', note: 'start inmediato' }, exposure: { level: 'LOW', note: 'un tenant' },
    security: { level: 'LOW', note: 'sin cambios' }, budget: { level: 'LOW', note: 'sin LLM' }
};

async function setup(opts: { policy?: boolean } = {}) {
    const clock = fixedClock('2026-11-30T11:30:00Z'); // 08:30 UTC-3
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    if (opts.policy !== false) {
        await core.stores.budget.upsertPolicy({ provider: 'gemini', window_5h_token_limit: 1_000_000, window_24h_token_limit: 1_000_000, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
    }
    const sent: string[] = [];
    const state = { fail: false };
    const notify = async (t: string) => { if (state.fail) throw new Error('Evolution API respondió 500'); sent.push(t); };
    const axelrod = new Axelrod({ core, store, clock: clock.clock, notify });
    const jarvis = new JarvisRoutines({ core, store, axelrod, clock: clock.clock, notify });
    jarvis.register(core.scheduler);
    const alert = (key: string, st: AlertStateRow['state'], name: string | null = null) => {
        const [tenant_position, component] = key.split(':') as [string, string];
        return store.upsertAlertState({
            alert_key: key, tenant_position, tenant_name: name, component, state: st, first_seen_at: clock.clock(), last_notified_at: null,
            silenced_until: null, last_detail: 'x', metrics: {}
        });
    };
    const digest = () => core.scheduler.runNow('jarvis', 'daily-executive-digest');
    const approvals = () => core.scheduler.runNow('jarvis', 'pending-approvals-check');
    return { clock, store, core, sent, state, alert, digest, approvals };
}

test('digest: ≤15 líneas con métricas reales de QoS, work_orders, presupuesto y Risk Gate; 0 tokens', async () => {
    const t = await setup();
    await t.alert('43:proxmox', 'down', 'Norte');
    await t.alert('44:ird', 'degraded');
    await t.alert('45:ird', 'ok');
    const a = await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'A' });
    await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'B' });
    await t.core.workOrders.create({ createdBy: 'atlas', assignedTo: 'skipper', title: 'C' });
    await t.core.workOrders.close(a.code, 'tank', { status: 'done' });
    await t.core.workOrders.claimNext('tank');
    await t.store.insertQuotaUsage({ agent_name: 'tank', provider: 'gemini', model: 'm', task_type: 'x', input_tokens: 820_000, output_tokens: 0, cached_tokens: 0, latency_ms: 1,
        status: 'ok', rate_limited: false, error_code: null, metadata: {}, created_at: new Date(t.clock.nowMs() - MIN) });
    t.core.registry.register('ssh.xworker_action', async () => 'ok');
    const rk = await t.core.riskGate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'Reiniciar streamer', analysis: ANALYSIS });
    assert.equal(rk.status, 'awaiting_approval');

    const run = await t.digest();
    assert.equal(run.status, 'ok', run.summary ?? '');
    assert.equal(run.llm_invoked, false);
    assert.equal(run.tokens_used, 0);
    assert.equal(t.sent.length, 1);
    const m = t.sent[0]!;
    assert.ok(m.split('\n').length <= 15, `${m.split('\n').length} líneas`);
    assert.match(m, /Jarvis/);
    assert.match(m, /30\/11/);
    assert.match(m, /QoS.*1 caído.*1 degradado/);
    assert.match(m, /43 Norte · Proxmox/);
    assert.match(m, /abiertas 1 · en progreso 1 · esperando aprobación 0 · bloqueadas 0 · cerradas 24h 1/);
    assert.match(m, /Gemini: 5h 82% · 24h 82%.*Modo Contención/);
    assert.match(m, /Claude: sin política/);
    assert.match(m, /tank 82%.*base 7%/);
    assert.match(m, /Risk Gate.*1 pendiente.*RK-\d{4}/);
});

test('digest: todo en calma y sin budget_policies no lanza y se entrega igual', async () => {
    const t = await setup({ policy: false });
    const run = await t.digest();
    assert.equal(run.status, 'ok', run.summary ?? '');
    assert.match(t.sent[0]!, /sin incidencias/);
    assert.match(t.sent[0]!, /Gemini: sin política/);
    assert.match(t.sent[0]!, /Risk Gate.*sin pendientes/);
});

test('digest: incidencias masivas y nombres con saltos de línea siguen en ≤15 líneas y sin términos prohibidos', async () => {
    const t = await setup();
    for (let i = 0; i < 40; i++) await t.alert(`${i}:proxmox`, 'down', `${FORBIDDEN}\nserver ${i}\n`);
    await t.digest();
    const m = t.sent[0]!;
    assert.ok(m.split('\n').length <= 15);
    assert.doesNotMatch(m, new RegExp(FORBIDDEN, 'i'));
    assert.match(m, /40 caídos/);
});

test('digest L3: una fuente caída degrada su sección sin cancelar el resumen', async () => {
    const t = await setup();
    t.store.listAlertStates = async () => { throw new Error('pg caído'); };
    assert.equal((await t.digest()).status, 'ok');
    assert.match(t.sent[0]!, /QoS: no disponible/);
    assert.match(t.sent[0]!, /Work orders: abiertas 0/);
});

test('digest L3: fallo de Evolution → routine_runs error y el scheduler sigue operativo', async () => {
    const t = await setup();
    t.state.fail = true;
    const run = await t.digest();
    assert.equal(run.status, 'error');
    assert.match(run.summary ?? '', /Evolution/);
    t.state.fail = false;
    assert.equal((await t.digest()).status, 'ok');
});

test('digest (Ola 3): incorpora los cortes de Atlas y Cerverus', async () => {
    const t = await setup();
    const at = new Date(t.clock.nowMs() - 30 * MIN).toISOString();
    await t.store.setFlag('atlas_last_audit', JSON.stringify({
        generated_at: at, active: 4, blocked: 1, blocked_codes: ['WO-1111'], stale: 2, sla_overdue: 1, closed_24h: 3, tickets: { open: 7, critical: 2 }
    }));
    await t.store.setFlag('cerverus_last_audit', JSON.stringify({
        generated_at: at, status: 'findings', probes: [], findings: [{ probe: 'tls', severity: 'high', detail: 'vence en\n10 días' }], errors: ['db_role: timeout'], work_orders: ['WO-2222'], l2_events_24h: 1
    }));
    await t.digest();
    const m = t.sent[0]!;
    assert.ok(m.split('\n').length <= 15);
    assert.match(m, /Atlas \(08:00\): activas 4 · bloqueadas 1 \(WO-1111\) · estancadas 2 · SLA vencido 1 · tickets 7 \(2 críticos\)/);
    assert.match(m, /Cerverus \(08:00\): ⚠️ 1 hallazgo \(tls\) · 1 control sin evaluar · L2 24h: 1/);
});

test('digest (Ola 3): superficie en norma; cortes ausentes, viejos o ilegibles se informan sin romper el resumen', async () => {
    const t = await setup();
    await t.store.setFlag('cerverus_last_audit', JSON.stringify({ generated_at: t.clock.clock().toISOString(), status: 'ok', probes: [], findings: [], errors: [], work_orders: [], l2_events_24h: 0 }));
    await t.digest();
    assert.match(t.sent[0]!, /Cerverus \(08:30\): ✅ superficie en norma · L2 24h: 0/);
    assert.match(t.sent[0]!, /Atlas: sin corte reciente/);
    t.clock.advance(25 * 60 * MIN);
    await t.store.setFlag('atlas_last_audit', '{roto');
    assert.equal((await t.digest()).status, 'ok');
    assert.match(t.sent[1]!, /Cerverus: sin corte reciente/);
    assert.match(t.sent[1]!, /Atlas: sin corte reciente/);
    await t.store.setFlag('atlas_last_audit', JSON.stringify({ generated_at: t.clock.clock().toISOString() }));
    t.clock.advance(30 * MIN);
    assert.equal((await t.digest()).status, 'ok');
});

test('digest (Ola 3): peor caso con todas las secciones cargadas sigue en ≤15 líneas y conserva Cerverus', async () => {
    const t = await setup();
    for (let i = 0; i < 40; i++) await t.alert(`${i}:proxmox`, 'down', 'x');
    const at = t.clock.clock().toISOString();
    await t.store.setFlag('atlas_last_audit', JSON.stringify({ generated_at: at, active: 90, blocked: 50, blocked_codes: Array.from({ length: 10 }, (_, i) => `WO-${1000 + i}`), stale: 9, sla_overdue: 9, closed_24h: 0, tickets: null }));
    await t.store.setFlag('cerverus_last_audit', JSON.stringify({ generated_at: at, status: 'findings', probes: [], findings: ['tls', 'internal_403', 'env_perms', 'db_role'].map((probe) => ({ probe, severity: 'high', detail: FORBIDDEN })), errors: [], work_orders: [], l2_events_24h: 3 }));
    await t.digest();
    const m = t.sent[0]!;
    assert.ok(m.split('\n').length <= 15, `${m.split('\n').length}`);
    assert.match(m, /Cerverus.*4 hallazgos/);
    assert.match(m, /Risk Gate/);
    assert.doesNotMatch(m, new RegExp(FORBIDDEN, 'i'));
});

test('digest (Ola 4): último release de las 24 h en una línea; ausente, viejo o ilegible → sin línea; peor caso ≤15', async () => {
    const t = await setup();
    const release = (over: object = {}) => t.store.setFlag('skipper_last_release', JSON.stringify({
        generated_at: new Date(t.clock.nowMs() - 30 * MIN).toISOString(), kind: 'deploy', work_order: 'WO-1234', approval_code: 'RK-5678', template_id: 13,
        template_name: `1: xManager\n${FORBIDDEN}`, dryRun: false, task_id: 501, smoke: 'HTTP 200', ...over
    }));
    await release();
    for (let i = 0; i < 40; i++) await t.alert(`${i}:proxmox`, 'down', 'x');
    await t.digest();
    const m = t.sent[0]!;
    assert.ok(m.split('\n').length <= 15, `${m.split('\n').length}`);
    assert.match(m, /Skipper \(08:00\): deploy \[13\] 1: xManager .*WO-1234.*smoke HTTP 200/);
    assert.doesNotMatch(m, new RegExp(FORBIDDEN, 'i'));
    const next = async () => { t.clock.advance(30 * MIN); assert.equal((await t.digest()).status, 'ok'); return t.sent.at(-1)!; };
    await release({ kind: 'rollback', dryRun: true, smoke: null });
    assert.match(await next(), /Skipper \(\d\d:\d\d\): rollback \[13\].*dry-run/);
    for (const v of ['{roto', JSON.stringify({ generated_at: new Date(t.clock.nowMs() - 25 * 60 * MIN).toISOString() })]) {
        await t.store.setFlag('skipper_last_release', v);
        assert.doesNotMatch(await next(), /Skipper/);
    }
});

test('digest: no se repite si ya se entregó hace minutos (reinicio dentro de la ventana de recuperación)', async () => {
    const t = await setup();
    assert.equal((await t.digest()).status, 'ok');
    t.clock.advance(5 * MIN);
    assert.equal((await t.digest()).status, 'skipped_no_work');
    t.clock.advance(24 * 60 * MIN);
    assert.equal((await t.digest()).status, 'ok');
    assert.equal(t.sent.length, 2);
});

test('PAUSAR: digest y pending-approvals-check no envían nada', async () => {
    const t = await setup();
    await t.store.setFlag(FLAG_PAUSED, 'true');
    assert.equal((await t.digest()).status, 'skipped_no_work');
    await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'P0', priority: 'P0' });
    t.clock.advance(15 * MIN);
    assert.equal((await t.approvals()).status, 'skipped_no_work');
    assert.equal(t.sent.length, 0);
});

test('digest y scheduler: 08:30 UTC-3 dispara por tick', async () => {
    const t = await setup();
    const runs = await t.core.scheduler.tick();
    assert.ok(runs.some((r) => r.routine_id === 'daily-executive-digest' && r.status === 'ok'));
});

test('pending-approvals-check: sin pendientes → skipped_no_work (0 tokens, 0 mensajes)', async () => {
    const t = await setup();
    await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'P0 reciente', priority: 'P0' });
    await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'P1 vieja', priority: 'P1' });
    t.clock.advance(10 * MIN);
    const run = await t.approvals();
    assert.equal(run.status, 'skipped_no_work');
    assert.equal(run.tokens_used, 0);
    assert.equal(t.sent.length, 0);
});

test('pending-approvals-check: presenta la ficha próxima a vencer una sola vez; vencidas se ignoran', async () => {
    const t = await setup({ policy: false });
    t.core.registry.register('ssh.xworker_action', async () => 'ok');
    const rk = await t.core.riskGate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'Reiniciar streamer en 43', analysis: ANALYSIS });
    const code = rk.status === 'awaiting_approval' ? rk.approval.code : '';
    const run = await t.approvals();
    assert.equal(run.status, 'ok');
    assert.equal(run.llm_invoked, false);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!, new RegExp(code));
    assert.match(t.sent[0]!, /MEDIUM/);
    assert.match(t.sent[0]!, /Reiniciar streamer en 43/);
    assert.match(t.sent[0]!, /cpanel-roster/);
    assert.match(t.sent[0]!, /CONFIRMAR \/ CANCELAR <RK-código>/);
    assert.equal((await t.approvals()).status, 'skipped_no_work');
    await t.core.riskGate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input: {}, summary: 'otra', analysis: ANALYSIS });
    t.clock.advance(6 * MIN);
    assert.equal((await t.approvals()).status, 'skipped_no_work');
});

test('pending-approvals-check: P0 abierta sin reclamar > 10 min se escala una vez; si Evolution falla se reintenta', async () => {
    const t = await setup();
    const wo = await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'Nodo caído', priority: 'P0' });
    t.clock.advance(11 * MIN);
    t.state.fail = true;
    assert.equal((await t.approvals()).status, 'error');
    t.state.fail = false;
    assert.equal((await t.approvals()).status, 'ok');
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!, new RegExp(`${wo.code}.*Nodo caído`));
    assert.equal((await t.approvals()).status, 'skipped_no_work');
});

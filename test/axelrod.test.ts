// T-03 (REQ-2026-015 RF-02 · §6.1.2 · §6.3): Axelrod N2 Contralor — política de canales 60/75/80, burn-rate y rutinas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Axelrod, QUOTA_REPORT_FLAG } from '../src/agents/axelrod';
import { createOrgCore, type OrgCore } from '../src/org/core';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED, type ProviderName } from '../src/db/store';
import { fixedClock } from './helpers';

const M = 1_000_000;

async function setup(opts: { policy?: boolean } = {}) {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const store = new MemoryRosterStore();
    const sent: string[] = [];
    const state = { fail: false };
    let axelrod: Axelrod | null = null;
    const core: OrgCore = createOrgCore({ store, clock: clock.clock, onBudgetAlert: (e) => axelrod?.onBudgetAlert(e) });
    await core.syncStaff();
    axelrod = new Axelrod({
        core, store, clock: clock.clock,
        notify: async (t) => { if (state.fail) throw new Error('Evolution API respondió 500'); sent.push(t); }
    });
    axelrod.register(core.scheduler);
    if (opts.policy !== false) {
        await core.stores.budget.upsertPolicy({
            provider: 'gemini', window_5h_token_limit: M, window_24h_token_limit: 100 * M, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80
        });
    }
    const use = (agent: string, tokens: number, minutesAgo = 10, provider: ProviderName = 'gemini', emergency = false) => store.insertQuotaUsage({
        agent_name: agent, provider, model: 'm', task_type: 'route', input_tokens: tokens, output_tokens: 0, cached_tokens: 0, latency_ms: 1, status: 'ok',
        rate_limited: false, error_code: null, metadata: {}, created_at: new Date(clock.nowMs() - minutesAgo * 60_000),
        ...(emergency ? { budget_source: 'emergency_reserve' as const, is_emergency_reserve: true } : {})
    });
    return { clock, store, core, axelrod, sent, state, use };
}

test('60% → 0 mensajes a WhatsApp (solo budget_alerts_sent)', async () => {
    const t = await setup();
    await t.use('atlas', 610_000);
    await t.core.budget.check('tank', 'gemini', 'P2');
    assert.equal(t.sent.length, 0);
    assert.deepEqual((await t.core.stores.budget.listAlerts(10)).map((a) => a.threshold_code), ['WARNING_60']);
});

test('75% → 1 mensaje con proveedor, ventana, % usado, burn-rate, horas hasta 80% y top 3; 76% repetido → 0 duplicados', async () => {
    const t = await setup();
    await t.use('atlas', 350_000, 120);
    await t.use('tank', 250_000, 120);
    await t.use('shikamaru', 100_000, 120);
    await t.use('cerverus', 10_000, 120);
    await t.use('jarvis', 50_000, 30);
    await t.core.budget.check('tank', 'gemini', 'P2');
    assert.equal(t.sent.length, 1);
    const m = t.sent[0]!;
    assert.match(m, /Jarvis/);
    assert.match(m, /Axelrod/);
    assert.match(m, /Gemini/);
    assert.match(m, /5h/);
    assert.match(m, /76%/);
    assert.match(m, /50\.000 tok\/h/, 'burn-rate = consumo de la última hora');
    assert.match(m, /0,8 h/, '(800k − 760k) / 50k');
    assert.match(m, /atlas 35%.*tank 25%.*shikamaru 10%/);
    assert.doesNotMatch(m, /cerverus/);
    for (let i = 0; i < 3; i++) await t.core.budget.check('tank', 'gemini', 'P2');
    assert.equal(t.sent.length, 1);
});

test('80% → 1 mensaje de Modo Contención con la reserva protegida', async () => {
    const t = await setup();
    await t.use('atlas', 760_000);
    await t.core.budget.check('tank', 'gemini', 'P2');
    await t.use('atlas', 50_000, 1);
    await t.core.budget.check('tank', 'gemini', 'P2');
    await t.core.budget.check('tank', 'gemini', 'P2');
    assert.equal(t.sent.length, 2);
    assert.match(t.sent[1]!, /Modo Contención/);
    assert.match(t.sent[1]!, /20%/);
});

test('sin consumo en la última hora no inventa proyección', async () => {
    const t = await setup();
    await t.use('atlas', 760_000, 120);
    await t.core.budget.check('tank', 'gemini', 'P2');
    assert.match(t.sent[0]!, /sin consumo en la última hora/);
});

test('L3: fallo de Evolution no rompe la decisión; la auditoría horaria reintenta, registra error y entrega 1 sola vez', async () => {
    const t = await setup();
    t.state.fail = true;
    await t.use('atlas', 760_000);
    assert.equal((await t.core.budget.check('tank', 'gemini', 'P2')).allowed, true);
    const failed = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(failed.status, 'error');
    assert.match(failed.summary ?? '', /Evolution/);
    t.state.fail = false;
    const ok = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(ok.status, 'ok');
    assert.equal(t.sent.length, 1);
    await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(t.sent.length, 1);
});

test('L3: fallo de Evolution cuando el cruce lo detecta la propia auditoría → routine_runs error sin romper el scheduler', async () => {
    const t = await setup();
    t.state.fail = true;
    await t.use('atlas', 760_000);
    const run = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(run.status, 'error');
    assert.equal((await t.core.stores.routineRuns.list({ agentId: 'axelrod', limit: 5 }))[0]!.status, 'error');
});

test('PAUSAR: la alerta queda en cola y se entrega al reanudar', async () => {
    const t = await setup();
    await t.store.setFlag(FLAG_PAUSED, 'true');
    await t.use('atlas', 760_000);
    await t.core.budget.check('tank', 'gemini', 'P2');
    assert.equal((await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit')).status, 'ok');
    assert.equal(t.sent.length, 0);
    await t.store.setFlag(FLAG_PAUSED, 'false');
    await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(t.sent.length, 1);
});

test('hourly-budget-audit: sin anomalías → skipped_no_work con 0 tokens', async () => {
    const t = await setup();
    await t.use('atlas', 50_000, 120);
    const run = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(run.status, 'skipped_no_work');
    assert.equal(run.llm_invoked, false);
    assert.equal(run.tokens_used, 0);
});

test('hourly-budget-audit: cruce de 60% → ok, emite el umbral, 0 tokens y proyección en el resumen (aun en contención)', async () => {
    const t = await setup();
    await t.use('atlas', 620_000, 30);
    const run = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(run.status, 'ok');
    assert.equal(run.llm_invoked, false);
    assert.equal(run.tokens_used, 0);
    assert.match(run.summary ?? '', /Gemini 5h 62%/);
    assert.match(run.summary ?? '', /WARNING_60/);
    await t.use('atlas', 300_000, 1);
    assert.equal((await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit')).status, 'ok', 'contención no pausa al Contralor determinista');
    assert.equal(t.sent.length, 2, '75 y 80');
});

test('hourly-budget-audit: burn-rate que agota el pool en < 2 h es anomalía aunque no haya cruce', async () => {
    const t = await setup();
    await t.use('atlas', 400_000, 10);
    const run = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(run.status, 'ok');
    assert.match(run.summary ?? '', /proyección/i);
    assert.equal(t.sent.length, 0, 'sin cruce de 75% no hay WhatsApp');
});

test('daily-quota-report: persiste el corte por funcionario vs base, flexible y reserva', async () => {
    const t = await setup();
    await t.use('tank', 9 * M, 60);
    await t.use('atlas', 2 * M, 60);
    await t.use('sentinel', 1 * M, 60, 'gemini', true);
    await t.use('shikamaru', 777, 60, 'claude');
    const run = await t.core.scheduler.runNow('axelrod', 'daily-quota-report');
    assert.equal(run.status, 'ok');
    assert.equal(run.tokens_used, 0);
    assert.match(run.summary ?? '', /tank 9% \(base 7%\)/);
    const r = JSON.parse((await t.store.getFlag(QUOTA_REPORT_FLAG))!) as Awaited<ReturnType<Axelrod['buildReport']>>;
    const gem = r.providers.find((p) => p.provider === 'gemini')!;
    assert.deepEqual(gem.by_agent.map((a) => [a.agent_id, a.usage_pct, a.base_pct]), [['tank', 9, 7], ['atlas', 2, 7], ['sentinel', 1, 7]]);
    assert.equal(gem.flexible_used_pct, 2);
    assert.equal(gem.flexible_pct, 24);
    assert.equal(gem.reserve_used_pct, 1);
    const claude = r.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claude.fail_closed, true);
    assert.equal(claude.used_tokens, 777);
    assert.deepEqual(r.top_consumer, { agent_id: 'tank', provider: 'gemini', usage_pct: 9, base_pct: 7 });
    assert.equal((await t.axelrod.currentReport()).generated_at, r.generated_at, 'reutiliza el corte fresco');
    t.clock.advance(3 * 3600_000);
    assert.notEqual((await t.axelrod.currentReport()).generated_at, r.generated_at, 'un corte viejo se recalcula');
});

test('daily-quota-report: sin consumo en 24 h → skipped_no_work; currentReport tolera la ausencia de políticas', async () => {
    const t = await setup({ policy: false });
    assert.equal((await t.core.scheduler.runNow('axelrod', 'daily-quota-report')).status, 'skipped_no_work');
    const r = await t.axelrod.currentReport();
    assert.equal(r.top_consumer, null);
    assert.ok(r.providers.every((p) => p.fail_closed));
});

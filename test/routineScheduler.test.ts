// T-08 (REQ-2026-014 RF-04 · §7.1.4): RoutineScheduler con pre-check determinista (0 tokens) + BudgetGuard + routine_runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import { BudgetGuard } from '../src/org/budgetGuard';
import { MemoryBudgetStore } from '../src/org/budgetStore';
import { MemoryRoutineRunStore } from '../src/org/routineRunStore';
import { RoutineScheduler } from '../src/org/routineScheduler';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { ProviderRouter } from '../src/providers/providerRouter';
import { completion, fakeAdapter, fixedClock } from './helpers';

const org = loadOrg();
const MIN = 60_000;

async function setup(opts: { policy?: boolean } = {}) {
    const clock = fixedClock('2026-11-30T11:00:00Z'); // lunes 08:00 en UTC-3
    const roster = new MemoryRosterStore();
    const budgetStore = new MemoryBudgetStore(roster.ledger);
    if (opts.policy !== false) {
        await budgetStore.upsertPolicy({ provider: 'gemini', window_5h_token_limit: 1_000_000, window_24h_token_limit: 5_000_000, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
    }
    const runs = new MemoryRoutineRunStore();
    const budget = new BudgetGuard({ org, store: budgetStore, clock: clock.clock });
    const adapter = fakeAdapter('gemini', () => completion('resumen'));
    const router = new ProviderRouter({ store: roster, adapters: { gemini: adapter }, clock: clock.clock });
    const scheduler = new RoutineScheduler({ org, runs, budget, clock: clock.clock, utcOffsetMinutes: -180 });
    return { clock, roster, runs, budget, adapter, router, scheduler };
}

test('pre-check sin trabajo → skipped_no_work, llm_invoked = false, tokens_used = 0 y 0 llamadas al ProviderRouter', async () => {
    const t = await setup();
    let runCalls = 0;
    t.scheduler.register('tank', 'work-order-pickup', {
        precheck: () => ({ hasWork: false, reason: 'sin work_orders abiertas' }),
        run: async () => { runCalls++; await t.router.complete('gemini', { agent: 'tank', taskType: 'diagnose', prompt: 'x' }); return { llmInvoked: true, tokensUsed: 15 }; }
    });
    const run = await t.scheduler.runNow('tank', 'work-order-pickup');
    assert.equal(run.status, 'skipped_no_work');
    assert.equal(run.precheck_passed, false);
    assert.equal(run.llm_invoked, false);
    assert.equal(run.tokens_used, 0);
    assert.equal(run.summary, 'sin work_orders abiertas');
    assert.equal(runCalls, 0);
    assert.equal(t.adapter.seen.length, 0);
    assert.equal(t.roster.ledger.length, 0);
    assert.deepEqual((await t.runs.list({ limit: 10 })).map((r) => r.status), ['skipped_no_work']);
});

test('pre-check con trabajo y presupuesto disponible → ejecuta con la decisión de BudgetGuard y registra ok', async () => {
    const t = await setup();
    t.scheduler.register('tank', 'work-order-pickup', {
        precheck: () => ({ hasWork: true, context: { open: 2 } }),
        run: async (ctx) => {
            assert.equal(ctx.budget.allowed, true);
            assert.equal(ctx.budget.source, 'base');
            assert.deepEqual(ctx.precheck.context, { open: 2 });
            assert.equal(ctx.maxLlmTurns, 5);
            const c = await t.router.complete('gemini', { agent: 'tank', taskType: 'diagnose', prompt: 'x',
                budget: { source: ctx.budget.source!, isEmergencyReserve: ctx.budget.isEmergencyReserve } });
            t.clock.advance(1500);
            return { llmInvoked: true, tokensUsed: c.inputTokens + c.outputTokens, summary: '2 órdenes diagnosticadas' };
        }
    });
    const run = await t.scheduler.runNow('tank', 'work-order-pickup');
    assert.equal(run.status, 'ok');
    assert.equal(run.precheck_passed, true);
    assert.equal(run.llm_invoked, true);
    assert.equal(run.tokens_used, 15);
    assert.equal(run.duration_ms, 1500);
    assert.equal(run.agent_id, 'tank');
    assert.equal(run.routine_id, 'work-order-pickup');
    assert.equal(t.adapter.seen.length, 1);
});

test('pre-check con trabajo pero sin presupuesto (fail-closed / contención) → skipped_budget sin LLM', async () => {
    const t = await setup({ policy: false });
    let runCalls = 0;
    t.scheduler.register('atlas', 'work-orders-triage', { precheck: () => ({ hasWork: true }), run: async () => { runCalls++; return { llmInvoked: true, tokensUsed: 1 }; } });
    const run = await t.scheduler.runNow('atlas', 'work-orders-triage');
    assert.equal(run.status, 'skipped_budget');
    assert.equal(run.precheck_passed, true);
    assert.equal(run.llm_invoked, false);
    assert.equal(run.tokens_used, 0);
    assert.match(run.summary ?? '', /NO_BUDGET_POLICY/);
    assert.equal(runCalls, 0);
});

test('override humano habilita la reserva para una rutina P2 aun sin política', async () => {
    const t = await setup({ policy: false });
    t.scheduler.register('atlas', 'work-orders-triage', { precheck: () => ({ hasWork: true }), run: async (ctx) => ({ llmInvoked: false, tokensUsed: 0, summary: String(ctx.budget.isEmergencyReserve) }) });
    const run = await t.scheduler.runNow('atlas', 'work-orders-triage', { overrideBy: 'human' });
    assert.equal(run.status, 'ok');
    assert.equal(run.summary, 'true');
});

test('errores en pre-check o run → status error con detalle (sin propagar)', async () => {
    const t = await setup();
    t.scheduler.register('tank', 'work-order-pickup', { precheck: () => { throw new Error('redis caído'); }, run: async () => ({ llmInvoked: false, tokensUsed: 0 }) });
    const a = await t.scheduler.runNow('tank', 'work-order-pickup');
    assert.equal(a.status, 'error');
    assert.equal(a.precheck_passed, false);
    assert.match(a.summary ?? '', /redis caído/);

    t.scheduler.register('atlas', 'work-orders-triage', { precheck: () => ({ hasWork: true }), run: async () => { throw new Error('git timeout'); } });
    const b = await t.scheduler.runNow('atlas', 'work-orders-triage');
    assert.equal(b.status, 'error');
    assert.equal(b.precheck_passed, true);
    assert.equal(b.tokens_used, 0);
});

test('register: solo rutinas declaradas en el ROLE.md del funcionario', async () => {
    const t = await setup();
    const impl = { precheck: () => ({ hasWork: false }), run: async () => ({ llmInvoked: false, tokensUsed: 0 }) };
    assert.throws(() => t.scheduler.register('tank', 'rutina-fantasma', impl), /rutina-fantasma/);
    assert.throws(() => t.scheduler.register('sentinel', 'work-order-pickup', impl), /work-order-pickup/);
    assert.throws(() => t.scheduler.register('intruso', 'x', impl), /intruso/);
    await assert.rejects(t.scheduler.runNow('tank', 'preventive-headend-check'), /sin implementación/);
});

test('isDue: intervalos, horarios diarios en hora local (UTC-3), semanales y bajo demanda', async () => {
    const t = await setup();
    const spec = (agent: keyof typeof org.roles, id: string) => org.roles[agent].routines.find((r) => r.id === id)!;
    const now = new Date('2026-11-30T11:31:00Z'); // lunes 08:31 local
    assert.equal(t.scheduler.isDue(spec('jarvis', 'pending-approvals-check'), now, null), true);
    assert.equal(t.scheduler.isDue(spec('jarvis', 'pending-approvals-check'), now, new Date(now.getTime() - 14 * MIN)), false);
    assert.equal(t.scheduler.isDue(spec('jarvis', 'pending-approvals-check'), now, new Date(now.getTime() - 15 * MIN)), true);
    // daily-executive-digest 08:30 local = 11:30Z
    assert.equal(t.scheduler.isDue(spec('jarvis', 'daily-executive-digest'), now, null), true);
    assert.equal(t.scheduler.isDue(spec('jarvis', 'daily-executive-digest'), now, new Date('2026-11-30T11:30:10Z')), false);
    assert.equal(t.scheduler.isDue(spec('jarvis', 'daily-executive-digest'), new Date('2026-11-30T11:29:00Z'), null), false);
    assert.equal(t.scheduler.isDue(spec('jarvis', 'daily-executive-digest'), new Date('2026-11-30T12:30:00Z'), null), false, 'fuera de la ventana de recuperación');
    // weekly-security-posture lunes 08:00 local = 11:00Z
    assert.equal(t.scheduler.isDue(spec('cerverus', 'weekly-security-posture'), new Date('2026-11-30T11:02:00Z'), null), true);
    assert.equal(t.scheduler.isDue(spec('cerverus', 'weekly-security-posture'), new Date('2026-12-01T11:02:00Z'), null), false);
    // varios horarios
    assert.equal(t.scheduler.isDue(spec('atlas', 'sla-and-backlog-audit'), new Date('2026-11-30T21:01:00Z'), new Date('2026-11-30T11:00:00Z')), true);
    assert.equal(t.scheduler.isDue(spec('shikamaru', 'headroom-architecture-review'), now, null), false);
});

test('tick: ejecuta solo rutinas registradas y vencidas; no repite dentro del intervalo', async () => {
    const t = await setup();
    let prechecks = 0;
    t.scheduler.register('tank', 'work-order-pickup', { precheck: () => { prechecks++; return { hasWork: false }; }, run: async () => ({ llmInvoked: false, tokensUsed: 0 }) });
    t.scheduler.register('shikamaru', 'headroom-architecture-review', { precheck: () => { prechecks += 100; return { hasWork: false }; }, run: async () => ({ llmInvoked: false, tokensUsed: 0 }) });
    assert.equal((await t.scheduler.tick()).length, 1);
    t.clock.advance(5 * MIN);
    assert.equal((await t.scheduler.tick()).length, 0);
    t.clock.advance(5 * MIN);
    assert.equal((await t.scheduler.tick()).length, 1);
    assert.equal(prechecks, 2);
    const runs = await t.runs.list({ agentId: 'tank', limit: 10 });
    assert.equal(runs.length, 2);
    assert.ok(runs[0]!.started_at.getTime() > runs[1]!.started_at.getTime());
});

test('start/stop: timer unref y detención idempotente', async () => {
    const t = await setup();
    t.scheduler.start(60_000);
    t.scheduler.start(60_000);
    await t.scheduler.stop();
    await t.scheduler.stop();
});

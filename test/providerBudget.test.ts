// T-02 (REQ-2026-015 RF-01 · §6.1.1): BudgetGuard gobierna ProviderRouter antes de tocar el SDK/CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import { BudgetGuard } from '../src/org/budgetGuard';
import { MemoryBudgetStore } from '../src/org/budgetStore';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { BudgetDeniedError, ProviderRouter, type LlmRequest } from '../src/providers/providerRouter';
import { completion, fakeAdapter, fixedClock } from './helpers';

const org = loadOrg();
const REQ: LlmRequest = { agent: 'tank', taskType: 'diagnose', prompt: 'x' };

async function setup(usedPct: number, opts: { policy?: boolean; by?: string } = {}) {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const roster = new MemoryRosterStore();
    const budgetStore = new MemoryBudgetStore(roster.ledger);
    if (opts.policy !== false) {
        await budgetStore.upsertPolicy({ provider: 'gemini', window_5h_token_limit: 1_000_000, window_24h_token_limit: 1_000_000, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
    }
    if (usedPct > 0) {
        await roster.insertQuotaUsage({
            agent_name: opts.by ?? 'atlas', provider: 'gemini', model: 'm', task_type: 'route', input_tokens: usedPct * 10_000, output_tokens: 0, cached_tokens: 0,
            latency_ms: 1, status: 'ok', rate_limited: false, error_code: null, metadata: {}, created_at: new Date(clock.nowMs() - 600_000)
        });
    }
    const guard = new BudgetGuard({ org, store: budgetStore, clock: clock.clock });
    const adapter = fakeAdapter('gemini', () => completion('ok'));
    const router = new ProviderRouter({ store: roster, adapters: { gemini: adapter }, clock: clock.clock, budgetGuard: guard });
    return { roster, router, adapter, budgetStore, last: () => roster.ledger.at(-1)! };
}

test('P2 (default) al 81% → BudgetDeniedError, el adapter no se invoca y el rechazo queda en el ledger con 0 tokens', async () => {
    const t = await setup(81);
    await assert.rejects(t.router.complete('gemini', REQ), (e: unknown) => {
        assert.ok(e instanceof BudgetDeniedError);
        assert.equal(e.reason, 'CONTENTION_MODE_RESERVE_PROTECTED');
        assert.equal(e.provider, 'gemini');
        assert.equal(e.agentId, 'tank');
        assert.equal(e.priority, 'P2');
        return true;
    });
    assert.equal(t.adapter.seen.length, 0);
    assert.equal(t.roster.ledger.length, 2);
    assert.equal(t.last().agent_name, 'tank');
    assert.equal(t.last().status, 'error');
    assert.equal(t.last().error_code, 'budget_denied');
    assert.equal(t.last().input_tokens + t.last().output_tokens, 0);
    assert.equal(t.last().metadata['budget_reason'], 'CONTENTION_MODE_RESERVE_PROTECTED');
});

test('P0 al 85% → ejecuta y persiste is_emergency_reserve = true', async () => {
    const t = await setup(85);
    assert.equal((await t.router.complete('gemini', { ...REQ, priority: 'P0' })).text, 'ok');
    assert.equal(t.adapter.seen.length, 1);
    assert.equal(t.last().is_emergency_reserve, true);
    assert.equal(t.last().budget_source, 'emergency_reserve');
});

test('override humano al 85% en P3 → usa la reserva', async () => {
    const t = await setup(85);
    await t.router.complete('gemini', { ...REQ, priority: 'P3', overrideBy: 'human' });
    assert.equal(t.last().is_emergency_reserve, true);
});

test('consumo normal: base; excedido su 7% → flexible', async () => {
    const t = await setup(0);
    await t.router.complete('gemini', REQ);
    assert.equal(t.last().budget_source, 'base');
    assert.equal(t.last().is_emergency_reserve, false);
    const f = await setup(10, { by: 'tank' });
    await f.router.complete('gemini', REQ);
    assert.equal(f.last().budget_source, 'flexible');
});

test('la decisión de BudgetGuard manda sobre un `budget` pre-cargado por el llamador', async () => {
    const t = await setup(0);
    await t.router.complete('gemini', { ...REQ, budget: { source: 'emergency_reserve', isEmergencyReserve: true } });
    assert.equal(t.last().budget_source, 'base');
    assert.equal(t.last().is_emergency_reserve, false);
});

test('fail-closed: sin política niega lo no-P0', async () => {
    const t = await setup(0, { policy: false });
    await assert.rejects(t.router.complete('gemini', REQ), (e: unknown) => e instanceof BudgetDeniedError && e.reason === 'NO_BUDGET_POLICY');
    assert.equal(t.adapter.seen.length, 0);
});

test('fail-closed: si BudgetGuard no puede evaluar (BD caída) se niega lo no-P0 y P0 usa la reserva', async () => {
    const t = await setup(0);
    t.budgetStore.getPolicy = async () => { throw new Error('pg caído'); };
    await assert.rejects(t.router.complete('gemini', REQ), (e: unknown) => e instanceof BudgetDeniedError && e.reason === 'BUDGET_CHECK_FAILED');
    assert.equal(t.adapter.seen.length, 0);
    await t.router.complete('gemini', { ...REQ, priority: 'P0' });
    assert.equal(t.adapter.seen.length, 1);
    assert.equal(t.last().is_emergency_reserve, true);
});

test('sin budgetGuard el router conserva el comportamiento previo (ledger base por defecto)', async () => {
    const roster = new MemoryRosterStore();
    const router = new ProviderRouter({ store: roster, adapters: { gemini: fakeAdapter('gemini', () => completion('ok')) } });
    await router.complete('gemini', REQ);
    assert.equal(roster.ledger[0]!.budget_source, 'base');
});

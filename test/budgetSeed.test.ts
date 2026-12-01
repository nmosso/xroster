// T-01 (REQ-2026-015 §3.1): variables BUDGET_*_TOKENS y siembra idempotente de budget_policies (sin pisar ediciones).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config';
import { createOrgCore, type OrgCoreOptions } from '../src/org/core';
import { MemoryBudgetStore } from '../src/org/budgetStore';
import { MemoryStaffStore } from '../src/org/staffStore';
import { loadOrg, syncStaffProfiles } from '../src/org/orgLoader';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { VALID_ENV, fixedClock } from './helpers';

const LIMITS = { gemini: { window5h: 2_000_000, window24h: 8_000_000 }, claude: { window5h: 500_000, window24h: 2_000_000 } };
const NONE = { window5h: null, window24h: null };

function setup(limits: NonNullable<OrgCoreOptions['budgetLimits']> = LIMITS) {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const warnings: string[] = [];
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock, budgetLimits: limits, logger: { info() {}, error() {}, warn: (m) => { warnings.push(m); } } });
    return { core, clock, warnings, store };
}

test('loadConfig: BUDGET_*_TOKENS opcionales; ausentes o 0 → null', () => {
    assert.deepEqual(loadConfig(VALID_ENV).budgetLimits, { gemini: NONE, claude: NONE });
    const c = loadConfig({ ...VALID_ENV, BUDGET_GEMINI_5H_TOKENS: '2000000', BUDGET_GEMINI_24H_TOKENS: '8000000', BUDGET_CLAUDE_5H_TOKENS: '0' });
    assert.deepEqual(c.budgetLimits, { gemini: { window5h: 2_000_000, window24h: 8_000_000 }, claude: NONE });
});

test('loadConfig: BUDGET_*_TOKENS inválidas se reportan', () => {
    const bad = (over: Record<string, string>) => () => loadConfig({ ...VALID_ENV, ...over });
    assert.throws(bad({ BUDGET_CLAUDE_5H_TOKENS: 'mucho' }), /BUDGET_CLAUDE_5H_TOKENS/);
    assert.throws(bad({ BUDGET_GEMINI_24H_TOKENS: '-1' }), /BUDGET_GEMINI_24H_TOKENS/);
    assert.throws(bad({ BUDGET_GEMINI_5H_TOKENS: '9'.repeat(20), BUDGET_GEMINI_24H_TOKENS: '9'.repeat(20) }), /BUDGET_GEMINI_5H_TOKENS/);
    assert.throws(bad({ BUDGET_GEMINI_5H_TOKENS: '100', BUDGET_GEMINI_24H_TOKENS: '50' }), /BUDGET_GEMINI_24H_TOKENS/);
});

test('.env.example documenta las 4 variables BUDGET_*_TOKENS (§5.1)', () => {
    const example = readFileSync(join(__dirname, '..', '.env.example'), 'utf8');
    for (const line of ['BUDGET_GEMINI_5H_TOKENS=2000000', 'BUDGET_GEMINI_24H_TOKENS=8000000', 'BUDGET_CLAUDE_5H_TOKENS=500000', 'BUDGET_CLAUDE_24H_TOKENS=2000000']) {
        assert.match(example, new RegExp(`^${line}$`, 'm'));
    }
});

test('seed: start() inserta la política faltante con reserva 20 y umbrales 60/75/80', async () => {
    const t = setup();
    await t.core.start(3_600_000);
    await t.core.stop();
    const p = await t.core.stores.budget.getPolicy('gemini');
    assert.ok(p);
    const { updated_at: _u, ...rest } = p;
    assert.deepEqual(rest, {
        provider: 'gemini', window_5h_token_limit: 2_000_000, window_24h_token_limit: 8_000_000,
        emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80
    });
    assert.equal((await t.core.stores.budget.getPolicy('claude'))?.window_5h_token_limit, 500_000);
});

test('seed: nunca pisa una política existente (edición desde cpanel-roster)', async () => {
    const t = setup();
    await t.core.stores.budget.upsertPolicy({
        provider: 'gemini', window_5h_token_limit: 1, window_24h_token_limit: 2, emergency_reserve_pct: 25, warn_pct: 50, alert_pct: 60, contention_pct: 75
    });
    assert.deepEqual(await t.core.seedBudget(), ['claude']);
    assert.deepEqual(await t.core.seedBudget(), []);
    assert.equal((await t.core.stores.budget.getPolicy('gemini'))?.window_5h_token_limit, 1);
    assert.equal((await t.core.stores.budget.getPolicy('gemini'))?.contention_pct, 75);
});

test('seed: con una sola ventana definida no inserta (avisa) → BudgetGuard sigue fail-closed', async () => {
    const t = setup({ gemini: { window5h: 1000, window24h: null }, claude: NONE });
    assert.deepEqual(await t.core.seedBudget(), []);
    assert.equal(t.warnings.filter((w) => /presupuesto/i.test(w)).length, 1);
    assert.equal((await t.core.budget.check('tank', 'gemini', 'P2')).reason, 'NO_BUDGET_POLICY');
});

test('MemoryBudgetStore.insertPolicyIfAbsent: true solo la primera vez', async () => {
    const s = new MemoryBudgetStore();
    const p = { provider: 'claude' as const, window_5h_token_limit: 10, window_24h_token_limit: 20, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 };
    assert.equal(await s.insertPolicyIfAbsent(p), true);
    assert.equal(await s.insertPolicyIfAbsent({ ...p, window_5h_token_limit: 99 }), false);
    assert.equal((await s.getPolicy('claude'))?.window_5h_token_limit, 10);
});

// ---------------- Cuota efectiva por funcionario (base de PUT /api/v2/org/staff/:agentId/budget) ----------------

const org = loadOrg();

test('staff: updateBudget valida la suma y el ajuste humano sobrevive al re-sync de ROLE.md', async () => {
    const s = new MemoryStaffStore();
    await syncStaffProfiles(org, s);
    assert.deepEqual(await s.updateBudget('tank', { budget_share_pct: 31 }, 80), { ok: true, total_share_pct: 80 });
    assert.deepEqual(await s.updateBudget('tank', { budget_share_pct: 32 }, 80), { ok: false, reason: 'cap_exceeded', total_share_pct: 81 });
    assert.deepEqual(await s.updateBudget('intruso', { status: 'paused' }, 80), { ok: false, reason: 'not_found', total_share_pct: 80 });
    assert.equal((await s.updateBudget('tank', { budget_share_pct: 9.5, status: 'paused' }, 80)).ok, true);
    await syncStaffProfiles(org, s);
    const rows = await s.list();
    const tank = rows.find((x) => x.agent_id === 'tank')!;
    assert.equal(tank.budget_share_pct, 9.5);
    assert.equal(tank.status, 'paused');
    assert.equal(tank.metadata['budget_override'], true);
    assert.equal('budget_override' in rows.find((x) => x.agent_id === 'atlas')!.metadata, false);
});

test('staff: cambiar solo el status no revalida la suma', async () => {
    const s = new MemoryStaffStore();
    await syncStaffProfiles(org, s);
    assert.equal((await s.updateBudget('jarvis', { status: 'paused' }, 10)).ok, true);
    assert.equal((await s.updateBudget('jarvis', { status: 'active' }, 10)).ok, true);
});

test('BudgetGuard usa la cuota efectiva de staff_profiles (base y fondo flexible)', async () => {
    const t = setup();
    await t.core.start(3_600_000);
    await t.core.stop();
    await t.core.stores.staff.updateBudget('tank', { budget_share_pct: 15 }, 80);
    const d = await t.core.budget.check('tank', 'gemini', 'P2');
    assert.equal(d.windows[0]!.agent_base_pct, 15);
    assert.equal(d.windows[0]!.flexible_pct, 16);
    const snap = await t.core.budget.snapshot();
    assert.equal(snap.scheme.base_total_pct, 64);
    assert.equal(snap.scheme.flexible_pct, 16);
});

test('BudgetGuard: funcionario pausado → AGENT_PAUSED (aun P0) salvo override humano', async () => {
    const t = setup();
    await t.core.start(3_600_000);
    await t.core.stop();
    await t.core.stores.staff.updateBudget('tank', { status: 'paused' }, 80);
    for (const p of ['P0', 'P2'] as const) {
        const d = await t.core.budget.check('tank', 'gemini', p);
        assert.equal(d.allowed, false);
        assert.equal(d.reason, 'AGENT_PAUSED');
    }
    assert.equal((await t.core.budget.check('tank', 'gemini', 'P2', { overrideBy: 'human' })).allowed, true);
});

// ---------------- Scheduler: rutinas deterministas y funcionarios pausados ----------------

test('scheduler: una rutina determinista (0 tokens) corre aunque BudgetGuard niegue; la normal se pospone', async () => {
    const t = setup({ gemini: NONE, claude: NONE });
    await t.core.syncStaff();
    const impl = { precheck: () => ({ hasWork: true }), run: async () => ({ llmInvoked: false, tokensUsed: 0, summary: 'hecho' }) };
    t.core.scheduler.register('axelrod', 'hourly-budget-audit', { ...impl, deterministic: true });
    t.core.scheduler.register('atlas', 'work-orders-triage', impl);
    assert.equal((await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit')).status, 'ok');
    assert.equal((await t.core.scheduler.runNow('atlas', 'work-orders-triage')).status, 'skipped_budget');
});

test('scheduler: rutina de funcionario pausado no ejecuta ni el pre-check', async () => {
    const t = setup();
    await t.core.syncStaff();
    await t.core.stores.staff.updateBudget('axelrod', { status: 'paused' }, 80);
    let calls = 0;
    t.core.scheduler.register('axelrod', 'hourly-budget-audit', {
        deterministic: true,
        precheck: () => { calls++; return { hasWork: true }; },
        run: async () => { calls++; return { llmInvoked: false, tokensUsed: 0 }; }
    });
    const run = await t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal(run.status, 'skipped_no_work');
    assert.match(run.summary ?? '', /pausado/);
    assert.equal(calls, 0);
});

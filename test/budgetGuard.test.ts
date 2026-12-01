// T-06 (REQ-2026-014 RF-05/RF-06 · §7.1.5 · §7.3): BudgetGuard 56/24/20 sobre quota_usage_ledger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import { BudgetGuard, type BudgetAlertEvent } from '../src/org/budgetGuard';
import { MemoryBudgetStore } from '../src/org/budgetStore';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { ProviderRouter } from '../src/providers/providerRouter';
import { completion, fakeAdapter, fixedClock } from './helpers';

const org = loadOrg();
const M = 1_000_000;
const HOUR = 3600_000;

function setup(opts: { limit5h?: number; limit24h?: number; noPolicy?: boolean } = {}) {
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const roster = new MemoryRosterStore();
    const store = new MemoryBudgetStore(roster.ledger);
    const alerts: BudgetAlertEvent[] = [];
    const guard = new BudgetGuard({ org, store, clock: clock.clock, onAlert: (e) => { alerts.push(e); } });
    const ready = opts.noPolicy ? Promise.resolve() : store.upsertPolicy({
        provider: 'gemini', window_5h_token_limit: opts.limit5h ?? M, window_24h_token_limit: opts.limit24h ?? M,
        emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80
    });
    /** Registra consumo (input+output) de un funcionario hace `minutesAgo`. */
    const use = async (agent: string, tokens: number, minutesAgo = 10) => {
        await roster.insertQuotaUsage({
            agent_name: agent, provider: 'gemini', model: 'gemini-2.5-flash', task_type: 'route', input_tokens: Math.floor(tokens / 2),
            output_tokens: tokens - Math.floor(tokens / 2), cached_tokens: 0, latency_ms: 100, status: 'ok', rate_limited: false, error_code: null,
            metadata: {}, created_at: new Date(clock.nowMs() - minutesAgo * 60_000)
        });
    };
    return { clock, roster, store, guard, alerts, ready, use };
}

test('funcionario en 6.5% con global 40% → permitido desde su base (7%)', async () => {
    const t = setup();
    await t.ready;
    await t.use('tank', 65_000);
    await t.use('atlas', 335_000);
    const d = await t.guard.check('tank', 'gemini', 'P2');
    assert.equal(d.allowed, true);
    assert.equal(d.source, 'base');
    assert.equal(d.isEmergencyReserve, false);
    assert.equal(d.reason, null);
    const w5 = d.windows.find((w) => w.window === '5h')!;
    assert.equal(w5.usage_pct, 40);
    assert.equal(w5.agent_usage_pct, 6.5);
    assert.equal(w5.agent_base_pct, 7);
});

test('funcionario en 8.5% con global 65% → permitido desde el fondo flexible (24%)', async () => {
    const t = setup();
    await t.ready;
    await t.use('tank', 85_000);
    // Los otros 7 funcionarios suman 56.5% (≈ 8% c/u): el excedente total sobre bases (≈ 9%) cabe en el 24% flexible.
    for (const a of ['jarvis', 'atlas', 'axelrod', 'shikamaru', 'cerverus', 'sentinel', 'skipper']) await t.use(a, 80_000);
    await t.use('atlas', 5_000);
    const d = await t.guard.check('tank', 'gemini', 'P2');
    assert.equal(d.windows.find((w) => w.window === '5h')!.usage_pct, 65);
    assert.equal(d.allowed, true);
    assert.equal(d.source, 'flexible');
    assert.equal(d.isEmergencyReserve, false);
});

test('global 80.1% con tarea P2 → denegado CONTENTION_MODE_RESERVE_PROTECTED (Modo Contención)', async () => {
    const t = setup();
    await t.ready;
    await t.use('sentinel', 20_000);
    await t.use('atlas', 781_000);
    const d = await t.guard.check('sentinel', 'gemini', 'P2');
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'CONTENTION_MODE_RESERVE_PROTECTED');
    assert.equal(d.contentionMode, true);
    assert.equal(d.source, null);
});

test('global 85% con incidente P0 → permitido con is_emergency_reserve = true', async () => {
    const t = setup();
    await t.ready;
    await t.use('atlas', 850_000);
    const d = await t.guard.check('sentinel', 'gemini', 'P0');
    assert.equal(d.allowed, true);
    assert.equal(d.source, 'emergency_reserve');
    assert.equal(d.isEmergencyReserve, true);
});

test('global 85% con override humano en tarea P2 → permitido desde la reserva', async () => {
    const t = setup();
    await t.ready;
    await t.use('atlas', 850_000);
    const d = await t.guard.check('shikamaru', 'gemini', 'P2', { overrideBy: 'human' });
    assert.equal(d.allowed, true);
    assert.equal(d.isEmergencyReserve, true);
});

test('pool al 100%: ni P0 puede consumir (BUDGET_EXHAUSTED)', async () => {
    const t = setup();
    await t.ready;
    await t.use('atlas', 1_000_000);
    const d = await t.guard.check('sentinel', 'gemini', 'P0');
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'BUDGET_EXHAUSTED');
});

test('fondo flexible agotado: el excedente acumulado sobre bases supera 24% → se deniega el excedente, la base de otros sigue', async () => {
    const t = setup();
    await t.ready;
    await t.use('shikamaru', 350_000); // 35%: excede su 7% en 28 puntos (> 24%)
    const over = await t.guard.check('shikamaru', 'gemini', 'P3');
    assert.equal(over.allowed, false);
    assert.equal(over.reason, 'FLEXIBLE_FUND_EXHAUSTED');
    const other = await t.guard.check('tank', 'gemini', 'P3');
    assert.equal(other.allowed, true);
    assert.equal(other.source, 'base');
});

test('ventanas 5h y 24h: el consumo de hace 6 h solo pesa en 24h y puede activar contención', async () => {
    const t = setup();
    await t.ready;
    await t.use('atlas', 900_000, 6 * 60);
    const d = await t.guard.check('tank', 'gemini', 'P2');
    assert.equal(d.windows.find((w) => w.window === '5h')!.usage_pct, 0);
    assert.equal(d.windows.find((w) => w.window === '24h')!.usage_pct, 90);
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'CONTENTION_MODE_RESERVE_PROTECTED');
});

test('alertas deduplicadas: cruzar 75% tres veces en la misma ventana emite un solo RISK_ALERT_75', async () => {
    const t = setup({ limit24h: 100 * M });
    await t.ready;
    await t.use('atlas', 760_000);
    for (let i = 0; i < 3; i++) await t.guard.check('tank', 'gemini', 'P2');
    assert.deepEqual(t.alerts.map((a) => a.threshold_code).sort(), ['RISK_ALERT_75', 'WARNING_60']);
    const risk = t.alerts.find((a) => a.threshold_code === 'RISK_ALERT_75')!;
    assert.equal(risk.provider, 'gemini');
    assert.equal(risk.window, '5h');
    assert.equal(risk.window_key, '5h:2026-11-30T12:00:00.000Z'); // bloques fijos de 5 h alineados a epoch UTC
    assert.equal(risk.usage_pct, 76);
    assert.equal((await t.store.listAlerts(10)).length, 2);
});

test('alertas: cada umbral cruzado se emite una vez; 80% emite CONTENTION_80; nueva ventana vuelve a emitir', async () => {
    const t = setup({ limit24h: 100 * M });
    await t.ready;
    await t.use('atlas', 810_000);
    await t.guard.check('tank', 'gemini', 'P2');
    assert.deepEqual(t.alerts.map((a) => a.threshold_code), ['WARNING_60', 'RISK_ALERT_75', 'CONTENTION_80']);
    t.clock.advance(5 * HOUR);
    await t.use('atlas', 810_000, 1);
    await t.guard.audit('gemini');
    assert.equal(t.alerts.length, 6);
});

test('fallo del listener de alertas no rompe la decisión', async () => {
    const t = setup({ limit24h: 100 * M });
    await t.ready;
    const guard = new BudgetGuard({ org, store: t.store, clock: t.clock.clock, onAlert: () => { throw new Error('evolution caída'); } });
    await t.use('atlas', 700_000);
    const d = await guard.check('tank', 'gemini', 'P2');
    assert.equal(d.allowed, true);
});

test('L3 fail-closed: sin budget_policies para el proveedor se niega todo lo no-P0', async () => {
    const t = setup({ noPolicy: true });
    const d = await t.guard.check('tank', 'claude', 'P1');
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'NO_BUDGET_POLICY');
    const p0 = await t.guard.check('tank', 'claude', 'P0');
    assert.equal(p0.allowed, true);
    assert.equal(p0.isEmergencyReserve, true);
});

test('funcionario desconocido → denegado', async () => {
    const t = setup();
    await t.ready;
    const d = await t.guard.check('intruso', 'gemini', 'P0');
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'UNKNOWN_AGENT');
});

test('el consumo marcado como reserva de emergencia se contabiliza aparte', async () => {
    const t = setup();
    await t.ready;
    const router = new ProviderRouter({ store: t.roster, adapters: { gemini: fakeAdapter('gemini', () => completion('ok')) }, clock: t.clock.clock });
    await router.complete('gemini', { agent: 'sentinel', taskType: 'diagnose', prompt: 'x', budget: { source: 'emergency_reserve', isEmergencyReserve: true } });
    await router.complete('gemini', { agent: 'tank', taskType: 'diagnose', prompt: 'y' });
    assert.equal(t.roster.ledger[0]!.is_emergency_reserve, true);
    assert.equal(t.roster.ledger[0]!.budget_source, 'emergency_reserve');
    assert.equal(t.roster.ledger[1]!.is_emergency_reserve, false);
    assert.equal(t.roster.ledger[1]!.budget_source, 'base');
    const usage = await t.store.usage('gemini', new Date(t.clock.nowMs() - HOUR));
    assert.equal(usage.emergency_tokens, 15);
    assert.equal(usage.total_tokens, 30);
});

test('snapshot: esquema 56/24/20 por proveedor y ventana, consumo por funcionario vs su 7%', async () => {
    const t = setup();
    await t.ready;
    await t.use('tank', 90_000);
    const s = await t.guard.snapshot();
    assert.deepEqual(s.scheme, { base_total_pct: 56, flexible_pct: 24, operational_cap_pct: 80, emergency_reserve_pct: 20, agent_base_pct: 7 });
    const gem = s.providers.find((p) => p.provider === 'gemini')!;
    assert.ok(gem.policy);
    const w5 = gem.windows.find((w) => w.window === '5h')!;
    assert.equal(w5.usage_pct, 9);
    assert.equal(w5.contention, false);
    const tank = w5.by_agent.find((a) => a.agent_id === 'tank')!;
    assert.equal(tank.usage_pct, 9);
    assert.equal(tank.over_base_pct, 2);
    assert.equal(w5.by_agent.length, 8);
    assert.equal(w5.flexible_used_pct, 2);
    const claude = s.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claude.policy, null);
    assert.equal(claude.fail_closed, true);
});

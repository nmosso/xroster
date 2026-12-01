// npm run test:sql — REQ-2026-014 §7.2/§7.3 contra PostgreSQL real: 002 idempotente, stores Pg* de Ola 1 y
// claim concurrente con FOR UPDATE SKIP LOCKED (5 workers / 1 orden). Requiere TEST_PG_URL con CREATE DATABASE.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';
import { PgRosterStore } from '../../src/db/pgStore';
import { loadOrg, syncStaffProfiles } from '../../src/org/orgLoader';
import { PgStaffStore } from '../../src/org/staffStore';
import { PgWorkOrderStore } from '../../src/org/workOrderStore';
import { PgBudgetStore } from '../../src/org/budgetStore';
import { PgRiskApprovalStore } from '../../src/org/riskApprovalStore';
import { PgRoutineRunStore } from '../../src/org/routineRunStore';
import { createOrgStores } from '../../src/org/core';
import { runWorkOrderStoreContract, woFixture } from '../workOrderStoreContract';

const ADMIN_URL = process.env['TEST_PG_URL'];
const DB_NAME = `xroster_v2_test_${randomBytes(4).toString('hex')}`;

if (!ADMIN_URL) {
    test('test:sql (Ola 1) requiere TEST_PG_URL', { skip: 'TEST_PG_URL no definido' }, () => {});
} else {
    const u = new URL(ADMIN_URL);
    u.pathname = `/${DB_NAME}`;
    const pool = new Pool({ connectionString: u.toString(), max: 8 });
    const org = loadOrg();

    before(async () => {
        const admin = new Client({ connectionString: ADMIN_URL });
        await admin.connect();
        await admin.query(`CREATE DATABASE ${DB_NAME}`);
        await admin.end();
        const store = new PgRosterStore(pool);
        await store.initSchema();
        await store.initSchema(); // T-01: 001 + 002 dos veces seguidas sin error
        await syncStaffProfiles(org, new PgStaffStore(pool));
    });

    after(async () => {
        await pool.end().catch(() => undefined);
        const admin = new Client({ connectionString: ADMIN_URL });
        await admin.connect();
        await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
        await admin.end();
    });

    const reset = async (): Promise<void> => {
        await pool.query('TRUNCATE work_order_events, work_orders, routine_runs, risk_approvals, budget_alerts_sent, budget_policies, quota_usage_ledger CASCADE');
    };

    test('002: columnas nuevas del ledger con defaults y createOrgStores elige Pg*', async () => {
        const { rows } = await pool.query<{ column_name: string; column_default: string }>(
            `SELECT column_name, column_default FROM information_schema.columns
              WHERE table_name = 'quota_usage_ledger' AND column_name IN ('budget_source', 'is_emergency_reserve') ORDER BY column_name`
        );
        assert.deepEqual(rows.map((r) => r.column_name), ['budget_source', 'is_emergency_reserve']);
        assert.ok(createOrgStores(new PgRosterStore(pool)).workOrders instanceof PgWorkOrderStore);
    });

    test('staff_profiles: 8 perfiles; re-sync preserva status', async () => {
        const staff = new PgStaffStore(pool);
        await staff.setStatus('tank', 'paused');
        await syncStaffProfiles(org, staff);
        const rows = await staff.list();
        assert.equal(rows.length, 8);
        assert.equal(rows.find((r) => r.agent_id === 'tank')?.status, 'paused');
        assert.equal(rows.find((r) => r.agent_id === 'tank')?.budget_share_pct, 7);
        await staff.setStatus('tank', 'active');
    });

    runWorkOrderStoreContract('pg', async () => {
        await reset();
        return new PgWorkOrderStore(pool);
    });

    test('[pg] L3: 5 workers con conexiones distintas sobre 1 orden → 1 claim (SKIP LOCKED)', async () => {
        await reset();
        const s = new PgWorkOrderStore(pool);
        await s.insert(woFixture('WO-7001'), new Date());
        const results = await Promise.all(Array.from({ length: 5 }, () => s.claimNext('tank', new Date())));
        assert.equal(results.filter(Boolean).length, 1);
    });

    test('[pg] budget: usage desde el ledger real y alertas deduplicadas por UNIQUE', async () => {
        await reset();
        const roster = new PgRosterStore(pool);
        const b = new PgBudgetStore(pool);
        await b.upsertPolicy({ provider: 'gemini', window_5h_token_limit: 1000, window_24h_token_limit: 5000, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
        assert.equal((await b.getPolicy('gemini'))?.contention_pct, 80);
        const base = { provider: 'gemini', model: 'm', task_type: 'route', cached_tokens: 0, latency_ms: 1, status: 'ok' as const, rate_limited: false, error_code: null, metadata: {} };
        await roster.insertQuotaUsage({ ...base, agent_name: 'tank', input_tokens: 10, output_tokens: 5 });
        await roster.insertQuotaUsage({ ...base, agent_name: 'sentinel', input_tokens: 20, output_tokens: 0, budget_source: 'emergency_reserve', is_emergency_reserve: true });
        const u = await b.usage('gemini', new Date(Date.now() - 3600_000));
        assert.deepEqual(u, { total_tokens: 35, by_agent: { tank: 15, sentinel: 20 }, emergency_tokens: 20 });
        const alert = { provider: 'gemini', window_key: '5h:x', threshold_code: 'RISK_ALERT_75' as const, usage_pct: 76, details: {} };
        assert.equal(await b.recordAlert(alert, new Date()), true);
        assert.equal(await b.recordAlert(alert, new Date()), false);
        assert.equal((await b.listAlerts(10)).length, 1);
    });

    test('[pg] risk_approvals: compare-and-set y dictamen solo en pending', async () => {
        await reset();
        const r = new PgRiskApprovalStore(pool);
        const now = new Date();
        const row = { code: 'RK-1001', agent_id: 'tank', work_order_id: null, tool_id: 'ssh.xworker_action', risk_level: 'MEDIUM' as const, summary: 's',
            risk_analysis: { impact: { level: 'MEDIUM', note: '' } }, action_payload: { unit: 'x' }, expires_at: new Date(now.getTime() + 300_000), created_at: now };
        assert.equal(await r.insert(row), true);
        assert.equal(await r.insert(row), false);
        const review = { reviewer: 'cerverus', verdict: 'PASS' as const, notes: 'ok', reviewed_at: now.toISOString() };
        assert.equal(await r.attachSecurityReview('RK-1001', review), true);
        const [a, b] = await Promise.all([
            r.transition('RK-1001', 'pending', { status: 'confirmed', decided_by: 'director', decided_channel: 'cpanel', decided_at: now }),
            r.transition('RK-1001', 'pending', { status: 'confirmed', decided_by: 'director', decided_channel: 'whatsapp', decided_at: now })
        ]);
        assert.equal(Number(a) + Number(b), 1);
        assert.equal(await r.attachSecurityReview('RK-1001', review), false);
        const got = await r.get('RK-1001');
        assert.deepEqual(got?.security_review, review);
        assert.equal(got?.status, 'confirmed');
    });

    test('[pg] routine_runs: insert/list por agente', async () => {
        await reset();
        const s = new PgRoutineRunStore(pool);
        await s.insert({ routine_id: 'work-order-pickup', agent_id: 'tank', precheck_passed: false, llm_invoked: false, tokens_used: 0, status: 'skipped_no_work', summary: null, duration_ms: 1, started_at: new Date() });
        const rows = await s.list({ agentId: 'tank', limit: 5 });
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.tokens_used, 0);
    });
}

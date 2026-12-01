// T-01 (REQ-2026-014 §5.1): migración 002 idempotente y aplicada por PgRosterStore.initSchema() junto con 001.
// La verificación contra PostgreSQL real vive en test/sql/orgV2.test.ts (npm run test:sql).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { MIGRATION_PATHS, INIT_SQL_PATH, ORG_V2_SQL_PATH, PgRosterStore } from '../src/db/pgStore';

const ddl = readFileSync(ORG_V2_SQL_PATH, 'utf8');
const NEW_TABLES = ['staff_profiles', 'work_orders', 'work_order_events', 'routine_runs', 'risk_approvals', 'budget_policies', 'budget_alerts_sent'];

test('002: crea las tablas de Ola 1 con CREATE TABLE IF NOT EXISTS', () => {
    for (const t of NEW_TABLES) {
        assert.match(ddl, new RegExp(`CREATE TABLE IF NOT EXISTS (public\\.)?${t} \\(`), `falta ${t}`);
    }
});

test('002: índices B-Tree/GIN idempotentes de §5.1', () => {
    for (const idx of ['idx_work_orders_assigned_status', 'idx_work_orders_payload_gin', 'idx_wo_events_wo_created', 'idx_routine_runs_agent_started', 'idx_risk_approvals_status_exp']) {
        assert.match(ddl, new RegExp(`CREATE INDEX IF NOT EXISTS ${idx} `), `falta ${idx}`);
    }
    assert.match(ddl, /USING GIN \(payload\)/);
});

test('002: extensión no destructiva de quota_usage_ledger (ADD COLUMN IF NOT EXISTS)', () => {
    assert.match(ddl, /ADD COLUMN IF NOT EXISTS is_emergency_reserve BOOLEAN NOT NULL DEFAULT FALSE/);
    assert.match(ddl, /ADD COLUMN IF NOT EXISTS budget_source TEXT NOT NULL DEFAULT 'base'/);
});

test('002: sin sentencias destructivas ni no idempotentes', () => {
    const code = ddl.replace(/--.*$/gm, '');
    assert.doesNotMatch(code, /\b(DROP|TRUNCATE)\b|(?<!ON )\bDELETE\b/i); // `ON DELETE CASCADE/SET NULL` son FKs, no borrados
    const creates = code.match(/CREATE (TABLE|INDEX|EXTENSION)\b(?! IF NOT EXISTS)/g) ?? [];
    assert.deepEqual(creates, []);
});

test('002: CHECKs de dominio (status, prioridad, riesgo, umbrales, presupuesto)', () => {
    assert.match(ddl, /priority IN \('P0', 'P1', 'P2', 'P3'\)/);
    assert.match(ddl, /status IN \('open', 'in_progress', 'awaiting_risk_approval', 'blocked', 'done', 'cancelled'\)/);
    assert.match(ddl, /risk_level IN \('MEDIUM', 'HIGH'\)/);
    assert.match(ddl, /threshold_code IN \('WARNING_60', 'RISK_ALERT_75', 'CONTENTION_80'\)/);
    assert.match(ddl, /UNIQUE \(provider, window_key, threshold_code\)/);
    assert.match(ddl, /max_hops\s+SMALLINT NOT NULL DEFAULT 4/);
});

test('initSchema() aplica 001 y luego 002, en orden y una sentencia por archivo', async () => {
    assert.deepEqual(MIGRATION_PATHS, [INIT_SQL_PATH, ORG_V2_SQL_PATH]);
    const executed: string[] = [];
    const fakePool = { query: async (sql: string) => { executed.push(sql); return { rows: [], rowCount: 0 }; } } as unknown as Pool;
    const store = new PgRosterStore(fakePool);
    await store.initSchema();
    await store.initSchema();
    assert.equal(executed.length, 4);
    assert.match(executed[0]!, /CREATE TABLE IF NOT EXISTS public\.quota_usage_ledger/);
    assert.match(executed[1]!, /CREATE TABLE IF NOT EXISTS (public\.)?staff_profiles/);
    assert.equal(executed[2], executed[0]);
    assert.equal(executed[3], executed[1]);
});

// budget_policies + budget_alerts_sent + lectura de quota_usage_ledger por ventana (REQ-2026-014 §5.1 tabla 6 · T-06).
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { JsonObject, ProviderName, QuotaUsageEntry } from '../db/store';
import { clampLimit } from '../db/store';

export interface BudgetPolicy {
    provider: ProviderName;
    window_5h_token_limit: number;
    window_24h_token_limit: number;
    emergency_reserve_pct: number;
    warn_pct: number;
    alert_pct: number;
    contention_pct: number;
    updated_at: Date;
}

export type BudgetPolicyInput = Omit<BudgetPolicy, 'updated_at'>;

export interface WindowUsage {
    /** input + output tokens (los cached ya están incluidos en input). */
    total_tokens: number;
    by_agent: Record<string, number>;
    emergency_tokens: number;
}

export type ThresholdCode = 'WARNING_60' | 'RISK_ALERT_75' | 'CONTENTION_80';

export interface BudgetAlertRow {
    id: string;
    provider: string;
    window_key: string;
    threshold_code: ThresholdCode;
    usage_pct: number;
    details: JsonObject;
    created_at: Date;
}

export type NewBudgetAlert = Omit<BudgetAlertRow, 'id' | 'created_at'>;

export interface BudgetStore {
    getPolicy(provider: string): Promise<BudgetPolicy | null>;
    upsertPolicy(policy: BudgetPolicyInput): Promise<void>;
    /** Siembra: inserta solo si el proveedor no tiene política; true = insertada. */
    insertPolicyIfAbsent(policy: BudgetPolicyInput): Promise<boolean>;
    usage(provider: string, since: Date): Promise<WindowUsage>;
    /** Inserta la alerta si (provider, window_key, threshold_code) no existía; true = primera vez (emitir). */
    recordAlert(alert: NewBudgetAlert, now: Date): Promise<boolean>;
    listAlerts(limit: number): Promise<BudgetAlertRow[]>;
}

type LedgerRow = Pick<QuotaUsageEntry, 'agent_name' | 'provider' | 'input_tokens' | 'output_tokens' | 'is_emergency_reserve'> & { created_at?: Date };

/** In-memory; `ledger` suele ser `MemoryRosterStore.ledger` (misma fuente que ProviderRouter). */
export class MemoryBudgetStore implements BudgetStore {
    private readonly policies = new Map<string, BudgetPolicy>();
    private readonly alerts: BudgetAlertRow[] = [];

    constructor(private readonly ledger: readonly LedgerRow[] = []) {}

    async getPolicy(provider: string): Promise<BudgetPolicy | null> {
        const p = this.policies.get(provider);
        return p ? structuredClone(p) : null;
    }

    async upsertPolicy(p: BudgetPolicyInput): Promise<void> {
        this.policies.set(p.provider, { ...p, updated_at: new Date() });
    }

    async insertPolicyIfAbsent(p: BudgetPolicyInput): Promise<boolean> {
        if (this.policies.has(p.provider)) return false;
        this.policies.set(p.provider, { ...p, updated_at: new Date() });
        return true;
    }

    async usage(provider: string, since: Date): Promise<WindowUsage> {
        const out: WindowUsage = { total_tokens: 0, by_agent: {}, emergency_tokens: 0 };
        for (const e of this.ledger) {
            if (e.provider !== provider || (e.created_at && e.created_at.getTime() < since.getTime())) continue;
            const tokens = e.input_tokens + e.output_tokens;
            out.total_tokens += tokens;
            out.by_agent[e.agent_name] = (out.by_agent[e.agent_name] ?? 0) + tokens;
            if (e.is_emergency_reserve) out.emergency_tokens += tokens;
        }
        return out;
    }

    async recordAlert(a: NewBudgetAlert, now: Date): Promise<boolean> {
        if (this.alerts.some((x) => x.provider === a.provider && x.window_key === a.window_key && x.threshold_code === a.threshold_code)) return false;
        this.alerts.push({ ...structuredClone(a), id: randomUUID(), created_at: new Date(now) });
        return true;
    }

    async listAlerts(limit: number): Promise<BudgetAlertRow[]> {
        return [...this.alerts].sort((a, b) => b.created_at.getTime() - a.created_at.getTime()).slice(0, clampLimit(limit)).map((a) => structuredClone(a));
    }
}

const POLICY_COLS = 'provider, window_5h_token_limit, window_24h_token_limit, emergency_reserve_pct, warn_pct, alert_pct, contention_pct, updated_at';

function toPolicy(r: Record<string, unknown>): BudgetPolicy {
    return {
        provider: r['provider'] as ProviderName,
        window_5h_token_limit: Number(r['window_5h_token_limit']),
        window_24h_token_limit: Number(r['window_24h_token_limit']),
        emergency_reserve_pct: Number(r['emergency_reserve_pct']),
        warn_pct: Number(r['warn_pct']),
        alert_pct: Number(r['alert_pct']),
        contention_pct: Number(r['contention_pct']),
        updated_at: r['updated_at'] as Date
    };
}

export class PgBudgetStore implements BudgetStore {
    constructor(private readonly pool: Pool) {}

    async getPolicy(provider: string): Promise<BudgetPolicy | null> {
        const { rows } = await this.pool.query<Record<string, unknown>>(`SELECT ${POLICY_COLS} FROM public.budget_policies WHERE provider = $1`, [provider]);
        return rows[0] ? toPolicy(rows[0]) : null;
    }

    async upsertPolicy(p: BudgetPolicyInput): Promise<void> {
        await this.pool.query(
            `INSERT INTO public.budget_policies (provider, window_5h_token_limit, window_24h_token_limit, emergency_reserve_pct, warn_pct, alert_pct, contention_pct, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (provider) DO UPDATE SET
                window_5h_token_limit = EXCLUDED.window_5h_token_limit, window_24h_token_limit = EXCLUDED.window_24h_token_limit,
                emergency_reserve_pct = EXCLUDED.emergency_reserve_pct, warn_pct = EXCLUDED.warn_pct, alert_pct = EXCLUDED.alert_pct,
                contention_pct = EXCLUDED.contention_pct, updated_at = NOW()`,
            [p.provider, p.window_5h_token_limit, p.window_24h_token_limit, p.emergency_reserve_pct, p.warn_pct, p.alert_pct, p.contention_pct]
        );
    }

    async insertPolicyIfAbsent(p: BudgetPolicyInput): Promise<boolean> {
        const res = await this.pool.query(
            `INSERT INTO public.budget_policies (provider, window_5h_token_limit, window_24h_token_limit, emergency_reserve_pct, warn_pct, alert_pct, contention_pct, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
             ON CONFLICT (provider) DO NOTHING`,
            [p.provider, p.window_5h_token_limit, p.window_24h_token_limit, p.emergency_reserve_pct, p.warn_pct, p.alert_pct, p.contention_pct]
        );
        return (res.rowCount ?? 0) === 1;
    }

    async usage(provider: string, since: Date): Promise<WindowUsage> {
        const { rows } = await this.pool.query<{ agent_name: string; tokens: string; emergency: string }>(
            `SELECT agent_name,
                    COALESCE(SUM(input_tokens + output_tokens), 0)::bigint                                  AS tokens,
                    COALESCE(SUM(input_tokens + output_tokens) FILTER (WHERE is_emergency_reserve), 0)::bigint AS emergency
               FROM public.quota_usage_ledger
              WHERE provider = $1 AND created_at >= $2
              GROUP BY agent_name`,
            [provider, since]
        );
        const out: WindowUsage = { total_tokens: 0, by_agent: {}, emergency_tokens: 0 };
        for (const r of rows) {
            const t = Number(r.tokens);
            out.by_agent[r.agent_name] = t;
            out.total_tokens += t;
            out.emergency_tokens += Number(r.emergency);
        }
        return out;
    }

    async recordAlert(a: NewBudgetAlert, now: Date): Promise<boolean> {
        const res = await this.pool.query(
            `INSERT INTO public.budget_alerts_sent (provider, window_key, threshold_code, usage_pct, details, created_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)
             ON CONFLICT (provider, window_key, threshold_code) DO NOTHING`,
            [a.provider, a.window_key, a.threshold_code, a.usage_pct, JSON.stringify(a.details ?? {}), now]
        );
        return (res.rowCount ?? 0) === 1;
    }

    async listAlerts(limit: number): Promise<BudgetAlertRow[]> {
        const { rows } = await this.pool.query<Record<string, unknown>>(
            `SELECT id, provider, window_key, threshold_code, usage_pct, details, created_at FROM public.budget_alerts_sent
              ORDER BY created_at DESC LIMIT $1`,
            [clampLimit(limit)]
        );
        return rows.map((r) => ({ ...(r as unknown as BudgetAlertRow), usage_pct: Number(r['usage_pct']) }));
    }
}

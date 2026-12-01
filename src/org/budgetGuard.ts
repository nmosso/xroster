// BudgetGuard 56/24/20 (REQ-2026-014 RF-05/RF-06 · T-06). Por proveedor y ventana (5h y 24h):
//   7% base por funcionario (56%) + 24% fondo flexible = 80% operativo · 20% reserva intangible (solo P0 u override humano).
// Fail-closed: sin budget_policies para el proveedor, todo lo no-P0 se niega. Determinista (0 tokens).
import type { ProviderName } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import type { BudgetPolicy, BudgetStore, ThresholdCode, WindowUsage } from './budgetStore';
import type { StaffStore } from './staffStore';
import { PROVIDERS, isRoleId, type OrgDefinition, type Priority, type RoleId } from './types';

export type BudgetWindow = '5h' | '24h';
export const BUDGET_WINDOWS: readonly { window: BudgetWindow; ms: number; limit: (p: BudgetPolicy) => number }[] = [
    { window: '5h', ms: 5 * 3600_000, limit: (p) => p.window_5h_token_limit },
    { window: '24h', ms: 24 * 3600_000, limit: (p) => p.window_24h_token_limit }
];

export type BudgetSourceTier = 'base' | 'flexible' | 'emergency_reserve';
export type BudgetDenyReason = 'NO_BUDGET_POLICY' | 'UNKNOWN_AGENT' | 'AGENT_PAUSED' | 'CONTENTION_MODE_RESERVE_PROTECTED' | 'FLEXIBLE_FUND_EXHAUSTED' | 'BUDGET_EXHAUSTED';

export interface AgentWindowUsage {
    agent_id: string;
    tokens: number;
    usage_pct: number;
    base_pct: number;
    over_base_pct: number;
}

export interface WindowStatus {
    window: BudgetWindow;
    window_key: string;
    limit_tokens: number;
    used_tokens: number;
    usage_pct: number;
    emergency_tokens: number;
    agent_tokens: number;
    agent_usage_pct: number;
    agent_base_pct: number;
    flexible_pct: number;
    flexible_used_pct: number;
    contention: boolean;
    by_agent: AgentWindowUsage[];
}

export interface BudgetAlertEvent {
    provider: string;
    window: BudgetWindow;
    window_key: string;
    threshold_code: ThresholdCode;
    usage_pct: number;
    at: Date;
}

export interface BudgetDecision {
    allowed: boolean;
    source: BudgetSourceTier | null;
    isEmergencyReserve: boolean;
    reason: BudgetDenyReason | null;
    contentionMode: boolean;
    windows: WindowStatus[];
    alerts: BudgetAlertEvent[];
}

export interface BudgetCheckOptions {
    /** Comando explícito de Dirección: habilita la reserva del 20% aunque la tarea no sea P0. */
    overrideBy?: 'human';
}

export interface BudgetGuardOptions {
    org: OrgDefinition;
    store: BudgetStore;
    /** staff_profiles: cuota efectiva (ajustable desde cpanel-roster) y pausa por funcionario. Sin él rigen los ROLE.md. */
    staff?: Pick<StaffStore, 'list'>;
    clock?: () => Date;
    logger?: Logger;
    /** Umbral cruzado por primera vez en la ventana (Axelrod / Jarvis notifican según política de canales). */
    onAlert?: (event: BudgetAlertEvent) => void | Promise<void>;
}

export interface ProviderBudgetSnapshot {
    provider: ProviderName;
    policy: BudgetPolicy | null;
    fail_closed: boolean;
    contention_mode: boolean;
    windows: WindowStatus[];
}

interface EffectiveStaff {
    share: Record<RoleId, number>;
    totalPct: number;
    paused: ReadonlySet<string>;
}

const TIER_RANK: Record<BudgetSourceTier, number> = { base: 0, flexible: 1, emergency_reserve: 2 };
const pct = (part: number, total: number): number => (total > 0 ? Math.round((part / total) * 10_000) / 100 : 100);
const round2 = (n: number): number => Math.round(n * 100) / 100;

export class BudgetGuard {
    private readonly clock: () => Date;
    private readonly logger: Logger;

    constructor(private readonly opts: BudgetGuardOptions) {
        this.clock = opts.clock ?? (() => new Date());
        this.logger = opts.logger ?? silentLogger;
    }

    /** RF-05: se consulta antes de cada invocación LLM. */
    async check(agentId: string, provider: ProviderName, priority: Priority, opts: BudgetCheckOptions = {}): Promise<BudgetDecision> {
        const emergency = priority === 'P0' || opts.overrideBy === 'human';
        if (!isRoleId(agentId)) return decision(false, null, 'UNKNOWN_AGENT', [], []);
        const staff = await this.effectiveStaff();
        if (staff.paused.has(agentId) && opts.overrideBy !== 'human') return decision(false, null, 'AGENT_PAUSED', [], []);
        const policy = await this.opts.store.getPolicy(provider);
        if (!policy) {
            // L3 fail-closed: sin política no hay consumo ilimitado; solo emergencias.
            return emergency ? decision(true, 'emergency_reserve', null, [], []) : decision(false, null, 'NO_BUDGET_POLICY', [], []);
        }
        const now = this.clock();
        const windows = await this.evaluate(provider, policy, now, agentId, staff);
        const alerts = await this.emitAlerts(provider, policy, windows, now);

        let tier: BudgetSourceTier = 'base';
        for (const w of windows) {
            const r = decideWindow(w, emergency);
            if ('deny' in r) return decision(false, null, r.deny, windows, alerts);
            if (TIER_RANK[r.tier] > TIER_RANK[tier]) tier = r.tier;
        }
        return decision(true, tier, null, windows, alerts);
    }

    /** Evaluación periódica (rutina hourly-budget-audit): emite umbrales sin decidir una invocación. */
    async audit(provider: ProviderName): Promise<{ windows: WindowStatus[]; alerts: BudgetAlertEvent[] }> {
        const policy = await this.opts.store.getPolicy(provider);
        if (!policy) return { windows: [], alerts: [] };
        const now = this.clock();
        const windows = await this.evaluate(provider, policy, now, null, await this.effectiveStaff());
        return { windows, alerts: await this.emitAlerts(provider, policy, windows, now) };
    }

    /** Estado en vivo para /api/v2/budget (solo lectura: no emite alertas). */
    async snapshot(): Promise<{
        generated_at: Date;
        scheme: { base_total_pct: number; flexible_pct: number; operational_cap_pct: number; emergency_reserve_pct: number; agent_base_pct: number };
        providers: ProviderBudgetSnapshot[];
    }> {
        const now = this.clock();
        const b = this.opts.org.budget;
        const staff = await this.effectiveStaff();
        const providers: ProviderBudgetSnapshot[] = [];
        for (const provider of PROVIDERS) {
            const policy = await this.opts.store.getPolicy(provider);
            const windows = policy ? await this.evaluate(provider, policy, now, null, staff) : [];
            providers.push({ provider, policy, fail_closed: policy === null, contention_mode: windows.some((w) => w.contention), windows });
        }
        return {
            generated_at: now,
            scheme: {
                base_total_pct: staff.totalPct, flexible_pct: round2(Math.max(0, b.operationalCapPct - staff.totalPct)), operational_cap_pct: b.operationalCapPct,
                emergency_reserve_pct: b.emergencyReservePct, agent_base_pct: b.defaultSharePct
            },
            providers
        };
    }

    /** Cuotas vigentes: staff_profiles manda sobre ROLE.md (si aún no se sincronizó, rige ROLE.md). */
    private async effectiveStaff(): Promise<EffectiveStaff> {
        const org = this.opts.org;
        const rows = new Map((this.opts.staff ? await this.opts.staff.list() : []).map((p) => [p.agent_id, p]));
        const share = Object.fromEntries(org.roleIds.map((id) => [id, rows.get(id)?.budget_share_pct ?? org.roles[id].budgetSharePct])) as Record<RoleId, number>;
        return {
            share,
            totalPct: round2(org.roleIds.reduce((acc, id) => acc + share[id], 0)),
            paused: new Set(org.roleIds.filter((id) => rows.get(id)?.status === 'paused'))
        };
    }

    private async evaluate(provider: string, policy: BudgetPolicy, now: Date, agentId: string | null, staff: EffectiveStaff): Promise<WindowStatus[]> {
        const org = this.opts.org;
        const flexiblePct = round2(Math.max(0, policy.contention_pct - staff.totalPct));
        const out: WindowStatus[] = [];
        for (const w of BUDGET_WINDOWS) {
            const limit = w.limit(policy);
            const usage: WindowUsage = await this.opts.store.usage(provider, new Date(now.getTime() - w.ms));
            const byAgent: AgentWindowUsage[] = org.roleIds.map((id) => {
                const tokens = usage.by_agent[id] ?? 0;
                const usagePct = pct(tokens, limit);
                const base = staff.share[id];
                return { agent_id: id, tokens, usage_pct: tokens === 0 ? 0 : usagePct, base_pct: base, over_base_pct: round2(Math.max(0, (tokens === 0 ? 0 : usagePct) - base)) };
            });
            // Consumo de nombres fuera del organigrama: no tiene base asignada, todo cuenta contra el fondo flexible.
            const foreign = Object.entries(usage.by_agent).filter(([name]) => !isRoleId(name)).reduce((acc, [, t]) => acc + t, 0);
            const flexibleUsed = round2(byAgent.reduce((acc, a) => acc + a.over_base_pct, 0) + (foreign > 0 ? pct(foreign, limit) : 0));
            const usagePct = usage.total_tokens === 0 ? 0 : pct(usage.total_tokens, limit);
            const mine = agentId ? byAgent.find((a) => a.agent_id === agentId) : undefined;
            out.push({
                window: w.window,
                window_key: `${w.window}:${new Date(Math.floor(now.getTime() / w.ms) * w.ms).toISOString()}`,
                limit_tokens: limit,
                used_tokens: usage.total_tokens,
                usage_pct: usagePct,
                emergency_tokens: usage.emergency_tokens,
                agent_tokens: mine?.tokens ?? 0,
                agent_usage_pct: mine?.usage_pct ?? 0,
                agent_base_pct: mine?.base_pct ?? 0,
                flexible_pct: flexiblePct,
                flexible_used_pct: flexibleUsed,
                contention: usagePct >= policy.contention_pct,
                by_agent: byAgent
            });
        }
        return out;
    }

    /** RF-06: exactamente un evento por (proveedor, ventana, umbral), deduplicado en budget_alerts_sent. */
    private async emitAlerts(provider: string, policy: BudgetPolicy, windows: WindowStatus[], now: Date): Promise<BudgetAlertEvent[]> {
        const thresholds: [ThresholdCode, number][] = [['WARNING_60', policy.warn_pct], ['RISK_ALERT_75', policy.alert_pct], ['CONTENTION_80', policy.contention_pct]];
        const emitted: BudgetAlertEvent[] = [];
        for (const w of windows) {
            for (const [code, threshold] of thresholds) {
                if (w.usage_pct < threshold) continue;
                let first: boolean;
                try {
                    first = await this.opts.store.recordAlert({
                        provider, window_key: w.window_key, threshold_code: code, usage_pct: w.usage_pct,
                        details: { window: w.window, used_tokens: w.used_tokens, limit_tokens: w.limit_tokens }
                    }, now);
                } catch (err) {
                    this.logger.error('budget-guard: no se pudo registrar la alerta', { provider, code, error: errorMessage(err) });
                    continue;
                }
                if (!first) continue;
                const event: BudgetAlertEvent = { provider, window: w.window, window_key: w.window_key, threshold_code: code, usage_pct: w.usage_pct, at: now };
                emitted.push(event);
                this.logger.warn('budget-guard: umbral cruzado', { ...event, at: now.toISOString() });
                try {
                    await this.opts.onAlert?.(event);
                } catch (err) {
                    this.logger.error('budget-guard: fallo al notificar la alerta', { provider, code, error: errorMessage(err) });
                }
            }
        }
        return emitted;
    }
}

function decideWindow(w: WindowStatus, emergency: boolean): { tier: BudgetSourceTier } | { deny: BudgetDenyReason } {
    if (w.usage_pct >= 100) return { deny: 'BUDGET_EXHAUSTED' };
    if (w.contention) return emergency ? { tier: 'emergency_reserve' } : { deny: 'CONTENTION_MODE_RESERVE_PROTECTED' };
    if (w.agent_usage_pct < w.agent_base_pct) return { tier: 'base' };
    if (w.flexible_used_pct < w.flexible_pct) return { tier: 'flexible' };
    return emergency ? { tier: 'emergency_reserve' } : { deny: 'FLEXIBLE_FUND_EXHAUSTED' };
}

function decision(allowed: boolean, source: BudgetSourceTier | null, reason: BudgetDenyReason | null, windows: WindowStatus[], alerts: BudgetAlertEvent[]): BudgetDecision {
    return {
        allowed, source: allowed ? source : null, isEmergencyReserve: allowed && source === 'emergency_reserve', reason,
        contentionMode: windows.some((w) => w.contention), windows, alerts
    };
}

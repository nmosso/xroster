// Axelrod — N2 Contralor / Contador de Recursos IA (REQ-2026-015 T-03 · RF-02). 100% determinista (0 tokens).
//   Canales: WARNING_60 solo xrosterdb/cpanel · RISK_ALERT_75 y CONTENTION_80 → War Room (deduplicadas por BudgetGuard).
//   Rutinas: hourly-budget-audit (umbrales + proyección) y daily-quota-report (corte diario que consume el digest de Jarvis).
import type { ProviderName, RosterStore } from '../db/store';
import { FLAG_PAUSED } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { SIGNATURES } from '../core/jarvis';
import { neutralize } from '../core/text';
import type { BudgetAlertEvent, ProviderBudgetSnapshot, WindowStatus } from '../org/budgetGuard';
import type { OrgCore } from '../org/core';
import type { RoutineScheduler } from '../org/routineScheduler';
import { PROVIDERS, type JsonObject } from '../org/types';

export const QUOTA_REPORT_FLAG = 'axelrod_daily_quota_report';
export const PROVIDER_LABEL: Record<ProviderName, string> = { gemini: 'Gemini', claude: 'Claude' };

const HOUR_MS = 3600_000;
/** Un corte más viejo que esto no representa el estado del digest: se recalcula. */
const REPORT_FRESH_MS = 2 * HOUR_MS;
/** Proyección de llegada al 80% que se considera anomalía aunque no haya cruce de umbral. */
const ANOMALY_HOURS_LEFT = 2;
/** Fracción del fondo flexible consumida que se considera anomalía. */
const ANOMALY_FLEXIBLE_RATIO = 0.75;
const TOP_CONSUMERS = 3;
/** Consumo global por debajo del cual hay margen ocioso seguro. */
export const HEADROOM_MAX_PCT = 40;

export interface QuotaReportProvider {
    provider: ProviderName;
    fail_closed: boolean;
    limit_tokens: number | null;
    used_tokens: number;
    usage_pct: number | null;
    contention: boolean;
    flexible_used_pct: number;
    flexible_pct: number;
    reserve_used_pct: number;
    /** Solo funcionarios con consumo, de mayor a menor. */
    by_agent: { agent_id: string; tokens: number; usage_pct: number; base_pct: number }[];
}

/** Corte de consumo de 24 h por funcionario (persistido en system_flags). */
export interface QuotaReport {
    generated_at: string;
    providers: QuotaReportProvider[];
    top_consumer: { agent_id: string; provider: ProviderName; usage_pct: number; base_pct: number } | null;
}

export interface Projection {
    burn_tokens_per_hour: number;
    /** Horas estimadas hasta el umbral de contención; null = sin consumo en la última hora. */
    hours_to_contention: number | null;
}

export interface AxelrodOptions {
    core: Pick<OrgCore, 'budget' | 'stores' | 'registry'>;
    store: Pick<RosterStore, 'getFlag' | 'setFlag'>;
    /** Envío al War Room (Messenger con guardrail de destino). */
    notify: (text: string) => Promise<void>;
    /** Margen ocioso seguro en Claude (REQ-2026-016): dispara headroom-architecture-review de Shikamaru. */
    onHeadroom?: () => Promise<unknown>;
    clock?: () => Date;
    logger?: Logger;
}

const int = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 });
const dec = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 1 });
/** Porcentaje legible (1 decimal, coma local). */
export const fmtPct = (n: number): string => `${dec.format(n)}%`;
const round2 = (n: number): number => Math.round(n * 100) / 100;

export class Axelrod {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    /** Alertas ya registradas en budget_alerts_sent pendientes de entrega al War Room. */
    private readonly outbox: BudgetAlertEvent[] = [];
    private flushing: Promise<string | null> = Promise.resolve(null);

    constructor(private readonly o: AxelrodOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        scheduler.register('axelrod', 'hourly-budget-audit', {
            deterministic: true,
            precheck: () => this.auditPrecheck(),
            run: () => this.runAudit()
        });
        scheduler.register('axelrod', 'daily-quota-report', {
            deterministic: true,
            precheck: async () => {
                const since = new Date(this.clock().getTime() - 24 * HOUR_MS);
                const usage = await Promise.all(PROVIDERS.map((p) => this.o.core.stores.budget.usage(p, since)));
                return usage.some((u) => u.total_tokens > 0) ? { hasWork: true } : { hasWork: false, reason: 'sin consumo registrado en las últimas 24 h' };
            },
            run: async () => {
                const report = await this.buildReport();
                await this.o.store.setFlag(QUOTA_REPORT_FLAG, JSON.stringify(report));
                return { llmInvoked: false, tokensUsed: 0, summary: formatReport(report) };
            }
        });
    }

    /** Handler de BudgetGuard.onAlert (cada umbral llega una sola vez por ventana). Nunca rechaza: lo no entregado se reintenta. */
    async onBudgetAlert(event: BudgetAlertEvent): Promise<void> {
        if (event.threshold_code === 'WARNING_60') return; // ya quedó en budget_alerts_sent: 0 ruido en WhatsApp
        this.outbox.push(event);
        await this.flush();
    }

    /** Corte fresco (daily-quota-report) o, si falta o es viejo, cálculo en vivo. */
    async currentReport(): Promise<QuotaReport> {
        const raw = await this.o.store.getFlag(QUOTA_REPORT_FLAG);
        if (raw) {
            try {
                const r = JSON.parse(raw) as QuotaReport;
                const age = this.clock().getTime() - Date.parse(r.generated_at);
                if (age >= 0 && age < REPORT_FRESH_MS && Array.isArray(r.providers)) return r;
            } catch {
                this.logger.warn('axelrod: corte diario ilegible, se recalcula');
            }
        }
        return this.buildReport();
    }

    async buildReport(): Promise<QuotaReport> {
        const now = this.clock();
        const snapshot = await this.o.core.budget.snapshot();
        const providers: QuotaReportProvider[] = [];
        for (const p of snapshot.providers) {
            const w = p.windows.find((x) => x.window === '24h');
            if (!w) {
                const usage = await this.o.core.stores.budget.usage(p.provider, new Date(now.getTime() - 24 * HOUR_MS));
                providers.push({
                    provider: p.provider, fail_closed: true, limit_tokens: null, used_tokens: usage.total_tokens, usage_pct: null, contention: false,
                    flexible_used_pct: 0, flexible_pct: 0, reserve_used_pct: 0, by_agent: []
                });
                continue;
            }
            providers.push({
                provider: p.provider, fail_closed: false, limit_tokens: w.limit_tokens, used_tokens: w.used_tokens, usage_pct: w.usage_pct,
                contention: p.contention_mode, flexible_used_pct: w.flexible_used_pct, flexible_pct: w.flexible_pct,
                reserve_used_pct: w.limit_tokens > 0 ? round2((w.emergency_tokens / w.limit_tokens) * 100) : 0,
                by_agent: topAgents(w).map((a) => ({ agent_id: a.agent_id, tokens: a.tokens, usage_pct: a.usage_pct, base_pct: a.base_pct }))
            });
        }
        const top = providers.flatMap((p) => p.by_agent.map((a) => ({ agent_id: a.agent_id, provider: p.provider, usage_pct: a.usage_pct, base_pct: a.base_pct })))
            .sort((a, b) => b.usage_pct - a.usage_pct)[0] ?? null;
        return { generated_at: now.toISOString(), providers, top_consumer: top };
    }

    // ---------------- hourly-budget-audit ----------------

    private async auditPrecheck(): Promise<{ hasWork: boolean; reason?: string; context?: JsonObject }> {
        const findings: string[] = [];
        for (const p of (await this.o.core.budget.snapshot()).providers) {
            if (!p.policy) continue;
            for (const w of p.windows) {
                const label = `${PROVIDER_LABEL[p.provider]} ${w.window}`;
                if (w.usage_pct >= p.policy.warn_pct) findings.push(`${label}: umbral ${fmtPct(w.usage_pct)}`);
                if (w.flexible_pct > 0 && w.flexible_used_pct >= w.flexible_pct * ANOMALY_FLEXIBLE_RATIO) findings.push(`${label}: fondo flexible ${fmtPct(w.flexible_used_pct)}/${fmtPct(w.flexible_pct)}`);
                const proj = await this.project(p.provider, w, p.policy.contention_pct);
                if (proj.hours_to_contention !== null && proj.hours_to_contention < ANOMALY_HOURS_LEFT) findings.push(`${label}: proyección ${dec.format(proj.hours_to_contention)} h`);
            }
        }
        await this.announceHeadroom();
        if (this.outbox.length > 0) findings.push(`${this.outbox.length} alerta(s) sin entregar`);
        return findings.length > 0 ? { hasWork: true, context: { findings } } : { hasWork: false, reason: 'consumo nominal: sin umbrales ni anomalías' };
    }

    /** Margen ocioso en Claude → habilita tareas P2/P3 de Shikamaru. Un fallo ajeno no afecta la auditoría de presupuesto. */
    private async announceHeadroom(): Promise<void> {
        if (!this.o.onHeadroom) return;
        try {
            const claude = (await this.o.core.budget.snapshot()).providers.find((p) => p.provider === 'claude');
            if (claude && hasHeadroom(claude)) await this.o.onHeadroom();
        } catch (err) {
            this.logger.warn('axelrod: aviso de margen ocioso fallido', { error: errorMessage(err) });
        }
    }

    private async runAudit(): Promise<{ llmInvoked: false; tokensUsed: 0; summary: string }> {
        const emitted: string[] = [];
        for (const provider of PROVIDERS) {
            const { alerts } = await this.o.core.budget.audit(provider);
            emitted.push(...alerts.map((a) => `${a.threshold_code} (${PROVIDER_LABEL[provider]} ${a.window})`));
        }
        const error = await this.flush();
        if (error) throw new Error(`alerta de presupuesto sin entregar (se reintenta): ${error}`);

        const lines: string[] = [];
        for (const p of (await this.o.core.budget.snapshot()).providers) lines.push(...(await this.auditLines(p)));
        if (emitted.length > 0) lines.push(`Umbrales emitidos: ${emitted.join(', ')}`);
        if (this.outbox.length > 0) lines.push(`Alertas en cola por PAUSAR: ${this.outbox.length}`);
        return { llmInvoked: false, tokensUsed: 0, summary: lines.join('\n') };
    }

    private async auditLines(p: ProviderBudgetSnapshot): Promise<string[]> {
        if (!p.policy) return [`${PROVIDER_LABEL[p.provider]}: sin política (fail-closed)`];
        const out: string[] = [];
        for (const w of p.windows) {
            const proj = await this.project(p.provider, w, p.policy.contention_pct);
            out.push(`${PROVIDER_LABEL[p.provider]} ${w.window} ${fmtPct(w.usage_pct)}${w.contention ? ' [Modo Contención]' : ''} · ${projectionText(proj, p.policy.contention_pct)}`);
        }
        return out;
    }

    private async project(provider: ProviderName, w: WindowStatus, contentionPct: number): Promise<Projection> {
        const burn = (await this.o.core.stores.budget.usage(provider, new Date(this.clock().getTime() - HOUR_MS))).total_tokens;
        const left = Math.max(0, (w.limit_tokens * contentionPct) / 100 - w.used_tokens);
        return { burn_tokens_per_hour: burn, hours_to_contention: burn > 0 ? left / burn : null };
    }

    // ---------------- Entrega al War Room ----------------

    /** Entregas serializadas; devuelve el error de la última o null. */
    private flush(): Promise<string | null> {
        this.flushing = this.flushing.then(() => this.deliver());
        return this.flushing;
    }

    private async deliver(): Promise<string | null> {
        try {
            while (this.outbox.length > 0) {
                if ((await this.o.store.getFlag(FLAG_PAUSED)) === 'true') return null; // kill-switch: queda en cola
                this.o.core.registry.authorize('axelrod', 'whatsapp.send_budget_alert_75');
                await this.o.notify(await this.alertMessage(this.outbox[0]!));
                this.outbox.shift();
            }
            return null;
        } catch (err) {
            this.logger.error('axelrod: no se pudo entregar la alerta de presupuesto', { error: errorMessage(err), pending: this.outbox.length });
            return errorMessage(err);
        }
    }

    private async alertMessage(e: BudgetAlertEvent): Promise<string> {
        const p = (await this.o.core.budget.snapshot()).providers.find((x) => x.provider === e.provider);
        const w = p?.windows.find((x) => x.window === e.window);
        const contention = e.threshold_code === 'CONTENTION_80';
        const label = p ? PROVIDER_LABEL[p.provider] : e.provider;
        const lines = [
            `${SIGNATURES.jarvis} → Dirección`,
            contention ? '🛑 *Axelrod* · Modo Contención activado' : '⚠️ *Axelrod* · Riesgo de agotamiento presupuestario',
            `• ${label} · ventana ${e.window} · usado ${fmtPct(e.usage_pct)}${w ? ` de ${int.format(w.limit_tokens)} tok` : ''}`
        ];
        if (p?.policy && w) {
            lines.push(`• ${projectionText(await this.project(p.provider, w, p.policy.contention_pct), p.policy.contention_pct)}`);
            const top = topAgents(w).slice(0, TOP_CONSUMERS).map((a) => `${a.agent_id} ${fmtPct(a.usage_pct)}`);
            lines.push(`• Top consumidores: ${top.length > 0 ? top.join(' · ') : 'sin datos'}`);
            if (contention) lines.push(`• Reserva ${fmtPct(p.policy.emergency_reserve_pct)} protegida: solo P0 o comando explícito de Dirección.`);
        }
        return neutralize(lines.join('\n'));
    }
}

/** Todas las ventanas por debajo del 40% y sin contención; sin política no hay margen (fail-closed). */
export function hasHeadroom(p: ProviderBudgetSnapshot): boolean {
    return !p.fail_closed && !p.contention_mode && p.windows.length > 0 && p.windows.every((w) => w.usage_pct < HEADROOM_MAX_PCT);
}

export function topAgents(w: WindowStatus): WindowStatus['by_agent'] {
    return w.by_agent.filter((a) => a.tokens > 0).sort((a, b) => b.tokens - a.tokens);
}

function projectionText(p: Projection, contentionPct: number): string {
    if (p.hours_to_contention === null) return 'burn-rate: sin consumo en la última hora';
    const eta = p.hours_to_contention === 0 ? `${fmtPct(contentionPct)} alcanzado` : `proyección al ${fmtPct(contentionPct)}: ~${dec.format(p.hours_to_contention)} h`;
    return `burn-rate ${int.format(p.burn_tokens_per_hour)} tok/h · ${eta}`;
}

export function formatReport(r: QuotaReport): string {
    return r.providers.map((p) => {
        const label = PROVIDER_LABEL[p.provider];
        if (p.fail_closed) return `${label} 24h: sin política (fail-closed) · ${int.format(p.used_tokens)} tok`;
        const agents = p.by_agent.map((a) => `${a.agent_id} ${fmtPct(a.usage_pct)} (base ${fmtPct(a.base_pct)})`).join(', ') || 'sin consumo';
        const reserve = p.reserve_used_pct > 0 ? `usada ${fmtPct(p.reserve_used_pct)}` : 'intacta';
        return `${label} 24h: ${fmtPct(p.usage_pct ?? 0)} · ${agents} · flexible ${fmtPct(p.flexible_used_pct)}/${fmtPct(p.flexible_pct)} · reserva ${reserve}${p.contention ? ' · Modo Contención' : ''}`;
    }).join('\n');
}

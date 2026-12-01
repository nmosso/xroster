// Rutinas de Jarvis N1 (REQ-2026-015 T-04 · RF-03): digest ejecutivo diario (≤15 líneas) y pending-approvals-check.
// 100% deterministas (0 tokens). El kill-switch PAUSAR las suspende; los fallos de envío quedan en routine_runs como error.
import type { RosterStore } from '../db/store';
import { FLAG_PAUSED } from '../db/store';
import { COMPONENT_LABEL, type Component } from '../core/health';
import { SIGNATURES } from '../core/jarvis';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize } from '../core/text';
import type { OrgCore } from '../org/core';
import type { RiskApproval } from '../org/riskApprovalStore';
import type { RoutineScheduler } from '../org/routineScheduler';
import type { WorkOrderSummary } from '../org/workOrderStore';
import { ATLAS_AUDIT_FLAG, type AtlasAudit } from './atlas';
import { PROVIDER_LABEL, fmtPct, type Axelrod } from './axelrod';
import { CERVERUS_AUDIT_FLAG, type CerverusAudit } from './cerverus';
import { DAY_MS, MIN_MS, oneLine, plural, readJsonFlag } from './routineSupport';
import { SKIPPER_RELEASE_FLAG, type SkipperRelease } from './skipper';

export const DIGEST_MAX_LINES = 15;

/** Mayor que la ventana de recuperación del scheduler (10 min): evita repetir el digest tras un reinicio. */
const DIGEST_REPEAT_GUARD_MS = 20 * MIN_MS;
const P0_UNCLAIMED_MS = 10 * MIN_MS;
const APPROVAL_EXPIRING_MS = 5 * MIN_MS;
const LIST_MAX = 200;
const PREVIEW = 3;

export interface JarvisRoutinesOptions {
    core: Pick<OrgCore, 'budget' | 'stores' | 'registry' | 'workOrders'>;
    store: Pick<RosterStore, 'getFlag' | 'listAlertStates'>;
    axelrod: Pick<Axelrod, 'currentReport'>;
    /** Envío al War Room (Messenger con guardrail de destino). */
    notify: (text: string) => Promise<void>;
    clock?: () => Date;
    logger?: Logger;
    /** Zona horaria del encabezado. Default −180 (Argentina). */
    utcOffsetMinutes?: number;
}

export class JarvisRoutines {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    /** Códigos (RK-/WO-) ya presentados a Dirección en este proceso. */
    private readonly presented = new Set<string>();

    constructor(private readonly o: JarvisRoutinesOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        scheduler.register('jarvis', 'daily-executive-digest', {
            deterministic: true,
            precheck: async () => {
                if (await this.paused()) return { hasWork: false, reason: 'agentes en pausa (PAUSAR)' };
                const runs = await this.o.core.stores.routineRuns.list({ agentId: 'jarvis', routineId: 'daily-executive-digest', limit: 5 });
                const recent = runs.some((r) => r.status === 'ok' && this.clock().getTime() - r.started_at.getTime() < DIGEST_REPEAT_GUARD_MS);
                return recent ? { hasWork: false, reason: 'digest ya entregado' } : { hasWork: true };
            },
            run: async () => {
                const text = await this.digest();
                await this.send(text);
                return { llmInvoked: false, tokensUsed: 0, summary: text };
            }
        });
        scheduler.register('jarvis', 'pending-approvals-check', {
            deterministic: true,
            precheck: async () => {
                if (await this.paused()) return { hasWork: false, reason: 'agentes en pausa (PAUSAR)' };
                const { approvals, orders } = await this.pending();
                return approvals.length + orders.length > 0
                    ? { hasWork: true, context: { approvals: approvals.map((a) => a.code), work_orders: orders.map((w) => w.code) } }
                    : { hasWork: false, reason: 'sin aprobaciones por vencer ni P0 sin reclamar' };
            },
            run: async () => {
                const { approvals, orders } = await this.pending();
                await this.send(this.pendingMessage(approvals, orders));
                const codes = [...approvals.map((a) => a.code), ...orders.map((w) => w.code)];
                for (const c of codes) this.presented.add(c); // solo tras la entrega: un fallo de envío se reintenta
                return { llmInvoked: false, tokensUsed: 0, summary: `presentado a Dirección: ${codes.join(', ')}` };
            }
        });
    }

    // ---------------- daily-executive-digest ----------------

    async digest(): Promise<string> {
        const now = this.clock();
        const local = this.local(now);
        const sections = await Promise.all([
            this.section('📡 QoS', () => this.qosLines()),
            this.section('🧰 Work orders', () => this.workOrderLines(now)),
            this.section('💰 Presupuesto', () => this.budgetLines()),
            this.section('👤 Consumo 24h', () => this.consumptionLines()),
            this.section('🔐 Risk Gate', () => this.riskLines(now)),
            this.section('🗂️ Atlas', () => this.atlasLines(now)),
            this.section('🐺 Cerverus', () => this.cerverusLines(now)),
            this.section('🚀 Skipper', () => this.skipperLines(now))
        ]);
        const lines = [`${SIGNATURES.jarvis} — Resumen ejecutivo ${local.slice(8, 10)}/${local.slice(5, 7)} ${local.slice(11, 16)}`, ...sections.flat()];
        return neutralize(lines.slice(0, DIGEST_MAX_LINES).map((l) => oneLine(l, 300)).join('\n'));
    }

    private local(d: Date): string {
        return new Date(d.getTime() + (this.o.utcOffsetMinutes ?? -180) * MIN_MS).toISOString();
    }

    /** Corte de otro funcionario en system_flags; null si falta, es ilegible o ya no representa el último día. */
    private async freshCut<T extends { generated_at: string }>(flag: string, now: Date): Promise<{ cut: T; at: string } | null> {
        const cut = await readJsonFlag<T>(this.o.store, flag);
        const at = Date.parse(cut?.generated_at ?? '');
        if (!cut || Number.isNaN(at) || now.getTime() - at > DAY_MS) return null;
        return { cut, at: this.local(new Date(at)).slice(11, 16) };
    }

    private async atlasLines(now: Date): Promise<string[]> {
        const f = await this.freshCut<AtlasAudit>(ATLAS_AUDIT_FLAG, now);
        if (!f) return ['🗂️ Atlas: sin corte reciente'];
        const { cut: c } = f;
        const codes = c.blocked_codes.slice(0, PREVIEW).join(', ');
        const tickets = c.tickets ? ` · tickets ${c.tickets.open} (${plural(c.tickets.critical, 'crítico', 'críticos')})` : '';
        return [`🗂️ Atlas (${f.at}): activas ${c.active} · bloqueadas ${c.blocked}${codes ? ` (${codes})` : ''} · estancadas ${c.stale} · SLA vencido ${c.sla_overdue}${tickets}`];
    }

    private async cerverusLines(now: Date): Promise<string[]> {
        const f = await this.freshCut<CerverusAudit>(CERVERUS_AUDIT_FLAG, now);
        if (!f) return ['🐺 Cerverus: sin corte reciente'];
        const { cut: c } = f;
        const parts: string[] = [];
        if (c.findings.length > 0) parts.push(`⚠️ ${plural(c.findings.length, 'hallazgo', 'hallazgos')} (${c.findings.map((x) => x.probe).join(', ')})`);
        if (c.errors.length > 0) parts.push(`${plural(c.errors.length, 'control', 'controles')} sin evaluar`);
        if (parts.length === 0) parts.push('✅ superficie en norma');
        return [`🐺 Cerverus (${f.at}): ${parts.join(' · ')} · L2 24h: ${c.l2_events_24h}`];
    }

    /** Solo si hubo un release en las últimas 24 h. */
    private async skipperLines(now: Date): Promise<string[]> {
        const f = await this.freshCut<SkipperRelease>(SKIPPER_RELEASE_FLAG, now);
        if (!f) return [];
        const { cut: c } = f;
        return [`🚀 Skipper (${f.at}): ${c.kind} [${c.template_id}] ${oneLine(String(c.template_name), 60)} ✅ ${c.work_order}${c.smoke ? ` · smoke ${c.smoke}` : ''}${c.dryRun ? ' · dry-run' : ''}`];
    }

    /** L3: una fuente caída degrada su sección, no cancela el resumen. */
    private async section(label: string, fn: () => Promise<string[]>): Promise<string[]> {
        try {
            return await fn();
        } catch (err) {
            this.logger.warn('jarvis: sección del digest no disponible', { section: label, error: errorMessage(err) });
            return [`${label}: no disponible`];
        }
    }

    private async qosLines(): Promise<string[]> {
        const active = await this.o.store.listAlertStates({ nonOkOnly: true });
        if (active.length === 0) return ['📡 QoS: ✅ sin incidencias activas'];
        const down = active.filter((r) => r.state === 'down');
        const degraded = active.filter((r) => r.state === 'degraded');
        const names = [...down, ...degraded].slice(0, PREVIEW).map((r) =>
            oneLine(`${r.tenant_position}${r.tenant_name ? ` ${r.tenant_name}` : ''} · ${COMPONENT_LABEL[r.component as Component] ?? r.component}`, 60));
        const more = active.length > PREVIEW ? ` +${active.length - PREVIEW}` : '';
        return [`📡 QoS: 🔴 ${plural(down.length, 'caído', 'caídos')} · 🟠 ${plural(degraded.length, 'degradado', 'degradados')}`, `   ${names.join(' | ')}${more}`];
    }

    private async workOrderLines(now: Date): Promise<string[]> {
        const s = this.o.core.stores.workOrders;
        const [open, progress, awaiting, blocked, closed] = await Promise.all([
            s.count({ statuses: ['open'] }), s.count({ statuses: ['in_progress'] }), s.count({ statuses: ['awaiting_risk_approval'] }),
            s.count({ statuses: ['blocked'] }), s.count({ closedSince: new Date(now.getTime() - DAY_MS) })
        ]);
        return [`🧰 Work orders: abiertas ${open} · en progreso ${progress} · esperando aprobación ${awaiting} · bloqueadas ${blocked} · cerradas 24h ${closed}`];
    }

    private async budgetLines(): Promise<string[]> {
        return (await this.o.core.budget.snapshot()).providers.map((p) => {
            if (p.fail_closed) return `💰 ${PROVIDER_LABEL[p.provider]}: sin política (fail-closed, solo P0)`;
            const windows = p.windows.map((w) => `${w.window} ${fmtPct(w.usage_pct)}`).join(' · ');
            return `💰 ${PROVIDER_LABEL[p.provider]}: ${windows} · ${p.contention_mode ? '🛑 Modo Contención' : 'operación normal'}`;
        });
    }

    private async consumptionLines(): Promise<string[]> {
        const r = await this.o.axelrod.currentReport();
        const top = r.top_consumer;
        const reserve = r.providers.filter((p) => p.reserve_used_pct > 0).map((p) => `${PROVIDER_LABEL[p.provider]} ${fmtPct(p.reserve_used_pct)}`);
        const flexible = r.providers.filter((p) => !p.fail_closed).map((p) => `${PROVIDER_LABEL[p.provider]} ${fmtPct(p.flexible_used_pct)}/${fmtPct(p.flexible_pct)}`);
        return [
            top ? `👤 Top consumidor 24h: ${top.agent_id} ${fmtPct(top.usage_pct)} de ${PROVIDER_LABEL[top.provider]} (base ${fmtPct(top.base_pct)})` : '👤 Top consumidor 24h: sin consumo',
            `🛟 Flexible ${flexible.join(' · ') || 'sin política'} · reserva ${reserve.length > 0 ? `usada: ${reserve.join(' · ')}` : 'intacta'}`
        ];
    }

    private async riskLines(now: Date): Promise<string[]> {
        const live = await this.livePending(now);
        if (live.length === 0) return ['🔐 Risk Gate: sin pendientes'];
        const codes = live.slice(0, PREVIEW).map((a) => `${a.code} (${a.risk_level})`).join(', ');
        return [`🔐 Risk Gate: ${plural(live.length, 'pendiente', 'pendientes')} — ${codes}${live.length > PREVIEW ? ` +${live.length - PREVIEW}` : ''}`];
    }

    // ---------------- pending-approvals-check ----------------

    private async livePending(now: Date): Promise<RiskApproval[]> {
        const rows = await this.o.core.stores.riskApprovals.list({ status: 'pending', limit: LIST_MAX });
        return rows.filter((a) => a.expires_at.getTime() >= now.getTime());
    }

    private async pending(): Promise<{ approvals: RiskApproval[]; orders: WorkOrderSummary[] }> {
        const now = this.clock();
        const approvals = (await this.livePending(now))
            .filter((a) => a.expires_at.getTime() - now.getTime() <= APPROVAL_EXPIRING_MS && !this.presented.has(a.code));
        const orders = (await this.o.core.workOrders.list({ status: 'open', priority: 'P0', limit: LIST_MAX }))
            .filter((w) => now.getTime() - w.created_at.getTime() > P0_UNCLAIMED_MS && !this.presented.has(w.code));
        return { approvals, orders };
    }

    private pendingMessage(approvals: RiskApproval[], orders: WorkOrderSummary[]): string {
        const now = this.clock().getTime();
        const lines = [`${SIGNATURES.jarvis} — Atención requerida`];
        for (const a of approvals) {
            const left = Math.max(0, Math.ceil((a.expires_at.getTime() - now) / MIN_MS));
            const review = a.security_review ? ` · Cerverus: ${a.security_review.verdict}` : a.risk_level === 'HIGH' ? ' · falta dictamen de Cerverus' : '';
            lines.push(`🔐 ${a.code} · ${a.risk_level} · ${a.agent_id} → ${a.tool_id} · vence en ${left} min${review}`, `   ${oneLine(a.summary)}`);
        }
        for (const w of orders) lines.push(`🚨 P0 sin reclamar: ${w.code} (${w.assigned_to}) ${oneLine(w.title)}`);
        lines.push(approvals.length > 0
            ? 'Decidir: CONFIRMAR / CANCELAR <RK-código>, o en cpanel-roster › Work Orders & Risk Gate.'
            : 'Decidir en cpanel-roster › Work Orders & Risk Gate.');
        return neutralize(lines.join('\n'));
    }

    private async paused(): Promise<boolean> {
        return (await this.o.store.getFlag(FLAG_PAUSED)) === 'true';
    }

    private async send(text: string): Promise<void> {
        this.o.core.registry.authorize('jarvis', 'whatsapp.send_war_room');
        await this.o.notify(text);
    }
}

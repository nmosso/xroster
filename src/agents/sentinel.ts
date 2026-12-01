import type { AlertStateRow, RosterStore } from '../db/store';
import { FLAG_PAUSED, FLAG_SILENCED_ALL_UNTIL, tenantSilenceFlag } from '../db/store';
import { normalizeTenantRef } from '../db/tenantsRepo';
import { COMPONENT_LABEL, NODES, evaluateSnapshot, formatAge, type Component } from '../core/health';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import type { AgentRequest, SentinelControl, SpecialistAgent } from '../core/jarvis';
import { SIGNATURES } from '../core/jarvis';
import type { SupportTicket } from '../core/webhook';
import type { MonitoringSource } from '../tools/monitoringSource';
import type { ChannelTriage } from './channelTriage';
import type { WorkOrderService } from '../org/workOrderService';
import type { WorkOrderStatus, WorkOrderSummary } from '../org/workOrderStore';

export interface SentinelOptions {
    store: RosterStore;
    source: MonitoringSource;
    notify: (text: string) => Promise<void>;
    /** Nombre legible del tenant (cacheado por el ensamblador). */
    resolveName?: (position: string) => Promise<string | null>;
    clock?: () => Date;
    logger?: Logger;
    pollMs: number;
    cooldownMs: number;
    stormThreshold: number;
    /** Componentes con push a WhatsApp (default `['proxmox']`); el resto solo persiste. */
    notifyComponents?: readonly Component[];
    /** Recordatorios por cooldown de incidentes ya notificados (default `false`). */
    notifyReminders?: boolean;
    /** Gracia desde `first_seen_at` antes del primer aviso: VM (default 2 min) e IRD (default 10 min). */
    vmGraceMs?: number;
    irdGraceMs?: number;
    /** Colaboración v2 (REQ-2026-015 RF-04): órdenes a `tank` en fallos confirmados. Sin él, solo alerta. */
    workOrders?: Pick<WorkOrderService, 'create' | 'comment' | 'list'>;
    /** Triage de canales por ticket de soporte o consulta (REQ-2026-021). */
    channels?: Pick<ChannelTriage, 'attend' | 'command'>;
}

/** Orden que sigue atendiéndose (RF-04): se comenta en lugar de duplicar. */
const ATTENDED: readonly WorkOrderStatus[] = ['open', 'in_progress', 'awaiting_risk_approval'];
const WO_LOOKUP = 50;

type EventKind = 'new' | 'changed' | 'reminder' | 'recovered';

interface SentinelEvent {
    kind: EventKind;
    row: AlertStateRow;
    downSinceMs?: number;
}

export interface TickResult {
    skipped?: 'paused';
    error?: string;
    events: number;
    messages: number;
}

const MAX_LINES = 25;

/** RF-07: monitor proactivo determinista sobre Redis `monitoring:tenant:*`. */
export class Sentinel implements SpecialistAgent, SentinelControl {
    readonly name = 'sentinel' as const;
    private readonly clock: () => Date;
    private readonly logger: Logger;
    private timer: NodeJS.Timeout | null = null;
    private running: Promise<TickResult> | null = null;
    private readonly notifyComponents: ReadonlySet<string>;
    private readonly notifyReminders: boolean;
    private readonly vmGraceMs: number;
    private readonly irdGraceMs: number;
    /** Último estado reflejado en una work_order por alert_key (`first_seen_at|state`): evita consultar/comentar en cada tick. */
    private readonly reported = new Map<string, string>();

    constructor(private readonly o: SentinelOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
        this.notifyComponents = new Set(o.notifyComponents ?? ['proxmox']);
        this.notifyReminders = o.notifyReminders ?? false;
        this.vmGraceMs = o.vmGraceMs ?? 120_000;
        this.irdGraceMs = o.irdGraceMs ?? 600_000;
    }

    // ---------------- Ciclo de polling ----------------

    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => {
            if (this.running) return; // sin solapamiento de ticks
            this.running = this.tick().finally(() => { this.running = null; });
        }, this.o.pollMs);
    }

    async stop(): Promise<void> {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        if (this.running) await this.running.catch(() => undefined);
    }

    async tick(): Promise<TickResult> {
        try {
            if ((await this.o.store.getFlag(FLAG_PAUSED)) === 'true') return { skipped: 'paused', events: 0, messages: 0 };
            const now = this.clock();
            const nowSec = Math.floor(now.getTime() / 1000);
            const globalUntil = parseDate(await this.o.store.getFlag(FLAG_SILENCED_ALL_UNTIL));
            const snapshots = await this.o.source.listSnapshots();

            const events: SentinelEvent[] = [];
            for (const snap of snapshots) {
                const tenantUntil = parseDate(await this.o.store.getFlag(tenantSilenceFlag(snap.position)));
                for (const h of evaluateSnapshot(snap.hash, nowSec)) {
                    const ev = await this.apply(snap.position, h.component, h.state, h.detail, h.metrics, now, [globalUntil, tenantUntil]);
                    if (ev) events.push(ev);
                }
            }
            if (events.length === 0) return { events: 0, messages: 0 };

            const messages = this.render(events, now);
            try {
                for (const m of messages) await this.o.notify(m);
            } catch (err) {
                this.logger.error('Sentinel: no se pudo notificar al War Room', { error: errorMessage(err) });
                return { error: errorMessage(err), events: events.length, messages: 0 };
            }
            for (const ev of events) {
                if (ev.kind !== 'recovered') await this.o.store.upsertAlertState({ ...ev.row, last_notified_at: now });
            }
            return { events: events.length, messages: messages.length };
        } catch (err) {
            this.logger.error('Sentinel: tick fallido', { error: errorMessage(err) });
            return { error: errorMessage(err), events: 0, messages: 0 };
        }
    }

    /** Máquina de estados ok | degraded | down por `{position}:{component}`. */
    private async apply(
        position: string, component: Component, state: AlertStateRow['state'], detail: string,
        metrics: AlertStateRow['metrics'], now: Date, silences: (Date | null)[]
    ): Promise<SentinelEvent | null> {
        const key = `${position}:${component}`;
        const prev = await this.o.store.getAlertState(key);
        const silenced = [...silences, prev?.silenced_until ?? null].some((d) => d !== null && d.getTime() > now.getTime());

        if (state === 'ok') {
            if (!prev || prev.state === 'ok') return null;
            const row: AlertStateRow = { ...prev, state: 'ok', last_detail: detail, metrics };
            await this.o.store.upsertAlertState(row);
            await this.collaborate(() => this.reportRecovery(prev, component, now));
            if (prev.last_notified_at === null || silenced) return null;
            return { kind: 'recovered', row, downSinceMs: prev.first_seen_at.getTime() };
        }

        const row: AlertStateRow = !prev || prev.state === 'ok'
            ? {
                alert_key: key, tenant_position: position, tenant_name: await this.tenantName(position), component, state,
                first_seen_at: now, last_notified_at: null, silenced_until: prev?.silenced_until ?? null, last_detail: detail, metrics
            }
            : { ...prev, state, last_detail: detail, metrics };
        // Siempre persiste (cpanel-roster / consulta on request); el push a WhatsApp se filtra después.
        await this.o.store.upsertAlertState(row);
        const confirmed = this.confirmed(row, component, now);
        if (confirmed && !silenced) await this.collaborate(() => this.reportIncident(row, component));
        if (silenced || !this.notifyComponents.has(component)) return null;

        if (row.last_notified_at === null) return confirmed ? { kind: 'new', row } : null;
        if (prev && prev.state !== state) return { kind: 'changed', row };
        if (this.notifyReminders && now.getTime() - row.last_notified_at.getTime() >= this.o.cooldownMs) return { kind: 'reminder', row };
        return null;
    }

    /** Post-gracia (2 min VM / 10 min IRD desde first_seen_at). */
    private confirmed(row: AlertStateRow, component: Component, now: Date): boolean {
        return now.getTime() - row.first_seen_at.getTime() >= (component === 'ird' ? this.irdGraceMs : this.vmGraceMs);
    }

    // ---------------- Colaboración: work_orders hacia tank (RF-04) ----------------

    /** L3: un fallo de work_orders nunca interrumpe el monitoreo; lo no reportado se reintenta en el próximo tick. */
    private async collaborate(fn: () => Promise<void>): Promise<void> {
        if (!this.o.workOrders) return;
        try {
            await fn();
        } catch (err) {
            this.logger.error('Sentinel: no se pudo actualizar la work_order', { error: errorMessage(err) });
        }
    }

    private async findOrders(row: AlertStateRow): Promise<WorkOrderSummary[]> {
        return this.o.workOrders!.list({ payload: { source: 'sentinel', tenant_position: row.tenant_position, component: row.component }, limit: WO_LOOKUP });
    }

    private async reportIncident(row: AlertStateRow, component: Component): Promise<void> {
        const wos = this.o.workOrders!;
        const firstSeen = row.first_seen_at.toISOString();
        const signature = `${firstSeen}|${row.state}`;
        if (this.reported.get(row.alert_key) === signature) return;

        const orders = await this.findOrders(row);
        const active = orders.find((w) => ATTENDED.includes(w.status));
        const label = `${row.tenant_position}${row.tenant_name ? ` ${row.tenant_name}` : ''} · ${COMPONENT_LABEL[component]}`;
        const stateLabel = row.state === 'down' ? 'CAÍDO' : 'DEGRADADO';
        if (active) {
            // Tras un reinicio, la orden que ya refleja este incidente y severidad no se vuelve a comentar.
            const known = this.reported.get(row.alert_key) === undefined && active.payload['first_seen_at'] === firstSeen && active.payload['state'] === row.state;
            if (!known) await wos.comment(active.code, 'sentinel', `Actualización: ${stateLabel} · ${label} — ${row.last_detail ?? ''} (incidente desde ${firstSeen})`);
        } else if (!orders.some((w) => w.payload['first_seen_at'] === firstSeen)) {
            // Una orden por incidente: si ya se cerró o bloqueó la de este mismo incidente, no se reabre sola.
            await wos.create({
                createdBy: 'sentinel', assignedTo: 'tank', title: `${stateLabel} · ${label}`.slice(0, 200),
                priority: row.state === 'down' && (NODES as readonly string[]).includes(component) ? 'P1' : 'P2',
                payload: {
                    source: 'sentinel', kind: 'qos_incident', alert_key: row.alert_key, tenant_position: row.tenant_position, tenant_name: row.tenant_name,
                    component, state: row.state, detail: row.last_detail, first_seen_at: firstSeen, metrics: row.metrics
                }
            });
        }
        this.reported.set(row.alert_key, signature);
    }

    private async reportRecovery(prev: AlertStateRow, component: Component, now: Date): Promise<void> {
        this.reported.delete(prev.alert_key);
        if (!this.confirmed(prev, component, now)) return;
        const active = (await this.findOrders(prev)).find((w) => ATTENDED.includes(w.status) || w.status === 'blocked');
        if (!active) return;
        const age = formatAge(Math.round((now.getTime() - prev.first_seen_at.getTime()) / 1000));
        await this.o.workOrders!.comment(active.code, 'sentinel', `✅ RECUPERADO · ${COMPONENT_LABEL[component]} de ${prev.tenant_position} volvió a OK (incidente de ${age}). Verificar y cerrar la orden.`);
    }

    private async tenantName(position: string): Promise<string | null> {
        if (!this.o.resolveName) return null;
        try {
            return await this.o.resolveName(position);
        } catch {
            return null;
        }
    }

    // ---------------- Render (anti-tormenta) ----------------

    private line(ev: SentinelEvent, now: Date): string {
        const r = ev.row;
        const who = `${r.tenant_position}${r.tenant_name ? ` ${r.tenant_name}` : ''} · ${COMPONENT_LABEL[r.component as Component] ?? r.component}`;
        if (ev.kind === 'recovered') {
            const mins = ev.downSinceMs ? ` (incidente de ${formatAge(Math.round((now.getTime() - ev.downSinceMs) / 1000))})` : '';
            return `✅ RECUPERADO · ${who}${mins}`;
        }
        const icon = r.state === 'down' ? '🔴 CAÍDO' : '🟠 DEGRADADO';
        const prefix = ev.kind === 'reminder' ? '🔁 Sigue ' : '';
        return `${prefix}${icon} · ${who} — ${r.last_detail ?? ''}`.trim();
    }

    private render(events: SentinelEvent[], now: Date): string[] {
        if (events.length <= this.o.stormThreshold) {
            return events.map((ev) => `${SIGNATURES.sentinel}\n${this.line(ev, now)}`);
        }
        const alerts = events.filter((e) => e.kind !== 'recovered');
        const recovered = events.filter((e) => e.kind === 'recovered');
        const lines: string[] = [`${SIGNATURES.sentinel}`, `🚨 ${events.length} incidencias en este ciclo (${alerts.length} alertas, ${recovered.length} recuperadas):`];
        const all = [...alerts, ...recovered].map((e) => this.line(e, now));
        lines.push(...all.slice(0, MAX_LINES));
        if (all.length > MAX_LINES) lines.push(`… y ${all.length - MAX_LINES} más. Escribí "Sentinel qué está caído" para el detalle.`);
        return [lines.join('\n')];
    }

    // ---------------- Consultas y control ----------------

    async handle(req: AgentRequest): Promise<string> {
        return (await this.o.channels?.command(req.text)) ?? this.whatIsDown();
    }

    /** Ticket de soporte → diagnóstico L0 y, si corresponde, propuesta L1; siempre y únicamente al War Room. */
    async attendTicket(ticket: SupportTicket): Promise<string> {
        if (!this.o.channels) throw new Error('triage de canales no configurado');
        const text = await this.o.channels.attend(ticket);
        await this.o.notify(text);
        return text;
    }

    async whatIsDown(): Promise<string> {
        const active = await this.o.store.listAlertStates({ nonOkOnly: true });
        if (active.length === 0) return '✅ Todo operativo: sin incidencias activas.';
        const lines = active
            .sort((a, b) => (a.state === b.state ? a.alert_key.localeCompare(b.alert_key) : a.state === 'down' ? -1 : 1))
            .map((r) => {
                const icon = r.state === 'down' ? '🔴' : '🟠';
                const who = `${r.tenant_position}${r.tenant_name ? ` ${r.tenant_name}` : ''} · ${COMPONENT_LABEL[r.component as Component] ?? r.component}`;
                return `${icon} ${who} — ${r.last_detail ?? ''} (desde ${r.first_seen_at.toISOString().slice(11, 16)} UTC)`;
            });
        return [`${active.length} incidencia(s) activa(s):`, ...lines.slice(0, MAX_LINES)].join('\n');
    }

    async activeAlertCount(): Promise<number> {
        return (await this.o.store.listAlertStates({ nonOkOnly: true })).length;
    }

    async silence(target: string, minutes: number): Promise<string> {
        const until = new Date(this.clock().getTime() + minutes * 60_000);
        if (target === 'all') {
            await this.o.store.setFlag(FLAG_SILENCED_ALL_UNTIL, until.toISOString());
            return `🔕 Alertas silenciadas para todos los tenants por ${minutes} min.`;
        }
        const pos = normalizeTenantRef(target);
        if (!pos || !/^\d+$/.test(pos)) return `❓ Tenant inválido "${target.slice(0, 20)}". Usá la posición numérica (ej. SILENCIAR 43 30) o "all".`;
        await this.o.store.setFlag(tenantSilenceFlag(pos), until.toISOString());
        await this.o.store.setTenantSilence(pos, until);
        return `🔕 Alertas del tenant ${pos} silenciadas por ${minutes} min.`;
    }
}

function parseDate(v: string | null): Date | null {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

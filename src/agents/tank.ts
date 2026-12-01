import { setTimeout as delay } from 'node:timers/promises';
import type { Approval } from '../db/store';
import type { TenantRecord, TenantsLookup } from '../db/tenantsRepo';
import type { ApprovalManager } from '../core/approvals';
import { COMPONENT_LABEL, evaluateSnapshot, type ComponentHealth, type NodeName } from '../core/health';
import { SIGNATURES, type AgentRequest, type SpecialistAgent } from '../core/jarvis';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import type { RestartCooldown } from '../core/restartCooldown';
import { MAX_TOOL_OUTPUT_CHARS, neutralize, safeLine, truncate } from '../core/text';
import type { RiskApprovalStore } from '../org/riskApprovalStore';
import type { RiskAnalysis, RiskGate } from '../org/riskGate';
import { XMANAGER_DIAGNOSE_TOOL, XMANAGER_RESTART_TOOL, type ChannelRestartRequest, type ToolRegistry } from '../org/toolRegistry';
import { ProviderError, type ProviderRouter } from '../providers/providerRouter';
import { readIrd, type IrdReading } from '../tools/ird';
import type { MonitoringSource } from '../tools/monitoringSource';
import { assertPosition, assertUnit, nodeTargets, type SshResult, type SshTool } from '../tools/ssh';
import { XManagerError, type ChannelDiagnosis, type XManagerClient } from '../tools/xmanagerClient';
import { streamLabel, type RestartProposal, type RestartProposalRequest } from './channelTriage';

/** Catálogo cerrado L1 (RF-08). Nada fuera de esta lista puede reiniciarse. */
export const ALLOWED_RESTART_SERVICES = ['xmanager', 'multicast', 'streamer'] as const;
export type RestartService = (typeof ALLOWED_RESTART_SERVICES)[number];
const isAllowedService = (s: string): s is RestartService => (ALLOWED_RESTART_SERVICES as readonly string[]).includes(s);

export type ServiceUnits = Record<RestartService, string>;
const DEFAULT_UNITS: ServiceUnits = { xmanager: 'xmanager', multicast: 'multicast', streamer: 'streamer' };

/** TANK_SERVICE_UNITS opcional: "streamer=unidad,multicast=unidad" (solo servicios del catálogo). */
export function parseServiceUnits(csv: string | undefined): ServiceUnits {
    const units: ServiceUnits = { ...DEFAULT_UNITS };
    for (const pair of String(csv ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
        const [svc, unit] = pair.split('=').map((s) => s.trim());
        if (!svc || !unit || !isAllowedService(svc)) throw new Error(`TANK_SERVICE_UNITS: servicio fuera de catálogo "${svc ?? ''}"`);
        units[svc] = assertUnit(unit);
    }
    return units;
}

// Cualquier intento de comando libre se rechaza antes de crear approval o tocar SSH.
// Límites de palabra Unicode-aware (\b de JS trata "á" como separador: "catálogo" no debe matchear "cat").
const SHELL_ATTEMPT = /[;&|`$<>\\]|(?<![\p{L}\d_])(rm|sudo|sh|bash|zsh|curl|wget|dd|mkfs|chmod|chown|kill|pkill|killall|reboot|shutdown|halt|poweroff|systemctl|apt|scp|nc|python|perl|cat|ejecut\p{L}*|corr[eé]\p{L}*|run)(?![\p{L}\d_])/iu;
const RESTART_INTENT = /\b(reinici\w*|restart\w*)/i;
const STOPWORDS = new Set([
    'el', 'la', 'los', 'las', 'de', 'del', 'en', 'un', 'una', 'que', 'qué', 'como', 'cómo', 'esta', 'está', 'estado', 'revisa', 'revisá',
    'revisar', 'chequea', 'chequeá', 'fijate', 'mirá', 'mira', 'server', 'servidor', 'cabecera', 'tenant', 'cliente', 'por', 'favor',
    'hola', 'che', 'anda', 'todo', 'bien', 'salud', 'diagnostico', 'diagnóstico', 'servicio', 'service', 'al', 'con', 'para', 'me', 'decime'
]);

const NODE_UNIT: Record<NodeName, RestartService | null> = { proxmox: null, xmanager: 'xmanager', multicast: 'multicast', streamer: 'streamer' };

const DIAGNOSE_SYSTEM = [
    'Sos Tank, ingeniero de infraestructura de una plataforma IPTV. Con la evidencia (Redis heartbeats, SSH read-only, IRD)',
    'escribí un diagnóstico breve en español (máx. 6 líneas): estado, causa probable y próximo paso seguro.',
    'No inventes datos ni propongas comandos destructivos. Usá términos neutros: "Servidor de Streaming" para el streamer.'
].join(' ');

/** RF-07 (REQ-2026-021): espera antes de re-diagnosticar un canal reiniciado. */
export const POST_CHECK_DELAY_MS = 20_000;
const PENDING_LOOKUP = 200;
/** Rechazos de xManager previos a cualquier efecto: el reinicio consta como NO ejecutado. */
const REJECTED_STATUS: ReadonlySet<number> = new Set([400, 401, 403, 404, 409]);

/** Reinicio de canales vía xManager (REQ-2026-021). */
export interface TankChannelOps {
    registry: Pick<ToolRegistry, 'authorize' | 'invoke'>;
    riskGate: Pick<RiskGate, 'execute'>;
    riskApprovals: Pick<RiskApprovalStore, 'list'>;
    client: Pick<XManagerClient, 'restart'>;
    cooldown: RestartCooldown;
    /** Envío al War Room. */
    notify: (text: string) => Promise<void>;
    postCheckDelayMs?: number;
}

export interface TankOptions {
    tenants: TenantsLookup;
    monitoring: MonitoringSource;
    ssh: SshTool;
    approvals: ApprovalManager;
    router?: ProviderRouter;
    fetchImpl?: typeof fetch;
    serviceUnits?: ServiceUnits;
    channelOps?: TankChannelOps;
    clock?: () => Date;
    logger?: Logger;
}

export interface TankDiagnosis {
    tenant: TenantRecord;
    report: string;
    health: ComponentHealth[];
    ssh: SshResult[];
    ird: IrdReading;
}

type Resolution = { tenant: TenantRecord } | { message: string };

export class Tank implements SpecialistAgent {
    readonly name = 'tank' as const;
    private readonly units: ServiceUnits;
    private readonly logger: Logger;
    private readonly stopping = new AbortController();
    private readonly postChecks = new Set<Promise<void>>();

    constructor(private readonly o: TankOptions) {
        this.units = o.serviceUnits ?? DEFAULT_UNITS;
        this.logger = o.logger ?? silentLogger;
        o.approvals.register('restart_service', (a) => this.executeRestart(a));
    }

    async handle(req: AgentRequest): Promise<string> {
        const text = req.text.trim();
        if (SHELL_ATTEMPT.test(text)) {
            return '🚫 Rechazado: Tank no ejecuta comandos libres. Solo diagnóstico read-only y reinicio de servicios del catálogo (xmanager, multicast, streamer) con CONFIRMAR.';
        }
        if (RESTART_INTENT.test(text)) return this.requestRestart(text);
        return this.diagnose(text);
    }

    // ---------------- Resolución de tenant ----------------

    private async resolveTenant(text: string): Promise<Resolution> {
        const num = /\b(?:server|servidor|cabecera|tenant|pos|cliente)?\s*#?(\d{1,4})\b/i.exec(text)?.[1];
        const candidates = num
            ? [num]
            : [
                text.replace(/[¿?¡!.,:]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase())).join(' '),
                ...text.replace(/[¿?¡!.,:]/g, ' ').split(/\s+/).filter((w) => w.length >= 4 && !STOPWORDS.has(w.toLowerCase())).sort((a, b) => b.length - a.length)
            ].filter((c, i, arr) => c && arr.indexOf(c) === i).slice(0, 3);

        for (const ref of candidates) {
            const found = await this.o.tenants.find(ref);
            if (found.length === 1) return { tenant: found[0]! };
            if (found.length > 1) {
                const list = found.slice(0, 5).map((t) => `• ${t.position} · ${t.name ?? t.tenantid} (${t.tenantid})`).join('\n');
                return { message: `Encontré varios tenants para "${ref}":\n${list}\nIndicá la posición exacta.` };
            }
        }
        const shown = candidates[0] ?? '';
        return { message: `🔎 No encontré un tenant${shown ? ` para "${shown.slice(0, 40)}"` : ''}. Indicá el tenant por posición, tenantid o nombre (ej. "revisá el server 43").` };
    }

    // ---------------- L0: diagnóstico ----------------

    private async diagnose(text: string): Promise<string> {
        const r = await this.resolveTenant(text);
        if ('message' in r) return r.message;
        const t = r.tenant;
        try {
            assertPosition(t.position);
        } catch (err) {
            return `⚠️ ${errorMessage(err)} para ${t.tenantid}.`;
        }
        const d = await this.inspectTenant(t);
        const synthesis = await this.synthesize(d.report, d.ssh, d.ird);
        return synthesis ? `${d.report}\n\n${synthesis}` : d.report;
    }

    /** Diagnóstico L0 determinista (0 tokens) por posición exacta; null si el tenant no existe. Lo usan las rutinas (REQ-2026-016). */
    async inspect(position: string): Promise<TankDiagnosis | null> {
        assertPosition(position);
        const tenant = await this.o.tenants.findByPosition(position);
        return tenant ? this.inspectTenant(tenant) : null;
    }

    private async inspectTenant(t: TenantRecord): Promise<TankDiagnosis> {
        const nowSec = Math.floor((this.o.clock?.() ?? new Date()).getTime() / 1000);
        const [snapshot, sshResults, ird] = await Promise.all([
            this.o.monitoring.getSnapshot(t.position).catch(() => null),
            Promise.all(nodeTargets(t.position).map((target) => {
                const svc = NODE_UNIT[target.node];
                return this.o.ssh.exec(target, { kind: 'health', ...(svc ? { unit: this.units[svc] } : {}) });
            })),
            readIrd(t.position, this.o.fetchImpl)
        ]);

        const lines: string[] = [`*${t.position} · ${t.name ?? t.tenantid}* (${t.tenantid})`, 'Redis (heartbeats):'];
        const health = snapshot ? evaluateSnapshot(snapshot.hash, nowSec) : [];
        if (health.length === 0) lines.push('• sin datos de monitoreo en Redis');
        for (const h of health) {
            const icon = h.state === 'ok' ? '✅' : h.state === 'down' ? '🔴' : '🟠';
            lines.push(`• ${COMPONENT_LABEL[h.component]} ${icon} ${h.detail}`);
        }
        lines.push('SSH (read-only):');
        for (const s of sshResults) lines.push(`• ${COMPONENT_LABEL[s.target.node]} ${this.describeSsh(s)}`);
        lines.push(`• IRD ${ird.ok ? '✅ responde' : '⚠️ no responde'} (${ird.url})`);
        return { tenant: t, report: lines.join('\n'), health, ssh: sshResults, ird };
    }

    private describeSsh(s: SshResult): string {
        const addr = `${s.target.host}:${s.target.port}`;
        if (s.timedOut) return `⏱️ timeout SSH (${Math.round(this.o.ssh.timeoutMs / 1000)} s) — ${addr}`;
        if (s.code === null) return `❌ ssh no disponible — ${s.output.split('\n')[0] ?? ''}`;
        if (s.code === 255) return `❌ conexión SSH fallida — ${addr}: ${(s.output.split('\n')[0] ?? '').slice(0, 120)}`;
        return `${s.ok ? '✅' : '⚠️'} ${summarizeHealth(s.output)}`;
    }

    private async synthesize(report: string, ssh: SshResult[], ird: IrdReading): Promise<string | null> {
        if (!this.o.router?.has('gemini')) return null;
        const evidence = truncate(
            [report, ...ssh.map((s) => `--- ${s.target.node} ${s.target.host}:${s.target.port}\n${s.output}`), `--- IRD\n${ird.text}`].join('\n'),
            MAX_TOOL_OUTPUT_CHARS
        );
        try {
            const res = await this.o.router.complete('gemini', { agent: 'tank', taskType: 'diagnose', system: DIAGNOSE_SYSTEM, prompt: evidence, maxOutputTokens: 400 });
            return `🧠 ${res.text.trim()}`;
        } catch (err) {
            if (err instanceof ProviderError && err.rateLimited) return '⚠️ Plan Gemini en límite de uso (429): diagnóstico sin síntesis IA.';
            this.logger.warn('Tank: síntesis IA no disponible', { error: errorMessage(err) });
            return '⚠️ Síntesis IA no disponible; se muestra el diagnóstico determinista.';
        }
    }

    // ---------------- L1: reinicio con aprobación ----------------

    private async requestRestart(text: string): Promise<string> {
        const words = text.toLowerCase().split(/[\s,.:¿?¡!]+/).filter(Boolean);
        let service: string | undefined = words.find(isAllowedService);
        if (!service) {
            const after = text.slice((RESTART_INTENT.exec(text)?.index ?? 0)).split(/\s+/).slice(1)
                .find((w) => !STOPWORDS.has(w.toLowerCase()) && !/^\d+$/.test(w));
            if (!after) return '❓ ¿Qué servicio querés reiniciar? Catálogo permitido: xmanager, multicast, streamer.';
            return `🚫 Servicio "${after.slice(0, 30)}" fuera de whitelist. Catálogo permitido: xmanager, multicast, streamer.`;
        }
        if (!isAllowedService(service)) return '🚫 Servicio fuera de whitelist.';

        const r = await this.resolveTenant(text.replace(new RegExp(`\\b${service}\\b`, 'i'), ' ').replace(RESTART_INTENT, ' '));
        if ('message' in r) return r.message;
        const t = r.tenant;
        try {
            assertPosition(t.position);
        } catch (err) {
            return `⚠️ ${errorMessage(err)}`;
        }
        const target = nodeTargets(t.position).find((n) => n.node === service)!;
        const unit = this.units[service];
        const a = await this.o.approvals.request({
            prefix: 'TK', agentName: 'tank', actionType: 'restart_service', targetTenant: t.position,
            summaryText: `Reiniciar ${service} (${unit}) en ${t.position} · ${t.name ?? t.tenantid} [${target.host}:${target.port}]`,
            payload: { service, position: t.position, tenantid: t.tenantid, unit }
        });
        return [
            `🔐 Acción L1 propuesta: reiniciar *${service}* en ${t.position} · ${t.name ?? t.tenantid} [${target.host}:${target.port}].`,
            `Respondé *CONFIRMAR ${a.code}* (vence en 5 min) o CANCELAR ${a.code}.`
        ].join('\n');
    }

    /** Handler `restart_service`: revalida catálogo y destino (defensa en profundidad), reinicia y hace post-check. */
    async executeRestart(a: Pick<Approval, 'payload'>): Promise<string> {
        const service = String(a.payload['service'] ?? '');
        const position = String(a.payload['position'] ?? '');
        if (!isAllowedService(service)) throw new Error(`servicio fuera de whitelist: ${service.slice(0, 30)}`);
        assertPosition(position);
        const unit = this.units[service];
        const target = nodeTargets(position).find((n) => n.node === service)!;

        const restart = await this.o.ssh.exec(target, { kind: 'service_restart', unit });
        if (!restart.ok) {
            throw new Error(restart.timedOut ? `timeout SSH reiniciando ${service}` : `reinicio de ${service} falló (exit ${restart.code}): ${restart.output.slice(0, 200)}`);
        }
        const check = await this.o.ssh.exec(target, { kind: 'service_status', unit });
        const state = check.timedOut ? 'timeout' : (check.output.trim().split('\n').pop() ?? 'desconocido');
        return `🔄 ${service} reiniciado en ${position} [${target.host}:${target.port}] · post-check: ${state}`;
    }

    // ---------------- L1: reinicio de 1 canal vía xManager (REQ-2026-021) ----------------

    private channelOps(): TankChannelOps {
        if (!this.o.channelOps) throw new Error('reinicio de canales no configurado');
        return this.o.channelOps;
    }

    private now(): Date {
        return this.o.clock?.() ?? new Date();
    }

    /** RF-04: solicitud L1 en el Risk Gate (RK-, TTL 5 min). No ejecuta nada; una propuesta vigente del mismo canal se reutiliza. */
    async proposeChannelRestart(r: RestartProposalRequest): Promise<RestartProposal> {
        const ops = this.channelOps();
        ops.registry.authorize('tank', 'risk.request_approval');
        const position = String(assertPosition(r.position));
        const now = this.now().getTime();
        const cooldownRemainingMs = await ops.cooldown.remainingMs(position, r.channelid);
        const live = (await ops.riskApprovals.list({ status: 'pending', limit: PENDING_LOOKUP })).find((a) =>
            a.expires_at.getTime() > now && a.tool_id === XMANAGER_RESTART_TOOL && a.action_payload['position'] === position && a.action_payload['channelid'] === r.channelid);
        if (live) return { code: live.code, expiresInMs: live.expires_at.getTime() - now, cooldownRemainingMs, reused: true };
        const res = await ops.riskGate.execute({
            agentId: 'tank', toolId: XMANAGER_RESTART_TOOL, analysis: channelRestartAnalysis(r.channelid, position),
            summary: neutralize(`Reiniciar canal ${r.name} (channelid ${r.channelid}) en ${r.tenantLabel} — ${r.reason}`),
            input: {
                position, channelid: r.channelid, name: r.name, reason: r.reason,
                rollback_plan: `Si el post-check no da OK: no reintentar y escalar a intervención humana sobre ${position}.`
            }
        });
        if (res.status !== 'awaiting_approval') throw new Error('el reinicio no puede ejecutarse sin aprobación');
        return { code: res.approval.code, expiresInMs: res.approval.expires_at.getTime() - now, cooldownRemainingMs, reused: false };
    }

    /**
     * Handler de `xmanager_restart_channel` (solo tras CONFIRMAR). Valida cooldown (RF-06), despacha el reinicio (RF-05) y agenda el
     * post-check (RF-07) en segundo plano: la respuesta al CONFIRMAR no espera los 20 s y el resultado siempre llega al War Room.
     */
    async restartChannel(r: ChannelRestartRequest): Promise<string> {
        const ops = this.channelOps();
        const claim = await ops.cooldown.acquire(r.position, r.channelid, { override: r.humanOverride });
        let name: string;
        try {
            ({ name } = await ops.client.restart(r.position, r.channelid, { reason: r.reason }));
        } catch (err) {
            const rejected = err instanceof XManagerError
                && (err.kind === 'not_configured' || err.kind === 'invalid_input' || (err.kind === 'http' && REJECTED_STATUS.has(err.status ?? 0)));
            if (!rejected) {
                throw new Error(`${errorMessage(err)}. Resultado incierto: no se reintenta. Verificar con @Sentinel diagnosticar ${r.position} ${r.channelid}`);
            }
            await claim.rollback().catch((e: unknown) => this.logger.error('Tank: cooldown no revertido', { position: r.position, channelid: r.channelid, error: errorMessage(e) }));
            throw new Error(`${errorMessage(err)}. El canal no se reinició.`);
        }
        const delayMs = ops.postCheckDelayMs ?? POST_CHECK_DELAY_MS;
        const check = this.postCheck(ops, r, `${name} (channelid ${r.channelid}) en ${r.position}`, delayMs)
            .catch((err: unknown) => this.logger.error('Tank: post-check no informado', { position: r.position, channelid: r.channelid, error: errorMessage(err) }))
            .finally(() => this.postChecks.delete(check));
        this.postChecks.add(check);
        return `🔄 Reinicio despachado: ${name} (channelid ${r.channelid}) en ${r.position}. Verificación automática en ${Math.round(delayMs / 1000)} s.`;
    }

    private async postCheck(ops: TankChannelOps, r: ChannelRestartRequest, label: string, delayMs: number): Promise<void> {
        const report = (text: string): Promise<void> => ops.notify(neutralize(`${SIGNATURES.tank}\n${text}`));
        try {
            await delay(delayMs, undefined, { signal: this.stopping.signal });
        } catch {
            await report(`⚠️ Verificación interrumpida por cierre de xRoster: ${label} fue reiniciado y falta verificarlo. Usá @Sentinel diagnosticar ${r.position} ${r.channelid}`);
            return;
        }
        let d: ChannelDiagnosis;
        try {
            d = await ops.registry.invoke('tank', XMANAGER_DIAGNOSE_TOOL, { position: r.position, channelid: r.channelid }) as ChannelDiagnosis;
        } catch (err) {
            await report(`🔴 STILL_DOWN · ${label} — no se pudo verificar el post-check (${safeLine(errorMessage(err))}). Se trata como caído: requiere intervención humana. No se reintenta.`);
            return;
        }
        const m = d.matches.find((x) => x.channelid === r.channelid);
        if (m?.diagnosis === 'OK') await report(`✅ RECOVERED · ${label} — ${streamLabel(m)}`);
        else await report(`🔴 STILL_DOWN · ${label} — ${m ? `${m.diagnosis} · ${streamLabel(m)}` : 'el canal ya no figura en el post-check'}. Requiere intervención humana. No se reintenta.`);
    }

    /** Shutdown: corta las esperas de post-check y deja constancia en el War Room de lo que falta verificar. */
    async stop(): Promise<void> {
        this.stopping.abort();
        await Promise.allSettled([...this.postChecks]);
    }
}

function channelRestartAnalysis(channelid: number, position: string): RiskAnalysis {
    return {
        impact: { level: 'MEDIUM', note: `corte momentáneo de 1 canal (${channelid}) que ya figura caído` },
        reversibility: { level: 'LOW', note: 'el reinicio no modifica configuración ni datos' },
        exposure: { level: 'LOW', note: `alcance: un canal de un tenant (${position})` },
        security: { level: 'LOW', note: 'sin cambios de credenciales, puertos ni permisos' },
        budget: { level: 'LOW', note: 'sin consumo LLM' }
    };
}

/** Resume la salida de `uptime; df -h /; free -m; systemctl is-active` en una línea. */
export function summarizeHealth(output: string): string {
    const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
    const parts: string[] = [];
    const up = lines.find((l) => /load average/.test(l));
    if (up) parts.push(up.replace(/\s+/g, ' ').replace(/^\d{2}:\d{2}:\d{2}\s+/, ''));
    const disk = lines.find((l) => /\s\/$/.test(l));
    const diskPct = disk?.split(/\s+/).find((c) => /^\d+%$/.test(c));
    if (diskPct) parts.push(`disco / ${diskPct}`);
    const mem = lines.find((l) => /^Mem:/.test(l))?.split(/\s+/);
    if (mem && mem.length >= 3) parts.push(`RAM ${mem[2]}/${mem[1]} MB`);
    const svc = lines.at(-1);
    if (svc && /^(active|inactive|failed|activating|deactivating|unknown)$/.test(svc)) parts.push(`servicio: ${svc}`);
    return parts.length > 0 ? parts.join(' | ') : truncate(lines.join(' '), 200);
}

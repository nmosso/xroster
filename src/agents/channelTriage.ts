// Triage de canales de Sentinel (REQ-2026-021 T-05): ticket → tenant → canal → diagnóstico L0 → informe o propuesta L1. 0 tokens.
// Nunca reinicia: a lo sumo pide a Tank una propuesta que solo se ejecuta con CONFIRMAR en el War Room.
import { SIGNATURES } from '../core/jarvis';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize, safeLine } from '../core/text';
import type { SupportTicket } from '../core/webhook';
import type { TenantRecord, TenantsLookup } from '../db/tenantsRepo';
import { XMANAGER_DIAGNOSE_TOOL, type ToolRegistry } from '../org/toolRegistry';
import { assertPosition } from '../tools/ssh';
import { isChannelSearch, XManagerError, type ChannelDiagnosis, type ChannelMatch, type ChannelQuery, type Diagnosis, type IrdSummary } from '../tools/xmanagerClient';

export interface RestartProposalRequest {
    position: string;
    tenantLabel: string;
    channelid: number;
    name: string;
    reason: string;
}

export interface RestartProposal {
    code: string;
    expiresInMs: number;
    /** > 0: la confirmación simple será rechazada hasta que venza (RF-06). */
    cooldownRemainingMs: number;
    /** Ya había una propuesta vigente para el mismo canal. */
    reused: boolean;
}

export interface ChannelTriageOptions {
    tenants: Pick<TenantsLookup, 'find'>;
    registry: Pick<ToolRegistry, 'invoke'>;
    propose: (req: RestartProposalRequest) => Promise<RestartProposal>;
    logger?: Logger;
}

const DIAGNOSIS_LABEL: Record<Diagnosis, string> = {
    OK: '✅ OK — el canal está transmitiendo. Sin acción sobre el canal.',
    CHANNEL_DISABLED: '⚪ CHANNEL_DISABLED — canal deshabilitado en xManager. No corresponde reiniciar.',
    STREAM_DOWN: '🔴 STREAM_DOWN — stream caído.',
    SOURCE_OR_IRD_DOWN: '📡 SOURCE_OR_IRD_DOWN — falla de fuente/IRD. Reiniciar el canal no lo resuelve: revisar recepción.',
    STREAMER_UNREACHABLE: '🟠 STREAMER_UNREACHABLE — Servidor de Transmisión inalcanzable. No corresponde reiniciar el canal.'
};
const NOTHING_DONE = 'No se diagnosticó ni reinició nada.';

// ---------------- Extracción de la referencia de canal ----------------

const MAX_QUERIES = 4;
const MAX_CANDIDATES = 10;
const CHANNEL_ID = /(?<![\p{L}\p{N}])(?:channel\s*id|canal\s+id|id\s+(?:de\s+|del\s+)?canal)\s*[:=#]?\s*(\d{1,9})(?!\d)/giu;
const NUMBERED_CHANNEL = /(?<![\p{L}\p{N}])canal\s+\d{1,4}(?:[.,]\d{1,2})?(?![\p{L}\p{N}])(?:\s+(?:fhd|uhd|hd|sd|4k)(?![\p{L}\p{N}]))?/giu;
const QUALITY = new Set(['hd', 'fhd', 'uhd', 'sd', '4k', 'tv']);
/** Vocabulario de reclamo (sin acentos): corta los tramos, lo que queda es candidato a nombre de canal. */
const NOISE = new Set((
    'a al algo algun alguna ahora anda andan ante aparece aparecen aun audio aviso ayer ayuda bien bitrate bloqueado buen buena buenas bueno buenos '
    + 'cae caen cayeron cayo caida caidas caido caidos canal canales casa channel cliente clientes colgado colgada como con congela congelada congelado congelados corta cortado cortan corte cortes cuando cual '
    + 'de del desde dia dias dice dicen donde durante e el ella en entra entre es esa ese esta estaba estan estado este esto estos favor fallando falla fallas fallo fue funciona funcionan funcionando '
    + 'gente gracias grupo ha hace hacen han hasta hay hola hora horas hoy imagen informa informan ir la las le les lo los manana mal malo me mensaje mi minuto minutos mucho muestra muy '
    + 'nada ni ningun ninguna no noche nos o otra otro para pantalla parece pero pide pierde pierden pixela pixelada pixelado pixelados pixelan por porfavor problema problemas puede pueden puedo '
    + 'que queda quedan quedo quien quiere reclama reclaman reclamo reinicia reiniciar reinicio reporta reportan reporte reporto revisa revisar revisen '
    + 'se senal ser server servicio servicios servidor si siempre sigue siguen sin sobre solo solucion son soporte stream streaming su sus '
    + 'tal tambien tampoco tarde tele tenemos tengo tenes ticket tiene tienen toda todas todo todos traba trabado traban tras u un una unos urgente usuario usuarios varios ve ven ver vez video vuelve '
    + 'y ya'
).split(' '));

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Consultas candidatas del texto libre. Se consultan todas: si entre ellas hay más de un canal, decide el humano (RF-08). */
export function extractChannelQueries(summary: string, ignore: readonly (string | null)[] = []): ChannelQuery[] {
    const ids = [...new Set([...summary.matchAll(CHANNEL_ID)].map((m) => Number(m[1])))].filter((n) => n > 0);
    if (ids.length > 0) return ids.slice(0, MAX_QUERIES).map((channelid) => ({ channelid }));

    const ignored = new Set(ignore.flatMap((s) => fold(s ?? '').split(/[^\p{L}\p{N}]+/u)).filter((w) => w.length >= 3 && !/^\d+$/.test(w)));
    const numbered = [...summary.matchAll(NUMBERED_CHANNEL)].map((m) => m[0]);
    const runs: string[] = [];
    for (const segment of summary.replace(NUMBERED_CHANNEL, ' | ').split(/[^\p{L}\p{N}\p{M}\s&+.-]+/u)) {
        let run: string[] = [];
        const flush = (): void => {
            if (run.some((w) => !QUALITY.has(fold(w)) && !/^[\d.]+$/.test(w))) runs.push(run.join(' '));
            run = [];
        };
        for (const raw of segment.split(/\s+/)) {
            const word = raw.replace(/^[.&+-]+|[.&-]+$/g, '');
            if (!word || NOISE.has(fold(word)) || ignored.has(fold(word))) flush();
            else run.push(word);
        }
        flush();
    }
    runs.sort((a, b) => Number(/[\p{Lu}\p{N}]/u.test(b)) - Number(/[\p{Lu}\p{N}]/u.test(a)));
    const seen = new Set<string>();
    return [...numbered, ...runs]
        .filter((q) => isChannelSearch(q) && !seen.has(fold(q)) && Boolean(seen.add(fold(q))))
        .slice(0, MAX_QUERIES)
        .map((q) => ({ q }));
}

// ---------------- Triage ----------------

type TenantResolution = { tenant: TenantRecord; position: string } | { problem: string };

const COMMAND = /^diagnostic(?:ar|á|a)\s+(\S+)\s+(.+)$/iu;
const EXACT_ID = /^(?:channel\s*id\s*[:=]?\s*|#)?(\d{1,9})$/i;

export class ChannelTriage {
    private readonly logger: Logger;

    constructor(private readonly o: ChannelTriageOptions) {
        this.logger = o.logger ?? silentLogger;
    }

    /** Texto para el War Room. Los fallos de red o de datos se informan: no interrumpen otros tickets. */
    async attend(ticket: SupportTicket): Promise<string> {
        const id = safeLine(ticket.ticket_id, 40);
        const header = `${SIGNATURES.sentinel}\n🎫 Ticket ${id}${ticket.group_name ? ` · ${safeLine(ticket.group_name, 60)}` : ''}\n"${safeLine(ticket.summary, 200)}"`;
        const r = await this.resolveTenant([ticket.tenant_id, ticket.tenant_tag]);
        if ('problem' in r) return `${header}\n${r.problem} ${NOTHING_DONE}`;
        const queries = extractChannelQueries(safeLine(ticket.summary, 2000), [ticket.tenant_name, ticket.group_name, r.tenant.name]);
        if (queries.length === 0) return `${header}\n❓ No identifiqué un canal en el reclamo. Indicá: @Sentinel diagnosticar ${r.position} <channelid|nombre>`;
        return `${header}\n${await this.evaluate(r.tenant, r.position, queries, `Ticket soporte ${id}`)}`;
    }

    /** `diagnosticar <tenant> <channelid|nombre>` desde el War Room; null si el texto no es ese comando. */
    async command(text: string): Promise<string | null> {
        const m = COMMAND.exec(text.trim());
        if (!m) return null;
        const r = await this.resolveTenant([m[1]!]);
        if ('problem' in r) return `${r.problem} ${NOTHING_DONE}`;
        const ref = m[2]!.trim();
        const id = Number(EXACT_ID.exec(ref)?.[1] ?? 0);
        if (id === 0 && !isChannelSearch(ref)) return `❓ El nombre de canal debe tener entre 2 y 60 caracteres. ${NOTHING_DONE}`;
        return this.evaluate(r.tenant, r.position, [id > 0 ? { channelid: id } : { q: ref }], 'Consulta del War Room');
    }

    /** Exactamente 1 tenant. La siguiente referencia solo se prueba si la anterior no tuvo coincidencias: una ambigua nunca se adivina. */
    private async resolveTenant(refs: readonly (string | null)[]): Promise<TenantResolution> {
        const given = refs.filter((x): x is string => x !== null && x.trim() !== '');
        if (given.length === 0) return { problem: '❓ El ticket llegó sin tenant_id ni tenant_tag.' };
        const tried = given.map((x) => `"${safeLine(x, 40)}"`).join(' / ');
        try {
            for (const ref of given) {
                const found = await this.o.tenants.find(ref);
                if (found.length > 1) {
                    const list = found.slice(0, 5).map((t) => `${safeLine(String(t.position), 10)} ${safeLine(t.name ?? t.tenantid, 40)}`).join(', ');
                    return { problem: `❓ Tenant ambiguo para "${safeLine(ref, 40)}": ${found.length} coincidencias (${list}).` };
                }
                if (found.length === 1) return { tenant: found[0]!, position: String(assertPosition(found[0]!.position)) };
            }
        } catch (err) {
            this.logger.error('Sentinel: tenant del ticket no resuelto', { error: errorMessage(err) });
            return { problem: /^Posición/.test(errorMessage(err)) ? `⚠️ ${safeLine(errorMessage(err))}.` : '⚠️ No se pudo consultar el registro de tenants.' };
        }
        return { problem: `❓ Tenant ${tried}: 0 coincidencias.` };
    }

    private async evaluate(tenant: TenantRecord, position: string, queries: readonly ChannelQuery[], origin: string): Promise<string> {
        const label = `${position} · ${safeLine(tenant.name ?? tenant.tenantid, 60)}`;
        const found = new Map<number, ChannelMatch>();
        let ird: IrdSummary | null = null;
        for (const query of queries) {
            try {
                const d = await this.o.registry.invoke('sentinel', XMANAGER_DIAGNOSE_TOOL, { position, ...query }) as ChannelDiagnosis;
                ird ??= d.ird;
                for (const m of d.matches) if (query.channelid === undefined || m.channelid === query.channelid) found.set(m.channelid, m);
            } catch (err) {
                // 400/404 = esa referencia no existe; cualquier otro fallo es del nodo y no tiene sentido seguir consultándolo.
                if (err instanceof XManagerError && err.kind === 'http' && (err.status === 400 || err.status === 404)) continue;
                this.logger.warn('Sentinel: diagnóstico de canal fallido', { position, error: errorMessage(err) });
                return `⚠️ ${label}: ${neutralize(errorMessage(err)).slice(0, 160)}. Diagnóstico no disponible; no se propone reinicio.`;
            }
        }
        const matches = [...found.values()];
        const asked = queries.map((q) => (q.channelid !== undefined ? `channelid ${q.channelid}` : `"${safeLine(q.q ?? '', 60)}"`)).join(', ');
        if (matches.length === 0) return `🔎 ${label}: No encontré canales para ${asked}. Indicá: @Sentinel diagnosticar ${position} <channelid|nombre>`;
        if (matches.length > 1) {
            return [
                `❓ ${label}: ${matches.length} canales posibles para ${asked}:`,
                ...matches.slice(0, MAX_CANDIDATES).map((m) => `• ${channelLabel(m)} — ${m.diagnosis}`),
                `Sin acción hasta precisar el canal: @Sentinel diagnosticar ${position} <channelid>`
            ].join('\n');
        }
        return this.report(label, position, matches[0]!, ird, origin);
    }

    private async report(label: string, position: string, m: ChannelMatch, ird: IrdSummary | null, origin: string): Promise<string> {
        const lines = [`*${label}* · ${channelLabel(m)}`, DIAGNOSIS_LABEL[m.diagnosis], `${streamLabel(m)} · ${irdLabel(ird)}`];
        if (m.diagnosis !== 'STREAM_DOWN') return lines.join('\n');
        if (!m.restartable) return [...lines, 'xManager lo marca como no reiniciable: requiere intervención humana.'].join('\n');
        let p: RestartProposal;
        try {
            p = await this.o.propose({
                position, tenantLabel: label, channelid: m.channelid, name: m.name, reason: safeLine(`${origin} - ${m.sourceError ?? 'stream caído'}`, 200)
            });
        } catch (err) {
            this.logger.error('Sentinel: no se pudo generar la propuesta de reinicio', { position, channelid: m.channelid, error: errorMessage(err) });
            return [...lines, `⚠️ No se pudo generar la propuesta de reinicio: ${safeLine(errorMessage(err))}`].join('\n');
        }
        lines.push(`🔐 Acción L1 ${p.reused ? 'ya propuesta' : 'propuesta'}: Tank reinicia SOLO este canal.`);
        if (p.cooldownRemainingMs > 0) {
            lines.push(`⏳ Cooldown activo: quedan ${Math.ceil(p.cooldownRemainingMs / 60_000)} min. Antes de eso solo Dirección puede forzarlo: CONFIRMAR ${p.code} OVERRIDE`);
        }
        lines.push(`Respondé *CONFIRMAR ${p.code}* (vence en ${Math.max(1, Math.ceil(p.expiresInMs / 60_000))} min) o CANCELAR ${p.code}.`);
        return lines.join('\n');
    }
}

function channelLabel(m: ChannelMatch): string {
    return `channelid ${m.channelid} · ${m.chnumber ?? 's/n'} · ${m.name}`;
}

export function streamLabel(m: ChannelMatch): string {
    const state = m.online === null ? 'estado sin dato' : m.online ? 'online' : 'offline';
    return `${state} · ${m.bitrateKbps === null ? 'bitrate sin dato' : `${m.bitrateKbps} kbps`}`;
}

function irdLabel(ird: IrdSummary | null): string {
    return ird?.available ? `IRD: ${ird.tunersLocked}/${ird.tunersTotal} tuners con señal` : 'IRD: sin datos ⚠️';
}

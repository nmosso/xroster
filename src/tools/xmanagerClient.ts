// Cliente HTTP M2M hacia el xManager de cada cabecera (REQ-2026-021 §6.2/§6.3). Superficie cerrada: diagnosticar y reiniciar 1 canal.
// Nada del cuerpo remoto se propaga sin pasar por la lista blanca de campos del contrato (higiene de secretos + terminología neutra).
import { safeLine } from '../core/text';
import { assertPosition } from './ssh';

export const DIAGNOSE_TIMEOUT_MS = 8000;
/** Mayor a los 10 s internos de xManager: un corte propio anterior reportaría falsos timeouts. */
export const RESTART_TIMEOUT_MS = 12_000;
export const MAX_MATCHES = 5;

export const DIAGNOSES = ['OK', 'CHANNEL_DISABLED', 'STREAM_DOWN', 'SOURCE_OR_IRD_DOWN', 'STREAMER_UNREACHABLE'] as const;
export type Diagnosis = (typeof DIAGNOSES)[number];

export interface ChannelMatch {
    channelid: number;
    chnumber: string | null;
    name: string;
    kind: string;
    active: boolean;
    online: boolean | null;
    bitrateKbps: number | null;
    sourceError: string | null;
    diagnosis: Diagnosis;
    restartable: boolean;
}

export interface IrdSummary {
    available: boolean;
    tunersTotal: number;
    tunersLocked: number;
}

export interface ChannelDiagnosis {
    ird: IrdSummary;
    matches: ChannelMatch[];
}

export interface ChannelQuery {
    channelid?: number;
    q?: string;
}

export type XManagerErrorKind = 'invalid_input' | 'not_configured' | 'timeout' | 'unreachable' | 'http' | 'invalid_response';

export class XManagerError extends Error {
    constructor(readonly kind: XManagerErrorKind, message: string, readonly status: number | null = null) {
        super(message);
        this.name = 'XManagerError';
    }
}

export interface XManagerClientOptions {
    /** null → fail-closed: ninguna llamada sale a la red. */
    apiKey: string | null;
    port: number;
    fetchImpl?: typeof fetch;
    diagnoseTimeoutMs?: number;
    restartTimeoutMs?: number;
}

const MAX_CHANNELID = 2_147_483_647;
const Q_MIN = 2;
const Q_MAX = 60;

const HTTP_TEXT: Record<number, string> = {
    400: 'solicitud inválida', 401: 'credencial rechazada', 403: 'credencial rechazada', 404: 'canal inexistente',
    409: 'canal deshabilitado o no reiniciable', 502: 'Servidor de Transmisión no disponible', 504: 'Servidor de Transmisión sin respuesta a tiempo'
};

export function isChannelId(v: unknown): v is number {
    return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_CHANNELID;
}

export function isChannelSearch(v: unknown): v is string {
    return typeof v === 'string' && v.trim().length >= Q_MIN && v.trim().length <= Q_MAX;
}

export class XManagerClient {
    constructor(private readonly o: XManagerClientOptions) {}

    async diagnose(position: string, query: ChannelQuery): Promise<ChannelDiagnosis> {
        const base = this.baseUrl(position);
        const params = new URLSearchParams();
        if (query.channelid !== undefined) {
            if (!isChannelId(query.channelid)) throw new XManagerError('invalid_input', 'channelid debe ser un entero positivo');
            params.set('channelid', String(query.channelid));
        } else {
            if (!isChannelSearch(query.q)) throw new XManagerError('invalid_input', `la búsqueda de canal debe tener entre ${Q_MIN} y ${Q_MAX} caracteres`);
            params.set('q', query.q.trim());
        }
        const body = await this.request(position, `${base}/v3/ops/channels/diagnose?${params.toString()}`, { method: 'GET' }, this.o.diagnoseTimeoutMs ?? DIAGNOSE_TIMEOUT_MS);
        return parseDiagnosis(body);
    }

    async restart(position: string, channelid: number, trace: { reason: string; workOrderId?: string }): Promise<{ channelid: number; name: string }> {
        const base = this.baseUrl(position);
        if (!isChannelId(channelid)) throw new XManagerError('invalid_input', 'channelid debe ser un entero positivo');
        const body = await this.request(position, `${base}/v3/ops/channels/${channelid}/restart`, {
            method: 'POST',
            body: JSON.stringify({ reason: safeLine(trace.reason, 200), requested_by: 'xroster:tank', ...(trace.workOrderId ? { work_order_id: trace.workOrderId } : {}) })
        }, this.o.restartTimeoutMs ?? RESTART_TIMEOUT_MS);
        if (body['success'] !== true || body['channelid'] !== channelid) throw invalidResponse();
        return { channelid, name: text(body['name']) ?? String(channelid) };
    }

    private baseUrl(position: string): string {
        return `http://100.64.${assertPosition(position)}.8:${this.o.port}`;
    }

    /** El plazo cubre conexión + cuerpo y se cumple aunque `fetch` ignore la señal. */
    private async request(position: string, url: string, init: RequestInit, timeoutMs: number): Promise<Record<string, unknown>> {
        if (!this.o.apiKey) throw new XManagerError('not_configured', 'XMANAGER_APIKEY no está configurada');
        const apikey = this.o.apiKey;
        const node = `xManager de ${assertPosition(position)}`;
        const ctrl = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new XManagerError('timeout', `${node} no respondió en ${Math.round(timeoutMs / 1000)} s`));
                ctrl.abort();
            }, timeoutMs);
        });
        const exchange = async (): Promise<Record<string, unknown>> => {
            let raw: string;
            try {
                const res = await (this.o.fetchImpl ?? fetch)(url, {
                    ...init, redirect: 'error', signal: ctrl.signal,
                    headers: { apikey, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) }
                });
                if (!res.ok) {
                    res.body?.cancel().catch(() => undefined);
                    throw new XManagerError('http', `${node} respondió ${res.status}${HTTP_TEXT[res.status] ? ` (${HTTP_TEXT[res.status]})` : ''}`, res.status);
                }
                raw = await res.text();
            } catch (err) {
                if (err instanceof XManagerError) throw err;
                throw new XManagerError('unreachable', `${node} inalcanzable`);
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(raw);
            } catch {
                throw invalidResponse();
            }
            if (!isObject(parsed)) throw invalidResponse();
            return parsed;
        };
        try {
            return await Promise.race([exchange(), deadline]);
        } finally {
            clearTimeout(timer);
        }
    }
}

const invalidResponse = (): XManagerError => new XManagerError('invalid_response', 'xManager devolvió una respuesta fuera de contrato');
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number' ? safeLine(String(v), 80) || null : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);

function parseDiagnosis(body: Record<string, unknown>): ChannelDiagnosis {
    const matches = body['matches'];
    if (body['success'] !== true || !Array.isArray(matches)) throw invalidResponse();
    const ird = isObject(body['ird_summary']) ? body['ird_summary'] : {};
    return {
        ird: { available: ird['available'] === true, tunersTotal: count(ird['tuners_total']), tunersLocked: count(ird['tuners_locked']) },
        matches: matches.slice(0, MAX_MATCHES).map(parseMatch)
    };
}

function parseMatch(m: unknown): ChannelMatch {
    if (!isObject(m) || !isChannelId(m['channelid'])) throw invalidResponse();
    const diagnosis = DIAGNOSES.find((d) => d === m['diagnosis']);
    if (!diagnosis) throw invalidResponse();
    const s = isObject(m['stream_status']) ? m['stream_status'] : {};
    return {
        channelid: m['channelid'], chnumber: text(m['chnumber']), name: text(m['name']) ?? `canal ${m['channelid']}`, kind: text(m['kind']) ?? 'desconocido',
        active: m['active'] === true, online: typeof s['online'] === 'boolean' ? s['online'] : null,
        bitrateKbps: typeof s['bitrate_kbps'] === 'number' && Number.isFinite(s['bitrate_kbps']) ? Math.round(s['bitrate_kbps']) : null,
        sourceError: text(s['source_error']), diagnosis, restartable: m['restartable'] === true
    };
}

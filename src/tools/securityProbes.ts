// Probes de superficie expuesta de Cerverus (REQ-2026-016 T-01 · RF-05): TLS, /internal/ = 403, permisos del .env y rol RO de BD.
// Solo lectura, módulos nativos y dependencias inyectables. Un probe que no puede evaluar (timeout, red, SQL) rechaza: no es un "ok".
import { stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { connect } from 'node:tls';
import type { JsonObject } from '../db/store';
import type { Queryable } from '../db/tenantsRepo';

export type ProbeId = 'tls' | 'internal_403' | 'env_perms' | 'db_role';

export interface ProbeResult {
    probe: ProbeId;
    status: 'ok' | 'finding' | 'skipped';
    severity: 'critical' | 'high' | null;
    detail: string;
    metrics: JsonObject;
}

export interface SecurityProbes {
    tls(): Promise<ProbeResult>;
    internal(): Promise<ProbeResult>;
    envPerms(): Promise<ProbeResult>;
    dbRole(): Promise<ProbeResult>;
}

export type FetchCert = (host: string, port: number, timeoutMs: number) => Promise<{ validTo: Date }>;

export interface SecurityProbesOptions {
    /** `host[:puerto]`; null = omitido. */
    tlsHost: string | null;
    tlsMinDays: number;
    /** URL externa bajo /internal/ que debe responder 403; null = omitido. */
    internalCheckUrl: string | null;
    envFilePath: string | null;
    /** Pool de PG_XSERVER_RO_URL. */
    db: Queryable;
    fetchImpl?: typeof fetch;
    fetchCert?: FetchCert;
    statMode?: (path: string) => Promise<number>;
    platform?: NodeJS.Platform;
    clock?: () => Date;
    timeoutMs?: number;
}

const DAY_MS = 86_400_000;
const DEFAULT_TIMEOUT_MS = 8000;
/** Códigos de node:tls cuando el certificado no supera la verificación (a diferencia de un fallo de red). */
const CERT_REJECTED = /^CERT_|SELF_SIGNED|^UNABLE_TO_(VERIFY|GET_ISSUER)|^ERR_TLS_CERT_ALTNAME_INVALID$/;

/** `host[:puerto]` (443 por defecto); null si no es válido. */
export function parseTlsHost(raw: string): { host: string; port: number } | null {
    const m = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}))(?::(\d{1,5}))?$/.exec(raw);
    if (!m) return null;
    const port = m[2] === undefined ? 443 : Number(m[2]);
    return port >= 1 && port <= 65_535 ? { host: m[1]!, port } : null;
}

// Incluye privilegios a nivel de columna: un GRANT UPDATE(col) también es escritura.
const DB_ROLE_SQL = `SELECT current_user AS role,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super,
       has_any_column_privilege(current_user, 'public.tenants', 'INSERT') AS can_insert,
       has_any_column_privilege(current_user, 'public.tenants', 'UPDATE') AS can_update,
       has_table_privilege(current_user, 'public.tenants', 'DELETE') AS can_delete,
       has_table_privilege(current_user, 'public.tenants', 'TRUNCATE') AS can_truncate`;
const WRITE_FLAGS: Record<string, string> = {
    is_super: 'SUPERUSER', can_insert: 'INSERT', can_update: 'UPDATE', can_delete: 'DELETE', can_truncate: 'TRUNCATE'
};

export function createSecurityProbes(o: SecurityProbesOptions): SecurityProbes {
    const clock = o.clock ?? (() => new Date());
    const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const platform = o.platform ?? process.platform;
    const fetchImpl = o.fetchImpl ?? fetch;
    const fetchCert = o.fetchCert ?? nativeFetchCert;
    const statMode = o.statMode ?? (async (p: string) => (await stat(p)).mode);

    return {
        async tls() {
            if (!o.tlsHost) return skipped('tls', 'CERVERUS_TLS_HOST sin configurar');
            const target = parseTlsHost(o.tlsHost);
            if (!target) throw new Error(`CERVERUS_TLS_HOST inválido: ${o.tlsHost.slice(0, 80)}`);
            let validTo: Date;
            try {
                ({ validTo } = await withTimeout('TLS', timeoutMs, () => fetchCert(target.host, target.port, timeoutMs)));
            } catch (err) {
                const code = String((err as NodeJS.ErrnoException).code ?? '');
                if (!CERT_REJECTED.test(code)) throw err;
                return finding('tls', 'critical', `certificado TLS de ${o.tlsHost} rechazado por la verificación (${code})`, { host: o.tlsHost, error_code: code });
            }
            const days = Math.floor((validTo.getTime() - clock().getTime()) / DAY_MS);
            const metrics = { host: o.tlsHost, days_left: days, valid_to: validTo.toISOString() };
            if (days < 0) return finding('tls', 'critical', `certificado TLS de ${o.tlsHost} vencido`, metrics);
            if (days < o.tlsMinDays) return finding('tls', 'high', `certificado TLS de ${o.tlsHost} vence en ${days} días (mínimo ${o.tlsMinDays})`, metrics);
            return ok('tls', `certificado TLS vigente (${days} días)`, metrics);
        },
        async internal() {
            const url = o.internalCheckUrl;
            if (!url) return skipped('internal_403', 'CERVERUS_INTERNAL_CHECK_URL sin configurar');
            const res = await withTimeout('/internal/', timeoutMs, () =>
                fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }));
            void res.body?.cancel().catch(() => undefined);
            const metrics = { url, http_status: res.status };
            return res.status === 403
                ? ok('internal_403', '/internal/ bloqueado (403)', metrics)
                : finding('internal_403', 'critical', `/internal/ responde ${res.status} desde el exterior (esperado 403)`, metrics);
        },
        async envPerms() {
            if (!o.envFilePath) return skipped('env_perms', 'archivo de entorno no definido');
            if (platform === 'win32') return skipped('env_perms', 'permisos POSIX no aplican en Windows');
            let mode: number;
            try {
                mode = (await statMode(o.envFilePath)) & 0o777;
            } catch (err) {
                // En el contenedor las variables llegan por env_file: el archivo no existe y no hay nada que auditar.
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') return skipped('env_perms', 'archivo de entorno no presente');
                throw err;
            }
            const octal = `0${mode.toString(8).padStart(3, '0')}`;
            return (mode & 0o077) !== 0
                ? finding('env_perms', 'high', `permisos inseguros ${octal} en el archivo de entorno (esperado 0600)`, { mode: octal })
                : ok('env_perms', `permisos ${octal}`, { mode: octal });
        },
        async dbRole() {
            const { rows } = await withTimeout('BD RO', timeoutMs, () => o.db.query(DB_ROLE_SQL));
            const row = rows[0] as Record<string, unknown> | undefined;
            if (!row) throw new Error('verificación del rol de BD sin respuesta');
            const role = String(row['role'] ?? 'desconocido');
            const excess = Object.entries(WRITE_FLAGS).filter(([k]) => row[k] === true).map(([, label]) => label);
            return excess.length > 0
                ? finding('db_role', 'high', `el rol ${role} de PG_XSERVER_RO_URL tiene privilegios excesivos sobre public.tenants: ${excess.join(', ')}`, { role, excess })
                : ok('db_role', `rol ${role} de solo lectura`, { role });
        }
    };
}

function ok(probe: ProbeId, detail: string, metrics: JsonObject): ProbeResult {
    return { probe, status: 'ok', severity: null, detail, metrics };
}

function skipped(probe: ProbeId, detail: string): ProbeResult {
    return { probe, status: 'skipped', severity: null, detail, metrics: {} };
}

function finding(probe: ProbeId, severity: 'critical' | 'high', detail: string, metrics: JsonObject): ProbeResult {
    return { probe, status: 'finding', severity, detail, metrics };
}

async function withTimeout<T>(label: string, ms: number, fn: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            fn(),
            new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${label}: timeout de ${ms} ms`)), ms); })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Lee el vencimiento del certificado con verificación completa de cadena y nombre (rechazos → CERT_REJECTED). */
const nativeFetchCert: FetchCert = (host, port, timeoutMs) =>
    new Promise((resolve, reject) => {
        const socket = connect({ host, port, ...(isIP(host) ? {} : { servername: host }) });
        const fail = (err: Error): void => { socket.destroy(); reject(err); };
        socket.setTimeout(timeoutMs, () => fail(new Error(`TLS: timeout de ${timeoutMs} ms`)));
        socket.once('error', fail);
        socket.once('close', () => reject(new Error('TLS: conexión cerrada antes del handshake')));
        socket.once('secureConnect', () => {
            const validTo = new Date(socket.getPeerCertificate().valid_to ?? '');
            if (Number.isNaN(validTo.getTime())) fail(new Error('TLS: certificado sin fecha de vencimiento legible'));
            else resolve({ validTo });
            socket.destroy();
        });
    });

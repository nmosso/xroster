// T-01 (REQ-2026-016 RF-05 · §5): probes nativos inyectables de Cerverus (OK, falla, omitido, timeout) y variables CERVERUS_*.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { ConfigError, loadConfig } from '../src/config';
import { createSecurityProbes, parseTlsHost, type SecurityProbesOptions } from '../src/tools/securityProbes';
import { VALID_ENV, fixedClock } from './helpers';

const DAY = 86_400_000;
const clock = fixedClock('2026-11-30T10:30:00Z');
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

const build = (over: Partial<SecurityProbesOptions> = {}) => createSecurityProbes({
    tlsHost: null, tlsMinDays: 15, internalCheckUrl: null, envFilePath: null, db: { async query() { return { rows: [] }; } }, clock: clock.clock, timeoutMs: 30, ...over
});
const certIn = (days: number) => async () => ({ validTo: new Date(clock.nowMs() + days * DAY) });
const http = (status: number): typeof fetch => (async () => new Response('', { status })) as typeof fetch;
const ROLE = { role: 'xroster_ro', is_super: false, can_insert: false, can_update: false, can_delete: false, can_truncate: false };
const db = (row: Record<string, unknown>) => ({ async query() { return { rows: [row] }; } });

test('tls: omitido sin host; 10 días → hallazgo; 15 días → ok; vencido → crítico', async () => {
    assert.equal((await build().tls()).status, 'skipped');
    const at = (days: number) => build({ tlsHost: 'roster.xisrv.xyz:8443', fetchCert: certIn(days) }).tls();
    const soon = await at(10);
    assert.equal(soon.status, 'finding');
    assert.equal(soon.severity, 'high');
    assert.match(soon.detail, /roster\.xisrv\.xyz:8443.*10 días/);
    assert.equal(soon.metrics['days_left'], 10);
    assert.equal((await at(15)).status, 'ok');
    const expired = await at(-1);
    assert.deepEqual([expired.status, expired.severity], ['finding', 'critical']);
});

test('tls: host y puerto se interpretan; puerto por defecto 443', async () => {
    assert.deepEqual(parseTlsHost('roster.xisrv.xyz:8443'), { host: 'roster.xisrv.xyz', port: 8443 });
    assert.deepEqual(parseTlsHost('roster.xisrv.xyz'), { host: 'roster.xisrv.xyz', port: 443 });
    for (const bad of ['', 'https://x', 'a b', 'x:0', 'x:99999', 'x:abc']) assert.equal(parseTlsHost(bad), null, bad);
});

test('tls: timeout y error de conexión rechazan (L3)', async () => {
    await assert.rejects(build({ tlsHost: 'x:8443', fetchCert: () => never() }).tls(), /timeout/);
    await assert.rejects(build({ tlsHost: 'x:8443', fetchCert: async () => { throw new Error('ECONNREFUSED'); } }).tls(), /ECONNREFUSED/);
});

test('tls: certificado rechazado por la verificación (vencido, no confiable, otro nombre) → hallazgo crítico', async () => {
    for (const code of ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
        const r = await build({ tlsHost: 'x:8443', fetchCert: async () => { throw Object.assign(new Error('rechazado'), { code }); } }).tls();
        assert.deepEqual([r.status, r.severity], ['finding', 'critical'], code);
        assert.match(r.detail, new RegExp(code));
    }
});

test('tls nativo: un puerto sin TLS rechaza sin colgarse', async () => {
    const server: Server = createServer((_q, r) => r.end());
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
    try {
        await assert.rejects(build({ tlsHost: `127.0.0.1:${port}`, timeoutMs: 3000 }).tls());
    } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
    }
});

test('internal_403: omitido sin URL; 403 → ok; 200 → crítico; no sigue redirecciones', async () => {
    const URL_ = 'https://roster.xisrv.xyz:8443/internal/whatsapp/webhook';
    assert.equal((await build().internal()).status, 'skipped');
    assert.equal((await build({ internalCheckUrl: URL_, fetchImpl: http(403) }).internal()).status, 'ok');
    const open = await build({ internalCheckUrl: URL_, fetchImpl: http(200) }).internal();
    assert.deepEqual([open.status, open.severity], ['finding', 'critical']);
    assert.match(open.detail, /200/);
    let init: RequestInit | undefined;
    await build({ internalCheckUrl: URL_, fetchImpl: (async (_u: unknown, i?: RequestInit) => { init = i; return new Response(null, { status: 403 }); }) as typeof fetch }).internal();
    assert.equal(init?.redirect, 'manual');
});

test('internal_403: timeout rechaza (L3)', async () => {
    await assert.rejects(build({ internalCheckUrl: 'https://x/internal/', fetchImpl: (() => never()) as typeof fetch }).internal(), /timeout/);
});

test('env_perms: 0600 → ok; 0644 → hallazgo; Windows, sin ruta o archivo inexistente → omitido', async () => {
    const at = (mode: number, platform: NodeJS.Platform = 'linux') => build({ envFilePath: '/x/.env.roster', platform, statMode: async () => mode }).envPerms();
    assert.equal((await at(0o100600)).status, 'ok');
    const bad = await at(0o100644);
    assert.deepEqual([bad.status, bad.severity], ['finding', 'high']);
    assert.match(bad.detail, /0644/);
    assert.equal((await at(0o100640)).status, 'finding');
    assert.equal((await at(0o100666, 'win32')).status, 'skipped');
    assert.equal((await build().envPerms()).status, 'skipped');
    const missing = build({ envFilePath: '/x/.env', platform: 'linux', statMode: async () => { throw Object.assign(new Error('no existe'), { code: 'ENOENT' }); } });
    assert.equal((await missing.envPerms()).status, 'skipped');
    const denied = build({ envFilePath: '/x/.env', platform: 'linux', statMode: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } });
    await assert.rejects(denied.envPerms(), /EACCES/);
});

test('db_role: rol RO → ok; cualquier privilegio de escritura o superusuario → hallazgo', async () => {
    assert.equal((await build({ db: db(ROLE) }).dbRole()).status, 'ok');
    for (const k of ['can_insert', 'can_update', 'can_delete', 'can_truncate', 'is_super']) {
        const r = await build({ db: db({ ...ROLE, [k]: true }) }).dbRole();
        assert.deepEqual([r.status, r.severity], ['finding', 'high'], k);
        assert.match(r.detail, /xroster_ro/);
    }
});

test('db_role: solo lectura parametrizada; sin filas, error o timeout rechazan (L3)', async () => {
    let sql = '';
    await build({ db: { async query(s: string) { sql = s; return { rows: [ROLE] }; } } }).dbRole();
    assert.match(sql, /^\s*SELECT/i);
    assert.match(sql, /public\.tenants/);
    await assert.rejects(build().dbRole(), /sin respuesta/);
    await assert.rejects(build({ db: { query: () => never() } }).dbRole(), /timeout/);
});

test('config CERVERUS_*: defaults, overrides y validación', () => {
    const c = loadConfig(VALID_ENV).cerverus;
    assert.deepEqual([c.tlsHost, c.tlsMinDays, c.internalCheckUrl, c.authFailThreshold, c.authP0Threshold], [null, 15, null, 10, 20]);
    const o = loadConfig({
        ...VALID_ENV, CERVERUS_TLS_HOST: 'roster.xisrv.xyz:8443', CERVERUS_TLS_MIN_DAYS: '30',
        CERVERUS_INTERNAL_CHECK_URL: 'https://roster.xisrv.xyz:8443/internal/whatsapp/webhook', CERVERUS_AUTH_FAIL_THRESHOLD: '5', CERVERUS_AUTH_P0_THRESHOLD: '8',
        XROSTER_ENV_FILE: '/etc/xroster.env'
    }).cerverus;
    assert.deepEqual([o.tlsHost, o.tlsMinDays, o.authFailThreshold, o.authP0Threshold, o.envFilePath], ['roster.xisrv.xyz:8443', 30, 5, 8, '/etc/xroster.env']);
    const bad = (over: Record<string, string>) => assert.throws(() => loadConfig({ ...VALID_ENV, ...over }), (e: unknown) =>
        e instanceof ConfigError && e.message.includes(Object.keys(over)[0]!));
    bad({ CERVERUS_TLS_HOST: 'https://x' });
    bad({ CERVERUS_INTERNAL_CHECK_URL: 'ftp://x' });
    bad({ CERVERUS_TLS_MIN_DAYS: '0' });
    bad({ CERVERUS_AUTH_P0_THRESHOLD: '5', CERVERUS_AUTH_FAIL_THRESHOLD: '10' });
});

test('.env.example documenta las variables CERVERUS_*', () => {
    const example = readFileSync(join(__dirname, '..', '.env.example'), 'utf8');
    for (const k of ['TLS_HOST=', 'TLS_MIN_DAYS=15', 'INTERNAL_CHECK_URL=', 'AUTH_FAIL_THRESHOLD=10', 'AUTH_P0_THRESHOLD=20']) {
        assert.match(example, new RegExp(`^CERVERUS_${k}$`, 'm'), k);
    }
});

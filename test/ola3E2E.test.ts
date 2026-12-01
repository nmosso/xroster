// T-06 (REQ-2026-016 §6.2): flujo E2E colaborativo sobre createApp real (en memoria, sin red ni PG) y cableado de las rutinas de Ola 3.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { MemoryRosterStore } from '../src/db/memoryStore';
import type { ProbeId, ProbeResult, SecurityProbes } from '../src/tools/securityProbes';
import { scriptedRunner, VALID_ENV } from './helpers';

const PASSWORD = 'pw-123456';
const FORBIDDEN = ['as', 'tra'].join('');
const tick = () => new Promise((r) => setImmediate(r));

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'xroster-e2e-'));
    dirs.push(dir);
    const store = new MemoryRosterStore();
    const sent: string[] = [];
    const llm = { calls: 0 };
    const redis = { down: ['streamer'] as string[] };
    const sshState = { fail: false };
    const runner = scriptedRunner((c) => {
        if (c.cmd === 'claude') { llm.calls++; return { code: 1 }; }
        if (c.cmd !== 'ssh') return { code: 0 };
        const cmd = c.args.join(' ');
        if (sshState.fail) throw new Error('ssh roto');
        if (cmd.includes('restart')) { redis.down = []; return { code: 0 }; }
        return redis.down.length > 0 ? { code: 3, stdout: 'failed' } : { code: 0, stdout: 'active' };
    });
    const results: Partial<Record<ProbeId, ProbeResult | Error>> = {};
    const probe = (id: ProbeId) => async (): Promise<ProbeResult> => {
        const r = results[id] ?? { probe: id, status: 'ok' as const, severity: null, detail: 'en norma', metrics: {} };
        if (r instanceof Error) throw r;
        return r;
    };
    const securityProbes: SecurityProbes = { tls: probe('tls'), internal: probe('internal_403'), envPerms: probe('env_perms'), dbRole: probe('db_role') };
    const app = createApp(loadConfig({
        ...VALID_ENV, PORT: '0', SENTINEL_POLL_MS: '3600000', SENTINEL_VM_GRACE_MS: '0', ROSTER_WEB_PASSWORD: PASSWORD, ROSTER_SESSION_SECRET: 'z'.repeat(64),
        XPLANNING_LOCAL_DIR: join(dir, 'xPlanning')
    }), {
        store, runner, securityProbes, webStaticDir: null,
        redis: {
            async scan() { return ['0', ['monitoring:tenant:43']]; },
            async hgetall() {
                const now = Math.floor(Date.now() / 1000);
                return Object.fromEntries(['proxmox', 'xmanager', 'multicast', 'streamer'].map((n) => [`${n}_ts`, String(now - (redis.down.includes(n) ? 900 : 5))]));
            },
            async quit() { return 'OK'; }
        },
        tenantsDb: {
            async query(sql: string) {
                if (sql.includes('incident_tickets')) return { rows: [{ open: 3, critical: 1 }] };
                return { rows: [{ tenantid: 'server43', name: 'Norte', position: '43', status: 'enabled', options: {}, exact: true }] };
            },
            async end() {}
        },
        fetchImpl: (async (_u: string | URL, init?: RequestInit) => {
            if (init?.body) sent.push(String((JSON.parse(String(init.body)) as { text?: string }).text));
            return new Response('{}', { status: 200 });
        }) as typeof fetch,
        geminiClient: { models: { async generateContent() { llm.calls++; return { text: 'x' }; } } }
    });
    const port = await app.start();
    const base = `http://127.0.0.1:${port}`;
    const login = (password: string) => fetch(`${base}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'admin', password })
    });
    const run = (agent: string, routine: string) => app.orgCore.scheduler.runNow(agent, routine);
    return { app, store, sent, llm, redis, runner, results, sshState, base, login, run };
}

test('E2E: Sentinel → Tank → Cerverus → RiskGate → Humano → Atlas → digest de Jarvis (0 tokens)', async () => {
    const h = await harness();
    const { orgCore: core } = h.app;
    try {
        // 1. Sentinel detecta la caída y abre la orden a Tank.
        await h.app.sentinel.tick();
        const [wo] = await core.workOrders.list({ assignedTo: 'tank', limit: 10 });
        assert.deepEqual([wo?.created_by, wo?.status, wo?.payload['component']], ['sentinel', 'open', 'streamer']);

        // 2. Tank reclama, diagnostica L0 y propone; 3. Cerverus dictamina al crearse la solicitud HIGH.
        const pickup = await h.run('tank', 'work-order-pickup');
        assert.equal(pickup.status, 'ok', pickup.summary ?? '');
        const [rk] = await core.stores.riskApprovals.list({ limit: 5 });
        assert.deepEqual([rk?.risk_level, rk?.status, rk?.work_order_id, rk?.security_review?.reviewer, rk?.security_review?.verdict],
            ['HIGH', 'pending', wo!.id, 'cerverus', 'PASS']);
        assert.equal((await core.workOrders.get(wo!.code))!.order.status, 'awaiting_risk_approval');
        const restarts = () => h.runner.calls.filter((c) => c.cmd === 'ssh' && c.args.join(' ').includes('restart')).length;
        assert.equal(restarts(), 0);
        assert.ok(h.sent.some((m) => m.includes(rk!.code) && /HIGH/.test(m) && /PASS/.test(m)));

        // 4. El Humano confirma desde cpanel-roster: recién ahí se ejecuta, una sola vez.
        const cookie = ((await h.login(PASSWORD)).headers.get('set-cookie') ?? '').split(';')[0]!;
        const res = await fetch(`${h.base}/api/v2/risk-approvals/${rk!.code}/confirm`, {
            method: 'POST', headers: { 'content-type': 'application/json', origin: h.base, cookie }, body: '{}'
        });
        assert.equal(res.status, 200);
        assert.equal(((await res.json()) as { outcome: string }).outcome, 'executed');
        assert.equal(restarts(), 1);

        // 5. Sentinel confirma la recuperación; Atlas cierra con evidencia y registra el corte.
        await h.app.sentinel.tick();
        const triage = await h.run('atlas', 'work-orders-triage');
        assert.equal(triage.status, 'ok', triage.summary ?? '');
        const detail = (await core.workOrders.get(wo!.code))!;
        assert.deepEqual([detail.order.status, detail.order.result?.['verified_by']], ['done', 'atlas']);
        assert.deepEqual(detail.events.map((e) => `${e.actor_id}:${e.event_type}`), [
            'sentinel:created', 'tank:claimed', 'tank:comment', 'tank:risk_requested', 'cerverus:security_review', 'tank:status_changed',
            'sentinel:comment', 'atlas:closed'
        ]);
        await h.run('cerverus', 'tls-and-exposure-audit');
        assert.equal((await h.run('atlas', 'sla-and-backlog-audit')).status, 'ok');
        const audit = JSON.parse((await h.store.getFlag('atlas_last_audit'))!) as Record<string, unknown>;
        assert.deepEqual([audit['closed_24h'], audit['risk_confirmed_24h'], audit['active'], audit['tickets']], [1, 1, 0, { open: 3, critical: 1 }]);

        // 6. Jarvis lo consolida todo en el digest.
        const digest = await h.run('jarvis', 'daily-executive-digest');
        assert.equal(digest.status, 'ok', digest.summary ?? '');
        const m = h.sent.at(-1)!;
        assert.ok(m.split('\n').length <= 15, `${m.split('\n').length} líneas`);
        assert.match(m, /cerradas 24h 1/);
        assert.match(m, /Atlas \(\d\d:\d\d\): activas 0.*tickets 3 \(1 crítico\)/);
        assert.match(m, /Cerverus \(\d\d:\d\d\): ✅ superficie en norma/);
        assert.match(m, /Risk Gate: sin pendientes/);

        const runs = await core.stores.routineRuns.list({ limit: 50 });
        assert.ok(runs.every((r) => !r.llm_invoked && r.tokens_used === 0));
        assert.equal(h.llm.calls, 0);
        for (const s of h.sent) assert.doesNotMatch(s, new RegExp(FORBIDDEN, 'i'));
    } finally {
        await h.app.stop();
    }
});

test('cableado: todas las rutinas de Atlas, Tank, Shikamaru y Cerverus del ROLE.md quedan registradas', async () => {
    const h = await harness();
    try {
        for (const agent of ['atlas', 'tank', 'shikamaru', 'cerverus'] as const) {
            for (const r of h.app.orgCore.org.roles[agent].routines) {
                const run = await h.run(agent, r.id); // lanza si no hay implementación registrada
                assert.equal(run.agent_id, agent);
            }
        }
    } finally {
        await h.app.stop();
    }
});

test('RF-07 cableado: en reposo ninguna rutina de Ola 3 invoca al LLM', async () => {
    const h = await harness();
    h.redis.down = [];
    try {
        for (const [agent, routine] of [['atlas', 'work-orders-triage'], ['tank', 'work-order-pickup'], ['tank', 'preventive-headend-check'],
            ['shikamaru', 'headroom-architecture-review'], ['cerverus', 'auth-and-l2-sentinel'], ['cerverus', 'tls-and-exposure-audit']] as const) {
            const r = await h.run(agent, routine);
            assert.deepEqual([r.status, r.llm_invoked, r.tokens_used], ['skipped_no_work', false, 0], `${agent}/${routine}`);
        }
        assert.equal(h.llm.calls, 0);
    } finally {
        await h.app.stop();
    }
});

test('cableado: los fallos de login reales de cpanel-roster llegan a Cerverus', async () => {
    const h = await harness();
    try {
        const statuses: number[] = [];
        for (let i = 0; i < 8; i++) statuses.push((await h.login('incorrecta')).status);
        assert.deepEqual([statuses.filter((s) => s === 401).length, statuses.filter((s) => s === 429).length], [5, 3]);
        assert.equal((await h.run('cerverus', 'auth-and-l2-sentinel')).status, 'ok');
        const [wo] = await h.app.orgCore.workOrders.list({ payload: { source: 'cerverus', kind: 'auth_failures' }, limit: 5 });
        assert.equal(wo?.assigned_to, 'tank');
    } finally {
        await h.app.stop();
    }
});

test('cableado: un intento L2 bloqueado escala P0 al War Room', async () => {
    const h = await harness();
    try {
        assert.throws(() => h.app.orgCore.registry.authorize('tank', 'db.destructive_sql'));
        await tick();
        assert.equal((await h.run('cerverus', 'auth-and-l2-sentinel')).status, 'ok');
        assert.match(h.sent.at(-1)!, /P0 de seguridad/);
    } finally {
        await h.app.stop();
    }
});

test('L3: timeout de probe y error de SSH quedan en routine_runs como error y el scheduler continúa', async () => {
    const h = await harness();
    try {
        h.results.tls = new Error('TLS: timeout de 8000 ms');
        assert.equal((await h.run('cerverus', 'tls-and-exposure-audit')).status, 'error');
        await h.app.sentinel.tick();
        h.sshState.fail = true;
        assert.equal((await h.run('tank', 'work-order-pickup')).status, 'error');
        h.sshState.fail = false;
        h.results.tls = undefined;
        assert.equal((await h.run('tank', 'work-order-pickup')).status, 'ok');
        assert.equal((await h.run('cerverus', 'tls-and-exposure-audit')).status, 'skipped_no_work');
    } finally {
        await h.app.stop();
    }
});

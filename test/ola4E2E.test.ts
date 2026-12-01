// T-04 (REQ-2026-017 §7): E2E de Ola 4 sobre createApp real (en memoria, Semaphore simulado por fetch) y cableado de los 8 funcionarios.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { MemoryRosterStore } from '../src/db/memoryStore';
import type { ProbeResult, SecurityProbes } from '../src/tools/securityProbes';
import { scriptedRunner, VALID_ENV } from './helpers';

const PASSWORD = 'pw-123456';
const TOKEN = 'token-ficticio-e2e';
const FORBIDDEN = ['as', 'tra'].join('');
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function harness(env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'xroster-e2e4-'));
    dirs.push(dir);
    const store = new MemoryRosterStore();
    const sent: string[] = [];
    const logs: string[] = [];
    const llm = { calls: 0 };
    const sem = { posts: [] as Record<string, unknown>[], auth: new Set<string>(), statuses: ['success'], smoke: 200, down: false };
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const log = (m: string, meta?: object) => { logs.push(m + JSON.stringify(meta ?? {})); };
    const probe = (id: ProbeResult['probe']) => async (): Promise<ProbeResult> => ({ probe: id, status: 'ok', severity: null, detail: 'en norma', metrics: {} });
    const securityProbes: SecurityProbes = { tls: probe('tls'), internal: probe('internal_403'), envPerms: probe('env_perms'), dbRole: probe('db_role') };
    const app = createApp(loadConfig({
        ...VALID_ENV, PORT: '0', SENTINEL_POLL_MS: '3600000', ROSTER_WEB_PASSWORD: PASSWORD, ROSTER_SESSION_SECRET: 'z'.repeat(64), XPLANNING_LOCAL_DIR: join(dir, 'xPlanning'),
        SEMAPHORE_URL: 'http://sem:3000', SEMAPHORE_API_TOKEN: TOKEN, ...env
    }), {
        store, securityProbes, webStaticDir: null, skipperPollMs: 1, logger: { info: log, warn: log, error: log },
        runner: scriptedRunner((c) => { if (c.cmd === 'claude') llm.calls++; return { code: 1 }; }),
        redis: { async scan() { return ['0', []]; }, async hgetall() { return {}; }, async quit() { return 'OK'; } },
        tenantsDb: { async query(sql: string) { return { rows: sql.includes('incident_tickets') ? [{ open: 0, critical: 0 }] : [] }; }, async end() {} },
        fetchImpl: (async (u: string | URL, init?: RequestInit) => {
            const url = String(u);
            if (url === 'http://app/health') return new Response('', { status: sem.smoke });
            if (!url.startsWith('http://sem:3000')) {
                if (init?.body) sent.push(String((JSON.parse(String(init.body)) as { text?: string }).text));
                return new Response('{}', { status: 200 });
            }
            if (sem.down) throw new Error('connect ETIMEDOUT');
            sem.auth.add(String((init?.headers as Record<string, string>)['authorization']));
            if (init?.method === 'POST') { sem.posts.push(JSON.parse(String(init.body)) as Record<string, unknown>); return json({ id: 501, status: 'waiting' }, 201); }
            const tpl = /templates\/(\d+)$/.exec(url);
            if (tpl) return json({ id: Number(tpl[1]), project_id: 1, name: '1: xManager Limited', playbook: 'tools/deploy_xmanager.yml' });
            if (url.endsWith('/tasks/last')) return json([]);
            if (url.endsWith('/output')) return json([{ output: `PLAY RECAP ${FORBIDDEN} token=${TOKEN}` }]);
            return json({ id: 501, status: sem.statuses.length > 1 ? sem.statuses.shift() : sem.statuses[0] });
        }) as typeof fetch,
        geminiClient: { models: { async generateContent() { llm.calls++; return { text: 'x' }; } } }
    });
    const base = `http://127.0.0.1:${await app.start()}`;
    const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'admin', password: PASSWORD }) });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const confirm = async (code: string, body: object = {}) => {
        const res = await fetch(`${base}/api/v2/risk-approvals/${code}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie }, body: JSON.stringify(body) });
        return { status: res.status, body: (await res.json()) as { outcome?: string; error?: string } };
    };
    const core = app.orgCore;
    const run = (agent: string, routine: string) => core.scheduler.runNow(agent, routine);
    /** Orden sin asignar al especialista: Atlas la deriva a Skipper por su kind. */
    const release = async (over: Record<string, unknown> = {}) => {
        const wo = await core.workOrders.create({
            createdBy: 'jarvis', assignedTo: 'atlas', title: 'Release xManager 2.1',
            payload: { kind: 'release', project_id: 1, template_id: 13, rollback_template_id: 13, previous_ref: 'v2.0', smoke_test_url: 'http://app/health',
                rollback_plan: 'Redesplegar la referencia v2.0 con el mismo template y verificar salud', ...over }
        });
        assert.equal((await run('atlas', 'work-orders-triage')).status, 'ok');
        const check = await run('skipper', 'release-queue-check');
        assert.equal(check.status, 'ok', check.summary ?? '');
        return wo;
    };
    const pending = async (tool: string) => (await core.stores.riskApprovals.list({ status: 'pending', limit: 10 })).find((a) => a.tool_id === tool);
    const order = async (code: string) => (await core.workOrders.get(code))!;
    let seq = 0;
    const say = async (text: string): Promise<string> => {
        const r = await app.jarvis.handle({
            message_id: `W${++seq}`, group_id: VALID_ENV['WHATSAPP_COMMAND_GROUP_ID']!, sender_phone: '5491122334455', sender_name: 'Op', from_me: false, text, timestamp: 1
        });
        assert.equal(r.status, 'ok', r.reply);
        return r.reply!;
    };
    const overviewAgents = async () => {
        const res = await fetch(`${base}/api/overview`, { headers: { cookie } });
        return ((await res.json()) as { agents: { name: string; active: boolean }[] }).agents;
    };
    return { app, core, store, sent, logs, llm, sem, confirm, run, release, pending, order, say, overviewAgents };
}

/** Nada de lo emitido o persistido contiene el token ni el término restringido. */
async function assertClean(h: Awaited<ReturnType<typeof harness>>, code: string) {
    const all = JSON.stringify([h.sent, h.logs, await h.order(code), await h.core.stores.riskApprovals.list({ limit: 50 }), await h.core.stores.routineRuns.list({ limit: 50 }), await h.store.getFlag('skipper_last_release')]);
    assert.ok(!all.includes(TOKEN));
    assert.doesNotMatch(all, new RegExp(FORBIDDEN, 'i'));
    assert.equal(h.llm.calls, 0);
    assert.ok((await h.core.stores.routineRuns.list({ limit: 50 })).every((r) => !r.llm_invoked && r.tokens_used === 0));
}

test('E2E real: Jarvis → Atlas → Skipper → Cerverus → Humano → Semaphore → smoke → done → digest', async () => {
    const h = await harness({ SKIPPER_DRY_RUN: 'false' });
    try {
        const wo = await h.release();
        const rk = (await h.pending('deploy.execute'))!;
        assert.deepEqual([rk.risk_level, rk.security_review?.verdict, (await h.order(wo.code)).order.status], ['HIGH', 'PASS', 'awaiting_risk_approval']);
        assert.equal(h.sem.posts.length, 0);
        assert.ok(h.sent.some((m) => m.includes(rk.code) && /HIGH/.test(m)));

        h.sem.statuses = ['waiting', 'running', 'success'];
        assert.deepEqual(await h.confirm(rk.code).then((r) => [r.status, r.body.outcome]), [200, 'executed']);
        assert.deepEqual([h.sem.posts.length, h.sem.posts[0]?.['template_id']], [1, 13]);
        assert.deepEqual([...h.sem.auth], [`Bearer ${TOKEN}`]);
        const { order, events } = await h.order(wo.code);
        assert.equal(order.status, 'done');
        assert.deepEqual(events.map((e) => `${e.actor_id}:${e.event_type}`), [
            'jarvis:created', 'atlas:handoff', 'skipper:claimed', 'skipper:comment', 'skipper:risk_requested', 'cerverus:security_review', 'skipper:status_changed',
            'skipper:status_changed', 'skipper:comment', 'skipper:closed'
        ]);

        assert.equal((await h.run('jarvis', 'daily-executive-digest')).status, 'ok');
        const digest = h.sent.at(-1)!;
        assert.ok(digest.split('\n').length <= 15);
        assert.match(digest, new RegExp(`Skipper .*deploy \\[13\\].*${wo.code}.*smoke HTTP 200`));
        await assertClean(h, wo.code);
    } finally {
        await h.app.stop();
    }
});

test('E2E por defecto (dry-run): aprobado y cerrado sin un solo POST a Semaphore', async () => {
    const h = await harness();
    try {
        const wo = await h.release();
        assert.equal((await h.confirm((await h.pending('deploy.execute'))!.code)).body.outcome, 'executed');
        const { order } = await h.order(wo.code);
        assert.deepEqual([order.status, order.result?.['dryRun'], h.sem.posts.length], ['done', true, 0]);
        await assertClean(h, wo.code);
    } finally {
        await h.app.stop();
    }
});

test('E2E contingencia: smoke 500 → blocked + P0 + rollback HIGH; Dirección lo aprueba y la orden se cierra revertida', async () => {
    const h = await harness({ SKIPPER_DRY_RUN: 'false' });
    try {
        const wo = await h.release();
        h.sem.smoke = 500;
        assert.equal((await h.confirm((await h.pending('deploy.execute'))!.code)).body.outcome, 'failed');
        assert.equal((await h.order(wo.code)).order.status, 'blocked');
        assert.ok(h.sent.some((m) => /P0/.test(m) && m.includes(wo.code) && /HTTP 500/.test(m)));
        const rb = (await h.pending('deploy.rollback'))!;
        assert.equal(rb.security_review?.reviewer, 'cerverus');
        assert.equal(h.sem.posts.length, 1);
        h.sem.smoke = 200;
        assert.equal((await h.confirm(rb.code)).body.outcome, 'executed');
        assert.deepEqual([h.sem.posts[1]?.['git_branch'], (await h.order(wo.code)).order.status], ['v2.0', 'cancelled']);
        await assertClean(h, wo.code);
    } finally {
        await h.app.stop();
    }
});

test('E2E veto: SQL sensible declarado exige overrideVeto; proyecto DEMO queda bloqueado en preflight', async () => {
    const h = await harness({ SKIPPER_DRY_RUN: 'false' });
    try {
        const wo = await h.release({ rollback_plan: 'DELETE FROM public.flags WHERE id = 7 y redesplegar v2.0' });
        const rk = (await h.pending('deploy.execute'))!;
        assert.equal(rk.security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE');
        assert.deepEqual(await h.confirm(rk.code).then((r) => [r.status, r.body.error]), [409, 'veto_override_required']);
        assert.equal(h.sem.posts.length, 0);
        assert.equal((await h.confirm(rk.code, { overrideVeto: true })).body.outcome, 'executed');
        assert.equal((await h.order(wo.code)).order.status, 'done');

        const demo = await h.release({ project_id: 2, template_id: 3 });
        assert.equal((await h.order(demo.code)).order.status, 'blocked');
        assert.equal(h.sem.posts.length, 1);
    } finally {
        await h.app.stop();
    }
});

test('L3: Semaphore caído no tumba la app: orden blocked, sin WhatsApp, y el resto de las rutinas sigue', async () => {
    const h = await harness({ SKIPPER_DRY_RUN: 'false' });
    try {
        h.sem.down = true;
        const wo = await h.release();
        assert.equal((await h.order(wo.code)).order.status, 'blocked');
        assert.equal(h.sent.length, 0);
        assert.equal((await h.run('jarvis', 'daily-executive-digest')).status, 'ok');
    } finally {
        await h.app.stop();
    }
});

test('E2E WhatsApp: los 4 funcionarios responden sin LLM y overview publica a los 8 activos', async () => {
    const h = await harness();
    try {
        for (const [name, re] of [['Axelrod', /fail-closed/], ['Atlas', /Activas: 0/], ['Cerverus', /401/], ['Skipper', /DRY-RUN: activo/]] as const) {
            assert.match(await h.say(`@${name} resumen`), re);
        }
        assert.equal(h.llm.calls, 0);
        assert.equal((await h.overviewAgents()).filter((a) => a.active).length, 8);
        await h.core.stores.staff.setStatus('atlas', 'paused');
        assert.deepEqual((await h.overviewAgents()).filter((a) => !a.active).map((a) => a.name), ['Atlas']);
    } finally {
        await h.app.stop();
    }
});

test('E2E WhatsApp: @Skipper deploy → preflight → RK HIGH → Cerverus → CONFIRMAR RK → Semaphore', async () => {
    const h = await harness({ SKIPPER_DRY_RUN: 'false' });
    try {
        const reply = await h.say('@Skipper deploy 13 Redesplegar la referencia v2.0 con el mismo template');
        const code = /WO-\d+/.exec(reply)![0];
        assert.equal(h.sem.posts.length, 0);
        assert.equal((await h.run('skipper', 'release-queue-check')).status, 'ok');
        const rk = (await h.pending('deploy.execute'))!;
        assert.deepEqual([rk.risk_level, rk.security_review?.verdict, h.sem.posts.length], ['HIGH', 'PASS', 0]);
        assert.ok(h.sent.some((m) => m.includes(`CONFIRMAR ${rk.code}`)), 'la ficha indica cómo decidir desde WhatsApp');
        assert.match(await h.say(`CONFIRMAR ${rk.code}`), /✅/);
        assert.deepEqual([h.sem.posts.length, (await h.order(code)).order.status], [1, 'done']);
        await assertClean(h, code);
    } finally {
        await h.app.stop();
    }
});

test('cableado: los 8 funcionarios tienen implementadas todas las rutinas del scheduler; Skipper en reposo = 0 tokens', async () => {
    const h = await harness();
    try {
        const idle = await h.run('skipper', 'release-queue-check');
        assert.deepEqual([idle.status, idle.llm_invoked, idle.tokens_used], ['skipped_no_work', false, 0]);
        for (const id of h.core.org.roleIds) {
            if (id === 'sentinel') continue; // su polling corre en su propio bucle, no en el scheduler
            for (const r of h.core.org.roles[id].routines) assert.equal((await h.run(id, r.id)).agent_id, id);
        }
    } finally {
        await h.app.stop();
    }
});

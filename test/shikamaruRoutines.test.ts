// T-05 (REQ-2026-016 RF-03 · §6.1.3): Shikamaru autónomo — sincronización, análisis de órdenes, headroom < 40% y borradores vía RiskGate.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Atlas } from '../src/agents/atlas';
import { Axelrod } from '../src/agents/axelrod';
import { Shikamaru } from '../src/agents/shikamaru';
import { ShikamaruRoutines } from '../src/agents/shikamaruRoutines';
import { ApprovalManager } from '../src/core/approvals';
import { createOrgCore } from '../src/org/core';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED } from '../src/db/store';
import type { Priority } from '../src/org/types';
import { ProviderRouter } from '../src/providers/providerRouter';
import { PlanningRepo } from '../src/tools/planningRepo';
import { completion, fakeAdapter, fixedClock, scriptedRunner } from './helpers';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const HUMAN = { decidedBy: 'director', channel: 'cpanel' as const };
const LIMIT = 1_000_000;

async function setup(opts: { policy?: boolean; clone?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'xplanning-r-'));
    dirs.push(dir);
    if (opts.clone !== false) mkdirSync(join(dir, '.git'));
    for (const d of ['Memory', 'Cross_System/01_Borradores', 'Cross_System/02_Aprobados']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'Memory', 'INDEX.md'), '# Índice');
    const clock = fixedClock('2026-11-30T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    if (opts.policy !== false) {
        await core.stores.budget.upsertPolicy({ provider: 'claude', window_5h_token_limit: LIMIT, window_24h_token_limit: LIMIT, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
    }
    const git = { head: 'aaa111', failPull: false, failClone: false };
    const runner = scriptedRunner((c) => {
        const a = c.args.join(' ');
        if (a.includes('clone') && git.failClone) return { code: 128, stderr: 'sin red' };
        if (a.includes('pull') && git.failPull) return { code: 1, stderr: 'sin red' };
        if (a.includes('rev-parse')) return { code: 0, stdout: `${git.head}\n` };
        return { code: 0 };
    });
    const repo = new PlanningRepo({ runner, localDir: dir, repoUrl: 'https://github.com/nmosso/xPlanning.git' });
    const llm = { fail: false, text: '# Propuesta\nCausa raíz: buffer. Filtro Británico: simple.' };
    const claude = fakeAdapter('claude', () => { if (llm.fail) throw new Error('cli caído'); return completion(llm.text); });
    const router = new ProviderRouter({ store, adapters: { claude }, clock: clock.clock, budgetGuard: core.budget });
    const shikamaru = new Shikamaru({ repo, router, approvals: new ApprovalManager({ store, clock: clock.clock }), clock: clock.clock });
    const atlas = new Atlas({ core, store, clock: clock.clock });
    const sent: string[] = [];
    const notify = async (m: string): Promise<void> => { sent.push(m); };
    const routines = new ShikamaruRoutines({ core, store, repo, shikamaru, atlas, notify, clock: clock.clock });
    routines.register(core.scheduler);
    const use = (tokens: number) => store.insertQuotaUsage({
        agent_name: 'jarvis', provider: 'claude', model: 'm', task_type: 'x', input_tokens: tokens, output_tokens: 0, cached_tokens: 0, latency_ms: 1, status: 'ok',
        rate_limited: false, error_code: null, metadata: {}, created_at: new Date(clock.nowMs() - 60_000)
    });
    const order = (priority: Priority = 'P2', payload: Record<string, unknown> = { kind: 'structural_analysis', tenant_position: '43', component: 'streamer' }) =>
        core.workOrders.create({ createdBy: 'atlas', assignedTo: 'shikamaru', title: 'Análisis estructural streamer 43', priority, payload });
    const sync = () => core.scheduler.runNow('shikamaru', 'planning-sync-check');
    const headroom = () => core.scheduler.runNow('shikamaru', 'headroom-architecture-review');
    const detail = async (code: string) => (await core.workOrders.get(code))!;
    const comments = async (code: string) => (await detail(code)).events.filter((e) => e.event_type === 'comment' && e.actor_id === 'shikamaru').map((e) => String(e.details['text']));
    const pushes = () => runner.calls.filter((c) => c.args.includes('push')).map((c) => c.args.join(' '));
    return { clock, store, core, git, runner, claude, llm, sent, notify, use, order, sync, headroom, detail, comments, pushes };
}

test('sync: primera sincronización registra el commit; sin cambios ni órdenes → skipped_no_work (0 tokens)', async () => {
    const t = await setup();
    const first = await t.sync();
    assert.deepEqual([first.status, first.llm_invoked, first.tokens_used], ['ok', false, 0], first.summary ?? '');
    assert.match(first.summary ?? '', /aaa111/);
    const r = await t.sync();
    assert.deepEqual([r.status, r.tokens_used, t.claude.seen.length], ['skipped_no_work', 0, 0]);
    t.git.head = 'bbb222';
    assert.equal((await t.sync()).status, 'ok');
    assert.equal(t.claude.seen.length, 0);
    assert.ok(t.runner.calls.some((c) => c.args.includes('--ff-only')));
});

test('sync: sin presupuesto el cambio queda pendiente, no se pierde', async () => {
    const t = await setup({ policy: false });
    assert.equal((await t.sync()).status, 'skipped_budget');
    await t.core.stores.budget.upsertPolicy({ provider: 'claude', window_5h_token_limit: LIMIT, window_24h_token_limit: LIMIT, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80 });
    assert.equal((await t.sync()).status, 'ok');
});

test('sync: orden asignada → la reclama, analiza con las 3 doctrinas y registra la propuesta en el timeline', async () => {
    const t = await setup();
    await t.sync();
    const wo = await t.order();
    const r = await t.sync();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used], ['ok', true, 15], r.summary ?? '');
    assert.equal(t.claude.seen.length, 1);
    const req = t.claude.seen[0]!;
    assert.match(`${req.system}`, /Británico[\s\S]*Alemán[\s\S]*Ruso/);
    assert.match(req.prompt, new RegExp(wo.code));
    assert.deepEqual([req.agent, req.priority], ['shikamaru', 'P3']);
    const c = await t.comments(wo.code);
    assert.match(c[0]!, /Causa raíz: buffer/);
    assert.ok(c[0]!.length <= 4000);
    assert.equal((await t.detail(wo.code)).order.status, 'in_progress');
    assert.deepEqual(t.pushes(), []);
});

test('sync: respuesta extensa queda truncada a 4000', async () => {
    const t = await setup();
    t.llm.text = 'y'.repeat(20_000);
    const wo = await t.order();
    await t.sync();
    assert.ok((await t.comments(wo.code))[0]!.length <= 4000);
});

test('sync L3: pull fallido usa la copia local; sin copia → error y la orden no se reclama', async () => {
    const t = await setup();
    t.git.failPull = true;
    const wo = await t.order();
    assert.equal((await t.sync()).status, 'ok');
    assert.equal((await t.comments(wo.code)).length, 1);
    const u = await setup({ clone: false });
    u.git.failClone = true;
    const other = await u.order();
    assert.equal((await u.sync()).status, 'error');
    assert.equal((await u.detail(other.code)).order.status, 'open');
});

test('sync L3: LLM caído → error, la orden vuelve a open y al tercer fallo queda blocked', async () => {
    const t = await setup();
    t.llm.fail = true;
    const wo = await t.order();
    for (const expected of ['open', 'open', 'blocked']) {
        assert.equal((await t.sync()).status, 'error');
        assert.equal((await t.detail(wo.code)).order.status, expected);
    }
});

test('headroom: consumo 55% → omitida (0 tokens); 25% con orden P2/P3 → ejecutada', async () => {
    const t = await setup();
    const wo = await t.order('P3');
    await t.use(550_000);
    const r = await t.headroom();
    assert.deepEqual([r.status, r.tokens_used, t.claude.seen.length], ['skipped_no_work', 0, 0]);
    assert.match(r.summary ?? '', /55/);
    const u = await setup();
    const ok = await u.order('P3');
    await u.use(250_000);
    assert.equal((await u.headroom()).status, 'ok');
    assert.equal((await u.comments(ok.code)).length, 1);
    assert.equal((await t.detail(wo.code)).order.status, 'open');
});

test('headroom: exactamente 40%, sin política, sin órdenes P2/P3 o en PAUSAR → omitida', async () => {
    const t = await setup();
    await t.order('P3');
    await t.use(400_000);
    assert.equal((await t.headroom()).status, 'skipped_no_work');
    const u = await setup({ policy: false });
    await u.order('P3');
    assert.equal((await u.headroom()).status, 'skipped_no_work');
    const v = await setup();
    assert.equal((await v.headroom()).status, 'skipped_no_work');
    await v.order('P1');
    assert.equal((await v.headroom()).status, 'skipped_no_work');
    const w = await setup();
    await w.order('P2');
    await w.store.setFlag(FLAG_PAUSED, 'true');
    assert.equal((await w.headroom()).status, 'skipped_no_work');
    assert.equal((await w.sync()).status, 'skipped_no_work');
});

test('borrador: solo si la orden lo pide; pasa por RiskGate MEDIUM, sin push hasta la confirmación, y nunca a main', async () => {
    const t = await setup();
    const wo = await t.order('P2', { publish_draft: true });
    await t.sync();
    const [rk] = await t.core.stores.riskApprovals.list({ limit: 5 });
    assert.deepEqual([rk?.risk_level, rk?.tool_id, rk?.work_order_id], ['MEDIUM', 'git.create_docs_branch', wo.id]);
    assert.match(String(rk!.action_payload['branch']), /^draft\/shikamaru-/);
    assert.equal((await t.detail(wo.code)).order.status, 'awaiting_risk_approval');
    assert.deepEqual(t.pushes(), []);
    assert.match(t.sent[0]!, new RegExp(rk!.code));
    const r = await t.core.riskGate.confirm(rk!.code, HUMAN);
    assert.equal(r.outcome, 'executed', r.result);
    assert.equal(t.pushes().length, 1);
    assert.match(t.pushes()[0]!, /refs\/heads\/draft\/shikamaru-[a-z0-9-]+:refs\/heads\/draft\/shikamaru-/);
    assert.ok(t.pushes().every((p) => !/main/.test(p.slice(p.indexOf('push')))));
});

test('borrador: un payload confirmado hacia main se rechaza en código', async () => {
    const t = await setup();
    for (const branch of ['main', 'refs/heads/main', 'draft/shikamaru-x:main']) {
        await assert.rejects(t.core.registry.executeApproved('shikamaru', 'git.create_docs_branch', { branch, fileName: 'a.md', title: 'a', content: 'x' },
            { code: 'RK-1', status: 'confirmed', agent_id: 'shikamaru', tool_id: 'git.create_docs_branch' }), /Rama no permitida/);
    }
    assert.deepEqual(t.pushes(), []);
});

test('headroom de Axelrod: hourly-budget-audit dispara la revisión solo con margen seguro; un fallo no afecta a Axelrod', async () => {
    const t = await setup();
    let fired = 0;
    const state = { fail: false };
    const axelrod = new Axelrod({ core: t.core, store: t.store, notify: t.notify, clock: t.clock.clock, onHeadroom: async () => { fired++; if (state.fail) throw new Error('x'); } });
    axelrod.register(t.core.scheduler);
    const audit = () => t.core.scheduler.runNow('axelrod', 'hourly-budget-audit');
    assert.equal((await audit()).status, 'skipped_no_work');
    assert.equal(fired, 1);
    state.fail = true;
    assert.equal((await audit()).status, 'skipped_no_work');
    await t.use(400_000);
    await audit();
    assert.equal(fired, 2);
});

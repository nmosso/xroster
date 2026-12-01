// T-02 (REQ-2026-016 RF-04/RF-05/RF-06 · §6.1.4-6 · §6.3): Cerverus CISO — vigilancia L2/auth, superficie expuesta, postura y dictamen HIGH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CERVERUS_AUDIT_FLAG, CERVERUS_POSTURE_FLAG, Cerverus, type CerverusAudit, type CerverusPosture } from '../src/agents/cerverus';
import { createOrgCore } from '../src/org/core';
import type { RiskAnalysis } from '../src/org/riskGate';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { FLAG_PAUSED, type JsonObject } from '../src/db/store';
import type { ProbeId, ProbeResult, SecurityProbes } from '../src/tools/securityProbes';
import { AuthFailureCounter, WebAuth } from '../src/web/auth';
import { fixedClock } from './helpers';

const MIN = 60_000;
const FORBIDDEN = ['as', 'tra'].join('');

const ok = (probe: ProbeId): ProbeResult => ({ probe, status: 'ok', severity: null, detail: 'ok', metrics: {} });
const bad = (probe: ProbeId, severity: 'critical' | 'high', detail: string): ProbeResult => ({ probe, status: 'finding', severity, detail, metrics: {} });

async function setup() {
    const clock = fixedClock('2026-11-30T10:30:00Z'); // lunes 07:30 UTC-3
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const results: Record<ProbeId, ProbeResult | Error> = { tls: ok('tls'), internal_403: ok('internal_403'), env_perms: ok('env_perms'), db_role: ok('db_role') };
    const run = (id: ProbeId) => async () => { const r = results[id]; if (r instanceof Error) throw r; return r; };
    const probes: SecurityProbes = { tls: run('tls'), internal: run('internal_403'), envPerms: run('env_perms'), dbRole: run('db_role') };
    const failures = new AuthFailureCounter({ clock: clock.clock });
    const sent: string[] = [];
    const state = { fail: false };
    const build = () => {
        const c = new Cerverus({
            core, store, probes, clock: clock.clock, authFailThreshold: 10, authP0Threshold: 20, authFailures: (ms) => failures.counts(ms),
            notify: async (t) => { if (state.fail) throw new Error('Evolution API respondió 500'); sent.push(t); }
        });
        c.register(core.scheduler);
        core.riskGate.onHighRisk((a) => c.review(a));
        return c;
    };
    const cerverus = build();
    const deny = async (agent: string, tool: string) => {
        assert.throws(() => core.registry.authorize(agent, tool));
        await new Promise((r) => setImmediate(r)); // el sink de auditoría es asíncrono
    };
    const orders = (kind?: string) => core.workOrders.list({ limit: 50, payload: { source: 'cerverus', ...(kind ? { kind } : {}) } });
    const comments = async (code: string) => (await core.workOrders.get(code))!.events.filter((e) => e.event_type === 'comment').map((e) => String(e.details['text']));
    const auth = () => core.scheduler.runNow('cerverus', 'auth-and-l2-sentinel');
    const exposure = () => core.scheduler.runNow('cerverus', 'tls-and-exposure-audit');
    const weekly = () => core.scheduler.runNow('cerverus', 'weekly-security-posture');
    const audit = async () => JSON.parse((await store.getFlag(CERVERUS_AUDIT_FLAG))!) as CerverusAudit;
    return { clock, store, core, results, failures, sent, state, build, cerverus, deny, orders, comments, auth, exposure, weekly, audit };
}

// ---------------- Hook WebAuth ----------------

test('WebAuth: cuenta 401 (login inválido) y 429 (rate-limit) en ventana deslizante; el login válido no cuenta', () => {
    const clock = fixedClock();
    const auth = new WebAuth({ user: 'admin', password: 'pw', sessionSecret: 's'.repeat(64), cookieSecure: false }, { clock: clock.clock });
    for (let i = 0; i < 7; i++) auth.login('9.9.9.9', 'admin', 'x');
    auth.login('8.8.8.8', 'admin', 'pw');
    const c = auth.authFailures(15 * MIN);
    assert.deepEqual([c.unauthorized, c.rate_limited], [5, 2]);
    assert.deepEqual(c.top_ips[0], { ip: '9.9.9.9', count: 7 });
    assert.equal(c.last_at?.getTime(), clock.nowMs());
    clock.advance(15 * MIN + 1);
    assert.deepEqual([auth.authFailures(15 * MIN).unauthorized, auth.authFailures(15 * MIN).last_at], [0, null]);
    assert.equal(auth.authFailures(60 * MIN).unauthorized, 5);
});

test('AuthFailureCounter: memoria acotada y retención de 7 días', () => {
    const clock = fixedClock();
    const c = new AuthFailureCounter({ clock: clock.clock, maxEntries: 50 });
    for (let i = 0; i < 200; i++) c.record('401', `10.0.0.${i}`);
    assert.equal(c.counts(MIN).unauthorized, 50);
    clock.advance(8 * 24 * 60 * MIN);
    assert.equal(c.counts(30 * 24 * 60 * MIN).unauthorized, 0);
});

// ---------------- auth-and-l2-sentinel ----------------

test('auth-and-l2: sin anomalías (o bajo umbral) → skipped_no_work, 0 tokens, 0 mensajes', async () => {
    const t = await setup();
    for (let i = 0; i < 9; i++) t.failures.record('401', '1.1.1.1');
    for (let i = 0; i < 2; i++) t.failures.record('429', '1.1.1.1');
    const r = await t.auth();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used], ['skipped_no_work', false, 0]);
    assert.equal((await t.orders()).length, 0);
    assert.equal(t.sent.length, 0);
});

test('auth-and-l2: 1 evento L2 → work_order P1 a atlas + P0 al War Room; el segundo tick no duplica', async () => {
    const t = await setup();
    await t.deny('tank', 'db.destructive_sql');
    const r = await t.auth();
    assert.deepEqual([r.status, r.llm_invoked, r.tokens_used], ['ok', false, 0]);
    const [wo] = await t.orders('l2_violation');
    assert.deepEqual([wo?.assigned_to, wo?.priority, wo?.created_by], ['atlas', 'P1', 'cerverus']);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!, /P0/);
    assert.match(t.sent[0]!, /Cerverus/);
    assert.match(t.sent[0]!, /tank.*db\.destructive_sql/);
    assert.equal((await t.auth()).status, 'skipped_no_work');
    t.clock.advance(15 * MIN);
    t.build(); // reinicio del proceso: la deduplicación persiste en system_flags
    assert.equal((await t.auth()).status, 'skipped_no_work');
    assert.equal((await t.orders()).length, 1);
    assert.equal(t.sent.length, 1);
});

test('auth-and-l2: un L2 nuevo con la misma firma comenta la orden activa y vuelve a escalar', async () => {
    const t = await setup();
    await t.deny('tank', 'db.destructive_sql');
    await t.auth();
    t.clock.advance(15 * MIN);
    await t.deny('tank', 'db.destructive_sql');
    await t.auth();
    const list = await t.orders('l2_violation');
    assert.equal(list.length, 1);
    assert.equal((await t.comments(list[0]!.code)).length, 1);
    assert.equal(t.sent.length, 2);
});

test('auth-and-l2: un evento ocurrido entre ticks separados por más de 15 min no se pierde', async () => {
    const t = await setup();
    await t.deny('tank', 'db.destructive_sql');
    await t.auth();
    t.clock.advance(MIN);
    await t.deny('skipper', 'shell.exec_arbitrary');
    t.clock.advance(40 * MIN);
    assert.equal((await t.auth()).status, 'ok');
    assert.equal(t.sent.length, 2);
});

test('auth-and-l2: rechazo RBAC abre work_order sin escalar P0', async () => {
    const t = await setup();
    await t.deny('sentinel', 'ssh.xworker_action');
    assert.equal((await t.auth()).status, 'ok');
    assert.equal((await t.orders('rbac_denied')).length, 1);
    assert.equal(t.sent.length, 0);
    assert.equal((await t.auth()).status, 'skipped_no_work');
});

test('auth-and-l2: ≥10 401 (o ≥3 429) → work_order P1 a tank sin P0; ≥20 fallos → P0', async () => {
    const t = await setup();
    for (let i = 0; i < 10; i++) t.failures.record('401', `1.1.1.${i}`);
    await t.auth();
    const [wo] = await t.orders('auth_failures');
    assert.deepEqual([wo?.assigned_to, wo?.priority], ['tank', 'P1']);
    assert.equal(t.sent.length, 0);
    assert.equal((await t.auth()).status, 'skipped_no_work', 'sin fallos nuevos');
    t.clock.advance(MIN);
    for (let i = 0; i < 10; i++) t.failures.record('429', '1.1.1.1');
    await t.auth();
    assert.equal((await t.orders('auth_failures')).length, 1);
    assert.equal(t.sent.length, 1);
    assert.match(t.sent[0]!, /10 × 401.*10 × 429/);
    t.clock.advance(MIN);
    t.failures.record('429', '1.1.1.1');
    await t.auth();
    assert.equal(t.sent.length, 1, 'la misma ráfaga no repite el P0');

    const u = await setup();
    for (let i = 0; i < 3; i++) u.failures.record('429', '1.1.1.1');
    await u.auth();
    assert.equal((await u.orders('auth_failures')).length, 1);
});

test('auth-and-l2 L3: Evolution caído → error, sin orden duplicada, y el P0 se entrega en el tick siguiente', async () => {
    const t = await setup();
    await t.deny('tank', 'db.destructive_sql');
    t.state.fail = true;
    assert.equal((await t.auth()).status, 'error');
    t.state.fail = false;
    t.clock.advance(15 * MIN + 30_000);
    assert.equal((await t.auth()).status, 'ok');
    assert.equal(t.sent.length, 1);
    const list = await t.orders();
    assert.equal(list.length, 1);
    assert.equal((await t.comments(list[0]!.code)).length, 0);
});

test('auth-and-l2: PAUSAR abre la orden pero retiene el P0 hasta reanudar', async () => {
    const t = await setup();
    await t.store.setFlag(FLAG_PAUSED, 'true');
    await t.deny('tank', 'db.destructive_sql');
    assert.equal((await t.auth()).status, 'ok');
    assert.equal((await t.orders()).length, 1);
    assert.equal(t.sent.length, 0);
    await t.store.setFlag(FLAG_PAUSED, 'false');
    t.clock.advance(20 * MIN);
    await t.auth();
    assert.equal(t.sent.length, 1);
});

test('auth-and-l2: el mensaje al War Room respeta la terminología neutra', async () => {
    const t = await setup();
    await t.deny(`${FORBIDDEN} bot`, 'db.destructive_sql');
    await t.auth();
    assert.equal(t.sent.length, 1);
    assert.doesNotMatch(t.sent[0]!, new RegExp(FORBIDDEN, 'i'));
});

// ---------------- tls-and-exposure-audit ----------------

test('exposición: todo en norma → skipped_no_work, pero el corte queda en system_flags', async () => {
    const t = await setup();
    const r = await t.exposure();
    assert.deepEqual([r.status, r.tokens_used], ['skipped_no_work', 0]);
    const a = await t.audit();
    assert.deepEqual([a.status, a.findings.length, a.probes.length], ['ok', 0, 4]);
});

test('exposición: TLS 10 días, /internal/ 200 y .env 0644 → una work_order a tank por hallazgo, sin duplicar', async () => {
    const t = await setup();
    t.results.tls = bad('tls', 'high', 'vence en 10 días');
    t.results.internal_403 = bad('internal_403', 'critical', 'responde 200');
    t.results.env_perms = bad('env_perms', 'high', '0644');
    assert.equal((await t.exposure()).status, 'ok');
    const list = await t.orders('exposure');
    assert.deepEqual(list.map((w) => [w.payload['signature'], w.assigned_to, w.priority]).sort(), [
        ['env_perms', 'tank', 'P2'], ['internal_403', 'tank', 'P1'], ['tls', 'tank', 'P2']
    ]);
    const a = await t.audit();
    assert.equal(a.status, 'findings');
    assert.equal(a.findings.length, 3);
    assert.deepEqual([...a.work_orders].sort(), list.map((w) => w.code).sort());
    t.clock.advance(24 * 60 * MIN);
    await t.exposure();
    assert.equal((await t.orders('exposure')).length, 3);
    assert.equal((await t.comments(list[0]!.code)).length, 0, 'sin ruido diario');
});

test('exposición: hallazgo resuelto → comenta ✅ una vez; si reaparece, lo deja asentado', async () => {
    const t = await setup();
    t.results.tls = bad('tls', 'high', 'vence en 10 días');
    await t.exposure();
    const code = (await t.orders('exposure'))[0]!.code;
    t.results.tls = ok('tls');
    assert.equal((await t.exposure()).status, 'ok');
    assert.equal((await t.exposure()).status, 'skipped_no_work');
    t.results.tls = bad('tls', 'high', 'vence en 9 días');
    await t.exposure();
    const c = await t.comments(code);
    assert.equal(c.length, 2);
    assert.match(c[0]!, /^✅/);
    assert.match(c[1]!, /reaparece/i);
    assert.equal((await t.orders('exposure')).length, 1);
});

test('exposición L3: un probe con timeout → routine_runs error, los demás hallazgos se procesan igual', async () => {
    const t = await setup();
    t.results.tls = new Error('TLS: timeout de 8000 ms');
    t.results.internal_403 = bad('internal_403', 'critical', 'responde 200');
    const r = await t.exposure();
    assert.equal(r.status, 'error');
    assert.match(r.summary ?? '', /timeout/);
    assert.equal((await t.orders('exposure')).length, 1);
    const a = await t.audit();
    assert.equal(a.errors.length, 1);
    t.results.tls = ok('tls');
    assert.equal((await t.exposure()).status, 'ok', 'el scheduler sigue operativo');
});

test('exposición: error de probe no marca como resuelta la orden existente', async () => {
    const t = await setup();
    t.results.tls = bad('tls', 'high', 'vence en 10 días');
    await t.exposure();
    t.results.tls = new Error('timeout');
    await t.exposure();
    assert.equal((await t.comments((await t.orders('exposure'))[0]!.code)).length, 0);
});

// ---------------- weekly-security-posture ----------------

test('postura semanal: consolida 7 días (L2, RBAC, 401/429, TLS, dictámenes); sin novedades → skipped', async () => {
    const t = await setup();
    assert.equal((await t.weekly()).status, 'skipped_no_work');
    await t.deny('tank', 'db.destructive_sql');
    await t.deny('sentinel', 'ssh.xworker_action');
    t.failures.record('401', '1.1.1.1');
    t.results.tls = bad('tls', 'high', 'vence en 10 días');
    await t.exposure();
    await high(t);
    assert.equal((await t.weekly()).status, 'ok');
    const p = JSON.parse((await t.store.getFlag(CERVERUS_POSTURE_FLAG))!) as CerverusPosture;
    assert.deepEqual([p.l2_events, p.rbac_denied, p.auth_401, p.auth_429], [1, 1, 1, 0]);
    assert.match(p.tls ?? '', /10 días/);
    assert.equal(p.verdicts['PASS'], 1);
    t.clock.advance(8 * 24 * 60 * MIN);
    t.results.tls = ok('tls');
    await t.exposure();
    assert.equal((await t.weekly()).status, 'ok', 'queda una orden de seguridad abierta');
});

// ---------------- Dictamen automático HIGH ----------------

const ROLLBACK = 'systemctl start de la unidad con la configuración previa y verificación de canales';
const analysis = (over: Partial<RiskAnalysis> = {}): RiskAnalysis => ({
    impact: { level: 'HIGH', note: 'corte de grilla < 30 s' }, reversibility: { level: 'LOW', note: 'arranque inmediato' },
    exposure: { level: 'LOW', note: 'un tenant' }, security: { level: 'LOW', note: 'sin cambios' }, budget: { level: 'LOW', note: 'sin LLM' }, ...over
});

async function high(t: Awaited<ReturnType<typeof setup>>, input: JsonObject = { service: 'streamer', position: '43', rollback_plan: ROLLBACK }, a = analysis()) {
    const wo = await t.core.workOrders.create({ createdBy: 'sentinel', assignedTo: 'tank', title: 'Caída' });
    const r = await t.core.riskGate.execute({ agentId: 'tank', toolId: 'ssh.xworker_action', input, summary: 'Reiniciar streamer en 43', analysis: a, workOrderId: wo.id });
    assert.equal(r.status, 'awaiting_approval');
    return (r as Extract<typeof r, { status: 'awaiting_approval' }>).approval;
}

test('dictamen HIGH limpio con rollback → PASS adjunto al crear, con evento en la work_order', async () => {
    const t = await setup();
    const a = await high(t);
    assert.equal(a.risk_level, 'HIGH');
    assert.deepEqual([a.security_review?.reviewer, a.security_review?.verdict], ['cerverus', 'PASS']);
    assert.deepEqual(a.security_review?.findings, []);
    const ev = await t.core.stores.workOrders.listEvents(a.work_order_id!);
    assert.deepEqual(ev.map((e) => e.event_type), ['created', 'risk_requested', 'security_review']);
});

test('dictamen HIGH sin rollback_plan → VETO; confirmar exige overrideVeto', async () => {
    const t = await setup();
    let executed = 0;
    t.core.registry.register('ssh.xworker_action', async () => { executed++; return 'ok'; });
    for (const input of [{}, { rollback_plan: '' }, { rollback_plan: 'n/a' }, { rollback_plan: 'ninguno' }] as JsonObject[]) {
        const a = await high(t, input);
        assert.equal(a.security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', JSON.stringify(input));
        assert.match(a.security_review!.findings!.join(' '), /rollback_plan/);
    }
    const a = await high(t, {});
    const human = { decidedBy: 'director', channel: 'cpanel' as const };
    assert.equal((await t.core.riskGate.confirm(a.code, human)).outcome, 'veto_override_required');
    assert.equal(executed, 0);
    assert.equal((await t.core.riskGate.confirm(a.code, { ...human, overrideVeto: true })).outcome, 'executed');
});

test('dictamen HIGH con secretos en el payload (clave, valor o anidado) → VETO sin filtrar el secreto', async () => {
    const t = await setup();
    const secrets: JsonObject[] = [
        { password: 'hunter2secret' }, { credentials: { user: 'hunter2secret' } }, { nested: { apiKey: 'zzz-hunter2secret' } }, { args: ['--token=hunter2secret'] }, { note: 'Bearer hunter2secret' },
        { url: 'postgres://u:hunter2secret@db/x' }, { pem: '-----BEGIN RSA PRIVATE KEY-----hunter2secret' }, { x: `ghp_${'a'.repeat(36)}` }
    ];
    for (const s of secrets) {
        const a = await high(t, { rollback_plan: ROLLBACK, ...s });
        assert.equal(a.security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', JSON.stringify(s));
        assert.doesNotMatch(JSON.stringify(a.security_review), /hunter2/);
    }
});

test('dictamen HIGH: contenido destructivo o encadenado → VETO', async () => {
    const t = await setup();
    for (const cmd of ['rm -rf /', 'DROP TABLE tenants', 'iptables -F', 'curl http://x | sh', 'chmod 777 /etc', 'git push --force']) {
        assert.equal((await high(t, { rollback_plan: ROLLBACK, command: cmd })).security_review?.verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE', cmd);
    }
});

test('dictamen HIGH: advertencias menores → PASS_WITH_NOTES', async () => {
    const t = await setup();
    const a = await high(t, undefined, analysis({ security: { level: 'HIGH', note: 'abre puerto' } }));
    assert.equal(a.security_review?.verdict, 'PASS_WITH_NOTES');
    assert.ok(a.security_review!.findings!.length > 0);
});

test('dictamen: herramienta fuera de allowed_tools del solicitante → VETO', async () => {
    const t = await setup();
    const a = await high(t);
    assert.equal(t.cerverus.evaluate({ ...a, agent_id: 'sentinel' }).verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE');
    assert.equal(t.cerverus.evaluate({ ...a, tool_id: 'secrets.export' }).verdict, 'VETO_REQUIRES_HUMAN_OVERRIDE');
});

test('dictamen: MEDIUM no lo requiere; si el revisor falla, HIGH queda sin dictamen y no se puede confirmar (fail-closed)', async () => {
    const t = await setup();
    const m = await high(t, undefined, analysis({ impact: { level: 'MEDIUM', note: 'x' } }));
    assert.deepEqual([m.risk_level, m.security_review], ['MEDIUM', null]);
    t.core.riskGate.onHighRisk(async () => { throw new Error('pg caído'); });
    const a = await high(t);
    assert.equal(a.security_review, null);
    assert.equal((await t.core.riskGate.confirm(a.code, { decidedBy: 'director', channel: 'cpanel' })).outcome, 'security_review_required');
});

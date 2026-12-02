// Respuestas deterministas (0 tokens) de Axelrod, Atlas, Cerverus y Skipper en el War Room.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { createOrgCore } from '../src/org/core';
import { createStaffChat, type StaffChat } from '../src/agents/staffChat';
import { OWNER, fixedClock } from './helpers';

/** Inventario aprobado del stack xManager (12 Proxmox Iptables y 14 xServerSQL quedaron fuera de Skipper). */
const IDS = [9, 10, 11, 13, 15];
const FORBIDDEN = ['as', 'tra'].join('');

async function setup(over: { dryRun?: boolean; allowedTemplates?: number[] } = {}) {
    const { clock } = fixedClock('2026-12-01T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock });
    await core.syncStaff();
    const windows: number[] = [];
    const chat = createStaffChat({
        core, store, dryRun: over.dryRun ?? true, releases: { projectId: 1, allowedTemplates: over.allowedTemplates ?? IDS },
        authFailures: (ms) => { windows.push(ms); return { unauthorized: ms < 3600_000 ? 2 : 7, rate_limited: 1, last_at: null, top_ips: [] }; }
    });
    const ask = (agent: keyof StaffChat, text = '') => chat[agent].handle({ text, senderPhone: OWNER, messageId: 'M1' });
    const use = (agent: string, provider: 'gemini' | 'claude', tokens: number) => store.insertQuotaUsage({
        agent_name: agent, provider, model: 'm', task_type: 't', input_tokens: tokens, output_tokens: 0, cached_tokens: 0, latency_ms: 1,
        status: 'ok', rate_limited: false, error_code: null, metadata: {}, created_at: new Date(clock().getTime() - 60_000)
    });
    const policy = (provider: 'gemini' | 'claude') => core.stores.budget.upsertPolicy({
        provider, window_5h_token_limit: 1000, window_24h_token_limit: 4000, emergency_reserve_pct: 20, warn_pct: 60, alert_pct: 75, contention_pct: 80
    });
    const orders = () => core.workOrders.list({ limit: 50 });
    return { store, core, ask, use, policy, windows, orders };
}

test('Axelrod: tramos 56/24/20, % 5h/24h por proveedor, top consumidores y contención', async () => {
    const t = await setup();
    await t.policy('gemini');
    await t.policy('claude');
    await t.use('tank', 'gemini', 100);
    await t.use('atlas', 'gemini', 60);
    await t.use('shikamaru', 'claude', 900);
    const out = await t.ask('axelrod');
    assert.match(out, /56%.*24%.*20%/);
    assert.match(out, /Gemini · 5h 16% · 24h 4% · Modo Contención: no/);
    assert.match(out, /tank 2,5% · atlas 1,5%/);
    assert.match(out, /Claude · 5h 90% · 24h 22,5% · Modo Contención: 🛑 ACTIVO/);
});

test('Axelrod: sin política informa fail-closed', async () => {
    const out = await (await setup()).ask('axelrod');
    assert.match(out, /Gemini · sin política \(fail-closed\)/);
    assert.match(out, /Claude · sin política \(fail-closed\)/);
});

test('Atlas: cuenta y lista activas por estado (sin cerradas) y el último corte', async () => {
    const t = await setup();
    const mk = (title: string, priority: 'P0' | 'P2') => t.core.workOrders.create({ createdBy: 'jarvis', assignedTo: 'tank', title, priority });
    const a = await mk(`Caída ${FORBIDDEN}`, 'P2');
    const b = await mk('Urgente', 'P0');
    const c = await mk('Detenida', 'P2');
    const d = await mk('Cerrada', 'P2');
    await t.core.workOrders.updateStatus(c.code, 'atlas', 'blocked', 'x');
    await t.core.workOrders.close(d.code, 'atlas', { status: 'done' });
    await t.store.setFlag('atlas_last_audit', JSON.stringify({ generated_at: '2026-12-01T09:00:00.000Z', stale: 2, sla_overdue: 1, closed_24h: 5, tickets: { open: 4, critical: 1 } }));
    const out = await t.ask('atlas');
    assert.match(out, /Activas: 3 · abiertas 2 · en progreso 0 · esperan aprobación 0 · bloqueadas 1/);
    assert.ok(out.indexOf(b.code) < out.indexOf(a.code), 'P0 primero');
    assert.ok(out.includes(c.code) && !out.includes(d.code));
    assert.match(out, /2026-12-01 09:00 UTC.*estancadas 2.*SLA vencido 1.*cerradas 24h 5.*tickets 4/);
    assert.doesNotMatch(out, new RegExp(FORBIDDEN, 'i'));
});

test('Atlas: sin órdenes ni corte', async () => {
    const out = await (await setup()).ask('atlas');
    assert.match(out, /Activas: 0/);
    assert.match(out, /Último corte: sin datos/);
});

test('Atlas: acota el listado', async () => {
    const t = await setup();
    for (let i = 0; i < 12; i++) await t.core.workOrders.create({ createdBy: 'jarvis', assignedTo: 'tank', title: `o${i}` });
    const out = await t.ask('atlas');
    assert.equal(out.match(/WO-\d+/g)!.length, 8);
    assert.match(out, /\+4 más/);
});

test('Cerverus: última auditoría, postura semanal y fallos de auth recientes', async () => {
    const t = await setup();
    await t.store.setFlag('cerverus_last_audit', JSON.stringify({
        generated_at: '2026-12-01T06:00:00.000Z', status: 'findings', errors: ['db_role: timeout'],
        findings: [{ probe: 'tls', severity: 'critical', detail: `vence ${FORBIDDEN}` }], l2_events_24h: 3
    }));
    await t.store.setFlag('cerverus_weekly_posture', JSON.stringify({
        generated_at: '2026-11-30T06:00:00.000Z', l2_events: 4, rbac_denied: 2, open_work_orders: 1, tls: 'ok', verdicts: { PASS: 3 }
    }));
    const out = await t.ask('cerverus');
    assert.match(out, /2026-12-01 06:00 UTC.*hallazgos 1.*sin evaluar 1.*L2 24h 3/);
    assert.match(out, /tls.*critical/);
    assert.match(out, /2026-11-30 06:00 UTC.*L2 4.*RBAC 2.*PASS 3.*órdenes abiertas 1/);
    assert.match(out, /15 min: 2 × 401 · 1 × 429/);
    assert.match(out, /24 h: 7 × 401 · 1 × 429/);
    assert.deepEqual(t.windows, [15 * 60_000, 24 * 3600_000]);
    assert.doesNotMatch(out, new RegExp(FORBIDDEN, 'i'));
});

test('Cerverus: sin cortes o con flags ilegibles no falla', async () => {
    const t = await setup();
    await t.store.setFlag('cerverus_last_audit', '{roto');
    await t.store.setFlag('cerverus_weekly_posture', '{}');
    const out = await t.ask('cerverus');
    assert.match(out, /Última auditoría: sin datos/);
    assert.match(out, /Postura semanal: sin datos/);
});

test('Skipper: lista los 5 templates del stack xManager, dry-run y último release', async () => {
    const t = await setup();
    const empty = await t.ask('skipper', 'cómo salió el deploy 13');
    for (const id of IDS) assert.ok(empty.includes(`[${id}]`), String(id));
    for (const id of [12, 14]) assert.ok(!empty.includes(`[${id}]`), `retirado ${id}`);
    assert.match(empty, /Proyecto 1/);
    assert.match(empty, /DRY-RUN: activo/);
    assert.match(empty, /Último release: sin datos/);
    await t.store.setFlag('skipper_last_release', JSON.stringify({
        generated_at: '2026-12-01T03:00:00.000Z', kind: 'deploy', work_order: 'WO-1234', approval_code: 'RK-1234', template_id: 13,
        template_name: '1: xManager Limited', dryRun: false, task_id: 5, smoke: 'HTTP 200'
    }));
    assert.match(await t.ask('skipper'), /Último release: 2026-12-01 03:00 UTC · deploy \[13\].*WO-1234.*smoke HTTP 200/);
    assert.match(await (await setup({ dryRun: false })).ask('skipper'), /DRY-RUN: inactivo/);
    assert.equal((await t.orders()).length, 0, 'hablar de un deploy no crea órdenes');
});

test('Skipper deploy: crea la orden para skipper con rollback y no ejecuta nada', async () => {
    const t = await setup();
    const out = await t.ask('skipper', 'deploy 13 Redesplegar v2.0 si falla la salud');
    const [wo] = await t.orders();
    assert.ok(out.includes(wo!.code));
    assert.deepEqual([wo!.assigned_to, wo!.status, wo!.created_by], ['skipper', 'open', 'jarvis']);
    assert.deepEqual(wo!.payload, {
        kind: 'release', project_id: 1, template_id: 13, rollback_plan: 'Redesplegar v2.0 si falla la salud', requested_by: OWNER, channel: 'whatsapp'
    });
    assert.equal((await t.core.stores.riskApprovals.list({ limit: 10 })).length, 0);
});

test('Skipper deploy: rechaza template fuera de whitelist o rollback vacío sin crear órdenes', async () => {
    const t = await setup();
    for (const bad of ['deploy 8 volver a v2', 'deploy 12 volver a v2', 'deploy 14 volver a v2', 'deploy 016 volver a v2', 'deploy 1e1 volver a v2', 'deploy xManager volver', 'deploy']) {
        assert.match(await t.ask('skipper', bad), /⛔[\s\S]*9, 10, 11, 13, 15/, bad);
    }
    for (const bad of ['deploy 13', 'deploy 13   ', 'deploy 13 n/a', 'deploy 13 ninguno']) assert.match(await t.ask('skipper', bad), /⛔[\s\S]*rollback/, bad);
    assert.equal((await t.orders()).length, 0);
    const narrowed = await setup({ allowedTemplates: [9] });
    assert.match(await narrowed.ask('skipper', 'deploy 13 volver a v2'), /⛔/);
    assert.equal((await narrowed.orders()).length, 0);
});

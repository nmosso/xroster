// REQ-2026-021 T-04: RBAC duro de las tools xmanager_* y cooldown de 15 min por (position, channelid).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import { ROLE_IDS } from '../src/org/types';
import { toolCatalogMap } from '../src/org/toolCatalog';
import {
    RiskApprovalRequiredError, ToolPermissionError, ToolRegistry, XMANAGER_DIAGNOSE_TOOL, XMANAGER_RESTART_TOOL, memoryAuditSink, registerXManagerTools
} from '../src/org/toolRegistry';
import { CooldownActiveError, RESTART_COOLDOWN_MS, RestartCooldown } from '../src/core/restartCooldown';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { fixedClock } from './helpers';

const org = loadOrg();

function setup() {
    const audit = memoryAuditSink();
    const registry = new ToolRegistry({ org, audit: audit.sink });
    const calls: string[] = [];
    registerXManagerTools(registry, {
        diagnose: async (position, query) => { calls.push(`diag ${position} ${JSON.stringify(query)}`); return 'diag'; },
        restart: async (r) => { calls.push(`restart ${r.position} ${r.channelid} ${r.humanOverride}`); return 'restart'; }
    });
    return { registry, audit, calls };
}
const INPUT = { position: '43', channelid: 124, name: 'ESPN HD', reason: 'x' };
const APPROVED = { code: 'RK-1234', status: 'confirmed' as const, agent_id: 'tank', tool_id: XMANAGER_RESTART_TOOL };

test('catálogo: diagnose L0 (LOW) y restart L1 (MEDIUM)', () => {
    const cat = toolCatalogMap();
    assert.equal(XMANAGER_DIAGNOSE_TOOL, 'xmanager_diagnose_channel');
    assert.equal(XMANAGER_RESTART_TOOL, 'xmanager_restart_channel');
    assert.equal(cat.get('xmanager_diagnose_channel')?.minRiskLevel, 'LOW');
    assert.equal(cat.get('xmanager_restart_channel')?.minRiskLevel, 'MEDIUM');
});

test('asignación exacta por ROLE.md: diagnose = sentinel+tank, restart = solo tank', () => {
    const owners = (tool: string) => ROLE_IDS.filter((id) => org.roles[id].allowedTools.includes(tool)).sort();
    assert.deepEqual(owners('xmanager_diagnose_channel'), ['sentinel', 'tank']);
    assert.deepEqual(owners('xmanager_restart_channel'), ['tank']);
});

test('RBAC: diagnose solo sentinel/tank; el resto se rechaza auditado sin invocar', async () => {
    const t = setup();
    for (const id of ['sentinel', 'tank']) assert.equal(await t.registry.invoke(id, XMANAGER_DIAGNOSE_TOOL, { position: '43', q: 'ESPN' }), 'diag');
    const n = t.calls.length;
    for (const id of [...ROLE_IDS.filter((r) => r !== 'sentinel' && r !== 'tank'), 'intruso']) {
        await assert.rejects(t.registry.invoke(id, XMANAGER_DIAGNOSE_TOOL, { position: '43', q: 'ESPN' }), ToolPermissionError);
        assert.equal(t.audit.events.at(-1)!.outcome, 'denied_rbac');
    }
    assert.equal(t.calls.length, n);
});

test('RBAC: restart jamás por invoke directo; solo tank con aprobación confirmada de esa tool', async () => {
    const t = setup();
    await assert.rejects(t.registry.invoke('tank', XMANAGER_RESTART_TOOL, INPUT), RiskApprovalRequiredError);
    for (const id of ROLE_IDS.filter((r) => r !== 'tank')) {
        await assert.rejects(t.registry.invoke(id, XMANAGER_RESTART_TOOL, INPUT), ToolPermissionError);
        await assert.rejects(t.registry.executeApproved(id, XMANAGER_RESTART_TOOL, INPUT, { ...APPROVED, agent_id: id }), ToolPermissionError);
    }
    await assert.rejects(t.registry.executeApproved('tank', XMANAGER_RESTART_TOOL, INPUT, { ...APPROVED, tool_id: 'ssh.xworker_action' }), /aprobación/);
    assert.equal(t.calls.length, 0);
    assert.equal(await t.registry.executeApproved('tank', XMANAGER_RESTART_TOOL, INPUT, APPROVED), 'restart');
    assert.equal(await t.registry.executeApproved('tank', XMANAGER_RESTART_TOOL, INPUT, { ...APPROVED, override: true }), 'restart');
    assert.deepEqual(t.calls, ['restart 43 124 false', 'restart 43 124 true']);
});

test('inputs inválidos se rechazan antes del handler', async () => {
    const t = setup();
    for (const i of [null, {}, { position: '0', q: 'ESPN' }, { position: 43, q: 'ESPN' }, { position: '43' }, { position: '43', channelid: '124' }]) {
        await assert.rejects(t.registry.invoke('sentinel', XMANAGER_DIAGNOSE_TOOL, i));
    }
    for (const i of [null, {}, { ...INPUT, channelid: 0 }, { ...INPUT, channelid: '124' }, { ...INPUT, position: '999' }]) {
        await assert.rejects(t.registry.executeApproved('tank', XMANAGER_RESTART_TOOL, i, APPROVED));
    }
    assert.equal(t.calls.length, 0);
});

// ---------------- Cooldown (RF-06) ----------------

function cooldown() {
    const store = new MemoryRosterStore();
    const c = fixedClock('2026-12-01T15:30:00Z');
    return { store, c, cd: new RestartCooldown({ store, clock: c.clock }) };
}

test('cooldown: 15 min exactos, aislado por (position, channelid), informa minutos restantes', async () => {
    assert.equal(RESTART_COOLDOWN_MS, 15 * 60_000);
    const { c, cd } = cooldown();
    await cd.acquire('43', 124);
    await cd.acquire('43', 125);
    await cd.acquire('44', 124);
    c.advance(3 * 60_000);
    await assert.rejects(cd.acquire('43', 124), (e: unknown) => e instanceof CooldownActiveError && e.remainingMs === 12 * 60_000 && /12 min/.test(e.message));
    c.advance(12 * 60_000 - 1);
    await assert.rejects(cd.acquire('43', 124), CooldownActiveError);
    c.advance(1);
    await cd.acquire('43', 124);
});

test('cooldown: persiste entre instancias (reinicio de xRoster)', async () => {
    const { store, c, cd } = cooldown();
    await cd.acquire('43', 124);
    await assert.rejects(new RestartCooldown({ store, clock: c.clock }).acquire('43', 124), CooldownActiveError);
});

test('cooldown: posición normalizada ("043" = "43")', async () => {
    const { cd } = cooldown();
    await cd.acquire('043', 124);
    await assert.rejects(cd.acquire('43', 124), CooldownActiveError);
});

test('cooldown: acquire concurrente concede exactamente uno', async () => {
    const { cd } = cooldown();
    const r = await Promise.allSettled(Array.from({ length: 8 }, () => cd.acquire('43', 124)));
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
});

test('cooldown: override humano lo salta y renueva la ventana', async () => {
    const { c, cd } = cooldown();
    await cd.acquire('43', 124);
    c.advance(10 * 60_000);
    await cd.acquire('43', 124, { override: true });
    assert.equal(await cd.remainingMs('43', 124), RESTART_COOLDOWN_MS);
});

test('cooldown: rollback restaura el estado previo (reinicio rechazado por xManager)', async () => {
    const { c, cd } = cooldown();
    const first = await cd.acquire('43', 124);
    await first.rollback();
    assert.equal(await cd.remainingMs('43', 124), 0);
    await cd.acquire('43', 124);
    c.advance(60_000);
    await (await cd.acquire('43', 124, { override: true })).rollback();
    assert.equal(await cd.remainingMs('43', 124), 14 * 60_000);
});

test('cooldown: BD caída o marca ilegible → fail-closed', async () => {
    const { store, cd, c } = cooldown();
    await store.setFlag('xmanager_restart:43:124', 'basura');
    await assert.rejects(cd.acquire('43', 124), CooldownActiveError);
    const broken = new RestartCooldown({ clock: c.clock, store: { getFlag: async () => { throw new Error('db'); }, setFlag: async () => {}, deleteFlag: async () => {} } });
    await assert.rejects(broken.acquire('43', 124), /db/);
    await assert.rejects(broken.acquire('43', 124), /db/, 'el lock en memoria se libera tras el error');
});

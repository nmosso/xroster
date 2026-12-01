// T-04 (REQ-2026-014 RF-02 · §7.1.2): RBAC por allowed_tools del ROLE.md, bloqueo duro L2 y auditoría.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadOrg } from '../src/org/orgLoader';
import {
    ProhibitedActionError, RiskApprovalRequiredError, ToolNotImplementedError, ToolPermissionError, ToolRegistry, UnknownToolError,
    memoryAuditSink, rosterAuditSink, type ToolAuditEvent
} from '../src/org/toolRegistry';
import { MemoryRosterStore } from '../src/db/memoryStore';

const org = loadOrg();

function setup() {
    const audit = memoryAuditSink();
    const registry = new ToolRegistry({ org, audit: audit.sink, clock: () => new Date('2026-11-30T12:00:00Z') });
    const calls: { tool: string; agent: string; input: unknown }[] = [];
    for (const id of ['wo.list', 'ssh.xworker_action', 'deploy.execute', 'monitoring.read_redis']) {
        registry.register(id, async (ctx) => { calls.push({ tool: ctx.toolId, agent: ctx.agentId, input: ctx.input }); return `ok:${id}`; });
    }
    return { registry, audit, calls };
}

test('sentinel → ssh.xworker_action: ToolPermissionError, sin invocar el handler y con auditoría', async () => {
    const { registry, audit, calls } = setup();
    await assert.rejects(registry.invoke('sentinel', 'ssh.xworker_action', { unit: 'xmanager' }), ToolPermissionError);
    assert.equal(calls.length, 0);
    const ev = audit.events.at(-1)!;
    assert.equal(ev.outcome, 'denied_rbac');
    assert.equal(ev.agent_id, 'sentinel');
    assert.equal(ev.tool_id, 'ssh.xworker_action');
    assert.equal(ev.risk_level, 'MEDIUM');
});

test('herramienta PROHIBITED (L2): ProhibitedActionError para cualquier funcionario, incluso Jarvis', async () => {
    const { registry, audit } = setup();
    for (const agent of ['jarvis', 'tank', 'cerverus'] as const) {
        await assert.rejects(registry.invoke(agent, 'shell.exec_arbitrary', { cmd: 'ls' }), ProhibitedActionError);
    }
    await assert.rejects(registry.invoke('jarvis', 'whatsapp.send_client_group', {}), ProhibitedActionError);
    assert.deepEqual(audit.events.map((e) => e.outcome), ['denied_prohibited', 'denied_prohibited', 'denied_prohibited', 'denied_prohibited']);
});

test('herramientas PROHIBITED no admiten handler (inaprobables por diseño)', () => {
    const { registry } = setup();
    assert.throws(() => registry.register('db.destructive_sql', async () => 'x'), ProhibitedActionError);
});

test('herramienta desconocida: UnknownToolError (registro y ejecución)', async () => {
    const { registry, audit } = setup();
    assert.throws(() => registry.register('tool.inventada', async () => 'x'), UnknownToolError);
    await assert.rejects(registry.invoke('jarvis', 'tool.inventada', {}), UnknownToolError);
    assert.equal(audit.events.at(-1)!.outcome, 'denied_unknown_tool');
});

test('funcionario desconocido: ToolPermissionError', async () => {
    const { registry } = setup();
    await assert.rejects(registry.invoke('intruso', 'wo.list', {}), ToolPermissionError);
});

test('LOW permitido: ejecuta el handler con el contexto y audita allowed', async () => {
    const { registry, audit, calls } = setup();
    assert.equal(await registry.invoke('jarvis', 'wo.list', { status: 'open' }), 'ok:wo.list');
    assert.deepEqual(calls, [{ tool: 'wo.list', agent: 'jarvis', input: { status: 'open' } }]);
    assert.equal(audit.events.at(-1)!.outcome, 'allowed');
});

test('MEDIUM/HIGH permitido por RBAC: invoke directo exige Risk Gate (RiskApprovalRequiredError) y no ejecuta', async () => {
    const { registry, audit, calls } = setup();
    await assert.rejects(registry.invoke('tank', 'ssh.xworker_action', {}), (e: unknown) => e instanceof RiskApprovalRequiredError && e.riskLevel === 'MEDIUM');
    await assert.rejects(registry.invoke('skipper', 'deploy.execute', {}), (e: unknown) => e instanceof RiskApprovalRequiredError && e.riskLevel === 'HIGH');
    assert.equal(calls.length, 0);
    assert.deepEqual(audit.events.map((e) => e.outcome), ['risk_required', 'risk_required']);
});

test('authorize: devuelve la ficha de la herramienta si el funcionario tiene permiso', () => {
    const { registry } = setup();
    assert.equal(registry.authorize('tank', 'ssh.xworker_action').minRiskLevel, 'MEDIUM');
    assert.throws(() => registry.authorize('atlas', 'deploy.execute'), ToolPermissionError);
});

test('herramienta permitida sin implementación en Ola 1: ToolNotImplementedError', async () => {
    const { registry } = setup();
    await assert.rejects(registry.invoke('jarvis', 'metrics.overview_read', {}), ToolNotImplementedError);
});

test('executeApproved: solo con aprobación confirmada de la misma herramienta y funcionario', async () => {
    const { registry, calls, audit } = setup();
    const ok = { code: 'RK-1234', status: 'confirmed' as const, agent_id: 'tank', tool_id: 'ssh.xworker_action' };
    assert.equal(await registry.executeApproved('tank', 'ssh.xworker_action', { unit: 'x' }, ok), 'ok:ssh.xworker_action');
    assert.equal(audit.events.at(-1)!.outcome, 'approved_execution');
    await assert.rejects(registry.executeApproved('tank', 'ssh.xworker_action', {}, { ...ok, status: 'pending' as never }), /aprobación/);
    await assert.rejects(registry.executeApproved('tank', 'xdevices.atomic_action', {}, ok), /aprobación/);
    await assert.rejects(registry.executeApproved('sentinel', 'ssh.xworker_action', {}, { ...ok, agent_id: 'sentinel' }), ToolPermissionError);
    assert.equal(calls.length, 1);
});

test('fallo del sink de auditoría no habilita la ejecución (fail-closed)', async () => {
    const registry = new ToolRegistry({ org, audit: async () => { throw new Error('db caída'); } });
    await assert.rejects(registry.invoke('sentinel', 'ssh.xworker_action', {}), ToolPermissionError);
});

test('rosterAuditSink: los bloqueos quedan en agent_audit_log (status unauthorized) para Cerverus', async () => {
    const store = new MemoryRosterStore();
    const registry = new ToolRegistry({ org, audit: rosterAuditSink(store) });
    await assert.rejects(registry.invoke('jarvis', 'secrets.export', {}), ProhibitedActionError);
    const page = await store.listAudit({ limit: 10, offset: 0, status: 'unauthorized' });
    assert.equal(page.total, 1);
    const row = page.rows[0]!;
    assert.equal(row.agent_name, 'jarvis');
    assert.match(row.message_id, /^toolreg:/);
    const meta = row.metadata as Partial<ToolAuditEvent> & { kind?: string };
    assert.equal(meta.kind, 'tool_registry');
    assert.equal(meta.outcome, 'denied_prohibited');
    assert.equal(meta.tool_id, 'secrets.export');
});

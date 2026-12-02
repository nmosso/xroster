// T-04 (REQ-2026-020 RF-05 · §7.3): Servidor MCP mcp-xroster (JSON-RPC 2.0 stdio, 7 tools, resiliencia ante caída/timeout).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MCP_PROTOCOL_VERSION, MCP_TOOLS, RosterMcpServer } from '../mcp/server';

test('MCP handshake: initialize, notification (null), ping y tools/list', async () => {
    const mcp = new RosterMcpServer({ baseUrl: 'http://xroster.local', token: 'tok' });
    const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init?.id, 1);
    assert.equal((init?.result as Record<string, unknown>)['protocolVersion'], MCP_PROTOCOL_VERSION);

    const notif = await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif, null);

    const ping = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(ping?.result, {});

    const list = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (list?.result as { tools: typeof MCP_TOOLS }).tools;
    assert.deepEqual(tools.map((t) => t.name), [
        'roster_health', 'skipper_catalog', 'skipper_plan_release', 'skipper_create_release',
        'roster_work_order_status', 'roster_list_pending_approvals', 'roster_decide_approval'
    ]);
});

test('MCP tools/call traduce cada tool al endpoint M2M correcto con Bearer token', async () => {
    const calls: { method: string; url: string; auth: string | null; body?: unknown }[] = [];
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
            method: init?.method ?? 'GET',
            url: String(u),
            auth: headers.get('authorization'),
            body: init?.body ? JSON.parse(String(init.body)) : undefined
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const mcp = new RosterMcpServer({ baseUrl: 'https://roster.xisrv.xyz/', token: 'secret-123', fetchImpl });

    await mcp.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'roster_health', arguments: {} } });
    await mcp.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'skipper_catalog', arguments: {} } });
    await mcp.handleMessage({
        jsonrpc: '2.0', id: 12, method: 'tools/call',
        params: { name: 'skipper_plan_release', arguments: { mode: 'production', targets: ['xclientsql', 'xmanager'] } }
    });
    await mcp.handleMessage({
        jsonrpc: '2.0', id: 13, method: 'tools/call',
        params: { name: 'skipper_create_release', arguments: { mode: 'production', targets: ['xmanager', 'cpanel-client'], rollback_plan: 'Revertir' } }
    });
    await mcp.handleMessage({
        jsonrpc: '2.0', id: 14, method: 'tools/call',
        params: { name: 'roster_work_order_status', arguments: { code: 'WO-1001' } }
    });
    await mcp.handleMessage({
        jsonrpc: '2.0', id: 15, method: 'tools/call',
        params: { name: 'roster_list_pending_approvals', arguments: { limit: 10 } }
    });
    await mcp.handleMessage({
        jsonrpc: '2.0', id: 16, method: 'tools/call',
        params: { name: 'roster_decide_approval', arguments: { code: 'RK-1001', decision: 'approve' } }
    });

    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
        'GET https://roster.xisrv.xyz/api/m2m/v1/health',
        'GET https://roster.xisrv.xyz/api/m2m/v1/releases/catalog',
        'POST https://roster.xisrv.xyz/api/m2m/v1/releases/plan',
        'POST https://roster.xisrv.xyz/api/m2m/v1/releases',
        'GET https://roster.xisrv.xyz/api/m2m/v1/work-orders/WO-1001',
        'GET https://roster.xisrv.xyz/api/m2m/v1/approvals/pending?limit=10',
        'POST https://roster.xisrv.xyz/api/m2m/v1/approvals/RK-1001/decision'
    ]);
    assert.ok(calls.every((c) => c.auth === 'Bearer secret-123'));
    assert.deepEqual(calls[2]?.body, { mode: 'production', targets: ['xclientsql', 'xmanager'] });
    assert.deepEqual(calls[3]?.body, { mode: 'production', targets: ['xmanager', 'cpanel-client'], rollback_plan: 'Revertir', requested_by: 'mcp:ide' });
});

test('MCP: el esquema de targets documenta el alcance de Skipper (solo stack xManager)', () => {
    for (const name of ['skipper_plan_release', 'skipper_create_release']) {
        const targets = (MCP_TOOLS.find((t) => t.name === name)!.inputSchema['properties'] as Record<string, { description?: string }>)['targets'];
        assert.match(String(targets?.description), /xclientsql, xmanager, cpanel-client/, name);
        assert.match(String(targets?.description), /xBackend.*NO se despliegan por Skipper/, name);
    }
});

test('L3 MCP: xRoster caído o respuesta HTTP 409/500 devuelve isError=true sin lanzar', async () => {
    const down = new RosterMcpServer({
        baseUrl: 'http://127.0.0.1:1', token: 'tok',
        fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch
    });
    const r1 = await down.handleMessage({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'roster_health', arguments: {} } });
    const res1 = r1?.result as { isError?: boolean; content: { text: string }[] };
    assert.equal(res1.isError, true);
    assert.match(res1.content[0]!.text, /ECONNREFUSED/);

    const errHttp = new RosterMcpServer({
        baseUrl: 'http://xroster.local', token: 'tok',
        fetchImpl: (async () => new Response(JSON.stringify({ error: 'missing_semaphore_templates' }), { status: 409 })) as typeof fetch
    });
    const r2 = await errHttp.handleMessage({
        jsonrpc: '2.0', id: 21, method: 'tools/call',
        params: { name: 'skipper_create_release', arguments: { mode: 'production', targets: ['cpanel-client'], rollback_plan: 'x' } }
    });
    const res2 = r2?.result as { isError?: boolean; content: { text: string }[] };
    assert.equal(res2.isError, true);
    assert.match(res2.content[0]!.text, /409[\s\S]*missing_semaphore_templates/);
});

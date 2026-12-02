// T-03 (REQ-2026-020 RF-04 · §7.1/§7.3): API REST M2M (/api/m2m/v1/*) — auth fail-closed, catálogo, plan, alta inmediata, aprobaciones y L3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Atlas } from '../src/agents/atlas';
import { Cerverus } from '../src/agents/cerverus';
import { Skipper } from '../src/agents/skipper';
import { MemoryRosterStore } from '../src/db/memoryStore';
import { createOrgCore } from '../src/org/core';
import { parseReleaseCatalog } from '../src/org/releaseCatalog';
import { createServer } from '../src/server';
import { DeployTools } from '../src/tools/deployTools';
import { SemaphoreClient } from '../src/tools/semaphoreClient';
import type { ProbeResult } from '../src/tools/securityProbes';
import { createApiM2mRouter } from '../src/web/apiM2mRouter';
import { fixedClock } from './helpers';

const SOURCE = readFileSync(join(__dirname, '..', 'org', 'release_catalog.yaml'), 'utf8');
const TOKEN = 'm2m-secret-token-1234567890abcdef';
// Catálogo del repo = stack xManager; solo cpanel-client está pendiente de alta en Semaphore.
const FULL_ENV = { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19' };

async function startM2m(opts: { token?: string | null; env?: Record<string, string>; dryRun?: boolean } = {}) {
    const clock = fixedClock('2026-12-01T12:00:00Z');
    const store = new MemoryRosterStore();
    const core = createOrgCore({ store, clock: clock.clock });
    await core.syncStaff();
    const catalog = parseReleaseCatalog(SOURCE, opts.env ?? FULL_ENV);
    const posts: Record<string, unknown>[] = [];
    const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
        const url = String(u);
        if (!url.startsWith('http://sem')) return new Response('', { status: 200 });
        if (url.endsWith('/api/ping')) return new Response('', { status: 200 });
        if (init?.method === 'POST') {
            posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
            return new Response(JSON.stringify({ id: 700 + posts.length, status: 'waiting' }), { status: 201 });
        }
        const m = /templates\/(\d+)$/.exec(url);
        if (m) {
            const id = Number(m[1]);
            const p = catalog.projects.find((x) => x.templateId === id || x.productionTemplateId === id);
            return new Response(JSON.stringify({ id, project_id: 1, name: p?.name ?? `T${id}`, playbook: p?.playbook ?? 'x.yml' }), { status: 200 });
        }
        if (url.endsWith('/tasks/last')) return new Response('[]', { status: 200 });
        if (url.endsWith('/output')) return new Response(JSON.stringify([{ output: 'PLAY RECAP ok' }]), { status: 200 });
        return new Response(JSON.stringify({ id: 701, status: 'success' }), { status: 200 });
    }) as typeof fetch;

    const allowed = [9, 10, 11, 13, 15];
    const semaphore = new SemaphoreClient({ baseUrl: 'http://sem', token: 'tok-123456', allowedProjectId: 1, allowedTemplates: allowed, catalogTemplates: catalog.templateIds, fetchImpl });
    const tools = new DeployTools({ semaphore, projectId: 1, allowedTemplates: allowed, catalog, fetchImpl, sleep: async () => {} });
    const probe = (id: ProbeResult['probe']) => async (): Promise<ProbeResult> => ({ probe: id, status: 'skipped', severity: null, detail: '', metrics: {} });
    const cerverus = new Cerverus({
        core, store, clock: clock.clock, catalog, notify: async () => {},
        authFailures: () => ({ unauthorized: 0, rate_limited: 0, last_at: null, top_ips: [] }),
        probes: { tls: probe('tls'), internal: probe('internal_403'), envPerms: probe('env_perms'), dbRole: probe('db_role') }
    });
    core.riskGate.onHighRisk((a) => cerverus.review(a));
    const atlas = new Atlas({ core, store, clock: clock.clock });
    const sent: string[] = [];
    const skipper = new Skipper({
        core, store, tools, semaphore, atlas, clock: clock.clock, dryRun: opts.dryRun ?? true, taskTimeoutMs: 10_000, pollIntervalMs: 10,
        notify: async (m) => { sent.push(m); }
    });
    skipper.register(core.scheduler);

    const apiM2m = createApiM2mRouter({
        token: opts.token === undefined ? TOKEN : opts.token,
        core, catalog, skipper, semaphore, dryRun: opts.dryRun ?? true, notify: async (m) => { sent.push(m); }
    });
    const srv = createServer({ secret: 'webhook-secret-123456', onMessage: async () => {}, apiM2m });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${TOKEN}`,
                ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
                ...headers
            },
            body: body !== undefined ? JSON.stringify(body) : undefined
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    return {
        base, call, posts, sent, core,
        close: () => new Promise<void>((r) => srv.close(() => r()))
    };
}

test('M2M auth fail-closed: sin token configurado → 503; token inválido → 401; X-Roster-Api-Key válido → 200', async () => {
    const off = await startM2m({ token: null });
    try {
        const r = await off.call('GET', '/api/m2m/v1/health');
        assert.equal(r.status, 503);
        assert.equal(r.json['error'], 'm2m_not_configured');
    } finally {
        await off.close();
    }

    const on = await startM2m();
    try {
        const bad = await on.call('GET', '/api/m2m/v1/health', undefined, { authorization: 'Bearer wrong' });
        assert.equal(bad.status, 401);
        const byHeader = await on.call('GET', '/api/m2m/v1/health', undefined, { authorization: '', 'x-roster-api-key': TOKEN });
        assert.equal(byHeader.status, 200);
        assert.deepEqual([byHeader.json['status'], byHeader.json['dry_run'], byHeader.json['semaphore_ok']], ['ok', true, true]);
    } finally {
        await on.close();
    }
});

test('M2M catalog & plan: muestra templates faltantes y valida reglas por modo', async () => {
    const bare = await startM2m({ env: {} });
    try {
        const cat = await bare.call('GET', '/api/m2m/v1/releases/catalog');
        assert.equal(cat.status, 200);
        const missing = cat.json['missing_templates'] as { project_id: string }[];
        assert.deepEqual(missing.map((m) => m.project_id), ['cpanel-client']);

        const plan = await bare.call('POST', '/api/m2m/v1/releases/plan', { mode: 'production', targets: ['cpanel-client', 'xmanager', 'xclientsql'] });
        assert.equal(plan.status, 200);
        assert.equal(plan.json['ok'], false);
        assert.deepEqual((plan.json['steps'] as { project_id: string }[]).map((s) => s.project_id), ['xclientsql', 'xmanager', 'cpanel-client']);

        const blockedCreate = await bare.call('POST', '/api/m2m/v1/releases', {
            mode: 'production', targets: ['cpanel-client'], rollback_plan: 'Revertir cpanel-client al build anterior'
        });
        assert.equal(blockedCreate.status, 409);
        assert.equal(blockedCreate.json['error'], 'missing_semaphore_templates');

        const invalid = await bare.call('POST', '/api/m2m/v1/releases/plan', { mode: 'test', targets: ['xmanager'], tenants: ['109'] });
        assert.equal(invalid.status, 400);
        // Sistemas fuera del alcance de Skipper (se despliegan por IA o manualmente): no son targets válidos.
        for (const target of ['xbackend', 'xserversql', 'cpanel-admin', 'proxmox-iptables']) {
            const out = await bare.call('POST', '/api/m2m/v1/releases/plan', { mode: 'production', targets: [target] });
            assert.equal(out.status, 400, target);
        }
    } finally {
        await bare.close();
    }
});

test('M2M flujo completo: crear release → preflight + Cerverus + RK-xxxx → consultar WO → aprobar → ejecutar dry-run', async () => {
    const srv = await startM2m({ dryRun: true });
    try {
        const created = await srv.call('POST', '/api/m2m/v1/releases', {
            mode: 'production',
            targets: ['xclientsql', 'xmanager', 'cpanel-client'],
            git_branch: 'devel',
            rollback_plan: 'Revertir xmanager y cpanel-client al tag anterior; migración inversa de xclientsql a mano',
            message: 'REQ-2026-019 production'
        });
        assert.equal(created.status, 201);
        assert.equal(created.json['status'], 'awaiting_risk_approval');
        assert.match(String(created.json['work_order']), /^WO-\d{4,6}$/);
        assert.match(String(created.json['approval_code']), /^RK-\d{4,6}$/);
        assert.ok(created.json['cerverus_verdict']);
        assert.notEqual(created.json['cerverus_verdict'], 'VETO_REQUIRES_HUMAN_OVERRIDE');

        const woCode = String(created.json['work_order']);
        const rkCode = String(created.json['approval_code']);

        const detail = await srv.call('GET', `/api/m2m/v1/work-orders/${woCode}`);
        assert.equal(detail.status, 200);
        assert.equal((detail.json['order'] as Record<string, unknown>)['status'], 'awaiting_risk_approval');

        const pending = await srv.call('GET', '/api/m2m/v1/approvals/pending');
        assert.equal(pending.status, 200);
        assert.equal((pending.json['items'] as unknown[]).length, 1);

        const decided = await srv.call('POST', `/api/m2m/v1/approvals/${rkCode}/decision`, {
            decision: 'approve', decided_by: 'director'
        });
        assert.equal(decided.status, 200);
        assert.equal(decided.json['outcome'], 'executed');
        assert.equal(srv.posts.length, 0);

        const after = await srv.call('GET', `/api/m2m/v1/work-orders/${woCode}`);
        assert.equal((after.json['order'] as Record<string, unknown>)['status'], 'done');
    } finally {
        await srv.close();
    }
});

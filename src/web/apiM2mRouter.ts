// API REST M2M v1 (REQ-2026-020 RF-04 · T-03): thin controllers para IDE / MCP / automatización.
// Auth por Bearer / X-Roster-Api-Key con timingSafeEqual (fail-closed 503 si XROSTER_M2M_TOKEN falta). Sin cookies ni CSRF de navegador.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { clampLimit } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize } from '../core/text';
import type { Skipper } from '../agents/skipper';
import type { OrgCore } from '../org/core';
import type { ReleaseCatalog } from '../org/releaseCatalog';
import { InvalidReleaseError, MissingTemplatesError, createPipelineOrder } from '../org/releaseOrders';
import { ReleasePlanError, buildReleasePlan } from '../org/releasePlanner';
import type { RiskDecisionOutcome } from '../org/riskGate';
import { decisionMessage } from '../org/riskMessages';
import { isRoleId } from '../org/types';
import { isWorkOrderStatus } from '../org/workOrderStore';
import type { SemaphoreClient } from '../tools/semaphoreClient';
import { DEFAULT_MAX_BODY, HttpError, asObject, readJson, sendJson } from './apiRouter';

export interface ApiM2mDeps {
    token: string | null;
    core: OrgCore;
    catalog: ReleaseCatalog;
    skipper: Pick<Skipper, 'processNow'>;
    semaphore: Pick<SemaphoreClient, 'ping'>;
    dryRun: boolean;
    notify: (text: string) => Promise<void>;
    logger?: Logger;
    maxBodyBytes?: number;
}

const WO_CODE_RE = /^WO-\d{4,6}$/;
const RK_CODE_RE = /^RK-\d{4,6}$/;

const DECISION_ERRORS: Partial<Record<RiskDecisionOutcome, [status: number, code: string]>> = {
    not_found: [404, 'risk_approval_not_found'],
    not_pending: [409, 'not_pending'],
    security_review_required: [409, 'security_review_required'],
    veto_override_required: [409, 'veto_override_required'],
    expired: [410, 'expired']
};

function tokenMatches(provided: string | null, expected: string): boolean {
    if (!provided || !expected) return false;
    const a = createHash('sha256').update(provided).digest();
    const b = createHash('sha256').update(expected).digest();
    return timingSafeEqual(a, b);
}

function extractToken(req: IncomingMessage): string | null {
    const auth = req.headers['authorization'];
    if (typeof auth === 'string') {
        const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
        if (m?.[1]) return m[1].trim();
    }
    const key = req.headers['x-roster-api-key'];
    if (typeof key === 'string' && key.trim()) return key.trim();
    return null;
}

function codeParam(raw: string | undefined, re: RegExp): string {
    let code: string;
    try {
        code = decodeURIComponent(raw ?? '').trim().toUpperCase();
    } catch {
        throw new HttpError(400, 'invalid_code');
    }
    if (!re.test(code)) throw new HttpError(400, 'invalid_code');
    return code;
}

function intParam(v: string | null, def: number): number {
    if (v === null || v.trim() === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
}

export function createApiM2mRouter(deps: ApiM2mDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
    const logger = deps.logger ?? silentLogger;
    const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY;

    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (!deps.token) {
            sendJson(res, 503, { error: 'm2m_not_configured' });
            return;
        }
        if (!tokenMatches(extractToken(req), deps.token)) {
            req.resume();
            sendJson(res, 401, { error: 'unauthorized' });
            return;
        }

        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = url.pathname.replace(/\/+$/, '') || '/';
        const method = req.method ?? 'GET';

        try {
            // GET /api/m2m/v1/health
            if (path === '/api/m2m/v1/health') {
                if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
                let semaphoreOk = false;
                try {
                    semaphoreOk = await deps.semaphore.ping();
                } catch {
                    semaphoreOk = false;
                }
                sendJson(res, 200, {
                    status: 'ok',
                    service: 'xroster',
                    dry_run: deps.dryRun,
                    semaphore_ok: semaphoreOk,
                    catalog_projects: deps.catalog.projects.length
                });
                return;
            }

            // GET /api/m2m/v1/releases/catalog
            if (path === '/api/m2m/v1/releases/catalog') {
                if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
                const projects = deps.catalog.projects.map((p) => ({
                    id: p.id,
                    name: p.name,
                    kind: p.kind,
                    order: p.order,
                    playbook: p.playbook,
                    template_id: p.templateId,
                    production_template_id: p.productionTemplateId,
                    requires_db_backup: p.requiresDbBackup,
                    supports_tenant_limit: p.supportsTenantLimit,
                    smoke_test_url: p.smokeTestUrl,
                    modes: p.modes
                }));
                const missingTemplates = deps.catalog.projects
                    .filter((p) => p.templateId === null)
                    .map((p) => ({ project_id: p.id, playbook: p.playbook, template_env: p.templateEnv }));
                sendJson(res, 200, {
                    project_id: deps.catalog.projectId,
                    dry_run: deps.dryRun,
                    projects,
                    missing_templates: missingTemplates
                });
                return;
            }

            // POST /api/m2m/v1/releases/plan
            if (path === '/api/m2m/v1/releases/plan') {
                if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
                const body = asObject(await readJson(req, maxBody));
                const plan = buildReleasePlan(deps.catalog, body);
                sendJson(res, 200, {
                    ok: plan.missing_templates.length === 0,
                    dry_run: deps.dryRun,
                    ...plan
                });
                return;
            }

            // POST /api/m2m/v1/releases
            if (path === '/api/m2m/v1/releases') {
                if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
                const body = asObject(await readJson(req, maxBody));
                const requestedBy = typeof body['requested_by'] === 'string' && body['requested_by'].trim()
                    ? neutralize(body['requested_by'].trim()).slice(0, 80)
                    : 'm2m';
                const created = await createPipelineOrder(deps.core.workOrders, deps.catalog, { requestedBy, channel: 'm2m' }, body);
                const processed = await deps.skipper.processNow(created.order.code);
                sendJson(res, 201, {
                    status: processed.order.status,
                    work_order: processed.order.code,
                    approval_code: processed.approval?.code ?? null,
                    dry_run: deps.dryRun,
                    mode: created.plan.mode,
                    steps: created.plan.steps,
                    cerverus_verdict: processed.approval?.security_review?.verdict ?? null,
                    failures: processed.failures,
                    detail: processed.detail
                });
                return;
            }

            // GET /api/m2m/v1/work-orders
            if (path === '/api/m2m/v1/work-orders') {
                if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
                const statusRaw = (url.searchParams.get('status') ?? '').trim();
                const status = statusRaw ? (isWorkOrderStatus(statusRaw) ? statusRaw : null) : undefined;
                if (status === null) throw new HttpError(400, 'invalid_status');
                const assignedRaw = (url.searchParams.get('assigned_to') ?? '').trim();
                if (assignedRaw && !isRoleId(assignedRaw)) throw new HttpError(400, 'invalid_assigned_to');
                const limit = clampLimit(intParam(url.searchParams.get('limit'), 50), 200);
                const items = await deps.core.workOrders.list({
                    ...(status ? { status } : {}),
                    ...(assignedRaw ? { assignedTo: assignedRaw } : {}),
                    limit
                });
                sendJson(res, 200, { items });
                return;
            }

            // GET /api/m2m/v1/work-orders/:code
            const woMatch = /^\/api\/m2m\/v1\/work-orders\/([^/]+)$/.exec(path);
            if (woMatch) {
                if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
                const code = codeParam(woMatch[1], WO_CODE_RE);
                const detail = await deps.core.workOrders.get(code);
                if (!detail) throw new HttpError(404, 'work_order_not_found');
                sendJson(res, 200, detail);
                return;
            }

            // GET /api/m2m/v1/approvals/pending
            if (path === '/api/m2m/v1/approvals/pending') {
                if (method !== 'GET') throw new HttpError(405, 'method_not_allowed');
                const limit = clampLimit(intParam(url.searchParams.get('limit'), 50), 200);
                const items = await deps.core.stores.riskApprovals.list({ status: 'pending', limit });
                sendJson(res, 200, { items });
                return;
            }

            // POST /api/m2m/v1/approvals/:code/decision
            const apMatch = /^\/api\/m2m\/v1\/approvals\/([^/]+)\/decision$/.exec(path);
            if (apMatch) {
                if (method !== 'POST') throw new HttpError(405, 'method_not_allowed');
                const code = codeParam(apMatch[1], RK_CODE_RE);
                const body = asObject(await readJson(req, maxBody));
                const decision = body['decision'];
                if (decision !== 'approve' && decision !== 'reject') throw new HttpError(400, 'invalid_decision');
                const decidedBy = typeof body['decided_by'] === 'string' && body['decided_by'].trim()
                    ? neutralize(body['decided_by'].trim()).slice(0, 80)
                    : 'm2m:human';
                const overrideVeto = body['override_veto'] === true;

                const out = decision === 'approve'
                    ? await deps.core.riskGate.confirm(code, { decidedBy, channel: 'm2m', overrideVeto })
                    : await deps.core.riskGate.cancel(code, { decidedBy, channel: 'm2m' });

                const mapped = DECISION_ERRORS[out.outcome];
                if (mapped) {
                    sendJson(res, mapped[0], { error: mapped[1], outcome: out.outcome, approval: out.approval ?? null });
                    return;
                }
                const vetoed = decision === 'approve' && out.approval?.security_review?.verdict === 'VETO_REQUIRES_HUMAN_OVERRIDE';
                const msg = decisionMessage(out, vetoed);
                if (msg) {
                    await deps.notify(msg).catch((err: unknown) => logger.error('m2m: no se pudo avisar decisión al War Room', { code, error: errorMessage(err) }));
                }
                sendJson(res, 200, { outcome: out.outcome, approval: out.approval ?? null, result: out.result ?? null });
                return;
            }

            sendJson(res, 404, { error: 'not_found' });
        } catch (err) {
            if (err instanceof HttpError) {
                sendJson(res, err.status, { error: err.code });
                return;
            }
            if (err instanceof MissingTemplatesError) {
                sendJson(res, 409, { error: 'missing_semaphore_templates', message: err.message, missing: err.missing });
                return;
            }
            if (err instanceof ReleasePlanError || err instanceof InvalidReleaseError) {
                sendJson(res, 400, { error: err.message });
                return;
            }
            logger.error('error en API M2M', { path, error: errorMessage(err) });
            sendJson(res, 500, { error: 'internal' });
        }
    };
}

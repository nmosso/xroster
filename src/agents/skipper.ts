// Skipper — N3 Releases & Despliegues (REQ-2026-017 T-03 + REQ-2026-020 RF-03). 100% determinista (0 tokens).
//   release-queue-check / processNow: reclama → preflight L0 → solicitud HIGH en RiskGate (dictamen de Cerverus + aprobación humana).
//   deploy.execute / deploy.rollback: solo corren vía RiskGate.confirm; en dry-run (por defecto) jamás disparan tareas.
import type { JsonObject, RosterStore } from '../db/store';
import { SIGNATURES } from '../core/jarvis';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize, truncate } from '../core/text';
import type { OrgCore } from '../org/core';
import type { RiskApproval } from '../org/riskApprovalStore';
import type { RiskAnalysis } from '../org/riskGate';
import type { PrecheckResult, RoutineRunOutcome, RoutineScheduler } from '../org/routineScheduler';
import type { ToolContext } from '../org/toolRegistry';
import type { WorkOrder } from '../org/workOrderStore';
import { isActiveTask, type DeployTools, type PipelineSpec, type PipelineStage, type PreflightReport, type ReleaseSpec } from '../tools/deployTools';
import { APPROVED_TEMPLATES, SemaphoreHttpError, type SemaphoreClient } from '../tools/semaphoreClient';
import type { Atlas } from './atlas';
import { PAUSED_REASON, isPaused, oneLine, presentApproval } from './routineSupport';

export const SKIPPER_RELEASE_FLAG = 'skipper_last_release';

const P0_EXCERPT = 600;
const STEP_OUTPUT_MAX = 1500;
const BACKUP_PROJECTS: ReadonlySet<string> = new Set(['backup_xserversql']);
const MANUAL_ROLLBACK_PROJECTS: ReadonlySet<string> = new Set(['xserversql', 'xclientsql']);

type Kind = 'deploy' | 'rollback';
type DeployToolId = 'deploy.execute' | 'deploy.rollback';

/** Último release (o rollback) exitoso; lo consume el digest de Jarvis. */
export interface SkipperRelease {
    generated_at: string;
    kind: Kind;
    work_order: string;
    approval_code: string;
    template_id: number;
    template_name: string;
    dryRun: boolean;
    task_id: number | null;
    smoke: string | null;
}

/** Resultado de `processNow(woCode)` para API M2M / MCP (REQ-2026-020 RF-03). */
export interface ProcessNowResult {
    order: WorkOrder;
    approval: RiskApproval | null;
    failures: string[];
    detail: string;
}

export interface StepResult {
    order: number;
    project_id: string;
    template_id: number;
    task_id: number | null;
    status: string;
    duration_ms: number;
    output: string;
    smoke_test: string | null;
    error?: string;
}

export interface SkipperOptions {
    core: Pick<OrgCore, 'registry' | 'workOrders' | 'riskGate' | 'stores'>;
    store: Pick<RosterStore, 'getFlag' | 'setFlag'>;
    tools: Pick<DeployTools, 'runPreflight' | 'pollTaskUntilDone' | 'runSmokeTest'> & Partial<Pick<DeployTools, 'busyReason'>>;
    semaphore: Pick<SemaphoreClient, 'runTask' | 'getTask'>;
    atlas: Pick<Atlas, 'release'>;
    /** Envío al War Room vía Jarvis. */
    notify: (text: string) => Promise<void>;
    /** Fail-safe: solo `false` explícito habilita la ejecución real. */
    dryRun: boolean;
    taskTimeoutMs: number;
    pollIntervalMs?: number;
    smokeTimeoutMs?: number;
    clock?: () => Date;
    logger?: Logger;
}

/** Solicitud aprobada y revalidada (legacy 1 template), lista para ejecutarse. */
interface Job {
    kind: Kind;
    approval: RiskApproval;
    order: WorkOrder;
    release: ReleaseSpec;
    template: NonNullable<PreflightReport['template']>;
}

/** Solicitud aprobada y revalidada (pipeline multi-etapa), lista para ejecutarse. */
interface PipelineJob {
    kind: Kind;
    approval: RiskApproval;
    order: WorkOrder;
    pipeline: PipelineSpec;
    payload: JsonObject;
}

interface Run {
    taskId: number | null;
    status: string;
    output: string;
    smoke: string | null;
    /** null = éxito. */
    failure: string | null;
    /** ¿La tarea pudo haber modificado algo? Un rechazo 4xx del disparo garantiza que no. */
    launched: boolean;
}

interface AttendOutcome {
    summary: string;
    approval: RiskApproval | null;
    failures: string[];
}

export class Skipper {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    /** Templates en ejecución en este proceso: cierra la ventana entre la revalidación y el POST. */
    private readonly busy = new Set<number>();

    constructor(private readonly o: SkipperOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        this.o.core.registry.register('deploy.execute', (ctx) => this.runApproved('deploy', ctx));
        this.o.core.registry.register('deploy.rollback', (ctx) => this.runApproved('rollback', ctx));
        scheduler.register('skipper', 'release-queue-check', { deterministic: true, precheck: () => this.queuePrecheck(), run: () => this.runQueue() });
    }

    // ---------------- release-queue-check & processNow ----------------

    private async queuePrecheck(): Promise<PrecheckResult> {
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        const open = await this.o.core.workOrders.countOpen('skipper');
        return open > 0 ? { hasWork: true, context: { open } } : { hasWork: false, reason: 'sin work_orders abiertas para skipper' };
    }

    private async runQueue(): Promise<RoutineRunOutcome> {
        const wo = await this.o.core.workOrders.claimNext('skipper');
        if (!wo) return { llmInvoked: false, tokensUsed: 0, summary: 'la orden ya fue reclamada' };
        try {
            const out = await this.attend(wo);
            return { llmInvoked: false, tokensUsed: 0, summary: `${wo.code}: ${out.summary}` };
        } catch (err) {
            await this.o.atlas.release(wo.code, 'skipper', errorMessage(err));
            throw new Error(`${wo.code}: ${errorMessage(err)}`);
        }
    }

    /** Atiende una orden puntual al instante (preflight → Cerverus → RiskGate HIGH) sin esperar el tick de 30 min. */
    async processNow(woCode: string): Promise<ProcessNowResult> {
        const existing = await this.o.core.workOrders.get(woCode);
        if (!existing) throw new Error(`No existe la work_order ${woCode}`);
        if (await isPaused(this.o.store)) return { order: existing.order, approval: null, failures: [], detail: PAUSED_REASON };
        const staff = (await this.o.core.stores.staff.list()).find((s) => s.agent_id === 'skipper');
        if (staff && staff.status !== 'active') return { order: existing.order, approval: null, failures: [], detail: 'skipper pausado' };

        const claimed = await this.o.core.workOrders.claim(woCode, 'skipper');
        if (!claimed) {
            const fresh = (await this.o.core.workOrders.get(woCode))?.order ?? existing.order;
            return { order: fresh, approval: null, failures: [], detail: `orden en estado ${fresh.status}` };
        }
        try {
            const out = await this.attend(claimed);
            const fresh = (await this.o.core.workOrders.get(woCode))?.order ?? claimed;
            return { order: fresh, approval: out.approval, failures: out.failures, detail: out.summary };
        } catch (err) {
            const msg = errorMessage(err);
            await this.o.atlas.release(claimed.code, 'skipper', msg);
            const fresh = (await this.o.core.workOrders.get(woCode))?.order ?? claimed;
            return { order: fresh, approval: null, failures: [], detail: msg };
        }
    }

    private async attend(wo: WorkOrder): Promise<AttendOutcome> {
        this.o.core.registry.authorize('skipper', 'deploy.preflight_check');
        const pre = await this.o.tools.runPreflight(wo.payload);
        if (!pre.ok || (!pre.pipeline && (!pre.release || !pre.template))) {
            // Visible para Atlas en el timeline; sin ruido en WhatsApp.
            await this.comment(wo.code, `⛔ Preflight rechazado:\n${pre.failures.map((f) => `• ${f}`).join('\n')}`);
            await this.o.core.workOrders.updateStatus(wo.code, 'skipper', 'blocked', neutralize(oneLine(`preflight: ${pre.failures.join(' · ')}`, 500)));
            return { summary: `bloqueada por preflight (${pre.failures.length})`, approval: null, failures: pre.failures };
        }

        if (pre.pipeline) {
            const p = pre.pipeline;
            const list = p.stages.map((s, i) => `${i + 1}. ${s.projectId} [${s.templateId}]`).join(', ');
            await this.comment(wo.code, [`🔎 Preflight OK · pipeline ${p.mode} (${p.stages.length} etapas): ${list}`, ...pre.warnings.map((w) => `⚠️ ${w}`)].join('\n'));
            const approval = await this.requestPipeline('deploy', wo, p, {});
            await this.o.core.workOrders.updateStatus(wo.code, 'skipper', 'awaiting_risk_approval', `solicitud ${approval.code} (${approval.risk_level})`);
            await this.present(wo, approval);
            return { summary: `solicitud ${approval.code} (${approval.risk_level}) a Dirección`, approval, failures: [] };
        }

        const { template: t, release } = pre;
        await this.comment(wo.code, [`🔎 Preflight OK · template [${t!.id}] ${t!.name} (${t!.playbook})`, ...pre.warnings.map((w) => `⚠️ ${w}`)].join('\n'));
        const approval = await this.request('deploy', wo, release!, t!, {});
        await this.o.core.workOrders.updateStatus(wo.code, 'skipper', 'awaiting_risk_approval', `solicitud ${approval.code} (${approval.risk_level})`);
        await this.present(wo, approval);
        return { summary: `solicitud ${approval.code} (${approval.risk_level}) a Dirección`, approval, failures: [] };
    }

    /** Solicitud HIGH (legacy 1 template); RiskGate dispara el dictamen de Cerverus al crearla. */
    private async request(kind: Kind, wo: WorkOrder, r: ReleaseSpec, t: Job['template'], extra: JsonObject): Promise<RiskApproval> {
        this.o.core.registry.authorize('skipper', 'risk.request_approval');
        const facts = { template_id: t.id, template_name: t.name, playbook: t.playbook, rollback_plan: r.rollbackPlan, dryRun: this.o.dryRun };
        const res = await this.o.core.riskGate.execute({
            agentId: 'skipper', toolId: TOOL[kind], workOrderId: wo.id,
            summary: neutralize(`${this.o.dryRun ? '[DRY-RUN] ' : ''}${LABEL[kind]} [${t.id}] ${oneLine(t.name, 60)} (${oneLine(t.playbook, 60)}) — ${wo.code}`),
            analysis: { ...analysis(kind, r), ...facts } as RiskAnalysis,
            input: {
                action: kind, work_order: wo.code, project_id: r.projectId, ...facts, debug: r.debug,
                ...(r.rollbackTemplateId !== null ? { rollback_template_id: r.rollbackTemplateId } : {}),
                ...(r.previousRef !== null ? { previous_ref: r.previousRef } : {}),
                ...(r.gitBranch !== null ? { git_branch: r.gitBranch } : {}),
                ...(r.limit !== null ? { limit: r.limit } : {}),
                ...(r.smokeTestUrl !== null ? { smoke_test_url: r.smokeTestUrl } : {}),
                ...extra
            }
        });
        if (res.status !== 'awaiting_approval') throw new Error(`${TOOL[kind]} no puede ejecutarse sin aprobación`);
        return res.approval;
    }

    /** Solicitud HIGH para pipeline multi-etapa; RiskGate dispara el dictamen de Cerverus al crearla. */
    private async requestPipeline(kind: Kind, wo: WorkOrder, p: PipelineSpec, extra: JsonObject): Promise<RiskApproval> {
        this.o.core.registry.authorize('skipper', 'risk.request_approval');
        const steps = p.stages.map((s, i) => ({
            order: i + 1, project_id: s.projectId, template_id: s.templateId, name: s.name, playbook: s.playbook, limit: s.limit,
            ...(s.smokeTestUrl !== null ? { smoke_test_url: s.smokeTestUrl } : {})
        }));
        const names = p.stages.map((s) => s.projectId).join(' → ');
        const res = await this.o.core.riskGate.execute({
            agentId: 'skipper', toolId: TOOL[kind], workOrderId: wo.id,
            summary: neutralize(`${this.o.dryRun ? '[DRY-RUN] ' : ''}${LABEL[kind]} pipeline ${p.mode} (${p.stages.length} etapas: ${oneLine(names, 90)}) — ${wo.code}`),
            analysis: { ...pipelineAnalysis(kind, p), mode: p.mode, steps_count: p.stages.length, rollback_plan: p.rollbackPlan, dryRun: this.o.dryRun } as RiskAnalysis,
            input: {
                action: kind, work_order: wo.code, project_id: p.projectId, mode: p.mode, targets: p.targets, tenants: p.tenants,
                steps, rollback_plan: p.rollbackPlan, dryRun: this.o.dryRun,
                ...(p.gitBranch !== null ? { git_branch: p.gitBranch } : {}),
                ...(p.previousRef !== null ? { previous_ref: p.previousRef } : {}),
                ...extra
            }
        });
        if (res.status !== 'awaiting_approval') throw new Error(`${TOOL[kind]} no puede ejecutarse sin aprobación`);
        return res.approval;
    }

    private present(wo: WorkOrder, a: RiskApproval): Promise<void> {
        return presentApproval({ registry: this.o.core.registry, notify: this.o.notify, now: this.clock(), logger: this.logger }, wo, a);
    }

    // ---------------- deploy.execute / deploy.rollback (post-aprobación) ----------------

    private async runApproved(kind: Kind, ctx: ToolContext): Promise<string> {
        // Defensa en profundidad: además del RiskGate, la fila debe existir, estar confirmada por un humano y dictaminada.
        const approval = ctx.approvalCode ? await this.o.core.stores.riskApprovals.get(ctx.approvalCode) : null;
        if (!approval || approval.status !== 'confirmed' || !approval.decided_by || !approval.security_review || approval.tool_id !== TOOL[kind]) {
            throw new Error(`${TOOL[kind]}: falta aprobación humana confirmada con dictamen de Cerverus`);
        }
        const payload = approval.action_payload;
        const order = (await this.o.core.workOrders.get(String(payload['work_order'])))?.order;
        const expected = kind === 'deploy' ? 'awaiting_risk_approval' : 'blocked';
        if (!order || order.id !== approval.work_order_id || order.status !== expected) {
            throw new Error(`${String(payload['work_order'])} no está ${expected}: no se ejecuta ${approval.code}`);
        }
        if (Array.isArray(payload['steps'])) return this.runApprovedPipeline(kind, approval, order, payload);
        if (this.o.dryRun || payload['dryRun'] !== false) return this.simulate(kind, approval, order);

        const templateId = Number(payload['template_id']);
        if (this.busy.has(templateId)) return this.reject(kind, order, approval, `el template ${templateId} ya se está ejecutando desde Skipper`);
        this.busy.add(templateId);
        try {
            this.o.core.registry.authorize('skipper', 'deploy.preflight_check');
            const pre = await this.o.tools.runPreflight(payload, kind); // el estado pudo cambiar desde la propuesta
            const still = kind === 'rollback' ? await this.stillRunning(payload) : null;
            if (!pre.ok || !pre.release || !pre.template || still) return await this.reject(kind, order, approval, [...pre.failures, ...(still ? [still] : [])].join(' · '));
            // Antes de disparar: Atlas no debe tratar como "ya ejecutada" una orden con la tarea en curso.
            await this.o.core.workOrders.updateStatus(order.code, 'skipper', 'in_progress', `${approval.code} confirmada por Dirección: ejecutando`);
            return await this.execute({ kind, approval, order, release: pre.release, template: pre.template });
        } finally {
            this.busy.delete(templateId);
        }
    }

    private async runApprovedPipeline(kind: Kind, approval: RiskApproval, order: WorkOrder, payload: JsonObject): Promise<string> {
        if (this.o.dryRun || payload['dryRun'] !== false) return this.simulatePipeline(kind, approval, order, payload);

        const rawSteps = payload['steps'] as Record<string, unknown>[];
        const lockIds = [...new Set(rawSteps.map((s) => Number(s?.['template_id'])).filter((n) => Number.isInteger(n) && n > 0))];
        const conflict = lockIds.find((id) => this.busy.has(id));
        if (conflict !== undefined) return this.reject(kind, order, approval, `el template ${conflict} ya se está ejecutando desde Skipper`);
        for (const id of lockIds) this.busy.add(id);
        try {
            this.o.core.registry.authorize('skipper', 'deploy.preflight_check');
            const pre = await this.o.tools.runPreflight(payload, kind);
            const still = kind === 'rollback' ? await this.stillRunning(payload) : null;
            if (!pre.ok || !pre.pipeline || still) return await this.reject(kind, order, approval, [...pre.failures, ...(still ? [still] : [])].join(' · '));
            await this.o.core.workOrders.updateStatus(order.code, 'skipper', 'in_progress', `${approval.code} confirmada por Dirección: ejecutando pipeline`);
            return await this.executePipeline({ kind, approval, order, pipeline: pre.pipeline, payload });
        } finally {
            for (const id of lockIds) this.busy.delete(id);
        }
    }

    /** Nada se disparó: la orden queda bloqueada con el motivo, sin contingencia. */
    private async reject(kind: Kind, order: WorkOrder, a: RiskApproval, reason: string): Promise<never> {
        const text = neutralize(oneLine(`${LABEL[kind]} ${a.code} no ejecutado: ${reason}`, 500));
        if (kind === 'deploy') await this.o.core.workOrders.updateStatus(order.code, 'skipper', 'blocked', text);
        else await this.comment(order.code, `⛔ ${text}`);
        throw new Error(text);
    }

    /** Un timeout de seguimiento no detiene la tarea en Semaphore: revertir en paralelo la pisaría. */
    private async stillRunning(payload: JsonObject): Promise<string | null> {
        const failed = payload['failed_task_id'];
        if (typeof failed !== 'number') return null;
        try {
            const task = await this.o.semaphore.getTask(Number(payload['project_id']), failed);
            return isActiveTask(task.status) ? `la tarea ${failed} sigue en curso (${task.status})` : null;
        } catch (err) {
            return `no se pudo verificar la tarea ${failed}: ${errorMessage(err)}`;
        }
    }

    private async simulate(kind: Kind, a: RiskApproval, order: WorkOrder): Promise<string> {
        const what = `${LABEL[kind]} [${String(a.action_payload['template_id'])}] ${String(a.action_payload['template_name'])}`;
        await this.comment(order.code, `🧪 DRY-RUN ${a.code}: ${what} simulado; no se disparó ninguna tarea en Semaphore.`);
        if (kind === 'deploy') {
            await this.o.core.workOrders.close(order.code, 'skipper', {
                status: 'done', result: { dryRun: true, approval_code: a.code, template_id: a.action_payload['template_id'], template_name: a.action_payload['template_name'] }
            });
            await this.saveFlag({
                kind, work_order: order.code, approval_code: a.code, template_id: Number(a.action_payload['template_id']),
                template_name: String(a.action_payload['template_name']), dryRun: true, task_id: null, smoke: null
            });
        }
        return `DRY-RUN: ${what} simulado (${order.code})`;
    }

    private async simulatePipeline(kind: Kind, a: RiskApproval, order: WorkOrder, payload: JsonObject): Promise<string> {
        const steps = (payload['steps'] as Record<string, unknown>[]) ?? [];
        const mode = String(payload['mode'] ?? 'production');
        const label = `${mode} (${steps.length} etapas)`;
        const stepResults: StepResult[] = steps.map((s, i) => ({
            order: i + 1, project_id: String(s['project_id'] ?? ''), template_id: Number(s['template_id'] ?? 0),
            task_id: null, status: 'simulated', duration_ms: 0, output: '', smoke_test: null
        }));
        await this.comment(order.code, `🧪 DRY-RUN ${a.code}: ${LABEL[kind]} pipeline ${label} simulado; no se disparó ninguna tarea en Semaphore.`);
        if (kind === 'deploy') {
            await this.o.core.workOrders.close(order.code, 'skipper', {
                status: 'done', result: { dryRun: true, approval_code: a.code, mode, step_results: stepResults }
            });
            await this.saveFlag({
                kind, work_order: order.code, approval_code: a.code, template_id: stepResults[0]?.template_id ?? 0,
                template_name: `pipeline ${label}`, dryRun: true, task_id: null, smoke: null
            });
        }
        return `DRY-RUN: pipeline ${label} simulado (${order.code})`;
    }

    private async execute(job: Job): Promise<string> {
        const run = await this.runTask(job);
        const { kind, approval, order, template } = job;
        const what = `${LABEL[kind]} [${template.id}] ${template.name}`;
        if (run.failure !== null) {
            await this.contingency(job, run, run.failure);
            throw new Error(neutralize(`${what} falló: ${run.failure} (${order.code})`));
        }
        const result = {
            dryRun: false, approval_code: approval.code, template_id: template.id, template_name: template.name, task_id: run.taskId, task_status: run.status,
            smoke: run.smoke, output: run.output
        };
        await this.saveFlag({
            kind, work_order: order.code, approval_code: approval.code, template_id: template.id, template_name: template.name, dryRun: false,
            task_id: run.taskId, smoke: run.smoke
        });
        // Revertido = el release de la orden no quedó aplicado: se cierra formalmente sin darlo por hecho.
        await this.o.core.workOrders.close(order.code, 'skipper', kind === 'deploy'
            ? { status: 'done', result }
            : { status: 'cancelled', result, reason: `release fallido y revertido por ${approval.code}` });
        return `${what} OK · tarea ${run.taskId}${run.smoke ? ` · smoke ${run.smoke}` : ''} (${order.code})`;
    }

    private async executePipeline(job: PipelineJob): Promise<string> {
        const { kind, approval, order, pipeline: p, payload } = job;
        const results: StepResult[] = [];
        const total = p.stages.length;
        const label = `pipeline ${p.mode} (${total} etapas)`;

        for (let i = 0; i < total; i++) {
            const stage = p.stages[i]!;
            const startedMs = this.clock().getTime();

            // Re-verificar concurrencia justo antes de cada etapa posterior
            if (i > 0 && this.o.tools.busyReason) {
                const busy = await this.o.tools.busyReason(stage.templateId);
                if (busy) {
                    const sr: StepResult = {
                        order: i + 1, project_id: stage.projectId, template_id: stage.templateId, task_id: null,
                        status: 'busy', duration_ms: Math.max(0, this.clock().getTime() - startedMs), output: '', smoke_test: null, error: busy
                    };
                    results.push(sr);
                    await this.tryComment(order.code, `⛔ Etapa ${i + 1}/${total} ${stage.projectId} detenida: ${busy}`, { step_result: sr as unknown as JsonObject });
                    await this.pipelineContingency(job, i, { taskId: null, status: 'busy', output: '', smoke: null, failure: busy, launched: false }, results);
                    throw new Error(neutralize(`${LABEL[kind]} ${label} falló en etapa ${i + 1}/${total} (${stage.projectId}): ${busy} (${order.code})`));
                }
            }

            const run = await this.runStageTask(job, stage, i + 1, total);
            const boundedOutput = boundOutput(run.output);
            const sr: StepResult = {
                order: i + 1, project_id: stage.projectId, template_id: stage.templateId, task_id: run.taskId,
                status: run.status, duration_ms: Math.max(0, this.clock().getTime() - startedMs), output: boundedOutput, smoke_test: run.smoke,
                ...(run.failure ? { error: run.failure } : {})
            };
            results.push(sr);
            const icon = run.failure === null ? '✅' : '❌';
            await this.tryComment(
                order.code,
                `${icon} Etapa ${i + 1}/${total} ${stage.projectId} [${stage.templateId}] → ${run.status}${run.smoke ? ` · smoke ${run.smoke}` : ''}${run.failure ? ` · ${run.failure}` : ''}`,
                { step_result: sr as unknown as JsonObject }
            );

            if (run.failure !== null) {
                await this.pipelineContingency(job, i, { ...run, output: boundedOutput }, results);
                throw new Error(neutralize(`${LABEL[kind]} ${label} falló en etapa ${i + 1}/${total} (${stage.projectId}): ${run.failure} (${order.code})`));
            }
        }

        const last = results[results.length - 1]!;
        const lastSmoke = [...results].reverse().find((r) => r.smoke_test !== null)?.smoke_test ?? null;
        const result: JsonObject = { dryRun: false, approval_code: approval.code, mode: p.mode, step_results: results as unknown as JsonObject[] };
        await this.saveFlag({
            kind, work_order: order.code, approval_code: approval.code, template_id: results[0]?.template_id ?? 0,
            template_name: label, dryRun: false, task_id: last.task_id, smoke: lastSmoke
        });

        if (kind === 'rollback') {
            const manual = Array.isArray(payload['manual_steps']) ? (payload['manual_steps'] as unknown[]).map(String).filter(Boolean) : [];
            if (manual.length > 0) {
                await this.tryComment(order.code, `⚠️ Rollback automático completado (${approval.code}), pero queda pendiente reversión manual de: ${manual.join(', ')}.`, {
                    manual_steps: manual, step_results: results as unknown as JsonObject[]
                });
                await this.o.core.workOrders.updateStatus(order.code, 'skipper', 'blocked', neutralize(`rollback parcial: pendiente reversión manual de ${manual.join(', ')}`));
                return `${LABEL[kind]} ${label} parcial (manual pendiente: ${manual.join(', ')}) (${order.code})`;
            }
            await this.o.core.workOrders.close(order.code, 'skipper', { status: 'cancelled', result, reason: `release fallido y revertido por ${approval.code}` });
            return `${LABEL[kind]} ${label} OK (${order.code})`;
        }

        await this.o.core.workOrders.close(order.code, 'skipper', { status: 'done', result });
        return `${LABEL[kind]} ${label} OK (${order.code})`;
    }

    /** Nunca lanza: todo desenlace posterior al disparo debe llegar a `execute`. */
    private async runTask({ kind, approval, order, release: r, template }: Job): Promise<Run> {
        const run: Run = { taskId: null, status: 'sin disparar', output: '', smoke: null, failure: null, launched: true };
        try {
            const task = await this.o.semaphore.runTask(r.projectId, template.id, {
                message: `xRoster ${order.code} · ${approval.code}`, ...(r.gitBranch !== null ? { git_branch: r.gitBranch } : {}),
                ...(r.limit !== null ? { limit: r.limit } : {}), ...(r.debug ? { debug: true } : {})
            });
            run.taskId = task.id;
        } catch (err) {
            run.launched = !(err instanceof SemaphoreHttpError && err.status < 500);
            run.failure = `${run.launched ? 'disparo con resultado incierto' : 'Semaphore rechazó el disparo'}: ${errorMessage(err)}`;
            return run;
        }
        try {
            // Trazabilidad inmediata: si el proceso se reinicia, la tarea sigue identificada en el timeline.
            await this.tryComment(order.code, `🚀 ${LABEL[kind]} ${approval.code}: tarea ${run.taskId} disparada en Semaphore.`);
            const done = await this.o.tools.pollTaskUntilDone(r.projectId, run.taskId, {
                timeoutMs: this.o.taskTimeoutMs, ...(this.o.pollIntervalMs !== undefined ? { pollIntervalMs: this.o.pollIntervalMs } : {})
            });
            run.status = done.status;
            run.output = done.output;
            if (done.status !== 'success') {
                run.failure = done.status === 'timeout' ? `la tarea ${run.taskId} no terminó en ${Math.round(this.o.taskTimeoutMs / 1000)} s` : `la tarea ${run.taskId} terminó en ${done.status}`;
                return run;
            }
            if (r.smokeTestUrl !== null) {
                this.o.core.registry.authorize('skipper', 'deploy.smoke_test');
                const smoke = await this.o.tools.runSmokeTest(r.smokeTestUrl, this.o.smokeTimeoutMs);
                run.smoke = smoke.detail;
                if (!smoke.ok) run.failure = `smoke test fallido (${smoke.detail})`;
            }
        } catch (err) {
            run.failure = `seguimiento interrumpido: ${errorMessage(err)}`;
        }
        return run;
    }

    /** Ejecuta una etapa de pipeline; nunca lanza. */
    private async runStageTask({ kind, approval, order, pipeline: p }: PipelineJob, stage: PipelineStage, stepNum: number, total: number): Promise<Run> {
        const run: Run = { taskId: null, status: 'sin disparar', output: '', smoke: null, failure: null, launched: true };
        try {
            const task = await this.o.semaphore.runTask(p.projectId, stage.templateId, {
                message: `xRoster ${order.code} · ${approval.code} · ${stepNum}/${total} ${stage.projectId}`,
                ...(p.gitBranch !== null ? { git_branch: p.gitBranch } : {}),
                ...(stage.limit !== null ? { limit: stage.limit } : {})
            });
            run.taskId = task.id;
        } catch (err) {
            run.launched = !(err instanceof SemaphoreHttpError && err.status < 500);
            run.failure = `${run.launched ? 'disparo con resultado incierto' : 'Semaphore rechazó el disparo'}: ${errorMessage(err)}`;
            return run;
        }
        try {
            await this.tryComment(order.code, `🚀 ${LABEL[kind]} ${approval.code} · ${stepNum}/${total} ${stage.projectId}: tarea ${run.taskId} disparada en Semaphore.`);
            const done = await this.o.tools.pollTaskUntilDone(p.projectId, run.taskId, {
                timeoutMs: this.o.taskTimeoutMs, ...(this.o.pollIntervalMs !== undefined ? { pollIntervalMs: this.o.pollIntervalMs } : {})
            });
            run.status = done.status;
            run.output = done.output;
            if (done.status !== 'success') {
                run.failure = done.status === 'timeout' ? `la tarea ${run.taskId} no terminó en ${Math.round(this.o.taskTimeoutMs / 1000)} s` : `la tarea ${run.taskId} terminó en ${done.status}`;
                return run;
            }
            if (stage.smokeTestUrl !== null) {
                this.o.core.registry.authorize('skipper', 'deploy.smoke_test');
                const smoke = await this.o.tools.runSmokeTest(stage.smokeTestUrl, this.o.smokeTimeoutMs);
                run.smoke = smoke.detail;
                if (!smoke.ok) run.failure = `smoke test fallido (${smoke.detail})`;
            }
        } catch (err) {
            run.failure = `seguimiento interrumpido: ${errorMessage(err)}`;
        }
        return run;
    }

    // ---------------- Contingencia ----------------

    /** Cada paso es independiente: la caída de uno (BD, Evolution) no impide los demás. */
    private async contingency(job: Job, run: Run, cause: string): Promise<void> {
        const { kind, approval, order, release: r, template } = job;
        const step = async (label: string, fn: () => Promise<unknown>): Promise<boolean> => {
            try {
                await fn();
                return true;
            } catch (err) {
                this.logger.error(`skipper: contingencia incompleta (${label})`, { code: order.code, error: errorMessage(err) });
                return false;
            }
        };
        const failed = neutralize(oneLine(`${LABEL[kind]} ${approval.code} falló: ${cause}`, 500));
        await step('evidencia', () => this.comment(order.code, `❌ ${failed}\n${run.output}`));
        await step('bloqueo', () => this.o.core.workOrders.updateStatus(order.code, 'skipper', 'blocked', failed));

        const target = r.rollbackTemplateId ?? (r.previousRef !== null ? r.templateId : null);
        const willRollback = kind === 'deploy' && run.launched && target !== null;
        const next = willRollback ? 'se solicita rollback (requiere aprobación L1+)' : run.launched ? 'requiere rollback manual según rollback_plan' : 'sin cambios aplicados: no requiere rollback';
        const lines = [
            `${SIGNATURES.jarvis} → Dirección`, `🚨 *Skipper* · P0 · ${LABEL[kind]} fallido — ${order.code}`, `• [${template.id}] ${oneLine(template.name, 80)} · ${approval.code}`,
            `• Causa: ${oneLine(cause, 200)}`, `• Contingencia: ${next}`
        ];
        if (run.output) lines.push('• Extracto:', run.output.slice(-P0_EXCERPT).trim());
        const delivered = await step('P0', async () => {
            this.o.core.registry.authorize('jarvis', 'whatsapp.send_war_room');
            await this.o.notify(neutralize(lines.join('\n')));
        });
        if (!delivered) await this.tryComment(order.code, '⚠️ P0 sin entregar al War Room: ver logs y avisar a Dirección por otro canal.');
        if (!willRollback) return;

        await step('rollback', async () => {
            const approved = APPROVED_TEMPLATES[target]!;
            const a = await this.request('rollback', order,
                { ...r, templateId: target, gitBranch: r.previousRef, rollbackTemplateId: null, previousRef: null },
                target === template.id ? template : { id: target, name: approved.name, playbook: approved.playbook },
                { reverts: approval.code, ...(run.taskId !== null ? { failed_task_id: run.taskId } : {}) });
            await this.present(order, a);
        });
    }

    /** Contingencia fail-fast para pipeline multi-etapa (REQ-2026-020 §7.3.1). */
    private async pipelineContingency(job: PipelineJob, failedIdx: number, run: Run, results: StepResult[]): Promise<void> {
        const { kind, approval, order, pipeline: p } = job;
        const stage = p.stages[failedIdx]!;
        const total = p.stages.length;
        const cause = run.failure ?? 'error desconocido';
        const step = async (label: string, fn: () => Promise<unknown>): Promise<boolean> => {
            try {
                await fn();
                return true;
            } catch (err) {
                this.logger.error(`skipper: contingencia incompleta (${label})`, { code: order.code, error: errorMessage(err) });
                return false;
            }
        };
        const failed = neutralize(oneLine(`${LABEL[kind]} ${approval.code} falló en etapa ${failedIdx + 1}/${total} (${stage.projectId}): ${cause}`, 500));
        await step('evidencia', () => this.comment(order.code, `❌ ${failed}\n${run.output}`, { step_results: results as unknown as JsonObject[] }));
        await step('bloqueo', () => this.o.core.workOrders.updateStatus(order.code, 'skipper', 'blocked', failed));

        // Etapas efectivamente disparadas que pueden haber modificado estado (excluye backups preventivos)
        const touched = [...p.stages.slice(0, failedIdx), ...(run.launched ? [stage] : [])].filter((s) => !BACKUP_PROJECTS.has(s.projectId));
        const manualSteps = touched.filter((s) => MANUAL_ROLLBACK_PROJECTS.has(s.projectId)).map((s) => s.projectId);
        const reversible = touched.filter((s) => !MANUAL_ROLLBACK_PROJECTS.has(s.projectId)).reverse();
        const skipped = p.stages.slice(failedIdx + 1).map((s) => s.projectId);
        const willRollback = kind === 'deploy' && reversible.length > 0 && p.previousRef !== null;

        let next: string;
        if (touched.length === 0) {
            next = 'sin cambios aplicados: no requiere rollback';
        } else if (willRollback) {
            next = manualSteps.length > 0
                ? `se solicita rollback automático (${reversible.map((s) => s.projectId).join(' → ')}); ${manualSteps.join(', ')} requiere reversión manual`
                : `se solicita rollback automático (${reversible.map((s) => s.projectId).join(' → ')})`;
        } else {
            next = manualSteps.length > 0
                ? `requiere rollback manual (${manualSteps.join(', ')} y etapas aplicadas)`
                : 'requiere rollback manual según rollback_plan';
        }

        const lines = [
            `${SIGNATURES.jarvis} → Dirección`,
            `🚨 *Skipper* · P0 · ${LABEL[kind]} pipeline ${p.mode} fallido — ${order.code}`,
            `• Etapa ${failedIdx + 1}/${total}: ${stage.projectId} [${stage.templateId}] · ${approval.code}`,
            `• Causa: ${oneLine(cause, 200)}`,
            `• Contingencia: ${next}`
        ];
        if (skipped.length > 0) lines.push(`• No ejecutados: ${skipped.join(', ')}`);
        if (run.output) lines.push('• Extracto:', run.output.slice(-P0_EXCERPT).trim());

        const delivered = await step('P0', async () => {
            this.o.core.registry.authorize('jarvis', 'whatsapp.send_war_room');
            await this.o.notify(neutralize(lines.join('\n')));
        });
        if (!delivered) await this.tryComment(order.code, '⚠️ P0 sin entregar al War Room: ver logs y avisar a Dirección por otro canal.');
        if (!willRollback) return;

        await step('rollback', async () => {
            const rbSpec: PipelineSpec = {
                projectId: p.projectId, mode: p.mode, targets: p.targets, tenants: p.tenants,
                stages: reversible, rollbackPlan: p.rollbackPlan, previousRef: null, gitBranch: p.previousRef
            };
            const a = await this.requestPipeline('rollback', order, rbSpec, {
                reverts: approval.code,
                manual_steps: manualSteps,
                ...(run.taskId !== null ? { failed_task_id: run.taskId } : {})
            });
            await this.present(order, a);
        });
    }

    private async comment(code: string, text: string, data: JsonObject = {}): Promise<void> {
        await this.o.core.workOrders.comment(code, 'skipper', truncate(neutralize(text)), data);
    }

    private async tryComment(code: string, text: string, data: JsonObject = {}): Promise<void> {
        try {
            await this.comment(code, text, data);
        } catch (err) {
            this.logger.error('skipper: no se pudo comentar la orden', { code, error: errorMessage(err) });
        }
    }

    private async saveFlag(f: Omit<SkipperRelease, 'generated_at'>): Promise<void> {
        try {
            await this.o.store.setFlag(SKIPPER_RELEASE_FLAG, JSON.stringify({ generated_at: this.clock().toISOString(), ...f } satisfies SkipperRelease));
        } catch (err) {
            this.logger.error('skipper: no se pudo asentar el último release', { code: f.work_order, error: errorMessage(err) });
        }
    }
}

const TOOL: Record<Kind, DeployToolId> = { deploy: 'deploy.execute', rollback: 'deploy.rollback' };
const LABEL: Record<Kind, string> = { deploy: 'Deploy', rollback: 'Rollback' };

function boundOutput(raw: string): string {
    const clean = neutralize(raw);
    return clean.length <= STEP_OUTPUT_MAX ? clean : clean.slice(-STEP_OUTPUT_MAX);
}

function analysis(kind: Kind, r: ReleaseSpec): RiskAnalysis {
    const t = APPROVED_TEMPLATES[r.templateId]!;
    const network = t.kind === 'network';
    const automatic = kind === 'rollback' || r.rollbackTemplateId !== null || r.previousRef !== null;
    return {
        impact: { level: 'HIGH', note: `${LABEL[kind].toLowerCase()} en producción vía ${t.playbook}` },
        reversibility: t.kind === 'sql' && !automatic
            ? { level: 'HIGH', note: 'migración SQL sin template de rollback: reversión manual' }
            : { level: 'MEDIUM', note: automatic ? 'reversión por template con nueva aprobación' : 'reversión manual según rollback_plan' },
        exposure: t.fleet || network
            ? { level: 'HIGH', note: t.fleet ? 'alcance: flota completa' : 'alcance: red de los nodos Proxmox' }
            : { level: 'MEDIUM', note: r.limit ? `alcance limitado: ${r.limit}` : 'alcance definido por el template' },
        security: network ? { level: 'HIGH', note: 'modifica reglas de firewall' } : { level: 'LOW', note: 'sin cambios de credenciales, puertos ni permisos' },
        budget: { level: 'LOW', note: 'sin consumo LLM' }
    };
}

function pipelineAnalysis(kind: Kind, p: PipelineSpec): RiskAnalysis {
    const hasSql = p.stages.some((s) => MANUAL_ROLLBACK_PROJECTS.has(s.projectId));
    const hasNetwork = p.stages.some((s) => s.projectId === 'proxmox-iptables');
    const fleet = p.mode === 'production' && p.stages.some((s) => s.projectId === 'xmanager' || s.projectId === 'xclientsql');
    const automatic = kind === 'rollback' || p.previousRef !== null;
    return {
        impact: { level: 'HIGH', note: `${LABEL[kind].toLowerCase()} pipeline ${p.mode} (${p.stages.length} etapas)` },
        reversibility: hasSql
            ? { level: 'HIGH', note: 'incluye migración SQL: reversión manual de BD respaldada por backup preventivo' }
            : { level: 'MEDIUM', note: automatic ? 'reversión automática por etapas con nueva aprobación' : 'reversión manual según rollback_plan' },
        exposure: fleet || hasNetwork
            ? { level: 'HIGH', note: fleet ? 'alcance: flota completa' : 'alcance: red de los nodos Proxmox' }
            : { level: 'MEDIUM', note: p.tenants.length > 0 ? `alcance limitado: ${p.tenants.join(', ')}` : `alcance modo ${p.mode}` },
        security: hasNetwork ? { level: 'HIGH', note: 'modifica reglas de firewall' } : { level: 'LOW', note: 'sin cambios de credenciales, puertos ni permisos' },
        budget: { level: 'LOW', note: 'sin consumo LLM' }
    };
}

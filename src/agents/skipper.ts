// Skipper — N3 Releases & Despliegues (REQ-2026-017 T-03 · RF-01..RF-05). 100% determinista (0 tokens).
//   release-queue-check: reclama → preflight L0 → solicitud HIGH en RiskGate (dictamen de Cerverus + aprobación humana).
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
import { isActiveTask, type DeployTools, type PreflightReport, type ReleaseSpec } from '../tools/deployTools';
import { APPROVED_TEMPLATES, SemaphoreHttpError, type SemaphoreClient } from '../tools/semaphoreClient';
import type { Atlas } from './atlas';
import { PAUSED_REASON, isPaused, oneLine, presentApproval } from './routineSupport';

export const SKIPPER_RELEASE_FLAG = 'skipper_last_release';

const P0_EXCERPT = 600;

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

export interface SkipperOptions {
    core: Pick<OrgCore, 'registry' | 'workOrders' | 'riskGate' | 'stores'>;
    store: Pick<RosterStore, 'getFlag' | 'setFlag'>;
    tools: Pick<DeployTools, 'runPreflight' | 'pollTaskUntilDone' | 'runSmokeTest'>;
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

/** Solicitud aprobada y revalidada, lista para ejecutarse. */
interface Job {
    kind: Kind;
    approval: RiskApproval;
    order: WorkOrder;
    release: ReleaseSpec;
    template: NonNullable<PreflightReport['template']>;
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

    // ---------------- release-queue-check ----------------

    private async queuePrecheck(): Promise<PrecheckResult> {
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        const open = await this.o.core.workOrders.countOpen('skipper');
        return open > 0 ? { hasWork: true, context: { open } } : { hasWork: false, reason: 'sin work_orders abiertas para skipper' };
    }

    private async runQueue(): Promise<RoutineRunOutcome> {
        const wo = await this.o.core.workOrders.claimNext('skipper');
        if (!wo) return { llmInvoked: false, tokensUsed: 0, summary: 'la orden ya fue reclamada' };
        try {
            return { llmInvoked: false, tokensUsed: 0, summary: `${wo.code}: ${await this.attend(wo)}` };
        } catch (err) {
            await this.o.atlas.release(wo.code, 'skipper', errorMessage(err));
            throw new Error(`${wo.code}: ${errorMessage(err)}`);
        }
    }

    private async attend(wo: WorkOrder): Promise<string> {
        this.o.core.registry.authorize('skipper', 'deploy.preflight_check');
        const pre = await this.o.tools.runPreflight(wo.payload);
        if (!pre.ok || !pre.release || !pre.template) {
            // Visible para Atlas en el timeline; sin ruido en WhatsApp.
            await this.comment(wo.code, `⛔ Preflight rechazado:\n${pre.failures.map((f) => `• ${f}`).join('\n')}`);
            await this.o.core.workOrders.updateStatus(wo.code, 'skipper', 'blocked', neutralize(oneLine(`preflight: ${pre.failures.join(' · ')}`, 500)));
            return `bloqueada por preflight (${pre.failures.length})`;
        }
        const { template: t } = pre;
        await this.comment(wo.code, [`🔎 Preflight OK · template [${t.id}] ${t.name} (${t.playbook})`, ...pre.warnings.map((w) => `⚠️ ${w}`)].join('\n'));
        const approval = await this.request('deploy', wo, pre.release, t, {});
        await this.o.core.workOrders.updateStatus(wo.code, 'skipper', 'awaiting_risk_approval', `solicitud ${approval.code} (${approval.risk_level})`);
        await this.present(wo, approval);
        return `solicitud ${approval.code} (${approval.risk_level}) a Dirección`;
    }

    /** Solicitud HIGH; RiskGate dispara el dictamen de Cerverus al crearla. */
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
        if (this.o.dryRun || payload['dryRun'] !== false) return this.simulate(kind, approval, order);

        const templateId = Number(payload['template_id']);
        if (this.busy.has(templateId)) return this.reject(kind, order, approval, `el template ${templateId} ya se está ejecutando desde Skipper`);
        this.busy.add(templateId);
        try {
            this.o.core.registry.authorize('skipper', 'deploy.preflight_check');
            const pre = await this.o.tools.runPreflight(payload); // el estado pudo cambiar desde la propuesta
            const still = kind === 'rollback' ? await this.stillRunning(payload) : null;
            if (!pre.ok || !pre.release || !pre.template || still) return await this.reject(kind, order, approval, [...pre.failures, ...(still ? [still] : [])].join(' · '));
            // Antes de disparar: Atlas no debe tratar como "ya ejecutada" una orden con la tarea en curso.
            await this.o.core.workOrders.updateStatus(order.code, 'skipper', 'in_progress', `${approval.code} confirmada por Dirección: ejecutando`);
            return await this.execute({ kind, approval, order, release: pre.release, template: pre.template });
        } finally {
            this.busy.delete(templateId);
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

    private async comment(code: string, text: string): Promise<void> {
        await this.o.core.workOrders.comment(code, 'skipper', truncate(neutralize(text)));
    }

    private async tryComment(code: string, text: string): Promise<void> {
        try {
            await this.comment(code, text);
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

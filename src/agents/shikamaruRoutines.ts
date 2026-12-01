// Rutinas de Shikamaru N2 (REQ-2026-016 T-05 · RF-03): sincronización de Planning-X, análisis de work_orders y revisión en capacidad ociosa.
// Pre-checks deterministas (0 tokens); el LLM solo corre con una orden reclamada. Publicar un borrador es MEDIUM (RiskGate); main es L2.
// Shikamaru no tiene wo.update_status: los cambios de estado los registra Atlas.
import type { RosterStore } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import { neutralize, truncate } from '../core/text';
import type { OrgCore } from '../org/core';
import type { ProviderBudgetSnapshot } from '../org/budgetGuard';
import type { RiskAnalysis } from '../org/riskGate';
import type { PrecheckResult, RoutineRunOutcome, RoutineScheduler } from '../org/routineScheduler';
import type { WorkOrder } from '../org/workOrderStore';
import { DRAFTS_DIR, type PlanningRepo } from '../tools/planningRepo';
import type { Atlas } from './atlas';
import { HEADROOM_MAX_PCT, hasHeadroom } from './axelrod';
import { PAUSED_REASON, isPaused, oneLine, presentApproval, readJsonFlag } from './routineSupport';
import type { Shikamaru } from './shikamaru';

export const SHIKAMARU_SYNC_FLAG = 'shikamaru_last_sync';

const LIST_MAX = 200;
const DRAFT_ANALYSIS: RiskAnalysis = {
    impact: { level: 'LOW', note: 'solo documentación en una rama de borradores' },
    reversibility: { level: 'LOW', note: 'la rama puede eliminarse sin afectar main' },
    exposure: { level: 'MEDIUM', note: 'publica contenido en el repositorio Planning-X' },
    security: { level: 'LOW', note: 'sin credenciales ni cambios de código' },
    budget: { level: 'LOW', note: 'el análisis ya fue consumido' }
};

export interface ShikamaruRoutinesOptions {
    core: Pick<OrgCore, 'registry' | 'workOrders' | 'riskGate' | 'budget'>;
    store: Pick<RosterStore, 'getFlag' | 'setFlag'>;
    repo: Pick<PlanningRepo, 'sync' | 'head' | 'listMarkdown'>;
    shikamaru: Pick<Shikamaru, 'analyzeOrder' | 'buildDraft' | 'executeDraft'>;
    atlas: Pick<Atlas, 'release' | 'awaitRisk'>;
    /** Envío al War Room vía Jarvis. */
    notify: (text: string) => Promise<void>;
    clock?: () => Date;
    logger?: Logger;
}

export class ShikamaruRoutines {
    private readonly clock: () => Date;
    private readonly logger: Logger;
    /** Commit nuevo detectado por el último pre-check, pendiente de asentar. */
    private newCommit: string | null = null;
    private warning: string | null = null;

    constructor(private readonly o: ShikamaruRoutinesOptions) {
        this.clock = o.clock ?? (() => new Date());
        this.logger = o.logger ?? silentLogger;
    }

    register(scheduler: Pick<RoutineScheduler, 'register'>): void {
        // Solo vía RiskGate.confirm; executeDraft revalida rama y archivo antes de cualquier git.
        this.o.core.registry.register('git.create_docs_branch', async ({ input, approvalCode }) =>
            this.o.shikamaru.executeDraft({ code: approvalCode ?? 'sin-código', payload: (input ?? {}) as Record<string, unknown> }));
        scheduler.register('shikamaru', 'planning-sync-check', { precheck: () => this.syncPrecheck(), run: () => this.runSync() });
        scheduler.register('shikamaru', 'headroom-architecture-review', { precheck: () => this.headroomPrecheck(), run: () => this.attendNext() });
    }

    // ---------------- planning-sync-check ----------------

    private async syncPrecheck(): Promise<PrecheckResult> {
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        this.o.core.registry.authorize('shikamaru', 'git.planning_pull_ro');
        this.warning = (await this.o.repo.sync()).warning ?? null;
        const head = await this.o.repo.head();
        // Se compara con el último commit asentado: si BudgetGuard pospone la corrida, el cambio sigue pendiente.
        const last = await readJsonFlag<{ commit: string }>(this.o.store, SHIKAMARU_SYNC_FLAG);
        this.newCommit = head !== null && head !== last?.commit ? head : null;
        const open = await this.o.core.workOrders.countOpen('shikamaru');
        return this.newCommit || open > 0
            ? { hasWork: true, context: { commit: this.newCommit, open } }
            : { hasWork: false, reason: this.warning ?? 'Planning-X sin cambios y sin órdenes asignadas' };
    }

    private async runSync(): Promise<RoutineRunOutcome> {
        const parts: string[] = [];
        if (this.warning) parts.push(this.warning);
        if (this.newCommit) {
            this.o.core.registry.authorize('shikamaru', 'fs.planning_read');
            const drafts = await this.o.repo.listMarkdown(DRAFTS_DIR);
            await this.o.store.setFlag(SHIKAMARU_SYNC_FLAG, JSON.stringify({ commit: this.newCommit, synced_at: this.clock().toISOString() }));
            parts.push(`Planning-X en ${this.newCommit.slice(0, 12)} · borradores ${drafts.length}`);
        }
        const r = await this.attendNext();
        if (r.summary) parts.push(r.summary);
        return { ...r, summary: parts.join('\n') };
    }

    // ---------------- headroom-architecture-review ----------------

    private async headroomPrecheck(): Promise<PrecheckResult> {
        if (await isPaused(this.o.store)) return { hasWork: false, reason: PAUSED_REASON };
        const claude = (await this.o.core.budget.snapshot()).providers.find((p) => p.provider === 'claude');
        if (!claude || !hasHeadroom(claude)) return { hasWork: false, reason: `sin margen ocioso en Claude (${usageText(claude)}; máximo ${HEADROOM_MAX_PCT}%)` };
        const open = await this.o.core.workOrders.list({ assignedTo: 'shikamaru', status: 'open', limit: LIST_MAX });
        const eligible = open.filter((w) => w.priority === 'P2' || w.priority === 'P3');
        return eligible.length > 0 ? { hasWork: true, context: { work_orders: eligible.map((w) => w.code) } } : { hasWork: false, reason: 'sin work_orders P2/P3 para shikamaru' };
    }

    // ---------------- Análisis de una work_order ----------------

    private async attendNext(): Promise<RoutineRunOutcome> {
        const wo = await this.o.core.workOrders.claimNext('shikamaru');
        if (!wo) return { llmInvoked: false, tokensUsed: 0 };
        try {
            return await this.attend(wo);
        } catch (err) {
            await this.o.atlas.release(wo.code, 'shikamaru', errorMessage(err));
            throw new Error(`${wo.code}: ${errorMessage(err)}`);
        }
    }

    private async attend(wo: WorkOrder): Promise<RoutineRunOutcome> {
        const draft = wo.payload['publish_draft'] === true;
        const { text, tokens } = await this.o.shikamaru.analyzeOrder(wo, draft);
        await this.o.core.workOrders.comment(wo.code, 'shikamaru', truncate(neutralize(`🧠 Propuesta\n${text}`)));
        const outcome = draft ? await this.proposeDraft(wo, text) : 'propuesta registrada';
        return { llmInvoked: true, tokensUsed: tokens, summary: `${wo.code}: ${outcome}` };
    }

    private async proposeDraft(wo: WorkOrder, markdown: string): Promise<string> {
        const d = this.o.shikamaru.buildDraft(neutralize(markdown));
        const r = await this.o.core.riskGate.execute({
            agentId: 'shikamaru', toolId: 'git.create_docs_branch', workOrderId: wo.id, analysis: DRAFT_ANALYSIS,
            summary: `Publicar borrador "${oneLine(d.title, 100)}" en ${d.branch} — ${wo.code}`,
            input: { ...d, rollback_plan: `Eliminar la rama ${d.branch}; main no se modifica.` }
        });
        if (r.status !== 'awaiting_approval') throw new Error('la publicación de un borrador no puede ejecutarse sin aprobación');
        await this.o.atlas.awaitRisk(wo.code, 'shikamaru', r.approval.code);
        await presentApproval({ registry: this.o.core.registry, notify: this.o.notify, now: this.clock(), logger: this.logger }, wo, r.approval);
        return `borrador en ${r.approval.code}`;
    }
}

function usageText(p: ProviderBudgetSnapshot | undefined): string {
    if (!p || p.fail_closed) return 'sin política';
    return p.windows.map((w) => `${w.window} ${w.usage_pct}%`).join(' · ');
}

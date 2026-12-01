// RoutineScheduler (REQ-2026-014 RF-04 · T-08): despertar determinista de los funcionarios.
//   pre-check en código (0 tokens) → BudgetGuard 56/24/20 → run() del funcionario → routine_runs.
// Solo se ejecutan rutinas declaradas en ROLE.md que tengan implementación registrada (Ola 1: ninguna activa por defecto).
import type { JsonObject } from '../db/store';
import { errorMessage, silentLogger, type Logger } from '../core/logger';
import type { BudgetCheckOptions, BudgetDecision, BudgetGuard } from './budgetGuard';
import type { StaffStore } from './staffStore';
import type { RoutineRun,RoutineRunStatus, RoutineRunStore } from './routineRunStore';
import { WEEKDAYS, isRoleId, type OrgDefinition, type RoleId, type RoutineSpec } from './types';

export interface PrecheckResult {
    hasWork: boolean;
    reason?: string;
    context?: JsonObject;
}

export interface RoutineRunContext {
    agentId: RoleId;
    routine: RoutineSpec;
    precheck: PrecheckResult;
    budget: BudgetDecision;
    maxLlmTurns: number;
    now: Date;
}

export interface RoutineRunOutcome {
    llmInvoked: boolean;
    tokensUsed: number;
    summary?: string;
}

export interface RoutineImpl {
    /** true = `run` nunca invoca al LLM (0 tokens): no consume presupuesto, por lo que BudgetGuard no la pospone. */
    deterministic?: boolean;
    /** Determinista, sin LLM. */
    precheck(ctx: { agentId: RoleId; routine: RoutineSpec; now: Date }): PrecheckResult | Promise<PrecheckResult>;
    run(ctx: RoutineRunContext): Promise<RoutineRunOutcome>;
}

export interface RoutineSchedulerOptions {
    org: OrgDefinition;
    runs: RoutineRunStore;
    budget: Pick<BudgetGuard, 'check'>;
    /** staff_profiles: las rutinas de un funcionario `paused` no se ejecutan. */
    staff?: Pick<StaffStore, 'list'>;
    clock?: () => Date;
    logger?: Logger;
    /** Zona horaria de los `at: "HH:MM"` del ROLE.md. Default −180 (Argentina, sin horario de verano). */
    utcOffsetMinutes?: number;
    /** Tolerancia para disparar un horario diario perdido (reinicio / tick tardío). Default 10 min. */
    catchUpMs?: number;
}

const DAY_MS = 86_400_000;
const MAX_SUMMARY = 2000;
const ZERO_TOKEN_DECISION: BudgetDecision = {
    allowed: true, source: null, isEmergencyReserve: false, reason: null, contentionMode: false, windows: [], alerts: []
};

export class RoutineScheduler {
    private readonly impls = new Map<string, { agentId: RoleId; spec: RoutineSpec; impl: RoutineImpl }>();
    private readonly lastRun = new Map<string, Date>();
    private readonly running = new Set<string>();
    private readonly clock: () => Date;
    private readonly logger: Logger;
    private readonly offsetMs: number;
    private readonly catchUpMs: number;
    private timer: NodeJS.Timeout | null = null;
    private inflight: Promise<unknown> = Promise.resolve();

    constructor(private readonly opts: RoutineSchedulerOptions) {
        this.clock = opts.clock ?? (() => new Date());
        this.logger = opts.logger ?? silentLogger;
        this.offsetMs = (opts.utcOffsetMinutes ?? -180) * 60_000;
        this.catchUpMs = opts.catchUpMs ?? 10 * 60_000;
    }

    register(agentId: string, routineId: string, impl: RoutineImpl): void {
        if (!isRoleId(agentId)) throw new Error(`funcionario desconocido: ${agentId}`);
        const spec = this.opts.org.roles[agentId].routines.find((r) => r.id === routineId);
        if (!spec) throw new Error(`${agentId} no declara la rutina ${routineId} en su ROLE.md`);
        this.impls.set(key(agentId, routineId), { agentId, spec, impl });
    }

    /** Ejecuta la rutina ahora (también las on_demand). Nunca lanza por fallos del pre-check o del run. */
    async runNow(agentId: string, routineId: string, budgetOpts: BudgetCheckOptions = {}): Promise<RoutineRun> {
        const entry = this.impls.get(key(agentId, routineId));
        if (!entry) throw new Error(`rutina ${agentId}/${routineId} sin implementación registrada`);
        const k = key(agentId, routineId);
        this.running.add(k);
        try {
            return await this.execute(entry.agentId, entry.spec, entry.impl, budgetOpts);
        } finally {
            this.running.delete(k);
        }
    }

    /** ¿Corresponde disparar la rutina en `now` dado su último disparo? */
    isDue(spec: RoutineSpec, now: Date, last: Date | null): boolean {
        if (spec.trigger === 'on_demand') return false;
        if (spec.trigger === 'interval') return last === null || now.getTime() - last.getTime() >= (spec.everyMs ?? Infinity);
        const localNow = now.getTime() + this.offsetMs;
        const localMidnight = Math.floor(localNow / DAY_MS) * DAY_MS;
        for (const dayStart of [localMidnight, localMidnight - DAY_MS]) {
            const weekday = WEEKDAYS[new Date(dayStart).getUTCDay()]!;
            if (spec.days.length > 0 && !spec.days.includes(weekday)) continue;
            for (const hhmm of spec.at) {
                const [h, m] = hhmm.split(':').map(Number) as [number, number];
                const slotUtc = dayStart + (h * 60 + m) * 60_000 - this.offsetMs;
                const inWindow = slotUtc <= now.getTime() && now.getTime() < slotUtc + this.catchUpMs;
                if (inWindow && (last === null || last.getTime() < slotUtc)) return true;
            }
        }
        return false;
    }

    /** Dispara secuencialmente las rutinas registradas que estén vencidas. */
    async tick(): Promise<RoutineRun[]> {
        const out: RoutineRun[] = [];
        for (const [k, entry] of this.impls) {
            if (this.running.has(k)) continue;
            if (!this.isDue(entry.spec, this.clock(), this.lastRun.get(k) ?? null)) continue;
            this.running.add(k);
            try {
                out.push(await this.execute(entry.agentId, entry.spec, entry.impl, {}));
            } catch (err) {
                this.logger.error('scheduler: no se pudo registrar la corrida', { routine: entry.spec.id, error: errorMessage(err) });
            } finally {
                this.running.delete(k);
            }
        }
        return out;
    }

    start(tickMs = 30_000): void {
        if (this.timer) return;
        const loop = (): void => {
            this.inflight = this.tick().catch((err: unknown) => this.logger.error('scheduler: tick falló', { error: errorMessage(err) }));
        };
        this.timer = setInterval(loop, tickMs);
        this.timer.unref();
    }

    async stop(): Promise<void> {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        await this.inflight;
    }

    private async execute(agentId: RoleId, spec: RoutineSpec, impl: RoutineImpl, budgetOpts: BudgetCheckOptions): Promise<RoutineRun> {
        const started = this.clock();
        this.lastRun.set(key(agentId, spec.id), started);
        const record = (status: RoutineRunStatus, f: { precheck: boolean; llm?: boolean; tokens?: number; summary?: string | null }): Promise<RoutineRun> =>
            this.opts.runs.insert({
                routine_id: spec.id, agent_id: agentId, precheck_passed: f.precheck, llm_invoked: f.llm ?? false,
                tokens_used: Math.max(0, Math.round(f.tokens ?? 0)), status, summary: f.summary ? f.summary.slice(0, MAX_SUMMARY) : null,
                duration_ms: Math.max(0, this.clock().getTime() - started.getTime()), started_at: started
            });

        let pre: PrecheckResult;
        try {
            const profile = (await this.opts.staff?.list())?.find((p) => p.agent_id === agentId);
            if (profile?.status === 'paused') return record('skipped_no_work', { precheck: false, summary: `funcionario ${agentId} pausado desde cpanel-roster` });
            pre = await impl.precheck({ agentId, routine: spec, now: started });
        } catch (err) {
            return record('error', { precheck: false, summary: `pre-check falló: ${errorMessage(err)}` });
        }
        if (!pre.hasWork) return record('skipped_no_work', { precheck: false, summary: pre.reason ?? 'sin trabajo' });

        const role = this.opts.org.roles[agentId];
        const budget = impl.deterministic ? ZERO_TOKEN_DECISION : await this.opts.budget.check(agentId, role.preferredProvider, spec.priority, budgetOpts);
        if (!budget.allowed) return record('skipped_budget', { precheck: true, summary: `presupuesto: ${budget.reason ?? 'denegado'}` });

        try {
            const outcome = await impl.run({ agentId, routine: spec, precheck: pre, budget, maxLlmTurns: role.maxLlmTurns, now: started });
            return record('ok', { precheck: true, llm: outcome.llmInvoked, tokens: outcome.tokensUsed, summary: outcome.summary ?? null });
        } catch (err) {
            return record('error', { precheck: true, summary: errorMessage(err) });
        }
    }
}

function key(agentId: string, routineId: string): string {
    return `${agentId}/${routineId}`;
}

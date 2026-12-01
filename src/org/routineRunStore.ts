// routine_runs (REQ-2026-014 §5.1 tabla 4 · RF-04 · T-08): evidencia de cada despertar (pre-check, LLM, tokens).
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { clampLimit } from '../db/store';

export type RoutineRunStatus = 'skipped_no_work' | 'skipped_budget' | 'ok' | 'error';

export interface RoutineRun {
    id: string;
    routine_id: string;
    agent_id: string;
    precheck_passed: boolean;
    llm_invoked: boolean;
    tokens_used: number;
    status: RoutineRunStatus;
    summary: string | null;
    duration_ms: number;
    started_at: Date;
}

export type NewRoutineRun = Omit<RoutineRun, 'id'>;

export interface RoutineRunFilter {
    agentId?: string;
    routineId?: string;
    limit: number;
}

export interface RoutineRunStore {
    insert(run: NewRoutineRun): Promise<RoutineRun>;
    /** started_at DESC; limit 1..200. */
    list(filter: RoutineRunFilter): Promise<RoutineRun[]>;
}

export class MemoryRoutineRunStore implements RoutineRunStore {
    private readonly rows: (RoutineRun & { seq: number })[] = [];
    private seq = 0;

    async insert(run: NewRoutineRun): Promise<RoutineRun> {
        const row = { ...structuredClone(run), id: randomUUID() };
        this.rows.push({ ...row, seq: this.seq++ });
        return structuredClone(row);
    }

    async list(f: RoutineRunFilter): Promise<RoutineRun[]> {
        return this.rows
            .filter((r) => (!f.agentId || r.agent_id === f.agentId) && (!f.routineId || r.routine_id === f.routineId))
            .sort((a, b) => b.started_at.getTime() - a.started_at.getTime() || b.seq - a.seq)
            .slice(0, clampLimit(f.limit))
            .map(({ seq: _seq, ...r }) => structuredClone(r));
    }
}

const COLS = 'id, routine_id, agent_id, precheck_passed, llm_invoked, tokens_used, status, summary, duration_ms, started_at';

export class PgRoutineRunStore implements RoutineRunStore {
    constructor(private readonly pool: Pool) {}

    async insert(r: NewRoutineRun): Promise<RoutineRun> {
        const { rows } = await this.pool.query<RoutineRun>(
            `INSERT INTO public.routine_runs (routine_id, agent_id, precheck_passed, llm_invoked, tokens_used, status, summary, duration_ms, started_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING ${COLS}`,
            [r.routine_id, r.agent_id, r.precheck_passed, r.llm_invoked, Math.round(r.tokens_used), r.status, r.summary, Math.round(r.duration_ms), r.started_at]
        );
        return rows[0]!;
    }

    async list(f: RoutineRunFilter): Promise<RoutineRun[]> {
        const { rows } = await this.pool.query<RoutineRun>(
            `SELECT ${COLS} FROM public.routine_runs
              WHERE ($1::text IS NULL OR agent_id = $1) AND ($2::text IS NULL OR routine_id = $2)
              ORDER BY started_at DESC, id DESC LIMIT $3`,
            [f.agentId ?? null, f.routineId ?? null, clampLimit(f.limit)]
        );
        return rows;
    }
}

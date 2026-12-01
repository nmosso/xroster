// staff_profiles (REQ-2026-014 §5.1 tabla 1): perfiles sincronizados desde org/roles/*/ROLE.md.
import type { Pool } from 'pg';
import type { JsonObject } from '../db/store';

export type StaffStatus = 'active' | 'paused' | 'throttled';

export interface StaffProfile {
    agent_id: string;
    display_name: string;
    org_level: number;
    role_title: string;
    reports_to: string;
    budget_share_pct: number;
    status: StaffStatus;
    role_hash: string;
    metadata: JsonObject;
    updated_at: Date;
}

/**
 * Datos declarativos del ROLE.md; `status` es operativo y el upsert nunca lo pisa. Tampoco pisa `budget_share_pct` si
 * Dirección lo ajustó desde cpanel-roster (marca `metadata.budget_override`).
 */
export type StaffProfileUpsert = Omit<StaffProfile, 'status' | 'updated_at'>;

export interface StaffBudgetPatch {
    budget_share_pct?: number;
    status?: StaffStatus;
}

export type StaffBudgetResult =
    | { ok: true; total_share_pct: number }
    | { ok: false; reason: 'not_found' | 'cap_exceeded'; total_share_pct: number };

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Decide el ajuste sobre las cuotas vigentes (lógica compartida Memory/Pg). `total_share_pct` = suma resultante. */
function evaluateBudgetPatch(shares: ReadonlyMap<string, number>, agentId: string, patch: StaffBudgetPatch, capPct: number): StaffBudgetResult {
    const sum = (m: Iterable<number>): number => round2([...m].reduce((a, b) => a + b, 0));
    if (!shares.has(agentId)) return { ok: false, reason: 'not_found', total_share_pct: sum(shares.values()) };
    if (patch.budget_share_pct === undefined) return { ok: true, total_share_pct: sum(shares.values()) };
    const total = sum(new Map(shares).set(agentId, patch.budget_share_pct).values());
    return total > capPct ? { ok: false, reason: 'cap_exceeded', total_share_pct: total } : { ok: true, total_share_pct: total };
}

export interface StaffStore {
    upsertProfiles(profiles: StaffProfileUpsert[], now?: Date): Promise<void>;
    list(): Promise<StaffProfile[]>;
    setStatus(agentId: string, status: StaffStatus): Promise<boolean>;
    /** Ajuste atómico de cuota y/o estado: rechaza si la suma de las cuotas superaría `capPct`. */
    updateBudget(agentId: string, patch: StaffBudgetPatch, capPct: number): Promise<StaffBudgetResult>;
}

export class MemoryStaffStore implements StaffStore {
    private readonly rows = new Map<string, StaffProfile>();

    async upsertProfiles(profiles: StaffProfileUpsert[], now: Date = new Date()): Promise<void> {
        for (const p of profiles) {
            const prev = this.rows.get(p.agent_id);
            const row: StaffProfile = structuredClone({ ...p, status: prev?.status ?? 'active', updated_at: now });
            if (prev?.metadata['budget_override'] === true) {
                row.budget_share_pct = prev.budget_share_pct;
                row.metadata['budget_override'] = true;
            }
            this.rows.set(p.agent_id, row);
        }
    }

    async updateBudget(agentId: string, patch: StaffBudgetPatch, capPct: number): Promise<StaffBudgetResult> {
        const r = evaluateBudgetPatch(new Map([...this.rows.values()].map((x) => [x.agent_id, x.budget_share_pct])), agentId, patch, capPct);
        const row = this.rows.get(agentId);
        if (!r.ok || !row) return r;
        if (patch.budget_share_pct !== undefined) {
            row.budget_share_pct = patch.budget_share_pct;
            row.metadata['budget_override'] = true;
        }
        if (patch.status !== undefined) row.status = patch.status;
        row.updated_at = new Date();
        return r;
    }

    async list(): Promise<StaffProfile[]> {
        return [...this.rows.values()].sort((a, b) => a.org_level - b.org_level || a.agent_id.localeCompare(b.agent_id)).map((r) => structuredClone(r));
    }

    async setStatus(agentId: string, status: StaffStatus): Promise<boolean> {
        const r = this.rows.get(agentId);
        if (!r) return false;
        r.status = status;
        return true;
    }
}

const COLS = 'agent_id, display_name, org_level, role_title, reports_to, budget_share_pct, status, role_hash, metadata, updated_at';

function toProfile(r: Record<string, unknown>): StaffProfile {
    return { ...(r as unknown as StaffProfile), org_level: Number(r['org_level']), budget_share_pct: Number(r['budget_share_pct']) };
}

export class PgStaffStore implements StaffStore {
    constructor(private readonly pool: Pool) {}

    async upsertProfiles(profiles: StaffProfileUpsert[], now: Date = new Date()): Promise<void> {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            for (const p of profiles) {
                await client.query(
                    `INSERT INTO public.staff_profiles
                       (agent_id, display_name, org_level, role_title, reports_to, budget_share_pct, role_hash, metadata, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
                     ON CONFLICT (agent_id) DO UPDATE SET
                        display_name = EXCLUDED.display_name, org_level = EXCLUDED.org_level, role_title = EXCLUDED.role_title,
                        reports_to = EXCLUDED.reports_to,
                        budget_share_pct = CASE WHEN staff_profiles.metadata @> '{"budget_override": true}'::jsonb
                                                THEN staff_profiles.budget_share_pct ELSE EXCLUDED.budget_share_pct END,
                        role_hash = EXCLUDED.role_hash,
                        metadata = EXCLUDED.metadata || CASE WHEN staff_profiles.metadata @> '{"budget_override": true}'::jsonb
                                                             THEN '{"budget_override": true}'::jsonb ELSE '{}'::jsonb END,
                        updated_at = EXCLUDED.updated_at`,
                    [p.agent_id, p.display_name, p.org_level, p.role_title, p.reports_to, p.budget_share_pct, p.role_hash, JSON.stringify(p.metadata), now]
                );
            }
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
        } finally {
            client.release();
        }
    }

    async list(): Promise<StaffProfile[]> {
        const { rows } = await this.pool.query<Record<string, unknown>>(`SELECT ${COLS} FROM public.staff_profiles ORDER BY org_level, agent_id`);
        return rows.map(toProfile);
    }

    async setStatus(agentId: string, status: StaffStatus): Promise<boolean> {
        const res = await this.pool.query(`UPDATE public.staff_profiles SET status = $2, updated_at = NOW() WHERE agent_id = $1`, [agentId, status]);
        return (res.rowCount ?? 0) === 1;
    }

    async updateBudget(agentId: string, patch: StaffBudgetPatch, capPct: number): Promise<StaffBudgetResult> {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            // Bloquea las 8 filas (orden fijo) para que dos ajustes simultáneos no superen juntos el techo.
            const { rows } = await client.query<{ agent_id: string; budget_share_pct: string }>(
                `SELECT agent_id, budget_share_pct FROM public.staff_profiles ORDER BY agent_id FOR UPDATE`
            );
            const r = evaluateBudgetPatch(new Map(rows.map((x) => [x.agent_id, Number(x.budget_share_pct)])), agentId, patch, capPct);
            if (r.ok) {
                await client.query(
                    `UPDATE public.staff_profiles
                        SET budget_share_pct = COALESCE($2::numeric, budget_share_pct),
                            metadata = CASE WHEN $2::numeric IS NULL THEN metadata ELSE metadata || '{"budget_override": true}'::jsonb END,
                            status = COALESCE($3::text, status),
                            updated_at = NOW()
                      WHERE agent_id = $1`,
                    [agentId, patch.budget_share_pct ?? null, patch.status ?? null]
                );
            }
            await client.query('COMMIT');
            return r;
        } catch (err) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw err;
        } finally {
            client.release();
        }
    }
}

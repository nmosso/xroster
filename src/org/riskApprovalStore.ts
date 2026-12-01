// risk_approvals (REQ-2026-014 §5.1 tabla 5 · RF-07 · T-07): evolución de action_approvals con ficha de riesgo y dictamen.
import type { Pool } from 'pg';
import type { JsonObject } from '../db/store';
import { clampLimit } from '../db/store';

export type RiskApprovalStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'failed';
export type SecurityVerdict = 'PASS' | 'PASS_WITH_NOTES' | 'VETO_REQUIRES_HUMAN_OVERRIDE';
export const SECURITY_VERDICTS: readonly SecurityVerdict[] = ['PASS', 'PASS_WITH_NOTES', 'VETO_REQUIRES_HUMAN_OVERRIDE'];

export interface SecurityReview {
    reviewer: string;
    verdict: SecurityVerdict;
    notes: string;
    /** Hallazgos explícitos del dictamen automático (REQ-2026-016 RF-06). */
    findings?: string[];
    reviewed_at: string;
}

export interface RiskApproval {
    code: string;
    agent_id: string;
    work_order_id: string | null;
    tool_id: string;
    risk_level: 'MEDIUM' | 'HIGH';
    summary: string;
    risk_analysis: JsonObject;
    security_review: SecurityReview | null;
    action_payload: JsonObject;
    status: RiskApprovalStatus;
    decided_by: string | null;
    decided_channel: string | null;
    expires_at: Date;
    decided_at: Date | null;
    created_at: Date;
}

export type NewRiskApproval = Omit<RiskApproval, 'security_review' | 'status' | 'decided_by' | 'decided_channel' | 'decided_at'>;

export interface RiskApprovalPatch {
    status: RiskApprovalStatus;
    decided_by?: string | null;
    decided_channel?: string | null;
    decided_at?: Date | null;
}

export interface RiskApprovalStore {
    /** false si el código ya existe. */
    insert(a: NewRiskApproval): Promise<boolean>;
    get(code: string): Promise<RiskApproval | null>;
    /** Compare-and-set sobre el estado. */
    transition(code: string, from: RiskApprovalStatus, patch: RiskApprovalPatch): Promise<boolean>;
    /** Solo sobre aprobaciones `pending`. */
    attachSecurityReview(code: string, review: SecurityReview): Promise<boolean>;
    /** created_at DESC; limit 1..200. */
    list(filter: { status?: RiskApprovalStatus; limit: number }): Promise<RiskApproval[]>;
}

export class MemoryRiskApprovalStore implements RiskApprovalStore {
    private readonly rows = new Map<string, RiskApproval>();

    async insert(a: NewRiskApproval): Promise<boolean> {
        if (this.rows.has(a.code)) return false;
        this.rows.set(a.code, structuredClone({ ...a, security_review: null, status: 'pending', decided_by: null, decided_channel: null, decided_at: null }));
        return true;
    }

    async get(code: string): Promise<RiskApproval | null> {
        const r = this.rows.get(code);
        return r ? structuredClone(r) : null;
    }

    async transition(code: string, from: RiskApprovalStatus, p: RiskApprovalPatch): Promise<boolean> {
        const r = this.rows.get(code);
        if (!r || r.status !== from) return false;
        r.status = p.status;
        if (p.decided_by !== undefined) r.decided_by = p.decided_by;
        if (p.decided_channel !== undefined) r.decided_channel = p.decided_channel;
        if (p.decided_at !== undefined) r.decided_at = p.decided_at ? new Date(p.decided_at) : null;
        return true;
    }

    async attachSecurityReview(code: string, review: SecurityReview): Promise<boolean> {
        const r = this.rows.get(code);
        if (!r || r.status !== 'pending') return false;
        r.security_review = structuredClone(review);
        return true;
    }

    async list(f: { status?: RiskApprovalStatus; limit: number }): Promise<RiskApproval[]> {
        return [...this.rows.values()]
            .filter((r) => !f.status || r.status === f.status)
            .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.code < b.code ? 1 : -1))
            .slice(0, clampLimit(f.limit))
            .map((r) => structuredClone(r));
    }
}

const COLS = 'code, agent_id, work_order_id, tool_id, risk_level, summary, risk_analysis, security_review, action_payload, status, decided_by, decided_channel, expires_at, decided_at, created_at';

export class PgRiskApprovalStore implements RiskApprovalStore {
    constructor(private readonly pool: Pool) {}

    async insert(a: NewRiskApproval): Promise<boolean> {
        const res = await this.pool.query(
            `INSERT INTO public.risk_approvals (code, agent_id, work_order_id, tool_id, risk_level, summary, risk_analysis, action_payload, expires_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
             ON CONFLICT (code) DO NOTHING`,
            [a.code, a.agent_id, a.work_order_id, a.tool_id, a.risk_level, a.summary, JSON.stringify(a.risk_analysis), JSON.stringify(a.action_payload ?? {}), a.expires_at, a.created_at]
        );
        return (res.rowCount ?? 0) === 1;
    }

    async get(code: string): Promise<RiskApproval | null> {
        const { rows } = await this.pool.query<RiskApproval>(`SELECT ${COLS} FROM public.risk_approvals WHERE code = $1`, [code]);
        return rows[0] ?? null;
    }

    async transition(code: string, from: RiskApprovalStatus, p: RiskApprovalPatch): Promise<boolean> {
        const res = await this.pool.query(
            `UPDATE public.risk_approvals
                SET status = $3,
                    decided_by = CASE WHEN $4::boolean THEN $5::text ELSE decided_by END,
                    decided_channel = CASE WHEN $6::boolean THEN $7::text ELSE decided_channel END,
                    decided_at = CASE WHEN $8::boolean THEN $9::timestamptz ELSE decided_at END
              WHERE code = $1 AND status = $2`,
            [
                code, from, p.status,
                p.decided_by !== undefined, p.decided_by ?? null,
                p.decided_channel !== undefined, p.decided_channel ?? null,
                p.decided_at !== undefined, p.decided_at ?? null
            ]
        );
        return (res.rowCount ?? 0) === 1;
    }

    async attachSecurityReview(code: string, review: SecurityReview): Promise<boolean> {
        const res = await this.pool.query(
            `UPDATE public.risk_approvals SET security_review = $2::jsonb WHERE code = $1 AND status = 'pending'`,
            [code, JSON.stringify(review)]
        );
        return (res.rowCount ?? 0) === 1;
    }

    async list(f: { status?: RiskApprovalStatus; limit: number }): Promise<RiskApproval[]> {
        const { rows } = await this.pool.query<RiskApproval>(
            `SELECT ${COLS} FROM public.risk_approvals WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC, code DESC LIMIT $2`,
            [f.status ?? null, clampLimit(f.limit)]
        );
        return rows;
    }
}

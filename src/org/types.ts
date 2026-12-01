// Contratos de xRoster v2 — núcleo organizacional (REQ-2026-014 §5.2 · RFC-2026-004 §4).
import type { JsonObject, ProviderName } from '../db/store';

export type { JsonObject, ProviderName };

/** Los 8 Funcionarios Digitales (orden del organigrama). */
export const ROLE_IDS = ['jarvis', 'atlas', 'axelrod', 'shikamaru', 'cerverus', 'sentinel', 'tank', 'skipper'] as const;
export type RoleId = (typeof ROLE_IDS)[number];

export function isRoleId(v: unknown): v is RoleId {
    return typeof v === 'string' && (ROLE_IDS as readonly string[]).includes(v);
}

/** `LOW` (L0) autónomo · `MEDIUM` (L1) y `HIGH` (L1+) solo Humano · `PROHIBITED` (L2) bloqueado en código. */
export const RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export const RISK_ORDER: Record<RiskLevel, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, PROHIBITED: 3 };

export function maxRisk(...levels: RiskLevel[]): RiskLevel {
    return levels.reduce<RiskLevel>((acc, l) => (RISK_ORDER[l] > RISK_ORDER[acc] ? l : acc), 'LOW');
}

export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;
export type Priority = (typeof PRIORITIES)[number];

export function isPriority(v: unknown): v is Priority {
    return typeof v === 'string' && (PRIORITIES as readonly string[]).includes(v);
}

export const PROVIDERS: readonly ProviderName[] = ['gemini', 'claude'];

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface RoutineSpec {
    id: string;
    agentId: RoleId;
    /** `interval` (every), `daily` (at [+ days]) o `on_demand` (solo por disparo explícito). */
    trigger: 'interval' | 'daily' | 'on_demand';
    everyMs: number | null;
    /** Horarios locales `HH:MM`. */
    at: string[];
    /** Vacío = todos los días. */
    days: Weekday[];
    priority: Priority;
    /** Descripción del pre-check determinista (0 tokens) que lo habilita. */
    precheck: string;
    description: string;
}

export interface RoleDefinition {
    id: RoleId;
    displayName: string;
    level: 1 | 2 | 3;
    title: string;
    reportsTo: 'human' | RoleId;
    canDelegateTo: RoleId[];
    budgetSharePct: number;
    preferredProvider: ProviderName;
    /** Fijo LOW por Constitución v2. */
    maxRiskAutonomous: 'LOW';
    maxLlmTurns: number;
    skills: string[];
    allowedTools: string[];
    routines: RoutineSpec[];
    instructionsMarkdown: string;
    /** SHA-256 del ROLE.md (LF normalizado) para trazabilidad en staff_profiles.role_hash. */
    hash: string;
}

export interface SkillDefinition {
    id: string;
    name: string;
    owners: RoleId[];
    maxRisk: Exclude<RiskLevel, 'PROHIBITED'>;
    description: string;
    instructionsMarkdown: string;
    hash: string;
}

export interface BudgetThresholds {
    warnPct: number;
    alertPct: number;
    contentionPct: number;
}

export interface OrgBudget {
    defaultSharePct: number;
    /** Suma de budget_share_pct de los 8 (56%). */
    baseTotalPct: number;
    /** Fondo flexible operativo (24%) = techo operativo − base. */
    flexiblePct: number;
    /** Techo del pool operativo (80%). */
    operationalCapPct: number;
    /** Reserva intangible de emergencias (20%). */
    emergencyReservePct: number;
    thresholds: BudgetThresholds;
}

export interface OrgDefinition {
    version: number;
    name: string;
    rootDir: string;
    budget: OrgBudget;
    limits: { maxHops: number; maxLlmTurns: number };
    roleIds: RoleId[];
    roles: Record<RoleId, RoleDefinition>;
    skills: Record<string, SkillDefinition>;
}

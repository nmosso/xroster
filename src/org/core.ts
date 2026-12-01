// Ensamblado del núcleo organizacional v2 (REQ-2026-014 Ola 1): OrgLoader + stores + ToolRegistry + WorkOrderService +
// RiskGate + BudgetGuard + RoutineScheduler. Con PgRosterStore usa los stores Pg sobre el mismo pool de xrosterdb;
// con MemoryRosterStore usa los Memory* (tests sin PostgreSQL), leyendo el mismo ledger que ProviderRouter.
import type { RosterStore } from '../db/store';
import { PgRosterStore } from '../db/pgStore';
import { MemoryRosterStore } from '../db/memoryStore';
import { silentLogger, type Logger } from '../core/logger';
import { loadOrg, syncStaffProfiles } from './orgLoader';
import { MemoryStaffStore, PgStaffStore, type StaffStore } from './staffStore';
import { MemoryWorkOrderStore, PgWorkOrderStore, type WorkOrderStore } from './workOrderStore';
import { MemoryRoutineRunStore, PgRoutineRunStore, type RoutineRunStore } from './routineRunStore';
import { MemoryRiskApprovalStore, PgRiskApprovalStore, type RiskApprovalStore } from './riskApprovalStore';
import { MemoryBudgetStore, PgBudgetStore, type BudgetStore } from './budgetStore';
import { ToolRegistry, rosterAuditSink } from './toolRegistry';
import { WorkOrderService } from './workOrderService';
import { RiskGate } from './riskGate';
import { BudgetGuard, type BudgetAlertEvent } from './budgetGuard';
import { RoutineScheduler } from './routineScheduler';
import { PROVIDERS, type OrgDefinition, type ProviderName } from './types';
import type { BudgetLimits } from '../config';

export interface OrgStores {
    staff: StaffStore;
    workOrders: WorkOrderStore;
    routineRuns: RoutineRunStore;
    riskApprovals: RiskApprovalStore;
    budget: BudgetStore;
}

export function createOrgStores(store: RosterStore): OrgStores {
    if (store instanceof PgRosterStore) {
        return {
            staff: new PgStaffStore(store.pool),
            workOrders: new PgWorkOrderStore(store.pool),
            routineRuns: new PgRoutineRunStore(store.pool),
            riskApprovals: new PgRiskApprovalStore(store.pool),
            budget: new PgBudgetStore(store.pool)
        };
    }
    return {
        staff: new MemoryStaffStore(),
        workOrders: new MemoryWorkOrderStore(),
        routineRuns: new MemoryRoutineRunStore(),
        riskApprovals: new MemoryRiskApprovalStore(),
        budget: new MemoryBudgetStore(store instanceof MemoryRosterStore ? store.ledger : [])
    };
}

export interface OrgCoreOptions {
    store: RosterStore;
    /** Organización ya cargada; si falta se carga (fail-fast) desde `orgDir` o org/ del repo. */
    org?: OrgDefinition;
    orgDir?: string;
    stores?: OrgStores;
    clock?: () => Date;
    logger?: Logger;
    onBudgetAlert?: (event: BudgetAlertEvent) => void | Promise<void>;
    /** Límites BUDGET_*_TOKENS para sembrar budget_policies al arrancar (REQ-2026-015 T-01). */
    budgetLimits?: BudgetLimits;
    utcOffsetMinutes?: number;
}

export interface OrgCore {
    readonly org: OrgDefinition;
    readonly stores: OrgStores;
    readonly registry: ToolRegistry;
    readonly workOrders: WorkOrderService;
    readonly riskGate: RiskGate;
    readonly budget: BudgetGuard;
    readonly scheduler: RoutineScheduler;
    /** RF-01: upsert de staff_profiles desde los ROLE.md (requiere initSchema previo). */
    syncStaff(): Promise<void>;
    /** Siembra las budget_policies faltantes desde `budgetLimits` (nunca pisa filas existentes); devuelve los proveedores sembrados. */
    seedBudget(): Promise<ProviderName[]>;
    /** syncStaff + seedBudget + scheduler. */
    start(tickMs?: number): Promise<void>;
    stop(): Promise<void>;
}

export function createOrgCore(opts: OrgCoreOptions): OrgCore {
    const org = opts.org ?? loadOrg(opts.orgDir);
    const clock = opts.clock ?? (() => new Date());
    const logger = opts.logger ?? silentLogger;
    const stores = opts.stores ?? createOrgStores(opts.store);
    const registry = new ToolRegistry({ org, audit: rosterAuditSink(opts.store), clock, logger });
    const workOrders = new WorkOrderService({ store: stores.workOrders, org, registry, clock });
    const riskGate = new RiskGate({ store: stores.riskApprovals, registry, workOrders: stores.workOrders, clock, logger });
    const budget = new BudgetGuard({ org, store: stores.budget, staff: stores.staff, clock, logger, ...(opts.onBudgetAlert ? { onAlert: opts.onBudgetAlert } : {}) });
    const scheduler = new RoutineScheduler({
        org, runs: stores.routineRuns, budget, staff: stores.staff, clock, logger, ...(opts.utcOffsetMinutes !== undefined ? { utcOffsetMinutes: opts.utcOffsetMinutes } : {})
    });
    const seedBudget = async (): Promise<ProviderName[]> => {
        const seeded: ProviderName[] = [];
        for (const provider of PROVIDERS) {
            const limits = opts.budgetLimits?.[provider];
            if (!limits || (limits.window5h === null && limits.window24h === null)) continue;
            if (limits.window5h === null || limits.window24h === null) {
                logger.warn('presupuesto: se requieren ambas ventanas BUDGET_*_5H/24H_TOKENS para sembrar la política', { provider });
                continue;
            }
            const inserted = await stores.budget.insertPolicyIfAbsent({
                provider, window_5h_token_limit: limits.window5h, window_24h_token_limit: limits.window24h,
                emergency_reserve_pct: org.budget.emergencyReservePct, warn_pct: org.budget.thresholds.warnPct,
                alert_pct: org.budget.thresholds.alertPct, contention_pct: org.budget.thresholds.contentionPct
            });
            if (inserted) seeded.push(provider);
        }
        return seeded;
    };
    return {
        seedBudget,
        org, stores, registry, workOrders, riskGate, budget, scheduler,
        syncStaff: () => syncStaffProfiles(org, stores.staff, clock()),
        async start(tickMs?: number) {
            await syncStaffProfiles(org, stores.staff, clock());
            const seeded = await seedBudget();
            if (seeded.length > 0) logger.info('presupuesto: budget_policies sembradas', { providers: seeded });
            scheduler.start(tickMs);
        },
        stop: () => scheduler.stop()
    };
}

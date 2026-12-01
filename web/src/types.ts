// Contratos JSON de /api/* (espejo de src/web/apiRouter.ts y src/db/store.ts; fechas serializadas ISO).

export type HealthState = 'up' | 'down';

export interface AgentInfo {
    name: string;
    role: string;
    phase: 'F1' | 'F2' | 'F3';
    level: 'N1' | 'N2' | 'N3';
    active: boolean;
    status: StaffStatus;
}

export interface ProviderUsage {
    provider: string;
    requests: number;
    input_tokens: number;
    output_tokens: number;
    cached_tokens: number;
    rate_limited: number;
    errors: number;
}

export type ApprovalStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'executed' | 'failed';

export interface Approval {
    code: string;
    agent_name: string;
    action_type: string;
    target_tenant: string | null;
    summary_text: string;
    payload: Record<string, unknown>;
    status: ApprovalStatus;
    requested_at: string;
    expires_at: string;
    decided_at: string | null;
    result_summary: string | null;
}

export interface Overview {
    generated_at: string;
    health: { xrosterdb: HealthState; redis: HealthState; evolution: HealthState };
    paused: boolean;
    sentinel_silenced_all_until: string | null;
    agents: AgentInfo[];
    alerts_active: number;
    approvals_pending: number;
    pending_approvals: Approval[];
    quotas: { last5h: ProviderUsage[]; last24h: ProviderUsage[] };
}

export type QuotaRange = '5h' | '24h' | '7d' | '30d';
export type QuotaBucket = 'hour' | 'day';

export interface ProviderTotals extends ProviderUsage {
    avg_latency_ms: number;
}

export interface AgentModelUsage extends ProviderTotals {
    agent_name: string;
    model: string;
}

export interface QuotaSeriesPoint {
    bucket: string;
    provider: string;
    requests: number;
    input_tokens: number;
    output_tokens: number;
    rate_limited: number;
}

export interface RateLimitEvent {
    created_at: string;
    agent_name: string;
    provider: string;
    model: string;
    error_code: string | null;
}

export interface QuotaReport {
    range: QuotaRange;
    bucket: QuotaBucket;
    since: string;
    generated_at: string;
    totals: ProviderTotals[];
    by_agent_model: AgentModelUsage[];
    series: QuotaSeriesPoint[];
    rate_limit_events: RateLimitEvent[];
}

export type AlertState = 'ok' | 'degraded' | 'down';
export type AlertStateFilter = 'all' | AlertState;

export interface AlertRow {
    alert_key: string;
    tenant_position: string;
    tenant_name: string | null;
    component: string;
    state: AlertState;
    first_seen_at: string;
    last_notified_at: string | null;
    silenced_until: string | null;
    last_detail: string | null;
    metrics: Record<string, unknown>;
}

export interface AlertsResponse {
    server_time: string;
    silenced_all_until: string | null;
    alerts: AlertRow[];
}

export interface SilenceResponse {
    target: string;
    minutes: number;
    until: string | null;
    message: string;
}

export interface ApprovalsResponse {
    server_time: string;
    status: 'pending' | 'all';
    limit: number;
    approvals: Approval[];
}

export interface ApprovalActionResponse {
    code: string;
    action: 'confirm' | 'cancel';
    status: ApprovalStatus;
    resolved: boolean;
    notified: boolean;
    message: string;
}

export type AuditStatus = 'processing' | 'ok' | 'ignored' | 'error' | 'unauthorized';

export interface AuditEntry {
    message_id: string;
    sender_phone: string | null;
    input_text: string | null;
    created_at: string;
    agent_name: string | null;
    output_text: string | null;
    duration_ms: number | null;
    status: AuditStatus;
    metadata: Record<string, unknown>;
}

export interface AuditPage {
    total: number;
    limit: number;
    offset: number;
    rows: AuditEntry[];
}

export interface SessionInfo {
    user: string;
    expires_at: string;
}

// ---------------- /api/v2/* (espejo de src/web/apiV2Router.ts y src/org/*) ----------------

export type ProviderName = 'gemini' | 'claude';
export type StaffStatus = 'active' | 'paused' | 'throttled';
export type Priority = 'P0' | 'P1' | 'P2' | 'P3';

export interface OrgRoutine {
    id: string;
    trigger: 'interval' | 'daily' | 'on_demand';
    every_ms: number | null;
    at: string[];
    days: string[];
    priority: Priority;
    precheck: string;
}

export interface OrgRole {
    id: string;
    display_name: string;
    level: 1 | 2 | 3;
    title: string;
    reports_to: string;
    can_delegate_to: string[];
    budget_share_pct: number;
    preferred_provider: ProviderName;
    max_risk_autonomous: string;
    max_llm_turns: number;
    skills: string[];
    allowed_tools: string[];
    routines: OrgRoutine[];
    role_hash: string;
}

export interface StaffProfile {
    agent_id: string;
    display_name: string;
    org_level: number;
    role_title: string;
    reports_to: string;
    budget_share_pct: number;
    status: StaffStatus;
    role_hash: string;
    metadata: Record<string, unknown>;
    updated_at: string;
}

export interface OrgSkill {
    id: string;
    name: string;
    owners: string[];
    max_risk: string;
    description: string;
}

export interface OrgResponse {
    generated_at: string;
    /** Techo vigente de la suma de cuotas (80% con la reserva estándar). */
    share_cap_pct: number;
    org_chart: {
        version: number;
        name: string;
        budget: {
            defaultSharePct: number;
            baseTotalPct: number;
            flexiblePct: number;
            operationalCapPct: number;
            emergencyReservePct: number;
            thresholds: { warnPct: number; alertPct: number; contentionPct: number };
        };
        limits: { maxHops: number; maxLlmTurns: number };
        roles: OrgRole[];
    };
    staff_profiles: StaffProfile[];
    skills: OrgSkill[];
}

export interface StaffBudgetPatch {
    budget_share_pct?: number;
    status?: 'active' | 'paused';
}

export interface StaffBudgetResponse {
    staff: StaffProfile | null;
    total_share_pct: number;
    cap_pct: number;
}

export interface BudgetPolicy {
    provider: ProviderName;
    window_5h_token_limit: number;
    window_24h_token_limit: number;
    emergency_reserve_pct: number;
    warn_pct: number;
    alert_pct: number;
    contention_pct: number;
    updated_at: string;
}

export interface BudgetPolicyInput {
    provider: ProviderName;
    window_5h_token_limit: number;
    window_24h_token_limit: number;
    emergency_reserve_pct: number;
}

export type BudgetWindowId = '5h' | '24h';

export interface AgentWindowUsage {
    agent_id: string;
    tokens: number;
    usage_pct: number;
    base_pct: number;
    over_base_pct: number;
}

export interface BudgetWindowStatus {
    window: BudgetWindowId;
    window_key: string;
    limit_tokens: number;
    used_tokens: number;
    usage_pct: number;
    emergency_tokens: number;
    agent_tokens: number;
    agent_usage_pct: number;
    agent_base_pct: number;
    flexible_pct: number;
    flexible_used_pct: number;
    contention: boolean;
    by_agent: AgentWindowUsage[];
}

export interface ProviderBudget {
    provider: ProviderName;
    policy: BudgetPolicy | null;
    fail_closed: boolean;
    contention_mode: boolean;
    windows: BudgetWindowStatus[];
}

export type ThresholdCode = 'WARNING_60' | 'RISK_ALERT_75' | 'CONTENTION_80';

export interface BudgetAlert {
    id: string;
    provider: string;
    window_key: string;
    threshold_code: ThresholdCode;
    usage_pct: number;
    details: Record<string, unknown>;
    created_at: string;
}

export interface BudgetResponse {
    generated_at: string;
    scheme: {
        base_total_pct: number;
        flexible_pct: number;
        operational_cap_pct: number;
        emergency_reserve_pct: number;
        agent_base_pct: number;
    };
    providers: ProviderBudget[];
    recent_alerts: BudgetAlert[];
}

export type WorkOrderStatus = 'open' | 'in_progress' | 'awaiting_risk_approval' | 'blocked' | 'done' | 'cancelled';
export type WorkOrderEventType =
    'created' | 'claimed' | 'handoff' | 'comment' | 'security_review' | 'risk_requested' | 'status_changed' | 'closed';

export interface WorkOrder {
    id: string;
    code: string;
    title: string;
    created_by: string;
    assigned_to: string;
    priority: Priority;
    status: WorkOrderStatus;
    hop_count: number;
    max_hops: number;
    payload: Record<string, unknown>;
    result: Record<string, unknown> | null;
    claimed_at: string | null;
    closed_at: string | null;
    created_at: string;
    updated_at: string;
}

export type WorkOrderSummary = WorkOrder & { event_count: number };

export interface WorkOrderEvent {
    id: string;
    work_order_id: string;
    actor_id: string;
    event_type: WorkOrderEventType;
    from_agent: string | null;
    to_agent: string | null;
    details: Record<string, unknown>;
    created_at: string;
}

export interface WorkOrdersResponse {
    limit: number;
    work_orders: WorkOrderSummary[];
}

export interface WorkOrderDetail {
    work_order: WorkOrder;
    events: WorkOrderEvent[];
}

export interface ReleaseInput {
    template_id: number;
    rollback_plan: string;
    title?: string;
    smoke_test_url?: string;
    message?: string;
}

export type RiskApprovalStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'failed';
export type RiskDimensionId = 'impact' | 'reversibility' | 'exposure' | 'security' | 'budget';
export type SecurityVerdict = 'PASS' | 'PASS_WITH_NOTES' | 'VETO_REQUIRES_HUMAN_OVERRIDE';

export interface RiskApproval {
    code: string;
    agent_id: string;
    work_order_id: string | null;
    tool_id: string;
    risk_level: 'MEDIUM' | 'HIGH';
    summary: string;
    risk_analysis: Partial<Record<RiskDimensionId, { level: 'LOW' | 'MEDIUM' | 'HIGH'; note: string }>>;
    security_review: { reviewer: string; verdict: SecurityVerdict; notes: string; reviewed_at: string } | null;
    action_payload: Record<string, unknown>;
    status: RiskApprovalStatus;
    decided_by: string | null;
    decided_channel: string | null;
    expires_at: string;
    decided_at: string | null;
    created_at: string;
}

export interface RiskApprovalsResponse {
    server_time: string;
    status: 'pending' | 'all';
    limit: number;
    approvals: RiskApproval[];
}

export interface RiskDecisionResponse {
    code: string;
    action: 'confirm' | 'cancel';
    outcome: 'executed' | 'failed' | 'cancelled';
    notified: boolean;
    message: string;
    approval: RiskApproval | null;
}

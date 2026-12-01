// Cliente REST de cpanel-roster: fetch nativo, cookie HttpOnly (credentials same-origin), sin tokens en storage.
import type {
    AlertStateFilter, AlertsResponse, ApprovalActionResponse, ApprovalsResponse, AuditPage, AuditStatus,
    BudgetPolicy, BudgetPolicyInput, BudgetResponse, OrgResponse, Overview, Priority, QuotaRange, QuotaReport,
    ReleaseInput, RiskApprovalsResponse, RiskDecisionResponse, SessionInfo, SilenceResponse, StaffBudgetPatch, StaffBudgetResponse,
    WorkOrder, WorkOrderDetail, WorkOrderStatus, WorkOrdersResponse
} from './types';

export class ApiError extends Error {
    constructor(readonly status: number, readonly code: string) {
        super(code);
    }
}

let onUnauthorized: () => void = () => undefined;

/** Registra el handler global para 401 (sesión ausente o expirada → Login). */
export function setUnauthorizedHandler(fn: () => void): void {
    onUnauthorized = fn;
}

type Method = 'GET' | 'POST' | 'PUT';

async function request<T>(method: Method, path: string, body?: unknown, opts: { skip401?: boolean } = {}): Promise<T> {
    const init: RequestInit = { method, credentials: 'same-origin', headers: { accept: 'application/json' } };
    if (method !== 'GET') {
        // El backend exige application/json en toda ruta con body (incluso vacío).
        init.headers = { accept: 'application/json', 'content-type': 'application/json' };
        init.body = JSON.stringify(body ?? {});
    }
    let res: Response;
    try {
        res = await fetch(path, init);
    } catch {
        throw new ApiError(0, 'network_error');
    }
    let data: unknown = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }
    if (!res.ok) {
        const code = typeof data === 'object' && data !== null && typeof (data as { error?: unknown }).error === 'string'
            ? (data as { error: string }).error
            : `http_${res.status}`;
        if (res.status === 401 && !opts.skip401) onUnauthorized();
        throw new ApiError(res.status, code);
    }
    return data as T;
}

function qs(params: Record<string, string | number | undefined>): string {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') u.set(k, String(v));
    }
    const s = u.toString();
    return s ? `?${s}` : '';
}

export const api = {
    me: () => request<SessionInfo>('GET', '/api/auth/me', undefined, { skip401: true }),
    login: (user: string, password: string) => request<SessionInfo>('POST', '/api/auth/login', { user, password }, { skip401: true }),
    logout: () => request<{ ok: boolean }>('POST', '/api/auth/logout'),

    overview: () => request<Overview>('GET', '/api/overview'),
    setPaused: (paused: boolean) => request<{ paused: boolean }>('PUT', '/api/control/pause', { paused }),

    quotas: (range: QuotaRange) => request<QuotaReport>('GET', `/api/quotas${qs({ range })}`),

    alerts: (state: AlertStateFilter, search: string) => request<AlertsResponse>('GET', `/api/alerts${qs({ state, search })}`),
    silence: (target: string, minutes: number) => request<SilenceResponse>('POST', '/api/alerts/silence', { target, minutes }),

    approvals: (status: 'pending' | 'all', limit = 50) => request<ApprovalsResponse>('GET', `/api/approvals${qs({ status, limit })}`),
    decide: (code: string, action: 'confirm' | 'cancel') =>
        request<ApprovalActionResponse>('POST', `/api/approvals/${encodeURIComponent(code)}/${action}`),

    audit: (f: { agent?: string; status?: AuditStatus | ''; search?: string; limit: number; offset: number }) =>
        request<AuditPage>('GET', `/api/audit${qs({ agent: f.agent, status: f.status, search: f.search, limit: f.limit, offset: f.offset })}`),

    // ---------------- v2 (xRoster Ola 2) ----------------
    org: () => request<OrgResponse>('GET', '/api/v2/org'),
    setStaffBudget: (agentId: string, patch: StaffBudgetPatch) =>
        request<StaffBudgetResponse>('PUT', `/api/v2/org/staff/${encodeURIComponent(agentId)}/budget`, patch),

    budget: () => request<BudgetResponse>('GET', '/api/v2/budget'),
    setBudgetPolicy: (p: BudgetPolicyInput) => request<{ policy: BudgetPolicy }>('PUT', '/api/v2/budget/policies', p),

    workOrders: (f: { assignedTo: string; status: WorkOrderStatus | ''; priority: Priority | ''; limit: number }) =>
        request<WorkOrdersResponse>('GET', `/api/v2/work-orders${qs(f)}`),
    workOrder: (code: string) => request<WorkOrderDetail>('GET', `/api/v2/work-orders/${encodeURIComponent(code)}`),

    createRelease: (input: ReleaseInput) => request<{ work_order: WorkOrder }>('POST', '/api/v2/releases', input),

    riskApprovals: (status: 'pending' | 'all', limit = 50) => request<RiskApprovalsResponse>('GET', `/api/v2/risk-approvals${qs({ status, limit })}`),
    decideRisk: (code: string, action: 'confirm' | 'cancel', overrideVeto = false) =>
        request<RiskDecisionResponse>('POST', `/api/v2/risk-approvals/${encodeURIComponent(code)}/${action}`, action === 'confirm' ? { overrideVeto } : {})
};

const MESSAGES: Record<string, string> = {
    network_error: 'Sin conexión con xRoster. Revisá la red y reintentá.',
    invalid_credentials: 'Usuario o contraseña incorrectos.',
    too_many_attempts: 'Demasiados intentos fallidos. Esperá 15 minutos antes de reintentar.',
    web_auth_not_configured: 'El panel está deshabilitado: falta ROSTER_WEB_PASSWORD o ROSTER_SESSION_SECRET en el servidor.',
    approval_not_found: 'La solicitud ya no existe.',
    invalid_range: 'Rango de tiempo inválido.',
    invalid_minutes: 'Duración de silencio inválida.',
    forbidden_origin: 'Origen no permitido para esta acción.',
    unauthorized: 'La sesión expiró. Volvé a ingresar.',
    budget_cap_exceeded: 'La suma de cuotas de los 8 funcionarios superaría el techo operativo.',
    invalid_budget_share_pct: 'La cuota debe estar entre 0% y 80%, con hasta 2 decimales.',
    invalid_token_limit: 'Los límites deben ser enteros mayores a 0 y el de 24 h no puede ser menor al de 5 h.',
    invalid_emergency_reserve_pct: 'Reserva inválida: no puede bajar del 20% ni dejar la contención por debajo del umbral de alerta.',
    risk_approval_not_found: 'La aprobación ya no existe.',
    invalid_template_id: 'El template no está habilitado en este servidor.',
    invalid_rollback_plan: 'El plan de rollback es obligatorio y debe ser explícito (hasta 2000 caracteres).',
    invalid_message: 'La nota supera los 1000 caracteres.',
    work_order_not_found:'La orden ya no existe.',
    not_pending: 'La aprobación ya fue decidida.',
    security_review_required: 'Riesgo HIGH: falta el dictamen de seguridad de Cerverus.',
    veto_override_required: 'Cerverus emitió un veto: hace falta autorizar explícitamente su anulación.',
    expired: 'La aprobación venció (TTL 5 min) y no se ejecutó.',
    human_required: 'Solo Dirección puede decidir: el usuario web coincide con un funcionario digital.'
};

export function errorText(err: unknown): string {
    if (err instanceof ApiError) return MESSAGES[err.code] ?? `Error ${err.status || ''} (${err.code}).`;
    return 'Error inesperado.';
}

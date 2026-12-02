// Servidor MCP zero-dependency para xRoster (REQ-2026-020 RF-05 · T-04).
// Protocolo JSON-RPC 2.0 sobre stdio (MCP 2024-11-05): traduce tools MCP → HTTP /api/m2m/v1/* de xRoster.
export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_INFO = { name: 'mcp-xroster', version: '0.1.0' };

export interface McpClientOptions {
    baseUrl: string;
    token: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
}

export interface JsonRpcRequest {
    jsonrpc?: unknown;
    id?: string | number | null;
    method?: unknown;
    params?: unknown;
}

export interface JsonRpcResponse {
    jsonrpc: '2.0';
    id: string | number | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDef {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}

/** Alcance de Skipper: solo stack xManager. El catálogo vigente lo da skipper_catalog; xRoster valida el resto. */
const TARGETS_SCHEMA = {
    type: 'array', items: { type: 'string' }, minItems: 1,
    description: 'IDs del catálogo de Skipper: solo stack xManager (xclientsql, xmanager, cpanel-client). xBackend, xServerSQL, cpanel-admin, '
        + 'proxmox-iptables y backup_xserversql NO se despliegan por Skipper (van por IA o manualmente).'
};

export const MCP_TOOLS: readonly McpToolDef[] = [
    {
        name: 'roster_health',
        description: 'Verifica el estado de xRoster, modo dryRun de Skipper y conectividad con Semaphore UI.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'skipper_catalog',
        description: 'Lista el catálogo declarativo de proyectos desplegables por Skipper, sus modos y templates faltantes en Semaphore.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'skipper_plan_release',
        description: 'Simula y valida el plan multi-etapa de un release en producción (único modo habilitado) sin crear orden ni disparar tareas.',
        inputSchema: {
            type: 'object',
            required: ['mode', 'targets'],
            properties: {
                mode: { type: 'string', enum: ['production'] },
                targets: TARGETS_SCHEMA,
                git_branch: { type: 'string' },
                previous_ref: { type: 'string' }
            }
        }
    },
    {
        name: 'skipper_create_release',
        description: 'Crea una work_order de release multi-etapa de producción para Skipper y ejecuta preflight + dictamen Cerverus + solicitud RiskGate HIGH (RK-xxxx) al instante.',
        inputSchema: {
            type: 'object',
            required: ['mode', 'targets', 'rollback_plan'],
            properties: {
                mode: { type: 'string', enum: ['production'] },
                targets: TARGETS_SCHEMA,
                rollback_plan: { type: 'string' },
                git_branch: { type: 'string' },
                previous_ref: { type: 'string' },
                message: { type: 'string' },
                title: { type: 'string' },
                requested_by: { type: 'string' }
            }
        }
    },
    {
        name: 'roster_work_order_status',
        description: 'Consulta el detalle y timeline completo de una work_order (WO-xxxx), o lista las órdenes recientes si no se indica código.',
        inputSchema: {
            type: 'object',
            properties: {
                code: { type: 'string', description: 'Código WO-xxxx (opcional).' },
                status: { type: 'string' },
                assigned_to: { type: 'string' },
                limit: { type: 'number' }
            }
        }
    },
    {
        name: 'roster_list_pending_approvals',
        description: 'Lista las solicitudes HIGH pendientes de aprobación humana en RiskGate (RK-xxxx) junto con el dictamen de Cerverus.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number' }
            }
        }
    },
    {
        name: 'roster_decide_approval',
        description: 'Aprueba o rechaza una solicitud RiskGate HIGH (RK-xxxx). Solo invocar tras confirmación explícita del usuario humano.',
        inputSchema: {
            type: 'object',
            required: ['code', 'decision'],
            properties: {
                code: { type: 'string', description: 'Código RK-xxxx.' },
                decision: { type: 'string', enum: ['approve', 'reject'] },
                decided_by: { type: 'string' },
                override_veto: { type: 'boolean' },
                reason: { type: 'string' }
            }
        }
    }
];

function toolResult(data: unknown, isError = false): { content: { type: 'text'; text: string }[]; isError?: boolean } {
    return {
        content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
        ...(isError ? { isError: true } : {})
    };
}

export class RosterMcpServer {
    private readonly baseUrl: string;
    private readonly timeoutMs: number;
    private readonly fetchImpl: typeof fetch;

    constructor(private readonly opts: McpClientOptions) {
        this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
        this.timeoutMs = opts.timeoutMs ?? 15_000;
        this.fetchImpl = opts.fetchImpl ?? fetch;
    }

    /** Procesa un mensaje JSON-RPC 2.0. Devuelve null si es una notificación (sin id). */
    async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
        }
        const msg = raw as JsonRpcRequest;
        const id = msg.id === undefined ? undefined : (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null ? msg.id : null);
        const method = typeof msg.method === 'string' ? msg.method : '';

        // Notificaciones (sin id) no llevan respuesta JSON-RPC.
        if (id === undefined) return null;

        if (method === 'initialize') {
            return {
                jsonrpc: '2.0', id,
                result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: MCP_SERVER_INFO }
            };
        }
        if (method === 'ping') {
            return { jsonrpc: '2.0', id, result: {} };
        }
        if (method === 'tools/list') {
            return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
        }
        if (method === 'tools/call') {
            const params = (typeof msg.params === 'object' && msg.params !== null ? msg.params : {}) as Record<string, unknown>;
            const name = typeof params['name'] === 'string' ? params['name'] : '';
            const args = (typeof params['arguments'] === 'object' && params['arguments'] !== null && !Array.isArray(params['arguments'])
                ? params['arguments'] : {}) as Record<string, unknown>;
            const result = await this.callTool(name, args);
            return { jsonrpc: '2.0', id, result };
        }
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }

    async callTool(name: string, args: Record<string, unknown>): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
        try {
            switch (name) {
                case 'roster_health':
                    return await this.request('GET', '/api/m2m/v1/health');
                case 'skipper_catalog':
                    return await this.request('GET', '/api/m2m/v1/releases/catalog');
                case 'skipper_plan_release':
                    return await this.request('POST', '/api/m2m/v1/releases/plan', args);
                case 'skipper_create_release':
                    return await this.request('POST', '/api/m2m/v1/releases', { requested_by: 'mcp:ide', ...args });
                case 'roster_work_order_status': {
                    const code = typeof args['code'] === 'string' ? args['code'].trim() : '';
                    if (code) return await this.request('GET', `/api/m2m/v1/work-orders/${encodeURIComponent(code)}`);
                    const qs = new URLSearchParams();
                    if (typeof args['status'] === 'string' && args['status'].trim()) qs.set('status', args['status'].trim());
                    if (typeof args['assigned_to'] === 'string' && args['assigned_to'].trim()) qs.set('assigned_to', args['assigned_to'].trim());
                    if (typeof args['limit'] === 'number' && Number.isFinite(args['limit'])) qs.set('limit', String(args['limit']));
                    const suffix = qs.toString() ? `?${qs.toString()}` : '';
                    return await this.request('GET', `/api/m2m/v1/work-orders${suffix}`);
                }
                case 'roster_list_pending_approvals': {
                    const limit = typeof args['limit'] === 'number' && Number.isFinite(args['limit']) ? `?limit=${args['limit']}` : '';
                    return await this.request('GET', `/api/m2m/v1/approvals/pending${limit}`);
                }
                case 'roster_decide_approval': {
                    const code = typeof args['code'] === 'string' ? args['code'].trim() : '';
                    if (!code) return toolResult({ error: 'code es obligatorio (RK-xxxx)' }, true);
                    const { code: _c, ...body } = args;
                    return await this.request('POST', `/api/m2m/v1/approvals/${encodeURIComponent(code)}/decision`, body);
                }
                default:
                    return toolResult({ error: `Tool desconocido: ${name}` }, true);
            }
        } catch (err) {
            return toolResult({ error: err instanceof Error ? err.message : String(err) }, true);
        }
    }

    private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
        try {
            const headers: Record<string, string> = {
                authorization: `Bearer ${this.opts.token}`,
                accept: 'application/json'
            };
            let payload: string | undefined;
            if (body !== undefined) {
                headers['content-type'] = 'application/json';
                payload = JSON.stringify(body);
            }
            const res = await this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, body: payload, signal: ctrl.signal });
            const text = await res.text();
            let parsed: unknown = text;
            try {
                parsed = text ? JSON.parse(text) : {};
            } catch { /* texto plano */ }
            if (!res.ok) {
                return toolResult({ http_status: res.status, response: parsed }, true);
            }
            return toolResult(parsed, false);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return toolResult({ error: `No se pudo contactar a xRoster (${path}): ${msg}` }, true);
        } finally {
            clearTimeout(timer);
        }
    }
}

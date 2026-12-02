// Cliente REST de Semaphore UI (REQ-2026-017 T-01 · RF-01/RF-04): lectura L0 + disparo de tareas con whitelist cerrada.
// L2 duro: no existe ningún método para crear, editar o borrar recursos de Semaphore; el único POST operativo es runTask.
// Las credenciales viven en campos #privados (no se serializan ni inspeccionan) y se eliminan de todo error o salida.
import { errorMessage } from '../core/logger';
import { MAX_TOOL_OUTPUT_CHARS, neutralize } from '../core/text';

/**
 * Inventario aprobado (REQ-2026-017 §3), acotado al stack xManager: Skipper solo despliega xclientsql, xmanager y cpanel-client.
 * El entorno puede acotarlo, nunca ampliarlo.
 */
export const APPROVED_PROJECT_ID = 1;
export const APPROVED_TEMPLATES: Readonly<Record<number, { name: string; playbook: string; kind: 'sql' | 'app'; fleet: boolean }>> = {
    9: { name: '1: xClientSQL Limited', playbook: '_Functions/Migrations/deploy_xclient_sql.yml', kind: 'sql', fleet: false },
    10: { name: 'A: xManager All Servers', playbook: 'tools/deploy_xmanager.yml', kind: 'app', fleet: true },
    11: { name: 'A: xClientSQL All Servers', playbook: '_Functions/Migrations/deploy_xclient_sql.yml', kind: 'sql', fleet: true },
    13: { name: '1: xManager Limited', playbook: 'tools/deploy_xmanager.yml', kind: 'app', fleet: false },
    15: { name: '9: :Loon xClientSQL Limited', playbook: '_Functions/Migrations/deploy_xclient_sql.yml', kind: 'sql', fleet: false }
};

/**
 * Templates de Semaphore que existen pero quedaron fuera del alcance de Skipper (se despliegan por IA o manualmente):
 * 12 Proxmox Iptables y 14 xServerSQL. Nunca se disparan ni pueden reasignarse a otro proyecto del catálogo; si siguen en
 * SEMAPHORE_ALLOWED_TEMPLATES se ignoran con aviso en vez de abortar el arranque.
 */
export const RETIRED_TEMPLATES: Readonly<Record<number, string>> = { 12: 'Proxmox Iptables', 14: '1: xServerSQL' };

/**
 * Whitelist efectiva (REQ-2026-020): los templates del inventario aprobado siguen acotados por la configuración; los demás solo se
 * habilitan por figurar en el catálogo de releases validado al arranque. Los retirados jamás.
 */
export function isTemplateEnabled(templateId: unknown, allowedTemplates: readonly number[], catalogTemplates: readonly number[] = []): templateId is number {
    if (typeof templateId !== 'number' || !Number.isSafeInteger(templateId) || Object.hasOwn(RETIRED_TEMPLATES, templateId)) return false;
    return Object.hasOwn(APPROVED_TEMPLATES, templateId) ? allowedTemplates.includes(templateId) : catalogTemplates.includes(templateId);
}

export class SemaphoreForbiddenTemplateError extends Error {
    constructor(projectId: unknown, templateId?: unknown) {
        super(`Semaphore: proyecto ${String(projectId)}${templateId === undefined ? '' : ` / template ${String(templateId)}`} fuera de la whitelist aprobada`);
        this.name = 'SemaphoreForbiddenTemplateError';
    }
}

export class SemaphoreHttpError extends Error {
    constructor(readonly status: number, path: string) {
        super(`Semaphore respondió ${status} en ${path}`);
        this.name = 'SemaphoreHttpError';
    }
}

export interface SemaphoreTemplate {
    id: number;
    project_id?: number;
    name?: string;
    playbook?: string;
}

export interface SemaphoreTask {
    id: number;
    template_id?: number;
    status: string;
    message?: string;
}

export interface RunTaskParams {
    message: string;
    git_branch?: string;
    limit?: string;
    debug?: boolean;
}

export interface SemaphoreClientOptions {
    baseUrl: string;
    token: string | null;
    /** Fallback opcional por POST /api/auth/login cuando no hay token. */
    user?: string | null;
    password?: string | null;
    allowedProjectId: number;
    allowedTemplates: readonly number[];
    /** Templates resueltos del catálogo de releases (REQ-2026-020). */
    catalogTemplates?: readonly number[];
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8000;
const OUTPUT_MARK = '…[truncado]\n';
const LAST_TASKS_MAX = 200;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const REDACTED = '[redactado]';
const SECRET_PATTERNS: readonly [RegExp, string][] = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
    [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`],
    [/((?:password|passwd|pwd|contraseña|secret|token|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',}]+/gi, `$1${REDACTED}`],
    [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]*:[^\s@/]+@/gi, `$1${REDACTED}@`]
];

export class SemaphoreClient {
    readonly #o: SemaphoreClientOptions;
    readonly #base: string;
    #cookie: string | null = null;

    constructor(o: SemaphoreClientOptions) {
        this.#o = o;
        this.#base = o.baseUrl.replace(/\/+$/, '');
    }

    // ---------------- L0 (solo lectura) ----------------

    async ping(): Promise<boolean> {
        await this.#request('GET', '/api/ping', null, false);
        return true;
    }

    async listTemplates(projectId: number): Promise<SemaphoreTemplate[]> {
        return list<SemaphoreTemplate>(await this.#get(projectId, 'templates'), 'templates');
    }

    async getTemplate(projectId: number, templateId: number): Promise<SemaphoreTemplate> {
        return record<SemaphoreTemplate>(await this.#get(projectId, `templates/${id(templateId)}`), 'template');
    }

    /** Últimas tareas del proyecto, de la más reciente a la más antigua. */
    async listTasks(projectId: number, limit = LAST_TASKS_MAX): Promise<SemaphoreTask[]> {
        return list<SemaphoreTask>(await this.#get(projectId, 'tasks/last'), 'tasks').slice(0, limit);
    }

    async getTask(projectId: number, taskId: number): Promise<SemaphoreTask> {
        return record<SemaphoreTask>(await this.#get(projectId, `tasks/${id(taskId)}`), 'task');
    }

    /** Salida saneada y ≤4000 chars. Se conserva el final: ahí está el error de Ansible. */
    async getTaskOutput(projectId: number, taskId: number): Promise<string> {
        const raw = list<{ output?: unknown }>(await this.#get(projectId, `tasks/${id(taskId)}/output`), 'output');
        const text = neutralize(this.#redact(raw.map((l) => String(l.output ?? '')).join('\n').replace(ANSI, '')));
        return text.length <= MAX_TOOL_OUTPUT_CHARS ? text : OUTPUT_MARK + text.slice(text.length - (MAX_TOOL_OUTPUT_CHARS - OUTPUT_MARK.length));
    }

    // ---------------- HIGH (L1+): único disparo permitido ----------------

    async runTask(projectId: number, templateId: number, p: RunTaskParams): Promise<SemaphoreTask> {
        // El inventario aprobado o el catálogo validado se exigen además de la configuración: una whitelist mal cargada no amplía el alcance.
        if (projectId !== this.#o.allowedProjectId || !isTemplateEnabled(templateId, this.#o.allowedTemplates, this.#o.catalogTemplates)) {
            throw new SemaphoreForbiddenTemplateError(projectId, templateId);
        }
        const body = {
            template_id: templateId, message: p.message,
            ...(p.git_branch !== undefined ? { git_branch: p.git_branch } : {}),
            ...(p.limit !== undefined ? { limit: p.limit } : {}),
            ...(p.debug !== undefined ? { debug: p.debug } : {})
        };
        return record<SemaphoreTask>(parse(await this.#request('POST', `/api/project/${projectId}/tasks`, body)), 'task');
    }

    // ---------------- HTTP ----------------

    async #get(projectId: number, path: string): Promise<unknown> {
        if (projectId !== this.#o.allowedProjectId) throw new SemaphoreForbiddenTemplateError(projectId);
        return parse(await this.#request('GET', `/api/project/${projectId}/${path}`, null));
    }

    async #request(method: 'GET' | 'POST', path: string, body: object | null, auth = true): Promise<string> {
        const headers: Record<string, string> = auth ? await this.#authHeaders() : {};
        let res = await this.#send(method, path, body, headers);
        if (res.status === 401 && auth && !this.#o.token && this.#cookie) {
            this.#cookie = null; // sesión vencida: el 401 garantiza que nada se ejecutó
            res = await this.#send(method, path, body, await this.#authHeaders());
        }
        if (res.status < 200 || res.status > 299) throw new SemaphoreHttpError(res.status, path);
        return res.text;
    }

    async #authHeaders(): Promise<Record<string, string>> {
        const { token, user, password } = this.#o;
        if (token) return { authorization: `Bearer ${token}` };
        if (!user || !password) throw new Error('Semaphore: SEMAPHORE_API_TOKEN sin configurar');
        if (!this.#cookie) {
            const res = await this.#send('POST', '/api/auth/login', { auth: user, password }, {});
            if (res.status < 200 || res.status > 299 || !res.cookie) throw new SemaphoreHttpError(res.status, '/api/auth/login');
            this.#cookie = res.cookie;
        }
        return { cookie: this.#cookie };
    }

    async #send(method: 'GET' | 'POST', path: string, body: object | null, headers: Record<string, string>): Promise<{ status: number; text: string; cookie: string | null }> {
        const timeoutMs = this.#o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const ctrl = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const call = async (): Promise<{ status: number; text: string; cookie: string | null }> => {
            const res = await (this.#o.fetchImpl ?? fetch)(`${this.#base}${path}`, {
                method, redirect: 'manual', signal: ctrl.signal,
                headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
                ...(body ? { body: JSON.stringify(body) } : {})
            });
            return { status: res.status, text: await res.text(), cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]?.trim() || null };
        };
        try {
            return await Promise.race([
                call(),
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => { reject(new Error(`timeout de ${timeoutMs} ms`)); ctrl.abort(); }, timeoutMs);
                })
            ]);
        } catch (err) {
            // Error nuevo, sin `cause`: el original podría contener cabeceras o credenciales.
            throw new Error(`Semaphore inalcanzable (${method} ${path}): ${this.#redact(errorMessage(err))}`);
        } finally {
            clearTimeout(timer);
        }
    }

    #redact(text: string): string {
        let out = text;
        for (const s of [this.#o.token, this.#o.password]) if (s) out = out.replaceAll(s, REDACTED);
        for (const [re, by] of SECRET_PATTERNS) out = out.replace(re, by);
        return out;
    }
}

function id(n: number): number {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('Semaphore: identificador inválido');
    return n;
}

function parse(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error('Semaphore: respuesta no JSON');
    }
}

function list<T>(v: unknown, what: string): T[] {
    if (v === null) return []; // Go serializa las listas vacías como null
    if (!Array.isArray(v)) throw new Error(`Semaphore: respuesta inesperada (${what})`);
    return v as T[];
}

function record<T extends { id: number }>(v: unknown, what: string): T {
    const r = v as T | null;
    if (typeof r !== 'object' || r === null || !Number.isSafeInteger(r.id)) throw new Error(`Semaphore: respuesta inesperada (${what} sin id)`);
    return r;
}

// Preflight, polling y smoke test de releases (REQ-2026-017 T-02 · RF-01/RF-02/RF-04). Solo lectura: aquí no se dispara ninguna tarea.
import { errorMessage } from '../core/logger';
import { neutralize, truncate } from '../core/text';
import { APPROVED_TEMPLATES, type SemaphoreClient } from './semaphoreClient';

/** Estados en los que Semaphore ya no ejecuta nada. Cualquier otro (incluso desconocido) cuenta como tarea activa. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['success', 'error', 'stopped', 'rejected']);
const DEFAULT_POLL_MS = 5000;
const DEFAULT_SMOKE_MS = 8000;
const MAX_DEPTH = 12;
const MAX_LEAVES = 500;
const REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
/** Patrón `--limit` de Ansible; sin `@archivo` ni opciones. */
const LIMIT = /^[A-Za-z0-9_*!&][A-Za-z0-9_.,:*!&[\]-]{0,499}$/;
const EMPTY_PLAN = /^(n\/?a|no aplica|ningun[oa]?|none|sin rollback|no|-+|\.+)?$/i;

/** Plan de rollback ausente o que no dice nada ("n/a", "ninguno", "-"…). */
export function isEmptyPlan(plan: string): boolean {
    return EMPTY_PLAN.test(plan.trim());
}

export function isActiveTask(status: unknown): boolean {
    return !TERMINAL_STATUSES.has(String(status));
}

/** Parámetros validados de una orden de release. */
export interface ReleaseSpec {
    projectId: number;
    templateId: number;
    rollbackPlan: string;
    rollbackTemplateId: number | null;
    previousRef: string | null;
    gitBranch: string | null;
    limit: string | null;
    debug: boolean;
    smokeTestUrl: string | null;
}

export interface PreflightReport {
    ok: boolean;
    failures: string[];
    warnings: string[];
    template: { id: number; name: string; playbook: string } | null;
    release: ReleaseSpec | null;
}

export interface TaskOutcome {
    /** Estado terminal de Semaphore o `timeout` (la tarea puede seguir en curso). */
    status: string;
    /** Saneada y ≤4000 chars. */
    output: string;
}

export interface SmokeResult {
    ok: boolean;
    status: number | null;
    detail: string;
}

export interface DeployToolsOptions {
    semaphore: Pick<SemaphoreClient, 'getTemplate' | 'listTasks' | 'getTask' | 'getTaskOutput'>;
    projectId: number;
    allowedTemplates: readonly number[];
    smokeTimeoutMs?: number;
    fetchImpl?: typeof fetch;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

export class DeployTools {
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(private readonly o: DeployToolsOptions) {
        this.now = o.now ?? Date.now;
        this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    }

    /** Nunca lanza: todo impedimento (también Semaphore inalcanzable) es un fallo del reporte. */
    async runPreflight(payload: Record<string, unknown>): Promise<PreflightReport> {
        const failures: string[] = [];
        const warnings: string[] = [];
        const release = this.parse(payload, failures);
        const sql = scanPayload(payload);
        if (sql) failures.push(sql);
        const report = (template: PreflightReport['template'] = null): PreflightReport =>
            ({ ok: failures.length === 0, failures: failures.map(neutralize), warnings: warnings.map(neutralize), template, release: failures.length === 0 ? release : null });
        if (failures.length > 0) return report();

        const given = payload['arguments'];
        if (given !== undefined && given !== null && String(given) !== '') warnings.push('arguments se audita pero no se envía a Semaphore: rige la configuración del template');
        try {
            const template = await this.template(release.templateId);
            const approved = APPROVED_TEMPLATES[release.templateId];
            if (approved && template.playbook !== approved.playbook) warnings.push(`el playbook en Semaphore (${template.playbook || 'sin dato'}) difiere del inventario aprobado (${approved.playbook})`);
            if (release.rollbackTemplateId !== null && release.rollbackTemplateId !== release.templateId) {
                await this.template(release.rollbackTemplateId).catch((err: unknown) => { failures.push(`rollback_template_id ${release.rollbackTemplateId}: ${errorMessage(err)}`); });
            }
            const busy = (await this.o.semaphore.listTasks(this.o.projectId)).find((t) => t.template_id === release.templateId && isActiveTask(t.status));
            if (busy) failures.push(`el template ${release.templateId} ya tiene la tarea ${busy.id} en curso (${busy.status})`);
            return report(template);
        } catch (err) {
            failures.push(errorMessage(err));
            return report();
        }
    }

    /** Espera el estado terminal dentro de `timeoutMs`; las lecturas fallidas se reintentan hasta ese plazo. */
    async pollTaskUntilDone(projectId: number, taskId: number, p: { pollIntervalMs?: number; timeoutMs: number }): Promise<TaskOutcome> {
        const interval = Math.max(1, p.pollIntervalMs ?? DEFAULT_POLL_MS);
        const deadline = this.now() + p.timeoutMs;
        let status = 'timeout';
        for (;;) {
            try {
                const task = await this.o.semaphore.getTask(projectId, taskId);
                if (!isActiveTask(task.status)) { status = task.status; break; }
            } catch { /* transitorio: decide el plazo */ }
            const left = deadline - this.now();
            if (left <= 0) break;
            await this.sleep(Math.min(interval, left));
        }
        let output: string;
        try {
            output = truncate(neutralize(await this.o.semaphore.getTaskOutput(projectId, taskId)));
        } catch (err) {
            output = `salida no disponible: ${neutralize(errorMessage(err))}`;
        }
        return { status, output };
    }

    async runSmokeTest(url: string, timeoutMs = this.o.smokeTimeoutMs ?? DEFAULT_SMOKE_MS): Promise<SmokeResult> {
        if (!isHealthUrl(url)) return { ok: false, status: null, detail: 'smoke_test_url inválida' };
        const ctrl = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        try {
            const res = await Promise.race([
                (this.o.fetchImpl ?? fetch)(url, { method: 'GET', redirect: 'manual', signal: ctrl.signal }),
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => { reject(new Error(`timeout de ${timeoutMs} ms`)); ctrl.abort(); }, timeoutMs);
                })
            ]);
            void res.body?.cancel().catch(() => undefined);
            return { ok: res.status === 200, status: res.status, detail: `HTTP ${res.status}` };
        } catch (err) {
            return { ok: false, status: null, detail: neutralize(errorMessage(err)) };
        } finally {
            clearTimeout(timer);
        }
    }

    private async template(id: number): Promise<{ id: number; name: string; playbook: string }> {
        const t = await this.o.semaphore.getTemplate(this.o.projectId, id);
        if (t.id !== id || (t.project_id !== undefined && t.project_id !== this.o.projectId)) throw new Error(`el template devuelto por Semaphore no coincide con ${this.o.projectId}/${id}`);
        return { id, name: neutralize(t.name ?? ''), playbook: neutralize(t.playbook ?? '') };
    }

    private parse(p: Record<string, unknown>, failures: string[]): ReleaseSpec {
        const allowed = (v: unknown): v is number => typeof v === 'number' && this.o.allowedTemplates.includes(v) && Object.hasOwn(APPROVED_TEMPLATES, v);
        const optional = (key: string, valid: (v: string) => boolean): string | null => {
            const v = p[key];
            if (v === undefined || v === null || v === '') return null;
            if (typeof v === 'string' && valid(v)) return v;
            failures.push(`${key} con formato inválido`);
            return null;
        };
        if (p['project_id'] !== this.o.projectId) failures.push(`project_id fuera de whitelist (solo ${this.o.projectId})`);
        if (!allowed(p['template_id'])) failures.push(`template_id fuera de whitelist (${this.o.allowedTemplates.join(', ')})`);
        const rollbackTemplate = p['rollback_template_id'] ?? null;
        if (rollbackTemplate !== null && !allowed(rollbackTemplate)) failures.push('rollback_template_id fuera de whitelist');
        const plan = typeof p['rollback_plan'] === 'string' ? p['rollback_plan'].trim() : '';
        if (isEmptyPlan(plan)) failures.push('falta rollback_plan explícito');
        const debug = p['debug'] ?? false;
        if (typeof debug !== 'boolean') failures.push('debug con formato inválido');
        return {
            projectId: this.o.projectId, templateId: p['template_id'] as number, rollbackPlan: plan, rollbackTemplateId: rollbackTemplate as number | null,
            previousRef: optional('previous_ref', (v) => REF.test(v)), gitBranch: optional('git_branch', (v) => REF.test(v)), limit: optional('limit', (v) => LIMIT.test(v)),
            debug: debug === true, smokeTestUrl: optional('smoke_test_url', isHealthUrl)
        };
    }
}

export function isHealthUrl(raw: string): boolean {
    try {
        const u = new URL(raw);
        return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
    } catch {
        return false;
    }
}

// ---------------- SQL destructivo ----------------

const DROP = /\bdrop\s+(?:foreign\s+)?(table|schema|database)\b/i;
const TRUNCATE = /\btruncate\s+(?:table\s+)?["\w]/i;
const DELETE = /\bdelete\s+(?:[\w.]+\s+)?from\b/gi;
const ALWAYS_TRUE = /^(true|1\s*=\s*1)\s*$/i;

/** Motivo del hallazgo o null. Se evalúa crudo, sin comentarios y sin literales: ninguno de los tres puede ocultar una sentencia. */
export function findDestructiveSql(text: string): string | null {
    const noComments = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
    for (const sql of [text, noComments, noComments.replace(/'(?:[^']|'')*'/g, "''")]) {
        const drop = DROP.exec(sql);
        if (drop) return `DROP ${drop[1]!.toUpperCase()}`;
        if (TRUNCATE.test(sql)) return 'TRUNCATE';
        for (const m of sql.matchAll(DELETE)) if (!hasWhere(sql.slice(m.index + m[0].length))) return 'DELETE sin WHERE';
    }
    return null;
}

/** ¿La sentencia DELETE tiene un WHERE propio (no el de un subselect ni el de la consulta que la contiene) y no trivial? */
function hasWhere(rest: string): boolean {
    let depth = 0;
    let own = '';
    for (const ch of rest) {
        if (ch === '(') depth++;
        else if (ch === ')') { if (--depth < 0) break; }
        else if (ch === ';' && depth === 0) break;
        else if (depth === 0) own += ch;
        // El contenido entre paréntesis se reduce a una marca: no aporta un WHERE propio.
        if (ch === '(' && depth === 1) own += ' ( ';
    }
    const where = /\bwhere\b([\s\S]*)$/i.exec(own);
    return where !== null && where[1]!.trim() !== '' && !ALWAYS_TRUE.test(where[1]!.trim());
}

/** Recorre todas las cadenas del payload (sql_preview, arguments, archivos declarados…), por separado y unidas. */
function scanPayload(payload: Record<string, unknown>): string | null {
    const leaves: { path: string; value: string }[] = [];
    const walk = (v: unknown, path: string, depth: number): boolean => {
        if (depth > MAX_DEPTH || leaves.length > MAX_LEAVES) return false;
        if (typeof v === 'string') { leaves.push({ path, value: v }); return true; }
        if (typeof v !== 'object' || v === null) return true;
        const entries = Object.entries(v);
        if (Array.isArray(v)) {
            const joined = v.filter((x) => typeof x === 'string').join(' ');
            if (joined) leaves.push({ path, value: joined }); // argumentos partidos: ["DROP", "TABLE x"]
            return entries.every(([, x]) => walk(x, path, depth + 1));
        }
        return entries.every(([k, x]) => walk(x, path ? `${path}.${k}` : k, depth + 1));
    };
    if (!walk(payload, '', 0)) return 'payload demasiado grande o anidado para auditarse';
    for (const { path, value } of leaves) {
        const hit = findDestructiveSql(value);
        if (hit) return `SQL destructivo en ${path.slice(0, 80)}: ${hit}`;
    }
    return null;
}

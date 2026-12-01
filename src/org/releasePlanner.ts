// Planificador de pipelines de release (REQ-2026-020 RF-02 · T-01). Puro y determinista: no consulta Semaphore ni crea órdenes.
// No confía en el tipo de ningún campo recibido.
import { DB_BACKUP_PROJECT_ID, RELEASE_MODES, findProject, type ReleaseCatalog, type ReleaseMode, type ReleaseProject } from './releaseCatalog';

/** Único formato admitido para un tenant: jamás llega texto libre a `--limit`. */
const TENANT_RE = /^(?:server)?\d{1,4}$/;
const REF_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const MAX_TARGETS = 50;
const MAX_TENANTS = 40;

export type ReleasePlanErrorCode =
    | 'invalid_mode' | 'invalid_targets' | 'unknown_target' | 'mode_not_supported' | 'invalid_tenants' | 'test_requires_single_tenant'
    | 'long_test_requires_multiple_tenants' | 'production_forbids_tenants' | 'tenants_not_applicable' | 'invalid_git_branch' | 'invalid_previous_ref';

export class ReleasePlanError extends Error {
    constructor(readonly code: ReleasePlanErrorCode, detail: string) {
        super(detail);
        this.name = 'ReleasePlanError';
    }
}

export interface ReleasePlanInput {
    mode?: unknown;
    targets?: unknown;
    tenants?: unknown;
    /** Alias equivalentes; si llegan ambos deben coincidir. */
    git_branch?: unknown;
    git_ref?: unknown;
    /** Referencia a la que volver si el pipeline falla. */
    previous_ref?: unknown;
}

export interface ReleaseStep {
    order: number;
    project_id: string;
    name: string;
    playbook: string;
    template_id: number | null;
    /** `--limit` de Ansible: `server<N>[,server<M>…]` o null. */
    limit: string | null;
    smoke_test_url: string | null;
    auto_injected: boolean;
}

export interface ReleasePlan {
    mode: ReleaseMode;
    /** Pedidos por el solicitante, en orden de ejecución. */
    targets: string[];
    /** Normalizados a `server<N>`, únicos y ascendentes. */
    tenants: string[];
    git_branch: string | null;
    previous_ref: string | null;
    steps: ReleaseStep[];
    auto_injected: string[];
    missing_templates: { project_id: string; template_env: string }[];
    /** true = todos los pasos tienen template en Semaphore. */
    ready: boolean;
}

export function buildReleasePlan(catalog: ReleaseCatalog, input: ReleasePlanInput): ReleasePlan {
    const mode = RELEASE_MODES.find((m) => m === input.mode);
    if (!mode) throw new ReleasePlanError('invalid_mode', `mode debe ser ${RELEASE_MODES.join(', ')}`);
    const requested = parseTargets(catalog, mode, input.targets);
    const tenants = parseTenants(input.tenants);
    const limitable = requested.some((p) => p.supportsTenantLimit);
    if (mode === 'production') {
        if (tenants.length > 0) throw new ReleasePlanError('production_forbids_tenants', 'production despliega la flota completa: no admite tenants');
    } else if (!limitable) {
        if (tenants.length > 0) throw new ReleasePlanError('tenants_not_applicable', 'ningún target admite --limit por tenant: el alcance pedido no puede respetarse');
    } else if (mode === 'test' && tenants.length !== 1) {
        throw new ReleasePlanError('test_requires_single_tenant', 'test exige exactamente 1 tenant');
    } else if (mode === 'long_test' && tenants.length < 2) {
        throw new ReleasePlanError('long_test_requires_multiple_tenants', 'long_test exige 2 o más tenants distintos');
    }
    const branch = parseRef(input.git_branch, 'invalid_git_branch');
    const ref = parseRef(input.git_ref, 'invalid_git_branch');
    if (branch !== null && ref !== null && branch !== ref) throw new ReleasePlanError('invalid_git_branch', 'git_branch y git_ref no coinciden');

    const wanted = new Set(requested.map((p) => p.id));
    const inject = requested.some((p) => p.requiresDbBackup) && !wanted.has(DB_BACKUP_PROJECT_ID);
    if (inject) wanted.add(DB_BACKUP_PROJECT_ID);
    // El catálogo ya viene en orden de ejecución y garantiza que el backup precede a quienes lo exigen.
    const selected = catalog.projects.filter((p) => wanted.has(p.id));
    const steps = selected.map((p, i): ReleaseStep => ({
        order: i + 1, project_id: p.id, name: p.name, playbook: p.playbook, template_id: templateFor(p, mode).id,
        limit: p.supportsTenantLimit && mode !== 'production' ? tenants.join(',') : null, smoke_test_url: p.smokeTestUrl,
        auto_injected: inject && p.id === DB_BACKUP_PROJECT_ID
    }));
    const missing = selected.flatMap((p) => {
        const t = templateFor(p, mode);
        return t.id === null ? [{ project_id: p.id, template_env: t.env }] : [];
    });
    return {
        mode, targets: selected.filter((p) => !inject || p.id !== DB_BACKUP_PROJECT_ID).map((p) => p.id), tenants, git_branch: branch ?? ref,
        previous_ref: parseRef(input.previous_ref, 'invalid_previous_ref'), steps, auto_injected: inject ? [DB_BACKUP_PROJECT_ID] : [],
        missing_templates: missing, ready: missing.length === 0
    };
}

function templateFor(p: ReleaseProject, mode: ReleaseMode): { id: number | null; env: string } {
    return mode === 'production' && p.hasProductionTemplate
        ? { id: p.productionTemplateId, env: p.productionTemplateEnv ?? `production_template_id de ${p.id}` }
        : { id: p.templateId, env: p.templateEnv };
}

function parseTargets(catalog: ReleaseCatalog, mode: ReleaseMode, v: unknown): ReleaseProject[] {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_TARGETS || v.some((t) => typeof t !== 'string') || new Set(v).size !== v.length) {
        throw new ReleasePlanError('invalid_targets', `targets debe ser una lista de 1 a ${MAX_TARGETS} ids de proyecto sin repetir`);
    }
    return (v as string[]).map((id) => {
        const p = findProject(catalog, id);
        if (!p) throw new ReleasePlanError('unknown_target', `proyecto fuera del catálogo: ${id.slice(0, 60)}`);
        if (!p.modes.includes(mode)) throw new ReleasePlanError('mode_not_supported', `${p.id} no admite el modo ${mode} (${p.modes.join(', ')})`);
        return p;
    });
}

function parseTenants(v: unknown): string[] {
    const list: unknown = v ?? [];
    if (!Array.isArray(list) || list.length > MAX_TENANTS || list.some((t) => typeof t !== 'string' || !TENANT_RE.test(t))) {
        throw new ReleasePlanError('invalid_tenants', `tenants debe ser una lista de ids ${TENANT_RE.source}`);
    }
    const numbers = new Set((list as string[]).map((t) => Number(t.replace('server', ''))));
    return [...numbers].sort((a, b) => a - b).map((n) => `server${n}`);
}

function parseRef(v: unknown, code: 'invalid_git_branch' | 'invalid_previous_ref'): string | null {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || !REF_RE.test(v)) throw new ReleasePlanError(code, 'referencia git con formato inválido');
    return v;
}

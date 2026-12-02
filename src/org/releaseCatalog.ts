// Catálogo declarativo de releases (REQ-2026-020 RF-01 · T-01): carga y valida fail-fast org/release_catalog.yaml y aplica los
// overrides SEMAPHORE_TEMPLATE_*. Reúne TODOS los problemas antes de abortar (como OrgLoadError).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../core/logger';
import { APPROVED_PROJECT_ID, APPROVED_TEMPLATES, RETIRED_TEMPLATES } from '../tools/semaphoreClient';
import { DEFAULT_ORG_DIR } from './orgLoader';
import { parseYaml, type YamlMap, type YamlValue } from './yaml';

export const RELEASE_CATALOG_FILE = 'release_catalog.yaml';
export const TEMPLATE_ENV_PREFIX = 'SEMAPHORE_TEMPLATE_';
// Alcance actual de Skipper: solo el stack xManager (xclientsql, xmanager, cpanel-client). La lógica de backup preventivo y
// smoke_test_url se conserva genérica: aplica a cualquier proyecto (p. ej. un satélite) que vuelva a declararla.
export const DB_BACKUP_PROJECT_ID = 'backup_xserversql';
/** Invariante del REQ: si alguno de estos vuelve al catálogo, su backup preventivo no puede desactivarse desde el YAML. */
export const BACKUP_MANDATORY: readonly string[] = ['xserversql', 'xbackend'];
/**
 * Overrides de proyectos retirados del catálogo (se despliegan por IA o manualmente fuera de Skipper). Si siguen en el .env del
 * servidor se ignoran (ReleaseCatalog.ignoredEnv, avisado al arranque) en vez de abortar; cualquier otra variable desconocida aborta.
 */
export const LEGACY_TEMPLATE_ENVS: readonly string[] = [
    'SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL', 'SEMAPHORE_TEMPLATE_XSERVERSQL', 'SEMAPHORE_TEMPLATE_XBACKEND',
    'SEMAPHORE_TEMPLATE_CPANEL_ADMIN', 'SEMAPHORE_TEMPLATE_PROXMOX_IPTABLES'
];

export const RELEASE_MODES = ['production'] as const;
export type ReleaseMode = (typeof RELEASE_MODES)[number];

export interface ReleaseProject {
    id: string;
    name: string;
    kind: 'core' | 'satellite';
    order: number;
    playbook: string;
    /** null = todavía sin dar de alta en Semaphore. */
    templateId: number | null;
    productionTemplateId: number | null;
    /** El proyecto declara un template propio para production (aunque aún sea null): nunca se cae al limitado. */
    hasProductionTemplate: boolean;
    templateEnv: string;
    productionTemplateEnv: string | null;
    requiresDbBackup: boolean;
    supportsTenantLimit: boolean;
    smokeTestUrl: string | null;
    modes: ReleaseMode[];
}

export interface ReleaseCatalog {
    version: number;
    projectId: number;
    /** Orden de ejecución determinista: (order, id). */
    projects: ReleaseProject[];
    /** Templates resueltos (únicos, ascendentes): base de la whitelist dinámica. */
    templateIds: number[];
    /** Variables legadas presentes en el entorno que no corresponden a ningún proyecto y se ignoraron. */
    ignoredEnv: string[];
}

export class ReleaseCatalogError extends Error {
    constructor(readonly problems: string[]) {
        super(`Catálogo de releases inválido (${problems.length} problema(s)):\n- ${problems.join('\n- ')}`);
        this.name = 'ReleaseCatalogError';
    }
}

type Env = Readonly<Record<string, string | undefined>>;

const KEYS = new Set([
    'id', 'name', 'kind', 'order', 'playbook', 'template_id', 'production_template_id', 'template_env', 'production_template_env', 'requires_db_backup',
    'supports_tenant_limit', 'smoke_test_url', 'modes'
]);
const ID_RE = /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/;
const ENV_RE = /^SEMAPHORE_TEMPLATE_[A-Z0-9_]+$/;
const ENV_VALUE_RE = /^[1-9]\d{0,5}$/;
const PLAYBOOK_RE = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]*\.ya?ml$/;
const MAX_TEMPLATE_ID = 999_999;
const SATELLITE_MIN_ORDER = 90;
const MAX_ORDER = 9999;

function isHttpUrl(raw: string): boolean {
    try {
        const u = new URL(raw);
        return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
    } catch {
        return false;
    }
}

const isTemplateId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_TEMPLATE_ID;
const isMap = (v: YamlValue | undefined): v is YamlMap => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Valida la fuente YAML. Solo se leen de `env` las variables SEMAPHORE_TEMPLATE_*. */
export function parseReleaseCatalog(source: string, env: Env): ReleaseCatalog {
    const problems: string[] = [];
    let doc: YamlValue;
    try {
        doc = parseYaml(source);
    } catch (err) {
        throw new ReleaseCatalogError([errorMessage(err)]);
    }
    if (!isMap(doc)) throw new ReleaseCatalogError(['el documento debe ser un mapeo']);
    if (doc['version'] !== 1) problems.push('version debe ser 1');
    if (doc['project_id'] !== APPROVED_PROJECT_ID) problems.push(`project_id solo admite el proyecto aprobado ${APPROVED_PROJECT_ID}`);
    const list = doc['projects'];
    if (!Array.isArray(list) || list.length === 0) throw new ReleaseCatalogError([...problems, 'projects debe ser una secuencia no vacía']);

    const projects = list.flatMap((raw, i) => {
        if (isMap(raw)) return [parseProject(raw, `projects[${i}]`, env, problems)];
        problems.push(`projects[${i}]: debe ser un mapeo`);
        return [];
    });
    validateCatalog(projects, problems);
    const known = new Set(projects.flatMap((p) => [p.templateEnv, p.productionTemplateEnv]));
    const ignoredEnv: string[] = [];
    for (const [k, v] of Object.entries(env)) {
        if (!k.startsWith(TEMPLATE_ENV_PREFIX) || !v?.trim() || known.has(k)) continue;
        if (LEGACY_TEMPLATE_ENVS.includes(k)) ignoredEnv.push(k);
        else problems.push(`${k} no corresponde a ningún proyecto del catálogo`);
    }
    if (problems.length > 0) throw new ReleaseCatalogError(problems);
    projects.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    const templateIds = [...new Set(projects.flatMap(templatesOf))].sort((a, b) => a - b);
    return { version: 1, projectId: APPROVED_PROJECT_ID, projects, templateIds, ignoredEnv: ignoredEnv.sort() };
}

export function loadReleaseCatalog(orgDir: string = DEFAULT_ORG_DIR, env: Env = process.env): ReleaseCatalog {
    const file = join(orgDir, RELEASE_CATALOG_FILE);
    let source: string;
    try {
        source = readFileSync(file, 'utf8');
    } catch (err) {
        throw new ReleaseCatalogError([`no se pudo leer ${file}: ${errorMessage(err)}`]);
    }
    return parseReleaseCatalog(source, env);
}

export function findProject(catalog: ReleaseCatalog, id: string): ReleaseProject | undefined {
    return catalog.projects.find((p) => p.id === id);
}

export function templatesOf(p: ReleaseProject): number[] {
    return [p.templateId, p.productionTemplateId].filter((t): t is number => t !== null);
}

function parseProject(o: YamlMap, where: string, env: Env, problems: string[]): ReleaseProject {
    const id = typeof o['id'] === 'string' ? o['id'] : '';
    const ctx = id || where;
    const fail = (msg: string): void => { problems.push(`${ctx}: ${msg}`); };
    const text = (key: string): string => {
        const v = o[key];
        if (typeof v === 'string' && v.trim()) return v.trim();
        fail(`${key} debe ser texto no vacío`);
        return '';
    };
    const flag = (key: string): boolean => {
        if (typeof o[key] !== 'boolean') fail(`${key} debe ser true o false`);
        return o[key] === true;
    };
    const envName = (key: string, def: string | null): string | null => {
        const v = o[key];
        if (v === undefined) return def;
        if (typeof v === 'string' && ENV_RE.test(v)) return v;
        fail(`${key} debe cumplir ${ENV_RE.source}`);
        return def;
    };
    const template = (key: string, envKey: string | null): number | null => {
        const v = o[key] ?? null;
        if (v !== null && !isTemplateId(v)) fail(`${key} debe ser un entero positivo o null`);
        const override = envKey ? (env[envKey] ?? '').trim() : '';
        if (override && !ENV_VALUE_RE.test(override)) fail(`${envKey} debe ser un template_id entero positivo`);
        else if (override) return Number(override);
        return isTemplateId(v) ? v : null;
    };

    for (const k of Object.keys(o)) if (!KEYS.has(k)) fail(`clave desconocida: ${k}`);
    if (!ID_RE.test(id)) fail('id inválido (minúsculas, dígitos, - y _)');
    const kind = o['kind'];
    if (kind !== 'core' && kind !== 'satellite') fail('kind debe ser core o satellite');
    const order = o['order'];
    const validOrder = typeof order === 'number' && Number.isInteger(order) && order >= 1 && order <= MAX_ORDER;
    if (!validOrder) fail(`order debe ser un entero entre 1 y ${MAX_ORDER}`);
    else if (kind === 'satellite' && order < SATELLITE_MIN_ORDER) fail(`kind satellite exige order >= ${SATELLITE_MIN_ORDER}`);
    else if (kind === 'core' && order >= SATELLITE_MIN_ORDER) fail(`kind core exige order < ${SATELLITE_MIN_ORDER}`);
    const playbook = text('playbook');
    if (playbook && !PLAYBOOK_RE.test(playbook)) fail('playbook debe ser una ruta relativa .yml sin ".."');
    const url = o['smoke_test_url'] ?? null;
    if (url !== null && (typeof url !== 'string' || !isHttpUrl(url))) fail('smoke_test_url debe ser una URL http(s) sin credenciales');
    const modes = Array.isArray(o['modes']) ? o['modes'] : [];
    if (modes.length === 0) fail('modes debe ser una secuencia no vacía');
    for (const m of modes) if (!RELEASE_MODES.some((x) => x === m)) fail(`mode inválido: ${String(m)} (${RELEASE_MODES.join(' | ')})`);
    if (new Set(modes).size !== modes.length) fail('modes contiene un valor repetido');
    const supportsTenantLimit = flag('supports_tenant_limit');
    if (modes.includes('long_test') && !supportsTenantLimit) fail('long_test exige supports_tenant_limit: true');

    const templateEnv = envName('template_env', TEMPLATE_ENV_PREFIX + id.toUpperCase().replace(/[^A-Z0-9]/g, '_'))!;
    const productionTemplateEnv = envName('production_template_env', null);
    return {
        id, name: text('name'), kind: kind === 'satellite' ? 'satellite' : 'core', order: validOrder ? order : 0, playbook,
        templateId: template('template_id', templateEnv), productionTemplateId: template('production_template_id', productionTemplateEnv),
        hasProductionTemplate: o['production_template_id'] !== undefined || productionTemplateEnv !== null, templateEnv, productionTemplateEnv,
        requiresDbBackup: flag('requires_db_backup'), supportsTenantLimit, smokeTestUrl: typeof url === 'string' ? url : null, modes: modes as ReleaseMode[]
    };
}

function validateCatalog(projects: ReleaseProject[], problems: string[]): void {
    const repeated = <T>(values: T[]): T[] => [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
    for (const id of repeated(projects.map((p) => p.id))) problems.push(`id duplicado: ${id}`);
    // Un mismo template en dos proyectos desplegaría otra cosa que la declarada.
    for (const t of repeated(projects.flatMap(templatesOf))) problems.push(`template_id ${t} repetido`);
    for (const e of repeated(projects.flatMap((p) => [p.templateEnv, p.productionTemplateEnv]).filter((e) => e !== null))) problems.push(`variable ${e} repetida`);
    for (const p of projects) {
        for (const t of templatesOf(p)) {
            const retired = RETIRED_TEMPLATES[t];
            if (retired) problems.push(`${p.id}: el template ${t} (${retired}) está fuera del alcance de Skipper`);
            const approved = APPROVED_TEMPLATES[t];
            if (approved && approved.playbook !== p.playbook) problems.push(`${p.id}: el template ${t} pertenece al inventario aprobado con otro playbook (${approved.playbook})`);
        }
        if (BACKUP_MANDATORY.includes(p.id) && !p.requiresDbBackup) problems.push(`${p.id}: requires_db_backup debe ser true`);
    }
    const needing = projects.filter((p) => p.requiresDbBackup);
    const backup = projects.find((p) => p.id === DB_BACKUP_PROJECT_ID);
    if (needing.length === 0) return;
    if (!backup) problems.push(`falta el proyecto ${DB_BACKUP_PROJECT_ID}, exigido por ${needing.map((p) => p.id).join(', ')}`);
    else if (backup.requiresDbBackup) problems.push(`${DB_BACKUP_PROJECT_ID}: no puede exigir su propio backup`);
    else for (const p of needing) if (p.order <= backup.order) problems.push(`${DB_BACKUP_PROJECT_ID} debe ejecutarse antes que ${p.id} (order)`);
}

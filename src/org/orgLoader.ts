// OrgLoader (REQ-2026-014 RF-01 · T-03): carga y valida fail-fast org/org_chart.yaml, los 8 ROLE.md y los SKILL.md
// referenciados. Reúne TODOS los problemas antes de abortar (como ConfigError) para que un arranque fallido sea accionable.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseFrontmatter, parseYaml, YamlError, type YamlMap, type YamlValue } from './yaml';
import { TOOL_CATALOG, toolCatalogMap, type ToolSpec } from './toolCatalog';
import type { StaffStore } from './staffStore';
import {
    PRIORITIES, PROVIDERS, ROLE_IDS, WEEKDAYS, isPriority, isRoleId,
    type OrgBudget, type OrgDefinition, type ProviderName, type RoleDefinition, type RoleId, type RoutineSpec,
    type SkillDefinition, type Weekday
} from './types';

/** `org/` del repo, válido desde src/org (tsx) y dist/org (build). */
export const DEFAULT_ORG_DIR = resolve(__dirname, '..', '..', 'org');

export class OrgLoadError extends Error {
    constructor(readonly problems: string[]) {
        super(`Organización inválida (${problems.length} problema(s)):\n- ${problems.join('\n- ')}`);
        this.name = 'OrgLoadError';
    }
}

export interface LoadOrgOptions {
    toolCatalog?: readonly ToolSpec[];
}

const ROLE_KEYS = new Set([
    'id', 'display_name', 'level', 'title', 'reports_to', 'can_delegate_to', 'budget_share_pct', 'preferred_provider',
    'max_risk_autonomous', 'max_llm_turns', 'skills', 'allowed_tools', 'routines'
]);
const SKILL_KEYS = new Set(['id', 'name', 'owners', 'max_risk', 'description']);
const ROUTINE_KEYS = new Set(['id', 'every', 'at', 'days', 'trigger', 'priority', 'precheck', 'description']);
const SKILL_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DURATION_RE = /^([1-9]\d*)(s|m|h)$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000 } as const;

/** Lectores tipados que acumulan problemas en lugar de lanzar. */
class Reader {
    constructor(private readonly ctx: string, private readonly problems: string[]) {}

    fail(msg: string): void {
        this.problems.push(`${this.ctx}: ${msg}`);
    }

    child(ctx: string): Reader {
        return new Reader(ctx, this.problems);
    }

    map(obj: YamlMap, key: string): YamlMap | null {
        const v = obj[key];
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v;
        this.fail(`${key} debe ser un mapeo`);
        return null;
    }

    str(obj: YamlMap, key: string, opts: { optional?: boolean } = {}): string {
        const v = obj[key];
        if (v === undefined && opts.optional) return '';
        if (typeof v === 'string' && v.trim() !== '') return v;
        this.fail(`${key} debe ser texto no vacío`);
        return '';
    }

    num(obj: YamlMap, key: string, min: number, max: number, opts: { integer?: boolean; def?: number } = {}): number {
        const v = obj[key];
        if (v === undefined && opts.def !== undefined) return opts.def;
        if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!opts.integer || Number.isInteger(v))) return v;
        this.fail(`${key} debe ser ${opts.integer ? 'entero' : 'número'} entre ${min} y ${max} (valor: ${JSON.stringify(v ?? null)})`);
        return opts.def ?? min;
    }

    strList(obj: YamlMap, key: string, opts: { optional?: boolean } = {}): string[] {
        const v: YamlValue | undefined = obj[key];
        if (v === undefined && opts.optional) return [];
        if (Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '')) {
            const list = v as string[];
            const dup = list.find((x, i) => list.indexOf(x) !== i);
            if (dup) this.fail(`${key} contiene duplicado: ${dup}`);
            return list;
        }
        this.fail(`${key} debe ser una lista de textos`);
        return [];
    }

    onlyKeys(obj: YamlMap, allowed: Set<string>): void {
        for (const k of Object.keys(obj)) if (!allowed.has(k)) this.fail(`clave desconocida: ${k}`);
    }
}

function normalizeText(raw: string): string {
    return raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Resuelve una ruta relativa a org/ impidiendo escapar del directorio. */
function insideRoot(root: string, rel: string): string | null {
    if (isAbsolute(rel)) return null;
    const p = resolve(root, rel);
    const r = relative(root, p);
    return r && !r.startsWith('..') && !isAbsolute(r) ? p : null;
}

function readDoc(path: string): string | null {
    return existsSync(path) ? normalizeText(readFileSync(path, 'utf8')) : null;
}

interface ChartRole {
    id: RoleId;
    level: number;
    reportsTo: string;
    canDelegateTo: string[];
    roleFile: string;
}

function parseRoutine(raw: YamlValue, agentId: RoleId, r: Reader): RoutineSpec | null {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        r.fail('cada rutina debe ser un mapeo');
        return null;
    }
    const id = typeof raw['id'] === 'string' && SKILL_ID_RE.test(raw['id']) ? raw['id'] : null;
    if (!id) {
        r.fail(`rutina con id inválido: ${JSON.stringify(raw['id'] ?? null)}`);
        return null;
    }
    const rr = r.child(`${agentId}: rutina ${id}`);
    rr.onlyKeys(raw, ROUTINE_KEYS);
    const priority = raw['priority'] ?? 'P2';
    if (!isPriority(priority)) rr.fail(`priority debe ser uno de ${PRIORITIES.join('/')}`);
    const precheck = rr.str(raw, 'precheck');
    const description = rr.str(raw, 'description', { optional: true });

    const hasEvery = raw['every'] !== undefined;
    const hasAt = raw['at'] !== undefined;
    const onDemand = raw['trigger'] === 'on_demand';
    if (raw['trigger'] !== undefined && !onDemand) rr.fail('trigger solo admite on_demand');
    if (Number(hasEvery) + Number(hasAt) + Number(onDemand) !== 1) {
        rr.fail('debe declarar exactamente uno de: every, at, trigger: on_demand');
        return null;
    }
    let everyMs: number | null = null;
    let at: string[] = [];
    let days: Weekday[] = [];
    if (hasEvery) {
        const m = typeof raw['every'] === 'string' ? DURATION_RE.exec(raw['every']) : null;
        if (!m) rr.fail(`every inválido (${JSON.stringify(raw['every'])}); formato <n>s|m|h`);
        else everyMs = Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
    }
    if (hasAt) {
        const v = raw['at'];
        at = typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : [];
        if (at.length === 0 || !at.every((x) => HHMM_RE.test(x))) rr.fail(`at inválido (${JSON.stringify(v)}); formato "HH:MM"`);
    }
    if (raw['days'] !== undefined) {
        const d = rr.strList(raw, 'days');
        if (!hasAt) rr.fail('days solo aplica junto a at');
        if (!d.every((x) => (WEEKDAYS as readonly string[]).includes(x))) rr.fail(`days inválido; valores: ${WEEKDAYS.join(', ')}`);
        days = d as Weekday[];
    }
    return {
        id, agentId,
        trigger: hasEvery ? 'interval' : hasAt ? 'daily' : 'on_demand',
        everyMs, at, days,
        priority: isPriority(priority) ? priority : 'P2',
        precheck, description
    };
}

function parseRole(id: RoleId, text: string, file: string, tools: Map<string, ToolSpec>, problems: string[]): RoleDefinition | null {
    const r = new Reader(id, problems);
    let fm;
    try {
        fm = parseFrontmatter(text);
    } catch (err) {
        r.fail(`${file}: ${err instanceof YamlError ? err.message : String(err)}`);
        return null;
    }
    const d = fm.data;
    r.onlyKeys(d, ROLE_KEYS);
    if (d['id'] !== id) r.fail(`el id del frontmatter (${JSON.stringify(d['id'] ?? null)}) no coincide con el puesto ${id}`);
    const level = r.num(d, 'level', 1, 3, { integer: true }) as 1 | 2 | 3;
    const reportsTo = r.str(d, 'reports_to');
    if (reportsTo && reportsTo !== 'human' && !isRoleId(reportsTo)) r.fail(`reports_to desconocido: ${reportsTo}`);
    const canDelegateTo = r.strList(d, 'can_delegate_to', { optional: true });
    for (const x of canDelegateTo) {
        if (!isRoleId(x)) r.fail(`can_delegate_to desconocido: ${x}`);
        else if (x === id) r.fail('no puede delegarse a sí mismo');
    }
    const provider = d['preferred_provider'];
    if (!PROVIDERS.includes(provider as ProviderName)) r.fail(`preferred_provider debe ser ${PROVIDERS.join(' | ')}`);
    if (d['max_risk_autonomous'] !== 'LOW') r.fail('max_risk_autonomous debe ser LOW (Constitución v2)');

    const skills = r.strList(d, 'skills');
    for (const s of skills) if (!SKILL_ID_RE.test(s)) r.fail(`id de skill inválido: ${s}`);
    const allowedTools = r.strList(d, 'allowed_tools');
    for (const t of allowedTools) {
        const spec = tools.get(t);
        if (!spec) r.fail(`herramienta ${t} no registrada en ToolRegistry`);
        else if (spec.minRiskLevel === 'PROHIBITED') r.fail(`herramienta ${t} es PROHIBITED (L2) y no puede habilitarse`);
    }
    const routinesRaw = d['routines'];
    const routines: RoutineSpec[] = [];
    if (!Array.isArray(routinesRaw)) r.fail('routines debe ser una lista');
    else for (const raw of routinesRaw) {
        const spec = parseRoutine(raw, id, r);
        if (spec) routines.push(spec);
    }
    const body = fm.body;
    if (body.trim() === '') r.fail('el cuerpo del ROLE.md (instrucciones) está vacío');

    return {
        id,
        displayName: r.str(d, 'display_name'),
        level,
        title: r.str(d, 'title'),
        reportsTo: (reportsTo || 'human') as RoleDefinition['reportsTo'],
        canDelegateTo: canDelegateTo.filter(isRoleId),
        budgetSharePct: r.num(d, 'budget_share_pct', 0, 80),
        preferredProvider: PROVIDERS.includes(provider as ProviderName) ? (provider as ProviderName) : 'gemini',
        maxRiskAutonomous: 'LOW',
        maxLlmTurns: r.num(d, 'max_llm_turns', 1, 20, { integer: true, def: 5 }),
        skills,
        allowedTools,
        routines,
        instructionsMarkdown: body,
        hash: sha256(text)
    };
}

function parseSkill(id: string, text: string, file: string, problems: string[]): SkillDefinition | null {
    const r = new Reader(`skill ${id}`, problems);
    let fm;
    try {
        fm = parseFrontmatter(text);
    } catch (err) {
        r.fail(`${file}: ${err instanceof YamlError ? err.message : String(err)}`);
        return null;
    }
    const d = fm.data;
    r.onlyKeys(d, SKILL_KEYS);
    if (d['id'] !== id) r.fail(`el id del frontmatter (${JSON.stringify(d['id'] ?? null)}) no coincide con el directorio`);
    const owners = r.strList(d, 'owners');
    for (const o of owners) if (!isRoleId(o)) r.fail(`owner desconocido: ${o}`);
    const maxRiskRaw = d['max_risk'];
    if (maxRiskRaw !== 'LOW' && maxRiskRaw !== 'MEDIUM' && maxRiskRaw !== 'HIGH') r.fail('max_risk debe ser LOW | MEDIUM | HIGH');
    if (fm.body.trim() === '') r.fail('el cuerpo del SKILL.md (procedimiento) está vacío');
    return {
        id,
        name: r.str(d, 'name'),
        owners: owners.filter(isRoleId),
        maxRisk: maxRiskRaw === 'MEDIUM' || maxRiskRaw === 'HIGH' ? maxRiskRaw : 'LOW',
        description: r.str(d, 'description'),
        instructionsMarkdown: fm.body,
        hash: sha256(text)
    };
}

function parseChart(root: string, problems: string[]): { data: YamlMap; roles: ChartRole[] } | null {
    const file = join(root, 'org_chart.yaml');
    const text = readDoc(file);
    if (text === null) {
        problems.push(`falta org_chart.yaml en ${root}`);
        return null;
    }
    let data: YamlValue;
    try {
        data = parseYaml(text);
    } catch (err) {
        problems.push(`org_chart.yaml: ${err instanceof YamlError ? err.message : String(err)}`);
        return null;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        problems.push('org_chart.yaml: el documento debe ser un mapeo');
        return null;
    }
    const r = new Reader('org_chart.yaml', problems);
    r.onlyKeys(data, new Set(['version', 'name', 'budget', 'limits', 'roles']));
    const rolesRaw = data['roles'];
    const roles: ChartRole[] = [];
    if (!Array.isArray(rolesRaw)) {
        r.fail('roles debe ser una lista');
        return { data, roles };
    }
    for (const raw of rolesRaw) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            r.fail('cada rol debe ser un mapeo');
            continue;
        }
        const id = raw['id'];
        if (!isRoleId(id)) {
            r.fail(`rol desconocido: ${JSON.stringify(id ?? null)} (válidos: ${ROLE_IDS.join(', ')})`);
            continue;
        }
        if (roles.some((x) => x.id === id)) {
            r.fail(`rol duplicado: ${id}`);
            continue;
        }
        const rr = new Reader(`org_chart.yaml (${id})`, problems);
        rr.onlyKeys(raw, new Set(['id', 'level', 'reports_to', 'can_delegate_to', 'role_file']));
        roles.push({
            id,
            level: rr.num(raw, 'level', 1, 3, { integer: true }),
            reportsTo: rr.str(raw, 'reports_to'),
            canDelegateTo: rr.strList(raw, 'can_delegate_to', { optional: true }),
            roleFile: typeof raw['role_file'] === 'string' ? raw['role_file'] : `roles/${id}/ROLE.md`
        });
    }
    for (const id of ROLE_IDS) if (!roles.some((x) => x.id === id)) r.fail(`falta el funcionario ${id} en roles`);
    return { data, roles };
}

function parseBudget(data: YamlMap, shares: number[], problems: string[]): OrgBudget {
    const r = new Reader('org_chart.yaml budget', problems);
    const b = r.map(data, 'budget') ?? {};
    const defaultSharePct = r.num(b, 'default_share_pct', 0, 80);
    const flexibleDeclared = r.num(b, 'flexible_pct', 0, 100);
    const operationalCapPct = r.num(b, 'operational_cap_pct', 1, 100);
    const emergencyReservePct = r.num(b, 'emergency_reserve_pct', 10, 50);
    const th = r.map(b, 'thresholds') ?? {};
    const thresholds = {
        warnPct: r.num(th, 'warn_pct', 1, 100),
        alertPct: r.num(th, 'alert_pct', 1, 100),
        contentionPct: r.num(th, 'contention_pct', 1, 100)
    };
    const round = (n: number): number => Math.round(n * 100) / 100;
    const baseTotalPct = round(shares.reduce((a, s) => a + s, 0));
    if (round(operationalCapPct + emergencyReservePct) !== 100) {
        r.fail(`operational_cap_pct (${operationalCapPct}) + emergency_reserve_pct (${emergencyReservePct}) debe ser 100`);
    }
    if (baseTotalPct > operationalCapPct) {
        r.fail(`la suma de budget_share_pct de los funcionarios es ${baseTotalPct}% y excede el techo operativo de ${operationalCapPct}%`);
    } else if (round(baseTotalPct + flexibleDeclared) !== operationalCapPct) {
        r.fail(`base (${baseTotalPct}%) + flexible_pct (${flexibleDeclared}%) debe ser igual al techo operativo (${operationalCapPct}%)`);
    }
    if (!(thresholds.warnPct < thresholds.alertPct && thresholds.alertPct < thresholds.contentionPct)) {
        r.fail('thresholds debe cumplir warn_pct < alert_pct < contention_pct');
    }
    if (thresholds.contentionPct !== operationalCapPct) r.fail('contention_pct debe coincidir con operational_cap_pct');
    return {
        defaultSharePct, baseTotalPct, flexiblePct: round(Math.max(0, operationalCapPct - baseTotalPct)), operationalCapPct, emergencyReservePct, thresholds
    };
}

function validateHierarchy(roles: RoleDefinition[], problems: string[]): void {
    const byId = new Map(roles.map((x) => [x.id, x]));
    const roots = roles.filter((x) => x.reportsTo === 'human');
    if (roots.length !== 1) problems.push(`jerarquía: debe existir exactamente un funcionario que reporte a human (hay ${roots.length})`);
    for (const x of roots) if (x.level !== 1) problems.push(`${x.id}: quien reporta a human debe ser nivel 1`);
    const reportedCycles = new Set<string>();
    for (const start of roles) {
        const path: string[] = [start.id];
        let cur = start;
        while (cur.reportsTo !== 'human') {
            const parent = byId.get(cur.reportsTo);
            if (!parent) {
                problems.push(`${cur.id}: reports_to apunta a ${cur.reportsTo}, que no está en la organización`);
                break;
            }
            if (path.includes(parent.id)) {
                const cycle = [...path.slice(path.indexOf(parent.id)), parent.id];
                const key = [...new Set(cycle)].sort().join(',');
                if (!reportedCycles.has(key)) {
                    reportedCycles.add(key);
                    problems.push(`jerarquía: ciclo en reports_to (${cycle.join(' → ')})`);
                }
                break;
            }
            if (parent.level >= cur.level) problems.push(`${cur.id}: nivel ${cur.level} no puede reportar a ${parent.id} (nivel ${parent.level})`);
            path.push(parent.id);
            cur = parent;
        }
    }
}

/** Carga org/ (sincrónico, para abortar el arranque antes de abrir puertos). Lanza OrgLoadError con todos los problemas. */
export function loadOrg(rootDir: string = DEFAULT_ORG_DIR, opts: LoadOrgOptions = {}): OrgDefinition {
    const root = resolve(rootDir);
    const problems: string[] = [];
    const tools = toolCatalogMap(opts.toolCatalog ?? TOOL_CATALOG);
    const chart = parseChart(root, problems);
    if (!chart) throw new OrgLoadError(problems);

    const roles: RoleDefinition[] = [];
    for (const c of chart.roles) {
        const path = insideRoot(root, c.roleFile);
        if (!path) {
            problems.push(`${c.id}: role_file fuera de org/: ${c.roleFile}`);
            continue;
        }
        const text = readDoc(path);
        if (text === null) {
            problems.push(`${c.id}: falta ${relative(root, path).replace(/\\/g, '/')} (ROLE.md)`);
            continue;
        }
        const role = parseRole(c.id, text, c.roleFile, tools, problems);
        if (!role) continue;
        if (role.level !== c.level) problems.push(`${c.id}: level (${role.level}) no coincide con org_chart.yaml (${c.level})`);
        if (role.reportsTo !== c.reportsTo) problems.push(`${c.id}: reports_to (${role.reportsTo}) no coincide con org_chart.yaml (${c.reportsTo})`);
        if (role.canDelegateTo.join(',') !== c.canDelegateTo.join(',')) {
            problems.push(`${c.id}: can_delegate_to [${role.canDelegateTo.join(', ')}] no coincide con org_chart.yaml [${c.canDelegateTo.join(', ')}]`);
        }
        roles.push(role);
    }

    const skills: Record<string, SkillDefinition> = {};
    for (const role of roles) {
        for (const s of role.skills) {
            if (!SKILL_ID_RE.test(s)) continue;
            if (!(s in skills)) {
                const file = `skills/${s}/SKILL.md`;
                const text = readDoc(join(root, 'skills', s, 'SKILL.md'));
                if (text === null) {
                    problems.push(`${role.id}: skill ${s} no existe (falta ${file})`);
                    continue;
                }
                const skill = parseSkill(s, text, file, problems);
                if (!skill) continue;
                skills[s] = skill;
            }
            const skill = skills[s];
            if (skill && !skill.owners.includes(role.id)) problems.push(`${role.id}: la skill ${s} no declara a ${role.id} en owners`);
        }
    }

    const routineIds = new Map<string, RoleId>();
    for (const role of roles) {
        for (const rt of role.routines) {
            const prev = routineIds.get(rt.id);
            if (prev) problems.push(`${role.id}: rutina ${rt.id} duplicada (ya declarada por ${prev})`);
            else routineIds.set(rt.id, role.id);
        }
    }

    validateHierarchy(roles, problems);
    const budget = parseBudget(chart.data, roles.map((x) => x.budgetSharePct), problems);
    const r = new Reader('org_chart.yaml', problems);
    const limitsMap = r.map(chart.data, 'limits') ?? {};
    const limits = {
        maxHops: r.num(limitsMap, 'max_hops', 1, 10, { integer: true }),
        maxLlmTurns: r.num(limitsMap, 'max_llm_turns', 1, 20, { integer: true })
    };
    const version = r.num(chart.data, 'version', 1, 1000, { integer: true });
    const name = r.str(chart.data, 'name');

    if (problems.length > 0) throw new OrgLoadError(problems);
    return {
        version, name, rootDir: root, budget, limits,
        roleIds: roles.map((x) => x.id),
        roles: Object.fromEntries(roles.map((x) => [x.id, x])) as Record<RoleId, RoleDefinition>,
        skills
    };
}

/** RF-01: sincroniza staff_profiles con los ROLE.md cargados (no pisa el status operativo). */
export async function syncStaffProfiles(org: OrgDefinition, store: StaffStore, now: Date = new Date()): Promise<void> {
    await store.upsertProfiles(org.roleIds.map((id) => {
        const role = org.roles[id];
        return {
            agent_id: role.id,
            display_name: role.displayName,
            org_level: role.level,
            role_title: role.title,
            reports_to: role.reportsTo,
            budget_share_pct: role.budgetSharePct,
            role_hash: role.hash,
            metadata: {
                skills: role.skills,
                allowed_tools: role.allowedTools,
                can_delegate_to: role.canDelegateTo,
                preferred_provider: role.preferredProvider,
                max_llm_turns: role.maxLlmTurns,
                routines: role.routines.map((rt) => rt.id)
            }
        };
    }), now);
}

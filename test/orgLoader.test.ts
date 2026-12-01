// T-02/T-03 (REQ-2026-014 §7.1.1): OrgLoader fail-fast sobre org/ real y variantes inválidas en directorios temporales.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ORG_DIR, OrgLoadError, loadOrg, syncStaffProfiles } from '../src/org/orgLoader';
import { ROLE_IDS } from '../src/org/types';
import { MemoryStaffStore } from '../src/org/staffStore';
import { TOOL_CATALOG } from '../src/org/toolCatalog';

const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

/** Copia org/ real a un directorio temporal para mutarlo. */
function orgCopy(): string {
    const dir = mkdtempSync(join(tmpdir(), 'xroster-org-'));
    tmpDirs.push(dir);
    cpSync(DEFAULT_ORG_DIR, dir, { recursive: true });
    return dir;
}

function edit(dir: string, rel: string, fn: (s: string) => string): void {
    const p = join(dir, rel);
    const before = readFileSync(p, 'utf8');
    const after = fn(before);
    assert.notEqual(after, before, `la mutación de ${rel} no cambió nada`);
    writeFileSync(p, after);
}

function loadFails(dir: string, pattern: RegExp): OrgLoadError {
    let caught: unknown;
    try {
        loadOrg(dir);
    } catch (err) {
        caught = err;
    }
    assert.ok(caught instanceof OrgLoadError, `se esperaba OrgLoadError, se obtuvo ${String(caught)}`);
    assert.match(caught.message, pattern);
    return caught;
}

test('org/ real: 8 funcionarios, jerarquía Jarvis→N2→N3 y presupuesto 56/24/20', () => {
    const org = loadOrg();
    assert.deepEqual([...org.roleIds].sort(), [...ROLE_IDS].sort());
    assert.equal(org.budget.baseTotalPct, 56);
    assert.equal(org.budget.flexiblePct, 24);
    assert.equal(org.budget.operationalCapPct, 80);
    assert.equal(org.budget.emergencyReservePct, 20);
    assert.deepEqual(org.budget.thresholds, { warnPct: 60, alertPct: 75, contentionPct: 80 });
    assert.equal(org.limits.maxHops, 4);
    assert.equal(org.limits.maxLlmTurns, 5);

    const j = org.roles.jarvis;
    assert.equal(j.level, 1);
    assert.equal(j.reportsTo, 'human');
    assert.deepEqual(j.canDelegateTo, ['atlas', 'axelrod', 'shikamaru', 'cerverus']);
    for (const id of ['atlas', 'axelrod', 'shikamaru', 'cerverus'] as const) {
        assert.equal(org.roles[id].level, 2);
        assert.equal(org.roles[id].reportsTo, 'jarvis');
    }
    for (const id of ['sentinel', 'tank', 'skipper'] as const) {
        assert.equal(org.roles[id].level, 3);
        assert.equal(org.roles[id].reportsTo, 'atlas');
    }
    for (const id of ROLE_IDS) {
        const r = org.roles[id];
        assert.equal(r.id, id);
        assert.equal(r.budgetSharePct, 7);
        assert.equal(r.maxRiskAutonomous, 'LOW');
        assert.ok(r.maxLlmTurns >= 1);
        assert.ok(r.skills.length > 0, `${id} sin skills`);
        assert.ok(r.allowedTools.length > 0, `${id} sin herramientas`);
        assert.ok(r.routines.length > 0, `${id} sin rutinas`);
        assert.ok(r.instructionsMarkdown.trim().length > 50, `${id} sin cuerpo`);
        assert.match(r.hash, /^[0-9a-f]{64}$/);
        for (const s of r.skills) assert.ok(org.skills[s], `${id}: skill ${s} sin SKILL.md`);
    }
});

test('org/ real: herramientas por puesto del Manual (RBAC)', () => {
    const org = loadOrg();
    assert.ok(org.roles.cerverus.allowedTools.includes('risk.attach_security_review'));
    assert.ok(org.roles.tank.allowedTools.includes('ssh.xworker_action'));
    assert.ok(!org.roles.sentinel.allowedTools.includes('ssh.xworker_action'));
    assert.ok(org.roles.skipper.allowedTools.includes('deploy.execute'));
    assert.deepEqual(org.roles.jarvis.preferredProvider, 'gemini');
    assert.deepEqual(org.roles.shikamaru.preferredProvider, 'claude');
    const known = new Set(TOOL_CATALOG.map((t) => t.id));
    for (const id of ROLE_IDS) for (const t of org.roles[id].allowedTools) assert.ok(known.has(t), `${id}: ${t} no registrada`);
});

test('org/ real: rutinas tipadas (intervalo, horario diario/semanal, bajo demanda)', () => {
    const org = loadOrg();
    const byId = new Map(ROLE_IDS.flatMap((id) => org.roles[id].routines).map((r) => [r.id, r]));
    assert.equal(byId.get('pending-approvals-check')?.trigger, 'interval');
    assert.equal(byId.get('pending-approvals-check')?.everyMs, 15 * 60_000);
    assert.deepEqual(byId.get('daily-executive-digest')?.at, ['08:30']);
    assert.deepEqual(byId.get('sla-and-backlog-audit')?.at, ['08:00', '18:00']);
    assert.deepEqual(byId.get('weekly-security-posture')?.days, ['mon']);
    assert.equal(byId.get('headroom-architecture-review')?.trigger, 'on_demand');
    assert.equal(byId.get('qos-polling-loop')?.everyMs, 60_000);
    assert.equal(byId.get('auth-and-l2-sentinel')?.agentId, 'cerverus');
});

test('org/ real: skills con dueño coherente con el ROLE.md', () => {
    const org = loadOrg();
    assert.equal(org.skills['security-audit']?.owners.includes('cerverus'), true);
    assert.equal(org.skills['controlled-deploy']?.maxRisk, 'HIGH');
    assert.equal(Object.keys(org.skills).length, 23);
});

test('fail-fast: falta un ROLE.md', () => {
    const dir = orgCopy();
    unlinkSync(join(dir, 'roles', 'skipper', 'ROLE.md'));
    loadFails(dir, /skipper.*ROLE\.md/);
});

test('fail-fast: falta org_chart.yaml', () => {
    const dir = orgCopy();
    unlinkSync(join(dir, 'org_chart.yaml'));
    loadFails(dir, /org_chart\.yaml/);
});

test('fail-fast: skill inexistente', () => {
    const dir = orgCopy();
    edit(dir, 'roles/tank/ROLE.md', (s) => s.replace('headend-diagnostics', 'skill-fantasma'));
    loadFails(dir, /skill-fantasma/);
});

test('fail-fast: suma de presupuestos base = 81% (> 80%)', () => {
    const dir = orgCopy();
    edit(dir, 'roles/atlas/ROLE.md', (s) => s.replace('budget_share_pct: 7', 'budget_share_pct: 32'));
    loadFails(dir, /81.*80|80.*81/);
});

test('fail-fast: ciclo en reports_to', () => {
    const dir = orgCopy();
    edit(dir, 'org_chart.yaml', (s) => s.replace(/(- id: jarvis\n(?:.*\n)*?\s+reports_to:) human/, '$1 tank'));
    edit(dir, 'roles/jarvis/ROLE.md', (s) => s.replace('reports_to: human', 'reports_to: tank'));
    loadFails(dir, /ciclo/);
});

test('fail-fast: herramienta no registrada en ToolRegistry', () => {
    const dir = orgCopy();
    edit(dir, 'roles/sentinel/ROLE.md', (s) => s.replace('  - wo.comment', '  - wo.comment\n  - tool.inventada'));
    loadFails(dir, /tool\.inventada/);
});

test('fail-fast: herramienta PROHIBITED (L2) en allowed_tools', () => {
    const dir = orgCopy();
    edit(dir, 'roles/tank/ROLE.md', (s) => s.replace('  - wo.list', '  - wo.list\n  - shell.exec_arbitrary'));
    loadFails(dir, /shell\.exec_arbitrary.*PROHIBITED/);
});

test('fail-fast: max_risk_autonomous distinto de LOW', () => {
    const dir = orgCopy();
    edit(dir, 'roles/skipper/ROLE.md', (s) => s.replace('max_risk_autonomous: LOW', 'max_risk_autonomous: HIGH'));
    loadFails(dir, /skipper.*max_risk_autonomous/);
});

test('fail-fast: id del frontmatter no coincide con el directorio', () => {
    const dir = orgCopy();
    edit(dir, 'roles/atlas/ROLE.md', (s) => s.replace('id: atlas', 'id: tank'));
    loadFails(dir, /atlas/);
});

test('fail-fast: jerarquía de ROLE.md inconsistente con org_chart.yaml', () => {
    const dir = orgCopy();
    edit(dir, 'roles/tank/ROLE.md', (s) => s.replace('reports_to: atlas', 'reports_to: jarvis'));
    loadFails(dir, /tank.*reports_to/);
});

test('fail-fast: skill cuyo SKILL.md no declara al funcionario como dueño', () => {
    const dir = orgCopy();
    edit(dir, 'roles/sentinel/ROLE.md', (s) => s.replace('skills: [qos-triage, flapping-correlation]', 'skills: [qos-triage, flapping-correlation, controlled-deploy]'));
    loadFails(dir, /controlled-deploy.*sentinel|sentinel.*controlled-deploy/);
});

test('fail-fast: horario de rutina inválido', () => {
    const dir = orgCopy();
    edit(dir, 'roles/tank/ROLE.md', (s) => s.replace('every: 10m', 'every: 10 minutos'));
    loadFails(dir, /work-order-pickup/);
});

test('fail-fast: YAML mal formado reporta archivo y línea', () => {
    const dir = orgCopy();
    edit(dir, 'roles/axelrod/ROLE.md', (s) => s.replace('level: 2', 'level: 2\nlevel: 3'));
    loadFails(dir, /axelrod.*línea \d+/);
});

test('fail-fast: lista todos los problemas, no solo el primero', () => {
    const dir = orgCopy();
    unlinkSync(join(dir, 'roles', 'skipper', 'ROLE.md'));
    edit(dir, 'roles/tank/ROLE.md', (s) => s.replace('headend-diagnostics', 'skill-fantasma'));
    const err = loadFails(dir, /skipper/);
    assert.ok(err.problems.length >= 2);
    assert.ok(err.problems.some((p) => p.includes('skill-fantasma')));
});

test('hash de ROLE.md: determinista e independiente de CRLF; cambia con el contenido', () => {
    const a = loadOrg().roles.tank.hash;
    const dir = orgCopy();
    edit(dir, 'roles/tank/ROLE.md', (s) => s.replace(/\r?\n/g, '\r\n'));
    assert.equal(loadOrg(dir).roles.tank.hash, a);
    edit(dir, 'roles/tank/ROLE.md', (s) => s + '\nNota adicional.\r\n');
    assert.notEqual(loadOrg(dir).roles.tank.hash, a);
});

test('syncStaffProfiles: upsert de los 8 perfiles con role_hash; preserva el status operativo', async () => {
    const org = loadOrg();
    const store = new MemoryStaffStore();
    await syncStaffProfiles(org, store);
    let rows = await store.list();
    assert.equal(rows.length, 8);
    const tank = rows.find((r) => r.agent_id === 'tank')!;
    assert.equal(tank.org_level, 3);
    assert.equal(tank.reports_to, 'atlas');
    assert.equal(tank.budget_share_pct, 7);
    assert.equal(tank.status, 'active');
    assert.equal(tank.role_hash, org.roles.tank.hash);
    assert.deepEqual(tank.metadata['skills'], org.roles.tank.skills);

    await store.setStatus('tank', 'paused');
    await syncStaffProfiles(org, store);
    rows = await store.list();
    assert.equal(rows.length, 8);
    assert.equal(rows.find((r) => r.agent_id === 'tank')!.status, 'paused');
});

// T-01 (REQ-2026-020 RF-01 · §7.1.1): catálogo declarativo de releases — carga, validación fail-fast y overrides de entorno.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReleaseCatalogError, loadReleaseCatalog, parseReleaseCatalog } from '../src/org/releaseCatalog';

const FORBIDDEN = ['as', 'tra'].join('');
const ORG = join(__dirname, '..', 'org');
const SOURCE = readFileSync(join(ORG, 'release_catalog.yaml'), 'utf8');
const CORE_ORDER = ['backup_xserversql', 'xserversql', 'xbackend', 'xclientsql', 'xmanager', 'cpanel-admin', 'cpanel-client', 'proxmox-iptables'];
const SATELLITE = `
  - id: satelite-demo
    name: "Satélite demo"
    kind: satellite
    order: 90
    playbook: "deploy/satelite.yml"
    template_id: 40
    requires_db_backup: false
    supports_tenant_limit: false
    modes: [production]
`;

const problems = (src: string, env: Record<string, string> = {}): string => {
    try {
        parseReleaseCatalog(src, env);
    } catch (err) {
        assert.ok(err instanceof ReleaseCatalogError, String(err));
        return err.problems.join(' | ');
    }
    return assert.fail('se esperaba ReleaseCatalogError');
};
const mutate = (from: string | RegExp, to: string): string => {
    const out = SOURCE.replace(from, to);
    assert.notEqual(out, SOURCE, `mutación sin efecto: ${String(from)}`);
    return out;
};

test('catálogo del repo: 8 proyectos core en orden, templates conocidos y pendientes en null', () => {
    const c = loadReleaseCatalog(ORG, {});
    assert.deepEqual([c.version, c.projectId], [1, 1]);
    assert.deepEqual(c.projects.map((p) => p.id), CORE_ORDER);
    const by = Object.fromEntries(c.projects.map((p) => [p.id, p]));
    assert.deepEqual([by['xserversql']?.templateId, by['xclientsql']?.templateId, by['xclientsql']?.productionTemplateId], [14, 9, 11]);
    assert.deepEqual([by['xmanager']?.templateId, by['xmanager']?.productionTemplateId, by['proxmox-iptables']?.templateId], [13, 10, 12]);
    for (const id of ['backup_xserversql', 'xbackend', 'cpanel-admin', 'cpanel-client']) assert.equal(by[id]?.templateId, null, id);
    assert.equal(by['xbackend']?.smokeTestUrl, 'http://100.64.0.42:4880/debug/info');
    assert.deepEqual(c.templateIds, [9, 10, 11, 12, 13, 14]);
    assert.doesNotMatch(SOURCE, new RegExp(FORBIDDEN, 'i'));
});

test('override por entorno: SEMAPHORE_TEMPLATE_* fija o reemplaza el template; vacío no altera nada', () => {
    const c = loadReleaseCatalog(ORG, { SEMAPHORE_TEMPLATE_XBACKEND: ' 17 ', SEMAPHORE_TEMPLATE_XCLIENTSQL_LIMITED: '15', SEMAPHORE_TEMPLATE_XMANAGER_ALL: '31', SEMAPHORE_TEMPLATE_CPANEL_ADMIN: '' });
    const by = Object.fromEntries(c.projects.map((p) => [p.id, p]));
    assert.deepEqual([by['xbackend']?.templateId, by['xclientsql']?.templateId, by['xmanager']?.productionTemplateId, by['cpanel-admin']?.templateId], [17, 15, 31, null]);
    assert.ok(c.templateIds.includes(17));
});

test('override inválido, desconocido, repetido o de otro playbook aprobado → fail-fast', () => {
    for (const v of ['0', '-1', '1.5', 'abc', '016', '1e3', '9999999']) assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_XBACKEND: v }), /SEMAPHORE_TEMPLATE_XBACKEND/, v);
    assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_XBACKENDD: '17' }), /SEMAPHORE_TEMPLATE_XBACKENDD/);
    assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_XBACKEND: '17', SEMAPHORE_TEMPLATE_CPANEL_ADMIN: '17' }), /template_id 17 repetido/);
    assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_XBACKEND: '15' }), /inventario aprobado/);
});

test('satélite: basta agregarlo al YAML; su override se deriva del id', () => {
    const c = parseReleaseCatalog(SOURCE + SATELLITE, {});
    assert.deepEqual(c.projects.at(-1), {
        id: 'satelite-demo', name: 'Satélite demo', kind: 'satellite', order: 90, playbook: 'deploy/satelite.yml', templateId: 40, productionTemplateId: null, hasProductionTemplate: false,
        templateEnv: 'SEMAPHORE_TEMPLATE_SATELITE_DEMO', productionTemplateEnv: null, requiresDbBackup: false, supportsTenantLimit: false, smokeTestUrl: null, modes: ['production']
    });
    assert.equal(parseReleaseCatalog(SOURCE + SATELLITE, { SEMAPHORE_TEMPLATE_SATELITE_DEMO: '41' }).projects.at(-1)?.templateId, 41);
    assert.match(problems(SOURCE + SATELLITE.replace('order: 90', 'order: 89')), /satellite.*90/);
});

test('§7.1.1 entradas inválidas → fail-fast con el motivo', () => {
    const cases: [string | RegExp, string, RegExp][] = [
        ['id: xbackend', 'id: xserversql', /id duplicado/],
        ['id: xbackend', 'id: "X Backend"', /id inválido/],
        ['modes: [production]', 'modes: [production, staging]', /mode inválido.*staging/],
        ['modes: [production]', 'modes: [test]', /mode inválido.*test/],
        ['modes: [production]', 'modes: []', /modes/],
        ['modes: [production]', 'modes: [production, production]', /repetido/],
        ['template_id: 14', 'template_id: 0', /template_id/],
        ['template_id: 14', 'template_id: -3', /template_id/],
        ['template_id: 14', 'template_id: "14"', /template_id/],
        ['template_id: 14', 'template_id: 1.5', /template_id/],
        ['template_id: 14', 'template_id: 13', /template_id 13 repetido|inventario aprobado/],
        ['kind: core', 'kind: plugin', /kind/],
        ['order: 20', 'order: "20"', /order/],
        ['order: 80', 'order: 95', /core.*90/],
        ['project_id: 1', 'project_id: 2', /project_id/],
        ['version: 1', 'version: 2', /version/],
        ['playbook: "deploy/deploy_xbackend.yml"', 'playbook: "../x.yml"', /playbook/],
        ['supports_tenant_limit: false', 'supports_tenant_limit: "no"', /supports_tenant_limit/],
        ['modes: [production]', 'modes: [long_test, production]', /mode inválido.*long_test/],
        ['smoke_test_url: "http://100.64.0.42:4880/debug/info"', 'smoke_test_url: "ftp://x"', /smoke_test_url/],
        ['template_env: "SEMAPHORE_TEMPLATE_XBACKEND"', 'template_env: "PATH"', /template_env/],
        ['template_env: "SEMAPHORE_TEMPLATE_XBACKEND"', 'template_env: "SEMAPHORE_TEMPLATE_XSERVERSQL"', /SEMAPHORE_TEMPLATE_XSERVERSQL repetid/],
        ['    playbook: "deploy/deploy_xbackend.yml"', '    playbok: "deploy/deploy_xbackend.yml"', /playbok/]
    ];
    for (const [from, to, re] of cases) assert.match(problems(mutate(from, to)), re, to);
    for (const src of ['', '- a', 'version: 1', 'version: 1\nproject_id: 1\nprojects: []', '\tversion: 1']) assert.notEqual(problems(src), '');
});

test('backup preventivo: debe existir, preceder a quienes lo exigen y no puede desactivarse en xserversql/xbackend', () => {
    assert.match(problems(mutate('id: backup_xserversql', 'id: otro_backup')), /backup_xserversql/);
    assert.match(problems(mutate('order: 10', 'order: 35')), /backup_xserversql.*antes/);
    assert.match(problems(SOURCE.replace(/(id: xbackend[\s\S]*?requires_db_backup: )true/, '$1false')), /xbackend.*requires_db_backup/);
    assert.match(problems(SOURCE.replace(/(id: backup_xserversql[\s\S]*?requires_db_backup: )false/, '$1true')), /backup_xserversql/);
});

test('archivo inexistente o ilegible → ReleaseCatalogError', () => {
    assert.throws(() => loadReleaseCatalog(join(ORG, 'inexistente'), {}), ReleaseCatalogError);
});

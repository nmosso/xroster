// T-01 (REQ-2026-020 RF-01 · §7.1.1): catálogo declarativo de releases — carga, validación fail-fast y overrides de entorno.
// Alcance de Skipper: solo stack xManager (xclientsql, xmanager, cpanel-client); backup/smoke se prueban con satélites de prueba.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEGACY_TEMPLATE_ENVS, ReleaseCatalogError, loadReleaseCatalog, parseReleaseCatalog } from '../src/org/releaseCatalog';
import { BACKUP_SATELLITES, STACK_ORDER } from './helpers';

const FORBIDDEN = ['as', 'tra'].join('');
const ORG = join(__dirname, '..', 'org');
const SOURCE = readFileSync(join(ORG, 'release_catalog.yaml'), 'utf8');
const WITH_BACKUP = SOURCE + BACKUP_SATELLITES;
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
const mutate = (from: string | RegExp, to: string, src = SOURCE): string => {
    const out = src.replace(from, to);
    assert.notEqual(out, src, `mutación sin efecto: ${String(from)}`);
    return out;
};

test('catálogo del repo: solo el stack xManager en orden, templates conocidos y cpanel-client pendiente en null', () => {
    const c = loadReleaseCatalog(ORG, {});
    assert.deepEqual([c.version, c.projectId], [1, 1]);
    assert.deepEqual(c.projects.map((p) => p.id), STACK_ORDER);
    const by = Object.fromEntries(c.projects.map((p) => [p.id, p]));
    assert.deepEqual([by['xclientsql']?.templateId, by['xclientsql']?.productionTemplateId], [9, 11]);
    assert.deepEqual([by['xmanager']?.templateId, by['xmanager']?.productionTemplateId], [13, 10]);
    assert.deepEqual([by['cpanel-client']?.templateId, by['cpanel-client']?.templateEnv], [null, 'SEMAPHORE_TEMPLATE_CPANEL_CLIENT']);
    assert.ok(c.projects.every((p) => p.kind === 'core' && !p.requiresDbBackup && p.smokeTestUrl === null && p.modes.join() === 'production'));
    assert.deepEqual([c.templateIds, c.ignoredEnv], [[9, 10, 11, 13], []]);
    assert.doesNotMatch(SOURCE, /^\s*- id: (backup_xserversql|xserversql|xbackend|cpanel-admin|proxmox-iptables)\b/m);
    assert.doesNotMatch(SOURCE, new RegExp(FORBIDDEN, 'i'));
});

test('override por entorno: SEMAPHORE_TEMPLATE_* fija o reemplaza el template; vacío no altera nada', () => {
    const c = loadReleaseCatalog(ORG, {
        SEMAPHORE_TEMPLATE_CPANEL_CLIENT: ' 19 ', SEMAPHORE_TEMPLATE_XCLIENTSQL_LIMITED: '15', SEMAPHORE_TEMPLATE_XMANAGER_ALL: '31', SEMAPHORE_TEMPLATE_XMANAGER_LIMITED: ''
    });
    const by = Object.fromEntries(c.projects.map((p) => [p.id, p]));
    assert.deepEqual([by['cpanel-client']?.templateId, by['xclientsql']?.templateId, by['xmanager']?.productionTemplateId, by['xmanager']?.templateId], [19, 15, 31, 13]);
    assert.deepEqual(c.templateIds, [11, 13, 15, 19, 31]);
});

test('override inválido, desconocido, repetido, de otro playbook aprobado o de un template retirado → fail-fast', () => {
    for (const v of ['0', '-1', '1.5', 'abc', '016', '1e3', '9999999']) assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: v }), /SEMAPHORE_TEMPLATE_CPANEL_CLIENT/, v);
    assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_CPANEL_CLIENTT: '17' }), /SEMAPHORE_TEMPLATE_CPANEL_CLIENTT/);
    assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '31', SEMAPHORE_TEMPLATE_XMANAGER_ALL: '31' }), /template_id 31 repetido/);
    assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '15' }), /inventario aprobado/);
    for (const v of ['12', '14']) assert.match(problems(SOURCE, { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: v }), new RegExp(`template ${v} .*fuera del alcance de Skipper`), v);
});

test('variables legadas de sistemas fuera de Skipper (.env viejo): se ignoran y se reportan, no abortan el arranque', () => {
    const legacy = Object.fromEntries(LEGACY_TEMPLATE_ENVS.map((k, i) => [k, String(16 + i)]));
    assert.deepEqual(LEGACY_TEMPLATE_ENVS, [
        'SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL', 'SEMAPHORE_TEMPLATE_XSERVERSQL', 'SEMAPHORE_TEMPLATE_XBACKEND', 'SEMAPHORE_TEMPLATE_CPANEL_ADMIN', 'SEMAPHORE_TEMPLATE_PROXMOX_IPTABLES'
    ]);
    const c = loadReleaseCatalog(ORG, { ...legacy, SEMAPHORE_TEMPLATE_XSERVERSQL: 'basura', SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19' });
    assert.deepEqual(c.ignoredEnv, [...LEGACY_TEMPLATE_ENVS].sort());
    assert.deepEqual(c.templateIds, [9, 10, 11, 13, 19], 'un override legado nunca habilita templates');
    assert.deepEqual(loadReleaseCatalog(ORG, { SEMAPHORE_TEMPLATE_XBACKEND: '', SEMAPHORE_TEMPLATE_CPANEL_ADMIN: '  ' }).ignoredEnv, [], 'vacías: ni se reportan');
    // Si un proyecto legado vuelve al catálogo (p. ej. como satélite), su variable vuelve a aplicarse con validación completa.
    const back = parseReleaseCatalog(WITH_BACKUP, { SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL: '16', SEMAPHORE_TEMPLATE_XBACKEND: '17' });
    assert.deepEqual([back.projects.find((p) => p.id === 'backup_xserversql')?.templateId, back.ignoredEnv], [16, ['SEMAPHORE_TEMPLATE_XBACKEND']]);
    assert.match(problems(WITH_BACKUP, { SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL: 'abc' }), /SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL/);
});

test('satélite: basta agregarlo al YAML; su override se deriva del id', () => {
    const c = parseReleaseCatalog(SOURCE + SATELLITE, {});
    assert.deepEqual(c.projects.at(-1), {
        id: 'satelite-demo', name: 'Satélite demo', kind: 'satellite', order: 90, playbook: 'deploy/satelite.yml', templateId: 40, productionTemplateId: null, hasProductionTemplate: false,
        templateEnv: 'SEMAPHORE_TEMPLATE_SATELITE_DEMO', productionTemplateEnv: null, requiresDbBackup: false, supportsTenantLimit: false, smokeTestUrl: null, modes: ['production']
    });
    assert.equal(parseReleaseCatalog(SOURCE + SATELLITE, { SEMAPHORE_TEMPLATE_SATELITE_DEMO: '41' }).projects.at(-1)?.templateId, 41);
    assert.match(problems(SOURCE + SATELLITE.replace('order: 90', 'order: 89')), /satellite.*90/);
    assert.match(problems(SOURCE + SATELLITE.replace('template_id: 40', 'template_id: 14')), /template 14 .*fuera del alcance/);
});

test('§7.1.1 entradas inválidas → fail-fast con el motivo', () => {
    const cases: [string | RegExp, string, RegExp][] = [
        ['id: xmanager', 'id: xclientsql', /id duplicado/],
        ['id: cpanel-client', 'id: "CPanel Client"', /id inválido/],
        ['modes: [production]', 'modes: [production, staging]', /mode inválido.*staging/],
        ['modes: [production]', 'modes: [test]', /mode inválido.*test/],
        ['modes: [production]', 'modes: []', /modes/],
        ['modes: [production]', 'modes: [production, production]', /repetido/],
        ['modes: [production]', 'modes: [long_test, production]', /mode inválido.*long_test/],
        ['template_id: 9', 'template_id: 0', /template_id/],
        ['template_id: 9', 'template_id: -3', /template_id/],
        ['template_id: 9', 'template_id: "9"', /template_id/],
        ['template_id: 9', 'template_id: 1.5', /template_id/],
        ['template_id: 9', 'template_id: 13', /template_id 13 repetido|inventario aprobado/],
        ['template_id: 9', 'template_id: 12', /fuera del alcance de Skipper/],
        ['template_id: 9', 'template_id: 14', /fuera del alcance de Skipper/],
        ['kind: core', 'kind: plugin', /kind/],
        ['order: 40', 'order: "40"', /order/],
        ['order: 70', 'order: 95', /core.*90/],
        ['project_id: 1', 'project_id: 2', /project_id/],
        ['version: 1', 'version: 2', /version/],
        ['playbook: "deploy/deploy_cpanel_client.yml"', 'playbook: "../x.yml"', /playbook/],
        ['supports_tenant_limit: false', 'supports_tenant_limit: "no"', /supports_tenant_limit/],
        ['requires_db_backup: false', 'requires_db_backup: 0', /requires_db_backup/],
        ['template_env: "SEMAPHORE_TEMPLATE_CPANEL_CLIENT"', 'template_env: "SEMAPHORE_TEMPLATE_CPANEL_CLIENT"\n    smoke_test_url: "ftp://x"', /smoke_test_url/],
        ['template_env: "SEMAPHORE_TEMPLATE_CPANEL_CLIENT"', 'template_env: "SEMAPHORE_TEMPLATE_CPANEL_CLIENT"\n    smoke_test_url: "http://u:p@h/x"', /smoke_test_url/],
        ['template_env: "SEMAPHORE_TEMPLATE_CPANEL_CLIENT"', 'template_env: "PATH"', /template_env/],
        ['template_env: "SEMAPHORE_TEMPLATE_CPANEL_CLIENT"', 'template_env: "SEMAPHORE_TEMPLATE_XMANAGER_ALL"', /SEMAPHORE_TEMPLATE_XMANAGER_ALL repetid/],
        ['    playbook: "deploy/deploy_cpanel_client.yml"', '    playbok: "deploy/deploy_cpanel_client.yml"', /playbok/]
    ];
    for (const [from, to, re] of cases) assert.match(problems(mutate(from, to)), re, to);
    for (const src of ['', '- a', 'version: 1', 'version: 1\nproject_id: 1\nprojects: []', '\tversion: 1']) assert.notEqual(problems(src), '');
});

test('backup preventivo (lógica genérica para satélites): debe existir, preceder a quienes lo exigen y no puede desactivarse', () => {
    const c = parseReleaseCatalog(WITH_BACKUP, {});
    assert.deepEqual(c.projects.map((p) => p.id), [...STACK_ORDER, 'backup_xserversql', 'sat-db']);
    assert.equal(c.projects.at(-1)?.smokeTestUrl, 'http://100.64.0.42:4880/debug/info');
    assert.match(problems(mutate('id: backup_xserversql', 'id: otro_backup', WITH_BACKUP)), /falta el proyecto backup_xserversql.*sat-db/);
    assert.match(problems(mutate('order: 90', 'order: 96', WITH_BACKUP)), /backup_xserversql debe ejecutarse antes que sat-db/);
    assert.match(problems(WITH_BACKUP.replace(/(id: backup_xserversql[\s\S]*?requires_db_backup: )false/, '$1true')), /backup_xserversql: no puede exigir su propio backup/);
    // xserversql/xbackend quedan fuera del catálogo, pero si vuelven (p. ej. como satélites) su backup sigue siendo obligatorio.
    const xbackend = SATELLITE.replace('satelite-demo', 'xbackend').replace('order: 90', 'order: 97');
    assert.match(problems(WITH_BACKUP + xbackend), /xbackend: requires_db_backup debe ser true/);
});

test('archivo inexistente o ilegible → ReleaseCatalogError', () => {
    assert.throws(() => loadReleaseCatalog(join(ORG, 'inexistente'), {}), ReleaseCatalogError);
});

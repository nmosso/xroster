// T-01 (REQ-2026-020 RF-02 · modo solo producción): planificador — orden determinista, backup obligatorio y rechazo de test/long_test.
// Catálogo del repo = stack xManager (xclientsql → xmanager → cpanel-client); el backup preventivo se ejercita con satélites de prueba.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReleaseCatalog } from '../src/org/releaseCatalog';
import { ReleasePlanError, buildReleasePlan, type ReleasePlanInput } from '../src/org/releasePlanner';
import { BACKUP_SATELLITES, STACK_ORDER } from './helpers';

const SOURCE = readFileSync(join(__dirname, '..', 'org', 'release_catalog.yaml'), 'utf8');
const ENV = { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19', SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL: '16', SEMAPHORE_TEMPLATE_SAT_DB: '17' };
const satellite = (id: string, order: number, template: number, extra = 'requires_db_backup: false') => `
  - id: ${id}
    name: "${id}"
    kind: satellite
    order: ${order}
    playbook: "deploy/${id}.yml"
    template_id: ${template}
    ${extra}
    supports_tenant_limit: true
    modes: [production]
`;
const STACK = parseReleaseCatalog(SOURCE, { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19' });
const CATALOG = parseReleaseCatalog(SOURCE + BACKUP_SATELLITES, ENV);
const BARE = parseReleaseCatalog(SOURCE + BACKUP_SATELLITES, {});

const plan = (input: ReleasePlanInput, catalog = CATALOG) => buildReleasePlan(catalog, input);
const ids = (input: ReleasePlanInput, catalog = CATALOG) => plan(input, catalog).steps.map((s) => s.project_id);
const rejects = (input: ReleasePlanInput, code: string, catalog = CATALOG) =>
    assert.throws(() => plan(input, catalog), (err: unknown) => err instanceof ReleasePlanError && err.code === code, `${code} ← ${JSON.stringify(input)}`);

test('stack xManager: xclientsql → xmanager → cpanel-client, sin backup inyectado', () => {
    for (const catalog of [STACK, CATALOG]) {
        const p = plan({ mode: 'production', targets: ['cpanel-client', 'xmanager', 'xclientsql'] }, catalog);
        assert.deepEqual([p.steps.map((s) => s.project_id), p.auto_injected, p.ready], [STACK_ORDER, [], true]);
    }
    assert.deepEqual(ids({ mode: 'production', targets: ['cpanel-client'] }, STACK), ['cpanel-client']);
});

test('§7.1.2 backup_xserversql se antepone siempre a quien lo exige (satélite), una sola vez', () => {
    assert.deepEqual(ids({ mode: 'production', targets: ['sat-db'] }), ['backup_xserversql', 'sat-db']);
    assert.deepEqual(ids({ mode: 'production', targets: ['sat-db', 'backup_xserversql'] }), ['backup_xserversql', 'sat-db']);
    assert.deepEqual(ids({ mode: 'production', targets: ['sat-db', 'xmanager'] }), ['xmanager', 'backup_xserversql', 'sat-db']);
    const p = plan({ mode: 'production', targets: ['sat-db'] });
    assert.deepEqual([p.targets, p.auto_injected, p.steps.map((s) => s.auto_injected)], [['sat-db'], ['backup_xserversql'], [true, false]]);
});

test('contrato §5.2: pasos numerados con template y limit null en production; smoke_test_url del satélite', () => {
    const p = plan({ mode: 'production', targets: ['cpanel-client', 'sat-db', 'xmanager', 'xclientsql'], tenants: [] });
    assert.deepEqual(p.steps.map((s) => [s.order, s.project_id, s.template_id, s.limit]), [
        [1, 'xclientsql', 11, null], [2, 'xmanager', 10, null], [3, 'cpanel-client', 19, null], [4, 'backup_xserversql', 16, null], [5, 'sat-db', 17, null]
    ]);
    assert.deepEqual([p.ready, p.missing_templates], [true, []]);
    assert.deepEqual(p.steps.map((s) => s.smoke_test_url), [null, null, null, null, 'http://100.64.0.42:4880/debug/info']);
});

test('orden topológico determinista, independiente del orden pedido; satélites al final', () => {
    const catalog = parseReleaseCatalog(SOURCE + satellite('sat-b', 95, 42) + satellite('sat-a', 95, 41), { SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19' });
    const all = ['sat-b', 'cpanel-client', 'xmanager', 'sat-a', 'xclientsql'];
    const want = [...STACK_ORDER, 'sat-a', 'sat-b'];
    assert.deepEqual(ids({ mode: 'production', targets: all }, catalog), want);
    assert.deepEqual(ids({ mode: 'production', targets: [...all].reverse() }, catalog), want);
});

test('production: flota completa con su template propio y sin --limit; tenants parciales prohibidos', () => {
    const p = plan({ mode: 'production', targets: ['xmanager', 'xclientsql', 'cpanel-client'] });
    assert.deepEqual(p.steps.map((s) => [s.template_id, s.limit]), [[11, null], [10, null], [19, null]]);
    rejects({ mode: 'production', targets: ['xmanager'], tenants: ['109'] }, 'production_forbids_tenants');
});

test('sanitización de tenants: solo ^(?:server)?\\d{1,4}$', () => {
    for (const t of ['109; rm -rf /', '109,93', '@hosts', '-e x=1', 'all', '*', 'server', 'Server109', '12345', ' 109', '109\n', '', 109, null, {}, ['109']]) {
        rejects({ mode: 'production', targets: ['xmanager'], tenants: [t] }, 'invalid_tenants');
    }
    for (const t of ['109', {}, 5]) rejects({ mode: 'production', targets: ['xmanager'], tenants: t }, 'invalid_tenants');
});

test('solo production admitido: test, long_test y modos/targets inválidos son rechazados', () => {
    for (const mode of ['test', 'long_test', 'staging', '', undefined, 1, 'toString']) rejects({ mode, targets: ['xmanager'] }, 'invalid_mode');
    for (const targets of [undefined, [], 'xmanager', [1], ['xmanager', 'xmanager'], new Array(60).fill('xmanager')]) rejects({ mode: 'production', targets }, 'invalid_targets');
    for (const t of ['nope', '__proto__', 'XMANAGER']) rejects({ mode: 'production', targets: [t] }, 'unknown_target');
});

test('sistemas fuera del alcance de Skipper (se despliegan por IA o manualmente) → unknown_target en el catálogo del repo', () => {
    for (const t of ['xbackend', 'xserversql', 'backup_xserversql', 'cpanel-admin', 'proxmox-iptables']) rejects({ mode: 'production', targets: [t] }, 'unknown_target', STACK);
    rejects({ mode: 'production', targets: ['xmanager', 'xbackend'] }, 'unknown_target', STACK);
});

test('git_ref: git_branch o git_ref coherentes y sin inyección', () => {
    assert.equal(plan({ mode: 'production', targets: ['xmanager'], git_branch: 'devel' }).git_branch, 'devel');
    assert.equal(plan({ mode: 'production', targets: ['xmanager'], git_ref: 'feature/x-1.2' }).git_branch, 'feature/x-1.2');
    assert.equal(plan({ mode: 'production', targets: ['xmanager'], git_branch: '', git_ref: null }).git_branch, null);
    for (const v of ['--upload-pack=x', 'a b', 'a;b', 5, 'x'.repeat(300)]) rejects({ mode: 'production', targets: ['xmanager'], git_branch: v }, 'invalid_git_branch');
    rejects({ mode: 'production', targets: ['xmanager'], git_branch: 'a', git_ref: 'b' }, 'invalid_git_branch');
    rejects({ mode: 'production', targets: ['xmanager'], previous_ref: 'a;b' }, 'invalid_previous_ref');
});

test('§7.1.4 templates sin dar de alta: se listan (también el backup inyectado) y el plan no está listo', () => {
    const p = plan({ mode: 'production', targets: ['sat-db', 'cpanel-client', 'xmanager'] }, BARE);
    assert.equal(p.ready, false);
    assert.deepEqual(p.missing_templates, [
        { project_id: 'cpanel-client', template_env: 'SEMAPHORE_TEMPLATE_CPANEL_CLIENT' },
        { project_id: 'backup_xserversql', template_env: 'SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL' },
        { project_id: 'sat-db', template_env: 'SEMAPHORE_TEMPLATE_SAT_DB' }
    ]);
    assert.deepEqual(p.steps.map((s) => s.template_id), [10, null, null, null]);
});

test('production sin production_template_id declarado como null → faltante, nunca cae al template limitado', () => {
    const catalog = parseReleaseCatalog(SOURCE.replace('production_template_id: 10', 'production_template_id: null'), {});
    const p = plan({ mode: 'production', targets: ['xmanager'] }, catalog);
    assert.deepEqual(p.missing_templates, [{ project_id: 'xmanager', template_env: 'SEMAPHORE_TEMPLATE_XMANAGER_ALL' }]);
});

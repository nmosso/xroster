// T-01 (REQ-2026-020 RF-02 · §7.1.2-4): planificador — orden determinista, backup obligatorio y contratos por modo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReleaseCatalog } from '../src/org/releaseCatalog';
import { ReleasePlanError, buildReleasePlan, type ReleasePlanInput } from '../src/org/releasePlanner';

const SOURCE = readFileSync(join(__dirname, '..', 'org', 'release_catalog.yaml'), 'utf8');
const ENV = { SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL: '16', SEMAPHORE_TEMPLATE_XBACKEND: '17', SEMAPHORE_TEMPLATE_CPANEL_ADMIN: '18', SEMAPHORE_TEMPLATE_CPANEL_CLIENT: '19' };
const satellite = (id: string, order: number, template: number, extra = 'requires_db_backup: false') => `
  - id: ${id}
    name: "${id}"
    kind: satellite
    order: ${order}
    playbook: "deploy/${id}.yml"
    template_id: ${template}
    ${extra}
    supports_tenant_limit: true
    modes: [test, long_test, production]
`;
const CATALOG = parseReleaseCatalog(SOURCE, ENV);
const BARE = parseReleaseCatalog(SOURCE, {});

const plan = (input: ReleasePlanInput, catalog = CATALOG) => buildReleasePlan(catalog, input);
const ids = (input: ReleasePlanInput, catalog = CATALOG) => plan(input, catalog).steps.map((s) => s.project_id);
const rejects = (input: ReleasePlanInput, code: string, catalog = CATALOG) =>
    assert.throws(() => plan(input, catalog), (err: unknown) => err instanceof ReleasePlanError && err.code === code, `${code} ← ${JSON.stringify(input)}`);

test('§7.1.2 backup_xserversql se antepone siempre a xbackend y xserversql, una sola vez', () => {
    assert.deepEqual(ids({ mode: 'test', targets: ['xbackend'] }), ['backup_xserversql', 'xbackend']);
    assert.deepEqual(ids({ mode: 'production', targets: ['xserversql'] }), ['backup_xserversql', 'xserversql']);
    assert.deepEqual(ids({ mode: 'test', targets: ['xbackend', 'backup_xserversql', 'xserversql'] }), ['backup_xserversql', 'xserversql', 'xbackend']);
    assert.deepEqual(ids({ mode: 'test', targets: ['cpanel-admin'] }), ['cpanel-admin']);
    const p = plan({ mode: 'test', targets: ['xbackend'] });
    assert.deepEqual([p.auto_injected, p.steps.map((s) => s.auto_injected)], [['backup_xserversql'], [true, false]]);
});

test('contrato §5.2: pasos numerados con template y limit', () => {
    const p = plan({ mode: 'test', targets: ['cpanel-admin', 'xbackend', 'xserversql'], tenants: [] });
    assert.deepEqual(p.steps.map((s) => [s.order, s.project_id, s.template_id, s.limit]), [
        [1, 'backup_xserversql', 16, null], [2, 'xserversql', 14, null], [3, 'xbackend', 17, null], [4, 'cpanel-admin', 18, null]
    ]);
    assert.deepEqual([p.ready, p.missing_templates], [true, []]);
    assert.equal(p.steps[2]?.smoke_test_url, 'http://100.64.0.42:4880/v3/monitoring/status');
});

test('orden topológico determinista, independiente del orden pedido; satélites al final', () => {
    const catalog = parseReleaseCatalog(SOURCE + satellite('sat-b', 95, 42) + satellite('sat-a', 95, 41), ENV);
    const all = ['sat-b', 'proxmox-iptables', 'cpanel-client', 'cpanel-admin', 'xmanager', 'sat-a', 'xclientsql', 'xbackend', 'xserversql'];
    const want = ['backup_xserversql', 'xserversql', 'xbackend', 'xclientsql', 'xmanager', 'cpanel-admin', 'cpanel-client', 'proxmox-iptables', 'sat-a', 'sat-b'];
    assert.deepEqual(ids({ mode: 'production', targets: all }, catalog), want);
    assert.deepEqual(ids({ mode: 'production', targets: [...all].reverse() }, catalog), want);
});

test('un satélite que exige backup también lo recibe, incluso en long_test', () => {
    const catalog = parseReleaseCatalog(SOURCE + satellite('sat-db', 90, 41, 'requires_db_backup: true'), ENV);
    assert.deepEqual(ids({ mode: 'long_test', targets: ['sat-db'], tenants: ['109', '93'] }, catalog), ['backup_xserversql', 'sat-db']);
});

test('§7.1.3 test: exactamente 1 tenant si hay targets limitables', () => {
    for (const tenants of [undefined, [], ['109', '93']]) rejects({ mode: 'test', targets: ['xmanager'], tenants }, 'test_requires_single_tenant');
    const p = plan({ mode: 'test', targets: ['xmanager', 'xclientsql', 'xbackend'], tenants: ['109'] });
    assert.deepEqual(p.steps.map((s) => [s.project_id, s.template_id, s.limit]), [
        ['backup_xserversql', 16, null], ['xbackend', 17, null], ['xclientsql', 9, 'server109'], ['xmanager', 13, 'server109']
    ]);
});

test('§7.1.3 long_test: 2 o más tenants únicos; alias y repetidos cuentan una sola vez', () => {
    for (const tenants of [undefined, [], ['109'], ['109', '109'], ['109', 'server109'], ['109', '0109']]) rejects({ mode: 'long_test', targets: ['xmanager'], tenants }, 'long_test_requires_multiple_tenants');
    const p = plan({ mode: 'long_test', targets: ['xmanager'], tenants: ['server109', '93', '109'] });
    assert.deepEqual([p.tenants, p.steps[0]?.template_id, p.steps[0]?.limit], [['server93', 'server109'], 13, 'server93,server109']);
});

test('production: flota completa con su template propio y sin --limit; tenants parciales prohibidos', () => {
    const p = plan({ mode: 'production', targets: ['xmanager', 'xclientsql', 'proxmox-iptables'] });
    assert.deepEqual(p.steps.map((s) => [s.template_id, s.limit]), [[11, null], [10, null], [12, null]]);
    rejects({ mode: 'production', targets: ['xmanager'], tenants: ['109'] }, 'production_forbids_tenants');
});

test('tenants sin ningún target limitable → rechazo: no se ignora un alcance pedido', () => {
    rejects({ mode: 'test', targets: ['xbackend'], tenants: ['109'] }, 'tenants_not_applicable');
});

test('§7.1.3 sanitización de tenants: solo ^(?:server)?\\d{1,4}$', () => {
    for (const t of ['109; rm -rf /', '109,93', '@hosts', '-e x=1', 'all', '*', 'server', 'Server109', '12345', ' 109', '109\n', '', 109, null, {}, ['109']]) {
        rejects({ mode: 'test', targets: ['xmanager'], tenants: [t] }, 'invalid_tenants');
    }
    for (const t of ['109', {}, 5]) rejects({ mode: 'test', targets: ['xmanager'], tenants: t }, 'invalid_tenants');
});

test('modo y targets: desconocidos, vacíos, repetidos o no soportados por el modo', () => {
    for (const mode of ['staging', '', undefined, 1, 'toString']) rejects({ mode, targets: ['xbackend'] }, 'invalid_mode');
    for (const targets of [undefined, [], 'xbackend', [1], ['xbackend', 'xbackend'], new Array(60).fill('xbackend')]) rejects({ mode: 'test', targets }, 'invalid_targets');
    for (const t of ['nope', '__proto__', 'XBACKEND']) rejects({ mode: 'test', targets: [t] }, 'unknown_target');
    rejects({ mode: 'test', targets: ['cpanel-client'] }, 'mode_not_supported');
    rejects({ mode: 'long_test', targets: ['xbackend'] }, 'mode_not_supported');
});

test('git_ref: git_branch o git_ref coherentes y sin inyección', () => {
    assert.equal(plan({ mode: 'test', targets: ['xbackend'], git_branch: 'devel' }).git_branch, 'devel');
    assert.equal(plan({ mode: 'test', targets: ['xbackend'], git_ref: 'feature/x-1.2' }).git_branch, 'feature/x-1.2');
    assert.equal(plan({ mode: 'test', targets: ['xbackend'], git_branch: '', git_ref: null }).git_branch, null);
    for (const v of ['--upload-pack=x', 'a b', 'a;b', 5, 'x'.repeat(300)]) rejects({ mode: 'test', targets: ['xbackend'], git_branch: v }, 'invalid_git_branch');
    rejects({ mode: 'test', targets: ['xbackend'], git_branch: 'a', git_ref: 'b' }, 'invalid_git_branch');
    rejects({ mode: 'test', targets: ['xbackend'], previous_ref: 'a;b' }, 'invalid_previous_ref');
});

test('§7.1.4 templates sin dar de alta: se listan (también el backup inyectado) y el plan no está listo', () => {
    const p = plan({ mode: 'test', targets: ['xbackend', 'xserversql'] }, BARE);
    assert.equal(p.ready, false);
    assert.deepEqual(p.missing_templates, [
        { project_id: 'backup_xserversql', template_env: 'SEMAPHORE_TEMPLATE_BACKUP_XSERVERSQL' }, { project_id: 'xbackend', template_env: 'SEMAPHORE_TEMPLATE_XBACKEND' }
    ]);
    assert.deepEqual(p.steps.map((s) => s.template_id), [null, 14, null]);
});

test('production sin production_template_id declarado como null → faltante, nunca cae al template limitado', () => {
    const catalog = parseReleaseCatalog(SOURCE.replace('production_template_id: 10', 'production_template_id: null'), ENV);
    const p = plan({ mode: 'production', targets: ['xmanager'] }, catalog);
    assert.deepEqual(p.missing_templates, [{ project_id: 'xmanager', template_env: 'SEMAPHORE_TEMPLATE_XMANAGER_ALL' }]);
});

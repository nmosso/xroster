// T-03: parser YAML acotado (sin dependencias) para org_chart.yaml y frontmatter de ROLE.md / SKILL.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, parseFrontmatter, YamlError } from '../src/org/yaml';

test('yaml: mapeos anidados, escalares tipados y comentarios', () => {
    const doc = parseYaml([
        '# organigrama',
        'version: 1',
        'name: xRoster v2   # comentario al final',
        'budget:',
        '  share: 7',
        '  ratio: 0.25',
        '  enabled: true',
        '  disabled: false',
        '  nothing: null',
        '  tilde: ~',
        '  negative: -3',
        'quoted: "a: b # no es comentario"',
        "single: 'it''s'",
        'time: "08:30"'
    ].join('\n'));
    assert.deepEqual(doc, {
        version: 1, name: 'xRoster v2',
        budget: { share: 7, ratio: 0.25, enabled: true, disabled: false, nothing: null, tilde: null, negative: -3 },
        quoted: 'a: b # no es comentario', single: "it's", time: '08:30'
    });
});

test('yaml: secuencias de bloque (escalares y mapeos), indentadas o al ras de la clave', () => {
    const doc = parseYaml([
        'tools:',
        '  - wo.create',
        '  - wo.list',
        'roles:',
        '- id: jarvis',
        '  level: 1',
        '  tags: [a, "b c", 3]',
        '- id: atlas',
        '  level: 2',
        '  nested:',
        '    deep: yes-string'
    ].join('\n'));
    assert.deepEqual(doc, {
        tools: ['wo.create', 'wo.list'],
        roles: [
            { id: 'jarvis', level: 1, tags: ['a', 'b c', 3] },
            { id: 'atlas', level: 2, nested: { deep: 'yes-string' } }
        ]
    });
});

test('yaml: secuencias y mapeos vacíos en flujo', () => {
    assert.deepEqual(parseYaml('a: []\nb: {}\nc: [ ]'), { a: [], b: {}, c: [] });
});

test('yaml: claves sin valor ni hijos valen null', () => {
    assert.deepEqual(parseYaml('a:\nb: 1'), { a: null, b: 1 });
});

test('yaml: CRLF se normaliza', () => {
    assert.deepEqual(parseYaml('a: 1\r\nb:\r\n  - x\r\n'), { a: 1, b: ['x'] });
});

for (const [label, src] of [
    ['tabulaciones', 'a:\n\t- x'],
    ['clave duplicada', 'a: 1\na: 2'],
    ['ancla', 'a: &x 1'],
    ['alias', 'a: *x'],
    ['tag', 'a: !!str 1'],
    ['bloque literal', 'a: |\n  texto'],
    ['bloque plegado', 'a: >\n  texto'],
    ['multi-documento', 'a: 1\n---\nb: 2'],
    ['flujo anidado', 'a: [[1], 2]'],
    ['mapeo en flujo no vacío', 'a: {b: 1}'],
    ['valor plano ambiguo', 'a: b: c'],
    ['comilla sin cerrar', 'a: "abc'],
    ['indentación inconsistente', 'a:\n    b: 1\n  c: 2'],
    ['línea sin clave', 'a: 1\nsuelto'],
    ['mezcla secuencia/mapeo', 'a:\n  - x\n  b: 1']
] as const) {
    test(`yaml: rechaza ${label} con YamlError y número de línea`, () => {
        assert.throws(() => parseYaml(src), (err: unknown) => err instanceof YamlError && /línea \d+/.test(err.message));
    });
}

test('frontmatter: separa YAML y cuerpo Markdown', () => {
    const fm = parseFrontmatter('---\nid: jarvis\nlevel: 1\n---\n# Jarvis\n\nCuerpo.\n');
    assert.deepEqual(fm.data, { id: 'jarvis', level: 1 });
    assert.equal(fm.body, '# Jarvis\n\nCuerpo.\n');
});

test('frontmatter: CRLF y BOM tolerados', () => {
    const fm = parseFrontmatter('\uFEFF---\r\nid: x\r\n---\r\nhola\r\n');
    assert.deepEqual(fm.data, { id: 'x' });
    assert.equal(fm.body, 'hola\n');
});

test('frontmatter: sin delimitadores o sin cierre → YamlError', () => {
    assert.throws(() => parseFrontmatter('# sin frontmatter'), YamlError);
    assert.throws(() => parseFrontmatter('---\nid: x\n# sin cierre'), YamlError);
});

test('frontmatter: el YAML debe ser un mapeo', () => {
    assert.throws(() => parseFrontmatter('---\n- a\n---\nbody'), YamlError);
});

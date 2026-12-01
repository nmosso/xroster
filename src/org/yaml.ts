// Parser YAML acotado y determinista (Filtro Británico: cero dependencias) para org/org_chart.yaml y el frontmatter
// de ROLE.md / SKILL.md. Subconjunto soportado:
//   - mapeos de bloque `clave: valor` (claves [A-Za-z0-9_][A-Za-z0-9_.-]*), anidados por indentación con espacios;
//   - secuencias de bloque `- item` (escalares o mapeos), indentadas o al ras de su clave padre;
//   - secuencias en flujo de escalares `[a, "b", 3]` y vacíos `[]` / `{}`;
//   - escalares: "dobles" (escapes \" \\ \n \t), 'simples' ('' escapa), null/~, true/false, enteros/decimales, texto plano;
//   - comentarios `#` (inicio de línea o precedidos por espacio, fuera de comillas).
// Todo lo demás (tabs, anclas, alias, tags, bloques | >, multi-documento, flujo anidado, claves duplicadas, valores
// planos ambiguos con `: `) se rechaza con YamlError indicando la línea: el formato de org/ debe ser limpio.

export type YamlValue = string | number | boolean | null | YamlValue[] | YamlMap;
export interface YamlMap { [key: string]: YamlValue }

export class YamlError extends Error {
    constructor(message: string, readonly line: number) {
        super(`YAML inválido (línea ${line}): ${message}`);
        this.name = 'YamlError';
    }
}

interface Line { no: number; indent: number; text: string }

const KEY_RE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:\s+(.*))?$/;
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

function isSeqItem(text: string): boolean {
    return text === '-' || text.startsWith('- ');
}

/** Elimina el comentario final respetando comillas. */
function stripComment(s: string, no: number): string {
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < s.length; i++) {
        const c = s[i]!;
        if (quote === '"') {
            if (c === '\\') i++;
            else if (c === '"') quote = null;
        } else if (quote === "'") {
            if (c === "'") {
                if (s[i + 1] === "'") i++;
                else quote = null;
            }
        } else if (c === '"' || c === "'") {
            // Las comillas solo abren un escalar al inicio de un valor; dentro de texto plano son literales.
            const prev = s.slice(0, i).trimEnd();
            if (prev === '' || prev.endsWith(':') || prev.endsWith('-') || prev.endsWith('[') || prev.endsWith(',')) quote = c;
        } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]!))) {
            return s.slice(0, i).trimEnd();
        }
    }
    if (quote) throw new YamlError('comilla sin cerrar', no);
    return s.trimEnd();
}

function tokenize(src: string, lineOffset: number): Line[] {
    const out: Line[] = [];
    src.replace(/\r\n?/g, '\n').split('\n').forEach((raw, idx) => {
        const no = idx + 1 + lineOffset;
        const lead = /^[ \t]*/.exec(raw)![0];
        if (lead.includes('\t')) throw new YamlError('tabulación en la indentación (usar espacios)', no);
        const text = stripComment(raw.slice(lead.length), no);
        if (text === '') return;
        if (lead.length === 0 && (text === '---' || text === '...')) throw new YamlError('multi-documento no soportado', no);
        out.push({ no, indent: lead.length, text });
    });
    return out;
}

function parseDoubleQuoted(s: string, no: number): string {
    let out = '';
    for (let i = 1; i < s.length; i++) {
        const c = s[i]!;
        if (c === '"') {
            if (s.slice(i + 1).trim() !== '') throw new YamlError('contenido tras la comilla de cierre', no);
            return out;
        }
        if (c === '\\') {
            const n = s[++i];
            const map: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t', '/': '/' };
            if (n === undefined || map[n] === undefined) throw new YamlError(`escape no soportado: \\${n ?? ''}`, no);
            out += map[n];
        } else {
            out += c;
        }
    }
    throw new YamlError('comilla sin cerrar', no);
}

function parseSingleQuoted(s: string, no: number): string {
    let out = '';
    for (let i = 1; i < s.length; i++) {
        const c = s[i]!;
        if (c === "'") {
            if (s[i + 1] === "'") {
                out += "'";
                i++;
                continue;
            }
            if (s.slice(i + 1).trim() !== '') throw new YamlError('contenido tras la comilla de cierre', no);
            return out;
        }
        out += c;
    }
    throw new YamlError('comilla sin cerrar', no);
}

function splitFlow(inner: string, no: number): string[] {
    const parts: string[] = [];
    let cur = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i++) {
        const c = inner[i]!;
        if (quote) {
            cur += c;
            if (quote === '"' && c === '\\') cur += inner[++i] ?? '';
            else if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
            quote = c;
            cur += c;
        } else if (c === ',') {
            parts.push(cur.trim());
            cur = '';
        } else {
            cur += c;
        }
    }
    if (quote) throw new YamlError('comilla sin cerrar', no);
    parts.push(cur.trim());
    if (parts.some((p) => p === '')) throw new YamlError('elemento vacío en secuencia de flujo', no);
    return parts;
}

function parseScalar(raw: string, no: number): YamlValue {
    const s = raw.trim();
    if (s.startsWith('"')) return parseDoubleQuoted(s, no);
    if (s.startsWith("'")) return parseSingleQuoted(s, no);
    if (s.startsWith('[')) {
        if (!s.endsWith(']')) throw new YamlError('secuencia de flujo sin cerrar', no);
        const inner = s.slice(1, -1).trim();
        if (inner === '') return [];
        return splitFlow(inner, no).map((p) => {
            if (p.startsWith('[') || p.startsWith('{')) throw new YamlError('flujo anidado no soportado', no);
            return parseScalar(p, no);
        });
    }
    if (s.startsWith('{')) {
        if (/^\{\s*\}$/.test(s)) return {};
        throw new YamlError('mapeos en flujo no soportados (solo {})', no);
    }
    if (/^[&*!|>@`%]/.test(s)) throw new YamlError(`sintaxis YAML no soportada: "${s.slice(0, 20)}"`, no);
    if (s.includes(': ') || s.endsWith(':')) throw new YamlError(`valor plano ambiguo, usar comillas: "${s.slice(0, 40)}"`, no);
    if (s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (NUMBER_RE.test(s)) return Number(s);
    return s;
}

class Parser {
    private i = 0;
    constructor(private readonly lines: Line[]) {}

    parseDocument(): YamlValue {
        if (this.lines.length === 0) return null;
        const first = this.lines[0]!;
        if (first.indent !== 0) throw new YamlError('el documento debe empezar sin indentación', first.no);
        const value = this.parseBlock(0);
        const rest = this.lines[this.i];
        if (rest) throw new YamlError('indentación inconsistente o contenido inesperado', rest.no);
        return value;
    }

    private peek(): Line | undefined {
        return this.lines[this.i];
    }

    private parseBlock(indent: number): YamlValue {
        const line = this.peek()!;
        return isSeqItem(line.text) ? this.parseSequence(indent) : this.parseMapping(indent);
    }

    /** Valor de una clave sin valor en línea: bloque más indentado, secuencia al ras, o null. */
    private parseChild(parentIndent: number): YamlValue {
        const next = this.peek();
        if (!next) return null;
        if (next.indent > parentIndent) return this.parseBlock(next.indent);
        if (next.indent === parentIndent && isSeqItem(next.text)) return this.parseSequence(parentIndent);
        return null;
    }

    private parseMapping(indent: number): YamlMap {
        const out: YamlMap = {};
        for (let line = this.peek(); line && line.indent >= indent; line = this.peek()) {
            if (line.indent > indent) throw new YamlError('indentación inconsistente', line.no);
            if (isSeqItem(line.text)) throw new YamlError('mezcla de secuencia y mapeo en el mismo nivel', line.no);
            const m = KEY_RE.exec(line.text);
            if (!m) throw new YamlError(`se esperaba "clave: valor" en "${line.text.slice(0, 40)}"`, line.no);
            const key = m[1]!;
            if (Object.prototype.hasOwnProperty.call(out, key)) throw new YamlError(`clave duplicada: ${key}`, line.no);
            this.i++;
            const inline = m[2];
            out[key] = inline !== undefined && inline !== '' ? parseScalar(inline, line.no) : this.parseChild(indent);
        }
        return out;
    }

    private parseSequence(indent: number): YamlValue[] {
        const out: YamlValue[] = [];
        for (let line = this.peek(); line && line.indent === indent && isSeqItem(line.text); line = this.peek()) {
            const item = line.text === '-' ? '' : line.text.slice(2);
            const itemText = item.trimStart();
            if (itemText === '') {
                this.i++;
                const next = this.peek();
                out.push(next && next.indent > indent ? this.parseBlock(next.indent) : null);
            } else if (KEY_RE.test(itemText) || isSeqItem(itemText)) {
                // `- clave: valor` abre un mapeo cuyo nivel es la columna de la clave.
                const childIndent = indent + (line.text.length - itemText.length);
                this.lines[this.i] = { no: line.no, indent: childIndent, text: itemText };
                out.push(this.parseBlock(childIndent));
            } else {
                this.i++;
                out.push(parseScalar(itemText, line.no));
            }
        }
        const next = this.peek();
        if (next && next.indent > indent) throw new YamlError('indentación inconsistente', next.no);
        return out;
    }
}

export function parseYaml(src: string, lineOffset = 0): YamlValue {
    return new Parser(tokenize(src, lineOffset)).parseDocument();
}

export interface Frontmatter {
    data: YamlMap;
    /** Cuerpo Markdown tras el cierre `---` (LF normalizado). */
    body: string;
}

/** Separa `---\n<yaml>\n---\n<markdown>`; el YAML debe ser un mapeo. */
export function parseFrontmatter(text: string): Frontmatter {
    const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const lines = src.split('\n');
    if (lines[0] !== '---') throw new YamlError('falta el delimitador inicial "---" del frontmatter', 1);
    const end = lines.indexOf('---', 1);
    if (end === -1) throw new YamlError('falta el delimitador de cierre "---" del frontmatter', lines.length);
    const data = parseYaml(lines.slice(1, end).join('\n'), 1);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new YamlError('el frontmatter debe ser un mapeo clave: valor', 2);
    return { data, body: lines.slice(end + 1).join('\n') };
}

/**
 * Obsidian Markdown + YAML Frontmatter + Contextual Section & Wikilink Parser (`v1` Vault-RAG).
 *
 * Designed to work cleanly on BOTH:
 *   1. Rich structured LLM-Wiki / Obsidian notes (YAML frontmatter `id`, `type`, `aliases`,
 *      `tags`, `visibility`, `known_by`, `summary`, typed frontmatter `"[[Target]]"` properties,
 *      and Dataview `[predicate:: [[Target]]]` inline fields), AND
 *   2. Plain, zero-frontmatter Obsidian notes (derives title from `# H1` or filename,
 *      lead summary from first prose paragraph, sections from headings, and edges from `[[wikilinks]]`).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveHostYamlEngine } from './yaml-engine.mjs';

const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|mp3|wav|ogg|flac|mp4|webm|pdf)$/i;

/**
 * Dynamically resolves `yaml` from SillyTavern's `node_modules` when available,
 * falling back to a strict 0-dependency frontmatter YAML engine so standalone tests never break.
 */
export function resolveYamlEngine(candidateHostDirs = []) {
    return resolveHostYamlEngine({
        candidateHostDirs,
        fallbackParse: fallbackParseYamlStrict,
        fallbackStringify: fallbackStringifyYaml,
    });
}

/**
 * Backward-compatible alias returning the resolved YAML parse function.
 */
function resolveYamlParser(candidateHostDirs = []) {
    return resolveYamlEngine(candidateHostDirs).parse;
}

function unquoteScalar(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
    }
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null' || trimmed === '~') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
    return trimmed;
}

function stripYamlComment(rawLine) {
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < rawLine.length; i++) {
        const ch = rawLine[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && rawLine[i + 1] === "'") {
                i += 1;
                continue;
            }
            inSingle = !inSingle;
            continue;
        }
        if (!inSingle && !inDouble && ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
            return rawLine.slice(0, i);
        }
    }
    return rawLine;
}

function splitInlineYamlArray(inner) {
    const items = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            current += ch;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && inner[i + 1] === "'") {
                current += "''";
                i += 1;
                continue;
            }
            inSingle = !inSingle;
            current += ch;
            continue;
        }
        if (!inSingle && !inDouble && ch === ',') {
            const val = unquoteScalar(current);
            if (val !== '') items.push(val);
            current = '';
            continue;
        }
        current += ch;
    }
    const lastVal = unquoteScalar(current);
    if (lastVal !== '') items.push(lastVal);
    return items;
}

function looksLikeYamlBlock(yamlText) {
    const lines = String(yamlText ?? '').split('\n');
    let hasKey = false;
    for (const rawLine of lines) {
        const line = stripYamlComment(rawLine).trimEnd();
        if (!line.trim()) continue;
        if (/^(?:[A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+')\s*:/.test(line)) {
            hasKey = true;
            continue;
        }
        if (/^\s*-\s+/.test(line) || /^\s+\S/.test(line)) {
            continue;
        }
        return false;
    }
    return hasKey;
}

function setSafeProperty(obj, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(obj, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    } else {
        obj[key] = value;
    }
}

function fallbackParseSimpleYaml(yamlText) {
    const out = {};
    const lines = yamlText.split('\n');
    let currentListKey = null;

    for (const rawLine of lines) {
        const line = stripYamlComment(rawLine);
        if (!line.trim()) continue;

        const listMatch = line.match(/^\s*-\s+(.*)$/);
        if (listMatch && currentListKey) {
            out[currentListKey].push(unquoteScalar(listMatch[1]));
            continue;
        }

        const kvMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
        if (!kvMatch) {
            currentListKey = null;
            continue;
        }

        const [, key, restRaw] = kvMatch;
        const rest = restRaw.trim();
        if (!rest) {
            setSafeProperty(out, key, []);
            currentListKey = key === '__proto__' ? null : key;
            continue;
        }

        currentListKey = null;
        if (rest.startsWith('[') && rest.endsWith(']')) {
            const inner = rest.slice(1, -1).trim();
            setSafeProperty(out, key, inner ? splitInlineYamlArray(inner) : []);
        } else {
            setSafeProperty(out, key, unquoteScalar(rest));
        }
    }
    return out;
}

function parseDoubleQuotedYamlString(str, startIdx, lineNum) {
    let out = '';
    let i = startIdx + 1;
    while (i < str.length) {
        const ch = str[i];
        if (ch === '"') {
            return { value: out, nextIdx: i + 1 };
        }
        if (ch === '\\') {
            if (i + 1 >= str.length) {
                throw new Error(`Line ${lineNum}: Unterminated escape sequence in double-quoted string.`);
            }
            const esc = str[i + 1];
            if (esc === '"') out += '"';
            else if (esc === '\\') out += '\\';
            else if (esc === 'n') out += '\n';
            else if (esc === 'r') out += '\r';
            else if (esc === 't') out += '\t';
            else if (esc === '/') out += '/';
            else if (esc === '0') out += '\0';
            else out += esc;
            i += 2;
            continue;
        }
        out += ch;
        i += 1;
    }
    throw new Error(`Line ${lineNum}: Unclosed double-quoted string.`);
}

function parseSingleQuotedYamlString(str, startIdx, lineNum) {
    let out = '';
    let i = startIdx + 1;
    while (i < str.length) {
        const ch = str[i];
        if (ch === "'") {
            if (str[i + 1] === "'") {
                out += "'";
                i += 2;
                continue;
            }
            return { value: out, nextIdx: i + 1 };
        }
        out += ch;
        i += 1;
    }
    throw new Error(`Line ${lineNum}: Unclosed single-quoted string.`);
}

function findMatchingInlineDelimiter(str, openIdx, openCh, closeCh, lineNum) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = openIdx; i < str.length; i++) {
        const ch = str[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && str[i + 1] === "'") {
                i += 1;
                continue;
            }
            inSingle = !inSingle;
            continue;
        }
        if (inSingle || inDouble) continue;
        if (ch === openCh) depth += 1;
        else if (ch === closeCh) {
            depth -= 1;
            if (depth === 0) return i;
            if (depth < 0) {
                throw new Error(`Line ${lineNum}: Unexpected '${closeCh}'.`);
            }
        }
    }
    throw new Error(`Line ${lineNum}: Unclosed inline delimiter '${openCh}'.`);
}

function splitTopLevelFlowItems(inner, lineNum) {
    const parts = [];
    let start = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && inner[i + 1] === "'") {
                i += 1;
                continue;
            }
            inSingle = !inSingle;
            continue;
        }
        if (inSingle || inDouble) continue;
        if (ch === '[') bracketDepth += 1;
        else if (ch === ']') {
            bracketDepth -= 1;
            if (bracketDepth < 0) throw new Error(`Line ${lineNum}: Mismatched ']' in inline expression.`);
        } else if (ch === '{') braceDepth += 1;
        else if (ch === '}') {
            braceDepth -= 1;
            if (braceDepth < 0) throw new Error(`Line ${lineNum}: Mismatched '}' in inline expression.`);
        } else if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
            parts.push(inner.slice(start, i));
            start = i + 1;
        }
    }

    if (inDouble) throw new Error(`Line ${lineNum}: Unclosed double-quoted string.`);
    if (inSingle) throw new Error(`Line ${lineNum}: Unclosed single-quoted string.`);
    if (bracketDepth !== 0) throw new Error(`Line ${lineNum}: Unclosed '[' in inline expression.`);
    if (braceDepth !== 0) throw new Error(`Line ${lineNum}: Unclosed '{' in inline expression.`);
    parts.push(inner.slice(start));
    return parts;
}

function parseInlineYamlValue(raw, lineNum) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('"')) {
        const res = parseDoubleQuotedYamlString(trimmed, 0, lineNum);
        if (trimmed.slice(res.nextIdx).trim() !== '') {
            throw new Error(`Line ${lineNum}: Unexpected trailing characters after double-quoted string.`);
        }
        return res.value;
    }

    if (trimmed.startsWith("'")) {
        const res = parseSingleQuotedYamlString(trimmed, 0, lineNum);
        if (trimmed.slice(res.nextIdx).trim() !== '') {
            throw new Error(`Line ${lineNum}: Unexpected trailing characters after single-quoted string.`);
        }
        return res.value;
    }

    if (trimmed.startsWith('[')) {
        const closeIdx = findMatchingInlineDelimiter(trimmed, 0, '[', ']', lineNum);
        if (trimmed.slice(closeIdx + 1).trim() !== '') {
            throw new Error(`Line ${lineNum}: Unexpected trailing characters after inline array.`);
        }
        const inner = trimmed.slice(1, closeIdx).trim();
        if (!inner) return [];
        const rawItems = splitTopLevelFlowItems(inner, lineNum);
        const out = [];
        for (let idx = 0; idx < rawItems.length; idx++) {
            const itemStr = rawItems[idx].trim();
            if (!itemStr) {
                if (idx === rawItems.length - 1 && out.length > 0) continue;
                throw new Error(`Line ${lineNum}: Empty element in inline array.`);
            }
            out.push(parseInlineYamlValue(itemStr, lineNum));
        }
        return out;
    }

    if (trimmed.startsWith('{')) {
        const closeIdx = findMatchingInlineDelimiter(trimmed, 0, '{', '}', lineNum);
        if (trimmed.slice(closeIdx + 1).trim() !== '') {
            throw new Error(`Line ${lineNum}: Unexpected trailing characters after inline object.`);
        }
        const inner = trimmed.slice(1, closeIdx).trim();
        if (!inner) return {};
        const rawEntries = splitTopLevelFlowItems(inner, lineNum);
        const obj = {};
        for (let idx = 0; idx < rawEntries.length; idx++) {
            const entryStr = rawEntries[idx].trim();
            if (!entryStr) {
                if (idx === rawEntries.length - 1 && Object.keys(obj).length > 0) continue;
                throw new Error(`Line ${lineNum}: Empty entry in inline object.`);
            }
            let key = '';
            let valRaw = '';
            if (entryStr.startsWith('"')) {
                const kRes = parseDoubleQuotedYamlString(entryStr, 0, lineNum);
                const after = entryStr.slice(kRes.nextIdx);
                const m = after.match(/^\s*:(.*)$/);
                if (!m) throw new Error(`Line ${lineNum}: Missing ':' in inline object entry.`);
                key = kRes.value;
                valRaw = m[1];
            } else if (entryStr.startsWith("'")) {
                const kRes = parseSingleQuotedYamlString(entryStr, 0, lineNum);
                const after = entryStr.slice(kRes.nextIdx);
                const m = after.match(/^\s*:(.*)$/);
                if (!m) throw new Error(`Line ${lineNum}: Missing ':' in inline object entry.`);
                key = kRes.value;
                valRaw = m[1];
            } else {
                const colonIdx = entryStr.indexOf(':');
                if (colonIdx <= 0) {
                    throw new Error(`Line ${lineNum}: Invalid inline object entry '${entryStr}'.`);
                }
                key = entryStr.slice(0, colonIdx).trim();
                valRaw = entryStr.slice(colonIdx + 1);
            }
            setSafeProperty(obj, key, valRaw.trim() === '' ? null : parseInlineYamlValue(valRaw, lineNum));
        }
        return obj;
    }

    if (trimmed.startsWith(']') || trimmed.startsWith('}')) {
        throw new Error(`Line ${lineNum}: Unexpected '${trimmed[0]}' in scalar value.`);
    }

    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null' || trimmed === '~') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num;
    }
    return trimmed;
}

function parseYamlMappingLine(text, lineNum) {
    if (text.startsWith('"')) {
        const kRes = parseDoubleQuotedYamlString(text, 0, lineNum);
        const after = text.slice(kRes.nextIdx);
        const m = after.match(/^\s*:(?:\s+(.*)|)$/);
        if (!m) return null;
        return {
            key: kRes.value,
            hasInlineValue: m[1] !== undefined && m[1].trim() !== '',
            rawValue: m[1] ?? '',
        };
    }
    if (text.startsWith("'")) {
        const kRes = parseSingleQuotedYamlString(text, 0, lineNum);
        const after = text.slice(kRes.nextIdx);
        const m = after.match(/^\s*:(?:\s+(.*)|)$/);
        if (!m) return null;
        return {
            key: kRes.value,
            hasInlineValue: m[1] !== undefined && m[1].trim() !== '',
            rawValue: m[1] ?? '',
        };
    }
    const colonMatch = text.match(/^(.+?):(?:\s+(.*)|)$/);
    if (!colonMatch) return null;
    const key = colonMatch[1].trim();
    if (!key) {
        throw new Error(`Line ${lineNum}: Empty mapping key is not allowed.`);
    }
    const rawValue = colonMatch[2] ?? '';
    return {
        key,
        hasInlineValue: rawValue.trim() !== '',
        rawValue,
    };
}

function isYamlSequenceLine(text) {
    return text === '-' || /^-\s/.test(text);
}

function parseYamlBlockSequence(items, startIdx, seqIndent) {
    const arr = [];
    let idx = startIdx;

    while (idx < items.length) {
        const item = items[idx];
        if (item.indent < seqIndent) break;
        if (item.indent > seqIndent) {
            throw new Error(`Line ${item.lineNum}: Unexpected indentation in sequence (expected ${seqIndent} spaces, got ${item.indent}).`);
        }
        if (!isYamlSequenceLine(item.text)) {
            break;
        }

        const afterDashRaw = item.text.slice(1);
        const leadingAfterDash = afterDashRaw.match(/^\s*/)[0].length;
        const rest = afterDashRaw.trim();
        const itemContentIndent = seqIndent + 1 + leadingAfterDash;
        idx += 1;

        if (!rest) {
            if (idx < items.length && items[idx].indent > seqIndent) {
                const next = items[idx];
                if (isYamlSequenceLine(next.text)) {
                    const subSeq = parseYamlBlockSequence(items, idx, next.indent);
                    arr.push(subSeq.value);
                    idx = subSeq.nextIdx;
                } else {
                    const subMap = parseYamlBlockMapping(items, idx, next.indent);
                    arr.push(subMap.value);
                    idx = subMap.nextIdx;
                }
            } else {
                arr.push(null);
            }
            continue;
        }

        const inlineKv = parseYamlMappingLine(rest, item.lineNum);
        if (inlineKv) {
            const obj = {};
            if (inlineKv.hasInlineValue) {
                setSafeProperty(obj, inlineKv.key, parseInlineYamlValue(inlineKv.rawValue, item.lineNum));
            } else if (idx < items.length && items[idx].indent > itemContentIndent) {
                const next = items[idx];
                if (isYamlSequenceLine(next.text)) {
                    const subSeq = parseYamlBlockSequence(items, idx, next.indent);
                    setSafeProperty(obj, inlineKv.key, subSeq.value);
                    idx = subSeq.nextIdx;
                } else {
                    const subMap = parseYamlBlockMapping(items, idx, next.indent);
                    setSafeProperty(obj, inlineKv.key, subMap.value);
                    idx = subMap.nextIdx;
                }
            } else if (idx < items.length && items[idx].indent === itemContentIndent && isYamlSequenceLine(items[idx].text)) {
                const subSeq = parseYamlBlockSequence(items, idx, items[idx].indent);
                setSafeProperty(obj, inlineKv.key, subSeq.value);
                idx = subSeq.nextIdx;
            } else {
                setSafeProperty(obj, inlineKv.key, null);
            }

            if (idx < items.length && items[idx].indent === itemContentIndent && !isYamlSequenceLine(items[idx].text)) {
                const moreMap = parseYamlBlockMapping(items, idx, itemContentIndent);
                for (const [mk, mv] of Object.entries(moreMap.value)) {
                    setSafeProperty(obj, mk, mv);
                }
                idx = moreMap.nextIdx;
            } else if (idx < items.length && items[idx].indent > seqIndent && items[idx].indent !== itemContentIndent) {
                throw new Error(`Line ${items[idx].lineNum}: Unexpected indentation inside sequence mapping item.`);
            }
            arr.push(obj);
        } else {
            arr.push(parseInlineYamlValue(rest, item.lineNum));
        }
    }

    return { value: arr, nextIdx: idx };
}

function parseYamlBlockMapping(items, startIdx, mapIndent) {
    const obj = {};
    let idx = startIdx;

    while (idx < items.length) {
        const item = items[idx];
        if (item.indent < mapIndent) break;
        if (item.indent > mapIndent) {
            throw new Error(`Line ${item.lineNum}: Unexpected indentation (expected ${mapIndent} spaces, got ${item.indent}).`);
        }
        if (isYamlSequenceLine(item.text)) {
            throw new Error(`Line ${item.lineNum}: Unexpected sequence item '-' inside mapping.`);
        }
        const kv = parseYamlMappingLine(item.text, item.lineNum);
        if (!kv) {
            throw new Error(`Line ${item.lineNum}: Invalid YAML mapping entry '${item.text}'.`);
        }
        idx += 1;

        if (kv.hasInlineValue) {
            setSafeProperty(obj, kv.key, parseInlineYamlValue(kv.rawValue, item.lineNum));
        } else if (idx >= items.length) {
            setSafeProperty(obj, kv.key, null);
        } else {
            const next = items[idx];
            if (next.indent < mapIndent) {
                setSafeProperty(obj, kv.key, null);
            } else if (next.indent === mapIndent) {
                if (isYamlSequenceLine(next.text)) {
                    const seqRes = parseYamlBlockSequence(items, idx, next.indent);
                    setSafeProperty(obj, kv.key, seqRes.value);
                    idx = seqRes.nextIdx;
                } else {
                    setSafeProperty(obj, kv.key, null);
                }
            } else if (isYamlSequenceLine(next.text)) {
                const seqRes = parseYamlBlockSequence(items, idx, next.indent);
                setSafeProperty(obj, kv.key, seqRes.value);
                idx = seqRes.nextIdx;
            } else {
                const subMapRes = parseYamlBlockMapping(items, idx, next.indent);
                setSafeProperty(obj, kv.key, subMapRes.value);
                idx = subMapRes.nextIdx;
            }
        }
    }

    return { value: obj, nextIdx: idx };
}

/**
 * Deterministic, 0-dependency strict YAML frontmatter parser.
 * Supports scalars, inline & block arrays, nested objects, comments, and strict error detection.
 */
export function fallbackParseYamlStrict(yamlText) {
    const normalized = String(yamlText ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const rawLines = normalized.split('\n');
    const items = [];

    for (let i = 0; i < rawLines.length; i++) {
        const rawLine = rawLines[i];
        const lineNum = i + 1;
        const leading = rawLine.match(/^[ \t]*/)[0];
        if (leading.includes('\t') && rawLine.trim().length > 0) {
            throw new Error(`Line ${lineNum}: Tab indentation is not allowed in YAML.`);
        }
        const noComment = stripYamlComment(rawLine);
        if (!noComment.trim()) continue;
        const indent = leading.length;
        const text = noComment.slice(indent).trimEnd();
        items.push({ lineNum, indent, text });
    }

    if (items.length === 0) return {};

    const first = items[0];
    if (isYamlSequenceLine(first.text)) {
        throw new Error(`Line ${first.lineNum}: YAML frontmatter root must be an object mapping, not a sequence.`);
    }
    const firstKv = parseYamlMappingLine(first.text, first.lineNum);
    if (!firstKv) {
        throw new Error(`Line ${first.lineNum}: Expected YAML key-value mapping at frontmatter root.`);
    }

    const res = parseYamlBlockMapping(items, 0, first.indent);
    if (res.nextIdx < items.length) {
        const leftover = items[res.nextIdx];
        throw new Error(`Line ${leftover.lineNum}: Unexpected indentation alignment.`);
    }
    return res.value;
}

const YAML_IDENTIFIER_KEY_RE = /^[A-Za-z0-9_.-]+$/;
const YAML_UNSAFE_PLAIN_CHAR_RE = /[:#{}\[\],&*!|>'"%@`\\]/;
const YAML_CONTROL_ESCAPE_RE = /[\n\r\t]/;
const YAML_LITERAL_WORD_RE = /^(?:true|false|yes|no|on|off|null|~|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/i;

function quoteYamlDoubleString(str) {
    const escaped = String(str)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
    return `"${escaped}"`;
}

function formatYamlKey(key) {
    const str = String(key ?? '');
    if (!str || !YAML_IDENTIFIER_KEY_RE.test(str) || YAML_LITERAL_WORD_RE.test(str)) {
        return quoteYamlDoubleString(str);
    }
    return str;
}

function formatYamlScalar(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    const str = String(value);
    if (
        str === ''
        || /^\s|\s$/.test(str)
        || YAML_UNSAFE_PLAIN_CHAR_RE.test(str)
        || YAML_CONTROL_ESCAPE_RE.test(str)
        || YAML_LITERAL_WORD_RE.test(str)
        || /^(?:-\s|-|\?\s|\?)/.test(str)
    ) {
        return quoteYamlDoubleString(str);
    }
    return str;
}

function isPlainYamlObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function stringifyYamlObjectLines(obj, indentLevel) {
    const pad = '  '.repeat(indentLevel);
    const lines = [];
    for (const [rawKey, val] of Object.entries(obj ?? {})) {
        if (val === undefined) continue;
        const keyStr = formatYamlKey(rawKey);
        if (Array.isArray(val)) {
            if (val.length === 0) {
                lines.push(`${pad}${keyStr}: []`);
            } else {
                lines.push(`${pad}${keyStr}:`);
                lines.push(...stringifyYamlArrayLines(val, indentLevel + 1));
            }
        } else if (isPlainYamlObject(val)) {
            const definedEntries = Object.entries(val).filter(([, v]) => v !== undefined);
            if (definedEntries.length === 0) {
                lines.push(`${pad}${keyStr}: {}`);
            } else {
                lines.push(`${pad}${keyStr}:`);
                lines.push(...stringifyYamlObjectLines(val, indentLevel + 1));
            }
        } else {
            lines.push(`${pad}${keyStr}: ${formatYamlScalar(val)}`);
        }
    }
    return lines;
}

function stringifyYamlArrayLines(arr, indentLevel) {
    const pad = '  '.repeat(indentLevel);
    const lines = [];
    for (const item of arr) {
        if (Array.isArray(item)) {
            if (item.length === 0) {
                lines.push(`${pad}- []`);
            } else {
                lines.push(`${pad}-`);
                lines.push(...stringifyYamlArrayLines(item, indentLevel + 1));
            }
        } else if (isPlainYamlObject(item)) {
            const definedEntries = Object.entries(item).filter(([, v]) => v !== undefined);
            if (definedEntries.length === 0) {
                lines.push(`${pad}- {}`);
            } else {
                const firstEntry = definedEntries[0];
                const restObj = Object.fromEntries(definedEntries.slice(1));
                const firstKey = formatYamlKey(firstEntry[0]);
                const firstVal = firstEntry[1];
                if (Array.isArray(firstVal)) {
                    if (firstVal.length === 0) {
                        lines.push(`${pad}- ${firstKey}: []`);
                    } else {
                        lines.push(`${pad}- ${firstKey}:`);
                        lines.push(...stringifyYamlArrayLines(firstVal, indentLevel + 2));
                    }
                } else if (isPlainYamlObject(firstVal)) {
                    const subEntries = Object.entries(firstVal).filter(([, v]) => v !== undefined);
                    if (subEntries.length === 0) {
                        lines.push(`${pad}- ${firstKey}: {}`);
                    } else {
                        lines.push(`${pad}- ${firstKey}:`);
                        lines.push(...stringifyYamlObjectLines(firstVal, indentLevel + 2));
                    }
                } else {
                    lines.push(`${pad}- ${firstKey}: ${formatYamlScalar(firstVal)}`);
                }
                if (Object.keys(restObj).length > 0) {
                    lines.push(...stringifyYamlObjectLines(restObj, indentLevel + 1));
                }
            }
        } else {
            lines.push(`${pad}- ${formatYamlScalar(item)}`);
        }
    }
    return lines;
}

/**
 * Deterministic, 0-dependency YAML serializer supporting objects, arrays, and nested structures.
 */
export function fallbackStringifyYaml(obj) {
    if (!isPlainYamlObject(obj)) return '{}';
    const lines = stringifyYamlObjectLines(obj, 0);
    if (lines.length === 0) return '{}';
    return lines.join('\n');
}

/**
 * Unicode scripts written without inter-word spaces (logographic, syllabic, and Southeast Asian
 * abugidas). Used as an O(1) fast-path gate so English and other spaced scripts incur zero
 * FTS5 segmentation overhead or index bloat.
 */
export const UNSPACED_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}]/u;

/**
 * Unspaced scripts plus Hangul (agglutinative particles & 2-syllable names) for Gazetteer,
 * token estimation, implicit headings, and lorebook key matching.
 */
export const UNSPACED_OR_CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}]/u;

const UNSPACED_OR_CJK_GLOBAL_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}]/gu;

const UNSPACED_HAN_RE = /\p{Script=Han}/u;
const UNSPACED_KATA_RE = /\p{Script=Katakana}/u;
const UNSPACED_HIRA_RE = /\p{Script=Hiragana}/u;
const UNSPACED_ABUGIDA_SCRIPT_RE = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}]/u;
const UNSPACED_LETTER_RE = /\p{L}/u;
const UNSPACED_ALNUM_RE = /[\p{L}\p{N}]/u;
const UNSPACED_MARK_RE = /\p{M}/u;

/**
 * Pure deterministic, zero-dependency, cross-runtime Unicode-property segmentation for unspaced
 * scripts (`Han`, `Hiragana`, `Katakana`, `Thai`, `Lao`, `Khmer`, `Myanmar`, `Tibetan`, `Tai_*`)
 * and mixed Latin/digit/unspaced spans (`Goetia26B制御盤`, `第3章`, `Kestrel量子コア`, `V2.0`).
 *
 * Returns exact UTF-16 `[start, end)` offsets in NFC text so downstream span scheduling never
 * double-counts overlapping n-grams. O(1) fast-path returns `[]` for all spaced-only scripts.
 *
 * @param {string} text
 * @returns {Array<{ token: string, script: 'han'|'kata'|'hira'|'abugida'|'mixed_spaced'|'han_num_bridge', start: number, end: number, isUnspacedNgram: boolean }>}
 */
export function extractUnspacedFtsTokens(text) {
    const nfc = String(text ?? '').normalize('NFC');
    if (!nfc || !UNSPACED_SCRIPT_RE.test(nfc)) return [];

    // Pass 1: Partition NFC text into maximal contiguous script runs with exact UTF-16 spans.
    const runs = [];
    let current = null;
    const pushRun = () => {
        if (current) {
            runs.push(current);
            current = null;
        }
    };

    let offset = 0;
    while (offset < nfc.length) {
        const cp = nfc.codePointAt(offset);
        const ch = String.fromCodePoint(cp);
        const nextOffset = offset + ch.length;

        // Iteration / prolonged-sound marks attach to their owning preceding run.
        if (ch === '\u30FC') { // ー
            if (current && (current.type === 'kata' || current.type === 'hira')) {
                current.items.push({ ch, start: offset, end: nextOffset, isMark: false });
                current.end = nextOffset;
            } else {
                pushRun();
            }
            offset = nextOffset;
            continue;
        }
        if (ch === '\u3005') { // 々
            if (current && current.type === 'han') {
                current.items.push({ ch, start: offset, end: nextOffset, isMark: false });
                current.end = nextOffset;
            } else {
                pushRun();
            }
            offset = nextOffset;
            continue;
        }
        if (ch === '\u309D' || ch === '\u309E') { // ゝ / ゞ
            if (current && current.type === 'hira') {
                current.items.push({ ch, start: offset, end: nextOffset, isMark: false });
                current.end = nextOffset;
            } else {
                pushRun();
            }
            offset = nextOffset;
            continue;
        }
        if (ch === '\u30FD' || ch === '\u30FE') { // ヽ / ヾ
            if (current && current.type === 'kata') {
                current.items.push({ ch, start: offset, end: nextOffset, isMark: false });
                current.end = nextOffset;
            } else {
                pushRun();
            }
            offset = nextOffset;
            continue;
        }

        // Combining marks attach to preceding abugida/spaced runs, or extend han/kata/hira runs
        // (e.g. Ideographic Variation Selector `葛\u{E0100}飾` or combining kana `あ\u3099`)
        // without pushing the mark into emitted n-grams and without splitting the run.
        if (UNSPACED_MARK_RE.test(ch)) {
            if (current && (current.type === 'abugida' || current.type === 'spaced')) {
                current.items.push({ ch, start: offset, end: nextOffset, isMark: true });
                current.end = nextOffset;
            } else if (current && (current.type === 'han' || current.type === 'kata' || current.type === 'hira')) {
                if (current.items.length > 0) {
                    current.items[current.items.length - 1].end = nextOffset;
                }
                current.end = nextOffset;
            } else {
                pushRun();
            }
            offset = nextOffset;
            continue;
        }

        let cls = 'sep';
        if (UNSPACED_HAN_RE.test(ch)) {
            cls = 'han';
        } else if (UNSPACED_KATA_RE.test(ch)) {
            cls = 'kata';
        } else if (UNSPACED_HIRA_RE.test(ch)) {
            cls = 'hira';
        } else if (UNSPACED_ABUGIDA_SCRIPT_RE.test(ch)) {
            // Require `\p{L}` for abugida base letters; script punctuation (`་`/`།`/`។`/`။`)
            // and abugida digits act as separators.
            cls = UNSPACED_LETTER_RE.test(ch) ? 'abugida' : 'sep';
        } else if (UNSPACED_ALNUM_RE.test(ch)) {
            cls = 'spaced';
        }

        if (cls === 'sep') {
            pushRun();
        } else if (current && current.type === cls && current.end === offset) {
            current.items.push({ ch, start: offset, end: nextOffset, isMark: false });
            current.end = nextOffset;
        } else {
            pushRun();
            current = {
                type: cls,
                items: [{ ch, start: offset, end: nextOffset, isMark: false }],
                start: offset,
                end: nextOffset,
            };
        }

        offset = nextOffset;
    }
    pushRun();

    const isUnspacedType = t => t === 'han' || t === 'kata' || t === 'hira' || t === 'abugida';
    const tokens = [];

    // Pass 2: Emit script-aware n-grams, mixed-script spaced spans, and Han+Digit+Han bridges.
    for (let r = 0; r < runs.length; r++) {
        const run = runs[r];
        const prev = r > 0 ? runs[r - 1] : null;
        const next = r + 1 < runs.length ? runs[r + 1] : null;

        if (run.type === 'han') {
            if (run.items.length === 1) {
                tokens.push({
                    token: run.items[0].ch,
                    script: 'han',
                    start: run.start,
                    end: run.end,
                    isUnspacedNgram: true,
                });
            } else {
                for (let i = 0; i <= run.items.length - 2; i++) {
                    tokens.push({
                        token: run.items[i].ch + run.items[i + 1].ch,
                        script: 'han',
                        start: run.items[i].start,
                        end: run.items[i + 1].end,
                        isUnspacedNgram: true,
                    });
                }
            }
        } else if (run.type === 'kata') {
            if (run.items.length >= 2) {
                for (let i = 0; i <= run.items.length - 2; i++) {
                    tokens.push({
                        token: run.items[i].ch + run.items[i + 1].ch,
                        script: 'kata',
                        start: run.items[i].start,
                        end: run.items[i + 1].end,
                        isUnspacedNgram: true,
                    });
                }
            }
        } else if (run.type === 'hira') {
            if (run.items.length >= 3) {
                for (let i = 0; i <= run.items.length - 3; i++) {
                    tokens.push({
                        token: run.items[i].ch + run.items[i + 1].ch + run.items[i + 2].ch,
                        script: 'hira',
                        start: run.items[i].start,
                        end: run.items[i + 2].end,
                        isUnspacedNgram: true,
                    });
                }
            }
        } else if (run.type === 'abugida') {
            // Group each base `\p{L}` letter with any trailing `\p{M}` marks for exact UTF-16 spans,
            // while stripping `\p{M}` from the emitted token so SQLite `unicode61` never splits it.
            const clusters = [];
            for (const item of run.items) {
                if (item.isMark) {
                    if (clusters.length > 0) {
                        clusters[clusters.length - 1].end = item.end;
                    }
                } else {
                    clusters.push({ baseCh: item.ch, start: item.start, end: item.end });
                }
            }
            if (clusters.length >= 3) {
                for (let i = 0; i <= clusters.length - 3; i++) {
                    tokens.push({
                        token: clusters[i].baseCh + clusters[i + 1].baseCh + clusters[i + 2].baseCh,
                        script: 'abugida',
                        start: clusters[i].start,
                        end: clusters[i + 2].end,
                        isUnspacedNgram: true,
                    });
                }
            } else if (clusters.length === 2) {
                tokens.push({
                    token: clusters[0].baseCh + clusters[1].baseCh,
                    script: 'abugida',
                    start: clusters[0].start,
                    end: clusters[1].end,
                    isUnspacedNgram: true,
                });
            }
        } else if (run.type === 'spaced') {
            const rawSpaced = run.items.map(it => it.ch).join('');
            const adjPrevUnspaced = Boolean(prev && prev.end === run.start && isUnspacedType(prev.type));
            const adjNextUnspaced = Boolean(next && run.end === next.start && isUnspacedType(next.type));

            // Han + Digit+ + Han composite bridge (e.g. `第3章`, `第12回`).
            if (
                prev && next
                && prev.type === 'han' && next.type === 'han'
                && prev.end === run.start && run.end === next.start
                && /^\d+$/.test(rawSpaced)
            ) {
                const prevHan = prev.items[prev.items.length - 1];
                const nextHan = next.items[0];
                tokens.push({
                    token: prevHan.ch + rawSpaced + nextHan.ch,
                    script: 'han_num_bridge',
                    start: prevHan.start,
                    end: nextHan.end,
                    isUnspacedNgram: false,
                });
            }

            if ((adjPrevUnspaced || adjNextUnspaced) && rawSpaced.length >= 2) {
                tokens.push({
                    token: rawSpaced.toLowerCase(),
                    script: 'mixed_spaced',
                    start: run.start,
                    end: run.end,
                    isUnspacedNgram: false,
                });
            }
        }
    }

    return tokens;
}

/**
 * Augments an FTS5 text column with deterministic unspaced-script tokens ONLY when the text
 * contains unspaced-script characters. Returns spaced-only text verbatim (`0%` index bloat)
 * and deduplicates against raw standalone `unicode61` tokens so term frequency is never inflated.
 *
 * @param {string} text
 * @returns {string}
 */
export function augmentTextForFts5(text) {
    const str = String(text ?? '');
    if (!str || !UNSPACED_SCRIPT_RE.test(str)) return str;

    const nfc = str.normalize('NFC');
    const rawStandalone = new Set(
        (nfc.match(/[\p{L}\p{N}]+/gu) ?? []).map(t => t.toLowerCase()),
    );
    const extracted = extractUnspacedFtsTokens(nfc);
    if (extracted.length === 0) return str;

    const seen = new Set();
    const extras = [];
    for (const entry of extracted) {
        const tok = entry.token;
        if (!tok || rawStandalone.has(tok) || seen.has(tok)) continue;
        seen.add(tok);
        extras.push(tok);
    }
    if (extras.length === 0) return str;
    return `${str} ${extras.join(' ')}`;
}

/**
 * Estimates token count conservatively (~3.8 chars/token blended with word count,
 * plus 1.5 tokens/char for unspaced/CJK/Kana/Hangul scripts) without requiring synchronous WASM tiktoken.
 */
export function estimateTokens(text) {
    const str = String(text ?? '').trim();
    if (!str) return 0;
    const cjkMatches = str.match(UNSPACED_OR_CJK_GLOBAL_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const cjkTokens = Math.ceil(cjkCount * 1.5);
    const nonCjkText = cjkCount > 0 ? str.replace(UNSPACED_OR_CJK_GLOBAL_RE, '').trim() : str;
    if (!nonCjkText) return cjkTokens;
    const charEstimate = Math.ceil(nonCjkText.length / 3.8);
    const words = nonCjkText.split(/\s+/).length;
    const wordEstimate = Math.ceil(words * 1.35);
    return cjkTokens + Math.max(charEstimate, wordEstimate);
}

/**
 * Splits the inner text of a `[[...]]` wikilink into `{ targetRaw, fragment, displayAlias }`
 * while preserving `#` entity titles (`[[Agent #7]]`, `[[Chain-Locker #14]]`,
 * `[[C# Dev]]`, `[[F# Minor]]`, `[[C#]]`, `[[C# Dev#Toolchain|C#]]`) distinct from
 * heading anchors (`[[Page#Heading]]`).
 */
export function splitWikilinkTarget(rawInner) {
    const str = String(rawInner ?? '');
    const pipeIdx = str.indexOf('|');
    const beforePipe = (pipeIdx >= 0 ? str.slice(0, pipeIdx) : str).trim();
    const displayAlias = pipeIdx >= 0 ? str.slice(pipeIdx + 1).trim() : '';
    if (!beforePipe) {
        return { targetRaw: '', fragment: '', displayAlias };
    }
    if (beforePipe.startsWith('#')) {
        return {
            targetRaw: '',
            fragment: beforePipe.slice(1).trim(),
            displayAlias,
        };
    }
    let hashIdx = -1;
    for (let i = 1; i < beforePipe.length; i++) {
        if (beforePipe[i] !== '#') continue;
        if (
            i === beforePipe.length - 1
            || beforePipe[i + 1] === '#'
            || /\s/.test(beforePipe[i + 1])
            || (/\s/.test(beforePipe[i - 1]) && /^\d/.test(beforePipe.slice(i + 1)))
        ) {
            continue;
        }
        hashIdx = i;
        break;
    }
    const targetRaw = (hashIdx >= 0 ? beforePipe.slice(0, hashIdx) : beforePipe).trim();
    const fragment = hashIdx >= 0 ? beforePipe.slice(hashIdx + 1).trim() : '';
    return { targetRaw, fragment, displayAlias };
}

/**
 * Formats the inner text of a `[[...]]` wikilink into its visible prose label,
 * preserving `#`-numbered entity titles (`[[Agent #7]]`, `[[Chain-Locker #14]]`).
 */
export function formatWikilinkDisplay(rawInner) {
    const { targetRaw, fragment, displayAlias } = splitWikilinkTarget(rawInner);
    return (displayAlias || targetRaw || fragment).trim();
}

/**
 * Normalizes an entity name, wikilink target, or slug into a canonical lookup key.
 * Preserves `#` in entity titles (`Agent #7` vs `Agent #8`, `Chain-Locker #14`) while
 * stripping heading anchors (`#Heading`) and display aliases (`|Alias`) from `[[...]]` wikilinks.
 */
export function normalizeLookupKey(raw) {
    const trimmed = String(raw ?? '').normalize('NFC').trim();
    if (!trimmed) return '';
    let target = trimmed;
    if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length >= 4) {
        const inner = trimmed.slice(2, -2);
        if (!inner.includes('[[') && !inner.includes(']]')) {
            target = splitWikilinkTarget(inner).targetRaw;
        }
    }
    if (!target) return '';
    return target
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/\.md$/i, '')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

const VARIATION_SELECTOR_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+/gu;
const VARIATION_SELECTOR_TEST_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
const ORPHAN_COMBINING_MARK_RE = /(^|[^\p{L}\p{N}\p{M}])\p{M}+/gu;
const ORPHAN_COMBINING_MARK_TEST_RE = /(?:^|[^\p{L}\p{N}\p{M}])\p{M}/u;

export function slugifyId(raw) {
    const normalized = String(raw ?? '').normalize('NFC').trim();
    const cleaned = normalized
        .replace(/\\/g, '/')
        .replace(/\.md$/i, '')
        .toLowerCase();
    const slug = cleaned
        .replace(VARIATION_SELECTOR_RE, '')
        .replace(/[^\p{L}\p{M}\p{N}/_-]+/gu, '-')
        .replace(ORPHAN_COMBINING_MARK_RE, '$1')
        .replace(/-+/g, '-')
        .replace(/^[-/]+|[-/]+$/g, '');
    const strippedNonAscii =
        VARIATION_SELECTOR_TEST_RE.test(cleaned)
        || ORPHAN_COMBINING_MARK_TEST_RE.test(cleaned)
        || /[^\x00-\x7F]/.test(
            cleaned
                .replace(VARIATION_SELECTOR_RE, '')
                .replace(ORPHAN_COMBINING_MARK_RE, '$1')
                .replace(/[\p{L}\p{M}\p{N}/_-]+/gu, ''),
        );
    if (!slug || strippedNonAscii) {
        const shortHash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
        return slug ? `${slug}-${shortHash}` : `untitled-${shortHash}`;
    }
    return slug;
}

function unwrapWikilinkTarget(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\[\]\n]+)\]\]$/);
    if (!m) return str;
    return splitWikilinkTarget(m[1]).targetRaw;
}

function unwrapWikilinkText(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\[\]\n]+)\]\]$/);
    if (!m) return str;
    const { targetRaw, displayAlias } = splitWikilinkTarget(m[1]);
    return (displayAlias || targetRaw).trim();
}

function toStringList(value) {
    if (Array.isArray(value)) {
        return value
            .flatMap(v => (v == null ? [] : [String(v).trim()]))
            .filter(Boolean);
    }
    if (typeof value === 'string' && value.trim()) {
        return [value.trim()];
    }
    return [];
}

function toSecondaryKeyStrings(value) {
    if (Array.isArray(value)) {
        return value
            .flatMap(v => (v == null ? [] : [unwrapWikilinkText(String(v)).trim()]))
            .filter(Boolean);
    }
    if (typeof value === 'string' && value.trim()) {
        return value
            .split(',')
            .map(s => unwrapWikilinkText(s).trim())
            .filter(Boolean);
    }
    return [];
}

function dedupeStrings(items) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const trimmed = String(item ?? '').trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(trimmed);
    }
    return out;
}

function parseFenceOpen(line) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) return null;
    const markerChar = m[1][0];
    const markerLen = m[1].length;
    if (markerChar === '`' && m[2].includes('`')) return null;
    return { char: markerChar, len: markerLen };
}

function isFenceClose(line, openChar, openLen) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (!m) return false;
    return m[1][0] === openChar && m[1].length >= openLen;
}

function maskFencedCodeBlocks(markdown) {
    const lines = String(markdown ?? '').split('\n');
    const out = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    for (const line of lines) {
        if (!inFence) {
            const opened = parseFenceOpen(line);
            if (opened) {
                inFence = true;
                fenceChar = opened.char;
                fenceLen = opened.len;
                out.push(' '.repeat(line.length));
                continue;
            }
            out.push(line);
        } else {
            out.push(' '.repeat(line.length));
            if (isFenceClose(line, fenceChar, fenceLen)) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
        }
    }
    return out.join('\n');
}

function countPrecedingBackslashes(str, pos) {
    let count = 0;
    let k = pos - 1;
    while (k >= 0 && str[k] === '\\') {
        count += 1;
        k -= 1;
    }
    return count;
}

function maskInlineCodeInParagraph(para) {
    if (!para.includes('`')) return para;
    // Collect all backtick runs in a single O(L) pass.
    const runs = [];
    const nextByLen = new Map();
    let idx = 0;
    while (idx < para.length) {
        if (para[idx] !== '`') {
            idx += 1;
            continue;
        }
        let end = idx + 1;
        while (end < para.length && para[end] === '`') end += 1;
        const runIdx = runs.length;
        const len = end - idx;
        runs.push({ start: idx, end, len });
        if (!nextByLen.has(len)) nextByLen.set(len, []);
        nextByLen.get(len).push(runIdx);
        idx = end;
    }
    if (runs.length < 2) return para;

    const cursorByLen = new Map();
    const parts = [];
    let lastCopy = 0;
    let r = 0;
    while (r < runs.length) {
        const open = runs[r];
        // CommonMark §2.4 / §6.1: an odd number of preceding backslashes outside a code span
        // escapes the immediately following backtick into a literal character (never opening a span),
        // whereas inside an opened code span backslashes do not escape closing backticks.
        const isEscapedFirstTick = (countPrecedingBackslashes(para, open.start) % 2) === 1;
        if (isEscapedFirstTick && open.len === 1) {
            r += 1;
            continue;
        }
        const openStart = isEscapedFirstTick ? open.start + 1 : open.start;
        const effLen = isEscapedFirstTick ? open.len - 1 : open.len;
        const list = nextByLen.get(effLen);
        if (!list) {
            r += 1;
            continue;
        }
        let ptr = cursorByLen.get(effLen) ?? 0;
        while (ptr < list.length && list[ptr] <= r) ptr += 1;
        cursorByLen.set(effLen, ptr);
        if (ptr < list.length) {
            const closeRunIdx = list[ptr];
            const close = runs[closeRunIdx];
            parts.push(para.slice(lastCopy, openStart));
            // Mask every non-'\n' character with '\x00' (non-whitespace), preserving '\n' verbatim so
            // line offsets & sectionOrd stay exact and mid-line `pred::` after code never matches `^\s*`.
            parts.push(para.slice(openStart, close.end).replace(/[^\n]/g, '\x00'));
            lastCopy = close.end;
            cursorByLen.set(effLen, ptr + 1);
            r = closeRunIdx + 1;
        } else {
            r += 1;
        }
    }
    if (lastCopy === 0) return para;
    parts.push(para.slice(lastCopy));
    return parts.join('');
}

/**
 * Masks single-line and multi-line CommonMark inline code spans while stopping at blank lines (`\n\n`).
 * Replaces every non-`\n` character inside matched code spans with `' '` and preserves `\n` verbatim.
 */
function maskInlineCodeSpans(markdown) {
    const text = String(markdown ?? '');
    if (!text.includes('`')) return text;
    const parts = text.split(/(\n[ \t]*\n)/);
    for (let i = 0; i < parts.length; i += 2) {
        parts[i] = maskInlineCodeInParagraph(parts[i]);
    }
    return parts.join('');
}

/**
 * Strips fenced code blocks and inline code spans before scanning for wikilinks
 * so literal syntax examples never create spurious graph edges.
 */
function maskCodeSegments(markdown) {
    return maskInlineCodeSpans(maskFencedCodeBlocks(markdown));
}

const DATAVIEW_PRED_START_RE = /^\s*([\p{L}\p{N}_ -]{1,48}?)\s*::\s*/u;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;
const NON_EMBED_WIKILINK_RE = /(?<!!)\[\[([^\[\]\n]+)\]\]/g;
const BARE_DATAVIEW_LINE_RE = /^(\s*(?:(?:>\s*)*(?:[-*+]\s+)?)?)([\p{L}\p{N}_][\p{L}\p{N}_-]{0,47})::(?:[ \t]+|(?=\[\[))([^\n]+)$/u;
const STICKY_WIKILINK_RE = /\[\[([^\[\]\n]+)\]\]/y;
const STICKY_BARE_LIST_SEP_RE = /(?:[ \t]*[,;&/][ \t]*(?:and[ \t]+)?|[ \t]+and[ \t]+|[ \t]+)/iy;

/**
 * Normalizes a Dataview / frontmatter relation predicate to canonical snake_case (`<= 48` chars).
 */
export function normalizePredicate(rawPredicate) {
    const cleaned = String(rawPredicate ?? '')
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_')
        .replace(/[^\p{L}\p{N}_]+/gu, '')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (!cleaned) return 'mentions';
    const truncated = Array.from(cleaned).slice(0, 48).join('').replace(/_+$/g, '');
    return truncated || 'mentions';
}

function buildBracketCloseMap(line) {
    const len = line.length;
    const closeMap = new Int32Array(len);
    closeMap.fill(-1);
    const stack = [];
    for (let i = 0; i < len; i++) {
        const ch = line[i];
        if (ch === '[') {
            stack.push(i);
        } else if (ch === ']') {
            if (stack.length > 0) {
                closeMap[stack.pop()] = i;
            }
        }
    }
    return closeMap;
}

function buildParenCloseMap(line, bracketClose) {
    const len = line.length;
    const closeMap = new Int32Array(len);
    closeMap.fill(-1);
    const stack = [];
    for (let j = 0; j < len; j++) {
        const ch = line[j];
        if (ch === '[' && bracketClose[j] !== -1) {
            const insideDvParen = stack.length > 0 && stack[stack.length - 1].isDv;
            if (insideDvParen || line[j + 1] === '[') {
                j = bracketClose[j];
                continue;
            }
        }
        if (ch === '(') {
            const predMatch = line.slice(j + 1, Math.min(len, j + 65)).match(DATAVIEW_PRED_START_RE);
            const isDv = Boolean(predMatch && HAS_ALNUM_RE.test(predMatch[1]));
            stack.push({ idx: j, isDv });
        } else if (ch === ')') {
            if (stack.length > 0) {
                closeMap[stack.pop().idx] = j;
            }
        }
    }
    return closeMap;
}

function scanBalancedDataviewField(line, startIdx, openCh, closeCh, closeMap = null) {
    if (line[startIdx] !== openCh) return null;
    if (openCh === '[') {
        if (line[startIdx + 1] === '[' || (startIdx > 0 && line[startIdx - 1] === '[')) {
            return null;
        }
    }
    let endIdx = -1;
    if (closeMap) {
        endIdx = closeMap[startIdx];
        if (endIdx < 0) return null;
    }
    const sliceEnd = endIdx >= 0
        ? Math.min(endIdx, startIdx + 65)
        : Math.min(line.length, startIdx + 65);
    const predMatch = line.slice(startIdx + 1, sliceEnd).match(DATAVIEW_PRED_START_RE);
    if (!predMatch) return null;
    const rawPred = predMatch[1];
    if (!HAS_ALNUM_RE.test(rawPred)) return null;
    const valStart = startIdx + 1 + predMatch[0].length;

    if (closeMap) {
        if (endIdx < valStart) return null;
        return { rawPred, valStart, valueSpan: line.slice(valStart, endIdx), endIdx };
    }

    if (openCh === '[') {
        let depth = 1;
        for (let j = valStart; j < line.length; j++) {
            const ch = line[j];
            if (ch === '[') depth += 1;
            else if (ch === ']') {
                depth -= 1;
                if (depth === 0) {
                    return { rawPred, valStart, valueSpan: line.slice(valStart, j), endIdx: j };
                }
            }
        }
        return null;
    }

    let parenDepth = 1;
    let bracketDepth = 0;
    for (let j = valStart; j < line.length; j++) {
        const ch = line[j];
        if (ch === '[') {
            bracketDepth += 1;
        } else if (ch === ']') {
            if (bracketDepth > 0) bracketDepth -= 1;
        } else if (bracketDepth === 0) {
            if (ch === '(') parenDepth += 1;
            else if (ch === ')') {
                parenDepth -= 1;
                if (parenDepth === 0) {
                    return { rawPred, valStart, valueSpan: line.slice(valStart, j), endIdx: j };
                }
            }
        }
    }
    return null;
}

function parseBareDataviewLeadingLinks(rest) {
    const targets = [];
    STICKY_WIKILINK_RE.lastIndex = 0;
    const firstMatch = STICKY_WIKILINK_RE.exec(rest);
    if (!firstMatch) {
        return { targets: [], consumedLen: 0 };
    }
    targets.push({ inner: firstMatch[1], offsetInRest: 0 });
    let pos = STICKY_WIKILINK_RE.lastIndex;

    while (pos < rest.length) {
        STICKY_BARE_LIST_SEP_RE.lastIndex = pos;
        const sepMatch = STICKY_BARE_LIST_SEP_RE.exec(rest);
        if (!sepMatch) break;
        const nextPos = STICKY_BARE_LIST_SEP_RE.lastIndex;
        STICKY_WIKILINK_RE.lastIndex = nextPos;
        const nextLinkMatch = STICKY_WIKILINK_RE.exec(rest);
        if (!nextLinkMatch) break;
        targets.push({ inner: nextLinkMatch[1], offsetInRest: nextPos });
        pos = STICKY_WIKILINK_RE.lastIndex;
    }

    return { targets, consumedLen: pos };
}

function parseWikilinkInner(rawInner) {
    const { targetRaw, fragment, displayAlias } = splitWikilinkTarget(rawInner);
    if (!targetRaw || MEDIA_EXT_RE.test(targetRaw)) return null;
    const targetKey = normalizeLookupKey(targetRaw);
    if (!targetKey) return null;
    return {
        targetRaw,
        targetKey,
        fragment,
        displayAlias,
    };
}

function stripDataviewFieldsForSummary(text) {
    const unwrapLinks = s =>
        s.replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner));

    const replaceBalanced = (src, openCh, closeCh, includeKey) => {
        if (!src.includes('::') || !src.includes(openCh)) return src;
        const bracketClose = buildBracketCloseMap(src);
        const closeMap = openCh === '[' ? bracketClose : buildParenCloseMap(src, bracketClose);
        const parts = [];
        let lastFlush = 0;
        let i = 0;
        while (i < src.length) {
            if (src[i] === openCh) {
                const hit = scanBalancedDataviewField(src, i, openCh, closeCh, closeMap);
                if (hit) {
                    const cleanVal = unwrapLinks(hit.valueSpan).trim();
                    let replacement;
                    if (includeKey) {
                        const cleanPred = hit.rawPred.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
                        replacement = cleanVal ? `${cleanPred} ${cleanVal}` : cleanPred;
                    } else {
                        replacement = cleanVal;
                    }
                    parts.push(src.slice(lastFlush, i), replacement);
                    i = hit.endIdx + 1;
                    lastFlush = i;
                    continue;
                }
            }
            i += 1;
        }
        if (lastFlush === 0) return src;
        parts.push(src.slice(lastFlush));
        return parts.join('');
    };

    return String(text ?? '')
        .split('\n')
        .map(line => {
            const afterBracket = replaceBalanced(line, '[', ']', true);
            return replaceBalanced(afterBracket, '(', ')', false);
        })
        .join('\n');
}

const PRESERVED_SUMMARY_ANGLE_TOKENS = new Set([
    'user',
    'bot',
    'char',
    'group',
    'charifnotgroup',
    'start_of_turn',
    'end_of_turn',
    's',
]);

const SUMMARY_BLOCK_WRAPPER_TAGS = new Set([
    'overview', 'details', 'summary', 'section', 'article', 'aside', 'header', 'footer',
    'main', 'nav', 'div', 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td',
    'th', 'colgroup', 'col', 'blockquote', 'pre', 'figure', 'figcaption', 'caption',
    'center', 'style', 'script', 'noscript', 'template', 'slot', 'fieldset', 'legend',
    'form', 'dialog', 'search', 'address', 'head', 'body', 'html', 'title',
]);

const SUMMARY_INLINE_WRAPPER_TAGS = new Set([
    'em', 'strong', 'b', 'i', 'u', 'small', 'sub', 'sup', 'mark', 'del', 'ins', 'span',
    'code', 'font', 'a', 'kbd', 'samp', 'var', 'cite', 'q', 'abbr', 'dfn', 'time', 'data',
    'ruby', 'rt', 'rp', 'label', 'tt', 'strike', 'wbr',
]);

const SUMMARY_CLOSE_LOWER_TAG_RE = /<\/([a-z][a-z0-9._-]{0,63})\s*>/g;
const SUMMARY_HTML_XML_TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9._-]{0,63})(\s[^<>]{0,200})?\/?>/g;
const SUMMARY_HEADING_OR_DIVIDER_LINE_RE = /^(?:>\s*)*(?:#{1,6}(?:\s+.*|\s*)|(?:[-*_]\s*){3,})$/;
const SUMMARY_LEADING_ANGLE_HEADER_RE = /^\s*<([^<>|]{2,80})>\s*$/;

function normalizeSummaryHeaderKey(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function buildSummaryHeaderKeys(title, aliases) {
    const keys = [];
    const seen = new Set();
    const candidates = [title, ...(Array.isArray(aliases) ? aliases : [])];
    for (const raw of candidates) {
        const key = normalizeSummaryHeaderKey(raw);
        if (!key || seen.has(key)) continue;
        const isCjk = UNSPACED_OR_CJK_SCRIPT_RE.test(key);
        const cpLen = Array.from(key).length;
        if (isCjk ? cpLen < 2 : cpLen < 3) continue;
        if (GENERIC_SINGLE_WORD_LOREBOOK_KEYS.has(key)) continue;
        seen.add(key);
        keys.push(key);
    }
    return keys;
}

function isLeadingAngleTitleHeader(line, normTitleKeys) {
    if (!normTitleKeys || normTitleKeys.length === 0) return false;
    const match = String(line ?? '').match(SUMMARY_LEADING_ANGLE_HEADER_RE);
    if (!match) return false;
    const inner = match[1].trim();
    if (!inner) return false;
    const unescapedLower = inner.replace(/\u200B/g, '').trim().toLowerCase();
    if (PRESERVED_SUMMARY_ANGLE_TOKENS.has(unescapedLower)) return false;
    if (/[.?!;,]/.test(inner)) return false;
    if (inner.split(/\s+/).filter(Boolean).length > 4) return false;
    const normInner = normalizeSummaryHeaderKey(inner);
    if (!normInner) return false;
    for (const k of normTitleKeys) {
        if (normInner === k || normInner.startsWith(`${k} `) || normInner.endsWith(` ${k}`)) {
            return true;
        }
    }
    return false;
}

function stripHtmlCommentsLinear(src) {
    const str = String(src ?? '');
    if (!str.includes('<!--')) return str;
    const parts = [];
    let cursor = 0;
    for (;;) {
        const openIdx = str.indexOf('<!--', cursor);
        if (openIdx === -1) {
            parts.push(str.slice(cursor));
            break;
        }
        parts.push(str.slice(cursor, openIdx));
        const closeIdx = str.indexOf('-->', openIdx + 4);
        if (closeIdx === -1) {
            break;
        }
        parts.push(' ');
        cursor = closeIdx + 3;
    }
    return parts.join('');
}

function stripSummaryCommentsAndTags(markdown, { blockReplacement = ' ' } = {}) {
    const withoutComments = stripHtmlCommentsLinear(markdown);
    if (!withoutComments.includes('<')) return withoutComments;

    const pairedLowerTags = new Set();
    SUMMARY_CLOSE_LOWER_TAG_RE.lastIndex = 0;
    let closeMatch;
    while ((closeMatch = SUMMARY_CLOSE_LOWER_TAG_RE.exec(withoutComments)) !== null) {
        const tag = closeMatch[1];
        if (!PRESERVED_SUMMARY_ANGLE_TOKENS.has(tag)) {
            pairedLowerTags.add(tag);
        }
    }

    return withoutComments.replace(
        SUMMARY_HTML_XML_TAG_RE,
        (fullMatch, slash, rawTag, attrs) => {
            const isClose = slash === '/';
            if (isClose && attrs) return fullMatch;
            const lowerTag = rawTag.toLowerCase();
            if (PRESERVED_SUMMARY_ANGLE_TOKENS.has(lowerTag)) return fullMatch;
            if (SUMMARY_INLINE_WRAPPER_TAGS.has(lowerTag)) return '';
            if (SUMMARY_BLOCK_WRAPPER_TAGS.has(lowerTag)) return blockReplacement;
            if (/^[a-z]/.test(rawTag) && pairedLowerTags.has(lowerTag)) return blockReplacement;
            return fullMatch;
        },
    );
}

/**
 * Converts Obsidian wikilinks and basic inline markdown into clean plain prose for summaries,
 * stripping HTML comments and structural XML/HTML wrappers while preserving ST macros and
 * LLM special tokens.
 */
export function cleanMarkdownForSummary(markdown) {
    const withoutEmbeds = stripSummaryCommentsAndTags(markdown, { blockReplacement: ' ' })
        .replace(/!\[\[[^\[\]\n]+\]\]/g, '');
    return stripDataviewFieldsForSummary(withoutEmbeds)
        .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
        .replace(/~~[^~]+~~/g, '')
        .replace(/^\s{0,3}(?:>\s*)+/gm, '')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/`+/g, '')
        .replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, '$1')
        .replace(/(?<![\p{L}\p{N}*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\p{L}\p{N}*])/gu, '$1')
        .replace(/(?<![\p{L}\p{N}_])__([^\s_](?:[^_\n]*?[^\s_])?)__(?![\p{L}\p{N}_])/gu, '$1')
        .replace(/(?<![\p{L}\p{N}_])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extracts the first real prose summary from Markdown, skipping HTML comments, structural
 * XML/HTML wrappers, thematic dividers, and ATX heading-only lines (including optional `> `
 * blockquote prefixes). Falls back to `fallback` only when zero prose remains.
 */
export function extractSummaryFromMarkdown(
    markdown,
    { fallback = '', maxWords = 52, title = '', aliases = [] } = {},
) {
    const prepared = stripSummaryCommentsAndTags(
        String(markdown ?? '').replace(/\r\n/g, '\n'),
        { blockReplacement: '\n' },
    );
    const normTitleKeys = (title || (Array.isArray(aliases) && aliases.length > 0))
        ? buildSummaryHeaderKeys(title, aliases)
        : [];
    const blocks = prepared.split(/\n{2,}/);
    for (const block of blocks) {
        const proseLines = [];
        for (const line of block.split('\n')) {
            const t = line.trim();
            if (!t || SUMMARY_HEADING_OR_DIVIDER_LINE_RE.test(t)) continue;
            if (proseLines.length === 0 && isLeadingAngleTitleHeader(t, normTitleKeys)) continue;
            proseLines.push(line);
        }
        if (proseLines.length === 0) continue;
        const cleaned = cleanMarkdownForSummary(proseLines.join('\n'));
        if (cleaned) {
            return truncateWords(cleaned, maxWords);
        }
    }
    return String(fallback ?? '');
}

function truncateWords(text, maxWords = 52) {
    const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length <= maxWords) return words.join(' ');
    return `${words.slice(0, maxWords).join(' ').replace(/[,:;]+$/, '')}...`;
}

function createSectionOrdResolver(fullBody, subBodies, baseOrd) {
    const safeBaseOrd = Number.isInteger(baseOrd) ? baseOrd : null;
    if (safeBaseOrd === null || !Array.isArray(subBodies) || subBodies.length <= 1) {
        return () => safeBaseOrd;
    }
    const len = fullBody.length;
    const nonWsBefore = new Int32Array(len + 1);
    let count = 0;
    for (let i = 0; i < len; i++) {
        nonWsBefore[i] = count;
        if (!/\s/.test(fullBody[i])) count += 1;
    }
    nonWsBefore[len] = count;

    const subEndNonWs = [];
    let acc = 0;
    for (const chunk of subBodies) {
        for (let i = 0; i < chunk.length; i++) {
            if (!/\s/.test(chunk[i])) acc += 1;
        }
        subEndNonWs.push(acc);
    }

    return absOffset => {
        const clamped = Math.max(0, Math.min(len, absOffset));
        const pos = nonWsBefore[clamped];
        for (let idx = 0; idx < subEndNonWs.length; idx++) {
            if (pos < subEndNonWs[idx]) return safeBaseOrd + idx;
        }
        return safeBaseOrd + subEndNonWs.length - 1;
    };
}

function scanMaskedBodyLinksInto(maskedBody, sectionOrdOrResolver, recordLink) {
    const resolveOrd = typeof sectionOrdOrResolver === 'function'
        ? sectionOrdOrResolver
        : () => sectionOrdOrResolver;
    const lines = String(maskedBody ?? '').split('\n');

    const consumeBalancedPass = (line, openCh, closeCh, sourceKind, lineStartOffset) => {
        if (!line.includes('::') || !line.includes(openCh)) return line;
        const bracketClose = buildBracketCloseMap(line);
        const closeMap = openCh === '[' ? bracketClose : buildParenCloseMap(line, bracketClose);
        const parts = [];
        let lastFlush = 0;
        let i = 0;
        while (i < line.length) {
            if (line[i] === openCh) {
                const hit = scanBalancedDataviewField(line, i, openCh, closeCh, closeMap);
                if (hit) {
                    const targets = [...hit.valueSpan.matchAll(NON_EMBED_WIKILINK_RE)];
                    for (const tm of targets) {
                        const absOffset = lineStartOffset + hit.valStart + tm.index;
                        recordLink(tm[1], hit.rawPred, sourceKind, resolveOrd(absOffset));
                    }
                    // Mask the balanced Dataview field with non-whitespace NUL markers of identical
                    // length so non-link fields (`[ status:: active]`) never bleed into bare `pred::`
                    // parsing or masquerade as leading indentation for a later mid-line token.
                    parts.push(line.slice(lastFlush, i), '\x00'.repeat(hit.endIdx - i + 1));
                    i = hit.endIdx + 1;
                    lastFlush = i;
                    continue;
                }
            }
            i += 1;
        }
        if (lastFlush === 0) return line;
        parts.push(line.slice(lastFlush));
        return parts.join('');
    };

    let lineStartOffset = 0;
    for (const line of lines) {
        const currentLineOffset = lineStartOffset;
        lineStartOffset += line.length + 1;
        if (!line.includes('[[')) continue;
        // 1. Bracketed Dataview inline fields: [predicate:: [[Target]]] / [allies:: [[A]], [[B]]]
        const afterBracketed = consumeBalancedPass(line, '[', ']', 'inline_bracket', currentLineOffset);
        // 2. Parenthesized Dataview inline fields (hidden-key): (predicate:: [[Target]]) / (allies:: [[A]], [[B]])
        const afterParen = consumeBalancedPass(afterBracketed, '(', ')', 'inline_paren', currentLineOffset);
        // 3. Unbracketed line-anchored Dataview inline fields: predicate:: [[Target]] / - allies:: [[A]], [[B]]
        let afterBare = afterParen;
        const bareMatch = afterParen.includes('::') ? afterParen.match(BARE_DATAVIEW_LINE_RE) : null;
        if (bareMatch) {
            const pred = bareMatch[2];
            const rest = bareMatch[3];
            const restStartInLine = afterParen.length - rest.length;
            const { targets, consumedLen } = parseBareDataviewLeadingLinks(rest);
            if (targets.length > 0 && consumedLen > 0) {
                for (const t of targets) {
                    const absOffset = currentLineOffset + restStartInLine + t.offsetInRest;
                    recordLink(t.inner, pred, 'inline_bare', resolveOrd(absOffset));
                }
                const maskEnd = restStartInLine + consumedLen;
                afterBare = ' '.repeat(maskEnd) + afterParen.slice(maskEnd);
            }
        }
        // 4. Standard [[wikilinks]] (skipping embedded media ![[...]] and already-consumed Dataview spans)
        for (const m of afterBare.matchAll(NON_EMBED_WIKILINK_RE)) {
            const absOffset = currentLineOffset + m.index;
            recordLink(m[1], 'mentions', 'wikilink', resolveOrd(absOffset));
        }
    }
}

/**
 * Extracts typed Dataview inline links (`[pred:: [[T]]]`, `(pred:: [[T]])`, `pred:: [[T]]`)
 * and plain `[[wikilinks]]` from a Markdown body outside fenced code blocks and inline code spans.
 */
export function extractTypedLinksFromBody(body = '', sectionOrd = null) {
    const normalizedOrd = Number.isInteger(sectionOrd) ? sectionOrd : null;
    const links = [];
    const seen = new Set();

    const recordLink = (rawInner, rawPredicate = 'mentions', sourceKind = 'wikilink', ord = normalizedOrd) => {
        const parsed = parseWikilinkInner(rawInner);
        if (!parsed) return;
        const rel = normalizePredicate(rawPredicate);
        const dedupeKey = `${parsed.targetKey}::${rel}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        links.push({
            targetRaw: parsed.targetRaw,
            targetKey: parsed.targetKey,
            relationType: rel,
            sourceKind,
            sectionOrd: Number.isInteger(ord) ? ord : null,
            fragment: parsed.fragment,
            displayAlias: parsed.displayAlias,
        });
    };

    const masked = maskCodeSegments(String(body ?? '').replace(/\r\n/g, '\n'));
    scanMaskedBodyLinksInto(masked, normalizedOrd, recordLink);
    return links;
}

/**
 * Extracts typed links & `[[wikilinks]]` from frontmatter + body (respecting code spans/fences).
 */
export function extractLinksFromNote(frontmatter = {}, body = '', options = {}) {
    const links = [];
    const seen = new Set();

    const recordLink = (rawInner, rawPredicate = 'mentions', sourceKind = 'wikilink', sectionOrd = null) => {
        const parsed = parseWikilinkInner(rawInner);
        if (!parsed) return;
        const rel = normalizePredicate(rawPredicate);
        const dedupeKey = `${parsed.targetKey}::${rel}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        links.push({
            targetRaw: parsed.targetRaw,
            targetKey: parsed.targetKey,
            relationType: rel,
            sourceKind,
            sectionOrd: Number.isInteger(sectionOrd) ? sectionOrd : null,
            fragment: parsed.fragment,
            displayAlias: parsed.displayAlias,
        });
    };

    for (const [key, val] of Object.entries(frontmatter ?? {})) {
        const lowerKey = key.toLowerCase();
        if (CANONICAL_FRONTMATTER_KEYS.has(lowerKey) || FRONTMATTER_NON_RELATION_KEYS.has(lowerKey)) continue;
        const values = Array.isArray(val) ? val : [val];
        for (const item of values) {
            if (typeof item !== 'string') continue;
            for (const m of item.matchAll(NON_EMBED_WIKILINK_RE)) {
                recordLink(m[1], key, 'frontmatter', null);
            }
        }
    }

    const opts = (options && typeof options === 'object') ? options : {};
    if (Array.isArray(opts.sectionGroups)) {
        // Mask fences & inline code on each full unsplit raw section BEFORE mapping character
        // offsets onto sub-chunks so long inline code spans and Dataview fields are never torn.
        for (const group of opts.sectionGroups) {
            if (!group || typeof group !== 'object') continue;
            const baseOrd = Number.isInteger(group.baseOrd) ? group.baseOrd : null;
            if (Array.isArray(group.headingLines) && group.headingLines.length > 0) {
                const maskedHeadings = group.headingLines.map(maskInlineCodeSpans).join('\n');
                scanMaskedBodyLinksInto(maskedHeadings, baseOrd, recordLink);
            }
            const fullBody = String(group.fullBody ?? '').replace(/\r\n/g, '\n');
            if (fullBody) {
                const maskedFull = maskCodeSegments(fullBody);
                const ordResolver = createSectionOrdResolver(fullBody, group.subBodies, baseOrd);
                scanMaskedBodyLinksInto(maskedFull, ordResolver, recordLink);
            }
        }
        if (Array.isArray(opts.trailingHeadingLines) && opts.trailingHeadingLines.length > 0) {
            const maskedTrailing = opts.trailingHeadingLines.map(maskInlineCodeSpans).join('\n');
            scanMaskedBodyLinksInto(maskedTrailing, null, recordLink);
        }
    } else if (Array.isArray(opts.sections)) {
        for (const sec of opts.sections) {
            if (!sec || typeof sec !== 'object') continue;
            const ord = Number.isInteger(sec.sectionOrd) ? sec.sectionOrd : null;
            if (Array.isArray(sec.headingLines) && sec.headingLines.length > 0) {
                const maskedHeadings = sec.headingLines.map(maskInlineCodeSpans).join('\n');
                scanMaskedBodyLinksInto(maskedHeadings, ord, recordLink);
            }
            const maskedSec = typeof sec.preMaskedBody === 'string'
                ? sec.preMaskedBody
                : maskCodeSegments(String(sec.rawBody ?? sec.body ?? '').replace(/\r\n/g, '\n'));
            scanMaskedBodyLinksInto(maskedSec, ord, recordLink);
        }
    } else {
        const defaultOrd = Number.isInteger(opts.sectionOrd) ? opts.sectionOrd : null;
        scanMaskedBodyLinksInto(maskCodeSegments(String(body ?? '').replace(/\r\n/g, '\n')), defaultOrd, recordLink);
    }

    return links;
}

function splitOversizedUnitByWordsAndCodepoints(unit, maxSectionTokens) {
    if (estimateTokens(unit) <= maxSectionTokens) return [unit];

    const words = unit.split(/\s+/).filter(Boolean);
    const chunks = [];
    let wordBuf = [];

    const flushWords = () => {
        if (wordBuf.length > 0) {
            chunks.push(wordBuf.join(' '));
            wordBuf = [];
        }
    };

    for (const w of words) {
        if (estimateTokens(w) > maxSectionTokens) {
            flushWords();
            const codePoints = Array.from(w);
            let cpStart = 0;
            while (cpStart < codePoints.length) {
                let lo = 1;
                let hi = codePoints.length - cpStart;
                let best = 1;
                while (lo <= hi) {
                    const mid = Math.floor((lo + hi) / 2);
                    const slice = codePoints.slice(cpStart, cpStart + mid).join('');
                    if (estimateTokens(slice) <= maxSectionTokens) {
                        best = mid;
                        lo = mid + 1;
                    } else {
                        hi = mid - 1;
                    }
                }
                chunks.push(codePoints.slice(cpStart, cpStart + best).join(''));
                cpStart += best;
            }
            continue;
        }

        if (wordBuf.length > 0 && estimateTokens([...wordBuf, w].join(' ')) > maxSectionTokens) {
            flushWords();
        }
        wordBuf.push(w);
    }
    flushWords();
    return chunks;
}

/**
 * Splits a potentially long section body into paragraph/sentence-bounded sub-chunks
 * under `maxSectionTokens` so no single section blows out the token budget.
 */
function splitOversizedSectionBody(body, maxSectionTokens = 320) {
    const trimmed = body.trim();
    if (!trimmed) return [];
    if (estimateTokens(trimmed) <= maxSectionTokens) {
        return [trimmed];
    }

    const paragraphs = trimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    const chunks = [];
    let current = [];

    const flushCurrent = () => {
        if (current.length > 0) {
            chunks.push(current.join('\n\n'));
            current = [];
        }
    };

    for (const para of paragraphs) {
        const paraTokens = estimateTokens(para);
        if (paraTokens > maxSectionTokens) {
            flushCurrent();
            // Split oversized single paragraph by sentences (or lines for bullet lists).
            const units = para.includes('\n')
                ? para.split(/\n+/).map(u => u.trim()).filter(Boolean)
                : para.split(/(?<=[.!?])\s+/).map(u => u.trim()).filter(Boolean);
            let unitBuf = [];
            const sep = para.includes('\n') ? '\n' : ' ';
            for (const u of units) {
                if (estimateTokens(u) > maxSectionTokens) {
                    if (unitBuf.length > 0) {
                        chunks.push(unitBuf.join(sep));
                        unitBuf = [];
                    }
                    chunks.push(...splitOversizedUnitByWordsAndCodepoints(u, maxSectionTokens));
                    continue;
                }
                if (unitBuf.length > 0 && estimateTokens([...unitBuf, u].join(sep)) > maxSectionTokens) {
                    chunks.push(unitBuf.join(sep));
                    unitBuf = [];
                }
                unitBuf.push(u);
            }
            if (unitBuf.length > 0) chunks.push(unitBuf.join(sep));
            continue;
        }

        if (current.length > 0 && estimateTokens([...current, para].join('\n\n')) > maxSectionTokens) {
            flushCurrent();
        }
        current.push(para);
    }
    flushCurrent();
    return chunks;
}

/**
 * Splits a Markdown document into frontmatter + body.
 */
export function splitFrontmatter(rawContent, candidateHostDirs = []) {
    const normalized = String(rawContent ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
    if (!fmMatch) {
        return { frontmatter: {}, body: normalized };
    }
    if (fmMatch[1].trim() === '') {
        return { frontmatter: {}, body: normalized.slice(fmMatch[0].length) };
    }
    if (!looksLikeYamlBlock(fmMatch[1])) {
        return { frontmatter: {}, body: normalized };
    }

    const yamlParse = resolveYamlParser(candidateHostDirs);
    let frontmatter = null;
    try {
        const parsed = yamlParse(fmMatch[1]);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            frontmatter = parsed;
        } else {
            return { frontmatter: {}, body: normalized };
        }
    } catch {
        frontmatter = fallbackParseSimpleYaml(fmMatch[1]);
    }
    const body = normalized.slice(fmMatch[0].length);
    return { frontmatter, body };
}

function parseOptionalBooleanFlag(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'true' || lower === 'yes' || lower === 'on') return true;
        if (lower === 'false' || lower === 'no' || lower === 'off') return false;
    }
    return undefined;
}

const BOLD_HEADING_RE = /^\*\*([^*\n]{2,70})\*\*:?\s*$/;

const DECORATIVE_DIVIDER_LINE_RE = /^\s*(?:---+|___+|\*\*\*+|═{3,}|─{3,}|━{3,}|~{3,})\s*$/;

const SECTION_EDGE_DIVIDER_LINE_RE = /^(?:---+|═{3,}|─{3,}|━{3,})$/;

const BRACKET_SECTION_LINE_RE = /^\s*(?:\[([^[\]\n]{2,64})\]|【([^【】\n]{2,64})】):?\s*$/;

const XML_OPEN_TAG_LINE_RE = /^\s*<([A-Za-z][A-Za-z0-9_-]{1,39})>\s*$/;

const XML_CLOSE_TAG_LINE_RE = /^\s*<\/([A-Za-z][A-Za-z0-9_-]{1,39})>\s*$/;

const PLAIN_COLON_LABEL_LINE_RE = /^\s*([\p{Lu}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}][\p{L}\p{M}\p{N}_ &'/-]{1,39}):\s*$/u;

const DIALOGUE_QUOTE_START_RE = /^[\s>*-]*["“'‘「『]/;

const EXCLUDED_BRACKET_LABELS = new Set([
    'sic',
    'edit',
    'citation needed',
    'todo',
    'tbd',
    'wip',
    'redacted',
    'ooc',
]);

const EXCLUDED_XML_SECTION_TAGS = new Set([
    'a', 'abbr', 'article', 'aside', 'assistant', 'audio', 'b', 'blockquote', 'body', 'bot', 'br',
    'button', 'canvas', 'caption', 'center', 'char', 'charifnotgroup', 'cite', 'code', 'col',
    'colgroup', 'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt',
    'em', 'embed', 'end', 'end_of_turn', 'fieldset', 'figcaption', 'figure', 'font', 'footer',
    'form', 'group', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html',
    'human', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main',
    'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript', 'object', 'ol', 'optgroup',
    'option', 'output', 'p', 'param', 'picture', 'pre', 'progress', 'q', 'reasoning', 'rp', 'rt',
    'ruby', 's', 'samp', 'script', 'search', 'section', 'select', 'slot', 'small', 'source',
    'span', 'start', 'start_of_turn', 'strike', 'strong', 'style', 'sub', 'summary', 'sup', 'svg',
    'system', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'think',
    'thought', 'time', 'title', 'tr', 'track', 'tt', 'u', 'ul', 'user', 'var', 'video', 'wbr',
]);

export const SELECTIVE_LOGIC_VALUES = Object.freeze([
    'none',
    'and_any',
    'not_all',
    'not_any',
    'and_all',
]);

/**
 * Normalizes SillyTavern World Info `selectiveLogic` (`0..3` or string enum) into canonical
 * `'none' | 'and_any' | 'not_all' | 'not_any' | 'and_all'`. Always returns `'none'` when
 * `hasSecondaryKeys` is false so empty `secondary_keys` never disables an entry.
 */
export function normalizeSelectiveLogic(raw, hasSecondaryKeys = true) {
    if (!hasSecondaryKeys) return 'none';
    if (raw === undefined || raw === null || raw === false || raw === '') return 'none';
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const code = Math.trunc(raw);
        if (code === 0) return 'and_any';
        if (code === 1) return 'not_all';
        if (code === 2) return 'not_any';
        if (code === 3) return 'and_all';
        return 'and_any';
    }
    const clean = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!clean || clean === 'none' || clean === 'false' || clean === 'off') return 'none';
    if (clean === '0' || clean === 'and_any' || clean === 'any') return 'and_any';
    if (clean === '1' || clean === 'not_all') return 'not_all';
    if (clean === '2' || clean === 'not_any') return 'not_any';
    if (clean === '3' || clean === 'and_all' || clean === 'all') return 'and_all';
    return 'and_any';
}

export function extractSelectiveFrontmatterRule(frontmatter = {}) {
    const fm = (frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter)) ? frontmatter : {};
    const rawSecValues = [];
    let rawSelectiveLogic;
    for (const [key, val] of Object.entries(fm)) {
        const lowerKey = key.toLowerCase();
        if (lowerKey === 'secondary_keys' || lowerKey === 'secondarykeys' || lowerKey === 'keysecondary') {
            rawSecValues.push(...toSecondaryKeyStrings(val));
        } else if ((lowerKey === 'selective_logic' || lowerKey === 'selectivelogic') && rawSelectiveLogic === undefined) {
            rawSelectiveLogic = val;
        }
    }
    const secondaryKeys = dedupeStrings(rawSecValues);
    const selectiveLogic = normalizeSelectiveLogic(
        rawSelectiveLogic !== undefined ? rawSelectiveLogic : (secondaryKeys.length > 0 ? 'and_any' : 'none'),
        secondaryKeys.length > 0,
    );
    return { selectiveLogic, secondaryKeys };
}

function humanizeXmlSectionTag(rawTag) {
    return String(rawTag ?? '')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        .map(word => (/^[A-Z0-9]{2,}$/.test(word) ? word : `${word[0].toUpperCase()}${word.slice(1)}`))
        .join(' ');
}

function parseBoldHeadingCandidate(line) {
    const match = line.match(BOLD_HEADING_RE);
    if (!match) return null;
    const candidate = match[1].replace(/:\s*$/, '').trim();
    if (candidate.length < 2 || /[.!?]$/.test(candidate)) return null;
    return candidate;
}

function parseBracketHeadingCandidate(line) {
    const m = line.match(BRACKET_SECTION_LINE_RE);
    if (!m) return null;
    const inner = String(m[1] ?? m[2] ?? '').replace(/:\s*$/, '').trim();
    if (inner.length < 2 || inner.length > 64) return null;
    if (inner.startsWith('^') || inner.includes('::') || /[.!?]$/.test(inner)) return null;
    if (!/\p{L}/u.test(inner)) return null;
    if (EXCLUDED_BRACKET_LABELS.has(inner.toLowerCase())) return null;
    const words = inner.split(/\s+/).filter(Boolean);
    if (words.length > 7) return null;
    const firstLetterMatch = inner.match(/\p{L}/u);
    if (firstLetterMatch && /\p{Ll}/u.test(firstLetterMatch[0])) {
        return null;
    }
    return inner;
}

function scanNonMarkdownSectionStructure(lines) {
    const nonFenced = new Uint8Array(lines.length);
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    let hasAtxHeading = false;
    let boldCount = 0;

    const xmlStack = [];
    const xmlOpenByLine = new Map();
    const xmlCloseByLine = new Map();

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inFence) {
            const opened = parseFenceOpen(line);
            if (opened) {
                inFence = true;
                fenceChar = opened.char;
                fenceLen = opened.len;
                continue;
            }
            nonFenced[i] = 1;
            if (/^(#{1,4})\s+.+/.test(line)) {
                hasAtxHeading = true;
                continue;
            }
            if ((i === 0 || lines[i - 1].trim() === '') && parseBoldHeadingCandidate(line) !== null) {
                boldCount += 1;
            }
            const openMatch = line.match(XML_OPEN_TAG_LINE_RE);
            if (openMatch) {
                const rawTag = openMatch[1];
                const lowerTag = rawTag.toLowerCase();
                if (!EXCLUDED_XML_SECTION_TAGS.has(lowerTag)) {
                    xmlStack.push({ lineIndex: i, rawTag, lowerTag });
                }
                continue;
            }
            const closeMatch = line.match(XML_CLOSE_TAG_LINE_RE);
            if (closeMatch && xmlStack.length > 0) {
                const lowerClose = closeMatch[1].toLowerCase();
                let matchIdx = -1;
                for (let s = xmlStack.length - 1; s >= 0; s--) {
                    if (xmlStack[s].lowerTag === lowerClose) {
                        matchIdx = s;
                        break;
                    }
                }
                if (matchIdx >= 0) {
                    const openedTag = xmlStack[matchIdx];
                    xmlStack.length = matchIdx;
                    let hasInnerContent = false;
                    for (let k = openedTag.lineIndex + 1; k < i; k++) {
                        if (nonFenced[k] && lines[k].trim() !== '' && !XML_CLOSE_TAG_LINE_RE.test(lines[k])) {
                            hasInnerContent = true;
                            break;
                        }
                    }
                    if (hasInnerContent) {
                        xmlOpenByLine.set(openedTag.lineIndex, {
                            lowerTag: openedTag.lowerTag,
                            headingText: humanizeXmlSectionTag(openedTag.rawTag),
                            closeLineIndex: i,
                        });
                        xmlCloseByLine.set(i, openedTag.lowerTag);
                    }
                }
            }
        } else if (isFenceClose(line, fenceChar, fenceLen)) {
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
        }
    }

    const isBoundaryBefore = idx => {
        if (idx === 0) return true;
        const prev = lines[idx - 1];
        return prev.trim() === ''
            || DECORATIVE_DIVIDER_LINE_RE.test(prev)
            || xmlOpenByLine.has(idx - 1)
            || xmlCloseByLine.has(idx - 1);
    };

    const isEndedLineBefore = idx => {
        if (isBoundaryBefore(idx)) return true;
        const prev = lines[idx - 1];
        return /[.!?。！？…"”'’)\]}>]\s*$/u.test(prev)
            || /^\s*(?:[-*+]|\d+[.)])\s+/.test(prev)
            || /^[^:\n]{1,40}:\s+\S/.test(prev);
    };

    const allBracketCandidates = new Map();
    for (let i = 0; i < lines.length; i++) {
        if (!nonFenced[i] || xmlOpenByLine.has(i) || xmlCloseByLine.has(i)) continue;
        const cand = parseBracketHeadingCandidate(lines[i]);
        if (cand !== null) allBracketCandidates.set(i, cand);
    }

    const rawBracketByLine = new Map();
    for (const [i, cand] of allBracketCandidates.entries()) {
        if (isBoundaryBefore(i) || allBracketCandidates.size >= 2) {
            rawBracketByLine.set(i, cand);
        }
    }

    const bracketHeadingByLine = new Map();
    for (const [lineIdx, headingText] of rawBracketByLine.entries()) {
        let hasProse = false;
        for (let j = lineIdx + 1; j < lines.length; j++) {
            if (!nonFenced[j]) {
                hasProse = true;
                break;
            }
            const nxt = lines[j];
            if (nxt.trim() === '') continue;
            if (
                /^(#{1,4})\s+/.test(nxt)
                || DECORATIVE_DIVIDER_LINE_RE.test(nxt)
                || parseBoldHeadingCandidate(nxt) !== null
                || rawBracketByLine.has(j)
                || xmlOpenByLine.has(j)
                || xmlCloseByLine.has(j)
            ) {
                break;
            }
            hasProse = true;
            break;
        }
        if (hasProse) {
            bracketHeadingByLine.set(lineIdx, headingText);
        }
    }

    const plainHeadingByLine = new Map();
    if (!hasAtxHeading) {
        const rawPlainCandidates = [];
        const labelFreq = new Map();
        let dialogueStyleCount = 0;
        for (let i = 0; i < lines.length; i++) {
            if (!nonFenced[i] || xmlOpenByLine.has(i) || xmlCloseByLine.has(i) || bracketHeadingByLine.has(i)) {
                continue;
            }
            if (!isEndedLineBefore(i)) continue;
            const pm = lines[i].match(PLAIN_COLON_LABEL_LINE_RE);
            if (!pm) continue;
            const label = pm[1].trim();
            if (label.includes('::') || /[.!?]$/.test(label)) continue;
            const words = label.split(/\s+/).filter(Boolean);
            if (words.length > 4) continue;
            const normLabel = label.toLowerCase();
            labelFreq.set(normLabel, (labelFreq.get(normLabel) ?? 0) + 1);

            let firstNextLine = '';
            let firstNextIdx = -1;
            for (let j = i + 1; j < lines.length; j++) {
                if (!nonFenced[j]) {
                    firstNextLine = '__code__';
                    firstNextIdx = j;
                    break;
                }
                if (lines[j].trim() === '') continue;
                firstNextLine = lines[j];
                firstNextIdx = j;
                break;
            }
            if (!firstNextLine) continue;
            if (DIALOGUE_QUOTE_START_RE.test(firstNextLine)) {
                dialogueStyleCount += 1;
                continue;
            }
            if (
                firstNextLine !== '__code__'
                && (
                    /^(#{1,4})\s+/.test(firstNextLine)
                    || DECORATIVE_DIVIDER_LINE_RE.test(firstNextLine)
                    || parseBoldHeadingCandidate(firstNextLine) !== null
                    || bracketHeadingByLine.has(firstNextIdx)
                    || xmlOpenByLine.has(firstNextIdx)
                    || xmlCloseByLine.has(firstNextIdx)
                    || PLAIN_COLON_LABEL_LINE_RE.test(firstNextLine)
                )
            ) {
                continue;
            }
            rawPlainCandidates.push({ lineIdx: i, label, normLabel });
        }

        const uniqueValidPlain = rawPlainCandidates.filter(c => (labelFreq.get(c.normLabel) ?? 0) === 1);
        const otherHeadingCount = bracketHeadingByLine.size + boldCount + xmlOpenByLine.size;
        const allowPlainLabels =
            dialogueStyleCount < uniqueValidPlain.length
            && (uniqueValidPlain.length >= 2 || (uniqueValidPlain.length >= 1 && otherHeadingCount >= 1));
        if (allowPlainLabels) {
            for (const item of uniqueValidPlain) {
                plainHeadingByLine.set(item.lineIdx, item.label);
            }
        }
    }

    return {
        xmlOpenByLine,
        xmlCloseByLine,
        bracketHeadingByLine,
        plainHeadingByLine,
    };
}

function splitBodyIntoSections(body, title, outMeta = null) {
    const lines = String(body ?? '').split('\n');
    const nonMd = scanNonMarkdownSectionStructure(lines);
    const rawSections = [];
    const headingStack = [];
    let currentBuf = [];
    let pendingHeadingLines = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    const flushSection = () => {
        let startIdx = 0;
        let endIdx = currentBuf.length;
        while (startIdx < endIdx) {
            const t = currentBuf[startIdx].trim();
            if (!t || SECTION_EDGE_DIVIDER_LINE_RE.test(t)) startIdx += 1;
            else break;
        }
        while (endIdx > startIdx) {
            const t = currentBuf[endIdx - 1].trim();
            if (!t || SECTION_EDGE_DIVIDER_LINE_RE.test(t)) endIdx -= 1;
            else break;
        }
        const text = startIdx < endIdx ? currentBuf.slice(startIdx, endIdx).join('\n').trim() : '';
        currentBuf = [];
        if (!text) return;

        const pathParts = headingStack.map(h => h.text);
        if (pathParts.length === 0 || pathParts[0].toLowerCase() !== title.toLowerCase()) {
            pathParts.unshift(title);
        }
        if (pathParts.length === 1) {
            pathParts.push('Overview');
        }
        rawSections.push({
            headingPath: pathParts.join(' > '),
            body: text,
            headingLines: pendingHeadingLines,
        });
        pendingHeadingLines = [];
    };

    const pushImplicitHeading = (headingText, rawLine) => {
        flushSection();
        pendingHeadingLines.push(rawLine);
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].isImplicit) {
            headingStack.pop();
        }
        const activeBaseLevel = headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 0;
        const implicitLevel = activeBaseLevel === 0 ? 2 : Math.min(4, activeBaseLevel + 1);
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= implicitLevel && headingStack[headingStack.length - 1].isImplicit) {
            headingStack.pop();
        }
        headingStack.push({ level: implicitLevel, text: headingText, isImplicit: true, xmlTag: null });
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inFence) {
            const opened = parseFenceOpen(line);
            if (opened) {
                inFence = true;
                fenceChar = opened.char;
                fenceLen = opened.len;
                currentBuf.push(line);
                continue;
            }
        } else {
            currentBuf.push(line);
            if (isFenceClose(line, fenceChar, fenceLen)) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
            continue;
        }

        if (!inFence) {
            const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
            if (hMatch) {
                flushSection();
                pendingHeadingLines.push(line);
                const level = hMatch[1].length;
                const headingText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
                while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
                    headingStack.pop();
                }
                headingStack.push({ level, text: headingText, isImplicit: false, xmlTag: null });
                continue;
            }

            const xmlOpened = nonMd.xmlOpenByLine.get(i);
            if (xmlOpened) {
                flushSection();
                pendingHeadingLines.push(line);
                while (headingStack.length > 0 && headingStack[headingStack.length - 1].isImplicit) {
                    headingStack.pop();
                }
                const parentLevel = headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 1;
                const nextLevel = Math.min(4, Math.max(2, parentLevel + 1));
                headingStack.push({
                    level: nextLevel,
                    text: xmlOpened.headingText,
                    isImplicit: false,
                    xmlTag: xmlOpened.lowerTag,
                });
                continue;
            }

            const xmlClosedTag = nonMd.xmlCloseByLine.get(i);
            if (xmlClosedTag) {
                flushSection();
                while (headingStack.length > 0 && headingStack[headingStack.length - 1].isImplicit) {
                    headingStack.pop();
                }
                for (let s = headingStack.length - 1; s >= 0; s--) {
                    if (headingStack[s].xmlTag === xmlClosedTag) {
                        headingStack.length = s;
                        break;
                    }
                }
                continue;
            }

            const bracketHeading = nonMd.bracketHeadingByLine.get(i);
            if (bracketHeading !== undefined) {
                pushImplicitHeading(bracketHeading, line);
                continue;
            }

            const plainHeading = nonMd.plainHeadingByLine.get(i);
            if (plainHeading !== undefined) {
                pushImplicitHeading(plainHeading, line);
                continue;
            }

            if (i === 0 || lines[i - 1].trim() === '' || DECORATIVE_DIVIDER_LINE_RE.test(lines[i - 1])) {
                const boldCandidate = parseBoldHeadingCandidate(line);
                if (boldCandidate !== null) {
                    let hasFollowingProse = false;
                    for (let j = i + 1; j < lines.length; j++) {
                        const nextLine = lines[j];
                        if (nextLine.trim() === '') continue;
                        if (
                            /^(#{1,4})\s+/.test(nextLine)
                            || DECORATIVE_DIVIDER_LINE_RE.test(nextLine)
                            || parseBoldHeadingCandidate(nextLine) !== null
                            || nonMd.bracketHeadingByLine.has(j)
                            || nonMd.plainHeadingByLine.has(j)
                            || nonMd.xmlOpenByLine.has(j)
                            || nonMd.xmlCloseByLine.has(j)
                        ) {
                            break;
                        }
                        hasFollowingProse = true;
                        break;
                    }
                    if (hasFollowingProse) {
                        pushImplicitHeading(boldCandidate, line);
                        continue;
                    }
                }
            }
        }
        currentBuf.push(line);
    }
    flushSection();
    if (outMeta && typeof outMeta === 'object') {
        outMeta.trailingHeadingLines = pendingHeadingLines;
    }
    return rawSections;
}

const CANONICAL_FRONTMATTER_KEYS = new Set([
    'id', 'title', 'type', 'visibility', 'secret',
    'known_by', 'knownby', 'witnesses',
    'aliases', 'alias', 'tags', 'tag',
    'summary', 'rag', 'enabled', 'draft',
    'constant', 'always', 'pinned',
]);

const FRONTMATTER_NON_RELATION_KEYS = new Set([
    'selective_logic',
    'selectivelogic',
    'secondary_keys',
    'secondarykeys',
    'keysecondary',
]);

const PURE_WIKILINK_RE = /^\[\[([^\[\]\n]+)\]\]$/;

function extractPureWikilinkTargets(value) {
    if (typeof value === 'string') {
        const m = value.trim().match(PURE_WIKILINK_RE);
        if (!m) return null;
        const inner = m[1].trim();
        return inner ? [inner] : null;
    }
    if (Array.isArray(value) && value.length > 0) {
        const targets = [];
        for (const item of value) {
            if (typeof item !== 'string') return null;
            const m = item.trim().match(PURE_WIKILINK_RE);
            if (!m) return null;
            const inner = m[1].trim();
            if (!inner) return null;
            targets.push(inner);
        }
        return targets;
    }
    return null;
}

function isLikelyMarkdownHorizontalRuleBlock(innerText) {
    const lines = String(innerText ?? '').split('\n');
    const firstNonEmptyIdx = lines.findIndex(l => l.trim() !== '');
    if (firstNonEmptyIdx === -1) return false;
    const firstNonEmpty = lines[firstNonEmptyIdx].trim();
    if (/^#{1,6}\s+/.test(firstNonEmpty)) return true;
    if (firstNonEmptyIdx > 0 && !looksLikeYamlBlock(innerText)) return true;
    return false;
}

function looksLikeUnclosedFrontmatter(afterOpen) {
    const lines = String(afterOpen ?? '').split('\n');
    for (const rawLine of lines) {
        const line = stripYamlComment(rawLine).trim();
        if (!line) continue;
        if (/^(?:[A-Za-z0-9_.-]+|"[^"\n]+"|'[^'\n]+')\s*:/.test(line)) {
            return true;
        }
        if (/^["']/.test(line)) {
            return true;
        }
        if (line.startsWith('[') || line.startsWith('{')) {
            return true;
        }
    }
    try {
        fallbackParseYamlStrict(afterOpen);
    } catch (err) {
        if (/Unclosed|Unterminated/i.test(err?.message ?? '')) {
            return true;
        }
    }
    return false;
}

/**
 * Inspects a Markdown note losslessly without throwing on malformed YAML.
 * Separates canonical properties, frontmatter `[[wikilink]]` relations, `extraProperties`,
 * and retriever section/token telemetry.
 */
export function inspectMarkdownNote({
    relPath = 'note.md',
    content = '',
    maxSectionTokens = 320,
    candidateHostDirs = [],
} = {}) {
    const cleanRelPath = String(relPath ?? 'note.md').replace(/\\/g, '/').replace(/^\/+/, '');
    const fileStem = path.basename(cleanRelPath, path.extname(cleanRelPath));
    const normalized = String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    let hasFrontmatter = false;
    let yamlValid = true;
    let yamlError = null;
    let frontmatterText = '';
    let frontmatter = {};
    let body = normalized;

    const emptyFmMatch = normalized.match(/^---\n---(?:\n|$)/);
    const fmMatch = emptyFmMatch ? null : normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);

    if (emptyFmMatch) {
        hasFrontmatter = true;
        frontmatterText = '';
        body = normalized.slice(emptyFmMatch[0].length);
    } else if (fmMatch && !isLikelyMarkdownHorizontalRuleBlock(fmMatch[1])) {
        hasFrontmatter = true;
        frontmatterText = fmMatch[1];
        body = normalized.slice(fmMatch[0].length);
        if (frontmatterText.trim()) {
            try {
                const parsedFm = resolveYamlEngine(candidateHostDirs).parse(frontmatterText);
                if (parsedFm !== null && typeof parsedFm === 'object' && !Array.isArray(parsedFm)) {
                    frontmatter = parsedFm;
                } else {
                    yamlValid = false;
                    yamlError = 'YAML frontmatter must be a key-value mapping object.';
                }
            } catch (err) {
                yamlValid = false;
                yamlError = err?.message || 'Invalid YAML frontmatter.';
            }
        }
    } else if (!fmMatch && normalized.startsWith('---\n')) {
        const afterOpen = normalized.slice(4);
        if (looksLikeUnclosedFrontmatter(afterOpen)) {
            hasFrontmatter = true;
            yamlValid = false;
            yamlError = 'Unclosed YAML frontmatter (missing closing ---).';
            frontmatterText = afterOpen;
            body = '';
        }
    }

    const rawId = frontmatter.id != null ? String(frontmatter.id) : '';
    const rawTitle = frontmatter.title != null ? String(frontmatter.title) : '';
    const type = String(frontmatter.type ?? 'note').trim().toLowerCase() || 'note';

    const knownBy = dedupeStrings([
        ...toStringList(frontmatter.known_by),
        ...toStringList(frontmatter.knownBy),
        ...toStringList(frontmatter.witnesses),
    ].map(unwrapWikilinkTarget)).filter(k => k.toLowerCase() !== 'public');

    const rawVis = String(frontmatter.visibility ?? '').trim().toLowerCase();
    const isSecretFlag = frontmatter.secret === true || rawVis === 'secret' || rawVis === 'private';
    const visibility = isSecretFlag || (knownBy.length > 0 && rawVis !== 'public') ? 'secret' : 'public';

    const aliases = dedupeStrings([
        ...toStringList(frontmatter.aliases),
        ...toStringList(frontmatter.alias),
    ].map(unwrapWikilinkText));

    const tags = dedupeStrings([
        ...toStringList(frontmatter.tags),
        ...toStringList(frontmatter.tag),
    ].map(t => t.replace(/^#+/, '').trim()));

    const summary = frontmatter.summary != null ? String(frontmatter.summary) : '';

    const ragFlag = parseOptionalBooleanFlag(frontmatter.rag);
    const enabledFlag = parseOptionalBooleanFlag(frontmatter.enabled);
    const draftFlag = parseOptionalBooleanFlag(frontmatter.draft);
    const rag = !(ragFlag === false || enabledFlag === false || draftFlag === true);

    const constantFlag =
        parseOptionalBooleanFlag(frontmatter.constant) ??
        parseOptionalBooleanFlag(frontmatter.always) ??
        parseOptionalBooleanFlag(frontmatter.pinned);
    const constant = Boolean(constantFlag === true);

    const { selectiveLogic, secondaryKeys } = extractSelectiveFrontmatterRule(frontmatter);

    const relations = [];
    const extraProperties = {};
    for (const [key, val] of Object.entries(frontmatter)) {
        const lowerKey = key.toLowerCase();
        if (CANONICAL_FRONTMATTER_KEYS.has(lowerKey)) continue;
        const pureTargets = FRONTMATTER_NON_RELATION_KEYS.has(lowerKey) ? null : extractPureWikilinkTargets(val);
        if (pureTargets) {
            for (const target of pureTargets) {
                relations.push({ predicate: key, target });
            }
        } else {
            setSafeProperty(extraProperties, key, val);
        }
    }
    const extraKeys = Object.keys(extraProperties);

    let sections = [];
    let totalTokens = 0;
    if (body.trim() !== '') {
        const bodyWithoutFences = maskFencedCodeBlocks(body);
        const h1Match = bodyWithoutFences.match(/^#\s+(.+?)\s*$/m);
        const effectiveTitle = String(rawTitle || h1Match?.[1] || fileStem).trim() || fileStem;
        const rawSections = splitBodyIntoSections(body, effectiveTitle);
        for (const sec of rawSections) {
            const subBodies = splitOversizedSectionBody(sec.body, maxSectionTokens);
            const isOversizedSplit = subBodies.length > 1;
            subBodies.forEach((subBody, idx) => {
                const headingPath = isOversizedSplit
                    ? `${sec.headingPath} (Part ${idx + 1})`
                    : sec.headingPath;
                const tokenEstimate = estimateTokens(subBody);
                sections.push({
                    headingPath,
                    tokenEstimate,
                    isOversizedSplit,
                });
                totalTokens += tokenEstimate;
            });
        }
    }

    return {
        hasFrontmatter,
        yamlValid,
        yamlError,
        frontmatterText,
        properties: {
            id: rawId,
            title: rawTitle,
            type,
            visibility,
            knownBy,
            aliases,
            tags,
            summary,
            rag,
            constant,
            selectiveLogic,
            secondaryKeys,
            relations,
            extraProperties,
            extraKeys,
        },
        body,
        sections,
        totalTokens,
    };
}

/**
 * Composes a Markdown note from structured properties + body while preserving `id` and
 * unknown `extraProperties` losslessly and omitting boilerplate YAML on plain notes.
 */
export function composeMarkdownNote({
    existingRawContent = '',
    properties = {},
    body = '',
    candidateHostDirs = [],
} = {}) {
    const existing = inspectMarkdownNote({
        content: existingRawContent,
        candidateHostDirs,
    });
    const normalizedBody = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    const props = (properties && typeof properties === 'object' && !Array.isArray(properties)) ? properties : {};
    const effectiveId = props.id !== undefined ? String(props.id ?? '').trim() : String(existing.properties.id ?? '').trim();
    const title = String(props.title ?? '').trim();
    const rawType = String(props.type ?? '').trim().toLowerCase();
    const type = rawType || 'note';
    const rawVis = String(props.visibility ?? '').trim().toLowerCase();
    const visibility = rawVis === 'secret' ? 'secret' : 'public';
    const knownBy = dedupeStrings(toStringList(props.knownBy).map(unwrapWikilinkTarget))
        .filter(k => k.toLowerCase() !== 'public');
    const aliases = dedupeStrings(toStringList(props.aliases));
    const tags = dedupeStrings(toStringList(props.tags).map(t => t.replace(/^#+/, '').trim()));
    const summary = String(props.summary ?? '').trim();
    const rag = props.rag !== false;
    const constant = props.constant === true;

    const rawRelations = Array.isArray(props.relations) ? props.relations : [];
    const groupedRelations = new Map();
    for (const rel of rawRelations) {
        if (!rel || typeof rel !== 'object') continue;
        const pred = String(rel.predicate ?? '').trim();
        const predLower = pred.toLowerCase();
        if (!pred || CANONICAL_FRONTMATTER_KEYS.has(predLower) || FRONTMATTER_NON_RELATION_KEYS.has(predLower)) continue;
        let cleanTarget = String(rel.target ?? '').trim();
        while (cleanTarget.startsWith('[[')) cleanTarget = cleanTarget.slice(2);
        while (cleanTarget.endsWith(']]')) cleanTarget = cleanTarget.slice(0, -2);
        cleanTarget = cleanTarget.trim();
        if (!cleanTarget) continue;
        const wrapped = `[[${cleanTarget}]]`;
        if (!groupedRelations.has(pred)) groupedRelations.set(pred, []);
        const list = groupedRelations.get(pred);
        if (!list.includes(wrapped)) list.push(wrapped);
    }

    const effectiveExtra = isPlainYamlObject(props.extraProperties)
        ? props.extraProperties
        : existing.properties.extraProperties;

    const hasNoExtraProps = Object.entries(effectiveExtra ?? {}).every(([k, v]) => (
        v === undefined || CANONICAL_FRONTMATTER_KEYS.has(k.toLowerCase()) || groupedRelations.has(k)
    ));

    const isDefaultOnly =
        !effectiveId
        && !title
        && (!rawType || type === 'note')
        && (!rawVis || visibility === 'public')
        && knownBy.length === 0
        && aliases.length === 0
        && tags.length === 0
        && groupedRelations.size === 0
        && !summary
        && rag === true
        && constant === false
        && hasNoExtraProps;

    if (existing.hasFrontmatter === false && isDefaultOnly) {
        return {
            content: normalizedBody,
            parsed: inspectMarkdownNote({ content: normalizedBody, candidateHostDirs }),
        };
    }

    const fmObj = {};
    if (effectiveId) fmObj.id = effectiveId;
    if (title) fmObj.title = title;
    if (type && type !== 'note') fmObj.type = type;
    if (visibility === 'secret' || knownBy.length > 0) fmObj.visibility = visibility;
    if (knownBy.length > 0) fmObj.known_by = knownBy;
    if (aliases.length > 0) fmObj.aliases = aliases;
    if (tags.length > 0) fmObj.tags = tags;

    for (const [pred, targets] of groupedRelations.entries()) {
        setSafeProperty(fmObj, pred, targets.length === 1 ? targets[0] : targets);
    }

    if (summary) fmObj.summary = summary;
    if (rag === false) fmObj.rag = false;
    if (constant === true) fmObj.constant = true;

    for (const [k, v] of Object.entries(effectiveExtra ?? {})) {
        if (v === undefined) continue;
        if (CANONICAL_FRONTMATTER_KEYS.has(k.toLowerCase())) continue;
        if (Object.prototype.hasOwnProperty.call(fmObj, k)) continue;
        setSafeProperty(fmObj, k, v);
    }

    if (Object.keys(fmObj).length === 0) {
        return {
            content: normalizedBody,
            parsed: inspectMarkdownNote({ content: normalizedBody, candidateHostDirs }),
        };
    }

    const yamlBody = resolveYamlEngine(candidateHostDirs).stringify(fmObj).trimEnd();
    let content;
    if (!normalizedBody) {
        content = `---\n${yamlBody}\n---\n`;
    } else if (normalizedBody.startsWith('\n')) {
        content = `---\n${yamlBody}\n---\n${normalizedBody}`;
    } else {
        content = `---\n${yamlBody}\n---\n\n${normalizedBody}`;
    }

    return {
        content,
        parsed: inspectMarkdownNote({ content, candidateHostDirs }),
    };
}

/**
 * Parses a single Obsidian `.md` file into a canonical page record, contextualized
 * sections, and outgoing `[[wikilink]]` edges.
 */
export function parseMarkdownNote({
    relPath,
    content,
    maxSectionTokens = 320,
    candidateHostDirs = [],
}) {
    const cleanRelPath = String(relPath ?? 'note.md').replace(/\\/g, '/').replace(/^\/+/, '');
    const fileStem = path.basename(cleanRelPath, path.extname(cleanRelPath));
    const { frontmatter, body } = splitFrontmatter(content, candidateHostDirs);

    const bodyWithoutFences = maskFencedCodeBlocks(body);
    const h1Match = bodyWithoutFences.match(/^#\s+(.+?)\s*$/m);
    const title = String(frontmatter.title ?? h1Match?.[1] ?? fileStem).trim() || fileStem;
    const pageId = frontmatter.id ? slugifyId(frontmatter.id) : slugifyId(cleanRelPath);
    const entityType = String(frontmatter.type ?? 'note').trim().toLowerCase() || 'note';

    const rawAliases = [
        ...toStringList(frontmatter.aliases),
        ...toStringList(frontmatter.alias),
    ].map(unwrapWikilinkText);
    if (slugifyId(fileStem) !== slugifyId(title)) {
        rawAliases.push(fileStem);
    }
    const aliases = dedupeStrings(rawAliases).filter(a => a.toLowerCase() !== title.toLowerCase());

    const tags = dedupeStrings([
        ...toStringList(frontmatter.tags),
        ...toStringList(frontmatter.tag),
    ].map(t => t.replace(/^#+/, '').trim()));

    const knownBy = dedupeStrings([
        ...toStringList(frontmatter.known_by),
        ...toStringList(frontmatter.knownBy),
        ...toStringList(frontmatter.witnesses),
    ].map(unwrapWikilinkTarget)).filter(k => k.toLowerCase() !== 'public');

    const rawVis = String(frontmatter.visibility ?? '').trim().toLowerCase();
    const isSecretFlag = frontmatter.secret === true || rawVis === 'secret' || rawVis === 'private';
    const visibility = isSecretFlag || (knownBy.length > 0 && rawVis !== 'public') ? 'secret' : 'public';

    const ragFlag = parseOptionalBooleanFlag(frontmatter.rag);
    const enabledFlag = parseOptionalBooleanFlag(frontmatter.enabled);
    const draftFlag = parseOptionalBooleanFlag(frontmatter.draft);
    const ragEnabled = !(ragFlag === false || enabledFlag === false || draftFlag === true);

    const constantFlag =
        parseOptionalBooleanFlag(frontmatter.constant) ??
        parseOptionalBooleanFlag(frontmatter.always) ??
        parseOptionalBooleanFlag(frontmatter.pinned);
    const constant = Boolean(constantFlag === true);

    const { selectiveLogic, secondaryKeys } = extractSelectiveFrontmatterRule(frontmatter);

    const sectionMeta = { trailingHeadingLines: [] };
    const rawSections = splitBodyIntoSections(body, title, sectionMeta);

    // Derive leadSummary from YAML `summary` or the first real prose paragraph across sections.
    let leadSummary = typeof frontmatter.summary === 'string' ? frontmatter.summary.trim() : '';
    if (!leadSummary) {
        for (const sec of rawSections) {
            const candidate = extractSummaryFromMarkdown(sec.body, {
                fallback: '',
                maxWords: 52,
                title,
                aliases,
            });
            if (candidate) {
                leadSummary = candidate;
                break;
            }
        }
    }
    if (!leadSummary) {
        leadSummary = `${title} (${entityType})`;
    }

    // Build contextualized sections (sub-chunking oversized sections cleanly).
    const aliasesHeader = aliases.length > 0 ? ` | Aliases: ${aliases.join(', ')}` : '';
    const tagsHeader = tags.length > 0 ? ` | Tags: ${tags.join(', ')}` : '';
    const sections = [];
    let ord = 0;

    const effectiveRawSections = rawSections.length > 0
        ? rawSections
        : [{ headingPath: `${title} > Overview`, body: leadSummary, headingLines: [] }];

    const sectionGroups = [];
    for (const sec of effectiveRawSections) {
        const baseOrd = ord;
        const subBodies = splitOversizedSectionBody(sec.body, maxSectionTokens);
        subBodies.forEach((subBody, idx) => {
            const headingPath = subBodies.length > 1
                ? `${sec.headingPath} (Part ${idx + 1})`
                : sec.headingPath;
            const contextHeader = `[Entity: ${title} | Type: ${entityType}${aliasesHeader}${tagsHeader} | Section: ${headingPath}]`;
            sections.push({
                sectionId: `${pageId}#${ord}`,
                sectionOrd: ord,
                headingPath,
                contextHeader,
                embeddingInput: `${contextHeader}\n${subBody}`,
                rawBody: subBody,
                tokenEstimate: estimateTokens(subBody),
            });
            ord += 1;
        });
        if (rawSections.length > 0) {
            sectionGroups.push({
                baseOrd,
                headingLines: sec.headingLines ?? [],
                fullBody: sec.body,
                subBodies,
            });
        }
    }

    const links = extractLinksFromNote(frontmatter, body, {
        sectionGroups,
        trailingHeadingLines: sectionMeta.trailingHeadingLines,
    });

    return {
        pageId,
        relPath: cleanRelPath,
        title,
        entityType,
        aliases,
        tags,
        visibility,
        knownBy,
        ragEnabled,
        constant,
        selectiveLogic,
        secondaryKeys,
        leadSummary,
        sections,
        links,
    };
}

const PARSER_CJK_SCRIPT_RE = UNSPACED_OR_CJK_SCRIPT_RE;

/**
 * Setting-agnostic ultra-broad single-word English common nouns / booleans that community
 * SillyTavern lorebooks frequently stuff into glossary/mechanics `key` arrays. Kept out of
 * unconditional secondary `aliases:` and `autoLink` when `normKey !== normTitle`, and
 * withheld from unconditional `sections_fts.aliases` when gated by positive `selective_logic`.
 */
export const GENERIC_SINGLE_WORD_LOREBOOK_KEYS = new Set([
    'air', 'all', 'any', 'area', 'arm', 'arms', 'art', 'attack', 'back', 'bad', 'battle', 'bed',
    'blood', 'body', 'book', 'boy', 'boys', 'child', 'children', 'city', 'class', 'clothes',
    'coin', 'coins', 'cold', 'combat', 'copper', 'country', 'currency', 'dark', 'day', 'days',
    'dead', 'death', 'door', 'drink', 'earth', 'east', 'end', 'enemy', 'energy', 'evil', 'eye',
    'eyes', 'face', 'fact', 'facts', 'false', 'family', 'father', 'fear', 'fight', 'fire', 'food',
    'force', 'forest', 'friend', 'friends', 'game', 'girl', 'girls', 'god', 'gods', 'gold', 'good',
    'ground', 'group', 'guild', 'hair', 'hand', 'hands', 'head', 'heart', 'heat', 'help', 'hidden',
    'high', 'history', 'home', 'horse', 'hot', 'hour', 'hours', 'house', 'human', 'humans', 'ice',
    'info', 'information', 'iron', 'item', 'items', 'job', 'king', 'kingdom', 'knowledge', 'lady',
    'land', 'language', 'law', 'laws', 'level', 'life', 'light', 'line', 'list', 'local', 'lord',
    'lore', 'love', 'low', 'magic', 'magical', 'man', 'mana', 'map', 'market', 'master', 'matter',
    'men', 'metal', 'mind', 'money', 'month', 'months', 'moon', 'mother', 'mountain', 'name',
    'nation', 'nature', 'new', 'night', 'no', 'none', 'north', 'note', 'notes', 'null', 'number',
    'old', 'order', 'other', 'part', 'party', 'past', 'path', 'people', 'person', 'place', 'plan',
    'plant', 'plants', 'player', 'point', 'power', 'price', 'queen', 'quest', 'race', 'rain',
    'rank', 'real', 'realm', 'region', 'rest', 'right', 'river', 'road', 'rock', 'role', 'room',
    'rule', 'rules', 'sea', 'season', 'secret', 'secrets', 'self', 'sex', 'shadow', 'ship', 'side',
    'silver', 'skill', 'skills', 'sky', 'sleep', 'snow', 'soil', 'soul', 'sound', 'south', 'space',
    'spell', 'spells', 'spirit', 'start', 'stat', 'state', 'stats', 'status', 'steel', 'stone',
    'story', 'street', 'strength', 'sun', 'sword', 'system', 'team', 'term', 'terms', 'thing',
    'things', 'time', 'title', 'tool', 'town', 'trade', 'tree', 'trees', 'true', 'truth', 'turn',
    'type', 'unit', 'use', 'user', 'value', 'village', 'voice', 'wall', 'war', 'water', 'way',
    'weapon', 'weapons', 'weather', 'week', 'weeks', 'west', 'wind', 'winter', 'woman', 'women',
    'wood', 'woods', 'word', 'words', 'work', 'world', 'year', 'years', 'yes',
]);

export function isGenericSingleWordTriggerKey(rawTerm) {
    const clean = String(rawTerm ?? '').normalize('NFC').trim().toLowerCase();
    if (!clean || /\s/.test(clean) || PARSER_CJK_SCRIPT_RE.test(clean)) return false;
    return GENERIC_SINGLE_WORD_LOREBOOK_KEYS.has(clean);
}

export function getFtsIndexableAliases(page) {
    const aliases = Array.isArray(page?.aliases) ? page.aliases : [];
    if (aliases.length === 0) return [];
    const logic = page?.selectiveLogic ?? 'none';
    const secKeys = Array.isArray(page?.secondaryKeys) ? page.secondaryKeys : [];
    if ((logic === 'and_any' || logic === 'and_all') && secKeys.length > 0) {
        return aliases.filter(a => !isGenericSingleWordTriggerKey(a));
    }
    return aliases;
}

/**
 * RavenVault UI: Zero-dependency client Markdown & strict YAML mirror (`v2.4`).
 */

export function splitYamlTrailingCommentClient(val) {
    const str = String(val ?? '');
    if (!str) return { main: '', comment: '' };
    const trimmedLead = str.trimStart();
    if (trimmedLead.startsWith('"') || trimmedLead.startsWith('\'')) {
        const quote = trimmedLead[0];
        const quoteIdx = str.indexOf(quote);
        let escaped = false;
        let closeIdx = -1;
        for (let i = quoteIdx + 1; i < str.length; i += 1) {
            const ch = str[i];
            if (quote === '"' && ch === '\\' && !escaped) {
                escaped = true;
                continue;
            }
            if (ch === quote && !escaped) {
                closeIdx = i;
                break;
            }
            escaped = false;
        }
        if (closeIdx >= 0) {
            const rest = str.slice(closeIdx + 1);
            const cMatch = rest.match(/^(\s*#.*)$/);
            if (cMatch) {
                return { main: str.slice(0, closeIdx + 1), comment: cMatch[1] };
            }
        }
        return { main: str, comment: '' };
    }
    const cMatch = str.match(/^(.*?)(\s+#.*)$/);
    if (cMatch) {
        return { main: cMatch[1], comment: cMatch[2] };
    }
    return { main: str, comment: '' };
}

export const CLIENT_CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export const CLIENT_BOLD_HEADING_RE = /^\*\*([^*\n]{2,70})\*\*:?\s*$/;

export const CLIENT_CANONICAL_KEYS = new Set([
    'id', 'title', 'type', 'visibility', 'secret',
    'known_by', 'knownby', 'witnesses',
    'aliases', 'alias', 'tags', 'tag',
    'summary', 'rag', 'enabled', 'draft',
    'constant', 'always', 'pinned',
]);

export const CLIENT_NON_RELATION_KEYS = new Set([
    'selective_logic',
    'selectivelogic',
    'secondary_keys',
    'secondarykeys',
    'keysecondary',
]);

export const CLIENT_RESERVED_COMPOSE_KEYS = new Set([
    'id', 'title', 'type', 'visibility', 'known_by',
    'aliases', 'tags', 'summary', 'rag', 'constant',
]);

export function estimateTokensClient(text) {
    const str = String(text ?? '').trim();
    if (!str) return 0;
    const cjkMatches = str.match(CLIENT_CJK_SCRIPT_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const cjkTokens = Math.ceil(cjkCount * 1.5);
    const nonCjkText = cjkCount > 0 ? str.replace(CLIENT_CJK_SCRIPT_RE, '').trim() : str;
    if (!nonCjkText) return cjkTokens;
    const charEstimate = Math.ceil(nonCjkText.length / 3.8);
    const words = nonCjkText.split(/\s+/).length;
    const wordEstimate = Math.ceil(words * 1.35);
    return cjkTokens + Math.max(charEstimate, wordEstimate);
}

export function normalizeLookupKeyClient(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/^\[\[|\]\]$/g, '')
        .split('|')[0]
        .split('#')[0]
        .trim()
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/\.md$/i, '')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

export function unwrapWikilinkTargetClient(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]$/);
    if (!m) return str;
    return m[1].trim();
}

export function unwrapWikilinkTextClient(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]$/);
    if (!m) return str;
    return (m[2] ?? m[1]).trim();
}

export function toStringListClient(value) {
    if (Array.isArray(value)) {
        return value.flatMap(v => (v == null ? [] : [String(v).trim()])).filter(Boolean);
    }
    if (typeof value === 'string' && value.trim()) {
        return [value.trim()];
    }
    return [];
}

export function dedupeStringsClient(items) {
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

export function setSafePropertyClient(target, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(target, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
        return;
    }
    target[key] = value;
}

export function stripYamlCommentClient(rawLine) {
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < rawLine.length; i += 1) {
        const ch = rawLine[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"' && (inDouble || i === 0 || /[\s:\[,{]/.test(rawLine[i - 1]))) {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && rawLine[i + 1] === "'") {
                i += 1;
                continue;
            }
            if (inSingle || i === 0 || /[\s:\[,{]/.test(rawLine[i - 1])) {
                inSingle = !inSingle;
            }
            continue;
        }
        if (!inSingle && !inDouble && ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
            return rawLine.slice(0, i);
        }
    }
    return rawLine;
}

export function unescapeDoubleQuotedClient(inner) {
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        const next = inner[i + 1];
        if (next === undefined) {
            throw new Error('Trailing escape in double-quoted YAML string.');
        }
        i += 1;
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '\\') out += '\\';
        else if (next === '"') out += '"';
        else out += next;
    }
    return out;
}

export function parseQuotedScalarClient(raw, lineNo) {
    const trimmed = raw.trim();
    const quote = trimmed[0];
    let escaped = false;
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (quote === '"') {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === '\\') {
                escaped = true;
                continue;
            }
            if (ch === '"') {
                endIdx = i;
                break;
            }
        } else {
            if (ch === "'") {
                if (trimmed[i + 1] === "'") {
                    i += 1;
                    continue;
                }
                endIdx = i;
                break;
            }
        }
    }
    if (endIdx === -1 || endIdx !== trimmed.length - 1) {
        throw new Error(`Malformed quoted YAML scalar on line ${lineNo}.`);
    }
    const inner = trimmed.slice(1, -1);
    return quote === '"'
        ? unescapeDoubleQuotedClient(inner)
        : inner.replace(/''/g, "'");
}

export function splitTopLevelCommasClient(inner, openChar, closeChar, lineNo) {
    const items = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    const stack = [];
    for (let i = 0; i < inner.length; i += 1) {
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
        if (!inSingle && !inDouble) {
            if (ch === '[' || ch === '{') {
                stack.push(ch === '[' ? ']' : '}');
            } else if (ch === ']' || ch === '}') {
                const expected = stack.pop();
                if (expected !== ch) {
                    throw new Error(`Mismatched '${ch}' in inline YAML collection on line ${lineNo}.`);
                }
            } else if (ch === ',' && stack.length === 0) {
                items.push(current);
                current = '';
                continue;
            }
        }
        current += ch;
    }
    if (inSingle || inDouble || stack.length > 0) {
        throw new Error(`Unclosed '${openChar}' or quote in inline YAML collection on line ${lineNo}.`);
    }
    items.push(current);
    return items;
}

export function parseKeyValueStrictClient(line, lineNo) {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let key = '';
    let restIdx = -1;
    if (trimmed[0] === '"' || trimmed[0] === "'") {
        const quote = trimmed[0];
        let escaped = false;
        let closeIdx = -1;
        for (let i = 1; i < trimmed.length; i += 1) {
            const ch = trimmed[i];
            if (quote === '"') {
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === '\\') {
                    escaped = true;
                    continue;
                }
                if (ch === '"') {
                    closeIdx = i;
                    break;
                }
            } else if (ch === "'") {
                if (trimmed[i + 1] === "'") {
                    i += 1;
                    continue;
                }
                closeIdx = i;
                break;
            }
        }
        if (closeIdx === -1) {
            throw new Error(`Unclosed quote in YAML key on line ${lineNo}.`);
        }
        const rawKey = trimmed.slice(0, closeIdx + 1);
        key = parseQuotedScalarClient(rawKey, lineNo);
        const afterKey = trimmed.slice(closeIdx + 1);
        const colonMatch = afterKey.match(/^\s*:(?:\s+(.*)|\s*)$/);
        if (!colonMatch) {
            throw new Error(`Invalid YAML mapping syntax after key on line ${lineNo}.`);
        }
        return { key, rest: (colonMatch[1] ?? '').trim() };
    }

    let inBracket = 0;
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (ch === '[' || ch === '{') inBracket += 1;
        else if ((ch === ']' || ch === '}') && inBracket > 0) inBracket -= 1;
        else if (ch === ':' && inBracket === 0) {
            const nextCh = trimmed[i + 1];
            if (nextCh === undefined || /\s/.test(nextCh)) {
                restIdx = i;
                break;
            }
        }
    }
    if (restIdx <= 0) {
        throw new Error(`Invalid YAML mapping on line ${lineNo}: expected 'key: value'.`);
    }
    key = trimmed.slice(0, restIdx).trim();
    if (!key) {
        throw new Error(`Empty YAML mapping key on line ${lineNo}.`);
    }
    return { key, rest: trimmed.slice(restIdx + 1).trim() };
}

export function parseInlineValueStrictClient(raw, lineNo) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;
    if (trimmed[0] === '"' || trimmed[0] === "'") {
        return parseQuotedScalarClient(trimmed, lineNo);
    }
    if (trimmed.startsWith('[')) {
        if (!trimmed.endsWith(']')) {
            throw new Error(`Unclosed '[' in YAML inline array on line ${lineNo}.`);
        }
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        const parts = splitTopLevelCommasClient(inner, '[', ']', lineNo);
        const arr = [];
        for (let i = 0; i < parts.length; i += 1) {
            const part = parts[i].trim();
            if (!part) {
                if (i === parts.length - 1) continue;
                throw new Error(`Empty element in YAML inline array on line ${lineNo}.`);
            }
            arr.push(parseInlineValueStrictClient(part, lineNo));
        }
        return arr;
    }
    if (trimmed.startsWith('{')) {
        if (!trimmed.endsWith('}')) {
            throw new Error(`Unclosed '{' in YAML inline object on line ${lineNo}.`);
        }
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return {};
        const parts = splitTopLevelCommasClient(inner, '{', '}', lineNo);
        const obj = {};
        for (let i = 0; i < parts.length; i += 1) {
            const part = parts[i].trim();
            if (!part) {
                if (i === parts.length - 1) continue;
                throw new Error(`Empty entry in YAML inline object on line ${lineNo}.`);
            }
            const kv = parseKeyValueStrictClient(part, lineNo);
            setSafePropertyClient(obj, kv.key, kv.rest === '' ? null : parseInlineValueStrictClient(kv.rest, lineNo));
        }
        return obj;
    }
    if (trimmed.includes(']')) {
        throw new Error(`Unexpected ']' in YAML scalar on line ${lineNo}.`);
    }
    if (trimmed.includes('}')) {
        throw new Error(`Unexpected '}' in YAML scalar on line ${lineNo}.`);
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

export function fallbackParseYamlStrictClient(yamlText) {
    const rawLines = String(yamlText ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    const tokens = [];
    for (let i = 0; i < rawLines.length; i += 1) {
        const lineNo = i + 1;
        const rawLine = rawLines[i];
        const leadingMatch = rawLine.match(/^([ \t]*)/);
        const leading = leadingMatch ? leadingMatch[1] : '';
        if (leading.includes('\t') && rawLine.trim().length > 0) {
            throw new Error(`Tab indentation is not allowed in YAML frontmatter on line ${lineNo}.`);
        }
        const withoutComment = stripYamlCommentClient(rawLine);
        if (!withoutComment.trim()) continue;
        tokens.push({
            lineNo,
            indent: leading.length,
            text: withoutComment.trim(),
        });
    }

    if (tokens.length === 0) return {};

    const rootObj = {};
    const stack = [{ type: 'map', indent: -1, value: rootObj, pendingKey: null, pendingIndent: -1 }];

    for (const tok of tokens) {
        const { lineNo, indent, text } = tok;
        const seqMatch = text.match(/^-(?:\s+(.*))?$/);
        const isSeqItem = Boolean(seqMatch);

        let top = stack[stack.length - 1];
        if (top.type === 'map' && top.pendingKey !== null) {
            if (isSeqItem && indent >= top.pendingIndent) {
                const arr = [];
                setSafePropertyClient(top.value, top.pendingKey, arr);
                top.pendingKey = null;
                top.pendingIndent = -1;
                stack.push({ type: 'seq', indent, value: arr });
            } else if (!isSeqItem && indent > top.pendingIndent) {
                const childMap = {};
                setSafePropertyClient(top.value, top.pendingKey, childMap);
                top.pendingKey = null;
                top.pendingIndent = -1;
                stack.push({ type: 'map', indent, value: childMap, pendingKey: null, pendingIndent: -1 });
            } else {
                top.pendingKey = null;
                top.pendingIndent = -1;
            }
        }

        while (stack.length > 1) {
            top = stack[stack.length - 1];
            if (top.type === 'seq') {
                if (indent < top.indent || (!isSeqItem && indent === top.indent)) {
                    stack.pop();
                    continue;
                }
                break;
            }
            if (indent < top.indent) {
                stack.pop();
                continue;
            }
            break;
        }

        top = stack[stack.length - 1];

        if (isSeqItem) {
            if (top.type !== 'seq' || indent !== top.indent) {
                throw new Error(`Unexpected sequence item on line ${lineNo}.`);
            }
            const itemRest = (seqMatch[1] ?? '').trim();
            if (!itemRest) {
                top.value.push(null);
                continue;
            }
            // Support `- key: val` object items inside sequences
            if (/^(?:[A-Za-z0-9_.-]+|"[^"]*"|'[^']*')\s*:(?:\s|$)/.test(itemRest)) {
                const kv = parseKeyValueStrictClient(itemRest, lineNo);
                const itemObj = {};
                const itemMapIndent = indent + text.indexOf(itemRest);
                const frame = { type: 'map', indent: itemMapIndent, value: itemObj, pendingKey: null, pendingIndent: -1 };
                if (kv.rest === '') {
                    setSafePropertyClient(itemObj, kv.key, null);
                    frame.pendingKey = kv.key;
                    frame.pendingIndent = itemMapIndent;
                } else {
                    setSafePropertyClient(itemObj, kv.key, parseInlineValueStrictClient(kv.rest, lineNo));
                }
                top.value.push(itemObj);
                stack.push(frame);
            } else {
                top.value.push(parseInlineValueStrictClient(itemRest, lineNo));
            }
            continue;
        }

        if (top.type !== 'map') {
            throw new Error(`Invalid YAML indentation on line ${lineNo}.`);
        }
        if (top.indent === -1) {
            if (indent !== 0) {
                throw new Error(`Invalid root indentation on line ${lineNo}.`);
            }
            top.indent = 0;
        } else if (indent !== top.indent) {
            throw new Error(`Invalid YAML indentation on line ${lineNo}.`);
        }

        const kv = parseKeyValueStrictClient(text, lineNo);
        if (kv.rest === '') {
            setSafePropertyClient(top.value, kv.key, null);
            top.pendingKey = kv.key;
            top.pendingIndent = indent;
        } else {
            setSafePropertyClient(top.value, kv.key, parseInlineValueStrictClient(kv.rest, lineNo));
        }
    }

    return rootObj;
}

export const CLIENT_YAML_IDENTIFIER_KEY_RE = /^[A-Za-z0-9_.-]+$/;

export const CLIENT_YAML_UNSAFE_PLAIN_CHAR_RE = /[:#{}\[\],&*!|>'"%@`\\]/;

export const CLIENT_YAML_CONTROL_ESCAPE_RE = /[\n\r\t]/;

export const CLIENT_YAML_LITERAL_WORD_RE = /^(?:true|false|yes|no|on|off|null|~|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/i;

export function quoteYamlDoubleStringClient(str) {
    return `"${String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}

export function formatYamlKeyClient(key) {
    const str = String(key ?? '');
    if (!str || !CLIENT_YAML_IDENTIFIER_KEY_RE.test(str) || CLIENT_YAML_LITERAL_WORD_RE.test(str)) {
        return quoteYamlDoubleStringClient(str);
    }
    return str;
}

export function formatYamlScalarClient(val) {
    if (val === null || val === undefined) return 'null';
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'null';
    const str = String(val);
    const needsQuote = (
        str === ''
        || /^\s|\s$/.test(str)
        || CLIENT_YAML_UNSAFE_PLAIN_CHAR_RE.test(str)
        || /\[\[|\]\]/.test(str)
        || CLIENT_YAML_CONTROL_ESCAPE_RE.test(str)
        || CLIENT_YAML_LITERAL_WORD_RE.test(str)
        || /^(?:-\s|-|\?\s|\?)/.test(str)
    );
    if (!needsQuote) return str;
    return quoteYamlDoubleStringClient(str);
}

export function stringifyYamlValueClient(value, indentLevel) {
    const pad = '  '.repeat(indentLevel);
    if (Array.isArray(value)) {
        if (value.length === 0) return ['[]'];
        const lines = [];
        for (const item of value) {
            if (Array.isArray(item)) {
                if (item.length === 0) {
                    lines.push(`${pad}- []`);
                } else {
                    lines.push(`${pad}-`);
                    lines.push(...stringifyYamlValueClient(item, indentLevel + 1));
                }
            } else if (item && typeof item === 'object') {
                const entries = Object.entries(item);
                if (entries.length === 0) {
                    lines.push(`${pad}- {}`);
                } else {
                    entries.filter(([, v]) => v !== undefined).forEach(([k, v], idx) => {
                        const prefix = idx === 0 ? `${pad}- ` : `${pad}  `;
                        const fmtKey = formatYamlKeyClient(k);
                        if (Array.isArray(v)) {
                            if (v.length === 0) {
                                lines.push(`${prefix}${fmtKey}: []`);
                            } else {
                                lines.push(`${prefix}${fmtKey}:`);
                                lines.push(...stringifyYamlValueClient(v, indentLevel + 2));
                            }
                        } else if (v && typeof v === 'object') {
                            const subEntries = Object.entries(v).filter(([, sv]) => sv !== undefined);
                            if (subEntries.length === 0) {
                                lines.push(`${prefix}${fmtKey}: {}`);
                            } else {
                                lines.push(`${prefix}${fmtKey}:`);
                                lines.push(...stringifyYamlValueClient(v, indentLevel + 2));
                            }
                        } else {
                            lines.push(`${prefix}${fmtKey}: ${formatYamlScalarClient(v)}`);
                        }
                    });
                }
            } else {
                lines.push(`${pad}- ${formatYamlScalarClient(item)}`);
            }
        }
        return lines;
    }
    if (value && typeof value === 'object') {
        const entries = Object.entries(value).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return ['{}'];
        const lines = [];
        for (const [k, v] of entries) {
            const fmtKey = formatYamlKeyClient(k);
            if (Array.isArray(v)) {
                if (v.length === 0) {
                    lines.push(`${pad}${fmtKey}: []`);
                } else {
                    lines.push(`${pad}${fmtKey}:`);
                    lines.push(...stringifyYamlValueClient(v, indentLevel + 1));
                }
            } else if (v && typeof v === 'object') {
                const subEntries = Object.entries(v).filter(([, sv]) => sv !== undefined);
                if (subEntries.length === 0) {
                    lines.push(`${pad}${fmtKey}: {}`);
                } else {
                    lines.push(`${pad}${fmtKey}:`);
                    lines.push(...stringifyYamlValueClient(v, indentLevel + 1));
                }
            } else {
                lines.push(`${pad}${fmtKey}: ${formatYamlScalarClient(v)}`);
            }
        }
        return lines;
    }
    return [`${pad}${formatYamlScalarClient(value)}`];
}

export function fallbackStringifyYamlClient(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return '';
    }
    if (Object.keys(obj).length === 0) {
        return '';
    }
    return stringifyYamlValueClient(obj, 0).join('\n');
}

export function parseFenceOpenClient(line) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) return null;
    const markerChar = m[1][0];
    const markerLen = m[1].length;
    if (markerChar === '`' && m[2].includes('`')) return null;
    const lang = String(m[2] ?? '').trim().split(/\s+/)[0].toLowerCase();
    return { char: markerChar, len: markerLen, lang };
}

export function isFenceCloseClient(line, openChar, openLen) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (!m) return false;
    return m[1][0] === openChar && m[1].length >= openLen;
}

export function splitOversizedSectionBodyClient(body, maxSectionTokens = 320) {
    const trimmed = String(body ?? '').trim();
    if (!trimmed) return [];
    if (estimateTokensClient(trimmed) <= maxSectionTokens) {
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
        const paraTokens = estimateTokensClient(para);
        if (paraTokens > maxSectionTokens) {
            flushCurrent();
            const units = para.includes('\n')
                ? para.split(/\n+/).map(u => u.trim()).filter(Boolean)
                : para.split(/(?<=[.!?])\s+/).map(u => u.trim()).filter(Boolean);
            let unitBuf = [];
            const sep = para.includes('\n') ? '\n' : ' ';
            for (const u of units) {
                if (unitBuf.length > 0 && estimateTokensClient([...unitBuf, u].join(sep)) > maxSectionTokens) {
                    chunks.push(unitBuf.join(sep));
                    unitBuf = [];
                }
                unitBuf.push(u);
            }
            if (unitBuf.length > 0) chunks.push(unitBuf.join(sep));
            continue;
        }
        if (current.length > 0 && estimateTokensClient([...current, para].join('\n\n')) > maxSectionTokens) {
            flushCurrent();
        }
        current.push(para);
    }
    flushCurrent();
    return chunks;
}

export const CLIENT_DECORATIVE_DIVIDER_RE = /^\s*(?:---+|___+|\*\*\*+|═{3,}|─{3,}|━{3,}|~{3,})\s*$/;

const CLIENT_SECTION_EDGE_DIVIDER_LINE_RE = /^(?:---+|═{3,}|─{3,}|━{3,})$/;

const CLIENT_BRACKET_SECTION_RE = /^\s*(?:\[([^[\]\n]{2,64})\]|【([^【】\n]{2,64})】):?\s*$/;

const CLIENT_XML_OPEN_TAG_RE = /^\s*<([A-Za-z][A-Za-z0-9_-]{1,39})>\s*$/;

const CLIENT_XML_CLOSE_TAG_RE = /^\s*<\/([A-Za-z][A-Za-z0-9_-]{1,39})>\s*$/;

const CLIENT_PLAIN_COLON_LABEL_RE = /^\s*([\p{Lu}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}][\p{L}\p{N}_ &'/-]{1,39}):\s*$/u;

const CLIENT_DIALOGUE_QUOTE_START_RE = /^[\s>*-]*["“'‘「『]/;

const CLIENT_EXCLUDED_BRACKET_LABELS = new Set([
    'sic', 'edit', 'citation needed', 'todo', 'tbd', 'wip', 'redacted', 'ooc',
]);

const CLIENT_EXCLUDED_XML_TAGS = new Set([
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

function humanizeXmlSectionTagClient(rawTag) {
    return String(rawTag ?? '')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        .map(word => (/^[A-Z0-9]{2,}$/.test(word) ? word : `${word[0].toUpperCase()}${word.slice(1)}`))
        .join(' ');
}

export function parseBoldHeadingCandidateClient(line) {
    const match = String(line ?? '').match(CLIENT_BOLD_HEADING_RE);
    if (!match) return null;
    const candidate = match[1].replace(/:\s*$/, '').trim();
    if (candidate.length < 2 || /[.!?]$/.test(candidate)) return null;
    return candidate;
}

export function parseBracketHeadingCandidateClient(line) {
    const m = String(line ?? '').match(CLIENT_BRACKET_SECTION_RE);
    if (!m) return null;
    const inner = String(m[1] ?? m[2] ?? '').replace(/:\s*$/, '').trim();
    if (inner.length < 2 || inner.length > 64) return null;
    if (inner.startsWith('^') || inner.includes('::') || /[.!?]$/.test(inner)) return null;
    if (!/\p{L}/u.test(inner)) return null;
    if (CLIENT_EXCLUDED_BRACKET_LABELS.has(inner.toLowerCase())) return null;
    const words = inner.split(/\s+/).filter(Boolean);
    if (words.length > 7) return null;
    const firstLetterMatch = inner.match(/\p{L}/u);
    if (firstLetterMatch && /\p{Ll}/u.test(firstLetterMatch[0])) return null;
    return inner;
}

export function scanNonMarkdownSectionBlocksClient(lines) {
    const nonFenced = new Uint8Array(lines.length);
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    let hasAtxHeading = false;
    let boldCount = 0;

    const xmlStack = [];
    const xmlOpenByLine = new Map();
    const xmlCloseByLine = new Map();

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!inFence) {
            const opened = parseFenceOpenClient(line);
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
            if ((i === 0 || lines[i - 1].trim() === '') && parseBoldHeadingCandidateClient(line) !== null) {
                boldCount += 1;
            }
            const openMatch = line.match(CLIENT_XML_OPEN_TAG_RE);
            if (openMatch) {
                const rawTag = openMatch[1];
                const lowerTag = rawTag.toLowerCase();
                if (!CLIENT_EXCLUDED_XML_TAGS.has(lowerTag)) {
                    xmlStack.push({ lineIndex: i, rawTag, lowerTag });
                }
                continue;
            }
            const closeMatch = line.match(CLIENT_XML_CLOSE_TAG_RE);
            if (closeMatch && xmlStack.length > 0) {
                const lowerClose = closeMatch[1].toLowerCase();
                let matchIdx = -1;
                for (let s = xmlStack.length - 1; s >= 0; s -= 1) {
                    if (xmlStack[s].lowerTag === lowerClose) {
                        matchIdx = s;
                        break;
                    }
                }
                if (matchIdx >= 0) {
                    const openedTag = xmlStack[matchIdx];
                    xmlStack.length = matchIdx;
                    let hasInnerContent = false;
                    for (let k = openedTag.lineIndex + 1; k < i; k += 1) {
                        if (nonFenced[k] && lines[k].trim() !== '' && !CLIENT_XML_CLOSE_TAG_RE.test(lines[k])) {
                            hasInnerContent = true;
                            break;
                        }
                    }
                    if (hasInnerContent) {
                        xmlOpenByLine.set(openedTag.lineIndex, {
                            lowerTag: openedTag.lowerTag,
                            headingText: humanizeXmlSectionTagClient(openedTag.rawTag),
                            closeLineIndex: i,
                        });
                        xmlCloseByLine.set(i, openedTag.lowerTag);
                    }
                }
            }
        } else if (isFenceCloseClient(line, fenceChar, fenceLen)) {
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
        }
    }

    const isBoundaryBefore = idx => {
        if (idx === 0) return true;
        const prev = lines[idx - 1];
        return prev.trim() === ''
            || CLIENT_DECORATIVE_DIVIDER_RE.test(prev)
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
    for (let i = 0; i < lines.length; i += 1) {
        if (!nonFenced[i] || xmlOpenByLine.has(i) || xmlCloseByLine.has(i)) continue;
        const cand = parseBracketHeadingCandidateClient(lines[i]);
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
        for (let j = lineIdx + 1; j < lines.length; j += 1) {
            if (!nonFenced[j]) {
                hasProse = true;
                break;
            }
            const nxt = lines[j];
            if (nxt.trim() === '') continue;
            if (
                /^(#{1,4})\s+/.test(nxt)
                || CLIENT_DECORATIVE_DIVIDER_RE.test(nxt)
                || parseBoldHeadingCandidateClient(nxt) !== null
                || rawBracketByLine.has(j)
                || xmlOpenByLine.has(j)
                || xmlCloseByLine.has(j)
            ) {
                break;
            }
            hasProse = true;
            break;
        }
        if (hasProse) bracketHeadingByLine.set(lineIdx, headingText);
    }

    const plainHeadingByLine = new Map();
    if (!hasAtxHeading) {
        const rawPlainCandidates = [];
        const labelFreq = new Map();
        let dialogueStyleCount = 0;
        for (let i = 0; i < lines.length; i += 1) {
            if (!nonFenced[i] || xmlOpenByLine.has(i) || xmlCloseByLine.has(i) || bracketHeadingByLine.has(i)) {
                continue;
            }
            if (!isEndedLineBefore(i)) continue;
            const pm = lines[i].match(CLIENT_PLAIN_COLON_LABEL_RE);
            if (!pm) continue;
            const label = pm[1].trim();
            if (label.includes('::') || /[.!?]$/.test(label)) continue;
            if (label.split(/\s+/).filter(Boolean).length > 4) continue;
            const normLabel = label.toLowerCase();
            labelFreq.set(normLabel, (labelFreq.get(normLabel) ?? 0) + 1);

            let firstNextLine = '';
            let firstNextIdx = -1;
            for (let j = i + 1; j < lines.length; j += 1) {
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
            if (CLIENT_DIALOGUE_QUOTE_START_RE.test(firstNextLine)) {
                dialogueStyleCount += 1;
                continue;
            }
            if (
                firstNextLine !== '__code__'
                && (
                    /^(#{1,4})\s+/.test(firstNextLine)
                    || CLIENT_DECORATIVE_DIVIDER_RE.test(firstNextLine)
                    || parseBoldHeadingCandidateClient(firstNextLine) !== null
                    || bracketHeadingByLine.has(firstNextIdx)
                    || xmlOpenByLine.has(firstNextIdx)
                    || xmlCloseByLine.has(firstNextIdx)
                    || CLIENT_PLAIN_COLON_LABEL_RE.test(firstNextLine)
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

export function parseOptionalBooleanClient(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'true' || lower === 'yes' || lower === 'on') return true;
        if (lower === 'false' || lower === 'no' || lower === 'off') return false;
    }
    return undefined;
}

export function looksLikeYamlBlockClient(yamlText) {
    const lines = String(yamlText ?? '').split('\n');
    let hasKey = false;
    for (const rawLine of lines) {
        const line = stripYamlCommentClient(rawLine).trimEnd();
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

export function isMarkdownHorizontalRuleBlockClient(innerText) {
    const lines = String(innerText ?? '').split('\n');
    const firstNonEmptyIdx = lines.findIndex(l => l.trim() !== '');
    if (firstNonEmptyIdx === -1) return false;
    const firstNonEmpty = lines[firstNonEmptyIdx].trim();
    if (/^#{1,6}\s+/.test(firstNonEmpty)) return true;
    if (firstNonEmptyIdx > 0 && !looksLikeYamlBlockClient(innerText)) return true;
    return false;
}

export function looksLikeUnclosedFrontmatterClient(afterOpen) {
    const lines = String(afterOpen ?? '').split('\n');
    for (const rawLine of lines) {
        const line = stripYamlCommentClient(rawLine).trim();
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
        fallbackParseYamlStrictClient(afterOpen);
    } catch (err) {
        if (/Unclosed|Unterminated/i.test(err?.message ?? '')) {
            return true;
        }
    }
    return false;
}

export function isPureWikilinkStringClient(val) {
    return typeof val === 'string' && /^\[\[[^\]\n]+\]\]$/.test(val.trim());
}

export function extractHeadingOutlineClient(body) {
    const lines = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    const nonMd = scanNonMarkdownSectionBlocksClient(lines);
    const outline = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!inFence) {
            const opened = parseFenceOpenClient(line);
            if (opened) {
                inFence = true;
                fenceChar = opened.char;
                fenceLen = opened.len;
                continue;
            }
        } else {
            if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
            continue;
        }

        const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
        if (hMatch) {
            const headingText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
            outline.push({
                level: hMatch[1].length,
                text: headingText,
                lineIndex: i,
                isBoldHeading: false,
            });
            continue;
        }

        const xmlOpened = nonMd.xmlOpenByLine.get(i);
        if (xmlOpened) {
            outline.push({
                level: 2,
                text: xmlOpened.headingText,
                lineIndex: i,
                isBoldHeading: true,
            });
            continue;
        }
        if (nonMd.xmlCloseByLine.has(i)) {
            continue;
        }
        const bracketHeading = nonMd.bracketHeadingByLine.get(i);
        if (bracketHeading !== undefined) {
            outline.push({
                level: 2,
                text: bracketHeading,
                lineIndex: i,
                isBoldHeading: true,
            });
            continue;
        }
        const plainHeading = nonMd.plainHeadingByLine.get(i);
        if (plainHeading !== undefined) {
            outline.push({
                level: 2,
                text: plainHeading,
                lineIndex: i,
                isBoldHeading: true,
            });
            continue;
        }

        if (i === 0 || lines[i - 1].trim() === '' || CLIENT_DECORATIVE_DIVIDER_RE.test(lines[i - 1])) {
            const boldCandidate = parseBoldHeadingCandidateClient(line);
            if (boldCandidate !== null) {
                let hasFollowingProse = false;
                for (let j = i + 1; j < lines.length; j += 1) {
                    const nextLine = lines[j];
                    if (nextLine.trim() === '') continue;
                    if (
                        /^(#{1,4})\s+/.test(nextLine)
                        || CLIENT_DECORATIVE_DIVIDER_RE.test(nextLine)
                        || parseBoldHeadingCandidateClient(nextLine) !== null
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
                    outline.push({
                        level: 2,
                        text: boldCandidate,
                        lineIndex: i,
                        isBoldHeading: true,
                    });
                }
            }
        }
    }

    return outline;
}

export function inspectMarkdownNoteClient({
    relPath = 'note.md',
    content = '',
    maxSectionTokens = 320,
    seededExtraProperties = null,
    seededId = '',
} = {}) {
    const cleanRelPath = String(relPath ?? 'note.md').replace(/\\/g, '/').replace(/^\/+/, '');
    const fileStem = (cleanRelPath.split('/').pop() || 'note').replace(/\.[^.]+$/, '') || 'note';
    const normalized = String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    let hasFrontmatter = false;
    let yamlValid = true;
    let yamlError = null;
    let frontmatterText = '';
    let body = normalized;
    let frontmatter = {};

    const emptyFmMatch = normalized.match(/^---\n---(?:\n|$)/);
    const closedFmMatch = !emptyFmMatch ? normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/) : null;

    if (emptyFmMatch) {
        hasFrontmatter = true;
        frontmatterText = '';
        body = normalized.slice(emptyFmMatch[0].length);
    } else if (closedFmMatch) {
        const inner = closedFmMatch[1];
        if (!isMarkdownHorizontalRuleBlockClient(inner)) {
            hasFrontmatter = true;
            frontmatterText = inner;
            body = normalized.slice(closedFmMatch[0].length);
            if (frontmatterText.trim()) {
                try {
                    const parsed = fallbackParseYamlStrictClient(frontmatterText);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        frontmatter = parsed;
                    } else {
                        yamlValid = false;
                        yamlError = 'YAML frontmatter root must be a key-value mapping.';
                    }
                } catch (err) {
                    yamlValid = false;
                    yamlError = err?.message || 'Invalid YAML frontmatter.';
                }
            }
        }
    } else if (/^---\n/.test(normalized)) {
        const restAfterOpen = normalized.slice(4);
        if (looksLikeUnclosedFrontmatterClient(restAfterOpen)) {
            hasFrontmatter = true;
            yamlValid = false;
            yamlError = 'Unclosed YAML frontmatter delimiter (missing closing ---).';
            frontmatterText = restAfterOpen;
            body = '';
        }
    }

    const rawId = frontmatter.id != null ? String(frontmatter.id) : (seededId ? String(seededId) : '');
    const title = frontmatter.title != null ? String(frontmatter.title) : '';
    const type = String(frontmatter.type ?? 'note').trim().toLowerCase() || 'note';

    const knownBy = dedupeStringsClient([
        ...toStringListClient(frontmatter.known_by),
        ...toStringListClient(frontmatter.knownBy),
        ...toStringListClient(frontmatter.witnesses),
    ].map(unwrapWikilinkTargetClient)).filter(k => k.toLowerCase() !== 'public');

    const rawVis = String(frontmatter.visibility ?? '').trim().toLowerCase();
    const isSecretFlag = frontmatter.secret === true || rawVis === 'secret' || rawVis === 'private';
    const visibility = (isSecretFlag || (knownBy.length > 0 && rawVis !== 'public')) ? 'secret' : 'public';

    const aliases = dedupeStringsClient([
        ...toStringListClient(frontmatter.aliases),
        ...toStringListClient(frontmatter.alias),
    ].map(unwrapWikilinkTextClient));

    const tags = dedupeStringsClient([
        ...toStringListClient(frontmatter.tags),
        ...toStringListClient(frontmatter.tag),
    ].map(t => t.replace(/^#+/, '').trim()));

    const summary = frontmatter.summary != null ? String(frontmatter.summary) : '';
    const ragFlag = parseOptionalBooleanClient(frontmatter.rag);
    const enabledFlag = parseOptionalBooleanClient(frontmatter.enabled);
    const draftFlag = parseOptionalBooleanClient(frontmatter.draft);
    const rag = !(ragFlag === false || enabledFlag === false || draftFlag === true);
    const constantFlag = parseOptionalBooleanClient(frontmatter.constant)
        ?? parseOptionalBooleanClient(frontmatter.always)
        ?? parseOptionalBooleanClient(frontmatter.pinned);
    const constant = Boolean(constantFlag === true);

    const rawSecValues = [];
    let rawSelectiveLogic;
    for (const [k, v] of Object.entries(frontmatter)) {
        const lk = k.toLowerCase();
        if (lk === 'secondary_keys' || lk === 'secondarykeys' || lk === 'keysecondary') {
            if (Array.isArray(v)) {
                for (const item of v) {
                    if (item == null) continue;
                    const s = unwrapWikilinkTextClient(String(item)).trim();
                    if (s) rawSecValues.push(s);
                }
            } else if (typeof v === 'string' && v.trim()) {
                for (const part of v.split(',')) {
                    const s = unwrapWikilinkTextClient(part).trim();
                    if (s) rawSecValues.push(s);
                }
            }
        } else if ((lk === 'selective_logic' || lk === 'selectivelogic') && rawSelectiveLogic === undefined) {
            rawSelectiveLogic = v;
        }
    }
    const secondaryKeys = dedupeStringsClient(rawSecValues);
    const normalizeSelectiveLogicClient = (raw, hasSec) => {
        if (!hasSec) return 'none';
        if (raw === undefined || raw === null || raw === false || raw === '') return 'none';
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            const c = Math.trunc(raw);
            if (c === 1) return 'not_all';
            if (c === 2) return 'not_any';
            if (c === 3) return 'and_all';
            return 'and_any';
        }
        const cl = String(raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (!cl || cl === 'none' || cl === 'false' || cl === 'off') return 'none';
        if (cl === '1' || cl === 'not_all') return 'not_all';
        if (cl === '2' || cl === 'not_any') return 'not_any';
        if (cl === '3' || cl === 'and_all' || cl === 'all') return 'and_all';
        return 'and_any';
    };
    const selectiveLogic = normalizeSelectiveLogicClient(
        rawSelectiveLogic !== undefined ? rawSelectiveLogic : (secondaryKeys.length > 0 ? 'and_any' : 'none'),
        secondaryKeys.length > 0,
    );

    const relations = [];
    const extraProperties = (seededExtraProperties && typeof seededExtraProperties === 'object' && !Array.isArray(seededExtraProperties))
        ? { ...seededExtraProperties }
        : {};

    for (const [key, val] of Object.entries(frontmatter)) {
        const lowerKey = key.toLowerCase();
        if (CLIENT_CANONICAL_KEYS.has(lowerKey)) continue;
        if (!CLIENT_NON_RELATION_KEYS.has(lowerKey) && isPureWikilinkStringClient(val)) {
            relations.push({ predicate: key, target: unwrapWikilinkTargetClient(val) });
        } else if (!CLIENT_NON_RELATION_KEYS.has(lowerKey) && Array.isArray(val) && val.length > 0 && val.every(isPureWikilinkStringClient)) {
            for (const item of val) {
                relations.push({ predicate: key, target: unwrapWikilinkTargetClient(item) });
            }
        } else {
            extraProperties[key] = val;
        }
    }

    const extraKeys = Object.keys(extraProperties);
    const sections = [];
    let totalTokens = 0;

    if (body.trim() !== '') {
        const lines = body.split('\n');
        const nonMd = scanNonMarkdownSectionBlocksClient(lines);
        const h1Match = body.match(/^#\s+(.+?)\s*$/m);
        const sectionRootTitle = title.trim() || h1Match?.[1]?.trim() || fileStem;
        const rawSections = [];
        const headingStack = [];
        let currentBuf = [];
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;

        const flushSection = () => {
            let startIdx = 0;
            let endIdx = currentBuf.length;
            while (startIdx < endIdx) {
                const t = currentBuf[startIdx].trim();
                if (!t || CLIENT_SECTION_EDGE_DIVIDER_LINE_RE.test(t)) startIdx += 1;
                else break;
            }
            while (endIdx > startIdx) {
                const t = currentBuf[endIdx - 1].trim();
                if (!t || CLIENT_SECTION_EDGE_DIVIDER_LINE_RE.test(t)) endIdx -= 1;
                else break;
            }
            const text = startIdx < endIdx ? currentBuf.slice(startIdx, endIdx).join('\n').trim() : '';
            currentBuf = [];
            if (!text) return;
            const pathParts = headingStack.map(h => h.text);
            if (pathParts.length === 0 || pathParts[0].toLowerCase() !== sectionRootTitle.toLowerCase()) {
                pathParts.unshift(sectionRootTitle);
            }
            if (pathParts.length === 1) {
                pathParts.push('Overview');
            }
            rawSections.push({ headingPath: pathParts.join(' > '), body: text });
        };

        const pushImplicitHeading = headingText => {
            flushSection();
            while (headingStack.length > 0 && headingStack[headingStack.length - 1].isImplicit) {
                headingStack.pop();
            }
            const activeMdLevel = headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 0;
            const implicitLevel = activeMdLevel === 0 ? 2 : Math.min(4, activeMdLevel + 1);
            while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= implicitLevel && headingStack[headingStack.length - 1].isImplicit) {
                headingStack.pop();
            }
            headingStack.push({ level: implicitLevel, text: headingText, isImplicit: true, xmlTag: null });
        };

        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            if (!inFence) {
                const opened = parseFenceOpenClient(line);
                if (opened) {
                    inFence = true;
                    fenceChar = opened.char;
                    fenceLen = opened.len;
                    currentBuf.push(line);
                    continue;
                }
            } else {
                currentBuf.push(line);
                if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                    inFence = false;
                    fenceChar = '';
                    fenceLen = 0;
                }
                continue;
            }

            const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
            if (hMatch) {
                flushSection();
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
                for (let s = headingStack.length - 1; s >= 0; s -= 1) {
                    if (headingStack[s].xmlTag === xmlClosedTag) {
                        headingStack.length = s;
                        break;
                    }
                }
                continue;
            }

            const bracketHeading = nonMd.bracketHeadingByLine.get(i);
            if (bracketHeading !== undefined) {
                pushImplicitHeading(bracketHeading);
                continue;
            }

            const plainHeading = nonMd.plainHeadingByLine.get(i);
            if (plainHeading !== undefined) {
                pushImplicitHeading(plainHeading);
                continue;
            }

            if (i === 0 || lines[i - 1].trim() === '' || CLIENT_DECORATIVE_DIVIDER_RE.test(lines[i - 1])) {
                const boldCandidate = parseBoldHeadingCandidateClient(line);
                if (boldCandidate !== null) {
                    let hasFollowingProse = false;
                    for (let j = i + 1; j < lines.length; j += 1) {
                        const nextLine = lines[j];
                        if (nextLine.trim() === '') continue;
                        if (
                            /^(#{1,4})\s+/.test(nextLine)
                            || CLIENT_DECORATIVE_DIVIDER_RE.test(nextLine)
                            || parseBoldHeadingCandidateClient(nextLine) !== null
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
                        pushImplicitHeading(boldCandidate);
                        continue;
                    }
                }
            }
            currentBuf.push(line);
        }
        flushSection();

        const effectiveRawSections = rawSections.length > 0
            ? rawSections
            : [{ headingPath: `${sectionRootTitle} > Overview`, body: body.trim() }];

        for (const sec of effectiveRawSections) {
            const subBodies = splitOversizedSectionBodyClient(sec.body, maxSectionTokens);
            subBodies.forEach((subBody, idx) => {
                const isOversizedSplit = subBodies.length > 1;
                const headingPath = isOversizedSplit ? `${sec.headingPath} (Part ${idx + 1})` : sec.headingPath;
                const tokenEstimate = estimateTokensClient(subBody);
                sections.push({ headingPath, tokenEstimate, isOversizedSplit });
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
            title,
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

export function composeMarkdownNoteClient({
    existingRawContent = '',
    properties = {},
    body = '',
    seededExtraProperties = null,
    seededId = '',
} = {}) {
    const existing = inspectMarkdownNoteClient({ content: existingRawContent });
    const normalizedBody = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    const props = (properties && typeof properties === 'object' && !Array.isArray(properties)) ? properties : {};
    const effectiveId = props.id !== undefined
        ? String(props.id ?? '').trim()
        : (String(existing.properties.id ?? '').trim() || String(seededId ?? '').trim());
    const effectiveTitle = String(props.title ?? '').trim();
    const rawType = String(props.type ?? '').trim().toLowerCase();
    const effectiveType = rawType || 'note';
    const rawVis = String(props.visibility ?? '').trim().toLowerCase();
    const effectiveVisibility = rawVis === 'secret' ? 'secret' : 'public';
    const effectiveKnownBy = dedupeStringsClient(
        toStringListClient(props.knownBy).map(unwrapWikilinkTargetClient),
    ).filter(k => k.toLowerCase() !== 'public');
    const effectiveAliases = dedupeStringsClient(toStringListClient(props.aliases));
    const effectiveTags = dedupeStringsClient(
        toStringListClient(props.tags).map(t => t.replace(/^#+/, '').trim()),
    );
    const effectiveRelations = Array.isArray(props.relations) ? props.relations : [];
    const effectiveSummary = String(props.summary ?? '').trim();
    const effectiveRag = props.rag !== false;
    const effectiveConstant = props.constant === true;

    const groupedRelations = new Map();
    for (const rel of effectiveRelations) {
        if (!rel || typeof rel !== 'object') continue;
        const pred = String(rel.predicate ?? '').trim();
        const predLower = pred.toLowerCase();
        if (!pred || CLIENT_CANONICAL_KEYS.has(predLower) || CLIENT_NON_RELATION_KEYS.has(predLower)) continue;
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

    const baseExtra = props.extraProperties !== undefined
        ? props.extraProperties
        : (Object.keys(existing.properties.extraProperties).length > 0
            ? existing.properties.extraProperties
            : (seededExtraProperties && typeof seededExtraProperties === 'object' ? seededExtraProperties : {}));
    const effectiveExtra = (baseExtra && typeof baseExtra === 'object' && !Array.isArray(baseExtra))
        ? baseExtra
        : {};

    const hasNoExtraProps = Object.entries(effectiveExtra).every(([k, v]) => (
        v === undefined || CLIENT_CANONICAL_KEYS.has(k.toLowerCase()) || groupedRelations.has(k)
    ));

    const onlyDefaults = (
        !effectiveId
        && !effectiveTitle
        && (!rawType || effectiveType === 'note')
        && (!rawVis || effectiveVisibility === 'public')
        && effectiveKnownBy.length === 0
        && effectiveAliases.length === 0
        && effectiveTags.length === 0
        && groupedRelations.size === 0
        && !effectiveSummary
        && effectiveRag === true
        && effectiveConstant === false
        && hasNoExtraProps
    );

    if (existing.hasFrontmatter === false && onlyDefaults) {
        return {
            content: normalizedBody,
            parsed: inspectMarkdownNoteClient({ content: normalizedBody }),
        };
    }

    const fmObj = {};
    if (effectiveId) fmObj.id = effectiveId;
    if (effectiveTitle) fmObj.title = effectiveTitle;
    if (effectiveType && effectiveType !== 'note') {
        fmObj.type = effectiveType;
    }
    if (effectiveVisibility === 'secret' || effectiveKnownBy.length > 0) {
        fmObj.visibility = effectiveVisibility;
    }
    if (effectiveKnownBy.length > 0) {
        fmObj.known_by = effectiveKnownBy;
    }
    if (effectiveAliases.length > 0) fmObj.aliases = effectiveAliases;
    if (effectiveTags.length > 0) fmObj.tags = effectiveTags;

    for (const [pred, list] of groupedRelations.entries()) {
        setSafePropertyClient(fmObj, pred, list.length === 1 ? list[0] : list);
    }

    if (effectiveSummary) fmObj.summary = effectiveSummary;
    if (effectiveRag === false) fmObj.rag = false;
    if (effectiveConstant === true) fmObj.constant = true;

    for (const [k, v] of Object.entries(effectiveExtra)) {
        if (v === undefined) continue;
        if (CLIENT_CANONICAL_KEYS.has(k.toLowerCase())) continue;
        if (Object.prototype.hasOwnProperty.call(fmObj, k)) continue;
        setSafePropertyClient(fmObj, k, v);
    }

    if (Object.keys(fmObj).length === 0) {
        return {
            content: normalizedBody,
            parsed: inspectMarkdownNoteClient({ content: normalizedBody }),
        };
    }

    const yamlOut = fallbackStringifyYamlClient(fmObj).trimEnd();
    let content;
    if (!normalizedBody) {
        content = `---\n${yamlOut}\n---\n`;
    } else if (normalizedBody.startsWith('\n')) {
        content = `---\n${yamlOut}\n---\n${normalizedBody}`;
    } else {
        content = `---\n${yamlOut}\n---\n\n${normalizedBody}`;
    }

    return {
        content,
        parsed: inspectMarkdownNoteClient({ content }),
    };
}

/* ==========================================================================
   Structured Note Workbench, Reader, Chip Editor & Autocomplete (`v2.4`)
   ========================================================================== */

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
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|mp3|wav|ogg|flac|mp4|webm|pdf)$/i;

let cachedYamlParser = undefined;

/**
 * Dynamically resolves `yaml` from SillyTavern's `node_modules` when available,
 * falling back to a lightweight built-in frontmatter parser so standalone tests never break.
 */
export function resolveYamlParser(candidateHostDirs = []) {
    if (cachedYamlParser !== undefined) return cachedYamlParser;

    const roots = [
        process.cwd(),
        ...candidateHostDirs.filter(Boolean),
        process.env.SILLYTAVERN_DIR || '',
    ];

    for (const root of roots) {
        const pkgPath = path.join(root, 'package.json');
        if (!existsSync(pkgPath)) continue;
        try {
            const req = createRequire(pkgPath);
            const YAML = req('yaml');
            if (typeof YAML?.parse === 'function') {
                cachedYamlParser = text => YAML.parse(text);
                return cachedYamlParser;
            }
        } catch {
            // Try next candidate root.
        }
    }

    cachedYamlParser = fallbackParseSimpleYaml;
    return cachedYamlParser;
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
            out[key] = [];
            currentListKey = key;
            continue;
        }

        currentListKey = null;
        if (rest.startsWith('[') && rest.endsWith(']')) {
            const inner = rest.slice(1, -1).trim();
            out[key] = inner ? splitInlineYamlArray(inner) : [];
        } else {
            out[key] = unquoteScalar(rest);
        }
    }
    return out;
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/**
 * Estimates token count conservatively (~3.8 chars/token blended with word count,
 * plus 1.5 tokens/char for CJK/Kana/Hangul) without requiring synchronous WASM tiktoken.
 */
export function estimateTokens(text) {
    const str = String(text ?? '').trim();
    if (!str) return 0;
    const cjkMatches = str.match(CJK_SCRIPT_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const cjkTokens = Math.ceil(cjkCount * 1.5);
    const nonCjkText = cjkCount > 0 ? str.replace(CJK_SCRIPT_RE, '').trim() : str;
    if (!nonCjkText) return cjkTokens;
    const charEstimate = Math.ceil(nonCjkText.length / 3.8);
    const words = nonCjkText.split(/\s+/).length;
    const wordEstimate = Math.ceil(words * 1.35);
    return cjkTokens + Math.max(charEstimate, wordEstimate);
}

/**
 * Normalizes an entity name, wikilink target, or slug into a canonical lookup key.
 */
export function normalizeLookupKey(raw) {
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

export function slugifyId(raw) {
    const normalized = String(raw ?? '').normalize('NFC').trim();
    const cleaned = normalized
        .replace(/\\/g, '/')
        .replace(/\.md$/i, '')
        .toLowerCase();
    const slug = cleaned
        .replace(/[^\p{L}\p{N}/_-]+/gu, '-')
        .replace(/-+/g, '-')
        .replace(/^[-/]+|[-/]+$/g, '');
    const strippedNonAscii = /[^\x00-\x7F]/.test(cleaned.replace(/[\p{L}\p{N}/_-]+/gu, ''));
    if (!slug || strippedNonAscii) {
        const shortHash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
        return slug ? `${slug}-${shortHash}` : `untitled-${shortHash}`;
    }
    return slug;
}

function unwrapWikilinkTarget(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]$/);
    if (!m) return str;
    return m[1].trim();
}

function unwrapWikilinkText(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]$/);
    if (!m) return str;
    return (m[2] ?? m[1]).trim();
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

function maskInlineCodeInLine(line) {
    let out = '';
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '`') {
            out += line[i];
            i += 1;
            continue;
        }
        let openEnd = i;
        while (openEnd < line.length && line[openEnd] === '`') openEnd += 1;
        const tickLen = openEnd - i;

        let search = openEnd;
        let closeEnd = -1;
        while (search < line.length) {
            if (line[search] !== '`') {
                search += 1;
                continue;
            }
            let runEnd = search;
            while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
            if (runEnd - search === tickLen) {
                closeEnd = runEnd;
                break;
            }
            search = runEnd;
        }

        if (closeEnd !== -1) {
            out += ' '.repeat(closeEnd - i);
            i = closeEnd;
        } else {
            out += line.slice(i, openEnd);
            i = openEnd;
        }
    }
    return out;
}

/**
 * Strips fenced code blocks and inline code spans before scanning for wikilinks
 * so literal syntax examples never create spurious graph edges.
 */
function maskCodeSegments(markdown) {
    return maskFencedCodeBlocks(markdown)
        .split('\n')
        .map(maskInlineCodeInLine)
        .join('\n');
}

/**
 * Converts Obsidian wikilinks and basic inline markdown into clean plain prose for summaries.
 */
export function cleanMarkdownForSummary(markdown) {
    return String(markdown ?? '')
        .replace(/!\[\[[^\]]+\]\]/g, '')
        .replace(/\[([A-Za-z0-9_-]+)::\s*\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]\]/g, (_m, pred, target, alias) => `${pred.replace(/_/g, ' ')} ${(alias || target).trim()}`)
        .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => (alias || target).trim())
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

function truncateWords(text, maxWords = 52) {
    const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length <= maxWords) return words.join(' ');
    return `${words.slice(0, maxWords).join(' ').replace(/[,:;]+$/, '')}...`;
}

/**
 * Extracts `[[wikilinks]]` and `[predicate:: [[Target]]]` links from frontmatter + body.
 */
export function extractLinksFromNote(frontmatter = {}, body = '') {
    const links = [];
    const seen = new Set();

    const recordLink = (rawTarget, relationType = 'mentions') => {
        const cleanTarget = String(rawTarget ?? '')
            .split('|')[0]
            .split('#')[0]
            .trim();
        if (!cleanTarget || MEDIA_EXT_RE.test(cleanTarget)) return;
        const targetKey = normalizeLookupKey(cleanTarget);
        if (!targetKey) return;
        const rel = String(relationType || 'mentions').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'mentions';
        const dedupeKey = `${targetKey}::${rel}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        links.push({
            targetRaw: cleanTarget,
            targetKey,
            relationType: rel,
        });
    };

    const reservedMetaKeys = new Set(['id', 'title', 'type', 'aliases', 'alias', 'tags', 'tag', 'visibility', 'known_by', 'knownby', 'witnesses', 'summary', 'rag', 'enabled', 'draft', 'constant', 'always', 'pinned']);
    for (const [key, val] of Object.entries(frontmatter ?? {})) {
        if (reservedMetaKeys.has(key.toLowerCase())) continue;
        const values = Array.isArray(val) ? val : [val];
        for (const item of values) {
            if (typeof item !== 'string') continue;
            const matches = item.matchAll(/\[\[([^\]]+)\]\]/g);
            for (const m of matches) {
                recordLink(m[1], key);
            }
        }
    }

    const masked = maskCodeSegments(body);
    const lines = masked.split('\n');
    for (const line of lines) {
        // 1. Bracketed Dataview inline fields: [predicate:: [[Target]]]
        const afterBracketed = line.replace(/\[([A-Za-z0-9_ -]+)::\s*\[\[([^\]]+)\]\]\]/g, (full, pred, target) => {
            recordLink(target, pred);
            return ' '.repeat(full.length);
        });
        // 2. Unbracketed Dataview inline fields: - predicate:: [[Target]]
        const afterUnbracketed = afterBracketed.replace(/(?:^|\s|[-*]\s+)([A-Za-z0-9_][A-Za-z0-9_-]*)::\s*\[\[([^\]]+)\]\]/g, (full, pred, target) => {
            recordLink(target, pred);
            return ' '.repeat(full.length);
        });
        // 3. Standard [[wikilinks]] (skipping embedded media ![[...]] and already-consumed Dataview spans)
        for (const m of afterUnbracketed.matchAll(/(?<!!)\[\[([^\]]+)\]\]/g)) {
            recordLink(m[1], 'mentions');
        }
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

function parseBoldHeadingCandidate(line) {
    const match = line.match(BOLD_HEADING_RE);
    if (!match) return null;
    const candidate = match[1].replace(/:\s*$/, '').trim();
    if (candidate.length < 2 || /[.!?]$/.test(candidate)) return null;
    return candidate;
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

    // Parse hierarchical headings (# .. ####) outside fenced code blocks.
    const lines = body.split('\n');
    const rawSections = [];
    const headingStack = [];
    let currentBuf = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    const flushSection = () => {
        const text = currentBuf
            .join('\n')
            .replace(/^(?:\s*---+\s*\n)+/, '')
            .replace(/(?:\n\s*---+\s*)+$/, '')
            .trim();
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
        });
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
                const level = hMatch[1].length;
                const headingText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
                while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
                    headingStack.pop();
                }
                headingStack.push({ level, text: headingText, isImplicit: false });
                continue;
            }

            if (i === 0 || lines[i - 1].trim() === '') {
                const boldCandidate = parseBoldHeadingCandidate(line);
                if (boldCandidate !== null) {
                    let hasFollowingProse = false;
                    for (let j = i + 1; j < lines.length; j++) {
                        const nextLine = lines[j];
                        if (nextLine.trim() === '') continue;
                        if (
                            /^(#{1,4})\s+/.test(nextLine) ||
                            /^\s*---+\s*$/.test(nextLine) ||
                            parseBoldHeadingCandidate(nextLine) !== null
                        ) {
                            break;
                        }
                        hasFollowingProse = true;
                        break;
                    }
                    if (hasFollowingProse) {
                        flushSection();
                        while (headingStack.length > 0 && headingStack[headingStack.length - 1].isImplicit) {
                            headingStack.pop();
                        }
                        const activeMdLevel = headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 0;
                        const implicitLevel = activeMdLevel === 0 ? 2 : Math.min(4, activeMdLevel + 1);
                        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= implicitLevel) {
                            headingStack.pop();
                        }
                        headingStack.push({ level: implicitLevel, text: boldCandidate, isImplicit: true });
                        continue;
                    }
                }
            }
        }
        currentBuf.push(line);
    }
    flushSection();

    // Derive leadSummary from YAML `summary` or the first prose paragraph.
    let leadSummary = typeof frontmatter.summary === 'string' ? frontmatter.summary.trim() : '';
    if (!leadSummary && rawSections.length > 0) {
        const firstPara = rawSections[0].body
            .split(/\n{2,}/)
            .map(p => cleanMarkdownForSummary(p))
            .find(p => p.length > 0) ?? '';
        leadSummary = truncateWords(firstPara, 52);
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
        : [{ headingPath: `${title} > Overview`, body: leadSummary }];

    for (const sec of effectiveRawSections) {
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
    }

    const links = extractLinksFromNote(frontmatter, body);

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
        leadSummary,
        sections,
        links,
    };
}

/**
 * Deterministic Zero-LLM SillyTavern World Info & Character Card V2/V3 `character_book`
 * to Obsidian Markdown Note Converter (`v1.1` Vault-RAG).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
    estimateTokens,
    extractSummaryFromMarkdown,
    GENERIC_SINGLE_WORD_LOREBOOK_KEYS,
    inspectMarkdownNote,
    isGenericSingleWordTriggerKey,
    normalizeSelectiveLogic,
    slugifyId,
    UNSPACED_OR_CJK_SCRIPT_RE,
} from './markdown-parser.mjs';
import { escapeStMacros } from './vault-index.mjs';

export { GENERIC_SINGLE_WORD_LOREBOOK_KEYS, isGenericSingleWordTriggerKey };

const CJK_SCRIPT_RE = UNSPACED_OR_CJK_SCRIPT_RE;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export const MAX_LOREBOOK_ALIASES_PER_NOTE = 16;

export const CONSTANT_TOKEN_NOTICE_THRESHOLD = 2000;

const REGEX_KEY_LITERAL_RE = /^\/.+\/[a-z]*$/i;

const LOREBOOK_CHROME_CHARS = new Set([
    ...'═─━┄┅┈┉▬▭▮▰~*✦✧★☆✪✫✬✭✮✯❖◈◇♦●○•·«»‹›_=+-',
]);

const ESOTERIC_ALNUM_BADGE_ONLY_RE =
    /^[\p{Script=Runic}\p{Script=Tifinagh}\p{Script=Vai}\p{Script=Ogham}\p{Script=Glagolitic}\p{Script=Gothic}\p{Script=Old_Italic}\p{Lm}\u2100-\u214F\u{1D400}-\u{1D7FF}\u{1F100}-\u{1F1FF}]+$/u;

const STRUCTURAL_BARE_TITLE_WORDS = new Set([
    'overview', 'introduction', 'intro', 'summary', 'notes', 'history', 'background',
    'appearance', 'personality', 'details', 'general', 'index', 'contents', 'profile',
    'sheet', 'template', 'rules', 'mechanics', 'glossary', 'terminology',
]);

const NUMBERED_STRUCTURAL_TITLE_RE =
    /^(?:act|chapter|part|phase|stage|tier|floor|level|room|entry|scene|vol(?:ume)?|book)\b/i;

function isLorebookChromeOrSpace(ch) {
    return LOREBOOK_CHROME_CHARS.has(ch) || /\s/u.test(ch);
}

function trimLorebookChromeEdges(raw) {
    const str = String(raw ?? '');
    if (!str) return '';
    const chars = Array.from(str);
    let start = 0;
    let end = chars.length;
    while (start < end && isLorebookChromeOrSpace(chars[start])) start += 1;
    while (end > start && isLorebookChromeOrSpace(chars[end - 1])) end -= 1;
    return start < end ? chars.slice(start, end).join('') : '';
}

function isDecorativeBracketBadge(rawInner) {
    const clean = trimLorebookChromeEdges(String(rawInner ?? ''))
        .replace(/[\s\uFE0E\uFE0F\u200D\p{Emoji_Modifier}]+/gu, '');
    if (!clean) return true;
    const alnumOnly = clean.replace(/[^\p{L}\p{N}]+/gu, '');
    if (!alnumOnly) return true;
    // Never strip ASCII letters/digits, Roman numerals, or circled/parenthesized numbers (`[A]`, `[7th]`, `[Ⅰ]`, `[①]`).
    if (/[A-Za-z0-9\u2160-\u2188\u2460-\u249B\u24EA-\u24FF]/.test(alnumOnly)) return false;
    if (/\p{No}/u.test(alnumOnly)) return false;
    if (CJK_SCRIPT_RE.test(alnumOnly)) return false;
    return ESOTERIC_ALNUM_BADGE_ONLY_RE.test(alnumOnly);
}

function isEligibleSynthesizedTitleAlias(rawCandidate) {
    const clean = sanitizeSingleLine(rawCandidate);
    if (!clean) return false;
    const isCjk = CJK_SCRIPT_RE.test(clean);
    if (isCjk ? Array.from(clean).length < 2 : Array.from(clean).length < 3) return false;
    if (!/[\p{L}\p{N}]/u.test(clean)) return false;
    const lower = clean.toLowerCase();
    if (isGenericSingleWordTriggerKey(clean)) return false;
    if (TAXONOMY_PREFIX_MAP.has(lower)) return false;
    if (STRUCTURAL_BARE_TITLE_WORDS.has(lower)) return false;
    if (NUMBERED_STRUCTURAL_TITLE_RE.test(clean)) return false;
    return true;
}

function normalizeLorebookTermKey(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function deriveCleanBareTitleCandidate(title) {
    const cleanTitle = sanitizeSingleLine(title);
    if (!cleanTitle) return '';
    let stripped = cleanTitle
        .replace(/\s*\([^()]{1,64}\)\s*$/u, '')
        .replace(/\s+[-–—]\s+[^()]{1,64}$/u, '');
    stripped = trimLorebookChromeEdges(stripped);
    if (!stripped || normalizeLorebookTermKey(stripped) === normalizeLorebookTermKey(cleanTitle)) {
        return '';
    }
    return isEligibleSynthesizedTitleAlias(stripped) ? stripped : '';
}

function deriveSafeWikilinkTarget(title) {
    return String(title ?? '')
        .replace(/[\[\]|#]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const ARTICLE_SINGLE_WORD_RE = /^(the|an|a)\s+([\p{L}\p{M}]+)$/iu;

function stripLeadingArticle(termKey) {
    const str = String(termKey ?? '').trim();
    const stripped = str.replace(/^(?:the|an|a)\s+/i, '').trim();
    return stripped || str;
}

function isNonLinkableCommentTitle(title) {
    const str = String(title ?? '');
    if (!str) return true;
    const exclaimOrQCount = (str.match(/[!！?？]/g) ?? []).length;
    if (exclaimOrQCount >= 2) return true;
    if (/^\s*>/.test(str)) return true;
    if (/(?:\.{3}|…)\s*$/.test(str)) return true;
    return false;
}

function buildCapitalizedTermRegex(term) {
    const cps = Array.from(term);
    const first = cps[0] ?? '';
    let pattern = escapeRegExp(first.toUpperCase());
    for (let i = 1; i < cps.length; i += 1) {
        const cp = cps[i];
        const up = cp.toUpperCase();
        const lo = cp.toLowerCase();
        if (up !== lo && Array.from(up).length === 1 && Array.from(lo).length === 1) {
            pattern += `[${escapeRegExp(up)}${escapeRegExp(lo)}]`;
        } else {
            pattern += escapeRegExp(cp);
        }
    }
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])${pattern}(?![\\p{L}\\p{M}\\p{N}_-])`, 'u');
}

function buildArticleHeadCapitalizedRegex(term) {
    const m = String(term ?? '').match(ARTICLE_SINGLE_WORD_RE);
    if (!m) return buildCapitalizedTermRegex(term);
    const artCps = Array.from(m[1].toLowerCase());
    const artPat = artCps.map((ch, idx) => (idx === 0 ? `[${ch.toUpperCase()}${ch}]` : escapeRegExp(ch))).join('');
    const headCps = Array.from(m[2]);
    const headFirst = headCps[0] ?? '';
    let headPat = escapeRegExp(headFirst.toUpperCase());
    for (let i = 1; i < headCps.length; i += 1) {
        const cp = headCps[i];
        const up = cp.toUpperCase();
        const lo = cp.toLowerCase();
        if (up !== lo && Array.from(up).length === 1 && Array.from(lo).length === 1) {
            headPat += `[${escapeRegExp(up)}${escapeRegExp(lo)}]`;
        } else {
            headPat += escapeRegExp(cp);
        }
    }
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])${artPat}\\s+${headPat}(?:'s|')?(?![\\p{L}\\p{M}\\p{N}_-])`, 'u');
}

const TAXONOMY_PREFIX_MAP = new Map([
    ['character', 'character'],
    ['characters', 'character'],
    ['npc', 'character'],
    ['npcs', 'character'],
    ['char', 'character'],
    ['pc', 'character'],
    ['persona', 'character'],
    ['protagonist', 'character'],
    ['antagonist', 'character'],
    ['cast', 'character'],
    ['location', 'location'],
    ['locations', 'location'],
    ['place', 'location'],
    ['places', 'location'],
    ['region', 'location'],
    ['area', 'location'],
    ['city', 'location'],
    ['town', 'location'],
    ['setting', 'location'],
    ['faction', 'faction'],
    ['factions', 'faction'],
    ['group', 'faction'],
    ['organization', 'faction'],
    ['guild', 'faction'],
    ['order', 'faction'],
    ['item', 'item'],
    ['items', 'item'],
    ['artifact', 'item'],
    ['weapon', 'item'],
    ['equipment', 'item'],
    ['relic', 'item'],
    ['event', 'event'],
    ['events', 'event'],
    ['quest', 'event'],
    ['situation', 'situation'],
    ['lore', 'lore'],
    ['world', 'lore'],
    ['history', 'lore'],
    ['magic', 'lore'],
    ['system', 'lore'],
    ['mechanic', 'lore'],
    ['mechanics', 'lore'],
    ['rule', 'lore'],
    ['rules', 'lore'],
    ['glossary', 'lore'],
    ['species', 'lore'],
    ['race', 'lore'],
    ['flora', 'lore'],
    ['fauna', 'lore'],
    ['culture', 'lore'],
    ['info', 'lore'],
    ['meta', 'lore'],
]);

const SELECTIVE_LOGIC_TO_ST_CODE = Object.freeze({
    and_any: 0,
    not_all: 1,
    not_any: 2,
    and_all: 3,
});

/**
 * Strips decorative SillyTavern lorebook divider/star framing (`═══ ★ Name ★ ═══`) and
 * explicit category prefix tags (`[Character] Name`, `【Location】Name`), returning
 * `{ title, inferredType }` without corrupting pure-emoji titles (`🗡️`) or non-category
 * bracketed titles (`[7th Legion] Outpost`).
 */
export function normalizeLorebookTitleChrome(rawCandidate) {
    const single = sanitizeSingleLine(rawCandidate);
    if (!single) return { title: '', inferredType: '' };
    // Preserve pure dot/slash edge-case titles like `A/B/...Dot` while stripping framing dividers.
    if (/^\.+$/.test(single)) {
        return { title: single, inferredType: '' };
    }
    let working = trimLorebookChromeEdges(single);
    if (!working) {
        return { title: '', inferredType: '' };
    }

    let inferredType = '';
    for (let pass = 0; pass < 4; pass += 1) {
        if (!/^\.+$/.test(working)) {
            working = trimLorebookChromeEdges(working);
        }
        if (!working) {
            return { title: '', inferredType };
        }

        const bareCategoryMatch = working.match(/^(?:\[\s*([^\[\]]{1,32})\s*\]|【\s*([^【】]{1,32})\s*】)$/u);
        if (bareCategoryMatch) {
            const rawTag = String(bareCategoryMatch[1] ?? bareCategoryMatch[2] ?? '').trim().toLowerCase();
            const mappedType = TAXONOMY_PREFIX_MAP.get(rawTag);
            if (mappedType) {
                return { title: '', inferredType: inferredType || mappedType };
            }
            if (isDecorativeBracketBadge(bareCategoryMatch[1] ?? bareCategoryMatch[2])) {
                return { title: '', inferredType };
            }
        }

        let changed = false;
        const prefixMatch = working.match(/^(?:\[\s*([^\[\]]{1,32})\s*\]|【\s*([^【】]{1,32})\s*】)\s*[-:–—|]*\s*(.+)$/u);
        if (prefixMatch) {
            const rawInner = String(prefixMatch[1] ?? prefixMatch[2] ?? '');
            const rawTag = rawInner.trim().toLowerCase();
            const rest = trimLorebookChromeEdges(String(prefixMatch[3] ?? ''));
            const mappedType = TAXONOMY_PREFIX_MAP.get(rawTag);
            if (mappedType && rest && /[\p{L}\p{N}]/u.test(rest)) {
                if (!inferredType) inferredType = mappedType;
                working = rest;
                changed = true;
            } else if (mappedType && !rest) {
                return { title: '', inferredType: inferredType || mappedType };
            } else if (isDecorativeBracketBadge(rawInner) && rest && /[\p{L}\p{N}]/u.test(rest)) {
                working = rest;
                changed = true;
            }
        }

        const suffixMatch = working.match(/^(.+?)\s*[-:–—|]*\s*(?:\[\s*([^\[\]]{1,32})\s*\]|【\s*([^【】]{1,32})\s*】)$/u);
        if (suffixMatch) {
            const head = trimLorebookChromeEdges(String(suffixMatch[1] ?? ''));
            const rawInner = String(suffixMatch[2] ?? suffixMatch[3] ?? '');
            if (isDecorativeBracketBadge(rawInner) && head && /[\p{L}\p{N}]/u.test(head)) {
                working = head;
                changed = true;
            }
        }

        const barePictographPrefix = working.match(
            /^[\p{Extended_Pictographic}\p{So}\uFE0E\uFE0F\u200D\p{Emoji_Modifier}]+(?:\s+|[-:–—|]+\s*)(.+)$/u,
        );
        if (barePictographPrefix) {
            const rest = trimLorebookChromeEdges(String(barePictographPrefix[1] ?? ''));
            if (rest && /[\p{L}\p{N}]/u.test(rest)) {
                working = rest;
                changed = true;
            }
        }

        if (!changed) break;
    }

    // Unwrap full outer `[Entity Name]` / `【Entity Name】` wrapper so title matches `safeTarget` 1:1.
    const fullBracketWrap = working.match(/^(?:\[([^\[\]|#]{2,80})\]|【([^【】|#]{2,80})】)$/u);
    if (fullBracketWrap) {
        const inner = trimLorebookChromeEdges(String(fullBracketWrap[1] ?? fullBracketWrap[2] ?? ''));
        if (inner && /[\p{L}\p{N}]/u.test(inner)) {
            working = inner;
        }
    }

    return { title: working, inferredType };
}

export function formatConstantTokenImportNotice(constantTokenEstimate, constantCount) {
    const tokens = Math.max(0, Math.round(Number(constantTokenEstimate) || 0));
    const count = Math.max(0, Math.round(Number(constantCount) || 0));
    if (tokens < CONSTANT_TOKEN_NOTICE_THRESHOLD || count <= 0) return '';
    return `High always-on context (~${tokens} tokens across ${count} constant ${count === 1 ? 'note' : 'notes'}) — unpin background entries in Vault Manager to save per-turn budget.`;
}

function badInputError(message) {
    const err = new Error(message);
    err.statusCode = 400;
    return err;
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripControlChars(value) {
    return String(value ?? '').replace(CONTROL_CHARS_RE, '');
}

function sanitizeSingleLine(value) {
    return stripControlChars(value)
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function yamlQuote(value) {
    const clean = stripControlChars(value)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t');
    return `"${clean}"`;
}

function slugifyTag(raw) {
    return sanitizeSingleLine(raw)
        .replace(/^#+/, '')
        .toLowerCase()
        .replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+/gu, '')
        .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-')
        .replace(/(^|[^\p{L}\p{N}\p{M}])\p{M}+/gu, '$1')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function capSlugUtf8Bytes(slug, fullSource, maxBytes = 120) {
    if (Buffer.byteLength(slug, 'utf8') <= maxBytes) {
        return slug;
    }
    const shortHash = createHash('sha256').update(String(fullSource ?? slug), 'utf8').digest('hex').slice(0, 8);
    const maxPrefixBytes = Math.max(16, maxBytes - 9); // Reserve `-<8-char-hex>`
    let prefix = '';
    let usedBytes = 0;
    for (const cp of slug) {
        const cpBytes = Buffer.byteLength(cp, 'utf8');
        if (usedBytes + cpBytes > maxPrefixBytes) break;
        prefix += cp;
        usedBytes += cpBytes;
    }
    const cleanPrefix = prefix.replace(/[-.]+$/g, '');
    return cleanPrefix ? `${cleanPrefix}-${shortHash}` : `entry-${shortHash}`;
}

function sanitizeSubDir(subDir) {
    const segs = stripControlChars(subDir)
        .replace(/\\/g, '/')
        .split('/')
        .map(s => s.trim())
        .filter(s => s && s !== '.' && s !== '..' && !s.startsWith('.'));
    return segs.length > 0 ? segs.join('/') : 'lorebook';
}

function normalizeKeyList(raw) {
    if (Array.isArray(raw)) {
        return raw
            .map(item => sanitizeSingleLine(item))
            .filter(Boolean);
    }
    if (typeof raw === 'string') {
        return raw
            .split(',')
            .map(item => sanitizeSingleLine(item))
            .filter(Boolean);
    }
    return [];
}

function dedupeCaseInsensitive(items) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const clean = String(item ?? '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
    }
    return out;
}

function getEntrySortOrder(entry, rawKey, idx) {
    const candidates = [
        entry.displayIndex,
        entry.order,
        entry.insertion_order,
        entry.uid,
        rawKey,
    ];
    for (const c of candidates) {
        if (c !== undefined && c !== null && c !== '' && Number.isFinite(Number(c))) {
            return Number(c);
        }
    }
    return idx;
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

function splitInlineProtectedSegments(text) {
    const out = [];
    let buf = '';
    let i = 0;

    const flushBuf = () => {
        if (buf.length > 0) {
            out.push({ text: buf, protected: false });
            buf = '';
        }
    };

    while (i < text.length) {
        // 1. Inline code span (`...` / ``...``)
        if (text[i] === '`') {
            let openEnd = i;
            while (openEnd < text.length && text[openEnd] === '`') openEnd += 1;
            const tickLen = openEnd - i;
            let search = openEnd;
            let closeEnd = -1;
            while (search < text.length) {
                if (text[search] !== '`') {
                    search += 1;
                    continue;
                }
                let runEnd = search;
                while (runEnd < text.length && text[runEnd] === '`') runEnd += 1;
                if (runEnd - search === tickLen) {
                    closeEnd = runEnd;
                    break;
                }
                search = runEnd;
            }
            if (closeEnd !== -1) {
                flushBuf();
                out.push({ text: text.slice(i, closeEnd), protected: true });
                i = closeEnd;
                continue;
            }
            buf += text.slice(i, openEnd);
            i = openEnd;
            continue;
        }

        // 2. Existing wikilink or embed (![[...]] or [[...]])
        if (
            (text[i] === '!' && text.startsWith('[[', i + 1)) ||
            text.startsWith('[[', i)
        ) {
            const closeIdx = text.indexOf(']]', i + (text[i] === '!' ? 3 : 2));
            if (closeIdx !== -1 && !text.slice(i, closeIdx).includes('\n')) {
                flushBuf();
                out.push({ text: text.slice(i, closeIdx + 2), protected: true });
                i = closeIdx + 2;
                continue;
            }
        }

        // 3. Markdown link / image ([label](url) or ![alt](url))
        if (
            (text[i] === '!' && text[i + 1] === '[') ||
            (text[i] === '[' && text[i + 1] !== '[')
        ) {
            const slice = text.slice(i);
            const mdLinkMatch = slice.match(/^!?\[(?:[^\]\\\n]|\\.)*\]\((?:[^)\\\n]|\\.)*\)/);
            if (mdLinkMatch) {
                flushBuf();
                out.push({ text: mdLinkMatch[0], protected: true });
                i += mdLinkMatch[0].length;
                continue;
            }
        }

        buf += text[i];
        i += 1;
    }

    flushBuf();
    return out;
}

function splitProtectedBodySegments(body) {
    const lines = String(body ?? '').split('\n');
    const segments = [];
    let proseLines = [];
    let fenceLines = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    const flushProse = () => {
        if (proseLines.length === 0) return;
        if (segments.length > 0) segments.push({ text: '\n', protected: true });
        segments.push(...splitInlineProtectedSegments(proseLines.join('\n')));
        proseLines = [];
    };

    const flushFence = () => {
        if (fenceLines.length === 0) return;
        if (segments.length > 0) segments.push({ text: '\n', protected: true });
        segments.push({ text: fenceLines.join('\n'), protected: true });
        fenceLines = [];
    };

    for (const line of lines) {
        if (!inFence) {
            const opened = parseFenceOpen(line);
            if (opened) {
                flushProse();
                inFence = true;
                fenceChar = opened.char;
                fenceLen = opened.len;
                fenceLines.push(line);
                continue;
            }
            proseLines.push(line);
        } else {
            fenceLines.push(line);
            if (isFenceClose(line, fenceChar, fenceLen)) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
                flushFence();
            }
        }
    }

    flushProse();
    flushFence();
    return segments;
}

function extractLorebookEntries(input) {
    let data = input;
    if (typeof input === 'string') {
        try {
            data = JSON.parse(input);
        } catch (err) {
            throw badInputError(`Invalid lorebook JSON: ${err.message}`);
        }
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw badInputError('Lorebook input must be a JSON object.');
    }

    let rawEntries = null;
    if (
        data.data &&
        typeof data.data === 'object' &&
        !Array.isArray(data.data) &&
        Object.prototype.hasOwnProperty.call(data.data, 'character_book')
    ) {
        const book = data.data.character_book;
        if (!book || typeof book !== 'object' || Array.isArray(book) || !Array.isArray(book.entries)) {
            throw badInputError('Malformed data.character_book: expected an object with an entries array.');
        }
        rawEntries = book.entries;
    } else if (Object.prototype.hasOwnProperty.call(data, 'character_book')) {
        const book = data.character_book;
        if (!book || typeof book !== 'object' || Array.isArray(book) || !Array.isArray(book.entries)) {
            throw badInputError('Malformed character_book: expected an object with an entries array.');
        }
        rawEntries = book.entries;
    } else if (Object.prototype.hasOwnProperty.call(data, 'entries')) {
        const entries = data.entries;
        if (!entries || typeof entries !== 'object') {
            throw badInputError('Malformed lorebook: entries must be an object or array.');
        }
        rawEntries = entries;
    } else if (
        data.originalData &&
        typeof data.originalData === 'object' &&
        !Array.isArray(data.originalData) &&
        Object.prototype.hasOwnProperty.call(data.originalData, 'entries')
    ) {
        const entries = data.originalData.entries;
        if (!entries || typeof entries !== 'object') {
            throw badInputError('Malformed originalData.entries: expected an object or array.');
        }
        rawEntries = entries;
    } else {
        throw badInputError('Lorebook JSON must contain entries or character_book.');
    }

    const rawPairs = Array.isArray(rawEntries)
        ? rawEntries.map((entry, idx) => ({ rawKey: String(idx), entry, idx }))
        : Object.entries(rawEntries).map(([rawKey, entry], idx) => ({ rawKey, entry, idx }));

    for (const pair of rawPairs) {
        if (!pair.entry || typeof pair.entry !== 'object' || Array.isArray(pair.entry)) {
            throw badInputError('Lorebook entries must all be entry objects.');
        }
    }

    return rawPairs.sort((a, b) => {
        const diff = getEntrySortOrder(a.entry, a.rawKey, a.idx) - getEntrySortOrder(b.entry, b.rawKey, b.idx);
        if (diff !== 0) return diff;
        return a.idx - b.idx;
    });
}

function deriveSummary(body, fallbackTitle, title = '', aliases = []) {
    const summary = extractSummaryFromMarkdown(body, {
        fallback: fallbackTitle,
        maxWords: 42,
        title: title || fallbackTitle,
        aliases,
    });
    return sanitizeSingleLine(summary || fallbackTitle);
}

function sanitizeKnowerName(rawName) {
    if (typeof rawName !== 'string') return '';
    const single = sanitizeSingleLine(rawName)
        .replace(/^\[\[/, '')
        .replace(/\]\]$/, '')
        .trim();
    if (!single) return '';
    const escaped = escapeStMacros(single).trim();
    if (!escaped || escaped.toLowerCase() === 'public') return '';
    return escaped;
}

/**
 * Fail-closed parser for SillyTavern `1.20.1` World Info `characterFilter` / `character_filter`
 * (current array `{ type, name, state }`, intermediate array with boolean `exclude`, and legacy
 * object `{ isExclude, names, tags }`).
 * - Pure positive `character` `oneOf` allowlists map to `visibility: 'secret'` + `known_by`.
 * - Any unrepresentable non-empty restriction (`excluded`, `isExclude: true`, `required`, `tag`,
 *   `persona`, unknown `type`/`state`, malformed value, or empty resolved names) fails closed to
 *   `visibility: 'secret'`, `knownBy: []`, `disableRag: true`.
 */
function parseLorebookCharacterFilter(entry) {
    const rawFilter = (entry?.characterFilter !== undefined && entry?.characterFilter !== null)
        ? entry.characterFilter
        : entry?.character_filter;
    if (rawFilter === undefined || rawFilter === null) {
        return { visibility: 'public', knownBy: [], disableRag: false, reason: '' };
    }

    const failClosed = reason => ({
        visibility: 'secret',
        knownBy: [],
        disableRag: true,
        reason,
    });

    if (Array.isArray(rawFilter)) {
        if (rawFilter.length === 0) {
            return { visibility: 'public', knownBy: [], disableRag: false, reason: '' };
        }
        const names = [];
        for (const item of rawFilter) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return failClosed('malformed characterFilter item');
            }
            if (item.exclude === true || (item.exclude !== undefined && typeof item.exclude !== 'boolean')) {
                return failClosed('unsupported excluded characterFilter rule');
            }
            if (typeof item.type !== 'string' || item.type.trim().toLowerCase() !== 'character') {
                return failClosed(`unsupported characterFilter type '${String(item.type ?? '')}'`);
            }
            const hasState = item.state !== undefined && item.state !== null && item.state !== '';
            if (hasState && (typeof item.state !== 'string' || item.state.trim().toLowerCase() !== 'oneof')) {
                return failClosed(`unsupported characterFilter state '${String(item.state)}'`);
            }
            if (typeof item.name !== 'string') {
                return failClosed('malformed characterFilter name');
            }
            const clean = sanitizeKnowerName(item.name);
            if (clean) names.push(clean);
        }
        const knownBy = dedupeCaseInsensitive(names);
        if (knownBy.length === 0) {
            return failClosed('characterFilter matched no valid character names');
        }
        return { visibility: 'secret', knownBy, disableRag: false, reason: '' };
    }

    if (typeof rawFilter === 'object') {
        if (rawFilter.names !== undefined && !Array.isArray(rawFilter.names)) {
            return failClosed('malformed legacy characterFilter names');
        }
        if (rawFilter.tags !== undefined && !Array.isArray(rawFilter.tags)) {
            return failClosed('malformed legacy characterFilter tags');
        }
        if (rawFilter.isExclude === true) {
            return failClosed('unsupported legacy characterFilter isExclude');
        }
        if (Array.isArray(rawFilter.tags) && rawFilter.tags.length > 0) {
            return failClosed('unsupported legacy characterFilter tags');
        }
        const rawNames = Array.isArray(rawFilter.names) ? rawFilter.names : [];
        if (rawNames.length === 0) {
            return { visibility: 'public', knownBy: [], disableRag: false, reason: '' };
        }
        const names = [];
        for (const rawName of rawNames) {
            if (typeof rawName !== 'string') {
                return failClosed('malformed legacy characterFilter name');
            }
            const clean = sanitizeKnowerName(rawName);
            if (clean) names.push(clean);
        }
        const knownBy = dedupeCaseInsensitive(names);
        if (knownBy.length === 0) {
            return failClosed('legacy characterFilter matched no valid character names');
        }
        return { visibility: 'secret', knownBy, disableRag: false, reason: '' };
    }

    return failClosed('malformed characterFilter value');
}

/**
 * Deterministically converts SillyTavern World Info JSON or Character Card V2/V3 `character_book`
 * into Obsidian-clean Markdown notes with safe YAML frontmatter, macro escaping, and optional auto-wikilinks.
 */
export function convertLorebookToMarkdownNotes(
    input,
    {
        sourceName = 'lorebook',
        subDir = 'lorebook',
        includeDisabled = false,
        autoLink = true,
    } = {},
) {
    const sortedPairs = extractLorebookEntries(input);
    const entryCount = sortedPairs.length;
    if (entryCount === 0) {
        return {
            notes: [],
            skippedDisabled: 0,
            stats: {
                entryCount: 0,
                convertedCount: 0,
                autoLinkCount: 0,
            },
        };
    }

    const cleanSubDir = sanitizeSubDir(subDir);
    const sourceSlug = slugifyTag(sourceName);
    const usedRelPaths = new Set();
    let skippedDisabled = 0;

    const draftNotes = [];
    for (const { rawKey, entry, idx } of sortedPairs) {
        const disabled = Boolean(entry.disable) || entry.enabled === false;
        if (disabled && !includeDisabled) {
            skippedDisabled += 1;
            continue;
        }

        const rawBody = stripControlChars(entry.content ?? '')
            .replace(/\r\n/g, '\n')
            .trim();
        if (!rawBody) {
            continue;
        }

        const keys = normalizeKeyList(entry.key ?? entry.keys);
        const rawSecondaryKeys = normalizeKeyList(entry.keysecondary ?? entry.secondary_keys);
        const secondaryKeys = dedupeCaseInsensitive(
            rawSecondaryKeys
                .filter(k => !REGEX_KEY_LITERAL_RE.test(k))
                .map(k => escapeStMacros(k.replace(/^\[\[/, '').replace(/\]\]$/, '').trim()))
                .filter(Boolean),
        );
        const constant = Boolean(entry.constant);
        const isSelectiveCompound = Boolean(entry.selective) && secondaryKeys.length > 0;
        const rawSelLogic = entry.selectiveLogic
            ?? entry.selective_logic
            ?? entry.extensions?.selectiveLogic
            ?? entry.extensions?.selective_logic
            ?? 0;
        const selectiveLogic = isSelectiveCompound
            ? normalizeSelectiveLogic(rawSelLogic, true)
            : 'none';

        const fallbackLabel = sanitizeSingleLine(entry.uid ?? rawKey ?? idx) || String(idx);
        const rawComment = sanitizeSingleLine(entry.comment);
        const normComment = normalizeLorebookTitleChrome(rawComment);
        const plainKeys = keys.filter(k => !REGEX_KEY_LITERAL_RE.test(k));
        const normFirstKey = plainKeys[0] ? normalizeLorebookTitleChrome(plainKeys[0]) : { title: '', inferredType: '' };
        const rawTitle = normComment.title
            || normFirstKey.title
            || rawComment
            || keys[0]
            || `Entry ${fallbackLabel}`;
        const title = escapeStMacros(rawTitle);

        const rawCandidateAliases = dedupeCaseInsensitive(
            plainKeys.map(k => escapeStMacros(k)),
        ).filter(a => a.toLowerCase() !== title.toLowerCase());

        const groupSlug = slugifyTag(entry.group ?? '');
        const tags = dedupeCaseInsensitive([
            sourceSlug,
            ...(!isSelectiveCompound
                ? secondaryKeys.map(k => escapeStMacros(k.replace(/^#+/, '').trim()))
                : []),
            groupSlug,
            ...(constant ? ['constant'] : []),
        ]);

        const rawType = typeof entry.extensions?.type === 'string'
            ? sanitizeSingleLine(entry.extensions.type).toLowerCase()
            : '';
        const cleanType = rawType.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
        const inferredType = normComment.inferredType || normFirstKey.inferredType || '';
        const entityType = escapeStMacros(cleanType) || inferredType || 'lore';

        const rawSlug = slugifyId(rawTitle)
            .replace(/\//g, '-')
            .replace(/^\.+/, '')
            .replace(/^-+|-+$/g, '') || 'entry';
        const baseSlug = capSlugUtf8Bytes(rawSlug, rawTitle, 120);
        let uniqueSlug = baseSlug;
        let suffix = 2;
        while (usedRelPaths.has(`${cleanSubDir}/${uniqueSlug}.md`.toLowerCase())) {
            const suffixStr = `-${suffix}`;
            const cappedPrefix = Buffer.byteLength(`${baseSlug}${suffixStr}.md`, 'utf8') <= 155
                ? baseSlug
                : capSlugUtf8Bytes(baseSlug, `${rawTitle}#${suffix}`, 140);
            uniqueSlug = `${cappedPrefix}${suffixStr}`;
            suffix += 1;
        }
        const relPath = `${cleanSubDir}/${uniqueSlug}.md`;
        usedRelPaths.add(relPath.toLowerCase());

        const body = escapeStMacros(rawBody);
        const summary = escapeStMacros(deriveSummary(body, title, title, rawCandidateAliases));
        const candidateBareTitle = deriveCleanBareTitleCandidate(title);
        const safeTargetCandidate = deriveSafeWikilinkTarget(title);
        const synthesizedSafeTarget = (
            safeTargetCandidate
            && normalizeLorebookTermKey(safeTargetCandidate) !== normalizeLorebookTermKey(title)
            && isEligibleSynthesizedTitleAlias(safeTargetCandidate)
        )
            ? safeTargetCandidate
            : '';
        const cleanFirstKeyTitle = normFirstKey.title ? escapeStMacros(normFirstKey.title) : '';

        const charFilter = parseLorebookCharacterFilter(entry);
        draftNotes.push({
            id: uniqueSlug,
            relPath,
            title,
            candidateBareTitle,
            synthesizedSafeTarget,
            cleanFirstKeyTitle,
            entityType,
            visibility: charFilter.visibility,
            knownBy: charFilter.knownBy,
            disableRagByFilter: charFilter.disableRag,
            rawCandidateAliases,
            aliases: [],
            secondaryKeys,
            selectiveLogic,
            tags,
            constant,
            disabled,
            summary,
            body,
        });
    }

    // Cross-entry key DF (`keyOwnerCount` & article-stripped `bareKeyOwnerCount`) computed strictly
    // across active PUBLIC notes BEFORE alias pruning & capping so secret notes never distort public
    // link DF or leak titles into public auto-links.
    const activePublicNotesForDf = draftNotes.filter(n => !n.disabled && n.visibility !== 'secret');
    const dfCorpusSize = activePublicNotesForDf.length;
    const keyOwnerCount = new Map();
    const bareKeyOwnerCount = new Map();
    for (const n of activePublicNotesForDf) {
        const perNoteKeys = new Set();
        const tk = normalizeLorebookTermKey(n.title);
        if (tk) perNoteKeys.add(tk);
        if (n.candidateBareTitle) {
            const btk = normalizeLorebookTermKey(n.candidateBareTitle);
            if (btk) perNoteKeys.add(btk);
        }
        if (n.synthesizedSafeTarget) {
            const stk = normalizeLorebookTermKey(n.synthesizedSafeTarget);
            if (stk) perNoteKeys.add(stk);
        }
        for (const a of n.rawCandidateAliases) {
            const ak = normalizeLorebookTermKey(a);
            if (ak) perNoteKeys.add(ak);
        }
        const perNoteBareKeys = new Set();
        for (const k of perNoteKeys) {
            keyOwnerCount.set(k, (keyOwnerCount.get(k) ?? 0) + 1);
            const bare = stripLeadingArticle(k);
            if (bare) perNoteBareKeys.add(bare);
        }
        for (const bare of perNoteBareKeys) {
            bareKeyOwnerCount.set(bare, (bareKeyOwnerCount.get(bare) ?? 0) + 1);
        }
    }

    const multiOwnerCeiling = dfCorpusSize >= 8
        ? Math.min(3, Math.max(2, Math.floor(dfCorpusSize * 0.25) + 1))
        : 3;
    let prunedAliasCount = 0;

    const scoreAliasSpecificity = (alias, ownerCnt, titleTokensLower) => {
        const trimmed = alias.trim();
        const isMultiWord = /\s/.test(trimmed);
        const isCjk = CJK_SCRIPT_RE.test(trimmed);
        const hasHyphenOrHash = /[-#]/.test(trimmed) && /\p{L}/u.test(trimmed);
        const startsUpper = /^\p{Lu}/u.test(trimmed);
        const inTitle = titleTokensLower.has(trimmed.toLowerCase());
        let score = 0;
        if (ownerCnt <= 1) score += 100;
        else if (ownerCnt === 2) score += 40;
        if (isMultiWord) score += 50;
        if (isCjk && trimmed.length >= 2) score += 45;
        if (hasHyphenOrHash) score += 35;
        if (startsUpper) score += 25;
        if (inTitle) score += 20;
        score += Math.min(20, trimmed.length);
        return score;
    };

    for (const n of draftNotes) {
        const normTitle = normalizeLorebookTermKey(n.title);
        const normBareTitle = n.candidateBareTitle ? normalizeLorebookTermKey(n.candidateBareTitle) : '';
        const normCleanFirstKey = (
            n.cleanFirstKeyTitle
            && isEligibleSynthesizedTitleAlias(n.cleanFirstKeyTitle)
        )
            ? normalizeLorebookTermKey(n.cleanFirstKeyTitle)
            : '';
        const titleTokensLower = new Set(
            (n.title.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [])
                .map(tok => tok.toLowerCase())
                .filter(tok => (CJK_SCRIPT_RE.test(tok) ? tok.length >= 2 : tok.length >= 3)
                    && !isGenericSingleWordTriggerKey(tok)
                    && !TAXONOMY_PREFIX_MAP.has(tok)
                    && !STRUCTURAL_BARE_TITLE_WORDS.has(tok)),
        );
        const isPositiveSelective = n.selectiveLogic === 'and_any' || n.selectiveLogic === 'and_all';

        const keptByKey = new Map();
        let nextOrder = 0;

        // 1. Pre-seed unique (`owners === 1`) synthesized `safeTarget` / `candidateBareTitle` as un-evictable aliases.
        for (const synth of [n.synthesizedSafeTarget, n.candidateBareTitle]) {
            if (!synth) continue;
            const sk = normalizeLorebookTermKey(synth);
            if (!sk || sk === normTitle || keptByKey.has(sk)) continue;
            if ((keyOwnerCount.get(sk) ?? 0) !== 1) continue;
            keptByKey.set(sk, {
                alias: synth,
                origIdx: nextOrder++,
                pinned: true,
                specScore: 2000,
            });
        }

        // 2. Filter & score raw candidate aliases, pinning canonical bare names/titles and withholding
        //    unpinned bare single-word primary keys on positive compound-selective entries (`and_any` / `and_all`).
        n.rawCandidateAliases.forEach(alias => {
            const trimmed = alias.trim();
            const lower = trimmed.toLowerCase();
            const ak = normalizeLorebookTermKey(trimmed);
            if (!ak || ak === normTitle) {
                prunedAliasCount += 1;
                return;
            }
            if (keptByKey.has(ak)) {
                return;
            }
            const owners = keyOwnerCount.get(ak) ?? 1;
            if (owners >= multiOwnerCeiling) {
                prunedAliasCount += 1;
                return;
            }
            if (isGenericSingleWordTriggerKey(trimmed)) {
                prunedAliasCount += 1;
                return;
            }

            const isPinnedCanonical =
                owners === 1
                && !TAXONOMY_PREFIX_MAP.has(lower)
                && !STRUCTURAL_BARE_TITLE_WORDS.has(lower)
                && (
                    (normBareTitle && ak === normBareTitle)
                    || titleTokensLower.has(lower)
                    || (
                        normCleanFirstKey
                        && ak === normCleanFirstKey
                        && (n.rawCandidateAliases.length <= MAX_LOREBOOK_ALIASES_PER_NOTE || titleTokensLower.has(lower))
                    )
                );

            const isCjkMulti = CJK_SCRIPT_RE.test(trimmed) && Array.from(trimmed).length >= 2;
            const isMultiWord = /\s/.test(trimmed);
            const hasHyphenHashOrDigit = /[-#\d]/.test(trimmed) && /\p{L}/u.test(trimmed);
            const isBareSingleWord = !isMultiWord && !isCjkMulti && !hasHyphenHashOrDigit;

            if (isPositiveSelective && isBareSingleWord && !isPinnedCanonical) {
                const isFocusedProperNickname =
                    owners === 1
                    && /^\p{Lu}/u.test(trimmed)
                    && Array.from(trimmed).length >= 3
                    && !TAXONOMY_PREFIX_MAP.has(lower)
                    && !STRUCTURAL_BARE_TITLE_WORDS.has(lower)
                    && n.entityType !== 'lore'
                    && n.rawCandidateAliases.length <= 6;
                if (!isFocusedProperNickname) {
                    prunedAliasCount += 1;
                    return;
                }
            }

            keptByKey.set(ak, {
                alias: trimmed,
                origIdx: nextOrder++,
                pinned: isPinnedCanonical,
                specScore: (isPinnedCanonical ? 1000 : 0) + scoreAliasSpecificity(trimmed, owners, titleTokensLower),
            });
        });

        const kept = Array.from(keptByKey.values());
        const rawKeySet = new Set(n.rawCandidateAliases.map(a => normalizeLorebookTermKey(a)));
        if (kept.length > MAX_LOREBOOK_ALIASES_PER_NOTE) {
            const rawKeptCount = kept.filter(x => rawKeySet.has(normalizeLorebookTermKey(x.alias))).length;
            const topSelected = kept
                .slice()
                .sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || (b.specScore - a.specScore) || (a.origIdx - b.origIdx))
                .slice(0, MAX_LOREBOOK_ALIASES_PER_NOTE);
            const selectedRawCount = topSelected.filter(x => rawKeySet.has(normalizeLorebookTermKey(x.alias))).length;
            prunedAliasCount += Math.max(0, rawKeptCount - selectedRawCount);
            topSelected.sort((a, b) => a.origIdx - b.origIdx);
            n.aliases = topSelected.map(x => x.alias);
        } else {
            n.aliases = kept.map(x => x.alias);
        }
    }

    let autoLinkCount = 0;
    if (autoLink && draftNotes.length > 1) {
        const compiledMatchers = new Map();
        const getMatcher = (term, isCjk, matchMode = 'std') => {
            const cacheKey = `${isCjk ? 'cjk' : matchMode}::${term}`;
            if (!compiledMatchers.has(cacheKey)) {
                if (isCjk) {
                    compiledMatchers.set(cacheKey, { isCjk: true, term, lower: term.toLowerCase() });
                } else if (matchMode === 'cap') {
                    compiledMatchers.set(cacheKey, {
                        isCjk: false,
                        term,
                        lower: term.toLowerCase(),
                        re: buildCapitalizedTermRegex(term),
                    });
                } else if (matchMode === 'artcap') {
                    compiledMatchers.set(cacheKey, {
                        isCjk: false,
                        term,
                        lower: term.toLowerCase(),
                        re: buildArticleHeadCapitalizedRegex(term),
                    });
                } else {
                    compiledMatchers.set(cacheKey, {
                        isCjk: false,
                        term,
                        lower: term.toLowerCase(),
                        re: new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])${escapeRegExp(term)}(?![\\p{L}\\p{M}\\p{N}_-])`, 'iu'),
                    });
                }
            }
            return compiledMatchers.get(cacheKey);
        };

        const globalCandidates = [];
        draftNotes.forEach((targetNote, targetIdx) => {
            if (
                targetNote.disabled
                || targetNote.visibility === 'secret'
                || isNonLinkableCommentTitle(targetNote.title)
            ) {
                return;
            }
            const safeTarget = deriveSafeWikilinkTarget(targetNote.title);
            if (!safeTarget) return;

            const titleProperTokens = new Set(
                (targetNote.title.match(/\p{Lu}[\p{L}\p{M}\p{N}_-]*/gu) ?? []).map(t => t.toLowerCase()),
            );
            const isGlossaryLoreTarget =
                targetNote.entityType === 'lore'
                && (targetNote.selectiveLogic !== 'none' || targetNote.rawCandidateAliases.length >= 8);

            const terms = [targetNote.title, ...targetNote.aliases];
            terms.forEach((rawTerm, termOrd) => {
                const normTerm = String(rawTerm ?? '').normalize('NFC').trim();
                const isCjk = CJK_SCRIPT_RE.test(normTerm);
                const cps = Array.from(normTerm);
                if (isCjk ? cps.length < 2 : cps.length < 3) return;
                const lookupKey = normalizeLorebookTermKey(normTerm);
                if (!lookupKey || (keyOwnerCount.get(lookupKey) ?? 0) !== 1) return;
                if (isGenericSingleWordTriggerKey(normTerm)) return;

                const isTitle = termOrd === 0;
                const bareTermKey = stripLeadingArticle(lookupKey);
                if (!isTitle) {
                    if ((bareKeyOwnerCount.get(bareTermKey) ?? 0) > 1) return;
                    if (isGenericSingleWordTriggerKey(bareTermKey)) return;
                    if (STRUCTURAL_BARE_TITLE_WORDS.has(bareTermKey)) return;
                    if (TAXONOMY_PREFIX_MAP.has(bareTermKey)) return;
                }

                const isMultiWord = /\s/.test(normTerm);
                const hasHyphenOrDigit = /[-#\d]/.test(normTerm) && /\p{L}/u.test(normTerm);
                const firstCp = cps[0] ?? '';
                const isBicameralFirst = firstCp.toUpperCase() !== firstCp.toLowerCase();
                const startsUpper = /^\p{Lu}/u.test(firstCp);

                let matchMode = 'std';
                if (!isCjk && !isMultiWord && !hasHyphenOrDigit) {
                    if (!isTitle && cps.length < 4) return;
                    if (!isTitle && !startsUpper && !titleProperTokens.has(normTerm.toLowerCase()) && !/\p{L}/u.test(firstCp)) {
                        return;
                    }
                    // Require capitalized match in prose for all single-word bicameral titles & aliases
                    // so lowercase common nouns ("environments", "civilization", "witchcraft") never auto-link.
                    if (isBicameralFirst) {
                        matchMode = 'cap';
                    }
                } else if (!isCjk) {
                    const artMatch = normTerm.match(ARTICLE_SINGLE_WORD_RE);
                    if (artMatch) {
                        const headFirst = Array.from(artMatch[2])[0] ?? '';
                        if (headFirst && headFirst.toUpperCase() !== headFirst.toLowerCase()) {
                            matchMode = 'artcap';
                        }
                    }
                }

                const isSingleWordNonCjkLoreTarget =
                    targetNote.entityType === 'lore' && !isCjk && !isMultiWord && !hasHyphenOrDigit;

                globalCandidates.push({
                    targetIdx,
                    safeTarget,
                    isTitle,
                    bareTermKey,
                    isConstantBlockedLoreTarget: isGlossaryLoreTarget || isSingleWordNonCjkLoreTarget,
                    matcher: getMatcher(normTerm, isCjk, matchMode),
                    len: normTerm.length,
                });
            });
        });

        globalCandidates.sort((a, b) => {
            if (b.len !== a.len) return b.len - a.len;
            if (a.isTitle !== b.isTitle) return a.isTitle ? -1 : 1;
            return a.targetIdx - b.targetIdx;
        });

        draftNotes.forEach((note, selfIdx) => {
            const lowerBody = note.body.toLowerCase();
            const selfBareTitle = stripLeadingArticle(normalizeLorebookTermKey(note.title));
            const segments = splitProtectedBodySegments(note.body);
            const linkedTargets = new Set();

            for (const cand of globalCandidates) {
                if (cand.targetIdx === selfIdx) continue;
                if (cand.bareTermKey && cand.bareTermKey === selfBareTitle) continue;
                if (note.constant && cand.isConstantBlockedLoreTarget) continue;
                if (linkedTargets.has(cand.targetIdx)) continue;
                if (!lowerBody.includes(cand.matcher.lower)) continue;

                for (let sIdx = 0; sIdx < segments.length; sIdx++) {
                    const seg = segments[sIdx];
                    if (seg.protected) continue;

                    let matchStart = -1;
                    let matchedText = '';
                    if (cand.matcher.isCjk) {
                        const pos = seg.text.indexOf(cand.matcher.term);
                        if (pos !== -1) {
                            matchStart = pos;
                            matchedText = cand.matcher.term;
                        }
                    } else {
                        const m = cand.matcher.re.exec(seg.text);
                        if (m) {
                            matchStart = m.index;
                            matchedText = m[0];
                        }
                    }

                    if (matchStart === -1) continue;

                    const safeAlias = matchedText.replace(/[\[\]|]+/g, ' ').replace(/\s+/g, ' ').trim();
                    const wikilink = (!safeAlias || safeAlias === cand.safeTarget)
                        ? `[[${cand.safeTarget}]]`
                        : `[[${cand.safeTarget}|${safeAlias}]]`;

                    const before = seg.text.slice(0, matchStart);
                    const after = seg.text.slice(matchStart + matchedText.length);
                    const replacement = [];
                    if (before) replacement.push({ text: before, protected: false });
                    replacement.push({ text: wikilink, protected: true });
                    if (after) replacement.push({ text: after, protected: false });

                    segments.splice(sIdx, 1, ...replacement);
                    linkedTargets.add(cand.targetIdx);
                    autoLinkCount += 1;
                    break;
                }
            }

            note.body = segments.map(s => s.text).join('');
        });
    }

    let constantCount = 0;
    let constantTokenEstimate = 0;
    let selectiveCount = 0;
    let secretCount = 0;
    let restrictedFilterDisabledCount = 0;

    const notes = draftNotes.map(n => {
        if (n.constant && !n.disabled && !n.disableRagByFilter) {
            constantCount += 1;
            constantTokenEstimate += estimateTokens(n.body);
        }
        if (n.selectiveLogic !== 'none' && n.secondaryKeys.length > 0) {
            selectiveCount += 1;
        }
        if (n.visibility === 'secret') {
            secretCount += 1;
        }
        if (n.disableRagByFilter) {
            restrictedFilterDisabledCount += 1;
        }
        const ragDisabled = (includeDisabled && n.disabled) || n.disableRagByFilter;
        const fmLines = [
            '---',
            `id: ${yamlQuote(n.id)}`,
            `title: ${yamlQuote(n.title)}`,
            `type: ${yamlQuote(n.entityType)}`,
            `visibility: ${n.visibility === 'secret' ? 'secret' : 'public'}`,
        ];
        if (n.knownBy.length > 0) {
            fmLines.push('known_by:');
            for (const k of n.knownBy) {
                fmLines.push(`  - ${yamlQuote(k)}`);
            }
        }
        if (ragDisabled) {
            fmLines.push('rag: false');
        }
        if (n.constant) {
            fmLines.push('constant: true');
        }
        if (n.aliases.length > 0) {
            fmLines.push('aliases:');
            for (const a of n.aliases) {
                fmLines.push(`  - ${yamlQuote(a)}`);
            }
        } else {
            fmLines.push('aliases: []');
        }
        if (n.tags.length > 0) {
            fmLines.push('tags:');
            for (const t of n.tags) {
                fmLines.push(`  - ${yamlQuote(t)}`);
            }
        } else {
            fmLines.push('tags: []');
        }
        if (n.selectiveLogic !== 'none' && n.secondaryKeys.length > 0) {
            fmLines.push(`selective_logic: ${yamlQuote(n.selectiveLogic)}`);
            fmLines.push('secondary_keys:');
            for (const sk of n.secondaryKeys) {
                fmLines.push(`  - ${yamlQuote(sk)}`);
            }
        }
        fmLines.push(`summary: ${yamlQuote(n.summary)}`);
        fmLines.push('---');

        const content = `${fmLines.join('\n')}\n${n.body}\n`;
        return {
            relPath: n.relPath,
            content,
            title: n.title,
            entityType: n.entityType,
            visibility: n.visibility,
            knownBy: n.knownBy,
            ragEnabled: !ragDisabled,
            aliases: n.aliases,
            tags: n.tags,
            constant: n.constant,
            selectiveLogic: n.selectiveLogic,
            secondaryKeys: n.secondaryKeys,
        };
    });

    const warnings = [];
    const constantNotice = formatConstantTokenImportNotice(constantTokenEstimate, constantCount);
    if (constantNotice) warnings.push(constantNotice);
    if (restrictedFilterDisabledCount > 0) {
        const noun = restrictedFilterDisabledCount === 1 ? 'entry uses' : 'entries use';
        const verb = restrictedFilterDisabledCount === 1 ? 'was' : 'were';
        warnings.push(
            `${restrictedFilterDisabledCount} lorebook ${noun} unsupported SillyTavern characterFilter rules (excluded/required/tag/persona/malformed) and ${verb} imported fail-closed as visibility: secret with rag: false.`,
        );
    }

    return {
        notes,
        skippedDisabled,
        ...(warnings.length > 0 ? { warnings } : {}),
        stats: {
            entryCount,
            convertedCount: notes.length,
            autoLinkCount,
            constantCount,
            constantTokenEstimate,
            selectiveCount,
            prunedAliasCount,
            secretCount,
            restrictedFilterDisabledCount,
        },
    };
}

const SECRET_YAML_HINT_RE = /(?:^|[\n,{])[ \t]*(?:['"]?visibility['"]?[ \t]*:[ \t]*(?:[|>][+-]?[ \t]*\n[ \t]*)?['"]?(?:secret|private)\b|['"]?secret['"]?[ \t]*:[ \t]*true\b|['"]?(?:known_by|knownBy|witnesses)['"]?[ \t]*:)/im;

/**
 * Fail-closed check for whether a parsed Markdown note is secret/private.
 * Protects notes whose YAML frontmatter is malformed but contains secret/known_by directives.
 */
export function isNoteSecretFailClosed(inspected) {
    if (!inspected || typeof inspected !== 'object') return false;
    if (inspected.properties?.visibility === 'secret') return true;
    if (inspected.hasFrontmatter && !inspected.yamlValid) {
        return SECRET_YAML_HINT_RE.test(String(inspected.frontmatterText ?? ''));
    }
    return false;
}

/**
 * Extracts the first `# H1` heading outside fenced code blocks for notes without YAML `title`.
 */
export function extractFirstH1OutsideFences(markdown) {
    const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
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
                continue;
            }
            const h1 = line.match(/^#\s+(.+?)\s*$/);
            if (h1) return h1[1].trim();
        } else if (isFenceClose(line, fenceChar, fenceLen)) {
            inFence = false;
            fenceChar = '';
            fenceLen = 0;
        }
    }
    return '';
}

function comparePosixPaths(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * Deterministically converts Obsidian/RavenVault Markdown notes into a SillyTavern World Info
 * (Lorebook) `.json` object.
 *
 * Mapping:
 *   - `title` + `aliases` + `tags` -> `key` (deduplicated case-insensitively)
 *   - `constant: true` (or vault-meta pin override) -> `constant: true`
 *   - `enabled: false` / `rag: false` / `draft: true` / vault-meta muted -> `disable: true`
 *   - `summary` (falling back to `title`) -> `comment`
 *   - Markdown body -> `content`
 *
 * Privacy Guardrail: excludes `visibility: secret` notes by default (`includeSecrets = false`)
 * so per-character GM secrets never leak into flat SillyTavern Lorebooks without explicit opt-in.
 */
export function convertMarkdownNotesToLorebook(
    notes,
    {
        includeSecrets = false,
        includeDisabled = true,
        candidateHostDirs = [],
    } = {},
) {
    if (!Array.isArray(notes)) {
        throw badInputError('notes must be an array.');
    }

    const normalized = notes.map((note, idx) => {
        if (!note || typeof note !== 'object') {
            throw badInputError(`notes[${idx}] must be an object.`);
        }
        if (note.relPath !== undefined && note.relPath !== null && typeof note.relPath !== 'string') {
            throw badInputError(`notes[${idx}].relPath must be a string when provided.`);
        }
        if (note.content !== undefined && note.content !== null && typeof note.content !== 'string') {
            throw badInputError(`notes[${idx}].content must be a string when provided.`);
        }
        const cleanRelPath = stripControlChars(note.relPath ?? `note-${idx}.md`)
            .replace(/\\/g, '/')
            .replace(/^\/+/, '')
            .trim() || `note-${idx}.md`;
        return {
            relPath: cleanRelPath,
            content: String(note.content ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'),
            disabled: Boolean(note.disabled),
            pinned: note.pinned === true,
            unpinned: note.unpinned === true,
        };
    });

    normalized.sort((a, b) => comparePosixPaths(a.relPath, b.relPath));

    const entries = {};
    let exportedCount = 0;
    let skippedSecretCount = 0;
    let secretCount = 0;
    let skippedDisabledCount = 0;

    for (const note of normalized) {
        const inspected = inspectMarkdownNote({
            relPath: note.relPath,
            content: note.content,
            candidateHostDirs,
        });

        const isSecret = isNoteSecretFailClosed(inspected);
        if (isSecret) {
            secretCount += 1;
            if (!includeSecrets) {
                skippedSecretCount += 1;
                continue;
            }
        }

        const isDisabled = inspected.properties.rag === false || note.disabled;
        if (isDisabled && !includeDisabled) {
            skippedDisabledCount += 1;
            continue;
        }

        const yamlConstant = inspected.properties.constant === true;
        const isConstant = note.pinned ? true : (note.unpinned ? false : yamlConstant);

        const fileStem = path.posix.basename(note.relPath, path.posix.extname(note.relPath)) || 'Untitled';
        const title = sanitizeSingleLine(
            inspected.properties.title || extractFirstH1OutsideFences(inspected.body) || fileStem,
        ) || fileStem;

        const aliases = (inspected.properties.aliases || [])
            .map(sanitizeSingleLine)
            .filter(Boolean);
        const tags = (inspected.properties.tags || [])
            .map(sanitizeSingleLine)
            .filter(Boolean);

        const secondaryKeys = dedupeCaseInsensitive(
            (inspected.properties.secondaryKeys || []).map(sanitizeSingleLine).filter(Boolean),
        );
        const resolvedSelectiveLogic = normalizeSelectiveLogic(
            inspected.properties.selectiveLogic ?? (secondaryKeys.length > 0 ? 'and_any' : 'none'),
            secondaryKeys.length > 0,
        );
        const hasSelectiveRule = resolvedSelectiveLogic !== 'none' && secondaryKeys.length > 0;
        const secLowerSet = hasSelectiveRule
            ? new Set(secondaryKeys.map(s => s.toLowerCase()))
            : null;
        const exportTagsForKeys = hasSelectiveRule
            ? tags.filter(t => t.toLowerCase() !== 'constant' && !secLowerSet.has(t.toLowerCase()))
            : tags;
        const exportAliasesForKeys = hasSelectiveRule
            ? aliases.filter(a => !secLowerSet.has(a.toLowerCase()))
            : aliases;
        const keys = dedupeCaseInsensitive([title, ...exportAliasesForKeys, ...exportTagsForKeys]);

        const summary = sanitizeSingleLine(inspected.properties.summary);
        const comment = summary || title;
        const body = stripControlChars(inspected.body).replace(/\r\n/g, '\n').trim();
        const entityType = sanitizeSingleLine(inspected.properties.type || 'note').toLowerCase() || 'note';

        const uid = exportedCount;
        entries[String(uid)] = {
            uid,
            key: keys,
            keysecondary: hasSelectiveRule ? secondaryKeys : [],
            comment,
            content: body,
            constant: isConstant,
            vectorized: false,
            selective: true,
            selectiveLogic: hasSelectiveRule ? (SELECTIVE_LOGIC_TO_ST_CODE[resolvedSelectiveLogic] ?? 0) : 0,
            addMemo: true,
            order: 100 + uid,
            position: 0,
            disable: isDisabled,
            excludeRecursion: false,
            preventRecursion: false,
            delayUntilRecursion: false,
            probability: 100,
            useProbability: true,
            depth: 4,
            group: entityType === 'note' ? '' : entityType,
            groupOverride: false,
            groupWeight: 100,
            scanDepth: null,
            caseSensitive: null,
            matchWholeWords: null,
            useGroupScoring: null,
            automationId: '',
            role: null,
            sticky: 0,
            cooldown: 0,
            delay: 0,
            displayIndex: uid,
            extensions: {
                type: entityType,
                relPath: note.relPath,
            },
        };
        exportedCount += 1;
    }

    return {
        lorebook: { entries },
        exportedCount,
        skippedSecretCount,
        secretCount,
        skippedDisabledCount,
    };
}

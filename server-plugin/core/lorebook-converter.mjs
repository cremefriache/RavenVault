/**
 * Deterministic Zero-LLM SillyTavern World Info & Character Card V2/V3 `character_book`
 * to Obsidian Markdown Note Converter (`v1.1` Vault-RAG).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
    cleanMarkdownForSummary,
    inspectMarkdownNote,
    slugifyId,
} from './markdown-parser.mjs';
import { escapeStMacros } from './vault-index.mjs';

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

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
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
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

function deriveSummary(body, fallbackTitle) {
    const firstBlock = String(body ?? '')
        .split(/\n{2,}/)
        .map(p => cleanMarkdownForSummary(p))
        .find(Boolean) ?? '';
    const words = firstBlock.split(/\s+/).filter(Boolean);
    const trimmed = words.length > 42
        ? `${words.slice(0, 42).join(' ').replace(/[,:;]+$/, '')}...`
        : firstBlock;
    return sanitizeSingleLine(trimmed || fallbackTitle);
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
        const secondaryKeys = normalizeKeyList(entry.keysecondary ?? entry.secondary_keys);
        const constant = Boolean(entry.constant);

        const fallbackLabel = sanitizeSingleLine(entry.uid ?? rawKey ?? idx) || String(idx);
        const rawTitle = sanitizeSingleLine(entry.comment) || keys[0] || `Entry ${fallbackLabel}`;
        const title = escapeStMacros(rawTitle);

        const aliases = dedupeCaseInsensitive(
            keys.map(k => escapeStMacros(k)),
        ).filter(a => a.toLowerCase() !== title.toLowerCase());

        const groupSlug = slugifyTag(entry.group ?? '');
        const tags = dedupeCaseInsensitive([
            sourceSlug,
            ...secondaryKeys.map(k => escapeStMacros(k.replace(/^#+/, '').trim())),
            groupSlug,
            ...(constant ? ['constant'] : []),
        ]);

        const rawType = typeof entry.extensions?.type === 'string'
            ? sanitizeSingleLine(entry.extensions.type).toLowerCase()
            : '';
        const cleanType = rawType.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
        const entityType = escapeStMacros(cleanType) || 'lore';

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
        const summary = escapeStMacros(deriveSummary(body, title));

        draftNotes.push({
            id: uniqueSlug,
            relPath,
            title,
            entityType,
            aliases,
            tags,
            constant,
            disabled,
            summary,
            body,
        });
    }

    let autoLinkCount = 0;
    if (autoLink && draftNotes.length > 1) {
        const compiledMatchers = new Map();
        const getMatcher = (term, isCjk) => {
            const cacheKey = `${isCjk ? 'cjk' : 'std'}::${term}`;
            if (!compiledMatchers.has(cacheKey)) {
                compiledMatchers.set(
                    cacheKey,
                    isCjk
                        ? { isCjk: true, term, lower: term.toLowerCase() }
                        : {
                            isCjk: false,
                            term,
                            lower: term.toLowerCase(),
                            re: new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(term)}(?![\\p{L}\\p{N}_-])`, 'iu'),
                        },
                );
            }
            return compiledMatchers.get(cacheKey);
        };

        const globalCandidates = [];
        draftNotes.forEach((targetNote, targetIdx) => {
            const safeTarget = targetNote.title
                .replace(/[\[\]|#]+/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            if (!safeTarget) return;

            const terms = [targetNote.title, ...targetNote.aliases];
            terms.forEach((rawTerm, termOrd) => {
                const normTerm = String(rawTerm ?? '').normalize('NFC').trim();
                const isCjk = CJK_SCRIPT_RE.test(normTerm);
                if (isCjk ? normTerm.length < 2 : normTerm.length < 3) return;
                globalCandidates.push({
                    targetIdx,
                    safeTarget,
                    isTitle: termOrd === 0,
                    matcher: getMatcher(normTerm, isCjk),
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
            const segments = splitProtectedBodySegments(note.body);
            const linkedTargets = new Set();

            for (const cand of globalCandidates) {
                if (cand.targetIdx === selfIdx) continue;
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

    const notes = draftNotes.map(n => {
        const fmLines = [
            '---',
            `id: ${yamlQuote(n.id)}`,
            `title: ${yamlQuote(n.title)}`,
            `type: ${yamlQuote(n.entityType)}`,
            'visibility: public',
        ];
        if (includeDisabled && n.disabled) {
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
        fmLines.push(`summary: ${yamlQuote(n.summary)}`);
        fmLines.push('---');

        const content = `${fmLines.join('\n')}\n${n.body}\n`;
        return {
            relPath: n.relPath,
            content,
            title: n.title,
            entityType: n.entityType,
            aliases: n.aliases,
            tags: n.tags,
            constant: n.constant,
        };
    });

    return {
        notes,
        skippedDisabled,
        stats: {
            entryCount,
            convertedCount: notes.length,
            autoLinkCount,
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
        const keys = dedupeCaseInsensitive([title, ...aliases, ...tags]);

        const summary = sanitizeSingleLine(inspected.properties.summary);
        const comment = summary || title;
        const body = stripControlChars(inspected.body).replace(/\r\n/g, '\n').trim();
        const entityType = sanitizeSingleLine(inspected.properties.type || 'note').toLowerCase() || 'note';

        const uid = exportedCount;
        entries[String(uid)] = {
            uid,
            key: keys,
            keysecondary: [],
            comment,
            content: body,
            constant: isConstant,
            vectorized: false,
            selective: true,
            selectiveLogic: 0,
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

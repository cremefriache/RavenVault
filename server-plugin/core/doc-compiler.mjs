/**
 * Optional One-Time Raw Document -> Obsidian Markdown Wiki Compiler (`v1` Vault-RAG).
 *
 * Compiles messy `.txt` / `.md` / extracted `.pdf` / `.docx` setting documents once into
 * clean, human-editable Obsidian Markdown concept pages (`characters/`, `locations/`,
 * `factions/`, `items/`, `lore/`) + `index.md`, using an OpenAI-compatible endpoint
 * (defaults to local KoboldCpp `http://127.0.0.1:5011/v1` with `reasoning_effort: "minimal"`).
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
    normalizeLookupKey,
    normalizeSelectiveLogic,
    parseMarkdownNote,
    slugifyId,
    splitFrontmatter,
} from './markdown-parser.mjs';
import { atomicWriteFile, createTimeoutSignal, httpFetch } from './runtime.mjs';

const FOLDER_BY_TYPE = {
    character: 'characters',
    person: 'characters',
    npc: 'characters',
    location: 'locations',
    place: 'locations',
    faction: 'factions',
    organization: 'factions',
    guild: 'factions',
    item: 'items',
    artifact: 'items',
    event: 'events',
    law: 'lore',
    concept: 'lore',
    lore: 'lore',
};

export const ENTITY_EXTRACT_SYSTEM_PROMPT =
    'You extract canonical worldbuilding entities from source text for an Obsidian wiki. ' +
    'Output ONLY a valid JSON array of objects with keys: ' +
    '{"title": string, "type": "character"|"location"|"faction"|"item"|"lore", "aliases": string[], "summary": string, "related": string[]}. ' +
    'If no distinct entities appear, output []. Keep summaries factual (<= 35 words) and extract at most 12 distinct, substantive entities per chunk.';

export const WIKI_PAGE_SYSTEM_PROMPT =
    'You write concise, factual Obsidian Markdown wiki pages from source material. ' +
    'Do NOT output YAML frontmatter (the caller writes frontmatter). ' +
    'Start with `# <Title>`, followed by a 1-2 sentence overview paragraph, then 1-3 `## <Section>` headings with crisp, concrete facts. ' +
    'Link known sibling entities using Obsidian `[[Entity Title]]` wikilinks where naturally mentioned. ' +
    'When an Existing Wiki Page is provided, preserve all distinct existing facts and integrate new facts from the Source Excerpts into one cohesive, non-repetitive page without discarding prior canon. ' +
    'Never invent unstated lore.';

export const NOTE_MERGE_SYSTEM_PROMPT =
    'You consolidate two Obsidian Markdown lore notes about the same or overlapping subject into one cohesive, non-repetitive Markdown wiki page. ' +
    'Do NOT output YAML frontmatter (the caller writes frontmatter). ' +
    'Start with `# <Target Title>`, followed by a 1-2 sentence overview paragraph, then 1-4 `## <Section>` headings preserving every distinct concrete fact, detail, name, and mechanic from both the Target Note and the Source Note Being Folded In. ' +
    'Link known sibling entities using Obsidian `[[Entity Title]]` wikilinks where naturally mentioned, and do NOT emit `[[wikilink]]` self-links to the Target Title or the Folded Source Title. ' +
    'Never invent unstated lore.';

const COMPILER_IGNORED_DIRS = new Set([
    '.obsidian',
    '.trash',
    '.git',
    '.github',
    'node_modules',
    '_raw',
    'raw',
]);

const COMPILER_IGNORED_FILES = new Set([
    'index.md',
    'schema.md',
    'log.md',
]);

function sanitizeVaultRelPath(rawRel) {
    const clean = String(rawRel ?? '')
        .replace(/[\x00-\x1f\x7f]+/g, '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .trim();
    if (!clean || clean.includes(':')) return '';
    const parts = clean.split('/');
    if (parts.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || COMPILER_IGNORED_DIRS.has(seg))) {
        return '';
    }
    const lower = clean.toLowerCase();
    if (!lower.endsWith('.md')) {
        return '';
    }
    if (COMPILER_IGNORED_FILES.has(parts[parts.length - 1].toLowerCase())) {
        return '';
    }
    return parts.join('/');
}

function parseFrontmatterRelatedList(rawRelated) {
    const list = Array.isArray(rawRelated)
        ? rawRelated
        : (typeof rawRelated === 'string' && rawRelated.trim() ? [rawRelated] : []);
    const out = [];
    for (const entry of list) {
        const cleaned = sanitizeInlineText(entry).replace(/^\[\[|\]\]$/g, '').trim();
        if (cleaned) out.push(cleaned);
    }
    return out;
}

function truncateSurrogateSafe(text, maxChars = 10000) {
    const str = String(text ?? '');
    if (str.length <= maxChars) return str;
    let end = maxChars;
    const prev = str.charCodeAt(end - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) {
        end -= 1;
    }
    return str.slice(0, Math.max(0, end));
}

/**
 * Reads active existing Markdown wiki notes from `vaultDir` so multi-document compilations
 * enrich colliding entity pages in place, preserve user frontmatter (`constant`, `visibility`,
 * `known_by`, `aliases`, `tags`, `related`), auto-link across documents, and maintain a
 * cumulative `wiki/index.md`.
 */
export async function readExistingVaultWikiContext(vaultDir, {
    excludeRelPaths = [],
    disabledRelPaths = [],
    maxDepth = 8,
} = {}) {
    if (!vaultDir || typeof vaultDir !== 'string') return [];
    const excludeSet = new Set(
        (Array.isArray(excludeRelPaths) ? excludeRelPaths : [])
            .map(p => sanitizeVaultRelPath(p))
            .filter(Boolean),
    );
    const disabledSet = new Set(
        (Array.isArray(disabledRelPaths) ? disabledRelPaths : [])
            .map(p => sanitizeVaultRelPath(p))
            .filter(Boolean),
    );

    const relFiles = [];
    const occupiedRelPaths = [];
    async function walk(currentRel, depth) {
        if (depth > maxDepth) return;
        const absDir = currentRel ? path.join(vaultDir, currentRel) : vaultDir;
        let entries;
        try {
            entries = await readdir(absDir, { withFileTypes: true });
        } catch (err) {
            if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EACCES' || err?.code === 'EPERM') {
                return;
            }
            throw err;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            if (entry.name.startsWith('.') || COMPILER_IGNORED_DIRS.has(entry.name)) continue;
            const nextRel = currentRel ? path.posix.join(currentRel, entry.name) : entry.name;
            if (entry.isDirectory()) {
                if (depth < maxDepth) {
                    await walk(nextRel, depth + 1);
                }
            } else if (entry.isFile()) {
                const lower = entry.name.toLowerCase();
                if (!lower.endsWith('.md') || COMPILER_IGNORED_FILES.has(lower)) {
                    continue;
                }
                const safeRel = sanitizeVaultRelPath(nextRel);
                if (!safeRel) {
                    continue;
                }
                occupiedRelPaths.push(safeRel);
                if (excludeSet.has(safeRel) || disabledSet.has(safeRel)) {
                    continue;
                }
                relFiles.push(safeRel);
            }
        }
    }

    await walk('', 0);
    relFiles.sort();
    occupiedRelPaths.sort();

    const pages = [];
    for (const relPath of relFiles) {
        let content = '';
        try {
            content = await readFile(path.join(vaultDir, relPath), 'utf8');
        } catch {
            continue;
        }
        if (!content.trim()) continue;
        const parsed = parseMarkdownNote({ relPath, content });
        if (parsed.ragEnabled === false) continue;
        const { frontmatter, body } = splitFrontmatter(content);
        const fmSummary = frontmatter?.summary ? sanitizeInlineText(frontmatter.summary) : '';
        pages.push({
            relPath,
            pageId: parsed.pageId,
            title: sanitizeInlineText(parsed.title) || relPath,
            entityType: normalizeEntityType(parsed.entityType === 'note' ? 'lore' : parsed.entityType),
            rawEntityType: parsed.entityType,
            aliases: Array.isArray(parsed.aliases) ? parsed.aliases.map(a => sanitizeInlineText(a)).filter(Boolean) : [],
            tags: Array.isArray(parsed.tags) ? parsed.tags.map(t => sanitizeInlineText(t)).filter(Boolean) : [],
            related: parseFrontmatterRelatedList(frontmatter?.related),
            visibility: parsed.visibility === 'secret' ? 'secret' : 'public',
            knownBy: Array.isArray(parsed.knownBy) ? parsed.knownBy.map(k => sanitizeInlineText(k)).filter(Boolean) : [],
            constant: Boolean(parsed.constant),
            selectiveLogic: parsed.selectiveLogic || 'none',
            secondaryKeys: Array.isArray(parsed.secondaryKeys)
                ? parsed.secondaryKeys.map(k => sanitizeInlineText(k)).filter(Boolean)
                : [],
            summary: fmSummary || sanitizeInlineText(parsed.leadSummary),
            body: String(body ?? '').trim(),
        });
    }
    Object.defineProperty(pages, 'occupiedRelPaths', {
        value: occupiedRelPaths,
        enumerable: false,
        configurable: true,
    });
    return pages;
}

function buildExistingPageLookup(existingPages = [], occupiedRelPaths = null) {
    const list = [];
    const byRelPath = new Map();
    const byKey = new Map();
    const occupiedSet = new Set();

    const rawOccupied = Array.isArray(occupiedRelPaths)
        ? occupiedRelPaths
        : (Array.isArray(existingPages?.occupiedRelPaths) ? existingPages.occupiedRelPaths : []);
    for (const p of rawOccupied) {
        const safe = sanitizeVaultRelPath(p);
        if (safe) occupiedSet.add(safe);
    }

    for (const raw of (Array.isArray(existingPages) ? existingPages : [])) {
        if (!raw || typeof raw !== 'object') continue;
        const relPath = sanitizeVaultRelPath(raw.relPath);
        const title = sanitizeInlineText(raw.title);
        if (!relPath || !title) continue;
        occupiedSet.add(relPath);
        const rawSecondaryKeys = Array.isArray(raw.secondaryKeys)
            ? raw.secondaryKeys.map(k => sanitizeInlineText(k)).filter(Boolean)
            : [];
        const selectiveLogic = normalizeSelectiveLogic(raw.selectiveLogic, rawSecondaryKeys.length > 0);
        const entry = {
            relPath,
            pageId: sanitizeInlineText(raw.pageId),
            title,
            entityType: normalizeEntityType(raw.entityType === 'note' ? 'lore' : (raw.entityType || 'lore')),
            rawEntityType: sanitizeInlineText(raw.rawEntityType || raw.entityType || 'lore'),
            aliases: Array.isArray(raw.aliases) ? raw.aliases.map(a => sanitizeInlineText(a)).filter(Boolean) : [],
            tags: Array.isArray(raw.tags) ? raw.tags.map(t => sanitizeInlineText(t)).filter(Boolean) : [],
            related: Array.isArray(raw.related)
                ? raw.related.map(r => sanitizeInlineText(r).replace(/^\[\[|\]\]$/g, '').trim()).filter(Boolean)
                : [],
            visibility: raw.visibility === 'secret' ? 'secret' : 'public',
            knownBy: Array.isArray(raw.knownBy) ? raw.knownBy.map(k => sanitizeInlineText(k)).filter(Boolean) : [],
            constant: Boolean(raw.constant),
            selectiveLogic,
            secondaryKeys: selectiveLogic !== 'none' ? rawSecondaryKeys : [],
            summary: sanitizeInlineText(raw.summary),
            body: String(raw.body ?? '').trim(),
        };
        list.push(entry);
        byRelPath.set(relPath, entry);
        const titleKey = normalizeLookupKey(title);
        if (titleKey && !byKey.has(titleKey)) {
            byKey.set(titleKey, entry);
        }
        for (const alias of entry.aliases) {
            const aliasKey = normalizeLookupKey(alias);
            if (aliasKey && !byKey.has(aliasKey)) {
                byKey.set(aliasKey, entry);
            }
        }
    }

    return { list, byRelPath, byKey, occupiedSet };
}

function matchExistingWikiPage({ title, aliases = [], defaultRelPath = '', explicitRelPath = '' }, lookup, claimedRelPaths = null) {
    if (!lookup || lookup.list.length === 0) return null;
    const isClaimed = rel => Boolean(claimedRelPaths && claimedRelPaths.has(rel));
    const safeExplicit = sanitizeVaultRelPath(explicitRelPath);
    if (safeExplicit && lookup.byRelPath.has(safeExplicit) && !isClaimed(safeExplicit)) {
        return lookup.byRelPath.get(safeExplicit);
    }
    if (defaultRelPath && lookup.byRelPath.has(defaultRelPath) && !isClaimed(defaultRelPath)) {
        return lookup.byRelPath.get(defaultRelPath);
    }
    const titleKey = normalizeLookupKey(title);
    if (titleKey && lookup.byKey.has(titleKey)) {
        const hit = lookup.byKey.get(titleKey);
        if (!isClaimed(hit.relPath)) return hit;
    }
    for (const alias of (Array.isArray(aliases) ? aliases : [])) {
        const aliasKey = normalizeLookupKey(alias);
        if (aliasKey && lookup.byKey.has(aliasKey)) {
            const hit = lookup.byKey.get(aliasKey);
            if (!isClaimed(hit.relPath)) return hit;
        }
    }
    return null;
}

function allocateDisambiguatedRelPath(cleanSubDir, folder, fileSlug, blockedPaths) {
    const base = path.posix.join(cleanSubDir, folder, `${fileSlug}.md`);
    if (!blockedPaths.has(base)) {
        return base;
    }
    let suffix = 2;
    while (suffix <= 500) {
        const candidate = path.posix.join(cleanSubDir, folder, `${fileSlug}-${suffix}.md`);
        if (!blockedPaths.has(candidate)) {
            return candidate;
        }
        suffix += 1;
    }
    return path.posix.join(cleanSubDir, folder, `${fileSlug}-${randomUUID().slice(0, 8)}.md`);
}

function buildEntityExtractPrompt(chunk, chunkIndex, totalChunks) {
    return `Extract the distinct worldbuilding entities from chunk ${chunkIndex + 1}/${totalChunks}:\n\n${chunk}`;
}

function buildWikiPagePrompt(entity, chunks, allTitles) {
    const safeChunks = Array.isArray(chunks) ? chunks : [];
    const safeTitles = Array.isArray(allTitles) ? allTitles : [];
    const rawIndices = entity?.sourceChunks instanceof Set
        ? [...entity.sourceChunks]
        : (Array.isArray(entity?.sourceChunks) ? entity.sourceChunks : []);
    const seenIdx = new Set();
    const matching = [];
    for (const rawIdx of rawIndices) {
        const idx = Number(rawIdx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= safeChunks.length || seenIdx.has(idx)) {
            continue;
        }
        seenIdx.add(idx);
        matching.push(safeChunks[idx]);
    }
    const matchingChunks = matching.join('\n\n---\n\n');
    const title = sanitizeInlineText(entity?.title);
    const type = normalizeEntityType(entity?.type);
    const existingBody = typeof entity?.existingBody === 'string' ? entity.existingBody.trim() : '';
    if (existingBody) {
        return (
            `Target Entity: ${title} (${type})\n` +
            `Known Sibling Wiki Titles for [[wikilinks]]: ${safeTitles.join(', ')}\n\n` +
            `Existing Wiki Page (preserve all distinct facts and sections below, and integrate new details from New Source Excerpts without dropping prior canon):\n` +
            `${truncateSurrogateSafe(existingBody, 10000)}\n\n` +
            `New Source Excerpts:\n${matchingChunks}`
        );
    }
    return (
        `Target Entity: ${title} (${type})\n` +
        `Known Sibling Wiki Titles for [[wikilinks]]: ${safeTitles.join(', ')}\n\n` +
        `Source Excerpts:\n${matchingChunks}`
    );
}

function sanitizeErrorMessage(raw) {
    return String(raw ?? '')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .trim()
        .slice(0, 240);
}

export function sanitizeInlineText(raw) {
    return String(raw ?? '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim();
}

function normalizeEntityType(rawType) {
    const cleaned = String(rawType ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '');
    return cleaned || 'lore';
}

function stripThoughtBlocks(rawText) {
    let text = String(rawText ?? '');
    text = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '');
    text = text.replace(/<(?:think|thought|thinking|reasoning)>[\s\S]*?<\/(?:think|thought|thinking|reasoning)>/gi, '');
    return text.trim();
}

export function stripThoughtAndFences(rawText) {
    const text = stripThoughtBlocks(rawText);
    const fenced = text.match(/```(?:(?:json|markdown|md|yaml)(?=[ \t\r\n{\[]))?(?:[ \t]*\r?\n|[ \t]*(?=[{\[]))([\s\S]*?)```/i);
    if (fenced) {
        return fenced[1].trim();
    }
    return text;
}

function findBalancedJsonSpan(text, startIdx) {
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{' || ch === '[') {
            stack.push(ch === '{' ? '}' : ']');
        } else if (ch === '}' || ch === ']') {
            if (stack.length === 0 || stack[stack.length - 1] !== ch) {
                return -1;
            }
            stack.pop();
            if (stack.length === 0) {
                return i;
            }
        }
    }
    return -1;
}

const ENTITY_ARRAY_WRAPPER_KEYS = [
    'entities',
    'items',
    'results',
    'entries',
    'pages',
    'data',
    'worldbuilding_entities',
    'extracted_entities',
    'catalog',
    'nodes',
];

const CATEGORY_BUCKET_TYPES = new Map([
    ['character', 'character'],
    ['characters', 'character'],
    ['npc', 'character'],
    ['npcs', 'character'],
    ['person', 'character'],
    ['people', 'character'],
    ['location', 'location'],
    ['locations', 'location'],
    ['place', 'location'],
    ['places', 'location'],
    ['faction', 'faction'],
    ['factions', 'faction'],
    ['organization', 'faction'],
    ['organizations', 'faction'],
    ['guild', 'faction'],
    ['guilds', 'faction'],
    ['item', 'item'],
    ['items', 'item'],
    ['artifact', 'item'],
    ['artifacts', 'item'],
    ['event', 'event'],
    ['events', 'event'],
    ['law', 'lore'],
    ['laws', 'lore'],
    ['concept', 'lore'],
    ['concepts', 'lore'],
    ['lore', 'lore'],
]);

function normalizeCandidateEntityObject(rawItem, fallbackType = '') {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        return null;
    }
    const rawTitle = typeof rawItem.title === 'string' && rawItem.title.trim()
        ? rawItem.title
        : (typeof rawItem.name === 'string' && rawItem.name.trim() ? rawItem.name : '');
    const title = sanitizeInlineText(rawTitle);
    if (!title) return null;
    const rawSummary = typeof rawItem.summary === 'string' && rawItem.summary.trim()
        ? rawItem.summary
        : (typeof rawItem.description === 'string' ? rawItem.description : '');
    return {
        ...rawItem,
        title,
        type: rawItem.type || fallbackType || 'lore',
        summary: rawSummary,
    };
}

function coerceParsedValueToEntityList(parsed) {
    if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
            return [];
        }
        const flattened = parsed.flat(1);
        const items = flattened
            .map(item => normalizeCandidateEntityObject(item))
            .filter(Boolean);
        return items.length > 0 ? items : null;
    }
    if (!parsed || typeof parsed !== 'object') {
        return null;
    }
    const keys = Object.keys(parsed);
    if (keys.length === 0) {
        return [];
    }

    // 1. Direct single entity object: `{"title": "Grey-Beard", ...}`
    const asSingle = normalizeCandidateEntityObject(parsed);
    if (asSingle) {
        return [asSingle];
    }

    // 2. Known wrapper property: `{"entities": [...]}`, `{"items": [...]}`, `{"results": [...]}`, etc.
    for (const key of ENTITY_ARRAY_WRAPPER_KEYS) {
        if (Array.isArray(parsed[key])) {
            const arr = parsed[key];
            if (arr.length === 0) return [];
            const items = arr
                .flat(1)
                .map(item => normalizeCandidateEntityObject(item))
                .filter(Boolean);
            if (items.length > 0) return items;
        }
    }

    // 3. Category-bucketed or arbitrary array wrapper: `{"characters": [...], "locations": [...]}`
    let sawKnownBucketOrWrapperKey = false;
    let allPropsAreArrays = true;
    const collected = [];
    for (const key of keys) {
        const val = parsed[key];
        if (!Array.isArray(val)) {
            allPropsAreArrays = false;
            continue;
        }
        const lowerKey = key.trim().toLowerCase();
        const bucketType = CATEGORY_BUCKET_TYPES.get(lowerKey) || '';
        if (bucketType || ENTITY_ARRAY_WRAPPER_KEYS.includes(lowerKey)) {
            sawKnownBucketOrWrapperKey = true;
        }
        for (const entry of val) {
            if (typeof entry === 'string' && bucketType && entry.trim()) {
                const cleanTitle = sanitizeInlineText(entry);
                if (cleanTitle) {
                    collected.push({ title: cleanTitle, type: bucketType, aliases: [], summary: '', related: [] });
                }
                continue;
            }
            const norm = normalizeCandidateEntityObject(entry, bucketType);
            if (norm) {
                collected.push(norm);
            }
        }
    }
    if (collected.length > 0 || (sawKnownBucketOrWrapperKey && allPropsAreArrays)) {
        return collected;
    }

    return null;
}

const MAX_COMPILER_REPLY_SCAN_CHARS = 100_000;

function scanBalancedEntitiesInText(segment) {
    let sawCandidate = false;
    let sawValidJson = false;
    let recognizedEmptyList = false;
    const salvagedEntities = [];

    try {
        const whole = JSON.parse(segment);
        sawValidJson = true;
        const coerced = coerceParsedValueToEntityList(whole);
        if (coerced !== null) {
            return {
                sawCandidate: true,
                sawValidJson: true,
                recognizedEmptyList: coerced.length === 0,
                salvagedEntities: coerced,
            };
        }
        return {
            sawCandidate: true,
            sawValidJson: true,
            recognizedEmptyList: false,
            salvagedEntities: [],
        };
    } catch {
        // Scan balanced spans below.
    }

    let searchFrom = 0;
    let scanSteps = 0;
    while (searchFrom < segment.length && scanSteps < 2048) {
        scanSteps += 1;
        const startArr = segment.indexOf('[', searchFrom);
        const startObj = segment.indexOf('{', searchFrom);
        let start = -1;
        if (startArr >= 0 && (startObj < 0 || startArr < startObj)) {
            start = startArr;
        } else {
            start = startObj;
        }
        if (start < 0) break;
        sawCandidate = true;

        const end = findBalancedJsonSpan(segment, start);
        if (end > start) {
            const candidate = segment.slice(start, end + 1);
            try {
                const parsed = JSON.parse(candidate);
                sawValidJson = true;
                const coerced = coerceParsedValueToEntityList(parsed);
                if (coerced !== null) {
                    if (coerced.length > 0) {
                        salvagedEntities.push(...coerced);
                    } else {
                        recognizedEmptyList = true;
                    }
                    searchFrom = end + 1;
                    continue;
                }
            } catch {
                // Fall through and advance by 1 character.
            }
        }
        searchFrom = start + 1;
    }

    return {
        sawCandidate,
        sawValidJson,
        recognizedEmptyList,
        salvagedEntities,
    };
}

/**
 * Extracts entity objects from an LLM chunk reply, tolerating:
 * - Multiple Markdown fences and `<think>` / `<|channel>thought` blocks
 * - Prose preambles containing `{...}` schema examples or `[1]` citations before the real `[...]` array
 * - Wrapper objects (`{ entities | items | results | data: [...] }`) and category buckets (`{ characters: [...], locations: [...] }`)
 * - Single `{ "title": ... }` objects, 1-level nested arrays, and NDJSON / comma-separated `{ "title": ... }` sequences
 * - Token-truncated `[ {...}, {...}, {"tit...` arrays (salvaging all complete `{...}` entity objects)
 */
function extractEntitiesFromCompilerReply(rawText) {
    const rawStr = String(rawText ?? '');
    if (rawStr.length > MAX_COMPILER_REPLY_SCAN_CHARS) {
        const err = new Error(`Compiler reply exceeds maximum allowed length (${MAX_COMPILER_REPLY_SCAN_CHARS} characters).`);
        err.statusCode = 413;
        throw err;
    }
    const stripped = stripThoughtBlocks(rawStr);
    if (!stripped) {
        const err = new Error('Empty JSON compiler output.');
        err.statusCode = 502;
        throw err;
    }

    const fenceMatches = [...stripped.matchAll(/```(?:json|markdown|md|yaml)?\s*\n([\s\S]*?)```/gi)];
    const segments = fenceMatches.length > 0
        ? [...fenceMatches.map(m => m[1].trim()).filter(Boolean), stripped.replace(/```(?:json|markdown|md|yaml)?\s*\n[\s\S]*?```/gi, ' ').trim()].filter(Boolean)
        : [stripped];

    let sawCandidate = false;
    let sawValidJson = false;
    let recognizedEmptyList = false;
    const allSalvaged = [];

    for (const seg of segments) {
        const res = scanBalancedEntitiesInText(seg);
        if (res.sawCandidate) sawCandidate = true;
        if (res.sawValidJson) sawValidJson = true;
        if (res.recognizedEmptyList) recognizedEmptyList = true;
        if (res.salvagedEntities.length > 0) {
            allSalvaged.push(...res.salvagedEntities);
        }
    }

    if (allSalvaged.length > 0) {
        return allSalvaged;
    }
    if (recognizedEmptyList) {
        return [];
    }
    if (sawValidJson) {
        const err = new Error('Compiler LLM JSON output did not contain an entity array.');
        err.statusCode = 502;
        throw err;
    }
    const err = new Error(
        sawCandidate
            ? `Malformed JSON in compiler output: ${sanitizeErrorMessage(stripped.slice(0, 200))}`
            : `No JSON found in compiler output: ${sanitizeErrorMessage(stripped.slice(0, 200))}`,
    );
    err.statusCode = 502;
    throw err;
}

export function extractFirstJsonValue(rawText) {
    const cleaned = stripThoughtAndFences(rawText);
    if (!cleaned) {
        const err = new Error('Empty JSON compiler output.');
        err.statusCode = 502;
        throw err;
    }
    try {
        return JSON.parse(cleaned);
    } catch {
        let searchFrom = 0;
        let sawCandidate = false;
        while (searchFrom < cleaned.length) {
            const startArr = cleaned.indexOf('[', searchFrom);
            const startObj = cleaned.indexOf('{', searchFrom);
            const start = startArr >= 0 && (startObj < 0 || startArr < startObj) ? startArr : startObj;
            if (start < 0) break;
            sawCandidate = true;
            const end = findBalancedJsonSpan(cleaned, start);
            if (end > start) {
                const candidate = cleaned.slice(start, end + 1);
                try {
                    return JSON.parse(candidate);
                } catch {
                    // Continue scanning for the next balanced JSON value.
                }
            }
            searchFrom = start + 1;
        }
        const err = new Error(
            sawCandidate
                ? `Malformed JSON in compiler output: ${sanitizeErrorMessage(cleaned.slice(0, 200))}`
                : `No JSON found in compiler output: ${sanitizeErrorMessage(cleaned.slice(0, 200))}`,
        );
        err.statusCode = 502;
        throw err;
    }
}

export function splitRawDocumentStructurally(rawText, maxChunkChars = 5500) {
    const normalized = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];
    const safeMax = Number.isFinite(Number(maxChunkChars)) && Number(maxChunkChars) >= 2
        ? Math.floor(Number(maxChunkChars))
        : 5500;
    if (normalized.length <= safeMax) return [normalized];

    const blocks = normalized.split(/\n(?=#{1,3}\s)|\n{2,}/).map(b => b.trim()).filter(Boolean);
    const chunks = [];
    let buf = [];
    let len = 0;

    for (const block of blocks) {
        if (block.length > safeMax) {
            if (buf.length > 0) {
                chunks.push(buf.join('\n\n'));
                buf = [];
                len = 0;
            }
            let i = 0;
            while (i < block.length) {
                let end = Math.min(block.length, i + safeMax);
                if (end < block.length && end > i) {
                    const prevCode = block.charCodeAt(end - 1);
                    if (prevCode >= 0xD800 && prevCode <= 0xDBFF) {
                        end = end - 1 > i ? end - 1 : Math.min(block.length, i + safeMax + 1);
                    }
                }
                chunks.push(block.slice(i, end));
                i = end;
            }
            continue;
        }
        if (buf.length > 0 && len + block.length + 2 > safeMax) {
            chunks.push(buf.join('\n\n'));
            buf = [];
            len = 0;
        }
        buf.push(block);
        len += block.length + 2;
    }
    if (buf.length > 0) chunks.push(buf.join('\n\n'));
    return chunks;
}

async function atomicWriteUtf8(filePath, content) {
    await atomicWriteFile(filePath, content, 'utf8');
}

async function callChatCompletion({
    apiBaseUrl,
    apiKey = 'not-needed',
    model = '',
    messages,
    maxTokens = 1000,
    temperature = 0.2,
    requestTimeoutMs = 60000,
}) {
    let parsedUrl;
    try {
        parsedUrl = new URL(String(apiBaseUrl || 'http://127.0.0.1:5011/v1').trim());
    } catch {
        const err = new Error('Invalid compiler apiBaseUrl.');
        err.statusCode = 400;
        throw err;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        const err = new Error('Compiler apiBaseUrl must use http: or https:.');
        err.statusCode = 400;
        throw err;
    }
    const base = parsedUrl.toString().replace(/\/+$/, '');
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const payload = {
        messages,
        temperature,
        max_tokens: maxTokens,
        reasoning_effort: 'minimal',
    };
    if (model) payload.model = model;

    const timeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
        ? Math.floor(Number(requestTimeoutMs))
        : 60000;

    let resp;
    const timeout = createTimeoutSignal(timeoutMs);
    try {
        resp = await httpFetch(`${base}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            redirect: 'error',
            signal: timeout.signal,
        });
    } catch (err) {
        const wrapped = new Error(`Upstream compiler request failed: ${redactCompilerApiKey(err?.message || err, apiKey)}`);
        wrapped.statusCode = 502;
        throw wrapped;
    } finally {
        timeout.cleanup();
    }

    if (!resp.ok) {
        const errText = redactCompilerApiKey(await resp.text().catch(() => ''), apiKey);
        const err = new Error(`Compiler LLM HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
        err.statusCode = 502;
        throw err;
    }

    let json;
    try {
        json = await resp.json();
    } catch {
        const err = new Error('Compiler LLM returned invalid JSON response.');
        err.statusCode = 502;
        throw err;
    }

    const content = json?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
        const err = new Error('Compiler LLM returned an empty completion.');
        err.statusCode = 502;
        throw err;
    }
    return content;
}

function redactCompilerApiKey(rawMessage, rawApiKey = '') {
    let msg = sanitizeErrorMessage(rawMessage);
    const key = typeof rawApiKey === 'string' ? rawApiKey : '';
    const trimmed = key.trim();
    if (key && key !== 'not-needed') {
        msg = msg.split(key).join('[REDACTED]');
    }
    if (trimmed && trimmed !== 'not-needed' && trimmed !== key) {
        msg = msg.split(trimmed).join('[REDACTED]');
    }
    return msg.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').slice(0, 240);
}

function yamlQuote(str) {
    const clean = String(str ?? '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
    return `"${clean
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t')}"`;
}

export function normalizeCompilerSubDir(subDir = 'wiki') {
    return String(subDir ?? '').trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(seg => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.'))
        .join('/') || 'wiki';
}

export function prepareDocumentChunks({ rawText, maxChunkChars = 5500 } = {}) {
    const chunks = splitRawDocumentStructurally(rawText, maxChunkChars);
    if (chunks.length === 0) {
        const err = new Error('Cannot compile an empty document.');
        err.statusCode = 400;
        throw err;
    }
    return {
        chunks,
        extractSystemPrompt: ENTITY_EXTRACT_SYSTEM_PROMPT,
        chunkPrompts: chunks.map((chunk, i) => buildEntityExtractPrompt(chunk, i, chunks.length)),
    };
}

export function planWikiCompilation({
    chunks,
    rawChunkReplies,
    maxEntities = 30,
    subDir = 'wiki',
    existingPages = [],
    occupiedRelPaths = null,
} = {}) {
    if (!Array.isArray(chunks) || chunks.length === 0) {
        const err = new Error('chunks must be a non-empty array.');
        err.statusCode = 400;
        throw err;
    }
    if (!Array.isArray(rawChunkReplies) || rawChunkReplies.length !== chunks.length) {
        const err = new Error('rawChunkReplies must be an array matching chunks length.');
        err.statusCode = 400;
        throw err;
    }

    const cleanSubDir = normalizeCompilerSubDir(subDir);
    const existingLookup = buildExistingPageLookup(existingPages, occupiedRelPaths);

    // Consolidate extracted candidates across chunks by:
    //   1. Matching existing vault page (`existing:<relPath>`, whether matched via title, alias, or defaultRelPath),
    //   2. Matching within-document title/alias lookup key, OR
    //   3. Matching within-document `(folder, slug)` path (e.g. "Grey-Beard" vs "Grey Beard").
    const groupById = new Map();
    const docKeyToGroupId = new Map();
    const docRelPathToGroupId = new Map();
    let firstChunkError = null;
    let nextNewGroupSeq = 0;

    const registerDocKeysForGroup = (groupId, group) => {
        const tKey = normalizeLookupKey(group.title);
        if (tKey && !docKeyToGroupId.has(tKey)) {
            docKeyToGroupId.set(tKey, groupId);
        }
        for (const a of group.aliases) {
            const aKey = normalizeLookupKey(a);
            if (aKey && !docKeyToGroupId.has(aKey)) {
                docKeyToGroupId.set(aKey, groupId);
            }
        }
    };

    for (let i = 0; i < chunks.length; i++) {
        let list = null;
        try {
            list = extractEntitiesFromCompilerReply(rawChunkReplies[i]);
        } catch (chunkErr) {
            if (!firstChunkError) {
                firstChunkError = chunkErr;
            }
            if (chunks.length === 1) {
                throw chunkErr;
            }
            continue;
        }
        for (const item of list) {
            const title = sanitizeInlineText(item?.title);
            if (!title) continue;
            const titleKey = normalizeLookupKey(title);
            if (!titleKey) continue;

            const type = normalizeEntityType(item?.type);
            const itemAliases = (Array.isArray(item?.aliases) ? item.aliases : [])
                .map(a => sanitizeInlineText(a))
                .filter(Boolean);
            const itemRelated = (Array.isArray(item?.related) ? item.related : [])
                .map(r => sanitizeInlineText(r))
                .filter(Boolean);
            const itemSummary = sanitizeInlineText(item?.summary);

            const baseFolder = FOLDER_BY_TYPE[type] ?? 'lore';
            const baseSlug = slugifyId(title).replace(/\//g, '-') || 'entity';
            const defaultRelPath = path.posix.join(cleanSubDir, baseFolder, `${baseSlug}.md`);

            // 1. Check existing vault page (without claimedRelPaths so alias + title mentions in the same doc merge together!)
            const matchedExisting = matchExistingWikiPage(
                { title, aliases: itemAliases, defaultRelPath },
                existingLookup,
                null,
            );

            let groupId = '';
            if (matchedExisting) {
                groupId = `existing:${matchedExisting.relPath}`;
            } else {
                groupId = docKeyToGroupId.get(titleKey) || '';
                if (!groupId) {
                    for (const a of itemAliases) {
                        const aKey = normalizeLookupKey(a);
                        if (aKey && docKeyToGroupId.has(aKey)) {
                            groupId = docKeyToGroupId.get(aKey);
                            break;
                        }
                    }
                }
                if (!groupId && docRelPathToGroupId.has(defaultRelPath)) {
                    groupId = docRelPathToGroupId.get(defaultRelPath);
                }
            }

            if (!groupId) {
                nextNewGroupSeq += 1;
                groupId = `new:${nextNewGroupSeq}`;
                const group = {
                    title,
                    type,
                    aliases: new Set(itemAliases.filter(a => a.toLowerCase() !== title.toLowerCase())),
                    summary: itemSummary,
                    related: new Set(itemRelated),
                    sourceChunks: new Set([i]),
                    matchedExisting: null,
                };
                groupById.set(groupId, group);
                registerDocKeysForGroup(groupId, group);
                if (!docRelPathToGroupId.has(defaultRelPath)) {
                    docRelPathToGroupId.set(defaultRelPath, groupId);
                }
                continue;
            }

            let group = groupById.get(groupId);
            if (!group && matchedExisting) {
                const canonicalTitle = matchedExisting.title || title;
                const canonicalType = matchedExisting.rawEntityType && matchedExisting.rawEntityType !== 'note'
                    ? normalizeEntityType(matchedExisting.rawEntityType)
                    : type;
                const initAliases = new Set(matchedExisting.aliases);
                if (title.toLowerCase() !== canonicalTitle.toLowerCase()) {
                    initAliases.add(title);
                }
                for (const a of itemAliases) {
                    if (a.toLowerCase() !== canonicalTitle.toLowerCase()) {
                        initAliases.add(a);
                    }
                }
                group = {
                    title: canonicalTitle,
                    type: canonicalType,
                    aliases: initAliases,
                    summary: matchedExisting.summary || itemSummary,
                    related: new Set([...matchedExisting.related, ...itemRelated]),
                    sourceChunks: new Set([i]),
                    matchedExisting,
                };
                groupById.set(groupId, group);
                registerDocKeysForGroup(groupId, group);
                continue;
            }

            // Merge into existing consolidated group
            if (title.toLowerCase() !== group.title.toLowerCase()) {
                group.aliases.add(title);
            }
            for (const a of itemAliases) {
                if (a.toLowerCase() !== group.title.toLowerCase()) {
                    group.aliases.add(a);
                }
            }
            for (const r of itemRelated) {
                group.related.add(r);
            }
            if (!group.summary && itemSummary) {
                group.summary = itemSummary;
            }
            group.sourceChunks.add(i);
            registerDocKeysForGroup(groupId, group);
        }
    }

    if (groupById.size === 0) {
        if (firstChunkError) {
            throw firstChunkError;
        }
        const emptyErr = new Error(
            "No distinct worldbuilding entities were extracted from this document. Use 'Import Notes & Docs' to index it directly.",
        );
        emptyErr.statusCode = 422;
        throw emptyErr;
    }

    const safeMaxEntities = Number.isFinite(Number(maxEntities)) && Number(maxEntities) > 0
        ? Math.min(50, Math.max(1, Math.floor(Number(maxEntities))))
        : 30;
    const selected = [...groupById.values()].slice(0, safeMaxEntities);

    // Epistemic-safe cross-doc sibling titles: never expose `visibility: secret` note titles
    // inside `Known Sibling Wiki Titles` for `visibility: public` entity prompts!
    const buildTitleCatalog = includeSecrets => {
        const seen = new Set();
        const out = [];
        const pushTitle = rawT => {
            const clean = sanitizeInlineText(rawT);
            if (!clean) return;
            const lower = clean.toLowerCase();
            if (seen.has(lower)) return;
            seen.add(lower);
            if (out.length < 120) {
                out.push(clean);
            }
        };
        for (const g of selected) {
            if (!includeSecrets && g.matchedExisting?.visibility === 'secret') continue;
            pushTitle(g.title);
        }
        for (const p of existingLookup.list) {
            if (!includeSecrets && p.visibility === 'secret') continue;
            pushTitle(p.title);
        }
        return out;
    };
    const publicTitles = buildTitleCatalog(false);
    const secretInclusiveTitles = buildTitleCatalog(true);

    const entities = selected.map(group => {
        const matchedExisting = group.matchedExisting;
        const promptTitles = matchedExisting?.visibility === 'secret'
            ? secretInclusiveTitles
            : publicTitles;

        if (!matchedExisting) {
            const serialized = {
                title: group.title,
                type: group.type,
                aliases: [...group.aliases],
                summary: group.summary,
                related: [...group.related],
                sourceChunks: [...group.sourceChunks],
            };
            return {
                ...serialized,
                userPrompt: buildWikiPagePrompt(serialized, chunks, promptTitles),
            };
        }

        const serialized = {
            title: group.title,
            type: group.type,
            aliases: [...group.aliases],
            summary: group.summary,
            related: [...group.related],
            sourceChunks: [...group.sourceChunks],
            isMerge: true,
            existingRelPath: matchedExisting.relPath,
            existingBody: matchedExisting.body,
        };
        const { existingBody: _omitBody, ...publicEntity } = serialized;
        return {
            ...publicEntity,
            userPrompt: buildWikiPagePrompt(serialized, chunks, promptTitles),
        };
    });

    return {
        entities,
        allTitles: publicTitles,
        pageSystemPrompt: WIKI_PAGE_SYSTEM_PROMPT,
    };
}

export function buildCompiledVaultFiles({
    sourceName = 'worldbuilding-source',
    rawText,
    subDir = 'wiki',
    entities = [],
    rawPageReplies = [],
    existingPages = [],
    occupiedRelPaths = null,
} = {}) {
    if (String(rawText ?? '').trim().length === 0) {
        const err = new Error('Cannot compile an empty document.');
        err.statusCode = 400;
        throw err;
    }
    if (!Array.isArray(entities) || !Array.isArray(rawPageReplies) || rawPageReplies.length !== entities.length) {
        const err = new Error('entities and rawPageReplies must be arrays of equal length.');
        err.statusCode = 400;
        throw err;
    }
    if (entities.length === 0) {
        const err = new Error('Cannot finalize wiki compilation with 0 extracted entities.');
        err.statusCode = 422;
        throw err;
    }

    const cleanSubDir = normalizeCompilerSubDir(subDir);
    const sourceSlug = slugifyId(sourceName).replace(/\//g, '-') || 'worldbuilding-source';
    const cleanSourceName = sanitizeInlineText(sourceName) || 'worldbuilding-source';

    const rawFile = {
        relPath: `_raw/${sourceSlug}.md`,
        content: String(rawText),
    };

    const existingLookup = buildExistingPageLookup(existingPages, occupiedRelPaths);
    const claimedRelPaths = new Set();
    const writtenRelPaths = new Set();
    const blockedPathsForUnmerged = new Set(existingLookup.occupiedSet);
    let mergedCount = 0;
    let createdCount = 0;

    const pageFiles = [];
    for (let idx = 0; idx < entities.length; idx++) {
        const entity = entities[idx];
        let title = sanitizeInlineText(entity?.title);
        if (!title) {
            const err = new Error(`Entity at index ${idx} is missing a valid title.`);
            err.statusCode = 400;
            throw err;
        }
        let type = normalizeEntityType(entity?.type);
        const folder = FOLDER_BY_TYPE[type] ?? 'lore';
        const fileSlug = slugifyId(title).replace(/\//g, '-') || 'entity';
        const defaultRelPath = path.posix.join(cleanSubDir, folder, `${fileSlug}.md`);

        const matchedExisting = matchExistingWikiPage(
            {
                title,
                aliases: Array.isArray(entity?.aliases) ? entity.aliases : [],
                defaultRelPath,
                explicitRelPath: entity?.existingRelPath,
            },
            existingLookup,
            claimedRelPaths,
        );

        let relPath = defaultRelPath;
        if (matchedExisting) {
            claimedRelPaths.add(matchedExisting.relPath);
            relPath = matchedExisting.relPath;
            if (matchedExisting.title) {
                title = matchedExisting.title;
            }
            if (matchedExisting.rawEntityType && matchedExisting.rawEntityType !== 'note') {
                type = normalizeEntityType(matchedExisting.rawEntityType);
            }
            mergedCount += 1;
        } else {
            relPath = allocateDisambiguatedRelPath(cleanSubDir, folder, fileSlug, blockedPathsForUnmerged);
            createdCount += 1;
        }
        writtenRelPaths.add(relPath);
        blockedPathsForUnmerged.add(relPath);

        const rawAliases = [
            ...(matchedExisting ? matchedExisting.aliases : []),
            ...(matchedExisting && sanitizeInlineText(entity?.title).toLowerCase() !== title.toLowerCase()
                ? [sanitizeInlineText(entity?.title)]
                : []),
            ...(Array.isArray(entity?.aliases) ? entity.aliases : []),
        ];
        const aliasSeen = new Set();
        const aliases = [];
        for (const a of rawAliases) {
            const cleanAlias = sanitizeInlineText(a);
            const lowerAlias = cleanAlias.toLowerCase();
            if (!cleanAlias || lowerAlias === title.toLowerCase() || aliasSeen.has(lowerAlias)) {
                continue;
            }
            aliasSeen.add(lowerAlias);
            aliases.push(cleanAlias);
        }

        const rawTags = [
            ...(matchedExisting ? matchedExisting.tags : []),
            sourceSlug,
        ];
        const tagSeen = new Set();
        const tags = [];
        for (const t of rawTags) {
            const cleanTag = sanitizeInlineText(t).replace(/^#+/, '').trim();
            const lowerTag = cleanTag.toLowerCase();
            if (!cleanTag || tagSeen.has(lowerTag)) continue;
            tagSeen.add(lowerTag);
            tags.push(cleanTag);
        }

        const rawRelated = [
            ...(matchedExisting ? matchedExisting.related : []),
            ...(Array.isArray(entity?.related) ? entity.related : []),
        ];
        const relatedSeen = new Set();
        const relatedLinks = [];
        for (const r of rawRelated) {
            const cleanRel = sanitizeInlineText(r).replace(/^\[\[|\]\]$/g, '').trim();
            const lowerRel = cleanRel.toLowerCase();
            if (!cleanRel || lowerRel === title.toLowerCase() || relatedSeen.has(lowerRel)) {
                continue;
            }
            relatedSeen.add(lowerRel);
            relatedLinks.push(`[[${cleanRel}]]`);
        }

        const incomingSummary = sanitizeInlineText(entity?.summary);
        const summary = incomingSummary || (matchedExisting ? matchedExisting.summary : '');

        let bodyMd = String(rawPageReplies[idx] ?? '')
            .replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
            .replace(/<think>[\s\S]*?<\/think>/gi, '')
            .trim();
        const outerFence = bodyMd.match(/^(`{3,}|~{3,})(?:markdown|md)?[^\r\n]*\r?\n([\s\S]*?)\r?\n?\1\s*$/i);
        if (outerFence) {
            bodyMd = outerFence[2].trim();
        }
        bodyMd = bodyMd.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();

        const bodyWithoutH1 = bodyMd.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, '').trim();
        if (matchedExisting && matchedExisting.body && bodyWithoutH1.length < 16) {
            // Zero-data-loss fallback if an LLM emits an empty/stub reply during a merge
            bodyMd = matchedExisting.body.startsWith('# ')
                ? matchedExisting.body
                : `# ${title}\n\n${matchedExisting.body}`;
        } else if (!bodyMd.startsWith('# ')) {
            bodyMd = `# ${title}\n\n${bodyMd}`;
        }

        const finalSlug = slugifyId(title).replace(/\//g, '-') || 'entity';
        const pageId = (matchedExisting?.pageId ? slugifyId(matchedExisting.pageId).replace(/\//g, '_') : '')
            || slugifyId(`${type}_${finalSlug}`).replace(/\//g, '_');
        const visibility = matchedExisting?.visibility === 'secret' ? 'secret' : 'public';
        const knownBy = Array.isArray(matchedExisting?.knownBy) ? matchedExisting.knownBy : [];
        const isConstant = Boolean(matchedExisting?.constant);

        const fmLines = [
            '---',
            `id: ${pageId}`,
            `title: ${yamlQuote(title)}`,
            `type: ${yamlQuote(type)}`,
            aliases.length
                ? `aliases:\n${aliases.map(a => `  - ${yamlQuote(a)}`).join('\n')}`
                : 'aliases: []',
            tags.length
                ? `tags:\n${tags.map(t => `  - ${yamlQuote(t)}`).join('\n')}`
                : `tags:\n  - ${yamlQuote(sourceSlug)}`,
            relatedLinks.length
                ? `related:\n${relatedLinks.map(r => `  - ${yamlQuote(r)}`).join('\n')}`
                : 'related: []',
            `visibility: ${visibility}`,
        ];
        if (knownBy.length > 0) {
            fmLines.push(`known_by:\n${knownBy.map(k => `  - ${yamlQuote(k)}`).join('\n')}`);
        }
        if (isConstant) {
            fmLines.push('constant: true');
        }
        if (
            matchedExisting?.selectiveLogic
            && matchedExisting.selectiveLogic !== 'none'
            && Array.isArray(matchedExisting.secondaryKeys)
            && matchedExisting.secondaryKeys.length > 0
        ) {
            fmLines.push(`selective_logic: ${yamlQuote(matchedExisting.selectiveLogic)}`);
            fmLines.push(`secondary_keys:\n${matchedExisting.secondaryKeys.map(k => `  - ${yamlQuote(k)}`).join('\n')}`);
        }
        fmLines.push(
            `summary: ${yamlQuote(summary || `${title} (${type})`)}`,
            '---',
            '',
        );

        pageFiles.push({
            relPath,
            content: `${fmLines.join('\n')}${bodyMd}\n`,
            meta: { relPath, title, type, summary, merged: Boolean(matchedExisting) },
        });
    }

    const indexLines = [
        '---',
        'id: wiki_index',
        'title: "Wiki Index"',
        'type: "index"',
        `summary: ${yamlQuote(existingLookup.list.length > 0 ? `Cumulative wiki catalog updated from ${cleanSourceName}.` : `Master catalog compiled from ${cleanSourceName}.`)}`,
        '---',
        `# Wiki Index (${cleanSourceName})`,
        '',
    ];
    const byType = new Map();
    const pushIndexItem = meta => {
        const safeType = normalizeEntityType(meta.type);
        if (!byType.has(safeType)) byType.set(safeType, []);
        byType.get(safeType).push(meta);
    };
    for (const item of pageFiles) {
        pushIndexItem(item.meta);
    }
    for (const untouched of existingLookup.list) {
        if (writtenRelPaths.has(untouched.relPath)) continue;
        pushIndexItem({
            relPath: untouched.relPath,
            title: untouched.title,
            type: untouched.entityType,
            summary: untouched.summary || `${untouched.title} (${untouched.entityType})`,
        });
    }
    for (const [type, list] of byType.entries()) {
        const safeType = normalizeEntityType(type);
        indexLines.push(`## ${safeType[0].toUpperCase()}${safeType.slice(1)}s`);
        for (const item of list) {
            const safeTitle = sanitizeInlineText(item.title).replace(/[\[\]]/g, '');
            const safeSummary = sanitizeInlineText(item.summary);
            indexLines.push(`- [[${safeTitle}]] — ${safeSummary}`);
        }
        indexLines.push('');
    }

    const indexFile = {
        relPath: path.posix.join(cleanSubDir, 'index.md'),
        content: `${indexLines.join('\n')}\n`,
    };

    return {
        cleanSourceName,
        rawFile,
        pageFiles,
        indexFile,
        mergedCount,
        createdCount,
    };
}

async function assertSafeVaultWriteTarget(vaultDir, relPath) {
    const clean = String(relPath ?? '')
        .replace(/[\x00-\x1f\x7f]+/g, '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .trim();
    if (!clean || clean.includes(':') || !clean.toLowerCase().endsWith('.md')) {
        const err = new Error(`Invalid compiler target path '${relPath}'.`);
        err.statusCode = 400;
        throw err;
    }
    const segments = clean.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
        const err = new Error(`Disallowed compiler target path '${relPath}'.`);
        err.statusCode = 400;
        throw err;
    }

    const rootAbs = path.resolve(vaultDir);
    await mkdir(rootAbs, { recursive: true });
    const rootStat = await lstat(rootAbs);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        const err = new Error('Vault root directory cannot be a symbolic link.');
        err.statusCode = 403;
        throw err;
    }
    const realRoot = await realpath(rootAbs);

    let currentAbs = realRoot;
    for (let i = 0; i < segments.length; i++) {
        currentAbs = path.join(currentAbs, segments[i]);
        let st = null;
        try {
            st = await lstat(currentAbs);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                break;
            }
            throw err;
        }
        if (st.isSymbolicLink()) {
            const err = new Error('Symbolic links inside vault directories are forbidden.');
            err.statusCode = 403;
            throw err;
        }
        const isLast = i === segments.length - 1;
        if (!isLast && !st.isDirectory()) {
            const err = new Error(`Parent segment is not a directory for '${clean}'.`);
            err.statusCode = 400;
            throw err;
        }
        if (isLast && st.isDirectory()) {
            const err = new Error(`Target path '${clean}' is an existing directory.`);
            err.statusCode = 400;
            throw err;
        }
    }

    const targetAbs = path.resolve(realRoot, ...segments);
    const relFromRoot = path.relative(realRoot, targetAbs);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
        const err = new Error('Compiler target path escapes vault directory.');
        err.statusCode = 403;
        throw err;
    }
    return targetAbs;
}

/**
 * Compiles raw worldbuilding text into structured Obsidian `.md` wiki pages + `index.md`.
 */
export async function compileDocumentToVault({
    rawText,
    sourceName = 'worldbuilding-source',
    vaultDir,
    subDir = 'wiki',
    apiBaseUrl = 'http://127.0.0.1:5011/v1',
    apiKey = 'not-needed',
    model = '',
    maxChunkChars = 5500,
    maxEntities = 30,
    requestTimeoutMs = 60000,
    excludeRelPaths = [],
    disabledRelPaths = [],
}) {
    const { chunks, extractSystemPrompt, chunkPrompts } = prepareDocumentChunks({ rawText, maxChunkChars });
    const existingPages = await readExistingVaultWikiContext(vaultDir, {
        excludeRelPaths,
        disabledRelPaths,
    });

    // Pass 1: Extract deduplicated entity catalog across structural chunks.
    const rawChunkReplies = [];
    for (let i = 0; i < chunks.length; i++) {
        const rawReply = await callChatCompletion({
            apiBaseUrl,
            apiKey,
            model,
            maxTokens: 1100,
            temperature: 0.15,
            requestTimeoutMs,
            messages: [
                { role: 'system', content: extractSystemPrompt },
                { role: 'user', content: chunkPrompts[i] },
            ],
        });
        rawChunkReplies.push(rawReply);
    }

    const { entities, pageSystemPrompt } = planWikiCompilation({
        chunks,
        rawChunkReplies,
        maxEntities,
        subDir,
        existingPages,
    });

    // Pass 2: Compile each entity into a structured Obsidian `.md` page (enriching existing notes when matched).
    const rawPageReplies = [];
    for (const entity of entities) {
        const rawBodyReply = await callChatCompletion({
            apiBaseUrl,
            apiKey,
            model,
            maxTokens: entity.isMerge ? 1300 : 900,
            temperature: 0.2,
            requestTimeoutMs,
            messages: [
                { role: 'system', content: pageSystemPrompt },
                { role: 'user', content: entity.userPrompt },
            ],
        });
        rawPageReplies.push(rawBodyReply);
    }

    const { cleanSourceName, rawFile, pageFiles, indexFile, mergedCount, createdCount } = buildCompiledVaultFiles({
        sourceName,
        rawText,
        subDir,
        entities,
        rawPageReplies,
        existingPages,
    });

    const filesToWrite = [rawFile, ...pageFiles, indexFile];
    const validatedWrites = [];
    for (const item of filesToWrite) {
        const targetAbs = await assertSafeVaultWriteTarget(vaultDir, item.relPath);
        validatedWrites.push({ targetAbs, content: item.content });
    }
    for (const writeOp of validatedWrites) {
        await atomicWriteUtf8(writeOp.targetAbs, writeOp.content);
    }

    return {
        sourceName: cleanSourceName,
        chunkCount: chunks.length,
        entityCount: pageFiles.length,
        createdCount,
        mergedCount,
        indexRelPath: indexFile.relPath,
        files: pageFiles.map(f => f.meta),
    };
}

const CANONICAL_NOTE_FRONTMATTER_KEYS = new Set([
    'id',
    'title',
    'type',
    'aliases',
    'alias',
    'tags',
    'tag',
    'related',
    'visibility',
    'secret',
    'known_by',
    'knownby',
    'witnesses',
    'constant',
    'always',
    'pinned',
    'summary',
]);

function dedupeCaseInsensitiveStrings(items, excludeLowerSet = new Set()) {
    const seen = new Set();
    const out = [];
    for (const raw of (Array.isArray(items) ? items : [])) {
        const clean = sanitizeInlineText(raw);
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (excludeLowerSet.has(lower) || seen.has(lower)) continue;
        seen.add(lower);
        out.push(clean);
    }
    return out;
}

const SELECTIVE_LOGIC_KEY_ALIASES = ['selective_logic', 'selectivelogic'];
const SECONDARY_KEYS_ALIASES = ['secondary_keys', 'secondarykeys', 'keysecondary'];

const SOURCE_EXCLUDED_EXTRA_FM_KEYS = new Set([
    'rag',
    'enabled',
    'draft',
    ...SELECTIVE_LOGIC_KEY_ALIASES,
    ...SECONDARY_KEYS_ALIASES,
]);

function isPrimitiveYamlScalar(val) {
    return typeof val === 'string'
        || typeof val === 'boolean'
        || (typeof val === 'number' && Number.isFinite(val));
}

function serializeExtraFrontmatterLines(targetFrontmatter = {}, sourceFrontmatter = {}) {
    const tFm = targetFrontmatter && typeof targetFrontmatter === 'object' ? targetFrontmatter : {};
    const sFm = sourceFrontmatter && typeof sourceFrontmatter === 'object' ? sourceFrontmatter : {};
    const lines = [];
    const handledLower = new Set(CANONICAL_NOTE_FRONTMATTER_KEYS);

    // Union `sources` (case-insensitively) across target and source if either defines it.
    const toPrimitiveStrings = val => {
        if (Array.isArray(val)) {
            return val.filter(isPrimitiveYamlScalar).map(v => String(v));
        }
        return isPrimitiveYamlScalar(val) && String(val).trim() ? [String(val)] : [];
    };
    const collectedSources = [];
    let sawSourcesKey = false;
    for (const fm of [tFm, sFm]) {
        for (const [k, v] of Object.entries(fm)) {
            if (k.toLowerCase() === 'sources') {
                sawSourcesKey = true;
                collectedSources.push(...toPrimitiveStrings(v));
            }
        }
    }
    if (sawSourcesKey) {
        handledLower.add('sources');
        const mergedSources = dedupeCaseInsensitiveStrings(collectedSources);
        if (mergedSources.length > 0) {
            lines.push(`sources:\n${mergedSources.map(s => `  - ${yamlQuote(s)}`).join('\n')}`);
        }
    }

    const appendExtraEntries = (fmObj, { excludeRagFlags = false } = {}) => {
        for (const [key, val] of Object.entries(fmObj)) {
            if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
            const lowerKey = key.toLowerCase();
            if (handledLower.has(lowerKey)) continue;
            if (excludeRagFlags && SOURCE_EXCLUDED_EXTRA_FM_KEYS.has(lowerKey)) continue;
            const markHandled = lk => {
                handledLower.add(lk);
                if (SELECTIVE_LOGIC_KEY_ALIASES.includes(lk)) {
                    for (const alias of SELECTIVE_LOGIC_KEY_ALIASES) handledLower.add(alias);
                } else if (SECONDARY_KEYS_ALIASES.includes(lk)) {
                    for (const alias of SECONDARY_KEYS_ALIASES) handledLower.add(alias);
                }
            };
            if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) {
                markHandled(lowerKey);
                lines.push(`${key}: ${String(val)}`);
            } else if (typeof val === 'string') {
                markHandled(lowerKey);
                lines.push(`${key}: ${yamlQuote(sanitizeInlineText(val))}`);
            } else if (Array.isArray(val)) {
                markHandled(lowerKey);
                const cleanItems = val
                    .filter(isPrimitiveYamlScalar)
                    .map(v => sanitizeInlineText(String(v)))
                    .filter(Boolean);
                lines.push(
                    cleanItems.length > 0
                        ? `${key}:\n${cleanItems.map(v => `  - ${yamlQuote(v)}`).join('\n')}`
                        : `${key}: []`,
                );
            }
        }
    };

    appendExtraEntries(tFm, { excludeRagFlags: false });
    appendExtraEntries(sFm, { excludeRagFlags: true });
    return lines;
}

function replaceWikilinksOutsideInlineCode(line, replacer) {
    const parts = String(line).split(/(`+[^`]*`+)/g);
    return parts
        .map((segment, idx) => (idx % 2 === 1 ? segment : segment.replace(/(?<!!)\[\[([^\]]+)\]\]/g, replacer)))
        .join('');
}

function unwrapSelfWikilinksOutsideFences(markdownBody, selfKeySet) {
    if (!markdownBody || !(selfKeySet instanceof Set) || selfKeySet.size === 0) {
        return String(markdownBody ?? '');
    }
    const lines = String(markdownBody).split('\n');
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    const out = lines.map(line => {
        if (!inFence) {
            const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})([^\r\n]*)$/);
            if (openMatch) {
                const marker = openMatch[1];
                const info = openMatch[2] || '';
                if (marker[0] !== '`' || !info.includes('`')) {
                    inFence = true;
                    fenceChar = marker[0];
                    fenceLen = marker.length;
                    return line;
                }
            }
        } else {
            const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
            if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
            return line;
        }
        return replaceWikilinksOutsideInlineCode(line, (full, inner) => {
            const pipeIdx = inner.indexOf('|');
            const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner)
                .replace(/\\+$/, '')
                .split('#')[0]
                .trim();
            const displayLabel = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : rawTarget).trim();
            const key = normalizeLookupKey(rawTarget);
            if (key && selfKeySet.has(key)) {
                return displayLabel || rawTarget;
            }
            return full;
        });
    });
    return out.join('\n');
}

/**
 * Pure stage 1 for 1-click two-note AI consolidation (`sourceRelPath` -> `targetRelPath`).
 * Preserves target path, unions aliases/tags/related, enforces strictest `visibility: secret`
 * (`known_by` intersection when both notes are secret), and filters secret sibling titles.
 */
export function prepareNoteMerge({
    sourceRelPath,
    sourceContent,
    targetRelPath,
    targetContent,
    existingPages = [],
} = {}) {
    const cleanSource = sanitizeVaultRelPath(sourceRelPath);
    if (!cleanSource) {
        const err = new Error(`Invalid sourceRelPath '${sourceRelPath}'.`);
        err.statusCode = 400;
        throw err;
    }
    const cleanTarget = sanitizeVaultRelPath(targetRelPath);
    if (!cleanTarget) {
        const err = new Error(`Invalid targetRelPath '${targetRelPath}'.`);
        err.statusCode = 400;
        throw err;
    }
    if (cleanSource.normalize('NFC') === cleanTarget.normalize('NFC')) {
        const err = new Error('Cannot merge a note into itself.');
        err.statusCode = 400;
        throw err;
    }

    const rawSourceStr = String(sourceContent ?? '');
    const rawTargetStr = String(targetContent ?? '');
    if (!rawSourceStr.trim() || !rawTargetStr.trim()) {
        const err = new Error('Both source and target notes must contain non-empty Markdown content.');
        err.statusCode = 400;
        throw err;
    }
    if (rawSourceStr.length + rawTargetStr.length > 500_000) {
        const err = new Error('Combined source and target notes exceed maximum allowed length (500000 characters).');
        err.statusCode = 413;
        throw err;
    }

    const targetParsed = parseMarkdownNote({ relPath: cleanTarget, content: rawTargetStr });
    const sourceParsed = parseMarkdownNote({ relPath: cleanSource, content: rawSourceStr });
    const { frontmatter: targetFm, body: rawTargetBody } = splitFrontmatter(rawTargetStr);
    const { frontmatter: sourceFm, body: rawSourceBody } = splitFrontmatter(rawSourceStr);

    const targetTitle = sanitizeInlineText(targetParsed.title) || path.posix.basename(cleanTarget, '.md');
    const sourceTitle = sanitizeInlineText(sourceParsed.title) || path.posix.basename(cleanSource, '.md');
    const targetType = targetParsed.entityType && targetParsed.entityType !== 'note'
        ? normalizeEntityType(targetParsed.entityType)
        : (sourceParsed.entityType && sourceParsed.entityType !== 'note'
            ? normalizeEntityType(sourceParsed.entityType)
            : 'lore');

    const targetSecret = targetParsed.visibility === 'secret';
    const sourceSecret = sourceParsed.visibility === 'secret';
    const visibility = (targetSecret || sourceSecret) ? 'secret' : 'public';

    const targetKnown = dedupeCaseInsensitiveStrings(targetParsed.knownBy);
    const sourceKnown = dedupeCaseInsensitiveStrings(sourceParsed.knownBy);
    let knownBy = [];
    if (targetSecret && sourceSecret) {
        const sourceKnownKeys = new Set(sourceKnown.map(k => normalizeLookupKey(k)).filter(Boolean));
        knownBy = targetKnown.filter(k => {
            const key = normalizeLookupKey(k);
            return key ? sourceKnownKeys.has(key) : false;
        });
    } else if (targetSecret) {
        knownBy = targetKnown;
    } else if (sourceSecret) {
        knownBy = sourceKnown;
    }

    const titleLowerSet = new Set([targetTitle.toLowerCase()]);
    const aliases = dedupeCaseInsensitiveStrings(
        [
            ...(Array.isArray(targetParsed.aliases) ? targetParsed.aliases : []),
            sourceTitle,
            ...(Array.isArray(sourceParsed.aliases) ? sourceParsed.aliases : []),
        ],
        titleLowerSet,
    );

    const selfNamesLower = new Set([
        targetTitle.toLowerCase(),
        sourceTitle.toLowerCase(),
        ...aliases.map(a => a.toLowerCase()),
    ]);
    const selfLookupKeys = new Set(
        [targetTitle, sourceTitle, ...aliases]
            .map(v => normalizeLookupKey(v))
            .filter(Boolean),
    );

    const tags = dedupeCaseInsensitiveStrings([
        ...(Array.isArray(targetParsed.tags) ? targetParsed.tags : []),
        ...(Array.isArray(sourceParsed.tags) ? sourceParsed.tags : []),
    ].map(t => sanitizeInlineText(t).replace(/^#+/, '').trim()));

    const relatedTargets = dedupeCaseInsensitiveStrings(
        [
            ...parseFrontmatterRelatedList(targetFm?.related),
            ...parseFrontmatterRelatedList(sourceFm?.related),
        ],
        selfNamesLower,
    ).filter(r => {
        const k = normalizeLookupKey(r);
        return !k || !selfLookupKeys.has(k);
    });

    const constant = Boolean(targetParsed.constant);
    const ragEnabled = targetParsed.ragEnabled !== false;
    const finalSlug = slugifyId(targetTitle).replace(/\//g, '-') || 'entity';
    const pageId = (targetFm?.id ? slugifyId(String(targetFm.id)).replace(/\//g, '_') : '')
        || (targetParsed.pageId ? slugifyId(targetParsed.pageId).replace(/\//g, '_') : '')
        || slugifyId(`${targetType}_${finalSlug}`).replace(/\//g, '_');

    const summary = sanitizeInlineText(targetFm?.summary)
        || sanitizeInlineText(targetParsed.leadSummary)
        || sanitizeInlineText(sourceFm?.summary)
        || sanitizeInlineText(sourceParsed.leadSummary)
        || `${targetTitle} (${targetType})`;

    const extraFrontmatterLines = serializeExtraFrontmatterLines(targetFm, sourceFm);
    const targetBody = String(rawTargetBody ?? '').trim();
    const sourceBody = String(rawSourceBody ?? '').trim();

    const mergedKnownKeys = knownBy.map(k => normalizeLookupKey(k)).filter(Boolean);
    const siblingSeen = new Set();
    const siblingTitles = [];
    for (const rawPage of (Array.isArray(existingPages) ? existingPages : [])) {
        if (!rawPage || typeof rawPage !== 'object') continue;
        const pRel = sanitizeVaultRelPath(rawPage.relPath);
        if (pRel === cleanTarget || pRel === cleanSource) continue;
        if (rawPage.visibility === 'secret') {
            if (visibility !== 'secret') continue;
            if (mergedKnownKeys.length > 0) {
                const rawKnownKeys = new Set(
                    (Array.isArray(rawPage.knownBy) ? rawPage.knownBy : [])
                        .map(k => normalizeLookupKey(k))
                        .filter(Boolean),
                );
                if (!mergedKnownKeys.every(k => rawKnownKeys.has(k))) {
                    continue;
                }
            }
        }
        const pTitle = sanitizeInlineText(rawPage.title);
        if (!pTitle) continue;
        const lower = pTitle.toLowerCase();
        const key = normalizeLookupKey(pTitle);
        if (selfNamesLower.has(lower) || (key && selfLookupKeys.has(key)) || siblingSeen.has(lower)) {
            continue;
        }
        siblingSeen.add(lower);
        if (siblingTitles.length < 120) {
            siblingTitles.push(pTitle);
        }
    }

    const userPrompt =
        `Target Wiki Page: ${targetTitle} (${targetType}) [${cleanTarget}]\n` +
        `Folded Source Note: ${sourceTitle} [${cleanSource}]\n` +
        `Known Sibling Wiki Titles for [[wikilinks]]: ${siblingTitles.join(', ')}\n\n` +
        `Existing Target Note Body (preserve all distinct facts and sections below):\n` +
        `${truncateSurrogateSafe(targetBody, 12000)}\n\n` +
        `Source Note Body Being Folded In (integrate all distinct facts into Target Wiki Page without losing details):\n` +
        `${truncateSurrogateSafe(sourceBody, 12000)}`;

    return {
        sourceRelPath: cleanSource,
        targetRelPath: cleanTarget,
        sourceTitle,
        targetTitle,
        targetType,
        aliases,
        tags,
        relatedTargets,
        visibility,
        knownBy,
        constant,
        ragEnabled,
        pageId,
        summary,
        targetBody,
        sourceBody,
        extraFrontmatterLines,
        selfLookupKeys: [...selfLookupKeys],
        siblingTitles,
        systemPrompt: NOTE_MERGE_SYSTEM_PROMPT,
        userPrompt,
    };
}

/**
 * Pure stage 2 for 1-click two-note AI consolidation: validates/sanitizes the LLM Markdown reply
 * (with a zero-data-loss fallback if the reply is empty/truncated) and optionally updates an
 * existing `wiki/index.md` catalog so the folded source note is removed from the catalog.
 */
export function buildMergedNoteFile({
    prepared,
    rawReply = '',
    existingPages = [],
    indexRelPath = '',
} = {}) {
    if (!prepared || typeof prepared !== 'object' || !prepared.targetRelPath || !prepared.sourceRelPath) {
        const err = new Error('buildMergedNoteFile requires a valid prepared merge descriptor.');
        err.statusCode = 400;
        throw err;
    }

    const {
        sourceRelPath,
        targetRelPath,
        sourceTitle,
        targetTitle,
        targetType,
        aliases = [],
        tags = [],
        relatedTargets = [],
        visibility = 'public',
        knownBy = [],
        constant = false,
        ragEnabled = true,
        pageId,
        summary,
        targetBody = '',
        sourceBody = '',
        extraFrontmatterLines = [],
        selfLookupKeys = [],
    } = prepared;

    let bodyMd = String(rawReply ?? '')
        .replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
    const outerFence = bodyMd.match(/^(`{3,}|~{3,})(?:markdown|md)?[^\r\n]*\r?\n([\s\S]*?)\r?\n?\1\s*$/i);
    if (outerFence) {
        bodyMd = outerFence[2].trim();
    }
    bodyMd = bodyMd.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();

    const selfKeySet = new Set(Array.isArray(selfLookupKeys) ? selfLookupKeys : []);
    bodyMd = unwrapSelfWikilinksOutsideFences(bodyMd, selfKeySet).trim();

    const bodyWithoutH1 = bodyMd.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, '').trim();
    let usedFallback = false;
    if (bodyWithoutH1.length < 16) {
        usedFallback = true;
        const baseTarget = targetBody.startsWith('# ')
            ? targetBody
            : `# ${targetTitle}\n\n${targetBody}`;
        const strippedSource = sourceBody.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, '').trim() || sourceBody;
        bodyMd = unwrapSelfWikilinksOutsideFences(
            `${baseTarget}\n\n## Additional Notes (${sourceTitle})\n\n${strippedSource}`,
            selfKeySet,
        ).trim();
    } else if (!bodyMd.startsWith('# ')) {
        bodyMd = `# ${targetTitle}\n\n${bodyMd}`;
    }

    const safePageId = slugifyId(String(pageId || `${targetType}_${targetTitle}`)).replace(/\//g, '_') || 'merged_note';
    const relatedLinks = relatedTargets.map(r => `[[${sanitizeInlineText(r).replace(/^\[\[|\]\]$/g, '').trim()}]]`);
    const fmLines = [
        '---',
        `id: ${safePageId}`,
        `title: ${yamlQuote(targetTitle)}`,
        `type: ${yamlQuote(targetType)}`,
        aliases.length
            ? `aliases:\n${aliases.map(a => `  - ${yamlQuote(a)}`).join('\n')}`
            : 'aliases: []',
        tags.length
            ? `tags:\n${tags.map(t => `  - ${yamlQuote(t)}`).join('\n')}`
            : 'tags: []',
        relatedLinks.length
            ? `related:\n${relatedLinks.map(r => `  - ${yamlQuote(r)}`).join('\n')}`
            : 'related: []',
        `visibility: ${visibility === 'secret' ? 'secret' : 'public'}`,
    ];
    if (Array.isArray(knownBy) && knownBy.length > 0) {
        fmLines.push(`known_by:\n${knownBy.map(k => `  - ${yamlQuote(k)}`).join('\n')}`);
    }
    if (constant) {
        fmLines.push('constant: true');
    }
    if (Array.isArray(extraFrontmatterLines) && extraFrontmatterLines.length > 0) {
        fmLines.push(...extraFrontmatterLines);
    }
    fmLines.push(
        `summary: ${yamlQuote(summary || `${targetTitle} (${targetType})`)}`,
        '---',
        '',
    );

    const targetMeta = {
        relPath: targetRelPath,
        sourceRelPath,
        title: targetTitle,
        sourceTitle,
        type: targetType,
        summary: summary || `${targetTitle} (${targetType})`,
        aliases,
        visibility: visibility === 'secret' ? 'secret' : 'public',
        merged: true,
        usedFallback,
    };

    const targetFile = {
        relPath: targetRelPath,
        content: `${fmLines.join('\n')}${bodyMd}\n`,
        meta: targetMeta,
    };

    let indexFile = null;
    const cleanIndexRel = String(indexRelPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (cleanIndexRel && cleanIndexRel.toLowerCase().endsWith('/index.md')) {
        const existingLookup = buildExistingPageLookup(existingPages);
        const byType = new Map();
        const pushIndexItem = meta => {
            const safeType = normalizeEntityType(meta.type);
            if (!byType.has(safeType)) byType.set(safeType, []);
            byType.get(safeType).push(meta);
        };
        if (ragEnabled !== false) {
            pushIndexItem(targetMeta);
        }
        for (const untouched of existingLookup.list) {
            if (untouched.relPath === targetRelPath || untouched.relPath === sourceRelPath) continue;
            pushIndexItem({
                relPath: untouched.relPath,
                title: untouched.title,
                type: untouched.entityType,
                summary: untouched.summary || `${untouched.title} (${untouched.entityType})`,
            });
        }
        const indexLines = [
            '---',
            'id: wiki_index',
            'title: "Wiki Index"',
            'type: "index"',
            `summary: ${yamlQuote(`Cumulative wiki catalog updated after merging ${sourceTitle} into ${targetTitle}.`)}`,
            '---',
            '# Wiki Index',
            '',
        ];
        for (const [type, list] of byType.entries()) {
            const safeType = normalizeEntityType(type);
            indexLines.push(`## ${safeType[0].toUpperCase()}${safeType.slice(1)}s`);
            for (const item of list) {
                const safeTitle = sanitizeInlineText(item.title).replace(/[\[\]]/g, '');
                const safeSummary = sanitizeInlineText(item.summary);
                indexLines.push(`- [[${safeTitle}]] — ${safeSummary}`);
            }
            indexLines.push('');
        }
        indexFile = {
            relPath: cleanIndexRel,
            content: `${indexLines.join('\n')}\n`,
        };
    }

    return {
        targetFile,
        indexFile,
    };
}

async function assertSafeExistingVaultFile(vaultDir, relPath) {
    const targetAbs = await assertSafeVaultWriteTarget(vaultDir, relPath);
    let st;
    try {
        st = await lstat(targetAbs);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            const notFound = new Error(`Note not found: ${relPath}`);
            notFound.statusCode = 404;
            throw notFound;
        }
        throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
        const bad = new Error(`Note path must refer to a regular file: ${relPath}`);
        bad.statusCode = 400;
        throw bad;
    }
    if (st.size > 2_000_000) {
        const huge = new Error(`Note '${relPath}' exceeds maximum allowed size (2000000 bytes).`);
        huge.statusCode = 413;
        throw huge;
    }
    return { targetAbs, stat: st };
}

/**
 * End-to-end OpenAI-compatible (`/v1/chat/completions`) two-note merge helper.
 */
export async function mergeVaultNotesToTarget({
    vaultDir,
    sourceRelPath,
    targetRelPath,
    subDir,
    apiBaseUrl = 'http://127.0.0.1:5011/v1',
    apiKey = 'not-needed',
    model = '',
    requestTimeoutMs = 60000,
    disabledRelPaths = [],
} = {}) {
    const cleanSource = sanitizeVaultRelPath(sourceRelPath);
    const cleanTarget = sanitizeVaultRelPath(targetRelPath);
    if (!cleanSource || !cleanTarget) {
        const err = new Error('sourceRelPath and targetRelPath must be valid .md note paths.');
        err.statusCode = 400;
        throw err;
    }
    if (cleanSource.normalize('NFC') === cleanTarget.normalize('NFC')) {
        const err = new Error('Cannot merge a note into itself.');
        err.statusCode = 400;
        throw err;
    }

    const sourceInfo = await assertSafeExistingVaultFile(vaultDir, cleanSource);
    const targetInfo = await assertSafeExistingVaultFile(vaultDir, cleanTarget);
    if (
        sourceInfo.targetAbs === targetInfo.targetAbs
        || (sourceInfo.stat.ino !== 0 && sourceInfo.stat.dev === targetInfo.stat.dev && sourceInfo.stat.ino === targetInfo.stat.ino)
    ) {
        const sameErr = new Error('Cannot merge a note into itself.');
        sameErr.statusCode = 400;
        throw sameErr;
    }

    const [sourceContent, targetContent, existingPages] = await Promise.all([
        readFile(sourceInfo.targetAbs, 'utf8'),
        readFile(targetInfo.targetAbs, 'utf8'),
        readExistingVaultWikiContext(vaultDir, {
            excludeRelPaths: [cleanSource, cleanTarget],
            disabledRelPaths,
        }),
    ]);

    const prepared = prepareNoteMerge({
        sourceRelPath: cleanSource,
        sourceContent,
        targetRelPath: cleanTarget,
        targetContent,
        existingPages,
    });

    const rawReply = await callChatCompletion({
        apiBaseUrl,
        apiKey,
        model,
        maxTokens: 1400,
        temperature: 0.2,
        requestTimeoutMs,
        messages: [
            { role: 'system', content: prepared.systemPrompt },
            { role: 'user', content: prepared.userPrompt },
        ],
    });
    if (rawReply.length > 100_000) {
        const hugeReply = new Error('Compiler LLM merge reply exceeds maximum allowed length (100000 characters).');
        hugeReply.statusCode = 502;
        throw hugeReply;
    }

    const candidateSubDirs = [];
    if (subDir !== undefined && subDir !== null && String(subDir).trim()) {
        candidateSubDirs.push(normalizeCompilerSubDir(subDir));
    } else {
        candidateSubDirs.push('wiki');
        if (cleanTarget.includes('/')) {
            const topDir = cleanTarget.split('/')[0];
            if (topDir && topDir !== 'wiki') {
                candidateSubDirs.push(normalizeCompilerSubDir(topDir));
            }
        }
    }

    let chosenIndexRel = '';
    let existingIndexAbs = null;
    for (const dirCandidate of candidateSubDirs) {
        const candidateRel = path.posix.join(dirCandidate, 'index.md');
        try {
            const idxInfo = await assertSafeExistingVaultFile(vaultDir, candidateRel);
            chosenIndexRel = candidateRel;
            existingIndexAbs = idxInfo.targetAbs;
            break;
        } catch (err) {
            if (err?.statusCode !== 404) {
                throw err;
            }
        }
    }

    const built = buildMergedNoteFile({
        prepared,
        rawReply,
        existingPages,
        indexRelPath: existingIndexAbs ? chosenIndexRel : '',
    });

    await atomicWriteUtf8(targetInfo.targetAbs, built.targetFile.content);
    if (built.indexFile && existingIndexAbs) {
        await atomicWriteUtf8(existingIndexAbs, built.indexFile.content);
    }

    return {
        sourceRelPath: cleanSource,
        targetRelPath: cleanTarget,
        indexRelPath: built.indexFile ? built.indexFile.relPath : null,
        merged: built.targetFile.meta,
    };
}

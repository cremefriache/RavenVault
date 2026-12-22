/**
 * Optional One-Time Raw Document -> Obsidian Markdown Wiki Compiler (`v1` Vault-RAG).
 *
 * Compiles messy `.txt` / `.md` / extracted `.pdf` / `.docx` setting documents once into
 * clean, human-editable Obsidian Markdown concept pages (`characters/`, `locations/`,
 * `factions/`, `items/`, `lore/`) + `index.md`, using an OpenAI-compatible endpoint
 * (defaults to local KoboldCpp `http://127.0.0.1:5011/v1` with `reasoning_effort: "minimal"`).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeLookupKey, slugifyId } from './markdown-parser.mjs';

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
    'Link known sibling entities using Obsidian `[[Entity Title]]` wikilinks where naturally mentioned. Never invent unstated lore.';

export function buildEntityExtractPrompt(chunk, chunkIndex, totalChunks) {
    return `Extract the distinct worldbuilding entities from chunk ${chunkIndex + 1}/${totalChunks}:\n\n${chunk}`;
}

export function buildWikiPagePrompt(entity, chunks, allTitles) {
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

export function normalizeEntityType(rawType) {
    const cleaned = String(rawType ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '');
    return cleaned || 'lore';
}

export function stripThoughtAndFences(rawText) {
    let text = String(rawText ?? '');
    text = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '');
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
    text = text.trim();
    const fenced = text.match(/```(?:json|markdown|md|yaml)?\s*\n([\s\S]*?)```/i);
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
        return parsed
            .map(item => normalizeCandidateEntityObject(item))
            .filter(Boolean);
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
            return parsed[key]
                .map(item => normalizeCandidateEntityObject(item))
                .filter(Boolean);
        }
    }

    // 3. Category-bucketed or arbitrary array wrapper: `{"characters": [...], "locations": [...]}`
    let sawArrayProp = false;
    let allPropsAreArrays = true;
    const collected = [];
    for (const key of keys) {
        const val = parsed[key];
        if (!Array.isArray(val)) {
            allPropsAreArrays = false;
            continue;
        }
        sawArrayProp = true;
        const bucketType = CATEGORY_BUCKET_TYPES.get(key.trim().toLowerCase()) || '';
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
    if (collected.length > 0 || (sawArrayProp && allPropsAreArrays)) {
        return collected;
    }

    return null;
}

/**
 * Extracts entity objects from an LLM chunk reply, tolerating:
 * - Markdown fences and `<think>` / `<|channel>thought` blocks
 * - Prose preambles containing `{...}` schema examples before the real `[...]` array
 * - Wrapper objects (`{ entities | items | results | data: [...] }`) and category buckets (`{ characters: [...], locations: [...] }`)
 * - Single `{ "title": ... }` objects and NDJSON / comma-separated `{ "title": ... }` sequences
 * - Token-truncated `[ {...}, {...}, {"tit...` arrays (salvaging all complete `{...}` entity objects)
 */
export function extractEntitiesFromCompilerReply(rawText) {
    const cleaned = stripThoughtAndFences(rawText);
    if (!cleaned) {
        const err = new Error('Empty JSON compiler output.');
        err.statusCode = 502;
        throw err;
    }

    // Fast path: full reply is valid JSON
    try {
        const whole = JSON.parse(cleaned);
        const coerced = coerceParsedValueToEntityList(whole);
        if (coerced !== null) {
            return coerced;
        }
        const err = new Error('Compiler LLM JSON output did not contain an entity array.');
        err.statusCode = 502;
        throw err;
    } catch (fastErr) {
        if (fastErr?.message === 'Compiler LLM JSON output did not contain an entity array.') {
            throw fastErr;
        }
    }

    // Scan balanced JSON spans across the reply (preferring valid entity arrays, and salvaging
    // multiple top-level or truncated-array `{ "title": ... }` objects).
    let searchFrom = 0;
    let sawCandidate = false;
    let sawValidJson = false;
    let recognizedEmptyList = false;
    const salvagedEntities = [];

    while (searchFrom < cleaned.length) {
        const startArr = cleaned.indexOf('[', searchFrom);
        const startObj = cleaned.indexOf('{', searchFrom);
        let start = -1;
        if (startArr >= 0 && (startObj < 0 || startArr < startObj)) {
            start = startArr;
        } else {
            start = startObj;
        }
        if (start < 0) break;
        sawCandidate = true;

        const end = findBalancedJsonSpan(cleaned, start);
        if (end > start) {
            const candidate = cleaned.slice(start, end + 1);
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
                    // Advance past this balanced JSON value so we don't re-scan nested braces/arrays inside it.
                    searchFrom = end + 1;
                    continue;
                }
            } catch {
                // Fall through and advance by 1 character (e.g., prose `[Port]` brackets or malformed outer span).
            }
        }
        searchFrom = start + 1;
    }

    if (salvagedEntities.length > 0) {
        return salvagedEntities;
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
            ? `Malformed JSON in compiler output: ${sanitizeErrorMessage(cleaned.slice(0, 200))}`
            : `No JSON found in compiler output: ${sanitizeErrorMessage(cleaned.slice(0, 200))}`,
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
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
        await writeFile(tmpPath, content, 'utf8');
        await rename(tmpPath, filePath);
    } finally {
        await unlink(tmpPath).catch(() => {});
    }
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
    try {
        resp = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        const wrapped = new Error(`Upstream compiler request failed: ${sanitizeErrorMessage(err?.message || err)}`);
        wrapped.statusCode = 502;
        throw wrapped;
    }

    if (!resp.ok) {
        const errText = sanitizeErrorMessage(await resp.text().catch(() => ''));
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

export function planWikiCompilation({ chunks, rawChunkReplies, maxEntities = 30 } = {}) {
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

    const entityMap = new Map();
    let firstChunkError = null;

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
            const key = normalizeLookupKey(title);
            if (!key) continue;
            const existing = entityMap.get(key);
            if (!existing) {
                entityMap.set(key, {
                    title,
                    type: normalizeEntityType(item?.type),
                    aliases: new Set((Array.isArray(item?.aliases) ? item.aliases : []).map(a => sanitizeInlineText(a)).filter(Boolean)),
                    summary: sanitizeInlineText(item?.summary),
                    related: new Set((Array.isArray(item?.related) ? item.related : []).map(r => sanitizeInlineText(r)).filter(Boolean)),
                    sourceChunks: new Set([i]),
                });
            } else {
                for (const a of Array.isArray(item?.aliases) ? item.aliases : []) {
                    const cleanAlias = sanitizeInlineText(a);
                    if (cleanAlias) existing.aliases.add(cleanAlias);
                }
                for (const r of Array.isArray(item?.related) ? item.related : []) {
                    const cleanRel = sanitizeInlineText(r);
                    if (cleanRel) existing.related.add(cleanRel);
                }
                if (!existing.summary && item?.summary) {
                    existing.summary = sanitizeInlineText(item.summary);
                }
                existing.sourceChunks.add(i);
            }
        }
    }

    if (entityMap.size === 0 && firstChunkError) {
        throw firstChunkError;
    }

    const safeMaxEntities = Number.isFinite(Number(maxEntities)) && Number(maxEntities) > 0
        ? Math.min(50, Math.max(1, Math.floor(Number(maxEntities))))
        : 30;
    const selected = [...entityMap.values()].slice(0, safeMaxEntities);
    const allTitles = selected.map(e => e.title);
    const entities = selected.map(entity => {
        const serialized = {
            title: entity.title,
            type: entity.type,
            aliases: [...entity.aliases],
            summary: entity.summary,
            related: [...entity.related],
            sourceChunks: [...entity.sourceChunks],
        };
        return {
            ...serialized,
            userPrompt: buildWikiPagePrompt(serialized, chunks, allTitles),
        };
    });

    return {
        entities,
        allTitles,
        pageSystemPrompt: WIKI_PAGE_SYSTEM_PROMPT,
    };
}

export function buildCompiledVaultFiles({
    sourceName = 'worldbuilding-source',
    rawText,
    subDir = 'wiki',
    entities = [],
    rawPageReplies = [],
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

    const cleanSubDir = normalizeCompilerSubDir(subDir);
    const sourceSlug = slugifyId(sourceName).replace(/\//g, '-') || 'worldbuilding-source';
    const cleanSourceName = sanitizeInlineText(sourceName) || 'worldbuilding-source';

    const rawFile = {
        relPath: `_raw/${sourceSlug}.md`,
        content: String(rawText),
    };

    const pageFiles = [];
    for (let idx = 0; idx < entities.length; idx++) {
        const entity = entities[idx];
        const title = sanitizeInlineText(entity?.title);
        if (!title) {
            const err = new Error(`Entity at index ${idx} is missing a valid title.`);
            err.statusCode = 400;
            throw err;
        }
        const type = normalizeEntityType(entity?.type);
        const folder = FOLDER_BY_TYPE[type] ?? 'lore';
        const fileSlug = slugifyId(title).replace(/\//g, '-') || 'entity';
        const relPath = path.posix.join(cleanSubDir, folder, `${fileSlug}.md`);

        const rawAliases = Array.isArray(entity?.aliases) ? entity.aliases : [];
        const aliasSeen = new Set();
        const aliases = [];
        for (const a of rawAliases) {
            const cleanAlias = sanitizeInlineText(a);
            if (!cleanAlias || cleanAlias.toLowerCase() === title.toLowerCase() || aliasSeen.has(cleanAlias)) {
                continue;
            }
            aliasSeen.add(cleanAlias);
            aliases.push(cleanAlias);
        }

        const rawRelated = Array.isArray(entity?.related) ? entity.related : [];
        const relatedSeen = new Set();
        const relatedLinks = [];
        for (const r of rawRelated) {
            const cleanRel = sanitizeInlineText(r).replace(/^\[\[|\]\]$/g, '').trim();
            if (!cleanRel || cleanRel.toLowerCase() === title.toLowerCase() || relatedSeen.has(cleanRel)) {
                continue;
            }
            relatedSeen.add(cleanRel);
            relatedLinks.push(`[[${cleanRel}]]`);
        }

        const summary = sanitizeInlineText(entity?.summary);

        let bodyMd = String(rawPageReplies[idx] ?? '')
            .replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
            .replace(/<think>[\s\S]*?<\/think>/gi, '')
            .trim();
        const outerFence = bodyMd.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\r?\n?```$/i);
        if (outerFence) {
            bodyMd = outerFence[1].trim();
        }
        bodyMd = bodyMd.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
        if (!bodyMd.startsWith('# ')) {
            bodyMd = `# ${title}\n\n${bodyMd}`;
        }

        const fmLines = [
            '---',
            `id: ${slugifyId(`${type}_${fileSlug}`).replace(/\//g, '_')}`,
            `title: ${yamlQuote(title)}`,
            `type: ${yamlQuote(type)}`,
            aliases.length
                ? `aliases:\n${aliases.map(a => `  - ${yamlQuote(a)}`).join('\n')}`
                : 'aliases: []',
            `tags:\n  - ${yamlQuote(sourceSlug)}`,
            relatedLinks.length
                ? `related:\n${relatedLinks.map(r => `  - ${yamlQuote(r)}`).join('\n')}`
                : 'related: []',
            'visibility: public',
            `summary: ${yamlQuote(summary || `${title} (${type})`)}`,
            '---',
            '',
        ];

        pageFiles.push({
            relPath,
            content: `${fmLines.join('\n')}${bodyMd}\n`,
            meta: { relPath, title, type, summary },
        });
    }

    const indexLines = [
        '---',
        'id: wiki_index',
        'title: "Wiki Index"',
        'type: "index"',
        `summary: ${yamlQuote(`Master catalog compiled from ${cleanSourceName}.`)}`,
        '---',
        `# Wiki Index (${cleanSourceName})`,
        '',
    ];
    const byType = new Map();
    for (const item of pageFiles) {
        if (!byType.has(item.meta.type)) byType.set(item.meta.type, []);
        byType.get(item.meta.type).push(item.meta);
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
    };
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
}) {
    const { chunks, extractSystemPrompt, chunkPrompts } = prepareDocumentChunks({ rawText, maxChunkChars });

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
    });

    // Pass 2: Compile each entity into a structured Obsidian `.md` page.
    const rawPageReplies = [];
    for (const entity of entities) {
        const rawBodyReply = await callChatCompletion({
            apiBaseUrl,
            apiKey,
            model,
            maxTokens: 900,
            temperature: 0.2,
            requestTimeoutMs,
            messages: [
                { role: 'system', content: pageSystemPrompt },
                { role: 'user', content: entity.userPrompt },
            ],
        });
        rawPageReplies.push(rawBodyReply);
    }

    const { cleanSourceName, rawFile, pageFiles, indexFile } = buildCompiledVaultFiles({
        sourceName,
        rawText,
        subDir,
        entities,
        rawPageReplies,
    });

    await atomicWriteUtf8(path.join(vaultDir, rawFile.relPath), rawFile.content);
    for (const pageFile of pageFiles) {
        await atomicWriteUtf8(path.join(vaultDir, pageFile.relPath), pageFile.content);
    }
    await atomicWriteUtf8(path.join(vaultDir, indexFile.relPath), indexFile.content);

    return {
        sourceName: cleanSourceName,
        chunkCount: chunks.length,
        entityCount: pageFiles.length,
        indexRelPath: indexFile.relPath,
        files: pageFiles.map(f => f.meta),
    };
}

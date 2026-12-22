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

function sanitizeErrorMessage(raw) {
    return String(raw ?? '')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .trim()
        .slice(0, 240);
}

function sanitizeInlineText(raw) {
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

function stripThoughtAndFences(rawText) {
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

function extractFirstJsonValue(rawText) {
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
    const chunks = splitRawDocumentStructurally(rawText, maxChunkChars);
    if (chunks.length === 0) {
        const err = new Error('Cannot compile an empty document.');
        err.statusCode = 400;
        throw err;
    }

    const cleanSubDir = String(subDir || 'wiki')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(seg => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.'))
        .join('/') || 'wiki';

    // Save immutable raw copy under `<vaultDir>/_raw/<slug>.md` (Karpathy LLM-Wiki pattern).
    const sourceSlug = slugifyId(sourceName).replace(/\//g, '-') || 'worldbuilding-source';
    await atomicWriteUtf8(path.join(vaultDir, '_raw', `${sourceSlug}.md`), String(rawText));

    // Pass 1: Extract deduplicated entity catalog across structural chunks.
    const entityMap = new Map();
    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const rawReply = await callChatCompletion({
            apiBaseUrl,
            apiKey,
            model,
            maxTokens: 1100,
            temperature: 0.15,
            requestTimeoutMs,
            messages: [
                {
                    role: 'system',
                    content:
                        'You extract canonical worldbuilding entities from source text for an Obsidian wiki. ' +
                        'Output ONLY a valid JSON array of objects with keys: ' +
                        '{"title": string, "type": "character"|"location"|"faction"|"item"|"lore", "aliases": string[], "summary": string, "related": string[]}. ' +
                        'Keep summaries factual (<= 35 words) and extract only distinct, substantive entities.',
                },
                {
                    role: 'user',
                    content: `Extract the distinct worldbuilding entities from chunk ${i + 1}/${chunks.length}:\n\n${chunk}`,
                },
            ],
        });

        const parsed = extractFirstJsonValue(rawReply);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entities) ? parsed.entities : null);
        if (!list) {
            const err = new Error('Compiler LLM JSON output did not contain an entity array.');
            err.statusCode = 502;
            throw err;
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

    const safeMaxEntities = Number.isFinite(Number(maxEntities)) && Number(maxEntities) > 0
        ? Math.min(50, Math.max(1, Math.floor(Number(maxEntities))))
        : 30;
    const entities = [...entityMap.values()].slice(0, safeMaxEntities);
    const allTitles = entities.map(e => e.title);

    // Pass 2: Compile each entity into a structured Obsidian `.md` page.
    const writtenFiles = [];
    for (const entity of entities) {
        const folder = FOLDER_BY_TYPE[entity.type] ?? 'lore';
        const fileSlug = slugifyId(entity.title).replace(/\//g, '-') || 'entity';
        const relPath = path.posix.join(cleanSubDir, folder, `${fileSlug}.md`);
        const absPath = path.join(vaultDir, relPath);

        const matchingChunks = [...entity.sourceChunks].map(idx => chunks[idx]).join('\n\n---\n\n');
        const rawBodyReply = await callChatCompletion({
            apiBaseUrl,
            apiKey,
            model,
            maxTokens: 900,
            temperature: 0.2,
            requestTimeoutMs,
            messages: [
                {
                    role: 'system',
                    content:
                        'You write concise, factual Obsidian Markdown wiki pages from source material. ' +
                        'Do NOT output YAML frontmatter (the caller writes frontmatter). ' +
                        'Start with `# <Title>`, followed by a 1-2 sentence overview paragraph, then 1-3 `## <Section>` headings with crisp, concrete facts. ' +
                        'Link known sibling entities using Obsidian `[[Entity Title]]` wikilinks where naturally mentioned. Never invent unstated lore.',
                },
                {
                    role: 'user',
                    content:
                        `Target Entity: ${entity.title} (${entity.type})\n` +
                        `Known Sibling Wiki Titles for [[wikilinks]]: ${allTitles.join(', ')}\n\n` +
                        `Source Excerpts:\n${matchingChunks}`,
                },
            ],
        });

        let bodyMd = stripThoughtAndFences(rawBodyReply).replace(/^---\n[\s\S]*?\n---\n*/, '').trim();
        if (!bodyMd.startsWith('# ')) {
            bodyMd = `# ${entity.title}\n\n${bodyMd}`;
        }

        const aliases = [...entity.aliases].filter(a => a.toLowerCase() !== entity.title.toLowerCase());
        const relatedLinks = [...entity.related]
            .filter(r => r.toLowerCase() !== entity.title.toLowerCase())
            .map(r => `[[${r.replace(/^\[\[|\]\]$/g, '')}]]`);

        const fmLines = [
            '---',
            `id: ${slugifyId(`${entity.type}_${fileSlug}`).replace(/\//g, '_')}`,
            `title: ${yamlQuote(entity.title)}`,
            `type: ${yamlQuote(entity.type)}`,
            aliases.length
                ? `aliases:\n${aliases.map(a => `  - ${yamlQuote(a)}`).join('\n')}`
                : 'aliases: []',
            `tags:\n  - ${yamlQuote(sourceSlug)}`,
            relatedLinks.length
                ? `related:\n${relatedLinks.map(r => `  - ${yamlQuote(r)}`).join('\n')}`
                : 'related: []',
            'visibility: public',
            `summary: ${yamlQuote(entity.summary || `${entity.title} (${entity.type})`)}`,
            '---',
            '',
        ];

        await atomicWriteUtf8(absPath, `${fmLines.join('\n')}${bodyMd}\n`);
        writtenFiles.push({ relPath, title: entity.title, type: entity.type, summary: entity.summary });
    }

    // Write `index.md` directory catalog.
    const cleanSourceName = sanitizeInlineText(sourceName) || 'worldbuilding-source';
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
    for (const item of writtenFiles) {
        if (!byType.has(item.type)) byType.set(item.type, []);
        byType.get(item.type).push(item);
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
    const indexRelPath = path.posix.join(cleanSubDir, 'index.md');
    await atomicWriteUtf8(path.join(vaultDir, indexRelPath), `${indexLines.join('\n')}\n`);

    return {
        sourceName: cleanSourceName,
        chunkCount: chunks.length,
        entityCount: writtenFiles.length,
        indexRelPath,
        files: writtenFiles,
    };
}

/**
 * RavenVault UI: Pure zero-DOM text, fuzzy-matching, and index-mapping helpers.
 */

export function normalizeMatchIndices(indices, textLength) {
    if (!Array.isArray(indices) || textLength <= 0) return [];
    const valid = [];
    for (const pair of indices) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        if (pair[0] === null || pair[0] === undefined || typeof pair[0] === 'boolean') continue;
        if (pair[1] === null || pair[1] === undefined || typeof pair[1] === 'boolean') continue;
        const rawStart = Number(pair[0]);
        const rawEnd = Number(pair[1]);
        if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
        const start = Math.floor(rawStart);
        const end = Math.floor(rawEnd);
        if (start < 0 || end < start || end >= textLength) continue;
        valid.push([start, end]);
    }
    if (valid.length === 0) return [];
    valid.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const merged = [valid[0]];
    for (let i = 1; i < valid.length; i += 1) {
        const prev = merged[merged.length - 1];
        const cur = valid[i];
        if (cur[0] <= prev[1] + 1) {
            prev[1] = Math.max(prev[1], cur[1]);
        } else {
            merged.push(cur);
        }
    }
    return merged;
}

export function buildLowercaseWithIndexMap(str) {
    const low = str.toLowerCase();
    if (low.length === str.length) {
        return { low, map: null };
    }
    let out = '';
    const map = [];
    for (let i = 0; i < str.length; i += 1) {
        const lc = str[i].toLowerCase();
        out += lc;
        for (let k = 0; k < lc.length; k += 1) {
            map.push(i);
        }
    }
    return { low: out, map };
}

export function mapLowerInterval(start, end, map) {
    if (!map) return [start, end];
    const s = map[start];
    const e = map[end];
    if (s === undefined || e === undefined || e < s) return null;
    return [s, e];
}

export function matchSingleTermInLower(low, map, term) {
    if (!term) return null;
    const directIdx = low.indexOf(term);
    if (directIdx >= 0) {
        const mapped = mapLowerInterval(directIdx, directIdx + term.length - 1, map);
        return {
            kind: directIdx === 0 ? 'prefix' : 'substring',
            score: directIdx === 0 ? 1 : 10 + directIdx,
            indices: mapped ? [mapped] : [],
        };
    }

    // Require >= 3 characters for non-contiguous subsequence matching to avoid 2-char false-positive noise
    if (term.length < 3) {
        return null;
    }

    const maxSpan = Math.max(term.length * 3, term.length + 6);
    let bestSpan = Infinity;
    let bestIndices = null;
    for (let start = 0; start < low.length; start += 1) {
        if (low[start] !== term[0]) continue;
        let qi = 0;
        const indices = [];
        const limit = Math.min(low.length, start + maxSpan);
        for (let hi = start; hi < limit && qi < term.length; hi += 1) {
            if (low[hi] === term[qi]) {
                if (indices.length > 0 && indices[indices.length - 1][1] === hi - 1) {
                    indices[indices.length - 1][1] = hi;
                } else {
                    indices.push([hi, hi]);
                }
                qi += 1;
            }
        }
        if (qi === term.length) {
            const span = indices[indices.length - 1][1] - indices[0][0] + 1;
            if (span <= maxSpan && span < bestSpan) {
                bestSpan = span;
                bestIndices = indices;
            }
        }
    }

    if (!bestIndices) return null;
    const mappedIndices = [];
    for (const [s, e] of bestIndices) {
        const mapped = mapLowerInterval(s, e, map);
        if (mapped) mappedIndices.push(mapped);
    }
    return {
        kind: 'fuzzy',
        score: 50 + bestSpan,
        indices: mappedIndices,
    };
}

/**
 * Substring, multi-word, and bounded ordered-subsequence fuzzy matcher returning UTF-16 highlight intervals.
 */
export function fuzzyMatchText(text, query) {
    const hay = String(text ?? '');
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return { matched: true, kind: 'empty', score: 0, indices: [] };
    if (!hay) return { matched: false, kind: 'none', score: 9999, indices: [] };

    const { low, map } = buildLowercaseWithIndexMap(hay);
    const directIdx = low.indexOf(needle);
    if (directIdx >= 0) {
        const mapped = mapLowerInterval(directIdx, directIdx + needle.length - 1, map);
        return {
            matched: true,
            kind: directIdx === 0 ? 'prefix' : 'substring',
            score: directIdx === 0 ? 1 : 10 + directIdx,
            indices: mapped ? [mapped] : [],
        };
    }

    const terms = needle.split(/\s+/).filter(Boolean);
    if (terms.length === 1) {
        const hit = matchSingleTermInLower(low, map, terms[0]);
        if (!hit) return { matched: false, kind: 'none', score: 9999, indices: [] };
        return {
            matched: true,
            kind: hit.kind,
            score: hit.score,
            indices: normalizeMatchIndices(hit.indices, hay.length),
        };
    }

    if (terms.length > 8) {
        return { matched: false, kind: 'none', score: 9999, indices: [] };
    }

    const allIndices = [];
    let allDirect = true;
    let totalScore = 0;
    for (const term of terms) {
        const hit = matchSingleTermInLower(low, map, term);
        if (!hit) {
            return { matched: false, kind: 'none', score: 9999, indices: [] };
        }
        if (hit.kind === 'fuzzy') allDirect = false;
        totalScore += hit.score;
        allIndices.push(...hit.indices);
    }

    return {
        matched: true,
        kind: allDirect ? 'multi' : 'fuzzy',
        score: (allDirect ? 20 : 60) + totalScore,
        indices: normalizeMatchIndices(allIndices, hay.length),
    };
}

// === RavenVault UI Core Pure Text & Formatting Utilities ===

export const EXTENSION_NAME = 'ravenvault';

export const LEGACY_EXTENSION_NAME = 'st_vault_rag';

export const EXTENSION_PROMPT_KEY = 'ravenvault';

export const PINNED_EXTENSION_PROMPT_KEY = 'ravenvault_pinned';

export const PINNED_EXTENSION_PROMPT_DEPTH = 0;

export const LEGACY_EXTENSION_PROMPT_KEY = 'st_vault_rag';

export const CHAT_VAULT_META_KEY = 'ravenvault_vault';

export const LEGACY_CHAT_VAULT_META_KEY = 'st_vault_rag_vault';

export const PLUGIN_BASE = '/api/plugins/ravenvault';

export const LEGACY_PLUGIN_STATUS_URL = '/api/plugins/st-vault-rag/status';

export const LEGACY_PLUGIN_UPGRADE_NOTICE = 'Legacy companion plugin (st-vault-rag) detected — restart your SillyTavern server to update to ravenvault.';

export const SAFE_VAULT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export const ALLOWED_EMBEDDER_MODES = new Set(['kestrel', 'lexical', 'openai', 'transformers', 'gguf']);
export const ALLOWED_ONBOARDING_STEPS = new Set(['', 'model', 'memory', 'lore']);
export const ALLOWED_ONBOARDING_MODEL_CHOICES = new Set(['', 'kestrel', 'lexical', 'openai']);
export const ALLOWED_ONBOARDING_MEMORY_CHOICES = new Set(['', 'on', 'skip']);

export function normalizeUiEmbedderMode(rawMode, fallback = 'kestrel') {
    const normalized = String(rawMode ?? '').trim().toLowerCase();
    if (normalized === 'kestrel' || normalized === 'transformers' || normalized === 'gguf') {
        return 'kestrel';
    }
    if (normalized === 'lexical' || normalized === 'openai') {
        return normalized;
    }
    return fallback;
}

export const ALLOWED_EMBEDDER_SECRET_KEYS = new Set(['', 'api_key_openai', 'api_key_openrouter', 'api_key_custom']);

export const ALLOWED_SCOPES = new Set(['all', 'global', 'character', 'group', 'chat']);

export const ALLOWED_SELECT_SCOPES = new Set(['global', 'character', 'group', 'chat']);

export const ALLOWED_RETURN_MODES = new Set(['prompt', 'json', 'paths']);

export const ALLOWED_COMPILER_SOURCES = new Set(['st_active', 'custom']);

export const ALLOWED_MODAL_EDITOR_MODES = new Set(['read', 'edit', 'raw']);

export const ALLOWED_CONSOLIDATION_MODES = new Set(['deterministic', 'llm']);

export const ALLOWED_EPISODIC_WIRE_FORMATS = new Set(['json', 'plist']);

export function normalizeEpisodicWireFormat(rawFormat, fallback = 'json') {
    const normalized = String(rawFormat ?? '').trim().toLowerCase();
    if (ALLOWED_EPISODIC_WIRE_FORMATS.has(normalized)) {
        return normalized;
    }
    return String(fallback ?? '').trim().toLowerCase() === 'plist' ? 'plist' : 'json';
}

export const VAULT_AGENT_TOOL_NAMES = Object.freeze(['vault_search', 'vault_read_page', 'vault_neighbors']);

export const EPISODIC_AGENT_TOOL_NAMES = Object.freeze(['vault_episodic_search', 'vault_episodic_read_turn']);

export const AGENT_TOOL_NAMES = Object.freeze([...VAULT_AGENT_TOOL_NAMES, ...EPISODIC_AGENT_TOOL_NAMES]);

export const OPAQUE_UNAVAILABLE_TURN_MESSAGE = 'Requested episodic turn is unavailable in the current chat context.';

export const ALLOWED_NEIGHBOR_DIRECTIONS = new Set(['both', 'outgoing', 'backlinks']);

export const ALLOWED_MODAL_SORT_ORDERS = new Set([
    'smart',
    'title_asc',
    'title_desc',
    'path_asc',
    'updated_desc',
    'pinned_first',
    'tokens_desc',
    'tokens_asc',
]);

export const NEW_NOTE_TEMPLATE = '---\ntitle: ""\ntype: lore\nvisibility: public\n---\n\n';

export const CANONICAL_NOTE_CATEGORIES = Object.freeze([
    ['character', 'Characters'],
    ['location', 'Locations'],
    ['faction', 'Factions'],
    ['item', 'Items'],
    ['event', 'Events'],
    ['lore', 'Lore'],
    ['note', 'General Notes'],
]);

export const ENTITY_TYPE_TO_CATEGORY = Object.freeze({
    character: 'character',
    characters: 'character',
    person: 'character',
    people: 'character',
    npc: 'character',
    npcs: 'character',
    location: 'location',
    locations: 'location',
    place: 'location',
    places: 'location',
    region: 'location',
    city: 'location',
    faction: 'faction',
    factions: 'faction',
    organization: 'faction',
    organizations: 'faction',
    guild: 'faction',
    guilds: 'faction',
    group: 'faction',
    item: 'item',
    items: 'item',
    artifact: 'item',
    artifacts: 'item',
    object: 'item',
    weapon: 'item',
    event: 'event',
    events: 'event',
    history: 'event',
    timeline: 'event',
    lore: 'lore',
    lorebook: 'lore',
    law: 'lore',
    laws: 'lore',
    concept: 'lore',
    concepts: 'lore',
    rule: 'lore',
    rules: 'lore',
    world: 'lore',
});

export function classifyNoteCategory(note) {
    const rawType = String(note?.entity_type ?? note?.entityType ?? '').trim().toLowerCase();
    const relPath = String(note?.rel_path ?? note?.relPath ?? '').replace(/\\/g, '/').trim();
    const folderSegments = relPath
        .split('/')
        .slice(0, -1)
        .map(seg => seg.trim().toLowerCase())
        .filter(seg => seg && seg !== 'wiki');

    if (rawType && rawType !== 'note') {
        const mapped = ENTITY_TYPE_TO_CATEGORY[rawType];
        if (mapped) {
            const found = CANONICAL_NOTE_CATEGORIES.find(([k]) => k === mapped);
            return { key: mapped, label: found ? found[1] : mapped };
        }
        return {
            key: `type:${rawType}`,
            label: rawType.charAt(0).toUpperCase() + rawType.slice(1),
        };
    }

    for (const seg of folderSegments) {
        const mapped = ENTITY_TYPE_TO_CATEGORY[seg];
        if (mapped) {
            const found = CANONICAL_NOTE_CATEGORIES.find(([k]) => k === mapped);
            return { key: mapped, label: found ? found[1] : mapped };
        }
    }

    if (folderSegments.length > 0) {
        const topFolder = folderSegments[0];
        return {
            key: `folder:${topFolder}`,
            label: `Folder: ${topFolder}`,
        };
    }

    return { key: 'note', label: 'General Notes' };
}

export function naturalCompare(a, b) {
    return String(a ?? '').localeCompare(String(b ?? ''), undefined, {
        numeric: true,
        sensitivity: 'base',
    });
}

export function filterAndSortVaultNotes(
    notes,
    {
        query = '',
        typeFilter = 'all',
        stateFilter = 'all',
        sortOrder = 'smart',
        bodyMatches = null,
    } = {},
) {
    const list = Array.isArray(notes) ? notes : [];
    const q = String(query ?? '').trim().toLowerCase();
    const normalizedType = String(typeFilter ?? 'all').trim() || 'all';
    const normalizedState = String(stateFilter ?? 'all').trim().toLowerCase() || 'all';
    const normalizedSort = ALLOWED_MODAL_SORT_ORDERS.has(String(sortOrder ?? '').trim())
        ? String(sortOrder).trim()
        : 'smart';
    const matchesMap = bodyMatches instanceof Map ? bodyMatches : null;

    const fuseMatchMap = new Map();
    if (q && q.length >= 2 && typeof globalThis.Fuse === 'function' && list.length > 0) {
        try {
            const fuseItems = list
                .filter(Boolean)
                .map(n => {
                    const rawRelPath = String(n.rel_path ?? '');
                    return {
                        rawRelPath,
                        relPath: rawRelPath.replace(/\.md$/i, ''),
                        title: String(n.title ?? rawRelPath),
                        aliases: Array.isArray(n.aliases) ? n.aliases.map(a => String(a ?? '')) : [],
                    };
                });
            const fuse = new globalThis.Fuse(fuseItems, {
                keys: [
                    { name: 'title', weight: 1.0 },
                    { name: 'aliases', weight: 0.9 },
                    { name: 'relPath', weight: 0.85 },
                ],
                includeMatches: true,
                includeScore: true,
                threshold: 0.30,
                minMatchCharLength: 2,
                ignoreLocation: true,
            });
            for (const hit of fuse.search(q)) {
                const rel = hit?.item?.rawRelPath;
                if (!rel) continue;
                const rawScore = Number(hit.score);
                if (Number.isFinite(rawScore) && rawScore > 0.35) continue;
                const safeScore = Number.isFinite(rawScore) ? Math.max(0, Math.min(1, rawScore)) : 0.3;
                const titleMatch = (hit.matches || []).find(m => m.key === 'title');
                const pathMatch = (hit.matches || []).find(m => m.key === 'relPath');
                fuseMatchMap.set(rel, {
                    score: safeScore,
                    titleMatches: Array.isArray(titleMatch?.indices) ? titleMatch.indices : [],
                    pathMatches: Array.isArray(pathMatch?.indices) ? pathMatch.indices : [],
                });
            }
        } catch {
            // Fall back cleanly to zero-dep fuzzyMatchText below
        }
    }

    const scored = [];
    for (const note of list) {
        if (!note) continue;
        const isDisabled = Boolean(note.disabled);
        const isRagOff = note.ragEnabled === false;
        const isMuted = isDisabled || isRagOff;
        const isActivePin = Boolean(note.pinned) && !isMuted;
        const isSecret = String(note.visibility ?? '').trim().toLowerCase() === 'secret';

        if (normalizedState === 'active' && isMuted) continue;
        if (normalizedState === 'pinned' && !isActivePin) continue;
        if (normalizedState === 'muted' && !isMuted) continue;
        if (normalizedState === 'secret' && !isSecret) continue;

        if (normalizedType !== 'all') {
            const cat = classifyNoteCategory(note);
            if (cat.key !== normalizedType) continue;
        }

        const relPath = String(note.rel_path ?? '');
        const pathNoExt = relPath.replace(/\.md$/i, '');
        const title = String(note.title ?? relPath);
        const entityType = String(note.entity_type ?? '');
        const leadSummary = String(note.lead_summary ?? '');
        const aliases = Array.isArray(note.aliases) ? note.aliases : [];
        const tags = Array.isArray(note.tags) ? note.tags : [];

        let matchScore = 0;
        let bodySnippet = '';
        let titleMatches = [];
        let pathMatches = [];

        if (q) {
            const lowerTitle = title.toLowerCase();
            const lowerPath = relPath.toLowerCase();
            const lowerType = entityType.toLowerCase();
            const lowerSummary = leadSummary.toLowerCase();

            const titleExact = lowerTitle === q;
            const titlePrefix = !titleExact && lowerTitle.startsWith(q);
            const titleHit = titleExact || titlePrefix || lowerTitle.includes(q);
            const aliasHit = aliases.some(a => String(a ?? '').toLowerCase().includes(q));
            const tagHit = tags.some(t => String(t ?? '').toLowerCase().includes(q));
            const pathOrTypeHit = lowerPath.includes(q) || lowerType.includes(q);
            const summaryHit = lowerSummary.includes(q);
            const bodyHit = matchesMap ? matchesMap.get(relPath) : null;

            const titleFuzzy = fuzzyMatchText(title, q);
            const pathFuzzy = fuzzyMatchText(pathNoExt, q);
            const fuseHit = fuseMatchMap.get(relPath) || null;
            const hasDirectMetaHit = titleHit || aliasHit || tagHit || pathOrTypeHit || summaryHit;
            const hasFuzzyHit = titleFuzzy.matched || pathFuzzy.matched || Boolean(fuseHit);

            if (!hasDirectMetaHit && !bodyHit && !hasFuzzyHit) {
                continue;
            }

            if (titleFuzzy.matched && titleFuzzy.indices.length > 0) {
                titleMatches = titleFuzzy.indices;
            } else if (fuseHit?.titleMatches?.length > 0) {
                titleMatches = fuseHit.titleMatches;
            }

            if (lowerPath.includes(q)) {
                const pathDirect = fuzzyMatchText(relPath, q);
                if (pathDirect.matched && pathDirect.indices.length > 0) {
                    pathMatches = pathDirect.indices;
                }
            } else if (!titleHit && pathFuzzy.matched && pathFuzzy.indices.length > 0) {
                pathMatches = pathFuzzy.indices;
            } else if (!titleHit && fuseHit?.pathMatches?.length > 0) {
                pathMatches = fuseHit.pathMatches;
            }

            if (titleExact) matchScore = 120;
            else if (titlePrefix) matchScore = 100;
            else if (titleHit) matchScore = 85;
            else if (aliasHit || tagHit) matchScore = 70;
            else if (pathOrTypeHit) matchScore = 55;
            else if (summaryHit) matchScore = 44;
            else if (hasFuzzyHit) {
                const titleFuzzyScore = titleFuzzy.matched
                    ? (titleFuzzy.kind === 'multi'
                        ? 42
                        : Math.max(28, Math.min(41, 44 - Math.floor(Math.max(0, titleFuzzy.score - 50) / 2))))
                    : 0;
                const fuseScore = fuseHit ? Math.round(24 + (1 - fuseHit.score) * 14) : 0;
                const pathFuzzyScore = pathFuzzy.matched
                    ? Math.max(18, Math.min(26, 28 - Math.floor(Math.max(0, pathFuzzy.score - 50) / 3)))
                    : 0;
                matchScore = Math.max(titleFuzzyScore, fuseScore, pathFuzzyScore);
            }

            if (bodyHit) {
                const ftsBonus = Math.min(25, Math.max(1, Number(bodyHit.score ?? 1) || 1));
                const monotonicBoost = Math.min(8, Math.max(1, Math.round(ftsBonus * 0.35)));
                matchScore = matchScore > 0
                    ? Math.max(matchScore + monotonicBoost, 20 + ftsBonus)
                    : (20 + ftsBonus);
                if (!titleHit && bodyHit.snippet) {
                    bodySnippet = String(bodyHit.snippet);
                }
            } else if (!titleHit && !pathOrTypeHit && summaryHit && leadSummary) {
                bodySnippet = leadSummary.length > 120
                    ? `${leadSummary.slice(0, 117).trim()}\u2026`
                    : leadSummary;
            }
        }

        scored.push({
            note,
            relPath,
            title,
            isMuted,
            isActivePin,
            mtimeMs: Number(note.mtimeMs ?? 0) || 0,
            tokenEstimate: Number(note.tokenEstimate ?? note.token_estimate ?? 0) || 0,
            matchScore,
            bodySnippet,
            titleMatches,
            pathMatches,
        });
    }

    scored.sort((a, b) => {
        if (normalizedSort === 'smart') {
            if (q && b.matchScore !== a.matchScore) {
                return b.matchScore - a.matchScore;
            }
            return naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'title_asc') {
            return naturalCompare(a.title, b.title) || naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'title_desc') {
            return naturalCompare(b.title, a.title) || naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'path_asc') {
            return naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'updated_desc') {
            if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
            return naturalCompare(a.title, b.title) || naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'pinned_first') {
            const aPinRank = a.isActivePin ? 2 : (a.isMuted ? 0 : 1);
            const bPinRank = b.isActivePin ? 2 : (b.isMuted ? 0 : 1);
            if (bPinRank !== aPinRank) return bPinRank - aPinRank;
            return naturalCompare(a.title, b.title) || naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'tokens_desc') {
            if (b.tokenEstimate !== a.tokenEstimate) return b.tokenEstimate - a.tokenEstimate;
            return naturalCompare(a.title, b.title) || naturalCompare(a.relPath, b.relPath);
        }
        if (normalizedSort === 'tokens_asc') {
            if (a.tokenEstimate !== b.tokenEstimate) return a.tokenEstimate - b.tokenEstimate;
            return naturalCompare(a.title, b.title) || naturalCompare(a.relPath, b.relPath);
        }
        return naturalCompare(a.relPath, b.relPath);
    });

    return scored;
}

export const LEGACY_V20_SCENE_GROUNDING_PROMPT_TEMPLATE = [
    '[Canon Ground Truth — Active Setting & Customs]',
    'Treat the retrieved canon below as binding truth for sensory details, architecture, local customs, coinage, laws, and NPCs—overriding generic fantasy defaults. Weave relevant details naturally into the scene without lore-dumping, and keep [Secret] lore hidden from unauthorized characters.',
    '{{text}}',
    '[/Canon Ground Truth]',
].join('\n');

export const SCENE_GROUNDING_PROMPT_TEMPLATE = [
    '[Canon Ground Truth — Active Setting & Customs]',
    'Treat the retrieved canon below as binding truth for sensory details, architecture, local customs, coinage, laws, and NPCs—overriding generic fantasy defaults. Enforce stated world, law, charter, or resource limits in-character rather than accommodating mutually exclusive requests. Weave relevant details naturally into the scene without lore-dumping, and keep [Secret] lore hidden from unauthorized characters.',
    '{{text}}',
    '[/Canon Ground Truth]',
].join('\n');

export const BACKFILL_MAX_MULTI_TURN_WINDOW_CAP = 26;

export const BACKFILL_DEFAULT_CHUNK_TURNS = 4;

export const BACKFILL_MAX_CHUNK_MESSAGES = 10;

export const NOTE_LIST_RENDER_CAP = 200;

export const LARGE_VAULT_FILTER_DEBOUNCE_THRESHOLD = 120;

export function hasMessageErrorFlag(msg) {
    if (!msg || typeof msg !== 'object') return false;
    return Boolean(
        msg.is_error
        || msg.extra?.is_error
        || msg.extra?.error
        || msg.extra?.aborted,
    );
}

export function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

export function createAbortError(message = 'Compilation cancelled.') {
    const abortErr = new Error(message);
    abortErr.name = 'AbortError';
    return abortErr;
}

export function throwIfAborted(signal, message = 'Compilation cancelled.') {
    if (signal?.aborted) {
        throw createAbortError(message);
    }
}

export function raceWithAbortSignal(promise, signal, message = 'Episodic extraction cancelled.') {
    if (!signal) return Promise.resolve(promise);
    if (signal.aborted) {
        return Promise.reject(createAbortError(message));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            reject(createAbortError(message));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
            (val) => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

export function createLinkedAbortController(...signals) {
    if (typeof AbortController !== 'function') {
        return { signal: undefined, cleanup: () => {} };
    }
    const ctrl = new AbortController();
    const cleanups = [];
    for (const sig of signals) {
        if (!sig) continue;
        if (sig.aborted) {
            ctrl.abort();
            return { signal: ctrl.signal, cleanup: () => {} };
        }
        const onAbort = () => {
            try {
                ctrl.abort();
            } catch {
                // Ignore duplicate abort errors.
            }
        };
        sig.addEventListener?.('abort', onAbort, { once: true });
        cleanups.push(() => sig.removeEventListener?.('abort', onAbort));
    }
    return {
        signal: ctrl.signal,
        cleanup: () => {
            while (cleanups.length > 0) {
                const fn = cleanups.pop();
                try {
                    fn();
                } catch {
                    // Ignore listener cleanup errors.
                }
            }
        },
    };
}

export function normalizeCompilerUrlKey(url) {
    return String(url ?? '').trim().replace(/\/+$/, '');
}

export function clampInt(value, min, max, fallback) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function escapeStMacros(text) {
    if (!text) return '';
    return String(text)
        .replace(/\{(?=\{)/g, '{\u200B')
        .replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '<\u200B$1>')
        .replace(/<\|/g, '<\u200B|')
        .replace(/<(?=(?:end_of_turn|start_of_turn)\b)/gi, '<\u200B')
        .replace(/<(?=(?:channel|turn)\|>)/gi, '<\u200B');
}

export function escapePromptTokens(text) {
    if (!text) return '';
    return escapeStMacros(text)
        .replace(/<(\/?s)>/gi, '<\u200B$1>')
        .replace(/\[(\/?INST)\]/gi, '[\u200B$1]')
        .replace(/<(?=<\/?SYS>>)/gi, '<\u200B');
}

export function stripReasoningBlocks(text) {
    let out = String(text ?? '');
    out = out.replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/gi, '');
    out = out.replace(/<(think|thought|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
    out = out.replace(/<\/(?:think|thought|thinking|reasoning)\s*>/gi, '');
    out = out.replace(/<channel\|>/gi, '');
    out = out.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '');
    return out.replace(/\r\n/g, '\n').trim();
}

export function parseStrictNonNegativeIntSwipeId(val) {
    if (val === undefined || val === null) return 0;
    return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : -1;
}

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(str) {
    if (typeof TextEncoder === 'function') {
        return new TextEncoder().encode(str);
    }
    const out = [];
    for (let i = 0; i < str.length; i += 1) {
        let code = str.charCodeAt(i);
        if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {
            const next = str.charCodeAt(i + 1);
            if (next >= 0xDC00 && next <= 0xDFFF) {
                code = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00);
                i += 1;
            } else {
                code = 0xFFFD;
            }
        } else if (code >= 0xD800 && code <= 0xDFFF) {
            code = 0xFFFD;
        }
        if (code < 0x80) {
            out.push(code);
        } else if (code < 0x800) {
            out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
        } else if (code < 0x10000) {
            out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
        } else {
            out.push(
                0xF0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3F),
                0x80 | ((code >> 6) & 0x3F),
                0x80 | (code & 0x3F),
            );
        }
    }
    return new Uint8Array(out);
}

function sha256HexPureJs(bytes) {
    const len = bytes.length;
    const paddedLen = (len + 9 + 63) & ~63;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, Math.floor(len / 0x20000000), false);
    view.setUint32(paddedLen - 4, (len << 3) >>> 0, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i += 1) {
            w[i] = view.getUint32(offset + (i * 4), false);
        }
        for (let i = 16; i < 64; i += 1) {
            const w15 = w[i - 15];
            const w2 = w[i - 2];
            const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
            const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0;
        let b = h1;
        let c = h2;
        let d = h3;
        let e = h4;
        let f = h5;
        let g = h6;
        let h = h7;
        for (let i = 0; i < 64; i += 1) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + temp1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0;
        h1 = (h1 + b) >>> 0;
        h2 = (h2 + c) >>> 0;
        h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0;
        h5 = (h5 + f) >>> 0;
        h6 = (h6 + g) >>> 0;
        h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map(v => (v >>> 0).toString(16).padStart(8, '0'))
        .join('');
}

export async function sha256HexClient(text) {
    const bytes = encodeUtf8Bytes(String(text ?? ''));
    if (typeof globalThis.crypto?.subtle?.digest === 'function') {
        try {
            const digestBuf = await globalThis.crypto.subtle.digest('SHA-256', bytes);
            const out = new Uint8Array(digestBuf);
            let hex = '';
            for (let i = 0; i < out.length; i += 1) {
                hex += out[i].toString(16).padStart(2, '0');
            }
            return hex;
        } catch {
            // Fall through to pure-JS SHA-256 fallback on non-secure or restricted contexts.
        }
    }
    return sha256HexPureJs(bytes);
}

export async function computeTurnContentSha256Client({
    targetMesId,
    targetSwipeId = 0,
    speaker = '',
    isUser = false,
    text = '',
} = {}) {
    const payload = JSON.stringify({
        targetMesId,
        targetSwipeId,
        speaker,
        isUser,
        text,
    });
    return sha256HexClient(payload);
}

export function compareSemver(a, b) {
    const parse = raw => {
        if (typeof raw !== 'string') return null;
        const m = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i);
        if (!m) return null;
        return {
            major: Number(m[1]),
            minor: Number(m[2]),
            patch: Number(m[3]),
            prerelease: m[4] ? m[4].split('.') : null,
        };
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) return null;
    for (const key of ['major', 'minor', 'patch']) {
        if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
    }
    if (!pa.prerelease && !pb.prerelease) return 0;
    if (!pa.prerelease && pb.prerelease) return 1;
    if (pa.prerelease && !pb.prerelease) return -1;
    const len = Math.max(pa.prerelease.length, pb.prerelease.length);
    for (let i = 0; i < len; i += 1) {
        const ia = pa.prerelease[i];
        const ib = pb.prerelease[i];
        if (ia === undefined) return -1;
        if (ib === undefined) return 1;
        const aNum = /^\d+$/.test(ia);
        const bNum = /^\d+$/.test(ib);
        if (aNum && bNum) {
            const na = Number(ia);
            const nb = Number(ib);
            if (na !== nb) return na < nb ? -1 : 1;
        } else if (aNum !== bNum) {
            return aNum ? -1 : 1;
        } else if (ia !== ib) {
            return ia < ib ? -1 : 1;
        }
    }
    return 0;
}

export function assessPluginCompatibility(statusPayload, uiVersion = '2.0.0') {
    const uiLabel = String(uiVersion ?? '').trim().replace(/^v/i, '') || '2.0.0';
    const rawPluginVersion = typeof statusPayload?.pluginVersion === 'string'
        ? statusPayload.pluginVersion.trim()
        : '';
    const caps = statusPayload?.capabilities && typeof statusPayload.capabilities === 'object'
        ? statusPayload.capabilities
        : null;
    const cmp = rawPluginVersion ? compareSemver(rawPluginVersion, uiLabel) : null;
    const isOutdated = !rawPluginVersion || cmp === null || cmp < 0;
    const supportsAgentTools = caps ? Boolean(caps.agentTools) : !isOutdated;
    const supportsEpisodicLedger = caps ? Boolean(caps.episodicLedger) : !isOutdated;
    const pluginLabel = !rawPluginVersion
        ? 'v1.3.x or earlier'
        : (cmp === null ? rawPluginVersion : `v${rawPluginVersion.replace(/^v/i, '')}`);
    const message = isOutdated
        ? `Server Plugin update needed (${pluginLabel}; UI is v${uiLabel}). Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.`
        : '';
    return {
        state: isOutdated ? 'outdated' : 'compatible',
        pluginVersion: rawPluginVersion || null,
        pluginLabel,
        uiVersion: uiLabel,
        supportsAgentTools,
        supportsEpisodicLedger,
        message,
    };
}

export function extractSanitizedErrorText(rawText = '') {
    const body = String(rawText ?? '').trim();
    if (!body) return { parsedError: '', stripped: '', isJson: false };
    let parsedError = '';
    let isJson = false;
    if (body.startsWith('{')) {
        try {
            const parsed = JSON.parse(body);
            isJson = true;
            if (typeof parsed?.error === 'string' && parsed.error.trim()) {
                parsedError = parsed.error.trim();
            }
        } catch {
            // Fall through to plain text sanitization.
        }
    }
    const stripped = (parsedError || body)
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return { parsedError, stripped, isJson };
}

export function classifyPluginDisconnect(status, rawText = '') {
    const code = Number(status) || 0;
    const { parsedError, stripped, isJson } = extractSanitizedErrorText(rawText);
    const inspectText = parsedError || stripped;
    if (code === 404 && /plugins are turned off on the multiplayer site/i.test(inspectText)) {
        return { variant: 'nimo_multiplayer', inspectText, parsedError, stripped, isJson };
    }
    if (code === 404 && /nimoframework|could not start/i.test(inspectText)) {
        return { variant: 'nimo_branch', inspectText, parsedError, stripped, isJson };
    }
    return { variant: 'self_hosted', inspectText, parsedError, stripped, isJson };
}

export function normalizeImportedNoteFilename(rawName) {
    const base = String(rawName || 'note.md').trim() || 'note.md';
    const stripped = base.replace(/\.(?:markdown|txt|pdf|docx|epub)$/i, '.md');
    return stripped.toLowerCase().endsWith('.md') ? stripped : `${stripped}.md`;
}

export function suggestVaultCopyName(sourceVaultId, existingVaults = []) {
    const raw = String(sourceVaultId ?? '').trim().replace(/[^a-zA-Z0-9_-]+/g, '-') || 'vault';
    const existingLower = new Set(
        (Array.isArray(existingVaults) ? existingVaults : [])
            .map(v => String(v ?? '').trim().toLowerCase())
            .filter(Boolean),
    );
    existingLower.add(raw.toLowerCase());

    const makeCandidate = (suffix) => {
        const maxBaseLen = Math.max(1, 64 - suffix.length);
        const trimmedBase = raw.slice(0, maxBaseLen).replace(/[-_]+$/, '') || raw.slice(0, maxBaseLen) || 'v';
        return `${trimmedBase}${suffix}`;
    };

    const first = makeCandidate('-copy');
    if (SAFE_VAULT_ID_RE.test(first) && !existingLower.has(first.toLowerCase())) {
        return first;
    }
    for (let n = 2; n <= 999; n += 1) {
        const candidate = makeCandidate(`-copy-${n}`);
        if (SAFE_VAULT_ID_RE.test(candidate) && !existingLower.has(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return makeCandidate(`-${Date.now().toString(36).slice(-6)}`);
}

export function decodeBase64ToUint8Array(base64Str) {
    const clean = String(base64Str ?? '').replace(/\s+/g, '');
    if (!clean) return new Uint8Array(0);
    if (typeof globalThis.atob === 'function') {
        const binary = globalThis.atob(clean);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }
    if (typeof globalThis.Buffer === 'function') {
        return new Uint8Array(globalThis.Buffer.from(clean, 'base64'));
    }
    throw new Error('Base64 decoding is unavailable in this environment.');
}

export function formatInjectedPromptWithTemplate(rawLoreText, promptTemplate = '{{text}}', substituteFn = null) {
    const rawStr = String(rawLoreText ?? '');
    if (!rawStr.trim()) {
        return '';
    }
    const safeLore = escapeStMacros(rawStr);
    let tpl = typeof promptTemplate === 'string' ? promptTemplate : '';
    if (!tpl.trim()) {
        tpl = '{{text}}';
    } else if (!tpl.includes('{{text}}')) {
        tpl = `${tpl}\n{{text}}`;
    }
    const segments = tpl.split('{{text}}');
    const expanded = segments.map(segment => {
        if (!segment || typeof substituteFn !== 'function') {
            return segment;
        }
        try {
            return String(substituteFn(segment) ?? segment);
        } catch {
            return segment;
        }
    });
    return expanded.join(safeLore);
}

export const FNV1A_64_OFFSET = 0xcbf29ce484222325n;

export const FNV1A_64_PRIME = 0x100000001b3n;

export const FNV1A_64_MASK = 0xffffffffffffffffn;

export function fnv1a64Hex(input) {
    const str = String(input ?? '');
    let hash = FNV1A_64_OFFSET;
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        hash ^= BigInt(code & 0xff);
        hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
        if (code > 0xff) {
            hash ^= BigInt((code >>> 8) & 0xff);
            hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
        }
    }
    return hash.toString(16).padStart(16, '0');
}

export function computeMessageFingerprint(msg) {
    if (!msg || typeof msg !== 'object') {
        return fnv1a64Hex('0|||');
    }
    const isUser = msg.is_user ? '1' : '0';
    const name = String(msg.name ?? '');
    const sendDate = String(msg.send_date ?? '');
    const baseText = (Array.isArray(msg.swipes) && typeof msg.swipes[0] === 'string')
        ? msg.swipes[0]
        : String(msg.mes ?? '');
    return fnv1a64Hex(`${isUser}|${name}|${sendDate}|${baseText}`);
}

export function computeChatMessageHashes(chatArray = [], { maxLen = null } = {}) {
    const rawChat = Array.isArray(chatArray) ? chatArray : [];
    const effectiveLen = (maxLen !== null && maxLen !== undefined && Number.isFinite(Number(maxLen)))
        ? Math.max(0, Math.min(rawChat.length, Math.floor(Number(maxLen))))
        : rawChat.length;
    const messageHashes = [];
    for (let i = 0; i < effectiveLen; i += 1) {
        messageHashes.push(computeMessageFingerprint(rawChat[i]));
    }
    return messageHashes;
}

export function hasModifiedConsolidationPages(data) {
    if (!data || typeof data !== 'object') return false;
    if (Array.isArray(data.updatedFiles) && data.updatedFiles.length > 0) return true;
    if (Array.isArray(data.consolidatedPages) && data.consolidatedPages.length > 0) return true;
    if (Number(data.pagesModified ?? 0) > 0) return true;
    return false;
}

export function formatEpisodicPreflightHint(plan) {
    if (!plan || !plan.hasUnindexed || plan.unindexedCount <= 0) return '';
    const count = Math.max(0, Math.floor(Number(plan.unindexedCount) || 0));
    if (count <= 0) return '';
    const replyWord = count === 1 ? 'reply' : 'replies';
    const verbWord = count === 1 ? "isn't" : "aren't";
    if ((Number(plan.extractedTurnCount) || 0) === 0) {
        return `Tracking new replies from here \u00B7 ${count} earlier ${replyWord} ${verbWord} indexed`;
    }
    return `${count} earlier ${replyWord} ${verbWord} indexed yet`;
}

export function formatEpisodicBackfillConfirmMessage(plan) {
    if (!plan || !plan.hasUnindexed || plan.unindexedCount <= 0 || plan.batchCount <= 0) return '';
    const n = Math.max(1, Math.floor(Number(plan.unindexedCount) || 0));
    const b = Math.max(1, Math.floor(Number(plan.batchCount) || 0));
    const replyWord = n === 1 ? 'reply' : 'replies';
    const batchWord = b === 1 ? 'batch' : 'batches';
    const callWord = b === 1 ? 'AI call' : 'AI calls';
    return `Scan ${n} earlier ${replyWord} in ${b} ${batchWord} (~${b} ${callWord})? You can cancel anytime.`;
}

export function formatEpisodicBackfillProgress(chunkIndex, totalChunks, chunk) {
    const idx = Math.max(0, Math.floor(Number(chunkIndex) || 0));
    const total = Math.max(1, Math.floor(Number(totalChunks) || 1));
    const startTurn = Math.max(1, Math.floor(Number(chunk?.firstAssistantMesId ?? chunk?.targetMesId ?? 0)) + 1);
    const endTurn = Math.max(startTurn, Math.floor(Number(chunk?.targetMesId ?? 0)) + 1);
    const turnPart = startTurn === endTurn
        ? `turn ${startTurn}`
        : `turns ${startTurn}\u2013${endTurn}`;
    return `Backfilling batch ${idx + 1}/${total} (${turnPart})...`;
}

export function formatMemorySleepCompletion(data, { dryRun = false, auto = false } = {}) {
    const prunedCount = Number(data?.prunedContradictionCount ?? 0) || 0;
    const prefix = auto
        ? 'Auto Memory Sleep'
        : (dryRun ? 'Memory Sleep preview' : 'Memory Sleep');
    const warnings = Array.isArray(data?.warnings)
        ? data.warnings.map(w => String(w ?? '').trim()).filter(Boolean)
        : [];
    if (data?.llmAuditFailed) {
        const reason = warnings[0] ? ` (${warnings[0]})` : '';
        return {
            message: `${prefix} completed with fallback: ${prunedCount} deterministic contradiction(s) pruned, but the AI contradiction audit failed${reason}`,
            tone: 'warning',
        };
    }
    if (dryRun) {
        return {
            message: `${prefix}: ${prunedCount} contradiction(s) would be pruned in this chat's ledger.`,
            tone: 'success',
        };
    }
    return {
        message: `${prefix} complete: ${prunedCount} contradiction(s) pruned in this chat's ledger.`,
        tone: 'success',
    };
}

export function formatTelemetryReadout(telemetry) {
    const rawCos = Number(telemetry?.topCosine ?? 0);
    const rawBm25 = Number(telemetry?.topBm25 ?? 0);
    const rawGaz = Number(telemetry?.gazetteerHits ?? 0);
    const cos = (Number.isFinite(rawCos) ? rawCos : 0).toFixed(2);
    const bm25 = (Number.isFinite(rawBm25) ? rawBm25 : 0).toFixed(1);
    const gaz = Math.max(0, Math.floor(Number.isFinite(rawGaz) ? rawGaz : 0));
    const fallback = telemetry?.embedderFallbackReason
        ? ` | fallback: ${telemetry.embedderFallbackReason}`
        : '';
    return `cosine: ${cos}, bm25: ${bm25}, gazetteer: ${gaz}${fallback}`;
}

export function formatGatedPreviewValue(meta) {
    if (!meta?.hasRun) {
        return '(No lore retrieved on last turn)';
    }
    if (meta.telemetry) {
        return `(0 relevant hits \u2014 gated out cleanly | ${formatTelemetryReadout(meta.telemetry)})`;
    }
    return '(0 relevant hits \u2014 gated out cleanly)';
}

export function formatRetrievalSummary(meta) {
    if (!meta || !meta.hasRun) {
        return 'No query run yet';
    }
    const episodicCount = Number(meta.episodicHitCount ?? 0) || 0;
    if (meta.hitCount === 0 && episodicCount === 0 && !meta.text) {
        if (meta.telemetry) {
            return `0 hits \u00B7 gated (${formatTelemetryReadout(meta.telemetry)}, ${meta.latencyMs}ms)`;
        }
        return `0 hits \u00B7 gated (${meta.latencyMs}ms)`;
    }
    const episodicSuffix = episodicCount > 0 ? ` \u00B7 ${episodicCount} episodic` : '';
    const fallbackSuffix = meta.telemetry?.embedderFallbackReason
        ? ` \u00B7 fallback: ${meta.telemetry.embedderFallbackReason}`
        : '';
    return `~${meta.tokenEstimate} tok \u00B7 ${meta.hitCount} hit(s) \u00B7 ${meta.linkCount} link(s)${episodicSuffix} (${meta.latencyMs}ms)${fallbackSuffix}`;
}

export function formatDrawerPreviewSummary(meta) {
    if (!meta || !meta.hasRun) {
        return 'Last turn: waiting for chat...';
    }
    const episodicCount = Number(meta.episodicHitCount ?? 0) || 0;
    if (meta.hitCount > 0) {
        const noteWord = meta.hitCount === 1 ? 'note' : 'notes';
        const epPart = episodicCount > 0 ? ` + ${episodicCount} episodic` : '';
        return `Last turn: ${meta.hitCount} ${noteWord}${epPart} (~${meta.tokenEstimate} tok)`;
    }
    if (episodicCount > 0) {
        const factWord = episodicCount === 1 ? 'fact' : 'facts';
        return `Last turn: ${episodicCount} episodic ${factWord} (~${meta.tokenEstimate} tok)`;
    }
    if (meta.text) {
        return `Last turn: retrieved (~${meta.tokenEstimate} tok)`;
    }
    return 'Last turn: 0 hits (gated out)';
}

export function buildPreflightViewModel(plan) {
    if (!plan || !plan.hasUnindexed || !plan.hintText) {
        return { visible: false, hintText: '', tone: 'accent' };
    }
    return {
        visible: true,
        hintText: plan.hintText,
        tone: 'accent',
    };
}

export function parseCoarseBrowserFromUa(ua) {
    if (typeof ua !== 'string' || !ua.trim()) return 'unknown';
    let family = '';
    if (/\bEdg(?:A|iOS)?\//i.test(ua)) family = 'Edge';
    else if (/\b(?:OPR|Opera)\//i.test(ua)) family = 'Opera';
    else if (/\b(?:Firefox|FxiOS)\//i.test(ua)) family = 'Firefox';
    else if (/\b(?:Chrome|CriOS|Chromium)\//i.test(ua)) family = 'Chrome';
    else if (/\bSafari\//i.test(ua)) family = 'Safari';

    let osName = '';
    if (/\bAndroid\b/i.test(ua)) osName = 'Android';
    else if (/\b(?:iPhone|iPad|iPod|CPU (?:iPhone )?OS)\b/i.test(ua)) osName = 'iOS';
    else if (/\bWindows\b/i.test(ua)) osName = 'Windows';
    else if (/\b(?:Macintosh|Mac OS X|macOS)\b/i.test(ua)) osName = 'macOS';
    else if (/\bCrOS\b/i.test(ua)) osName = 'ChromeOS';
    else if (/\bLinux\b/i.test(ua)) osName = 'Linux';

    if (family && osName) return `${family} on ${osName}`;
    if (family) return family;
    if (osName) return `Unknown browser on ${osName}`;
    return 'unknown';
}

export function sanitizeDiagnosticShortToken(value, { fallback = 'unknown', maxLen = 64 } = {}) {
    if (typeof value !== 'string' && typeof value !== 'number') return fallback;
    const trimmed = String(value).replace(/[\r\n\t]+/g, ' ').trim();
    if (!trimmed) return fallback;
    if (
        /[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
        || /@/.test(trimmed)
        || /[\\?#]/.test(trimmed)
        || /(?:^|[\s"'=])(?:\/|[A-Za-z]:\\)/.test(trimmed)
        || /\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(trimmed)
    ) {
        return fallback;
    }
    return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function sanitizeDiagnosticEmbedderModel(rawModel, embedderMode = '') {
    if (String(embedderMode ?? '').trim().toLowerCase() === 'lexical') {
        return undefined;
    }
    const trimmed = String(rawModel ?? '').replace(/[\r\n\t]+/g, ' ').trim();
    if (!trimmed) return 'default';
    const slashCount = (trimmed.match(/\//g) || []).length;
    const hasUnbracketedIpv6 = /::/.test(trimmed)
        || /(?:^|[^A-Za-z0-9])(?:[0-9a-fA-F]{1,4}:){2,}[0-9a-fA-F]{0,4}(?:%[A-Za-z0-9._-]+)?(?:$|[^A-Za-z0-9])/.test(trimmed);
    const hasSecretToken = /(?:^|[^A-Za-z0-9])(?:(?:sk|pk|rk)[-_][A-Za-z0-9_-]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|hf_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{10,}|AKIA[0-9A-Z]{12,}|api[_-]?key[_-]?)/i.test(trimmed);
    if (
        /[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
        || /@/.test(trimmed)
        || /[\\?#\s]/.test(trimmed)
        || /^(?:\/|\.{1,2}\/|[A-Za-z]:[\\/])/.test(trimmed)
        || /\.\./.test(trimmed)
        || slashCount > 1
        || /\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(trimmed)
        || /\[[0-9a-fA-F:]+\]/.test(trimmed)
        || hasUnbracketedIpv6
        || /\blocalhost(?::\d+)?\b/i.test(trimmed)
        || /(?:^|[^A-Za-z0-9-])(?:[A-Za-z0-9-]+\.)+local(?::\d{1,5})?(?:$|[^A-Za-z0-9-])/i.test(trimmed)
        || /:\d{2,5}(?:\/|$)/.test(trimmed)
        || hasSecretToken
        || trimmed.length > 120
    ) {
        return '[redacted]';
    }
    return trimmed;
}

export function parseOptionalFiniteNumber(raw) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
        return null;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

export function isLocalDefaultEndpointUrl(rawUrl, defaultPort) {
    const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
    if (!trimmed) return false;
    try {
        const parsed = new URL(trimmed);
        if (parsed.username || parsed.password) return false;
        if (parsed.protocol !== 'http:') return false;
        const host = parsed.hostname.toLowerCase();
        if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return false;
        return parsed.port === String(defaultPort) && (parsed.pathname === '/v1' || parsed.pathname === '/v1/');
    } catch {
        return false;
    }
}

export function readSafeHostSettingValue(raw, { fallback = 'unknown', emptyValue = 'unknown' } = {}) {
    if (raw === null || raw === undefined) return fallback;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'boolean') return String(raw);
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return emptyValue;
        if (/^[a-zA-Z0-9 _.-]{1,48}$/.test(trimmed)) return trimmed;
        return fallback;
    }
    return fallback;
}

export function scrubDiagnosticReason(raw) {
    if (raw === null || raw === undefined) return null;
    const str = String(raw).replace(/[\r\n\t]+/g, ' ').trim();
    if (!str) return null;
    const scrubbed = str
        .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)}\]]+/gi, '[redacted-url]')
        .replace(/\b[A-Za-z0-9._%+-]+:[^\s@"'`]+@[^\s"'`<>)}\]]+/g, '[redacted-credential]')
        .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
        .replace(/\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '[redacted-secret]')
        .replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}\b/g, '[redacted-secret]')
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g, '[redacted-secret]')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[redacted-secret]')
        .replace(/\bhf_[A-Za-z0-9]{10,}\b/g, '[redacted-secret]')
        .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[redacted-secret]')
        .replace(/\bAKIA[0-9A-Z]{12,}\b/g, '[redacted-secret]')
        .replace(/\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*[^\s,;'"`]+/gi, '[redacted-secret]')
        .replace(/\[[0-9a-fA-F:]+(?:%[A-Za-z0-9._-]+)?\](?::\d{1,5})?/g, '[redacted-ip]')
        .replace(
            /(^|[\s("'=`])(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?|::[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)(?::(?:\d{1,3}\.){3}\d{1,3})?(?:%[A-Za-z0-9._-]+)?(?::\d{1,5})?(?=$|[\s"'`,;)\]}])/g,
            '$1[redacted-ip]',
        )
        .replace(
            /(^|[\s("'=`])(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}(?:%[A-Za-z0-9._-]+)?(?::\d{1,5})?(?=$|[\s"'`,;)\]}])/g,
            '$1[redacted-ip]',
        )
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[redacted-ip]')
        .replace(
            /(^|[\s("'=`@])(?:[A-Za-z0-9-]+\.)+local(?::\d{1,5})?(?:\/[^\s"'`<>)}\]]*)?(?=$|[\s"'`,;:)\]}])/gi,
            '$1[redacted-host]',
        )
        .replace(/(['"`])[A-Za-z]:[\\/][^'"`\r\n]+\1/g, '$1[redacted-path]$1')
        .replace(/(['"`])\/[^'"`\r\n]+\1/g, '$1[redacted-path]$1')
        .replace(
            /(^|[\s("'=`])[A-Za-z]:[\\/][^\s"'`<>()[\]{};,:\r\n]+(?: [^\s"'`<>()[\]{};,:\r\n]+)*/g,
            '$1[redacted-path]',
        )
        .replace(
            /(^|[\s("'=`])\/(?:Users|home|Volumes|mnt|media|srv|private|var|tmp|opt|etc|root)(?:\/[^\s"'`<>()[\]{};,:\r\n]+(?: [^\s"'`<>()[\]{};,:\r\n]+)*)?/gi,
            '$1[redacted-path]',
        )
        .replace(
            /(^|[\s("'=`])\/(?:[\w.@-]+(?: [\w.@-]+)*\/)+[\w.@-]+(?:\.[A-Za-z0-9]{1,8})?/g,
            '$1[redacted-path]',
        )
        .replace(/(^|[\s("'=`])\/(?:[\w.@-]+\/)*[\w.@-]+/g, '$1[redacted-path]')
        .trim();
    if (!scrubbed) return null;
    return scrubbed.length > 160 ? `${scrubbed.slice(0, 157)}...` : scrubbed;
}

const SAFE_MODEL_FILENAME_UI_RE = /^(?:embeddinggemma-2|gemma-embedding2|harrier-oss-v1-270m|harrier-270m|granite-embedding-97m-multilingual-r2|granite-embedding-97m|mock-spike)(?:-[A-Za-z0-9._-]+)?\.gguf$/i;

export function formatModelStatusMessage(modelStatus) {
    if (!modelStatus || modelStatus.active !== true) return '';
    const phase = String(modelStatus.phase ?? '').trim().toLowerCase();
    const rawName = String(modelStatus.filename ?? '').trim();
    const label = SAFE_MODEL_FILENAME_UI_RE.test(rawName) ? ` (${rawName})` : '';

    if (phase === 'downloading') {
        const rawDl = Number(modelStatus.downloadedBytes ?? 0);
        const dlBytes = Number.isFinite(rawDl) && rawDl > 0 ? Math.floor(rawDl) : 0;
        const rawTotal = modelStatus.totalBytes;
        const totalBytes = (
            rawTotal !== null
            && rawTotal !== undefined
            && Number.isFinite(Number(rawTotal))
            && Number(rawTotal) > 0
        )
            ? Math.floor(Number(rawTotal))
            : null;
        const mb = bytes => (bytes / (1024 * 1024)).toFixed(1);
        if (totalBytes !== null && dlBytes <= totalBytes) {
            if (dlBytes > 0) {
                const pct = Math.round((dlBytes / totalBytes) * 100);
                return `Downloading search model${label}: ${mb(dlBytes)} / ${mb(totalBytes)} MB (${pct}%) \u2014 one-time setup`;
            }
            return `Downloading search model${label} (~${mb(totalBytes)} MB) \u2014 one-time setup`;
        }
        if (dlBytes > 0) {
            return `Downloading search model${label}: ${mb(dlBytes)} MB \u2014 one-time setup`;
        }
        return `Downloading local search model${label} \u2014 one-time setup`;
    }
    if (phase === 'verifying') {
        return `Verifying search model checksum${label}...`;
    }
    if (phase === 'loading') {
        return `Loading local search model${label} into memory...`;
    }
    return '';
}

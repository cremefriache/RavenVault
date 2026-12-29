/**
 * SillyTavern `1.20.1` UI Extension: Markdown Vault Wiki-RAG & Opt-In Episodic Memory (`v2.0.0`).
 *
 * Served from `/scripts/extensions/third-party/ravenvault/index.js` and paired with
 * the `ravenvault` Server Plugin (`/api/plugins/ravenvault/*`).
 */
import * as stScriptNamespace from '../../../../script.js';
import {
    extension_prompt_roles,
    extension_prompt_types,
    getRequestHeaders,
    saveSettingsDebounced,
    setExtensionPrompt,
} from '../../../../script.js';
import {
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
} from '../../../extensions.js';
import { eventSource, event_types } from '../../../events.js';
import { removeReasoningFromString } from '../../../reasoning.js';
import { getFileText } from '../../../utils.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import {
    composeMarkdownNoteClient,
    createButton,
    createCompilerSection,
    createConfirmBar,
    createEmptyStateCard,
    createImportToolbar,
    createNoteRow,
    createOnboardingCard,
    createRetrievalPreview,
    createStatusLine,
    createVaultManagerWorkspace,
    createWalkthroughView,
    extractHeadingOutlineClient,
    fuzzyMatchText,
    getNotePinTooltip,
    inspectMarkdownNoteClient,
    setStatusLineState,
} from './molecules.js';

export const EXTENSION_NAME = 'ravenvault';
const LEGACY_EXTENSION_NAME = 'st_vault_rag';
export const EXTENSION_PROMPT_KEY = 'ravenvault';
const LEGACY_EXTENSION_PROMPT_KEY = 'st_vault_rag';
const CHAT_VAULT_META_KEY = 'ravenvault_vault';
const LEGACY_CHAT_VAULT_META_KEY = 'st_vault_rag_vault';
export const EXTENSION_VERSION = '2.0.0';
const PLUGIN_BASE = '/api/plugins/ravenvault';
const LEGACY_PLUGIN_STATUS_URL = '/api/plugins/st-vault-rag/status';
const LEGACY_PLUGIN_UPGRADE_NOTICE = 'Legacy companion plugin (st-vault-rag) detected — restart your SillyTavern server to update to ravenvault.';

const IN_CHAT_POSITION = extension_prompt_types?.IN_CHAT ?? 1;
const BEFORE_PROMPT_POSITION = extension_prompt_types?.BEFORE_PROMPT ?? 2;
const IN_PROMPT_POSITION = extension_prompt_types?.IN_PROMPT ?? 0;
const ALLOWED_POSITIONS = new Set([IN_PROMPT_POSITION, IN_CHAT_POSITION, BEFORE_PROMPT_POSITION]);
const SAFE_VAULT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_EMBEDDER_MODES = new Set(['transformers', 'lexical', 'openai']);
const ALLOWED_EMBEDDER_SECRET_KEYS = new Set(['', 'api_key_openai', 'api_key_openrouter', 'api_key_custom']);
const ALLOWED_SCOPES = new Set(['all', 'global', 'character', 'group', 'chat']);
const ALLOWED_SELECT_SCOPES = new Set(['global', 'character', 'group', 'chat']);
const ALLOWED_RETURN_MODES = new Set(['prompt', 'json', 'paths']);
const ALLOWED_COMPILER_SOURCES = new Set(['st_active', 'custom']);
const ALLOWED_MODAL_EDITOR_MODES = new Set(['read', 'edit', 'raw']);
const ALLOWED_CONSOLIDATION_MODES = new Set(['deterministic', 'llm']);
const AGENT_TOOL_NAMES = Object.freeze(['vault_search', 'vault_read_page', 'vault_neighbors']);
const ALLOWED_NEIGHBOR_DIRECTIONS = new Set(['both', 'outgoing', 'backlinks']);
const ALLOWED_MODAL_SORT_ORDERS = new Set([
    'smart',
    'title_asc',
    'title_desc',
    'path_asc',
    'updated_desc',
    'pinned_first',
    'tokens_desc',
    'tokens_asc',
]);
const NEW_NOTE_TEMPLATE = '---\ntitle: ""\ntype: lore\nvisibility: public\n---\n\n';

const CANONICAL_NOTE_CATEGORIES = Object.freeze([
    ['character', 'Characters'],
    ['location', 'Locations'],
    ['faction', 'Factions'],
    ['item', 'Items'],
    ['event', 'Events'],
    ['lore', 'Lore'],
    ['note', 'General Notes'],
]);

const ENTITY_TYPE_TO_CATEGORY = Object.freeze({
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

function naturalCompare(a, b) {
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

const DEFAULT_SETTINGS = Object.freeze({
    enabled: false,
    vaultId: 'default',
    globalVaultId: 'default',
    characterVaults: {},
    groupVaults: {},
    externalPath: '',
    embedderMode: 'transformers',
    embedderModel: '',
    embedderApiUrl: 'http://127.0.0.1:11434/v1',
    embedderSecretKey: '',
    characterMode: 'character',
    tokenBudget: 800,
    queryMessages: 2,
    maxPrimarySections: 5,
    expandHops: true,
    position: IN_CHAT_POSITION,
    depth: 2,
    role: extension_prompt_roles?.USER ?? 1,
    scanWorldInfo: false,
    enableAgentTools: false,
    enableEpisodicMemory: false,
    enableWorldDirector: false,
    episodicWindowSize: 6,
    episodicExtractInterval: 1,
    episodicBudgetPct: 35,
    episodicConsolidationMode: 'deterministic',
    episodicAutoConsolidateTurns: 0,
    promptTemplate: '{{text}}',
    compilerSource: 'st_active',
    compilerApiUrl: 'http://127.0.0.1:5001/v1',
    modalSortOrder: 'smart',
    modalEditorMode: 'read',
});

let cachedVaultList = [];
let cachedVaultCounts = {};
let cachedTotalNotes = null;
let hasFetchedVaultList = false;
let hasSyncedInitialOverrides = false;
let prevActiveOverridesCount = 0;
let initialized = false;
let serverPluginAvailable = true;
let statusRefreshSeq = 0;
let hasCompletedStatusCheck = false;
let serverPluginVersion = null;
let serverPluginOutdated = false;
let serverPluginOutdatedMessage = '';
let serverPluginCapabilities = {
    agentTools: false,
    episodicLedger: false,
    runtime: 'node',
    localTransformers: true,
    externalVaultPaths: true,
    fsWatch: true,
};
let detectedNimoClient = false;
let nimoWalkthroughVariant = 'self_hosted';
let hydratedWalkthroughVariant = 'self_hosted';
let savedTransformersOptionNode = null;
let serverPluginLastError = '';

function isNimoBrowserHost() {
    return Boolean(
        detectedNimoClient
        || serverPluginCapabilities.runtime === 'nimo'
        || globalThis.window?.NimoTavern?.framework,
    );
}

function canUseLocalTransformers() {
    if (hasCompletedStatusCheck && serverPluginAvailable) {
        return serverPluginCapabilities.localTransformers !== false;
    }
    return !isNimoBrowserHost();
}

function canUseExternalVaultPaths() {
    if (hasCompletedStatusCheck && serverPluginAvailable) {
        return serverPluginCapabilities.externalVaultPaths !== false;
    }
    return !isNimoBrowserHost();
}

function canUseEpisodicMemory() {
    if (hasCompletedStatusCheck && serverPluginAvailable) {
        return Boolean(serverPluginCapabilities.episodicLedger);
    }
    if (isNimoBrowserHost()) {
        return false;
    }
    return true;
}

export function getEffectiveExternalPath(settings = getSettings()) {
    if (!canUseExternalVaultPaths()) {
        return '';
    }
    return String(settings?.externalPath ?? '').trim();
}

export function getEffectiveEmbedderMode(settings = getSettings()) {
    const rawMode = String(settings?.embedderMode ?? '').trim().toLowerCase();
    const normalized = ALLOWED_EMBEDDER_MODES.has(rawMode)
        ? rawMode
        : DEFAULT_SETTINGS.embedderMode;
    if (normalized === 'transformers' && !canUseLocalTransformers()) {
        return 'lexical';
    }
    return normalized;
}
let compilerTestedUrl = '';
let compilerTestedModelCount = null;
let observedOnlineStatus = null;
let lastSeenCtxOnlineStatus = undefined;
let isCompilerRunning = false;
let isCompilerTesting = false;
let activeCompilerAbortController = null;
let agentToolsRegistered = false;
let extensionDisabled = false;
let slashCommandsRegistered = false;
let registeredEventListeners = [];
let activeGenerationSeq = 0;
const pendingDeferredExtractTimers = new Set();
const pendingGenerationEndExpiryTimers = new Set();
let activeGenerationMeta = {
    inFlight: false,
    ended: false,
    ignoredQuietDepth: 0,
    prevStreamProc: null,
    type: '',
    dryRun: false,
    stopped: false,
    suppressed: false,
    receivedMesId: null,
    startChatLen: 0,
    lastIdxAtStart: -1,
    startTailMes: '',
    startTailCleaned: '',
    seq: 0,
};
const episodicExtractControllers = new Map();
let episodicSyncQueue = Promise.resolve();
let episodicSyncEpoch = 0;
let activeEpisodicSyncController = null;
let activeConsolidateAbortController = null;
let isConsolidationRunning = false;
let activeConsolidationBusyMessage = '';
let activeBackfillAbortController = null;
let isEpisodicBackfillRunning = false;
let activeBackfillBusyMessage = '';
let activeBackfillChatKey = '';
let activeBackfillDriftReason = '';
let cachedEpisodicInspectStats = null;
let cachedEpisodicBackfillPlan = null;
let drawerBackfillConfirmRefs = null;
let drawerBackfillConfirmSeq = 0;
let backfillPromptSeq = 0;
let pendingDrawerBackfillConfirm = null;
let activeModalEpisodicRefresh = null;
let activeModalEpisodicBusySync = null;
let activeModalEpisodicSectionSync = null;
let activeModalEpisodicPreflightSync = null;
let activeModalConsolidationSync = null;
let episodicStatusRequestSeq = 0;
const episodicTurnCountsByChat = new Map();
const episodicPendingBatchByChat = new Map();
const pendingPostDeleteBatchChats = new Set();
const BACKFILL_MAX_MULTI_TURN_WINDOW_CAP = 26;
const BACKFILL_DEFAULT_CHUNK_TURNS = 4;
const BACKFILL_MAX_CHUNK_MESSAGES = 10;
const NOTE_LIST_RENDER_CAP = 200;
const LARGE_VAULT_FILTER_DEBOUNCE_THRESHOLD = 120;

function bindEventListener(eventName, handler) {
    if (typeof eventSource?.on !== 'function' || !eventName || typeof handler !== 'function') {
        return;
    }
    eventSource.on(eventName, handler);
    registeredEventListeners.push([eventName, handler]);
}

function detachRegisteredEventListeners() {
    for (const [eventName, handler] of registeredEventListeners) {
        try {
            if (typeof eventSource?.removeListener === 'function') {
                eventSource.removeListener(eventName, handler);
            } else if (typeof eventSource?.off === 'function') {
                eventSource.off(eventName, handler);
            }
        } catch {
            // Ignore detach errors on minimal mock emitters.
        }
    }
    registeredEventListeners = [];
}

function clearAllPendingDeferredExtractTimers() {
    for (const entry of pendingDeferredExtractTimers) {
        entry.cancelled = true;
        clearTimeout(entry.timerId);
    }
    pendingDeferredExtractTimers.clear();
}

function clearDeferredExtractTimersForGen(gen) {
    if (!gen) return;
    for (const entry of [...pendingDeferredExtractTimers]) {
        if (entry.gen === gen) {
            entry.cancelled = true;
            clearTimeout(entry.timerId);
            pendingDeferredExtractTimers.delete(entry);
        }
    }
}

function clearAllGenerationEndExpiryTimers() {
    for (const entry of pendingGenerationEndExpiryTimers) {
        clearTimeout(entry.timerId);
    }
    pendingGenerationEndExpiryTimers.clear();
}

function clearGenerationEndExpiryTimersForGen(gen) {
    if (!gen) return;
    for (const entry of [...pendingGenerationEndExpiryTimers]) {
        if (entry.gen === gen) {
            clearTimeout(entry.timerId);
            pendingGenerationEndExpiryTimers.delete(entry);
        }
    }
}

function resetActiveGenerationMeta() {
    clearAllPendingDeferredExtractTimers();
    clearAllGenerationEndExpiryTimers();
    activeGenerationSeq += 1;
    activeGenerationMeta = {
        inFlight: false,
        ended: false,
        ignoredQuietDepth: 0,
        prevStreamProc: stScriptNamespace?.streamingProcessor ?? null,
        type: '',
        dryRun: false,
        stopped: false,
        suppressed: false,
        receivedMesId: null,
        startChatLen: 0,
        lastIdxAtStart: -1,
        startTailMes: '',
        startTailCleaned: '',
        seq: activeGenerationSeq,
    };
}

function hasActiveStreamingErrorOrAbort(gen) {
    const liveProc = stScriptNamespace?.streamingProcessor;
    if (!liveProc || typeof liveProc !== 'object') {
        return false;
    }
    if (gen && liveProc === gen.prevStreamProc) {
        return false;
    }
    return Boolean(
        liveProc.isStopped === true
        || liveProc.isFinished === false
        || liveProc.abortController?.signal?.aborted,
    );
}

function isActiveStreamStillRunning(gen) {
    const liveProc = stScriptNamespace?.streamingProcessor;
    if (!liveProc || typeof liveProc !== 'object') {
        return false;
    }
    if (gen && liveProc === gen.prevStreamProc) {
        return false;
    }
    return Boolean(
        liveProc.isStopped !== true
        && liveProc.isFinished === false
        && !liveProc.abortController?.signal?.aborted,
    );
}

function isActiveStreamFinalizing(gen) {
    const liveProc = stScriptNamespace?.streamingProcessor;
    if (!liveProc || typeof liveProc !== 'object') {
        return false;
    }
    if (gen && liveProc === gen.prevStreamProc) {
        return false;
    }
    return Boolean(
        liveProc.isFinished === true
        && liveProc.isStopped !== true
        && !liveProc.abortController?.signal?.aborted,
    );
}

function hasMessageErrorFlag(msg) {
    if (!msg || typeof msg !== 'object') return false;
    return Boolean(
        msg.is_error
        || msg.extra?.is_error
        || msg.extra?.error
        || msg.extra?.aborted,
    );
}

function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function createAbortError(message = 'Compilation cancelled.') {
    const abortErr = new Error(message);
    abortErr.name = 'AbortError';
    return abortErr;
}

function throwIfAborted(signal, message = 'Compilation cancelled.') {
    if (signal?.aborted) {
        throw createAbortError(message);
    }
}

function raceWithAbortSignal(promise, signal, message = 'Episodic extraction cancelled.') {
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

function createLinkedAbortController(...signals) {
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

function startCompilerAbortSignal() {
    if (activeCompilerAbortController) {
        try {
            activeCompilerAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    activeCompilerAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return activeCompilerAbortController?.signal ?? undefined;
}

function clearCompilerAbortSignal(signal) {
    if (activeCompilerAbortController && (!signal || activeCompilerAbortController.signal === signal)) {
        activeCompilerAbortController = null;
    }
}

export function cancelActiveCompilation() {
    if (!activeCompilerAbortController) return false;
    try {
        activeCompilerAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    activeCompilerAbortController = null;
    return true;
}

function reconcilePendingBatchWithChat(
    chatKey,
    rawChat,
    serverLastExtractedMesId = undefined,
    { allowRecoveryFromLastExtracted = false, markQueuedByBatcher = undefined } = {},
) {
    const cleanKey = String(chatKey ?? '').trim();
    if (!cleanKey) return null;
    if (episodicPendingBatchByChat.size > 100 && !episodicPendingBatchByChat.has(cleanKey)) {
        const oldestKey = episodicPendingBatchByChat.keys().next().value;
        if (oldestKey !== undefined) episodicPendingBatchByChat.delete(oldestKey);
    }
    const existing = episodicPendingBatchByChat.get(cleanKey);
    const messages = Array.isArray(rawChat) ? rawChat : [];
    const maxChatIdx = messages.length - 1;

    let effectiveLast = existing?.lastExtractedMesId ?? null;
    if (serverLastExtractedMesId !== undefined) {
        effectiveLast = (
            serverLastExtractedMesId !== null
            && Number.isFinite(Number(serverLastExtractedMesId))
            && Number(serverLastExtractedMesId) >= 0
        )
            ? Math.floor(Number(serverLastExtractedMesId))
            : null;
    }
    if (effectiveLast !== null && effectiveLast > maxChatIdx) {
        effectiveLast = maxChatIdx >= 0 ? maxChatIdx : null;
    }

    const wasQueuedByBatcher = Boolean(existing?.queuedByBatcher);
    const canScanUnextractedTail = allowRecoveryFromLastExtracted || wasQueuedByBatcher;

    if (!canScanUnextractedTail || (effectiveLast === null && !existing?.firstPendingMesId)) {
        if (serverLastExtractedMesId !== undefined || existing) {
            const idleState = {
                firstPendingMesId: null,
                count: 0,
                lastExtractedMesId: effectiveLast,
                queuedByBatcher: false,
            };
            episodicPendingBatchByChat.set(cleanKey, idleState);
            return idleState;
        }
        return null;
    }

    const unextractedAssistantIdxs = [];
    const scanStart = Math.max(
        1,
        effectiveLast !== null
            ? (effectiveLast + 1)
            : (existing?.firstPendingMesId ?? 1),
    );
    for (let idx = scanStart; idx <= maxChatIdx; idx += 1) {
        const m = messages[idx];
        if (m && !m.is_user && !m.is_system && !m.extra?.is_quiet && !hasMessageErrorFlag(m)) {
            unextractedAssistantIdxs.push(idx);
        }
    }

    const boundedUnextracted = unextractedAssistantIdxs.length > 16
        ? unextractedAssistantIdxs.slice(-8)
        : unextractedAssistantIdxs;

    let firstPendingMesId = null;
    if (boundedUnextracted.length > 0) {
        const firstAsst = boundedUnextracted[0];
        const prevIdx = firstAsst - 1;
        firstPendingMesId = (
            prevIdx > (effectiveLast ?? 0)
            && prevIdx >= 1
            && messages[prevIdx]
            && Boolean(messages[prevIdx].is_user)
            && !messages[prevIdx].is_system
        )
            ? prevIdx
            : firstAsst;
    }

    const recoveredPendingFromServer = allowRecoveryFromLastExtracted && effectiveLast !== null;
    const nextQueuedFlag = boundedUnextracted.length === 0
        ? false
        : (markQueuedByBatcher !== undefined
            ? Boolean(markQueuedByBatcher)
            : (wasQueuedByBatcher || recoveredPendingFromServer));

    const nextState = {
        firstPendingMesId,
        count: boundedUnextracted.length,
        lastExtractedMesId: effectiveLast,
        queuedByBatcher: nextQueuedFlag,
    };
    episodicPendingBatchByChat.set(cleanKey, nextState);
    return nextState;
}

export function isEpisodicExtractionInFlight() {
    return episodicExtractControllers.size > 0 || pendingDeferredExtractTimers.size > 0;
}

async function awaitInFlightEpisodicExtractionsForChat(chatKey = '', waitSignal = undefined) {
    const normalizedChat = String(chatKey ?? '').trim();
    while (true) {
        const timerPromises = [];
        let hasUnstartedTimer = false;
        for (const entry of pendingDeferredExtractTimers) {
            const entryChat = String(entry?.chatKey ?? '').trim();
            if (!normalizedChat || !entryChat || entryChat === normalizedChat) {
                if (entry?.promise) {
                    timerPromises.push(entry.promise.catch(() => null));
                } else {
                    hasUnstartedTimer = true;
                }
            }
        }
        if (hasUnstartedTimer) {
            await raceWithAbortSignal(
                new Promise(resolve => setTimeout(resolve, 15)),
                waitSignal,
                'Memory Sleep cancelled.',
            );
            continue;
        }
        const ctrlPromises = [];
        for (const entry of episodicExtractControllers.values()) {
            const entryChat = String(entry?.chatKey ?? '').trim();
            if ((!normalizedChat || entryChat === normalizedChat) && entry?.promise) {
                ctrlPromises.push(entry.promise.catch(() => null));
            }
        }
        const allPromises = [...timerPromises, ...ctrlPromises];
        if (allPromises.length === 0) break;
        await raceWithAbortSignal(
            Promise.all(allPromises),
            waitSignal,
            'Memory Sleep cancelled.',
        );
    }
}

function abortEpisodicExtractionsFor({ chatKey = '', mesId = null, fromMesId = null, toMesId = null } = {}) {
    const normalizedChat = String(chatKey ?? '').trim();
    const parseMesIndex = (val) => (
        val !== null
        && val !== undefined
        && val !== ''
        && typeof val !== 'boolean'
        && Number.isFinite(Number(val))
            ? Math.floor(Number(val))
            : null
    );
    const exactMes = parseMesIndex(mesId);
    const minMes = parseMesIndex(fromMesId);
    const maxMes = parseMesIndex(toMesId);
    const rangeOverlaps = (entryStart, entryEnd) => {
        if (exactMes !== null) {
            if (entryStart === null && entryEnd === null) return true;
            const s = entryStart ?? entryEnd;
            const e = entryEnd ?? entryStart;
            return exactMes >= s && exactMes <= e;
        }
        if (minMes !== null && maxMes !== null) {
            if (entryStart === null && entryEnd === null) return true;
            const s = entryStart ?? entryEnd;
            const e = entryEnd ?? entryStart;
            return s <= maxMes && e >= minMes;
        }
        if (minMes !== null) {
            const e = entryEnd ?? entryStart;
            return e === null || e >= minMes;
        }
        return true;
    };
    for (const entry of [...pendingDeferredExtractTimers]) {
        const entryChat = String(entry.chatKey ?? '').trim();
        const entryStart = parseMesIndex(entry.startMesId ?? entry.mesId);
        const entryEnd = parseMesIndex(entry.endMesId ?? entry.mesId);
        const matchesChat = !normalizedChat || !entryChat || entryChat === normalizedChat;
        if (matchesChat && rangeOverlaps(entryStart, entryEnd)) {
            entry.cancelled = true;
            clearTimeout(entry.timerId);
            pendingDeferredExtractTimers.delete(entry);
        }
    }
    for (const [key, entry] of episodicExtractControllers.entries()) {
        const sepIdx = key.lastIndexOf('::');
        const entryChat = entry?.chatKey !== undefined
            ? String(entry.chatKey ?? '').trim()
            : (sepIdx >= 0 ? key.slice(0, sepIdx) : key);
        const fallbackMes = sepIdx >= 0 ? parseMesIndex(key.slice(sepIdx + 2)) : null;
        const entryStart = parseMesIndex(entry?.startMesId ?? fallbackMes);
        const entryEnd = parseMesIndex(entry?.endMesId ?? fallbackMes);
        const ctrl = entry?.ctrl ?? entry;
        const matchesChat = !normalizedChat || entryChat === normalizedChat;
        if (matchesChat && rangeOverlaps(entryStart, entryEnd)) {
            try {
                ctrl?.abort?.();
            } catch {
                // Ignore abort exceptions.
            }
            episodicExtractControllers.delete(key);
        }
    }
}

function abortAllEpisodicExtractions() {
    clearAllPendingDeferredExtractTimers();
    for (const entry of episodicExtractControllers.values()) {
        const ctrl = entry?.ctrl ?? entry;
        try {
            ctrl?.abort?.();
        } catch {
            // Ignore abort exceptions.
        }
    }
    episodicExtractControllers.clear();
}

function startConsolidateAbortSignal() {
    if (activeConsolidateAbortController) {
        try {
            activeConsolidateAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    activeConsolidateAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return activeConsolidateAbortController?.signal ?? undefined;
}

function clearConsolidateAbortSignal(signal) {
    if (activeConsolidateAbortController && (!signal || activeConsolidateAbortController.signal === signal)) {
        activeConsolidateAbortController = null;
    }
}

export function cancelActiveConsolidation() {
    if (!activeConsolidateAbortController) return false;
    try {
        activeConsolidateAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    activeConsolidateAbortController = null;
    return true;
}

function startBackfillAbortSignal() {
    if (activeBackfillAbortController) {
        try {
            activeBackfillAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    activeBackfillAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return activeBackfillAbortController?.signal ?? undefined;
}

function clearBackfillAbortSignal(signal) {
    if (activeBackfillAbortController && (!signal || activeBackfillAbortController.signal === signal)) {
        activeBackfillAbortController = null;
    }
}

export function isEpisodicBackfillInFlight() {
    return Boolean(isEpisodicBackfillRunning);
}

export function cancelActiveEpisodicBackfill() {
    if (!activeBackfillAbortController) return false;
    try {
        activeBackfillAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    activeBackfillAbortController = null;
    return true;
}

function abortActiveBackfillForDrift(reason = '') {
    if (!isEpisodicBackfillRunning) return false;
    if (reason && !activeBackfillDriftReason) {
        activeBackfillDriftReason = String(reason);
    }
    return cancelActiveEpisodicBackfill();
}

function abortEpisodicSyncWork() {
    episodicSyncEpoch += 1;
    if (activeEpisodicSyncController) {
        try {
            activeEpisodicSyncController.abort();
        } catch {
            // Ignore abort exceptions.
        }
        activeEpisodicSyncController = null;
    }
}

function abortAllEpisodicWork() {
    backfillPromptSeq += 1;
    clearAllPendingDeferredExtractTimers();
    abortAllEpisodicExtractions();
    abortEpisodicSyncWork();
    cancelActiveConsolidation();
    cancelActiveEpisodicBackfill();
    closeDrawerBackfillConfirm({ restoreFocus: false });
}
let lastQueryMeta = {
    text: '',
    latencyMs: 0,
    tokenEstimate: 0,
    hitCount: 0,
    episodicHitCount: 0,
    linkCount: 0,
    hasRun: false,
    telemetry: null,
};
let activeModalRefreshBanner = null;
let activeModalCompilerRefs = null;
let cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
let pinnedSummaryRequestSeq = 0;

function getStContext() {
    return typeof globalThis.SillyTavern?.getContext === 'function'
        ? globalThis.SillyTavern.getContext()
        : getContext();
}

export function getLiveMaxContext(context = getStContext()) {
    const raw = Number(context?.maxContext);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.floor(raw);
}

export function evaluatePinnedContextNotice({
    pinnedNoteCount = 0,
    pinnedTokenEstimate = 0,
    maxContext = 0,
} = {}) {
    const count = Math.max(0, Math.round(Number(pinnedNoteCount) || 0));
    if (count <= 0) {
        return { hidden: true, tone: 'neutral', text: '' };
    }
    const tokens = Math.max(0, Math.round(Number(pinnedTokenEstimate) || 0));
    const limit = Math.max(0, Math.floor(Number(maxContext) || 0));
    const noteWord = count === 1 ? 'note' : 'notes';

    if (limit <= 0) {
        return {
            hidden: false,
            tone: 'accent',
            text: `Always active: ${count} ${noteWord} (~${tokens} tok)`,
        };
    }

    const ratio = tokens / limit;
    const pct = Math.round(ratio * 100);

    if (ratio < 0.25) {
        return {
            hidden: false,
            tone: 'accent',
            text: `Always active: ${count} ${noteWord} (~${tokens} tok \u00B7 ${pct}% of ${limit} context)`,
        };
    }
    if (ratio < 0.80) {
        return {
            hidden: false,
            tone: 'warn',
            text: `Always-active notes use ~${tokens} tokens (${pct}% of your ${limit} context limit), leaving less room for chat history.`,
        };
    }
    return {
        hidden: false,
        tone: 'danger',
        text: `Always-active notes (~${tokens} tokens) exceed or nearly fill your SillyTavern context limit (${limit} tokens). Unpin large compendium files or move core rules into a smaller note.`,
    };
}

export function syncPinnedContextNoticeEl(
    el,
    summary = cachedDrawerPinnedSummary,
    context = getStContext(),
) {
    if (!el) return null;
    const maxContext = getLiveMaxContext(context);
    const notice = evaluatePinnedContextNotice({
        pinnedNoteCount: summary?.pinnedNoteCount ?? 0,
        pinnedTokenEstimate: summary?.pinnedTokenEstimate ?? 0,
        maxContext,
    });
    if (notice.hidden) {
        setStatusElementState(el, '', 'neutral');
        setElementHidden(el, true, '');
        return notice;
    }
    setStatusElementState(el, notice.text, notice.tone);
    setElementHidden(el, false, '');
    return notice;
}

export async function refreshDrawerPinnedSummary(context = getStContext()) {
    const reqSeq = ++pinnedSummaryRequestSeq;
    const noticeEl = getById('ravenvault_pinned_context_notice');
    const tiers = resolveActiveTiers(context);
    if (!serverPluginAvailable || computeIsNullLibrary() || tiers.length === 0) {
        cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
        syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, context);
        return cachedDrawerPinnedSummary;
    }

    const settings = getSettings();
    try {
        const resp = await fetch(`${PLUGIN_BASE}/vaults/pinned-summary`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                vaultId: tiers[0].vaultId,
                tiers,
                externalPath: getEffectiveExternalPath(settings),
                ...getEmbedderPayload(settings),
            }),
        });
        if (reqSeq !== pinnedSummaryRequestSeq) {
            return cachedDrawerPinnedSummary;
        }
        if (!resp?.ok) {
            cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, getStContext() || context);
            return cachedDrawerPinnedSummary;
        }
        const data = await resp.json();
        if (reqSeq !== pinnedSummaryRequestSeq) {
            return cachedDrawerPinnedSummary;
        }
        cachedDrawerPinnedSummary = {
            pinnedNoteCount: Math.max(0, Number(data?.pinnedNoteCount ?? 0) || 0),
            pinnedTokenEstimate: Math.max(0, Number(data?.pinnedTokenEstimate ?? 0) || 0),
        };
        syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, getStContext() || context);
        return cachedDrawerPinnedSummary;
    } catch {
        if (reqSeq === pinnedSummaryRequestSeq) {
            cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, getStContext() || context);
        }
        return cachedDrawerPinnedSummary;
    }
}

function normalizeCompilerUrlKey(url) {
    return String(url ?? '').trim().replace(/\/+$/, '');
}

function clampInt(value, min, max, fallback) {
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

function notifyToast(level, message, title = 'RavenVault') {
    const fn = globalThis.toastr?.[level];
    if (typeof fn === 'function') {
        fn.call(globalThis.toastr, message, title);
    }
}

function setStatusElementState(el, message, state = 'neutral') {
    if (!el) return;
    setStatusLineState(el, message, { state });
}

function setDrawerStatusStrip(message = '', state = 'neutral', { busy = false } = {}) {
    const statusEl = getById('ravenvault_status_line');
    if (!statusEl) return;
    setStatusLineState(statusEl, message, {
        state,
        busy,
        hideWhenEmpty: true,
    });
}

function getById(id) {
    return typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById(id)
        : null;
}

function hasFullDom() {
    return typeof document !== 'undefined'
        && typeof document.createElement === 'function'
        && typeof document.createElement('div')?.appendChild === 'function';
}

function clearElementChildren(el) {
    if (!el) return;
    if (typeof el.replaceChildren === 'function') {
        el.replaceChildren();
    } else {
        el.innerHTML = '';
    }
    if (Array.isArray(el.children)) {
        el.children.length = 0;
    }
}

function setElementHidden(el, shouldHide) {
    if (!el) return;
    const hide = Boolean(shouldHide);
    if ('hidden' in el) {
        el.hidden = hide;
    } else if (hide) {
        el.setAttribute?.('hidden', '');
    } else {
        el.removeAttribute?.('hidden');
    }
    if (!hide && el.style?.display) {
        el.style.display = '';
    }
}

function getSettings() {
    if (
        !extension_settings[EXTENSION_NAME]
        || typeof extension_settings[EXTENSION_NAME] !== 'object'
        || Array.isArray(extension_settings[EXTENSION_NAME])
    ) {
        const legacy = extension_settings[LEGACY_EXTENSION_NAME];
        if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
            extension_settings[EXTENSION_NAME] = {
                ...legacy,
                characterVaults: (
                    legacy.characterVaults
                    && typeof legacy.characterVaults === 'object'
                    && !Array.isArray(legacy.characterVaults)
                ) ? { ...legacy.characterVaults } : {},
                groupVaults: (
                    legacy.groupVaults
                    && typeof legacy.groupVaults === 'object'
                    && !Array.isArray(legacy.groupVaults)
                ) ? { ...legacy.groupVaults } : {},
            };
            if (typeof saveSettingsDebounced === 'function') {
                saveSettingsDebounced();
            }
        } else {
            extension_settings[EXTENSION_NAME] = {
                ...DEFAULT_SETTINGS,
                characterVaults: {},
                groupVaults: {},
            };
        }
    }
    const settings = extension_settings[EXTENSION_NAME];
    const hadGlobalVaultId = settings.globalVaultId !== undefined;
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[k] === undefined) {
            if (k === 'characterVaults' || k === 'groupVaults') {
                settings[k] = {};
            } else {
                settings[k] = v;
            }
        }
    }
    if (!hadGlobalVaultId) {
        settings.globalVaultId = settings.vaultId || 'default';
    } else if (
        settings.globalVaultId !== 'none'
        && settings.vaultId
        && settings.vaultId !== 'none'
        && settings.vaultId !== settings.globalVaultId
    ) {
        settings.globalVaultId = settings.vaultId;
    }
    if (!settings.characterVaults || typeof settings.characterVaults !== 'object' || Array.isArray(settings.characterVaults)) {
        settings.characterVaults = {};
    }
    if (!settings.groupVaults || typeof settings.groupVaults !== 'object' || Array.isArray(settings.groupVaults)) {
        settings.groupVaults = {};
    }
    settings.tokenBudget = clampInt(settings.tokenBudget, 80, 2500, DEFAULT_SETTINGS.tokenBudget);
    settings.queryMessages = clampInt(settings.queryMessages, 1, 10, DEFAULT_SETTINGS.queryMessages);
    settings.depth = clampInt(settings.depth, 0, 20, DEFAULT_SETTINGS.depth);
    const parsedPos = Number(settings.position);
    settings.position = ALLOWED_POSITIONS.has(parsedPos) ? parsedPos : IN_CHAT_POSITION;
    settings.scanWorldInfo = Boolean(settings.scanWorldInfo);
    settings.enableAgentTools = Boolean(settings.enableAgentTools);
    settings.enableEpisodicMemory = Boolean(settings.enableEpisodicMemory);
    settings.enableWorldDirector = Boolean(settings.enableWorldDirector);
    settings.episodicWindowSize = clampInt(
        settings.episodicWindowSize,
        2,
        12,
        DEFAULT_SETTINGS.episodicWindowSize,
    );
    settings.episodicExtractInterval = clampInt(
        settings.episodicExtractInterval,
        1,
        8,
        DEFAULT_SETTINGS.episodicExtractInterval,
    );
    settings.episodicBudgetPct = clampInt(
        settings.episodicBudgetPct,
        15,
        50,
        DEFAULT_SETTINGS.episodicBudgetPct,
    );
    const rawConsMode = String(settings.episodicConsolidationMode ?? '').trim().toLowerCase();
    settings.episodicConsolidationMode = ALLOWED_CONSOLIDATION_MODES.has(rawConsMode)
        ? rawConsMode
        : DEFAULT_SETTINGS.episodicConsolidationMode;
    settings.episodicAutoConsolidateTurns = clampInt(
        settings.episodicAutoConsolidateTurns,
        0,
        200,
        DEFAULT_SETTINGS.episodicAutoConsolidateTurns,
    );
    if (typeof settings.promptTemplate !== 'string') {
        settings.promptTemplate = DEFAULT_SETTINGS.promptTemplate;
    } else if (settings.promptTemplate === LEGACY_V20_SCENE_GROUNDING_PROMPT_TEMPLATE) {
        settings.promptTemplate = SCENE_GROUNDING_PROMPT_TEMPLATE;
    }
    const rawEmbedderMode = String(settings.embedderMode ?? '').trim().toLowerCase();
    settings.embedderMode = ALLOWED_EMBEDDER_MODES.has(rawEmbedderMode)
        ? rawEmbedderMode
        : DEFAULT_SETTINGS.embedderMode;
    settings.embedderModel = typeof settings.embedderModel === 'string'
        ? settings.embedderModel.trim()
        : '';
    settings.embedderApiUrl = typeof settings.embedderApiUrl === 'string'
        ? settings.embedderApiUrl.trim()
        : DEFAULT_SETTINGS.embedderApiUrl;
    const rawSecretKey = typeof settings.embedderSecretKey === 'string'
        ? settings.embedderSecretKey.trim()
        : '';
    settings.embedderSecretKey = ALLOWED_EMBEDDER_SECRET_KEYS.has(rawSecretKey)
        ? rawSecretKey
        : '';
    const rawCompilerSource = String(settings.compilerSource ?? '').trim().toLowerCase();
    settings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawCompilerSource)
        ? rawCompilerSource
        : DEFAULT_SETTINGS.compilerSource;
    settings.compilerApiUrl = typeof settings.compilerApiUrl === 'string'
        ? settings.compilerApiUrl.trim()
        : DEFAULT_SETTINGS.compilerApiUrl;
    const rawModalSort = String(settings.modalSortOrder ?? '').trim();
    settings.modalSortOrder = ALLOWED_MODAL_SORT_ORDERS.has(rawModalSort)
        ? rawModalSort
        : DEFAULT_SETTINGS.modalSortOrder;
    const rawModalEditorMode = String(settings.modalEditorMode ?? '').trim().toLowerCase();
    settings.modalEditorMode = ALLOWED_MODAL_EDITOR_MODES.has(rawModalEditorMode)
        ? rawModalEditorMode
        : DEFAULT_SETTINGS.modalEditorMode;
    if ('embedderApiKey' in settings) {
        delete settings.embedderApiKey;
    }
    return settings;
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

export function assessPluginCompatibility(statusPayload, uiVersion = EXTENSION_VERSION) {
    const uiLabel = String(uiVersion ?? '').trim().replace(/^v/i, '') || EXTENSION_VERSION;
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

function extractSanitizedErrorText(rawText = '') {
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

function classifyPluginDisconnect(status, rawText = '') {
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

export function formatPluginHttpError(status, rawText = '', { endpoint = '', compilerApiUrl = '', pluginConnected = undefined } = {}) {
    const code = Number(status) || 0;
    const body = String(rawText ?? '').trim();
    const { variant, parsedError, stripped, isJson } = classifyPluginDisconnect(code, body);

    if (variant === 'nimo_multiplayer') {
        return 'RavenVault is paused on NimoTavern Multiplayer — switch back to your private tavern to use your vaults.';
    }
    if (variant === 'nimo_branch') {
        const cleanBody = stripped.slice(0, 260);
        return cleanBody || 'NimoFramework backend not loaded yet. Switch RavenVault to the nimo branch and reload.';
    }

    if (code === 404 && (!isJson || /<!doctype html>|<html\b/i.test(body))) {
        if (String(endpoint || '').startsWith('/agent/') && pluginConnected === true) {
            return "RavenVault Server Plugin update needed for AI tool lookups (HTTP 404). Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
        }
        if (String(endpoint || '').startsWith('/episodic/') && pluginConnected === true) {
            return "RavenVault Server Plugin update needed for Episodic Chat Memory (HTTP 404). Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
        }
        return "Server plugin not detected (HTTP 404). From your SillyTavern root folder run 'node plugins.js install https://github.com/cremefriache/RavenVault.git', set 'enableServerPlugins: true' in config.yaml (Node v22.5+), and restart SillyTavern.";
    }

    if (endpoint === '/compile' && code === 502 && /upstream compiler request failed:\s*fetch failed/i.test(parsedError || body)) {
        const urlLabel = compilerApiUrl || getSettings().compilerApiUrl || DEFAULT_SETTINGS.compilerApiUrl;
        return `Compiler LLM unreachable at ${urlLabel}. Use 'Import Notes & Docs' for instant indexing of .txt/.md/.pdf/.docx without extra AI calls, or set Compiler LLM URL under Import & Add Lore.`;
    }

    if (parsedError) {
        return `HTTP ${code}: ${parsedError}`;
    }

    const clipped = stripped.slice(0, 220);
    return clipped ? `HTTP ${code}: ${clipped}` : `HTTP ${code}`;
}

function normalizeImportedNoteFilename(rawName) {
    const base = String(rawName || 'note.md').trim() || 'note.md';
    const stripped = base.replace(/\.(?:markdown|txt|pdf|docx|epub)$/i, '.md');
    return stripped.toLowerCase().endsWith('.md') ? stripped : `${stripped}.md`;
}

async function readUploadedNoteText(file) {
    const lowerName = String(file?.name || '').toLowerCase();
    const needsExtractor = lowerName.endsWith('.pdf') || lowerName.endsWith('.docx') || lowerName.endsWith('.epub');
    if (needsExtractor && typeof getFileText === 'function') {
        return await getFileText(file);
    }
    if (typeof file?.text === 'function') {
        return await file.text();
    }
    if (typeof getFileText === 'function') {
        return await getFileText(file);
    }
    return '';
}

export function getEmbedderPayload(settings = getSettings()) {
    const embedderMode = getEffectiveEmbedderMode(settings);
    if (embedderMode !== 'openai') {
        return {
            embedderMode,
            embedderModel: '',
            embedderApiUrl: '',
            embedderSecretKey: '',
        };
    }
    const rawSecretKey = String(settings?.embedderSecretKey ?? '').trim();
    return {
        embedderMode: 'openai',
        embedderModel: String(settings?.embedderModel ?? '').trim(),
        embedderApiUrl: String(settings?.embedderApiUrl ?? '').trim(),
        embedderSecretKey: ALLOWED_EMBEDDER_SECRET_KEYS.has(rawSecretKey) ? rawSecretKey : '',
    };
}

function getActiveCharacterAvatar(context = getContext()) {
    if (!context || context.groupId) return '';
    const chid = context.characterId;
    if (chid === undefined || chid === null || chid === '') return '';
    const charObj = context.characters?.[chid];
    return charObj?.avatar ? String(charObj.avatar).trim() : '';
}

function getChatVaultOverride(context = getContext()) {
    const meta = context?.chatMetadata;
    if (!meta || typeof meta !== 'object') return '';
    const raw = meta[CHAT_VAULT_META_KEY] ?? meta[LEGACY_CHAT_VAULT_META_KEY] ?? '';
    return String(raw).trim();
}

function setChatVaultOverride(context, vaultId) {
    const meta = context?.chatMetadata;
    if (!meta || typeof meta !== 'object') return false;
    const clean = String(vaultId ?? '').trim();
    let changed = false;
    if (!clean || clean === 'none') {
        if (CHAT_VAULT_META_KEY in meta) {
            delete meta[CHAT_VAULT_META_KEY];
            changed = true;
        }
        if (LEGACY_CHAT_VAULT_META_KEY in meta) {
            delete meta[LEGACY_CHAT_VAULT_META_KEY];
            changed = true;
        }
    } else {
        if (meta[CHAT_VAULT_META_KEY] !== clean) {
            meta[CHAT_VAULT_META_KEY] = clean;
            changed = true;
        }
        if (LEGACY_CHAT_VAULT_META_KEY in meta) {
            delete meta[LEGACY_CHAT_VAULT_META_KEY];
            changed = true;
        }
    }
    return changed;
}

export function resolveActiveTiers(context = getContext(), { scope = 'all' } = {}) {
    const settings = getSettings();
    const normalizedScope = String(scope ?? 'all').trim().toLowerCase() || 'all';
    if (!ALLOWED_SCOPES.has(normalizedScope)) {
        return [];
    }

    const extPath = getEffectiveExternalPath(settings);
    const hasCustomVaultDir = Boolean(extPath || (canUseExternalVaultPaths() && String(settings?.vaultDir || '').trim()));
    if (hasFetchedVaultList && cachedVaultList.length === 0 && !hasCustomVaultDir) {
        return [];
    }

    const raw = [];

    const chatVault = getChatVaultOverride(context);
    if (chatVault && chatVault !== 'none') {
        raw.push({ tier: 'chat', vaultId: chatVault });
    }

    if (context?.groupId) {
        const gid = String(context.groupId);
        const groupVault = String(settings.groupVaults?.[gid] ?? '').trim();
        if (groupVault && groupVault !== 'none') {
            raw.push({ tier: 'group', vaultId: groupVault });
        }
    } else {
        const avatar = getActiveCharacterAvatar(context);
        if (avatar) {
            const charVault = String(settings.characterVaults?.[avatar] ?? '').trim();
            if (charVault && charVault !== 'none') {
                raw.push({ tier: 'character', vaultId: charVault });
            }
        }
    }

    const globalVault = String(settings.globalVaultId ?? '').trim();
    if (globalVault && globalVault !== 'none') {
        const entry = { tier: 'global', vaultId: globalVault };
        if (extPath) {
            entry.externalPath = extPath;
        }
        raw.push(entry);
    }

    const scoped = normalizedScope === 'all'
        ? raw
        : raw.filter(item => {
            if (normalizedScope === 'character') {
                return item.tier === 'character' || item.tier === 'group';
            }
            return item.tier === normalizedScope;
        });

    const deduped = [];
    const seen = new Set();
    for (const item of scoped) {
        const key = item.externalPath ? `ext:${item.externalPath}` : `id:${item.vaultId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
    }
    return deduped;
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

export async function rewriteVaultBindingsOnRename(oldVaultId, newVaultId, {
    settings = getSettings(),
    context = getContext(),
    saveSettings = saveSettingsDebounced,
    saveMetadata = null,
} = {}) {
    const oldId = String(oldVaultId ?? '').trim();
    const newId = String(newVaultId ?? '').trim();
    const summary = {
        settingsChanged: false,
        chatUpdated: false,
        characterCount: 0,
        groupCount: 0,
    };
    if (!oldId || !newId || oldId === newId) {
        return summary;
    }

    if (settings && typeof settings === 'object') {
        if (settings.globalVaultId === oldId) {
            settings.globalVaultId = newId;
            summary.settingsChanged = true;
        }
        if (settings.vaultId === oldId) {
            settings.vaultId = newId;
            summary.settingsChanged = true;
        }
        if (settings.characterVaults && typeof settings.characterVaults === 'object' && !Array.isArray(settings.characterVaults)) {
            for (const [key, val] of Object.entries(settings.characterVaults)) {
                if (val === oldId) {
                    settings.characterVaults[key] = newId;
                    summary.characterCount += 1;
                    summary.settingsChanged = true;
                }
            }
        }
        if (settings.groupVaults && typeof settings.groupVaults === 'object' && !Array.isArray(settings.groupVaults)) {
            for (const [key, val] of Object.entries(settings.groupVaults)) {
                if (val === oldId) {
                    settings.groupVaults[key] = newId;
                    summary.groupCount += 1;
                    summary.settingsChanged = true;
                }
            }
        }
        if (summary.settingsChanged && typeof saveSettings === 'function') {
            saveSettings();
        }
    }

    if (context?.chatMetadata && typeof context.chatMetadata === 'object' && getChatVaultOverride(context) === oldId) {
        setChatVaultOverride(context, newId);
        summary.chatUpdated = true;
        const persistMeta = typeof saveMetadata === 'function'
            ? saveMetadata
            : (typeof context.saveMetadata === 'function' ? () => context.saveMetadata() : null);
        if (persistMeta) {
            await persistMeta();
        }
    }

    return summary;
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

function triggerBrowserFileDownload({ filename, mimeType, encoding, data }) {
    if (
        typeof document === 'undefined'
        || typeof document.createElement !== 'function'
        || typeof Blob !== 'function'
        || typeof URL === 'undefined'
        || typeof URL.createObjectURL !== 'function'
    ) {
        return false;
    }
    const safeName = String(filename ?? 'vault-export').trim() || 'vault-export';
    const payload = encoding === 'base64'
        ? decodeBase64ToUint8Array(data)
        : String(data ?? '');
    const blob = new Blob([payload], {
        type: String(mimeType ?? (encoding === 'base64' ? 'application/octet-stream' : 'text/plain; charset=utf-8')),
    });
    const url = URL.createObjectURL(blob);
    try {
        const link = document.createElement('a');
        if (!link) return false;
        link.href = url;
        link.download = safeName;
        link.hidden = true;
        document.body?.appendChild?.(link);
        link.click?.();
        link.remove?.();
        return true;
    } finally {
        if (typeof URL.revokeObjectURL === 'function') {
            setTimeout(() => {
                try {
                    URL.revokeObjectURL(url);
                } catch {
                    // Ignore revoke errors.
                }
            }, 1000);
        }
    }
}

export function getTargetWriteVaultId(context = getContext()) {
    const settings = getSettings();
    const tiers = resolveActiveTiers(context);
    if (tiers.length > 0 && tiers[0].vaultId) {
        return tiers[0].vaultId;
    }
    if (settings.globalVaultId && settings.globalVaultId !== 'none') {
        return settings.globalVaultId;
    }
    return 'default';
}

function formatTierChainText(context = getContext()) {
    const tiers = resolveActiveTiers(context);
    if (tiers.length === 0) {
        return 'None';
    }
    const labelForTier = tier => {
        if (tier === 'chat') return 'Chat';
        if (tier === 'group') return 'Group';
        if (tier === 'character') return 'Character';
        return 'Global';
    };
    return tiers.map(t => `${labelForTier(t.tier)} (${t.vaultId})`).join(' > ');
}

function isEpisodicActiveInUi(settings = getSettings()) {
    return Boolean(settings?.enableEpisodicMemory && canUseEpisodicMemory());
}

function computeIsNullLibrary(vaults = cachedVaultList, totalNotes = cachedTotalNotes, settings = getSettings()) {
    const extPath = getEffectiveExternalPath(settings);
    const hasCustomVaultDir = Boolean(extPath || (canUseExternalVaultPaths() && String(settings?.vaultDir || '').trim()));
    const hasNumericTotalNotes = typeof totalNotes === 'number' && Number.isFinite(totalNotes);
    return !hasCustomVaultDir && (vaults.length === 0 || (hasNumericTotalNotes && totalNotes === 0));
}

function syncLibraryStateUi(settings = getSettings()) {
    const isNull = computeIsNullLibrary(cachedVaultList, cachedTotalNotes, settings);
    const episodicOn = isEpisodicActiveInUi(settings);
    const showHero = isNull && !episodicOn;
    const showCompactEmptyVault = isNull && episodicOn;
    const mode = showHero ? 'null' : (showCompactEmptyVault ? 'episodic-only' : 'active');

    const connectedEl = getById('ravenvault_connected_view');
    if (connectedEl) {
        connectedEl.setAttribute?.('data-drawer-mode', mode);
        if (connectedEl.dataset) connectedEl.dataset.drawerMode = mode;
    }

    setElementHidden(getById('ravenvault_empty_onboarding'), !showHero, '');
    setElementHidden(getById('ravenvault_vault_card'), showHero, '');
    setElementHidden(getById('ravenvault_vault_active_body'), showCompactEmptyVault, '');
    setElementHidden(getById('ravenvault_vault_empty_prompt'), !showCompactEmptyVault, '');
    const emptyPromptTextEl = getById('ravenvault_vault_empty_prompt_text');
    if (emptyPromptTextEl) {
        emptyPromptTextEl.textContent = cachedVaultList.length > 0
            ? 'Your vault has no notes yet \u2014 add Markdown notes anytime to ground world details alongside Chat Memory.'
            : 'No world lore vault yet \u2014 running in Chat Memory only mode. Add Markdown notes anytime to ground world details too.';
    }
    setElementHidden(getById('ravenvault_import_details'), isNull, '');
    setElementHidden(getById('ravenvault_preview_details'), isNull && !episodicOn, '');
}

function formatTargetIndicatorText(context = getContext()) {
    const settings = getSettings();
    if (!settings.enabled) {
        return 'Paused';
    }

    const tiers = resolveActiveTiers(context);
    const episodicOn = isEpisodicActiveInUi(settings);
    const hasVault = tiers.length > 0;

    if (!hasVault && !episodicOn) {
        return 'Idle \u00B7 No vault or memory active';
    }
    if (!hasVault && episodicOn) {
        return 'Ready \u00B7 Chat Memory';
    }

    const globalTier = tiers.find(t => t.tier === 'global');
    const overrideTiers = tiers.filter(t => t.tier !== 'global');

    const tierLabel = tier => {
        if (tier === 'chat') return 'Chat';
        if (tier === 'group') return 'Group';
        if (tier === 'character') return 'Character';
        return 'Vault';
    };

    const formatVaultWithCount = (vaultId, compactCount) => {
        const count = cachedVaultCounts?.[vaultId];
        if (typeof count === 'number' && Number.isFinite(count)) {
            if (compactCount) {
                return `${vaultId} (${count})`;
            }
            return `${vaultId} (${count} ${count === 1 ? 'note' : 'notes'})`;
        }
        return vaultId;
    };

    const parts = [];
    if (globalTier) {
        parts.push(formatVaultWithCount(globalTier.vaultId, episodicOn));
    }
    for (const ov of overrideTiers) {
        const prefix = `${tierLabel(ov.tier)}: ${ov.vaultId}`;
        parts.push(parts.length > 0 ? `+ ${prefix}` : prefix);
    }
    if (episodicOn) {
        parts.push('+ Chat Memory');
    }

    return `Ready \u00B7 ${parts.join(' ')}`;
}

function setTargetIndicatorDisplay(targetEl, text, tone = 'neutral') {
    if (!targetEl) return;
    const textEl = targetEl.querySelector?.('#ravenvault_target_indicator_text') ?? null;
    if (textEl) {
        textEl.textContent = text;
    } else {
        targetEl.textContent = text;
    }
    targetEl.setAttribute?.('data-tone', tone);
    if (targetEl.dataset) targetEl.dataset.tone = tone;
}

function refreshTargetIndicators(context = getContext()) {
    const writeTarget = getTargetWriteVaultId(context);
    const settings = getSettings();
    const activeTiers = resolveActiveTiers(context);
    const episodicOn = isEpisodicActiveInUi(settings);
    const hasVault = activeTiers.length > 0;
    const hasActiveSource = hasVault || episodicOn;

    const targetEl = getById('ravenvault_target_indicator');
    if (targetEl) {
        const tone = !settings.enabled
            ? 'neutral'
            : (hasActiveSource ? 'ready' : 'warn');
        setTargetIndicatorDisplay(targetEl, formatTargetIndicatorText(context), tone);
    }

    const subtitleEl = getById('ravenvault_status_subtitle');
    if (subtitleEl) {
        if (episodicOn && !hasVault) {
            subtitleEl.textContent = 'Chat Memory only \u00B7 tracks per-chat facts without altering chat history.';
        } else if (episodicOn && hasVault) {
            subtitleEl.textContent = 'World Lore + Chat Memory \u00B7 never alters chat history.';
        } else {
            subtitleEl.textContent = 'Passive Markdown Wiki-RAG \u00B7 never alters chat history.';
        }
    }

    const drawerImportEl = getById('ravenvault_drawer_import_target');
    if (drawerImportEl) {
        drawerImportEl.textContent = `Importing into: ${writeTarget}`;
    }

    if (typeof activeModalRefreshBanner === 'function') {
        activeModalRefreshBanner(context);
    }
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

function cleanMessageForQuery(mes) {
    const raw = String(mes ?? '');
    const withoutReasoning = typeof removeReasoningFromString === 'function'
        ? removeReasoningFromString(raw)
        : raw;
    return withoutReasoning
        .replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
}

function extractQueryWindow(chatArray, queryMessagesCount, { type } = {}) {
    const visible = (Array.isArray(chatArray) ? chatArray : [])
        .filter(m => m && !m.is_system && m.mes)
        .map(m => ({
            isUser: Boolean(m.is_user),
            text: cleanMessageForQuery(m.mes),
        }))
        .filter(m => Boolean(m.text));

    if (visible.length === 0) {
        return { latestTurnText: '', priorContextText: '', queryText: '' };
    }
    const count = clampInt(queryMessagesCount, 1, 10, 2);
    const windowStart = Math.max(0, visible.length - count);
    const windowSlice = visible.slice(windowStart);

    if (type === 'continue' && !visible[visible.length - 1].isUser) {
        let userIdx = -1;
        for (let i = visible.length - 2; i >= 0; i--) {
            if (visible[i].isUser) {
                userIdx = i;
                break;
            }
        }
        if (userIdx >= 0) {
            const combinedLatest = visible.slice(userIdx).map(m => m.text).join('\n');
            const priorSlice = userIdx > windowStart ? visible.slice(windowStart, userIdx) : [];
            const priorContextText = priorSlice.map(m => m.text).join('\n');
            const queryWindow = userIdx < windowStart ? visible.slice(userIdx) : windowSlice;
            return {
                latestTurnText: combinedLatest,
                priorContextText,
                queryText: queryWindow.map(m => m.text).join('\n'),
            };
        }
    }

    const latestTurnText = windowSlice[windowSlice.length - 1]?.text ?? '';
    const priorContextText = windowSlice.slice(0, -1).map(m => m.text).join('\n');
    return {
        latestTurnText,
        priorContextText,
        queryText: windowSlice.map(m => m.text).join('\n'),
    };
}

export function extractAgentSceneKnowerContext(context = getStContext()) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (chat.length === 0) return '';
    const isGroup = Boolean(context?.groupId);
    const activeChar = String(context?.name2 ?? '').trim();

    for (let i = chat.length - 1; i >= 0; i -= 1) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const cleaned = cleanMessageForQuery(m.mes);
        if (!cleaned || cleaned === '...') continue;

        if (!isGroup) {
            if (m.is_user === true) {
                return cleaned;
            }
            continue;
        }

        if (!m.is_user && activeChar && String(m.name ?? '').trim() === activeChar) {
            continue;
        }
        return cleaned;
    }
    return '';
}

function normalizeAgentOptionalString(rawVal) {
    if (rawVal === undefined || rawVal === null) return undefined;
    const str = String(rawVal).trim();
    return str.length > 0 ? str : undefined;
}

function normalizeAgentOptionalPositiveInt(rawVal, min, max) {
    if (rawVal === undefined || rawVal === null || rawVal === '' || typeof rawVal === 'boolean' || Array.isArray(rawVal)) {
        return undefined;
    }
    const parsed = Number(rawVal);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return undefined;
    }
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function formatVaultReadPagePrompt(res) {
    if (!res?.found) return '';
    const title = escapeStMacros(res.title || res.relPath || 'Untitled');
    const relPath = escapeStMacros(res.relPath || '');
    const entityType = escapeStMacros(res.entityType || 'note');
    const tier = escapeStMacros(res.tier || 'global');
    const lines = [`# ${title} (${entityType} | ${relPath} | tier: ${tier})`];

    const aliases = Array.isArray(res.aliases) ? res.aliases.map(escapeStMacros).filter(Boolean) : [];
    if (aliases.length > 0) {
        lines.push(`Aliases: ${aliases.join(', ')}`);
    }
    const tags = Array.isArray(res.tags) ? res.tags.map(escapeStMacros).filter(Boolean) : [];
    if (tags.length > 0) {
        lines.push(`Tags: ${tags.join(', ')}`);
    }
    if (res.truncated) {
        lines.push(`[Truncated: showing ${res.returnedSections ?? 0}/${res.totalSections ?? 0} section(s), ~${res.tokenEstimate ?? 0} tok]`);
    }

    const sections = Array.isArray(res.sections) ? res.sections : [];
    if (sections.length === 0) {
        const available = Array.isArray(res.availableHeadings)
            ? res.availableHeadings.map(escapeStMacros).filter(Boolean)
            : [];
        if (available.length > 0) {
            lines.push('', `No sections matched the requested heading. Available headings: ${available.join(' | ')}`);
        } else if (res.leadSummary) {
            lines.push('', escapeStMacros(res.leadSummary));
        }
        return lines.join('\n');
    }

    for (const sec of sections) {
        const heading = escapeStMacros(sec?.headingPath || '');
        const content = escapeStMacros(sec?.content || '').trim();
        lines.push('');
        if (heading) {
            lines.push(`## ${heading}`);
        }
        if (content) {
            lines.push(content);
        }
    }
    return lines.join('\n');
}

function formatVaultNeighborsPrompt(res) {
    if (!res?.found) return '';
    const title = escapeStMacros(res.title || res.relPath || 'Untitled');
    const relPath = escapeStMacros(res.relPath || '');
    const entityType = escapeStMacros(res.entityType || 'note');
    const tier = escapeStMacros(res.tier || 'global');
    const lines = [`# Links for ${title} (${entityType} | ${relPath} | tier: ${tier})`];
    if (res.leadSummary) {
        lines.push(`Summary: ${escapeStMacros(res.leadSummary)}`);
    }

    const outgoing = Array.isArray(res.outgoingLinks) ? res.outgoingLinks : [];
    const backlinks = Array.isArray(res.backlinks) ? res.backlinks : [];

    lines.push('', `Outgoing Links (${outgoing.length}):`);
    if (outgoing.length === 0) {
        lines.push('- (none)');
    } else {
        for (const link of outgoing) {
            const relType = escapeStMacros(link?.relationType || 'mentions');
            if (link?.resolved) {
                const tTitle = escapeStMacros(link.targetTitle || link.targetRelPath || link.targetRaw || '');
                const tPath = escapeStMacros(link.targetRelPath || '');
                const tType = escapeStMacros(link.targetEntityType || 'note');
                const summary = link.leadSummary ? ` — ${escapeStMacros(link.leadSummary)}` : '';
                lines.push(`- [${relType}] [[${tTitle}]] (${tType}, ${tPath})${summary}`);
            } else {
                const tRaw = escapeStMacros(link?.targetRaw || '');
                lines.push(`- [${relType}] [[${tRaw}]] (unresolved)`);
            }
        }
    }

    lines.push('', `Incoming Backlinks (${backlinks.length}):`);
    if (backlinks.length === 0) {
        lines.push('- (none)');
    } else {
        for (const bl of backlinks) {
            const relType = escapeStMacros(bl?.relationType || 'mentions');
            const sTitle = escapeStMacros(bl?.title || bl?.relPath || '');
            const sPath = escapeStMacros(bl?.relPath || '');
            const sType = escapeStMacros(bl?.entityType || 'note');
            const summary = bl?.leadSummary ? ` — ${escapeStMacros(bl.leadSummary)}` : '';
            lines.push(`- [${relType}] [[${sTitle}]] (${sType}, ${sPath})${summary}`);
        }
    }
    return lines.join('\n');
}

function buildAgentFunctionToolDefinitions() {
    const shouldRegister = () => Boolean(
        hasCompletedStatusCheck
        && serverPluginAvailable
        && serverPluginCapabilities.agentTools
        && getSettings().enabled
        && getSettings().enableAgentTools
        && resolveActiveTiers(getStContext()).length > 0,
    );

    return [
        {
            name: 'vault_search',
            displayName: 'Search RavenVault',
            description: 'Search active Markdown lore vaults by keywords, entity names, or concepts. Use this to find relevant lore pages before reading full sections.',
            stealth: false,
            shouldRegister,
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Search query text, entity name, or keywords to look up in the vault.',
                    },
                    tokenBudget: {
                        type: 'integer',
                        description: 'Optional maximum token budget for returned search results (80 to 2500).',
                    },
                },
                required: ['query'],
            },
            formatMessage: params => {
                const q = String(params?.query ?? '').trim();
                return `Searching RavenVault for "${q || '...'}"...`;
            },
            action: async params => {
                try {
                    const query = normalizeAgentOptionalString(params?.query);
                    if (!query) {
                        return 'Please provide a non-empty search query.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    const tiers = resolveActiveTiers(context, { scope: 'all' });
                    if (tiers.length === 0) {
                        return 'No active RavenVault configured for this chat.';
                    }
                    const tokenBudget = normalizeAgentOptionalPositiveInt(params?.tokenBudget, 80, 2500)
                        ?? settings.tokenBudget;
                    const resp = await fetch(`${PLUGIN_BASE}/query`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: tiers[0].vaultId,
                            tiers,
                            externalPath: getEffectiveExternalPath(settings),
                            ...getEmbedderPayload(settings),
                            queryText: query,
                            latestTurnText: query,
                            priorContextText: '',
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                            includeConstant: false,
                            tokenBudget,
                            maxPrimarySections: settings.maxPrimarySections,
                            expandHops: settings.expandHops ? 1 : 0,
                        }),
                    });
                    if (!resp.ok) {
                        return `Vault search failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    const promptText = String(res?.injectedPrompt ?? '').trim();
                    if (res?.gatedOut || !promptText) {
                        return `No matching vault lore found for "${escapeStMacros(query)}".`;
                    }
                    return escapeStMacros(promptText);
                } catch (err) {
                    console.error('[RavenVault] vault_search tool error:', err);
                    return `Vault search failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
        {
            name: 'vault_read_page',
            displayName: 'Read RavenVault Page',
            description: 'Read a specific RavenVault page (or one section heading) by title, alias, path, or [[wikilink]].',
            stealth: false,
            shouldRegister,
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        description: 'Page title, alias, relative path, or [[wikilink]] to read.',
                    },
                    heading: {
                        type: 'string',
                        description: 'Optional section heading to filter the returned page sections.',
                    },
                    tokenBudget: {
                        type: 'integer',
                        description: 'Optional maximum token budget for returned sections (80 to 2500).',
                    },
                },
                required: ['target'],
            },
            formatMessage: params => {
                const target = String(params?.target ?? '').trim();
                return `Reading RavenVault page "${target || '...'}"...`;
            },
            action: async params => {
                try {
                    const target = normalizeAgentOptionalString(params?.target);
                    if (!target) {
                        return 'Please provide a target page title or path.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    const tiers = resolveActiveTiers(context, { scope: 'all' });
                    if (tiers.length === 0) {
                        return 'No active RavenVault configured for this chat.';
                    }
                    const heading = normalizeAgentOptionalString(params?.heading);
                    const tokenBudget = normalizeAgentOptionalPositiveInt(params?.tokenBudget, 80, 2500);
                    const resp = await fetch(`${PLUGIN_BASE}/agent/read-page`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: tiers[0].vaultId,
                            tiers,
                            externalPath: getEffectiveExternalPath(settings),
                            target,
                            ...(heading !== undefined ? { heading } : {}),
                            ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        if (resp.status === 404) {
                            const msg = formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/agent/read-page',
                                pluginConnected: serverPluginAvailable,
                            });
                            if (serverPluginAvailable) {
                                serverPluginCapabilities.agentTools = false;
                                syncAgentFunctionTools();
                                void refreshVaultDropdown();
                            }
                            return msg;
                        }
                        return `Vault read failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    if (!res?.found) {
                        return `No matching vault note found for "${escapeStMacros(target)}".`;
                    }
                    return formatVaultReadPagePrompt(res);
                } catch (err) {
                    console.error('[RavenVault] vault_read_page tool error:', err);
                    return `Vault read failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
        {
            name: 'vault_neighbors',
            displayName: 'Inspect RavenVault Links',
            description: 'Inspect outgoing [[wikilinks]] and incoming backlinks connected to a RavenVault page.',
            stealth: false,
            shouldRegister,
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        description: 'Page title, alias, relative path, or [[wikilink]] whose graph links to inspect.',
                    },
                    direction: {
                        type: 'string',
                        enum: ['both', 'outgoing', 'backlinks'],
                        description: 'Link direction to inspect: both, outgoing, or backlinks.',
                    },
                    relationType: {
                        type: 'string',
                        description: 'Optional relationship predicate filter (for example: located_in, faction, mentions).',
                    },
                    limit: {
                        type: 'integer',
                        description: 'Optional maximum number of links to return per direction (1 to 100).',
                    },
                },
                required: ['target'],
            },
            formatMessage: params => {
                const target = String(params?.target ?? '').trim();
                return `Inspecting RavenVault links for "${target || '...'}"...`;
            },
            action: async params => {
                try {
                    const target = normalizeAgentOptionalString(params?.target);
                    if (!target) {
                        return 'Please provide a target page title or path.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    const tiers = resolveActiveTiers(context, { scope: 'all' });
                    if (tiers.length === 0) {
                        return 'No active RavenVault configured for this chat.';
                    }
                    const rawDir = normalizeAgentOptionalString(params?.direction)?.toLowerCase();
                    const normalizedDir = rawDir === 'incoming' ? 'backlinks' : rawDir;
                    const direction = normalizedDir && ALLOWED_NEIGHBOR_DIRECTIONS.has(normalizedDir)
                        ? normalizedDir
                        : undefined;
                    const relationType = normalizeAgentOptionalString(params?.relationType);
                    const limit = normalizeAgentOptionalPositiveInt(params?.limit, 1, 100);
                    const resp = await fetch(`${PLUGIN_BASE}/agent/neighbors`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: tiers[0].vaultId,
                            tiers,
                            externalPath: getEffectiveExternalPath(settings),
                            target,
                            ...(direction !== undefined ? { direction } : {}),
                            ...(relationType !== undefined ? { relationType } : {}),
                            ...(limit !== undefined ? { limit } : {}),
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        if (resp.status === 404) {
                            const msg = formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/agent/neighbors',
                                pluginConnected: serverPluginAvailable,
                            });
                            if (serverPluginAvailable) {
                                serverPluginCapabilities.agentTools = false;
                                syncAgentFunctionTools();
                                void refreshVaultDropdown();
                            }
                            return msg;
                        }
                        return `Vault neighbors lookup failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    if (!res?.found) {
                        return `No matching vault note found for "${escapeStMacros(target)}".`;
                    }
                    return formatVaultNeighborsPrompt(res);
                } catch (err) {
                    console.error('[RavenVault] vault_neighbors tool error:', err);
                    return `Vault neighbors lookup failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
    ];
}

function unregisterAgentFunctionTools() {
    const ctx = getStContext();
    for (const toolName of AGENT_TOOL_NAMES) {
        try {
            ctx?.unregisterFunctionTool?.(toolName);
        } catch (err) {
            console.warn(`[RavenVault] Failed to unregister tool '${toolName}':`, err);
        }
    }
    agentToolsRegistered = false;
}

function syncAgentFunctionTools() {
    const settings = getSettings();
    const ctx = getStContext();
    const shouldBeActive = Boolean(
        hasCompletedStatusCheck
        && serverPluginAvailable
        && serverPluginCapabilities.agentTools
        && settings.enabled
        && settings.enableAgentTools,
    );
    if (!shouldBeActive) {
        unregisterAgentFunctionTools();
        return false;
    }
    if (typeof ctx?.registerFunctionTool !== 'function') {
        return false;
    }
    if (agentToolsRegistered) {
        return true;
    }
    for (const toolDef of buildAgentFunctionToolDefinitions()) {
        ctx.registerFunctionTool(toolDef);
    }
    agentToolsRegistered = true;
    return true;
}

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;

function fnv1a64Hex(input) {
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

function computeMessageFingerprint(msg) {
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

function isSkippableEpisodicTurnText(rawMes) {
    const cleaned = cleanMessageForQuery(rawMes)
        .replace(/<\|channel>thought[\s\S]*$/i, '')
        .replace(/<think>[\s\S]*$/i, '')
        .trim();
    if (!cleaned || cleaned === '...') return true;
    return !/[\p{L}\p{N}]/u.test(cleaned);
}

function deriveChatScopeKey(context) {
    if (!context || typeof context !== 'object') return '';
    if (context.groupId !== undefined && context.groupId !== null && String(context.groupId).trim() !== '') {
        return `group:${String(context.groupId).trim()}`;
    }
    const avatar = getActiveCharacterAvatar(context);
    if (avatar) {
        return `char:${avatar}`;
    }
    if (context.characterId !== undefined && context.characterId !== null && String(context.characterId).trim() !== '') {
        return `charid:${String(context.characterId).trim()}`;
    }
    const name2 = String(context.name2 ?? '').trim();
    if (name2) {
        return `charname:${name2.toLowerCase()}`;
    }
    return '';
}

/**
 * Pure read-only extraction of SillyTavern chat lineage, active swipes, message hashes,
 * and authoritative room-presence roster (excluding disabled group members).
 * Never mutates `context.chat`.
 */
function getEffectiveCharacterMode(settings = getSettings()) {
    const raw = String(settings?.characterMode ?? '').trim().toLowerCase();
    return raw === 'world_narrator' ? 'world_narrator' : 'character';
}

export function extractChatLineageAndPresence(
    context = getStContext(),
    { chatOverride = null, excludeLastMessage = false, characterMode = undefined } = {},
) {
    const scopeKey = deriveChatScopeKey(context);
    const chatMetadata = context?.chatMetadata && typeof context.chatMetadata === 'object'
        ? context.chatMetadata
        : {};
    const chatIntegrity = String(chatMetadata.integrity ?? '').trim();
    const mainChat = String(chatMetadata.main_chat ?? '').trim();
    const rawChatId = context?.chatId
        ?? (typeof context?.getCurrentChatId === 'function' ? context.getCurrentChatId() : '')
        ?? '';
    const chatId = String(rawChatId ?? '').trim();
    const chatName = String(chatMetadata.chat_name || chatId || mainChat || '').trim();

    const rawChat = Array.isArray(chatOverride)
        ? chatOverride
        : (Array.isArray(context?.chat) ? context.chat : []);
    const effectiveLen = excludeLastMessage
        ? Math.max(0, rawChat.length - 1)
        : rawChat.length;
    const headMesId = effectiveLen - 1;
    const activeSwipes = {};
    const messageHashes = computeChatMessageHashes(rawChat, { maxLen: effectiveLen });
    for (let i = 0; i < effectiveLen; i += 1) {
        const msg = rawChat[i];
        if (!msg || typeof msg !== 'object') continue;
        const parsedSwipe = Number(msg.swipe_id ?? 0);
        activeSwipes[i] = Number.isFinite(parsedSwipe) && parsedSwipe >= 0
            ? Math.floor(parsedSwipe)
            : 0;
    }
    const currentTick = Math.max(0, headMesId);

    const presentCharacters = [];
    const seenPresent = new Set();
    const pushPresent = (rawName) => {
        const clean = String(rawName ?? '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (seenPresent.has(key)) return;
        seenPresent.add(key);
        presentCharacters.push(clean);
    };

    const disabledNameKeys = new Set();
    if (context?.groupId) {
        const gid = String(context.groupId);
        const groups = Array.isArray(context.groups) ? context.groups : [];
        const group = groups.find(g => String(g?.id ?? '') === gid) || null;
        const disabledSet = new Set(
            (Array.isArray(group?.disabled_members) ? group.disabled_members : [])
                .map(m => String(m ?? '').trim())
                .filter(Boolean),
        );
        const members = Array.isArray(group?.members) ? group.members : [];
        const characters = Array.isArray(context.characters) ? context.characters : [];
        for (const disabledAvatar of disabledSet) {
            const matchedDisabled = characters.find(c => String(c?.avatar ?? '').trim() === disabledAvatar);
            if (matchedDisabled?.name) {
                disabledNameKeys.add(String(matchedDisabled.name).trim().toLowerCase());
            }
            disabledNameKeys.add(disabledAvatar.replace(/\.(?:png|webp|jpe?g|json)$/i, '').toLowerCase());
        }
        for (const member of members) {
            const avatarKey = String(member ?? '').trim();
            if (!avatarKey || disabledSet.has(avatarKey)) continue;
            const matchedChar = characters.find(c => String(c?.avatar ?? '').trim() === avatarKey);
            if (matchedChar?.name) {
                pushPresent(matchedChar.name);
            } else {
                pushPresent(avatarKey.replace(/\.(?:png|webp|jpe?g|json)$/i, ''));
            }
        }
        pushPresent(context?.name1);
    } else {
        pushPresent(context?.name2);
        pushPresent(context?.name1);
    }

    const effectiveMode = characterMode !== undefined
        ? (String(characterMode).trim().toLowerCase() === 'world_narrator' ? 'world_narrator' : 'character')
        : getEffectiveCharacterMode();
    if (effectiveMode === 'world_narrator' || Boolean(context?.groupId)) {
        const sceneMeta = chatMetadata?.ravenvault_scene;
        const rawScenePresent = sceneMeta && typeof sceneMeta === 'object' && !Array.isArray(sceneMeta)
            ? sceneMeta.presentCharacters
            : null;
        if (Array.isArray(rawScenePresent)) {
            const limit = Math.min(rawScenePresent.length, 32);
            for (let i = 0; i < limit; i += 1) {
                const candidate = rawScenePresent[i];
                if (typeof candidate !== 'string') continue;
                const cleanName = candidate.replace(/[\u0000-\u001F\u007F]/g, '').trim();
                if (!cleanName || cleanName.length > 120) continue;
                if (disabledNameKeys.has(cleanName.toLowerCase())) continue;
                pushPresent(cleanName);
            }
        }
    }

    return {
        scopeKey,
        mainChat,
        chatId,
        chatIntegrity,
        chatName,
        headMesId,
        activeSwipes,
        currentTick,
        presentCharacters,
        messageHashes,
    };
}

function hasActiveChatLineage(lineage) {
    return Boolean(lineage && (lineage.chatIntegrity || lineage.chatId || lineage.mainChat));
}

function getChatLineageKey(lineage) {
    if (!lineage) return '';
    const base = lineage.chatIntegrity || lineage.chatId || lineage.mainChat || '';
    if (!base) return '';
    return lineage.scopeKey ? `${lineage.scopeKey}|${base}` : base;
}

function getCurrentEpisodicChatKey(context = getStContext()) {
    return getChatLineageKey(extractChatLineageAndPresence(context));
}

function hasModifiedConsolidationPages(data) {
    if (!data || typeof data !== 'object') return false;
    if (Array.isArray(data.updatedFiles) && data.updatedFiles.length > 0) return true;
    if (Array.isArray(data.consolidatedPages) && data.consolidatedPages.length > 0) return true;
    if (Number(data.pagesModified ?? 0) > 0) return true;
    return false;
}

function setDrawerEpisodicStatus(message, state = 'neutral') {
    const statusEl = getById('ravenvault_episodic_status');
    setStatusElementState(statusEl, message, state);
}

function getMemorySleepPausedWarning(settings = getSettings()) {
    if (extensionDisabled || !settings?.enabled) {
        return 'RavenVault is paused \u2014 resume RavenVault before running Memory Sleep.';
    }
    if (!settings?.enableEpisodicMemory) {
        return 'Episodic Chat Memory is disabled \u2014 enable Episodic Chat Memory before running Memory Sleep.';
    }
    return '';
}

function resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey = '') {
    if (extensionDisabled) return;
    const live = getSettings();
    if (live.enabled && live.enableEpisodicMemory) return;
    if (expectedChatKey && getCurrentEpisodicChatKey() !== expectedChatKey) return;
    setDrawerEpisodicStatus(
        !live.enabled ? 'Episodic memory paused.' : 'Episodic chat memory is disabled.',
        'neutral',
    );
}

export function isSubstantiveEpisodicAssistantTurn(msg, mesId) {
    const idx = Number(mesId);
    if (!Number.isInteger(idx) || idx < 1) return false;
    if (!msg || typeof msg !== 'object') return false;
    if (msg.is_user || msg.is_system || msg.extra?.is_quiet || hasMessageErrorFlag(msg)) {
        return false;
    }
    return !isSkippableEpisodicTurnText(msg.mes);
}

function isSubstantiveEpisodicUserTurn(msg, mesId) {
    const idx = Number(mesId);
    if (!Number.isInteger(idx) || idx < 1) return false;
    if (!msg || typeof msg !== 'object') return false;
    if (!msg.is_user || msg.is_system || msg.extra?.is_quiet || hasMessageErrorFlag(msg)) {
        return false;
    }
    return !isSkippableEpisodicTurnText(msg.mes);
}

export function computeEpisodicBackfillPlan(
    rawChat,
    stats,
    {
        windowSize = DEFAULT_SETTINGS.episodicWindowSize,
        chunkAssistantTarget = BACKFILL_DEFAULT_CHUNK_TURNS,
    } = {},
) {
    const messages = Array.isArray(rawChat) ? rawChat : [];
    const clampedWindow = clampInt(windowSize, 2, 12, DEFAULT_SETTINGS.episodicWindowSize);
    const maxAsstPerChunk = clampInt(chunkAssistantTarget, 1, 6, BACKFILL_DEFAULT_CHUNK_TURNS);
    // Keep [batchStartMesId..targetMesId] + windowSize strictly <= BACKFILL_MAX_MULTI_TURN_WINDOW_CAP (26).
    const maxMessageSpan = Math.min(
        BACKFILL_MAX_CHUNK_MESSAGES,
        Math.max(4, BACKFILL_MAX_MULTI_TURN_WINDOW_CAP - Math.max(2, clampedWindow)),
    );

    const hasExplicitIds = Boolean(stats && Array.isArray(stats.extractedMesIds));
    const hasExplicitCount = Boolean(
        stats
        && typeof stats.extractedTurnCount === 'number'
        && Number.isFinite(stats.extractedTurnCount),
    );
    const hasCoverageStats = hasExplicitIds || hasExplicitCount;
    if (!hasCoverageStats) {
        return {
            hasCoverageStats: false,
            extractedTurnCount: 0,
            firstExtractedMesId: null,
            lastExtractedMesId: null,
            substantiveAssistantCount: 0,
            unindexedMesIds: [],
            unindexedCount: 0,
            hasUnindexed: false,
            chunks: [],
            batchCount: 0,
            hintText: '',
            confirmText: '',
        };
    }

    const extractedMesIds = hasExplicitIds
        ? stats.extractedMesIds
            .map(n => Number(n))
            .filter(n => Number.isInteger(n) && n >= 0)
            .sort((a, b) => a - b)
        : [];
    const extractedSet = new Set(extractedMesIds);
    const extractedTurnCount = hasExplicitCount
        ? Math.max(0, Math.floor(stats.extractedTurnCount))
        : extractedSet.size;
    const firstExtractedMesId = (
        stats?.firstExtractedMesId !== null
        && stats?.firstExtractedMesId !== undefined
        && Number.isInteger(Number(stats.firstExtractedMesId))
        && Number(stats.firstExtractedMesId) >= 0
    )
        ? Math.floor(Number(stats.firstExtractedMesId))
        : (extractedMesIds.length > 0 ? extractedMesIds[0] : null);
    const lastExtractedMesId = (
        stats?.lastExtractedMesId !== null
        && stats?.lastExtractedMesId !== undefined
        && Number.isInteger(Number(stats.lastExtractedMesId))
        && Number(stats.lastExtractedMesId) >= 0
    )
        ? Math.floor(Number(stats.lastExtractedMesId))
        : (extractedMesIds.length > 0 ? extractedMesIds[extractedMesIds.length - 1] : null);

    // Handle extreme >10,000-turn chats where server caps extractedMesIds to the most recent 10,000 IDs.
    const isCappedCoverage = extractedTurnCount > extractedMesIds.length && extractedMesIds.length > 0;
    const minTrackedMesId = isCappedCoverage ? extractedMesIds[0] : 0;

    const substantiveAssistantMesIds = [];
    const unindexedMesIds = [];
    for (let mesId = 1; mesId < messages.length; mesId += 1) {
        const msg = messages[mesId];
        if (!isSubstantiveEpisodicAssistantTurn(msg, mesId)) continue;
        substantiveAssistantMesIds.push(mesId);
        let alreadyExtracted = extractedSet.has(mesId);
        if (!alreadyExtracted && isCappedCoverage && mesId < minTrackedMesId) {
            alreadyExtracted = firstExtractedMesId !== null && mesId >= firstExtractedMesId;
        }
        if (!alreadyExtracted) {
            unindexedMesIds.push(mesId);
        }
    }

    const hasExtractedBetween = (fromExclusive, toExclusive) => {
        for (let m = fromExclusive + 1; m < toExclusive; m += 1) {
            if (extractedSet.has(m)) return true;
        }
        return false;
    };

    const resolveMultiTurnBatchStart = (firstAsstMesId) => {
        const prevIdx = firstAsstMesId - 1;
        if (
            prevIdx >= 1
            && !extractedSet.has(prevIdx)
            && isSubstantiveEpisodicUserTurn(messages[prevIdx], prevIdx)
        ) {
            return prevIdx;
        }
        return firstAsstMesId;
    };

    const chunks = [];
    let activeGroup = null;

    const finalizeGroup = (group) => {
        if (!group || group.assistantMesIds.length === 0) return;
        const firstAsst = group.assistantMesIds[0];
        const targetMesId = group.assistantMesIds[group.assistantMesIds.length - 1];
        const isMulti = group.assistantMesIds.length > 1;
        let batchStartMesId = null;
        if (isMulti) {
            const candidateStart = resolveMultiTurnBatchStart(firstAsst);
            const span = targetMesId - candidateStart + 1;
            batchStartMesId = (span <= maxMessageSpan && span + clampedWindow <= BACKFILL_MAX_MULTI_TURN_WINDOW_CAP)
                ? candidateStart
                : firstAsst;
        }
        chunks.push({
            assistantMesIds: [...group.assistantMesIds],
            firstAssistantMesId: firstAsst,
            targetMesId,
            batchStartMesId,
            messageSpan: batchStartMesId !== null ? (targetMesId - batchStartMesId + 1) : 1,
        });
    };

    for (const mesId of unindexedMesIds) {
        if (!activeGroup) {
            activeGroup = { assistantMesIds: [mesId] };
            continue;
        }
        const firstAsst = activeGroup.assistantMesIds[0];
        const prevAsst = activeGroup.assistantMesIds[activeGroup.assistantMesIds.length - 1];
        const candidateStart = resolveMultiTurnBatchStart(firstAsst);
        const candidateSpan = mesId - candidateStart + 1;
        const fitsTurnCount = activeGroup.assistantMesIds.length < maxAsstPerChunk;
        const fitsWindowCap = (
            candidateSpan <= maxMessageSpan
            && (candidateSpan + clampedWindow) <= BACKFILL_MAX_MULTI_TURN_WINDOW_CAP
        );
        const contiguousUnextracted = !hasExtractedBetween(prevAsst, mesId);

        if (fitsTurnCount && fitsWindowCap && contiguousUnextracted) {
            activeGroup.assistantMesIds.push(mesId);
        } else {
            finalizeGroup(activeGroup);
            activeGroup = { assistantMesIds: [mesId] };
        }
    }
    finalizeGroup(activeGroup);

    const plan = {
        hasCoverageStats: true,
        extractedTurnCount,
        firstExtractedMesId,
        lastExtractedMesId,
        substantiveAssistantCount: substantiveAssistantMesIds.length,
        unindexedMesIds,
        unindexedCount: unindexedMesIds.length,
        hasUnindexed: unindexedMesIds.length > 0,
        chunks,
        batchCount: chunks.length,
        hintText: '',
        confirmText: '',
    };
    plan.hintText = formatEpisodicPreflightHint(plan);
    plan.confirmText = formatEpisodicBackfillConfirmMessage(plan);
    return plan;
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

function formatEpisodicBackfillProgress(chunkIndex, totalChunks, chunk) {
    const idx = Math.max(0, Math.floor(Number(chunkIndex) || 0));
    const total = Math.max(1, Math.floor(Number(totalChunks) || 1));
    const startTurn = Math.max(1, Math.floor(Number(chunk?.firstAssistantMesId ?? chunk?.targetMesId ?? 0)) + 1);
    const endTurn = Math.max(startTurn, Math.floor(Number(chunk?.targetMesId ?? 0)) + 1);
    const turnPart = startTurn === endTurn
        ? `turn ${startTurn}`
        : `turns ${startTurn}\u2013${endTurn}`;
    return `Backfilling batch ${idx + 1}/${total} (${turnPart})...`;
}

function getBackfillPreflightError(ctx = getStContext(), settings = getSettings()) {
    if (extensionDisabled || !settings?.enabled) {
        return 'RavenVault is paused \u2014 resume RavenVault before backfilling earlier messages.';
    }
    if (!settings?.enableEpisodicMemory || !canUseEpisodicMemory()) {
        return 'Episodic Chat Memory is disabled \u2014 enable Episodic Chat Memory before backfilling earlier messages.';
    }
    if (!serverPluginAvailable) {
        return 'Server plugin unavailable \u2014 reconnect before backfilling earlier messages.';
    }
    const lineage = extractChatLineageAndPresence(ctx);
    if (!hasActiveChatLineage(lineage)) {
        return 'Open a chat before backfilling earlier messages.';
    }
    if (settings.compilerSource === 'custom') {
        if (!String(settings.compilerApiUrl ?? '').trim()) {
            return 'Set a custom API URL in AI Wiki Builder before backfilling earlier messages.';
        }
        return '';
    }
    const hasGenFn = typeof ctx?.generateRaw === 'function';
    const onlineStatus = getCompilerOnlineStatus(ctx);
    if (!hasGenFn || onlineStatus === 'no_connection') {
        return 'No active AI connection \u2014 connect an API in SillyTavern or set a custom endpoint in AI Wiki Builder before backfilling.';
    }
    return '';
}

function isDrawerBackfillConfirmOpen() {
    const root = drawerBackfillConfirmRefs?.root || getById('ravenvault_drawer_backfill_confirm');
    return Boolean(root && !root.hidden);
}

function closeDrawerBackfillConfirm({ restoreFocus = false } = {}) {
    const closeSeq = ++drawerBackfillConfirmSeq;
    const returnFocusTo = pendingDrawerBackfillConfirm?.returnFocusTo ?? null;
    pendingDrawerBackfillConfirm = null;
    const root = drawerBackfillConfirmRefs?.root || getById('ravenvault_drawer_backfill_confirm');
    setElementHidden(root, true);
    if (
        restoreFocus
        && typeof returnFocusTo?.focus === 'function'
        && drawerBackfillConfirmSeq === closeSeq
    ) {
        returnFocusTo.focus();
    }
}

function openDrawerBackfillConfirm({ message = '', returnFocusTo = null, onConfirm = null } = {}) {
    closeDrawerBackfillConfirm({ restoreFocus: false });
    drawerBackfillConfirmSeq += 1;
    const backfillBtn = getById('ravenvault_backfill_btn');
    pendingDrawerBackfillConfirm = {
        returnFocusTo: returnFocusTo || backfillBtn,
        onConfirm: typeof onConfirm === 'function' ? onConfirm : null,
    };
    const root = drawerBackfillConfirmRefs?.root || getById('ravenvault_drawer_backfill_confirm');
    const msgEl = drawerBackfillConfirmRefs?.messageEl || getById('ravenvault_drawer_backfill_confirm_msg');
    const noBtn = drawerBackfillConfirmRefs?.actionMap?.get('ravenvault_drawer_backfill_confirm_no_btn')
        || getById('ravenvault_drawer_backfill_confirm_no_btn');
    if (msgEl) {
        msgEl.textContent = String(message ?? '');
    }
    if (root) {
        root.setAttribute?.('data-tone', 'accent');
        if (root.dataset) root.dataset.tone = 'accent';
        setElementHidden(root, false);
    }
    noBtn?.focus?.();
}

function buildPreflightViewModel(plan) {
    if (!plan || !plan.hasUnindexed || !plan.hintText) {
        return { visible: false, hintText: '', tone: 'accent' };
    }
    return {
        visible: true,
        hintText: plan.hintText,
        tone: 'accent',
    };
}

function syncDrawerEpisodicPreflightUi(plan = null) {
    const settings = getSettings();
    const canShow = Boolean(
        !extensionDisabled
        && canUseEpisodicMemory()
        && settings.enabled
        && settings.enableEpisodicMemory
        && serverPluginAvailable,
    );
    const vm = canShow ? buildPreflightViewModel(plan) : { visible: false, hintText: '', tone: 'accent' };
    const preflightEl = getById('ravenvault_episodic_preflight');
    const hintEl = getById('ravenvault_episodic_preflight_hint');
    if (hintEl) {
        hintEl.textContent = vm.visible ? vm.hintText : '';
        hintEl.setAttribute?.('data-tone', vm.tone);
        if (hintEl.dataset) hintEl.dataset.tone = vm.tone;
    }
    if (!vm.visible && isDrawerBackfillConfirmOpen()) {
        closeDrawerBackfillConfirm({ restoreFocus: false });
    }
    const showContainer = Boolean(canShow && (vm.visible || isEpisodicBackfillRunning));
    setElementHidden(preflightEl, !showContainer);

    if (typeof activeModalEpisodicPreflightSync === 'function') {
        activeModalEpisodicPreflightSync(vm);
    }
}

function syncEpisodicOperationBusyUi() {
    const isConsolidateBusy = Boolean(isConsolidationRunning);
    const isBackfillBusy = Boolean(isEpisodicBackfillRunning);
    const isAnyBusy = isConsolidateBusy || isBackfillBusy;
    const activeOp = isBackfillBusy ? 'backfill' : (isConsolidateBusy ? 'consolidate' : '');
    const activityMsg = isBackfillBusy
        ? (activeBackfillBusyMessage || 'Backfilling earlier messages...')
        : (isConsolidateBusy ? (activeConsolidationBusyMessage || 'Running Memory Sleep...') : '');

    const activeElBefore = typeof document !== 'undefined' ? document.activeElement : null;

    if (isAnyBusy && isDrawerBackfillConfirmOpen()) {
        closeDrawerBackfillConfirm({ restoreFocus: false });
    }

    const drawerCard = getById('ravenvault_episodic_card');
    drawerCard?.setAttribute?.('aria-busy', isAnyBusy ? 'true' : 'false');
    const drawerBox = getById('ravenvault_episodic_box');
    drawerBox?.setAttribute?.('aria-busy', isAnyBusy ? 'true' : 'false');

    const consolidateBtn = getById('ravenvault_consolidate_btn');
    if (consolidateBtn) {
        if ('disabled' in consolidateBtn) consolidateBtn.disabled = isAnyBusy;
        consolidateBtn.setAttribute?.('aria-disabled', isAnyBusy ? 'true' : 'false');
        consolidateBtn.setAttribute?.('aria-busy', isConsolidateBusy ? 'true' : 'false');
        consolidateBtn.classList?.toggle?.('is-disabled', isAnyBusy);
        consolidateBtn.classList?.toggle?.('ravenvault-btn-disabled', isAnyBusy);
        const iconEl = consolidateBtn.querySelector?.('i');
        if (iconEl) {
            iconEl.classList?.toggle?.('fa-moon', !isConsolidateBusy);
            iconEl.classList?.toggle?.('fa-spinner', isConsolidateBusy);
            iconEl.classList?.toggle?.('fa-spin', isConsolidateBusy);
        }
    }

    const backfillBtn = getById('ravenvault_backfill_btn');
    if (backfillBtn) {
        if ('disabled' in backfillBtn) backfillBtn.disabled = isAnyBusy;
        backfillBtn.setAttribute?.('aria-disabled', isAnyBusy ? 'true' : 'false');
        backfillBtn.setAttribute?.('aria-busy', isBackfillBusy ? 'true' : 'false');
        backfillBtn.classList?.toggle?.('is-disabled', isAnyBusy);
        backfillBtn.classList?.toggle?.('ravenvault-btn-disabled', isAnyBusy);
        const bfIcon = backfillBtn.querySelector?.('i');
        if (bfIcon) {
            bfIcon.classList?.toggle?.('fa-layer-group', !isBackfillBusy);
            bfIcon.classList?.toggle?.('fa-spinner', isBackfillBusy);
            bfIcon.classList?.toggle?.('fa-spin', isBackfillBusy);
        }
    }

    const cancelConsolidateBtn = getById('ravenvault_cancel_consolidate_btn');
    setElementHidden(cancelConsolidateBtn, !isConsolidateBusy);
    if (cancelConsolidateBtn) {
        if ('disabled' in cancelConsolidateBtn) cancelConsolidateBtn.disabled = false;
        cancelConsolidateBtn.setAttribute?.('aria-disabled', 'false');
    }

    const cancelBackfillBtn = getById('ravenvault_cancel_backfill_btn');
    setElementHidden(cancelBackfillBtn, !isBackfillBusy);
    if (cancelBackfillBtn) {
        if ('disabled' in cancelBackfillBtn) cancelBackfillBtn.disabled = false;
        cancelBackfillBtn.setAttribute?.('aria-disabled', 'false');
    }

    const preflightEl = getById('ravenvault_episodic_preflight');
    if (preflightEl && isBackfillBusy) {
        setElementHidden(preflightEl, false);
    } else if (preflightEl && !isBackfillBusy) {
        const hasPlan = Boolean(cachedEpisodicBackfillPlan?.plan?.hasUnindexed);
        const s = getSettings();
        const showPreflight = Boolean(
            hasPlan && !extensionDisabled && canUseEpisodicMemory() && s.enabled && s.enableEpisodicMemory && serverPluginAvailable,
        );
        setElementHidden(preflightEl, !showPreflight);
    }

    setActivityStripEl(getById('ravenvault_drawer_episodic_activity'), activityMsg);

    if (typeof activeModalEpisodicBusySync === 'function') {
        activeModalEpisodicBusySync(isAnyBusy, activityMsg, { operation: activeOp || 'consolidate' });
    }

    if (!isAnyBusy) {
        if (activeElBefore && activeElBefore === cancelBackfillBtn) {
            const nextTarget = (backfillBtn && !preflightEl?.hidden && !backfillBtn.disabled)
                ? backfillBtn
                : getById('ravenvault_episodic_inspect_btn');
            nextTarget?.focus?.();
        } else if (activeElBefore && activeElBefore === cancelConsolidateBtn) {
            consolidateBtn?.focus?.();
        }
    }
}

function syncConsolidationBusyUi(busy, msg = '') {
    const isBusy = Boolean(busy);
    activeConsolidationBusyMessage = isBusy ? (String(msg ?? '').trim() || 'Running Memory Sleep...') : '';
    syncEpisodicOperationBusyUi();
}

function updateEpisodicDrawerUi(enabled = getSettings().enableEpisodicMemory) {
    const settings = getSettings();
    const episodicSupported = canUseEpisodicMemory();
    const isEnabled = Boolean(enabled && episodicSupported);
    setElementHidden(getById('ravenvault_episodic_card'), !episodicSupported);
    const toggleEl = getById('ravenvault_episodic_enabled');
    if (toggleEl) {
        toggleEl.checked = isEnabled;
        if ('disabled' in toggleEl) toggleEl.disabled = !episodicSupported;
    }
    setElementHidden(getById('ravenvault_episodic_card_actions'), !isEnabled);
    setElementHidden(getById('ravenvault_episodic_box'), !isEnabled);
    const windowEl = getById('ravenvault_episodic_window');
    if (windowEl) {
        windowEl.value = String(settings.episodicWindowSize);
    }
    const intervalEl = getById('ravenvault_episodic_extract_interval');
    if (intervalEl) {
        intervalEl.value = String(settings.episodicExtractInterval);
    }
    const budgetEl = getById('ravenvault_episodic_budget_pct');
    if (budgetEl) {
        budgetEl.value = String(settings.episodicBudgetPct);
    }
    const autoSleepEl = getById('ravenvault_episodic_auto_sleep_turns');
    if (autoSleepEl) {
        autoSleepEl.value = String(settings.episodicAutoConsolidateTurns);
    }
    if (!isEnabled) {
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        closeDrawerBackfillConfirm({ restoreFocus: false });
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus(
            settings.enableEpisodicMemory && !settings.enabled
                ? 'Episodic memory paused.'
                : 'Off by default \u00B7 Tracks scene facts and plot threads per chat.',
            'neutral',
        );
    } else if (!settings.enabled) {
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        closeDrawerBackfillConfirm({ restoreFocus: false });
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Episodic memory paused.', 'neutral');
    }
}

export async function refreshEpisodicStatusReadout(
    context = getStContext(),
    {
        skipPendingBatchRecovery = false,
        preserveStatusText = '',
        preserveStatusState = 'neutral',
    } = {},
) {
    const reqSeq = ++episodicStatusRequestSeq;
    const settings = getSettings();
    if (extensionDisabled || !settings.enableEpisodicMemory || !canUseEpisodicMemory()) {
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus(
            'Off by default \u00B7 Tracks scene facts and plot threads per chat.',
            'neutral',
        );
        return null;
    }
    if (!settings.enabled) {
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Episodic memory paused.', 'neutral');
        return null;
    }
    if (!serverPluginAvailable) {
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Server plugin unavailable.', 'warning');
        return null;
    }
    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Open a chat to track episodic memory.', 'neutral');
        return null;
    }
    const expectedChatKey = getChatLineageKey(lineage);
    try {
        const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                scopeKey: lineage.scopeKey,
                mainChat: lineage.mainChat,
                chatId: lineage.chatId,
                chatIntegrity: lineage.chatIntegrity,
                chatName: lineage.chatName,
                headMesId: lineage.headMesId,
                activeSwipes: lineage.activeSwipes,
                currentTick: lineage.currentTick,
                includeCausalChains: false,
            }),
        });
        if (!resp?.ok) {
            const rawText = await resp.text().catch(() => '');
            if (reqSeq !== episodicStatusRequestSeq || (expectedChatKey && getCurrentEpisodicChatKey() !== expectedChatKey)) {
                return null;
            }
            cachedEpisodicInspectStats = null;
            cachedEpisodicBackfillPlan = null;
            syncDrawerEpisodicPreflightUi(null);
            setDrawerEpisodicStatus(
                formatPluginHttpError(resp?.status, rawText, {
                    endpoint: '/episodic/inspect',
                    pluginConnected: serverPluginAvailable,
                }),
                'warning',
            );
            return null;
        }
        const data = await resp.json();
        const postSettings = getSettings();
        if (extensionDisabled || !postSettings.enabled || !postSettings.enableEpisodicMemory) return null;
        if (expectedChatKey && getCurrentEpisodicChatKey() !== expectedChatKey) return null;
        const liveCtxNow = getStContext() || context;
        if (expectedChatKey && data?.stats && 'lastExtractedMesId' in data.stats) {
            const intervalNow = clampInt(postSettings.episodicExtractInterval, 1, 8, 1);
            const forceRecoverPostDelete = !skipPendingBatchRecovery
                && pendingPostDeleteBatchChats.delete(expectedChatKey);
            reconcilePendingBatchWithChat(
                expectedChatKey,
                liveCtxNow?.chat,
                data.stats.lastExtractedMesId,
                {
                    allowRecoveryFromLastExtracted: !skipPendingBatchRecovery
                        && (intervalNow > 1 || forceRecoverPostDelete),
                    ...(skipPendingBatchRecovery ? { markQueuedByBatcher: false } : {}),
                },
            );
        }
        if (reqSeq !== episodicStatusRequestSeq) return data;
        const plan = computeEpisodicBackfillPlan(liveCtxNow?.chat, data?.stats ?? null, {
            windowSize: postSettings.episodicWindowSize,
        });
        cachedEpisodicInspectStats = { chatKey: expectedChatKey, stats: data?.stats ?? null };
        cachedEpisodicBackfillPlan = { chatKey: expectedChatKey, plan };
        syncDrawerEpisodicPreflightUi(plan);

        if (preserveStatusText) {
            setDrawerEpisodicStatus(preserveStatusText, preserveStatusState);
        } else {
            const activeCount = Number(data?.stats?.activeEdges ?? data?.activeEdges?.length ?? 0) || 0;
            const openThreads = Number(data?.stats?.openThreads ?? 0) || 0;
            const supersededCount = Number(data?.stats?.supersededEdges ?? data?.supersededEdges?.length ?? 0) || 0;
            setDrawerEpisodicStatus(
                `Ledger active: ${activeCount} ${activeCount === 1 ? 'fact' : 'facts'}, ${openThreads} open ${openThreads === 1 ? 'thread' : 'threads'}, ${supersededCount} superseded.`,
                activeCount > 0 ? 'ready' : 'neutral',
            );
        }
        return data;
    } catch (err) {
        const liveSettings = getSettings();
        if (
            reqSeq === episodicStatusRequestSeq
            && !extensionDisabled
            && liveSettings.enabled
            && liveSettings.enableEpisodicMemory
            && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey)
        ) {
            cachedEpisodicInspectStats = null;
            cachedEpisodicBackfillPlan = null;
            syncDrawerEpisodicPreflightUi(null);
            setDrawerEpisodicStatus(`Episodic status unavailable: ${err?.message || 'Unknown error'}`, 'warning');
        }
        return null;
    }
}

function enqueueSerializedEpisodicSync(taskFn) {
    const capturedEpoch = episodicSyncEpoch;
    const run = async () => {
        if (extensionDisabled || capturedEpoch !== episodicSyncEpoch) {
            return null;
        }
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        activeEpisodicSyncController = ctrl;
        try {
            return await taskFn({ signal: ctrl?.signal ?? undefined, epoch: capturedEpoch });
        } catch (err) {
            if (isAbortError(err)) {
                return null;
            }
            throw err;
        } finally {
            if (activeEpisodicSyncController === ctrl) {
                activeEpisodicSyncController = null;
            }
        }
    };
    const next = episodicSyncQueue.then(run, run);
    episodicSyncQueue = next.catch(() => null);
    return next;
}

export async function syncEpisodicBranchState(
    context = getStContext(),
    { pruneBeyondHead = false, swipeOnly = false, mesId = null, swipeId = null } = {},
) {
    const settings = getSettings();
    if (extensionDisabled || !settings.enabled || !settings.enableEpisodicMemory || !serverPluginAvailable) {
        return null;
    }
    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        return null;
    }
    const capturedChatKey = getChatLineageKey(lineage);
    const hasSwipeTarget = (
        swipeOnly === true
        && mesId !== null
        && mesId !== undefined
        && mesId !== ''
        && typeof mesId !== 'boolean'
        && Number.isFinite(Number(mesId))
        && Number(mesId) >= 0
        && swipeId !== null
        && swipeId !== undefined
        && swipeId !== ''
        && typeof swipeId !== 'boolean'
        && Number.isFinite(Number(swipeId))
        && Number(swipeId) >= 0
    );

    const payload = hasSwipeTarget
        ? {
            scopeKey: lineage.scopeKey,
            mainChat: lineage.mainChat,
            chatId: lineage.chatId,
            chatIntegrity: lineage.chatIntegrity,
            chatName: lineage.chatName,
            headMesId: lineage.headMesId,
            activeSwipes: lineage.activeSwipes,
            currentTick: lineage.currentTick,
            messageHashes: lineage.messageHashes,
            swipeOnly: true,
            mesId: Math.floor(Number(mesId)),
            swipeId: Math.floor(Number(swipeId)),
        }
        : {
            scopeKey: lineage.scopeKey,
            mainChat: lineage.mainChat,
            chatId: lineage.chatId,
            chatIntegrity: lineage.chatIntegrity,
            chatName: lineage.chatName,
            headMesId: lineage.headMesId,
            activeSwipes: lineage.activeSwipes,
            currentTick: lineage.currentTick,
            messageHashes: lineage.messageHashes,
            ...(pruneBeyondHead === true ? { pruneBeyondHead: true } : {}),
        };

    return enqueueSerializedEpisodicSync(async ({ signal, epoch }) => {
        const liveSettings = getSettings();
        if (extensionDisabled || !liveSettings.enabled || !liveSettings.enableEpisodicMemory || !serverPluginAvailable) {
            return null;
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/sync-state`, {
                method: 'POST',
                headers: getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify(payload),
            });
            if (signal?.aborted || epoch !== episodicSyncEpoch) {
                return null;
            }
            if (!resp?.ok) {
                return null;
            }
            const data = await resp.json();
            if (signal?.aborted || epoch !== episodicSyncEpoch) {
                return null;
            }
            const liveCtx = getStContext();
            if (getChatLineageKey(extractChatLineageAndPresence(liveCtx)) === capturedChatKey) {
                void refreshEpisodicStatusReadout(liveCtx);
                if (typeof activeModalEpisodicRefresh === 'function') {
                    void activeModalEpisodicRefresh();
                }
            }
            return data;
        } catch (err) {
            if (isAbortError(err)) {
                return null;
            }
            console.warn('[RavenVault] Episodic sync-state failed:', err);
            return null;
        }
    });
}

export async function deleteEpisodicSwipe(
    context = getStContext(),
    { mesId, deletedSwipeId, newActiveSwipeId = null } = {},
) {
    const settings = getSettings();
    if (extensionDisabled || !settings.enabled || !settings.enableEpisodicMemory || !serverPluginAvailable) {
        return null;
    }
    const parsedMesId = (
        mesId !== null && mesId !== undefined && mesId !== '' && typeof mesId !== 'boolean' && Number.isFinite(Number(mesId))
    ) ? Math.floor(Number(mesId)) : -1;
    const parsedDeletedSwipe = (
        deletedSwipeId !== null && deletedSwipeId !== undefined && deletedSwipeId !== '' && typeof deletedSwipeId !== 'boolean' && Number.isFinite(Number(deletedSwipeId))
    ) ? Math.floor(Number(deletedSwipeId)) : -1;
    if (parsedMesId < 0 || parsedDeletedSwipe < 0) {
        return null;
    }
    const parsedNewActiveSwipe = (
        newActiveSwipeId !== null
        && newActiveSwipeId !== undefined
        && newActiveSwipeId !== ''
        && typeof newActiveSwipeId !== 'boolean'
        && Number.isFinite(Number(newActiveSwipeId))
        && Number(newActiveSwipeId) >= 0
    ) ? Math.floor(Number(newActiveSwipeId)) : null;

    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        return null;
    }
    const capturedChatKey = getChatLineageKey(lineage);
    const payload = {
        scopeKey: lineage.scopeKey,
        mainChat: lineage.mainChat,
        chatId: lineage.chatId,
        chatIntegrity: lineage.chatIntegrity,
        chatName: lineage.chatName,
        headMesId: lineage.headMesId,
        activeSwipes: lineage.activeSwipes,
        currentTick: lineage.currentTick,
        messageHashes: lineage.messageHashes,
        mesId: parsedMesId,
        deletedSwipeId: parsedDeletedSwipe,
        ...(parsedNewActiveSwipe !== null ? { newActiveSwipeId: parsedNewActiveSwipe } : {}),
    };

    return enqueueSerializedEpisodicSync(async ({ signal, epoch }) => {
        const liveSettings = getSettings();
        if (extensionDisabled || !liveSettings.enabled || !liveSettings.enableEpisodicMemory || !serverPluginAvailable) {
            return null;
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/swipe-delete`, {
                method: 'POST',
                headers: getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify(payload),
            });
            if (signal?.aborted || epoch !== episodicSyncEpoch) {
                return null;
            }
            if (!resp?.ok) {
                return null;
            }
            const data = await resp.json();
            if (signal?.aborted || epoch !== episodicSyncEpoch) {
                return null;
            }
            const liveCtx = getStContext();
            if (getChatLineageKey(extractChatLineageAndPresence(liveCtx)) === capturedChatKey) {
                void refreshEpisodicStatusReadout(liveCtx);
                if (typeof activeModalEpisodicRefresh === 'function') {
                    void activeModalEpisodicRefresh();
                }
            }
            return data;
        } catch (err) {
            if (isAbortError(err)) {
                return null;
            }
            console.warn('[RavenVault] Episodic swipe-delete failed:', err);
            return null;
        }
    });
}

function formatMemorySleepCompletion(data, { dryRun = false, auto = false } = {}) {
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

async function runBackgroundAutoMemorySleep(expectedChatKey) {
    if (extensionDisabled || isConsolidationRunning || isEpisodicBackfillRunning) return null;
    const liveSettings = getSettings();
    if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory || !serverPluginAvailable) {
        return null;
    }
    const ctx = getStContext();
    const activeChatKey = getCurrentEpisodicChatKey(ctx);
    if (!activeChatKey || (expectedChatKey && activeChatKey !== expectedChatKey)) {
        return null;
    }
    const isStillTargetChat = () => {
        const s = getSettings();
        return Boolean(
            !extensionDisabled
            && s.enabled
            && s.enableEpisodicMemory
            && getCurrentEpisodicChatKey() === activeChatKey,
        );
    };

    const signal = startConsolidateAbortSignal();
    isConsolidationRunning = true;
    episodicStatusRequestSeq += 1;
    syncConsolidationBusyUi(true, 'Running automatic Memory Sleep (no AI calls)...');
    try {
        const data = await runMemorySleepConsolidation({
            mode: 'deterministic',
            dryRun: false,
            onProgress: (msg) => {
                if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
            },
            setStatus: (msg, state) => {
                if (isStillTargetChat()) setDrawerEpisodicStatus(msg, state);
            },
            signal,
        });
        if (signal?.aborted || !data || data.ok === false || data.skipped) {
            resetPausedDrawerEpisodicStatusIfCurrentChat(activeChatKey);
            return null;
        }
        const updatedFiles = Array.isArray(data?.updatedFiles)
            ? data.updatedFiles
            : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
        const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data, { auto: true });
        const sameChatNow = isStillTargetChat();
        if (sameChatNow) {
            setDrawerEpisodicStatus(doneMsg, doneTone);
            void refreshEpisodicStatusReadout(getStContext(), {
                skipPendingBatchRecovery: true,
                preserveStatusText: doneMsg,
                preserveStatusState: doneTone,
            });
        } else {
            resetPausedDrawerEpisodicStatusIfCurrentChat(activeChatKey);
        }
        if (hasModifiedConsolidationPages(data)) {
            if (sameChatNow && typeof activeModalConsolidationSync === 'function') {
                await activeModalConsolidationSync({ updatedFiles });
            } else {
                await refreshVaultDropdown();
            }
        }
        if (sameChatNow && typeof activeModalEpisodicRefresh === 'function') {
            void activeModalEpisodicRefresh();
        }
        return data;
    } catch (err) {
        if (isAbortError(err)) {
            if (isStillTargetChat()) {
                episodicStatusRequestSeq += 1;
                setDrawerEpisodicStatus('Auto Memory Sleep cancelled.', 'warning');
            } else {
                resetPausedDrawerEpisodicStatusIfCurrentChat(activeChatKey);
            }
            return null;
        }
        console.warn('[RavenVault] Automatic Memory Sleep failed:', err);
        if (isStillTargetChat()) {
            episodicStatusRequestSeq += 1;
            setDrawerEpisodicStatus(`Auto Memory Sleep skipped: ${err?.message || 'Unknown error'}`, 'warning');
        } else {
            resetPausedDrawerEpisodicStatusIfCurrentChat(activeChatKey);
        }
        return null;
    } finally {
        clearConsolidateAbortSignal(signal);
        isConsolidationRunning = false;
        syncConsolidationBusyUi(false);
    }
}

export async function enqueuePostTurnEpisodicExtraction(
    context = getStContext(),
    {
        targetMesId = null,
        batchStartMesId = null,
        batchTurnCount = 1,
        allowUserMessage = false,
        isEdit = false,
        externalSignal = undefined,
        suppressAutoSleep = false,
        suppressStatusOverwrite = false,
        suppressPendingBatchSync = false,
        throwOnError = false,
    } = {},
) {
    const settings = getSettings();
    if (extensionDisabled || !settings.enabled || !settings.enableEpisodicMemory || !serverPluginAvailable) {
        return null;
    }
    const rawChat = Array.isArray(context?.chat) ? context.chat : [];
    if (rawChat.length === 0) return null;

    const resolvedMesId = (
        targetMesId !== null
        && targetMesId !== undefined
        && targetMesId !== ''
        && typeof targetMesId !== 'boolean'
        && Number.isFinite(Number(targetMesId))
    ) ? Math.floor(Number(targetMesId)) : (rawChat.length - 1);
    if (resolvedMesId < 0 || resolvedMesId >= rawChat.length) return null;

    const targetMsg = rawChat[resolvedMesId];
    if (!targetMsg || targetMsg.is_system || targetMsg.extra?.is_quiet || hasMessageErrorFlag(targetMsg)) {
        return null;
    }
    if (!allowUserMessage && targetMsg.is_user) {
        return null;
    }
    const targetIsSkippable = isSkippableEpisodicTurnText(targetMsg.mes);
    if (targetIsSkippable && !isEdit) {
        return null;
    }

    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        return null;
    }

    const chatKey = getChatLineageKey(lineage);
    const initialLiveChatKey = getCurrentEpisodicChatKey();
    const expectedLiveChatKey = initialLiveChatKey || chatKey;
    const windowSize = settings.episodicWindowSize;
    const effectiveBatchStartMesId = (
        !isEdit
        && batchStartMesId !== null
        && batchStartMesId !== undefined
        && Number.isFinite(Number(batchStartMesId))
        && Math.floor(Number(batchStartMesId)) >= 0
        && Math.floor(Number(batchStartMesId)) < resolvedMesId
    )
        ? Math.floor(Number(batchStartMesId))
        : null;
    const baseKeepAnchor = effectiveBatchStartMesId !== null ? effectiveBatchStartMesId : resolvedMesId;
    const keepFrom = Math.max(0, baseKeepAnchor - Math.max(windowSize * 3, 24));
    const chatMessages = rawChat.slice(0, resolvedMesId + 1).map((m, idx) => {
        if (
            !m
            || idx < keepFrom
            || m.is_system
            || m.extra?.is_quiet
            || hasMessageErrorFlag(m)
            || (idx !== resolvedMesId && isSkippableEpisodicTurnText(m.mes))
        ) {
            return { name: '', is_user: false, is_system: true, mes: '', swipe_id: 0 };
        }
        const sw = Number(m.swipe_id ?? 0);
        return {
            name: String(m.name ?? ''),
            is_user: Boolean(m.is_user),
            is_system: false,
            mes: String(m.mes ?? ''),
            swipe_id: Number.isFinite(sw) && sw >= 0 ? Math.floor(sw) : 0,
        };
    });
    const targetSwipeId = lineage.activeSwipes[resolvedMesId] ?? 0;
    const snapshotRangeStart = effectiveBatchStartMesId !== null ? effectiveBatchStartMesId : resolvedMesId;
    const snapshotSwipesByMes = new Map();
    const snapshotHashesByMes = new Map();
    for (let m = snapshotRangeStart; m <= resolvedMesId; m += 1) {
        snapshotSwipesByMes.set(m, lineage.activeSwipes[m] ?? 0);
        if (Array.isArray(lineage.messageHashes) && lineage.messageHashes[m] !== undefined) {
            snapshotHashesByMes.set(m, lineage.messageHashes[m]);
        }
    }
    const extractionTick = Math.max(0, resolvedMesId);
    const capturedActiveCharacter = context?.name2 ?? '';
    const capturedEpoch = episodicSyncEpoch;

    const dedupeKey = `${chatKey}::${resolvedMesId}`;
    if (snapshotRangeStart < resolvedMesId) {
        abortEpisodicExtractionsFor({ chatKey, fromMesId: snapshotRangeStart, toMesId: resolvedMesId });
    } else {
        abortEpisodicExtractionsFor({ chatKey, mesId: resolvedMesId });
    }

    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const linkedExternal = externalSignal ? createLinkedAbortController(externalSignal) : null;
    let removeExternalAbort = null;
    if (linkedExternal?.signal) {
        if (linkedExternal.signal.aborted) {
            ctrl?.abort?.();
        } else {
            const forwardAbort = () => {
                try {
                    ctrl?.abort?.();
                } catch {
                    // Ignore duplicate abort errors.
                }
            };
            linkedExternal.signal.addEventListener?.('abort', forwardAbort, { once: true });
            removeExternalAbort = () => linkedExternal.signal.removeEventListener?.('abort', forwardAbort);
        }
    }
    const controllerEntry = ctrl
        ? {
            chatKey,
            startMesId: snapshotRangeStart,
            endMesId: resolvedMesId,
            ctrl,
            promise: null,
        }
        : null;
    if (controllerEntry) {
        episodicExtractControllers.set(dedupeKey, controllerEntry);
    }
    const signal = ctrl?.signal;

    const isAbortedNow = (extraSignal = undefined) => Boolean(
        extensionDisabled
        || capturedEpoch !== episodicSyncEpoch
        || ctrl?.signal?.aborted
        || externalSignal?.aborted
        || extraSignal?.aborted,
    );
    const isStillSameChat = () => {
        const liveKey = getCurrentEpisodicChatKey();
        if (!liveKey && !initialLiveChatKey) return true;
        return liveKey === expectedLiveChatKey;
    };
    const resolveCommitLineage = () => {
        const liveCandidate = extractChatLineageAndPresence(getStContext() || context);
        if (!hasActiveChatLineage(liveCandidate) || getChatLineageKey(liveCandidate) !== chatKey) {
            return isStillSameChat() ? lineage : null;
        }
        if (liveCandidate.headMesId < resolvedMesId) {
            return null;
        }
        for (let m = snapshotRangeStart; m <= resolvedMesId; m += 1) {
            if ((liveCandidate.activeSwipes[m] ?? 0) !== (snapshotSwipesByMes.get(m) ?? 0)) {
                return null;
            }
            if (
                snapshotHashesByMes.has(m)
                && Array.isArray(liveCandidate.messageHashes)
                && liveCandidate.messageHashes[m] !== snapshotHashesByMes.get(m)
            ) {
                return null;
            }
        }
        return liveCandidate;
    };
    const hasChatLineageDrift = (beforeLin, afterLin) => {
        if (!beforeLin || !afterLin) return false;
        if (beforeLin.headMesId !== afterLin.headMesId) return true;
        if (
            (beforeLin.chatName ?? '') !== (afterLin.chatName ?? '')
            || (beforeLin.mainChat ?? '') !== (afterLin.mainChat ?? '')
            || (beforeLin.chatId ?? '') !== (afterLin.chatId ?? '')
        ) {
            return true;
        }
        const maxHead = Math.max(
            Number.isFinite(Number(beforeLin.headMesId)) ? Math.floor(Number(beforeLin.headMesId)) : -1,
            Number.isFinite(Number(afterLin.headMesId)) ? Math.floor(Number(afterLin.headMesId)) : -1,
        );
        for (let idx = 0; idx <= maxHead; idx += 1) {
            if ((beforeLin.activeSwipes?.[idx] ?? 0) !== (afterLin.activeSwipes?.[idx] ?? 0)) {
                return true;
            }
            if ((beforeLin.messageHashes?.[idx] ?? '') !== (afterLin.messageHashes?.[idx] ?? '')) {
                return true;
            }
        }
        return false;
    };
    const refreshSameChatEpisodicUi = () => {
        if (suppressStatusOverwrite || isAbortedNow()) return;
        const liveCtx = getStContext();
        if (getCurrentEpisodicChatKey(liveCtx) === expectedLiveChatKey) {
            void refreshEpisodicStatusReadout(liveCtx);
            if (typeof activeModalEpisodicRefresh === 'function') {
                void activeModalEpisodicRefresh();
            }
        }
    };
    const postClearTurnFinalizeNow = async (commitSignal, {
        branchId = undefined,
        editSeq = undefined,
        reasonTag = 'empty',
    } = {}) => {
        throwIfAborted(commitSignal, 'Episodic extraction cancelled.');
        const commitLineage = resolveCommitLineage();
        if (!commitLineage) {
            return null;
        }
        const commitIsHeadTurn = resolvedMesId >= commitLineage.headMesId;
        const clearContentSha256 = `clear_${reasonTag}_${fnv1a64Hex(`${resolvedMesId}|${targetSwipeId}|${String(targetMsg.mes ?? '')}`)}`;
        const clearResp = await fetch(`${PLUGIN_BASE}/episodic/extract/finalize`, {
            method: 'POST',
            headers: getRequestHeaders(),
            ...(commitSignal ? { signal: commitSignal } : {}),
            body: JSON.stringify({
                scopeKey: commitLineage.scopeKey,
                mainChat: commitLineage.mainChat,
                chatId: commitLineage.chatId,
                chatIntegrity: commitLineage.chatIntegrity,
                chatName: commitLineage.chatName,
                ...(branchId ? { branchId } : {}),
                headMesId: commitLineage.headMesId,
                activeSwipes: commitLineage.activeSwipes,
                messageHashes: commitLineage.messageHashes,
                targetMesId: resolvedMesId,
                targetSwipeId,
                contentSha256: clearContentSha256,
                ...(commitIsHeadTurn ? { currentTick: extractionTick } : {}),
                ...(editSeq !== undefined ? { editSeq } : {}),
                isEdit: true,
                clearTurn: true,
                rawReply: '{"new_edges":[],"supersede_edges":[],"thread_updates":[]}',
                presentCharacters: commitLineage.presentCharacters,
            }),
        });
        if (!clearResp?.ok) {
            const rawText = await clearResp.text().catch(() => '');
            throw new Error(formatPluginHttpError(clearResp?.status, rawText, {
                endpoint: '/episodic/extract/finalize',
                pluginConnected: serverPluginAvailable,
            }));
        }
        return clearResp.json();
    };
    const runSerializedFastCommit = (commitFn) => enqueueSerializedEpisodicSync(
        async ({ signal: queueSignal, epoch: queueEpoch }) => {
            const linked = createLinkedAbortController(ctrl?.signal, queueSignal);
            try {
                if (queueEpoch !== capturedEpoch || isAbortedNow(linked.signal) || !isStillSameChat()) {
                    return null;
                }
                const live = getSettings();
                if (!live.enabled || !live.enableEpisodicMemory || !serverPluginAvailable) {
                    return null;
                }
                return await commitFn(linked.signal);
            } finally {
                linked.cleanup();
            }
        },
    );
    const sendClearTurnFinalize = (opts = {}) => runSerializedFastCommit(
        commitSignal => postClearTurnFinalizeNow(commitSignal, opts),
    );
    const drainPendingEpisodicSync = async () => {
        while (!isAbortedNow()) {
            const pendingSync = episodicSyncQueue;
            await raceWithAbortSignal(
                pendingSync.catch(() => null),
                signal,
                'Episodic extraction cancelled.',
            );
            if (episodicSyncQueue === pendingSync) {
                break;
            }
        }
    };

    const runExtractionTask = async () => {
    try {
        if (isAbortedNow() || !isStillSameChat()) {
            return null;
        }
        if (isEdit && targetIsSkippable) {
            const clearRes = await sendClearTurnFinalize();
            if (clearRes) {
                refreshSameChatEpisodicUi();
            }
            return clearRes;
        }

        // M3 + M6: Drain any already-queued fast SQLite sync tasks (`sync-state`, `swipe-delete`,
        // prior fast `clearTurn`/`finalize`) BEFORE starting `prepare` / `extract`, WITHOUT holding
        // `episodicSyncQueue` across slow 5-30s LLM inference.
        await drainPendingEpisodicSync();

        if (isAbortedNow() || !isStillSameChat()) {
            return null;
        }
        const liveSettings = getSettings();
        if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory || !serverPluginAvailable) {
            return null;
        }
        const preExtractLineage = resolveCommitLineage();
        if (!preExtractLineage) {
            return null;
        }
        const buildExtractBasePayload = (activeLineage, currentSettings) => {
            const liveCtxNow = getStContext() || context;
            const tiers = resolveActiveTiers(liveCtxNow, { scope: 'all' });
            const vaultId = tiers[0]?.vaultId || '';
            const globalVaultId = tiers.find(t => t.tier === 'global')?.vaultId || '';
            const charVaultId = tiers.find(t => t.tier === 'character' || t.tier === 'group')?.vaultId || '';
            const chatVaultId = tiers.find(t => t.tier === 'chat')?.vaultId || '';
            const isHeadTurn = resolvedMesId >= activeLineage.headMesId;
            const activeCharNow = String(liveCtxNow?.name2 ?? capturedActiveCharacter ?? '');
            return {
                scopeKey: activeLineage.scopeKey,
                mainChat: activeLineage.mainChat,
                chatId: activeLineage.chatId,
                chatIntegrity: activeLineage.chatIntegrity,
                chatName: activeLineage.chatName,
                headMesId: activeLineage.headMesId,
                activeSwipes: activeLineage.activeSwipes,
                messageHashes: activeLineage.messageHashes,
                chatMessages,
                targetMesId: resolvedMesId,
                targetSwipeId,
                ...(effectiveBatchStartMesId !== null ? { batchStartMesId: effectiveBatchStartMesId } : {}),
                windowSize,
                activeCharacter: activeCharNow,
                presentCharacters: activeLineage.presentCharacters,
                characterMode: currentSettings.characterMode,
                tiers,
                externalPath: currentSettings.externalPath,
                ...getEmbedderPayload(currentSettings),
                ...(vaultId ? { vaultId } : {}),
                ...(globalVaultId ? { globalVaultId } : {}),
                ...(charVaultId ? { charVaultId } : {}),
                ...(chatVaultId ? { chatVaultId } : {}),
                ...(isHeadTurn ? { currentTick: extractionTick } : {}),
                ...(isEdit ? { isEdit: true } : {}),
            };
        };
        const basePayload = buildExtractBasePayload(preExtractLineage, liveSettings);

        let result = null;
        if (liveSettings.compilerSource === 'custom' && liveSettings.compilerApiUrl) {
            throwIfAborted(signal, 'Episodic extraction cancelled.');
            let activeCustomBaseLineage = preExtractLineage;
            try {
                const resp = await fetch(`${PLUGIN_BASE}/episodic/extract`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    ...(signal ? { signal } : {}),
                    body: JSON.stringify({
                        ...basePayload,
                        apiBaseUrl: liveSettings.compilerApiUrl,
                    }),
                });
                if (!resp?.ok) {
                    const rawText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp?.status, rawText, {
                        endpoint: '/episodic/extract',
                        compilerApiUrl: liveSettings.compilerApiUrl,
                        pluginConnected: serverPluginAvailable,
                    }));
                }
                result = await resp.json();
                if (
                    result?.skipped === true
                    && result?.skipReason === 'stale_aborted_turn'
                    && !isAbortedNow()
                    && isStillSameChat()
                    && resolveCommitLineage()
                ) {
                    await drainPendingEpisodicSync();
                    const retrySettings = getSettings();
                    const retryLineage = !isAbortedNow() && isStillSameChat() ? resolveCommitLineage() : null;
                    if (
                        retryLineage
                        && retrySettings.enabled
                        && retrySettings.enableEpisodicMemory
                        && serverPluginAvailable
                        && retrySettings.compilerSource === 'custom'
                        && retrySettings.compilerApiUrl
                    ) {
                        throwIfAborted(signal, 'Episodic extraction cancelled.');
                        activeCustomBaseLineage = retryLineage;
                        const retryResp = await fetch(`${PLUGIN_BASE}/episodic/extract`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            ...(signal ? { signal } : {}),
                            body: JSON.stringify({
                                ...buildExtractBasePayload(retryLineage, retrySettings),
                                apiBaseUrl: retrySettings.compilerApiUrl,
                            }),
                        });
                        if (!retryResp?.ok) {
                            const rawText = await retryResp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(retryResp?.status, rawText, {
                                endpoint: '/episodic/extract',
                                compilerApiUrl: retrySettings.compilerApiUrl,
                                pluginConnected: serverPluginAvailable,
                            }));
                        }
                        result = await retryResp.json();
                        if (
                            isEdit
                            && !isAbortedNow()
                            && isStillSameChat()
                            && resolveCommitLineage()
                            && (!result || result.ok === false || (result.skipped === true && result.skipReason === 'stale_aborted_turn'))
                        ) {
                            const clearRes = await sendClearTurnFinalize({ reasonTag: 'custom_stale_retry_aborted' });
                            if (clearRes) {
                                refreshSameChatEpisodicUi();
                            }
                            return clearRes;
                        }
                    }
                }
            } catch (customErr) {
                if (isAbortError(customErr) || isAbortedNow()) {
                    throw customErr;
                }
                if (isEdit) {
                    try {
                        const clearRes = await sendClearTurnFinalize({ reasonTag: 'custom_extract_failed' });
                        if (clearRes) {
                            refreshSameChatEpisodicUi();
                        }
                    } catch (clearErr) {
                        if (!isAbortError(clearErr)) {
                            console.warn('[RavenVault] Failed to clear edited turn facts after custom extract failure:', clearErr);
                        }
                    }
                }
                throw customErr;
            }
            if (!isAbortedNow() && isStillSameChat()) {
                const postExtractLineage = resolveCommitLineage();
                const liveAfterExtract = postExtractLineage || extractChatLineageAndPresence(getStContext() || context);
                if (
                    hasActiveChatLineage(liveAfterExtract)
                    && getChatLineageKey(liveAfterExtract) === chatKey
                    && hasChatLineageDrift(activeCustomBaseLineage, liveAfterExtract)
                ) {
                    await syncEpisodicBranchState(getStContext() || context);
                }
            }
        } else {
            const liveCtxForGen = getStContext() || context;
            const genCtx = typeof liveCtxForGen?.generateRaw === 'function'
                ? liveCtxForGen
                : (typeof context?.generateRaw === 'function' ? context : null);
            const onlineStatus = getCompilerOnlineStatus(liveCtxForGen);
            if (!genCtx || onlineStatus === 'no_connection') {
                if (!isEdit) {
                    if (throwOnError) {
                        throw new Error('No active AI connection \u2014 connect an API in SillyTavern before backfilling.');
                    }
                    return null;
                }
                const clearRes = await sendClearTurnFinalize();
                if (clearRes) {
                    refreshSameChatEpisodicUi();
                }
                if (!suppressStatusOverwrite && !isAbortedNow() && isStillSameChat()) {
                    setDrawerEpisodicStatus(
                        'Cleared prior turn facts (active LLM API offline).',
                        'warning',
                    );
                }
                return clearRes;
            }
            throwIfAborted(signal, 'Episodic extraction cancelled.');
            const prepResp = await fetch(`${PLUGIN_BASE}/episodic/extract/prepare`, {
                method: 'POST',
                headers: getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify(basePayload),
            });
            if (!prepResp?.ok) {
                const rawText = await prepResp.text().catch(() => '');
                throw new Error(formatPluginHttpError(prepResp?.status, rawText, {
                    endpoint: '/episodic/extract/prepare',
                    pluginConnected: serverPluginAvailable,
                }));
            }
            const prep = await prepResp.json();
            let latestPreparedEditSeq = prep?.editSeq;
            if (!prep?.ok || prep.skipped || !prep.userPrompt) {
                if (isEdit && (!prep?.ok || prep.skipReason !== 'already_extracted')) {
                    const clearRes = await sendClearTurnFinalize({
                        branchId: prep?.branchId,
                        editSeq: latestPreparedEditSeq,
                        reasonTag: 'prepare_skipped',
                    });
                    if (clearRes) {
                        refreshSameChatEpisodicUi();
                    }
                    return clearRes;
                }
                return prep;
            }
            throwIfAborted(signal, 'Episodic extraction cancelled.');
            let rawReply;
            try {
                rawReply = await raceWithAbortSignal(
                    runStActiveStructuredGeneration(genCtx, {
                        systemPrompt: prep.systemPrompt || '',
                        prompt: prep.userPrompt || '',
                        responseLength: clampInt(prep.recommendedMaxTokens, 1200, 4096, 1400),
                        trimNames: false,
                        structuredJson: true,
                    }),
                    signal,
                    'Episodic extraction cancelled.',
                );
            } catch (genErr) {
                if (isAbortError(genErr) || isAbortedNow()) {
                    throw genErr;
                }
                if (isEdit) {
                    try {
                        const clearRes = await sendClearTurnFinalize({
                            branchId: prep.branchId,
                            editSeq: latestPreparedEditSeq,
                            reasonTag: 'gen_failed',
                        });
                        if (clearRes) {
                            refreshSameChatEpisodicUi();
                        }
                    } catch (clearErr) {
                        if (!isAbortError(clearErr)) {
                            console.warn('[RavenVault] Failed to clear edited turn facts after generateRaw failure:', clearErr);
                        }
                    }
                }
                throw genErr;
            }
            throwIfAborted(signal, 'Episodic extraction cancelled.');
            const commitStActiveFinalize = (activePrep, activeRawReply, { clearOnHttpReject = true } = {}) =>
                runSerializedFastCommit(async (commitSignal) => {
                    throwIfAborted(commitSignal, 'Episodic extraction cancelled.');
                    const commitLineage = resolveCommitLineage();
                    if (!commitLineage) {
                        return null;
                    }
                    const commitIsHeadTurn = resolvedMesId >= commitLineage.headMesId;
                    const finResp = await fetch(`${PLUGIN_BASE}/episodic/extract/finalize`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        ...(commitSignal ? { signal: commitSignal } : {}),
                        body: JSON.stringify({
                            scopeKey: commitLineage.scopeKey,
                            mainChat: commitLineage.mainChat,
                            chatId: commitLineage.chatId,
                            chatIntegrity: commitLineage.chatIntegrity,
                            chatName: commitLineage.chatName,
                            branchId: activePrep.branchId,
                            headMesId: commitLineage.headMesId,
                            activeSwipes: commitLineage.activeSwipes,
                            messageHashes: commitLineage.messageHashes,
                            targetMesId: activePrep.targetMesId ?? resolvedMesId,
                            targetSwipeId: activePrep.targetSwipeId ?? targetSwipeId,
                            ...(effectiveBatchStartMesId !== null ? {
                                batchStartMesId: activePrep.batchStartMesId ?? effectiveBatchStartMesId,
                                chatMessages,
                            } : {}),
                            contentSha256: activePrep.contentSha256,
                            ...(commitIsHeadTurn ? { currentTick: activePrep.currentTick ?? extractionTick } : {}),
                            ...(activePrep.pruneEpoch !== undefined ? { pruneEpoch: activePrep.pruneEpoch } : {}),
                            ...(activePrep.batchEditWatermark !== undefined
                                ? { batchEditWatermark: activePrep.batchEditWatermark }
                                : {}),
                            ...(activePrep.editSeq !== undefined ? { editSeq: activePrep.editSeq } : {}),
                            ...(isEdit ? { isEdit: true } : {}),
                            promptHandleMap: activePrep?.promptHandleMap ?? null,
                            rawReply: String(activeRawReply ?? ''),
                            presentCharacters: commitLineage.presentCharacters,
                        }),
                    });
                    if (!finResp?.ok) {
                        const rawText = await finResp.text().catch(() => '');
                        if (finResp?.status === 502) {
                            const replyStr = String(activeRawReply ?? '');
                            const firstNonWs = replyStr.trimStart()[0] || '';
                            const safeLeadClass = !firstNonWs
                                ? 'empty'
                                : (firstNonWs === '{' || firstNonWs === '[' || firstNonWs === '`' || firstNonWs === '<'
                                    ? firstNonWs
                                    : 'text');
                            console.warn(
                                '[RavenVault] /episodic/extract/finalize rejected extraction reply (HTTP 502):',
                                {
                                    replyLength: replyStr.length,
                                    leadChar: safeLeadClass,
                                    hasBrace: replyStr.includes('{'),
                                    hasFence: replyStr.includes('```'),
                                    hasThoughtTag: /<(?:\|channel>thought\b|\/?(?:think|thought|thinking|reasoning)>)/i.test(replyStr),
                                    serverError: formatPluginHttpError(finResp?.status, rawText, {
                                        endpoint: '/episodic/extract/finalize',
                                        pluginConnected: serverPluginAvailable,
                                    }),
                                },
                            );
                        }
                        const finErr = new Error(formatPluginHttpError(finResp?.status, rawText, {
                            endpoint: '/episodic/extract/finalize',
                            pluginConnected: serverPluginAvailable,
                        }));
                        if (clearOnHttpReject && isEdit && !isAbortedNow(commitSignal)) {
                            try {
                                const clearRes = await postClearTurnFinalizeNow(commitSignal, {
                                    branchId: activePrep.branchId,
                                    editSeq: activePrep.editSeq,
                                    reasonTag: 'finalize_failed',
                                });
                                if (clearRes) {
                                    refreshSameChatEpisodicUi();
                                }
                            } catch (clearErr) {
                                if (!isAbortError(clearErr)) {
                                    console.warn('[RavenVault] Failed to clear edited turn facts after finalize rejection:', clearErr);
                                }
                            }
                        }
                        throw finErr;
                    }
                    return finResp.json();
                });

            result = await commitStActiveFinalize(prep, rawReply);
            if (
                result?.skipped === true
                && result?.skipReason === 'stale_aborted_turn'
                && !isAbortedNow()
                && isStillSameChat()
                && resolveCommitLineage()
            ) {
                let retryCleared = false;
                try {
                    await drainPendingEpisodicSync();
                    const retrySettings = getSettings();
                    const retryLineage = !isAbortedNow() && isStillSameChat() ? resolveCommitLineage() : null;
                    if (
                        retryLineage
                        && retrySettings.enabled
                        && retrySettings.enableEpisodicMemory
                        && serverPluginAvailable
                    ) {
                        throwIfAborted(signal, 'Episodic extraction cancelled.');
                        const retryPrepResp = await fetch(`${PLUGIN_BASE}/episodic/extract/prepare`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            ...(signal ? { signal } : {}),
                            body: JSON.stringify(buildExtractBasePayload(retryLineage, retrySettings)),
                        });
                        if (!retryPrepResp?.ok) {
                            const rawText = await retryPrepResp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(retryPrepResp?.status, rawText, {
                                endpoint: '/episodic/extract/prepare',
                                pluginConnected: serverPluginAvailable,
                            }));
                        }
                        const retryPrep = await retryPrepResp.json();
                        if (retryPrep?.editSeq !== undefined) {
                            latestPreparedEditSeq = retryPrep.editSeq;
                        }
                        if (!retryPrep?.ok || retryPrep.skipped || !retryPrep.userPrompt) {
                            if (isEdit && (!retryPrep?.ok || retryPrep.skipReason !== 'already_extracted')) {
                                retryCleared = true;
                                const clearRes = await sendClearTurnFinalize({
                                    branchId: retryPrep?.branchId || prep.branchId,
                                    editSeq: latestPreparedEditSeq,
                                    reasonTag: 'stale_retry_prepare_skipped',
                                });
                                if (clearRes) {
                                    refreshSameChatEpisodicUi();
                                }
                                return clearRes;
                            }
                            return retryPrep;
                        }
                        throwIfAborted(signal, 'Episodic extraction cancelled.');
                        let retryRawReply = rawReply;
                        let retryFinalizePrep = {
                            ...retryPrep,
                            promptHandleMap: prep?.promptHandleMap ?? retryPrep?.promptHandleMap ?? null,
                        };
                        if (
                            !retryPrep.contentSha256
                            || retryPrep.contentSha256 !== prep.contentSha256
                            || retryPrep.userPrompt !== prep.userPrompt
                        ) {
                            retryRawReply = await raceWithAbortSignal(
                                runStActiveStructuredGeneration(genCtx, {
                                    systemPrompt: retryPrep.systemPrompt || '',
                                    prompt: retryPrep.userPrompt || '',
                                    responseLength: clampInt(retryPrep.recommendedMaxTokens, 1200, 4096, 1400),
                                    trimNames: false,
                                    structuredJson: true,
                                }),
                                signal,
                                'Episodic extraction cancelled.',
                            );
                            retryFinalizePrep = retryPrep;
                        }
                        throwIfAborted(signal, 'Episodic extraction cancelled.');
                        result = await commitStActiveFinalize(retryFinalizePrep, retryRawReply, { clearOnHttpReject: false });
                        if (
                            isEdit
                            && !isAbortedNow()
                            && isStillSameChat()
                            && resolveCommitLineage()
                            && (!result || result.ok === false || (result.skipped === true && result.skipReason === 'stale_aborted_turn'))
                        ) {
                            retryCleared = true;
                            const clearRes = await sendClearTurnFinalize({
                                branchId: retryPrep.branchId || prep.branchId,
                                editSeq: latestPreparedEditSeq,
                                reasonTag: 'stale_retry_aborted',
                            });
                            if (clearRes) {
                                refreshSameChatEpisodicUi();
                            }
                            return clearRes;
                        }
                    }
                } catch (retryErr) {
                    if (isAbortError(retryErr) || isAbortedNow()) {
                        throw retryErr;
                    }
                    if (isEdit && !retryCleared) {
                        try {
                            const clearRes = await sendClearTurnFinalize({
                                branchId: prep.branchId,
                                editSeq: latestPreparedEditSeq,
                                reasonTag: 'stale_retry_failed',
                            });
                            if (clearRes) {
                                refreshSameChatEpisodicUi();
                            }
                        } catch (clearErr) {
                            if (!isAbortError(clearErr)) {
                                console.warn('[RavenVault] Failed to clear edited turn facts after stale retry failure:', clearErr);
                            }
                        }
                    }
                    throw retryErr;
                }
            }
            if (!result) {
                return null;
            }
        }

        if (isAbortedNow()) return null;
        if (!suppressStatusOverwrite) {
            refreshSameChatEpisodicUi();
        }

        if (!isEdit && !suppressPendingBatchSync && result && result.ok !== false && result?.skipReason !== 'stale_aborted_turn' && result?.skipReason !== 'superseded_by_newer_edit') {
            if (chatKey) {
                const liveChatAfter = Array.isArray((getStContext() || context)?.chat)
                    ? (getStContext() || context).chat
                    : rawChat;
                const prevBatch = episodicPendingBatchByChat.get(chatKey);
                const nextLast = (!prevBatch || prevBatch.lastExtractedMesId === null || resolvedMesId >= prevBatch.lastExtractedMesId)
                    ? resolvedMesId
                    : prevBatch.lastExtractedMesId;
                const intervalAfter = clampInt(getSettings().episodicExtractInterval, 1, 8, 1);
                reconcilePendingBatchWithChat(
                    chatKey,
                    liveChatAfter,
                    nextLast,
                    { allowRecoveryFromLastExtracted: intervalAfter > 1, markQueuedByBatcher: false },
                );
            }
        }

        if (!isEdit && !suppressAutoSleep && result && result.ok !== false && !result.skipped) {
            const postSettings = getSettings();
            const autoInterval = clampInt(postSettings.episodicAutoConsolidateTurns, 0, 200, 0);
            if (autoInterval > 0 && !extensionDisabled && postSettings.enabled && postSettings.enableEpisodicMemory) {
                if (isStillSameChat()) {
                    if (episodicTurnCountsByChat.size > 100 && !episodicTurnCountsByChat.has(chatKey)) {
                        const firstKey = episodicTurnCountsByChat.keys().next().value;
                        if (firstKey !== undefined) episodicTurnCountsByChat.delete(firstKey);
                    }
                    const turnStep = Math.max(1, Math.floor(Number(batchTurnCount) || 1));
                    const nextCount = (episodicTurnCountsByChat.get(chatKey) || 0) + turnStep;
                    episodicTurnCountsByChat.set(chatKey, nextCount);
                    if (nextCount >= autoInterval && !isConsolidationRunning && !isEpisodicBackfillRunning) {
                        episodicTurnCountsByChat.set(chatKey, 0);
                        void runBackgroundAutoMemorySleep(expectedLiveChatKey);
                    }
                }
            }
        }
        return result;
    } catch (err) {
        if (isAbortError(err) || isAbortedNow()) {
            if (throwOnError) {
                throw isAbortError(err) ? err : createAbortError('Episodic extraction cancelled.');
            }
            return null;
        }
        console.warn('[RavenVault] Post-turn episodic extraction failed:', err);
        const postSettings = getSettings();
        if (
            !suppressStatusOverwrite
            && !extensionDisabled
            && postSettings.enabled
            && postSettings.enableEpisodicMemory
            && isStillSameChat()
        ) {
            setDrawerEpisodicStatus(`Last extraction skipped: ${err?.message || 'Unknown error'}`, 'warning');
        }
        if (throwOnError) {
            throw err;
        }
        return null;
    } finally {
        if (removeExternalAbort) removeExternalAbort();
        linkedExternal?.cleanup?.();
        if (controllerEntry && episodicExtractControllers.get(dedupeKey) === controllerEntry) {
            episodicExtractControllers.delete(dedupeKey);
        }
    }
    };
    const taskPromise = runExtractionTask();
    if (controllerEntry) {
        controllerEntry.promise = taskPromise;
    }
    return taskPromise;
}

async function fetchFreshEpisodicInspectStats(context = getStContext(), { signal = undefined } = {}) {
    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        return { lineage: null, chatKey: '', stats: null };
    }
    const chatKey = getChatLineageKey(lineage);
    const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            scopeKey: lineage.scopeKey,
            mainChat: lineage.mainChat,
            chatId: lineage.chatId,
            chatIntegrity: lineage.chatIntegrity,
            chatName: lineage.chatName,
            headMesId: lineage.headMesId,
            activeSwipes: lineage.activeSwipes,
            currentTick: lineage.currentTick,
            includeCausalChains: false,
        }),
    });
    if (!resp?.ok) {
        const rawText = await resp.text().catch(() => '');
        throw new Error(formatPluginHttpError(resp?.status, rawText, {
            endpoint: '/episodic/inspect',
            pluginConnected: serverPluginAvailable,
        }));
    }
    const data = await resp.json();
    return {
        lineage,
        chatKey,
        stats: data?.stats ?? null,
    };
}

const RP_SAMPLER_ADDITIONAL_BODY_KEYS = new Set([
    'temperature',
    'frequency_penalty',
    'presence_penalty',
    'repetition_penalty',
    'repetition_penalty_range',
    'repetition_decay',
    'encoder_repetition_penalty',
    'rep_pen',
    'rep_pen_range',
    'rep_pen_slope',
    'repeat_penalty',
    'repeat_last_n',
    'dry_multiplier',
    'dry_base',
    'dry_allowed_length',
    'dry_penalty_last_n',
    'dry_sequence_breakers',
    'xtc_threshold',
    'xtc_probability',
    'dynamic_temperature',
    'dynatemp_mode',
    'dynatemp_min',
    'dynatemp_max',
    'dynatemp_low',
    'dynatemp_high',
    'dynatemp_range',
    'dynatemp_exponent',
    'smoothing_factor',
    'smoothing_curve',
    'mirostat',
    'mirostat_mode',
    'mirostat_tau',
    'mirostat_eta',
    'penalty_alpha',
    'skew',
    'adaptive_target',
    'adaptive_decay',
    'no_repeat_ngram_size',
    'guidance_scale',
    'negative_prompt',
    'banned_tokens',
    'banned_strings',
    'custom_token_bans',
    'logit_bias',
    'grammar',
    'grammar_string',
    'guided_grammar',
    'grammar_retain_state',
    'json_schema',
    'guided_json',
    'ban_eos_token',
    'ignore_eos',
    'min_tokens',
    'min_length',
    'minimum_message_content_tokens',
    'stop',
    'stop_sequence',
    'stop_sequences',
    'stopping_strings',
]);

const RP_SAMPLER_NESTED_CONTAINERS = new Set([
    'extra_body',
    'generationconfig',
    'options',
]);

function escapeRegExpLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isYamlContentLine(line) {
    const t = line.trim();
    return Boolean(t) && !t.startsWith('#') && t !== '---' && t !== '...';
}

function trimYamlBlankBoundaryLines(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start].trim()) start++;
    while (end > start && !lines[end - 1].trim()) end--;
    return lines.slice(start, end);
}

function stripYamlInlineComment(text) {
    let out = '';
    let inSingle = false;
    let inDouble = false;
    let atScalarStart = true;
    let tokenStart = '';
    let tokenLen = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inSingle) {
            out += ch;
            if (ch === '\'') {
                if (text[i + 1] === '\'') {
                    out += text[++i];
                } else {
                    inSingle = false;
                    atScalarStart = false;
                    tokenStart = '';
                    tokenLen = 0;
                }
            }
            continue;
        }
        if (inDouble) {
            out += ch;
            if (ch === '\\') {
                if (i + 1 < text.length) out += text[++i];
                continue;
            }
            if (ch === '"') {
                inDouble = false;
                atScalarStart = false;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '#' && (i === 0 || /[ \t\r\n]/.test(text[i - 1]))) {
            // Strip comment strictly through end-of-line (never to EOF on multiline flow blocks!).
            while (i < text.length && text[i] !== '\n') i++;
            if (i < text.length && text[i] === '\n') {
                out += '\n';
                atScalarStart = true;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '\'' && atScalarStart) {
            inSingle = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            out += ch;
            continue;
        }
        if (ch === '"' && atScalarStart) {
            inDouble = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            out += ch;
            continue;
        }
        out += ch;
        if (ch === '\n' || ch === '\r' || ch === '{' || ch === '[' || ch === ',' || ch === ':') {
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ' ' || ch === '\t') {
            if (tokenLen > 0) {
                if (
                    tokenStart === '&'
                    || tokenStart === '!'
                    || (tokenLen === 1 && (tokenStart === '-' || tokenStart === '?'))
                ) {
                    atScalarStart = true;
                }
                tokenStart = '';
                tokenLen = 0;
            }
        } else {
            if (tokenLen === 0) tokenStart = ch;
            tokenLen += 1;
            atScalarStart = false;
        }
    }
    return out;
}

function advanceYamlFlowState(text, state) {
    let atScalarStart = state.atScalarStart !== false;
    let tokenStart = '';
    let tokenLen = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (state.inSingle) {
            if (ch === '\'') {
                if (text[i + 1] === '\'') i++;
                else {
                    state.inSingle = false;
                    atScalarStart = false;
                    tokenStart = '';
                    tokenLen = 0;
                }
            }
            continue;
        }
        if (state.inDouble) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') {
                state.inDouble = false;
                atScalarStart = false;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '#' && (i === 0 || /[ \t\r\n]/.test(text[i - 1]))) {
            break;
        }
        // Only enter quoted scalars at valid YAML scalar boundaries (never on apostrophes/quotes
        // inside plain scalars like `Don't write purple prose` or `Alice's campaign`), and only
        // open flow containers at depth 0 when they begin the scalar (never mid-plain-scalar `[OOC]`).
        if (ch === '\'' && atScalarStart) {
            state.inSingle = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if (ch === '"' && atScalarStart) {
            state.inDouble = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if ((ch === '[' || ch === '{') && (state.depth > 0 || atScalarStart)) {
            state.depth += 1;
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if ((ch === ']' || ch === '}') && state.depth > 0) {
            state.depth = Math.max(0, state.depth - 1);
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if (state.depth > 0 && (ch === ',' || ch === ':')) {
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ' ' || ch === '\t') {
            if (tokenLen > 0) {
                if (
                    tokenStart === '&'
                    || tokenStart === '!'
                    || (tokenLen === 1 && (tokenStart === '-' || tokenStart === '?'))
                ) {
                    atScalarStart = true;
                }
                tokenStart = '';
                tokenLen = 0;
            }
        } else {
            if (tokenLen === 0) tokenStart = ch;
            tokenLen += 1;
            atScalarStart = false;
        }
    }
    // Across newlines inside a flow collection, the next line can start a new quoted/flow token
    // if the previous line ended at a boundary (e.g. `,`, `:`, `{`, `[`).
    state.atScalarStart = state.depth > 0 ? atScalarStart : false;
}

function extractYamlAnchors(text) {
    const anchors = [];
    const anchorRe = /(?:^|[\s:,[\]{}])&([^\s,[\]{}]+)/g;
    let m;
    while ((m = anchorRe.exec(text)) !== null) {
        anchors.push(m[1]);
    }
    return anchors;
}

function textReferencesYamlAnchor(text, anchorName) {
    const escaped = escapeRegExpLiteral(anchorName);
    const aliasRe = new RegExp(`(?:^|[\\s:,[\\]{}])\\*${escaped}(?=[\\s,[\\]{}#:]|$)`);
    return aliasRe.test(text);
}

function resolveDocumentYamlAnchors(allBlocks) {
    let changed = true;
    while (changed) {
        changed = false;
        const keptText = allBlocks
            .filter(b => !b.strip)
            .map(b => b.lines.join('\n'))
            .join('\n');
        for (const block of allBlocks) {
            if (!block.strip) continue;
            const anchors = extractYamlAnchors(block.lines.join('\n'));
            if (anchors.some(a => textReferencesYamlAnchor(keptText, a))) {
                block.strip = false;
                changed = true;
            }
        }
    }
}

function stripRpKeysFromYamlFlowMapping(flowText, { recurseNested = true, externalKeptText = '' } = {}) {
    const trimmed = stripYamlInlineComment(String(flowText ?? '')).trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return flowText;
    const inner = trimmed.slice(1, -1);
    const entries = [];
    let start = 0;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let atScalarStart = true;
    let tokenStart = '';
    let tokenLen = 0;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (inSingle) {
            if (ch === '\'') {
                if (inner[i + 1] === '\'') i++;
                else {
                    inSingle = false;
                    atScalarStart = false;
                    tokenStart = '';
                    tokenLen = 0;
                }
            }
            continue;
        }
        if (inDouble) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') {
                inDouble = false;
                atScalarStart = false;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '\'' && atScalarStart) {
            inSingle = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === '"' && atScalarStart) {
            inDouble = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === '{' || ch === '[') {
            depth++;
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === '}' || ch === ']') {
            depth = Math.max(0, depth - 1);
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ',' && depth === 0) {
            entries.push(inner.slice(start, i));
            start = i + 1;
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ',' || ch === ':' || ch === '\n' || ch === '\r') {
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ' ' || ch === '\t') {
            if (tokenLen > 0) {
                if (tokenStart === '&' || tokenStart === '!') {
                    atScalarStart = true;
                }
                tokenStart = '';
                tokenLen = 0;
            }
        } else {
            if (tokenLen === 0) tokenStart = ch;
            tokenLen += 1;
            atScalarStart = false;
        }
    }
    if (start < inner.length) {
        entries.push(inner.slice(start));
    }

    const parsedEntries = entries
        .map(raw => raw.trim())
        .filter(Boolean)
        .map(entry => {
            const quotedMatch = entry.match(/^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')[ \t]*:(.*)$/s);
            const unquotedMatch = !quotedMatch ? entry.match(/^([A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*$)$/s) : null;
            const key = quotedMatch
                ? String(quotedMatch[1] ?? quotedMatch[2] ?? '').toLowerCase()
                : unquotedMatch
                    ? String(unquotedMatch[1] ?? '').toLowerCase()
                    : null;
            const rawVal = quotedMatch ? String(quotedMatch[3] ?? '').trim() : unquotedMatch ? String(unquotedMatch[2] ?? '').trim() : '';
            if (key && recurseNested && RP_SAMPLER_NESTED_CONTAINERS.has(key) && rawVal.startsWith('{') && rawVal.endsWith('}')) {
                const nestedStripped = stripRpKeysFromYamlFlowMapping(rawVal, { recurseNested: false, externalKeptText });
                if (!nestedStripped) {
                    return { strip: true, lines: [entry], entry };
                }
                const keyPrefix = entry.slice(0, entry.indexOf(':') + 1);
                const rebuilt = `${keyPrefix} ${nestedStripped}`;
                return { strip: false, lines: [rebuilt], entry: rebuilt };
            }
            return {
                strip: Boolean(key && RP_SAMPLER_ADDITIONAL_BODY_KEYS.has(key)),
                lines: [entry],
                entry,
            };
        });

    if (externalKeptText) {
        parsedEntries.push({ strip: false, lines: [externalKeptText], synthetic: true });
    }
    resolveDocumentYamlAnchors(parsedEntries);
    const kept = parsedEntries.filter(e => !e.strip && !e.synthetic).map(e => e.entry);
    return kept.length > 0 ? `{ ${kept.join(', ')} }` : '';
}

function matchYamlMappingKeyLine(line, baseIndent) {
    const quotedRe = new RegExp(`^ {${baseIndent}}(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^']|'')*)')[ \\t]*:(?:[ \\t]*(.*))?$`);
    const qm = line.match(quotedRe);
    if (qm) {
        return {
            key: String(qm[1] ?? qm[2] ?? '').toLowerCase(),
            rawRest: String(qm[3] ?? ''),
        };
    }
    const unquotedRe = new RegExp(`^ {${baseIndent}}([A-Za-z0-9_.-]+)[ \\t]*:(?:[ \\t]+(.*)|[ \\t]*$)$`);
    const um = line.match(unquotedRe);
    if (um) {
        return {
            key: String(um[1] ?? '').toLowerCase(),
            rawRest: String(um[2] ?? ''),
        };
    }
    return null;
}

function parseYamlMappingBlocks(lines, baseIndent = 0, { recurseNested = true } = {}) {
    const indentPrefix = ' '.repeat(baseIndent);
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const m = matchYamlMappingKeyLine(line, baseIndent);
        if (!m) {
            blocks.push({ key: null, strip: false, lines: [line], children: null });
            i++;
            continue;
        }
        const key = m.key;
        const rawRest = m.rawRest;
        const restWithoutComment = stripYamlInlineComment(rawRest).trim();
        const blockLines = [line];
        const flowState = { depth: 0, inSingle: false, inDouble: false, atScalarStart: true };
        advanceYamlFlowState(rawRest, flowState);
        const allowSameIndentSeq = flowState.depth === 0
            && !flowState.inSingle
            && !flowState.inDouble
            && /^(?:&[^\s,[\]{}]+|![^\s,[\]{}]*|\s)*$/.test(restWithoutComment);
        i++;

        const trailingTrivia = [];
        while (i < lines.length) {
            const next = lines[i];
            if (flowState.depth > 0 || flowState.inSingle || flowState.inDouble) {
                blockLines.push(...trailingTrivia, next);
                trailingTrivia.length = 0;
                advanceYamlFlowState(next, flowState);
                i++;
                continue;
            }
            if (/^\s*$/.test(next) || /^\s*#/.test(next)) {
                trailingTrivia.push(next);
                i++;
                continue;
            }
            const nextIndentMatch = next.match(/^( *)/);
            const nextIndent = nextIndentMatch ? nextIndentMatch[1].length : 0;
            const isTabContinuation = baseIndent === 0 && next.startsWith('\t');
            const isDeeper = nextIndent > baseIndent || isTabContinuation;
            const isSameIndentSeq = allowSameIndentSeq
                && nextIndent === baseIndent
                && next.startsWith(`${indentPrefix}-`)
                && (next.length === baseIndent + 1 || /\s/.test(next[baseIndent + 1]));
            if (isDeeper || isSameIndentSeq) {
                blockLines.push(...trailingTrivia, next);
                trailingTrivia.length = 0;
                i++;
                continue;
            }
            break;
        }

        const strip = RP_SAMPLER_ADDITIONAL_BODY_KEYS.has(key);
        if (!strip && recurseNested && RP_SAMPLER_NESTED_CONTAINERS.has(key)) {
            if (restWithoutComment.startsWith('{')) {
                const fullFlow = [rawRest, ...blockLines.slice(1)].join('\n').trim();
                const strippedFlow = stripRpKeysFromYamlFlowMapping(fullFlow, { recurseNested: false });
                if (!strippedFlow) {
                    blocks.push({ key, strip: true, lines: blockLines, children: null });
                } else {
                    const colonIdx = line.indexOf(':');
                    blocks.push({ key, strip: false, lines: [`${line.slice(0, colonIdx + 1)} ${strippedFlow}`], children: null });
                }
            } else if (blockLines.length > 1) {
                const childLines = blockLines.slice(1);
                const firstChild = childLines.find(isYamlContentLine);
                const childIndentMatch = firstChild ? firstChild.match(/^( *)/) : null;
                const childIndent = childIndentMatch ? childIndentMatch[1].length : 0;
                if (childIndent > baseIndent) {
                    const childBlocks = parseYamlMappingBlocks(childLines, childIndent, { recurseNested: false });
                    blocks.push({
                        key,
                        strip: false,
                        lines: [blockLines[0]],
                        children: childBlocks,
                    });
                } else {
                    blocks.push({ key, strip: false, lines: blockLines, children: null });
                }
            } else {
                blocks.push({ key, strip: false, lines: blockLines, children: null });
            }
        } else {
            blocks.push({ key, strip, lines: blockLines, children: null });
        }

        for (const triviaLine of trailingTrivia) {
            blocks.push({ key: null, strip: false, lines: [triviaLine], children: null });
        }
    }
    return blocks;
}

function flattenBlocksForAnchorResolution(blocks, target = []) {
    for (const block of blocks) {
        if (block.children) {
            target.push({ strip: false, lines: block.lines });
            flattenBlocksForAnchorResolution(block.children, target);
        } else {
            target.push(block);
        }
    }
    return target;
}

function renderResolvedBlocks(blocks) {
    const out = [];
    for (const block of blocks) {
        if (block.children) {
            const keptChildren = renderResolvedBlocks(block.children);
            if (keptChildren.some(isYamlContentLine)) {
                out.push(...block.lines, ...keptChildren);
            }
        } else if (!block.strip) {
            out.push(...block.lines);
        }
    }
    return out;
}

/**
 * Surgically strips RP anti-repetition, dynamic-temperature, XTC, DRY, CFG, grammar, stop-string,
 * and prose token-ban keys from SillyTavern's YAML/JSON Additional Parameters (`custom_include_body`
 * or `additional_parameters.include_body`) while preserving all non-sampler routing, provider,
 * template, and model fields untouched — and preserving valid YAML indentation & anchor/alias refs.
 *
 * SillyTavern `1.20.1+` merges `include_body` *last* on the backend, so leaving `dry_multiplier`
 * or `banned_tokens` in place overrides client-side deterministic sampling and forces local models
 * to mutate repeated JSON schema keys across multi-edge arrays.
 */
export function stripRpSamplersFromAdditionalBody(rawBody) {
    if (typeof rawBody !== 'string') return rawBody;
    if (!rawBody.trim()) return rawBody;

    const lines = rawBody.replace(/\r\n?/g, '\n').split('\n');
    const firstContentIdx = lines.findIndex(isYamlContentLine);
    if (firstContentIdx === -1) return rawBody;

    const headerLines = lines.slice(0, firstContentIdx);
    const bodyLines = lines.slice(firstContentIdx);
    const firstLine = bodyLines[0];
    const baseIndentMatch = firstLine.match(/^( *)/);
    const baseIndent = baseIndentMatch ? baseIndentMatch[1].length : 0;
    const firstTrimmed = firstLine.trim();

    // 1. JSON object or array of objects fast path (including after leading `# comments` or `---`).
    if (firstTrimmed.startsWith('{') || firstTrimmed.startsWith('[')) {
        const bodyText = bodyLines.join('\n').trim();
        try {
            const parsed = JSON.parse(bodyText);
            const stripPlainObj = (obj, recurseNested = true) => {
                const filtered = {};
                for (const [k, v] of Object.entries(obj)) {
                    const lk = k.toLowerCase();
                    if (RP_SAMPLER_ADDITIONAL_BODY_KEYS.has(lk)) continue;
                    if (recurseNested && RP_SAMPLER_NESTED_CONTAINERS.has(lk) && v && typeof v === 'object' && !Array.isArray(v)) {
                        const nested = stripPlainObj(v, false);
                        if (Object.keys(nested).length > 0) {
                            filtered[k] = nested;
                        }
                        continue;
                    }
                    filtered[k] = v;
                }
                return filtered;
            };
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const filtered = stripPlainObj(parsed);
                return Object.keys(filtered).length > 0 ? JSON.stringify(filtered) : '';
            }
            if (Array.isArray(parsed) && parsed.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
                const filteredArr = parsed
                    .map(item => stripPlainObj(item))
                    .filter(obj => Object.keys(obj).length > 0);
                return filteredArr.length > 0 ? JSON.stringify(filteredArr) : '';
            }
            return rawBody;
        } catch {
            // Valid YAML flow mapping (`{ dry_multiplier: 0.8, min_p: 0.05 }`)
            const bodyNoTrailingComment = stripYamlInlineComment(bodyText).trim();
            if (firstTrimmed.startsWith('{') && bodyNoTrailingComment.endsWith('}')) {
                const strippedFlow = stripRpKeysFromYamlFlowMapping(bodyNoTrailingComment, { recurseNested: true });
                return strippedFlow;
            }
            return rawBody;
        }
    }

    const basePrefix = ' '.repeat(baseIndent);
    const seqItemRe = new RegExp(`^ {${baseIndent}}-(?:[ \\t]+(.*)|[ \\t]*$)$`);

    // 2. YAML top-level sequence of mappings (handles indented sequences, bare `-`, and `- { ... }` flow items).
    if (seqItemRe.test(firstLine)) {
        const items = [];
        let idx = 0;
        while (idx < bodyLines.length) {
            const line = bodyLines[idx];
            const itemMatch = line.match(seqItemRe);
            if (!itemMatch) {
                items.push({ kind: 'raw', blocks: [{ strip: false, lines: [line] }] });
                idx++;
                continue;
            }
            const itemLines = [line];
            const itemFlowState = { depth: 0, inSingle: false, inDouble: false, atScalarStart: true };
            if (itemMatch[1] !== undefined) {
                advanceYamlFlowState(itemMatch[1], itemFlowState);
            }
            idx++;
            while (idx < bodyLines.length) {
                const next = bodyLines[idx];
                if (itemFlowState.depth > 0 || itemFlowState.inSingle || itemFlowState.inDouble) {
                    itemLines.push(next);
                    advanceYamlFlowState(next, itemFlowState);
                    idx++;
                    continue;
                }
                if (seqItemRe.test(next)) break;
                const nextIndentMatch = next.match(/^( *)/);
                const nextIndent = nextIndentMatch ? nextIndentMatch[1].length : 0;
                if (isYamlContentLine(next) && nextIndent <= baseIndent) {
                    break;
                }
                itemLines.push(next);
                idx++;
            }
            const restAfterDash = itemMatch[1];
            const trimmedRest = restAfterDash !== undefined ? stripYamlInlineComment(restAfterDash).trim() : '';

            // 2a. Flow-mapping sequence item (`- { dry_multiplier: 0.8, min_p: 0.05 }`)
            if (trimmedRest.startsWith('{')) {
                const fullFlow = stripYamlInlineComment([restAfterDash, ...itemLines.slice(1)].join('\n')).trim();
                const otherText = bodyLines.filter(l => !itemLines.includes(l)).join('\n');
                const strippedFlow = stripRpKeysFromYamlFlowMapping(fullFlow, { recurseNested: true, externalKeptText: otherText });
                items.push({
                    kind: 'flow',
                    blocks: strippedFlow
                        ? [{ strip: false, lines: [`${basePrefix}- ${strippedFlow}`] }]
                        : [{ strip: true, lines: itemLines }],
                });
                continue;
            }

            // 2b. Bare `-` followed by indented mapping on next lines
            if (trimmedRest === '') {
                const childLines = itemLines.slice(1);
                const firstChild = childLines.find(isYamlContentLine);
                const childIndentMatch = firstChild ? firstChild.match(/^( *)/) : null;
                const childIndent = childIndentMatch ? childIndentMatch[1].length : 0;
                if (childIndent > baseIndent) {
                    const blocks = parseYamlMappingBlocks(childLines, childIndent, { recurseNested: true });
                    items.push({ kind: 'bare', dashLine: itemLines[0], blocks });
                } else {
                    items.push({ kind: 'raw', blocks: [{ strip: false, lines: itemLines }] });
                }
                continue;
            }

            // 2c. Inline `- key: val` mapping item
            const dashWsMatch = itemLines[0].match(new RegExp(`^ {${baseIndent}}-([ \\t]+)(.*)$`));
            if (!dashWsMatch) {
                items.push({ kind: 'raw', blocks: [{ strip: false, lines: itemLines }] });
                continue;
            }
            const dashGap = dashWsMatch[1].length;
            const itemIndent = baseIndent + 1 + dashGap;
            const normalized = [
                ' '.repeat(itemIndent) + dashWsMatch[2],
                ...itemLines.slice(1),
            ];
            const blocks = parseYamlMappingBlocks(normalized, itemIndent, { recurseNested: true });
            items.push({ kind: 'inline', itemIndent, dashGap, blocks });
        }

        // Cross-item & transitive YAML anchor resolution across the entire sequence document.
        const allDocBlocks = [];
        for (const item of items) {
            flattenBlocksForAnchorResolution(item.blocks, allDocBlocks);
        }
        resolveDocumentYamlAnchors(allDocBlocks);

        const resultLines = [];
        for (const item of items) {
            const rendered = renderResolvedBlocks(item.blocks);
            if (item.kind === 'raw' || item.kind === 'flow') {
                resultLines.push(...rendered);
            } else if (item.kind === 'bare') {
                if (rendered.some(isYamlContentLine)) {
                    resultLines.push(item.dashLine, ...rendered);
                }
            } else if (item.kind === 'inline') {
                const firstKeptIdx = rendered.findIndex(isYamlContentLine);
                if (firstKeptIdx >= 0) {
                    const target = rendered[firstKeptIdx];
                    if (target.startsWith(' '.repeat(item.itemIndent))) {
                        rendered[firstKeptIdx] = `${basePrefix}-${' '.repeat(item.dashGap)}${target.slice(item.itemIndent)}`;
                    }
                    resultLines.push(...rendered);
                }
            }
        }
        if (!resultLines.some(isYamlContentLine)) return '';
        return trimYamlBlankBoundaryLines([...headerLines, ...resultLines]).join('\n');
    }

    // 3. Standard YAML top-level mapping (preserving original leading indentation on line 1).
    const blocks = parseYamlMappingBlocks(bodyLines, baseIndent, { recurseNested: true });
    resolveDocumentYamlAnchors(flattenBlocksForAnchorResolution(blocks));
    const keptLines = renderResolvedBlocks(blocks);
    if (!keptLines.some(isYamlContentLine)) return '';
    return trimYamlBlankBoundaryLines([...headerLines, ...keptLines]).join('\n');
}

/**
 * Applies provider-safe deterministic sampling & reasoning-effort overrides onto a mutable
 * SillyTavern `CHAT_COMPLETION_SETTINGS_READY` `generateData` payload strictly for RavenVault's
 * own in-flight `quiet` background jobs (C1, L1).
 *
 * `CHAT_COMPLETION_SETTINGS_READY` fires AFTER ST `1.20.1` has already translated `'min'` into
 * provider-specific enums and stripped unsupported fields, so we never unconditionally inject
 * `'min'` or `temperature` onto models/providers that reject them with HTTP 400.
 */
export function applySafeStructuredGenerationOverrides(
    generateData,
    {
        promptSentinel = '',
        sysSentinel = '',
        structuredJson = true,
    } = {},
) {
    if (!generateData || typeof generateData !== 'object') return false;
    if (generateData.type !== undefined && generateData.type !== 'quiet') return false;

    const msgs = Array.isArray(generateData.messages) ? generateData.messages : [];
    const messageContainsSentinel = (msg, sentinel) => {
        if (!sentinel || !msg || typeof msg !== 'object') return false;
        if (typeof msg.content === 'string') {
            return msg.content.includes(sentinel);
        }
        if (Array.isArray(msg.content)) {
            return msg.content.some(part => typeof part?.text === 'string' && part.text.includes(sentinel));
        }
        return false;
    };
    const matchesOurPrompt = Boolean(
        (promptSentinel && msgs.some(m => messageContainsSentinel(m, promptSentinel)))
        || (sysSentinel && msgs.some(m => messageContainsSentinel(m, sysSentinel))),
    );
    if (!matchesOurPrompt) return false;

    const source = String(generateData.chat_completion_source ?? '').toLowerCase();
    const model = String(generateData.model ?? '');
    const isClaudeFableOr5 = /claude-(?:fable|opus-5|sonnet-5|haiku-5)/i.test(model);
    const isOpenAiReasoningOnly = /^(?:o1|o3|o4(?:-|$))/i.test(model);
    const isGpt5 = /^gpt-5(?:\.|-|$)/i.test(model) && !/^gpt-5-chat(?:-|$)/i.test(model);
    const isGpt6 = /^gpt-6(?:\.\d+)?-/i.test(model);
    const isGptNoneEffortModel = /^(?:gpt-5\.(?:4|5|6)|gpt-6-(?:sol|luna)|gpt-6\.1-terra)/i.test(model);
    const isMandatoryReasoningModel = /claude-(?:opus-4-[78]|fable|opus-5|sonnet-5|haiku-5)/i.test(model)
        || /(?:^|\/)(?:o1|o3|o4)(?:-|$)/i.test(model)
        || /(?:^|\/)gemini-2\.5-pro\b/i.test(model)
        || /(?:^|\/)deepseek-r1\b/i.test(model);
    const isHighEffortValue = val => typeof val === 'string'
        && /^(?:medium|high|max|xhigh)$/i.test(val.trim());
    const hasActiveReasoningEffort = generateData.reasoning_effort !== undefined
        && generateData.reasoning_effort !== 'auto';

    // Clamp creative RP temperature and neutralize repetition penalties (when already present)
    // so RP samplers don't punish repeated JSON schema keys (`temp_id`, `source_mes_id`, `epistemics`)
    // across multi-edge arrays, while respecting models whose sampling params ST deleted.
    const targetTemp = structuredJson ? 0.1 : 0.2;
    if (!isClaudeFableOr5 && !isOpenAiReasoningOnly) {
        if (typeof generateData.temperature === 'number' && generateData.temperature > targetTemp + 0.05) {
            generateData.temperature = targetTemp;
        }
        if (typeof generateData.frequency_penalty === 'number' && generateData.frequency_penalty !== 0) {
            generateData.frequency_penalty = 0;
        }
        if (typeof generateData.presence_penalty === 'number' && generateData.presence_penalty !== 0) {
            generateData.presence_penalty = 0;
        }
        if (typeof generateData.repetition_penalty === 'number' && generateData.repetition_penalty !== 1) {
            generateData.repetition_penalty = 1;
        }
    }

    // H3: ST `1.20.1` (`chat-completions.js`) deletes `temperature` on Claude 4.1–4.6 whenever
    // `top_p < 1` so Anthropic doesn't receive both. Remove RP `top_p < 1` so `temperature: 0.1` survives.
    if (source === 'claude' && typeof generateData.temperature === 'number' && typeof generateData.top_p === 'number' && generateData.top_p < 1) {
        delete generateData.top_p;
    }

    // Surgically strip RP DRY/XTC/rep_pen/banned_tokens/stop overrides from ST Additional
    // Parameters (`custom_include_body` / `additional_parameters.include_body`) and clear RP
    // logit bias presets so server-side YAML merges can't re-introduce prose anti-repetition.
    if (typeof generateData.custom_include_body === 'string' && generateData.custom_include_body.trim()) {
        generateData.custom_include_body = stripRpSamplersFromAdditionalBody(generateData.custom_include_body);
    }
    if (
        generateData.additional_parameters
        && typeof generateData.additional_parameters === 'object'
        && typeof generateData.additional_parameters.include_body === 'string'
        && generateData.additional_parameters.include_body.trim()
    ) {
        generateData.additional_parameters = {
            ...generateData.additional_parameters,
            include_body: stripRpSamplersFromAdditionalBody(generateData.additional_parameters.include_body),
        };
    }
    if (generateData.logit_bias !== undefined) {
        delete generateData.logit_bias;
    }

    if (structuredJson) {
        if (source === 'custom' && /^koboldcpp\//i.test(model)) {
            generateData.reasoning_effort = 'minimal';
            generateData.include_reasoning = false;
        } else if (source === 'openrouter' || source === 'fireworks') {
            // H1: Never unconditionally inject `reasoning_effort: 'none'` when disabled (`auto`/unset)
            // or onto mandatory-reasoning models (o1/o3/o4, Claude 4.7+/5/Fable, Gemini 2.5 Pro, R1).
            if (!isClaudeFableOr5) {
                generateData.include_reasoning = false;
                if (hasActiveReasoningEffort) {
                    if (isMandatoryReasoningModel) {
                        if (isHighEffortValue(generateData.reasoning_effort)) {
                            generateData.reasoning_effort = 'low';
                        }
                    } else {
                        generateData.reasoning_effort = 'none';
                    }
                }
            }
        } else if (source === 'nanogpt') {
            // H1: Respect Claude 5/Fable reasoning ban and avoid injecting reasoning_effort when unset.
            if (!isClaudeFableOr5) {
                generateData.include_reasoning = false;
                if (hasActiveReasoningEffort) {
                    if (isMandatoryReasoningModel) {
                        if (isHighEffortValue(generateData.reasoning_effort)) {
                            generateData.reasoning_effort = 'low';
                        }
                    } else {
                        generateData.reasoning_effort = 'min';
                    }
                }
            }
        } else if (source === 'makersuite' || source === 'vertexai') {
            generateData.reasoning_effort = 'min';
            generateData.include_reasoning = false;
        } else if (source === 'deepseek' || source === 'moonshot' || source === 'zai') {
            generateData.include_reasoning = false;
            if (source === 'deepseek' && isHighEffortValue(generateData.reasoning_effort)) {
                generateData.reasoning_effort = 'low';
            }
        } else if (source === 'claude') {
            // Never turn extended/adaptive thinking ON when user has thinking disabled ('auto'/unset).
            if (isHighEffortValue(generateData.reasoning_effort)) {
                generateData.reasoning_effort = 'low';
            }
            if (!generateData.reasoning_effort || generateData.reasoning_effort === 'auto') {
                generateData.include_reasoning = false;
            }
        } else if (source === 'openai' || source === 'azure_openai') {
            // Only adjust reasoning_effort when already active; never inject onto models/modes
            // where ST kept temperature (e.g. gpt-5.1..5.4 with thinking off, gpt-5-chat-latest) or unsupported models.
            if (hasActiveReasoningEffort) {
                if (isGptNoneEffortModel) {
                    generateData.reasoning_effort = 'none';
                } else if (isGpt5) {
                    generateData.reasoning_effort = 'min';
                    delete generateData.temperature;
                } else if (isOpenAiReasoningOnly) {
                    generateData.reasoning_effort = 'low';
                    delete generateData.temperature;
                } else if (isHighEffortValue(generateData.reasoning_effort)) {
                    generateData.reasoning_effort = 'low';
                    if (isGpt6) {
                        delete generateData.temperature;
                    }
                }
            }
        } else if (source === 'xai') {
            if (/grok-3-mini/i.test(model) && isHighEffortValue(generateData.reasoning_effort)) {
                generateData.reasoning_effort = 'low';
            }
        } else if (!isClaudeFableOr5 && isHighEffortValue(generateData.reasoning_effort)) {
            // Passthrough / catalog-checked sources (ElectronHub, Chutes, AI/ML API, Perplexity,
            // Pollinations, generic Custom): never inject when absent; only downgrade high -> low.
            generateData.reasoning_effort = 'low';
        }
    }

    // Never let user RP stop strings truncate structured JSON or Markdown mid-stream.
    if (Array.isArray(generateData.stop)) {
        delete generateData.stop;
    }
    return true;
}

/**
 * Applies backend-safe deterministic sampling overrides onto a mutable SillyTavern
 * `TEXT_COMPLETION_SETTINGS_READY` `params` payload strictly for RavenVault's own
 * in-flight `quiet` background jobs (KoboldCpp, llama.cpp, TabbyAPI, Oobabooga,
 * Aphrodite, vLLM, Ollama, Mancer, Featherless, Infermatic, OpenRouter, TogetherAI, etc.).
 *
 * Unlike Chat Completion, Text Completion `stop` / `stopping_strings` carry instruct-mode
 * EOS and turn-boundary sequences (`<|im_end|>`, `<end_of_turn>`, `</s>`), so they are
 * intentionally preserved while RP anti-repetition, DRY, XTC, CFG, grammar/schema, and token-ban
 * samplers are neutralized only when already present on `params`.
 */
export function applySafeTextCompletionOverrides(
    params,
    {
        promptSentinel = '',
        sysSentinel = '',
        structuredJson = true,
    } = {},
) {
    if (!params || typeof params !== 'object') return false;
    if (typeof params.prompt !== 'string' || !params.prompt) return false;

    const matchesOurPrompt = Boolean(
        (promptSentinel && params.prompt.includes(promptSentinel))
        || (sysSentinel && params.prompt.includes(sysSentinel)),
    );
    if (!matchesOurPrompt) return false;

    const targetTemp = structuredJson ? 0.1 : 0.2;
    if (typeof params.temperature === 'number' && params.temperature > targetTemp + 0.05) {
        params.temperature = targetTemp;
    }
    if (typeof params.dynamic_temperature === 'boolean') {
        params.dynamic_temperature = false;
    }
    if (typeof params.dynatemp_mode === 'number' && params.dynatemp_mode !== 0) {
        params.dynatemp_mode = 0;
    }
    for (const key of ['dynatemp_low', 'dynatemp_high', 'dynatemp_min', 'dynatemp_max', 'dynatemp_range', 'dynatemp_exponent']) {
        if (params[key] !== undefined) {
            delete params[key];
        }
    }

    for (const key of ['repetition_penalty', 'rep_pen', 'repeat_penalty', 'encoder_repetition_penalty']) {
        if (typeof params[key] === 'number' && params[key] !== 1) {
            params[key] = 1;
        }
    }
    for (const key of [
        'frequency_penalty',
        'presence_penalty',
        'dry_multiplier',
        'xtc_probability',
        'no_repeat_ngram_size',
        'smoothing_factor',
        'mirostat_mode',
        'mirostat',
        'penalty_alpha',
        'skew',
    ]) {
        if (typeof params[key] === 'number' && params[key] !== 0) {
            params[key] = 0;
        }
    }
    if (typeof params.adaptive_target === 'number' && params.adaptive_target >= 0) {
        params.adaptive_target = -1;
    }
    if (typeof params.guidance_scale === 'number' && params.guidance_scale !== 1) {
        params.guidance_scale = 1;
    }
    if (typeof params.negative_prompt === 'string' && params.negative_prompt) {
        params.negative_prompt = '';
    }

    // Clear RP token/string bans and logit bias while preserving each backend's expected type
    // (Aphrodite/Mancer use int[] for custom_token_bans; llama.cpp/Ollama use array for logit_bias).
    if (Array.isArray(params.custom_token_bans)) {
        params.custom_token_bans = [];
    } else if (typeof params.custom_token_bans === 'string' && params.custom_token_bans) {
        params.custom_token_bans = '';
    }
    if (Array.isArray(params.banned_strings)) {
        params.banned_strings = [];
    }
    if (Array.isArray(params.banned_tokens)) {
        params.banned_tokens = [];
    }
    if (Array.isArray(params.logit_bias)) {
        params.logit_bias = [];
    } else if (params.logit_bias && typeof params.logit_bias === 'object') {
        delete params.logit_bias;
    }

    // H2: Prevent active RP grammars, RP JSON schemas, EOS bans, or min-length floors from blocking or padding output.
    for (const key of ['grammar_string', 'grammar', 'guided_grammar', 'grammar_retain_state', 'json_schema', 'guided_json']) {
        if (params[key] !== undefined) {
            delete params[key];
        }
    }
    if (params.ban_eos_token === true) {
        params.ban_eos_token = false;
    }
    if (params.ignore_eos === true) {
        params.ignore_eos = false;
    }
    for (const key of ['min_length', 'min_tokens', 'minimum_message_content_tokens']) {
        if (typeof params[key] === 'number' && params[key] > 0) {
            params[key] = 0;
        }
    }
    if (structuredJson && typeof params.include_reasoning === 'boolean') {
        params.include_reasoning = false;
    }

    return true;
}

/**
 * Invokes SillyTavern's active chat API for RavenVault's background jobs
 * (Episodic Extraction, Memory Sleep, AI Wiki Builder) while protecting structured output
 * from RP prose settings:
 *   1) Scopes one-shot `CHAT_COMPLETION_SETTINGS_READY` and `TEXT_COMPLETION_SETTINGS_READY`
 *      overrides matching ONLY our in-flight `quiet` prompt using provider-safe overrides
 *      (`applySafeStructuredGenerationOverrides` / `applySafeTextCompletionOverrides`).
 *   2) Uses `ctx.generateRawData` + `ctx.extractMessageFromData` when running against real ST
 *      `1.20.1+` (`ctx.generateRaw === stScriptNamespace.generateRaw`) so `cleanUpMessage()`
 *      (`AI_OUTPUT` regex scripts, `fixMarkdown`, stopping-string trims) never mutates JSON
 *      or Markdown frontmatter, while preserving full fallback to `ctx.generateRaw` on older ST
 *      builds or test mocks.
 */
async function runStActiveStructuredGeneration(
    ctx,
    {
        systemPrompt = '',
        prompt = '',
        responseLength = 1400,
        trimNames = false,
        structuredJson = true,
    } = {},
) {
    const escapedSystemPrompt = escapeStMacros(systemPrompt || '');
    const escapedPrompt = escapeStMacros(prompt || '');
    const canBypassCleanUp = Boolean(
        typeof ctx?.generateRaw === 'function'
        && typeof stScriptNamespace?.generateRaw === 'function'
        && ctx.generateRaw === stScriptNamespace.generateRaw
        && typeof ctx?.generateRawData === 'function'
        && typeof ctx?.extractMessageFromData === 'function',
    );

    const chatSettingsReadyEvent = event_types?.CHAT_COMPLETION_SETTINGS_READY;
    const textSettingsReadyEvent = event_types?.TEXT_COMPLETION_SETTINGS_READY;
    const canUseEventSource = Boolean(
        typeof eventSource?.on === 'function'
        && typeof eventSource?.removeListener === 'function',
    );
    const promptSentinel = escapedPrompt.trim().slice(0, 96);
    const sysSentinel = escapedSystemPrompt.trim().slice(0, 96);

    const onChatSettingsReady = (generateData) => {
        applySafeStructuredGenerationOverrides(generateData, {
            promptSentinel,
            sysSentinel,
            structuredJson,
        });
    };
    const onTextSettingsReady = (params) => {
        applySafeTextCompletionOverrides(params, {
            promptSentinel,
            sysSentinel,
            structuredJson,
        });
    };

    if (canUseEventSource && chatSettingsReadyEvent) {
        eventSource.on(chatSettingsReadyEvent, onChatSettingsReady);
    }
    if (canUseEventSource && textSettingsReadyEvent) {
        eventSource.on(textSettingsReadyEvent, onTextSettingsReady);
    }
    try {
        if (canBypassCleanUp) {
            const rawData = await ctx.generateRawData({
                systemPrompt: escapedSystemPrompt,
                prompt: escapedPrompt,
                responseLength,
            });
            const extracted = ctx.extractMessageFromData(rawData);
            const text = typeof extracted === 'string' ? extracted : String(extracted ?? '');
            if (!text) {
                throw new Error('No message generated');
            }
            return text;
        }
        return await ctx.generateRaw({
            systemPrompt: escapedSystemPrompt,
            prompt: escapedPrompt,
            responseLength,
            trimNames,
        });
    } finally {
        if (canUseEventSource && chatSettingsReadyEvent) {
            try {
                eventSource.removeListener(chatSettingsReadyEvent, onChatSettingsReady);
            } catch {
                // Ignore listener cleanup errors.
            }
        }
        if (canUseEventSource && textSettingsReadyEvent) {
            try {
                eventSource.removeListener(textSettingsReadyEvent, onTextSettingsReady);
            } catch {
                // Ignore listener cleanup errors.
            }
        }
    }
}

export async function runEpisodicBackfill({
    setStatus = null,
    onProgress = null,
} = {}) {
    if (isEpisodicBackfillRunning || isConsolidationRunning) {
        const busyWarn = isConsolidationRunning
            ? 'Memory Sleep is currently running. Wait for it to finish or cancel it before starting backfill.'
            : 'Episodic backfill is already running.';
        if (typeof setStatus === 'function') {
            setStatus(busyWarn, 'warning');
        } else {
            setDrawerEpisodicStatus(busyWarn, 'warning');
        }
        notifyToast('warning', busyWarn);
        return {
            ok: false,
            skipped: true,
            completedBatches: 0,
            totalChunks: 0,
            scannedTurns: 0,
            cancelled: false,
            drifted: false,
            error: busyWarn,
        };
    }

    const startCtx = getStContext();
    const startSettings = getSettings();
    const preflightErr = getBackfillPreflightError(startCtx, startSettings);
    if (preflightErr) {
        if (typeof setStatus === 'function') {
            setStatus(preflightErr, 'warning');
        } else {
            setDrawerEpisodicStatus(preflightErr, 'warning');
        }
        notifyToast('warning', preflightErr);
        return {
            ok: false,
            skipped: true,
            completedBatches: 0,
            totalChunks: 0,
            scannedTurns: 0,
            cancelled: false,
            drifted: false,
            error: preflightErr,
        };
    }

    const initialLineage = extractChatLineageAndPresence(startCtx);
    const initialChatKey = getChatLineageKey(initialLineage);
    const capturedEpoch = episodicSyncEpoch;

    // Claim lock synchronously before the first await so concurrent Backfill / Memory Sleep calls
    // during preflight /episodic/inspect RTT can never double-enter or clobber abort state.
    backfillPromptSeq += 1;
    const signal = startBackfillAbortSignal();
    isEpisodicBackfillRunning = true;
    activeBackfillChatKey = initialChatKey;
    activeBackfillDriftReason = '';
    activeBackfillBusyMessage = 'Preparing episodic backfill...';
    syncEpisodicOperationBusyUi();

    let capturedChatKey = initialChatKey;
    let capturedHeadMesId = -1;
    let capturedActiveSwipes = null;
    let capturedMessageHashes = null;
    let totalChunks = 0;
    let completedBatches = 0;
    let scannedTurns = 0;
    let highestCommittedMesId = null;
    let userCancelled = false;
    let driftReason = '';
    let failureErr = null;
    let earlyReturnResult = null;
    let enteredChunkLoop = false;

    const detectBackfillDrift = () => {
        if (activeBackfillDriftReason) return activeBackfillDriftReason;
        const s = getSettings();
        if (extensionDisabled || !s.enabled || !s.enableEpisodicMemory || !serverPluginAvailable) {
            return 'Backfill stopped because Episodic Chat Memory was paused or disabled.';
        }
        if (episodicSyncEpoch !== capturedEpoch) {
            return 'Backfill stopped: chat state changed while scanning.';
        }
        const curLineage = extractChatLineageAndPresence(getStContext());
        if (!hasActiveChatLineage(curLineage) || getChatLineageKey(curLineage) !== capturedChatKey) {
            return 'Backfill stopped: active chat changed.';
        }
        if (capturedHeadMesId >= 0) {
            if (curLineage.headMesId !== capturedHeadMesId) {
                return 'Backfill stopped: chat messages changed while scanning.';
            }
            for (let idx = 0; idx <= capturedHeadMesId; idx += 1) {
                if ((curLineage.activeSwipes[idx] ?? 0) !== (capturedActiveSwipes?.[idx] ?? 0)) {
                    return 'Backfill stopped: message swipe changed while scanning.';
                }
                if ((curLineage.messageHashes[idx] ?? '') !== (capturedMessageHashes?.[idx] ?? '')) {
                    return 'Backfill stopped: chat message was edited while scanning.';
                }
            }
        }
        return '';
    };

    try {
        const inspectInfo = await fetchFreshEpisodicInspectStats(startCtx, { signal });
        const preLoopDrift = detectBackfillDrift();
        if (preLoopDrift) {
            driftReason = preLoopDrift;
        } else if (signal?.aborted) {
            userCancelled = true;
        } else {
            const liveCtx = getStContext() || startCtx;
            const liveSettings = getSettings();
            const postInspectErr = getBackfillPreflightError(liveCtx, liveSettings);
            if (postInspectErr) {
                if (typeof setStatus === 'function') {
                    setStatus(postInspectErr, 'warning');
                } else {
                    setDrawerEpisodicStatus(postInspectErr, 'warning');
                }
                notifyToast('warning', postInspectErr);
                earlyReturnResult = {
                    ok: false,
                    skipped: true,
                    completedBatches: 0,
                    totalChunks: 0,
                    scannedTurns: 0,
                    cancelled: false,
                    drifted: false,
                    error: postInspectErr,
                };
            } else {
                const startLineage = extractChatLineageAndPresence(liveCtx);
                const liveChatKey = getChatLineageKey(startLineage);
                if (
                    !hasActiveChatLineage(startLineage)
                    || (inspectInfo.chatKey && liveChatKey !== inspectInfo.chatKey)
                    || (initialChatKey && liveChatKey !== initialChatKey)
                ) {
                    driftReason = 'Active chat changed before backfill started.';
                } else {
                    capturedChatKey = liveChatKey;
                    activeBackfillChatKey = capturedChatKey;
                    const plan = computeEpisodicBackfillPlan(liveCtx?.chat, inspectInfo.stats, {
                        windowSize: liveSettings.episodicWindowSize,
                    });
                    cachedEpisodicInspectStats = { chatKey: capturedChatKey, stats: inspectInfo.stats };
                    cachedEpisodicBackfillPlan = { chatKey: capturedChatKey, plan };
                    syncDrawerEpisodicPreflightUi(plan);

                    if (!plan.hasUnindexed || plan.chunks.length === 0) {
                        const upToDateMsg = 'All earlier replies are already indexed.';
                        if (typeof setStatus === 'function') {
                            setStatus(upToDateMsg, 'success');
                        } else {
                            setDrawerEpisodicStatus(upToDateMsg, 'success');
                        }
                        notifyToast('info', upToDateMsg);
                        earlyReturnResult = {
                            ok: true,
                            skipped: true,
                            completedBatches: 0,
                            totalChunks: 0,
                            scannedTurns: 0,
                            cancelled: false,
                            drifted: false,
                            error: '',
                        };
                    } else {
                        capturedHeadMesId = startLineage.headMesId;
                        capturedActiveSwipes = (startLineage.activeSwipes && typeof startLineage.activeSwipes === 'object')
                            ? { ...startLineage.activeSwipes }
                            : {};
                        capturedMessageHashes = Array.isArray(startLineage.messageHashes)
                            ? startLineage.messageHashes.slice(0, Math.max(0, capturedHeadMesId + 1))
                            : [];
                        totalChunks = plan.chunks.length;
                        highestCommittedMesId = plan.lastExtractedMesId;
                        enteredChunkLoop = true;

                        for (let i = 0; i < totalChunks; i += 1) {
                            const chunk = plan.chunks[i];
                            const preDrift = detectBackfillDrift();
                            if (preDrift) {
                                driftReason = preDrift;
                                break;
                            }
                            if (signal?.aborted) {
                                userCancelled = true;
                                break;
                            }

                            const progressMsg = formatEpisodicBackfillProgress(i, totalChunks, chunk);
                            activeBackfillBusyMessage = progressMsg;
                            syncEpisodicOperationBusyUi();
                            if (typeof onProgress === 'function') {
                                onProgress(progressMsg, { chunkIndex: i, totalChunks, chunk });
                            }

                            const chunkResult = await enqueuePostTurnEpisodicExtraction(getStContext() || liveCtx, {
                                targetMesId: chunk.targetMesId,
                                batchStartMesId: chunk.batchStartMesId,
                                batchTurnCount: chunk.assistantMesIds.length,
                                allowUserMessage: false,
                                isEdit: false,
                                externalSignal: signal,
                                suppressAutoSleep: true,
                                suppressStatusOverwrite: true,
                                suppressPendingBatchSync: true,
                                throwOnError: true,
                            });

                            if (chunkResult && chunkResult.ok !== false) {
                                if (
                                    chunkResult.skipped === true
                                    && (chunkResult.skipReason === 'stale_aborted_turn' || chunkResult.skipReason === 'superseded_by_newer_edit')
                                ) {
                                    driftReason = detectBackfillDrift() || 'Backfill stopped: chat state changed while scanning.';
                                    break;
                                }
                                completedBatches += 1;
                                scannedTurns += chunk.assistantMesIds.length;
                                highestCommittedMesId = highestCommittedMesId !== null
                                    ? Math.max(highestCommittedMesId, chunk.targetMesId)
                                    : chunk.targetMesId;
                            } else {
                                const postDrift = detectBackfillDrift();
                                if (postDrift) {
                                    driftReason = postDrift;
                                    break;
                                }
                                if (signal?.aborted) {
                                    userCancelled = true;
                                    break;
                                }
                                throw new Error(chunkResult?.error || 'Episodic backfill batch returned no result.');
                            }
                        }
                    }
                }
            }
        }
    } catch (err) {
        const caughtDrift = detectBackfillDrift();
        if (caughtDrift) {
            driftReason = caughtDrift;
        } else if (isAbortError(err) || signal?.aborted) {
            userCancelled = true;
        } else {
            failureErr = err;
        }
    } finally {
        clearBackfillAbortSignal(signal);
        isEpisodicBackfillRunning = false;
        activeBackfillChatKey = '';
        activeBackfillBusyMessage = '';
        const finalDrift = driftReason || activeBackfillDriftReason;
        activeBackfillDriftReason = '';

        // Sync episodicPendingBatchByChat.lastExtractedMesId cleanly without queuing unbackfilled tail turns.
        if (enteredChunkLoop && capturedChatKey) {
            const existingPending = episodicPendingBatchByChat.get(capturedChatKey);
            const existingLast = (
                existingPending?.lastExtractedMesId !== null
                && existingPending?.lastExtractedMesId !== undefined
                && Number.isFinite(Number(existingPending.lastExtractedMesId))
            )
                ? Math.floor(Number(existingPending.lastExtractedMesId))
                : null;
            const committedLast = (
                highestCommittedMesId !== null
                && highestCommittedMesId !== undefined
                && Number.isFinite(Number(highestCommittedMesId))
            )
                ? Math.floor(Number(highestCommittedMesId))
                : null;
            let syncedLast = existingLast;
            if (committedLast !== null) {
                syncedLast = syncedLast !== null ? Math.max(syncedLast, committedLast) : committedLast;
            }
            episodicPendingBatchByChat.set(capturedChatKey, {
                firstPendingMesId: null,
                count: 0,
                lastExtractedMesId: syncedLast,
                queuedByBatcher: false,
            });
        }

        syncEpisodicOperationBusyUi();

        if (!earlyReturnResult) {
            const postCtx = getStContext();
            const postSettings = getSettings();
            const stillSameActiveChat = Boolean(
                !extensionDisabled
                && postSettings.enabled
                && postSettings.enableEpisodicMemory
                && serverPluginAvailable
                && getCurrentEpisodicChatKey(postCtx) === capturedChatKey,
            );

            const batchSuffix = completedBatches > 0
                ? ` (${completedBatches} of ${totalChunks} ${totalChunks === 1 ? 'batch' : 'batches'} saved)`
                : '';

            let doneMsg = '';
            let doneState = 'neutral';
            if (finalDrift) {
                doneMsg = `${finalDrift.replace(/\.$/, '')}${batchSuffix}.`;
                doneState = 'warning';
            } else if (userCancelled) {
                doneMsg = completedBatches > 0
                    ? `Backfill cancelled${batchSuffix}.`
                    : 'Backfill cancelled.';
                doneState = 'warning';
            } else if (failureErr) {
                const cleanErrMsg = String(failureErr?.message || 'Unknown error').replace(/\.+$/, '');
                const isStructuredJsonFailure = enteredChunkLoop
                    && /HTTP 502|Malformed JSON|No JSON found|JSON root|reasoning block|Empty JSON/i.test(cleanErrMsg);
                const modelHint = isStructuredJsonFailure
                    ? (completedBatches > 0
                        ? ' Smaller or RP-finetuned models can occasionally emit invalid JSON — saved batches were kept, so you can retry to resume or switch to an instruct model.'
                        : ' Smaller or RP-finetuned models can occasionally emit invalid JSON — retry, lower RP sampler penalties, or connect an instruct model.')
                    : '';
                doneMsg = enteredChunkLoop
                    ? `Backfill failed: ${cleanErrMsg}${batchSuffix}.${modelHint}`
                    : `Could not inspect chat coverage before backfill: ${cleanErrMsg}.`;
                doneState = 'error';
            } else {
                doneMsg = `Backfill complete: scanned ${scannedTurns} earlier ${scannedTurns === 1 ? 'reply' : 'replies'} across ${completedBatches} ${completedBatches === 1 ? 'batch' : 'batches'}.`;
                doneState = 'success';
            }

            if (stillSameActiveChat) {
                if (typeof setStatus === 'function') {
                    setStatus(doneMsg, doneState);
                } else {
                    setDrawerEpisodicStatus(doneMsg, doneState);
                }
                if (doneState === 'success') {
                    notifyToast('success', doneMsg);
                } else if (doneState === 'error') {
                    notifyToast('error', doneMsg);
                } else if (userCancelled && !finalDrift) {
                    notifyToast('info', doneMsg);
                } else {
                    notifyToast('warning', doneMsg);
                }

                if (enteredChunkLoop) {
                    await refreshEpisodicStatusReadout(postCtx, {
                        skipPendingBatchRecovery: true,
                        preserveStatusText: doneMsg,
                        preserveStatusState: doneState,
                    });
                    if (typeof activeModalEpisodicRefresh === 'function') {
                        await activeModalEpisodicRefresh({
                            statusText: doneMsg,
                            statusTone: doneState,
                        });
                    }
                }
            } else {
                resetPausedDrawerEpisodicStatusIfCurrentChat(capturedChatKey);
            }
        }
    }

    if (earlyReturnResult) {
        return earlyReturnResult;
    }

    return {
        ok: !failureErr && !driftReason && !userCancelled,
        skipped: false,
        completedBatches,
        totalChunks,
        scannedTurns,
        cancelled: userCancelled,
        drifted: Boolean(driftReason),
        error: failureErr ? String(failureErr?.message || failureErr) : (driftReason || ''),
    };
}

async function promptEpisodicBackfillFromSurface({
    surface = 'drawer',
    returnFocusTo = null,
    openConfirm = null,
    setStatus = null,
    isSurfaceOpen = null,
} = {}) {
    if (isEpisodicBackfillRunning || isConsolidationRunning) return;
    const ctx = getStContext();
    const settings = getSettings();
    const errMsg = getBackfillPreflightError(ctx, settings);
    if (errMsg) {
        if (typeof setStatus === 'function') {
            setStatus(errMsg, 'warning');
        } else {
            setDrawerEpisodicStatus(errMsg, 'warning');
        }
        notifyToast('warning', errMsg);
        return;
    }

    const promptSeq = ++backfillPromptSeq;
    const currentChatKey = getCurrentEpisodicChatKey(ctx);
    let stats = (cachedEpisodicInspectStats && cachedEpisodicInspectStats.chatKey === currentChatKey)
        ? cachedEpisodicInspectStats.stats
        : null;
    if (!stats) {
        try {
            const fresh = await fetchFreshEpisodicInspectStats(ctx);
            if (
                promptSeq !== backfillPromptSeq
                || isEpisodicBackfillRunning
                || isConsolidationRunning
                || (typeof isSurfaceOpen === 'function' && !isSurfaceOpen())
            ) {
                return;
            }
            const postCtxCheck = getStContext();
            const postSettingsCheck = getSettings();
            if (
                getBackfillPreflightError(postCtxCheck, postSettingsCheck)
                || getCurrentEpisodicChatKey(postCtxCheck) !== currentChatKey
            ) {
                return;
            }
            stats = fresh.stats;
            if (fresh.chatKey && fresh.chatKey === currentChatKey) {
                cachedEpisodicInspectStats = { chatKey: fresh.chatKey, stats };
            }
        } catch (err) {
            if (
                promptSeq !== backfillPromptSeq
                || isEpisodicBackfillRunning
                || isConsolidationRunning
                || (typeof isSurfaceOpen === 'function' && !isSurfaceOpen())
                || getCurrentEpisodicChatKey() !== currentChatKey
            ) {
                return;
            }
            const failMsg = `Could not inspect chat coverage: ${err?.message || 'Unknown error'}`;
            if (typeof setStatus === 'function') {
                setStatus(failMsg, 'warning');
            } else {
                setDrawerEpisodicStatus(failMsg, 'warning');
            }
            notifyToast('warning', failMsg);
            return;
        }
    }

    if (
        promptSeq !== backfillPromptSeq
        || isEpisodicBackfillRunning
        || isConsolidationRunning
        || (typeof isSurfaceOpen === 'function' && !isSurfaceOpen())
    ) {
        return;
    }
    const liveCtx = getStContext() || ctx;
    const liveSettings = getSettings();
    if (
        getBackfillPreflightError(liveCtx, liveSettings)
        || getCurrentEpisodicChatKey(liveCtx) !== currentChatKey
    ) {
        return;
    }

    const plan = computeEpisodicBackfillPlan(liveCtx?.chat, stats, {
        windowSize: liveSettings.episodicWindowSize,
    });
    if (currentChatKey) {
        cachedEpisodicBackfillPlan = { chatKey: currentChatKey, plan };
    }
    syncDrawerEpisodicPreflightUi(plan);

    if (!plan.hasUnindexed || plan.chunks.length === 0) {
        const upToDateMsg = 'All earlier replies are already indexed.';
        if (typeof setStatus === 'function') {
            setStatus(upToDateMsg, 'success');
        } else {
            setDrawerEpisodicStatus(upToDateMsg, 'success');
        }
        notifyToast('info', upToDateMsg);
        return;
    }

    const confirmMessage = plan.confirmText || formatEpisodicBackfillConfirmMessage(plan);
    const onConfirm = () => runEpisodicBackfill({ setStatus });
    if (surface === 'modal' && typeof openConfirm === 'function') {
        closeDrawerBackfillConfirm({ restoreFocus: false });
        openConfirm({
            message: confirmMessage,
            tone: 'accent',
            returnFocusTo,
            onConfirm,
        });
    } else {
        openDrawerBackfillConfirm({
            message: confirmMessage,
            returnFocusTo,
            onConfirm,
        });
    }
}

export async function runMemorySleepConsolidation({
    mode = '',
    dryRun = false,
    vaultId = null,
    onProgress = null,
    setStatus = null,
    signal = undefined,
} = {}) {
    if (isEpisodicBackfillRunning) {
        const busyWarn = 'Episodic backfill is currently running. Wait for it to finish or cancel it before running Memory Sleep.';
        if (typeof setStatus === 'function') {
            setStatus(busyWarn, 'warning');
        } else {
            setDrawerEpisodicStatus(busyWarn, 'warning');
        }
        notifyToast('warning', busyWarn);
        return {
            ok: false,
            skipped: true,
            error: busyWarn,
        };
    }
    backfillPromptSeq += 1;
    closeDrawerBackfillConfirm({ restoreFocus: false });
    const settings = getSettings();
    const pausedWarn = getMemorySleepPausedWarning(settings);
    if (pausedWarn) {
        if (typeof setStatus === 'function') {
            setStatus(pausedWarn, 'warning');
        } else {
            setDrawerEpisodicStatus(pausedWarn, 'warning');
        }
        notifyToast('warning', pausedWarn);
        return {
            ok: false,
            skipped: true,
            error: pausedWarn,
        };
    }
    const context = getStContext();
    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        throw new Error('Open a chat before running Memory Sleep.');
    }
    const expectedChatKey = getChatLineageKey(lineage);
    const assertSameChat = () => {
        const live = getSettings();
        if (extensionDisabled || !live.enabled || !live.enableEpisodicMemory) {
            throw createAbortError('Memory Sleep cancelled (RavenVault paused).');
        }
        if (expectedChatKey && getCurrentEpisodicChatKey() !== expectedChatKey) {
            throw createAbortError('Active chat changed during Memory Sleep.');
        }
    };

    const rawMode = String(mode ?? '').trim().toLowerCase();
    const effectiveMode = ALLOWED_CONSOLIDATION_MODES.has(rawMode)
        ? rawMode
        : settings.episodicConsolidationMode;
    const reportProgress = (msg) => {
        if (typeof setStatus === 'function') setStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };

    // Drain any in-flight extraction on this chat first, recover durable `lastExtractedMesId` after
    // reloads/chat switches if needed, and flush any remaining pending batch turns (failure-atomically,
    // linked to `signal` so Cancel aborts immediately).
    if (!dryRun && expectedChatKey) {
        throwIfAborted(signal, 'Memory Sleep cancelled.');
        await awaitInFlightEpisodicExtractionsForChat(expectedChatKey, signal);
        await raceWithAbortSignal(
            episodicSyncQueue.catch(() => null),
            signal,
            'Memory Sleep cancelled.',
        );
        assertSameChat();
        throwIfAborted(signal, 'Memory Sleep cancelled.');

        const currentInterval = clampInt(getSettings().episodicExtractInterval, 1, 8, 1);
        const needsPostDeleteRecovery = pendingPostDeleteBatchChats.has(expectedChatKey);
        const hasQueuedRamBatch = Boolean(episodicPendingBatchByChat.get(expectedChatKey)?.queuedByBatcher)
            || needsPostDeleteRecovery;
        if ((currentInterval > 1 || hasQueuedRamBatch) && !episodicPendingBatchByChat.has(expectedChatKey)) {
            await raceWithAbortSignal(
                refreshEpisodicStatusReadout(context),
                signal,
                'Memory Sleep cancelled.',
            );
            assertSameChat();
            throwIfAborted(signal, 'Memory Sleep cancelled.');
        }

        const liveChatNow = Array.isArray((getStContext() || context)?.chat)
            ? (getStContext() || context).chat
            : [];
        const pendingBatch = (currentInterval > 1 || Boolean(episodicPendingBatchByChat.get(expectedChatKey)?.queuedByBatcher))
            ? reconcilePendingBatchWithChat(
                expectedChatKey,
                liveChatNow,
                undefined,
                { allowRecoveryFromLastExtracted: currentInterval > 1 },
            )
            : null;
        if (pendingBatch && pendingBatch.firstPendingMesId !== null && liveChatNow.length > 0) {
            let tailAssistantMesId = -1;
            for (let idx = liveChatNow.length - 1; idx >= pendingBatch.firstPendingMesId; idx -= 1) {
                const m = liveChatNow[idx];
                if (m && !m.is_user && !m.is_system && !m.extra?.is_quiet && !hasMessageErrorFlag(m)) {
                    tailAssistantMesId = idx;
                    break;
                }
            }
            if (tailAssistantMesId >= pendingBatch.firstPendingMesId) {
                reportProgress('Flushing pending episodic turns before Memory Sleep...');
                await enqueuePostTurnEpisodicExtraction(getStContext() || context, {
                    targetMesId: tailAssistantMesId,
                    batchStartMesId: pendingBatch.firstPendingMesId < tailAssistantMesId
                        ? pendingBatch.firstPendingMesId
                        : null,
                    batchTurnCount: Math.max(1, pendingBatch.count || 1),
                    allowUserMessage: false,
                    externalSignal: signal,
                });
                throwIfAborted(signal, 'Memory Sleep cancelled.');
                assertSameChat();
            }
        }
    }

    throwIfAborted(signal, 'Memory Sleep cancelled.');
    assertSameChat();

    // H2: Re-snapshot live lineage AFTER draining/flushing pending extractions so prepare,
    // 1-stage consolidate, and 3-stage finalize always reflect the post-flush timeline state.
    const liveContext = getStContext() || context;
    const postFlushLineage = extractChatLineageAndPresence(liveContext);
    if (!hasActiveChatLineage(postFlushLineage)) {
        throw createAbortError('Active chat closed during Memory Sleep.');
    }
    if (expectedChatKey && getChatLineageKey(postFlushLineage) !== expectedChatKey) {
        throw createAbortError('Active chat changed during Memory Sleep.');
    }
    const buildTimelineFingerprint = (lin) => JSON.stringify({
        headMesId: lin.headMesId,
        activeSwipes: lin.activeSwipes ?? {},
        messageHashes: Array.isArray(lin.messageHashes)
            ? lin.messageHashes.slice(0, Math.max(0, (lin.headMesId ?? -1) + 1))
            : [],
    });
    const preparedFingerprint = buildTimelineFingerprint(postFlushLineage);
    const assertTimelineUnchanged = () => {
        assertSameChat();
        const currentLin = extractChatLineageAndPresence(getStContext() || liveContext);
        if (!hasActiveChatLineage(currentLin) || buildTimelineFingerprint(currentLin) !== preparedFingerprint) {
            throw createAbortError('Chat timeline changed during Memory Sleep.');
        }
    };

    if (effectiveMode === 'deterministic' || (settings.compilerSource === 'custom' && settings.compilerApiUrl)) {
        reportProgress(
            effectiveMode === 'llm'
                ? 'Auditing active chat facts for contradictions...'
                : 'Running Memory Sleep (no AI calls) on this chat\'s ledger...',
        );
        const resp = await fetch(`${PLUGIN_BASE}/episodic/consolidate`, {
            method: 'POST',
            headers: getRequestHeaders(),
            ...(signal ? { signal } : {}),
            body: JSON.stringify({
                scopeKey: postFlushLineage.scopeKey,
                mainChat: postFlushLineage.mainChat,
                chatId: postFlushLineage.chatId,
                chatIntegrity: postFlushLineage.chatIntegrity,
                chatName: postFlushLineage.chatName,
                headMesId: postFlushLineage.headMesId,
                activeSwipes: postFlushLineage.activeSwipes,
                currentTick: postFlushLineage.currentTick,
                mode: effectiveMode,
                writeToVault: false,
                dryRun: Boolean(dryRun),
                ...(effectiveMode === 'llm' ? { apiBaseUrl: settings.compilerApiUrl } : {}),
            }),
        });
        if (!resp?.ok) {
            const rawText = await resp.text().catch(() => '');
            throw new Error(formatPluginHttpError(resp.status, rawText, {
                endpoint: '/episodic/consolidate',
                compilerApiUrl: settings.compilerApiUrl,
                pluginConnected: serverPluginAvailable,
            }));
        }
        const data = await resp.json();
        if (!data?.ok) {
            throw new Error(data?.error || 'Memory Sleep failed.');
        }
        return data;
    }

    if (typeof liveContext?.generateRaw !== 'function') {
        throw new Error('SillyTavern Active API (generateRaw) is unavailable. Switch Memory Sleep to Deterministic Pruning (No AI calls) or connect an AI API.');
    }

    reportProgress('Preparing contradiction audit for this chat\'s ledger...');
    const prepResp = await fetch(`${PLUGIN_BASE}/episodic/consolidate/prepare`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            scopeKey: postFlushLineage.scopeKey,
            mainChat: postFlushLineage.mainChat,
            chatId: postFlushLineage.chatId,
            chatIntegrity: postFlushLineage.chatIntegrity,
            chatName: postFlushLineage.chatName,
            headMesId: postFlushLineage.headMesId,
            activeSwipes: postFlushLineage.activeSwipes,
            currentTick: postFlushLineage.currentTick,
            mode: 'llm',
            writeToVault: false,
        }),
    });
    if (!prepResp?.ok) {
        const rawText = await prepResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(prepResp.status, rawText, {
            endpoint: '/episodic/consolidate/prepare',
            pluginConnected: serverPluginAvailable,
        }));
    }
    const prepared = await prepResp.json();
    if (!prepared?.ok) {
        throw new Error(prepared?.error || 'Memory Sleep prepare failed.');
    }

    let contradictionReply = '';
    if (prepared.contradictionCheck?.systemPrompt && prepared.contradictionCheck?.userPrompt) {
        throwIfAborted(signal, 'Memory Sleep cancelled.');
        assertTimelineUnchanged();
        reportProgress('Auditing active chat facts for contradictions...');
        const reply = await raceWithAbortSignal(
            runStActiveStructuredGeneration(liveContext, {
                systemPrompt: prepared.contradictionCheck.systemPrompt,
                prompt: prepared.contradictionCheck.userPrompt,
                responseLength: 1200,
                trimNames: false,
                structuredJson: true,
            }),
            signal,
            'Memory Sleep cancelled.',
        );
        throwIfAborted(signal, 'Memory Sleep cancelled.');
        assertTimelineUnchanged();
        contradictionReply = String(reply ?? '');
    }

    throwIfAborted(signal, 'Memory Sleep cancelled.');
    assertTimelineUnchanged();
    reportProgress(
        dryRun
            ? 'Previewing Memory Sleep results for this chat\'s ledger...'
            : 'Pruning contradictions in this chat\'s ledger...',
    );
    const finResp = await fetch(`${PLUGIN_BASE}/episodic/consolidate/finalize`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            scopeKey: postFlushLineage.scopeKey,
            mainChat: postFlushLineage.mainChat,
            chatId: postFlushLineage.chatId,
            chatIntegrity: postFlushLineage.chatIntegrity,
            chatName: postFlushLineage.chatName,
            branchId: prepared.branchId,
            headMesId: postFlushLineage.headMesId,
            activeSwipes: postFlushLineage.activeSwipes,
            currentTick: postFlushLineage.currentTick,
            mode: 'llm',
            writeToVault: false,
            prepared,
            contradictionReply,
            dryRun: Boolean(dryRun),
        }),
    });
    if (!finResp?.ok) {
        const rawText = await finResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(finResp.status, rawText, {
            endpoint: '/episodic/consolidate/finalize',
            pluginConnected: serverPluginAvailable,
        }));
    }
    const finData = await finResp.json();
    if (!finData?.ok) {
        throw new Error(finData?.error || 'Memory Sleep finalize failed.');
    }
    return finData;
}

export async function fetchVaultRagQuery(chatArray, { type, scope = 'all' } = {}) {
    const settings = getSettings();
    const { latestTurnText, priorContextText, queryText } = extractQueryWindow(
        chatArray,
        settings.queryMessages,
        { type },
    );
    if (!latestTurnText) {
        return {
            injectedPrompt: '',
            hits: [],
            neighborSummaries: [],
            directorHook: null,
            tokenEstimate: 0,
            latencyMs: 0,
            gatedOut: true,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: getEffectiveEmbedderMode(settings),
                embedderFallbackReason: null,
                directorHook: null,
            },
        };
    }

    const context = getContext();
    const tiers = resolveActiveTiers(context, { scope });
    let episodicPayload = null;
    if (settings.enableEpisodicMemory === true && canUseEpisodicMemory()) {
        const hasCanonicalChat = Array.isArray(context?.chat) && context.chat.length > 0;
        const lineage = extractChatLineageAndPresence(context, {
            chatOverride: hasCanonicalChat ? null : (Array.isArray(chatArray) && chatArray.length > 0 ? chatArray : null),
            excludeLastMessage: hasCanonicalChat && type === 'swipe',
        });
        if (hasActiveChatLineage(lineage)) {
            episodicPayload = {
                enabled: true,
                scopeKey: lineage.scopeKey,
                mainChat: lineage.mainChat,
                chatId: lineage.chatId,
                chatIntegrity: lineage.chatIntegrity,
                chatName: lineage.chatName,
                headMesId: lineage.headMesId,
                activeSwipes: lineage.activeSwipes,
                currentTick: lineage.currentTick,
                presentCharacters: lineage.presentCharacters,
                budgetRatio: tiers.length === 0 ? 1.0 : (settings.episodicBudgetPct / 100),
            };
        }
    }

    if (tiers.length === 0 && !episodicPayload) {
        return {
            injectedPrompt: '',
            hits: [],
            neighborSummaries: [],
            directorHook: null,
            tokenEstimate: 0,
            latencyMs: 0,
            gatedOut: true,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: getEffectiveEmbedderMode(settings),
                embedderFallbackReason: null,
                directorHook: null,
            },
        };
    }

    const resp = await fetch(`${PLUGIN_BASE}/query`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            vaultId: tiers[0]?.vaultId ?? '',
            tiers,
            externalPath: getEffectiveExternalPath(settings),
            ...getEmbedderPayload(settings),
            queryText,
            latestTurnText,
            priorContextText,
            activeCharacter: context?.name2 ?? '',
            characterMode: settings.characterMode,
            tokenBudget: settings.tokenBudget,
            maxPrimarySections: settings.maxPrimarySections,
            expandHops: settings.expandHops ? 1 : 0,
            enableWorldDirector: Boolean(settings.enableWorldDirector),
            ...(episodicPayload ? { episodic: episodicPayload } : {}),
        }),
    });

    if (!resp.ok) {
        throw new Error(`RavenVault query HTTP ${resp.status}: ${await resp.text()}`);
    }
    return resp.json();
}

function formatTelemetryReadout(telemetry) {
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

function formatGatedPreviewValue(meta) {
    if (!meta?.hasRun) {
        return '(No lore retrieved on last turn)';
    }
    if (meta.telemetry) {
        return `(0 relevant hits \u2014 gated out cleanly | ${formatTelemetryReadout(meta.telemetry)})`;
    }
    return '(0 relevant hits \u2014 gated out cleanly)';
}

function formatRetrievalSummary(meta) {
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

function formatDrawerPreviewSummary(meta) {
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

function syncDrawerPreviewSummary() {
    const summaryEl = getById('ravenvault_preview_summary');
    if (!summaryEl) return;
    const text = formatDrawerPreviewSummary(lastQueryMeta);
    const spanEl = summaryEl.querySelector?.('span');
    if (spanEl) {
        spanEl.textContent = text;
    } else {
        summaryEl.textContent = text;
    }
}

function syncModalPreviewReadout() {
    const summaryEl = getById('ravenvault_modal_retrieval_summary');
    if (summaryEl) {
        summaryEl.textContent = formatRetrievalSummary(lastQueryMeta);
    }
    const modalPreviewEl = getById('ravenvault_modal_last_preview');
    if (modalPreviewEl) {
        modalPreviewEl.value = lastQueryMeta.text || formatGatedPreviewValue(lastQueryMeta);
    }
}

function updatePreviewUi(result, formattedPrompt = null) {
    const textToShow = formattedPrompt !== null ? formattedPrompt : (result?.injectedPrompt ?? '');
    const telemetry = result?.telemetry && typeof result.telemetry === 'object' ? result.telemetry : null;
    lastQueryMeta = {
        text: textToShow || '',
        latencyMs: Number(result?.latencyMs ?? 0) || 0,
        tokenEstimate: Number(result?.tokenEstimate ?? 0) || 0,
        hitCount: Array.isArray(result?.hits) ? result.hits.length : 0,
        episodicHitCount: Array.isArray(result?.episodicHits) ? result.episodicHits.length : 0,
        linkCount: Array.isArray(result?.neighborSummaries) ? result.neighborSummaries.length : 0,
        hasRun: Boolean(result),
        telemetry,
    };

    const previewEl = getById('ravenvault_last_preview');
    if (previewEl) {
        previewEl.value = textToShow || formatGatedPreviewValue(lastQueryMeta);
    }
    if (result) {
        const episodicPart = lastQueryMeta.episodicHitCount > 0
            ? `, ${lastQueryMeta.episodicHitCount} episodic`
            : '';
        const fallbackNote = telemetry?.embedderFallbackReason
            ? ` | Fallback: ${telemetry.embedderFallbackReason}`
            : '';
        if (serverPluginOutdated && serverPluginOutdatedMessage) {
            setDrawerStatusStrip(
                `${serverPluginOutdatedMessage}${fallbackNote}`,
                'warning',
            );
        } else {
            setDrawerStatusStrip(
                `Last query: ${lastQueryMeta.latencyMs}ms | ~${lastQueryMeta.tokenEstimate} tok | ${lastQueryMeta.hitCount} section(s), ${lastQueryMeta.linkCount} 1-hop link(s)${episodicPart}${fallbackNote}`,
                telemetry?.embedderFallbackReason ? 'warning' : 'neutral',
            );
        }
    }
    syncDrawerPreviewSummary();
    syncModalPreviewReadout();
}

function clearExtensionPrompts(settings = getSettings()) {
    setExtensionPrompt(
        EXTENSION_PROMPT_KEY,
        '',
        settings.position,
        settings.depth,
        settings.scanWorldInfo,
        settings.role,
    );
    setExtensionPrompt(
        LEGACY_EXTENSION_PROMPT_KEY,
        '',
        settings.position,
        settings.depth,
        settings.scanWorldInfo,
        settings.role,
    );
}

function clearPromptAndUi({ clearUi = false } = {}) {
    const settings = getSettings();
    clearExtensionPrompts(settings);
    if (clearUi) {
        lastQueryMeta = {
            text: '',
            latencyMs: 0,
            tokenEstimate: 0,
            hitCount: 0,
            episodicHitCount: 0,
            linkCount: 0,
            hasRun: false,
            telemetry: null,
        };
        const previewEl = getById('ravenvault_last_preview');
        if (previewEl) previewEl.value = '';
        if (!serverPluginAvailable) {
            const offlineTone = nimoWalkthroughVariant === 'nimo_multiplayer'
                ? 'neutral'
                : (nimoWalkthroughVariant === 'nimo_branch' || nimoWalkthroughVariant === 'legacy_plugin' ? 'warning' : 'error');
            const offlineFallback = nimoWalkthroughVariant === 'nimo_multiplayer'
                ? 'RavenVault is paused on NimoTavern Multiplayer.'
                : (nimoWalkthroughVariant === 'nimo_branch'
                    ? 'NimoFramework backend not loaded yet. Switch RavenVault to the nimo branch and reload.'
                    : (nimoWalkthroughVariant === 'legacy_plugin'
                        ? LEGACY_PLUGIN_UPGRADE_NOTICE
                        : 'Server plugin unavailable. Enable enableServerPlugins in config.yaml.'));
            setDrawerStatusStrip(
                serverPluginLastError || offlineFallback,
                offlineTone,
            );
        } else if (serverPluginOutdated && serverPluginOutdatedMessage) {
            setDrawerStatusStrip(serverPluginOutdatedMessage, 'warning');
        } else {
            setDrawerStatusStrip('', 'neutral');
        }
        syncDrawerPreviewSummary();
        syncModalPreviewReadout();
    }
}

function updateKvWarning(position) {
    const warnEl = getById('ravenvault_kv_warning');
    if (!warnEl) return;
    const isNonInChat = Number(position) !== IN_CHAT_POSITION;
    setElementHidden(warnEl, !isNonInChat);
}

function updateEmbedderUi(embedderMode) {
    const boxEl = getById('ravenvault_openai_embedder_box');
    if (!boxEl) return;
    const isOpenAi = embedderMode === 'openai';
    setElementHidden(boxEl, !isOpenAi);
}

function syncEmbedderModeSelectUi(settings = getSettings()) {
    const selectEl = getById('ravenvault_embedder_mode');
    const effectiveMode = getEffectiveEmbedderMode(settings);
    if (selectEl) {
        const allowLocal = canUseLocalTransformers();
        const existingOpt = selectEl.querySelector?.('option[value="transformers"]') ?? null;
        if (!allowLocal) {
            if (existingOpt) {
                savedTransformersOptionNode = existingOpt;
                existingOpt.remove?.();
            }
        } else if (!existingOpt && savedTransformersOptionNode) {
            if (typeof selectEl.prepend === 'function') {
                selectEl.prepend(savedTransformersOptionNode);
            } else {
                selectEl.insertBefore?.(savedTransformersOptionNode, selectEl.firstChild ?? null);
            }
        }
        if ('value' in selectEl) {
            selectEl.value = effectiveMode;
        }
    }
    updateEmbedderUi(effectiveMode);
}

function populateVaultSelect(selectEl, vaults, { noneLabel, selectedValue, extraValue = '', extraSuffix = '' }) {
    if (!selectEl) return;
    clearElementChildren(selectEl);
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        selectEl.value = selectedValue;
        return;
    }
    const addOpt = (value, label) => {
        const opt = document.createElement('option');
        if (!opt) return;
        opt.value = value;
        opt.textContent = label;
        if (value === selectedValue) {
            opt.selected = true;
        }
        selectEl.appendChild?.(opt);
    };

    addOpt('none', noneLabel);
    const seen = new Set(['none']);
    for (const v of vaults) {
        if (seen.has(v)) continue;
        seen.add(v);
        addOpt(v, v);
    }
    if (extraValue && !seen.has(extraValue)) {
        addOpt(extraValue, extraSuffix ? `${extraValue} ${extraSuffix}` : extraValue);
    }
    selectEl.value = selectedValue;
}

function refreshScopeControls(context = getContext(), { forceSyncOverridesOpen = false, skipPinnedSummary = false } = {}) {
    const settings = getSettings();
    const globalEl = getById('ravenvault_vault_id');
    const activeCountEl = getById('ravenvault_active_vault_count');
    const scopeLabelEl = getById('ravenvault_scope_label');
    const scopeEl = getById('ravenvault_scope_vault_id');
    const scopeHintEl = getById('ravenvault_scope_hint');
    const chatEl = getById('ravenvault_chat_vault_id');
    const overridesDetailsEl = getById('ravenvault_overrides_details');
    const overridesBadgeEl = getById('ravenvault_overrides_badge');

    const globalVal = settings.globalVaultId || 'none';
    populateVaultSelect(globalEl, cachedVaultList, {
        noneLabel: '(None)',
        selectedValue: globalVal,
        extraValue: globalVal !== 'none' ? globalVal : '',
        extraSuffix: cachedVaultList.length === 0 ? '(new)' : '(missing)',
    });

    if (activeCountEl) {
        const activeCount = globalVal !== 'none' ? cachedVaultCounts?.[globalVal] : undefined;
        if (typeof activeCount === 'number' && Number.isFinite(activeCount)) {
            activeCountEl.textContent = `${activeCount} ${activeCount === 1 ? 'note' : 'notes'}`;
            setElementHidden(activeCountEl, false);
        } else {
            setElementHidden(activeCountEl, true);
        }
    }

    const extRowEl = getById('ravenvault_external_path_row');
    const extTextEl = getById('ravenvault_external_path_text');
    const extPath = getEffectiveExternalPath(settings);
    if (extRowEl) {
        if (extPath) {
            if (extTextEl) {
                extTextEl.textContent = `External folder: ${extPath}`;
                extTextEl.title = extPath;
                extTextEl.setAttribute?.('title', extPath);
            }
            setElementHidden(extRowEl, false);
        } else {
            if (extTextEl) {
                extTextEl.textContent = '';
                extTextEl.title = '';
                extTextEl.removeAttribute?.('title');
            }
            setElementHidden(extRowEl, true);
        }
    }

    const isGroup = Boolean(context?.groupId);
    const avatar = isGroup ? '' : getActiveCharacterAvatar(context);
    const hasScopeTarget = isGroup || Boolean(avatar);
    if (scopeLabelEl) {
        scopeLabelEl.textContent = isGroup ? 'Group Vault:' : 'Character Vault:';
    }
    let scopeVal = 'none';
    if (isGroup) {
        scopeVal = String(settings.groupVaults?.[String(context.groupId)] ?? '').trim() || 'none';
    } else if (avatar) {
        scopeVal = String(settings.characterVaults?.[avatar] ?? '').trim() || 'none';
    }
    populateVaultSelect(scopeEl, cachedVaultList, {
        noneLabel: '(None)',
        selectedValue: scopeVal,
        extraValue: scopeVal !== 'none' ? scopeVal : '',
        extraSuffix: '(missing)',
    });
    if (scopeEl && 'disabled' in scopeEl) {
        scopeEl.disabled = !hasScopeTarget;
    }
    setElementHidden(scopeHintEl, hasScopeTarget);

    const chatVal = getChatVaultOverride(context) || 'none';
    populateVaultSelect(chatEl, cachedVaultList, {
        noneLabel: '(None / Auto)',
        selectedValue: chatVal,
        extraValue: chatVal !== 'none' ? chatVal : '',
        extraSuffix: '(missing)',
    });

    const activeOverridesCount = (scopeVal !== 'none' ? 1 : 0) + (chatVal !== 'none' ? 1 : 0);
    if (overridesBadgeEl) {
        const hasOverrides = activeOverridesCount > 0;
        const tone = hasOverrides ? 'accent' : 'neutral';
        overridesBadgeEl.textContent = hasOverrides ? `${activeOverridesCount} active` : 'Optional';
        overridesBadgeEl.setAttribute?.('data-tone', tone);
        if (overridesBadgeEl.dataset) {
            overridesBadgeEl.dataset.tone = tone;
        }
    }
    if (overridesDetailsEl) {
        const becameActive = prevActiveOverridesCount === 0 && activeOverridesCount > 0;
        if (forceSyncOverridesOpen || !hasSyncedInitialOverrides) {
            overridesDetailsEl.open = activeOverridesCount > 0;
            hasSyncedInitialOverrides = true;
        } else if (becameActive) {
            overridesDetailsEl.open = true;
        }
    }
    prevActiveOverridesCount = activeOverridesCount;

    refreshTargetIndicators(context);
    syncLibraryStateUi();
    if (!skipPinnedSummary) {
        void refreshDrawerPinnedSummary(context);
    }
}

/**
 * Passive generation interceptor invoked by SillyTavern `runGenerationInterceptors`.
 */
export async function ravenvaultInterceptor(chat, _contextSize, _abort, type) {
    const settings = getSettings();
    // Always clear previous turn's prompt first (including legacy slot) so stale lore never persists or double-injects.
    clearExtensionPrompts(settings);

    const normalizedType = String(type ?? '').trim().toLowerCase();
    if (extensionDisabled || normalizedType === 'quiet' || normalizedType === 'impersonate') return;
    if (normalizedType && activeGenerationMeta.inFlight && !activeGenerationMeta.ended) {
        activeGenerationMeta.type = normalizedType;
    }
    if (!settings.enabled) return;

    try {
        const result = await fetchVaultRagQuery(chat, { type });
        const formatted = formatInjectedPromptWithTemplate(
            result?.injectedPrompt,
            settings.promptTemplate,
            getContext()?.substituteParams,
        );
        updatePreviewUi(result, formatted);
        if (formatted) {
            setExtensionPrompt(
                EXTENSION_PROMPT_KEY,
                formatted,
                settings.position,
                settings.depth,
                Boolean(settings.scanWorldInfo),
                settings.role,
            );
        }
    } catch (err) {
        console.error('[RavenVault] Interceptor query failed:', err);
    }
}

// Expose immediately on globalThis for ST's `runGenerationInterceptors`.
globalThis.ravenvaultInterceptor = ravenvaultInterceptor;

function parseCoarseBrowserFromUa(ua) {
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

function sanitizeDiagnosticShortToken(value, { fallback = 'unknown', maxLen = 64 } = {}) {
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

function sanitizeDiagnosticEmbedderModel(rawModel, embedderMode = '') {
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

function parseOptionalFiniteNumber(raw) {
    if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
        return null;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

function isLocalDefaultEndpointUrl(rawUrl, defaultPort) {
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

function readSafeHostSettingValue(raw, { fallback = 'unknown', emptyValue = 'unknown' } = {}) {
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

function scrubDiagnosticReason(raw) {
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

export function buildScrubbedDiagnosticsReport({
    settings = getSettings(),
    context = getStContext(),
    lastQuery = lastQueryMeta,
    pluginAvailable = serverPluginAvailable,
    pluginVersion = serverPluginVersion,
    pluginCapabilities = serverPluginCapabilities,
    userAgent = globalThis.navigator?.userAgent,
    sillyTavernGlobal = globalThis.SillyTavern,
} = {}) {
    const s = settings && typeof settings === 'object' ? settings : {};
    const ctx = context && typeof context === 'object' ? context : null;
    const lq = lastQuery && typeof lastQuery === 'object' ? lastQuery : null;
    const caps = pluginCapabilities && typeof pluginCapabilities === 'object' ? pluginCapabilities : null;

    const rawEmbedderMode = String(s.embedderMode ?? '').trim().toLowerCase();
    const embedderMode = ALLOWED_EMBEDDER_MODES.has(rawEmbedderMode)
        ? rawEmbedderMode
        : DEFAULT_SETTINGS.embedderMode;

    let embedderEndpointKind = 'none';
    if (embedderMode === 'openai') {
        const rawEmbedderUrl = String(s.embedderApiUrl ?? '').trim();
        if (rawEmbedderUrl) {
            embedderEndpointKind = isLocalDefaultEndpointUrl(rawEmbedderUrl, 11434)
                ? 'local-default'
                : 'custom';
        }
    }

    const rawCompilerSource = String(s.compilerSource ?? '').trim().toLowerCase();
    const compilerSource = ALLOWED_COMPILER_SOURCES.has(rawCompilerSource)
        ? rawCompilerSource
        : DEFAULT_SETTINGS.compilerSource;

    let compilerEndpointKind = 'st_active';
    if (compilerSource === 'custom') {
        compilerEndpointKind = isLocalDefaultEndpointUrl(s.compilerApiUrl, 5001)
            ? 'local-default'
            : 'custom';
    }

    const rawPosition = Number(s.position);
    const position = ALLOWED_POSITIONS.has(rawPosition) ? rawPosition : DEFAULT_SETTINGS.position;

    const rawRole = Number(s.role);
    const role = (rawRole === 0 || rawRole === 1 || rawRole === 2) ? rawRole : DEFAULT_SETTINGS.role;

    const rawConsolidationMode = String(s.episodicConsolidationMode ?? '').trim().toLowerCase();
    const episodicConsolidationMode = ALLOWED_CONSOLIDATION_MODES.has(rawConsolidationMode)
        ? rawConsolidationMode
        : DEFAULT_SETTINGS.episodicConsolidationMode;

    const rawPromptTemplate = typeof s.promptTemplate === 'string'
        ? s.promptTemplate
        : DEFAULT_SETTINGS.promptTemplate;

    const resolvedPluginAvailable = Boolean(pluginAvailable);
    const rawRuntime = String(caps?.runtime ?? '').trim().toLowerCase();
    let runtime = 'unknown';
    if (rawRuntime === 'nimo') {
        runtime = 'nimo';
    } else if (resolvedPluginAvailable && rawRuntime === 'node') {
        runtime = 'node';
    }
    const resolvedPluginVersion = resolvedPluginAvailable
        ? sanitizeDiagnosticShortToken(pluginVersion, { fallback: 'unavailable', maxLen: 48 })
        : 'unavailable';

    const hostAppVersion = sanitizeDiagnosticShortToken(
        ctx?.version ?? sillyTavernGlobal?.version,
        { fallback: 'unknown', maxLen: 64 },
    );

    const rawPostProc = ctx?.chatCompletionSettings?.custom_prompt_post_processing
        ?? ctx?.powerUserSettings?.custom_prompt_post_processing;
    const hostPromptPostProcessing = readSafeHostSettingValue(rawPostProc, {
        fallback: 'unknown',
        emptyValue: 'none',
    });
    const mainApi = readSafeHostSettingValue(ctx?.mainApi, {
        fallback: 'unknown',
        emptyValue: 'unknown',
    });

    const rawTelemetry = lq?.telemetry && typeof lq.telemetry === 'object' ? lq.telemetry : null;
    const rawTopCosine = rawTelemetry ? parseOptionalFiniteNumber(rawTelemetry.topCosine) : null;
    const rawTopBm25 = rawTelemetry ? parseOptionalFiniteNumber(rawTelemetry.topBm25) : null;
    const rawGazetteerHits = rawTelemetry ? parseOptionalFiniteNumber(rawTelemetry.gazetteerHits) : null;
    const telemetry = rawTelemetry
        ? {
            topCosine: rawTopCosine !== null
                ? Number(rawTopCosine.toFixed(4))
                : null,
            topBm25: rawTopBm25 !== null
                ? Number(rawTopBm25.toFixed(4))
                : null,
            gazetteerHits: rawGazetteerHits !== null
                ? Math.max(0, Math.floor(rawGazetteerHits))
                : null,
            embedderFallbackReason: scrubDiagnosticReason(rawTelemetry.embedderFallbackReason),
        }
        : null;

    const sanitizedEmbedderModel = sanitizeDiagnosticEmbedderModel(s.embedderModel, embedderMode);

    const payload = {
        extensionVersion: EXTENSION_VERSION,
        serverPluginVersion: resolvedPluginVersion,
        serverPluginAvailable: resolvedPluginAvailable,
        runtime,
        hostAppVersion,
        browser: parseCoarseBrowserFromUa(userAgent),
        hostPromptPostProcessing,
        mainApi,
        settings: {
            enabled: Boolean(s.enabled),
            embedderMode,
            ...(sanitizedEmbedderModel !== undefined ? { embedderModel: sanitizedEmbedderModel } : {}),
            embedderEndpointKind,
            hasEmbedderSecretKey: Boolean(String(s.embedderSecretKey ?? '').trim()),
            characterMode: s.characterMode === 'world_narrator' ? 'world_narrator' : 'character',
            tokenBudget: clampInt(s.tokenBudget, 80, 2500, DEFAULT_SETTINGS.tokenBudget),
            queryMessages: clampInt(s.queryMessages, 1, 10, DEFAULT_SETTINGS.queryMessages),
            maxPrimarySections: clampInt(s.maxPrimarySections, 1, 20, DEFAULT_SETTINGS.maxPrimarySections),
            expandHops: s.expandHops === undefined ? DEFAULT_SETTINGS.expandHops : Boolean(s.expandHops),
            position,
            depth: clampInt(s.depth, 0, 20, DEFAULT_SETTINGS.depth),
            role,
            scanWorldInfo: Boolean(s.scanWorldInfo),
            enableAgentTools: Boolean(s.enableAgentTools),
            enableEpisodicMemory: Boolean(s.enableEpisodicMemory),
            enableWorldDirector: Boolean(s.enableWorldDirector),
            episodicWindowSize: clampInt(s.episodicWindowSize, 2, 12, DEFAULT_SETTINGS.episodicWindowSize),
            episodicExtractInterval: clampInt(s.episodicExtractInterval, 1, 8, DEFAULT_SETTINGS.episodicExtractInterval),
            episodicBudgetPct: clampInt(s.episodicBudgetPct, 15, 50, DEFAULT_SETTINGS.episodicBudgetPct),
            episodicConsolidationMode,
            episodicAutoConsolidateTurns: clampInt(
                s.episodicAutoConsolidateTurns,
                0,
                200,
                DEFAULT_SETTINGS.episodicAutoConsolidateTurns,
            ),
            compilerSource,
            compilerEndpointKind,
            hasExternalPath: Boolean(String(s.externalPath ?? '').trim()),
            hasCustomPromptTemplate: rawPromptTemplate !== '{{text}}',
        },
        lastRetrieval: {
            hasRun: Boolean(lq?.hasRun),
            tokenEstimate: Math.max(0, Math.round(parseOptionalFiniteNumber(lq?.tokenEstimate) ?? 0)),
            hitCount: Math.max(0, Math.floor(parseOptionalFiniteNumber(lq?.hitCount) ?? 0)),
            episodicHitCount: Math.max(0, Math.floor(parseOptionalFiniteNumber(lq?.episodicHitCount) ?? 0)),
            linkCount: Math.max(0, Math.floor(parseOptionalFiniteNumber(lq?.linkCount) ?? 0)),
            latencyMs: Math.max(0, Math.round(parseOptionalFiniteNumber(lq?.latencyMs) ?? 0)),
            telemetry,
        },
    };

    return `### RavenVault Diagnostics (Scrubbed)\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

const copyResetTimers = new WeakMap();

async function copyTextToClipboard(text, btnEl = null) {
    const value = String(text ?? '');
    if (!value) return false;
    let copied = false;
    try {
        if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
            await globalThis.navigator.clipboard.writeText(value);
            copied = true;
        }
    } catch {
        copied = false;
    }
    if (!copied && typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body?.appendChild) {
        let temp = null;
        try {
            temp = document.createElement('textarea');
            temp.value = value;
            temp.readOnly = true;
            temp.setAttribute?.('readonly', '');
            temp.setAttribute?.('aria-hidden', 'true');
            if (temp.style) {
                temp.style.position = 'fixed';
                temp.style.opacity = '0';
            }
            document.body.appendChild(temp);
            temp.select?.();
            copied = Boolean(document.execCommand?.('copy'));
        } catch {
            copied = false;
        } finally {
            temp?.remove?.();
        }
    }
    if (copied && btnEl) {
        const labelTarget = btnEl.querySelector?.('span') || btnEl;
        const prevTimer = copyResetTimers.get(labelTarget);
        if (prevTimer) {
            clearTimeout(prevTimer);
        }
        const savedOrig = btnEl.dataset?.rvCopyOrigLabel;
        const origLabel = savedOrig || (labelTarget.textContent !== 'Copied!' ? labelTarget.textContent : 'Copy');
        if (btnEl.dataset && !savedOrig && origLabel) {
            btnEl.dataset.rvCopyOrigLabel = origLabel;
        }
        labelTarget.textContent = 'Copied!';
        const timerId = setTimeout(() => {
            copyResetTimers.delete(labelTarget);
            if (labelTarget.textContent === 'Copied!') {
                labelTarget.textContent = origLabel || 'Copy';
            }
        }, 1400);
        copyResetTimers.set(labelTarget, timerId);
    }
    return copied;
}

function syncDiagnosticsAboutUi() {
    const aboutEl = getById('ravenvault_about_versions');
    if (!aboutEl) return;
    if (!hasCompletedStatusCheck) {
        aboutEl.textContent = `UI v${EXTENSION_VERSION} \u00B7 Server Plugin: checking...`;
        return;
    }
    if (!serverPluginAvailable) {
        aboutEl.textContent = nimoWalkthroughVariant === 'legacy_plugin'
            ? `UI v${EXTENSION_VERSION} \u00B7 Server Plugin: legacy st-vault-rag (update needed)`
            : `UI v${EXTENSION_VERSION} \u00B7 Server Plugin: disconnected`;
        return;
    }
    const runtimeSuffix = serverPluginCapabilities.runtime === 'nimo' ? ' (Nimo)' : '';
    const pluginLabel = serverPluginVersion ? `v${serverPluginVersion}` : 'connected';
    aboutEl.textContent = `UI v${EXTENSION_VERSION} \u00B7 Server Plugin ${pluginLabel}${runtimeSuffix}`;
}

function bindWalkthroughCopyButtons(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    const copyBtns = rootEl.querySelectorAll('.ravenvault-copy-btn');
    for (const btn of copyBtns) {
        btn.addEventListener?.('click', async (ev) => {
            ev.preventDefault();
            const snippet = btn.getAttribute?.('data-copy-text') || '';
            await copyTextToClipboard(snippet, btn);
        });
    }
}

function getWalkthroughOfflineStatus(variant = nimoWalkthroughVariant, detail = serverPluginLastError) {
    if (variant === 'nimo_multiplayer') {
        return {
            text: detail || 'RavenVault is paused on NimoTavern Multiplayer.',
            state: 'neutral',
        };
    }
    if (variant === 'nimo_branch') {
        return {
            text: detail || 'NimoFramework backend not loaded yet. Switch to the nimo branch and reload.',
            state: 'warning',
        };
    }
    if (variant === 'legacy_plugin') {
        return {
            text: detail || LEGACY_PLUGIN_UPGRADE_NOTICE,
            state: 'warning',
        };
    }
    const suffix = detail && !/server plugin not detected/i.test(detail)
        ? ` (${detail})`
        : '';
    return {
        text: `Server Plugin not detected yet${suffix}. Complete the 3 steps above and click Check Connection.`,
        state: 'warning',
    };
}

function bindDrawerRecheckButton() {
    const recheckBtn = getById('ravenvault_recheck_btn');
    if (!recheckBtn || recheckBtn.dataset?.rvBoundRecheck === '1') return;
    if (recheckBtn.dataset) recheckBtn.dataset.rvBoundRecheck = '1';
    const onRecheckClick = async () => {
        const setupStatusEl = getById('ravenvault_setup_status');
        if ('disabled' in recheckBtn) recheckBtn.disabled = true;
        recheckBtn?.setAttribute?.('aria-busy', 'true');
        setStatusElementState(setupStatusEl, 'Checking connection to RavenVault Server Plugin...', 'neutral');
        try {
            const connected = await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
            if (!connected && nimoWalkthroughVariant === 'self_hosted') {
                setStatusElementState(
                    setupStatusEl,
                    'Server Plugin still not detected. Confirm SillyTavern was restarted with enableServerPlugins: true (Node v22.5+).',
                    'warning',
                );
            }
        } finally {
            if ('disabled' in recheckBtn) recheckBtn.disabled = false;
            recheckBtn?.setAttribute?.('aria-busy', 'false');
        }
    };
    if (typeof recheckBtn.addEventListener === 'function') {
        recheckBtn.addEventListener('click', onRecheckClick);
    } else if (typeof $ === 'function') {
        $('#ravenvault_recheck_btn').on('click', onRecheckClick);
    }
}

function syncPluginConnectionUi() {
    if (!serverPluginAvailable && hydratedWalkthroughVariant !== nimoWalkthroughVariant && hasFullDom()) {
        const existingWalkthrough = getById('ravenvault_setup_walkthrough');
        if (existingWalkthrough && typeof existingWalkthrough.replaceWith === 'function') {
            const walkthroughView = createWalkthroughView(document, {
                mode: 'drawer',
                variant: nimoWalkthroughVariant,
                detail: serverPluginLastError,
                onCopy: (snippet, btn) => {
                    void copyTextToClipboard(snippet, btn);
                },
            });
            if (walkthroughView.root) {
                existingWalkthrough.replaceWith(walkthroughView.root);
                hydratedWalkthroughVariant = nimoWalkthroughVariant;
                bindDrawerRecheckButton();
            }
        }
    }

    const walkthroughEl = getById('ravenvault_setup_walkthrough');
    const connectedViewEl = getById('ravenvault_connected_view');
    const setupStatusEl = getById('ravenvault_setup_status');

    setElementHidden(walkthroughEl, serverPluginAvailable);
    setElementHidden(connectedViewEl, !serverPluginAvailable);

    if (!serverPluginAvailable && setupStatusEl) {
        const offlineStatus = getWalkthroughOfflineStatus(nimoWalkthroughVariant, serverPluginLastError);
        setStatusElementState(setupStatusEl, offlineStatus.text, offlineStatus.state);
    }
    syncDiagnosticsAboutUi();
    syncMasterEnabledUi(getSettings().enabled);
}

export async function refreshVaultDropdown({ toastOnReconnect = false, toastOnStillMissing = false, skipPinnedSummary = false, preserveStatus = false } = {}) {
    const refreshSeq = ++statusRefreshSeq;
    const settings = getSettings();
    const wasOffline = !serverPluginAvailable;
    let lastHttpStatus = 0;
    let lastRawErrorBody = '';
    try {
        const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: getRequestHeaders() });
        if (refreshSeq !== statusRefreshSeq) {
            return serverPluginAvailable;
        }
        if (!resp.ok) {
            lastHttpStatus = Number(resp.status) || 0;
            lastRawErrorBody = await resp.text().catch(() => '');
            if (refreshSeq !== statusRefreshSeq) {
                return serverPluginAvailable;
            }
            throw new Error(formatPluginHttpError(resp.status, lastRawErrorBody, { endpoint: '/status' }));
        }
        const data = await resp.json();
        if (refreshSeq !== statusRefreshSeq) {
            return serverPluginAvailable;
        }
        const compat = assessPluginCompatibility(data, EXTENSION_VERSION);
        const rawCaps = data?.capabilities && typeof data.capabilities === 'object' ? data.capabilities : {};
        const runtime = String(data?.runtime ?? rawCaps.runtime ?? 'node').trim() || 'node';
        detectedNimoClient = runtime === 'nimo';
        hasCompletedStatusCheck = true;
        serverPluginAvailable = true;
        serverPluginVersion = compat.pluginVersion;
        serverPluginOutdated = compat.state === 'outdated';
        serverPluginOutdatedMessage = compat.message;
        serverPluginCapabilities = {
            agentTools: compat.supportsAgentTools,
            episodicLedger: compat.supportsEpisodicLedger,
            runtime,
            localTransformers: rawCaps.localTransformers !== false,
            externalVaultPaths: rawCaps.externalVaultPaths !== false,
            fsWatch: rawCaps.fsWatch !== false,
        };
        nimoWalkthroughVariant = 'self_hosted';
        serverPluginLastError = '';
        const wasEmpty = hasFetchedVaultList && cachedVaultList.length === 0;
        if (Array.isArray(data.vaults)) {
            cachedVaultList = [...data.vaults];
            cachedVaultCounts = data?.vaultCounts && typeof data.vaultCounts === 'object'
                ? { ...data.vaultCounts }
                : {};
            cachedTotalNotes = typeof data?.totalNotes === 'number' && Number.isFinite(data.totalNotes)
                ? data.totalNotes
                : null;
            hasFetchedVaultList = true;

            if (data.vaults.length === 0) {
                if (!settings.globalVaultId) {
                    settings.globalVaultId = settings.vaultId || 'default';
                }
                settings.vaultId = settings.globalVaultId;
            } else if (wasEmpty && settings.globalVaultId === 'none') {
                const reconciled = data.vaults.includes('default') ? 'default' : data.vaults[0];
                settings.globalVaultId = reconciled;
                settings.vaultId = reconciled;
                saveSettingsDebounced();
            } else if (settings.globalVaultId !== 'none' && !data.vaults.includes(settings.globalVaultId)) {
                const reconciled = data.vaults.includes('default') ? 'default' : data.vaults[0];
                settings.globalVaultId = reconciled;
                settings.vaultId = reconciled;
                saveSettingsDebounced();
            }
        }
        syncEmbedderModeSelectUi(settings);
        $('#ravenvault_world_director').prop('checked', Boolean(settings.enableWorldDirector));

        updateEpisodicDrawerUi(settings.enableEpisodicMemory);
        syncPluginConnectionUi();
        refreshScopeControls(getContext(), { skipPinnedSummary });
        syncAgentFunctionTools();
        if (serverPluginOutdated && serverPluginOutdatedMessage) {
            setDrawerStatusStrip(serverPluginOutdatedMessage, 'warning');
        } else if (!preserveStatus) {
            setDrawerStatusStrip('', 'neutral');
        }
        if (toastOnReconnect && wasOffline) {
            if (serverPluginOutdated && serverPluginOutdatedMessage) {
                notifyToast('warning', serverPluginOutdatedMessage);
            } else {
                notifyToast('success', 'RavenVault Server Plugin connected!');
            }
        }
        return true;
    } catch (err) {
        if (refreshSeq !== statusRefreshSeq) {
            return serverPluginAvailable;
        }
        hasCompletedStatusCheck = true;
        serverPluginAvailable = false;
        serverPluginVersion = null;
        serverPluginOutdated = false;
        serverPluginOutdatedMessage = '';
        const disconnect = classifyPluginDisconnect(lastHttpStatus, lastRawErrorBody);
        let legacyPluginDetected = false;
        if (disconnect.variant === 'nimo_multiplayer') {
            detectedNimoClient = true;
            nimoWalkthroughVariant = 'nimo_multiplayer';
        } else if (
            disconnect.variant === 'nimo_branch'
            || Boolean(globalThis.window?.NimoTavern?.framework)
            || detectedNimoClient
        ) {
            detectedNimoClient = true;
            nimoWalkthroughVariant = 'nimo_branch';
        } else {
            // On self-hosted 404 ONLY (never on Nimo Multiplayer 404 or network errors), probe the legacy plugin route.
            if (lastHttpStatus === 404) {
                try {
                    const legacyResp = await fetch(LEGACY_PLUGIN_STATUS_URL, { headers: getRequestHeaders() });
                    if (refreshSeq !== statusRefreshSeq) {
                        return serverPluginAvailable;
                    }
                    if (legacyResp && legacyResp.status === 200) {
                        legacyPluginDetected = true;
                    }
                } catch {
                    if (refreshSeq !== statusRefreshSeq) {
                        return serverPluginAvailable;
                    }
                    // Ignore probe failures and stay on standard disconnected state.
                }
            }
            nimoWalkthroughVariant = legacyPluginDetected ? 'legacy_plugin' : 'self_hosted';
        }
        if (refreshSeq !== statusRefreshSeq) {
            return serverPluginAvailable;
        }
        serverPluginCapabilities = {
            agentTools: false,
            episodicLedger: false,
            runtime: detectedNimoClient ? 'nimo' : 'unknown',
            localTransformers: !detectedNimoClient,
            externalVaultPaths: !detectedNimoClient,
            fsWatch: !detectedNimoClient,
        };
        serverPluginLastError = legacyPluginDetected
            ? LEGACY_PLUGIN_UPGRADE_NOTICE
            : (err.message || 'HTTP 404');
        syncEmbedderModeSelectUi(settings);
        $('#ravenvault_world_director').prop('checked', Boolean(settings.enableWorldDirector));

        updateEpisodicDrawerUi(settings.enableEpisodicMemory);
        syncPluginConnectionUi();
        refreshScopeControls(getContext(), { skipPinnedSummary });
        syncAgentFunctionTools();
        if (nimoWalkthroughVariant === 'nimo_multiplayer') {
            setDrawerStatusStrip('RavenVault is paused on NimoTavern Multiplayer.', 'neutral');
        } else if (nimoWalkthroughVariant === 'nimo_branch') {
            setDrawerStatusStrip(err.message, 'warning');
        } else if (nimoWalkthroughVariant === 'legacy_plugin') {
            setDrawerStatusStrip(LEGACY_PLUGIN_UPGRADE_NOTICE, 'warning');
        } else {
            setDrawerStatusStrip(
                err.message.includes('Server plugin not detected')
                    ? err.message
                    : `Server plugin unavailable (${err.message}). Enable enableServerPlugins in config.yaml.`,
                'error',
            );
        }
        if (toastOnStillMissing) {
            notifyToast(
                'warning',
                nimoWalkthroughVariant === 'nimo_multiplayer'
                    ? 'Extensions and plugins are disabled on NimoTavern Multiplayer.'
                    : nimoWalkthroughVariant === 'nimo_branch'
                        ? 'Switch RavenVault to the nimo branch in Manage Extensions and reload the page.'
                        : nimoWalkthroughVariant === 'legacy_plugin'
                            ? LEGACY_PLUGIN_UPGRADE_NOTICE
                            : 'Server Plugin still not detected. Make sure SillyTavern was restarted with enableServerPlugins: true.',
            );
        }
        return false;
    }
}

function defaultDrawerSetStatus(msg, state = 'neutral') {
    setDrawerStatusStrip(msg, state);
}

function setActivityStripEl(el, message = '') {
    if (!el) return;
    const msg = String(message ?? '').trim();
    setStatusLineState(el, msg, {
        busy: Boolean(msg),
        tone: 'accent',
        hideWhenEmpty: true,
    });
}

function setDrawerImportActivity(message = '') {
    setActivityStripEl(getById('ravenvault_onboarding_activity'), message);
    setActivityStripEl(getById('ravenvault_drawer_import_activity'), message);
}

function setDrawerImportBusy(busy, message = '') {
    const isBusy = Boolean(busy);
    setDrawerImportActivity(isBusy ? message : '');

    const onboardingRoot = getById('ravenvault_empty_onboarding');
    onboardingRoot?.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');

    const buttonIds = [
        'ravenvault_onboarding_import_md_btn',
        'ravenvault_onboarding_import_folder_btn',
        'ravenvault_onboarding_import_lorebook_btn',
        'ravenvault_onboarding_import_active_wi_btn',
        'ravenvault_empty_vault_import_btn',
        'ravenvault_import_active_wi',
    ];
    for (const id of buttonIds) {
        const btn = getById(id);
        if (!btn) continue;
        if ('disabled' in btn) btn.disabled = isBusy;
        btn.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
        btn.classList?.toggle?.('is-disabled', isBusy);
        btn.classList?.toggle?.('ravenvault-btn-disabled', isBusy);
    }

    const inputIds = [
        'ravenvault_import_md',
        'ravenvault_import_folder',
        'ravenvault_import_lorebook',
    ];
    for (const id of inputIds) {
        const inp = getById(id);
        if (inp && 'disabled' in inp) inp.disabled = isBusy;
        const lbl = typeof document !== 'undefined' && typeof document.querySelector === 'function'
            ? document.querySelector(`label[for="${id}"]`)
            : null;
        if (lbl) {
            lbl.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
            lbl.setAttribute?.('tabindex', isBusy ? '-1' : '0');
            lbl.classList?.toggle?.('is-disabled', isBusy);
            lbl.classList?.toggle?.('ravenvault-btn-disabled', isBusy);
        }
    }
}

async function importLorebookPayload({
    lorebook,
    sourceName,
    subDir = 'lorebook',
    vaultId = null,
    setStatus = null,
    onProgress = null,
    onSuccess = null,
}) {
    const settings = getSettings();
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const label = sourceName || 'lorebook';
    reportProgress(`Importing & indexing lorebook '${label}' into '${targetVaultId}'...`);
    notifyToast('info', `Importing '${label}' into '${targetVaultId}'...`);

    const resp = await fetch(`${PLUGIN_BASE}/import-lorebook`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            vaultId: targetVaultId,
            ...getEmbedderPayload(settings),
            lorebook,
            sourceName: label,
            subDir,
        }),
    });
    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/import-lorebook' }));
    }
    const data = await resp.json();
    if (!data.ok) {
        throw new Error(data.error || 'Lorebook import failed');
    }
    const msg = `Imported ${data.imported} lorebook note(s) into '${targetVaultId}' (${data.skippedDisabled ?? 0} disabled skipped, ${data.stats?.autoLinkCount ?? 0} auto-links).`;
    reportStatus(msg, 'success');
    notifyToast('success', msg);
    if (typeof onSuccess === 'function') {
        await onSuccess(data);
    } else {
        await refreshVaultDropdown();
    }
    return data;
}

async function importMarkdownFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const list = Array.from(files ?? []);
    if (!list.length) return;

    reportProgress(`Reading ${list.length} ${list.length === 1 ? 'file' : 'files'}...`);
    notifyToast('info', `Importing ${list.length} ${list.length === 1 ? 'file' : 'files'} into '${targetVaultId}'...`);

    const notes = [];
    for (let i = 0; i < list.length; i += 1) {
        const f = list[i];
        const fileName = String(f?.name || 'note.md');
        if (list.length > 1 || /\.(?:pdf|docx|epub)$/i.test(fileName)) {
            reportProgress(`Reading ${i + 1}/${list.length}: ${fileName}...`);
        }
        const text = await readUploadedNoteText(f);
        const safeName = normalizeImportedNoteFilename(fileName);
        notes.push({ relPath: `wiki/${safeName}`, content: text });
    }
    reportProgress(`Uploading & indexing ${notes.length} ${notes.length === 1 ? 'note' : 'notes'} into '${targetVaultId}'...`);
    const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ vaultId: targetVaultId, ...getEmbedderPayload(getSettings()), notes }),
    });
    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/notes/upsert' }));
    }
    const data = await resp.json();
    if (data.ok) {
        const msg = `Imported ${notes.length} note(s) into '${targetVaultId}' (${data.sync.pageCount} total pages)`;
        reportStatus(msg, 'success');
        notifyToast('success', msg);
        if (typeof onSuccess === 'function') {
            await onSuccess(data);
        } else {
            await refreshVaultDropdown();
        }
    } else {
        const errMsg = `Import failed: ${data.error || 'Unknown error'}`;
        reportStatus(errMsg, 'error');
        notifyToast('error', errMsg);
    }
}

async function importObsidianFolderFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const list = Array.from(files ?? []);
    if (!list.length) return;

    reportProgress(`Scanning folder (${list.length} ${list.length === 1 ? 'file' : 'files'})...`);

    const notes = [];
    let skipped = 0;
    for (let i = 0; i < list.length; i += 1) {
        const f = list[i];
        const rawRel = String(f.webkitRelativePath || f.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const parts = rawRel.split('/').filter(Boolean);
        const innerParts = parts.length > 1 ? parts.slice(1) : parts;
        if (innerParts.length === 0 || innerParts.some(seg => seg === '.' || seg === '..' || seg.startsWith('.'))) {
            skipped += 1;
            continue;
        }
        const joined = innerParts.join('/');
        const lower = joined.toLowerCase();
        if (!lower.endsWith('.md') && !lower.endsWith('.markdown') && !lower.endsWith('.txt')) {
            skipped += 1;
            continue;
        }
        const relPath = joined.replace(/\.(?:markdown|txt)$/i, '.md');
        if (notes.length === 0 || notes.length % 10 === 0) {
            reportProgress(`Reading folder files (${notes.length + 1}/${list.length})...`);
        }
        const content = await readUploadedNoteText(f);
        notes.push({ relPath, content });
    }

    if (notes.length === 0) {
        const msg = `No valid .md, .markdown, or .txt files found in folder (skipped ${skipped}).`;
        reportStatus(msg, 'warning');
        notifyToast('warning', msg);
        return;
    }

    const BATCH_SIZE = 40;
    const totalBatches = Math.ceil(notes.length / BATCH_SIZE);
    let lastSync = null;
    notifyToast('info', `Uploading ${notes.length} note(s) to '${targetVaultId}'...`);
    for (let i = 0; i < notes.length; i += BATCH_SIZE) {
        const batch = notes.slice(i, i + BATCH_SIZE);
        const isFinal = i + BATCH_SIZE >= notes.length;
        const batchNum = Math.floor(i / BATCH_SIZE) + 1;
        reportProgress(
            isFinal
                ? `Uploading & indexing batch ${batchNum}/${totalBatches} (${batch.length} notes) in '${targetVaultId}'...`
                : `Uploading folder batch ${batchNum}/${totalBatches} (${batch.length} notes)...`,
        );
        const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(getSettings()),
                notes: batch,
                sync: isFinal,
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/notes/upsert' }));
        }
        const data = await resp.json();
        if (!data.ok) {
            throw new Error(data.error || 'Folder upload failed');
        }
        lastSync = data.sync;
    }

    const msg = `Imported ${notes.length} folder note(s) into '${targetVaultId}' (${lastSync?.pageCount ?? notes.length} total pages, ${skipped} skipped).`;
    reportStatus(msg, 'success');
    notifyToast('success', msg);
    if (typeof onSuccess === 'function') {
        await onSuccess(lastSync);
    } else {
        await refreshVaultDropdown();
    }
}

async function importLorebookFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const list = Array.from(files ?? []);
    if (!list.length) return;
    let lastData = null;
    for (let i = 0; i < list.length; i += 1) {
        const file = list[i];
        const isFinal = i === list.length - 1;
        const sourceName = String(file.name || 'lorebook').replace(/\.json$/i, '') || 'lorebook';
        reportProgress(
            list.length > 1
                ? `Reading lorebook ${i + 1}/${list.length}: '${sourceName}'...`
                : `Reading lorebook '${sourceName}'...`,
        );
        const rawJson = await readUploadedNoteText(file);
        const parsed = JSON.parse(rawJson);
        lastData = await importLorebookPayload({
            lorebook: parsed,
            sourceName,
            subDir: 'lorebook',
            vaultId,
            setStatus,
            onProgress,
            onSuccess: isFinal ? onSuccess : async () => {},
        });
    }
    return lastData;
}

async function importActiveBoundWorldInfo({ vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    reportProgress('Checking active character World Info...');
    const context = getContext();
    const charObj = context?.characters?.[context?.characterId];
    const worldName = String(charObj?.data?.extensions?.world ?? '').trim();
    const charBook = charObj?.data?.character_book ?? charObj?.character_book ?? null;

    let lorebookPayload = null;
    let sourceName = '';

    if (worldName) {
        reportProgress(`Fetching World Info '${worldName}'...`);
        const wiResp = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: worldName }),
        });
        if (wiResp.ok) {
            const wiData = await wiResp.json();
            if (wiData && typeof wiData === 'object' && wiData.entries !== undefined) {
                lorebookPayload = wiData;
                sourceName = worldName;
            }
        } else if (!charBook) {
            const errText = await wiResp.text().catch(() => '');
            throw new Error(`World Info fetch HTTP ${wiResp.status}${errText ? `: ${errText}` : ''}`);
        }
    }

    if (!lorebookPayload && charBook) {
        lorebookPayload = charBook;
        sourceName = String(charBook.name || charObj?.name || 'character-book');
    }

    if (!lorebookPayload) {
        const msg = 'No bound World Info or embedded character_book found on active character.';
        reportStatus(msg, 'warning');
        notifyToast('warning', msg);
        return;
    }

    await importLorebookPayload({
        lorebook: lorebookPayload,
        sourceName,
        subDir: 'lorebook',
        vaultId,
        setStatus,
        onProgress,
        onSuccess,
    });
}

function getCompilerOnlineStatus(ctx = getStContext()) {
    if (ctx?.onlineStatus !== undefined && ctx.onlineStatus !== lastSeenCtxOnlineStatus) {
        lastSeenCtxOnlineStatus = ctx.onlineStatus;
        observedOnlineStatus = ctx.onlineStatus;
    }
    return String(observedOnlineStatus ?? ctx?.onlineStatus ?? '').trim();
}

function evaluateCompilerReadiness(ctx = getStContext()) {
    const settings = getSettings();
    const source = settings.compilerSource;
    if (source === 'custom') {
        const currentUrl = normalizeCompilerUrlKey(settings.compilerApiUrl);
        const ready = Boolean(currentUrl && compilerTestedUrl && compilerTestedUrl === currentUrl);
        if (ready) {
            const countSuffix = compilerTestedModelCount !== null
                ? ` (${compilerTestedModelCount} model(s))`
                : '';
            return {
                source,
                ready: true,
                state: 'success',
                message: `Custom compiler verified: ${compilerTestedUrl}${countSuffix}`,
            };
        }
        return {
            source,
            ready: false,
            state: 'warning',
            message: 'Untested \u2014 enter your /v1 URL and click Test Compiler to enable',
        };
    }

    const status = getCompilerOnlineStatus(ctx);
    const ready = Boolean(status && status !== 'no_connection' && typeof ctx?.generateRaw === 'function');
    if (ready) {
        return {
            source,
            ready: true,
            state: 'success',
            message: `Connected via SillyTavern API: ${status}`,
        };
    }
    return {
        source,
        ready: false,
        state: 'warning',
        message: "Disconnected \u2014 connect an LLM in SillyTavern's API panel to enable",
    };
}

function getCompilerDomTargets() {
    const drawer = {
        containerEl: getById('ravenvault_compiler_card'),
        sourceEl: getById('ravenvault_compiler_source'),
        customBoxEl: getById('ravenvault_compiler_custom_box'),
        urlEl: getById('ravenvault_compiler_api_url'),
        testBtnEl: getById('ravenvault_test_compiler_btn'),
        statusEl: getById('ravenvault_compiler_status'),
        compileLabelEl: getById('ravenvault_compile_doc_label'),
        compileInputEl: getById('ravenvault_compile_doc'),
        cancelBtnEl: getById('ravenvault_cancel_compile_btn'),
    };
    const modal = activeModalCompilerRefs || {
        containerEl: getById('ravenvault_modal_compiler_details'),
        sourceEl: getById('ravenvault_modal_compiler_source'),
        customBoxEl: getById('ravenvault_modal_compiler_custom_box'),
        urlEl: getById('ravenvault_modal_compiler_api_url'),
        testBtnEl: getById('ravenvault_modal_test_compiler_btn'),
        statusEl: getById('ravenvault_modal_compiler_status'),
        compileLabelEl: getById('ravenvault_modal_compile_doc_label'),
        compileInputEl: getById('ravenvault_modal_compile_doc'),
        cancelBtnEl: getById('ravenvault_modal_cancel_compile_btn'),
    };
    return [drawer, modal];
}

function setCompilerStatusAll(msg, state = 'neutral') {
    for (const target of getCompilerDomTargets()) {
        if (target?.statusEl) {
            setStatusElementState(target.statusEl, msg, state);
        }
    }
}

function refreshCompilerUi({ preserveStatus = false } = {}) {
    const settings = getSettings();
    const readiness = evaluateCompilerReadiness();
    const isCustom = settings.compilerSource === 'custom';
    const effectiveDisabled = !readiness.ready || isCompilerRunning;
    const testDisabled = isCompilerTesting || isCompilerRunning;
    const isBusy = isCompilerRunning || isCompilerTesting;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

    for (const target of getCompilerDomTargets()) {
        if (!target) continue;
        if (target.containerEl) {
            target.containerEl.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
        }
        if (target.statusEl) {
            target.statusEl.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
        }
        if (target.customBoxEl) {
            setElementHidden(target.customBoxEl, !isCustom);
        }
        if (target.cancelBtnEl) {
            setElementHidden(target.cancelBtnEl, !isCompilerRunning);
        }
        if (target.sourceEl) {
            if (activeEl !== target.sourceEl) {
                target.sourceEl.value = settings.compilerSource;
            }
            if ('disabled' in target.sourceEl) {
                target.sourceEl.disabled = isCompilerRunning;
            }
        }
        if (target.urlEl) {
            if (activeEl !== target.urlEl) {
                target.urlEl.value = settings.compilerApiUrl;
            }
            if ('disabled' in target.urlEl) {
                target.urlEl.disabled = isCompilerRunning;
            }
        }
        if (target.compileInputEl && 'disabled' in target.compileInputEl) {
            target.compileInputEl.disabled = effectiveDisabled;
        }
        if (target.compileLabelEl) {
            target.compileLabelEl.classList?.toggle?.('is-disabled', effectiveDisabled);
            target.compileLabelEl.classList?.toggle?.('ravenvault-btn-disabled', effectiveDisabled);
            target.compileLabelEl.setAttribute?.('aria-disabled', effectiveDisabled ? 'true' : 'false');
            target.compileLabelEl.setAttribute?.('tabindex', effectiveDisabled ? '-1' : '0');
        }
        if (target.testBtnEl && 'disabled' in target.testBtnEl) {
            target.testBtnEl.disabled = testDisabled;
        }
        if (typeof target.syncActiveNoteBtn === 'function') {
            target.syncActiveNoteBtn(readiness);
        }
        if (target.statusEl && !isCompilerRunning && !isCompilerTesting && !preserveStatus) {
            setStatusElementState(target.statusEl, readiness.message, readiness.state);
        }
    }

    return readiness;
}

async function testCustomCompilerEndpoint({ urlEl = null, setStatus = null } = {}) {
    const settings = getSettings();
    const fallbackInput = getById('ravenvault_compiler_api_url');
    const activeInput = urlEl || fallbackInput;
    const rawUrl = String(activeInput?.value ?? settings.compilerApiUrl ?? '').trim();
    const testedKey = normalizeCompilerUrlKey(rawUrl);

    if (!testedKey) {
        compilerTestedUrl = '';
        compilerTestedModelCount = null;
        const msg = 'Enter a Compiler LLM URL first.';
        setCompilerStatusAll(msg, 'error');
        if (typeof setStatus === 'function') {
            setStatus(msg, 'error');
        } else {
            defaultDrawerSetStatus(msg, 'error');
        }
        refreshCompilerUi({ preserveStatus: true });
        return false;
    }

    settings.compilerApiUrl = rawUrl;
    saveSettingsDebounced();

    isCompilerTesting = true;
    refreshCompilerUi({ preserveStatus: true });
    setCompilerStatusAll('Testing custom compiler endpoint...', 'neutral');
    if (typeof setStatus === 'function') {
        setStatus('Testing custom compiler endpoint...', 'neutral');
    }

    try {
        const resp = await fetch(`${PLUGIN_BASE}/compiler/test`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ apiBaseUrl: rawUrl }),
        });
        const rawText = await resp.text().catch(() => '');
        let data = null;
        try {
            data = rawText ? JSON.parse(rawText) : null;
        } catch {
            data = null;
        }

        const currentSettings = getSettings();
        const currentKey = normalizeCompilerUrlKey(currentSettings.compilerApiUrl);
        if (currentSettings.compilerSource !== 'custom' || currentKey !== testedKey) {
            return false;
        }

        if (!resp.ok || !data?.ok) {
            const errMsg = data?.error
                ? `Compiler test failed: ${data.error}`
                : `Compiler test failed: ${formatPluginHttpError(resp.status, rawText, { endpoint: '/compiler/test', compilerApiUrl: rawUrl })}`;
            throw new Error(errMsg);
        }

        compilerTestedUrl = testedKey;
        compilerTestedModelCount = data.modelCount !== null && data.modelCount !== undefined && Number.isFinite(Number(data.modelCount))
            ? Number(data.modelCount)
            : null;
        const countSuffix = compilerTestedModelCount !== null
            ? ` (${compilerTestedModelCount} model(s))`
            : '';
        const okMsg = `Custom compiler verified: ${testedKey}${countSuffix}`;
        if (typeof setStatus === 'function') {
            setStatus(okMsg, 'success');
        } else {
            defaultDrawerSetStatus(okMsg, 'success');
        }
        notifyToast('success', okMsg);
        return true;
    } catch (err) {
        const currentSettings = getSettings();
        const currentKey = normalizeCompilerUrlKey(currentSettings.compilerApiUrl);
        if (currentSettings.compilerSource === 'custom' && currentKey === testedKey) {
            compilerTestedUrl = '';
            compilerTestedModelCount = null;
            const failMsg = err?.message?.startsWith('Compiler test failed:')
                ? err.message
                : `Compiler test failed: ${err?.message || 'Unknown error'}`;
            setCompilerStatusAll(failMsg, 'error');
            if (typeof setStatus === 'function') {
                setStatus(failMsg, 'error');
            } else {
                defaultDrawerSetStatus(failMsg, 'error');
            }
            notifyToast('error', failMsg);
        }
        return false;
    } finally {
        isCompilerTesting = false;
        const currentSettings = getSettings();
        const currentKey = normalizeCompilerUrlKey(currentSettings.compilerApiUrl);
        const stale = currentSettings.compilerSource !== 'custom' || currentKey !== testedKey;
        if (stale || compilerTestedUrl === testedKey) {
            refreshCompilerUi();
        } else {
            refreshCompilerUi({ preserveStatus: true });
        }
    }
}

async function runSingleDocumentCompilation({
    sourceName,
    rawText,
    targetVaultId,
    settings,
    activeSource,
    activeApiUrl,
    excludeRelPath = '',
    prefix = '',
    reportCompilerProgress,
    signal = undefined,
}) {
    throwIfAborted(signal);
    if (activeSource === 'custom') {
        const resp = await fetch(`${PLUGIN_BASE}/compile`, {
            method: 'POST',
            headers: getRequestHeaders(),
            ...(signal ? { signal } : {}),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(settings),
                sourceName,
                rawText,
                apiBaseUrl: activeApiUrl,
                ...(excludeRelPath ? { excludeRelPath } : {}),
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(
                formatPluginHttpError(resp.status, errText, {
                    endpoint: '/compile',
                    compilerApiUrl: activeApiUrl,
                }),
            );
        }
        const data = await resp.json();
        if (!data.ok) {
            throw new Error(data.error || 'Compile failed');
        }
        return data;
    }

    const ctx = getStContext();
    if (typeof ctx?.generateRaw !== 'function') {
        throw new Error('SillyTavern Active API (generateRaw) is unavailable.');
    }

    // 1. Prepare chunks
    const prepResp = await fetch(`${PLUGIN_BASE}/compiler/prepare`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({ rawText }),
    });
    if (!prepResp.ok) {
        const errText = await prepResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(prepResp.status, errText, { endpoint: '/compiler/prepare' }));
    }
    const prepData = await prepResp.json();
    if (!prepData?.ok || !Array.isArray(prepData.chunks) || prepData.chunks.length === 0) {
        throw new Error(prepData?.error || 'Compiler prepare returned no chunks.');
    }

    const { chunks, extractSystemPrompt, chunkPrompts } = prepData;

    // 2. Extract entities per chunk via SillyTavern Active API (generateRaw)
    const rawChunkReplies = [];
    for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
        throwIfAborted(signal);
        reportCompilerProgress(
            `${prefix}Extracting entities (chunk ${cIdx + 1}/${chunks.length})...`,
            'neutral',
        );
        const chunkPrompt = chunkPrompts?.[cIdx]
            ?? `Extract the distinct worldbuilding entities from chunk ${cIdx + 1}/${chunks.length}:\n\n${chunks[cIdx]}`;
        const reply = await runStActiveStructuredGeneration(ctx, {
            systemPrompt: extractSystemPrompt,
            prompt: chunkPrompt,
            responseLength: 1800,
            trimNames: false,
            structuredJson: true,
        });
        throwIfAborted(signal);
        rawChunkReplies.push(String(reply ?? ''));
    }

    // 3. Plan deduplicated wiki pages
    reportCompilerProgress(
        `${prefix}Planning cross-linked wiki pages from extracted entities...`,
        'neutral',
    );
    const planResp = await fetch(`${PLUGIN_BASE}/compiler/plan`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            chunks,
            rawChunkReplies,
            ...(excludeRelPath ? { excludeRelPath } : {}),
        }),
    });
    if (!planResp.ok) {
        const errText = await planResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(planResp.status, errText, { endpoint: '/compiler/plan' }));
    }
    const planData = await planResp.json();
    if (!planData?.ok || !Array.isArray(planData.entities)) {
        throw new Error(planData?.error || 'Compiler plan failed.');
    }

    const { entities, pageSystemPrompt } = planData;

    // 4. Write each wiki page via SillyTavern Active API (generateRaw)
    const rawPageReplies = [];
    for (let eIdx = 0; eIdx < entities.length; eIdx += 1) {
        throwIfAborted(signal);
        const entity = entities[eIdx];
        const mergeSuffix = entity.isMerge ? ' (enriching existing note)' : '';
        reportCompilerProgress(
            `${prefix}Writing wiki page ${eIdx + 1}/${entities.length}: ${entity.title}${mergeSuffix}...`,
            'neutral',
        );
        const pageReply = await runStActiveStructuredGeneration(ctx, {
            systemPrompt: pageSystemPrompt,
            prompt: entity.userPrompt,
            responseLength: entity.isMerge ? 1800 : 1400,
            trimNames: false,
            structuredJson: false,
        });
        throwIfAborted(signal);
        rawPageReplies.push(String(pageReply ?? ''));
    }

    // 5. Finalize, write Markdown files, & sync SQLite index
    reportCompilerProgress(
        `${prefix}Saving & indexing ${entities.length} wiki page(s) into '${targetVaultId}'...`,
        'neutral',
    );
    const finResp = await fetch(`${PLUGIN_BASE}/compiler/finalize`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            ...getEmbedderPayload(settings),
            sourceName,
            rawText,
            chunkCount: chunks.length,
            entities,
            rawPageReplies,
            ...(excludeRelPath ? { excludeRelPath } : {}),
        }),
    });
    if (!finResp.ok) {
        const errText = await finResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(finResp.status, errText, { endpoint: '/compiler/finalize' }));
    }
    const data = await finResp.json();
    if (!data?.ok) {
        throw new Error(data?.error || 'Compiler finalize failed.');
    }
    return data;
}

async function runTwoNoteMerge({
    sourceRelPath,
    targetRelPath,
    targetVaultId,
    settings,
    activeSource,
    activeApiUrl,
    reportCompilerProgress,
    signal = undefined,
}) {
    throwIfAborted(signal);
    if (activeSource === 'custom') {
        const resp = await fetch(`${PLUGIN_BASE}/compiler/merge`, {
            method: 'POST',
            headers: getRequestHeaders(),
            ...(signal ? { signal } : {}),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(settings),
                sourceRelPath,
                targetRelPath,
                apiBaseUrl: activeApiUrl,
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(
                formatPluginHttpError(resp.status, errText, {
                    endpoint: '/compiler/merge',
                    compilerApiUrl: activeApiUrl,
                }),
            );
        }
        const data = await resp.json();
        if (!data?.ok) {
            throw new Error(data?.error || 'Note merge failed.');
        }
        return data;
    }

    const ctx = getStContext();
    if (typeof ctx?.generateRaw !== 'function') {
        throw new Error('SillyTavern Active API (generateRaw) is unavailable.');
    }

    const prepResp = await fetch(`${PLUGIN_BASE}/compiler/merge/prepare`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            sourceRelPath,
            targetRelPath,
        }),
    });
    if (!prepResp.ok) {
        const errText = await prepResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(prepResp.status, errText, { endpoint: '/compiler/merge/prepare' }));
    }
    const prepData = await prepResp.json();
    if (!prepData?.ok || !prepData.userPrompt || !prepData.systemPrompt) {
        throw new Error(prepData?.error || 'Merge preparation failed.');
    }

    throwIfAborted(signal);
    reportCompilerProgress(
        `Synthesizing '${prepData.sourceTitle || sourceRelPath}' into '${prepData.targetTitle || targetRelPath}'...`,
        'neutral',
    );
    const rawReply = await runStActiveStructuredGeneration(ctx, {
        systemPrompt: prepData.systemPrompt,
        prompt: prepData.userPrompt,
        responseLength: 1800,
        trimNames: false,
        structuredJson: false,
    });
    throwIfAborted(signal);

    reportCompilerProgress(
        `Saving merged '${prepData.targetTitle || targetRelPath}' & indexing '${targetVaultId}'...`,
        'neutral',
    );
    const finResp = await fetch(`${PLUGIN_BASE}/compiler/merge/finalize`, {
        method: 'POST',
        headers: getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            ...getEmbedderPayload(settings),
            sourceRelPath,
            targetRelPath,
            ...(prepData.sourceSha256 ? { sourceSha256: prepData.sourceSha256 } : {}),
            ...(prepData.targetSha256 ? { targetSha256: prepData.targetSha256 } : {}),
            rawReply: String(rawReply ?? ''),
        }),
    });
    if (!finResp.ok) {
        const errText = await finResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(finResp.status, errText, { endpoint: '/compiler/merge/finalize' }));
    }
    const finData = await finResp.json();
    if (!finData?.ok) {
        throw new Error(finData?.error || 'Merge finalize failed.');
    }
    return finData;
}

async function compileDocumentFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    if (!evaluateCompilerReadiness().ready || isCompilerRunning) {
        return;
    }

    const settings = getSettings();
    const activeSource = settings.compilerSource;
    const activeApiUrl = settings.compilerApiUrl;
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportCompilerProgress = (msg, state = 'neutral') => {
        reportStatus(msg, state);
        setCompilerStatusAll(msg, state);
        if (typeof onProgress === 'function') {
            onProgress(state === 'neutral' ? msg : '');
        }
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const signal = startCompilerAbortSignal();
    let totalEntities = 0;
    let totalMerged = 0;
    let lastData = null;

    isCompilerRunning = true;
    refreshCompilerUi({ preserveStatus: true });

    try {
        for (let i = 0; i < list.length; i += 1) {
            throwIfAborted(signal);
            const file = list[i];
            const prefix = list.length > 1 ? `(${i + 1}/${list.length}) ` : '';
            const compilingMsg = `${prefix}Compiling '${file.name}' into cross-linked wiki pages...`;
            reportCompilerProgress(compilingMsg, 'neutral');
            notifyToast('info', compilingMsg);
            const rawText = await readUploadedNoteText(file);

            const data = await runSingleDocumentCompilation({
                sourceName: file.name,
                rawText,
                targetVaultId,
                settings,
                activeSource,
                activeApiUrl,
                prefix,
                reportCompilerProgress,
                signal,
            });

            totalEntities += Number(data.compiled?.entityCount ?? 0);
            totalMerged += Number(data.compiled?.mergedCount ?? 0);
            lastData = data;
        }

        if (lastData) {
            const mergeDetail = totalMerged > 0
                ? `${Math.max(0, totalEntities - totalMerged)} new, ${totalMerged} merged · `
                : '';
            const doneMsg = `Compiled ${totalEntities} wiki page(s) into '${targetVaultId}' (${mergeDetail}${lastData.sync?.sectionCount ?? 0} sections)!`;
            reportCompilerProgress(doneMsg, 'success');
            notifyToast('success', doneMsg);
            if (typeof onSuccess === 'function') {
                await onSuccess(lastData);
            } else {
                await refreshVaultDropdown();
            }
        }
    } catch (err) {
        if (isAbortError(err)) {
            reportCompilerProgress('Compilation cancelled.', 'warning');
            notifyToast('info', 'Compilation cancelled.');
            return;
        }
        throw err;
    } finally {
        clearCompilerAbortSignal(signal);
        isCompilerRunning = false;
        refreshCompilerUi({ preserveStatus: true });
    }
}

let modalFocusSessionSeq = 0;
let lastModalOpenerEl = null;

function isValidModalOpener(el) {
    if (!el || typeof el.focus !== 'function') return false;
    if (el.isConnected === false) return false;
    if (typeof document !== 'undefined' && (el === document.body || el === document.documentElement)) {
        return false;
    }
    if (el.closest?.('dialog.popup')) return false;
    return true;
}

function captureModalOpenerEl(explicitOpener = null) {
    if (isValidModalOpener(explicitOpener)) {
        lastModalOpenerEl = explicitOpener;
        return explicitOpener;
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (isValidModalOpener(active)) {
        lastModalOpenerEl = active;
        return active;
    }
    if (isValidModalOpener(lastModalOpenerEl)) {
        return lastModalOpenerEl;
    }
    return null;
}

function isElementHiddenForFocus(el) {
    if (!el) return true;
    if (el.hidden || el.getAttribute?.('hidden') !== null) return true;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return true;
    return false;
}

function resolveRestorableModalOpener(openerEl) {
    if (openerEl && !isElementHiddenForFocus(openerEl) && openerEl.isConnected !== false) {
        return openerEl;
    }
    const openerId = openerEl?.id || '';
    if (
        openerId === 'ravenvault_empty_vault_manage_btn'
        || openerId === 'ravenvault_onboarding_manage_btn'
        || openerId === 'ravenvault_manage_btn'
    ) {
        for (const candidateId of [
            'ravenvault_manage_btn',
            'ravenvault_empty_vault_manage_btn',
            'ravenvault_onboarding_manage_btn',
        ]) {
            const candidate = getById(candidateId);
            if (candidate && !isElementHiddenForFocus(candidate) && candidate.isConnected !== false) {
                return candidate;
            }
        }
    }
    return openerEl;
}

function restoreModalOpenerFocus(openerEl, sessionId) {
    if (!openerEl || typeof openerEl.focus !== 'function') return;
    const tryRestore = () => {
        if (modalFocusSessionSeq !== sessionId) return;
        const targetEl = resolveRestorableModalOpener(openerEl);
        if (!targetEl || typeof targetEl.focus !== 'function' || targetEl.isConnected === false) return;
        if (typeof document !== 'undefined' && document.querySelector?.('dialog.popup[open]:not([closing])')) {
            return;
        }
        try {
            targetEl.focus();
        } catch {
            // Non-focusable or detached element in synthetic environments
        }
    };
    tryRestore();
    const resolvedTarget = resolveRestorableModalOpener(openerEl);
    if (typeof document !== 'undefined' && document.activeElement !== resolvedTarget) {
        const schedule = typeof globalThis.requestAnimationFrame === 'function'
            ? globalThis.requestAnimationFrame
            : (fn => Promise.resolve().then(fn));
        schedule(() => {
            tryRestore();
        });
    }
}

function bindDialogBackdropClose(popupInstance) {
    const dlg = popupInstance?.dlg;
    if (!dlg || typeof dlg.addEventListener !== 'function') return;
    dlg.addEventListener('click', (ev) => {
        if (ev?.target !== dlg) return;
        const x = Number(ev?.clientX ?? 0);
        const y = Number(ev?.clientY ?? 0);
        if (x === 0 && y === 0 && Number(ev?.detail ?? 0) === 0) return;
        const rect = typeof dlg.getBoundingClientRect === 'function' ? dlg.getBoundingClientRect() : null;
        if (!rect) return;
        const isOutside = x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
        if (isOutside) {
            void popupInstance.completeCancelled?.();
        }
    });
}

async function openPluginSetupModal(context = getContext(), { returnFocusTo = null } = {}) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    const openerEl = captureModalOpenerEl(returnFocusTo);
    const sessionId = ++modalFocusSessionSeq;
    let currentVariant = nimoWalkthroughVariant;
    let currentView = createWalkthroughView(document, {
        mode: 'modal',
        variant: currentVariant,
        detail: serverPluginLastError,
        onCopy: (snippet, btn) => {
            void copyTextToClipboard(snippet, btn);
        },
    });
    const modalEl = currentView.root;
    if (!modalEl) return;

    let setupPopup = null;
    let shouldOpenManagerAfterClose = false;
    let setupCleanedUp = false;

    const cleanupSetupModal = () => {
        if (setupCleanedUp) return;
        setupCleanedUp = true;
        if (!shouldOpenManagerAfterClose) {
            restoreModalOpenerFocus(openerEl, sessionId);
        }
    };

    const wireModalRecheck = view => {
        const btn = view?.recheckBtn;
        btn?.addEventListener?.('click', async () => {
            if (btn && 'disabled' in btn) btn.disabled = true;
            btn?.setAttribute?.('aria-busy', 'true');
            setStatusElementState(view.statusEl, 'Checking connection to RavenVault Server Plugin...', 'neutral');
            try {
                const connected = await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
                if (connected) {
                    shouldOpenManagerAfterClose = true;
                    if (typeof setupPopup?.completeAffirmative === 'function') {
                        await setupPopup.completeAffirmative();
                    } else if (typeof setupPopup?.completeCancelled === 'function') {
                        await setupPopup.completeCancelled();
                    }
                    return;
                }
                if (nimoWalkthroughVariant !== currentVariant && typeof currentView.root?.replaceWith === 'function') {
                    const nextView = createWalkthroughView(document, {
                        mode: 'modal',
                        variant: nimoWalkthroughVariant,
                        detail: serverPluginLastError,
                        onCopy: (snippet, copyBtn) => {
                            void copyTextToClipboard(snippet, copyBtn);
                        },
                    });
                    if (nextView.root) {
                        currentView.root.replaceWith(nextView.root);
                        currentView = nextView;
                        currentVariant = nimoWalkthroughVariant;
                        wireModalRecheck(currentView);
                    }
                }
                if (nimoWalkthroughVariant === 'self_hosted') {
                    setStatusElementState(
                        currentView.statusEl,
                        'Server Plugin still not detected. Confirm SillyTavern was restarted with enableServerPlugins: true (Node v22.5+).',
                        'warning',
                    );
                } else {
                    const offlineStatus = getWalkthroughOfflineStatus(nimoWalkthroughVariant, serverPluginLastError);
                    setStatusElementState(currentView.statusEl, offlineStatus.text, offlineStatus.state);
                }
            } finally {
                if (btn && 'disabled' in btn) btn.disabled = false;
                btn?.setAttribute?.('aria-busy', 'false');
            }
        });
    };
    wireModalRecheck(currentView);

    const popupOptions = {
        wide: false,
        large: false,
        okButton: 'Close',
        cancelButton: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        defaultResult: null,
        onClose: () => {
            cleanupSetupModal();
        },
    };
    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    try {
        if (typeof context?.Popup === 'function') {
            setupPopup = new context.Popup(modalEl, textType, '', popupOptions);
            bindDialogBackdropClose(setupPopup);
            await setupPopup.show();
        } else {
            await context.callGenericPopup(modalEl, textType, '', popupOptions);
        }
    } finally {
        cleanupSetupModal();
    }

    if (shouldOpenManagerAfterClose && serverPluginAvailable) {
        await openVaultManagerModal({ returnFocusTo: openerEl });
    }
}

async function openVaultManagerModal({ openEpisodicInspector = false, returnFocusTo = null } = {}) {
    const context = getContext();
    const settings = getSettings();
    if (typeof context?.Popup !== 'function' && typeof context?.callGenericPopup !== 'function') {
        notifyToast('warning', 'Popup API is unavailable in this environment.');
        return;
    }

    const openerEl = captureModalOpenerEl(returnFocusTo);

    if (!serverPluginAvailable) {
        const reconnected = await refreshVaultDropdown({ toastOnReconnect: true });
        if (!reconnected) {
            await openPluginSetupModal(context, { returnFocusTo: openerEl });
            return;
        }
    }
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    const modalSessionId = ++modalFocusSessionSeq;

    const workspace = createVaultManagerWorkspace(document, {
        defaultCompilerApiUrl: DEFAULT_SETTINGS.compilerApiUrl,
    });
    const {
        modalEl,
        workspaceTabsEl,
        loreTabBtn,
        memoryTabBtn,
        lorePanelEl,
        setWorkspaceTabsVisible,
        setActiveWorkspace,
        setMemoryTabCount,
        modalEnabledCheckbox,
        vaultSelect,
        newVaultBtn,
        vaultActionsBtn,
        vaultActionsMenu,
        createNameInput,
        createBtn,
        deleteVaultBtn,
        vaultNameInput,
        confirmControlsEl,
        confirmVaultSelect,
        confirmVaultSelectWrap,
        confirmCheckboxLabel,
        confirmCheckbox,
        confirmCheckboxText,
        confirmHintEl,
        tiersSummaryEl,
        targetBannerEl,
        retrievalSummaryEl,
        togglePreviewBtn,
        lastPreviewBox,
        lastPreviewEl,
        indexingStatusEl,
        modalPinnedNoticeEl,
        modalIngest,
        modalImport,
        modalCompiler,
        modalEpisodic,
        confirmBarRes,
        setModalActivity,
        filterInput,
        filterClearBtn,
        typeFilterSelect,
        stateFilterSelect,
        sortSelect,
        notesCountEl,
        resetFiltersBtn,
        notesListEl,
        notePathInput,
        dirtyBadgeEl,
        newNoteBtn,
        saveNoteBtn,
        deleteNoteBtn,
        duplicateNoteBtn,
        transferNoteBtn,
        modeBarRes,
        rawYamlWarningEl,
        readerView,
        readerPaneEl,
        editPaneEl,
        propsPanel,
        ideHeadingBtn,
        ideBoldBtn,
        ideWikilinkBtn,
        ideListBtn,
        ideSectionJumper,
        ideTelemetryEl,
        bodyEditorEl,
        noteContentEl,
        autocomplete,
        modalStatusEl,
    } = workspace;
    if (!modalEl) return;

    const renameVaultBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_rename_vault_btn') || null;
    const duplicateVaultBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_duplicate_vault_btn') || null;
    const exportZipBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_export_zip_btn') || null;
    const exportLorebookBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_export_lorebook_btn') || null;
    const exportMarkdownBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_export_markdown_btn') || null;

    const modalImportMdInput = modalImport.mdInput;
    const modalImportFolderInput = modalImport.folderInput;
    const modalImportLorebookInput = modalImport.lorebookInput;
    const modalImportActiveWiBtn = modalImport.activeWiBtn;

    const modalCompilerSourceSelect = modalCompiler.sourceEl;
    const modalCompilerCustomBox = modalCompiler.customBoxEl;
    const modalCompilerUrlInput = modalCompiler.urlEl;
    const modalTestCompilerBtn = modalCompiler.testBtnEl;
    const modalCompileDocLabel = modalCompiler.compileLabelEl;
    const modalCompileDocInput = modalCompiler.compileInputEl;
    const modalCancelCompileBtn = modalCompiler.cancelBtnEl;
    const modalCompileActiveNoteBtn = modalCompiler.compileActiveNoteBtnEl;
    const modalMergeTargetSelect = modalCompiler.mergeTargetEl;
    const modalMergeNoteBtn = modalCompiler.mergeNoteBtnEl;
    const modalCompilerStatusEl = modalCompiler.statusEl;

    const confirmBar = confirmBarRes.root;
    const confirmMsgEl = confirmBarRes.messageEl;
    const confirmSubmitBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_submit_btn');
    const confirmCopyBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_copy_btn');
    const confirmMoveBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_move_btn');
    const confirmKeepBothBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_keep_both_btn');
    const confirmOverwriteBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_overwrite_btn');
    const confirmYesBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_yes_btn');
    const confirmNoBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_no_btn');
    const guardSaveBtn = confirmBarRes.actionMap.get('ravenvault_modal_guard_save_btn');
    const guardDiscardBtn = confirmBarRes.actionMap.get('ravenvault_modal_guard_discard_btn');
    const guardCancelBtn = confirmBarRes.actionMap.get('ravenvault_modal_guard_cancel_btn');

    const makeNode = (tag, { id = '', className = '', text = '', attrs = {} } = {}) => {
        const el = document.createElement(tag);
        if (!el) return null;
        if (id) el.id = id;
        if (className) el.className = className;
        if (text) el.textContent = text;
        for (const [key, val] of Object.entries(attrs)) {
            if (val !== undefined && val !== null) {
                el.setAttribute?.(key, String(val));
            }
        }
        return el;
    };

    let currentVaultId = getTargetWriteVaultId(context);
    let currentNotes = [];
    let notesRevision = 0;
    let showAllNotes = false;
    let filterDebounceTimer = null;
    let lastMergeOptionsKey = '';
    let activeTypeFilter = 'all';
    let activeStateFilter = 'all';
    let activeSortOrder = settings.modalSortOrder || 'smart';
    let bodySearchQuery = '';
    let bodySearchMatches = new Map();
    let bodySearchTimer = null;
    let bodySearchAbortController = null;
    let userToggledIngestDetails = false;
    let noteLoadSeq = 0;
    let indexingPollSeq = 0;
    let indexingPollTimer = null;
    let isModalClosed = false;

    function stopIndexingPoll() {
        indexingPollSeq += 1;
        if (indexingPollTimer) {
            clearTimeout(indexingPollTimer);
            indexingPollTimer = null;
        }
    }

    function scheduleIndexingPoll(polledVaultId) {
        stopIndexingPoll();
        if (isModalClosed || !polledVaultId || polledVaultId === 'none') return;
        const pollSeq = indexingPollSeq;
        indexingPollTimer = setTimeout(async () => {
            indexingPollTimer = null;
            if (isModalClosed || pollSeq !== indexingPollSeq || polledVaultId !== currentVaultId) return;
            try {
                const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: getRequestHeaders() });
                if (isModalClosed || pollSeq !== indexingPollSeq || polledVaultId !== currentVaultId) return;
                if (!resp?.ok) {
                    syncIndexingProgressUi(null);
                    return;
                }
                const data = await resp.json();
                if (isModalClosed || pollSeq !== indexingPollSeq || polledVaultId !== currentVaultId) return;
                const progress = data?.indexingProgress?.[polledVaultId] ?? null;
                syncIndexingProgressUi(progress);
            } catch {
                if (!isModalClosed && pollSeq === indexingPollSeq && polledVaultId === currentVaultId) {
                    syncIndexingProgressUi(null);
                }
            }
        }, 1500);
    }

    function syncIndexingProgressUi(progress) {
        const total = Math.max(0, Math.floor(Number(progress?.totalSections ?? 0) || 0));
        const pending = Math.max(0, Math.floor(Number(progress?.pendingSections ?? 0) || 0));
        const isIndexing = Boolean(progress?.indexing) && pending > 0 && total > 0 && !isModalClosed;
        if (!isIndexing) {
            stopIndexingPoll();
            if (indexingStatusEl) {
                setStatusElementState(indexingStatusEl, '', 'accent');
                setElementHidden(indexingStatusEl, true);
            }
            return;
        }
        const done = Math.max(0, total - pending);
        if (indexingStatusEl) {
            setStatusElementState(indexingStatusEl, `Indexing vectors (${done}/${total})...`, 'accent');
            setElementHidden(indexingStatusEl, false);
        }
        scheduleIndexingPoll(currentVaultId);
    }

    function syncActiveNoteRowHighlight() {
        if (!notesListEl) return;
        const rawRows = typeof notesListEl.querySelectorAll === 'function'
            ? notesListEl.querySelectorAll('.ravenvault-note-row')
            : (notesListEl.children ?? []);
        const rows = Array.isArray(rawRows) || (rawRows && typeof rawRows[Symbol.iterator] === 'function')
            ? rawRows
            : [];
        for (const row of rows) {
            if (!row) continue;
            const rowPath = String(
                row.getAttribute?.('data-rel-path')
                ?? row.dataset?.relPath
                ?? '',
            );
            const isActive = Boolean(loadedRelPath && rowPath === loadedRelPath);
            row.classList?.toggle?.('is-active', isActive);
            const selectEl = typeof row.querySelector === 'function'
                ? row.querySelector('.ravenvault-note-select')
                : (Array.isArray(row.children)
                    ? row.children.find(c => String(c?.className ?? '').includes('ravenvault-note-select'))
                    : null);
            if (selectEl) {
                if (isActive) {
                    selectEl.setAttribute?.('aria-current', 'true');
                } else {
                    selectEl.removeAttribute?.('aria-current');
                }
            }
        }
    }

    if (sortSelect) {
        sortSelect.value = activeSortOrder;
    }

    function cancelPendingBodySearch() {
        if (bodySearchTimer) {
            clearTimeout(bodySearchTimer);
            bodySearchTimer = null;
        }
        if (bodySearchAbortController) {
            try {
                bodySearchAbortController.abort();
            } catch {
                // Ignore abort errors.
            }
            bodySearchAbortController = null;
        }
    }

    function scheduleBodySearch(rawQuery) {
        cancelPendingBodySearch();
        const q = String(rawQuery ?? '').trim();
        if (q.length < 2 || !currentVaultId || currentVaultId === 'none') {
            bodySearchQuery = '';
            bodySearchMatches = new Map();
            return;
        }
        const targetVault = currentVaultId;
        bodySearchTimer = setTimeout(async () => {
            bodySearchTimer = null;
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            bodySearchAbortController = ctrl;
            try {
                const resp = await fetch(`${PLUGIN_BASE}/notes/search`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    ...(ctrl ? { signal: ctrl.signal } : {}),
                    body: JSON.stringify({
                        vaultId: targetVault,
                        query: q,
                        ...getEmbedderPayload(getSettings()),
                    }),
                });
                if (!resp?.ok) return;
                const data = await resp.json();
                if (
                    targetVault !== currentVaultId
                    || String(filterInput?.value ?? '').trim() !== q
                ) {
                    return;
                }
                const nextMap = new Map();
                for (const m of (Array.isArray(data?.matches) ? data.matches : [])) {
                    const rel = String(m?.rel_path ?? '').trim();
                    if (!rel) continue;
                    nextMap.set(rel, {
                        score: Number(m.score ?? 1) || 1,
                        snippet: String(m.snippet ?? ''),
                        headingPath: String(m.heading_path ?? ''),
                    });
                }
                bodySearchQuery = q;
                bodySearchMatches = nextMap;
                renderNotesList();
            } catch (err) {
                if (!isAbortError(err)) {
                    // Non-fatal: client metadata filter still works seamlessly.
                }
            } finally {
                if (bodySearchAbortController === ctrl) {
                    bodySearchAbortController = null;
                }
            }
        }, 110);
    }

    function syncIngestDisclosureDefault() {
        const ingestRoot = modalIngest?.root;
        if (!ingestRoot) return;
        if (isCompilerRunning) {
            ingestRoot.open = true;
            return;
        }
        if (userToggledIngestDetails) {
            return;
        }
        ingestRoot.open = currentNotes.length === 0;
    }

    function syncBrowserFilterOptions() {
        const total = currentNotes.length;
        if (typeFilterSelect && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            const countsByCat = new Map();
            const labelsByCat = new Map();
            for (const note of currentNotes) {
                const cat = classifyNoteCategory(note);
                countsByCat.set(cat.key, (countsByCat.get(cat.key) || 0) + 1);
                labelsByCat.set(cat.key, cat.label);
            }

            const orderedEntries = [];
            for (const [canonKey, canonLabel] of CANONICAL_NOTE_CATEGORIES) {
                const c = countsByCat.get(canonKey) || 0;
                if (c > 0 || activeTypeFilter === canonKey) {
                    orderedEntries.push([canonKey, `${canonLabel} (${c})`]);
                }
                countsByCat.delete(canonKey);
            }
            const extraKeys = [...countsByCat.keys()].sort((a, b) =>
                naturalCompare(labelsByCat.get(a) || a, labelsByCat.get(b) || b),
            );
            for (const key of extraKeys) {
                const c = countsByCat.get(key) || 0;
                orderedEntries.push([key, `${labelsByCat.get(key) || key} (${c})`]);
            }
            if (
                activeTypeFilter !== 'all'
                && !orderedEntries.some(([k]) => k === activeTypeFilter)
            ) {
                orderedEntries.push([activeTypeFilter, `${activeTypeFilter} (0)`]);
            }

            clearElementChildren(typeFilterSelect);
            const sink = typeof document.createDocumentFragment === 'function'
                ? document.createDocumentFragment()
                : typeFilterSelect;
            const allLabel = total > 0 ? `All Types (${total})` : 'All Types';
            for (const [val, label] of [['all', allLabel], ...orderedEntries]) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = val;
                opt.textContent = label;
                if (val === activeTypeFilter) opt.selected = true;
                sink.appendChild?.(opt);
            }
            if (sink !== typeFilterSelect) {
                typeFilterSelect.appendChild?.(sink);
            }
            typeFilterSelect.value = activeTypeFilter;
        }

        if (stateFilterSelect && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            let activeCount = 0;
            let pinnedCount = 0;
            let mutedCount = 0;
            let secretCount = 0;
            for (const note of currentNotes) {
                const isMuted = Boolean(note?.disabled) || note?.ragEnabled === false;
                if (isMuted) mutedCount += 1;
                else activeCount += 1;
                if (Boolean(note?.pinned) && !isMuted) pinnedCount += 1;
                if (String(note?.visibility ?? '').trim().toLowerCase() === 'secret') secretCount += 1;
            }
            const stateOptions = total > 0
                ? [
                    ['all', 'All States'],
                    ['active', `Active (${activeCount})`],
                    ['pinned', `Pinned (${pinnedCount})`],
                    ['muted', `Muted (${mutedCount})`],
                    ['secret', `Secret (${secretCount})`],
                ]
                : [
                    ['all', 'All States'],
                    ['active', 'Active'],
                    ['pinned', 'Pinned'],
                    ['muted', 'Muted'],
                    ['secret', 'Secret'],
                ];
            clearElementChildren(stateFilterSelect);
            for (const [val, label] of stateOptions) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = val;
                opt.textContent = label;
                if (val === activeStateFilter) opt.selected = true;
                stateFilterSelect.appendChild?.(opt);
            }
            stateFilterSelect.value = activeStateFilter;
        }
    }

    function resetAllBrowserFilters({ focusSearch = false } = {}) {
        cancelPendingBodySearch();
        bodySearchQuery = '';
        bodySearchMatches = new Map();
        activeTypeFilter = 'all';
        activeStateFilter = 'all';
        showAllNotes = false;
        if (filterInput) filterInput.value = '';
        if (typeFilterSelect) typeFilterSelect.value = 'all';
        if (stateFilterSelect) stateFilterSelect.value = 'all';
        syncBrowserFilterOptions();
        renderNotesList();
        if (focusSearch) {
            filterInput?.focus?.();
        }
    }
    let modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
    const pinInFlightRelPaths = new Set();
    let baselinePath = '';
    let baselineContent = '';
    let loadedRelPath = '';
    let isBusy = false;
    let isSaving = false;
    let pendingConfirmAction = null;
    let activePopup = null;
    let bypassClosingGuard = false;
    let currentEditorMode = ALLOWED_MODAL_EDITOR_MODES.has(settings.modalEditorMode)
        ? settings.modalEditorMode
        : 'read';
    let activeYamlValid = true;
    let activeYamlError = '';
    let seededExtraProperties = {};
    let seededId = '';
    let lastCanonicalRawContent = '';
    let activeParsed = inspectMarkdownNoteClient({ content: '' });
    let activeOutgoingLinks = [];
    let activeBacklinks = [];
    let vaultTargets = [];
    let isSyncingCanonical = false;
    let tabIndentBypassed = false;

    const isEditorDirty = () => (
        String(notePathInput?.value ?? '') !== baselinePath
        || String(noteContentEl?.value ?? '') !== baselineContent
    );

    function clonePlainObject(obj) {
        if (!obj || typeof obj !== 'object') return {};
        try {
            return JSON.parse(JSON.stringify(obj));
        } catch {
            return { ...obj };
        }
    }

    function normalizeClientKey(raw) {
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

    function buildVaultTargetsFallback() {
        return (Array.isArray(currentNotes) ? currentNotes : [])
            .filter(n => n?.rel_path)
            .map(n => ({
                relPath: String(n.rel_path),
                title: String(n.title || n.rel_path),
                entityType: String(n.entity_type || 'note'),
                aliases: Array.isArray(n.aliases) ? [...n.aliases] : [],
                visibility: String(n.visibility || 'public'),
            }));
    }

    function getEffectiveVaultTargets() {
        return vaultTargets.length > 0 ? vaultTargets : buildVaultTargetsFallback();
    }

    function computeLiveOutgoingLinks(parsed) {
        const targets = getEffectiveVaultTargets();
        const byKey = new Map();
        for (const t of targets) {
            const keys = [
                normalizeClientKey(t.title),
                normalizeClientKey(t.relPath),
                ...(Array.isArray(t.aliases) ? t.aliases.map(normalizeClientKey) : []),
            ].filter(Boolean);
            for (const k of keys) {
                if (!byKey.has(k)) byKey.set(k, t);
            }
        }

        const out = [];
        const seen = new Set();
        const addLink = (rawTarget, relationType = 'mentions') => {
            const cleanTarget = String(rawTarget ?? '').split('|')[0].split('#')[0].trim();
            if (!cleanTarget) return;
            const key = normalizeClientKey(cleanTarget);
            if (!key) return;
            const rel = String(relationType || 'mentions').trim().toLowerCase() || 'mentions';
            const dedupe = `${key}::${rel}`;
            if (seen.has(dedupe)) return;
            seen.add(dedupe);
            const match = byKey.get(key) || null;
            out.push({
                targetRaw: cleanTarget,
                targetKey: key,
                relationType: rel,
                resolved: Boolean(match),
                targetRelPath: match?.relPath || null,
                targetTitle: match?.title || null,
                targetEntityType: match?.entityType || null,
            });
        };

        for (const r of (Array.isArray(parsed?.properties?.relations) ? parsed.properties.relations : [])) {
            addLink(r.target, r.predicate || 'related');
        }

        const body = String(parsed?.body ?? '');
        const lines = body.replace(/\r\n/g, '\n').split('\n');
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        for (const line of lines) {
            const openM = !inFence ? line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/) : null;
            if (!inFence && openM && !(openM[1][0] === '`' && openM[2].includes('`'))) {
                inFence = true;
                fenceChar = openM[1][0];
                fenceLen = openM[1].length;
                continue;
            }
            if (inFence) {
                const closeM = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
                if (closeM && closeM[1][0] === fenceChar && closeM[1].length >= fenceLen) {
                    inFence = false;
                }
                continue;
            }
            const noInlineCode = line.replace(/`[^`]*`/g, ' ');
            for (const m of noInlineCode.matchAll(/(?<!!)\[\[([^\]\n]+)\]\]/g)) {
                addLink(m[1], 'mentions');
            }
        }
        return out;
    }

    function refreshIdeTelemetryAndJumper(parsed) {
        const sections = Array.isArray(parsed?.sections) ? parsed.sections : [];
        const totalTokens = Math.max(0, Number(parsed?.totalTokens ?? 0) || 0);
        const hasOversized = sections.some(s => Boolean(s?.isOversizedSplit));

        if (ideTelemetryEl) {
            const secWord = sections.length === 1 ? 'section' : 'sections';
            const warnNote = hasOversized ? ' \u00B7 oversized split' : '';
            setStatusElementState(
                ideTelemetryEl,
                `${sections.length} ${secWord} \u00B7 ~${totalTokens} tok${warnNote}`,
                hasOversized ? 'warning' : 'neutral',
            );
        }

        if (ideSectionJumper && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            const outline = extractHeadingOutlineClient(String(parsed?.body ?? ''));
            clearElementChildren(ideSectionJumper);
            const placeholderOpt = document.createElement('option');
            if (placeholderOpt) {
                placeholderOpt.value = '';
                placeholderOpt.textContent = outline.length > 0 ? `Sections (${outline.length})...` : 'No sections';
                ideSectionJumper.appendChild?.(placeholderOpt);
            }
            for (const h of outline) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = String(h.lineIndex);
                const indent = h.level > 1 ? '\u00A0\u00A0'.repeat(Math.min(3, h.level - 1)) : '';
                opt.textContent = `${indent}${h.text}`;
                ideSectionJumper.appendChild?.(opt);
            }
            ideSectionJumper.value = '';
        }
    }

    function refreshReaderView() {
        if (!readerView?.render) return;
        const currentRel = String(notePathInput?.value ?? loadedRelPath ?? '').trim();
        const isUnmodifiedLoaded = Boolean(loadedRelPath && currentRel === loadedRelPath && String(noteContentEl?.value ?? '') === baselineContent);
        const outgoing = isUnmodifiedLoaded && activeOutgoingLinks.length > 0
            ? activeOutgoingLinks
            : computeLiveOutgoingLinks(activeParsed);
        readerView.render({
            relPath: currentRel,
            parsed: activeParsed,
            outgoingLinks: outgoing,
            backlinks: activeBacklinks,
            vaultTargets: getEffectiveVaultTargets(),
        });
    }

    function syncRawYamlWarningUi() {
        if (activeYamlValid) {
            setElementHidden(rawYamlWarningEl, true);
            modeBarRes?.setModeDisabled?.('read', false, 'Read rendered wiki view (Ctrl+E to toggle)');
            modeBarRes?.setModeDisabled?.('edit', false, 'Edit structured properties and Markdown body (Ctrl+E to toggle)');
            return;
        }
        const errDetail = activeYamlError ? `: ${activeYamlError}` : '';
        setStatusElementState(
            rawYamlWarningEl,
            `Malformed YAML frontmatter${errDetail}. Fix YAML syntax in Raw .md to unlock Read and Edit modes.`,
            'warning',
        );
        setElementHidden(rawYamlWarningEl, false);
        modeBarRes?.setModeDisabled?.('read', true, 'Fix malformed YAML frontmatter in Raw .md first');
        modeBarRes?.setModeDisabled?.('edit', true, 'Fix malformed YAML frontmatter in Raw .md first');
    }

    function setWorkbenchMode(nextMode, { persist = false } = {}) {
        let targetMode = ALLOWED_MODAL_EDITOR_MODES.has(nextMode) ? nextMode : 'read';
        let shouldPersist = Boolean(persist);
        if (!activeYamlValid && targetMode !== 'raw') {
            targetMode = 'raw';
            shouldPersist = false;
        }
        currentEditorMode = targetMode;
        modeBarRes?.setMode?.(targetMode);
        setElementHidden(readerPaneEl, targetMode !== 'read');
        setElementHidden(editPaneEl, targetMode !== 'edit');
        setElementHidden(noteContentEl, targetMode !== 'raw');
        if (targetMode === 'read') {
            autocomplete?.close?.();
            refreshReaderView();
        } else if (targetMode === 'raw') {
            autocomplete?.close?.();
        }
        if (shouldPersist && activeYamlValid) {
            const liveSettings = getSettings();
            liveSettings.modalEditorMode = targetMode;
            saveSettingsDebounced();
        }
    }

    function syncCanonicalFromEdit() {
        if (isSyncingCanonical || !activeYamlValid) return;
        isSyncingCanonical = true;
        try {
            const props = propsPanel?.getProperties?.() || {};
            const body = String(bodyEditorEl?.value ?? '');
            const composed = composeMarkdownNoteClient({
                existingRawContent: lastCanonicalRawContent,
                properties: {
                    ...props,
                    id: seededId,
                    extraProperties: seededExtraProperties,
                },
                body,
                seededExtraProperties,
                seededId,
            });
            if (noteContentEl) {
                noteContentEl.value = composed.content;
            }
            lastCanonicalRawContent = composed.content;
            activeParsed = composed.parsed;
            refreshIdeTelemetryAndJumper(activeParsed);
            if (currentEditorMode === 'read') {
                refreshReaderView();
            }
            syncDirtyBadge();
            syncModalActionStates();
        } finally {
            isSyncingCanonical = false;
        }
    }

    function syncFromCanonicalInput({ forceRawOnInvalid = true } = {}) {
        if (isSyncingCanonical) return;
        isSyncingCanonical = true;
        try {
            const raw = String(noteContentEl?.value ?? '');
            const rel = String(notePathInput?.value ?? loadedRelPath ?? 'note.md').trim() || 'note.md';
            const inspected = inspectMarkdownNoteClient({
                relPath: rel,
                content: raw,
                maxSectionTokens: 320,
            });
            activeParsed = inspected;
            activeYamlValid = Boolean(inspected.yamlValid);
            activeYamlError = String(inspected.yamlError || '');
            if (activeYamlValid) {
                lastCanonicalRawContent = raw;
                seededExtraProperties = clonePlainObject(inspected.properties?.extraProperties);
                seededId = String(inspected.properties?.id || '');
                propsPanel?.setProperties?.(inspected.properties);
                if (bodyEditorEl) {
                    bodyEditorEl.value = inspected.body;
                }
            }
            syncRawYamlWarningUi();
            if (!activeYamlValid && forceRawOnInvalid && currentEditorMode !== 'raw') {
                setWorkbenchMode('raw', { persist: false });
            }
            refreshIdeTelemetryAndJumper(activeParsed);
            if (currentEditorMode === 'read') {
                refreshReaderView();
            }
            syncDirtyBadge();
            syncModalActionStates();
        } finally {
            isSyncingCanonical = false;
        }
    }

    function createMissingNoteStub(targetRaw) {
        noteLoadSeq += 1;
        closeConfirmBar();
        autocomplete?.close?.();
        const rawLabel = String(targetRaw ?? '').split('|')[0].split('#')[0].trim() || 'Untitled Note';
        const slug = rawLabel
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'untitled-note';
        const stubPath = `${slug}.md`;

        baselinePath = '';
        baselineContent = '';
        loadedRelPath = '';
        lastCanonicalRawContent = '';
        seededId = '';
        seededExtraProperties = {};
        activeYamlValid = true;
        activeYamlError = '';
        activeOutgoingLinks = [];
        activeBacklinks = [];

        isSyncingCanonical = true;
        try {
            if (notePathInput) notePathInput.value = stubPath;
            propsPanel?.setProperties?.({
                title: rawLabel,
                type: 'note',
                visibility: 'public',
                knownBy: [],
                aliases: [],
                tags: [],
                relations: [],
                summary: '',
                rag: true,
                constant: false,
                extraKeys: [],
            });
            if (bodyEditorEl) {
                bodyEditorEl.value = `# ${rawLabel}\n\n`;
            }
        } finally {
            isSyncingCanonical = false;
        }

        syncRawYamlWarningUi();
        syncCanonicalFromEdit();
        setWorkbenchMode('edit', { persist: false });
        syncActiveNoteRowHighlight();
        renderMergeTargetOptions();
        bodyEditorEl?.focus?.();
        setModalStatus(`Drafting new note '${stubPath}'. Press Ctrl+S or click Save Note to save.`, 'neutral');
    }

    function setModalStatus(msg, state = 'neutral') {
        setStatusElementState(modalStatusEl, msg, state);
    }

    function syncDirtyBadge() {
        if (!dirtyBadgeEl) return;
        let state = 'draft';
        let label = 'New draft';
        let tone = 'neutral';
        if (isSaving) {
            state = 'saving';
            label = 'Saving...';
            tone = 'accent';
        } else if (isEditorDirty()) {
            state = 'dirty';
            label = 'Unsaved changes';
            tone = 'warn';
        } else if (loadedRelPath) {
            state = 'saved';
            label = 'Saved';
            tone = 'ready';
        }
        dirtyBadgeEl.setAttribute?.('data-state', state);
        dirtyBadgeEl.setAttribute?.('data-tone', tone);
        if (dirtyBadgeEl.dataset) {
            dirtyBadgeEl.dataset.state = state;
            dirtyBadgeEl.dataset.tone = tone;
        }
        dirtyBadgeEl.textContent = label;
    }

    function renderMergeTargetOptions({ force = false } = {}) {
        if (!modalMergeTargetSelect) return;
        const nextKey = `${notesRevision}::${loadedRelPath}`;
        if (!force && nextKey === lastMergeOptionsKey) {
            return;
        }
        lastMergeOptionsKey = nextKey;
        const prevSelected = String(modalMergeTargetSelect.value ?? '').trim();
        clearElementChildren(modalMergeTargetSelect);
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
            modalMergeTargetSelect.value = '';
            return;
        }
        const candidates = (Array.isArray(currentNotes) ? currentNotes : [])
            .filter(n => n?.rel_path && n.rel_path !== loadedRelPath)
            .slice()
            .sort((a, b) => {
                const aMuted = Boolean(a?.disabled) || a?.ragEnabled === false ? 1 : 0;
                const bMuted = Boolean(b?.disabled) || b?.ragEnabled === false ? 1 : 0;
                if (aMuted !== bMuted) return aMuted - bMuted;
                const aLabel = String(a?.title || a?.rel_path || '');
                const bLabel = String(b?.title || b?.rel_path || '');
                return aLabel.localeCompare(bLabel);
            });

        const optionSink = typeof document.createDocumentFragment === 'function'
            ? document.createDocumentFragment()
            : modalMergeTargetSelect;

        const placeholderOpt = document.createElement('option');
        if (placeholderOpt) {
            placeholderOpt.value = '';
            placeholderOpt.textContent = candidates.length === 0
                ? '(No other notes in vault)'
                : '(Select target note...)';
            optionSink.appendChild?.(placeholderOpt);
        }

        let matchedPrev = false;
        for (const note of candidates) {
            const rel = String(note.rel_path ?? '').trim();
            if (!rel) continue;
            const opt = document.createElement('option');
            if (!opt) continue;
            opt.value = rel;
            const title = String(note.title || rel).trim();
            const isMuted = Boolean(note.disabled) || note.ragEnabled === false;
            const mutedSuffix = isMuted ? ' [muted]' : '';
            opt.textContent = title.toLowerCase() === rel.toLowerCase()
                ? `${rel}${mutedSuffix}`
                : `${title} (${rel})${mutedSuffix}`;
            if (rel === prevSelected) {
                opt.selected = true;
                matchedPrev = true;
            }
            optionSink.appendChild?.(opt);
        }
        if (optionSink !== modalMergeTargetSelect) {
            modalMergeTargetSelect.appendChild?.(optionSink);
        }
        modalMergeTargetSelect.value = matchedPrev ? prevSelected : '';
    }

    function syncModalCompileActiveNoteUi(readiness = evaluateCompilerReadiness()) {
        const hasSavedNote = Boolean(
            loadedRelPath
            && currentVaultId
            && currentVaultId !== 'none'
            && String(baselineContent ?? '').trim().length > 0,
        );
        const isPathRenamed = Boolean(
            loadedRelPath
            && String(notePathInput?.value ?? '').trim() !== loadedRelPath,
        );
        if (modalCompileActiveNoteBtn) {
            const shouldDisable = !readiness.ready || isCompilerRunning || isBusy || !hasSavedNote || isPathRenamed;
            if ('disabled' in modalCompileActiveNoteBtn) {
                modalCompileActiveNoteBtn.disabled = shouldDisable;
            }
            modalCompileActiveNoteBtn.classList?.toggle?.('is-disabled', shouldDisable);
            modalCompileActiveNoteBtn.classList?.toggle?.('ravenvault-btn-disabled', shouldDisable);
            modalCompileActiveNoteBtn.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
            let nextTitle = `Split '${loadedRelPath}' into cross-linked wiki pages and mute the original source note`;
            if (!readiness.ready) {
                nextTitle = readiness.message;
            } else if (isCompilerRunning) {
                nextTitle = 'AI Wiki Builder is currently running...';
            } else if (!hasSavedNote) {
                nextTitle = 'Select an existing non-empty note on the left to split it into cross-linked wiki pages';
            } else if (isPathRenamed) {
                nextTitle = 'Save or discard your note path rename before splitting this note';
            }
            modalCompileActiveNoteBtn.title = nextTitle;
            modalCompileActiveNoteBtn.setAttribute?.('title', nextTitle);
        }

        const mergeCandidatesCount = (Array.isArray(currentNotes) ? currentNotes : [])
            .filter(n => n?.rel_path && n.rel_path !== loadedRelPath)
            .length;
        const selectDisabled = !readiness.ready || isCompilerRunning || isBusy || !hasSavedNote || isPathRenamed || mergeCandidatesCount === 0;
        if (modalMergeTargetSelect) {
            if ('disabled' in modalMergeTargetSelect) {
                modalMergeTargetSelect.disabled = selectDisabled;
            }
            modalMergeTargetSelect.classList?.toggle?.('is-disabled', selectDisabled);
            modalMergeTargetSelect.setAttribute?.('aria-disabled', selectDisabled ? 'true' : 'false');
            modalMergeTargetSelect.parentElement?.classList?.toggle?.('is-disabled', selectDisabled);
        }

        if (modalMergeNoteBtn) {
            const selectedTarget = String(modalMergeTargetSelect?.value ?? '').trim();
            const hasValidTarget = Boolean(
                selectedTarget
                && selectedTarget !== loadedRelPath
                && (Array.isArray(currentNotes) ? currentNotes : []).some(n => n?.rel_path === selectedTarget),
            );
            const btnDisabled = selectDisabled || !hasValidTarget;
            if ('disabled' in modalMergeNoteBtn) {
                modalMergeNoteBtn.disabled = btnDisabled;
            }
            modalMergeNoteBtn.classList?.toggle?.('is-disabled', btnDisabled);
            modalMergeNoteBtn.classList?.toggle?.('ravenvault-btn-disabled', btnDisabled);
            modalMergeNoteBtn.setAttribute?.('aria-disabled', btnDisabled ? 'true' : 'false');

            let mergeTitle = `Merge '${loadedRelPath}' into '${selectedTarget}' with AI and mute '${loadedRelPath}'`;
            if (!readiness.ready) {
                mergeTitle = readiness.message;
            } else if (isCompilerRunning) {
                mergeTitle = 'AI Wiki Builder is currently running...';
            } else if (!hasSavedNote) {
                mergeTitle = 'Select an existing non-empty note on the left to merge it into another vault note';
            } else if (isPathRenamed) {
                mergeTitle = 'Save or discard your note path rename before merging this note';
            } else if (mergeCandidatesCount === 0) {
                mergeTitle = 'At least 2 notes are required in this vault to merge notes';
            } else if (!hasValidTarget) {
                mergeTitle = 'Choose a target note from the dropdown to merge the open note into';
            }
            modalMergeNoteBtn.title = mergeTitle;
            modalMergeNoteBtn.setAttribute?.('title', mergeTitle);
        }
    }

    function getModalExternalContext() {
        const liveSettings = getSettings();
        const extPath = getEffectiveExternalPath(liveSettings);
        const hasManagedVault = Boolean(
            currentVaultId
            && currentVaultId !== 'none'
            && cachedVaultList.length > 0
            && cachedVaultList.includes(currentVaultId),
        );
        const globalVaultId = String(liveSettings.globalVaultId ?? '').trim();
        const externalOverrideForCurrent = Boolean(
            extPath && (!hasManagedVault || currentVaultId === globalVaultId),
        );
        return { extPath, hasManagedVault, externalOverrideForCurrent };
    }

    function setButtonDisabledWithTitle(btn, disabled, titleText) {
        if (!btn) return;
        const isDisabled = Boolean(disabled);
        if ('disabled' in btn) btn.disabled = isDisabled;
        btn.setAttribute?.('aria-disabled', isDisabled ? 'true' : 'false');
        btn.classList?.toggle?.('is-disabled', isDisabled);
        btn.classList?.toggle?.('ravenvault-btn-disabled', isDisabled);
        if (titleText !== undefined) {
            btn.title = titleText;
            btn.setAttribute?.('title', titleText);
        }
    }

    function syncModalActionStates() {
        const hasNotePath = Boolean(String(notePathInput?.value ?? '').trim());
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        const canManageVault = Boolean(hasManagedVault && !externalOverrideForCurrent);
        const canExportVault = Boolean(hasManagedVault || externalOverrideForCurrent);
        const otherManagedVaults = cachedVaultList.filter(v => v && v !== currentVaultId);

        if (deleteNoteBtn && 'disabled' in deleteNoteBtn) {
            deleteNoteBtn.disabled = isBusy || !hasNotePath;
        }
        if (newVaultBtn && 'disabled' in newVaultBtn) {
            newVaultBtn.disabled = isBusy;
        }
        if (vaultActionsBtn && 'disabled' in vaultActionsBtn) {
            vaultActionsBtn.disabled = isBusy;
        }
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_rename_vault_btn',
            isBusy || !canManageVault,
            externalOverrideForCurrent
                ? 'Clear the external folder override before renaming this vault'
                : 'Select a managed vault to rename',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_duplicate_vault_btn',
            isBusy || !canManageVault,
            externalOverrideForCurrent
                ? 'Clear the external folder override before duplicating a managed vault'
                : 'Select a managed vault to duplicate',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_export_zip_btn',
            isBusy || !canExportVault,
            'Select a vault to export',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_export_lorebook_btn',
            isBusy || !canExportVault,
            'Select a vault to export',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_export_markdown_btn',
            isBusy || !canExportVault,
            'Select a vault to export',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_delete_vault_btn',
            isBusy || !canManageVault,
            externalOverrideForCurrent
                ? 'Clear the external folder override before deleting a managed vault'
                : 'No managed vault selected to delete',
        );

        const canDuplicateNote = Boolean(!isBusy && loadedRelPath && hasManagedVault);
        setButtonDisabledWithTitle(
            duplicateNoteBtn,
            !canDuplicateNote,
            canDuplicateNote
                ? 'Create a sibling copy of this note in the current vault'
                : 'Select a saved note to duplicate',
        );

        const canTransferNote = Boolean(!isBusy && loadedRelPath && canManageVault && otherManagedVaults.length > 0);
        let transferTitle = 'Copy or move this note to another managed vault';
        if (externalOverrideForCurrent) {
            transferTitle = 'Clear the external folder override to copy or move notes between managed vaults';
        } else if (otherManagedVaults.length === 0) {
            transferTitle = 'Create a second vault to copy or move notes between vaults';
        } else if (!loadedRelPath) {
            transferTitle = 'Select a saved note to copy or move to another vault';
        }
        setButtonDisabledWithTitle(transferNoteBtn, !canTransferNote, transferTitle);

        if (saveNoteBtn && 'disabled' in saveNoteBtn) {
            saveNoteBtn.disabled = isBusy;
        }
        if (newNoteBtn && 'disabled' in newNoteBtn) {
            newNoteBtn.disabled = isBusy;
        }
        if (createBtn && 'disabled' in createBtn) {
            createBtn.disabled = isBusy;
        }
        for (const barCtrl of [
            createNameInput,
            vaultNameInput,
            confirmVaultSelect,
            confirmCheckbox,
            confirmSubmitBtn,
            confirmCopyBtn,
            confirmMoveBtn,
            confirmKeepBothBtn,
            confirmOverwriteBtn,
        ]) {
            if (barCtrl && 'disabled' in barCtrl) {
                barCtrl.disabled = isBusy;
            }
        }
        if (vaultSelect && 'disabled' in vaultSelect) {
            vaultSelect.disabled = isBusy;
        }
        if (modalImportActiveWiBtn && 'disabled' in modalImportActiveWiBtn) {
            modalImportActiveWiBtn.disabled = isBusy;
        }
        modalImport?.triggers?.md?.setDisabled?.(isBusy);
        modalImport?.triggers?.folder?.setDisabled?.(isBusy);
        modalImport?.triggers?.lorebook?.setDisabled?.(isBusy);
        for (const emptyBtnId of [
            'ravenvault_modal_empty_new_note_btn',
            'ravenvault_modal_empty_import_md_btn',
            'ravenvault_modal_empty_import_folder_btn',
            'ravenvault_modal_empty_import_lorebook_btn',
        ]) {
            const emptyBtn = getById(emptyBtnId);
            if (!emptyBtn) continue;
            if ('disabled' in emptyBtn) emptyBtn.disabled = isBusy;
            emptyBtn.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
            emptyBtn.classList?.toggle?.('is-disabled', isBusy);
            emptyBtn.classList?.toggle?.('ravenvault-btn-disabled', isBusy);
        }
        syncModalCompileActiveNoteUi();
    }

    function setModalBusy(nextBusy, activityMsg = '') {
        isBusy = Boolean(nextBusy);
        if (isBusy) {
            vaultActionsMenu?.close?.({ restoreFocus: false });
        }
        modalEl?.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
        setModalActivity?.(isBusy ? activityMsg : '');
        syncModalActionStates();
    }

    function computeNotesPinnedFallback(notes) {
        let count = 0;
        let tokens = 0;
        for (const n of (Array.isArray(notes) ? notes : [])) {
            const isActivePin = Boolean(n?.pinned) && !Boolean(n?.disabled) && n?.ragEnabled !== false;
            if (!isActivePin) continue;
            count += 1;
            const est = Number(n?.tokenEstimate ?? n?.token_estimate ?? 0);
            if (Number.isFinite(est) && est > 0) {
                tokens += est;
            }
        }
        return { pinnedNoteCount: count, pinnedTokenEstimate: tokens };
    }

    function updateModalPinnedSummaryFromResponse(data) {
        if (typeof data?.pinnedNoteCount === 'number' || typeof data?.pinnedTokenEstimate === 'number') {
            modalPinnedSummary = {
                pinnedNoteCount: Math.max(0, Number(data?.pinnedNoteCount ?? 0) || 0),
                pinnedTokenEstimate: Math.max(0, Number(data?.pinnedTokenEstimate ?? 0) || 0),
            };
        } else {
            modalPinnedSummary = computeNotesPinnedFallback(currentNotes);
        }
        return syncPinnedContextNoticeEl(modalPinnedNoticeEl, modalPinnedSummary, getStContext());
    }

    function syncNoteRowPinControl(pinEl, note, { busy = false } = {}) {
        if (!pinEl) return;
        const isDisabled = Boolean(note?.disabled);
        const isRagOff = note?.ragEnabled === false;
        const isMuted = isDisabled || isRagOff;
        const isPinned = Boolean(note?.pinned);
        const isYamlConstant = Boolean(note?.yamlConstant);
        const effectiveDisabled = Boolean(busy) || isMuted;

        pinEl.setAttribute?.('aria-pressed', isPinned ? 'true' : 'false');
        pinEl.setAttribute?.('aria-disabled', effectiveDisabled ? 'true' : 'false');
        if ('disabled' in pinEl) {
            pinEl.disabled = effectiveDisabled;
        }
        pinEl.classList?.toggle?.('is-disabled', effectiveDisabled);
        pinEl.classList?.toggle?.('ravenvault-btn-disabled', effectiveDisabled);
        pinEl.classList?.toggle?.('is-pinned', isPinned && !isMuted);
        pinEl.classList?.toggle?.('is-yaml-constant', isYamlConstant);

        const nextTitle = getNotePinTooltip({
            disabled: isDisabled,
            ragEnabled: !isRagOff,
            pinned: isPinned,
            yamlConstant: isYamlConstant,
        });
        pinEl.title = nextTitle;
        pinEl.setAttribute?.('title', nextTitle);
    }

    function refreshModalContextBanner(ctx = getStContext()) {
        if (tiersSummaryEl) {
            tiersSummaryEl.textContent = `Active chat tiers: ${formatTierChainText(ctx)}`;
        }
        if (targetBannerEl) {
            const writeLabel = currentVaultId && currentVaultId !== 'none'
                ? currentVaultId
                : `${getTargetWriteVaultId(ctx)} (new)`;
            const bannerText = `Importing into: ${writeLabel}`;
            targetBannerEl.textContent = bannerText;
            targetBannerEl.title = bannerText;
            targetBannerEl.setAttribute?.('title', bannerText);
        }
        if (retrievalSummaryEl) {
            retrievalSummaryEl.textContent = formatRetrievalSummary(lastQueryMeta);
        }
        if (lastPreviewEl) {
            lastPreviewEl.value = lastQueryMeta.text || formatGatedPreviewValue(lastQueryMeta);
        }
        syncPinnedContextNoticeEl(modalPinnedNoticeEl, modalPinnedSummary, ctx);
    }

    let confirmBarSessionSeq = 0;

    function setConfirmHint(message = '', tone = 'neutral') {
        if (!confirmHintEl) return;
        const text = String(message ?? '').trim();
        confirmHintEl.textContent = text;
        confirmHintEl.setAttribute?.('data-tone', tone);
        if (confirmHintEl.dataset) confirmHintEl.dataset.tone = tone;
        setElementHidden(confirmHintEl, !text);
    }

    function setConfirmBarTone(tone = 'danger') {
        confirmBar?.setAttribute?.('data-tone', tone);
        if (confirmBar?.dataset) confirmBar.dataset.tone = tone;
    }

    function hideAllConfirmElements() {
        setElementHidden(confirmControlsEl, true);
        setElementHidden(createNameInput, true);
        setElementHidden(vaultNameInput, true);
        setElementHidden(confirmVaultSelectWrap, true);
        setElementHidden(confirmCheckboxLabel, true);
        setConfirmHint('', 'neutral');
        if (confirmCheckbox) confirmCheckbox.checked = false;
        for (const btn of [
            createBtn,
            confirmSubmitBtn,
            confirmCopyBtn,
            confirmMoveBtn,
            confirmKeepBothBtn,
            confirmOverwriteBtn,
            confirmYesBtn,
            confirmNoBtn,
            guardSaveBtn,
            guardDiscardBtn,
            guardCancelBtn,
        ]) {
            setElementHidden(btn, true);
        }
    }

    function closeConfirmBar({ restoreFocus = false } = {}) {
        const closeSeq = ++confirmBarSessionSeq;
        const returnFocusTo = pendingConfirmAction?.returnFocusTo ?? null;
        pendingConfirmAction = null;
        setElementHidden(confirmBar, true);
        hideAllConfirmElements();
        if (restoreFocus && typeof returnFocusTo?.focus === 'function' && confirmBarSessionSeq === closeSeq && !isModalClosed) {
            returnFocusTo.focus();
        }
    }

    function openDeleteConfirm({ type, message, returnFocusTo, onConfirm }) {
        closeConfirmBar();
        confirmBarSessionSeq += 1;
        pendingConfirmAction = { mode: type, returnFocusTo, onConfirm };
        if (confirmMsgEl) confirmMsgEl.textContent = message;
        setConfirmBarTone('danger');
        setElementHidden(confirmYesBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    function openUnsavedGuard({ workspace: targetWorkspace = null, closeMode = false, returnFocusTo = null, onProceed }) {
        closeConfirmBar();
        confirmBarSessionSeq += 1;
        const resolvedWorkspace = targetWorkspace || currentWorkspace;
        pendingConfirmAction = { mode: 'unsaved-guard', workspace: resolvedWorkspace, closeMode, returnFocusTo, onProceed };
        if (confirmMsgEl) {
            if (resolvedWorkspace === 'memory') {
                confirmMsgEl.textContent = 'You have unsaved changes in this episodic memory.';
            } else {
                const label = String(notePathInput?.value ?? '').trim() || loadedRelPath || 'this note';
                confirmMsgEl.textContent = `You have unsaved changes in '${label}'.`;
            }
        }
        setConfirmBarTone('warn');
        if (guardSaveBtn) {
            guardSaveBtn.textContent = closeMode ? 'Save & Close' : 'Save & Continue';
        }
        setElementHidden(guardSaveBtn, false);
        setElementHidden(guardDiscardBtn, false);
        setElementHidden(guardCancelBtn, false);
        setElementHidden(confirmBar, false);
        guardCancelBtn?.focus?.();
    }

    function validateVaultNameDraft(rawName, { disallowSameAs = '', disallowExisting = true } = {}) {
        const trimmed = String(rawName ?? '').trim();
        if (!trimmed) {
            return { ok: false, message: 'Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', tone: 'neutral' };
        }
        if (!SAFE_VAULT_ID_RE.test(trimmed)) {
            return { ok: false, message: 'Invalid vault ID. Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', tone: 'danger' };
        }
        if (disallowSameAs && trimmed === disallowSameAs) {
            return { ok: false, message: `Enter a different name from '${disallowSameAs}'.`, tone: 'warn' };
        }
        if (disallowExisting && cachedVaultList.some(v => String(v).toLowerCase() === trimmed.toLowerCase())) {
            return { ok: false, message: `A vault named '${trimmed}' already exists.`, tone: 'danger' };
        }
        return { ok: true, value: trimmed, message: '', tone: 'neutral' };
    }

    function openCreateVaultBar({ returnFocusTo = newVaultBtn } = {}) {
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        confirmBarSessionSeq += 1;
        pendingConfirmAction = { mode: 'create-vault', returnFocusTo };
        if (confirmMsgEl) confirmMsgEl.textContent = 'Create a new managed Markdown vault:';
        setConfirmBarTone('accent');
        setElementHidden(confirmControlsEl, false);
        setElementHidden(createNameInput, false);
        setConfirmHint('Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'neutral');
        setElementHidden(createBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        createNameInput?.focus?.();
    }

    function restoreActionFocus(targetEl, fallbackEl = vaultActionsBtn) {
        if (isModalClosed || (confirmBar && !confirmBar.hidden) || vaultActionsMenu?.isOpen?.()) {
            return;
        }
        const candidates = [targetEl, fallbackEl, vaultActionsBtn, vaultSelect, filterInput];
        for (const el of candidates) {
            if (!el || typeof el.focus !== 'function') continue;
            if (el.hidden || el.disabled || el.getAttribute?.('aria-disabled') === 'true') continue;
            if (el.closest?.('[hidden]')) continue;
            el.focus();
            return;
        }
    }

    function openRenameVaultBar({ returnFocusTo = vaultActionsBtn } = {}) {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault || externalOverrideForCurrent) return;
        const oldVaultId = currentVaultId;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        confirmBarSessionSeq += 1;
        pendingConfirmAction = {
            mode: 'rename-vault',
            oldVaultId,
            returnFocusTo,
            onSubmit: async () => {
                if (isBusy) return;
                const check = validateVaultNameDraft(vaultNameInput?.value ?? '', {
                    disallowSameAs: oldVaultId,
                    disallowExisting: true,
                });
                if (!check.ok) {
                    setConfirmHint(check.message, check.tone === 'neutral' ? 'warn' : check.tone);
                    setModalStatus(check.message, check.tone === 'danger' ? 'error' : 'warning');
                    vaultNameInput?.focus?.();
                    return;
                }
                const newVaultId = check.value;
                await guardUnsavedIfNeeded('rename vault', async () => {
                    closeConfirmBar();
                    setModalBusy(true, `Renaming vault '${oldVaultId}' to '${newVaultId}'...`);
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                action: 'rename',
                                vaultId: oldVaultId,
                                newVaultId,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            const rawText = await resp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/vaults',
                                pluginConnected: serverPluginAvailable,
                            }));
                        }
                        await rewriteVaultBindingsOnRename(oldVaultId, newVaultId, {
                            settings: getSettings(),
                            context: getContext(),
                        });
                        currentVaultId = newVaultId;
                        await reloadModalAll(newVaultId);
                        void refreshDrawerPinnedSummary();
                        const doneMsg = `Renamed vault '${oldVaultId}' to '${newVaultId}'.`;
                        notifyToast('success', doneMsg);
                        setModalStatus(doneMsg, 'success');
                    } catch (err) {
                        const failMsg = `Rename vault failed: ${err.message}`;
                        setModalStatus(failMsg, 'error');
                        notifyToast('error', failMsg);
                    } finally {
                        setModalBusy(false);
                        restoreActionFocus(returnFocusTo, vaultActionsBtn);
                    }
                }, returnFocusTo);
            },
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `Rename vault '${oldVaultId}' (updates all character, group, and chat bindings):`;
        }
        setConfirmBarTone('accent');
        if (vaultNameInput) {
            vaultNameInput.value = oldVaultId;
            vaultNameInput.placeholder = 'new-vault-name';
            vaultNameInput.setAttribute?.('aria-label', `New name for vault ${oldVaultId}`);
        }
        if (confirmSubmitBtn) {
            confirmSubmitBtn.textContent = 'Rename Vault';
        }
        setElementHidden(confirmControlsEl, false);
        setElementHidden(vaultNameInput, false);
        setConfirmHint('Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'neutral');
        setElementHidden(confirmSubmitBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        vaultNameInput?.focus?.();
        vaultNameInput?.select?.();
    }

    function openDuplicateVaultBar({ returnFocusTo = vaultActionsBtn } = {}) {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault || externalOverrideForCurrent) return;
        const sourceVaultId = currentVaultId;
        const suggested = suggestVaultCopyName(sourceVaultId, cachedVaultList);
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        confirmBarSessionSeq += 1;
        pendingConfirmAction = {
            mode: 'duplicate-vault',
            sourceVaultId,
            returnFocusTo,
            onSubmit: async () => {
                if (isBusy) return;
                const check = validateVaultNameDraft(vaultNameInput?.value ?? '', {
                    disallowSameAs: sourceVaultId,
                    disallowExisting: true,
                });
                if (!check.ok) {
                    setConfirmHint(check.message, check.tone === 'neutral' ? 'warn' : check.tone);
                    setModalStatus(check.message, check.tone === 'danger' ? 'error' : 'warning');
                    vaultNameInput?.focus?.();
                    return;
                }
                const newVaultId = check.value;
                await guardUnsavedIfNeeded('duplicate vault', async () => {
                    closeConfirmBar();
                    setModalBusy(true, `Duplicating vault '${sourceVaultId}' to '${newVaultId}'...`);
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                action: 'duplicate',
                                vaultId: sourceVaultId,
                                newVaultId,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            const rawText = await resp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/vaults',
                                pluginConnected: serverPluginAvailable,
                            }));
                        }
                        const data = await resp.json();
                        resetEditorToBlankState();
                        await reloadModalAll(newVaultId);
                        const copiedCount = Number(data?.copiedCount ?? 0) || 0;
                        const doneMsg = `Duplicated '${sourceVaultId}' to '${newVaultId}' (${copiedCount} ${copiedCount === 1 ? 'note' : 'notes'}).`;
                        notifyToast('success', doneMsg);
                        setModalStatus(doneMsg, 'success');
                    } catch (err) {
                        const failMsg = `Duplicate vault failed: ${err.message}`;
                        setModalStatus(failMsg, 'error');
                        notifyToast('error', failMsg);
                    } finally {
                        setModalBusy(false);
                        restoreActionFocus(returnFocusTo, vaultActionsBtn);
                    }
                }, returnFocusTo);
            },
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `Duplicate vault '${sourceVaultId}' into a new managed vault:`;
        }
        setConfirmBarTone('accent');
        if (vaultNameInput) {
            vaultNameInput.value = suggested;
            vaultNameInput.placeholder = suggested;
            vaultNameInput.setAttribute?.('aria-label', `New vault ID for copy of ${sourceVaultId}`);
        }
        if (confirmSubmitBtn) {
            confirmSubmitBtn.textContent = 'Duplicate Vault';
        }
        setElementHidden(confirmControlsEl, false);
        setElementHidden(vaultNameInput, false);
        setConfirmHint('Copies all Markdown notes and pin/mute metadata into a new vault.', 'neutral');
        setElementHidden(confirmSubmitBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        vaultNameInput?.focus?.();
        vaultNameInput?.select?.();
    }

    async function runVaultExportRequest(format, { includeSecrets = false, returnFocusTo = vaultActionsBtn } = {}) {
        if (isBusy) return;
        const { extPath, hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault && !externalOverrideForCurrent) return;
        const liveSettings = getSettings();
        const exportVaultId = hasManagedVault
            ? currentVaultId
            : (String(liveSettings.globalVaultId ?? '').trim() || 'external');
        const formatLabel = format === 'zip'
            ? 'Markdown Vault (.zip)'
            : (format === 'lorebook' ? 'SillyTavern Lorebook (.json)' : 'Single Markdown (.md)');
        setModalBusy(true, `Exporting '${exportVaultId}' as ${formatLabel}...`);
        try {
            const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    action: 'export',
                    vaultId: exportVaultId,
                    format,
                    includeSecrets: Boolean(includeSecrets),
                    ...(externalOverrideForCurrent ? { externalPath: extPath } : {}),
                }),
            });
            if (!resp.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp.status, rawText, {
                    endpoint: '/vaults',
                    pluginConnected: serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            triggerBrowserFileDownload({
                filename: data.filename,
                mimeType: data.mimeType,
                encoding: data.encoding,
                data: data.data,
            });
            const exportedCount = Math.max(0, Number(data?.exportedCount ?? 0) || 0);
            const skippedSecretCount = Math.max(0, Number(data?.skippedSecretCount ?? 0) || 0);
            const secretNote = skippedSecretCount > 0
                ? ` (${skippedSecretCount} secret ${skippedSecretCount === 1 ? 'note' : 'notes'} excluded)`
                : '';
            const doneMsg = `Exported ${exportedCount} ${exportedCount === 1 ? 'note' : 'notes'} to ${data.filename || formatLabel}${secretNote}.`;
            notifyToast('success', doneMsg);
            setModalStatus(doneMsg, 'success');
        } catch (err) {
            const failMsg = `Export failed: ${err.message}`;
            setModalStatus(failMsg, 'error');
            notifyToast('error', failMsg);
        } finally {
            setModalBusy(false);
            restoreActionFocus(returnFocusTo, vaultActionsBtn);
        }
    }

    function handleVaultExportAction(format, { returnFocusTo = vaultActionsBtn } = {}) {
        if (isBusy) return;
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault && !externalOverrideForCurrent) return;
        vaultActionsMenu?.close?.({ restoreFocus: false });

        if (format === 'zip') {
            closeConfirmBar();
            void runVaultExportRequest('zip', { includeSecrets: true, returnFocusTo });
            return;
        }

        const secretCount = externalOverrideForCurrent
            ? -1
            : (Array.isArray(currentNotes) ? currentNotes : [])
                .filter(n => String(n?.visibility ?? '').trim().toLowerCase() === 'secret')
                .length;
        if (!externalOverrideForCurrent && secretCount === 0) {
            closeConfirmBar();
            void runVaultExportRequest(format, { includeSecrets: false, returnFocusTo });
            return;
        }

        closeConfirmBar();
        confirmBarSessionSeq += 1;
        const isLorebook = format === 'lorebook';
        const vaultLabel = currentVaultId && currentVaultId !== 'none' ? currentVaultId : 'external vault';
        const noteWord = secretCount === 1 ? 'note' : 'notes';

        pendingConfirmAction = {
            mode: 'export-privacy',
            format,
            returnFocusTo,
            onSubmit: async () => {
                if (isBusy) return;
                const includeSecrets = Boolean(confirmCheckbox?.checked);
                closeConfirmBar();
                await runVaultExportRequest(format, { includeSecrets, returnFocusTo });
            },
        };
        if (confirmMsgEl) {
            if (externalOverrideForCurrent) {
                confirmMsgEl.textContent = isLorebook
                    ? 'Export external folder as a SillyTavern Lorebook (.json)? Any secret notes will be excluded by default.'
                    : 'Export external folder as a single Markdown file (.md)? Any secret notes will be excluded by default.';
            } else {
                confirmMsgEl.textContent = isLorebook
                    ? `Export '${vaultLabel}' as a SillyTavern Lorebook (.json)? ${secretCount} secret ${noteWord} will be excluded by default.`
                    : `Export '${vaultLabel}' as a single Markdown file (.md)? ${secretCount} secret ${noteWord} will be excluded by default.`;
            }
        }
        setConfirmBarTone('warn');
        if (confirmCheckbox) confirmCheckbox.checked = false;
        if (confirmCheckboxText) {
            if (externalOverrideForCurrent) {
                confirmCheckboxText.textContent = isLorebook
                    ? 'Include secret notes \u2014 standard Lorebooks have no per-character privacy filter'
                    : 'Include secret notes \u2014 exported Markdown files have no per-character privacy filter';
            } else {
                confirmCheckboxText.textContent = isLorebook
                    ? `Include ${secretCount} secret ${noteWord} \u2014 standard Lorebooks have no per-character privacy filter`
                    : `Include ${secretCount} secret ${noteWord} \u2014 exported Markdown files have no per-character privacy filter`;
            }
        }
        if (confirmSubmitBtn) {
            confirmSubmitBtn.textContent = isLorebook ? 'Export Lorebook (.json)' : 'Export Markdown (.md)';
        }
        setElementHidden(confirmControlsEl, false);
        setElementHidden(confirmCheckboxLabel, false);
        setElementHidden(confirmSubmitBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    function openTransferCollisionBar({ sourceVaultId, targetVaultId, relPath, mode, returnFocusTo = transferNoteBtn }) {
        closeConfirmBar();
        confirmBarSessionSeq += 1;
        pendingConfirmAction = {
            mode: 'note-transfer-collision',
            sourceVaultId,
            targetVaultId,
            relPath,
            transferMode: mode,
            returnFocusTo,
            onKeepBoth: async () => {
                closeConfirmBar();
                await executeNoteTransfer({
                    sourceVaultId,
                    targetVaultId,
                    relPath,
                    mode,
                    autoRename: true,
                    overwrite: false,
                    returnFocusTo,
                });
            },
            onOverwrite: async () => {
                closeConfirmBar();
                await executeNoteTransfer({
                    sourceVaultId,
                    targetVaultId,
                    relPath,
                    mode,
                    autoRename: false,
                    overwrite: true,
                    returnFocusTo,
                });
            },
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `'${relPath}' already exists in '${targetVaultId}'. Keep both notes or overwrite the destination?`;
        }
        setConfirmBarTone('warn');
        setElementHidden(confirmKeepBothBtn, false);
        setElementHidden(confirmOverwriteBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    async function executeNoteTransfer({
        sourceVaultId,
        targetVaultId,
        relPath,
        mode = 'copy',
        overwrite = false,
        autoRename = false,
        returnFocusTo = transferNoteBtn,
    }) {
        if (isBusy || !sourceVaultId || !targetVaultId || !relPath) return;
        const verbIng = mode === 'move' ? 'Moving' : 'Copying';
        setModalBusy(true, `${verbIng} '${relPath}' to '${targetVaultId}'...`);
        let openedCollision = false;
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/transfer`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    sourceVaultId,
                    targetVaultId,
                    relPath,
                    mode,
                    overwrite: Boolean(overwrite),
                    autoRename: Boolean(autoRename),
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (resp.status === 409 && !overwrite && !autoRename) {
                if (isModalClosed) return;
                openedCollision = true;
                setModalBusy(false);
                openTransferCollisionBar({ sourceVaultId, targetVaultId, relPath, mode, returnFocusTo });
                setModalStatus(`'${relPath}' already exists in '${targetVaultId}'. Choose Keep Both or Overwrite.`, 'warning');
                return;
            }
            if (!resp.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp.status, rawText, {
                    endpoint: '/notes/transfer',
                    pluginConnected: serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            closeConfirmBar();
            if (mode === 'move' && sourceVaultId === currentVaultId && loadedRelPath === relPath) {
                resetEditorToBlankState();
            }
            await reloadModalAll(currentVaultId);
            void refreshDrawerPinnedSummary();
            const verbDone = mode === 'move' ? 'Moved' : 'Copied';
            const destRel = String(data?.targetRelPath || relPath);
            const suffix = data?.renamed
                ? ' (kept both)'
                : (data?.overwrote ? ' (overwrote existing)' : '');
            const doneMsg = `${verbDone} '${relPath}' to '${targetVaultId}/${destRel}'${suffix}.`;
            notifyToast('success', doneMsg);
            setModalStatus(doneMsg, 'success');
        } catch (err) {
            const failMsg = `Note ${mode === 'move' ? 'move' : 'copy'} failed: ${err.message}`;
            setModalStatus(failMsg, 'error');
            notifyToast('error', failMsg);
        } finally {
            if (!openedCollision) {
                setModalBusy(false);
                restoreActionFocus(returnFocusTo, mode === 'move' ? newNoteBtn : transferNoteBtn);
            }
        }
    }

    function openTransferNoteBar({ returnFocusTo = transferNoteBtn } = {}) {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        const otherVaults = cachedVaultList.filter(v => v && v !== currentVaultId);
        if (!loadedRelPath || !hasManagedVault || externalOverrideForCurrent || otherVaults.length === 0) {
            return;
        }
        const sourceVaultId = currentVaultId;
        const sourceRelPath = loadedRelPath;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        confirmBarSessionSeq += 1;

        if (confirmVaultSelect && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            clearElementChildren(confirmVaultSelect);
            for (const v of otherVaults) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = v;
                opt.textContent = v;
                confirmVaultSelect.appendChild?.(opt);
            }
            confirmVaultSelect.value = otherVaults[0];
        }

        const runWithMode = async (mode) => {
            const targetVaultId = String(confirmVaultSelect?.value ?? '').trim();
            if (!targetVaultId || targetVaultId === sourceVaultId) {
                setConfirmHint('Choose a different destination vault.', 'warn');
                confirmVaultSelect?.focus?.();
                return;
            }
            closeConfirmBar();
            await executeNoteTransfer({
                sourceVaultId,
                targetVaultId,
                relPath: sourceRelPath,
                mode,
                returnFocusTo,
            });
        };

        pendingConfirmAction = {
            mode: 'note-transfer',
            sourceVaultId,
            relPath: sourceRelPath,
            returnFocusTo,
            onCopy: () => runWithMode('copy'),
            onMove: () => runWithMode('move'),
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `Copy or move '${sourceRelPath}' to another vault:`;
        }
        setConfirmBarTone('accent');
        setElementHidden(confirmControlsEl, false);
        setElementHidden(confirmVaultSelectWrap, false);
        setElementHidden(confirmCopyBtn, false);
        setElementHidden(confirmMoveBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmVaultSelect?.focus?.();
    }

    function resetEditorToBlankState() {
        noteLoadSeq += 1;
        stopIndexingPoll();
        if (indexingStatusEl) {
            setStatusElementState(indexingStatusEl, '', 'accent');
            setElementHidden(indexingStatusEl, true);
        }
        isSyncingCanonical = true;
        try {
            if (notePathInput) notePathInput.value = '';
            if (noteContentEl) noteContentEl.value = '';
            baselinePath = '';
            baselineContent = '';
            loadedRelPath = '';
            lastCanonicalRawContent = '';
            seededExtraProperties = {};
            seededId = '';
            activeParsed = inspectMarkdownNoteClient({ content: '' });
            activeYamlValid = true;
            activeYamlError = '';
            activeOutgoingLinks = [];
            activeBacklinks = [];
            propsPanel?.setProperties?.(activeParsed.properties);
            if (bodyEditorEl) bodyEditorEl.value = '';
        } finally {
            isSyncingCanonical = false;
        }
        autocomplete?.close?.();
        syncRawYamlWarningUi();
        refreshIdeTelemetryAndJumper(activeParsed);
        setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
        syncActiveNoteRowHighlight();
        renderMergeTargetOptions();
        syncDirtyBadge();
        syncModalActionStates();
    }

    function guardUnsavedIfNeeded(_actionLabel, onProceed, returnFocusTo = null) {
        if (!isEditorDirty()) {
            return Promise.resolve(onProceed());
        }
        openUnsavedGuard({
            returnFocusTo,
            onProceed,
        });
        return undefined;
    }

    if (modalEnabledCheckbox) {
        modalEnabledCheckbox.checked = Boolean(settings.enabled);
        modalEnabledCheckbox.addEventListener?.('change', () => {
            const next = setMasterEnabled(Boolean(modalEnabledCheckbox.checked));
            setModalStatus(`RavenVault retrieval ${next ? 'enabled' : 'disabled'}.`, 'neutral');
        });
    }

    if (togglePreviewBtn && lastPreviewBox) {
        togglePreviewBtn.addEventListener?.('click', () => {
            const isCurrentlyHidden = Boolean(lastPreviewBox.hidden);
            setElementHidden(lastPreviewBox, !isCurrentlyHidden);
            togglePreviewBtn.setAttribute?.('aria-expanded', isCurrentlyHidden ? 'true' : 'false');
            refreshModalContextBanner();
        });
    }

    function renderVaultSelectOptions(vaults, selected) {
        if (!vaultSelect) return;
        clearElementChildren(vaultSelect);
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
            vaultSelect.value = selected;
            syncModalActionStates();
            return;
        }
        const baseList = Array.isArray(vaults) ? vaults.filter(Boolean) : [];
        if (baseList.length === 0 && (!selected || selected === 'none')) {
            const opt = document.createElement('option');
            if (opt) {
                opt.value = 'none';
                opt.textContent = '(No vaults)';
                opt.selected = true;
                vaultSelect.appendChild?.(opt);
            }
            vaultSelect.value = 'none';
            syncModalActionStates();
            return;
        }
        const list = [...new Set([...baseList, selected].filter(v => v && v !== 'none'))];
        for (const v of list) {
            const opt = document.createElement('option');
            if (opt) {
                opt.value = v;
                opt.textContent = v;
                if (v === selected) opt.selected = true;
                vaultSelect.appendChild?.(opt);
            }
        }
        vaultSelect.value = selected;
        syncModalActionStates();
    }

    async function loadNoteIntoEditor(relPath, { preferredModeOverride = '' } = {}) {
        const reqSeq = ++noteLoadSeq;
        closeConfirmBar();
        autocomplete?.close?.();
        try {
            setModalStatus(`Loading ${relPath}...`, 'neutral');
            const payload = JSON.stringify({
                vaultId: currentVaultId,
                relPath,
                ...getEmbedderPayload(getSettings()),
            });
            let data = null;
            let resp = await fetch(`${PLUGIN_BASE}/notes/inspect`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: payload,
            });
            if (reqSeq !== noteLoadSeq) return false;
            if (resp.ok) {
                data = await resp.json();
                if (reqSeq !== noteLoadSeq) return false;
            }
            if (!resp.ok || !data?.parsed) {
                resp = await fetch(`${PLUGIN_BASE}/notes/read`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: payload,
                });
                if (reqSeq !== noteLoadSeq) return false;
                if (!resp.ok) {
                    throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                }
                data = await resp.json();
                if (reqSeq !== noteLoadSeq) return false;
            }
            if (reqSeq !== noteLoadSeq || isModalClosed) return false;
            const savedPath = data.relPath || relPath;
            const savedContent = data.content ?? '';
            const serverParsed = data.parsed && typeof data.parsed === 'object' ? data.parsed : null;
            const parsed = serverParsed || inspectMarkdownNoteClient({
                relPath: savedPath,
                content: savedContent,
                maxSectionTokens: 320,
            });

            isSyncingCanonical = true;
            try {
                if (notePathInput) notePathInput.value = savedPath;
                if (noteContentEl) noteContentEl.value = savedContent;
                baselinePath = savedPath;
                baselineContent = savedContent;
                loadedRelPath = savedPath;
                lastCanonicalRawContent = savedContent;
                seededExtraProperties = clonePlainObject(parsed.properties?.extraProperties);
                seededId = String(parsed.properties?.id || '');
                activeParsed = parsed;
                // Server yamlValid === true takes precedence over stricter client checks.
                activeYamlValid = serverParsed ? Boolean(serverParsed.yamlValid) : Boolean(parsed.yamlValid);
                activeYamlError = String(parsed.yamlError || '');
                if (Array.isArray(data.vaultTargets)) {
                    vaultTargets = data.vaultTargets;
                }
                activeOutgoingLinks = Array.isArray(data.outgoingLinks) ? data.outgoingLinks : [];
                activeBacklinks = Array.isArray(data.backlinks) ? data.backlinks : [];

                if (activeYamlValid) {
                    propsPanel?.setProperties?.(parsed.properties);
                    if (bodyEditorEl) {
                        bodyEditorEl.value = parsed.body ?? '';
                    }
                }
            } finally {
                isSyncingCanonical = false;
            }

            syncRawYamlWarningUi();
            refreshIdeTelemetryAndJumper(activeParsed);
            const preferredMode = preferredModeOverride || getSettings().modalEditorMode || 'read';
            setWorkbenchMode(activeYamlValid ? preferredMode : 'raw', { persist: false });
            syncActiveNoteRowHighlight();
            renderMergeTargetOptions();
            syncDirtyBadge();
            syncModalActionStates();
            setModalStatus(`Loaded ${savedPath}.`, activeYamlValid ? 'neutral' : 'warning');
            return true;
        } catch (err) {
            if (reqSeq !== noteLoadSeq) return false;
            setModalStatus(`Read failed: ${err.message}`, 'error');
            notifyToast('error', `Read failed: ${err.message}`);
            return false;
        }
    }

    async function refreshActiveNoteInspectMeta(relPath) {
        if (!relPath || !currentVaultId || currentVaultId === 'none') return;
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/inspect`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: currentVaultId,
                    relPath,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (!resp.ok) return;
            const data = await resp.json();
            if (Array.isArray(data.vaultTargets)) {
                vaultTargets = data.vaultTargets;
            }
            if (loadedRelPath === (data.relPath || relPath) && !isEditorDirty()) {
                activeOutgoingLinks = Array.isArray(data.outgoingLinks) ? data.outgoingLinks : [];
                activeBacklinks = Array.isArray(data.backlinks) ? data.backlinks : [];
                if (data.parsed && typeof data.parsed === 'object') {
                    activeParsed = data.parsed;
                    seededExtraProperties = clonePlainObject(data.parsed.properties?.extraProperties);
                    seededId = String(data.parsed.properties?.id || '');
                }
                if (currentEditorMode === 'read') {
                    refreshReaderView();
                }
            }
        } catch {
            // Non-fatal background metadata refresh.
        }
    }

    function startNewNoteDraft() {
        noteLoadSeq += 1;
        closeConfirmBar();
        autocomplete?.close?.();
        const templateParsed = inspectMarkdownNoteClient({ content: NEW_NOTE_TEMPLATE });
        isSyncingCanonical = true;
        try {
            if (notePathInput) {
                notePathInput.value = '';
            }
            if (noteContentEl) {
                noteContentEl.value = NEW_NOTE_TEMPLATE;
            }
            baselinePath = '';
            baselineContent = NEW_NOTE_TEMPLATE;
            loadedRelPath = '';
            lastCanonicalRawContent = NEW_NOTE_TEMPLATE;
            seededExtraProperties = {};
            seededId = '';
            activeParsed = templateParsed;
            activeYamlValid = true;
            activeYamlError = '';
            activeOutgoingLinks = [];
            activeBacklinks = [];
            propsPanel?.setProperties?.(templateParsed.properties);
            if (bodyEditorEl) {
                bodyEditorEl.value = templateParsed.body ?? '';
            }
        } finally {
            isSyncingCanonical = false;
        }
        syncRawYamlWarningUi();
        refreshIdeTelemetryAndJumper(activeParsed);
        setWorkbenchMode('edit', { persist: false });
        syncActiveNoteRowHighlight();
        renderMergeTargetOptions();
        syncDirtyBadge();
        syncModalActionStates();
        notePathInput?.focus?.();
        setModalStatus('Enter a .md path (e.g. lore/new-note.md) and press Ctrl+S or click Save Note.', 'neutral');
    }

    async function saveActiveModalNote() {
        const relPath = String(notePathInput?.value ?? '').trim();
        const content = String(noteContentEl?.value ?? '');
        if (!relPath) {
            setModalStatus('Enter a note path (e.g. lore/entry.md) before saving.', 'warning');
            notePathInput?.focus?.();
            return false;
        }
        const targetVaultId = currentVaultId && currentVaultId !== 'none'
            ? currentVaultId
            : getTargetWriteVaultId();
        isSaving = true;
        syncDirtyBadge();
        setModalBusy(true, `Saving & indexing '${relPath}'...`);
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: targetVaultId,
                    relPath,
                    content,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
            }
            const data = await resp.json();
            const savedRel = data.written?.[0] || relPath;
            if (notePathInput) notePathInput.value = savedRel;
            baselinePath = savedRel;
            baselineContent = content;
            loadedRelPath = savedRel;
            isSaving = false;
            syncDirtyBadge();
            if (pendingConfirmAction?.mode === 'unsaved-guard') {
                closeConfirmBar();
            }
            notifyToast('success', `Saved '${savedRel}' in '${targetVaultId}'.`);
            await reloadModalAll(targetVaultId);
            setModalStatus(`Saved '${savedRel}'.`, 'success');
            return true;
        } catch (err) {
            setModalStatus(`Save failed: ${err.message}`, 'error');
            notifyToast('error', `Save failed: ${err.message}`);
            return false;
        } finally {
            isSaving = false;
            setModalBusy(false);
            syncDirtyBadge();
        }
    }

    function renderNotesList() {
        if (!notesListEl) return;
        clearElementChildren(notesListEl);
        const rawQuery = String(filterInput?.value ?? '').trim();
        const hasSearchQuery = rawQuery.length > 0;
        const hasNonDefaultFilters = hasSearchQuery || activeTypeFilter !== 'all' || activeStateFilter !== 'all';

        setElementHidden(filterClearBtn, !hasSearchQuery);
        setElementHidden(resetFiltersBtn, !hasNonDefaultFilters || currentNotes.length === 0);

        const activeBodyMap = hasSearchQuery && bodySearchQuery.toLowerCase() === rawQuery.toLowerCase()
            ? bodySearchMatches
            : null;
        const filteredEntries = filterAndSortVaultNotes(currentNotes, {
            query: rawQuery,
            typeFilter: activeTypeFilter,
            stateFilter: activeStateFilter,
            sortOrder: activeSortOrder,
            bodyMatches: activeBodyMap,
        });

        if (notesCountEl) {
            const total = currentNotes.length;
            const matchCount = filteredEntries.length;
            if (total === 0) {
                notesCountEl.textContent = '0 notes';
            } else if (hasNonDefaultFilters) {
                notesCountEl.textContent = `${matchCount} of ${total} ${total === 1 ? 'note' : 'notes'}`;
            } else {
                notesCountEl.textContent = `${total} ${total === 1 ? 'note' : 'notes'}`;
            }
        }

        if (currentNotes.length === 0) {
            const displayVault = currentVaultId && currentVaultId !== 'none'
                ? currentVaultId
                : getTargetWriteVaultId();
            const emptyCard = createEmptyStateCard(document, {
                id: 'ravenvault_modal_empty_state',
                title: 'This vault has no notes yet',
                description: `Create a Markdown note or import .md/.txt/.pdf/.docx files, a Markdown or Obsidian folder, or a SillyTavern Lorebook into '${displayVault}'.`,
                actions: [
                    {
                        id: 'ravenvault_modal_empty_new_note_btn',
                        label: 'Create First Note',
                        icon: 'fa-file-circle-plus',
                        variant: 'primary',
                        size: 'sm',
                        className: 'ravenvault-primary-btn',
                        onClick: () => {
                            const btn = emptyCard.actionMap.get('ravenvault_modal_empty_new_note_btn');
                            if (isEditorDirty()) {
                                openUnsavedGuard({
                                    returnFocusTo: btn,
                                    onProceed: () => startNewNoteDraft(),
                                });
                                return;
                            }
                            startNewNoteDraft();
                        },
                    },
                    {
                        id: 'ravenvault_modal_empty_import_md_btn',
                        label: 'Import Notes / .txt',
                        icon: 'fa-file-import',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportMdInput?.click?.(),
                    },
                    {
                        id: 'ravenvault_modal_empty_import_folder_btn',
                        label: 'Import Markdown Folder',
                        icon: 'fa-folder-open',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportFolderInput?.click?.(),
                    },
                    {
                        id: 'ravenvault_modal_empty_import_lorebook_btn',
                        label: 'Import Lorebook .json',
                        icon: 'fa-book',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportLorebookInput?.click?.(),
                    },
                ],
            });
            if (emptyCard.root) {
                notesListEl.appendChild?.(emptyCard.root);
            }
            return;
        }

        if (filteredEntries.length === 0) {
            const mismatchBox = makeNode('div', { className: 'ravenvault-filter-empty' });
            const emptyMsg = createStatusLine(document, {
                text: 'No notes match the current search or filters.',
                className: 'ravenvault-modal-status',
            });
            const clearBtn = createButton(document, {
                id: 'ravenvault_modal_clear_filter_btn',
                label: 'Clear filters',
                variant: 'secondary',
                size: 'xs',
                className: 'ravenvault-mini-btn',
                onClick: () => {
                    resetAllBrowserFilters({ focusSearch: true });
                },
            });
            if (emptyMsg) mismatchBox.appendChild?.(emptyMsg);
            if (clearBtn) mismatchBox.appendChild?.(clearBtn);
            notesListEl.appendChild?.(mismatchBox);
            return;
        }

        const visibleEntries = !showAllNotes && filteredEntries.length > NOTE_LIST_RENDER_CAP
            ? filteredEntries.slice(0, NOTE_LIST_RENDER_CAP)
            : filteredEntries;
        const rowSink = typeof document.createDocumentFragment === 'function'
            ? document.createDocumentFragment()
            : notesListEl;

        for (const entry of visibleEntries) {
            const { note, bodySnippet, titleMatches, pathMatches } = entry;
            const relPath = String(note.rel_path ?? '');
            const isActive = Boolean(loadedRelPath && relPath === loadedRelPath);
            const rowRes = createNoteRow(document, {
                note,
                isActive,
                bodySnippet,
                titleMatches,
                pathMatches,
                onToggle: async (_ev, { relPath: targetRel, toggleEl, pinEl, root: rowRoot }) => {
                    const nextDisabled = !toggleEl.checked;
                    if (toggleEl && 'disabled' in toggleEl) toggleEl.disabled = true;
                    toggleEl?.setAttribute?.('aria-busy', 'true');
                    setModalStatus(`${nextDisabled ? 'Disabling' : 'Enabling'} '${targetRel}'...`, 'neutral');
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/notes/toggle`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                vaultId: currentVaultId,
                                relPath: targetRel,
                                disabled: nextDisabled,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                        }
                        const data = await resp.json();
                        note.disabled = Boolean(data.disabled);
                        notesRevision += 1;
                        rowRoot?.classList?.toggle?.('is-disabled', note.disabled);
                        toggleEl.checked = !note.disabled;
                        syncNoteRowPinControl(pinEl, note, { busy: pinInFlightRelPaths.has(targetRel) });
                        updateModalPinnedSummaryFromResponse(data);
                        syncBrowserFilterOptions();
                        if (activeStateFilter !== 'all' || activeSortOrder === 'pinned_first') {
                            renderNotesList();
                        }
                        renderMergeTargetOptions({ force: true });
                        syncModalCompileActiveNoteUi();
                        setModalStatus(`${targetRel}: ${note.disabled ? 'disabled' : 'enabled'} for RAG.`, 'neutral');
                        void refreshDrawerPinnedSummary();
                    } catch (err) {
                        toggleEl.checked = !nextDisabled;
                        setModalStatus(`Toggle failed: ${err.message}`, 'error');
                        notifyToast('error', `Toggle failed: ${err.message}`);
                    } finally {
                        if (toggleEl && 'disabled' in toggleEl) toggleEl.disabled = false;
                        toggleEl?.setAttribute?.('aria-busy', 'false');
                    }
                },
                onPin: async (_ev, { relPath: targetRel, pinEl }) => {
                    if (!targetRel || pinInFlightRelPaths.has(targetRel)) return;
                    if (note.disabled || note.ragEnabled === false) return;
                    const nextPinned = !Boolean(note.pinned);
                    pinInFlightRelPaths.add(targetRel);
                    syncNoteRowPinControl(pinEl, note, { busy: true });
                    const pinIcon = pinEl?.querySelector?.('i');
                    pinEl?.setAttribute?.('aria-busy', 'true');
                    pinIcon?.classList?.remove?.('fa-thumbtack');
                    pinIcon?.classList?.add?.('fa-spinner', 'fa-spin');
                    setModalStatus(`${nextPinned ? 'Pinning' : 'Unpinning'} '${targetRel}'...`, 'neutral');
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/notes/pin`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                vaultId: currentVaultId,
                                relPath: targetRel,
                                pinned: nextPinned,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                        }
                        const data = await resp.json();
                        note.pinned = Boolean(data?.pinned ?? nextPinned);
                        if (typeof data?.yamlConstant === 'boolean') {
                            note.yamlConstant = data.yamlConstant;
                        }
                        const notice = updateModalPinnedSummaryFromResponse(data);
                        const maxContext = getLiveMaxContext(getStContext());
                        const estTokens = Number(data?.pinnedTokenEstimate ?? modalPinnedSummary.pinnedTokenEstimate ?? 0) || 0;
                        if (note.pinned && maxContext > 0 && (estTokens / maxContext) >= 0.80 && notice?.text) {
                            notifyToast('warning', notice.text);
                        }
                        syncBrowserFilterOptions();
                        if (activeStateFilter === 'pinned' || activeSortOrder === 'pinned_first') {
                            renderNotesList();
                        }
                        setModalStatus(
                            `${targetRel}: ${note.pinned ? 'pinned as Always Active' : 'unpinned from Always Active'}.`,
                            'neutral',
                        );
                        void refreshDrawerPinnedSummary();
                    } catch (err) {
                        setModalStatus(`Pin toggle failed: ${err.message}`, 'error');
                        notifyToast('error', `Pin toggle failed: ${err.message}`);
                    } finally {
                        pinInFlightRelPaths.delete(targetRel);
                        pinEl?.setAttribute?.('aria-busy', 'false');
                        pinIcon?.classList?.remove?.('fa-spinner', 'fa-spin');
                        pinIcon?.classList?.add?.('fa-thumbtack');
                        syncNoteRowPinControl(pinEl, note, { busy: false });
                    }
                },
                onSelect: async (_ev, { relPath: targetRel, selectEl }) => {
                    if (isEditorDirty()) {
                        openUnsavedGuard({
                            returnFocusTo: selectEl,
                            onProceed: () => loadNoteIntoEditor(targetRel),
                        });
                        return;
                    }
                    await loadNoteIntoEditor(targetRel);
                },
            });
            if (rowRes.root) {
                rowSink.appendChild?.(rowRes.root);
            }
        }

        if (visibleEntries.length < filteredEntries.length) {
            const showAllBtn = createButton(document, {
                id: 'ravenvault_modal_show_all_notes_btn',
                label: `Showing ${visibleEntries.length} of ${filteredEntries.length} notes \u2014 Show all ${filteredEntries.length}`,
                icon: 'fa-angles-down',
                variant: 'secondary',
                size: 'xs',
                className: 'ravenvault-notes-more-btn',
                onClick: () => {
                    const prevCount = visibleEntries.length;
                    showAllNotes = true;
                    renderNotesList();
                    const revealedBtn = notesListEl?.querySelectorAll?.('.ravenvault-note-select')?.[prevCount];
                    (revealedBtn || filterInput)?.focus?.();
                },
            });
            if (showAllBtn) {
                rowSink.appendChild?.(showAllBtn);
            }
        }

        if (rowSink !== notesListEl) {
            notesListEl.appendChild?.(rowSink);
        }
    }

    async function loadModalNotes() {
        if (cachedVaultList.length === 0 || !currentVaultId || currentVaultId === 'none') {
            currentNotes = [];
            notesRevision += 1;
            showAllNotes = false;
            cancelPendingBodySearch();
            bodySearchQuery = '';
            bodySearchMatches = new Map();
            modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(modalPinnedNoticeEl, modalPinnedSummary, getStContext());
            syncIndexingProgressUi(null);
            syncIngestDisclosureDefault();
            syncBrowserFilterOptions();
            renderNotesList();
            renderMergeTargetOptions({ force: true });
            syncModalActionStates();
            setModalStatus(
                cachedVaultList.length === 0
                    ? 'No vaults exist yet. Create a vault or import notes to begin.'
                    : 'No vault selected.',
                'neutral',
            );
            return;
        }
        const targetVaultId = currentVaultId;
        const showLoadActivity = !isBusy;
        if (showLoadActivity) {
            setModalActivity?.(`Loading notes for '${targetVaultId}'...`);
        }
        try {
            setModalStatus(`Loading notes for '${targetVaultId}'...`, 'neutral');
            const resp = await fetch(`${PLUGIN_BASE}/notes/list`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: targetVaultId,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (isModalClosed || targetVaultId !== currentVaultId) return;
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
            }
            const data = await resp.json();
            if (isModalClosed || targetVaultId !== currentVaultId) return;
            currentNotes = Array.isArray(data.notes) ? data.notes : [];
            notesRevision += 1;
            updateModalPinnedSummaryFromResponse(data);
            syncIndexingProgressUi(data?.stats ?? null);
            syncIngestDisclosureDefault();
            syncBrowserFilterOptions();
            renderNotesList();
            if (String(filterInput?.value ?? '').trim().length >= 2) {
                scheduleBodySearch(filterInput.value);
            }
            renderMergeTargetOptions({ force: true });
            syncModalActionStates();
            syncMemoryOpenInLoreButton();
            setModalStatus(`Loaded ${currentNotes.length} note(s) from '${targetVaultId}'.`, 'neutral');
        } catch (err) {
            if (isModalClosed || targetVaultId !== currentVaultId) return;
            currentNotes = [];
            notesRevision += 1;
            modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(modalPinnedNoticeEl, modalPinnedSummary, getStContext());
            syncIndexingProgressUi(null);
            syncIngestDisclosureDefault();
            syncBrowserFilterOptions();
            renderNotesList();
            renderMergeTargetOptions({ force: true });
            syncModalActionStates();
            syncMemoryOpenInLoreButton();
            setModalStatus(`Failed to load notes: ${err.message}`, 'error');
        } finally {
            if (showLoadActivity && !isBusy) {
                setModalActivity?.('');
            }
        }
    }

    async function switchModalVault(nextVaultId) {
        noteLoadSeq += 1;
        stopIndexingPoll();
        if (indexingStatusEl) {
            setStatusElementState(indexingStatusEl, '', 'accent');
            setElementHidden(indexingStatusEl, true);
        }
        closeConfirmBar();
        vaultActionsMenu?.close?.({ restoreFocus: false });
        currentVaultId = String(nextVaultId || 'none');
        currentNotes = [];
        notesRevision += 1;
        clearElementChildren(notesListEl);
        userToggledIngestDetails = false;
        showAllNotes = false;
        activeTypeFilter = 'all';
        activeStateFilter = 'all';
        cancelPendingBodySearch();
        bodySearchQuery = '';
        bodySearchMatches = new Map();
        if (typeFilterSelect) typeFilterSelect.value = 'all';
        if (stateFilterSelect) stateFilterSelect.value = 'all';
        modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
        if (vaultSelect) vaultSelect.value = currentVaultId;
        isSyncingCanonical = true;
        try {
            if (notePathInput) notePathInput.value = '';
            if (noteContentEl) noteContentEl.value = '';
            baselinePath = '';
            baselineContent = '';
            loadedRelPath = '';
            lastCanonicalRawContent = '';
            seededExtraProperties = {};
            seededId = '';
            activeParsed = inspectMarkdownNoteClient({ content: '' });
            activeYamlValid = true;
            activeYamlError = '';
            activeOutgoingLinks = [];
            activeBacklinks = [];
            vaultTargets = [];
            propsPanel?.setProperties?.(activeParsed.properties);
            if (bodyEditorEl) bodyEditorEl.value = '';
        } finally {
            isSyncingCanonical = false;
        }
        autocomplete?.close?.();
        syncRawYamlWarningUi();
        refreshIdeTelemetryAndJumper(activeParsed);
        setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
        syncDirtyBadge();
        syncModalActionStates();
        refreshModalContextBanner();
        await loadModalNotes();
    }

    async function reloadModalAll(preferredVault = currentVaultId) {
        await refreshVaultDropdown({ skipPinnedSummary: true });
        if (isModalClosed) return;
        if (cachedVaultList.length === 0) {
            currentVaultId = 'none';
        } else if (preferredVault && cachedVaultList.includes(preferredVault)) {
            currentVaultId = preferredVault;
        } else {
            currentVaultId = cachedVaultList[0];
        }
        renderVaultSelectOptions(cachedVaultList, currentVaultId);
        refreshModalContextBanner();
        syncModalActionStates();
        await loadModalNotes();
        if (isModalClosed) return;
        vaultTargets = buildVaultTargetsFallback();
        if (loadedRelPath && !isEditorDirty() && currentNotes.some(n => n?.rel_path === loadedRelPath)) {
            await refreshActiveNoteInspectMeta(loadedRelPath);
        } else if (currentEditorMode === 'read') {
            refreshReaderView();
        }
    }

    activeModalRefreshBanner = ctx => refreshModalContextBanner(ctx);
    activeModalCompilerRefs = {
        containerEl: modalCompiler.root,
        sourceEl: modalCompilerSourceSelect,
        customBoxEl: modalCompilerCustomBox,
        urlEl: modalCompilerUrlInput,
        testBtnEl: modalTestCompilerBtn,
        statusEl: modalCompilerStatusEl,
        compileLabelEl: modalCompileDocLabel,
        compileInputEl: modalCompileDocInput,
        cancelBtnEl: modalCancelCompileBtn,
        syncActiveNoteBtn: syncModalCompileActiveNoteUi,
    };

    modalIngest?.summaryEl?.addEventListener?.('click', () => {
        userToggledIngestDetails = true;
    });

    const isTextareaInListOrMultiline = (ta) => {
        if (!ta || typeof ta.value !== 'string') return false;
        const start = Number(ta.selectionStart ?? 0) || 0;
        const end = Number(ta.selectionEnd ?? start) || 0;
        if (end > start && ta.value.slice(start, end).includes('\n')) {
            return true;
        }
        const lineStart = ta.value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const lineEndRaw = ta.value.indexOf('\n', start);
        const lineEnd = lineEndRaw === -1 ? ta.value.length : lineEndRaw;
        const currentLine = ta.value.slice(lineStart, lineEnd);
        return /^\s*(?:[-*+]|\d+\.)\s/.test(currentLine);
    };

    const indentTextareaLines = (ta, outdent = false) => {
        if (!ta || typeof ta.value !== 'string') return;
        const val = ta.value;
        const start = Number(ta.selectionStart ?? 0) || 0;
        const end = Number(ta.selectionEnd ?? start) || 0;
        const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const lineEndRaw = val.indexOf('\n', end);
        const lineEnd = lineEndRaw === -1 ? val.length : lineEndRaw;
        const block = val.slice(lineStart, lineEnd);
        const lines = block.split('\n');
        let firstLineDelta = 0;
        let totalDelta = 0;
        const updated = lines.map((line, idx) => {
            if (!outdent) {
                if (idx === 0) firstLineDelta = 2;
                totalDelta += 2;
                return `  ${line}`;
            }
            const m = line.match(/^( {1,2}|\t)/);
            if (!m) return line;
            const removed = m[1].length;
            if (idx === 0) firstLineDelta = -removed;
            totalDelta -= removed;
            return line.slice(removed);
        });
        ta.value = `${val.slice(0, lineStart)}${updated.join('\n')}${val.slice(lineEnd)}`;
        const nextStart = Math.max(lineStart, start + firstLineDelta);
        const nextEnd = Math.max(nextStart, end + totalDelta);
        ta.setSelectionRange?.(nextStart, nextEnd);
        if (ta === bodyEditorEl) {
            syncCanonicalFromEdit();
        } else if (ta === noteContentEl) {
            syncFromCanonicalInput({ forceRawOnInvalid: false });
        }
    };

    const wrapTextareaSelection = (ta, prefix, suffix, placeholder = '') => {
        if (!ta || typeof ta.value !== 'string') return;
        const val = ta.value;
        const start = Number(ta.selectionStart ?? 0) || 0;
        const end = Number(ta.selectionEnd ?? start) || 0;
        const selected = val.slice(start, end);
        const inner = selected || placeholder;
        const replacement = `${prefix}${inner}${suffix}`;
        ta.value = `${val.slice(0, start)}${replacement}${val.slice(end)}`;
        if (selected) {
            ta.setSelectionRange?.(start + prefix.length, start + prefix.length + selected.length);
        } else {
            ta.setSelectionRange?.(start + prefix.length, start + prefix.length + inner.length);
        }
        ta.focus?.();
        if (ta === bodyEditorEl) {
            syncCanonicalFromEdit();
        } else if (ta === noteContentEl) {
            syncFromCanonicalInput({ forceRawOnInvalid: false });
        }
    };

    const prependLinePrefixInBody = (prefix) => {
        if (!bodyEditorEl) return;
        const val = String(bodyEditorEl.value ?? '');
        const start = Number(bodyEditorEl.selectionStart ?? val.length) || 0;
        const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        bodyEditorEl.value = `${val.slice(0, lineStart)}${prefix}${val.slice(lineStart)}`;
        const nextPos = start + prefix.length;
        bodyEditorEl.setSelectionRange?.(nextPos, nextPos);
        bodyEditorEl.focus?.();
        syncCanonicalFromEdit();
    };

    const findAutocompleteItems = (query, { preferType = '' } = {}) => {
        const q = String(query ?? '').trim().toLowerCase();
        const targets = getEffectiveVaultTargets();
        const matches = [];
        for (const t of targets) {
            const title = String(t.title || t.relPath || '');
            const rel = String(t.relPath || '');
            const aliases = Array.isArray(t.aliases) ? t.aliases : [];
            const titleLower = title.toLowerCase();
            const relLower = rel.toLowerCase();
            const aliasMatch = aliases.some(a => String(a).toLowerCase().includes(q));
            if (q && !titleLower.includes(q) && !relLower.includes(q) && !aliasMatch) {
                continue;
            }
            let score = 0;
            if (q && titleLower.startsWith(q)) score += 3;
            else if (q && titleLower.includes(q)) score += 2;
            if (preferType && String(t.entityType || '').toLowerCase() === preferType) score += 2;
            matches.push({ item: t, score });
        }
        matches.sort((a, b) => b.score - a.score || naturalCompare(a.item.title || a.item.relPath, b.item.title || b.item.relPath));
        return matches.slice(0, 12).map(m => m.item);
    };

    const maybeTriggerBodyWikilinkAutocomplete = () => {
        if (!bodyEditorEl || currentEditorMode !== 'edit') return;
        const val = String(bodyEditorEl.value ?? '');
        const cursor = Number(bodyEditorEl.selectionStart ?? val.length) || 0;
        const before = val.slice(0, cursor);
        const lineStart = before.lastIndexOf('\n') + 1;
        const lineBefore = before.slice(lineStart);
        const openMatch = lineBefore.match(/\[\[([^\]|\n]*)$/);
        if (!openMatch) {
            if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl) {
                autocomplete.close();
            }
            return;
        }
        const query = openMatch[1];
        const matchStart = cursor - openMatch[0].length;
        const items = findAutocompleteItems(query);
        if (items.length === 0) {
            autocomplete?.close?.();
            return;
        }
        autocomplete?.open?.({
            anchorInput: bodyEditorEl,
            items,
            context: { kind: 'wikilink', startIdx: matchStart, endIdx: cursor },
        });
    };

    const applyAutocompleteItem = (item, context, anchorInput) => {
        if (!item) return;
        const label = String(item.title || item.relPath || '').trim();
        if (!label) return;
        if (context?.kind === 'wikilink' && bodyEditorEl) {
            const val = String(bodyEditorEl.value ?? '');
            const startIdx = Number(context.startIdx ?? 0);
            const endIdx = Number(context.endIdx ?? startIdx);
            const hasClosing = val.slice(endIdx, endIdx + 2) === ']]';
            const inserted = `[[${label}]]`;
            const nextVal = `${val.slice(0, startIdx)}${inserted}${val.slice(hasClosing ? endIdx + 2 : endIdx)}`;
            bodyEditorEl.value = nextVal;
            const caretPos = startIdx + inserted.length;
            bodyEditorEl.setSelectionRange?.(caretPos, caretPos);
            autocomplete?.close?.({ restoreFocus: true });
            syncCanonicalFromEdit();
            return;
        }
        if (context?.kind === 'knownBy' && propsPanel?.knownByEditor) {
            propsPanel.knownByEditor.addValue(label);
            if (anchorInput) anchorInput.value = '';
            autocomplete?.close?.({ restoreFocus: true });
            syncCanonicalFromEdit();
            return;
        }
        if (context?.kind === 'relation' && propsPanel?.addRelationFromInputs) {
            propsPanel.addRelationFromInputs(label);
            autocomplete?.close?.({ restoreFocus: true });
            syncCanonicalFromEdit();
        }
    };

    autocomplete?.setOnSelect?.(applyAutocompleteItem);

    modeBarRes?.setOnChange?.((nextMode) => {
        setWorkbenchMode(nextMode, { persist: true });
    });

    readerView?.setHandlers?.({
        onNavigateLink: (targetRelPath, _targetRaw, triggerEl) => {
            if (!targetRelPath) return;
            if (isEditorDirty()) {
                openUnsavedGuard({
                    returnFocusTo: triggerEl,
                    onProceed: () => loadNoteIntoEditor(targetRelPath),
                });
                return;
            }
            void loadNoteIntoEditor(targetRelPath);
        },
        onCreateMissingNote: (targetRaw, triggerEl) => {
            if (isEditorDirty()) {
                openUnsavedGuard({
                    returnFocusTo: triggerEl,
                    onProceed: () => createMissingNoteStub(targetRaw),
                });
                return;
            }
            createMissingNoteStub(targetRaw);
        },
    });

    propsPanel?.setHandlers?.({
        onChange: () => {
            syncCanonicalFromEdit();
        },
        onAutocompleteQuery: (kind, query, inputEl) => {
            const trimmed = String(query ?? '').trim();
            if (!trimmed && kind !== 'knownBy' && kind !== 'relation') {
                autocomplete?.close?.();
                return;
            }
            const items = findAutocompleteItems(trimmed, {
                preferType: kind === 'knownBy' ? 'character' : '',
            });
            if (items.length === 0) {
                autocomplete?.close?.();
                return;
            }
            autocomplete?.open?.({
                anchorInput: inputEl,
                items,
                context: { kind },
            });
        },
        onAutocompleteKeydown: (_kind, ev, inputEl) => {
            if (!autocomplete?.isOpen?.() || autocomplete?.getAnchorInput?.() !== inputEl) {
                return false;
            }
            if (ev?.key === 'ArrowDown') {
                ev.preventDefault?.();
                autocomplete.moveSelection(1);
                return true;
            }
            if (ev?.key === 'ArrowUp') {
                ev.preventDefault?.();
                autocomplete.moveSelection(-1);
                return true;
            }
            if (ev?.key === 'Enter' || ev?.key === 'Tab') {
                const activeItem = autocomplete.getActiveItem();
                if (activeItem) {
                    ev.preventDefault?.();
                    ev.stopPropagation?.();
                    const ctxKind = inputEl === propsPanel?.relTargetInput ? 'relation' : 'knownBy';
                    applyAutocompleteItem(activeItem, { kind: ctxKind }, inputEl);
                    return true;
                }
            }
            return false;
        },
        onAutocompleteBlur: (_kind, _ev, inputEl) => {
            if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === inputEl) {
                setTimeout(() => {
                    if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === inputEl) {
                        autocomplete.close();
                    }
                }, 120);
            }
        },
    });

    ideHeadingBtn?.addEventListener?.('click', () => prependLinePrefixInBody('## '));
    ideBoldBtn?.addEventListener?.('click', () => wrapTextareaSelection(bodyEditorEl, '**', '**', 'bold text'));
    ideWikilinkBtn?.addEventListener?.('click', () => {
        wrapTextareaSelection(bodyEditorEl, '[[', ']]', '');
        maybeTriggerBodyWikilinkAutocomplete();
    });
    ideListBtn?.addEventListener?.('click', () => prependLinePrefixInBody('- '));
    ideSectionJumper?.addEventListener?.('change', () => {
        if (!bodyEditorEl) return;
        const lineIdx = Number(ideSectionJumper.value);
        if (!Number.isInteger(lineIdx) || lineIdx < 0) return;
        const lines = String(bodyEditorEl.value ?? '').split('\n');
        let offset = 0;
        for (let i = 0; i < Math.min(lineIdx, lines.length); i += 1) {
            offset += lines[i].length + 1;
        }
        bodyEditorEl.focus?.();
        bodyEditorEl.setSelectionRange?.(offset, offset);
        ideSectionJumper.value = '';
    });

    bodyEditorEl?.addEventListener?.('input', () => {
        tabIndentBypassed = false;
        syncCanonicalFromEdit();
        maybeTriggerBodyWikilinkAutocomplete();
    });
    bodyEditorEl?.addEventListener?.('blur', () => {
        tabIndentBypassed = false;
        if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl) {
            setTimeout(() => {
                if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl) {
                    autocomplete.close();
                }
            }, 120);
        }
    });
    bodyEditorEl?.addEventListener?.('focus', () => { tabIndentBypassed = false; });
    bodyEditorEl?.addEventListener?.('mousedown', () => { tabIndentBypassed = false; });
    noteContentEl?.addEventListener?.('blur', () => { tabIndentBypassed = false; });
    noteContentEl?.addEventListener?.('focus', () => { tabIndentBypassed = false; });
    noteContentEl?.addEventListener?.('mousedown', () => { tabIndentBypassed = false; });

    // Capture-phase 4-tier Escape precedence, WCAG 2.1.2 Tab indentation, and Ctrl/Cmd shortcuts
    modalEl?.addEventListener?.('keydown', async (ev) => {
        const key = String(ev?.key ?? '');
        const lowerKey = key.toLowerCase();
        const modKey = Boolean((ev?.ctrlKey || ev?.metaKey) && !ev?.altKey);

        if (key === 'Escape') {
            if (autocomplete?.isOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                autocomplete.close({ restoreFocus: true });
                return;
            }
            if (modalEpisodic?.memoryAutocomplete?.isOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                modalEpisodic.memoryAutocomplete.close({ restoreFocus: true });
                return;
            }
            if (vaultActionsMenu?.isOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                vaultActionsMenu.close({ restoreFocus: true });
                return;
            }
            if (confirmBar && !confirmBar.hidden) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                closeConfirmBar({ restoreFocus: true });
                return;
            }
            if (modalEpisodic?.isBackfillConfirmOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                modalEpisodic.closeBackfillConfirm({ restoreFocus: true });
                return;
            }
            if (ev.target === filterInput && String(filterInput?.value ?? '').length > 0) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                cancelPendingBodySearch();
                bodySearchQuery = '';
                bodySearchMatches = new Map();
                showAllNotes = false;
                filterInput.value = '';
                renderNotesList();
                return;
            }
            if (ev.target === modalEpisodic?.filterInputEl && String(modalEpisodic?.filterInputEl?.value ?? '').length > 0) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                modalEpisodic.setFilterState?.({ query: '', showAll: false });
                return;
            }
            if (
                (ev.target === bodyEditorEl || ev.target === noteContentEl)
                && !tabIndentBypassed
                && isTextareaInListOrMultiline(ev.target)
            ) {
                tabIndentBypassed = true;
                ev.preventDefault?.();
                ev.stopPropagation?.();
                setModalStatus('Tab indentation bypassed — press Tab to move focus, or Escape again to close.', 'neutral');
                return;
            }
            return;
        }

        if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl && ev.target === bodyEditorEl) {
            if (key === 'ArrowDown') {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                autocomplete.moveSelection(1);
                return;
            }
            if (key === 'ArrowUp') {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                autocomplete.moveSelection(-1);
                return;
            }
            if (key === 'Enter' || key === 'Tab') {
                const activeItem = autocomplete.getActiveItem();
                if (activeItem) {
                    ev.preventDefault?.();
                    ev.stopPropagation?.();
                    applyAutocompleteItem(activeItem, autocomplete.getContext?.(), bodyEditorEl);
                    return;
                }
            }
        }

        if (key === 'Tab' && (ev.target === bodyEditorEl || ev.target === noteContentEl)) {
            if (!tabIndentBypassed && isTextareaInListOrMultiline(ev.target)) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                indentTextareaLines(ev.target, Boolean(ev.shiftKey));
                return;
            }
            return;
        }

        if ((ev.target === bodyEditorEl || ev.target === noteContentEl) && (key.length === 1 || key === 'Backspace' || key === 'Delete' || key === 'Enter')) {
            tabIndentBypassed = false;
        }

        if (modKey && lowerKey === 's') {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            if (currentWorkspace === 'memory') {
                if (!isMemoryWriteBusy && !isConsolidationRunning && !isEpisodicBackfillRunning) {
                    await saveActiveMemory();
                }
            } else if (!isBusy) {
                await saveActiveModalNote();
            }
            return;
        }

        if (modKey && lowerKey === 'e') {
            if (currentWorkspace !== 'lore') return;
            ev.preventDefault?.();
            ev.stopPropagation?.();
            if (activeYamlValid) {
                const nextMode = currentEditorMode === 'read' ? 'edit' : 'read';
                setWorkbenchMode(nextMode, { persist: true });
            }
            return;
        }

        if (modKey && lowerKey === 'b' && (ev.target === bodyEditorEl || ev.target === noteContentEl)) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            wrapTextareaSelection(ev.target, '**', '**', 'bold text');
            return;
        }

        if (modKey && lowerKey === 'k' && (ev.target === bodyEditorEl || ev.target === noteContentEl)) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            wrapTextareaSelection(ev.target, '[[', ']]', '');
            if (ev.target === bodyEditorEl) {
                maybeTriggerBodyWikilinkAutocomplete();
            }
        }
    }, true);

    vaultSelect?.addEventListener?.('change', async () => {
        const nextVault = String(vaultSelect.value || 'default');
        if (nextVault === currentVaultId) return;
        if (isEditorDirty()) {
            vaultSelect.value = currentVaultId;
            openUnsavedGuard({
                returnFocusTo: vaultSelect,
                onProceed: () => switchModalVault(nextVault),
            });
            return;
        }
        await switchModalVault(nextVault);
    });

    filterInput?.addEventListener?.('input', () => {
        showAllNotes = false;
        scheduleBodySearch(filterInput.value);
        if (filterDebounceTimer) {
            clearTimeout(filterDebounceTimer);
            filterDebounceTimer = null;
        }
        if (currentNotes.length > LARGE_VAULT_FILTER_DEBOUNCE_THRESHOLD) {
            filterDebounceTimer = setTimeout(() => {
                filterDebounceTimer = null;
                renderNotesList();
            }, 80);
            return;
        }
        renderNotesList();
    });

    filterClearBtn?.addEventListener?.('click', () => {
        cancelPendingBodySearch();
        bodySearchQuery = '';
        bodySearchMatches = new Map();
        showAllNotes = false;
        if (filterInput) {
            filterInput.value = '';
            filterInput.focus?.();
        }
        renderNotesList();
    });

    typeFilterSelect?.addEventListener?.('change', () => {
        activeTypeFilter = String(typeFilterSelect.value || 'all');
        showAllNotes = false;
        renderNotesList();
    });

    stateFilterSelect?.addEventListener?.('change', () => {
        activeStateFilter = String(stateFilterSelect.value || 'all').toLowerCase();
        showAllNotes = false;
        renderNotesList();
    });

    sortSelect?.addEventListener?.('change', () => {
        const nextSort = String(sortSelect.value || 'smart');
        activeSortOrder = ALLOWED_MODAL_SORT_ORDERS.has(nextSort) ? nextSort : 'smart';
        const liveSettings = getSettings();
        liveSettings.modalSortOrder = activeSortOrder;
        saveSettingsDebounced();
        renderNotesList();
    });

    resetFiltersBtn?.addEventListener?.('click', () => {
        resetAllBrowserFilters({ focusSearch: true });
    });

    notePathInput?.addEventListener?.('input', () => {
        if (
            pendingConfirmAction?.mode === 'delete-note'
            || pendingConfirmAction?.mode === 'delete-vault'
            || pendingConfirmAction?.mode === 'note-transfer'
            || pendingConfirmAction?.mode === 'note-transfer-collision'
        ) {
            closeConfirmBar();
        }
        syncDirtyBadge();
        syncModalActionStates();
    });

    noteContentEl?.addEventListener?.('input', () => {
        tabIndentBypassed = false;
        syncFromCanonicalInput({ forceRawOnInvalid: false });
    });

    async function handleCreateVault() {
        if (isBusy) return;
        const rawInput = String(createNameInput?.value ?? '').trim();
        const check = validateVaultNameDraft(rawInput, { disallowExisting: true });
        if (!check.ok) {
            const msg = rawInput
                ? check.message
                : 'Enter a vault name to create (letters, numbers, _, -).';
            const hintTone = rawInput ? (check.tone === 'neutral' ? 'danger' : check.tone) : 'warn';
            setConfirmHint(msg, hintTone);
            setModalStatus(msg, hintTone === 'danger' ? 'error' : 'warning');
            createNameInput?.focus?.();
            return;
        }
        const newVaultId = check.value;
        await guardUnsavedIfNeeded('create a new vault', async () => {
            closeConfirmBar();
            setModalBusy(true, `Creating vault '${newVaultId}'...`);
            try {
                const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        action: 'create',
                        vaultId: newVaultId,
                        ...getEmbedderPayload(getSettings()),
                    }),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, rawText, {
                        endpoint: '/vaults',
                        pluginConnected: serverPluginAvailable,
                    }));
                }
                if (createNameInput) createNameInput.value = '';
                resetEditorToBlankState();
                notifyToast('success', `Created vault '${newVaultId}'.`);
                await reloadModalAll(newVaultId);
                setModalStatus(`Created vault '${newVaultId}'.`, 'success');
            } catch (err) {
                setModalStatus(`Create vault failed: ${err.message}`, 'error');
                notifyToast('error', `Create vault failed: ${err.message}`);
            } finally {
                setModalBusy(false);
                restoreActionFocus(newVaultBtn, vaultActionsBtn);
            }
        }, newVaultBtn);
    }

    newVaultBtn?.addEventListener?.('click', () => {
        if (isBusy) return;
        openCreateVaultBar({ returnFocusTo: newVaultBtn });
    });

    vaultActionsBtn?.addEventListener?.('click', () => {
        if (isBusy) return;
        vaultActionsMenu?.toggle?.({ triggerEl: vaultActionsBtn, focus: 'first' });
    });

    vaultActionsBtn?.addEventListener?.('keydown', (ev) => {
        if (isBusy) return;
        const key = String(ev?.key ?? '');
        if (key === 'ArrowDown') {
            ev.preventDefault?.();
            vaultActionsMenu?.open?.({ triggerEl: vaultActionsBtn, focus: 'first' });
        } else if (key === 'ArrowUp') {
            ev.preventDefault?.();
            vaultActionsMenu?.open?.({ triggerEl: vaultActionsBtn, focus: 'last' });
        }
    });

    renameVaultBtn?.addEventListener?.('click', () => {
        if (isBusy || renameVaultBtn.disabled) return;
        openRenameVaultBar({ returnFocusTo: vaultActionsBtn });
    });

    duplicateVaultBtn?.addEventListener?.('click', () => {
        if (isBusy || duplicateVaultBtn.disabled) return;
        openDuplicateVaultBar({ returnFocusTo: vaultActionsBtn });
    });

    exportZipBtn?.addEventListener?.('click', () => {
        if (isBusy || exportZipBtn.disabled) return;
        handleVaultExportAction('zip', { returnFocusTo: vaultActionsBtn });
    });

    exportLorebookBtn?.addEventListener?.('click', () => {
        if (isBusy || exportLorebookBtn.disabled) return;
        handleVaultExportAction('lorebook', { returnFocusTo: vaultActionsBtn });
    });

    exportMarkdownBtn?.addEventListener?.('click', () => {
        if (isBusy || exportMarkdownBtn.disabled) return;
        handleVaultExportAction('markdown', { returnFocusTo: vaultActionsBtn });
    });

    createBtn?.addEventListener?.('click', handleCreateVault);
    createNameInput?.addEventListener?.('input', () => {
        const raw = String(createNameInput.value ?? '').trim();
        if (!raw) {
            setConfirmHint('Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'neutral');
            return;
        }
        const check = validateVaultNameDraft(raw, { disallowExisting: true });
        setConfirmHint(check.ok ? '' : check.message, check.tone);
    });
    createNameInput?.addEventListener?.('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            if (isBusy) return;
            void handleCreateVault();
        }
    });

    vaultNameInput?.addEventListener?.('input', () => {
        const disallowSameAs = pendingConfirmAction?.mode === 'rename-vault'
            ? pendingConfirmAction.oldVaultId
            : (pendingConfirmAction?.mode === 'duplicate-vault' ? pendingConfirmAction.sourceVaultId : '');
        const check = validateVaultNameDraft(vaultNameInput.value ?? '', {
            disallowSameAs,
            disallowExisting: true,
        });
        setConfirmHint(check.ok ? '' : check.message, check.tone);
    });
    vaultNameInput?.addEventListener?.('keydown', (ev) => {
        if (ev.key === 'Enter' && !isBusy && typeof pendingConfirmAction?.onSubmit === 'function') {
            ev.preventDefault();
            void pendingConfirmAction.onSubmit();
        }
    });

    deleteVaultBtn?.addEventListener?.('click', () => {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        const target = String(vaultSelect?.value || currentVaultId || '').trim();
        if (!hasManagedVault || externalOverrideForCurrent || !target || target === 'none') return;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        openDeleteConfirm({
            type: 'delete-vault',
            message: `Delete vault '${target}' and all its notes? This cannot be undone.`,
            returnFocusTo: vaultActionsBtn,
            onConfirm: async () => {
                setModalBusy(true, `Deleting vault '${target}'...`);
                try {
                    const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            action: 'delete',
                            vaultId: target,
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        throw new Error(formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/vaults',
                            pluginConnected: serverPluginAvailable,
                        }));
                    }
                    const remainingVaults = cachedVaultList.filter(v => v !== target);
                    const liveSettings = getSettings();
                    let settingsChanged = false;
                    if (liveSettings.globalVaultId === target) {
                        const fallbackGlobal = remainingVaults[0] || 'none';
                        liveSettings.globalVaultId = fallbackGlobal;
                        liveSettings.vaultId = fallbackGlobal;
                        settingsChanged = true;
                    }
                    for (const [key, val] of Object.entries(liveSettings.characterVaults || {})) {
                        if (val === target) {
                            delete liveSettings.characterVaults[key];
                            settingsChanged = true;
                        }
                    }
                    for (const [key, val] of Object.entries(liveSettings.groupVaults || {})) {
                        if (val === target) {
                            delete liveSettings.groupVaults[key];
                            settingsChanged = true;
                        }
                    }
                    if (settingsChanged) {
                        saveSettingsDebounced();
                    }
                    const liveContext = getContext();
                    if (getChatVaultOverride(liveContext) === target) {
                        setChatVaultOverride(liveContext, '');
                        if (typeof liveContext.saveMetadata === 'function') {
                            await liveContext.saveMetadata();
                        }
                    }

                    resetEditorToBlankState();
                    currentNotes = [];
                    notifyToast('success', `Deleted vault '${target}'.`);
                    await reloadModalAll('');
                    setModalStatus(`Deleted vault '${target}'.`, 'success');
                } catch (err) {
                    setModalStatus(`Delete vault failed: ${err.message}`, 'error');
                    notifyToast('error', `Delete vault failed: ${err.message}`);
                } finally {
                    setModalBusy(false);
                    restoreActionFocus(vaultActionsBtn, newVaultBtn);
                }
            },
        });
    });

    duplicateNoteBtn?.addEventListener?.('click', () => {
        if (isBusy || duplicateNoteBtn.disabled || !loadedRelPath) return;
        void guardUnsavedIfNeeded('duplicate note', async () => {
            const sourceRel = loadedRelPath;
            const sourceVault = currentVaultId;
            const { hasManagedVault } = getModalExternalContext();
            if (!sourceRel || !sourceVault || sourceVault === 'none' || !hasManagedVault) {
                return;
            }
            closeConfirmBar();
            setModalBusy(true, `Duplicating '${sourceRel}'...`);
            try {
                const resp = await fetch(`${PLUGIN_BASE}/notes/duplicate`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        vaultId: sourceVault,
                        relPath: sourceRel,
                        ...getEmbedderPayload(getSettings()),
                    }),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, rawText, {
                        endpoint: '/notes/duplicate',
                        pluginConnected: serverPluginAvailable,
                    }));
                }
                const data = await resp.json();
                const newRel = String(data?.relPath ?? '').trim();
                await reloadModalAll(sourceVault);
                if (!isModalClosed && newRel && currentNotes.some(n => n?.rel_path === newRel)) {
                    await loadNoteIntoEditor(newRel);
                }
                const doneMsg = `Duplicated '${sourceRel}' as '${newRel || 'copy'}'.`;
                notifyToast('success', doneMsg);
                setModalStatus(doneMsg, 'success');
            } catch (err) {
                const failMsg = `Duplicate note failed: ${err.message}`;
                setModalStatus(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                setModalBusy(false);
                restoreActionFocus(duplicateNoteBtn, newNoteBtn);
            }
        }, duplicateNoteBtn);
    });

    transferNoteBtn?.addEventListener?.('click', () => {
        if (isBusy || transferNoteBtn.disabled || !loadedRelPath) return;
        void guardUnsavedIfNeeded('copy or move note', () => {
            openTransferNoteBar({ returnFocusTo: transferNoteBtn });
        }, transferNoteBtn);
    });

    const onMenuOutsidePointerDown = (ev) => {
        if (!vaultActionsMenu?.isOpen?.()) return;
        const target = ev?.target;
        if (vaultActionsMenu.root?.contains?.(target) || vaultActionsBtn?.contains?.(target)) {
            return;
        }
        vaultActionsMenu.close({ restoreFocus: false });
    };
    const onMenuWindowResize = () => {
        if (vaultActionsMenu?.isOpen?.()) {
            vaultActionsMenu.position(vaultActionsBtn);
        }
    };
    document?.addEventListener?.('pointerdown', onMenuOutsidePointerDown, true);
    if (typeof window !== 'undefined') {
        window.addEventListener?.('resize', onMenuWindowResize);
    }

    newNoteBtn?.addEventListener?.('click', () => {
        if (isEditorDirty()) {
            openUnsavedGuard({
                returnFocusTo: newNoteBtn,
                onProceed: () => startNewNoteDraft(),
            });
            return;
        }
        startNewNoteDraft();
    });

    saveNoteBtn?.addEventListener?.('click', async () => {
        await saveActiveModalNote();
    });

    deleteNoteBtn?.addEventListener?.('click', () => {
        const targetVaultId = currentVaultId;
        const targetRelPath = String(notePathInput?.value ?? '').trim();
        if (!targetRelPath) {
            setModalStatus('Select or enter a note path to delete.', 'warning');
            notePathInput?.focus?.();
            return;
        }
        if (!targetVaultId || targetVaultId === 'none') {
            setModalStatus('No vault selected.', 'warning');
            return;
        }
        openDeleteConfirm({
            type: 'delete-note',
            message: `Delete note '${targetRelPath}' from '${targetVaultId}'? This cannot be undone.`,
            returnFocusTo: deleteNoteBtn,
            onConfirm: async () => {
                setModalBusy(true, `Deleting '${targetRelPath}'...`);
                try {
                    const resp = await fetch(`${PLUGIN_BASE}/notes/delete`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: targetVaultId,
                            relPath: targetRelPath,
                            ...getEmbedderPayload(getSettings()),
                        }),
                    });
                    if (!resp.ok) {
                        throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                    }
                    if (targetVaultId === currentVaultId) {
                        noteLoadSeq += 1;
                        isSyncingCanonical = true;
                        try {
                            if (notePathInput) notePathInput.value = '';
                            if (noteContentEl) noteContentEl.value = '';
                            baselinePath = '';
                            baselineContent = '';
                            loadedRelPath = '';
                            lastCanonicalRawContent = '';
                            seededExtraProperties = {};
                            seededId = '';
                            activeParsed = inspectMarkdownNoteClient({ content: '' });
                            activeYamlValid = true;
                            activeYamlError = '';
                            activeOutgoingLinks = [];
                            activeBacklinks = [];
                            propsPanel?.setProperties?.(activeParsed.properties);
                            if (bodyEditorEl) bodyEditorEl.value = '';
                        } finally {
                            isSyncingCanonical = false;
                        }
                        syncRawYamlWarningUi();
                        refreshIdeTelemetryAndJumper(activeParsed);
                        setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
                        syncDirtyBadge();
                    }
                    notifyToast('success', `Deleted '${targetRelPath}' from '${targetVaultId}'.`);
                    await reloadModalAll(currentVaultId);
                    setModalStatus(`Deleted '${targetRelPath}'.`, 'success');
                } catch (err) {
                    setModalStatus(`Delete failed: ${err.message}`, 'error');
                    notifyToast('error', `Delete failed: ${err.message}`);
                } finally {
                    setModalBusy(false);
                    restoreActionFocus(newNoteBtn, vaultSelect);
                }
            },
        });
    });

    confirmNoBtn?.addEventListener?.('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    confirmYesBtn?.addEventListener?.('click', async () => {
        if (isBusy) return;
        const action = pendingConfirmAction;
        closeConfirmBar();
        if (typeof action?.onConfirm === 'function') {
            await action.onConfirm();
        }
    });

    confirmSubmitBtn?.addEventListener?.('click', async () => {
        if (isBusy) return;
        if (typeof pendingConfirmAction?.onSubmit === 'function') {
            await pendingConfirmAction.onSubmit();
        }
    });

    confirmCopyBtn?.addEventListener?.('click', async () => {
        if (isBusy) return;
        if (typeof pendingConfirmAction?.onCopy === 'function') {
            await pendingConfirmAction.onCopy();
        }
    });

    confirmMoveBtn?.addEventListener?.('click', async () => {
        if (isBusy) return;
        if (typeof pendingConfirmAction?.onMove === 'function') {
            await pendingConfirmAction.onMove();
        }
    });

    confirmKeepBothBtn?.addEventListener?.('click', async () => {
        if (isBusy) return;
        if (typeof pendingConfirmAction?.onKeepBoth === 'function') {
            await pendingConfirmAction.onKeepBoth();
        }
    });

    confirmOverwriteBtn?.addEventListener?.('click', async () => {
        if (isBusy) return;
        if (typeof pendingConfirmAction?.onOverwrite === 'function') {
            await pendingConfirmAction.onOverwrite();
        }
    });

    guardCancelBtn?.addEventListener?.('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    guardDiscardBtn?.addEventListener?.('click', async () => {
        const action = pendingConfirmAction;
        if (action?.workspace === 'memory') {
            discardMemoryDraftChanges();
        } else {
            noteLoadSeq += 1;
            if (notePathInput) {
                notePathInput.value = baselinePath;
            }
            if (noteContentEl) {
                noteContentEl.value = baselineContent;
            }
            syncFromCanonicalInput({ forceRawOnInvalid: true });
            syncDirtyBadge();
        }
        closeConfirmBar();
        if (typeof action?.onProceed === 'function') {
            await action.onProceed();
        }
    });

    guardSaveBtn?.addEventListener?.('click', async () => {
        const action = pendingConfirmAction;
        closeConfirmBar();
        const saved = action?.workspace === 'memory'
            ? await saveActiveMemory()
            : await saveActiveModalNote();
        if (!saved) return;
        if (typeof action?.onProceed === 'function') {
            await action.onProceed();
        }
    });

    const modalImportHooks = {
        get vaultId() {
            return currentVaultId && currentVaultId !== 'none'
                ? currentVaultId
                : getTargetWriteVaultId();
        },
        setStatus: (msg, state) => setModalStatus(msg, state),
        onProgress: (msg) => setModalActivity?.(msg),
        onSuccess: async () => {
            await reloadModalAll(modalImportHooks.vaultId);
        },
    };

    modalImportMdInput?.addEventListener?.('change', async (ev) => {
        const fileCount = ev?.target?.files?.length ?? 0;
        if (!fileCount) return;
        setModalBusy(true, `Reading ${fileCount} ${fileCount === 1 ? 'file' : 'files'}...`);
        try {
            await importMarkdownFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
                onProgress: modalImportHooks.onProgress,
                onSuccess: modalImportHooks.onSuccess,
            });
        } catch (err) {
            console.error('[RavenVault] Modal import failed:', err);
            setModalStatus(`Import failed: ${err.message}`, 'error');
            notifyToast('error', `Import failed: ${err.message}`);
        } finally {
            ev.target.value = '';
            setModalBusy(false);
        }
    });

    modalImportFolderInput?.addEventListener?.('change', async (ev) => {
        const fileCount = ev?.target?.files?.length ?? 0;
        if (!fileCount) return;
        setModalBusy(true, `Scanning folder (${fileCount} ${fileCount === 1 ? 'file' : 'files'})...`);
        try {
            await importObsidianFolderFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
                onProgress: modalImportHooks.onProgress,
                onSuccess: modalImportHooks.onSuccess,
            });
        } catch (err) {
            console.error('[RavenVault] Modal folder import failed:', err);
            setModalStatus(`Folder import failed: ${err.message}`, 'error');
            notifyToast('error', `Folder import failed: ${err.message}`);
        } finally {
            ev.target.value = '';
            setModalBusy(false);
        }
    });

    modalImportLorebookInput?.addEventListener?.('change', async (ev) => {
        const fileCount = ev?.target?.files?.length ?? 0;
        if (!fileCount) return;
        setModalBusy(true, 'Reading lorebook...');
        try {
            await importLorebookFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
                onProgress: modalImportHooks.onProgress,
                onSuccess: modalImportHooks.onSuccess,
            });
        } catch (err) {
            console.error('[RavenVault] Modal lorebook import failed:', err);
            setModalStatus(`Lorebook import failed: ${err.message}`, 'error');
            notifyToast('error', `Lorebook import failed: ${err.message}`);
        } finally {
            ev.target.value = '';
            setModalBusy(false);
        }
    });

    modalImportActiveWiBtn?.addEventListener?.('click', async () => {
        setModalBusy(true, 'Checking active character World Info...');
        try {
            await importActiveBoundWorldInfo({
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
                onProgress: modalImportHooks.onProgress,
                onSuccess: modalImportHooks.onSuccess,
            });
        } catch (err) {
            console.error('[RavenVault] Modal bound WI import failed:', err);
            setModalStatus(`Bound WI import failed: ${err.message}`, 'error');
            notifyToast('error', `Bound WI import failed: ${err.message}`);
        } finally {
            setModalBusy(false);
        }
    });

    const blockModalDisabledCompileClick = (ev) => {
        if (!evaluateCompilerReadiness().ready || isCompilerRunning || modalCompileDocInput?.disabled) {
            ev.preventDefault();
            ev.stopPropagation();
        }
    };

    modalCompilerSourceSelect?.addEventListener?.('change', () => {
        const liveSettings = getSettings();
        const rawSource = String(modalCompilerSourceSelect.value ?? '').trim().toLowerCase();
        liveSettings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawSource)
            ? rawSource
            : DEFAULT_SETTINGS.compilerSource;
        saveSettingsDebounced();
        refreshCompilerUi();
    });

    modalCompilerUrlInput?.addEventListener?.('input', () => {
        compilerTestedUrl = '';
        compilerTestedModelCount = null;
        const liveSettings = getSettings();
        liveSettings.compilerApiUrl = String(modalCompilerUrlInput.value ?? '').trim();
        saveSettingsDebounced();
        refreshCompilerUi();
    });

    modalTestCompilerBtn?.addEventListener?.('click', async () => {
        await testCustomCompilerEndpoint({
            urlEl: modalCompilerUrlInput,
            setStatus: modalImportHooks.setStatus,
        });
    });

    modalCompileDocLabel?.addEventListener?.('click', blockModalDisabledCompileClick);
    modalCompileDocInput?.addEventListener?.('click', blockModalDisabledCompileClick);

    modalCancelCompileBtn?.addEventListener?.('click', () => {
        if (cancelActiveCompilation()) {
            setModalStatus('Cancelling compilation...', 'warning');
            setCompilerStatusAll('Cancelling compilation...', 'warning');
        }
    });

    modalCompileActiveNoteBtn?.addEventListener?.('click', () => {
        if (
            !evaluateCompilerReadiness().ready
            || isCompilerRunning
            || isBusy
            || !loadedRelPath
            || String(notePathInput?.value ?? '').trim() !== loadedRelPath
            || !String(baselineContent ?? '').trim()
        ) {
            return;
        }
        const initialSourceRelPath = loadedRelPath;
        void guardUnsavedIfNeeded('split note', async () => {
            const sourceRelPath = loadedRelPath;
            const rawText = String(baselineContent ?? '');
            if (
                !evaluateCompilerReadiness().ready
                || isCompilerRunning
                || isBusy
                || !sourceRelPath
                || sourceRelPath !== initialSourceRelPath
                || String(notePathInput?.value ?? '').trim() !== sourceRelPath
                || !rawText.trim()
            ) {
                return;
            }
            const targetVaultId = modalImportHooks.vaultId;
            const liveSettings = getSettings();
            const activeSource = liveSettings.compilerSource;
            const activeApiUrl = liveSettings.compilerApiUrl;
            const sourceFileName = sourceRelPath.split('/').pop() || sourceRelPath;
            const reportCompilerProgress = (msg, state = 'neutral') => {
                setModalStatus(msg, state);
                setCompilerStatusAll(msg, state);
                setModalActivity?.(state === 'neutral' ? msg : '');
            };
            const signal = startCompilerAbortSignal();

            isCompilerRunning = true;
            setModalBusy(true, `Splitting '${sourceRelPath}' into cross-linked wiki pages...`);
            refreshCompilerUi({ preserveStatus: true });
            try {
                const startMsg = `Splitting '${sourceRelPath}' into cross-linked wiki pages...`;
                reportCompilerProgress(startMsg, 'neutral');
                notifyToast('info', startMsg);

                const data = await runSingleDocumentCompilation({
                    sourceName: sourceFileName,
                    rawText,
                    targetVaultId,
                    settings: liveSettings,
                    activeSource,
                    activeApiUrl,
                    excludeRelPath: sourceRelPath,
                    reportCompilerProgress,
                    signal,
                });

                const generatedPaths = new Set(
                    (Array.isArray(data?.compiled?.files) ? data.compiled.files : [])
                        .map(f => String(f?.relPath ?? '').trim())
                        .filter(Boolean),
                );
                if (data?.compiled?.indexRelPath) {
                    generatedPaths.add(String(data.compiled.indexRelPath).trim());
                }

                const entityCount = Number(data?.compiled?.entityCount ?? 0);
                let mutedOriginal = false;
                if (entityCount > 0 && !generatedPaths.has(sourceRelPath)) {
                    const existingNote = currentNotes.find(n => n.rel_path === sourceRelPath);
                    if (existingNote?.pinned) {
                        await fetch(`${PLUGIN_BASE}/notes/pin`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                vaultId: targetVaultId,
                                relPath: sourceRelPath,
                                pinned: false,
                                ...getEmbedderPayload(liveSettings),
                            }),
                        }).catch(() => {});
                    }
                    const muteResp = await fetch(`${PLUGIN_BASE}/notes/toggle`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: targetVaultId,
                            relPath: sourceRelPath,
                            disabled: true,
                            ...getEmbedderPayload(liveSettings),
                        }),
                    });
                    mutedOriginal = Boolean(muteResp?.ok);
                }

                await reloadModalAll(targetVaultId);
                void refreshDrawerPinnedSummary();
                const firstSplitRel = String(data?.compiled?.files?.[0]?.relPath ?? '').trim();
                if (!isEditorDirty() && firstSplitRel && currentNotes.some(n => n.rel_path === firstSplitRel)) {
                    await loadNoteIntoEditor(firstSplitRel);
                }

                const mergedCount = Number(data?.compiled?.mergedCount ?? 0);
                const mergeNote = mergedCount > 0 ? ` (${Math.max(0, entityCount - mergedCount)} new, ${mergedCount} merged)` : '';
                const doneMsg = mutedOriginal
                    ? `Split '${sourceRelPath}' into ${entityCount} wiki page(s)${mergeNote} in '${targetVaultId}' and muted the original note!`
                    : `Split '${sourceRelPath}' into ${entityCount} wiki page(s)${mergeNote} in '${targetVaultId}'!`;
                reportCompilerProgress(doneMsg, 'success');
                notifyToast('success', doneMsg);
            } catch (err) {
                if (isAbortError(err)) {
                    reportCompilerProgress('Compilation cancelled.', 'warning');
                    notifyToast('info', 'Compilation cancelled.');
                } else {
                    console.error('[RavenVault] Split open note failed:', err);
                    const failMsg = `Compile failed: ${err.message}`;
                    setModalStatus(failMsg, 'error');
                    setCompilerStatusAll(failMsg, 'error');
                    notifyToast('error', failMsg);
                }
            } finally {
                clearCompilerAbortSignal(signal);
                isCompilerRunning = false;
                setModalBusy(false);
                refreshCompilerUi({ preserveStatus: true });
            }
        }, modalCompileActiveNoteBtn);
    });

    modalMergeTargetSelect?.addEventListener?.('change', () => {
        syncModalCompileActiveNoteUi();
    });

    modalMergeNoteBtn?.addEventListener?.('click', () => {
        const chosenTargetRelPath = String(modalMergeTargetSelect?.value ?? '').trim();
        if (
            !evaluateCompilerReadiness().ready
            || isCompilerRunning
            || isBusy
            || !loadedRelPath
            || String(notePathInput?.value ?? '').trim() !== loadedRelPath
            || !chosenTargetRelPath
            || chosenTargetRelPath === loadedRelPath
            || !String(baselineContent ?? '').trim()
        ) {
            return;
        }
        const initialSourceRelPath = loadedRelPath;
        const initialTargetRelPath = chosenTargetRelPath;
        void guardUnsavedIfNeeded('merge note', async () => {
            const sourceRelPath = loadedRelPath;
            const targetRelPath = String(modalMergeTargetSelect?.value || initialTargetRelPath).trim();
            if (
                !evaluateCompilerReadiness().ready
                || isCompilerRunning
                || isBusy
                || !sourceRelPath
                || sourceRelPath !== initialSourceRelPath
                || String(notePathInput?.value ?? '').trim() !== sourceRelPath
                || !targetRelPath
                || sourceRelPath === targetRelPath
                || !String(baselineContent ?? '').trim()
                || !(Array.isArray(currentNotes) && currentNotes.some(n => n?.rel_path === targetRelPath))
            ) {
                return;
            }
            const targetVaultId = modalImportHooks.vaultId;
            const liveSettings = getSettings();
            const activeSource = liveSettings.compilerSource;
            const activeApiUrl = liveSettings.compilerApiUrl;
            const reportCompilerProgress = (msg, state = 'neutral') => {
                setModalStatus(msg, state);
                setCompilerStatusAll(msg, state);
                setModalActivity?.(state === 'neutral' ? msg : '');
            };
            const signal = startCompilerAbortSignal();

            isCompilerRunning = true;
            setModalBusy(true, `Merging '${sourceRelPath}' into '${targetRelPath}'...`);
            refreshCompilerUi({ preserveStatus: true });
            try {
                const startMsg = `Merging '${sourceRelPath}' into '${targetRelPath}'...`;
                reportCompilerProgress(startMsg, 'neutral');
                notifyToast('info', startMsg);

                const data = await runTwoNoteMerge({
                    sourceRelPath,
                    targetRelPath,
                    targetVaultId,
                    settings: liveSettings,
                    activeSource,
                    activeApiUrl,
                    reportCompilerProgress,
                    signal,
                });

                await reloadModalAll(targetVaultId);
                void refreshDrawerPinnedSummary();
                const mergedRel = String(data?.targetRelPath || targetRelPath).trim();
                if (!isEditorDirty() && mergedRel && currentNotes.some(n => n.rel_path === mergedRel)) {
                    await loadNoteIntoEditor(mergedRel);
                }

                const mutedFlag = data?.sourceMuted !== false;
                const doneMsg = mutedFlag
                    ? `Merged '${sourceRelPath}' into '${mergedRel}' in '${targetVaultId}' and muted '${sourceRelPath}'!`
                    : `Merged '${sourceRelPath}' into '${mergedRel}' in '${targetVaultId}'!`;
                reportCompilerProgress(doneMsg, 'success');
                notifyToast('success', doneMsg);
            } catch (err) {
                if (isAbortError(err)) {
                    reportCompilerProgress('Compilation cancelled.', 'warning');
                    notifyToast('info', 'Compilation cancelled.');
                } else {
                    console.error('[RavenVault] Merge notes failed:', err);
                    const failMsg = `Merge failed: ${err.message}`;
                    setModalStatus(failMsg, 'error');
                    setCompilerStatusAll(failMsg, 'error');
                    notifyToast('error', failMsg);
                }
            } finally {
                clearCompilerAbortSignal(signal);
                isCompilerRunning = false;
                setModalBusy(false);
                refreshCompilerUi({ preserveStatus: true });
            }
        }, modalMergeNoteBtn);
    });

    modalCompileDocInput?.addEventListener?.('change', async (ev) => {
        if (!evaluateCompilerReadiness().ready || isCompilerRunning) {
            ev.target.value = '';
            return;
        }
        const fileCount = ev?.target?.files?.length ?? 0;
        if (!fileCount) return;
        setModalBusy(true, `Preparing ${fileCount} ${fileCount === 1 ? 'document' : 'documents'} for AI compilation...`);
        try {
            await compileDocumentFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
                onProgress: modalImportHooks.onProgress,
                onSuccess: modalImportHooks.onSuccess,
            });
        } catch (err) {
            console.error('[RavenVault] Modal compile failed:', err);
            const failMsg = `Compile failed: ${err.message}`;
            setModalStatus(failMsg, 'error');
            setCompilerStatusAll(failMsg, 'error');
            notifyToast('error', failMsg);
        } finally {
            ev.target.value = '';
            setModalBusy(false);
            refreshCompilerUi({ preserveStatus: true });
        }
    });

    let currentWorkspace = (openEpisodicInspector && canUseEpisodicMemory()) ? 'memory' : 'lore';
    let episodicInspectSeq = 0;
    let memoryWriteSeq = 0;
    let inspectedChatKey = '';
    let isMemoryWriteBusy = false;
    let loadedMemoryEdgeId = '';
    let loadedMemoryIsSuperseded = false;
    let loadedMemoryEdgeObj = null;
    let memoryBaselineSnapshot = '';
    let activeMemoriesList = [];
    let supersededMemoriesList = [];

    function serializeMemoryDraft(draft) {
        if (!draft || typeof draft !== 'object') return '';
        const knowers = Array.isArray(draft.knownBy)
            ? [...new Set(draft.knownBy.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean))].sort()
            : [];
        return JSON.stringify({
            factText: String(draft.factText ?? '').trim(),
            edgeKind: String(draft.edgeKind ?? 'state').trim().toLowerCase(),
            threadStatus: String(draft.threadStatus ?? 'none').trim().toLowerCase(),
            visibility: String(draft.visibility ?? 'public').trim().toLowerCase(),
            knownBy: knowers,
            subjectRaw: String(draft.subjectRaw ?? '').trim(),
            storyTimeLabel: String(draft.storyTimeLabel ?? '').trim(),
            isPinned: Boolean(draft.isPinned),
        });
    }

    function isMemoryDirty() {
        if (!modalEpisodic || currentWorkspace !== 'memory') return false;
        const draft = modalEpisodic.getMemoryDraft?.();
        if (!draft) return false;
        const curSnap = serializeMemoryDraft(draft);
        if (!loadedMemoryEdgeId) {
            const hasContent = Boolean(
                String(draft.factText ?? '').trim()
                || String(draft.subjectRaw ?? '').trim()
                || String(draft.storyTimeLabel ?? '').trim()
                || (Array.isArray(draft.knownBy) && draft.knownBy.length > 0),
            );
            return hasContent && curSnap !== memoryBaselineSnapshot;
        }
        return curSnap !== memoryBaselineSnapshot;
    }

    function isWorkspaceDirty() {
        return currentWorkspace === 'memory' ? isMemoryDirty() : isEditorDirty();
    }

    function syncMemoryDirtyUi() {
        if (!modalEpisodic) return;
        if (isMemoryWriteBusy) {
            modalEpisodic.setMemoryDirtyBadge?.('saving', 'Saving...');
            return;
        }
        if (isMemoryDirty()) {
            modalEpisodic.setMemoryDirtyBadge?.('dirty', 'Unsaved changes');
            return;
        }
        if (!loadedMemoryEdgeId) {
            modalEpisodic.setMemoryDirtyBadge?.('draft', 'New memory');
        } else {
            modalEpisodic.setMemoryDirtyBadge?.('saved', loadedMemoryIsSuperseded ? 'Superseded' : 'Saved');
        }
    }

    function findVaultNoteMatchForEntity(rawName) {
        const needle = String(rawName ?? '').trim().toLowerCase();
        if (!needle || !Array.isArray(currentNotes) || currentNotes.length === 0) return null;
        for (const note of currentNotes) {
            if (!note || typeof note !== 'object') continue;
            const title = String(note.title ?? '').trim().toLowerCase();
            const rel = String(note.rel_path ?? '').trim().toLowerCase();
            const stem = rel.replace(/\.md$/i, '').split('/').pop() || '';
            if (title === needle || rel === needle || stem === needle) return note;
            const aliases = Array.isArray(note.aliases) ? note.aliases : [];
            if (aliases.some(a => String(a ?? '').trim().toLowerCase() === needle)) return note;
        }
        return null;
    }

    function syncMemoryOpenInLoreButton() {
        if (!modalEpisodic) return;
        const entityName = String(modalEpisodic.subjectInputEl?.value ?? '').trim();
        const match = findVaultNoteMatchForEntity(entityName);
        if (match) {
            modalEpisodic.setOpenInLoreState?.({
                visible: true,
                label: 'Open in World Lore',
                title: `Open '${match.title || match.rel_path}' in World Lore`,
            });
        } else {
            modalEpisodic.setOpenInLoreState?.({ visible: false });
        }
    }

    function collectMemoryEntityCandidates(rawQuery = '') {
        const q = String(rawQuery ?? '').trim().toLowerCase();
        const out = [];
        const seen = new Set();
        const pushCandidate = (title, subtitle) => {
            const clean = String(title ?? '').trim();
            const key = clean.toLowerCase();
            if (!clean || seen.has(key)) return;
            if (q && !key.includes(q) && !String(subtitle ?? '').toLowerCase().includes(q)) return;
            seen.add(key);
            out.push({ title: clean, subtitle: subtitle || '', value: clean });
        };

        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        const activeCharName = String(ctxNow?.name2 ?? '').trim();
        if (activeCharName) pushCandidate(activeCharName, 'Active character');
        for (const ch of (Array.isArray(lineage.presentCharacters) ? lineage.presentCharacters : [])) {
            pushCandidate(ch, 'Present in scene');
        }
        for (const note of (Array.isArray(currentNotes) ? currentNotes : [])) {
            if (!note || typeof note !== 'object') continue;
            pushCandidate(note.title || note.rel_path, note.entity_type || note.rel_path || 'World Lore');
        }
        return out.slice(0, 12);
    }

    function applyMemoryAutocompleteItem(item, ctxInfo) {
        const ac = modalEpisodic?.memoryAutocomplete;
        if (!item?.value) return;
        const mode = ctxInfo?.mode || '';
        if (mode === 'knownBy') {
            modalEpisodic.knownByEditor?.addValue?.(item.value);
            if (modalEpisodic.knownByEditor?.inputEl) {
                modalEpisodic.knownByEditor.inputEl.value = '';
            }
            modalEpisodic.syncVisibilityUi?.();
            syncMemoryDirtyUi();
        } else if (mode === 'subject') {
            if (modalEpisodic.subjectInputEl) {
                modalEpisodic.subjectInputEl.value = item.value;
            }
            syncMemoryOpenInLoreButton();
            syncMemoryDirtyUi();
        }
        ac?.close?.({ restoreFocus: true });
    }

    function openMemoryAutocomplete(inputEl, rawQuery, mode) {
        const ac = modalEpisodic?.memoryAutocomplete;
        if (!ac || !inputEl) return;
        const candidates = collectMemoryEntityCandidates(rawQuery);
        if (candidates.length === 0) {
            ac.close({ restoreFocus: false });
            return;
        }
        ac.open({
            anchorInput: inputEl,
            items: candidates,
            context: { mode },
        });
    }

    function handleMemoryAutocompleteKeydown(ev, inputEl) {
        const ac = modalEpisodic?.memoryAutocomplete;
        if (!ac?.isOpen?.() || ac.getAnchorInput?.() !== inputEl) return false;
        const k = String(ev?.key ?? '');
        if (k === 'ArrowDown') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            ac.moveSelection(1);
            return true;
        }
        if (k === 'ArrowUp') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            ac.moveSelection(-1);
            return true;
        }
        if (k === 'Enter' || k === 'Tab') {
            const activeItem = ac.getActiveItem?.();
            if (activeItem) {
                ev?.preventDefault?.();
                ev?.stopPropagation?.();
                applyMemoryAutocompleteItem(activeItem, ac.getContext?.());
                return true;
            }
        }
        return false;
    }

    function resetMemoryEditorState({ focusFact = false } = {}) {
        if (!modalEpisodic) return;
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        const defaultPinned = lineage.headMesId < 0;
        loadedMemoryEdgeId = '';
        loadedMemoryIsSuperseded = false;
        loadedMemoryEdgeObj = null;
        modalEpisodic.resetMemoryEditorToNew?.({ defaultPinned });
        memoryBaselineSnapshot = serializeMemoryDraft(modalEpisodic.getMemoryDraft?.());
        syncMemoryDirtyUi();
        if (focusFact) {
            modalEpisodic.factInputEl?.focus?.();
        }
    }

    function loadMemoryEdgeIntoEditor(edge, { isSuperseded = false } = {}) {
        if (!modalEpisodic || !edge) return;
        loadedMemoryEdgeId = String(edge.edgeId ?? edge.edge_id ?? '').trim();
        loadedMemoryIsSuperseded = Boolean(isSuperseded);
        loadedMemoryEdgeObj = edge;
        modalEpisodic.loadMemoryIntoEditor?.(edge, { isSuperseded });
        memoryBaselineSnapshot = serializeMemoryDraft(modalEpisodic.getMemoryDraft?.());
        syncMemoryOpenInLoreButton();
        syncMemoryDirtyUi();
    }

    function discardMemoryDraftChanges() {
        if (!modalEpisodic) return;
        if (loadedMemoryEdgeId && loadedMemoryEdgeObj) {
            loadMemoryEdgeIntoEditor(loadedMemoryEdgeObj, { isSuperseded: loadedMemoryIsSuperseded });
        } else {
            resetMemoryEditorState();
        }
    }

    function getEpisodicWorkspaceWriteError() {
        const live = getSettings();
        if (extensionDisabled || !live.enabled) {
            return 'RavenVault is paused. Enable RavenVault before editing episodic memory.';
        }
        if (!live.enableEpisodicMemory) {
            return 'Enable Episodic Chat Memory before adding or editing memories.';
        }
        return '';
    }

    async function saveActiveMemory() {
        if (!modalEpisodic || isMemoryWriteBusy || isConsolidationRunning || isEpisodicBackfillRunning) return false;
        const pauseErr = getEpisodicWorkspaceWriteError();
        if (pauseErr) {
            modalEpisodic.setStatus?.(pauseErr, 'warning');
            notifyToast('warning', pauseErr);
            return false;
        }
        const draft = modalEpisodic.getMemoryDraft?.();
        const cleanFact = String(draft?.factText ?? '').trim();
        if (!cleanFact) {
            modalEpisodic.setStatus?.('Enter memory text before saving.', 'warning');
            modalEpisodic.factInputEl?.focus?.();
            return false;
        }
        if (cleanFact.length > 400) {
            modalEpisodic.setStatus?.('Memory text must be 400 characters or fewer.', 'warning');
            modalEpisodic.factInputEl?.focus?.();
            return false;
        }
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        if (!hasActiveChatLineage(lineage)) {
            modalEpisodic.setStatus?.('Open a chat to save episodic memories.', 'warning');
            return false;
        }
        const activeChatKey = getChatLineageKey(lineage);
        if (loadedMemoryEdgeId && (!inspectedChatKey || activeChatKey !== inspectedChatKey)) {
            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
            void refreshModalEpisodicInspector();
            return false;
        }

        const isCreate = !loadedMemoryEdgeId;
        const reqSeq = ++memoryWriteSeq;
        isMemoryWriteBusy = true;
        modalEpisodic.setBusy?.(true, isCreate ? 'Adding episodic memory...' : 'Saving episodic memory...', { operation: 'memory-write' });
        syncMemoryDirtyUi();
        try {
            const endpoint = isCreate ? '/episodic/edge/create' : '/episodic/edge/update';
            const bodyPayload = {
                scopeKey: lineage.scopeKey,
                mainChat: lineage.mainChat,
                chatId: lineage.chatId,
                chatIntegrity: lineage.chatIntegrity,
                chatName: lineage.chatName,
                headMesId: lineage.headMesId,
                currentTick: lineage.currentTick,
                activeSwipes: lineage.activeSwipes,
                messageHashes: lineage.messageHashes,
                factText: cleanFact,
                edgeKind: draft.edgeKind,
                threadStatus: draft.threadStatus,
                visibility: draft.visibility,
                knownBy: draft.visibility !== 'public' ? draft.knownBy : [],
                subjectRaw: String(draft.subjectRaw ?? '').trim(),
                storyTimeLabel: String(draft.storyTimeLabel ?? '').trim(),
                isPinned: Boolean(draft.isPinned),
            };
            if (isCreate) {
                if (!draft.isPinned && lineage.headMesId >= 0) {
                    bodyPayload.sourceMesId = lineage.headMesId;
                    bodyPayload.sourceSwipeId = lineage.activeSwipes[lineage.headMesId] ?? 0;
                }
            } else {
                bodyPayload.edgeId = loadedMemoryEdgeId;
                bodyPayload.currentMesId = lineage.headMesId;
                bodyPayload.currentSwipeId = lineage.headMesId >= 0 ? (lineage.activeSwipes[lineage.headMesId] ?? 0) : 0;
            }

            const resp = await fetch(`${PLUGIN_BASE}${endpoint}`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify(bodyPayload),
            });
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                    endpoint,
                    pluginConnected: serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            if (isModalClosed || reqSeq !== memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) {
                return false;
            }
            const savedId = String(data?.edgeId ?? loadedMemoryEdgeId).trim();
            const savedEdge = data?.edge || null;
            isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (savedEdge) {
                loadMemoryEdgeIntoEditor(savedEdge, { isSuperseded: loadedMemoryIsSuperseded });
            } else {
                loadedMemoryEdgeId = savedId;
                memoryBaselineSnapshot = serializeMemoryDraft(modalEpisodic.getMemoryDraft?.());
                syncMemoryDirtyUi();
            }
            const doneMsg = isCreate ? 'Added manual episodic memory.' : 'Saved episodic memory changes.';
            notifyToast('success', doneMsg);
            await refreshModalEpisodicInspector({
                statusText: doneMsg,
                statusTone: 'success',
                selectEdgeId: savedId,
            });
            void refreshEpisodicStatusReadout(getStContext());
            return true;
        } catch (err) {
            isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            syncMemoryDirtyUi();
            if (!isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                const failMsg = `Save memory failed: ${err?.message || 'Unknown error'}`;
                modalEpisodic.setStatus?.(failMsg, 'error');
                notifyToast('error', failMsg);
            }
            return false;
        } finally {
            if (isMemoryWriteBusy) {
                isMemoryWriteBusy = false;
                modalEpisodic.setBusy?.(false);
            }
            syncModalEpisodicActionButtons();
            syncMemoryDirtyUi();
        }
    }

    async function runRestoreMemoryEdge(edgeId) {
        if (!edgeId || isMemoryWriteBusy || isConsolidationRunning || isEpisodicBackfillRunning) return;
        const pauseErr = getEpisodicWorkspaceWriteError();
        if (pauseErr) {
            modalEpisodic.setStatus?.(pauseErr, 'warning');
            notifyToast('warning', pauseErr);
            return;
        }
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        if (!hasActiveChatLineage(lineage)) return;
        const activeChatKey = getChatLineageKey(lineage);
        if (!inspectedChatKey || activeChatKey !== inspectedChatKey) {
            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
            void refreshModalEpisodicInspector();
            return;
        }
        const reqSeq = ++memoryWriteSeq;
        isMemoryWriteBusy = true;
        modalEpisodic.setBusy?.(true, 'Restoring episodic memory...', { operation: 'memory-write' });
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/edge/restore`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    scopeKey: lineage.scopeKey,
                    mainChat: lineage.mainChat,
                    chatId: lineage.chatId,
                    chatIntegrity: lineage.chatIntegrity,
                    chatName: lineage.chatName,
                    headMesId: lineage.headMesId,
                    activeSwipes: lineage.activeSwipes,
                    messageHashes: lineage.messageHashes,
                    edgeId,
                }),
            });
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                    endpoint: '/episodic/edge/restore',
                    pluginConnected: serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            if (isModalClosed || reqSeq !== memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) return;
            const restoredId = String(data?.edgeId ?? edgeId).trim();
            isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            const doneMsg = 'Restored episodic memory to active timeline.';
            notifyToast('success', doneMsg);
            if (modalEpisodic.getFilterState?.().status === 'superseded') {
                modalEpisodic.setFilterState?.({ status: 'active' });
            }
            await refreshModalEpisodicInspector({
                statusText: doneMsg,
                statusTone: 'success',
                selectEdgeId: restoredId,
            });
            void refreshEpisodicStatusReadout(getStContext());
        } catch (err) {
            isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (!isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                const failMsg = `Restore failed: ${err?.message || 'Unknown error'}`;
                modalEpisodic.setStatus?.(failMsg, 'error');
                notifyToast('error', failMsg);
            }
        } finally {
            if (isMemoryWriteBusy) {
                isMemoryWriteBusy = false;
                modalEpisodic.setBusy?.(false);
            }
            syncModalEpisodicActionButtons();
        }
    }

    async function executeDeleteMemoryEdge(edgeId) {
        if (!edgeId || isMemoryWriteBusy || isConsolidationRunning || isEpisodicBackfillRunning) return;
        const pauseErr = getEpisodicWorkspaceWriteError();
        if (pauseErr) {
            modalEpisodic.setStatus?.(pauseErr, 'warning');
            notifyToast('warning', pauseErr);
            return;
        }
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        if (!hasActiveChatLineage(lineage)) return;
        const activeChatKey = getChatLineageKey(lineage);
        if (!inspectedChatKey || activeChatKey !== inspectedChatKey) {
            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
            void refreshModalEpisodicInspector();
            return;
        }
        const reqSeq = ++memoryWriteSeq;
        isMemoryWriteBusy = true;
        modalEpisodic.setBusy?.(true, 'Deleting episodic memory...', { operation: 'memory-write' });
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/edge/delete`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    scopeKey: lineage.scopeKey,
                    mainChat: lineage.mainChat,
                    chatId: lineage.chatId,
                    chatIntegrity: lineage.chatIntegrity,
                    chatName: lineage.chatName,
                    headMesId: lineage.headMesId,
                    activeSwipes: lineage.activeSwipes,
                    messageHashes: lineage.messageHashes,
                    edgeId,
                }),
            });
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                    endpoint: '/episodic/edge/delete',
                    pluginConnected: serverPluginAvailable,
                }));
            }
            if (isModalClosed || reqSeq !== memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) return;
            isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (loadedMemoryEdgeId === edgeId) {
                resetMemoryEditorState();
            }
            const doneMsg = 'Deleted episodic memory from active branch.';
            notifyToast('info', doneMsg);
            await refreshModalEpisodicInspector({
                statusText: doneMsg,
                statusTone: 'neutral',
            });
            void refreshEpisodicStatusReadout(getStContext());
        } catch (err) {
            isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (!isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                const failMsg = `Delete memory failed: ${err?.message || 'Unknown error'}`;
                modalEpisodic.setStatus?.(failMsg, 'error');
                notifyToast('error', failMsg);
            }
        } finally {
            if (isMemoryWriteBusy) {
                isMemoryWriteBusy = false;
                modalEpisodic.setBusy?.(false);
            }
            syncModalEpisodicActionButtons();
        }
    }

    function syncWorkspaceTabsVisibility(enabledOverride = undefined) {
        const live = getSettings();
        const episodicOn = enabledOverride !== undefined ? Boolean(enabledOverride) : Boolean(live.enableEpisodicMemory);
        const showTabs = Boolean(canUseEpisodicMemory() && (episodicOn || openEpisodicInspector));
        setWorkspaceTabsVisible?.(showTabs);
        if (!showTabs && currentWorkspace !== 'lore') {
            currentWorkspace = 'lore';
            setActiveWorkspace?.('lore');
        }
    }

    function applyWorkspaceSwitch(nextWorkspace, { focusTab = false, refreshMemory = true } = {}) {
        const target = (nextWorkspace === 'memory' && canUseEpisodicMemory()) ? 'memory' : 'lore';
        vaultActionsMenu?.close?.({ restoreFocus: false });
        autocomplete?.close?.({ restoreFocus: false });
        modalEpisodic?.memoryAutocomplete?.close?.({ restoreFocus: false });
        closeConfirmBar({ restoreFocus: false });
        currentWorkspace = target;
        setActiveWorkspace?.(target);
        if (focusTab) {
            (target === 'memory' ? memoryTabBtn : loreTabBtn)?.focus?.();
        }
        if (target === 'memory' && refreshMemory) {
            void refreshModalEpisodicInspector();
        }
    }

    function requestWorkspaceSwitch(nextWorkspace, { focusTab = false, returnFocusTo = null } = {}) {
        const target = (nextWorkspace === 'memory' && canUseEpisodicMemory()) ? 'memory' : 'lore';
        if (target === currentWorkspace) return;
        if (isWorkspaceDirty()) {
            openUnsavedGuard({
                workspace: currentWorkspace,
                returnFocusTo: returnFocusTo || (target === 'memory' ? memoryTabBtn : loreTabBtn),
                onProceed: () => applyWorkspaceSwitch(target, { focusTab }),
            });
            return;
        }
        applyWorkspaceSwitch(target, { focusTab });
    }

    loreTabBtn?.addEventListener?.('click', () => requestWorkspaceSwitch('lore', { returnFocusTo: loreTabBtn }));
    memoryTabBtn?.addEventListener?.('click', () => requestWorkspaceSwitch('memory', { returnFocusTo: memoryTabBtn }));
    workspaceTabsEl?.addEventListener?.('keydown', (ev) => {
        const k = String(ev?.key ?? '');
        if (k === 'ArrowRight' || k === 'ArrowLeft') {
            ev?.preventDefault?.();
            const next = currentWorkspace === 'lore' ? 'memory' : 'lore';
            requestWorkspaceSwitch(next, { focusTab: true });
        } else if (k === 'Home') {
            ev?.preventDefault?.();
            requestWorkspaceSwitch('lore', { focusTab: true });
        } else if (k === 'End') {
            ev?.preventDefault?.();
            requestWorkspaceSwitch('memory', { focusTab: true });
        }
    });

    function syncModalEpisodicActionButtons() {
        if (!modalEpisodic) return;
        const live = getSettings();
        const shouldDisable = Boolean(
            isModalClosed
            || extensionDisabled
            || isConsolidationRunning
            || isEpisodicBackfillRunning
            || isMemoryWriteBusy
            || !live.enabled
            || !live.enableEpisodicMemory,
        );
        for (const btn of [
            modalEpisodic.consolidateBtnEl,
            modalEpisodic.backfillBtnEl,
            modalEpisodic.refreshBtnEl,
            modalEpisodic.newMemoryBtnEl,
            modalEpisodic.saveBtnEl,
            modalEpisodic.editorSupersedeBtnEl,
            modalEpisodic.deleteBtnEl,
        ]) {
            if (!btn) continue;
            if ('disabled' in btn) btn.disabled = shouldDisable;
            btn.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
            btn.classList?.toggle?.('is-disabled', shouldDisable);
            btn.classList?.toggle?.('ravenvault-btn-disabled', shouldDisable);
        }
        if (modalEpisodic.modeSelectEl && 'disabled' in modalEpisodic.modeSelectEl) {
            modalEpisodic.modeSelectEl.disabled = shouldDisable;
            modalEpisodic.modeSelectEl.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
        }
    }

    async function refreshModalEpisodicInspector({
        statusText: overrideStatusText = '',
        statusTone: overrideStatusTone = 'neutral',
        selectEdgeId = '',
        chatChanged = false,
    } = {}) {
        const liveSettings = getSettings();
        if (isModalClosed || !modalEpisodic) {
            return;
        }
        // C2: On CHAT_CHANGED, ALWAYS clear stale inspected state, dirty drafts from the previous chat,
        // and the tab count badge BEFORE the L7 World-Lore early return (0 network calls on World Lore!).
        if (chatChanged) {
            episodicInspectSeq += 1;
            inspectedChatKey = '';
            activeMemoriesList = [];
            supersededMemoriesList = [];
            setMemoryTabCount?.(-1);
            modalEpisodic.memoryAutocomplete?.close?.({ restoreFocus: false });
            modalEpisodic.closeBackfillConfirm?.({ restoreFocus: false });
            if (pendingConfirmAction?.mode === 'delete-memory' || (pendingConfirmAction?.mode === 'unsaved-guard' && pendingConfirmAction?.workspace === 'memory')) {
                closeConfirmBar();
            }
            resetMemoryEditorState();
        }
        syncModalEpisodicActionButtons();
        if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) {
            episodicInspectSeq += 1;
            inspectedChatKey = '';
            activeMemoriesList = [];
            supersededMemoriesList = [];
            setMemoryTabCount?.(-1);
            resetMemoryEditorState();
            modalEpisodic.render({
                stats: null,
                activeEdges: [],
                supersededEdges: [],
                storyArcs: [],
                causalChains: {},
                preflight: { visible: false },
                statusText: !liveSettings.enabled
                    ? 'Episodic memory paused.'
                    : 'Episodic chat memory is disabled.',
                statusTone: 'neutral',
                emptyText: !liveSettings.enabled
                    ? 'RavenVault is paused. Enable RavenVault to inspect this chat timeline.'
                    : 'Enable Episodic Chat Memory in Retrieval & Privacy to track scene facts.',
            });
            return;
        }
        // L7: Never fetch /episodic/inspect while on World Lore tab!
        if (currentWorkspace !== 'memory') {
            return;
        }
        const reqSeq = ++episodicInspectSeq;
        const ctx = getStContext();
        const lineage = extractChatLineageAndPresence(ctx);
        if (!hasActiveChatLineage(lineage)) {
            inspectedChatKey = '';
            activeMemoriesList = [];
            supersededMemoriesList = [];
            setMemoryTabCount?.(-1);
            resetMemoryEditorState();
            modalEpisodic.render({
                stats: null,
                activeEdges: [],
                supersededEdges: [],
                storyArcs: [],
                causalChains: {},
                preflight: { visible: false },
                statusText: 'Open a chat to inspect its episodic timeline.',
                statusTone: 'neutral',
            });
            return;
        }
        const reqChatKey = getChatLineageKey(lineage);
        const switchedChat = Boolean(chatChanged || (inspectedChatKey && inspectedChatKey !== reqChatKey));
        if (switchedChat) {
            modalEpisodic.memoryAutocomplete?.close?.({ restoreFocus: false });
            modalEpisodic.closeBackfillConfirm?.({ restoreFocus: false });
            resetMemoryEditorState();
        }
        if (!overrideStatusText) {
            modalEpisodic.setStatus('Loading episodic timeline...', 'neutral');
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    scopeKey: lineage.scopeKey,
                    mainChat: lineage.mainChat,
                    chatId: lineage.chatId,
                    chatIntegrity: lineage.chatIntegrity,
                    chatName: lineage.chatName,
                    headMesId: lineage.headMesId,
                    activeSwipes: lineage.activeSwipes,
                    currentTick: lineage.currentTick,
                    includeCausalChains: true,
                }),
            });
            if (isModalClosed || reqSeq !== episodicInspectSeq) return;
            if (getCurrentEpisodicChatKey() !== reqChatKey) return;
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                if (isModalClosed || reqSeq !== episodicInspectSeq || getCurrentEpisodicChatKey() !== reqChatKey) {
                    return;
                }
                modalEpisodic.setPreflight?.({ visible: false });
                modalEpisodic.setStatus(
                    formatPluginHttpError(resp?.status, rawText, {
                        endpoint: '/episodic/inspect',
                        pluginConnected: serverPluginAvailable,
                    }),
                    'warning',
                );
                return;
            }
            const data = await resp.json();
            if (isModalClosed || reqSeq !== episodicInspectSeq) return;
            if (getCurrentEpisodicChatKey() !== reqChatKey) return;
            const effectiveStatusText = overrideStatusText || (switchedChat ? 'Active chat changed \u2014 loaded new chat timeline.' : '');
            inspectedChatKey = reqChatKey;
            activeMemoriesList = Array.isArray(data?.activeEdges) ? data.activeEdges : [];
            supersededMemoriesList = Array.isArray(data?.supersededEdges) ? data.supersededEdges : [];
            const liveCtxNow = getStContext() || ctx;
            const liveSettingsNow = getSettings();
            const plan = computeEpisodicBackfillPlan(liveCtxNow?.chat, data?.stats ?? null, {
                windowSize: liveSettingsNow.episodicWindowSize,
            });
            cachedEpisodicInspectStats = { chatKey: reqChatKey, stats: data?.stats ?? null };
            cachedEpisodicBackfillPlan = { chatKey: reqChatKey, plan };
            setMemoryTabCount?.(Number(data?.stats?.activeEdges ?? activeMemoriesList.length));
            syncDrawerEpisodicPreflightUi(plan);
            modalEpisodic.render({
                stats: data?.stats ?? null,
                activeEdges: activeMemoriesList,
                supersededEdges: supersededMemoriesList,
                storyArcs: Array.isArray(data?.storyArcs) ? data.storyArcs : [],
                causalChains: (data?.causalChains && typeof data?.causalChains === 'object') ? data.causalChains : {},
                preflight: buildPreflightViewModel(plan),
                ...(effectiveStatusText ? { statusText: effectiveStatusText, statusTone: overrideStatusTone } : {}),
            });

            // Re-sync selected memory editor cleanly when not dirty (H2: never diverge molecules.js selectedEdgeId from loadedMemoryEdgeId)
            const targetId = switchedChat ? '' : String(selectEdgeId || loadedMemoryEdgeId || '').trim();
            if (switchedChat || !isMemoryDirty()) {
                if (targetId) {
                    const foundActive = activeMemoriesList.find(e => String(e?.edgeId ?? e?.edge_id ?? '') === targetId);
                    const foundSup = !foundActive
                        ? supersededMemoriesList.find(e => String(e?.edgeId ?? e?.edge_id ?? '') === targetId)
                        : null;
                    if (foundActive) {
                        loadMemoryEdgeIntoEditor(foundActive, { isSuperseded: false });
                    } else if (foundSup) {
                        loadMemoryEdgeIntoEditor(foundSup, { isSuperseded: true });
                    } else if (loadedMemoryEdgeId) {
                        resetMemoryEditorState();
                    }
                } else {
                    resetMemoryEditorState();
                }
            } else {
                modalEpisodic.setSelectedEdgeId?.(loadedMemoryEdgeId);
            }
        } catch (err) {
            if (!isModalClosed && reqSeq === episodicInspectSeq && getCurrentEpisodicChatKey() === reqChatKey) {
                modalEpisodic.setPreflight?.({ visible: false });
                modalEpisodic.setStatus(`Timeline inspect failed: ${err?.message || 'Unknown error'}`, 'error');
            }
        }
    }

    if (modalEpisodic) {
        modalEpisodic.memoryAutocomplete?.setOnSelect?.((item, ctxInfo) => {
            applyMemoryAutocompleteItem(item, ctxInfo);
        });
        syncWorkspaceTabsVisibility(settings.enableEpisodicMemory);
        if (cachedEpisodicInspectStats?.chatKey === getCurrentEpisodicChatKey() && cachedEpisodicInspectStats?.stats) {
            setMemoryTabCount?.(Number(cachedEpisodicInspectStats.stats.activeEdges ?? 0));
        }
        setActiveWorkspace?.(currentWorkspace);
        resetMemoryEditorState();

        if (modalEpisodic.modeSelectEl) {
            modalEpisodic.modeSelectEl.value = settings.episodicConsolidationMode;
            modalEpisodic.modeSelectEl.addEventListener?.('change', () => {
                const liveSettings = getSettings();
                const rawMode = String(modalEpisodic.modeSelectEl.value ?? '').trim().toLowerCase();
                liveSettings.episodicConsolidationMode = ALLOWED_CONSOLIDATION_MODES.has(rawMode)
                    ? rawMode
                    : DEFAULT_SETTINGS.episodicConsolidationMode;
                saveSettingsDebounced();
            });
        }
        modalEpisodic.setHandlers?.({
            onRefresh: () => {
                void refreshModalEpisodicInspector();
            },
            onSelectEdge: (edgeId, edgeObj, ev) => {
                if (!edgeId || edgeId === loadedMemoryEdgeId) return;
                const proceed = () => loadMemoryEdgeIntoEditor(edgeObj, { isSuperseded: Boolean(edgeObj?._isSuperseded) });
                if (isMemoryDirty()) {
                    openUnsavedGuard({
                        workspace: 'memory',
                        returnFocusTo: ev?.currentTarget || modalEpisodic.factInputEl,
                        onProceed: proceed,
                    });
                    return;
                }
                proceed();
            },
            onNewMemory: (ev) => {
                const proceed = () => resetMemoryEditorState({ focusFact: true });
                if (isMemoryDirty()) {
                    openUnsavedGuard({
                        workspace: 'memory',
                        returnFocusTo: ev?.currentTarget || modalEpisodic.newMemoryBtnEl,
                        onProceed: proceed,
                    });
                    return;
                }
                proceed();
            },
            onSaveMemory: () => {
                void saveActiveMemory();
            },
            onDeleteMemory: (edgeId, edgeObj, ev) => {
                if (!edgeId || isMemoryWriteBusy || isConsolidationRunning || isEpisodicBackfillRunning) return;
                const previewText = String(edgeObj?.factText ?? edgeObj?.fact_text ?? '').trim();
                const shortLabel = previewText.length > 64 ? `${previewText.slice(0, 61)}...` : (previewText || edgeId);
                openDeleteConfirm({
                    type: 'delete-memory',
                    message: `Permanently delete memory "${shortLabel}" from this chat branch?`,
                    returnFocusTo: ev?.currentTarget || modalEpisodic.deleteBtnEl,
                    onConfirm: async () => {
                        closeConfirmBar();
                        await executeDeleteMemoryEdge(edgeId);
                    },
                });
            },
            onRestore: (edgeId, _edgeObj, ev) => {
                if (!edgeId || isMemoryWriteBusy || isConsolidationRunning || isEpisodicBackfillRunning) return;
                const isTargetLoadedEdge = Boolean(loadedMemoryEdgeId && edgeId === loadedMemoryEdgeId);
                const proceedWith = (targetId) => {
                    if (!targetId) return;
                    void runRestoreMemoryEdge(targetId);
                };
                if (isMemoryDirty()) {
                    openUnsavedGuard({
                        workspace: 'memory',
                        returnFocusTo: ev?.currentTarget || modalEpisodic.editorSupersedeBtnEl,
                        onProceed: () => {
                            const resolvedTargetId = (isTargetLoadedEdge && loadedMemoryEdgeId) ? loadedMemoryEdgeId : edgeId;
                            if (!isTargetLoadedEdge) {
                                const stillExists = activeMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId)
                                    || supersededMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId);
                                if (!stillExists) {
                                    const msg = 'Timeline updated after save \u2014 please select the memory again.';
                                    modalEpisodic.setStatus?.(msg, 'neutral');
                                    notifyToast('info', msg);
                                    return;
                                }
                            }
                            proceedWith(resolvedTargetId);
                        },
                    });
                    return;
                }
                proceedWith(edgeId);
            },
            onOpenInLore: (entityName, ev) => {
                const matched = findVaultNoteMatchForEntity(entityName);
                if (!matched?.rel_path) return;
                const jumpToNote = async () => {
                    applyWorkspaceSwitch('lore', { refreshMemory: false });
                    await loadNoteIntoEditor(matched.rel_path, { preferredModeOverride: 'read' });
                };
                if (isMemoryDirty()) {
                    openUnsavedGuard({
                        workspace: 'memory',
                        returnFocusTo: ev?.currentTarget || modalEpisodic.openLoreBtnEl,
                        onProceed: jumpToNote,
                    });
                    return;
                }
                void jumpToNote();
            },
            onEditorInput: (reason) => {
                if (reason === 'visibility-changed') {
                    const draft = modalEpisodic.getMemoryDraft?.();
                    if (draft?.visibility === 'scene_local' && (!draft.knownBy || draft.knownBy.length === 0)) {
                        const lineage = extractChatLineageAndPresence(getStContext());
                        const present = Array.isArray(lineage.presentCharacters) ? lineage.presentCharacters : [];
                        if (present.length > 0) {
                            modalEpisodic.knownByEditor?.setValues?.(present);
                            modalEpisodic.syncVisibilityUi?.();
                        }
                    }
                }
                if (reason === 'subject-changed') {
                    syncMemoryOpenInLoreButton();
                }
                syncMemoryDirtyUi();
            },
            onKnownByQuery: (q, inputEl) => openMemoryAutocomplete(inputEl, q, 'knownBy'),
            onKnownByKeydown: (ev, inputEl) => handleMemoryAutocompleteKeydown(ev, inputEl),
            onKnownByBlur: (_ev, inputEl) => {
                const ac = modalEpisodic?.memoryAutocomplete;
                if (!ac?.isOpen?.() || ac.getAnchorInput?.() !== inputEl) return;
                setTimeout(() => {
                    if (!isModalClosed && ac.isOpen?.() && ac.getAnchorInput?.() === inputEl) {
                        ac.close({ restoreFocus: false });
                    }
                }, 120);
            },
            onSubjectQuery: (q, inputEl) => openMemoryAutocomplete(inputEl, q, 'subject'),
            onSubjectKeydown: (ev, inputEl) => handleMemoryAutocompleteKeydown(ev, inputEl),
            onSubjectBlur: (_ev, inputEl) => {
                const ac = modalEpisodic?.memoryAutocomplete;
                if (!ac?.isOpen?.() || ac.getAnchorInput?.() !== inputEl) return;
                setTimeout(() => {
                    if (!isModalClosed && ac.isOpen?.() && ac.getAnchorInput?.() === inputEl) {
                        ac.close({ restoreFocus: false });
                    }
                }, 120);
            },
            onCancelConsolidate: () => {
                if (cancelActiveConsolidation()) {
                    modalEpisodic.setStatus('Cancelling Memory Sleep...', 'warning');
                    setDrawerEpisodicStatus('Cancelling Memory Sleep...', 'warning');
                }
            },
            onBackfill: (ev) => {
                void promptEpisodicBackfillFromSurface({
                    surface: 'modal',
                    returnFocusTo: ev?.currentTarget || modalEpisodic.backfillBtnEl,
                    openConfirm: (opts) => modalEpisodic.openBackfillConfirm?.(opts),
                    isSurfaceOpen: () => !isModalClosed,
                    setStatus: (msg, state) => {
                        if (!isModalClosed) modalEpisodic.setStatus?.(msg, state);
                        setDrawerEpisodicStatus(msg, state);
                    },
                });
            },
            onCancelBackfill: () => {
                if (cancelActiveEpisodicBackfill()) {
                    modalEpisodic.setStatus('Cancelling episodic backfill...', 'warning');
                    setDrawerEpisodicStatus('Cancelling episodic backfill...', 'warning');
                }
            },
            onConsolidate: async (selectedMode) => {
                if (isConsolidationRunning || isEpisodicBackfillRunning) return;
                const entryWarn = getMemorySleepPausedWarning(getSettings());
                if (entryWarn) {
                    if (!isModalClosed) modalEpisodic.setStatus?.(entryWarn, 'warning');
                    setDrawerEpisodicStatus(entryWarn, 'warning');
                    notifyToast('warning', entryWarn);
                    syncModalEpisodicActionButtons();
                    return;
                }
                const expectedChatKey = getCurrentEpisodicChatKey();
                const isStillTargetChat = () => {
                    const s = getSettings();
                    return Boolean(
                        !extensionDisabled
                        && s.enabled
                        && s.enableEpisodicMemory
                        && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey),
                    );
                };
                const signal = startConsolidateAbortSignal();
                isConsolidationRunning = true;
                episodicStatusRequestSeq += 1;
                const targetVaultId = modalImportHooks.vaultId;
                syncConsolidationBusyUi(true, 'Running Memory Sleep on this chat\'s ledger...');
                try {
                    const data = await runMemorySleepConsolidation({
                        mode: selectedMode || getSettings().episodicConsolidationMode,
                        dryRun: false,
                        vaultId: targetVaultId,
                        onProgress: (msg) => {
                            if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
                        },
                        setStatus: (msg, state) => {
                            if (!isStillTargetChat()) return;
                            if (!isModalClosed) modalEpisodic.setStatus?.(msg, state);
                            setDrawerEpisodicStatus(msg, state);
                        },
                        signal,
                    });
                    if (!data || data.ok === false || data.skipped) {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                        if (!isModalClosed) {
                            await refreshModalEpisodicInspector();
                        }
                        return;
                    }
                    const updatedFiles = Array.isArray(data?.updatedFiles)
                        ? data.updatedFiles
                        : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
                    const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data);
                    const sameChatNow = isStillTargetChat();
                    if (sameChatNow) {
                        if (!isModalClosed) modalEpisodic.setStatus?.(doneMsg, doneTone);
                        setDrawerEpisodicStatus(doneMsg, doneTone);
                        notifyToast(doneTone === 'warning' ? 'warning' : 'success', doneMsg);
                    } else {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    }
                    if (hasModifiedConsolidationPages(data)) {
                        if (!isModalClosed) {
                            await reloadModalAll(targetVaultId);
                            if (
                                !isModalClosed
                                && loadedRelPath
                                && !isEditorDirty()
                                && currentNotes.some(n => n?.rel_path === loadedRelPath)
                            ) {
                                const modifiedSet = new Set(
                                    updatedFiles
                                        .map(f => String(typeof f === 'string' ? f : (f?.relPath ?? f?.rel_path ?? '')).trim())
                                        .filter(Boolean),
                                );
                                if (modifiedSet.size === 0 || modifiedSet.has(loadedRelPath)) {
                                    await loadNoteIntoEditor(loadedRelPath);
                                }
                            }
                        } else {
                            await refreshVaultDropdown();
                        }
                    }
                    if (!isModalClosed) {
                        await refreshModalEpisodicInspector(
                            sameChatNow
                                ? { statusText: doneMsg, statusTone: doneTone }
                                : {},
                        );
                    }
                    if (sameChatNow) {
                        void refreshEpisodicStatusReadout(getStContext(), {
                            skipPendingBatchRecovery: true,
                            preserveStatusText: doneMsg,
                            preserveStatusState: doneTone,
                        });
                    }
                } catch (err) {
                    const sameChatNow = isStillTargetChat();
                    if (isAbortError(err)) {
                        if (sameChatNow) {
                            episodicStatusRequestSeq += 1;
                            const cancelMsg = String(err?.message || '').includes('timeline changed')
                                ? 'Memory Sleep cancelled: chat timeline changed.'
                                : 'Memory Sleep cancelled.';
                            if (!isModalClosed) modalEpisodic.setStatus?.(cancelMsg, 'warning');
                            setDrawerEpisodicStatus(cancelMsg, 'warning');
                            notifyToast('info', cancelMsg);
                        } else {
                            resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                            if (!isModalClosed) {
                                await refreshModalEpisodicInspector();
                            }
                        }
                    } else if (sameChatNow) {
                        episodicStatusRequestSeq += 1;
                        const failMsg = `Memory Sleep failed: ${err?.message || 'Unknown error'}`;
                        if (!isModalClosed) modalEpisodic.setStatus?.(failMsg, 'error');
                        setDrawerEpisodicStatus(failMsg, 'error');
                        notifyToast('error', failMsg);
                    } else {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                        if (!isModalClosed) {
                            await refreshModalEpisodicInspector();
                        }
                    }
                } finally {
                    clearConsolidateAbortSignal(signal);
                    isConsolidationRunning = false;
                    syncConsolidationBusyUi(false);
                    syncModalEpisodicActionButtons();
                }
            },
            onSupersede: async (edgeId, _edgeObj, ev) => {
                if (!edgeId || isMemoryWriteBusy || isConsolidationRunning || isEpisodicBackfillRunning) return;
                const isTargetLoadedEdge = Boolean(loadedMemoryEdgeId && edgeId === loadedMemoryEdgeId);
                const executeSupersede = async (targetEdgeId) => {
                    if (!targetEdgeId) return;
                    const pauseErr = getEpisodicWorkspaceWriteError();
                    if (pauseErr) {
                        modalEpisodic.setStatus?.(pauseErr, 'warning');
                        notifyToast('warning', pauseErr);
                        return;
                    }
                    const ctx = getStContext();
                    const lineage = extractChatLineageAndPresence(ctx);
                    if (!hasActiveChatLineage(lineage)) return;
                    const activeChatKey = getChatLineageKey(lineage);
                    if (!inspectedChatKey || activeChatKey !== inspectedChatKey) {
                        modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
                        void refreshModalEpisodicInspector();
                        return;
                    }
                    const reqSeq = ++memoryWriteSeq;
                    isMemoryWriteBusy = true;
                    modalEpisodic.setBusy?.(true, 'Marking fact as superseded...', { operation: 'memory-write' });
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/episodic/edge/supersede`, {
                            method: 'POST',
                            headers: getRequestHeaders(),
                            body: JSON.stringify({
                                scopeKey: lineage.scopeKey,
                                mainChat: lineage.mainChat,
                                chatId: lineage.chatId,
                                chatIntegrity: lineage.chatIntegrity,
                                chatName: lineage.chatName,
                                headMesId: lineage.headMesId,
                                activeSwipes: lineage.activeSwipes,
                                messageHashes: lineage.messageHashes,
                                edgeId: targetEdgeId,
                                sourceMesId: Math.max(0, lineage.headMesId),
                                sourceSwipeId: lineage.activeSwipes[lineage.headMesId] ?? 0,
                                supersededAtTick: lineage.currentTick,
                                reason: 'manual',
                            }),
                        });
                        if (!resp?.ok) {
                            const rawText = await resp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(resp?.status, rawText, {
                                endpoint: '/episodic/edge/supersede',
                                pluginConnected: serverPluginAvailable,
                            }));
                        }
                        if (isModalClosed || reqSeq !== memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) return;
                        isMemoryWriteBusy = false;
                        modalEpisodic.setBusy?.(false);
                        notifyToast('info', 'Marked episodic fact as superseded.');
                        await refreshModalEpisodicInspector({
                            selectEdgeId: loadedMemoryEdgeId === targetEdgeId ? targetEdgeId : loadedMemoryEdgeId,
                        });
                        void refreshEpisodicStatusReadout(getStContext());
                    } catch (err) {
                        isMemoryWriteBusy = false;
                        modalEpisodic.setBusy?.(false);
                        if (!isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                            const failMsg = `Supersede failed: ${err?.message || 'Unknown error'}`;
                            modalEpisodic.setStatus?.(failMsg, 'error');
                            notifyToast('error', failMsg);
                        }
                    } finally {
                        if (isMemoryWriteBusy) {
                            isMemoryWriteBusy = false;
                            modalEpisodic.setBusy?.(false);
                        }
                        syncModalEpisodicActionButtons();
                    }
                };
                if (isMemoryDirty()) {
                    openUnsavedGuard({
                        workspace: 'memory',
                        returnFocusTo: ev?.currentTarget || modalEpisodic.editorSupersedeBtnEl,
                        onProceed: () => {
                            const resolvedTargetId = (isTargetLoadedEdge && loadedMemoryEdgeId) ? loadedMemoryEdgeId : edgeId;
                            if (!isTargetLoadedEdge) {
                                const stillExists = activeMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId)
                                    || supersededMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId);
                                if (!stillExists) {
                                    const msg = 'Timeline updated after save \u2014 please select the memory again.';
                                    modalEpisodic.setStatus?.(msg, 'neutral');
                                    notifyToast('info', msg);
                                    return;
                                }
                            }
                            void executeSupersede(resolvedTargetId);
                        },
                    });
                    return;
                }
                await executeSupersede(edgeId);
            },
        });
        activeModalEpisodicRefresh = (opts) => refreshModalEpisodicInspector(opts);
        activeModalEpisodicSectionSync = (enabledFlag) => {
            if (isModalClosed) return;
            syncWorkspaceTabsVisibility(enabledFlag);
            syncModalEpisodicActionButtons();
            if (currentWorkspace === 'memory') {
                void refreshModalEpisodicInspector();
            }
        };
        activeModalEpisodicPreflightSync = (vm) => {
            if (isModalClosed) return;
            modalEpisodic.setPreflight?.(vm);
        };
        activeModalEpisodicBusySync = (busy, msg, opts) => {
            modalEpisodic.setBusy?.(busy, msg, opts);
            syncModalEpisodicActionButtons();
        };
        syncModalEpisodicActionButtons();
        if (cachedEpisodicBackfillPlan?.chatKey === getCurrentEpisodicChatKey()) {
            modalEpisodic.setPreflight?.(buildPreflightViewModel(cachedEpisodicBackfillPlan.plan));
        }
        if (isEpisodicBackfillRunning) {
            modalEpisodic.setBusy?.(true, activeBackfillBusyMessage || 'Backfilling earlier messages...', { operation: 'backfill' });
        } else if (isConsolidationRunning) {
            modalEpisodic.setBusy?.(true, activeConsolidationBusyMessage || 'Running Memory Sleep...', { operation: 'consolidate' });
        }
    }

    activeModalConsolidationSync = async ({ updatedFiles = [] } = {}) => {
        if (isModalClosed) return;
        await reloadModalAll(currentVaultId);
        if (
            !isModalClosed
            && loadedRelPath
            && !isEditorDirty()
            && currentNotes.some(n => n?.rel_path === loadedRelPath)
        ) {
            const modifiedSet = new Set(
                (Array.isArray(updatedFiles) ? updatedFiles : [])
                    .map(f => String(typeof f === 'string' ? f : (f?.relPath ?? f?.rel_path ?? '')).trim())
                    .filter(Boolean),
            );
            if (modifiedSet.size === 0 || modifiedSet.has(loadedRelPath)) {
                await loadNoteIntoEditor(loadedRelPath);
            }
        }
    };

    syncRawYamlWarningUi();
    refreshIdeTelemetryAndJumper(activeParsed);
    setWorkbenchMode(currentEditorMode, { persist: false });
    syncDirtyBadge();
    syncModalActionStates();
    refreshModalContextBanner(context);
    refreshCompilerUi();

    let modalCleanedUp = false;
    const cleanupModalSession = () => {
        if (modalCleanedUp) return;
        modalCleanedUp = true;
        isModalClosed = true;
        noteLoadSeq += 1;
        episodicInspectSeq += 1;
        memoryWriteSeq += 1;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        modalEpisodic?.memoryAutocomplete?.close?.({ restoreFocus: false });
        document?.removeEventListener?.('pointerdown', onMenuOutsidePointerDown, true);
        if (typeof window !== 'undefined') {
            window.removeEventListener?.('resize', onMenuWindowResize);
        }
        closeConfirmBar({ restoreFocus: false });
        backfillPromptSeq += 1;
        modalEpisodic?.closeBackfillConfirm?.({ restoreFocus: false });
        stopIndexingPoll();
        if (filterDebounceTimer) {
            clearTimeout(filterDebounceTimer);
            filterDebounceTimer = null;
        }
        cancelPendingBodySearch();
        if (modalFocusSessionSeq === modalSessionId) {
            activeModalRefreshBanner = null;
            activeModalCompilerRefs = null;
            activeModalEpisodicRefresh = null;
            activeModalEpisodicBusySync = null;
            activeModalEpisodicSectionSync = null;
            activeModalEpisodicPreflightSync = null;
            activeModalConsolidationSync = null;
            restoreModalOpenerFocus(openerEl, modalSessionId);
        }
    };

    const popupOptions = {
        wide: true,
        large: true,
        okButton: 'Close',
        cancelButton: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        defaultResult: null,
        onOpen: () => {
            if (isModalClosed || modalFocusSessionSeq !== modalSessionId) return;
            if (
                typeof globalThis.matchMedia === 'function'
                && globalThis.matchMedia('(pointer: fine) and (min-width: 768px)').matches
            ) {
                if (currentWorkspace === 'memory') {
                    modalEpisodic?.filterInputEl?.focus?.();
                } else {
                    filterInput?.focus?.();
                }
            }
            void reloadModalAll(currentVaultId).then(() => {
                if (!isModalClosed) syncMemoryOpenInLoreButton();
            });
            refreshCompilerUi();
            if (currentWorkspace === 'memory') {
                void refreshModalEpisodicInspector();
            }
        },
        onClosing: (popupArg) => {
            if (popupArg) {
                activePopup = popupArg;
            }
            if (bypassClosingGuard || !isWorkspaceDirty()) {
                return true;
            }
            const focusTarget = currentWorkspace === 'memory'
                ? modalEpisodic?.factInputEl
                : (currentEditorMode === 'raw'
                    ? noteContentEl
                    : (currentEditorMode === 'edit' ? bodyEditorEl : modeBarRes?.buttons?.read));
            openUnsavedGuard({
                workspace: currentWorkspace,
                closeMode: true,
                returnFocusTo: focusTarget,
                onProceed: async () => {
                    bypassClosingGuard = true;
                    try {
                        await activePopup?.completeCancelled?.();
                    } finally {
                        bypassClosingGuard = false;
                    }
                },
            });
            return false;
        },
        onClose: () => {
            cleanupModalSession();
        },
    };

    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    try {
        if (typeof context?.Popup === 'function') {
            activePopup = new context.Popup(modalEl, textType, '', popupOptions);
            bindDialogBackdropClose(activePopup);
            await activePopup.show();
        } else {
            await context.callGenericPopup(modalEl, textType, '', popupOptions);
        }
    } finally {
        cleanupModalSession();
    }
}

export function resolveExtensionTemplateDir(metaUrl = import.meta.url) {
    try {
        const pathname = decodeURIComponent(new URL(String(metaUrl || '')).pathname);
        const match = pathname.match(/\/scripts\/extensions\/(.+)\/[^/]+$/);
        if (match && match[1]) {
            return match[1];
        }
    } catch {
        // Fallback for non-browser / mock test environments.
    }
    return 'third-party/ravenvault';
}

function syncMasterEnabledUi(enabled = Boolean(extension_settings?.[EXTENSION_NAME]?.enabled)) {
    const isEnabled = Boolean(enabled);

    const drawerCheckbox = getById('ravenvault_enabled');
    if (drawerCheckbox) {
        drawerCheckbox.checked = isEnabled;
    }

    const modalCheckbox = getById('ravenvault_modal_enabled');
    if (modalCheckbox) {
        modalCheckbox.checked = isEnabled;
    }

    if (extension_settings?.[EXTENSION_NAME]) {
        refreshTargetIndicators(getContext());
    }

    const wandBadge = getById('ravenvault_wand_badge');
    if (wandBadge) {
        if (!serverPluginAvailable) {
            const isMp = nimoWalkthroughVariant === 'nimo_multiplayer';
            const isNimoBranch = nimoWalkthroughVariant === 'nimo_branch';
            const isLegacyPlugin = nimoWalkthroughVariant === 'legacy_plugin';
            const offlineTone = isMp ? 'neutral' : 'warn';
            wandBadge.textContent = isMp ? 'PAUSED' : (isLegacyPlugin ? 'UPDATE' : 'SETUP');
            wandBadge.classList?.toggle?.('is-enabled', false);
            wandBadge.classList?.toggle?.('is-setup', !isMp);
            wandBadge.setAttribute?.('data-tone', offlineTone);
            if (wandBadge.dataset) wandBadge.dataset.tone = offlineTone;
            wandBadge.setAttribute?.('aria-pressed', 'false');
            wandBadge.title = isMp
                ? 'RavenVault is paused on NimoTavern Multiplayer'
                : (isNimoBranch
                    ? 'Switch RavenVault to the nimo branch (click for setup guide)'
                    : (isLegacyPlugin
                        ? LEGACY_PLUGIN_UPGRADE_NOTICE
                        : 'Server Plugin setup needed (click for quick walkthrough)'));
            return;
        }
        const tone = isEnabled ? 'ready' : 'neutral';
        wandBadge.textContent = isEnabled ? 'ON' : 'OFF';
        wandBadge.classList?.toggle?.('is-setup', false);
        wandBadge.classList?.toggle?.('is-enabled', isEnabled);
        wandBadge.setAttribute?.('data-tone', tone);
        if (wandBadge.dataset) wandBadge.dataset.tone = tone;
        wandBadge.setAttribute?.('aria-pressed', isEnabled ? 'true' : 'false');
        wandBadge.title = isEnabled
            ? 'RavenVault is ON (click to disable)'
            : 'RavenVault is OFF (click to enable)';
    }
}

function setMasterEnabled(nextEnabled, { toast = false } = {}) {
    const settings = getSettings();
    const normalized = Boolean(nextEnabled);
    settings.enabled = normalized;
    if (!normalized) {
        abortAllEpisodicWork();
        cachedEpisodicInspectStats = null;
        cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        clearPromptAndUi({ clearUi: false });
        if (settings.enableEpisodicMemory) {
            setDrawerEpisodicStatus('Episodic memory paused.', 'neutral');
        }
    }
    syncMasterEnabledUi(normalized);
    syncAgentFunctionTools();
    saveSettingsDebounced();
    if (typeof activeModalEpisodicRefresh === 'function') {
        void activeModalEpisodicRefresh();
    }
    if (normalized && settings.enableEpisodicMemory && !extensionDisabled) {
        void refreshEpisodicStatusReadout(getStContext());
    }
    if (toast) {
        notifyToast('info', normalized ? 'RavenVault enabled.' : 'RavenVault disabled.');
    }
    return normalized;
}

function unmountWandMenuButton() {
    const existing = getById('ravenvault_wand_container');
    if (typeof existing?.remove === 'function') {
        existing.remove();
    }
}

function mountWandMenuButton() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return;
    }
    unmountWandMenuButton();

    const dataBankContainer = getById('data_bank_wand_container');
    const extensionsMenu = getById('extensionsMenu');
    if (!dataBankContainer && !extensionsMenu) return;

    const container = document.createElement('div');
    if (typeof container?.appendChild !== 'function') return;
    container.id = 'ravenvault_wand_container';
    container.className = 'extension_container';

    const wandRow = document.createElement('div');
    wandRow.className = 'list-group-item flex-container flexGap5 alignItemsCenter ravenvault-wand-row';

    const wandBtn = document.createElement('button');
    wandBtn.id = 'ravenvault_wand_button';
    wandBtn.type = 'button';
    wandBtn.className = 'ravenvault-wand-trigger';
    wandBtn.title = 'Open RavenVault Manager (Markdown Wiki-RAG)';

    const iconEl = document.createElement('span');
    iconEl.className = 'fa-fw fa-solid fa-feather-pointed extensionsMenuExtensionButton';
    iconEl.setAttribute?.('aria-hidden', 'true');

    const labelEl = document.createElement('span');
    labelEl.className = 'ravenvault-wand-label';
    labelEl.textContent = 'Open RavenVault';

    const badgeBtn = document.createElement('button');
    badgeBtn.id = 'ravenvault_wand_badge';
    badgeBtn.type = 'button';
    badgeBtn.className = 'ravenvault-wand-badge';
    badgeBtn.setAttribute?.('aria-label', 'Toggle RavenVault');
    badgeBtn.addEventListener?.('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!serverPluginAvailable) {
            await openVaultManagerModal({ returnFocusTo: badgeBtn });
            return;
        }
        setMasterEnabled(!getSettings().enabled, { toast: true });
    });

    wandBtn.appendChild(iconEl);
    wandBtn.appendChild(labelEl);
    const shouldWandAutoOpenMemory = () => Boolean(
        canUseEpisodicMemory()
        && isEpisodicActiveInUi(getSettings())
        && computeIsNullLibrary(),
    );
    wandBtn.addEventListener?.('click', async () => {
        await openVaultManagerModal({
            openEpisodicInspector: shouldWandAutoOpenMemory(),
            returnFocusTo: wandBtn,
        });
    });

    wandRow.appendChild(wandBtn);
    wandRow.appendChild(badgeBtn);
    wandRow.addEventListener?.('click', async (ev) => {
        if (ev.target === wandRow) {
            await openVaultManagerModal({
                openEpisodicInspector: shouldWandAutoOpenMemory(),
                returnFocusTo: wandBtn,
            });
        }
    });
    container.appendChild(wandRow);

    if (typeof dataBankContainer?.insertAdjacentElement === 'function') {
        dataBankContainer.insertAdjacentElement('afterend', container);
    } else if (typeof extensionsMenu?.appendChild === 'function') {
        extensionsMenu.appendChild(container);
    }

    syncMasterEnabledUi(getSettings().enabled);
}

export async function onDisable() {
    extensionDisabled = true;
    initialized = false;
    resetActiveGenerationMeta();
    detachRegisteredEventListeners();
    if (typeof activeTooltipCleanup === 'function') {
        activeTooltipCleanup();
        activeTooltipCleanup = null;
    }
    cancelActiveCompilation();
    abortAllEpisodicWork();
    cachedEpisodicInspectStats = null;
    cachedEpisodicBackfillPlan = null;
    drawerBackfillConfirmRefs = null;
    pendingDrawerBackfillConfirm = null;
    syncDrawerEpisodicPreflightUi(null);
    episodicTurnCountsByChat.clear();
    episodicPendingBatchByChat.clear();
    pendingPostDeleteBatchChats.clear();
    if (!isConsolidationRunning) {
        syncConsolidationBusyUi(false);
    }
    clearPromptAndUi({ clearUi: false });
    unregisterAgentFunctionTools();
    unmountWandMenuButton();
}

export async function onClean() {
    resetActiveGenerationMeta();
    cancelActiveCompilation();
    abortAllEpisodicWork();
    cachedEpisodicInspectStats = null;
    cachedEpisodicBackfillPlan = null;
    drawerBackfillConfirmRefs = null;
    pendingDrawerBackfillConfirm = null;
    syncDrawerEpisodicPreflightUi(null);
    episodicTurnCountsByChat.clear();
    episodicPendingBatchByChat.clear();
    pendingPostDeleteBatchChats.clear();
    if (!isConsolidationRunning) {
        syncConsolidationBusyUi(false);
    }
    clearPromptAndUi({ clearUi: true });
    unregisterAgentFunctionTools();
    delete extension_settings[EXTENSION_NAME];
    delete extension_settings[LEGACY_EXTENSION_NAME];
    detectedNimoClient = false;
    nimoWalkthroughVariant = 'self_hosted';
    hydratedWalkthroughVariant = 'self_hosted';
    prevActiveOverridesCount = 0;
    hasSyncedInitialOverrides = false;
    pinnedSummaryRequestSeq += 1;
    episodicStatusRequestSeq += 1;
    cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
    syncPinnedContextNoticeEl(
        getById('ravenvault_pinned_context_notice'),
        cachedDrawerPinnedSummary,
        getStContext(),
    );
    syncMasterEnabledUi(false);
    const agentToolsEl = getById('ravenvault_agent_tools');
    if (agentToolsEl) {
        agentToolsEl.checked = false;
    }
    const episodicEnabledEl = getById('ravenvault_episodic_enabled');
    if (episodicEnabledEl) {
        episodicEnabledEl.checked = false;
    }
    const worldDirectorEl = getById('ravenvault_world_director');
    if (worldDirectorEl) {
        worldDirectorEl.checked = false;
    }
    setElementHidden(getById('ravenvault_episodic_card_actions'), true);
    setElementHidden(getById('ravenvault_episodic_box'), true);
    const episodicWindowEl = getById('ravenvault_episodic_window');
    if (episodicWindowEl) {
        episodicWindowEl.value = String(DEFAULT_SETTINGS.episodicWindowSize);
    }
    const episodicIntervalEl = getById('ravenvault_episodic_extract_interval');
    if (episodicIntervalEl) {
        episodicIntervalEl.value = String(DEFAULT_SETTINGS.episodicExtractInterval);
    }
    const episodicBudgetEl = getById('ravenvault_episodic_budget_pct');
    if (episodicBudgetEl) {
        episodicBudgetEl.value = String(DEFAULT_SETTINGS.episodicBudgetPct);
    }
    const episodicAutoSleepEl = getById('ravenvault_episodic_auto_sleep_turns');
    if (episodicAutoSleepEl) {
        episodicAutoSleepEl.value = String(DEFAULT_SETTINGS.episodicAutoConsolidateTurns);
    }
    setDrawerEpisodicStatus('Off by default \u00B7 Tracks scene facts and plot threads per chat.', 'neutral');
    const targetEl = getById('ravenvault_target_indicator');
    setTargetIndicatorDisplay(targetEl, 'Paused', 'neutral');
    syncLibraryStateUi(DEFAULT_SETTINGS);
    const context = getContext();
    if (setChatVaultOverride(context, '')) {
        if (typeof context.saveMetadata === 'function') {
            await context.saveMetadata();
        }
    }
    saveSettingsDebounced();
}

function hydrateDrawerSharedSections() {
    if (!hasFullDom()) {
        return { walkthroughHydrated: false };
    }
    let walkthroughHydrated = false;

    const existingWalkthrough = getById('ravenvault_setup_walkthrough');
    if (existingWalkthrough && typeof existingWalkthrough.replaceWith === 'function') {
        const walkthroughView = createWalkthroughView(document, {
            mode: 'drawer',
            variant: nimoWalkthroughVariant,
            detail: serverPluginLastError,
            onCopy: (snippet, btn) => {
                void copyTextToClipboard(snippet, btn);
            },
        });
        if (walkthroughView.root) {
            existingWalkthrough.replaceWith(walkthroughView.root);
            hydratedWalkthroughVariant = nimoWalkthroughVariant;
            walkthroughHydrated = true;
        }
    }

    const existingOnboarding = getById('ravenvault_empty_onboarding');
    if (existingOnboarding && typeof existingOnboarding.replaceWith === 'function') {
        const onboardingCard = createOnboardingCard(document, {
            id: 'ravenvault_empty_onboarding',
            title: 'Your RavenVault is ready \u2014 add your first lore',
            description: 'Import existing Markdown notes, a Markdown or Obsidian folder, or a SillyTavern Lorebook (instant, no AI calls), or open Vault Manager to create a blank vault.',
            actions: [
                {
                    id: 'ravenvault_onboarding_import_md_btn',
                    label: 'Import Notes & Docs',
                    icon: 'fa-file-import',
                    variant: 'primary',
                    size: 'sm',
                    title: 'Import one or more .md, .txt, .pdf, .docx, or .epub files into your vault (instant, no AI calls)',
                    onClick: () => getById('ravenvault_import_md')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_import_folder_btn',
                    label: 'Import Markdown Folder',
                    icon: 'fa-folder-open',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Import a Markdown or Obsidian world lore folder (.md and .txt) while preserving subfolders',
                    onClick: () => getById('ravenvault_import_folder')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_import_lorebook_btn',
                    label: 'Import Lorebook .json',
                    icon: 'fa-book',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Convert one or more SillyTavern Lorebook .json files into cross-linked Markdown notes (instant, no AI calls)',
                    onClick: () => getById('ravenvault_import_lorebook')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_import_active_wi_btn',
                    label: 'Import Character World Info',
                    icon: 'fa-book-atlas',
                    variant: 'secondary',
                    size: 'sm',
                    title: "Import Active Character's Bound World Info or Character Book",
                    onClick: () => getById('ravenvault_import_active_wi')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_manage_btn',
                    label: 'Open Vault Manager / Create Blank Vault',
                    icon: 'fa-folder-tree',
                    variant: 'secondary',
                    placement: 'secondary',
                    size: 'sm',
                    title: 'Open RavenVault Manager to create a blank vault or write your first Markdown note',
                    onClick: (ev) => {
                        pendingManageTriggerEl = ev?.currentTarget || getById('ravenvault_onboarding_manage_btn');
                        getById('ravenvault_manage_btn')?.click?.();
                    },
                },
            ],
        });
        if (onboardingCard.root) {
            setElementHidden(onboardingCard.root, !computeIsNullLibrary(), '');
            existingOnboarding.replaceWith(onboardingCard.root);
        }
    }

    const existingPreview = getById('ravenvault_last_preview');
    if (existingPreview && typeof existingPreview.replaceWith === 'function') {
        const previewView = createRetrievalPreview(document, {
            id: 'ravenvault_last_preview',
            rows: 3,
        });
        if (previewView.root) {
            existingPreview.replaceWith(previewView.root);
        }
    }

    const importSlotEl = getById('ravenvault_drawer_import_slot');
    if (importSlotEl && typeof importSlotEl.replaceChildren === 'function') {
        const importToolbar = createImportToolbar(document, { layout: 'grid' });
        if (importToolbar.root) {
            importSlotEl.replaceChildren(importToolbar.root);
        }
    }

    const existingCompilerCard = getById('ravenvault_compiler_card');
    if (existingCompilerCard && typeof existingCompilerCard.replaceWith === 'function') {
        const compilerSection = createCompilerSection(document, {
            layout: 'card',
            showTitle: false,
            defaultApiUrl: DEFAULT_SETTINGS.compilerApiUrl,
        });
        if (compilerSection.root) {
            existingCompilerCard.replaceWith(compilerSection.root);
        }
    }

    const existingDrawerEpisodicActivity = getById('ravenvault_drawer_episodic_activity');
    if (existingDrawerEpisodicActivity && typeof existingDrawerEpisodicActivity.replaceWith === 'function') {
        const activityEl = createStatusLine(document, {
            id: 'ravenvault_drawer_episodic_activity',
            strip: true,
            busy: true,
            hidden: true,
        });
        if (activityEl) {
            existingDrawerEpisodicActivity.replaceWith(activityEl);
        }
    }

    const existingDrawerBackfillConfirm = getById('ravenvault_drawer_backfill_confirm');
    if (existingDrawerBackfillConfirm && typeof existingDrawerBackfillConfirm.replaceWith === 'function') {
        const confirmRes = createConfirmBar(document, {
            id: 'ravenvault_drawer_backfill_confirm',
            messageId: 'ravenvault_drawer_backfill_confirm_msg',
            className: 'ravenvault-inline-confirm-bar',
            tone: 'accent',
            actions: [
                {
                    id: 'ravenvault_drawer_backfill_confirm_yes_btn',
                    label: 'Start Backfill',
                    icon: 'fa-play',
                    variant: 'primary',
                    size: 'xs',
                    title: 'Start chronological episodic backfill now',
                    onClick: async () => {
                        const action = pendingDrawerBackfillConfirm;
                        closeDrawerBackfillConfirm({ restoreFocus: false });
                        if (typeof action?.onConfirm === 'function') {
                            await action.onConfirm();
                        }
                    },
                },
                {
                    id: 'ravenvault_drawer_backfill_confirm_no_btn',
                    label: 'Cancel',
                    variant: 'secondary',
                    size: 'xs',
                    title: 'Keep existing timeline without running backfill',
                    onClick: () => {
                        closeDrawerBackfillConfirm({ restoreFocus: true });
                    },
                },
            ],
        });
        if (confirmRes.root) {
            confirmRes.root.addEventListener?.('keydown', (ev) => {
                if (ev?.key === 'Escape' && isDrawerBackfillConfirmOpen()) {
                    ev?.preventDefault?.();
                    ev?.stopPropagation?.();
                    closeDrawerBackfillConfirm({ restoreFocus: true });
                }
            });
            existingDrawerBackfillConfirm.replaceWith(confirmRes.root);
            drawerBackfillConfirmRefs = confirmRes;
        }
    }

    return { walkthroughHydrated };
}

let activeTooltipCleanup = null;

function bindDrawerInfoTooltips() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (typeof activeTooltipCleanup === 'function') {
        activeTooltipCleanup();
        activeTooltipCleanup = null;
    }

    const root = document.querySelector?.('.ravenvault-settings');
    const tooltipEl = getById('ravenvault_tooltip');
    if (!root || !tooltipEl || typeof root.addEventListener !== 'function') return;

    let activeTrigger = null;
    let pinnedTrigger = null;
    let hideTimer = null;

    const clearHideTimer = () => {
        if (hideTimer !== null) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    };

    const positionTooltip = (trigger) => {
        if (!trigger || typeof trigger.getBoundingClientRect !== 'function' || typeof tooltipEl.getBoundingClientRect !== 'function') {
            return;
        }
        const tRect = trigger.getBoundingClientRect();
        const tipRect = tooltipEl.getBoundingClientRect();
        const vw = window.innerWidth || 1024;
        const vh = window.innerHeight || 768;
        const gap = 6;
        const pad = 8;

        let left = tRect.left + (tRect.width / 2) - (tipRect.width / 2);
        left = Math.max(pad, Math.min(left, vw - tipRect.width - pad));

        let top = tRect.top - tipRect.height - gap;
        if (top < pad) {
            top = Math.min(tRect.bottom + gap, vh - tipRect.height - pad);
        }

        if (tooltipEl.style) {
            tooltipEl.style.left = `${Math.round(left)}px`;
            tooltipEl.style.top = `${Math.round(Math.max(pad, top))}px`;
        }
    };

    const hideTooltip = () => {
        clearHideTimer();
        if (activeTrigger) {
            activeTrigger.removeAttribute?.('aria-describedby');
            activeTrigger.setAttribute?.('aria-expanded', 'false');
        }
        activeTrigger = null;
        pinnedTrigger = null;
        try {
            if (typeof tooltipEl.hidePopover === 'function' && tooltipEl.matches?.(':popover-open')) {
                tooltipEl.hidePopover();
            }
        } catch {
            // ignore popover API errors in older browsers or mocks
        }
        setElementHidden(tooltipEl, true);
    };

    const showTooltip = (trigger, { pin = false } = {}) => {
        const text = String(trigger?.getAttribute?.('data-tooltip') ?? '').trim();
        if (!text) return;
        clearHideTimer();
        if (activeTrigger && activeTrigger !== trigger) {
            activeTrigger.removeAttribute?.('aria-describedby');
            activeTrigger.setAttribute?.('aria-expanded', 'false');
        }
        activeTrigger = trigger;
        if (pin) {
            pinnedTrigger = trigger;
        }
        tooltipEl.textContent = text;
        trigger.setAttribute?.('aria-describedby', 'ravenvault_tooltip');
        trigger.setAttribute?.('aria-expanded', pin ? 'true' : 'false');
        setElementHidden(tooltipEl, false);
        try {
            if (typeof tooltipEl.showPopover === 'function' && !tooltipEl.matches?.(':popover-open')) {
                tooltipEl.showPopover();
            }
        } catch {
            // fallback uses fixed positioning + [hidden]=false
        }
        positionTooltip(trigger);
    };

    const scheduleHide = () => {
        clearHideTimer();
        if (pinnedTrigger) return;
        hideTimer = setTimeout(() => {
            hideTimer = null;
            if (!pinnedTrigger) hideTooltip();
        }, 120);
    };

    const findTipTrigger = (target) => target?.closest?.('.ravenvault-info-tip') || null;

    const onPointerOver = (ev) => {
        if (ev?.pointerType === 'touch') return;
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        if (pinnedTrigger && pinnedTrigger !== trigger) {
            pinnedTrigger = null;
        }
        showTooltip(trigger, { pin: Boolean(pinnedTrigger === trigger) });
    };

    const onPointerOut = (ev) => {
        if (ev?.pointerType === 'touch') return;
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        const next = ev?.relatedTarget;
        if (next && (trigger.contains?.(next) || tooltipEl.contains?.(next))) return;
        scheduleHide();
    };

    const onTooltipEnter = (ev) => {
        if (ev?.pointerType === 'touch') return;
        clearHideTimer();
    };

    const onTooltipLeave = (ev) => {
        if (ev?.pointerType === 'touch') return;
        const next = ev?.relatedTarget;
        if (next && activeTrigger?.contains?.(next)) return;
        scheduleHide();
    };

    const onFocusIn = (ev) => {
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        showTooltip(trigger, { pin: Boolean(pinnedTrigger === trigger) });
    };

    const onFocusOut = (ev) => {
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        if (pinnedTrigger === trigger) return;
        scheduleHide();
    };

    const onClick = (ev) => {
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        if (pinnedTrigger === trigger) {
            hideTooltip();
        } else {
            showTooltip(trigger, { pin: true });
        }
    };

    const onDocPointerDown = (ev) => {
        if (!activeTrigger) return;
        const target = ev?.target;
        if (target && (activeTrigger.contains?.(target) || tooltipEl.contains?.(target))) return;
        hideTooltip();
    };

    const onDocKeyDown = (ev) => {
        if (ev?.key === 'Escape' && activeTrigger) {
            hideTooltip();
            ev?.stopPropagation?.();
        }
    };

    const onViewportChange = () => {
        if (!activeTrigger) return;
        if (typeof activeTrigger.getBoundingClientRect !== 'function') {
            hideTooltip();
            return;
        }
        const rect = activeTrigger.getBoundingClientRect();
        const vh = window.innerHeight || 768;
        if ((rect.width === 0 && rect.height === 0) || rect.bottom < 0 || rect.top > vh) {
            hideTooltip();
        } else {
            positionTooltip(activeTrigger);
        }
    };

    root.addEventListener('pointerover', onPointerOver);
    root.addEventListener('pointerout', onPointerOut);
    root.addEventListener('focusin', onFocusIn);
    root.addEventListener('focusout', onFocusOut);
    root.addEventListener('click', onClick);
    tooltipEl.addEventListener?.('pointerenter', onTooltipEnter);
    tooltipEl.addEventListener?.('pointerleave', onTooltipLeave);
    document.addEventListener?.('pointerdown', onDocPointerDown, true);
    document.addEventListener?.('keydown', onDocKeyDown, true);
    window.addEventListener?.('scroll', onViewportChange, true);
    window.addEventListener?.('resize', onViewportChange);

    activeTooltipCleanup = () => {
        hideTooltip();
        root.removeEventListener?.('pointerover', onPointerOver);
        root.removeEventListener?.('pointerout', onPointerOut);
        root.removeEventListener?.('focusin', onFocusIn);
        root.removeEventListener?.('focusout', onFocusOut);
        root.removeEventListener?.('click', onClick);
        tooltipEl.removeEventListener?.('pointerenter', onTooltipEnter);
        tooltipEl.removeEventListener?.('pointerleave', onTooltipLeave);
        document.removeEventListener?.('pointerdown', onDocPointerDown, true);
        document.removeEventListener?.('keydown', onDocKeyDown, true);
        window.removeEventListener?.('scroll', onViewportChange, true);
        window.removeEventListener?.('resize', onViewportChange);
    };
}

let pendingManageTriggerEl = null;

export async function init() {
    if (initialized) return;
    initialized = true;
    extensionDisabled = false;
    resetActiveGenerationMeta();
    detachRegisteredEventListeners();

    const settings = getSettings();
    try {
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
            document.querySelector('.ravenvault-settings')?.remove?.();
        }
        const html = await renderExtensionTemplateAsync(resolveExtensionTemplateDir(), 'settings');
        $('#extensions_settings2').append(html);
        const { walkthroughHydrated } = hydrateDrawerSharedSections();
        bindDrawerInfoTooltips();
        mountWandMenuButton();

        $('#ravenvault_enabled').prop('checked', Boolean(settings.enabled)).on('input', function () {
            setMasterEnabled(Boolean($(this).prop('checked')));
        });

        $('#ravenvault_vault_id').on('change', function () {
            const val = String($(this).val() || 'none');
            settings.globalVaultId = val;
            settings.vaultId = val;
            saveSettingsDebounced();
            refreshScopeControls(getContext());
        });

        $('#ravenvault_scope_vault_id').on('change', function () {
            const context = getContext();
            const val = String($(this).val() || 'none');
            if (context?.groupId) {
                const gid = String(context.groupId);
                if (!val || val === 'none') {
                    delete settings.groupVaults[gid];
                } else {
                    settings.groupVaults[gid] = val;
                }
                saveSettingsDebounced();
            } else {
                const avatar = getActiveCharacterAvatar(context);
                if (!avatar) return;
                if (!val || val === 'none') {
                    delete settings.characterVaults[avatar];
                } else {
                    settings.characterVaults[avatar] = val;
                }
                saveSettingsDebounced();
            }
            refreshScopeControls(context);
        });

        $('#ravenvault_chat_vault_id').on('change', async function () {
            const context = getContext();
            if (!context?.chatMetadata) return;
            const val = String($(this).val() ?? '').trim();
            setChatVaultOverride(context, val);
            if (typeof context.saveMetadata === 'function') {
                await context.saveMetadata();
            }
            refreshScopeControls(context);
        });

        $('#ravenvault_manage_btn').on('click', async () => {
            const manageBtn = pendingManageTriggerEl || getById('ravenvault_manage_btn');
            pendingManageTriggerEl = null;
            if (!serverPluginAvailable && manageBtn) {
                if ('disabled' in manageBtn) manageBtn.disabled = true;
                manageBtn.setAttribute?.('aria-busy', 'true');
                defaultDrawerSetStatus('Checking RavenVault Server Plugin connection...', 'neutral');
            }
            try {
                await openVaultManagerModal({ returnFocusTo: manageBtn });
            } finally {
                if (manageBtn) {
                    if ('disabled' in manageBtn) manageBtn.disabled = false;
                    manageBtn.setAttribute?.('aria-busy', 'false');
                }
            }
        });

        $('#ravenvault_empty_vault_import_btn').on('click', () => {
            getById('ravenvault_import_md')?.click?.();
        });

        $('#ravenvault_empty_vault_manage_btn').on('click', (ev) => {
            pendingManageTriggerEl = ev?.currentTarget || getById('ravenvault_empty_vault_manage_btn');
            getById('ravenvault_manage_btn')?.click?.();
        });

        $('#ravenvault_clear_external_path_btn').on('click', async () => {
            const clearBtn = getById('ravenvault_clear_external_path_btn');
            if (clearBtn && 'disabled' in clearBtn) clearBtn.disabled = true;
            clearBtn?.setAttribute?.('aria-busy', 'true');
            defaultDrawerSetStatus('Clearing external folder override...', 'neutral');
            try {
                settings.externalPath = '';
                saveSettingsDebounced();
                await refreshVaultDropdown();
                notifyToast('info', 'Cleared external folder override.');
            } finally {
                if (clearBtn && 'disabled' in clearBtn) clearBtn.disabled = false;
                clearBtn?.setAttribute?.('aria-busy', 'false');
            }
        });

        $('#ravenvault_mode').val(settings.characterMode).on('change', function () {
            settings.characterMode = String($(this).val() || 'character');
            saveSettingsDebounced();
        });

        $('#ravenvault_embedder_mode').val(getEffectiveEmbedderMode(settings)).on('change', function () {
            const rawMode = String($(this).val() || '').trim().toLowerCase();
            settings.embedderMode = ALLOWED_EMBEDDER_MODES.has(rawMode)
                ? rawMode
                : DEFAULT_SETTINGS.embedderMode;
            syncEmbedderModeSelectUi(settings);
            saveSettingsDebounced();
        });
        syncEmbedderModeSelectUi(settings);

        $('#ravenvault_embedder_api_url').val(settings.embedderApiUrl).on('input', function () {
            settings.embedderApiUrl = String($(this).val() ?? '').trim();
            saveSettingsDebounced();
        });

        $('#ravenvault_embedder_model').val(settings.embedderModel).on('input', function () {
            settings.embedderModel = String($(this).val() ?? '').trim();
            saveSettingsDebounced();
        });

        $('#ravenvault_embedder_secret_key').val(settings.embedderSecretKey).on('change', function () {
            const rawKey = String($(this).val() ?? '').trim();
            settings.embedderSecretKey = ALLOWED_EMBEDDER_SECRET_KEYS.has(rawKey) ? rawKey : '';
            saveSettingsDebounced();
        });

        $('#ravenvault_test_embedder_btn').on('click', async () => {
            const testBtn = getById('ravenvault_test_embedder_btn');
            const testIcon = testBtn?.querySelector?.('i');
            const testSpan = testBtn?.querySelector?.('span');
            const prevLabel = testSpan?.textContent ?? 'Test Embedder';
            const payload = getEmbedderPayload(getSettings());
            if (testBtn && 'disabled' in testBtn) testBtn.disabled = true;
            testBtn?.setAttribute?.('aria-busy', 'true');
            testIcon?.classList?.remove?.('fa-plug-circle-check');
            testIcon?.classList?.add?.('fa-spinner', 'fa-spin');
            if (testSpan) testSpan.textContent = 'Testing...';
            setDrawerStatusStrip(`Testing embedder (${payload.embedderMode})...`, 'accent', { busy: true });
            try {
                const resp = await fetch(`${PLUGIN_BASE}/embedder/test`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify(payload),
                });
                const rawText = await resp.text().catch(() => '');
                let data = null;
                try {
                    data = rawText ? JSON.parse(rawText) : null;
                } catch {
                    data = null;
                }
                if (!resp.ok || !data?.ok) {
                    const errMsg = data?.error || rawText || `HTTP ${resp.status}`;
                    throw new Error(errMsg);
                }
                const dimsLabel = data.dimensions ? `${data.dimensions}d` : '0d (lexical)';
                const okMsg = `Embedder OK: ${data.embedderId} (${dimsLabel})`;
                setDrawerStatusStrip(okMsg, 'success');
                notifyToast('success', okMsg);
            } catch (err) {
                const failMsg = `Embedder test failed: ${err.message}`;
                setDrawerStatusStrip(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                if (testBtn && 'disabled' in testBtn) testBtn.disabled = false;
                testBtn?.setAttribute?.('aria-busy', 'false');
                testIcon?.classList?.remove?.('fa-spinner', 'fa-spin');
                testIcon?.classList?.add?.('fa-plug-circle-check');
                if (testSpan) testSpan.textContent = prevLabel;
            }
        });

        $('#ravenvault_budget').val(settings.tokenBudget).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 80) {
                settings.tokenBudget = clampInt(parsed, 80, 2500, DEFAULT_SETTINGS.tokenBudget);
                saveSettingsDebounced();
            }
        });

        $('#ravenvault_query_msgs').val(settings.queryMessages).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 1) {
                settings.queryMessages = clampInt(parsed, 1, 10, DEFAULT_SETTINGS.queryMessages);
                saveSettingsDebounced();
            }
        });

        $('#ravenvault_position').val(String(settings.position)).on('change', function () {
            const parsed = Number($(this).val());
            settings.position = ALLOWED_POSITIONS.has(parsed) ? parsed : IN_CHAT_POSITION;
            updateKvWarning(settings.position);
            saveSettingsDebounced();
        });
        updateKvWarning(settings.position);

        $('#ravenvault_depth').val(settings.depth).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 0) {
                settings.depth = clampInt(parsed, 0, 20, DEFAULT_SETTINGS.depth);
                saveSettingsDebounced();
            }
        });

        $('#ravenvault_role').val(String(settings.role)).on('change', function () {
            settings.role = Number($(this).val());
            saveSettingsDebounced();
        });

        $('#ravenvault_expand_hops').prop('checked', Boolean(settings.expandHops)).on('input', function () {
            settings.expandHops = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#ravenvault_scan_wi').prop('checked', Boolean(settings.scanWorldInfo)).on('input', function () {
            settings.scanWorldInfo = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#ravenvault_agent_tools').prop('checked', Boolean(settings.enableAgentTools)).on('change', function () {
            settings.enableAgentTools = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
            syncAgentFunctionTools();
            if (settings.enableAgentTools && hasCompletedStatusCheck && serverPluginAvailable && !serverPluginCapabilities.agentTools) {
                notifyToast(
                    'warning',
                    serverPluginOutdatedMessage
                    || "Server Plugin update needed for AI tool lookups. Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.",
                );
            }
        });

        $('#ravenvault_episodic_enabled').prop('checked', Boolean(settings.enableEpisodicMemory)).on('change', function () {
            const liveSettings = getSettings();
            liveSettings.enableEpisodicMemory = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
            updateEpisodicDrawerUi(liveSettings.enableEpisodicMemory);
            syncLibraryStateUi();
            refreshTargetIndicators(getContext());
            if (!liveSettings.enableEpisodicMemory) {
                abortAllEpisodicWork();
            } else if (!extensionDisabled && liveSettings.enabled) {
                void refreshEpisodicStatusReadout(getStContext());
            }
            if (typeof activeModalEpisodicSectionSync === 'function') {
                activeModalEpisodicSectionSync(liveSettings.enableEpisodicMemory);
            } else if (typeof activeModalEpisodicRefresh === 'function') {
                void activeModalEpisodicRefresh();
            }
        });

        $('#ravenvault_episodic_window').val(settings.episodicWindowSize).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 2) {
                settings.episodicWindowSize = clampInt(parsed, 2, 12, DEFAULT_SETTINGS.episodicWindowSize);
                saveSettingsDebounced();
            }
        });

        $('#ravenvault_episodic_extract_interval').val(settings.episodicExtractInterval).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 1) {
                settings.episodicExtractInterval = clampInt(parsed, 1, 8, DEFAULT_SETTINGS.episodicExtractInterval);
                saveSettingsDebounced();
            }
        }).on('change blur', function () {
            const rawVal = String($(this).val() ?? '').trim();
            const parsed = rawVal === '' ? NaN : Number(rawVal);
            settings.episodicExtractInterval = clampInt(
                parsed,
                1,
                8,
                settings.episodicExtractInterval || DEFAULT_SETTINGS.episodicExtractInterval,
            );
            $(this).val(String(settings.episodicExtractInterval));
            saveSettingsDebounced();
        });

        $('#ravenvault_episodic_budget_pct').val(settings.episodicBudgetPct).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 15) {
                settings.episodicBudgetPct = clampInt(parsed, 15, 50, DEFAULT_SETTINGS.episodicBudgetPct);
                saveSettingsDebounced();
            }
        });

        $('#ravenvault_episodic_auto_sleep_turns').val(settings.episodicAutoConsolidateTurns).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 0) {
                settings.episodicAutoConsolidateTurns = clampInt(
                    parsed,
                    0,
                    200,
                    DEFAULT_SETTINGS.episodicAutoConsolidateTurns,
                );
                saveSettingsDebounced();
            }
        });

        $('#ravenvault_episodic_inspect_btn').on('click', async (ev) => {
            await openVaultManagerModal({
                openEpisodicInspector: true,
                returnFocusTo: ev?.currentTarget || null,
            });
        });

        $('#ravenvault_backfill_btn').on('click', (ev) => {
            void promptEpisodicBackfillFromSurface({
                surface: 'drawer',
                returnFocusTo: ev?.currentTarget || getById('ravenvault_backfill_btn'),
                setStatus: (msg, state) => setDrawerEpisodicStatus(msg, state),
            });
        });

        $('#ravenvault_cancel_backfill_btn').on('click', () => {
            if (cancelActiveEpisodicBackfill()) {
                setDrawerEpisodicStatus('Cancelling episodic backfill...', 'warning');
            }
        });

        $('#ravenvault_cancel_consolidate_btn').on('click', () => {
            if (cancelActiveConsolidation()) {
                setDrawerEpisodicStatus('Cancelling Memory Sleep...', 'warning');
            }
        });

        $('#ravenvault_consolidate_btn').on('click', async () => {
            if (isConsolidationRunning || isEpisodicBackfillRunning) return;
            const entryWarn = getMemorySleepPausedWarning(getSettings());
            if (entryWarn) {
                setDrawerEpisodicStatus(entryWarn, 'warning');
                notifyToast('warning', entryWarn);
                return;
            }
            const expectedChatKey = getCurrentEpisodicChatKey();
            const isStillTargetChat = () => {
                const s = getSettings();
                return Boolean(
                    !extensionDisabled
                    && s.enabled
                    && s.enableEpisodicMemory
                    && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey),
                );
            };
            const signal = startConsolidateAbortSignal();
            isConsolidationRunning = true;
            episodicStatusRequestSeq += 1;
            syncConsolidationBusyUi(true, 'Running Memory Sleep...');
            try {
                const liveSettings = getSettings();
                const data = await runMemorySleepConsolidation({
                    mode: liveSettings.episodicConsolidationMode,
                    dryRun: false,
                    onProgress: (msg) => {
                        if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
                    },
                    setStatus: (msg, state) => {
                        if (isStillTargetChat()) setDrawerEpisodicStatus(msg, state);
                    },
                    signal,
                });
                if (!data || data.ok === false || data.skipped) {
                    resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    return;
                }
                const updatedFiles = Array.isArray(data?.updatedFiles)
                    ? data.updatedFiles
                    : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
                const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data);
                const sameChatNow = isStillTargetChat();
                if (sameChatNow) {
                    setDrawerEpisodicStatus(doneMsg, doneTone);
                    notifyToast(doneTone === 'warning' ? 'warning' : 'success', doneMsg);
                    void refreshEpisodicStatusReadout(getStContext(), {
                        skipPendingBatchRecovery: true,
                        preserveStatusText: doneMsg,
                        preserveStatusState: doneTone,
                    });
                } else {
                    resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                }
                if (hasModifiedConsolidationPages(data)) {
                    if (sameChatNow && typeof activeModalConsolidationSync === 'function') {
                        await activeModalConsolidationSync({ updatedFiles });
                    } else {
                        await refreshVaultDropdown();
                    }
                }
                if (sameChatNow && typeof activeModalEpisodicRefresh === 'function') {
                    void activeModalEpisodicRefresh();
                }
            } catch (err) {
                const sameChatNow = isStillTargetChat();
                if (isAbortError(err)) {
                    if (sameChatNow) {
                        episodicStatusRequestSeq += 1;
                        const cancelMsg = String(err?.message || '').includes('timeline changed')
                            ? 'Memory Sleep cancelled: chat timeline changed.'
                            : 'Memory Sleep cancelled.';
                        setDrawerEpisodicStatus(cancelMsg, 'warning');
                        notifyToast('info', cancelMsg);
                    } else {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    }
                } else if (sameChatNow) {
                    episodicStatusRequestSeq += 1;
                    const failMsg = `Memory Sleep failed: ${err?.message || 'Unknown error'}`;
                    setDrawerEpisodicStatus(failMsg, 'error');
                    notifyToast('error', failMsg);
                } else {
                    resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                }
            } finally {
                clearConsolidateAbortSignal(signal);
                isConsolidationRunning = false;
                syncConsolidationBusyUi(false);
            }
        });

        $('#ravenvault_world_director').prop('checked', Boolean(settings.enableWorldDirector)).on('change', function () {
            const liveSettings = getSettings();
            liveSettings.enableWorldDirector = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
        });

        updateEpisodicDrawerUi(settings.enableEpisodicMemory);

        $('#ravenvault_template').val(settings.promptTemplate).on('input', function () {
            settings.promptTemplate = String($(this).val() ?? '');
            saveSettingsDebounced();
        });

        $('#ravenvault_template_grounding_btn').on('click', () => {
            settings.promptTemplate = SCENE_GROUNDING_PROMPT_TEMPLATE;
            $('#ravenvault_template').val(settings.promptTemplate);
            saveSettingsDebounced();
            notifyToast('info', 'Applied Scene-Grounding Lore Wrapper preset.');
        });

        $('#ravenvault_template_minimal_btn').on('click', () => {
            settings.promptTemplate = '{{text}}';
            $('#ravenvault_template').val(settings.promptTemplate);
            saveSettingsDebounced();
            notifyToast('info', 'Reset Lore Wrapper to minimal {{text}}.');
        });

        const copyDiagBtn = getById('ravenvault_copy_diagnostics_btn');
        const onCopyDiagnosticsClick = async () => {
            const report = buildScrubbedDiagnosticsReport();
            const liveBtn = getById('ravenvault_copy_diagnostics_btn') || copyDiagBtn;
            const copied = await copyTextToClipboard(report, liveBtn);
            if (copied) {
                notifyToast('success', 'Copied scrubbed diagnostics to clipboard.');
            } else {
                notifyToast('warning', 'Could not copy diagnostics automatically. Check browser clipboard permissions.');
            }
        };
        if (typeof copyDiagBtn?.addEventListener === 'function') {
            copyDiagBtn.addEventListener('click', onCopyDiagnosticsClick);
        } else if (typeof $ === 'function') {
            $('#ravenvault_copy_diagnostics_btn').on('click', onCopyDiagnosticsClick);
        }
        syncDiagnosticsAboutUi();

        $('#ravenvault_compiler_source').val(settings.compilerSource).on('change', function () {
            const rawSource = String($(this).val() ?? '').trim().toLowerCase();
            settings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawSource)
                ? rawSource
                : DEFAULT_SETTINGS.compilerSource;
            saveSettingsDebounced();
            refreshCompilerUi();
        });

        $('#ravenvault_compiler_api_url').val(settings.compilerApiUrl).on('input', function () {
            compilerTestedUrl = '';
            compilerTestedModelCount = null;
            settings.compilerApiUrl = String($(this).val() ?? '').trim();
            saveSettingsDebounced();
            refreshCompilerUi();
        });

        $('#ravenvault_test_compiler_btn').on('click', async () => {
            const urlEl = getById('ravenvault_compiler_api_url');
            await testCustomCompilerEndpoint({ urlEl });
        });

        $('#ravenvault_sync_btn').on('click', async () => {
            const syncBtn = getById('ravenvault_sync_btn');
            const syncIcon = syncBtn?.querySelector?.('.fa-arrows-rotate');
            const targetVaultId = getTargetWriteVaultId();
            if (syncBtn && 'disabled' in syncBtn) syncBtn.disabled = true;
            syncBtn?.setAttribute?.('aria-busy', 'true');
            syncIcon?.classList?.add?.('fa-spin');
            setDrawerStatusStrip(`Syncing & indexing '${targetVaultId}'...`, 'accent', { busy: true });
            try {
                const resp = await fetch(`${PLUGIN_BASE}/sync`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ vaultId: targetVaultId, ...getEmbedderPayload(getSettings()) }),
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/sync' }));
                }
                const data = await resp.json();
                if (data.ok) {
                    setDrawerStatusStrip(
                        `Synced '${targetVaultId}': ${data.sync.pageCount} pages, ${data.sync.sectionCount} sections, ${data.sync.linkCount} links (${data.sync.syncMs}ms)`,
                        'success',
                    );
                    await refreshVaultDropdown({ preserveStatus: true });
                } else {
                    setDrawerStatusStrip(`Sync failed: ${data.error || 'Unknown error'}`, 'error');
                }
            } catch (err) {
                console.error('[RavenVault] Sync failed:', err);
                setDrawerStatusStrip(`Sync failed: ${err.message}`, 'error');
            } finally {
                if (syncBtn && 'disabled' in syncBtn) syncBtn.disabled = false;
                syncBtn?.setAttribute?.('aria-busy', 'false');
                syncIcon?.classList?.remove?.('fa-spin');
            }
        });

        $('#ravenvault_import_md').on('change', async function (ev) {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportBusy(true, `Reading ${fileCount} ${fileCount === 1 ? 'file' : 'files'}...`);
            try {
                await importMarkdownFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Import failed:', err);
                defaultDrawerSetStatus(`Import failed: ${err.message}`, 'error');
                notifyToast('error', `Import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                setDrawerImportBusy(false);
            }
        });

        $('#ravenvault_import_folder').on('change', async function (ev) {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportBusy(true, `Scanning folder (${fileCount} ${fileCount === 1 ? 'file' : 'files'})...`);
            try {
                await importObsidianFolderFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Folder import failed:', err);
                defaultDrawerSetStatus(`Folder import failed: ${err.message}`, 'error');
                notifyToast('error', `Folder import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                setDrawerImportBusy(false);
            }
        });

        $('#ravenvault_import_lorebook').on('change', async function (ev) {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportBusy(true, 'Reading lorebook...');
            try {
                await importLorebookFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Lorebook import failed:', err);
                defaultDrawerSetStatus(`Lorebook import failed: ${err.message}`, 'error');
                notifyToast('error', `Lorebook import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                setDrawerImportBusy(false);
            }
        });

        $('#ravenvault_import_active_wi').on('click', async () => {
            setDrawerImportBusy(true, 'Checking active character World Info...');
            try {
                await importActiveBoundWorldInfo({
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Bound World Info import failed:', err);
                defaultDrawerSetStatus(`Bound WI import failed: ${err.message}`, 'error');
                notifyToast('error', `Bound WI import failed: ${err.message}`);
            } finally {
                setDrawerImportBusy(false);
            }
        });

        const blockDrawerDisabledCompileClick = (ev) => {
            const inputEl = getById('ravenvault_compile_doc');
            if (!evaluateCompilerReadiness().ready || isCompilerRunning || inputEl?.disabled) {
                ev.preventDefault();
                ev.stopPropagation();
            }
        };

        $('#ravenvault_compile_doc_label').on('click', blockDrawerDisabledCompileClick);
        $('#ravenvault_compile_doc').on('click', blockDrawerDisabledCompileClick);

        $('#ravenvault_cancel_compile_btn').on('click', () => {
            if (cancelActiveCompilation()) {
                defaultDrawerSetStatus('Cancelling compilation...', 'warning');
                setCompilerStatusAll('Cancelling compilation...', 'warning');
            }
        });

        $('#ravenvault_compile_doc').on('change', async function (ev) {
            if (!evaluateCompilerReadiness().ready || isCompilerRunning) {
                ev.target.value = '';
                return;
            }
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportActivity(`Preparing ${fileCount} ${fileCount === 1 ? 'document' : 'documents'} for AI compilation...`);
            try {
                await compileDocumentFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Compile failed:', err);
                const failMsg = `Compile failed: ${err.message}`;
                defaultDrawerSetStatus(failMsg, 'error');
                setCompilerStatusAll(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                ev.target.value = '';
                setDrawerImportActivity('');
                refreshCompilerUi({ preserveStatus: true });
            }
        });

        const scheduleDeferredEpisodicExtraction = ({
            targetMesId = null,
            gen,
            scheduledChatKey = '',
        }) => {
            const capturedGen = gen;
            clearDeferredExtractTimersForGen(capturedGen);
            const normalizedTargetMesId = (
                targetMesId !== null
                && targetMesId !== undefined
                && targetMesId !== ''
                && typeof targetMesId !== 'boolean'
                && Number.isFinite(Number(targetMesId))
            ) ? Math.floor(Number(targetMesId)) : null;
            const entry = {
                timerId: null,
                gen: capturedGen,
                chatKey: String(scheduledChatKey ?? '').trim(),
                mesId: normalizedTargetMesId,
                promise: null,
                cancelled: false,
            };
            entry.timerId = setTimeout(() => {
                entry.promise = (async () => {
                    try {
                        if (extensionDisabled || entry.cancelled) return;
                        if (!capturedGen || capturedGen.stopped || capturedGen.dryRun || capturedGen.suppressed) return;
                        if (capturedGen.type === 'quiet' || capturedGen.type === 'impersonate') return;
                        const liveSettings = getSettings();
                        if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) return;
                        const liveCtx = getStContext();
                        const liveChatKey = getChatLineageKey(extractChatLineageAndPresence(liveCtx));
                        if (scheduledChatKey && liveChatKey !== scheduledChatKey) return;
                        const rawChat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
                        if (rawChat.length === 0) return;
                        const resolvedMesId = targetMesId !== null ? targetMesId : (rawChat.length - 1);
                        if (resolvedMesId < 0 || resolvedMesId >= rawChat.length) return;
                        const targetMsg = rawChat[resolvedMesId];
                        if (!targetMsg || targetMsg.is_user || targetMsg.is_system || targetMsg.extra?.is_quiet) return;

                        const rawInterval = clampInt(liveSettings.episodicExtractInterval, 1, 8, 1);
                        const autoSleepTurns = clampInt(liveSettings.episodicAutoConsolidateTurns, 0, 200, 0);
                        const effectiveInterval = (autoSleepTurns > 0 && autoSleepTurns < rawInterval)
                            ? autoSleepTurns
                            : rawInterval;
                        const isSingleTurnForced = effectiveInterval <= 1
                            || capturedGen.type === 'swipe'
                            || capturedGen.type === 'regenerate';

                        // Count generated assistant replies up to `resolvedMesId` (excluding index 0 `first_mes`).
                        let assistantCountUpToTarget = 0;
                        for (let idx = 1; idx <= resolvedMesId; idx += 1) {
                            const m = rawChat[idx];
                            if (m && !m.is_user && !m.is_system && !m.extra?.is_quiet && !hasMessageErrorFlag(m)) {
                                assistantCountUpToTarget += 1;
                            }
                        }

                        const needsPostDeleteRecovery = Boolean(liveChatKey && pendingPostDeleteBatchChats.has(liveChatKey));
                        if (needsPostDeleteRecovery) {
                            await episodicSyncQueue.catch(() => null);
                            if (entry.cancelled || extensionDisabled || (scheduledChatKey && getCurrentEpisodicChatKey() !== scheduledChatKey)) {
                                return;
                            }
                        }

                        // After a page reload or mid-chat delete before `/episodic/inspect` completes,
                        // recover `lastExtractedMesId` from SQLite so previously unextracted tail turns are never skipped!
                        if (
                            liveChatKey
                            && !episodicPendingBatchByChat.has(liveChatKey)
                            && ((effectiveInterval > 1 && assistantCountUpToTarget >= 2) || needsPostDeleteRecovery)
                        ) {
                            await refreshEpisodicStatusReadout(liveCtx);
                            if (entry.cancelled || extensionDisabled || (scheduledChatKey && getCurrentEpisodicChatKey() !== scheduledChatKey)) {
                                return;
                            }
                        }

                        const currentCtx = getStContext() || liveCtx;
                        const currentChat = Array.isArray(currentCtx?.chat) ? currentCtx.chat : rawChat;
                        if (resolvedMesId >= currentChat.length) return;
                        const batchState = liveChatKey
                            ? reconcilePendingBatchWithChat(
                                liveChatKey,
                                currentChat.slice(0, resolvedMesId + 1),
                                undefined,
                                { allowRecoveryFromLastExtracted: effectiveInterval > 1 },
                            )
                            : null;

                        let batchStartMesId = null;
                        let batchTurnCount = 1;
                        if (isSingleTurnForced) {
                            // Never strand earlier batcher-queued pending turns when a swipe, regenerate, or interval=1 change forces immediate extraction!
                            if (
                                batchState
                                && (batchState.queuedByBatcher || effectiveInterval > 1)
                                && batchState.firstPendingMesId !== null
                                && batchState.firstPendingMesId < resolvedMesId
                            ) {
                                batchStartMesId = batchState.firstPendingMesId;
                                batchTurnCount = Math.max(1, batchState.count || 1);
                            }
                        } else if (liveChatKey) {
                            if (assistantCountUpToTarget <= 1 && (!batchState || batchState.lastExtractedMesId === null)) {
                                const turn1Start = (
                                    resolvedMesId >= 2
                                    && currentChat[resolvedMesId - 1]
                                    && Boolean(currentChat[resolvedMesId - 1].is_user)
                                )
                                    ? resolvedMesId - 1
                                    : resolvedMesId;
                                episodicPendingBatchByChat.set(liveChatKey, {
                                    firstPendingMesId: turn1Start,
                                    count: 1,
                                    lastExtractedMesId: null,
                                    queuedByBatcher: true,
                                });
                                batchStartMesId = null;
                                batchTurnCount = 1;
                            } else {
                                const firstPending = batchState?.firstPendingMesId !== null && batchState?.firstPendingMesId !== undefined
                                    ? Math.min(batchState.firstPendingMesId, resolvedMesId)
                                    : Math.max(1, resolvedMesId - 1);
                                const pendingTurnCount = Math.max(1, batchState?.count || 1);
                                const turnsTowardSleep = (episodicTurnCountsByChat.get(liveChatKey) || 0) + pendingTurnCount;
                                const dueForAutoSleep = autoSleepTurns > 0 && turnsTowardSleep >= autoSleepTurns;
                                if (pendingTurnCount < effectiveInterval && !dueForAutoSleep) {
                                    episodicPendingBatchByChat.set(liveChatKey, {
                                        firstPendingMesId: firstPending,
                                        count: pendingTurnCount,
                                        lastExtractedMesId: batchState?.lastExtractedMesId ?? null,
                                        queuedByBatcher: true,
                                    });
                                    return;
                                }
                                episodicPendingBatchByChat.set(liveChatKey, {
                                    firstPendingMesId: firstPending,
                                    count: pendingTurnCount,
                                    lastExtractedMesId: batchState?.lastExtractedMesId ?? null,
                                    queuedByBatcher: true,
                                });
                                batchStartMesId = firstPending < resolvedMesId ? firstPending : null;
                                batchTurnCount = pendingTurnCount;
                            }
                        }

                        // Invoke synchronously before `finally` deletes `entry` from `pendingDeferredExtractTimers`
                        // so `episodicExtractControllers` is registered with zero observability gap!
                        void enqueuePostTurnEpisodicExtraction(currentCtx, {
                            targetMesId: resolvedMesId,
                            batchStartMesId,
                            batchTurnCount,
                            allowUserMessage: false,
                        });
                    } finally {
                        pendingDeferredExtractTimers.delete(entry);
                    }
                })();
            }, 0);
            pendingDeferredExtractTimers.add(entry);
        };

        bindEventListener(event_types?.CHAT_CHANGED, () => {
            resetActiveGenerationMeta();
            abortAllEpisodicWork();
            cachedEpisodicInspectStats = null;
            cachedEpisodicBackfillPlan = null;
            syncDrawerEpisodicPreflightUi(null);
            episodicTurnCountsByChat.clear();
            clearPromptAndUi({ clearUi: true });
            refreshScopeControls(getContext(), { forceSyncOverridesOpen: true });
            const ctx = getStContext();
            const liveSettings = getSettings();
            if (!extensionDisabled && liveSettings.enabled && liveSettings.enableEpisodicMemory) {
                void refreshEpisodicStatusReadout(ctx);
            } else {
                setDrawerEpisodicStatus('Episodic memory paused.', 'neutral');
            }
            if (typeof activeModalRefreshBanner === 'function') {
                activeModalRefreshBanner(ctx);
            }
            if (typeof activeModalEpisodicRefresh === 'function') {
                void activeModalEpisodicRefresh({ chatChanged: true });
            }
        });

        bindEventListener(event_types?.GENERATION_STARTED, (type, _opts, dryRun) => {
            const normalizedType = String(type ?? '').trim().toLowerCase();
            const isDryRun = Boolean(dryRun);
            const isBackgroundType = normalizedType === 'quiet' || normalizedType === 'impersonate';
            // M5: Never overwrite or clobber an active foreground generation on concurrent dryRun / quiet / impersonate.
            if (isDryRun || isBackgroundType) {
                if (activeGenerationMeta.inFlight && !activeGenerationMeta.ended) {
                    if (!isDryRun && isBackgroundType) {
                        activeGenerationMeta.ignoredQuietDepth += 1;
                    }
                }
                return;
            }
            if (isEpisodicBackfillRunning) {
                abortActiveBackfillForDrift('Backfill stopped because a new reply started.');
            }
            clearAllGenerationEndExpiryTimers();
            const ctx = getStContext();
            const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const lastIdxAtStart = rawChat.length - 1;
            const tailAtStart = lastIdxAtStart >= 0 ? rawChat[lastIdxAtStart] : null;
            const startTailMes = typeof tailAtStart?.mes === 'string' ? tailAtStart.mes : '';
            activeGenerationSeq += 1;
            activeGenerationMeta = {
                inFlight: true,
                ended: false,
                ignoredQuietDepth: 0,
                prevStreamProc: stScriptNamespace?.streamingProcessor ?? null,
                type: normalizedType,
                dryRun: false,
                stopped: false,
                suppressed: false,
                receivedMesId: null,
                startChatLen: rawChat.length,
                lastIdxAtStart,
                startTailMes,
                startTailCleaned: cleanMessageForQuery(startTailMes),
                seq: activeGenerationSeq,
            };
        });

        bindEventListener(event_types?.GENERATION_STOPPED, () => {
            const stoppedGen = activeGenerationMeta;
            stoppedGen.stopped = true;
            stoppedGen.inFlight = false;
            clearDeferredExtractTimersForGen(stoppedGen);
            clearGenerationEndExpiryTimersForGen(stoppedGen);
        });

        bindEventListener(event_types?.MESSAGE_RECEIVED, (mesId, msgType) => {
            if (extensionDisabled) return;
            const gen = activeGenerationMeta;
            const normalizedMsgType = String(msgType ?? '').trim().toLowerCase();
            // M5: Ignore background / greeting message events without poisoning an in-flight foreground generation.
            if (
                normalizedMsgType === 'first_message'
                || normalizedMsgType === 'quiet'
                || normalizedMsgType === 'impersonate'
            ) {
                return;
            }
            if (
                !gen.inFlight
                || gen.dryRun
                || gen.stopped
                || gen.suppressed
                || gen.type === 'quiet'
                || gen.type === 'impersonate'
            ) {
                return;
            }
            // M4: Reject partial streaming errors (StreamingProcessor.onErrorStreaming sets isStopped = true, isFinished = false).
            if (hasActiveStreamingErrorOrAbort(gen)) {
                gen.stopped = true;
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            const liveSettings = getSettings();
            if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) {
                if (gen.ended) {
                    gen.inFlight = false;
                }
                return;
            }
            const ctx = getStContext();
            const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const parsedMesId = (
                mesId !== null
                && mesId !== undefined
                && mesId !== ''
                && typeof mesId !== 'boolean'
                && Number.isFinite(Number(mesId))
            ) ? Math.floor(Number(mesId)) : (rawChat.length - 1);
            if (parsedMesId < 0 || parsedMesId >= rawChat.length) return;
            const targetMsg = rawChat[parsedMesId];
            if (
                !targetMsg
                || targetMsg.is_user
                || targetMsg.is_system
                || targetMsg.extra?.is_quiet
                || hasMessageErrorFlag(targetMsg)
            ) {
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            const isContinueTurn = (
                gen.type === 'continue'
                || normalizedMsgType === 'continue'
                || normalizedMsgType === 'appendfinal'
            );
            if (
                gen.ended
                && !isContinueTurn
                && (gen.type === 'normal' || gen.type === '')
                && !isActiveStreamFinalizing(gen)
                && parsedMesId < gen.startChatLen
            ) {
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            if (isContinueTurn && parsedMesId === gen.lastIdxAtStart) {
                const currentMes = typeof targetMsg.mes === 'string' ? targetMsg.mes : '';
                if (currentMes === gen.startTailMes || cleanMessageForQuery(currentMes) === gen.startTailCleaned) {
                    gen.suppressed = true;
                    gen.inFlight = false;
                    clearDeferredExtractTimersForGen(gen);
                    clearGenerationEndExpiryTimersForGen(gen);
                    return;
                }
            }

            clearGenerationEndExpiryTimersForGen(gen);
            gen.suppressed = false;
            gen.receivedMesId = parsedMesId;
            if (gen.ended) {
                gen.inFlight = false;
            }
            const scheduledChatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            scheduleDeferredEpisodicExtraction({
                targetMesId: parsedMesId,
                gen,
                scheduledChatKey,
            });
        });

        bindEventListener(event_types?.GENERATION_ENDED, () => {
            const gen = activeGenerationMeta;
            if (!gen.inFlight) {
                return;
            }
            // M4: StreamingProcessor.onErrorStreaming emits GENERATION_ENDED before MESSAGE_RECEIVED while isStopped = true.
            if (hasActiveStreamingErrorOrAbort(gen)) {
                gen.stopped = true;
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            // M5: Absorb synthetic GENERATION_ENDED from a concurrent background quiet generation if foreground hasn't finished.
            if (gen.ignoredQuietDepth > 0 && gen.receivedMesId === null && !isActiveStreamStillRunning(gen)) {
                if (!isActiveStreamFinalizing(gen)) {
                    gen.ignoredQuietDepth -= 1;
                    return;
                }
            }
            gen.ended = true;
            if (gen.receivedMesId !== null || gen.suppressed) {
                gen.inFlight = false;
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            if (
                extensionDisabled
                || gen.stopped
                || gen.dryRun
                || gen.type === 'quiet'
                || gen.type === 'impersonate'
            ) {
                gen.inFlight = false;
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            // M4: Only schedule a GENERATION_ENDED fallback for a valid completed `continue` whose target
            // assistant message genuinely grew without error. Never extract stale tail turns on failed sends,
            // failed swipes, or failed continues; normal streaming emits MESSAGE_RECEIVED immediately after GENERATION_ENDED.
            if (gen.type === 'continue') {
                const liveSettings = getSettings();
                const ctx = getStContext();
                const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
                const targetIdx = rawChat.length - 1;
                const targetMsg = targetIdx >= 0 ? rawChat[targetIdx] : null;
                const currentMes = typeof targetMsg?.mes === 'string' ? targetMsg.mes : '';
                const grewCleanly = Boolean(
                    liveSettings.enabled
                    && liveSettings.enableEpisodicMemory
                    && targetMsg
                    && !targetMsg.is_user
                    && !targetMsg.is_system
                    && !targetMsg.extra?.is_quiet
                    && !hasMessageErrorFlag(targetMsg)
                    && rawChat.length === gen.startChatLen
                    && targetIdx === gen.lastIdxAtStart
                    && currentMes !== gen.startTailMes
                    && currentMes.length > gen.startTailMes.length
                    && cleanMessageForQuery(currentMes) !== gen.startTailCleaned,
                );
                if (grewCleanly) {
                    const scheduledChatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
                    scheduleDeferredEpisodicExtraction({
                        targetMesId: targetIdx,
                        gen,
                        scheduledChatKey,
                    });
                }
            }
            clearGenerationEndExpiryTimersForGen(gen);
            const armGenerationEndExpiry = () => {
                const expiryEntry = { timerId: null, gen };
                expiryEntry.timerId = setTimeout(() => {
                    pendingGenerationEndExpiryTimers.delete(expiryEntry);
                    if (activeGenerationMeta !== gen || !gen.inFlight) {
                        return;
                    }
                    if (isActiveStreamStillRunning(gen) || isActiveStreamFinalizing(gen)) {
                        armGenerationEndExpiry();
                        return;
                    }
                    gen.inFlight = false;
                }, 2500);
                pendingGenerationEndExpiryTimers.add(expiryEntry);
            };
            armGenerationEndExpiry();
        });

        bindEventListener(event_types?.MESSAGE_SWIPED, (mesId) => {
            if (extensionDisabled) return;
            const liveSettings = getSettings();
            if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) return;
            const ctx = getStContext();
            const lineage = extractChatLineageAndPresence(ctx);
            const chatKey = getChatLineageKey(lineage);
            if (isEpisodicBackfillRunning && (!activeBackfillChatKey || activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: message swipe changed while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey, fromMesId: mesId });
            const parsedMesId = (
                mesId !== null
                && mesId !== undefined
                && mesId !== ''
                && typeof mesId !== 'boolean'
                && Number.isFinite(Number(mesId))
                && Number(mesId) >= 0
            ) ? Math.floor(Number(mesId)) : null;
            if (parsedMesId !== null) {
                const resolvedSwipeId = lineage.activeSwipes[parsedMesId] ?? 0;
                void syncEpisodicBranchState(ctx, {
                    swipeOnly: true,
                    mesId: parsedMesId,
                    swipeId: resolvedSwipeId,
                });
            } else {
                void syncEpisodicBranchState(ctx);
            }
        });

        bindEventListener(event_types?.MESSAGE_DELETED, () => {
            if (extensionDisabled) return;
            const liveSettings = getSettings();
            if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) return;
            const ctx = getStContext();
            const chatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            if (isEpisodicBackfillRunning && (!activeBackfillChatKey || activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: chat message was deleted while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey });
            if (chatKey) {
                const intervalNow = clampInt(liveSettings.episodicExtractInterval, 1, 8, 1);
                const hadQueued = Boolean(episodicPendingBatchByChat.get(chatKey)?.queuedByBatcher) || intervalNow > 1;
                episodicPendingBatchByChat.delete(chatKey);
                if (hadQueued) {
                    pendingPostDeleteBatchChats.add(chatKey);
                }
            }
            void syncEpisodicBranchState(ctx, { pruneBeyondHead: true });
        });

        bindEventListener(event_types?.MESSAGE_EDITED, (mesId) => {
            if (extensionDisabled) return;
            const liveSettings = getSettings();
            if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) return;
            const ctx = getStContext();
            const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const parsedMesId = (
                mesId !== null
                && mesId !== undefined
                && mesId !== ''
                && typeof mesId !== 'boolean'
                && Number.isFinite(Number(mesId))
            ) ? Math.floor(Number(mesId)) : -1;
            if (parsedMesId < 0 || parsedMesId >= rawChat.length) return;
            const targetMsg = rawChat[parsedMesId];
            if (!targetMsg || targetMsg.is_system || targetMsg.extra?.is_quiet) return;
            const chatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            if (isEpisodicBackfillRunning && (!activeBackfillChatKey || activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: chat message was edited while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey, mesId: parsedMesId });
            void enqueuePostTurnEpisodicExtraction(ctx, {
                targetMesId: parsedMesId,
                allowUserMessage: true,
                isEdit: true,
            });
        });

        bindEventListener(event_types?.MESSAGE_SWIPE_DELETED, (payload) => {
            if (extensionDisabled) return;
            const liveSettings = getSettings();
            if (!liveSettings.enabled || !liveSettings.enableEpisodicMemory) return;
            if (!payload || typeof payload !== 'object') return;
            const rawMesId = payload.messageId ?? payload.mesId;
            const rawSwipeId = payload.swipeId ?? payload.deletedSwipeId;
            const rawNewSwipeId = payload.newSwipeId ?? payload.newActiveSwipeId;
            const mesId = (
                rawMesId !== null
                && rawMesId !== undefined
                && rawMesId !== ''
                && typeof rawMesId !== 'boolean'
                && Number.isFinite(Number(rawMesId))
            ) ? Math.floor(Number(rawMesId)) : -1;
            const deletedSwipeId = (
                rawSwipeId !== null
                && rawSwipeId !== undefined
                && rawSwipeId !== ''
                && typeof rawSwipeId !== 'boolean'
                && Number.isFinite(Number(rawSwipeId))
            ) ? Math.floor(Number(rawSwipeId)) : -1;
            if (mesId < 0 || deletedSwipeId < 0) return;
            const newActiveSwipeId = (
                rawNewSwipeId !== null
                && rawNewSwipeId !== undefined
                && rawNewSwipeId !== ''
                && typeof rawNewSwipeId !== 'boolean'
                && Number.isFinite(Number(rawNewSwipeId))
                && Number(rawNewSwipeId) >= 0
            ) ? Math.floor(Number(rawNewSwipeId)) : null;
            const ctx = getStContext();
            const chatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            if (isEpisodicBackfillRunning && (!activeBackfillChatKey || activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: message swipe was deleted while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey, fromMesId: mesId });
            void deleteEpisodicSwipe(ctx, { mesId, deletedSwipeId, newActiveSwipeId });
        });

        bindEventListener(event_types?.SETTINGS_UPDATED, () => {
            const ctx = getStContext();
            syncPinnedContextNoticeEl(
                getById('ravenvault_pinned_context_notice'),
                cachedDrawerPinnedSummary,
                ctx,
            );
            if (typeof activeModalRefreshBanner === 'function') {
                activeModalRefreshBanner(ctx);
            }
        });

        bindEventListener(event_types?.ONLINE_STATUS_CHANGED, status => {
            lastSeenCtxOnlineStatus = getStContext()?.onlineStatus;
            observedOnlineStatus = typeof status === 'string' ? status : '';
            refreshCompilerUi();
        });

        if (typeof document !== 'undefined') {
            document.querySelector?.('.ravenvault-settings .inline-drawer-toggle')?.addEventListener?.('click', () => {
                refreshCompilerUi();
            });
        }

        refreshCompilerUi();
        syncDrawerPreviewSummary();

        if (!walkthroughHydrated) {
            const walkthroughRoot = getById('ravenvault_setup_walkthrough');
            bindWalkthroughCopyButtons(walkthroughRoot);
        }

        bindDrawerRecheckButton();

        await refreshVaultDropdown();
        refreshCompilerUi();
        syncAgentFunctionTools();
        if (!extensionDisabled && settings.enabled && settings.enableEpisodicMemory) {
            void refreshEpisodicStatusReadout(getStContext());
        }
    } catch (err) {
        console.error('[RavenVault] UI init failed:', err);
    }

    if (!slashCommandsRegistered) {
        registerSlashCommands();
        slashCommandsRegistered = true;
    }
}

function getSlashCommandTypes() {
    const ctx = getContext();
    const argTypes = ctx?.ARGUMENT_TYPE ?? {
        STRING: 'string',
        NUMBER: 'number',
        RANGE: 'range',
        BOOLEAN: 'bool',
    };
    const makeNamedArg = props => {
        if (typeof ctx?.SlashCommandNamedArgument?.fromProps === 'function') {
            return ctx.SlashCommandNamedArgument.fromProps(props);
        }
        return {
            enumList: [],
            typeList: [argTypes.STRING],
            isRequired: false,
            acceptsMultiple: false,
            defaultValue: null,
            ...props,
        };
    };
    const makeUnnamedArg = props => {
        if (typeof ctx?.SlashCommandArgument?.fromProps === 'function') {
            return ctx.SlashCommandArgument.fromProps(props);
        }
        return {
            enumList: [],
            typeList: [argTypes.STRING],
            isRequired: false,
            acceptsMultiple: false,
            defaultValue: null,
            ...props,
        };
    };
    return { argTypes, makeNamedArg, makeUnnamedArg };
}

function registerSlashCommands() {
    const { argTypes, makeNamedArg, makeUnnamedArg } = getSlashCommandTypes();

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-prompt',
        aliases: ['vault-rag-prompt'],
        helpString: 'Fetch the passive RavenVault (Markdown Wiki-RAG) prompt for the current active chat.',
        returns: 'compiled reference lore block (or empty string if gated out)',
        namedArgumentList: [
            makeNamedArg({
                name: 'scope',
                description: 'Optional vault tier scope filter (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
        ],
        callback: async (namedArgs) => {
            try {
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const chat = (getContext()?.chat ?? []).filter(m => !m.is_system);
                const res = await fetchVaultRagQuery(chat, { scope: scopeRaw });
                const currentSettings = getSettings();
                const formatted = formatInjectedPromptWithTemplate(
                    res?.injectedPrompt,
                    currentSettings.promptTemplate,
                    getContext()?.substituteParams,
                );
                updatePreviewUi(res, formatted);
                return formatted;
            } catch (err) {
                console.error('[RavenVault] /vault-prompt error:', err);
                return '';
            }
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-search',
        aliases: ['vault-query'],
        helpString: 'Search RavenVault notes for a query string and return prompt text, JSON hits, or file paths.',
        returns: 'formatted prompt text, JSON array of hits, or newline-joined note paths',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Explicit vaultId to search instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'scope',
                description: 'Active vault scope filter when vault= is omitted (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
            makeNamedArg({
                name: 'budget',
                description: 'Max token budget for returned lore.',
                typeList: [argTypes.NUMBER],
            }),
            makeNamedArg({
                name: 'return',
                description: 'Output format: prompt, json, or paths.',
                typeList: [argTypes.STRING],
                defaultValue: 'prompt',
                enumList: ['prompt', 'json', 'paths'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Query text to search in the vault.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const rawReturn = String(namedArgs?.return ?? 'prompt').trim().toLowerCase() || 'prompt';
            const returnMode = ALLOWED_RETURN_MODES.has(rawReturn) ? rawReturn : 'prompt';
            const emptyResult = () => (returnMode === 'json' ? '[]' : '');

            try {
                const queryStr = (Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '')).trim();
                if (!queryStr) {
                    return emptyResult();
                }

                const settings = getSettings();
                const context = getContext();
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const parsedBudget = Number(namedArgs?.budget);
                const tokenBudget = Number.isFinite(parsedBudget) && parsedBudget > 0
                    ? Math.min(2500, Math.max(1, Math.floor(parsedBudget)))
                    : settings.tokenBudget;

                let requestBody;
                if (hasExplicitVault) {
                    requestBody = {
                        vaultId: explicitVault,
                        externalPath: '',
                        ...getEmbedderPayload(settings),
                        queryText: queryStr,
                        latestTurnText: queryStr,
                        priorContextText: '',
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        tokenBudget,
                        maxPrimarySections: settings.maxPrimarySections,
                        expandHops: settings.expandHops ? 1 : 0,
                    };
                } else {
                    let tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0 && hasFetchedVaultList && cachedVaultList.length === 0 && serverPluginAvailable) {
                        await refreshVaultDropdown({ preserveStatus: true });
                        tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    }
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? settings.externalPath : '',
                        ...getEmbedderPayload(settings),
                        queryText: queryStr,
                        latestTurnText: queryStr,
                        priorContextText: '',
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        tokenBudget,
                        maxPrimarySections: settings.maxPrimarySections,
                        expandHops: settings.expandHops ? 1 : 0,
                    };
                }

                const resp = await fetch(`${PLUGIN_BASE}/query`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify(requestBody),
                });
                if (!resp.ok) {
                    throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                }
                const res = await resp.json();
                const hits = Array.isArray(res?.hits) ? res.hits : [];

                if (returnMode === 'json') {
                    return JSON.stringify(hits);
                }
                if (returnMode === 'paths') {
                    const uniquePaths = [...new Set(hits.map(h => h?.relPath).filter(Boolean))];
                    return uniquePaths.join('\n');
                }
                return formatInjectedPromptWithTemplate(
                    res?.injectedPrompt,
                    settings.promptTemplate,
                    context?.substituteParams,
                );
            } catch (err) {
                console.error('[RavenVault] /vault-search error:', err);
                return emptyResult();
            }
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-sync',
        aliases: ['vault-ingest'],
        helpString: 'Sync active Markdown Vault(s) (or a specific vault) and re-index changed Markdown notes.',
        returns: 'JSON summary of sync results',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Specific vaultId to sync instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'force',
                description: 'Force full re-index regardless of file timestamps.',
                typeList: [argTypes.BOOLEAN],
                defaultValue: 'false',
                enumList: ['true', 'false'],
            }),
        ],
        callback: async (namedArgs) => {
            try {
                const settings = getSettings();
                const context = getContext();
                const embedPayload = getEmbedderPayload(settings);
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const forceStr = String(namedArgs?.force ?? 'false').trim().toLowerCase();
                const force = forceStr === 'true' || forceStr === '1' || forceStr === 'yes' || forceStr === 'on';

                let targets;
                if (hasExplicitVault) {
                    targets = [{ vaultId: explicitVault, externalPath: '' }];
                } else {
                    const tiers = resolveActiveTiers(context);
                    if (tiers.length > 0) {
                        targets = tiers.map(t => ({
                            vaultId: t.vaultId,
                            externalPath: t.externalPath ?? '',
                        }));
                    } else {
                        targets = [{
                            vaultId: getTargetWriteVaultId(context),
                            externalPath: settings.externalPath || '',
                        }];
                    }
                }

                const results = [];
                for (const target of targets) {
                    const resp = await fetch(`${PLUGIN_BASE}/sync`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: target.vaultId,
                            externalPath: target.externalPath,
                            force,
                            ...embedPayload,
                        }),
                    });
                    if (!resp.ok) {
                        const errText = await resp.text().catch(() => '');
                        throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
                    }
                    const data = await resp.json();
                    if (!data?.ok) {
                        throw new Error(data?.error || 'Sync failed');
                    }
                    results.push({
                        vaultId: data.vaultId ?? target.vaultId,
                        sync: data.sync ?? null,
                    });
                }

                await refreshVaultDropdown({ preserveStatus: results.length > 0 });
                if (results.length > 0) {
                    const syncSummary = (results.length === 1 && results[0].sync)
                        ? `Synced '${results[0].vaultId}': ${results[0].sync.pageCount} pages, ${results[0].sync.sectionCount} sections, ${results[0].sync.linkCount} links (${results[0].sync.syncMs}ms)`
                        : `Synced ${results.length} vault(s): ${results.map(r => r.vaultId).join(', ')}`;
                    if (serverPluginOutdated && serverPluginOutdatedMessage) {
                        setDrawerStatusStrip(`${syncSummary} \u00B7 ${serverPluginOutdatedMessage}`, 'warning');
                    } else {
                        setDrawerStatusStrip(syncSummary, 'success');
                    }
                }

                return JSON.stringify({
                    ok: true,
                    vaultId: results[0]?.vaultId ?? '',
                    vaultIds: results.map(r => r.vaultId),
                    sync: results[0]?.sync ?? null,
                    results,
                });
            } catch (err) {
                console.error('[RavenVault] /vault-sync error:', err);
                setDrawerStatusStrip(`Sync failed: ${err.message}`, 'error');
                return JSON.stringify({
                    ok: false,
                    error: err.message,
                    vaultId: '',
                    vaultIds: [],
                    sync: null,
                    results: [],
                });
            }
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-state',
        helpString: 'Get or set whether RavenVault is enabled (true, false, on, off, toggle).',
        returns: 'true or false',
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Optional state (true, false, on, off, toggle). Omit to read current state.',
                typeList: [argTypes.STRING],
                isRequired: false,
                enumList: ['true', 'false', 'on', 'off', 'toggle'],
            }),
        ],
        callback: async (_namedArgs, unnamedArgs) => {
            const settings = getSettings();
            const raw = (Array.isArray(unnamedArgs)
                ? String(unnamedArgs[0] ?? '')
                : String(unnamedArgs ?? '')).trim().toLowerCase();

            if (!raw) {
                return settings.enabled ? 'true' : 'false';
            }

            let nextEnabled;
            if (raw === 'true' || raw === 'on' || raw === '1' || raw === 'yes' || raw === 'enable' || raw === 'enabled') {
                nextEnabled = true;
            } else if (raw === 'false' || raw === 'off' || raw === '0' || raw === 'no' || raw === 'disable' || raw === 'disabled') {
                nextEnabled = false;
            } else if (raw === 'toggle') {
                nextEnabled = !settings.enabled;
            } else {
                const msg = `Invalid /vault-state value '${raw}'. Expected true, false, on, off, or toggle.`;
                console.warn('[RavenVault]', msg);
                notifyToast('warning', msg);
                return settings.enabled ? 'true' : 'false';
            }

            setMasterEnabled(nextEnabled);
            return nextEnabled ? 'true' : 'false';
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-select',
        helpString: 'Get or set the active Vault ID binding for a scope (global, character, group, chat).',
        returns: 'active bound vault ID (or comma-joined IDs / none)',
        namedArgumentList: [
            makeNamedArg({
                name: 'scope',
                description: 'Binding scope (global, character, group, chat).',
                typeList: [argTypes.STRING],
                isRequired: false,
                enumList: ['global', 'character', 'group', 'chat'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Vault ID to bind, or "none" to clear. Omit to read current binding.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const settings = getSettings();
            const context = getContext();
            const rawScope = String(namedArgs?.scope ?? '').trim().toLowerCase();
            const rawVault = (Array.isArray(unnamedArgs)
                ? String(unnamedArgs[0] ?? '')
                : String(unnamedArgs ?? '')).trim();

            const getScopeVault = scopeName => {
                if (scopeName === 'global') {
                    return String(settings.globalVaultId ?? '').trim() || 'none';
                }
                if (scopeName === 'character') {
                    const avatar = getActiveCharacterAvatar(context);
                    return avatar ? (String(settings.characterVaults?.[avatar] ?? '').trim() || 'none') : 'none';
                }
                if (scopeName === 'group') {
                    const gid = context?.groupId ? String(context.groupId) : '';
                    return gid ? (String(settings.groupVaults?.[gid] ?? '').trim() || 'none') : 'none';
                }
                if (scopeName === 'chat') {
                    return context?.chatMetadata
                        ? (getChatVaultOverride(context) || 'none')
                        : 'none';
                }
                return 'none';
            };

            if (rawScope && !ALLOWED_SELECT_SCOPES.has(rawScope)) {
                const msg = `Invalid /vault-select scope '${rawScope}'. Expected global, character, group, or chat.`;
                console.warn('[RavenVault]', msg);
                notifyToast('warning', msg);
                return 'none';
            }

            if (!rawVault) {
                if (rawScope) {
                    return getScopeVault(rawScope);
                }
                const tiers = resolveActiveTiers(context);
                return tiers.length > 0 ? tiers.map(t => t.vaultId).join(',') : 'none';
            }

            if (rawVault !== 'none' && !SAFE_VAULT_ID_RE.test(rawVault)) {
                const msg = `Invalid vaultId '${rawVault}'. Use 1-64 alphanumeric, underscore, or hyphen characters (or 'none').`;
                console.warn('[RavenVault]', msg);
                notifyToast('warning', msg);
                return rawScope ? getScopeVault(rawScope) : 'none';
            }

            let targetScope = rawScope;
            if (!targetScope) {
                if (context?.groupId) {
                    targetScope = 'group';
                } else if (getActiveCharacterAvatar(context)) {
                    targetScope = 'character';
                } else {
                    targetScope = 'global';
                }
            }

            if (targetScope === 'character') {
                const avatar = getActiveCharacterAvatar(context);
                if (!avatar) {
                    const msg = 'Cannot bind character vault: no active 1-on-1 character selected.';
                    console.warn('[RavenVault]', msg);
                    notifyToast('warning', msg);
                    return 'none';
                }
                if (rawVault === 'none') {
                    delete settings.characterVaults[avatar];
                } else {
                    settings.characterVaults[avatar] = rawVault;
                }
                saveSettingsDebounced();
            } else if (targetScope === 'group') {
                if (!context?.groupId) {
                    const msg = 'Cannot bind group vault: no active group chat.';
                    console.warn('[RavenVault]', msg);
                    notifyToast('warning', msg);
                    return 'none';
                }
                const gid = String(context.groupId);
                if (rawVault === 'none') {
                    delete settings.groupVaults[gid];
                } else {
                    settings.groupVaults[gid] = rawVault;
                }
                saveSettingsDebounced();
            } else if (targetScope === 'chat') {
                if (!context?.chatMetadata) {
                    const msg = 'Cannot bind chat vault: no active chat metadata.';
                    console.warn('[RavenVault]', msg);
                    notifyToast('warning', msg);
                    return 'none';
                }
                setChatVaultOverride(context, rawVault);
                if (typeof context.saveMetadata === 'function') {
                    await context.saveMetadata();
                }
            } else {
                settings.globalVaultId = rawVault;
                settings.vaultId = rawVault;
                saveSettingsDebounced();
            }

            if (rawVault !== 'none' && hasFetchedVaultList && !cachedVaultList.includes(rawVault) && serverPluginAvailable) {
                await refreshVaultDropdown({ preserveStatus: true });
            }
            refreshScopeControls(context);
            return getScopeVault(targetScope);
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-read',
        helpString: 'Read a RavenVault page (or one section heading) by title, alias, path, or [[wikilink]].',
        returns: 'formatted page Markdown or JSON result (or empty string if not found)',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Explicit vaultId to read from instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'scope',
                description: 'Active vault scope filter when vault= is omitted (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
            makeNamedArg({
                name: 'heading',
                description: 'Optional section heading filter.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'budget',
                description: 'Max token budget for returned page sections (80-2500).',
                typeList: [argTypes.NUMBER],
            }),
            makeNamedArg({
                name: 'return',
                description: 'Output format: prompt or json.',
                typeList: [argTypes.STRING],
                defaultValue: 'prompt',
                enumList: ['prompt', 'json'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Page title, alias, relative path, or [[wikilink]] to read.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const rawReturn = String(namedArgs?.return ?? 'prompt').trim().toLowerCase() || 'prompt';
            const returnMode = rawReturn === 'json' ? 'json' : 'prompt';
            const emptyResult = () => (returnMode === 'json' ? JSON.stringify({ ok: true, found: false }) : '');

            try {
                const target = (Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '')).trim();
                if (!target) {
                    return emptyResult();
                }

                const settings = getSettings();
                const context = getStContext();
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const heading = String(namedArgs?.heading ?? '').trim();
                const parsedBudget = Number(namedArgs?.budget);
                const tokenBudget = Number.isFinite(parsedBudget) && parsedBudget > 0
                    ? Math.min(2500, Math.max(80, Math.floor(parsedBudget)))
                    : undefined;

                let requestBody;
                if (hasExplicitVault) {
                    requestBody = {
                        vaultId: explicitVault,
                        externalPath: '',
                        target,
                        ...(heading ? { heading } : {}),
                        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                } else {
                    let tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0 && hasFetchedVaultList && cachedVaultList.length === 0 && serverPluginAvailable) {
                        await refreshVaultDropdown({ preserveStatus: true });
                        tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    }
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? settings.externalPath : '',
                        target,
                        ...(heading ? { heading } : {}),
                        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                }

                if (hasCompletedStatusCheck && !serverPluginAvailable) {
                    const missingMsg = formatPluginHttpError(404, '', { endpoint: '/status', pluginConnected: false });
                    notifyToast('warning', missingMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: missingMsg })
                        : '';
                }
                if (hasCompletedStatusCheck && serverPluginAvailable && !serverPluginCapabilities.agentTools) {
                    const outdatedMsg = serverPluginOutdatedMessage
                        || "Server Plugin update needed for /vault-read. Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
                    notifyToast('warning', outdatedMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: outdatedMsg })
                        : '';
                }

                const resp = await fetch(`${PLUGIN_BASE}/agent/read-page`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify(requestBody),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    if (resp.status === 404) {
                        const msg = formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/agent/read-page',
                            pluginConnected: serverPluginAvailable,
                        });
                        if (serverPluginAvailable) {
                            serverPluginCapabilities.agentTools = false;
                            syncAgentFunctionTools();
                            void refreshVaultDropdown();
                        }
                        notifyToast('warning', msg);
                        return returnMode === 'json'
                            ? JSON.stringify({ ok: false, found: false, error: msg })
                            : '';
                    }
                    throw new Error(`HTTP ${resp.status}: ${rawText}`);
                }
                const res = await resp.json();
                if (returnMode === 'json') {
                    return JSON.stringify(res);
                }
                if (!res?.found) {
                    return '';
                }
                return formatVaultReadPagePrompt(res);
            } catch (err) {
                console.error('[RavenVault] /vault-read error:', err);
                return emptyResult();
            }
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-neighbors',
        helpString: 'Inspect outgoing [[wikilinks]] and incoming backlinks for a RavenVault page.',
        returns: 'formatted graph neighbors summary or JSON result (or empty string if not found)',
        namedArgumentList: [
            makeNamedArg({
                name: 'vault',
                description: 'Explicit vaultId to inspect instead of active scoped vaults.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'scope',
                description: 'Active vault scope filter when vault= is omitted (all, global, character, group, chat).',
                typeList: [argTypes.STRING],
                defaultValue: 'all',
                enumList: ['all', 'global', 'character', 'group', 'chat'],
            }),
            makeNamedArg({
                name: 'direction',
                description: 'Link direction filter: both, outgoing, or backlinks.',
                typeList: [argTypes.STRING],
                defaultValue: 'both',
                enumList: ['both', 'outgoing', 'backlinks'],
            }),
            makeNamedArg({
                name: 'relation',
                description: 'Optional relationship predicate filter.',
                typeList: [argTypes.STRING],
            }),
            makeNamedArg({
                name: 'limit',
                description: 'Max number of links returned per direction (1-100).',
                typeList: [argTypes.NUMBER],
            }),
            makeNamedArg({
                name: 'return',
                description: 'Output format: prompt or json.',
                typeList: [argTypes.STRING],
                defaultValue: 'prompt',
                enumList: ['prompt', 'json'],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Page title, alias, relative path, or [[wikilink]] to inspect.',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            const rawReturn = String(namedArgs?.return ?? 'prompt').trim().toLowerCase() || 'prompt';
            const returnMode = rawReturn === 'json' ? 'json' : 'prompt';
            const emptyResult = () => (returnMode === 'json' ? JSON.stringify({ ok: true, found: false }) : '');

            try {
                const target = (Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '')).trim();
                if (!target) {
                    return emptyResult();
                }

                const settings = getSettings();
                const context = getStContext();
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const hasExplicitVault = Boolean(explicitVault && explicitVault !== 'none');
                const scopeRaw = String(namedArgs?.scope ?? 'all').trim().toLowerCase() || 'all';
                const dirRaw = String(namedArgs?.direction ?? 'both').trim().toLowerCase() || 'both';
                const normalizedDir = dirRaw === 'incoming' ? 'backlinks' : dirRaw;
                const direction = ALLOWED_NEIGHBOR_DIRECTIONS.has(normalizedDir) ? normalizedDir : 'both';
                const relationType = String(namedArgs?.relation ?? '').trim();
                const parsedLimit = Number(namedArgs?.limit);
                const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
                    ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
                    : undefined;

                let requestBody;
                if (hasExplicitVault) {
                    requestBody = {
                        vaultId: explicitVault,
                        externalPath: '',
                        target,
                        direction,
                        ...(relationType ? { relationType } : {}),
                        ...(limit !== undefined ? { limit } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                } else {
                    let tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0 && hasFetchedVaultList && cachedVaultList.length === 0 && serverPluginAvailable) {
                        await refreshVaultDropdown({ preserveStatus: true });
                        tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    }
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? settings.externalPath : '',
                        target,
                        direction,
                        ...(relationType ? { relationType } : {}),
                        ...(limit !== undefined ? { limit } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                }

                if (hasCompletedStatusCheck && !serverPluginAvailable) {
                    const missingMsg = formatPluginHttpError(404, '', { endpoint: '/status', pluginConnected: false });
                    notifyToast('warning', missingMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: missingMsg })
                        : '';
                }
                if (hasCompletedStatusCheck && serverPluginAvailable && !serverPluginCapabilities.agentTools) {
                    const outdatedMsg = serverPluginOutdatedMessage
                        || "Server Plugin update needed for /vault-neighbors. Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
                    notifyToast('warning', outdatedMsg);
                    return returnMode === 'json'
                        ? JSON.stringify({ ok: false, found: false, error: outdatedMsg })
                        : '';
                }

                const resp = await fetch(`${PLUGIN_BASE}/agent/neighbors`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify(requestBody),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    if (resp.status === 404) {
                        const msg = formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/agent/neighbors',
                            pluginConnected: serverPluginAvailable,
                        });
                        if (serverPluginAvailable) {
                            serverPluginCapabilities.agentTools = false;
                            syncAgentFunctionTools();
                            void refreshVaultDropdown();
                        }
                        notifyToast('warning', msg);
                        return returnMode === 'json'
                            ? JSON.stringify({ ok: false, found: false, error: msg })
                            : '';
                    }
                    throw new Error(`HTTP ${resp.status}: ${rawText}`);
                }
                const res = await resp.json();
                if (returnMode === 'json') {
                    return JSON.stringify(res);
                }
                if (!res?.found) {
                    return '';
                }
                return formatVaultNeighborsPrompt(res);
            } catch (err) {
                console.error('[RavenVault] /vault-neighbors error:', err);
                return emptyResult();
            }
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-episodic-status',
        helpString: 'Return JSON statistics for the current chat branch episodic memory ledger.',
        returns: 'JSON summary of active facts, open threads, superseded edges, and story arcs',
        callback: async () => {
            const settings = getSettings();
            try {
                const context = getStContext();
                const lineage = extractChatLineageAndPresence(context);
                if (!hasActiveChatLineage(lineage)) {
                    return JSON.stringify({
                        ok: false,
                        enabled: Boolean(settings.enableEpisodicMemory),
                        error: 'No active chat open.',
                    });
                }
                const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        scopeKey: lineage.scopeKey,
                        mainChat: lineage.mainChat,
                        chatId: lineage.chatId,
                        chatIntegrity: lineage.chatIntegrity,
                        chatName: lineage.chatName,
                        headMesId: lineage.headMesId,
                        activeSwipes: lineage.activeSwipes,
                        currentTick: lineage.currentTick,
                        includeCausalChains: false,
                    }),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, rawText, {
                        endpoint: '/episodic/inspect',
                        pluginConnected: serverPluginAvailable,
                    }));
                }
                const data = await resp.json();
                return JSON.stringify({
                    ok: Boolean(data?.ok ?? true),
                    enabled: Boolean(settings.enableEpisodicMemory),
                    branchId: data?.branchId ?? '',
                    stats: data?.stats ?? null,
                    activeEdgeCount: Array.isArray(data?.activeEdges) ? data.activeEdges.length : 0,
                    supersededEdgeCount: Array.isArray(data?.supersededEdges) ? data.supersededEdges.length : 0,
                    storyArcCount: Array.isArray(data?.storyArcs) ? data.storyArcs.length : 0,
                });
            } catch (err) {
                console.error('[RavenVault] /vault-episodic-status error:', err);
                return JSON.stringify({
                    ok: false,
                    enabled: Boolean(settings.enableEpisodicMemory),
                    error: err?.message || 'Unknown error',
                });
            }
        },
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'vault-consolidate',
        helpString: 'Run Memory Sleep to prune contradictions in the active chat\'s episodic ledger (Markdown vaults remain read-only).',
        returns: 'JSON summary of pruned contradictions in the active chat ledger',
        namedArgumentList: [
            makeNamedArg({
                name: 'dryrun',
                description: 'Preview contradiction pruning without mutating the chat ledger (true or false).',
                typeList: [argTypes.BOOLEAN],
                defaultValue: 'false',
                enumList: ['true', 'false'],
            }),
            makeNamedArg({
                name: 'mode',
                description: 'Memory Sleep mode: deterministic (no AI calls) or llm (AI contradiction audit).',
                typeList: [argTypes.STRING],
                enumList: ['deterministic', 'llm'],
            }),
            makeNamedArg({
                name: 'vault',
                description: 'Reserved compatibility flag (v2.0 Memory Sleep operates strictly on the per-chat ledger and never modifies Markdown vaults).',
                typeList: [argTypes.STRING],
            }),
        ],
        unnamedArgumentList: [
            makeUnnamedArg({
                description: 'Optional positional arguments (e.g. dryrun, true, false, deterministic, llm).',
                typeList: [argTypes.STRING],
                isRequired: false,
            }),
        ],
        callback: async (namedArgs, unnamedArgs) => {
            try {
                const settings = getSettings();
                const parseBool = (val) => {
                    const s = String(val ?? '').trim().toLowerCase();
                    if (s === 'true' || s === '1' || s === 'yes' || s === 'on' || s === 'dryrun' || s === 'dry-run' || s === 'dry_run') return true;
                    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
                    return null;
                };

                let dryRun = parseBool(namedArgs?.dryrun);
                let mode = String(namedArgs?.mode ?? '').trim().toLowerCase();
                if (!ALLOWED_CONSOLIDATION_MODES.has(mode)) {
                    mode = '';
                }

                const rawPositional = Array.isArray(unnamedArgs)
                    ? unnamedArgs.map(v => String(v ?? '')).join(' ')
                    : String(unnamedArgs ?? '');
                const tokens = rawPositional.trim().split(/\s+/).filter(Boolean);
                for (const token of tokens) {
                    const lower = token.toLowerCase();
                    if (lower.startsWith('dryrun=') || lower.startsWith('dry-run=') || lower.startsWith('dry_run=')) {
                        const parsed = parseBool(lower.split('=').slice(1).join('='));
                        if (parsed !== null) dryRun = parsed;
                        continue;
                    }
                    if (lower.startsWith('mode=')) {
                        const candidate = lower.split('=').slice(1).join('=').trim();
                        if (ALLOWED_CONSOLIDATION_MODES.has(candidate)) mode = candidate;
                        continue;
                    }
                    if (!mode && ALLOWED_CONSOLIDATION_MODES.has(lower)) {
                        mode = lower;
                        continue;
                    }
                    if (dryRun === null) {
                        const parsed = parseBool(lower);
                        if (parsed !== null) dryRun = parsed;
                    }
                }

                const effectiveDryRun = dryRun === true;
                const effectiveMode = ALLOWED_CONSOLIDATION_MODES.has(mode)
                    ? mode
                    : settings.episodicConsolidationMode;
                const explicitVault = String(namedArgs?.vault ?? '').trim();
                const targetVaultId = (explicitVault && explicitVault !== 'none')
                    ? explicitVault
                    : null;

                if (isConsolidationRunning) {
                    return JSON.stringify({
                        ok: false,
                        error: 'Memory Sleep is already running.',
                    });
                }

                const entryWarn = getMemorySleepPausedWarning(settings);
                if (entryWarn) {
                    setDrawerEpisodicStatus(entryWarn, 'warning');
                    notifyToast('warning', entryWarn);
                    return JSON.stringify({
                        ok: false,
                        skipped: true,
                        error: entryWarn,
                    });
                }

                const expectedChatKey = getCurrentEpisodicChatKey();
                const isStillTargetChat = () => {
                    const s = getSettings();
                    return Boolean(
                        !extensionDisabled
                        && s.enabled
                        && s.enableEpisodicMemory
                        && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey),
                    );
                };
                const signal = startConsolidateAbortSignal();
                isConsolidationRunning = true;
                episodicStatusRequestSeq += 1;
                syncConsolidationBusyUi(true, effectiveDryRun ? 'Previewing Memory Sleep...' : 'Running Memory Sleep...');
                try {
                    const data = await runMemorySleepConsolidation({
                        mode: effectiveMode,
                        dryRun: effectiveDryRun,
                        vaultId: targetVaultId,
                        onProgress: (msg) => {
                            if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
                        },
                        setStatus: (msg, state) => {
                            if (isStillTargetChat()) setDrawerEpisodicStatus(msg, state);
                        },
                        signal,
                    });

                    const sameChatNow = isStillTargetChat();
                    if (!sameChatNow) {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    }
                    if (!data || data.ok === false || data.skipped) {
                        return JSON.stringify(data || { ok: false, error: 'Memory Sleep cancelled.' });
                    }
                    const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data, {
                        dryRun: effectiveDryRun,
                    });
                    if (sameChatNow) {
                        setDrawerEpisodicStatus(doneMsg, doneTone);
                        void refreshEpisodicStatusReadout(getStContext(), {
                            skipPendingBatchRecovery: true,
                            preserveStatusText: doneMsg,
                            preserveStatusState: doneTone,
                        });
                    }
                    const updatedFiles = Array.isArray(data?.updatedFiles)
                        ? data.updatedFiles
                        : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
                    if (!effectiveDryRun && hasModifiedConsolidationPages(data)) {
                        if (sameChatNow && typeof activeModalConsolidationSync === 'function') {
                            await activeModalConsolidationSync({ updatedFiles });
                        } else {
                            await refreshVaultDropdown();
                        }
                    }
                    if (sameChatNow && typeof activeModalEpisodicRefresh === 'function') {
                        void activeModalEpisodicRefresh();
                    }
                    return JSON.stringify(data);
                } catch (err) {
                    const sameChatNow = isStillTargetChat();
                    if (!sameChatNow) {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    } else if (isAbortError(err)) {
                        episodicStatusRequestSeq += 1;
                        const cancelMsg = String(err?.message || '').includes('timeline changed')
                            ? 'Memory Sleep cancelled: chat timeline changed.'
                            : 'Memory Sleep cancelled.';
                        setDrawerEpisodicStatus(cancelMsg, 'warning');
                    } else {
                        episodicStatusRequestSeq += 1;
                        setDrawerEpisodicStatus(`Memory Sleep failed: ${err?.message || 'Unknown error'}`, 'error');
                    }
                    throw err;
                } finally {
                    clearConsolidateAbortSignal(signal);
                    isConsolidationRunning = false;
                    syncConsolidationBusyUi(false);
                }
            } catch (err) {
                console.error('[RavenVault] /vault-consolidate error:', err);
                return JSON.stringify({
                    ok: false,
                    error: err?.message || 'Unknown error',
                });
            }
        },
    }));
}

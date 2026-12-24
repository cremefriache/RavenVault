/**
 * SillyTavern `1.20.1` UI Extension: Passive Markdown Vault Wiki-RAG (`v1.4.1`).
 *
 * Served from `/scripts/extensions/third-party/st-vault-rag/index.js` and paired with
 * the `st-vault-rag` Server Plugin (`/api/plugins/st-vault-rag/*`).
 */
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
    createEmptyStateCard,
    createImportToolbar,
    createNoteRow,
    createOnboardingCard,
    createRetrievalPreview,
    createStatusLine,
    createVaultManagerWorkspace,
    createWalkthroughView,
    extractHeadingOutlineClient,
    getNotePinTooltip,
    inspectMarkdownNoteClient,
} from './molecules.js';

export const EXTENSION_NAME = 'st_vault_rag';
export const EXTENSION_PROMPT_KEY = 'st_vault_rag';
export const EXTENSION_VERSION = '1.4.1';
const PLUGIN_BASE = '/api/plugins/st-vault-rag';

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
        const title = String(note.title ?? relPath);
        const entityType = String(note.entity_type ?? '');
        const leadSummary = String(note.lead_summary ?? '');
        const aliases = Array.isArray(note.aliases) ? note.aliases : [];
        const tags = Array.isArray(note.tags) ? note.tags : [];

        let matchScore = 0;
        let bodySnippet = '';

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

            if (!titleHit && !aliasHit && !tagHit && !pathOrTypeHit && !summaryHit && !bodyHit) {
                continue;
            }

            if (titleExact) matchScore = 120;
            else if (titlePrefix) matchScore = 100;
            else if (titleHit) matchScore = 85;
            else if (aliasHit || tagHit) matchScore = 70;
            else if (pathOrTypeHit) matchScore = 55;
            else if (summaryHit) matchScore = 40;

            if (bodyHit) {
                const ftsBonus = Math.min(25, Math.max(1, Number(bodyHit.score ?? 1) || 1));
                matchScore = Math.max(matchScore, 20 + ftsBonus);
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

export const SCENE_GROUNDING_PROMPT_TEMPLATE = [
    '[Canon Ground Truth — Active Setting & Customs]',
    'Treat the retrieved canon below as binding truth for sensory details, architecture, local customs, coinage, laws, and NPCs—overriding generic fantasy defaults. Weave relevant details naturally into the scene without lore-dumping, and keep [Secret] lore hidden from unauthorized characters.',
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
let hasCompletedStatusCheck = false;
let serverPluginVersion = null;
let serverPluginOutdated = false;
let serverPluginOutdatedMessage = '';
let serverPluginCapabilities = {
    agentTools: false,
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
const NOTE_LIST_RENDER_CAP = 200;
const LARGE_VAULT_FILTER_DEBOUNCE_THRESHOLD = 120;

function isAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const abortErr = new Error('Compilation cancelled.');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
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
let lastQueryMeta = {
    text: '',
    latencyMs: 0,
    tokenEstimate: 0,
    hitCount: 0,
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
    const noticeEl = getById('st_vault_rag_pinned_context_notice');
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
            syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, context);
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
        syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, context);
        return cachedDrawerPinnedSummary;
    } catch {
        if (reqSeq === pinnedSummaryRequestSeq) {
            cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(noticeEl, cachedDrawerPinnedSummary, context);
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

function escapeStMacros(text) {
    return String(text ?? '')
        .replace(/\{(?=\{)/g, '{\u200B')
        .replace(/<((?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP))>/gi, '<\u200B$1>')
        .replace(/<(\||(?:channel|turn)\|>|(?:start_of_turn|end_of_turn)>)/gi, '<\u200B$1');
}

function notifyToast(level, message, title = 'RavenVault') {
    const fn = globalThis.toastr?.[level];
    if (typeof fn === 'function') {
        fn.call(globalThis.toastr, message, title);
    }
}

function stateToTone(state) {
    if (state === 'success' || state === 'ready') return 'ready';
    if (state === 'warning' || state === 'warn') return 'warn';
    if (state === 'error' || state === 'danger') return 'danger';
    if (state === 'accent') return 'accent';
    return 'neutral';
}

function setStatusElementState(el, message, state = 'neutral') {
    if (!el) return;
    if (typeof message === 'string') {
        el.textContent = message;
    }
    const tone = stateToTone(state);
    el.setAttribute?.('data-tone', tone);
    if (el.dataset) {
        el.dataset.tone = tone;
    }
    el.classList?.toggle?.('is-error', state === 'error' || tone === 'danger');
    el.classList?.toggle?.('is-warning', state === 'warning' || tone === 'warn');
    el.classList?.toggle?.('is-success', state === 'success' || tone === 'ready');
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
    if (!extension_settings[EXTENSION_NAME] || typeof extension_settings[EXTENSION_NAME] !== 'object') {
        extension_settings[EXTENSION_NAME] = {
            ...DEFAULT_SETTINGS,
            characterVaults: {},
            groupVaults: {},
        };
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
    if (typeof settings.promptTemplate !== 'string') {
        settings.promptTemplate = DEFAULT_SETTINGS.promptTemplate;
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
        return "Server plugin not detected (HTTP 404). From your SillyTavern root folder run 'node plugins.js install https://github.com/cremefriache/RavenVault.git', set 'enableServerPlugins: true' in config.yaml (Node v22.5+), and restart SillyTavern.";
    }

    if (endpoint === '/compile' && code === 502 && /upstream compiler request failed:\s*fetch failed/i.test(parsedError || body)) {
        const urlLabel = compilerApiUrl || getSettings().compilerApiUrl || DEFAULT_SETTINGS.compilerApiUrl;
        return `Compiler LLM unreachable at ${urlLabel}. Use 'Import Notes & Docs' for instant 0-LLM indexing of .txt/.md/.pdf/.docx, or set Compiler LLM URL under Import & Add Lore.`;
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

export function resolveActiveTiers(context = getContext(), { scope = 'all' } = {}) {
    const settings = getSettings();
    const normalizedScope = String(scope ?? 'all').trim().toLowerCase() || 'all';
    if (!ALLOWED_SCOPES.has(normalizedScope)) {
        return [];
    }

    const raw = [];

    const chatVault = String(context?.chatMetadata?.st_vault_rag_vault ?? '').trim();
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
        const extPath = getEffectiveExternalPath(settings);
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

function computeIsNullLibrary(vaults = cachedVaultList, totalNotes = cachedTotalNotes, settings = getSettings()) {
    const extPath = getEffectiveExternalPath(settings);
    const hasCustomVaultDir = Boolean(extPath || (canUseExternalVaultPaths() && String(settings?.vaultDir || '').trim()));
    const hasNumericTotalNotes = typeof totalNotes === 'number' && Number.isFinite(totalNotes);
    return !hasCustomVaultDir && (vaults.length === 0 || (hasNumericTotalNotes && totalNotes === 0));
}

function syncLibraryStateUi() {
    const isNull = computeIsNullLibrary();
    setElementHidden(getById('st_vault_rag_empty_onboarding'), !isNull, '');
    setElementHidden(getById('st_vault_rag_vault_card'), isNull, '');
    setElementHidden(getById('st_vault_rag_import_details'), isNull, '');
    setElementHidden(getById('st_vault_rag_preview_details'), isNull, '');
}

function formatTargetIndicatorText(context = getContext()) {
    const settings = getSettings();
    const tiers = resolveActiveTiers(context);
    const globalTier = tiers.find(t => t.tier === 'global');
    const overrideTiers = tiers.filter(t => t.tier !== 'global');

    const tierLabel = tier => {
        if (tier === 'chat') return 'Chat';
        if (tier === 'group') return 'Group';
        if (tier === 'character') return 'Character';
        return 'Vault';
    };

    const formatVaultWithCount = (vaultId, includeCount) => {
        if (!includeCount) return vaultId;
        const count = cachedVaultCounts?.[vaultId];
        if (typeof count === 'number' && Number.isFinite(count)) {
            return `${vaultId} (${count} ${count === 1 ? 'note' : 'notes'})`;
        }
        return vaultId;
    };

    const parts = [];
    if (globalTier) {
        parts.push(formatVaultWithCount(globalTier.vaultId, Boolean(settings.enabled)));
    }
    for (const ov of overrideTiers) {
        const prefix = `${tierLabel(ov.tier)}: ${ov.vaultId}`;
        parts.push(parts.length > 0 ? `+ ${prefix}` : prefix);
    }

    const summary = parts.join(' ');
    if (!settings.enabled) {
        if (!summary) {
            return cachedVaultList.length === 0 ? 'Paused' : 'Paused \u00B7 No vault selected';
        }
        return `Paused \u00B7 ${summary}`;
    }
    if (!summary) {
        return 'Active: No vault selected';
    }
    return `Active: ${summary}`;
}

function refreshTargetIndicators(context = getContext()) {
    const writeTarget = getTargetWriteVaultId(context);

    const targetEl = getById('st_vault_rag_target_indicator');
    if (targetEl) {
        const settings = getSettings();
        const activeTiers = resolveActiveTiers(context);
        const tone = !settings.enabled
            ? 'neutral'
            : (activeTiers.length > 0 ? 'ready' : 'warn');
        targetEl.textContent = formatTargetIndicatorText(context);
        targetEl.setAttribute?.('data-tone', tone);
        if (targetEl.dataset) targetEl.dataset.tone = tone;
    }

    const drawerImportEl = getById('st_vault_rag_drawer_import_target');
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
            tokenEstimate: 0,
            latencyMs: 0,
            gatedOut: true,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: getEffectiveEmbedderMode(settings),
                embedderFallbackReason: null,
            },
        };
    }

    const context = getContext();
    const tiers = resolveActiveTiers(context, { scope });
    if (tiers.length === 0) {
        return {
            injectedPrompt: '',
            hits: [],
            neighborSummaries: [],
            tokenEstimate: 0,
            latencyMs: 0,
            gatedOut: true,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: getEffectiveEmbedderMode(settings),
                embedderFallbackReason: null,
            },
        };
    }

    const resp = await fetch(`${PLUGIN_BASE}/query`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            vaultId: tiers[0].vaultId,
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
        }),
    });

    if (!resp.ok) {
        throw new Error(`Vault RAG query HTTP ${resp.status}: ${await resp.text()}`);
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
    if (meta.hitCount === 0 && !meta.text) {
        if (meta.telemetry) {
            return `0 hits \u00B7 gated (${formatTelemetryReadout(meta.telemetry)}, ${meta.latencyMs}ms)`;
        }
        return `0 hits \u00B7 gated (${meta.latencyMs}ms)`;
    }
    const fallbackSuffix = meta.telemetry?.embedderFallbackReason
        ? ` \u00B7 fallback: ${meta.telemetry.embedderFallbackReason}`
        : '';
    return `~${meta.tokenEstimate} tok \u00B7 ${meta.hitCount} hit(s) \u00B7 ${meta.linkCount} link(s) (${meta.latencyMs}ms)${fallbackSuffix}`;
}

function formatDrawerPreviewSummary(meta) {
    if (!meta || !meta.hasRun) {
        return 'Last turn: waiting for chat...';
    }
    if (meta.hitCount > 0) {
        const noteWord = meta.hitCount === 1 ? 'note' : 'notes';
        return `Last turn: ${meta.hitCount} ${noteWord} (~${meta.tokenEstimate} tok)`;
    }
    if (meta.text) {
        return `Last turn: retrieved (~${meta.tokenEstimate} tok)`;
    }
    return 'Last turn: 0 hits (gated out)';
}

function syncDrawerPreviewSummary() {
    const summaryEl = getById('st_vault_rag_preview_summary');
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
    const summaryEl = getById('st_vault_rag_modal_retrieval_summary');
    if (summaryEl) {
        summaryEl.textContent = formatRetrievalSummary(lastQueryMeta);
    }
    const modalPreviewEl = getById('st_vault_rag_modal_last_preview');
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
        linkCount: Array.isArray(result?.neighborSummaries) ? result.neighborSummaries.length : 0,
        hasRun: Boolean(result),
        telemetry,
    };

    const previewEl = getById('st_vault_rag_last_preview');
    const statusEl = getById('st_vault_rag_status_line');
    if (previewEl) {
        previewEl.value = textToShow || formatGatedPreviewValue(lastQueryMeta);
    }
    if (statusEl && result) {
        const fallbackNote = telemetry?.embedderFallbackReason
            ? ` | Fallback: ${telemetry.embedderFallbackReason}`
            : '';
        if (serverPluginOutdated && serverPluginOutdatedMessage) {
            setStatusElementState(
                statusEl,
                `${serverPluginOutdatedMessage}${fallbackNote}`,
                'warning',
            );
        } else {
            setStatusElementState(
                statusEl,
                `Last query: ${lastQueryMeta.latencyMs}ms | ~${lastQueryMeta.tokenEstimate} tok | ${lastQueryMeta.hitCount} section(s), ${lastQueryMeta.linkCount} 1-hop link(s)${fallbackNote}`,
                'neutral',
            );
        }
    }
    syncDrawerPreviewSummary();
    syncModalPreviewReadout();
}

function clearPromptAndUi({ clearUi = false } = {}) {
    const settings = getSettings();
    setExtensionPrompt(
        EXTENSION_PROMPT_KEY,
        '',
        settings.position,
        settings.depth,
        settings.scanWorldInfo,
        settings.role,
    );
    if (clearUi) {
        lastQueryMeta = {
            text: '',
            latencyMs: 0,
            tokenEstimate: 0,
            hitCount: 0,
            linkCount: 0,
            hasRun: false,
            telemetry: null,
        };
        const previewEl = getById('st_vault_rag_last_preview');
        const statusEl = getById('st_vault_rag_status_line');
        if (previewEl) previewEl.value = '';
        if (!serverPluginAvailable) {
            const offlineTone = nimoWalkthroughVariant === 'nimo_multiplayer'
                ? 'neutral'
                : (nimoWalkthroughVariant === 'nimo_branch' ? 'warning' : 'error');
            const offlineFallback = nimoWalkthroughVariant === 'nimo_multiplayer'
                ? 'RavenVault is paused on NimoTavern Multiplayer.'
                : (nimoWalkthroughVariant === 'nimo_branch'
                    ? 'NimoFramework backend not loaded yet. Switch RavenVault to the nimo branch and reload.'
                    : 'Server plugin unavailable. Enable enableServerPlugins in config.yaml.');
            setStatusElementState(
                statusEl,
                serverPluginLastError || offlineFallback,
                offlineTone,
            );
        } else if (serverPluginOutdated && serverPluginOutdatedMessage) {
            setStatusElementState(statusEl, serverPluginOutdatedMessage, 'warning');
        } else {
            setStatusElementState(statusEl, 'Vault RAG ready', 'neutral');
        }
        syncDrawerPreviewSummary();
        syncModalPreviewReadout();
    }
}

function updateKvWarning(position) {
    const warnEl = getById('st_vault_rag_kv_warning');
    if (!warnEl) return;
    const isNonInChat = Number(position) !== IN_CHAT_POSITION;
    setElementHidden(warnEl, !isNonInChat);
}

function updateEmbedderUi(embedderMode) {
    const boxEl = getById('st_vault_rag_openai_embedder_box');
    if (!boxEl) return;
    const isOpenAi = embedderMode === 'openai';
    setElementHidden(boxEl, !isOpenAi);
}

function syncEmbedderModeSelectUi(settings = getSettings()) {
    const selectEl = getById('st_vault_rag_embedder_mode');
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
    const globalEl = getById('st_vault_rag_vault_id');
    const activeCountEl = getById('st_vault_rag_active_vault_count');
    const scopeLabelEl = getById('st_vault_rag_scope_label');
    const scopeEl = getById('st_vault_rag_scope_vault_id');
    const scopeHintEl = getById('st_vault_rag_scope_hint');
    const chatEl = getById('st_vault_rag_chat_vault_id');
    const overridesDetailsEl = getById('st_vault_rag_overrides_details');
    const overridesBadgeEl = getById('st_vault_rag_overrides_badge');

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

    const extRowEl = getById('st_vault_rag_external_path_row');
    const extTextEl = getById('st_vault_rag_external_path_text');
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

    const chatVal = String(context?.chatMetadata?.st_vault_rag_vault ?? '').trim() || 'none';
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
export async function stVaultRagInterceptor(chat, _contextSize, _abort, type) {
    const settings = getSettings();
    // Always clear previous turn's prompt first so stale lore never persists across 0-hit or quiet turns.
    setExtensionPrompt(
        EXTENSION_PROMPT_KEY,
        '',
        settings.position,
        settings.depth,
        settings.scanWorldInfo,
        settings.role,
    );

    if (type === 'quiet') return;
    if (!settings.enabled || type === 'impersonate') return;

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
globalThis.stVaultRagInterceptor = stVaultRagInterceptor;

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
        try {
            const temp = document.createElement('textarea');
            temp.value = value;
            if (temp.style) {
                temp.style.position = 'fixed';
                temp.style.opacity = '0';
            }
            document.body.appendChild(temp);
            temp.select?.();
            copied = Boolean(document.execCommand?.('copy'));
            temp.remove?.();
        } catch {
            copied = false;
        }
    }
    if (copied && btnEl) {
        const prev = btnEl.textContent;
        btnEl.textContent = 'Copied!';
        setTimeout(() => {
            if (btnEl.textContent === 'Copied!') {
                btnEl.textContent = prev || 'Copy';
            }
        }, 1400);
    }
    return copied;
}

function bindWalkthroughCopyButtons(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    const copyBtns = rootEl.querySelectorAll('.st-vault-rag-copy-btn');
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
    const suffix = detail && !/server plugin not detected/i.test(detail)
        ? ` (${detail})`
        : '';
    return {
        text: `Server Plugin not detected yet${suffix}. Complete the 3 steps above and click Check Connection.`,
        state: 'warning',
    };
}

function bindDrawerRecheckButton() {
    const recheckBtn = getById('st_vault_rag_recheck_btn');
    if (!recheckBtn || recheckBtn.dataset?.rvBoundRecheck === '1') return;
    if (recheckBtn.dataset) recheckBtn.dataset.rvBoundRecheck = '1';
    const onRecheckClick = async () => {
        const setupStatusEl = getById('st_vault_rag_setup_status');
        if ('disabled' in recheckBtn) recheckBtn.disabled = true;
        recheckBtn?.setAttribute?.('aria-busy', 'true');
        setStatusElementState(setupStatusEl, 'Checking connection to RavenVault Server Plugin...', 'neutral');
        try {
            await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
        } finally {
            if ('disabled' in recheckBtn) recheckBtn.disabled = false;
            recheckBtn?.setAttribute?.('aria-busy', 'false');
        }
    };
    if (typeof recheckBtn.addEventListener === 'function') {
        recheckBtn.addEventListener('click', onRecheckClick);
    } else if (typeof $ === 'function') {
        $('#st_vault_rag_recheck_btn').on('click', onRecheckClick);
    }
}

function syncPluginConnectionUi() {
    if (!serverPluginAvailable && hydratedWalkthroughVariant !== nimoWalkthroughVariant && hasFullDom()) {
        const existingWalkthrough = getById('st_vault_rag_setup_walkthrough');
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

    const walkthroughEl = getById('st_vault_rag_setup_walkthrough');
    const connectedViewEl = getById('st_vault_rag_connected_view');
    const setupStatusEl = getById('st_vault_rag_setup_status');

    setElementHidden(walkthroughEl, serverPluginAvailable);
    setElementHidden(connectedViewEl, !serverPluginAvailable);

    if (!serverPluginAvailable && setupStatusEl) {
        const offlineStatus = getWalkthroughOfflineStatus(nimoWalkthroughVariant, serverPluginLastError);
        setStatusElementState(setupStatusEl, offlineStatus.text, offlineStatus.state);
    }
    syncMasterEnabledUi(getSettings().enabled);
}

export async function refreshVaultDropdown({ toastOnReconnect = false, toastOnStillMissing = false, skipPinnedSummary = false } = {}) {
    const settings = getSettings();
    const statusEl = getById('st_vault_rag_status_line');
    const wasOffline = !serverPluginAvailable;
    let lastHttpStatus = 0;
    let lastRawErrorBody = '';
    try {
        const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: getRequestHeaders() });
        if (!resp.ok) {
            lastHttpStatus = Number(resp.status) || 0;
            lastRawErrorBody = await resp.text().catch(() => '');
            throw new Error(formatPluginHttpError(resp.status, lastRawErrorBody, { endpoint: '/status' }));
        }
        const data = await resp.json();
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
        syncPluginConnectionUi();
        refreshScopeControls(getContext(), { skipPinnedSummary });
        syncAgentFunctionTools();
        const vaultCount = data.vaults?.length ?? 0;
        const readyMsg = cachedTotalNotes !== null
            ? `Ready \u00B7 ${vaultCount} ${vaultCount === 1 ? 'vault' : 'vaults'} (${cachedTotalNotes} ${cachedTotalNotes === 1 ? 'note' : 'notes'})`
            : `Vault plugin ready (${vaultCount} vault(s))`;
        if (serverPluginOutdated && serverPluginOutdatedMessage) {
            setStatusElementState(statusEl, serverPluginOutdatedMessage, 'warning');
        } else {
            setStatusElementState(statusEl, readyMsg, 'neutral');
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
        hasCompletedStatusCheck = true;
        serverPluginAvailable = false;
        serverPluginVersion = null;
        serverPluginOutdated = false;
        serverPluginOutdatedMessage = '';
        const disconnect = classifyPluginDisconnect(lastHttpStatus, lastRawErrorBody);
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
            nimoWalkthroughVariant = 'self_hosted';
        }
        serverPluginCapabilities = {
            agentTools: false,
            runtime: detectedNimoClient ? 'nimo' : 'node',
            localTransformers: !detectedNimoClient,
            externalVaultPaths: !detectedNimoClient,
            fsWatch: !detectedNimoClient,
        };
        serverPluginLastError = err.message || 'HTTP 404';
        syncEmbedderModeSelectUi(settings);
        syncPluginConnectionUi();
        refreshScopeControls(getContext(), { skipPinnedSummary });
        syncAgentFunctionTools();
        if (nimoWalkthroughVariant === 'nimo_multiplayer') {
            setStatusElementState(statusEl, 'RavenVault is paused on NimoTavern Multiplayer.', 'neutral');
        } else if (nimoWalkthroughVariant === 'nimo_branch') {
            setStatusElementState(statusEl, err.message, 'warning');
        } else {
            setStatusElementState(
                statusEl,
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
                        : 'Server Plugin still not detected. Make sure SillyTavern was restarted with enableServerPlugins: true.',
            );
        }
        return false;
    }
}

function defaultDrawerSetStatus(msg, state = 'neutral') {
    const statusEl = getById('st_vault_rag_status_line');
    setStatusElementState(statusEl, msg, state);
}

function setActivityBarEl(el, message = '') {
    if (!el) return;
    const msg = String(message ?? '').trim();
    const active = Boolean(msg);
    const textEl = el.querySelector?.('.st-vault-rag-activity-text');
    if (textEl) {
        textEl.textContent = msg;
    } else {
        el.textContent = msg;
    }
    el.setAttribute?.('aria-busy', active ? 'true' : 'false');
    setElementHidden(el, !active);
}

function setDrawerImportActivity(message = '') {
    setActivityBarEl(getById('st_vault_rag_onboarding_activity'), message);
    setActivityBarEl(getById('st_vault_rag_drawer_import_activity'), message);
}

function setDrawerImportBusy(busy, message = '') {
    const isBusy = Boolean(busy);
    setDrawerImportActivity(isBusy ? message : '');

    const onboardingRoot = getById('st_vault_rag_empty_onboarding');
    onboardingRoot?.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');

    const buttonIds = [
        'st_vault_rag_onboarding_import_md_btn',
        'st_vault_rag_onboarding_import_folder_btn',
        'st_vault_rag_onboarding_import_lorebook_btn',
        'st_vault_rag_onboarding_import_active_wi_btn',
        'st_vault_rag_import_active_wi',
    ];
    for (const id of buttonIds) {
        const btn = getById(id);
        if (!btn) continue;
        if ('disabled' in btn) btn.disabled = isBusy;
        btn.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
        btn.classList?.toggle?.('is-disabled', isBusy);
        btn.classList?.toggle?.('st-vault-rag-btn-disabled', isBusy);
    }

    const inputIds = [
        'st_vault_rag_import_md',
        'st_vault_rag_import_folder',
        'st_vault_rag_import_lorebook',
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
            lbl.classList?.toggle?.('st-vault-rag-btn-disabled', isBusy);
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
        containerEl: getById('st_vault_rag_compiler_card'),
        sourceEl: getById('st_vault_rag_compiler_source'),
        customBoxEl: getById('st_vault_rag_compiler_custom_box'),
        urlEl: getById('st_vault_rag_compiler_api_url'),
        testBtnEl: getById('st_vault_rag_test_compiler_btn'),
        statusEl: getById('st_vault_rag_compiler_status'),
        compileLabelEl: getById('st_vault_rag_compile_doc_label'),
        compileInputEl: getById('st_vault_rag_compile_doc'),
        cancelBtnEl: getById('st_vault_rag_cancel_compile_btn'),
    };
    const modal = activeModalCompilerRefs || {
        containerEl: getById('st_vault_rag_modal_compiler_details'),
        sourceEl: getById('st_vault_rag_modal_compiler_source'),
        customBoxEl: getById('st_vault_rag_modal_compiler_custom_box'),
        urlEl: getById('st_vault_rag_modal_compiler_api_url'),
        testBtnEl: getById('st_vault_rag_modal_test_compiler_btn'),
        statusEl: getById('st_vault_rag_modal_compiler_status'),
        compileLabelEl: getById('st_vault_rag_modal_compile_doc_label'),
        compileInputEl: getById('st_vault_rag_modal_compile_doc'),
        cancelBtnEl: getById('st_vault_rag_modal_cancel_compile_btn'),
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
            target.compileLabelEl.classList?.toggle?.('st-vault-rag-btn-disabled', effectiveDisabled);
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
    const fallbackInput = getById('st_vault_rag_compiler_api_url');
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
        const reply = await ctx.generateRaw({
            systemPrompt: escapeStMacros(extractSystemPrompt),
            prompt: escapeStMacros(chunkPrompt),
            responseLength: 1400,
            trimNames: false,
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
        const pageReply = await ctx.generateRaw({
            systemPrompt: escapeStMacros(pageSystemPrompt),
            prompt: escapeStMacros(entity.userPrompt),
            responseLength: entity.isMerge ? 1300 : 900,
            trimNames: false,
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
    const rawReply = await ctx.generateRaw({
        systemPrompt: escapeStMacros(prepData.systemPrompt),
        prompt: escapeStMacros(prepData.userPrompt),
        responseLength: 1400,
        trimNames: false,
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

async function openPluginSetupModal(context = getContext()) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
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
                const offlineStatus = getWalkthroughOfflineStatus(nimoWalkthroughVariant, serverPluginLastError);
                setStatusElementState(currentView.statusEl, offlineStatus.text, offlineStatus.state);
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
    };
    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    if (typeof context?.Popup === 'function') {
        setupPopup = new context.Popup(modalEl, textType, '', popupOptions);
        await setupPopup.show();
    } else {
        await context.callGenericPopup(modalEl, textType, '', popupOptions);
    }

    if (shouldOpenManagerAfterClose && serverPluginAvailable) {
        await openVaultManagerModal();
    }
}

async function openVaultManagerModal() {
    const context = getContext();
    const settings = getSettings();
    if (typeof context?.Popup !== 'function' && typeof context?.callGenericPopup !== 'function') {
        notifyToast('warning', 'Popup API is unavailable in this environment.');
        return;
    }

    if (!serverPluginAvailable) {
        const reconnected = await refreshVaultDropdown({ toastOnReconnect: true });
        if (!reconnected) {
            await openPluginSetupModal(context);
            return;
        }
    }
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;

    const workspace = createVaultManagerWorkspace(document, {
        defaultCompilerApiUrl: DEFAULT_SETTINGS.compilerApiUrl,
    });
    const {
        modalEl,
        modalEnabledCheckbox,
        vaultSelect,
        createNameInput,
        createBtn,
        deleteVaultBtn,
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
        confirmBarRes,
        modalActivity,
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
    const confirmYesBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_confirm_yes_btn');
    const confirmNoBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_confirm_no_btn');
    const guardSaveBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_guard_save_btn');
    const guardDiscardBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_guard_discard_btn');
    const guardCancelBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_guard_cancel_btn');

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
            ? notesListEl.querySelectorAll('.st-vault-rag-note-row')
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
                ? row.querySelector('.st-vault-rag-note-select')
                : (Array.isArray(row.children)
                    ? row.children.find(c => String(c?.className ?? '').includes('st-vault-rag-note-select'))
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
        let state = 'ready';
        let label = 'Ready';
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
            modalCompileActiveNoteBtn.classList?.toggle?.('st-vault-rag-btn-disabled', shouldDisable);
            modalCompileActiveNoteBtn.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
            let nextTitle = `Split '${loadedRelPath}' into cross-linked wiki pages and mute the original source note`;
            if (!readiness.ready) {
                nextTitle = readiness.message;
            } else if (isCompilerRunning) {
                nextTitle = 'AI Wiki Compiler is currently running...';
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
            modalMergeNoteBtn.classList?.toggle?.('st-vault-rag-btn-disabled', btnDisabled);
            modalMergeNoteBtn.setAttribute?.('aria-disabled', btnDisabled ? 'true' : 'false');

            let mergeTitle = `Merge '${loadedRelPath}' into '${selectedTarget}' with AI and mute '${loadedRelPath}'`;
            if (!readiness.ready) {
                mergeTitle = readiness.message;
            } else if (isCompilerRunning) {
                mergeTitle = 'AI Wiki Compiler is currently running...';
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

    function syncModalActionStates() {
        const hasNotePath = Boolean(String(notePathInput?.value ?? '').trim());
        const canDeleteVault = Boolean(
            currentVaultId
            && currentVaultId !== 'none'
            && cachedVaultList.length > 0
            && cachedVaultList.includes(currentVaultId),
        );
        if (deleteNoteBtn && 'disabled' in deleteNoteBtn) {
            deleteNoteBtn.disabled = isBusy || !hasNotePath;
        }
        if (deleteVaultBtn && 'disabled' in deleteVaultBtn) {
            deleteVaultBtn.disabled = isBusy || !canDeleteVault;
        }
        if (saveNoteBtn && 'disabled' in saveNoteBtn) {
            saveNoteBtn.disabled = isBusy;
        }
        if (newNoteBtn && 'disabled' in newNoteBtn) {
            newNoteBtn.disabled = isBusy;
        }
        if (createBtn && 'disabled' in createBtn) {
            createBtn.disabled = isBusy;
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
            'st_vault_rag_modal_empty_new_note_btn',
            'st_vault_rag_modal_empty_import_md_btn',
            'st_vault_rag_modal_empty_import_folder_btn',
            'st_vault_rag_modal_empty_import_lorebook_btn',
        ]) {
            const emptyBtn = getById(emptyBtnId);
            if (!emptyBtn) continue;
            if ('disabled' in emptyBtn) emptyBtn.disabled = isBusy;
            emptyBtn.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
            emptyBtn.classList?.toggle?.('is-disabled', isBusy);
            emptyBtn.classList?.toggle?.('st-vault-rag-btn-disabled', isBusy);
        }
        syncModalCompileActiveNoteUi();
    }

    function setModalBusy(nextBusy, activityMsg = '') {
        isBusy = Boolean(nextBusy);
        modalEl?.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
        modalActivity?.setActivity?.(isBusy ? activityMsg : '');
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
        pinEl.classList?.toggle?.('st-vault-rag-btn-disabled', effectiveDisabled);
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

    function closeConfirmBar({ restoreFocus = false } = {}) {
        const returnFocusTo = pendingConfirmAction?.returnFocusTo ?? null;
        pendingConfirmAction = null;
        setElementHidden(confirmBar, true);
        setElementHidden(confirmYesBtn, true);
        setElementHidden(confirmNoBtn, true);
        setElementHidden(guardSaveBtn, true);
        setElementHidden(guardDiscardBtn, true);
        setElementHidden(guardCancelBtn, true);
        if (restoreFocus && typeof returnFocusTo?.focus === 'function') {
            returnFocusTo.focus();
        }
    }

    function openDeleteConfirm({ type, message, returnFocusTo, onConfirm }) {
        closeConfirmBar();
        pendingConfirmAction = { mode: type, returnFocusTo, onConfirm };
        if (confirmMsgEl) confirmMsgEl.textContent = message;
        confirmBar?.setAttribute?.('data-tone', 'danger');
        if (confirmBar?.dataset) confirmBar.dataset.tone = 'danger';
        setElementHidden(confirmYesBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(guardSaveBtn, true);
        setElementHidden(guardDiscardBtn, true);
        setElementHidden(guardCancelBtn, true);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    function openUnsavedGuard({ closeMode = false, returnFocusTo = null, onProceed }) {
        closeConfirmBar();
        pendingConfirmAction = { mode: 'unsaved-guard', closeMode, returnFocusTo, onProceed };
        const label = String(notePathInput?.value ?? '').trim() || loadedRelPath || 'this note';
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `You have unsaved changes in '${label}'.`;
        }
        confirmBar?.setAttribute?.('data-tone', 'warn');
        if (confirmBar?.dataset) confirmBar.dataset.tone = 'warn';
        if (guardSaveBtn) {
            guardSaveBtn.textContent = closeMode ? 'Save & Close' : 'Save & Continue';
        }
        setElementHidden(confirmYesBtn, true);
        setElementHidden(confirmNoBtn, true);
        setElementHidden(guardSaveBtn, false);
        setElementHidden(guardDiscardBtn, false);
        setElementHidden(guardCancelBtn, false);
        setElementHidden(confirmBar, false);
        guardCancelBtn?.focus?.();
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

    async function loadNoteIntoEditor(relPath) {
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
            if (reqSeq !== noteLoadSeq) return;
            if (resp.ok) {
                data = await resp.json();
                if (reqSeq !== noteLoadSeq) return;
            }
            if (!resp.ok || !data?.parsed) {
                resp = await fetch(`${PLUGIN_BASE}/notes/read`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: payload,
                });
                if (reqSeq !== noteLoadSeq) return;
                if (!resp.ok) {
                    throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                }
                data = await resp.json();
                if (reqSeq !== noteLoadSeq) return;
            }
            if (reqSeq !== noteLoadSeq || isModalClosed) return;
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
            const preferredMode = getSettings().modalEditorMode || 'read';
            setWorkbenchMode(activeYamlValid ? preferredMode : 'raw', { persist: false });
            syncActiveNoteRowHighlight();
            renderMergeTargetOptions();
            syncDirtyBadge();
            syncModalActionStates();
            setModalStatus(`Loaded ${savedPath}.`, activeYamlValid ? 'neutral' : 'warning');
        } catch (err) {
            if (reqSeq !== noteLoadSeq) return;
            setModalStatus(`Read failed: ${err.message}`, 'error');
            notifyToast('error', `Read failed: ${err.message}`);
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
                id: 'st_vault_rag_modal_empty_state',
                title: 'This vault has no notes yet',
                description: `Create a Markdown note or import .md/.txt/.pdf/.docx files, a Markdown or Obsidian folder, or a SillyTavern Lorebook into '${displayVault}'.`,
                actions: [
                    {
                        id: 'st_vault_rag_modal_empty_new_note_btn',
                        label: 'Create First Note',
                        icon: 'fa-file-circle-plus',
                        variant: 'primary',
                        size: 'sm',
                        className: 'st-vault-rag-primary-btn',
                        onClick: () => {
                            const btn = emptyCard.actionMap.get('st_vault_rag_modal_empty_new_note_btn');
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
                        id: 'st_vault_rag_modal_empty_import_md_btn',
                        label: 'Import Notes / .txt',
                        icon: 'fa-file-import',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportMdInput?.click?.(),
                    },
                    {
                        id: 'st_vault_rag_modal_empty_import_folder_btn',
                        label: 'Import Markdown Folder',
                        icon: 'fa-folder-open',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportFolderInput?.click?.(),
                    },
                    {
                        id: 'st_vault_rag_modal_empty_import_lorebook_btn',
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
            const mismatchBox = makeNode('div', { className: 'st-vault-rag-filter-empty' });
            const emptyMsg = createStatusLine(document, {
                text: 'No notes match the current search or filters.',
                className: 'st-vault-rag-modal-status',
            });
            const clearBtn = createButton(document, {
                id: 'st_vault_rag_modal_clear_filter_btn',
                label: 'Clear filters',
                variant: 'outline',
                size: 'xs',
                className: 'st-vault-rag-mini-btn',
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
            const { note, bodySnippet } = entry;
            const relPath = String(note.rel_path ?? '');
            const isActive = Boolean(loadedRelPath && relPath === loadedRelPath);
            const rowRes = createNoteRow(document, {
                note,
                isActive,
                bodySnippet,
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
                id: 'st_vault_rag_modal_show_all_notes_btn',
                label: `Showing ${visibleEntries.length} of ${filteredEntries.length} notes \u2014 Show all ${filteredEntries.length}`,
                icon: 'fa-angles-down',
                variant: 'outline',
                size: 'xs',
                className: 'st-vault-rag-notes-more-btn',
                onClick: () => {
                    showAllNotes = true;
                    renderNotesList();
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
            modalActivity?.setActivity?.(`Loading notes for '${targetVaultId}'...`);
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
            setModalStatus(`Failed to load notes: ${err.message}`, 'error');
        } finally {
            if (showLoadActivity && !isBusy) {
                modalActivity?.setActivity?.('');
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
        currentVaultId = String(nextVaultId || 'none');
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
            if (confirmBar && !confirmBar.hidden) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                closeConfirmBar({ restoreFocus: true });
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
            if (!isBusy) {
                await saveActiveModalNote();
            }
            return;
        }

        if (modKey && lowerKey === 'e') {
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
        if (pendingConfirmAction?.mode === 'delete-note' || pendingConfirmAction?.mode === 'delete-vault') {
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
        const newVaultId = String(createNameInput?.value ?? '').trim();
        if (!newVaultId) {
            setModalStatus('Enter a vault name to create (letters, numbers, _, -).', 'warning');
            createNameInput?.focus?.();
            return;
        }
        if (!SAFE_VAULT_ID_RE.test(newVaultId)) {
            setModalStatus('Invalid vault ID. Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'error');
            createNameInput?.focus?.();
            return;
        }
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
                    throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                }
                if (createNameInput) createNameInput.value = '';
                noteLoadSeq += 1;
                stopIndexingPoll();
                if (indexingStatusEl) {
                    setStatusElementState(indexingStatusEl, '', 'accent');
                    setElementHidden(indexingStatusEl, true);
                }
                isSyncingCanonical = true;
                try {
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
                    if (notePathInput) notePathInput.value = '';
                    if (noteContentEl) noteContentEl.value = '';
                    propsPanel?.setProperties?.(activeParsed.properties);
                    if (bodyEditorEl) bodyEditorEl.value = '';
                } finally {
                    isSyncingCanonical = false;
                }
                syncRawYamlWarningUi();
                refreshIdeTelemetryAndJumper(activeParsed);
                setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
                syncDirtyBadge();
                notifyToast('success', `Created vault '${newVaultId}'.`);
                await reloadModalAll(newVaultId);
                setModalStatus(`Created vault '${newVaultId}'.`, 'success');
            } catch (err) {
                setModalStatus(`Create vault failed: ${err.message}`, 'error');
                notifyToast('error', `Create vault failed: ${err.message}`);
            } finally {
                setModalBusy(false);
            }
        }, createBtn);
    }

    createBtn?.addEventListener?.('click', handleCreateVault);
    createNameInput?.addEventListener?.('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            void handleCreateVault();
        }
    });

    deleteVaultBtn?.addEventListener?.('click', () => {
        const target = String(vaultSelect?.value || currentVaultId || '').trim();
        if (!target || target === 'none' || !cachedVaultList.includes(target)) return;
        openDeleteConfirm({
            type: 'delete-vault',
            message: `Delete vault '${target}' and all its notes? This cannot be undone.`,
            returnFocusTo: deleteVaultBtn,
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
                        throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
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
                    if (liveContext?.chatMetadata?.st_vault_rag_vault === target) {
                        delete liveContext.chatMetadata.st_vault_rag_vault;
                        if (typeof liveContext.saveMetadata === 'function') {
                            await liveContext.saveMetadata();
                        }
                    }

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
                    syncRawYamlWarningUi();
                    refreshIdeTelemetryAndJumper(activeParsed);
                    setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
                    currentNotes = [];
                    syncDirtyBadge();
                    notifyToast('success', `Deleted vault '${target}'.`);
                    await reloadModalAll('');
                    setModalStatus(`Deleted vault '${target}'.`, 'success');
                } catch (err) {
                    setModalStatus(`Delete vault failed: ${err.message}`, 'error');
                    notifyToast('error', `Delete vault failed: ${err.message}`);
                } finally {
                    setModalBusy(false);
                }
            },
        });
    });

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
                }
            },
        });
    });

    confirmNoBtn?.addEventListener?.('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    confirmYesBtn?.addEventListener?.('click', async () => {
        const action = pendingConfirmAction;
        closeConfirmBar();
        if (typeof action?.onConfirm === 'function') {
            await action.onConfirm();
        }
    });

    guardCancelBtn?.addEventListener?.('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    guardDiscardBtn?.addEventListener?.('click', async () => {
        noteLoadSeq += 1;
        const action = pendingConfirmAction;
        if (notePathInput) {
            notePathInput.value = baselinePath;
        }
        if (noteContentEl) {
            noteContentEl.value = baselineContent;
        }
        syncFromCanonicalInput({ forceRawOnInvalid: true });
        syncDirtyBadge();
        closeConfirmBar();
        if (typeof action?.onProceed === 'function') {
            await action.onProceed();
        }
    });

    guardSaveBtn?.addEventListener?.('click', async () => {
        const action = pendingConfirmAction;
        closeConfirmBar();
        const saved = await saveActiveModalNote();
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
        onProgress: (msg) => modalActivity?.setActivity?.(msg),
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
                modalActivity?.setActivity?.(state === 'neutral' ? msg : '');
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
                modalActivity?.setActivity?.(state === 'neutral' ? msg : '');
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

    syncRawYamlWarningUi();
    refreshIdeTelemetryAndJumper(activeParsed);
    setWorkbenchMode(currentEditorMode, { persist: false });
    syncDirtyBadge();
    syncModalActionStates();
    refreshModalContextBanner(context);
    refreshCompilerUi();

    const popupOptions = {
        wide: true,
        large: true,
        okButton: 'Close',
        cancelButton: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        defaultResult: null,
        onOpen: () => {
            if (
                typeof globalThis.matchMedia === 'function'
                && globalThis.matchMedia('(pointer: fine) and (min-width: 768px)').matches
            ) {
                filterInput?.focus?.();
            }
            void reloadModalAll(currentVaultId);
            refreshCompilerUi();
        },
        onClosing: (popupArg) => {
            if (popupArg) {
                activePopup = popupArg;
            }
            if (bypassClosingGuard || !isEditorDirty()) {
                return true;
            }
            const focusTarget = currentEditorMode === 'raw'
                ? noteContentEl
                : (currentEditorMode === 'edit' ? bodyEditorEl : modeBarRes?.buttons?.read);
            openUnsavedGuard({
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
            isModalClosed = true;
            noteLoadSeq += 1;
            stopIndexingPoll();
            if (filterDebounceTimer) {
                clearTimeout(filterDebounceTimer);
                filterDebounceTimer = null;
            }
            cancelPendingBodySearch();
            activeModalRefreshBanner = null;
            activeModalCompilerRefs = null;
        },
    };

    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    try {
        if (typeof context?.Popup === 'function') {
            activePopup = new context.Popup(modalEl, textType, '', popupOptions);
            await activePopup.show();
        } else {
            await context.callGenericPopup(modalEl, textType, '', popupOptions);
        }
    } finally {
        isModalClosed = true;
        noteLoadSeq += 1;
        stopIndexingPoll();
        if (filterDebounceTimer) {
            clearTimeout(filterDebounceTimer);
            filterDebounceTimer = null;
        }
        cancelPendingBodySearch();
        activeModalRefreshBanner = null;
        activeModalCompilerRefs = null;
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
    return 'third-party/st-vault-rag';
}

function syncMasterEnabledUi(enabled = Boolean(extension_settings?.[EXTENSION_NAME]?.enabled)) {
    const isEnabled = Boolean(enabled);

    const drawerCheckbox = getById('st_vault_rag_enabled');
    if (drawerCheckbox) {
        drawerCheckbox.checked = isEnabled;
    }

    const modalCheckbox = getById('st_vault_rag_modal_enabled');
    if (modalCheckbox) {
        modalCheckbox.checked = isEnabled;
    }

    if (extension_settings?.[EXTENSION_NAME]) {
        refreshTargetIndicators(getContext());
    }

    const wandBadge = getById('st_vault_rag_wand_badge');
    if (wandBadge) {
        if (!serverPluginAvailable) {
            const isMp = nimoWalkthroughVariant === 'nimo_multiplayer';
            const isNimoBranch = nimoWalkthroughVariant === 'nimo_branch';
            const offlineTone = isMp ? 'neutral' : 'warn';
            wandBadge.textContent = isMp ? 'PAUSED' : 'SETUP';
            wandBadge.classList?.toggle?.('is-enabled', false);
            wandBadge.classList?.toggle?.('is-setup', !isMp);
            wandBadge.setAttribute?.('data-tone', offlineTone);
            if (wandBadge.dataset) wandBadge.dataset.tone = offlineTone;
            wandBadge.setAttribute?.('aria-pressed', 'false');
            wandBadge.title = isMp
                ? 'RavenVault is paused on NimoTavern Multiplayer'
                : (isNimoBranch
                    ? 'Switch RavenVault to the nimo branch (click for setup guide)'
                    : 'Server Plugin setup needed (click for quick walkthrough)');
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
        clearPromptAndUi({ clearUi: false });
    }
    syncMasterEnabledUi(normalized);
    syncAgentFunctionTools();
    saveSettingsDebounced();
    if (toast) {
        notifyToast('info', normalized ? 'RavenVault enabled.' : 'RavenVault disabled.');
    }
    return normalized;
}

function unmountWandMenuButton() {
    const existing = getById('st_vault_rag_wand_container');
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
    container.id = 'st_vault_rag_wand_container';
    container.className = 'extension_container';

    const wandRow = document.createElement('div');
    wandRow.className = 'list-group-item flex-container flexGap5 alignItemsCenter st-vault-rag-wand-row';

    const wandBtn = document.createElement('button');
    wandBtn.id = 'st_vault_rag_wand_button';
    wandBtn.type = 'button';
    wandBtn.className = 'st-vault-rag-wand-trigger';
    wandBtn.title = 'Open RavenVault Manager (Markdown Wiki-RAG)';

    const iconEl = document.createElement('span');
    iconEl.className = 'fa-fw fa-solid fa-feather-pointed extensionsMenuExtensionButton';
    iconEl.setAttribute?.('aria-hidden', 'true');

    const labelEl = document.createElement('span');
    labelEl.className = 'st-vault-rag-wand-label';
    labelEl.textContent = 'Open RavenVault';

    const badgeBtn = document.createElement('button');
    badgeBtn.id = 'st_vault_rag_wand_badge';
    badgeBtn.type = 'button';
    badgeBtn.className = 'st-vault-rag-wand-badge';
    badgeBtn.setAttribute?.('aria-label', 'Toggle RavenVault');
    badgeBtn.addEventListener?.('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!serverPluginAvailable) {
            await openVaultManagerModal();
            return;
        }
        setMasterEnabled(!getSettings().enabled, { toast: true });
    });

    wandBtn.appendChild(iconEl);
    wandBtn.appendChild(labelEl);
    wandBtn.addEventListener?.('click', async () => {
        await openVaultManagerModal();
    });

    wandRow.appendChild(wandBtn);
    wandRow.appendChild(badgeBtn);
    wandRow.addEventListener?.('click', async (ev) => {
        if (ev.target === wandRow) {
            await openVaultManagerModal();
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
    clearPromptAndUi({ clearUi: false });
    unregisterAgentFunctionTools();
    unmountWandMenuButton();
}

export async function onClean() {
    clearPromptAndUi({ clearUi: true });
    unregisterAgentFunctionTools();
    delete extension_settings[EXTENSION_NAME];
    detectedNimoClient = false;
    nimoWalkthroughVariant = 'self_hosted';
    hydratedWalkthroughVariant = 'self_hosted';
    prevActiveOverridesCount = 0;
    hasSyncedInitialOverrides = false;
    pinnedSummaryRequestSeq += 1;
    cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
    syncPinnedContextNoticeEl(
        getById('st_vault_rag_pinned_context_notice'),
        cachedDrawerPinnedSummary,
        getStContext(),
    );
    syncMasterEnabledUi(false);
    const agentToolsEl = getById('st_vault_rag_agent_tools');
    if (agentToolsEl) {
        agentToolsEl.checked = false;
    }
    const targetEl = getById('st_vault_rag_target_indicator');
    if (targetEl) {
        targetEl.textContent = 'Paused';
    }
    const context = getContext();
    if (context?.chatMetadata && 'st_vault_rag_vault' in context.chatMetadata) {
        delete context.chatMetadata.st_vault_rag_vault;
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

    const existingWalkthrough = getById('st_vault_rag_setup_walkthrough');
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

    const existingOnboarding = getById('st_vault_rag_empty_onboarding');
    if (existingOnboarding && typeof existingOnboarding.replaceWith === 'function') {
        const onboardingCard = createOnboardingCard(document, {
            id: 'st_vault_rag_empty_onboarding',
            title: 'Your RavenVault is ready \u2014 add your first lore',
            description: 'Import existing Markdown notes, a Markdown or Obsidian folder, or a SillyTavern Lorebook (0 LLM calls), or open Vault Manager to create a blank vault.',
            actions: [
                {
                    id: 'st_vault_rag_onboarding_import_md_btn',
                    label: 'Import Notes & Docs',
                    icon: 'fa-file-import',
                    variant: 'primary',
                    size: 'sm',
                    title: 'Import one or more .md, .txt, .pdf, .docx, or .epub files into your vault (0 LLM calls)',
                    onClick: () => getById('st_vault_rag_import_md')?.click?.(),
                },
                {
                    id: 'st_vault_rag_onboarding_import_folder_btn',
                    label: 'Import Markdown Folder',
                    icon: 'fa-folder-open',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Import a Markdown or Obsidian world lore folder (.md and .txt) while preserving subfolders',
                    onClick: () => getById('st_vault_rag_import_folder')?.click?.(),
                },
                {
                    id: 'st_vault_rag_onboarding_import_lorebook_btn',
                    label: 'Import Lorebook .json',
                    icon: 'fa-book',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Convert one or more SillyTavern Lorebook .json files into cross-linked Markdown notes (0 LLM calls)',
                    onClick: () => getById('st_vault_rag_import_lorebook')?.click?.(),
                },
                {
                    id: 'st_vault_rag_onboarding_import_active_wi_btn',
                    label: 'Import Character World Info',
                    icon: 'fa-book-atlas',
                    variant: 'secondary',
                    size: 'sm',
                    title: "Import Active Character's Bound World Info or Character Book",
                    onClick: () => getById('st_vault_rag_import_active_wi')?.click?.(),
                },
                {
                    id: 'st_vault_rag_onboarding_manage_btn',
                    label: 'Open Vault Manager / Create Blank Vault',
                    icon: 'fa-folder-tree',
                    variant: 'outline',
                    size: 'sm',
                    title: 'Open RavenVault Manager to create a blank vault or write your first Markdown note',
                    onClick: () => getById('st_vault_rag_manage_btn')?.click?.(),
                },
            ],
        });
        if (onboardingCard.root) {
            setElementHidden(onboardingCard.root, !computeIsNullLibrary(), '');
            existingOnboarding.replaceWith(onboardingCard.root);
        }
    }

    const existingPreview = getById('st_vault_rag_last_preview');
    if (existingPreview && typeof existingPreview.replaceWith === 'function') {
        const previewView = createRetrievalPreview(document, {
            id: 'st_vault_rag_last_preview',
            rows: 3,
        });
        if (previewView.root) {
            existingPreview.replaceWith(previewView.root);
        }
    }

    const importSlotEl = getById('st_vault_rag_drawer_import_slot');
    if (importSlotEl && typeof importSlotEl.replaceChildren === 'function') {
        const importToolbar = createImportToolbar(document, { layout: 'grid' });
        if (importToolbar.root) {
            importSlotEl.replaceChildren(importToolbar.root);
        }
    }

    const existingCompilerCard = getById('st_vault_rag_compiler_card');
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

    return { walkthroughHydrated };
}

let activeTooltipCleanup = null;

function bindDrawerInfoTooltips() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (typeof activeTooltipCleanup === 'function') {
        activeTooltipCleanup();
        activeTooltipCleanup = null;
    }

    const root = document.querySelector?.('.st-vault-rag-settings');
    const tooltipEl = getById('st_vault_rag_tooltip');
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
        trigger.setAttribute?.('aria-describedby', 'st_vault_rag_tooltip');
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

    const findTipTrigger = (target) => target?.closest?.('.st-vault-rag-info-tip') || null;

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

export async function init() {
    if (initialized) return;
    initialized = true;

    const settings = getSettings();
    try {
        const html = await renderExtensionTemplateAsync(resolveExtensionTemplateDir(), 'settings');
        $('#extensions_settings2').append(html);
        const { walkthroughHydrated } = hydrateDrawerSharedSections();
        bindDrawerInfoTooltips();
        mountWandMenuButton();

        $('#st_vault_rag_enabled').prop('checked', Boolean(settings.enabled)).on('input', function () {
            setMasterEnabled(Boolean($(this).prop('checked')));
        });

        $('#st_vault_rag_vault_id').on('change', function () {
            const val = String($(this).val() || 'none');
            settings.globalVaultId = val;
            settings.vaultId = val;
            saveSettingsDebounced();
            refreshScopeControls(getContext());
        });

        $('#st_vault_rag_scope_vault_id').on('change', function () {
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

        $('#st_vault_rag_chat_vault_id').on('change', async function () {
            const context = getContext();
            if (!context?.chatMetadata) return;
            const val = String($(this).val() ?? '').trim();
            if (!val || val === 'none') {
                delete context.chatMetadata.st_vault_rag_vault;
            } else {
                context.chatMetadata.st_vault_rag_vault = val;
            }
            if (typeof context.saveMetadata === 'function') {
                await context.saveMetadata();
            }
            refreshScopeControls(context);
        });

        $('#st_vault_rag_manage_btn').on('click', async () => {
            const manageBtn = getById('st_vault_rag_manage_btn');
            if (!serverPluginAvailable && manageBtn) {
                if ('disabled' in manageBtn) manageBtn.disabled = true;
                manageBtn.setAttribute?.('aria-busy', 'true');
                defaultDrawerSetStatus('Checking RavenVault Server Plugin connection...', 'neutral');
            }
            try {
                await openVaultManagerModal();
            } finally {
                if (manageBtn) {
                    if ('disabled' in manageBtn) manageBtn.disabled = false;
                    manageBtn.setAttribute?.('aria-busy', 'false');
                }
            }
        });

        $('#st_vault_rag_clear_external_path_btn').on('click', async () => {
            const clearBtn = getById('st_vault_rag_clear_external_path_btn');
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

        $('#st_vault_rag_mode').val(settings.characterMode).on('change', function () {
            settings.characterMode = String($(this).val() || 'character');
            saveSettingsDebounced();
        });

        $('#st_vault_rag_embedder_mode').val(getEffectiveEmbedderMode(settings)).on('change', function () {
            const rawMode = String($(this).val() || '').trim().toLowerCase();
            settings.embedderMode = ALLOWED_EMBEDDER_MODES.has(rawMode)
                ? rawMode
                : DEFAULT_SETTINGS.embedderMode;
            syncEmbedderModeSelectUi(settings);
            saveSettingsDebounced();
        });
        syncEmbedderModeSelectUi(settings);

        $('#st_vault_rag_embedder_api_url').val(settings.embedderApiUrl).on('input', function () {
            settings.embedderApiUrl = String($(this).val() ?? '').trim();
            saveSettingsDebounced();
        });

        $('#st_vault_rag_embedder_model').val(settings.embedderModel).on('input', function () {
            settings.embedderModel = String($(this).val() ?? '').trim();
            saveSettingsDebounced();
        });

        $('#st_vault_rag_embedder_secret_key').val(settings.embedderSecretKey).on('change', function () {
            const rawKey = String($(this).val() ?? '').trim();
            settings.embedderSecretKey = ALLOWED_EMBEDDER_SECRET_KEYS.has(rawKey) ? rawKey : '';
            saveSettingsDebounced();
        });

        $('#st_vault_rag_test_embedder_btn').on('click', async () => {
            const statusEl = getById('st_vault_rag_status_line');
            const testBtn = getById('st_vault_rag_test_embedder_btn');
            const testIcon = testBtn?.querySelector?.('i');
            const testSpan = testBtn?.querySelector?.('span');
            const prevLabel = testSpan?.textContent ?? 'Test Embedder';
            const payload = getEmbedderPayload(getSettings());
            if (testBtn && 'disabled' in testBtn) testBtn.disabled = true;
            testBtn?.setAttribute?.('aria-busy', 'true');
            testIcon?.classList?.remove?.('fa-plug-circle-check');
            testIcon?.classList?.add?.('fa-spinner', 'fa-spin');
            if (testSpan) testSpan.textContent = 'Testing...';
            setStatusElementState(statusEl, `Testing embedder (${payload.embedderMode})...`, 'neutral');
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
                setStatusElementState(statusEl, okMsg, 'success');
                notifyToast('success', okMsg);
            } catch (err) {
                const failMsg = `Embedder test failed: ${err.message}`;
                setStatusElementState(statusEl, failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                if (testBtn && 'disabled' in testBtn) testBtn.disabled = false;
                testBtn?.setAttribute?.('aria-busy', 'false');
                testIcon?.classList?.remove?.('fa-spinner', 'fa-spin');
                testIcon?.classList?.add?.('fa-plug-circle-check');
                if (testSpan) testSpan.textContent = prevLabel;
            }
        });

        $('#st_vault_rag_budget').val(settings.tokenBudget).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 80) {
                settings.tokenBudget = clampInt(parsed, 80, 2500, DEFAULT_SETTINGS.tokenBudget);
                saveSettingsDebounced();
            }
        });

        $('#st_vault_rag_query_msgs').val(settings.queryMessages).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 1) {
                settings.queryMessages = clampInt(parsed, 1, 10, DEFAULT_SETTINGS.queryMessages);
                saveSettingsDebounced();
            }
        });

        $('#st_vault_rag_position').val(String(settings.position)).on('change', function () {
            const parsed = Number($(this).val());
            settings.position = ALLOWED_POSITIONS.has(parsed) ? parsed : IN_CHAT_POSITION;
            updateKvWarning(settings.position);
            saveSettingsDebounced();
        });
        updateKvWarning(settings.position);

        $('#st_vault_rag_depth').val(settings.depth).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 0) {
                settings.depth = clampInt(parsed, 0, 20, DEFAULT_SETTINGS.depth);
                saveSettingsDebounced();
            }
        });

        $('#st_vault_rag_role').val(String(settings.role)).on('change', function () {
            settings.role = Number($(this).val());
            saveSettingsDebounced();
        });

        $('#st_vault_rag_expand_hops').prop('checked', Boolean(settings.expandHops)).on('input', function () {
            settings.expandHops = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#st_vault_rag_scan_wi').prop('checked', Boolean(settings.scanWorldInfo)).on('input', function () {
            settings.scanWorldInfo = Boolean($(this).prop('checked'));
            saveSettingsDebounced();
        });

        $('#st_vault_rag_agent_tools').prop('checked', Boolean(settings.enableAgentTools)).on('change', function () {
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

        $('#st_vault_rag_template').val(settings.promptTemplate).on('input', function () {
            settings.promptTemplate = String($(this).val() ?? '');
            saveSettingsDebounced();
        });

        $('#st_vault_rag_template_grounding_btn').on('click', () => {
            settings.promptTemplate = SCENE_GROUNDING_PROMPT_TEMPLATE;
            $('#st_vault_rag_template').val(settings.promptTemplate);
            saveSettingsDebounced();
            notifyToast('info', 'Applied Scene-Grounding Lore Wrapper preset.');
        });

        $('#st_vault_rag_template_minimal_btn').on('click', () => {
            settings.promptTemplate = '{{text}}';
            $('#st_vault_rag_template').val(settings.promptTemplate);
            saveSettingsDebounced();
            notifyToast('info', 'Reset Lore Wrapper to minimal {{text}}.');
        });

        $('#st_vault_rag_compiler_source').val(settings.compilerSource).on('change', function () {
            const rawSource = String($(this).val() ?? '').trim().toLowerCase();
            settings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawSource)
                ? rawSource
                : DEFAULT_SETTINGS.compilerSource;
            saveSettingsDebounced();
            refreshCompilerUi();
        });

        $('#st_vault_rag_compiler_api_url').val(settings.compilerApiUrl).on('input', function () {
            compilerTestedUrl = '';
            compilerTestedModelCount = null;
            settings.compilerApiUrl = String($(this).val() ?? '').trim();
            saveSettingsDebounced();
            refreshCompilerUi();
        });

        $('#st_vault_rag_test_compiler_btn').on('click', async () => {
            const urlEl = getById('st_vault_rag_compiler_api_url');
            await testCustomCompilerEndpoint({ urlEl });
        });

        $('#st_vault_rag_sync_btn').on('click', async () => {
            const statusEl = getById('st_vault_rag_status_line');
            const syncBtn = getById('st_vault_rag_sync_btn');
            const syncIcon = syncBtn?.querySelector?.('.fa-arrows-rotate');
            const targetVaultId = getTargetWriteVaultId();
            if (syncBtn && 'disabled' in syncBtn) syncBtn.disabled = true;
            syncBtn?.setAttribute?.('aria-busy', 'true');
            syncIcon?.classList?.add?.('fa-spin');
            setStatusElementState(statusEl, `Syncing & indexing '${targetVaultId}'...`, 'neutral');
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
                    setStatusElementState(
                        statusEl,
                        `Synced '${targetVaultId}': ${data.sync.pageCount} pages, ${data.sync.sectionCount} sections, ${data.sync.linkCount} links (${data.sync.syncMs}ms)`,
                        'success',
                    );
                    await refreshVaultDropdown();
                } else {
                    setStatusElementState(statusEl, `Sync failed: ${data.error || 'Unknown error'}`, 'error');
                }
            } catch (err) {
                console.error('[RavenVault] Sync failed:', err);
                setStatusElementState(statusEl, `Sync failed: ${err.message}`, 'error');
            } finally {
                if (syncBtn && 'disabled' in syncBtn) syncBtn.disabled = false;
                syncBtn?.setAttribute?.('aria-busy', 'false');
                syncIcon?.classList?.remove?.('fa-spin');
            }
        });

        $('#st_vault_rag_import_md').on('change', async function (ev) {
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

        $('#st_vault_rag_import_folder').on('change', async function (ev) {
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

        $('#st_vault_rag_import_lorebook').on('change', async function (ev) {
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

        $('#st_vault_rag_import_active_wi').on('click', async () => {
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
            const inputEl = getById('st_vault_rag_compile_doc');
            if (!evaluateCompilerReadiness().ready || isCompilerRunning || inputEl?.disabled) {
                ev.preventDefault();
                ev.stopPropagation();
            }
        };

        $('#st_vault_rag_compile_doc_label').on('click', blockDrawerDisabledCompileClick);
        $('#st_vault_rag_compile_doc').on('click', blockDrawerDisabledCompileClick);

        $('#st_vault_rag_cancel_compile_btn').on('click', () => {
            if (cancelActiveCompilation()) {
                defaultDrawerSetStatus('Cancelling compilation...', 'warning');
                setCompilerStatusAll('Cancelling compilation...', 'warning');
            }
        });

        $('#st_vault_rag_compile_doc').on('change', async function (ev) {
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

        if (typeof eventSource?.on === 'function' && event_types?.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, () => {
                clearPromptAndUi({ clearUi: true });
                refreshScopeControls(getContext(), { forceSyncOverridesOpen: true });
                if (typeof activeModalRefreshBanner === 'function') {
                    activeModalRefreshBanner(getStContext());
                }
            });
        }

        if (typeof eventSource?.on === 'function' && event_types?.SETTINGS_UPDATED) {
            eventSource.on(event_types.SETTINGS_UPDATED, () => {
                const ctx = getStContext();
                syncPinnedContextNoticeEl(
                    getById('st_vault_rag_pinned_context_notice'),
                    cachedDrawerPinnedSummary,
                    ctx,
                );
                if (typeof activeModalRefreshBanner === 'function') {
                    activeModalRefreshBanner(ctx);
                }
            });
        }

        if (typeof eventSource?.on === 'function' && event_types?.ONLINE_STATUS_CHANGED) {
            eventSource.on(event_types.ONLINE_STATUS_CHANGED, status => {
                lastSeenCtxOnlineStatus = getStContext()?.onlineStatus;
                observedOnlineStatus = typeof status === 'string' ? status : '';
                refreshCompilerUi();
            });
        }

        if (typeof document !== 'undefined') {
            document.querySelector?.('.st-vault-rag-settings .inline-drawer-toggle')?.addEventListener?.('click', () => {
                refreshCompilerUi();
            });
        }

        refreshCompilerUi();
        syncDrawerPreviewSummary();

        if (!walkthroughHydrated) {
            const walkthroughRoot = getById('st_vault_rag_setup_walkthrough');
            bindWalkthroughCopyButtons(walkthroughRoot);
        }
        bindDrawerRecheckButton();

        await refreshVaultDropdown();
        refreshCompilerUi();
        syncAgentFunctionTools();
    } catch (err) {
        console.error('[RavenVault] UI init failed:', err);
    }

    registerSlashCommands();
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
        name: 'vault-rag-prompt',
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
                console.error('[RavenVault] /vault-rag-prompt error:', err);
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
                    const tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? getEffectiveExternalPath(settings) : '',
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
            const statusEl = getById('st_vault_rag_status_line');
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
                            externalPath: getEffectiveExternalPath(settings),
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

                await refreshVaultDropdown();
                if (statusEl && results.length > 0) {
                    const syncSummary = (results.length === 1 && results[0].sync)
                        ? `Synced '${results[0].vaultId}': ${results[0].sync.pageCount} pages, ${results[0].sync.sectionCount} sections, ${results[0].sync.linkCount} links (${results[0].sync.syncMs}ms)`
                        : `Synced ${results.length} vault(s): ${results.map(r => r.vaultId).join(', ')}`;
                    if (serverPluginOutdated && serverPluginOutdatedMessage) {
                        setStatusElementState(statusEl, `${syncSummary} \u00B7 ${serverPluginOutdatedMessage}`, 'warning');
                    } else {
                        setStatusElementState(statusEl, syncSummary, 'success');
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
                if (statusEl) {
                    setStatusElementState(statusEl, `Sync failed: ${err.message}`, 'error');
                }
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
                        ? (String(context.chatMetadata.st_vault_rag_vault ?? '').trim() || 'none')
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
                if (rawVault === 'none') {
                    delete context.chatMetadata.st_vault_rag_vault;
                } else {
                    context.chatMetadata.st_vault_rag_vault = rawVault;
                }
                if (typeof context.saveMetadata === 'function') {
                    await context.saveMetadata();
                }
            } else {
                settings.globalVaultId = rawVault;
                settings.vaultId = rawVault;
                saveSettingsDebounced();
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
                    const tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? getEffectiveExternalPath(settings) : '',
                        target,
                        ...(heading ? { heading } : {}),
                        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                        activeCharacter: context?.name2 ?? '',
                        characterMode: settings.characterMode,
                        knowerContextText: extractAgentSceneKnowerContext(context),
                    };
                }

                if (hasCompletedStatusCheck && !serverPluginAvailable) {
                    const missingMsg = serverPluginLastError
                        || formatPluginHttpError(404, '', { endpoint: '/status', pluginConnected: false });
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
                    const tiers = resolveActiveTiers(context, { scope: scopeRaw });
                    if (tiers.length === 0) {
                        return emptyResult();
                    }
                    requestBody = {
                        vaultId: tiers[0].vaultId,
                        tiers,
                        externalPath: scopeRaw === 'all' || scopeRaw === 'global' ? getEffectiveExternalPath(settings) : '',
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
                    const missingMsg = serverPluginLastError
                        || formatPluginHttpError(404, '', { endpoint: '/status', pluginConnected: false });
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
}

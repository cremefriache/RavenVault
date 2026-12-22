/**
 * SillyTavern `1.20.1` UI Extension: Passive Obsidian Vault Wiki-RAG (`v1.3.3`).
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
    createBadge,
    createButton,
    createCompilerSection,
    createConfirmBar,
    createEmptyStateCard,
    createImportToolbar,
    createNoteRow,
    createOnboardingCard,
    createRetrievalPreview,
    createStatusLine,
    createWalkthroughView,
    getNotePinTooltip,
} from './molecules.js';

export const EXTENSION_NAME = 'st_vault_rag';
export const EXTENSION_PROMPT_KEY = 'st_vault_rag';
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
const NEW_NOTE_TEMPLATE = '---\ntitle: ""\ntype: lore\nvisibility: public\n---\n\n';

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
    tokenBudget: 450,
    queryMessages: 2,
    maxPrimarySections: 5,
    expandHops: true,
    position: IN_CHAT_POSITION,
    depth: 2,
    role: extension_prompt_roles?.USER ?? 1,
    scanWorldInfo: false,
    promptTemplate: '{{text}}',
    compilerSource: 'st_active',
    compilerApiUrl: 'http://127.0.0.1:5001/v1',
});

let cachedVaultList = [];
let cachedVaultCounts = {};
let cachedTotalNotes = null;
let hasFetchedVaultList = false;
let hasSyncedInitialOverrides = false;
let prevActiveOverridesCount = 0;
let initialized = false;
let serverPluginAvailable = true;
let serverPluginLastError = '';
let compilerTestedUrl = '';
let compilerTestedModelCount = null;
let observedOnlineStatus = null;
let lastSeenCtxOnlineStatus = undefined;
let isCompilerRunning = false;
let isCompilerTesting = false;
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
                externalPath: settings.externalPath,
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

function setElementHidden(el, shouldHide, visibleDisplay = '') {
    if (!el) return;
    const hide = Boolean(shouldHide);
    if ('hidden' in el) {
        el.hidden = hide;
    } else if (hide) {
        el.setAttribute?.('hidden', '');
    } else {
        el.removeAttribute?.('hidden');
    }
    if (el.style) {
        el.style.display = hide ? 'none' : visibleDisplay;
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
    if ('embedderApiKey' in settings) {
        delete settings.embedderApiKey;
    }
    return settings;
}

export function formatPluginHttpError(status, rawText = '', { endpoint = '', compilerApiUrl = '' } = {}) {
    const code = Number(status) || 0;
    const body = String(rawText ?? '').trim();

    if (code === 404 && (!body.startsWith('{') || /<!doctype html>|<html\b/i.test(body))) {
        return "Server plugin not detected (HTTP 404). From your SillyTavern root folder run 'node plugins.js install https://github.com/cremefriache/RavenVault.git', set 'enableServerPlugins: true' in config.yaml (Node v22.5+), and restart SillyTavern.";
    }

    let parsedError = '';
    if (body.startsWith('{')) {
        try {
            const parsed = JSON.parse(body);
            if (typeof parsed?.error === 'string' && parsed.error.trim()) {
                parsedError = parsed.error.trim();
            }
        } catch {
            // Fall through to plain text sanitization.
        }
    }

    if (endpoint === '/compile' && code === 502 && /upstream compiler request failed:\s*fetch failed/i.test(parsedError || body)) {
        const urlLabel = compilerApiUrl || getSettings().compilerApiUrl || DEFAULT_SETTINGS.compilerApiUrl;
        return `Compiler LLM unreachable at ${urlLabel}. Use 'Import Notes & Docs' for instant 0-LLM indexing of .txt/.md/.pdf/.docx, or set Compiler LLM URL under Import & Add Lore.`;
    }

    if (parsedError) {
        return `HTTP ${code}: ${parsedError}`;
    }

    const stripped = body
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);

    return stripped ? `HTTP ${code}: ${stripped}` : `HTTP ${code}`;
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
    const rawMode = String(settings?.embedderMode ?? '').trim().toLowerCase();
    const embedderMode = ALLOWED_EMBEDDER_MODES.has(rawMode)
        ? rawMode
        : DEFAULT_SETTINGS.embedderMode;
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
        if (settings.externalPath) {
            entry.externalPath = settings.externalPath;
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
    const hasCustomVaultDir = Boolean(String(settings?.externalPath || settings?.vaultDir || '').trim());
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
        targetEl.textContent = formatTargetIndicatorText(context);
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
                effectiveEmbedderMode: settings.embedderMode || 'transformers',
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
                effectiveEmbedderMode: settings.embedderMode || 'transformers',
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
            externalPath: settings.externalPath,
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
        setStatusElementState(
            statusEl,
            `Last query: ${lastQueryMeta.latencyMs}ms | ~${lastQueryMeta.tokenEstimate} tok | ${lastQueryMeta.hitCount} section(s), ${lastQueryMeta.linkCount} 1-hop link(s)${fallbackNote}`,
            'neutral',
        );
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
        setStatusElementState(statusEl, 'Vault RAG ready', 'neutral');
        syncDrawerPreviewSummary();
        syncModalPreviewReadout();
    }
}

function updateKvWarning(position) {
    const warnEl = getById('st_vault_rag_kv_warning');
    if (!warnEl) return;
    const isNonInChat = Number(position) !== IN_CHAT_POSITION;
    setElementHidden(warnEl, !isNonInChat, 'block');
}

function updateEmbedderUi(embedderMode) {
    const boxEl = getById('st_vault_rag_openai_embedder_box');
    if (!boxEl) return;
    const isOpenAi = embedderMode === 'openai';
    setElementHidden(boxEl, !isOpenAi, 'flex');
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

function refreshScopeControls(context = getContext(), { forceSyncOverridesOpen = false } = {}) {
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
            setElementHidden(activeCountEl, false, '');
        } else {
            setElementHidden(activeCountEl, true, '');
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
    void refreshDrawerPinnedSummary(context);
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

function syncPluginConnectionUi() {
    const walkthroughEl = getById('st_vault_rag_setup_walkthrough');
    const connectedViewEl = getById('st_vault_rag_connected_view');
    const setupStatusEl = getById('st_vault_rag_setup_status');

    setElementHidden(walkthroughEl, serverPluginAvailable, 'flex');
    setElementHidden(connectedViewEl, !serverPluginAvailable, 'flex');

    if (!serverPluginAvailable && setupStatusEl) {
        const detail = serverPluginLastError && !/server plugin not detected/i.test(serverPluginLastError)
            ? ` (${serverPluginLastError})`
            : '';
        setStatusElementState(
            setupStatusEl,
            `Server Plugin not detected yet${detail}. Complete the 3 steps above and click Check Connection.`,
            'warning',
        );
    }
    syncMasterEnabledUi(getSettings().enabled);
}

async function refreshVaultDropdown({ toastOnReconnect = false, toastOnStillMissing = false } = {}) {
    const settings = getSettings();
    const statusEl = getById('st_vault_rag_status_line');
    const wasOffline = !serverPluginAvailable;
    try {
        const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: getRequestHeaders() });
        if (!resp.ok) {
            const rawText = await resp.text().catch(() => '');
            throw new Error(formatPluginHttpError(resp.status, rawText, { endpoint: '/status' }));
        }
        const data = await resp.json();
        serverPluginAvailable = true;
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
        syncPluginConnectionUi();
        refreshScopeControls();
        const vaultCount = data.vaults?.length ?? 0;
        const readyMsg = cachedTotalNotes !== null
            ? `Ready \u00B7 ${vaultCount} ${vaultCount === 1 ? 'vault' : 'vaults'} (${cachedTotalNotes} ${cachedTotalNotes === 1 ? 'note' : 'notes'})`
            : `Vault plugin ready (${vaultCount} vault(s))`;
        setStatusElementState(statusEl, readyMsg, 'neutral');
        if (toastOnReconnect && wasOffline) {
            notifyToast('success', 'RavenVault Server Plugin connected!');
        }
        return true;
    } catch (err) {
        serverPluginAvailable = false;
        serverPluginLastError = err.message || 'HTTP 404';
        syncPluginConnectionUi();
        refreshScopeControls();
        setStatusElementState(
            statusEl,
            err.message.includes('Server plugin not detected')
                ? err.message
                : `Server plugin unavailable (${err.message}). Enable enableServerPlugins in config.yaml.`,
            'error',
        );
        if (toastOnStillMissing) {
            notifyToast('warning', 'Server Plugin still not detected. Make sure SillyTavern was restarted with enableServerPlugins: true.');
        }
        return false;
    }
}

function defaultDrawerSetStatus(msg, state = 'neutral') {
    const statusEl = getById('st_vault_rag_status_line');
    setStatusElementState(statusEl, msg, state);
}

async function importLorebookPayload({
    lorebook,
    sourceName,
    subDir = 'lorebook',
    vaultId = null,
    setStatus = null,
    onSuccess = null,
}) {
    const settings = getSettings();
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const label = sourceName || 'lorebook';
    reportStatus(`Importing lorebook '${label}' into '${targetVaultId}'...`, 'neutral');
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

async function importMarkdownFiles(files, { vaultId = null, setStatus = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const list = Array.from(files ?? []);
    if (!list.length) return;
    const notes = [];
    for (const f of list) {
        const text = await readUploadedNoteText(f);
        const safeName = normalizeImportedNoteFilename(f.name || 'note.md');
        notes.push({ relPath: `wiki/${safeName}`, content: text });
    }
    reportStatus(`Importing ${notes.length} file(s) into '${targetVaultId}'...`, 'neutral');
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

async function importObsidianFolderFiles(files, { vaultId = null, setStatus = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const list = Array.from(files ?? []);
    if (!list.length) return;

    const notes = [];
    let skipped = 0;
    for (const f of list) {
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
        reportStatus(`Uploading folder batch ${batchNum}/${totalBatches} (${batch.length} notes)...`, 'neutral');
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

async function importLorebookFiles(files, { vaultId = null, setStatus = null, onSuccess = null } = {}) {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    let lastData = null;
    for (let i = 0; i < list.length; i += 1) {
        const file = list[i];
        const isFinal = i === list.length - 1;
        const rawJson = await readUploadedNoteText(file);
        const parsed = JSON.parse(rawJson);
        const sourceName = String(file.name || 'lorebook').replace(/\.json$/i, '') || 'lorebook';
        lastData = await importLorebookPayload({
            lorebook: parsed,
            sourceName,
            subDir: 'lorebook',
            vaultId,
            setStatus,
            onSuccess: isFinal ? onSuccess : async () => {},
        });
    }
    return lastData;
}

async function importActiveBoundWorldInfo({ vaultId = null, setStatus = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const context = getContext();
    const charObj = context?.characters?.[context?.characterId];
    const worldName = String(charObj?.data?.extensions?.world ?? '').trim();
    const charBook = charObj?.data?.character_book ?? charObj?.character_book ?? null;

    let lorebookPayload = null;
    let sourceName = '';

    if (worldName) {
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
        sourceEl: getById('st_vault_rag_compiler_source'),
        customBoxEl: getById('st_vault_rag_compiler_custom_box'),
        urlEl: getById('st_vault_rag_compiler_api_url'),
        testBtnEl: getById('st_vault_rag_test_compiler_btn'),
        statusEl: getById('st_vault_rag_compiler_status'),
        compileLabelEl: getById('st_vault_rag_compile_doc_label'),
        compileInputEl: getById('st_vault_rag_compile_doc'),
    };
    const modal = activeModalCompilerRefs || {
        sourceEl: getById('st_vault_rag_modal_compiler_source'),
        customBoxEl: getById('st_vault_rag_modal_compiler_custom_box'),
        urlEl: getById('st_vault_rag_modal_compiler_api_url'),
        testBtnEl: getById('st_vault_rag_modal_test_compiler_btn'),
        statusEl: getById('st_vault_rag_modal_compiler_status'),
        compileLabelEl: getById('st_vault_rag_modal_compile_doc_label'),
        compileInputEl: getById('st_vault_rag_modal_compile_doc'),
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
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

    for (const target of getCompilerDomTargets()) {
        if (!target) continue;
        if (target.customBoxEl) {
            setElementHidden(target.customBoxEl, !isCustom, 'flex');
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
}) {
    if (activeSource === 'custom') {
        const resp = await fetch(`${PLUGIN_BASE}/compile`, {
            method: 'POST',
            headers: getRequestHeaders(),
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
        rawChunkReplies.push(String(reply ?? ''));
    }

    // 3. Plan deduplicated wiki pages
    reportCompilerProgress(
        `${prefix}Planning Obsidian wiki pages from extracted entities...`,
        'neutral',
    );
    const planResp = await fetch(`${PLUGIN_BASE}/compiler/plan`, {
        method: 'POST',
        headers: getRequestHeaders(),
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
}) {
    if (activeSource === 'custom') {
        const resp = await fetch(`${PLUGIN_BASE}/compiler/merge`, {
            method: 'POST',
            headers: getRequestHeaders(),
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

    reportCompilerProgress(
        `Saving merged '${prepData.targetTitle || targetRelPath}' & indexing '${targetVaultId}'...`,
        'neutral',
    );
    const finResp = await fetch(`${PLUGIN_BASE}/compiler/merge/finalize`, {
        method: 'POST',
        headers: getRequestHeaders(),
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

async function compileDocumentFiles(files, { vaultId = null, setStatus = null, onSuccess = null } = {}) {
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
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    let totalEntities = 0;
    let totalMerged = 0;
    let lastData = null;

    isCompilerRunning = true;
    refreshCompilerUi({ preserveStatus: true });

    try {
        for (let i = 0; i < list.length; i += 1) {
            const file = list[i];
            const prefix = list.length > 1 ? `(${i + 1}/${list.length}) ` : '';
            const compilingMsg = `${prefix}Compiling '${file.name}' into Obsidian Wiki pages...`;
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
    } finally {
        isCompilerRunning = false;
        refreshCompilerUi({ preserveStatus: true });
    }
}

async function openPluginSetupModal(context = getContext()) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    const walkthrough = createWalkthroughView(document, {
        mode: 'modal',
        onCopy: (snippet, btn) => {
            void copyTextToClipboard(snippet, btn);
        },
    });
    const modalEl = walkthrough.root;
    if (!modalEl) return;

    const statusEl = walkthrough.statusEl;
    const recheckBtn = walkthrough.recheckBtn;
    let setupPopup = null;
    let shouldOpenManagerAfterClose = false;

    recheckBtn?.addEventListener?.('click', async () => {
        if (recheckBtn && 'disabled' in recheckBtn) recheckBtn.disabled = true;
        setStatusElementState(statusEl, 'Checking connection to RavenVault Server Plugin...', 'neutral');
        try {
            const connected = await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
            if (connected) {
                shouldOpenManagerAfterClose = true;
                if (typeof setupPopup?.completeAffirmative === 'function') {
                    await setupPopup.completeAffirmative();
                } else if (typeof setupPopup?.completeCancelled === 'function') {
                    await setupPopup.completeCancelled();
                }
            } else {
                setStatusElementState(
                    statusEl,
                    'Server Plugin still not detected. Confirm SillyTavern was restarted with enableServerPlugins: true (Node v22.5+).',
                    'warning',
                );
            }
        } finally {
            if (recheckBtn && 'disabled' in recheckBtn) recheckBtn.disabled = false;
        }
    });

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

    const modalEl = makeNode('div', { className: 'st-vault-rag-modal' });

    // Top Vault Management Bar
    const topBar = makeNode('div', { className: 'st-vault-rag-modal-bar st-vault-rag-modal-topbar' });
    const enableLabel = makeNode('label', {
        className: 'checkbox_label st-vault-rag-modal-enable',
        attrs: {
            for: 'st_vault_rag_modal_enabled',
            title: 'Enable or disable passive RavenVault retrieval',
        },
    });
    const modalEnabledCheckbox = makeNode('input', {
        id: 'st_vault_rag_modal_enabled',
        attrs: { type: 'checkbox' },
    });
    const enableSpan = makeNode('span', { text: 'Active' });
    enableLabel.appendChild?.(modalEnabledCheckbox);
    enableLabel.appendChild?.(enableSpan);

    const vaultLabel = makeNode('label', {
        text: 'Vault:',
        attrs: { for: 'st_vault_rag_modal_vault' },
    });
    const vaultSelect = makeNode('select', {
        id: 'st_vault_rag_modal_vault',
        className: 'text_pole flex1',
        attrs: { 'aria-label': 'Select vault to view or edit' },
    });
    const createNameInput = makeNode('input', {
        id: 'st_vault_rag_modal_create_name',
        className: 'text_pole flex1',
        attrs: {
            type: 'text',
            placeholder: 'new-vault-id',
            'aria-label': 'New vault ID',
        },
    });
    const createBtn = createButton(document, {
        id: 'st_vault_rag_modal_create_btn',
        label: 'Create Vault',
        icon: 'fa-plus',
        variant: 'secondary',
        size: 'sm',
    });
    const deleteVaultBtn = createButton(document, {
        id: 'st_vault_rag_modal_delete_vault_btn',
        label: 'Delete Vault',
        icon: 'fa-trash',
        variant: 'destructive',
        size: 'sm',
        className: 'st-vault-rag-danger-btn',
        title: 'Delete selected vault and all its notes',
    });
    topBar.appendChild?.(enableLabel);
    topBar.appendChild?.(vaultLabel);
    topBar.appendChild?.(vaultSelect);
    topBar.appendChild?.(createNameInput);
    if (createBtn) topBar.appendChild?.(createBtn);
    if (deleteVaultBtn) topBar.appendChild?.(deleteVaultBtn);
    modalEl.appendChild?.(topBar);

    // Context & Retrieval Banner
    const contextBanner = makeNode('div', {
        id: 'st_vault_rag_modal_context_banner',
        className: 'st-vault-rag-context-banner',
    });
    const bannerRow = makeNode('div', { className: 'st-vault-rag-banner-row' });
    const tiersSummaryEl = makeNode('span', {
        id: 'st_vault_rag_modal_tiers_summary',
        className: 'st-vault-rag-banner-item',
    });
    const targetBannerEl = createBadge(document, {
        id: 'st_vault_rag_modal_target_banner',
        tone: 'accent',
        className: 'st-vault-rag-target-banner',
    });
    const retrievalWrap = makeNode('span', { className: 'st-vault-rag-banner-retrieval' });
    const retrievalSummaryEl = makeNode('span', {
        id: 'st_vault_rag_modal_retrieval_summary',
        className: 'st-vault-rag-banner-item',
    });
    const togglePreviewBtn = createButton(document, {
        id: 'st_vault_rag_modal_toggle_preview_btn',
        label: 'Last Retrieval',
        variant: 'outline',
        size: 'xs',
        className: 'st-vault-rag-mini-btn',
        attrs: { 'aria-expanded': 'false' },
    });
    retrievalWrap.appendChild?.(retrievalSummaryEl);
    if (togglePreviewBtn) retrievalWrap.appendChild?.(togglePreviewBtn);
    bannerRow.appendChild?.(tiersSummaryEl);
    if (targetBannerEl) bannerRow.appendChild?.(targetBannerEl);
    bannerRow.appendChild?.(retrievalWrap);

    const modalPreview = createRetrievalPreview(document, {
        id: 'st_vault_rag_modal_last_preview',
        boxId: 'st_vault_rag_modal_last_preview_box',
        hidden: true,
        rows: 4,
    });
    const lastPreviewBox = modalPreview.root;
    const lastPreviewEl = modalPreview.textareaEl;
    const modalPinnedNoticeEl = createStatusLine(document, {
        id: 'st_vault_rag_modal_pinned_notice',
        className: 'st-vault-rag-pinned-notice',
    });
    if (modalPinnedNoticeEl) {
        setElementHidden(modalPinnedNoticeEl, true);
    }
    contextBanner.appendChild?.(bannerRow);
    if (modalPinnedNoticeEl) contextBanner.appendChild?.(modalPinnedNoticeEl);
    if (lastPreviewBox) contextBanner.appendChild?.(lastPreviewBox);
    modalEl.appendChild?.(contextBanner);

    // Import Bar (Shared Molecule)
    const modalImport = createImportToolbar(document, { layout: 'bar' });
    if (modalImport.root) modalEl.appendChild?.(modalImport.root);
    const modalImportMdInput = modalImport.mdInput;
    const modalImportFolderInput = modalImport.folderInput;
    const modalImportLorebookInput = modalImport.lorebookInput;
    const modalImportActiveWiBtn = modalImport.activeWiBtn;

    // Modal AI Compiler Disclosure (Shared Molecule)
    const modalCompiler = createCompilerSection(document, {
        layout: 'disclosure',
        defaultApiUrl: DEFAULT_SETTINGS.compilerApiUrl,
    });
    if (modalCompiler.root) modalEl.appendChild?.(modalCompiler.root);
    const modalCompilerSourceSelect = modalCompiler.sourceEl;
    const modalCompilerCustomBox = modalCompiler.customBoxEl;
    const modalCompilerUrlInput = modalCompiler.urlEl;
    const modalTestCompilerBtn = modalCompiler.testBtnEl;
    const modalCompileDocLabel = modalCompiler.compileLabelEl;
    const modalCompileDocInput = modalCompiler.compileInputEl;
    const modalCompileActiveNoteBtn = modalCompiler.compileActiveNoteBtnEl;
    const modalMergeTargetSelect = modalCompiler.mergeTargetEl;
    const modalMergeNoteBtn = modalCompiler.mergeNoteBtnEl;
    const modalCompilerStatusEl = modalCompiler.statusEl;

    // Inline Confirmation & Unsaved Guard Bar (Shared Molecule)
    const confirmBarRes = createConfirmBar(document, {
        id: 'st_vault_rag_modal_confirm_bar',
        messageId: 'st_vault_rag_modal_confirm_message',
        actions: [
            {
                id: 'st_vault_rag_modal_confirm_yes_btn',
                label: 'Confirm Delete',
                variant: 'destructive',
                size: 'sm',
                className: 'st-vault-rag-danger-btn',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_confirm_no_btn',
                label: 'Cancel',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_guard_save_btn',
                label: 'Save & Continue',
                variant: 'primary',
                size: 'sm',
                className: 'st-vault-rag-primary-btn',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_guard_discard_btn',
                label: 'Discard Changes',
                variant: 'destructive',
                size: 'sm',
                className: 'st-vault-rag-danger-btn',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_guard_cancel_btn',
                label: 'Keep Editing',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
        ],
    });
    if (confirmBarRes.root) modalEl.appendChild?.(confirmBarRes.root);
    const confirmBar = confirmBarRes.root;
    const confirmMsgEl = confirmBarRes.messageEl;
    const confirmYesBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_confirm_yes_btn');
    const confirmNoBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_confirm_no_btn');
    const guardSaveBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_guard_save_btn');
    const guardDiscardBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_guard_discard_btn');
    const guardCancelBtn = confirmBarRes.actionMap.get('st_vault_rag_modal_guard_cancel_btn');

    // Master-Detail Workspace
    const modalGrid = makeNode('div', { className: 'st-vault-rag-modal-grid' });
    const leftPane = makeNode('div', { className: 'st-vault-rag-modal-pane' });
    const filterInput = makeNode('input', {
        id: 'st_vault_rag_modal_filter',
        className: 'text_pole',
        attrs: {
            type: 'text',
            placeholder: 'Filter notes by title or path...',
            'aria-label': 'Filter notes by title or path',
            autofocus: '',
        },
    });
    const notesListEl = makeNode('div', {
        id: 'st_vault_rag_modal_notes_list',
        className: 'st-vault-rag-modal-notes-list',
        attrs: { role: 'list' },
    });
    leftPane.appendChild?.(filterInput);
    leftPane.appendChild?.(notesListEl);

    const rightPane = makeNode('div', { className: 'st-vault-rag-modal-pane' });
    const editorPathBar = makeNode('div', { className: 'st-vault-rag-modal-bar st-vault-rag-editor-path-bar' });
    const notePathInput = makeNode('input', {
        id: 'st_vault_rag_modal_note_path',
        className: 'text_pole flex1',
        attrs: {
            type: 'text',
            placeholder: 'folder/note-name.md',
            'aria-label': 'Note relative path',
        },
    });
    const dirtyBadgeEl = createBadge(document, {
        id: 'st_vault_rag_modal_dirty_badge',
        text: 'Ready',
        tone: 'neutral',
        state: 'ready',
        live: 'polite',
        className: 'st-vault-rag-dirty-badge',
    });
    editorPathBar.appendChild?.(notePathInput);
    if (dirtyBadgeEl) editorPathBar.appendChild?.(dirtyBadgeEl);

    const editorActionsBar = makeNode('div', { className: 'st-vault-rag-modal-bar st-vault-rag-editor-actions' });
    const newNoteBtn = createButton(document, {
        id: 'st_vault_rag_modal_new_note_btn',
        label: 'New Note',
        icon: 'fa-file-circle-plus',
        variant: 'secondary',
        size: 'sm',
    });
    const saveNoteBtn = createButton(document, {
        id: 'st_vault_rag_modal_save_note_btn',
        label: 'Save Note',
        icon: 'fa-floppy-disk',
        variant: 'primary',
        size: 'sm',
        className: 'st-vault-rag-primary-btn',
        title: 'Save note (Ctrl+S / Cmd+S)',
    });
    const deleteNoteBtn = createButton(document, {
        id: 'st_vault_rag_modal_delete_note_btn',
        label: 'Delete Note',
        icon: 'fa-trash',
        variant: 'destructive',
        size: 'sm',
        className: 'st-vault-rag-danger-btn',
        title: 'Delete active note',
    });
    if (newNoteBtn) editorActionsBar.appendChild?.(newNoteBtn);
    if (saveNoteBtn) editorActionsBar.appendChild?.(saveNoteBtn);
    if (deleteNoteBtn) editorActionsBar.appendChild?.(deleteNoteBtn);

    const noteContentEl = makeNode('textarea', {
        id: 'st_vault_rag_modal_note_content',
        className: 'text_pole st-vault-rag-modal-editor',
        attrs: {
            'aria-label': 'Markdown note content',
            placeholder: 'Select a note on the left, or click New Note to write a Markdown page...',
        },
    });
    const modalStatusEl = createStatusLine(document, {
        id: 'st_vault_rag_modal_status',
        className: 'st-vault-rag-modal-status',
    });

    rightPane.appendChild?.(editorPathBar);
    rightPane.appendChild?.(editorActionsBar);
    rightPane.appendChild?.(noteContentEl);
    if (modalStatusEl) rightPane.appendChild?.(modalStatusEl);

    modalGrid.appendChild?.(leftPane);
    modalGrid.appendChild?.(rightPane);
    modalEl.appendChild?.(modalGrid);

    let currentVaultId = getTargetWriteVaultId(context);
    let currentNotes = [];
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

    const isEditorDirty = () => (
        String(notePathInput?.value ?? '') !== baselinePath
        || String(noteContentEl?.value ?? '') !== baselineContent
    );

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

    function renderMergeTargetOptions() {
        if (!modalMergeTargetSelect) return;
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

        const placeholderOpt = document.createElement('option');
        if (placeholderOpt) {
            placeholderOpt.value = '';
            placeholderOpt.textContent = candidates.length === 0
                ? '(No other notes in vault)'
                : '(Select target note...)';
            modalMergeTargetSelect.appendChild?.(placeholderOpt);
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
            modalMergeTargetSelect.appendChild?.(opt);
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
            let nextTitle = `Split '${loadedRelPath}' into cross-linked Obsidian wiki pages and mute the original source note`;
            if (!readiness.ready) {
                nextTitle = readiness.message;
            } else if (isCompilerRunning) {
                nextTitle = 'AI Wiki Compiler is currently running...';
            } else if (!hasSavedNote) {
                nextTitle = 'Select an existing non-empty note on the left to split it into cross-linked Obsidian wiki pages';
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
        syncModalCompileActiveNoteUi();
    }

    function setModalBusy(nextBusy) {
        isBusy = Boolean(nextBusy);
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
        closeConfirmBar();
        try {
            setModalStatus(`Loading ${relPath}...`, 'neutral');
            const resp = await fetch(`${PLUGIN_BASE}/notes/read`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: currentVaultId,
                    relPath,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
            }
            const data = await resp.json();
            const savedPath = data.relPath || relPath;
            const savedContent = data.content ?? '';
            if (notePathInput) notePathInput.value = savedPath;
            if (noteContentEl) noteContentEl.value = savedContent;
            baselinePath = savedPath;
            baselineContent = savedContent;
            loadedRelPath = savedPath;
            renderNotesList();
            renderMergeTargetOptions();
            syncDirtyBadge();
            syncModalActionStates();
            setModalStatus(`Loaded ${savedPath}.`, 'neutral');
        } catch (err) {
            setModalStatus(`Read failed: ${err.message}`, 'error');
            notifyToast('error', `Read failed: ${err.message}`);
        }
    }

    function startNewNoteDraft() {
        closeConfirmBar();
        if (notePathInput) {
            notePathInput.value = '';
            notePathInput.focus?.();
        }
        if (noteContentEl) {
            noteContentEl.value = NEW_NOTE_TEMPLATE;
        }
        baselinePath = '';
        baselineContent = NEW_NOTE_TEMPLATE;
        loadedRelPath = '';
        renderNotesList();
        renderMergeTargetOptions();
        syncDirtyBadge();
        syncModalActionStates();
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
        setModalBusy(true);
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
        const query = String(filterInput?.value ?? '').trim().toLowerCase();
        const filtered = query
            ? currentNotes.filter(n =>
                String(n.rel_path ?? '').toLowerCase().includes(query)
                || String(n.title ?? '').toLowerCase().includes(query)
                || String(n.entity_type ?? '').toLowerCase().includes(query),
            )
            : currentNotes;

        if (currentNotes.length === 0) {
            const displayVault = currentVaultId && currentVaultId !== 'none'
                ? currentVaultId
                : getTargetWriteVaultId();
            const emptyCard = createEmptyStateCard(document, {
                id: 'st_vault_rag_modal_empty_state',
                title: 'This vault has no notes yet',
                description: `Create a Markdown note or import .md/.txt/.pdf/.docx files, an Obsidian folder, or a SillyTavern Lorebook into '${displayVault}'.`,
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
                        label: 'Import Obsidian Folder',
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

        if (filtered.length === 0) {
            const mismatchBox = makeNode('div', { className: 'st-vault-rag-filter-empty' });
            const emptyMsg = createStatusLine(document, {
                text: 'No notes match the filter.',
                className: 'st-vault-rag-modal-status',
            });
            const clearBtn = createButton(document, {
                id: 'st_vault_rag_modal_clear_filter_btn',
                label: 'Clear filter',
                variant: 'outline',
                size: 'xs',
                className: 'st-vault-rag-mini-btn',
                onClick: () => {
                    if (filterInput) {
                        filterInput.value = '';
                        filterInput.focus?.();
                    }
                    renderNotesList();
                },
            });
            if (emptyMsg) mismatchBox.appendChild?.(emptyMsg);
            if (clearBtn) mismatchBox.appendChild?.(clearBtn);
            notesListEl.appendChild?.(mismatchBox);
            return;
        }

        for (const note of filtered) {
            const relPath = String(note.rel_path ?? '');
            const isActive = Boolean(loadedRelPath && relPath === loadedRelPath);
            const rowRes = createNoteRow(document, {
                note,
                isActive,
                onToggle: async (_ev, { relPath: targetRel, toggleEl, pinEl, root: rowRoot }) => {
                    const nextDisabled = !toggleEl.checked;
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
                        rowRoot?.classList?.toggle?.('is-disabled', note.disabled);
                        toggleEl.checked = !note.disabled;
                        syncNoteRowPinControl(pinEl, note, { busy: pinInFlightRelPaths.has(targetRel) });
                        updateModalPinnedSummaryFromResponse(data);
                        renderMergeTargetOptions();
                        syncModalCompileActiveNoteUi();
                        setModalStatus(`${targetRel}: ${note.disabled ? 'disabled' : 'enabled'} for RAG.`, 'neutral');
                        void refreshDrawerPinnedSummary();
                    } catch (err) {
                        toggleEl.checked = !nextDisabled;
                        setModalStatus(`Toggle failed: ${err.message}`, 'error');
                        notifyToast('error', `Toggle failed: ${err.message}`);
                    }
                },
                onPin: async (_ev, { relPath: targetRel, pinEl }) => {
                    if (!targetRel || pinInFlightRelPaths.has(targetRel)) return;
                    if (note.disabled || note.ragEnabled === false) return;
                    const nextPinned = !Boolean(note.pinned);
                    pinInFlightRelPaths.add(targetRel);
                    syncNoteRowPinControl(pinEl, note, { busy: true });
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
                notesListEl.appendChild?.(rowRes.root);
            }
        }
    }

    async function loadModalNotes() {
        if (cachedVaultList.length === 0 || !currentVaultId || currentVaultId === 'none') {
            currentNotes = [];
            modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(modalPinnedNoticeEl, modalPinnedSummary, getStContext());
            renderNotesList();
            renderMergeTargetOptions();
            syncModalActionStates();
            setModalStatus(
                cachedVaultList.length === 0
                    ? 'No vaults exist yet. Create a vault or import notes to begin.'
                    : 'No vault selected.',
                'neutral',
            );
            return;
        }
        try {
            setModalStatus(`Loading notes for '${currentVaultId}'...`, 'neutral');
            const resp = await fetch(`${PLUGIN_BASE}/notes/list`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: currentVaultId,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
            }
            const data = await resp.json();
            currentNotes = Array.isArray(data.notes) ? data.notes : [];
            updateModalPinnedSummaryFromResponse(data);
            renderNotesList();
            renderMergeTargetOptions();
            syncModalActionStates();
            setModalStatus(`Loaded ${currentNotes.length} note(s) from '${currentVaultId}'.`, 'neutral');
        } catch (err) {
            currentNotes = [];
            modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(modalPinnedNoticeEl, modalPinnedSummary, getStContext());
            renderNotesList();
            renderMergeTargetOptions();
            syncModalActionStates();
            setModalStatus(`Failed to load notes: ${err.message}`, 'error');
        }
    }

    async function switchModalVault(nextVaultId) {
        closeConfirmBar();
        currentVaultId = String(nextVaultId || 'none');
        modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
        if (vaultSelect) vaultSelect.value = currentVaultId;
        if (notePathInput) notePathInput.value = '';
        if (noteContentEl) noteContentEl.value = '';
        baselinePath = '';
        baselineContent = '';
        loadedRelPath = '';
        syncDirtyBadge();
        syncModalActionStates();
        refreshModalContextBanner();
        await loadModalNotes();
    }

    async function reloadModalAll(preferredVault = currentVaultId) {
        await refreshVaultDropdown();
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
    }

    activeModalRefreshBanner = ctx => refreshModalContextBanner(ctx);
    activeModalCompilerRefs = {
        sourceEl: modalCompilerSourceSelect,
        customBoxEl: modalCompilerCustomBox,
        urlEl: modalCompilerUrlInput,
        testBtnEl: modalTestCompilerBtn,
        statusEl: modalCompilerStatusEl,
        compileLabelEl: modalCompileDocLabel,
        compileInputEl: modalCompileDocInput,
        syncActiveNoteBtn: syncModalCompileActiveNoteUi,
    };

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
        renderNotesList();
    });

    notePathInput?.addEventListener?.('input', () => {
        if (pendingConfirmAction?.mode === 'delete-note' || pendingConfirmAction?.mode === 'delete-vault') {
            closeConfirmBar();
        }
        syncDirtyBadge();
        syncModalActionStates();
    });

    noteContentEl?.addEventListener?.('input', () => {
        syncDirtyBadge();
    });

    const handleSaveShortcutKeydown = async (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && String(ev.key || '').toLowerCase() === 's') {
            ev.preventDefault();
            ev.stopPropagation();
            if (!isBusy) {
                await saveActiveModalNote();
            }
        }
    };
    notePathInput?.addEventListener?.('keydown', handleSaveShortcutKeydown);
    noteContentEl?.addEventListener?.('keydown', handleSaveShortcutKeydown);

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
            setModalBusy(true);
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
                baselinePath = '';
                baselineContent = '';
                loadedRelPath = '';
                if (notePathInput) notePathInput.value = '';
                if (noteContentEl) noteContentEl.value = '';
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
                setModalBusy(true);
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

                    if (notePathInput) notePathInput.value = '';
                    if (noteContentEl) noteContentEl.value = '';
                    baselinePath = '';
                    baselineContent = '';
                    loadedRelPath = '';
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
                setModalBusy(true);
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
                        if (notePathInput) notePathInput.value = '';
                        if (noteContentEl) noteContentEl.value = '';
                        baselinePath = '';
                        baselineContent = '';
                        loadedRelPath = '';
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
        const action = pendingConfirmAction;
        if (notePathInput) {
            notePathInput.value = baselinePath;
        }
        if (noteContentEl) {
            noteContentEl.value = baselineContent;
        }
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
        onSuccess: async () => {
            await reloadModalAll(modalImportHooks.vaultId);
        },
    };

    modalImportMdInput?.addEventListener?.('change', async (ev) => {
        setModalBusy(true);
        try {
            await importMarkdownFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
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
        setModalBusy(true);
        try {
            await importObsidianFolderFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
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
        setModalBusy(true);
        try {
            await importLorebookFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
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
        setModalBusy(true);
        try {
            await importActiveBoundWorldInfo({
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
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
            };

            isCompilerRunning = true;
            setModalBusy(true);
            refreshCompilerUi({ preserveStatus: true });
            try {
                const startMsg = `Splitting '${sourceRelPath}' into Obsidian Wiki pages...`;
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
                console.error('[RavenVault] Split open note failed:', err);
                const failMsg = `Compile failed: ${err.message}`;
                setModalStatus(failMsg, 'error');
                setCompilerStatusAll(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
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
            };

            isCompilerRunning = true;
            setModalBusy(true);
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
                console.error('[RavenVault] Merge notes failed:', err);
                const failMsg = `Merge failed: ${err.message}`;
                setModalStatus(failMsg, 'error');
                setCompilerStatusAll(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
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
        setModalBusy(true);
        try {
            await compileDocumentFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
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
            openUnsavedGuard({
                closeMode: true,
                returnFocusTo: noteContentEl,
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
            wandBadge.textContent = 'SETUP';
            wandBadge.classList?.toggle?.('is-enabled', false);
            wandBadge.classList?.toggle?.('is-setup', true);
            wandBadge.setAttribute?.('data-tone', 'warn');
            if (wandBadge.dataset) wandBadge.dataset.tone = 'warn';
            wandBadge.setAttribute?.('aria-pressed', 'false');
            wandBadge.title = 'Server Plugin setup needed (click for quick walkthrough)';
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

    const wandBtn = document.createElement('div');
    wandBtn.id = 'st_vault_rag_wand_button';
    wandBtn.className = 'list-group-item flex-container flexGap5 alignItemsCenter';
    wandBtn.title = 'Open RavenVault Manager (Obsidian Wiki-RAG)';
    wandBtn.setAttribute?.('role', 'button');
    wandBtn.setAttribute?.('tabindex', '0');

    const iconEl = document.createElement('div');
    iconEl.className = 'fa-fw fa-solid fa-feather-pointed extensionsMenuExtensionButton';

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
    wandBtn.appendChild(badgeBtn);
    wandBtn.addEventListener?.('click', async () => {
        await openVaultManagerModal();
    });
    wandBtn.addEventListener?.('keydown', async (ev) => {
        if (ev.target === badgeBtn || badgeBtn?.contains?.(ev.target)) return;
        if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            await openVaultManagerModal();
        }
    });
    container.appendChild(wandBtn);

    if (typeof dataBankContainer?.insertAdjacentElement === 'function') {
        dataBankContainer.insertAdjacentElement('afterend', container);
    } else if (typeof extensionsMenu?.appendChild === 'function') {
        extensionsMenu.appendChild(container);
    }

    syncMasterEnabledUi(getSettings().enabled);
}

export async function onDisable() {
    clearPromptAndUi({ clearUi: false });
    unmountWandMenuButton();
}

export async function onClean() {
    clearPromptAndUi({ clearUi: true });
    delete extension_settings[EXTENSION_NAME];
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
            onCopy: (snippet, btn) => {
                void copyTextToClipboard(snippet, btn);
            },
        });
        if (walkthroughView.root) {
            existingWalkthrough.replaceWith(walkthroughView.root);
            walkthroughHydrated = true;
        }
    }

    const existingOnboarding = getById('st_vault_rag_empty_onboarding');
    if (existingOnboarding && typeof existingOnboarding.replaceWith === 'function') {
        const onboardingCard = createOnboardingCard(document, {
            id: 'st_vault_rag_empty_onboarding',
            title: 'Your RavenVault is ready \u2014 add your first lore',
            description: 'Import existing Markdown notes, an Obsidian folder, or a SillyTavern Lorebook (0 LLM calls), or open Vault Manager to create a blank vault.',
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
                    label: 'Import Obsidian Folder',
                    icon: 'fa-folder-open',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Import an Obsidian or world lore folder (.md and .txt) while preserving subfolders',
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

export async function init() {
    if (initialized) return;
    initialized = true;

    const settings = getSettings();
    try {
        const html = await renderExtensionTemplateAsync(resolveExtensionTemplateDir(), 'settings');
        $('#extensions_settings2').append(html);
        const { walkthroughHydrated } = hydrateDrawerSharedSections();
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
            await openVaultManagerModal();
        });

        $('#st_vault_rag_mode').val(settings.characterMode).on('change', function () {
            settings.characterMode = String($(this).val() || 'character');
            saveSettingsDebounced();
        });

        $('#st_vault_rag_embedder_mode').val(settings.embedderMode).on('change', function () {
            const rawMode = String($(this).val() || '').trim().toLowerCase();
            settings.embedderMode = ALLOWED_EMBEDDER_MODES.has(rawMode)
                ? rawMode
                : DEFAULT_SETTINGS.embedderMode;
            updateEmbedderUi(settings.embedderMode);
            saveSettingsDebounced();
        });
        updateEmbedderUi(settings.embedderMode);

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
            const payload = getEmbedderPayload(getSettings());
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
            const targetVaultId = getTargetWriteVaultId();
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
            }
        });

        $('#st_vault_rag_import_md').on('change', async function (ev) {
            try {
                await importMarkdownFiles(ev.target.files);
            } catch (err) {
                console.error('[RavenVault] Import failed:', err);
                defaultDrawerSetStatus(`Import failed: ${err.message}`, 'error');
                notifyToast('error', `Import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        $('#st_vault_rag_import_folder').on('change', async function (ev) {
            try {
                await importObsidianFolderFiles(ev.target.files);
            } catch (err) {
                console.error('[RavenVault] Folder import failed:', err);
                defaultDrawerSetStatus(`Folder import failed: ${err.message}`, 'error');
                notifyToast('error', `Folder import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        $('#st_vault_rag_import_lorebook').on('change', async function (ev) {
            try {
                await importLorebookFiles(ev.target.files);
            } catch (err) {
                console.error('[RavenVault] Lorebook import failed:', err);
                defaultDrawerSetStatus(`Lorebook import failed: ${err.message}`, 'error');
                notifyToast('error', `Lorebook import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        $('#st_vault_rag_import_active_wi').on('click', async () => {
            try {
                await importActiveBoundWorldInfo();
            } catch (err) {
                console.error('[RavenVault] Bound World Info import failed:', err);
                defaultDrawerSetStatus(`Bound WI import failed: ${err.message}`, 'error');
                notifyToast('error', `Bound WI import failed: ${err.message}`);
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

        $('#st_vault_rag_compile_doc').on('change', async function (ev) {
            if (!evaluateCompilerReadiness().ready || isCompilerRunning) {
                ev.target.value = '';
                return;
            }
            try {
                await compileDocumentFiles(ev.target.files);
            } catch (err) {
                console.error('[RavenVault] Compile failed:', err);
                const failMsg = `Compile failed: ${err.message}`;
                defaultDrawerSetStatus(failMsg, 'error');
                setCompilerStatusAll(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                ev.target.value = '';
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

        $('#st_vault_rag_recheck_btn').on('click', async () => {
            await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
        });

        await refreshVaultDropdown();
        refreshCompilerUi();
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
        helpString: 'Fetch the passive RavenVault (Obsidian Wiki-RAG) prompt for the current active chat.',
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
        helpString: 'Sync active Obsidian Vault(s) (or a specific vault) and re-index changed Markdown notes.',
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

                await refreshVaultDropdown();
                if (statusEl && results.length > 0) {
                    if (results.length === 1 && results[0].sync) {
                        const s = results[0].sync;
                        setStatusElementState(
                            statusEl,
                            `Synced '${results[0].vaultId}': ${s.pageCount} pages, ${s.sectionCount} sections, ${s.linkCount} links (${s.syncMs}ms)`,
                            'success',
                        );
                    } else {
                        setStatusElementState(
                            statusEl,
                            `Synced ${results.length} vault(s): ${results.map(r => r.vaultId).join(', ')}`,
                            'success',
                        );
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
}

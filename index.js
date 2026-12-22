/**
 * SillyTavern `1.20.1` UI Extension: Passive Obsidian Vault Wiki-RAG (`v1.3`).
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
const NEW_NOTE_TEMPLATE = '---\ntitle: ""\ntype: lore\nvisibility: public\n---\n\n';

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
    compilerApiUrl: 'http://127.0.0.1:5001/v1',
});

let cachedVaultList = [];
let initialized = false;
let serverPluginAvailable = true;
let serverPluginLastError = '';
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

function setStatusElementState(el, message, state = 'neutral') {
    if (!el) return;
    if (typeof message === 'string') {
        el.textContent = message;
    }
    el.classList?.toggle?.('is-error', state === 'error');
    el.classList?.toggle?.('is-warning', state === 'warning');
    el.classList?.toggle?.('is-success', state === 'success');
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
    settings.compilerApiUrl = typeof settings.compilerApiUrl === 'string' && settings.compilerApiUrl.trim()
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
        return `Compiler LLM unreachable at ${urlLabel}. Use 'Import Notes & Docs' for instant 0-LLM indexing of .txt/.md/.pdf/.docx, or set Compiler LLM URL in Advanced Settings.`;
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

function refreshTargetIndicators(context = getContext()) {
    if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
        const tiersText = formatTierChainText(context);
        const writeTarget = getTargetWriteVaultId(context);

        const targetEl = document.getElementById('st_vault_rag_target_indicator');
        if (targetEl) {
            targetEl.textContent = `Active tiers: ${tiersText} \u00B7 Importing into: ${writeTarget}`;
        }

        const drawerImportEl = document.getElementById('st_vault_rag_drawer_import_target');
        if (drawerImportEl) {
            drawerImportEl.textContent = `Importing into: ${writeTarget}`;
        }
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

function syncModalPreviewReadout() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const summaryEl = document.getElementById('st_vault_rag_modal_retrieval_summary');
    if (summaryEl) {
        summaryEl.textContent = formatRetrievalSummary(lastQueryMeta);
    }
    const modalPreviewEl = document.getElementById('st_vault_rag_modal_last_preview');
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

    const previewEl = document.getElementById('st_vault_rag_last_preview');
    const statusEl = document.getElementById('st_vault_rag_status_line');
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
        const previewEl = document.getElementById('st_vault_rag_last_preview');
        const statusEl = document.getElementById('st_vault_rag_status_line');
        if (previewEl) previewEl.value = '';
        setStatusElementState(statusEl, 'Vault RAG ready', 'neutral');
        syncModalPreviewReadout();
    }
}

function updateKvWarning(position) {
    const warnEl = document.getElementById('st_vault_rag_kv_warning');
    if (!warnEl) return;
    const isNonInChat = Number(position) !== IN_CHAT_POSITION;
    setElementHidden(warnEl, !isNonInChat, 'block');
}

function updateEmbedderUi(embedderMode) {
    const boxEl = document.getElementById('st_vault_rag_openai_embedder_box');
    if (!boxEl) return;
    const isOpenAi = embedderMode === 'openai';
    setElementHidden(boxEl, !isOpenAi, 'flex');
}

function populateVaultSelect(selectEl, vaults, { noneLabel, selectedValue, extraValue = '', extraSuffix = '' }) {
    if (!selectEl) return;
    selectEl.innerHTML = '';
    if (Array.isArray(selectEl.children)) {
        selectEl.children.length = 0;
    }
    const addOpt = (value, label) => {
        const opt = document.createElement('option');
        opt.value = value;
        opt.textContent = label;
        if (value === selectedValue) {
            opt.selected = true;
        }
        selectEl.appendChild(opt);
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

function refreshScopeControls(context = getContext()) {
    const settings = getSettings();
    const globalEl = document.getElementById('st_vault_rag_vault_id');
    const scopeLabelEl = document.getElementById('st_vault_rag_scope_label');
    const scopeEl = document.getElementById('st_vault_rag_scope_vault_id');
    const scopeHintEl = document.getElementById('st_vault_rag_scope_hint');
    const chatEl = document.getElementById('st_vault_rag_chat_vault_id');

    const globalVal = settings.globalVaultId || 'none';
    populateVaultSelect(globalEl, cachedVaultList, {
        noneLabel: '(None)',
        selectedValue: globalVal,
        extraValue: globalVal !== 'none' ? globalVal : '',
        extraSuffix: cachedVaultList.length === 0 ? '(new)' : '(missing)',
    });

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

    refreshTargetIndicators(context);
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
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const walkthroughEl = document.getElementById('st_vault_rag_setup_walkthrough');
    const connectedViewEl = document.getElementById('st_vault_rag_connected_view');
    const setupStatusEl = document.getElementById('st_vault_rag_setup_status');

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
    const statusEl = document.getElementById('st_vault_rag_status_line');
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
        if (Array.isArray(data.vaults)) {
            cachedVaultList = [...data.vaults];
            if (data.vaults.length === 0) {
                if (!settings.globalVaultId) {
                    settings.globalVaultId = settings.vaultId || 'default';
                }
                settings.vaultId = settings.globalVaultId;
            } else if (settings.globalVaultId !== 'none' && !data.vaults.includes(settings.globalVaultId)) {
                const reconciled = data.vaults.includes('default') ? 'default' : data.vaults[0];
                settings.globalVaultId = reconciled;
                settings.vaultId = reconciled;
                saveSettingsDebounced();
            }
        }
        syncPluginConnectionUi();
        refreshScopeControls();
        setStatusElementState(statusEl, `Vault plugin ready (${data.vaults?.length ?? 0} vault(s))`, 'neutral');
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
    const statusEl = document.getElementById('st_vault_rag_status_line');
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

async function compileDocumentFiles(files, { vaultId = null, setStatus = null, onSuccess = null } = {}) {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    const settings = getSettings();
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const targetVaultId = vaultId || getTargetWriteVaultId();
    let totalEntities = 0;
    let lastData = null;

    for (let i = 0; i < list.length; i += 1) {
        const file = list[i];
        const prefix = list.length > 1 ? `(${i + 1}/${list.length}) ` : '';
        const compilingMsg = `${prefix}Compiling '${file.name}' into Obsidian Wiki pages...`;
        reportStatus(compilingMsg, 'neutral');
        notifyToast('info', compilingMsg);
        const rawText = await getFileText(file);
        const resp = await fetch(`${PLUGIN_BASE}/compile`, {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(settings),
                sourceName: file.name,
                rawText,
                apiBaseUrl: settings.compilerApiUrl,
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(
                formatPluginHttpError(resp.status, errText, {
                    endpoint: '/compile',
                    compilerApiUrl: settings.compilerApiUrl,
                }),
            );
        }
        const data = await resp.json();
        if (!data.ok) {
            const errMsg = `Compile failed: ${data.error || 'Unknown error'}`;
            reportStatus(errMsg, 'error');
            notifyToast('error', errMsg);
            return;
        }
        totalEntities += Number(data.compiled?.entityCount ?? 0);
        lastData = data;
    }

    if (lastData) {
        const doneMsg = `Compiled ${totalEntities} wiki page(s) into '${targetVaultId}' (${lastData.sync?.sectionCount ?? 0} sections)!`;
        reportStatus(doneMsg, 'success');
        notifyToast('success', doneMsg);
        if (typeof onSuccess === 'function') {
            await onSuccess(lastData);
        } else {
            await refreshVaultDropdown();
        }
    }
}

async function openPluginSetupModal(context = getContext()) {
    const modalEl = document.createElement('div');
    modalEl.id = 'st_vault_rag_setup_modal';
    modalEl.className = 'st-vault-rag-setup-modal st-vault-rag-walkthrough';
    modalEl.innerHTML = `
        <div class="st-vault-rag-walkthrough-header">
            <i class="fa-solid fa-feather-pointed st-vault-rag-walkthrough-icon" aria-hidden="true"></i>
            <div class="st-vault-rag-walkthrough-heading">
                <div class="st-vault-rag-walkthrough-title">Finish Setting Up RavenVault</div>
                <small class="st-vault-rag-hint">
                    SillyTavern installed the RavenVault browser UI! Enable the companion Server Plugin so RavenVault can index and search your Markdown vaults locally.
                </small>
            </div>
        </div>

        <ol class="st-vault-rag-walkthrough-steps">
            <li class="st-vault-rag-walkthrough-step">
                <div class="st-vault-rag-walkthrough-step-label">
                    <b>1. Install the Server Plugin</b>
                    <span class="st-vault-rag-hint">(run inside your SillyTavern root folder, where <code>server.js</code> &amp; <code>plugins.js</code> live)</span>
                </div>
                <div class="st-vault-rag-code-row">
                    <code class="st-vault-rag-code-snippet">node plugins.js install https://github.com/cremefriache/RavenVault.git</code>
                    <button type="button" class="menu_button st-vault-rag-mini-btn st-vault-rag-copy-btn" data-copy-text="node plugins.js install https://github.com/cremefriache/RavenVault.git">Copy</button>
                </div>
            </li>
            <li class="st-vault-rag-walkthrough-step">
                <div class="st-vault-rag-walkthrough-step-label">
                    <b>2. Enable Server Plugins</b>
                    <span class="st-vault-rag-hint">(in <code>SillyTavern/config.yaml</code>)</span>
                </div>
                <div class="st-vault-rag-code-row">
                    <code class="st-vault-rag-code-snippet">enableServerPlugins: true</code>
                    <button type="button" class="menu_button st-vault-rag-mini-btn st-vault-rag-copy-btn" data-copy-text="enableServerPlugins: true">Copy</button>
                </div>
            </li>
            <li class="st-vault-rag-walkthrough-step">
                <div class="st-vault-rag-walkthrough-step-label">
                    <b>3. Restart SillyTavern</b>
                    <span class="st-vault-rag-hint">(requires <code>Node.js v22.5+</code> for built-in SQLite)</span>
                </div>
                <small class="st-vault-rag-hint">
                    Restart <code>node server.js</code>, then click <b>Check Connection &amp; Open RavenVault</b> below.
                </small>
            </li>
        </ol>

        <small id="st_vault_rag_modal_setup_status" class="st-vault-rag-status is-warning" role="status" aria-live="polite">
            Waiting for RavenVault Server Plugin...
        </small>

        <div class="st-vault-rag-action-row">
            <button id="st_vault_rag_modal_recheck_btn" type="button" class="menu_button st-vault-rag-primary-btn">
                <i class="fa-solid fa-plug-circle-check" aria-hidden="true"></i>
                <span>Check Connection &amp; Open RavenVault</span>
            </button>
        </div>
    `;

    bindWalkthroughCopyButtons(modalEl);

    const statusEl = modalEl.querySelector('#st_vault_rag_modal_setup_status');
    const recheckBtn = modalEl.querySelector('#st_vault_rag_modal_recheck_btn');
    let setupPopup = null;
    let shouldOpenManagerAfterClose = false;

    recheckBtn?.addEventListener('click', async () => {
        if (recheckBtn) recheckBtn.disabled = true;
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
            if (recheckBtn) recheckBtn.disabled = false;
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

    const modalEl = document.createElement('div');
    modalEl.className = 'st-vault-rag-modal';
    modalEl.innerHTML = `
        <div class="st-vault-rag-modal-bar st-vault-rag-modal-topbar">
            <label class="checkbox_label st-vault-rag-modal-enable" for="st_vault_rag_modal_enabled" title="Enable or disable passive RavenVault retrieval">
                <input id="st_vault_rag_modal_enabled" type="checkbox" />
                <span>Active</span>
            </label>
            <label for="st_vault_rag_modal_vault">Vault:</label>
            <select id="st_vault_rag_modal_vault" class="text_pole flex1" aria-label="Select vault to view or edit"></select>
            <input id="st_vault_rag_modal_create_name" type="text" class="text_pole flex1" placeholder="new-vault-id" aria-label="New vault ID" />
            <button id="st_vault_rag_modal_create_btn" type="button" class="menu_button">Create Vault</button>
            <button id="st_vault_rag_modal_delete_vault_btn" type="button" class="menu_button st-vault-rag-danger-btn" title="Delete selected vault and all its notes">Delete Vault</button>
        </div>

        <div id="st_vault_rag_modal_context_banner" class="st-vault-rag-context-banner">
            <div class="st-vault-rag-banner-row">
                <span id="st_vault_rag_modal_tiers_summary" class="st-vault-rag-banner-item"></span>
                <span id="st_vault_rag_modal_target_banner" class="st-vault-rag-target-banner"></span>
                <span class="st-vault-rag-banner-retrieval">
                    <span id="st_vault_rag_modal_retrieval_summary" class="st-vault-rag-banner-item"></span>
                    <button id="st_vault_rag_modal_toggle_preview_btn" type="button" class="menu_button st-vault-rag-mini-btn" aria-expanded="false">Last Retrieval</button>
                </span>
            </div>
            <div id="st_vault_rag_modal_last_preview_box" class="st-vault-rag-modal-preview-box" hidden>
                <textarea id="st_vault_rag_modal_last_preview" class="text_pole st-vault-rag-preview" rows="4" readonly aria-label="Last retrieved lore preview" placeholder="Last retrieved lore preview will appear here..."></textarea>
            </div>
        </div>

        <div id="st_vault_rag_modal_import_bar" class="st-vault-rag-import-bar">
            <span class="st-vault-rag-import-label">Import into selected vault:</span>
            <label class="menu_button st-vault-rag-mini-btn" for="st_vault_rag_modal_import_md" title="Import one or more .md, .txt, .pdf, .docx, or .epub files directly into the selected vault (0 LLM calls)">
                <i class="fa-solid fa-file-import" aria-hidden="true"></i> Import Notes / .txt
            </label>
            <input id="st_vault_rag_modal_import_md" type="file" accept=".md,.markdown,.txt,.pdf,.docx,.epub" multiple hidden />

            <label class="menu_button st-vault-rag-mini-btn" for="st_vault_rag_modal_import_folder" title="Import an Obsidian or world lore folder (.md and .txt) into the selected vault">
                <i class="fa-solid fa-folder-open" aria-hidden="true"></i> Import Folder
            </label>
            <input id="st_vault_rag_modal_import_folder" type="file" webkitdirectory directory multiple hidden />

            <label class="menu_button st-vault-rag-mini-btn" for="st_vault_rag_modal_import_lorebook" title="Import one or more SillyTavern Lorebook .json files into the selected vault (0 LLM calls)">
                <i class="fa-solid fa-book" aria-hidden="true"></i> Import Lorebook
            </label>
            <input id="st_vault_rag_modal_import_lorebook" type="file" accept=".json" multiple hidden />

            <button id="st_vault_rag_modal_import_active_wi" type="button" class="menu_button st-vault-rag-mini-btn" title="Import active character's bound World Info or Character Book into the selected vault">
                <i class="fa-solid fa-book-atlas" aria-hidden="true"></i> Import Character WI
            </button>

            <label class="menu_button st-vault-rag-mini-btn" for="st_vault_rag_modal_compile_doc" title="Optional AI wiki-splitter: send one or more raw documents to your Compiler LLM URL to generate cross-linked Obsidian wiki pages">
                <i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> AI Compile Doc
            </label>
            <input id="st_vault_rag_modal_compile_doc" type="file" accept=".txt,.md,.pdf,.docx,.epub" multiple hidden />
        </div>

        <div id="st_vault_rag_modal_confirm_bar" class="st-vault-rag-confirm-bar" role="alertdialog" aria-live="assertive" hidden>
            <span id="st_vault_rag_modal_confirm_message" class="st-vault-rag-confirm-message"></span>
            <div class="st-vault-rag-confirm-actions">
                <button id="st_vault_rag_modal_confirm_yes_btn" type="button" class="menu_button st-vault-rag-danger-btn" hidden>Confirm Delete</button>
                <button id="st_vault_rag_modal_confirm_no_btn" type="button" class="menu_button" hidden>Cancel</button>
                <button id="st_vault_rag_modal_guard_save_btn" type="button" class="menu_button st-vault-rag-primary-btn" hidden>Save &amp; Continue</button>
                <button id="st_vault_rag_modal_guard_discard_btn" type="button" class="menu_button st-vault-rag-danger-btn" hidden>Discard Changes</button>
                <button id="st_vault_rag_modal_guard_cancel_btn" type="button" class="menu_button" hidden>Keep Editing</button>
            </div>
        </div>

        <div class="st-vault-rag-modal-grid">
            <div class="st-vault-rag-modal-pane">
                <input id="st_vault_rag_modal_filter" type="text" class="text_pole" placeholder="Filter notes by title or path..." aria-label="Filter notes by title or path" autofocus />
                <div id="st_vault_rag_modal_notes_list" class="st-vault-rag-modal-notes-list" role="list"></div>
            </div>
            <div class="st-vault-rag-modal-pane">
                <div class="st-vault-rag-modal-bar st-vault-rag-editor-path-bar">
                    <input id="st_vault_rag_modal_note_path" type="text" class="text_pole flex1" placeholder="folder/note-name.md" aria-label="Note relative path" />
                    <span id="st_vault_rag_modal_dirty_badge" class="st-vault-rag-dirty-badge" data-state="ready" aria-live="polite">Ready</span>
                </div>
                <div class="st-vault-rag-modal-bar st-vault-rag-editor-actions">
                    <button id="st_vault_rag_modal_new_note_btn" type="button" class="menu_button">New Note</button>
                    <button id="st_vault_rag_modal_save_note_btn" type="button" class="menu_button st-vault-rag-primary-btn" title="Save note (Ctrl+S / Cmd+S)">Save Note</button>
                    <button id="st_vault_rag_modal_delete_note_btn" type="button" class="menu_button st-vault-rag-danger-btn" title="Delete active note">Delete Note</button>
                </div>
                <textarea id="st_vault_rag_modal_note_content" class="text_pole st-vault-rag-modal-editor" aria-label="Markdown note content" placeholder="Select a note on the left, or click New Note to write a Markdown page..."></textarea>
                <small id="st_vault_rag_modal_status" class="st-vault-rag-modal-status" role="status" aria-live="polite"></small>
            </div>
        </div>
    `;

    const modalEnabledCheckbox = modalEl.querySelector('#st_vault_rag_modal_enabled');
    const vaultSelect = modalEl.querySelector('#st_vault_rag_modal_vault');
    const createNameInput = modalEl.querySelector('#st_vault_rag_modal_create_name');
    const createBtn = modalEl.querySelector('#st_vault_rag_modal_create_btn');
    const deleteVaultBtn = modalEl.querySelector('#st_vault_rag_modal_delete_vault_btn');

    const tiersSummaryEl = modalEl.querySelector('#st_vault_rag_modal_tiers_summary');
    const targetBannerEl = modalEl.querySelector('#st_vault_rag_modal_target_banner');
    const retrievalSummaryEl = modalEl.querySelector('#st_vault_rag_modal_retrieval_summary');
    const togglePreviewBtn = modalEl.querySelector('#st_vault_rag_modal_toggle_preview_btn');
    const lastPreviewBox = modalEl.querySelector('#st_vault_rag_modal_last_preview_box');
    const lastPreviewEl = modalEl.querySelector('#st_vault_rag_modal_last_preview');

    const modalImportMdInput = modalEl.querySelector('#st_vault_rag_modal_import_md');
    const modalImportFolderInput = modalEl.querySelector('#st_vault_rag_modal_import_folder');
    const modalImportLorebookInput = modalEl.querySelector('#st_vault_rag_modal_import_lorebook');
    const modalImportActiveWiBtn = modalEl.querySelector('#st_vault_rag_modal_import_active_wi');
    const modalCompileDocInput = modalEl.querySelector('#st_vault_rag_modal_compile_doc');

    const confirmBar = modalEl.querySelector('#st_vault_rag_modal_confirm_bar');
    const confirmMsgEl = modalEl.querySelector('#st_vault_rag_modal_confirm_message');
    const confirmYesBtn = modalEl.querySelector('#st_vault_rag_modal_confirm_yes_btn');
    const confirmNoBtn = modalEl.querySelector('#st_vault_rag_modal_confirm_no_btn');
    const guardSaveBtn = modalEl.querySelector('#st_vault_rag_modal_guard_save_btn');
    const guardDiscardBtn = modalEl.querySelector('#st_vault_rag_modal_guard_discard_btn');
    const guardCancelBtn = modalEl.querySelector('#st_vault_rag_modal_guard_cancel_btn');

    const filterInput = modalEl.querySelector('#st_vault_rag_modal_filter');
    const notesListEl = modalEl.querySelector('#st_vault_rag_modal_notes_list');
    const notePathInput = modalEl.querySelector('#st_vault_rag_modal_note_path');
    const dirtyBadgeEl = modalEl.querySelector('#st_vault_rag_modal_dirty_badge');
    const noteContentEl = modalEl.querySelector('#st_vault_rag_modal_note_content');
    const newNoteBtn = modalEl.querySelector('#st_vault_rag_modal_new_note_btn');
    const saveNoteBtn = modalEl.querySelector('#st_vault_rag_modal_save_note_btn');
    const deleteNoteBtn = modalEl.querySelector('#st_vault_rag_modal_delete_note_btn');
    const modalStatusEl = modalEl.querySelector('#st_vault_rag_modal_status');

    let currentVaultId = getTargetWriteVaultId(context);
    let currentNotes = [];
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
        if (isSaving) {
            state = 'saving';
            label = 'Saving...';
        } else if (isEditorDirty()) {
            state = 'dirty';
            label = 'Unsaved changes';
        } else if (loadedRelPath) {
            state = 'saved';
            label = 'Saved';
        }
        dirtyBadgeEl.dataset.state = state;
        dirtyBadgeEl.textContent = label;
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
    }

    function setModalBusy(nextBusy) {
        isBusy = Boolean(nextBusy);
        syncModalActionStates();
    }

    function refreshModalContextBanner(ctx = getContext()) {
        if (tiersSummaryEl) {
            tiersSummaryEl.textContent = `Active chat tiers: ${formatTierChainText(ctx)}`;
        }
        if (targetBannerEl) {
            const writeLabel = currentVaultId && currentVaultId !== 'none'
                ? currentVaultId
                : `${getTargetWriteVaultId(ctx)} (new)`;
            targetBannerEl.textContent = `Importing into: ${writeLabel}`;
        }
        if (retrievalSummaryEl) {
            retrievalSummaryEl.textContent = formatRetrievalSummary(lastQueryMeta);
        }
        if (lastPreviewEl) {
            lastPreviewEl.value = lastQueryMeta.text || formatGatedPreviewValue(lastQueryMeta);
        }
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
        modalEnabledCheckbox.addEventListener('change', () => {
            const next = setMasterEnabled(Boolean(modalEnabledCheckbox.checked));
            setModalStatus(`RavenVault retrieval ${next ? 'enabled' : 'disabled'}.`, 'neutral');
        });
    }

    if (togglePreviewBtn && lastPreviewBox) {
        togglePreviewBtn.addEventListener('click', () => {
            const isCurrentlyHidden = Boolean(lastPreviewBox.hidden);
            setElementHidden(lastPreviewBox, !isCurrentlyHidden);
            togglePreviewBtn.setAttribute('aria-expanded', isCurrentlyHidden ? 'true' : 'false');
            refreshModalContextBanner();
        });
    }

    function renderVaultSelectOptions(vaults, selected) {
        if (!vaultSelect) return;
        vaultSelect.innerHTML = '';
        const baseList = Array.isArray(vaults) ? vaults.filter(Boolean) : [];
        if (baseList.length === 0 && (!selected || selected === 'none')) {
            const opt = document.createElement('option');
            opt.value = 'none';
            opt.textContent = '(No vaults)';
            opt.selected = true;
            vaultSelect.appendChild(opt);
            vaultSelect.value = 'none';
            syncModalActionStates();
            return;
        }
        const list = [...new Set([...baseList, selected].filter(v => v && v !== 'none'))];
        for (const v of list) {
            const opt = document.createElement('option');
            opt.value = v;
            opt.textContent = v;
            if (v === selected) opt.selected = true;
            vaultSelect.appendChild(opt);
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
            notePathInput.focus();
        }
        if (noteContentEl) {
            noteContentEl.value = NEW_NOTE_TEMPLATE;
        }
        baselinePath = '';
        baselineContent = NEW_NOTE_TEMPLATE;
        loadedRelPath = '';
        renderNotesList();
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
        notesListEl.innerHTML = '';
        const query = String(filterInput?.value ?? '').trim().toLowerCase();
        const filtered = query
            ? currentNotes.filter(n =>
                String(n.rel_path ?? '').toLowerCase().includes(query)
                || String(n.title ?? '').toLowerCase().includes(query)
                || String(n.entity_type ?? '').toLowerCase().includes(query),
            )
            : currentNotes;

        if (currentNotes.length === 0) {
            const emptyCard = document.createElement('div');
            emptyCard.id = 'st_vault_rag_modal_empty_state';
            emptyCard.className = 'st-vault-rag-empty-card';

            const heading = document.createElement('div');
            heading.className = 'st-vault-rag-empty-title';
            heading.textContent = 'This vault has no notes yet';

            const desc = document.createElement('p');
            desc.className = 'st-vault-rag-empty-desc';
            const displayVault = currentVaultId && currentVaultId !== 'none'
                ? currentVaultId
                : getTargetWriteVaultId();
            desc.textContent = `Create a Markdown note or import .md/.txt/.pdf/.docx files, an Obsidian folder, or a SillyTavern Lorebook into '${displayVault}'.`;

            const ctaStack = document.createElement('div');
            ctaStack.className = 'st-vault-rag-empty-actions';

            const emptyNewBtn = document.createElement('button');
            emptyNewBtn.id = 'st_vault_rag_modal_empty_new_note_btn';
            emptyNewBtn.type = 'button';
            emptyNewBtn.className = 'menu_button st-vault-rag-primary-btn';
            emptyNewBtn.textContent = 'Create First Note';
            emptyNewBtn.addEventListener('click', () => {
                if (isEditorDirty()) {
                    openUnsavedGuard({
                        returnFocusTo: emptyNewBtn,
                        onProceed: () => startNewNoteDraft(),
                    });
                    return;
                }
                startNewNoteDraft();
            });

            const emptyNotesBtn = document.createElement('button');
            emptyNotesBtn.id = 'st_vault_rag_modal_empty_import_md_btn';
            emptyNotesBtn.type = 'button';
            emptyNotesBtn.className = 'menu_button';
            emptyNotesBtn.textContent = 'Import Notes / .txt';
            emptyNotesBtn.addEventListener('click', () => {
                modalImportMdInput?.click?.();
            });

            const emptyFolderBtn = document.createElement('button');
            emptyFolderBtn.id = 'st_vault_rag_modal_empty_import_folder_btn';
            emptyFolderBtn.type = 'button';
            emptyFolderBtn.className = 'menu_button';
            emptyFolderBtn.textContent = 'Import Obsidian Folder';
            emptyFolderBtn.addEventListener('click', () => {
                modalImportFolderInput?.click?.();
            });

            const emptyLorebookBtn = document.createElement('button');
            emptyLorebookBtn.id = 'st_vault_rag_modal_empty_import_lorebook_btn';
            emptyLorebookBtn.type = 'button';
            emptyLorebookBtn.className = 'menu_button';
            emptyLorebookBtn.textContent = 'Import Lorebook .json';
            emptyLorebookBtn.addEventListener('click', () => {
                modalImportLorebookInput?.click?.();
            });

            ctaStack.appendChild(emptyNewBtn);
            ctaStack.appendChild(emptyNotesBtn);
            ctaStack.appendChild(emptyFolderBtn);
            ctaStack.appendChild(emptyLorebookBtn);

            emptyCard.appendChild(heading);
            emptyCard.appendChild(desc);
            emptyCard.appendChild(ctaStack);
            notesListEl.appendChild(emptyCard);
            return;
        }

        if (filtered.length === 0) {
            const mismatchBox = document.createElement('div');
            mismatchBox.className = 'st-vault-rag-filter-empty';

            const emptyMsg = document.createElement('div');
            emptyMsg.className = 'st-vault-rag-modal-status';
            emptyMsg.textContent = 'No notes match the filter.';

            const clearBtn = document.createElement('button');
            clearBtn.id = 'st_vault_rag_modal_clear_filter_btn';
            clearBtn.type = 'button';
            clearBtn.className = 'menu_button st-vault-rag-mini-btn';
            clearBtn.textContent = 'Clear filter';
            clearBtn.addEventListener('click', () => {
                if (filterInput) {
                    filterInput.value = '';
                    filterInput.focus();
                }
                renderNotesList();
            });

            mismatchBox.appendChild(emptyMsg);
            mismatchBox.appendChild(clearBtn);
            notesListEl.appendChild(mismatchBox);
            return;
        }

        for (const note of filtered) {
            const relPath = String(note.rel_path ?? '');
            const isActive = Boolean(loadedRelPath && relPath === loadedRelPath);
            const row = document.createElement('div');
            row.className = `st-vault-rag-note-row${note.disabled ? ' is-disabled' : ''}${isActive ? ' is-active' : ''}`;
            row.dataset.relPath = relPath;
            row.setAttribute('role', 'listitem');

            const toggle = document.createElement('input');
            toggle.type = 'checkbox';
            toggle.className = 'st-vault-rag-note-toggle';
            toggle.dataset.relPath = relPath;
            toggle.checked = !note.disabled;
            toggle.setAttribute('aria-label', `Enable ${relPath} in retrieval`);
            toggle.title = note.disabled ? 'Disabled in ST RAG (.meta.json)' : 'Enabled in ST RAG';
            toggle.addEventListener('change', async () => {
                const nextDisabled = !toggle.checked;
                try {
                    const resp = await fetch(`${PLUGIN_BASE}/notes/toggle`, {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: currentVaultId,
                            relPath,
                            disabled: nextDisabled,
                            ...getEmbedderPayload(getSettings()),
                        }),
                    });
                    if (!resp.ok) {
                        throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                    }
                    const data = await resp.json();
                    note.disabled = Boolean(data.disabled);
                    row.classList.toggle('is-disabled', note.disabled);
                    toggle.checked = !note.disabled;
                    setModalStatus(`${relPath}: ${note.disabled ? 'disabled' : 'enabled'} for RAG.`, 'neutral');
                } catch (err) {
                    toggle.checked = !nextDisabled;
                    setModalStatus(`Toggle failed: ${err.message}`, 'error');
                    notifyToast('error', `Toggle failed: ${err.message}`);
                }
            });

            const selectBtn = document.createElement('button');
            selectBtn.type = 'button';
            selectBtn.className = 'st-vault-rag-note-select';
            selectBtn.dataset.relPath = relPath;
            if (isActive) {
                selectBtn.setAttribute('aria-current', 'true');
            }

            const titleSpan = document.createElement('span');
            titleSpan.className = 'st-vault-rag-note-title';
            titleSpan.textContent = String(note.title || relPath);

            const pathSpan = document.createElement('span');
            pathSpan.className = 'st-vault-rag-note-path';
            pathSpan.textContent = relPath;

            selectBtn.appendChild(titleSpan);
            selectBtn.appendChild(pathSpan);
            selectBtn.addEventListener('click', async () => {
                if (isEditorDirty()) {
                    openUnsavedGuard({
                        returnFocusTo: selectBtn,
                        onProceed: () => loadNoteIntoEditor(relPath),
                    });
                    return;
                }
                await loadNoteIntoEditor(relPath);
            });

            row.appendChild(toggle);
            row.appendChild(selectBtn);

            if (note.ragEnabled === false) {
                const badge = document.createElement('span');
                badge.className = 'st-vault-rag-note-badge';
                badge.textContent = 'YAML off';
                row.appendChild(badge);
            }

            notesListEl.appendChild(row);
        }
    }

    async function loadModalNotes() {
        if (cachedVaultList.length === 0 || !currentVaultId || currentVaultId === 'none') {
            currentNotes = [];
            renderNotesList();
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
            renderNotesList();
            syncModalActionStates();
            setModalStatus(`Loaded ${currentNotes.length} note(s) from '${currentVaultId}'.`, 'neutral');
        } catch (err) {
            currentNotes = [];
            renderNotesList();
            syncModalActionStates();
            setModalStatus(`Failed to load notes: ${err.message}`, 'error');
        }
    }

    async function switchModalVault(nextVaultId) {
        closeConfirmBar();
        currentVaultId = String(nextVaultId || 'none');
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

    vaultSelect?.addEventListener('change', async () => {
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

    filterInput?.addEventListener('input', () => {
        renderNotesList();
    });

    notePathInput?.addEventListener('input', () => {
        if (pendingConfirmAction?.mode === 'delete-note' || pendingConfirmAction?.mode === 'delete-vault') {
            closeConfirmBar();
        }
        syncDirtyBadge();
        syncModalActionStates();
    });

    noteContentEl?.addEventListener('input', () => {
        syncDirtyBadge();
    });

    noteContentEl?.addEventListener('keydown', async (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && String(ev.key || '').toLowerCase() === 's') {
            ev.preventDefault();
            ev.stopPropagation();
            if (!isBusy) {
                await saveActiveModalNote();
            }
        }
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

    createBtn?.addEventListener('click', handleCreateVault);
    createNameInput?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            void handleCreateVault();
        }
    });

    deleteVaultBtn?.addEventListener('click', () => {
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

    newNoteBtn?.addEventListener('click', () => {
        if (isEditorDirty()) {
            openUnsavedGuard({
                returnFocusTo: newNoteBtn,
                onProceed: () => startNewNoteDraft(),
            });
            return;
        }
        startNewNoteDraft();
    });

    saveNoteBtn?.addEventListener('click', async () => {
        await saveActiveModalNote();
    });

    deleteNoteBtn?.addEventListener('click', () => {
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

    confirmNoBtn?.addEventListener('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    confirmYesBtn?.addEventListener('click', async () => {
        const action = pendingConfirmAction;
        closeConfirmBar();
        if (typeof action?.onConfirm === 'function') {
            await action.onConfirm();
        }
    });

    guardCancelBtn?.addEventListener('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    guardDiscardBtn?.addEventListener('click', async () => {
        const action = pendingConfirmAction;
        baselinePath = String(notePathInput?.value ?? '');
        baselineContent = String(noteContentEl?.value ?? '');
        syncDirtyBadge();
        closeConfirmBar();
        if (typeof action?.onProceed === 'function') {
            await action.onProceed();
        }
    });

    guardSaveBtn?.addEventListener('click', async () => {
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

    modalImportMdInput?.addEventListener('change', async (ev) => {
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

    modalImportFolderInput?.addEventListener('change', async (ev) => {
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

    modalImportLorebookInput?.addEventListener('change', async (ev) => {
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

    modalImportActiveWiBtn?.addEventListener('click', async () => {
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

    modalCompileDocInput?.addEventListener('change', async (ev) => {
        setModalBusy(true);
        try {
            await compileDocumentFiles(ev.target.files, {
                vaultId: modalImportHooks.vaultId,
                setStatus: modalImportHooks.setStatus,
                onSuccess: modalImportHooks.onSuccess,
            });
        } catch (err) {
            console.error('[RavenVault] Modal compile failed:', err);
            setModalStatus(`Compile failed: ${err.message}`, 'error');
            notifyToast('error', `Compile failed: ${err.message}`);
        } finally {
            ev.target.value = '';
            setModalBusy(false);
        }
    });

    syncDirtyBadge();
    syncModalActionStates();
    refreshModalContextBanner(context);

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

function syncMasterEnabledUi(enabled = Boolean(getSettings().enabled)) {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const isEnabled = Boolean(enabled);

    const drawerCheckbox = document.getElementById('st_vault_rag_enabled');
    if (drawerCheckbox) {
        drawerCheckbox.checked = isEnabled;
    }

    const modalCheckbox = document.getElementById('st_vault_rag_modal_enabled');
    if (modalCheckbox) {
        modalCheckbox.checked = isEnabled;
    }

    const wandBadge = document.getElementById('st_vault_rag_wand_badge');
    if (wandBadge) {
        if (!serverPluginAvailable) {
            wandBadge.textContent = 'SETUP';
            wandBadge.classList?.toggle?.('is-enabled', false);
            wandBadge.classList?.toggle?.('is-setup', true);
            wandBadge.setAttribute?.('aria-pressed', 'false');
            wandBadge.title = 'Server Plugin setup needed (click for quick walkthrough)';
            return;
        }
        wandBadge.textContent = isEnabled ? 'ON' : 'OFF';
        wandBadge.classList?.toggle?.('is-setup', false);
        wandBadge.classList?.toggle?.('is-enabled', isEnabled);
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
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const existing = document.getElementById('st_vault_rag_wand_container');
    if (typeof existing?.remove === 'function') {
        existing.remove();
    }
}

function mountWandMenuButton() {
    if (
        typeof document === 'undefined'
        || typeof document.getElementById !== 'function'
        || typeof document.createElement !== 'function'
    ) {
        return;
    }
    unmountWandMenuButton();

    const dataBankContainer = document.getElementById('data_bank_wand_container');
    const extensionsMenu = document.getElementById('extensionsMenu');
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
    syncMasterEnabledUi(false);
    const context = getContext();
    if (context?.chatMetadata && 'st_vault_rag_vault' in context.chatMetadata) {
        delete context.chatMetadata.st_vault_rag_vault;
        if (typeof context.saveMetadata === 'function') {
            await context.saveMetadata();
        }
    }
    saveSettingsDebounced();
}

export async function init() {
    if (initialized) return;
    initialized = true;

    const settings = getSettings();
    try {
        const html = await renderExtensionTemplateAsync(resolveExtensionTemplateDir(), 'settings');
        $('#extensions_settings2').append(html);
        mountWandMenuButton();

        $('#st_vault_rag_enabled').prop('checked', Boolean(settings.enabled)).on('input', function () {
            setMasterEnabled(Boolean($(this).prop('checked')));
        });

        $('#st_vault_rag_vault_id').on('change', function () {
            const val = String($(this).val() || 'none');
            settings.globalVaultId = val;
            settings.vaultId = val;
            saveSettingsDebounced();
            refreshTargetIndicators(getContext());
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
            refreshTargetIndicators(context);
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
            const statusEl = document.getElementById('st_vault_rag_status_line');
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

        $('#st_vault_rag_compiler_api_url').val(settings.compilerApiUrl).on('input', function () {
            const rawUrl = String($(this).val() ?? '').trim();
            settings.compilerApiUrl = rawUrl || DEFAULT_SETTINGS.compilerApiUrl;
            saveSettingsDebounced();
        });

        $('#st_vault_rag_sync_btn').on('click', async () => {
            const statusEl = document.getElementById('st_vault_rag_status_line');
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

        $('#st_vault_rag_compile_doc').on('change', async function (ev) {
            try {
                await compileDocumentFiles(ev.target.files);
            } catch (err) {
                console.error('[RavenVault] Compile failed:', err);
                defaultDrawerSetStatus(`Compile failed: ${err.message}`, 'error');
                notifyToast('error', `Compile failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        if (typeof eventSource?.on === 'function' && event_types?.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, () => {
                clearPromptAndUi({ clearUi: true });
                refreshScopeControls();
            });
        }

        const walkthroughRoot = document.getElementById('st_vault_rag_setup_walkthrough');
        bindWalkthroughCopyButtons(walkthroughRoot);

        $('#st_vault_rag_recheck_btn').on('click', async () => {
            await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
        });

        await refreshVaultDropdown();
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
            const statusEl = document.getElementById('st_vault_rag_status_line');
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

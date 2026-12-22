/**
 * SillyTavern `1.20.1` UI Extension: Passive Obsidian Vault Wiki-RAG (`v1.2`).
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
    compilerApiUrl: 'http://127.0.0.1:5011/v1',
});

let cachedVaultList = [];
let initialized = false;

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
    if ('embedderApiKey' in settings) {
        delete settings.embedderApiKey;
    }
    return settings;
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
        return { injectedPrompt: '', hits: [], neighborSummaries: [], tokenEstimate: 0, latencyMs: 0, gatedOut: true };
    }

    const context = getContext();
    const tiers = resolveActiveTiers(context, { scope });
    if (tiers.length === 0) {
        return { injectedPrompt: '', hits: [], neighborSummaries: [], tokenEstimate: 0, latencyMs: 0, gatedOut: true };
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

function updatePreviewUi(result, formattedPrompt = null) {
    const previewEl = document.getElementById('st_vault_rag_last_preview');
    const statusEl = document.getElementById('st_vault_rag_status_line');
    const textToShow = formattedPrompt !== null ? formattedPrompt : (result?.injectedPrompt ?? '');
    if (previewEl) {
        previewEl.value = textToShow || '(0 relevant hits — gated out cleanly)';
    }
    if (statusEl && result) {
        statusEl.textContent = `Last query: ${result.latencyMs ?? 0}ms | ~${result.tokenEstimate ?? 0} tok | ${result.hits?.length ?? 0} section(s), ${result.neighborSummaries?.length ?? 0} 1-hop link(s)`;
    }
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
        const previewEl = document.getElementById('st_vault_rag_last_preview');
        const statusEl = document.getElementById('st_vault_rag_status_line');
        if (previewEl) previewEl.value = '';
        if (statusEl) statusEl.textContent = 'Vault RAG ready';
    }
}

function updateKvWarning(position) {
    const warnEl = document.getElementById('st_vault_rag_kv_warning');
    if (!warnEl) return;
    const isNonInChat = Number(position) !== IN_CHAT_POSITION;
    if ('hidden' in warnEl || typeof warnEl.setAttribute === 'function') {
        warnEl.hidden = !isNonInChat;
    }
    if (warnEl.style) {
        warnEl.style.display = isNonInChat ? 'block' : 'none';
    }
}

function updateEmbedderUi(embedderMode) {
    const boxEl = document.getElementById('st_vault_rag_openai_embedder_box');
    if (!boxEl) return;
    const isOpenAi = embedderMode === 'openai';
    if ('hidden' in boxEl || typeof boxEl.setAttribute === 'function') {
        boxEl.hidden = !isOpenAi;
    }
    if (boxEl.style) {
        boxEl.style.display = isOpenAi ? 'flex' : 'none';
    }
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
        scopeEl.disabled = !isGroup && !avatar;
    }

    const chatVal = String(context?.chatMetadata?.st_vault_rag_vault ?? '').trim() || 'none';
    populateVaultSelect(chatEl, cachedVaultList, {
        noneLabel: '(None / Auto)',
        selectedValue: chatVal,
        extraValue: chatVal !== 'none' ? chatVal : '',
        extraSuffix: '(missing)',
    });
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

async function refreshVaultDropdown() {
    const settings = getSettings();
    const statusEl = document.getElementById('st_vault_rag_status_line');
    try {
        const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: getRequestHeaders() });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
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
        refreshScopeControls();
        if (statusEl) {
            statusEl.textContent = `Vault plugin ready (${data.vaults?.length ?? 0} vault(s))`;
        }
    } catch (err) {
        refreshScopeControls();
        if (statusEl) {
            statusEl.textContent = `Server plugin unavailable (${err.message}). Enable enableServerPlugins in config.yaml.`;
        }
    }
}

async function importLorebookPayload({ lorebook, sourceName, subDir = 'lorebook' }) {
    const settings = getSettings();
    const statusEl = $('#st_vault_rag_status_line');
    const targetVaultId = getTargetWriteVaultId();
    const label = sourceName || 'lorebook';
    statusEl.text(`Importing lorebook '${label}' into '${targetVaultId}'...`);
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
        throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
    }
    const data = await resp.json();
    if (!data.ok) {
        throw new Error(data.error || 'Lorebook import failed');
    }
    const msg = `Imported ${data.imported} lorebook note(s) into '${targetVaultId}' (${data.skippedDisabled ?? 0} disabled skipped, ${data.stats?.autoLinkCount ?? 0} auto-links).`;
    statusEl.text(msg);
    notifyToast('success', msg);
    await refreshVaultDropdown();
    return data;
}

async function openVaultManagerModal() {
    const context = getContext();
    const settings = getSettings();
    if (typeof context?.Popup !== 'function' && typeof context?.callGenericPopup !== 'function') {
        notifyToast('warning', 'Popup API is unavailable in this environment.');
        return;
    }

    const modalEl = document.createElement('div');
    modalEl.className = 'st-vault-rag-modal';
    modalEl.innerHTML = `
        <div class="st-vault-rag-modal-bar">
            <label class="checkbox_label st-vault-rag-modal-enable" for="st_vault_rag_modal_enabled" title="Enable or disable passive RavenVault retrieval">
                <input id="st_vault_rag_modal_enabled" type="checkbox" />
                <span>Active</span>
            </label>
            <label for="st_vault_rag_modal_vault">Vault:</label>
            <select id="st_vault_rag_modal_vault" class="text_pole flex1"></select>
            <input id="st_vault_rag_modal_create_name" type="text" class="text_pole flex1" placeholder="new-vault-id" />
            <button id="st_vault_rag_modal_create_btn" type="button" class="menu_button">Create Vault</button>
            <button id="st_vault_rag_modal_delete_vault_btn" type="button" class="menu_button">Delete Vault</button>
        </div>
        <div class="st-vault-rag-modal-grid">
            <div class="st-vault-rag-modal-pane">
                <input id="st_vault_rag_modal_filter" type="text" class="text_pole" placeholder="Filter notes by title or path..." />
                <div id="st_vault_rag_modal_notes_list" class="st-vault-rag-modal-notes-list"></div>
            </div>
            <div class="st-vault-rag-modal-pane">
                <div class="st-vault-rag-modal-bar">
                    <input id="st_vault_rag_modal_note_path" type="text" class="text_pole flex1" placeholder="folder/note-name.md" />
                    <button id="st_vault_rag_modal_new_note_btn" type="button" class="menu_button">New Note</button>
                    <button id="st_vault_rag_modal_save_note_btn" type="button" class="menu_button">Save Note</button>
                    <button id="st_vault_rag_modal_delete_note_btn" type="button" class="menu_button">Delete Note</button>
                </div>
                <textarea id="st_vault_rag_modal_note_content" class="text_pole st-vault-rag-modal-editor" placeholder="Select a note or enter a path and click Save Note..."></textarea>
                <small id="st_vault_rag_modal_status" class="st-vault-rag-modal-status"></small>
            </div>
        </div>
    `;

    const modalEnabledCheckbox = modalEl.querySelector('#st_vault_rag_modal_enabled');
    const vaultSelect = modalEl.querySelector('#st_vault_rag_modal_vault');
    const createNameInput = modalEl.querySelector('#st_vault_rag_modal_create_name');
    const createBtn = modalEl.querySelector('#st_vault_rag_modal_create_btn');
    const deleteVaultBtn = modalEl.querySelector('#st_vault_rag_modal_delete_vault_btn');
    const filterInput = modalEl.querySelector('#st_vault_rag_modal_filter');
    const notesListEl = modalEl.querySelector('#st_vault_rag_modal_notes_list');
    const notePathInput = modalEl.querySelector('#st_vault_rag_modal_note_path');
    const noteContentEl = modalEl.querySelector('#st_vault_rag_modal_note_content');
    const newNoteBtn = modalEl.querySelector('#st_vault_rag_modal_new_note_btn');
    const saveNoteBtn = modalEl.querySelector('#st_vault_rag_modal_save_note_btn');
    const deleteNoteBtn = modalEl.querySelector('#st_vault_rag_modal_delete_note_btn');
    const modalStatusEl = modalEl.querySelector('#st_vault_rag_modal_status');

    let currentVaultId = getTargetWriteVaultId(context);
    let currentNotes = [];

    if (modalEnabledCheckbox) {
        modalEnabledCheckbox.checked = Boolean(settings.enabled);
        modalEnabledCheckbox.addEventListener('change', () => {
            const next = setMasterEnabled(Boolean(modalEnabledCheckbox.checked));
            setModalStatus(`RavenVault retrieval ${next ? 'enabled' : 'disabled'}.`);
        });
    }

    function setModalStatus(msg) {
        if (modalStatusEl) modalStatusEl.textContent = msg;
    }

    function renderVaultSelectOptions(vaults, selected) {
        if (!vaultSelect) return;
        vaultSelect.innerHTML = '';
        const list = [...new Set([...(Array.isArray(vaults) ? vaults : []), selected].filter(Boolean))];
        for (const v of list) {
            const opt = document.createElement('option');
            opt.value = v;
            opt.textContent = v;
            if (v === selected) opt.selected = true;
            vaultSelect.appendChild(opt);
        }
        vaultSelect.value = selected;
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

        if (filtered.length === 0) {
            const emptyMsg = document.createElement('div');
            emptyMsg.className = 'st-vault-rag-modal-status';
            emptyMsg.textContent = currentNotes.length === 0 ? 'No notes in this vault yet.' : 'No notes match the filter.';
            notesListEl.appendChild(emptyMsg);
            return;
        }

        for (const note of filtered) {
            const relPath = String(note.rel_path ?? '');
            const row = document.createElement('div');
            row.className = `st-vault-rag-note-row${note.disabled ? ' is-disabled' : ''}`;
            row.dataset.relPath = relPath;

            const toggle = document.createElement('input');
            toggle.type = 'checkbox';
            toggle.className = 'st-vault-rag-note-toggle';
            toggle.dataset.relPath = relPath;
            toggle.checked = !note.disabled;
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
                    setModalStatus(`${relPath}: ${note.disabled ? 'disabled' : 'enabled'} for RAG.`);
                } catch (err) {
                    toggle.checked = !nextDisabled;
                    setModalStatus(`Toggle failed: ${err.message}`);
                    notifyToast('error', `Toggle failed: ${err.message}`);
                }
            });

            const selectBtn = document.createElement('button');
            selectBtn.type = 'button';
            selectBtn.className = 'st-vault-rag-note-select';
            selectBtn.dataset.relPath = relPath;

            const titleSpan = document.createElement('span');
            titleSpan.className = 'st-vault-rag-note-title';
            titleSpan.textContent = String(note.title || relPath);

            const pathSpan = document.createElement('span');
            pathSpan.className = 'st-vault-rag-note-path';
            pathSpan.textContent = relPath;

            selectBtn.appendChild(titleSpan);
            selectBtn.appendChild(pathSpan);
            selectBtn.addEventListener('click', async () => {
                try {
                    setModalStatus(`Loading ${relPath}...`);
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
                    if (notePathInput) notePathInput.value = data.relPath || relPath;
                    if (noteContentEl) noteContentEl.value = data.content ?? '';
                    setModalStatus(`Loaded ${data.relPath || relPath}.`);
                } catch (err) {
                    setModalStatus(`Read failed: ${err.message}`);
                    notifyToast('error', `Read failed: ${err.message}`);
                }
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
        try {
            setModalStatus(`Loading notes for '${currentVaultId}'...`);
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
            setModalStatus(`Loaded ${currentNotes.length} note(s) from '${currentVaultId}'.`);
        } catch (err) {
            currentNotes = [];
            renderNotesList();
            setModalStatus(`Failed to load notes: ${err.message}`);
        }
    }

    async function reloadModalAll(preferredVault = currentVaultId) {
        await refreshVaultDropdown();
        if (preferredVault && (cachedVaultList.includes(preferredVault) || cachedVaultList.length === 0)) {
            currentVaultId = preferredVault;
        } else if (cachedVaultList.length > 0) {
            currentVaultId = cachedVaultList[0];
        } else {
            currentVaultId = preferredVault || 'default';
        }
        renderVaultSelectOptions(cachedVaultList, currentVaultId);
        await loadModalNotes();
    }

    vaultSelect?.addEventListener('change', async () => {
        currentVaultId = String(vaultSelect.value || 'default');
        if (notePathInput) notePathInput.value = '';
        if (noteContentEl) noteContentEl.value = '';
        await loadModalNotes();
    });

    filterInput?.addEventListener('input', () => {
        renderNotesList();
    });

    createBtn?.addEventListener('click', async () => {
        const newVaultId = String(createNameInput?.value ?? '').trim();
        if (!newVaultId) {
            setModalStatus('Enter a vault name to create.');
            return;
        }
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
            notifyToast('success', `Created vault '${newVaultId}'.`);
            await reloadModalAll(newVaultId);
        } catch (err) {
            setModalStatus(`Create vault failed: ${err.message}`);
            notifyToast('error', `Create vault failed: ${err.message}`);
        }
    });

    deleteVaultBtn?.addEventListener('click', async () => {
        const target = String(vaultSelect?.value || currentVaultId || '').trim();
        if (!target) return;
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
            if (notePathInput) notePathInput.value = '';
            if (noteContentEl) noteContentEl.value = '';
            notifyToast('success', `Deleted vault '${target}'.`);
            await reloadModalAll('');
        } catch (err) {
            setModalStatus(`Delete vault failed: ${err.message}`);
            notifyToast('error', `Delete vault failed: ${err.message}`);
        }
    });

    newNoteBtn?.addEventListener('click', () => {
        if (notePathInput) {
            notePathInput.value = '';
            notePathInput.focus();
        }
        if (noteContentEl) {
            noteContentEl.value = '---\ntitle: ""\ntype: lore\nvisibility: public\n---\n\n';
        }
        setModalStatus('Enter a .md path (e.g. lore/new-note.md) and click Save Note.');
    });

    saveNoteBtn?.addEventListener('click', async () => {
        const relPath = String(notePathInput?.value ?? '').trim();
        const content = String(noteContentEl?.value ?? '');
        if (!relPath) {
            setModalStatus('Enter a note path (e.g. lore/entry.md) before saving.');
            return;
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: currentVaultId,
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
            notifyToast('success', `Saved '${savedRel}' in '${currentVaultId}'.`);
            await reloadModalAll(currentVaultId);
            setModalStatus(`Saved '${savedRel}'.`);
        } catch (err) {
            setModalStatus(`Save failed: ${err.message}`);
            notifyToast('error', `Save failed: ${err.message}`);
        }
    });

    deleteNoteBtn?.addEventListener('click', async () => {
        const relPath = String(notePathInput?.value ?? '').trim();
        if (!relPath) {
            setModalStatus('Select or enter a note path to delete.');
            return;
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/delete`, {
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
            if (notePathInput) notePathInput.value = '';
            if (noteContentEl) noteContentEl.value = '';
            notifyToast('success', `Deleted '${relPath}' from '${currentVaultId}'.`);
            await reloadModalAll(currentVaultId);
            setModalStatus(`Deleted '${relPath}'.`);
        } catch (err) {
            setModalStatus(`Delete failed: ${err.message}`);
            notifyToast('error', `Delete failed: ${err.message}`);
        }
    });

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
    };

    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    if (typeof context?.Popup === 'function') {
        const popup = new context.Popup(modalEl, textType, '', popupOptions);
        await popup.show();
    } else {
        await context.callGenericPopup(modalEl, textType, '', popupOptions);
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
        wandBadge.textContent = isEnabled ? 'ON' : 'OFF';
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
    badgeBtn.addEventListener?.('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        setMasterEnabled(!getSettings().enabled, { toast: true });
    });

    wandBtn.appendChild(iconEl);
    wandBtn.appendChild(labelEl);
    wandBtn.appendChild(badgeBtn);
    wandBtn.addEventListener?.('click', async () => {
        await openVaultManagerModal();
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
            if (statusEl) {
                statusEl.textContent = `Testing embedder (${payload.embedderMode})...`;
            }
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
                if (statusEl) {
                    statusEl.textContent = okMsg;
                }
                notifyToast('success', okMsg);
            } catch (err) {
                const failMsg = `Embedder test failed: ${err.message}`;
                if (statusEl) {
                    statusEl.textContent = failMsg;
                }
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

        $('#st_vault_rag_sync_btn').on('click', async () => {
            const statusEl = $('#st_vault_rag_status_line');
            const targetVaultId = getTargetWriteVaultId();
            try {
                const resp = await fetch(`${PLUGIN_BASE}/sync`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ vaultId: targetVaultId, ...getEmbedderPayload(getSettings()) }),
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
                }
                const data = await resp.json();
                if (data.ok) {
                    statusEl.text(
                        `Synced '${targetVaultId}': ${data.sync.pageCount} pages, ${data.sync.sectionCount} sections, ${data.sync.linkCount} links (${data.sync.syncMs}ms)`,
                    );
                    await refreshVaultDropdown();
                } else {
                    statusEl.text(`Sync failed: ${data.error || 'Unknown error'}`);
                }
            } catch (err) {
                console.error('[RavenVault] Sync failed:', err);
                statusEl.text(`Sync failed: ${err.message}`);
            }
        });

        $('#st_vault_rag_import_md').on('change', async function (ev) {
            const statusEl = $('#st_vault_rag_status_line');
            const targetVaultId = getTargetWriteVaultId();
            try {
                const files = Array.from(ev.target.files ?? []);
                if (!files.length) return;
                const notes = [];
                for (const f of files) {
                    const text = await f.text();
                    const normalizedName = String(f.name || 'note.md').replace(/\.markdown$/i, '.md');
                    const safeName = normalizedName.toLowerCase().endsWith('.md') ? normalizedName : `${normalizedName}.md`;
                    notes.push({ relPath: `wiki/${safeName}`, content: text });
                }
                const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({ vaultId: targetVaultId, ...getEmbedderPayload(getSettings()), notes }),
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
                }
                const data = await resp.json();
                if (data.ok) {
                    statusEl.text(`Imported ${notes.length} note(s) into '${targetVaultId}' (${data.sync.pageCount} total pages)`);
                    await refreshVaultDropdown();
                } else {
                    statusEl.text(`Import failed: ${data.error || 'Unknown error'}`);
                }
            } catch (err) {
                console.error('[RavenVault] Import failed:', err);
                statusEl.text(`Import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        $('#st_vault_rag_import_folder').on('change', async function (ev) {
            const statusEl = $('#st_vault_rag_status_line');
            const targetVaultId = getTargetWriteVaultId();
            try {
                const files = Array.from(ev.target.files ?? []);
                if (!files.length) return;
                const notes = [];
                let skipped = 0;
                for (const f of files) {
                    const rawRel = String(f.webkitRelativePath || f.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
                    const parts = rawRel.split('/').filter(Boolean);
                    const innerParts = parts.length > 1 ? parts.slice(1) : parts;
                    if (innerParts.length === 0 || innerParts.some(seg => seg === '.' || seg === '..' || seg.startsWith('.'))) {
                        skipped += 1;
                        continue;
                    }
                    const joined = innerParts.join('/');
                    const lower = joined.toLowerCase();
                    if (!lower.endsWith('.md') && !lower.endsWith('.markdown')) {
                        skipped += 1;
                        continue;
                    }
                    const relPath = joined.replace(/\.markdown$/i, '.md');
                    const content = await f.text();
                    notes.push({ relPath, content });
                }
                if (notes.length === 0) {
                    const msg = `No valid .md/.markdown files found in folder (skipped ${skipped}).`;
                    statusEl.text(msg);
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
                    statusEl.text(`Uploading folder batch ${batchNum}/${totalBatches} (${batch.length} notes)...`);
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
                        throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
                    }
                    const data = await resp.json();
                    if (!data.ok) {
                        throw new Error(data.error || 'Folder upload failed');
                    }
                    lastSync = data.sync;
                }
                const msg = `Imported ${notes.length} folder note(s) into '${targetVaultId}' (${lastSync?.pageCount ?? notes.length} total pages, ${skipped} skipped).`;
                statusEl.text(msg);
                notifyToast('success', msg);
                await refreshVaultDropdown();
            } catch (err) {
                console.error('[RavenVault] Folder import failed:', err);
                statusEl.text(`Folder import failed: ${err.message}`);
                notifyToast('error', `Folder import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        $('#st_vault_rag_import_lorebook').on('change', async function (ev) {
            const statusEl = $('#st_vault_rag_status_line');
            try {
                const file = ev.target.files?.[0];
                if (!file) return;
                const rawJson = await file.text();
                const parsed = JSON.parse(rawJson);
                const sourceName = String(file.name || 'lorebook').replace(/\.json$/i, '') || 'lorebook';
                await importLorebookPayload({ lorebook: parsed, sourceName, subDir: 'lorebook' });
            } catch (err) {
                console.error('[RavenVault] Lorebook import failed:', err);
                statusEl.text(`Lorebook import failed: ${err.message}`);
                notifyToast('error', `Lorebook import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
            }
        });

        $('#st_vault_rag_import_active_wi').on('click', async () => {
            const statusEl = $('#st_vault_rag_status_line');
            try {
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
                    statusEl.text(msg);
                    notifyToast('warning', msg);
                    return;
                }

                await importLorebookPayload({ lorebook: lorebookPayload, sourceName, subDir: 'lorebook' });
            } catch (err) {
                console.error('[RavenVault] Bound World Info import failed:', err);
                statusEl.text(`Bound WI import failed: ${err.message}`);
                notifyToast('error', `Bound WI import failed: ${err.message}`);
            }
        });

        $('#st_vault_rag_compile_doc').on('change', async function (ev) {
            const statusEl = $('#st_vault_rag_status_line');
            const targetVaultId = getTargetWriteVaultId();
            try {
                const file = ev.target.files?.[0];
                if (!file) return;
                const compilingMsg = `Compiling '${file.name}' into Obsidian Wiki pages...`;
                statusEl.text(compilingMsg);
                notifyToast('info', compilingMsg);
                const rawText = await getFileText(file);
                const resp = await fetch(`${PLUGIN_BASE}/compile`, {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body: JSON.stringify({
                        vaultId: targetVaultId,
                        ...getEmbedderPayload(getSettings()),
                        sourceName: file.name,
                        rawText,
                        apiBaseUrl: settings.compilerApiUrl,
                    }),
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw new Error(`HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
                }
                const data = await resp.json();
                if (data.ok) {
                    const doneMsg = `Compiled ${data.compiled.entityCount} wiki pages into '${targetVaultId}' (${data.sync.sectionCount} sections)!`;
                    statusEl.text(doneMsg);
                    notifyToast('success', doneMsg);
                    await refreshVaultDropdown();
                } else {
                    const errMsg = `Compile failed: ${data.error || 'Unknown error'}`;
                    statusEl.text(errMsg);
                    notifyToast('error', errMsg);
                }
            } catch (err) {
                console.error('[RavenVault] Compile failed:', err);
                statusEl.text(`Compile failed: ${err.message}`);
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
                        statusEl.textContent = `Synced '${results[0].vaultId}': ${s.pageCount} pages, ${s.sectionCount} sections, ${s.linkCount} links (${s.syncMs}ms)`;
                    } else {
                        statusEl.textContent = `Synced ${results.length} vault(s): ${results.map(r => r.vaultId).join(', ')}`;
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
                    statusEl.textContent = `Sync failed: ${err.message}`;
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

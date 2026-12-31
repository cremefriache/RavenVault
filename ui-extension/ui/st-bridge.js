/**
 * RavenVault UI: Root-initialized SillyTavern host bridge (Layer 0).
 *
 * Sole bridge populated once by `ui-extension/index.js` via `registerStBridge(...)`.
 * Zero `ui/*.js` submodule may import SillyTavern core paths directly or read
 * bridged values during top-level ESM evaluation (use lazy getters at call time).
 */

export const stBridge = {
    stScriptNamespace: null,
    extension_prompt_roles: null,
    extension_prompt_types: null,
    getRequestHeaders: null,
    saveSettingsDebounced: null,
    setExtensionPrompt: null,
    extension_settings: null,
    getContext: null,
    renderExtensionTemplateAsync: null,
    eventSource: null,
    event_types: null,
    removeReasoningFromString: null,
    getFileText: null,
    SlashCommand: null,
    SlashCommandParser: null,
    extensionVersion: '2.0.0',
    rootMetaUrl: '',
};

let cachedPositions = null;
let cachedDefaultSettings = null;

export function registerStBridge(host = {}) {
    Object.assign(stBridge, host);
    cachedPositions = null;
    cachedDefaultSettings = null;
}

export function getPromptPositions() {
    if (!cachedPositions) {
        const IN_CHAT_POSITION = stBridge.extension_prompt_types?.IN_CHAT ?? 1;
        const BEFORE_PROMPT_POSITION = stBridge.extension_prompt_types?.BEFORE_PROMPT ?? 2;
        const IN_PROMPT_POSITION = stBridge.extension_prompt_types?.IN_PROMPT ?? 0;
        const ALLOWED_POSITIONS = new Set([IN_PROMPT_POSITION, IN_CHAT_POSITION, BEFORE_PROMPT_POSITION]);
        cachedPositions = {
            IN_CHAT_POSITION,
            BEFORE_PROMPT_POSITION,
            IN_PROMPT_POSITION,
            ALLOWED_POSITIONS,
        };
    }
    return cachedPositions;
}

export function getDefaultSettings() {
    if (!cachedDefaultSettings) {
        const pos = getPromptPositions();
        cachedDefaultSettings = Object.freeze({
    enabled: false,
    vaultId: 'default',
    globalVaultId: 'default',
    characterVaults: {},
    groupVaults: {},
    disabledCharacters: {},
    externalPath: '',
    embedderMode: 'kestrel',
    embedderModel: '',
    embedderApiUrl: 'http://127.0.0.1:11434/v1',
    embedderSecretKey: '',
    characterMode: 'character',
    tokenBudget: 800,
    queryMessages: 2,
    maxPrimarySections: 5,
    expandHops: true,
    position: pos.IN_CHAT_POSITION,
    depth: 2,
    role: stBridge.extension_prompt_roles?.USER ?? 1,
    scanWorldInfo: false,
    splitPinnedPrompt: false,
    enableAgentTools: false,
    enableEpisodicMemory: false,
    enableWorldDirector: false,
    enableCompactLore: false,
    episodicWindowSize: 6,
    episodicExtractInterval: 1,
    episodicBudgetPct: 35,
    episodicWireFormat: 'json',
    episodicConsolidationMode: 'deterministic',
    episodicAutoConsolidateTurns: 0,
    promptTemplate: '{{text}}',
    compilerSource: 'st_active',
    compilerApiUrl: 'http://127.0.0.1:5001/v1',
    modalSortOrder: 'smart',
    modalEditorMode: 'read',
    onboardingStep: '',
    onboardingModelChoice: '',
    onboardingMemoryChoice: '',
    onboardingCompleted: false,
});
    }
    return cachedDefaultSettings;
}

export function getStContext() {
    return typeof globalThis.SillyTavern?.getContext === 'function'
        ? globalThis.SillyTavern.getContext()
        : stBridge.getContext();
}

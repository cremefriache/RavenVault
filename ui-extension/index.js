/**
 * SillyTavern `1.20.1` UI Extension: Hybrid RAG with Markdown Vaults & Opt-In Episodic Memory (`v2.0.0`).
 *
 * Served from `/scripts/extensions/third-party/ravenvault/index.js` and paired with
 * the `ravenvault` Server Plugin (`/api/plugins/ravenvault/*`).
 *
 * Thin Layer-7 SillyTavern entrypoint & conductor:
 *   - Sole module importing SillyTavern core host paths and initializing `stBridge`.
 *   - Keeps `EXTENSION_VERSION`, module-local `initialized`, `resolveExtensionTemplateDir`,
 *     lifecycle exports (`init`, `onDisable`, `onClean`), and `globalThis.ravenvaultInterceptor`.
 *   - Re-exports all public UI helpers for backward compatibility and unit-test contracts.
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
import { extractAgentSceneKnowerContext } from './ui/agent-tools.js';
import { buildScrubbedDiagnosticsReport } from './ui/api-client.js';
import { runInit, runOnClean, runOnDisable } from './ui/drawer-controller.js';
import { refreshDrawerPinnedSummary, refreshVaultDropdown, syncPinnedContextNoticeEl } from './ui/drawer-sync.js';
import {
    deleteEpisodicSwipe,
    enqueuePostTurnEpisodicExtraction,
    refreshEpisodicStatusReadout,
    runEpisodicBackfill,
    runMemorySleepConsolidation,
    syncEpisodicBranchState,
} from './ui/episodic-controller.js';
import { resolveChangelogUrl } from './ui/modal-controller.js';
import { fetchVaultRagQuery, ravenvaultInterceptor } from './ui/rag-interceptor.js';
import {
    computeEpisodicBackfillPlan,
    evaluatePinnedContextNotice,
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getEffectiveEmbedderMode,
    getEffectiveExternalPath,
    getEmbedderPayload,
    getLiveMaxContext,
    getTargetWriteVaultId,
    isSubstantiveEpisodicAssistantTurn,
    resolveActiveTiers,
    rewriteVaultBindingsOnRename,
} from './ui/settings-tiers.js';
import { registerSlashCommands } from './ui/slash-commands.js';
import { registerStBridge } from './ui/st-bridge.js';
import {
    cancelActiveCompilation,
    cancelActiveConsolidation,
    cancelActiveEpisodicBackfill,
    isEpisodicBackfillInFlight,
    isEpisodicExtractionInFlight,
    uiState,
} from './ui/state.js';
import { applySafeStructuredGenerationOverrides, applySafeTextCompletionOverrides, stripRpSamplersFromAdditionalBody } from './ui/structured-gen.js';
import {
    assessPluginCompatibility,
    classifyNoteCategory,
    compareSemver,
    computeChatMessageHashes,
    decodeBase64ToUint8Array,
    escapeStMacros,
    EXTENSION_NAME,
    EXTENSION_PROMPT_KEY,
    PINNED_EXTENSION_PROMPT_DEPTH,
    PINNED_EXTENSION_PROMPT_KEY,
    filterAndSortVaultNotes,
    formatEpisodicBackfillConfirmMessage,
    formatEpisodicPreflightHint,
    formatInjectedPromptWithTemplate,
    LEGACY_V20_SCENE_GROUNDING_PROMPT_TEMPLATE,
    SCENE_GROUNDING_PROMPT_TEMPLATE,
    suggestVaultCopyName,
} from './ui/text-utils.js';

export const EXTENSION_VERSION = '2.0.0';

registerStBridge({
    stScriptNamespace,
    extension_prompt_roles,
    extension_prompt_types,
    getRequestHeaders,
    saveSettingsDebounced,
    setExtensionPrompt,
    extension_settings,
    getContext,
    renderExtensionTemplateAsync,
    eventSource,
    event_types,
    removeReasoningFromString,
    getFileText,
    SlashCommand,
    SlashCommandParser,
    extensionVersion: EXTENSION_VERSION,
    rootMetaUrl: import.meta.url,
});

export {
    applySafeStructuredGenerationOverrides,
    applySafeTextCompletionOverrides,
    assessPluginCompatibility,
    buildScrubbedDiagnosticsReport,
    cancelActiveCompilation,
    cancelActiveConsolidation,
    cancelActiveEpisodicBackfill,
    classifyNoteCategory,
    compareSemver,
    computeChatMessageHashes,
    computeEpisodicBackfillPlan,
    decodeBase64ToUint8Array,
    deleteEpisodicSwipe,
    enqueuePostTurnEpisodicExtraction,
    escapeStMacros,
    evaluatePinnedContextNotice,
    EXTENSION_NAME,
    EXTENSION_PROMPT_KEY,
    PINNED_EXTENSION_PROMPT_DEPTH,
    PINNED_EXTENSION_PROMPT_KEY,
    extractAgentSceneKnowerContext,
    extractChatLineageAndPresence,
    fetchVaultRagQuery,
    filterAndSortVaultNotes,
    formatEpisodicBackfillConfirmMessage,
    formatEpisodicPreflightHint,
    formatInjectedPromptWithTemplate,
    formatPluginHttpError,
    getEffectiveEmbedderMode,
    getEffectiveExternalPath,
    getEmbedderPayload,
    getLiveMaxContext,
    getTargetWriteVaultId,
    isEpisodicBackfillInFlight,
    isEpisodicExtractionInFlight,
    isSubstantiveEpisodicAssistantTurn,
    LEGACY_V20_SCENE_GROUNDING_PROMPT_TEMPLATE,
    ravenvaultInterceptor,
    refreshDrawerPinnedSummary,
    refreshEpisodicStatusReadout,
    refreshVaultDropdown,
    resolveActiveTiers,
    resolveChangelogUrl,
    rewriteVaultBindingsOnRename,
    runEpisodicBackfill,
    runMemorySleepConsolidation,
    SCENE_GROUNDING_PROMPT_TEMPLATE,
    stripRpSamplersFromAdditionalBody,
    suggestVaultCopyName,
    syncEpisodicBranchState,
    syncPinnedContextNoticeEl,
};

let initialized = false;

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

export async function onDisable() {
    uiState.extensionDisabled = true;
    initialized = false;
    await runOnDisable();
}

export async function onClean() {
    await runOnClean();
}

export async function init() {
    if (initialized) return;
    initialized = true;
    await runInit({
        templateDir: resolveExtensionTemplateDir(),
        registerSlashCommands,
    });
}

globalThis.ravenvaultInterceptor = ravenvaultInterceptor;

/**
 * RavenVault UI: Passive-by-default RAG query fetcher and SillyTavern generate_interceptor (Layer 4).
 */
import { getPromptPositions, stBridge } from './st-bridge.js';
import {
    escapeStMacros,
    EXTENSION_PROMPT_KEY,
    formatInjectedPromptWithTemplate,
    PINNED_EXTENSION_PROMPT_DEPTH,
    PINNED_EXTENSION_PROMPT_KEY,
    PLUGIN_BASE,
} from './text-utils.js';
import { uiState } from './state.js';
import {
    canUseEpisodicMemory,
    clearExtensionPrompts,
    extractChatLineageAndPresence,
    extractQueryWindow,
    getEffectiveEmbedderMode,
    getEffectiveExternalPath,
    getEmbedderPayload,
    getOptionalCustomMaxPrimarySections,
    getSettings,
    hasActiveChatLineage,
    isRavenVaultActiveForContext,
    isRavenVaultDisabledForContext,
    resolveActiveTiers,
} from './settings-tiers.js';
import { startColdModelStatusWatcher, syncDrawerPreviewSummary, syncModalPreviewReadout, updatePreviewUi } from './drawer-sync.js';
import { getById } from './state.js';

export async function fetchVaultRagQuery(chatArray, { type, scope = 'all' } = {}) {
    const settings = getSettings();
    const context = stBridge.getContext();
    if (isRavenVaultDisabledForContext(context, settings)) {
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
                embedderFallbackReason: 'character_disabled',
                directorHook: null,
            },
        };
    }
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

    const shouldWatchModel = Boolean(
        settings.enabled
        && tiers.length > 0
        && getEffectiveEmbedderMode(settings) === 'kestrel'
        && !uiState.extensionDisabled,
    );
    const modelWatcher = shouldWatchModel ? startColdModelStatusWatcher({ delayMs: 350 }) : null;
    try {
        const resp = await fetch(`${PLUGIN_BASE}/query`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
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
                ...(getOptionalCustomMaxPrimarySections(settings) !== undefined
                    ? { maxPrimarySections: getOptionalCustomMaxPrimarySections(settings) }
                    : {}),
                expandHops: settings.expandHops ? 1 : 0,
                enableWorldDirector: Boolean(settings.enableWorldDirector),
                enableCompactLore: Boolean(settings.enableCompactLore),
                ...(episodicPayload ? { episodic: episodicPayload } : {}),
            }),
        });

        if (!resp.ok) {
            throw new Error(`RavenVault query HTTP ${resp.status}: ${await resp.text()}`);
        }
        return await resp.json();
    } finally {
        modelWatcher?.cancel();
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
    if (uiState.extensionDisabled || normalizedType === 'quiet' || normalizedType === 'impersonate') return;
    if (normalizedType && uiState.activeGenerationMeta.inFlight && !uiState.activeGenerationMeta.ended) {
        uiState.activeGenerationMeta.type = normalizedType;
    }
    if (!isRavenVaultActiveForContext(stBridge.getContext(), settings)) {
        // Clear stale preview directly without wiping #ravenvault_status_line (may be owned by a model download or sync).
        uiState.lastQueryMeta = {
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
        syncDrawerPreviewSummary();
        syncModalPreviewReadout();
        return;
    }

    try {
        const result = await fetchVaultRagQuery(chat, { type });
        const stCtx = stBridge.getContext();
        const rawPinned = typeof result?.pinnedPrompt === 'string' ? result.pinnedPrompt : '';
        const useDualSlot = settings.splitPinnedPrompt === true && rawPinned.trim().length > 0;
        if (useDualSlot) {
            const pos = getPromptPositions();
            const systemRole = stBridge.extension_prompt_roles?.SYSTEM ?? 0;
            const escapedPinned = escapeStMacros(rawPinned);
            const rawDynamic = typeof result?.dynamicPrompt === 'string' ? result.dynamicPrompt : '';
            // Single-wrap promptTemplate onto dynamic lore only; keeping the pinned prefix raw
            // prevents duplicate wrappers and keeps ravenvault_pinned byte-identical for KV caching
            // even on pinned-only turns where dynamicPrompt is empty.
            const formattedDynamic = formatInjectedPromptWithTemplate(
                rawDynamic,
                settings.promptTemplate,
                stCtx?.substituteParams,
            );
            updatePreviewUi(result, [escapedPinned, formattedDynamic].filter(Boolean).join('\n\n'));
            stBridge.setExtensionPrompt(
                PINNED_EXTENSION_PROMPT_KEY,
                escapedPinned,
                pos.IN_PROMPT_POSITION,
                PINNED_EXTENSION_PROMPT_DEPTH,
                false,
                systemRole,
            );
            if (formattedDynamic) {
                stBridge.setExtensionPrompt(
                    EXTENSION_PROMPT_KEY,
                    formattedDynamic,
                    settings.position,
                    settings.depth,
                    Boolean(settings.scanWorldInfo),
                    settings.role,
                );
            }
        } else {
            const formatted = formatInjectedPromptWithTemplate(
                result?.injectedPrompt,
                settings.promptTemplate,
                stCtx?.substituteParams,
            );
            updatePreviewUi(result, formatted);
            if (formatted) {
                stBridge.setExtensionPrompt(
                    EXTENSION_PROMPT_KEY,
                    formatted,
                    settings.position,
                    settings.depth,
                    Boolean(settings.scanWorldInfo),
                    settings.role,
                );
            }
        }
    } catch (err) {
        console.error('[RavenVault] Interceptor query failed:', err);
    }
}

// Expose immediately on globalThis for ST's `runGenerationInterceptors`.

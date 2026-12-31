/**
 * RavenVault UI: Plugin API client helpers and scrubbed diagnostics builder (Layer 2).
 */
import {
    getDefaultSettings,
    getPromptPositions,
    getStContext,
    stBridge,
} from './st-bridge.js';
import {
    ALLOWED_COMPILER_SOURCES,
    ALLOWED_CONSOLIDATION_MODES,
    clampInt,
    isLocalDefaultEndpointUrl,
    normalizeEpisodicWireFormat,
    normalizeUiEmbedderMode,
    parseCoarseBrowserFromUa,
    parseOptionalFiniteNumber,
    PLUGIN_BASE,
    readSafeHostSettingValue,
    sanitizeDiagnosticEmbedderModel,
    sanitizeDiagnosticShortToken,
    scrubDiagnosticReason,
} from './text-utils.js';
import { uiState } from './state.js';
import {
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getChatLineageKey,
    getSettings,
    hasActiveChatLineage,
} from './settings-tiers.js';

export async function fetchFreshEpisodicInspectStats(context = getStContext(), { signal = undefined } = {}) {
    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        return { lineage: null, chatKey: '', stats: null };
    }
    const chatKey = getChatLineageKey(lineage);
    const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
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
            pluginConnected: uiState.serverPluginAvailable,
        }));
    }
    const data = await resp.json();
    return {
        lineage,
        chatKey,
        stats: data?.stats ?? null,
    };
}

export function buildScrubbedDiagnosticsReport({
    settings = getSettings(),
    context = getStContext(),
    lastQuery = uiState.lastQueryMeta,
    pluginAvailable = uiState.serverPluginAvailable,
    pluginVersion = uiState.serverPluginVersion,
    pluginCapabilities = uiState.serverPluginCapabilities,
    userAgent = globalThis.navigator?.userAgent,
    sillyTavernGlobal = globalThis.SillyTavern,
} = {}) {
    const s = settings && typeof settings === 'object' ? settings : {};
    const ctx = context && typeof context === 'object' ? context : null;
    const lq = lastQuery && typeof lastQuery === 'object' ? lastQuery : null;
    const caps = pluginCapabilities && typeof pluginCapabilities === 'object' ? pluginCapabilities : null;

    const embedderMode = normalizeUiEmbedderMode(s.embedderMode, getDefaultSettings().embedderMode);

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
        : getDefaultSettings().compilerSource;

    let compilerEndpointKind = 'st_active';
    if (compilerSource === 'custom') {
        compilerEndpointKind = isLocalDefaultEndpointUrl(s.compilerApiUrl, 5001)
            ? 'local-default'
            : 'custom';
    }

    const rawPosition = Number(s.position);
    const position = getPromptPositions().ALLOWED_POSITIONS.has(rawPosition) ? rawPosition : getDefaultSettings().position;

    const rawRole = Number(s.role);
    const role = (rawRole === 0 || rawRole === 1 || rawRole === 2) ? rawRole : getDefaultSettings().role;

    const rawConsolidationMode = String(s.episodicConsolidationMode ?? '').trim().toLowerCase();
    const episodicConsolidationMode = ALLOWED_CONSOLIDATION_MODES.has(rawConsolidationMode)
        ? rawConsolidationMode
        : getDefaultSettings().episodicConsolidationMode;

    const rawPromptTemplate = typeof s.promptTemplate === 'string'
        ? s.promptTemplate
        : getDefaultSettings().promptTemplate;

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
        extensionVersion: stBridge.extensionVersion,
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
            tokenBudget: clampInt(s.tokenBudget, 80, 2500, getDefaultSettings().tokenBudget),
            queryMessages: clampInt(s.queryMessages, 1, 10, getDefaultSettings().queryMessages),
            maxPrimarySections: clampInt(s.maxPrimarySections, 1, 20, getDefaultSettings().maxPrimarySections),
            expandHops: s.expandHops === undefined ? getDefaultSettings().expandHops : Boolean(s.expandHops),
            position,
            depth: clampInt(s.depth, 0, 20, getDefaultSettings().depth),
            role,
            scanWorldInfo: Boolean(s.scanWorldInfo),
            splitPinnedPrompt: Boolean(s.splitPinnedPrompt),
            enableAgentTools: Boolean(s.enableAgentTools),
            enableEpisodicMemory: Boolean(s.enableEpisodicMemory),
            enableWorldDirector: Boolean(s.enableWorldDirector),
            enableCompactLore: Boolean(s.enableCompactLore),
            episodicWindowSize: clampInt(s.episodicWindowSize, 2, 12, getDefaultSettings().episodicWindowSize),
            episodicExtractInterval: clampInt(s.episodicExtractInterval, 1, 8, getDefaultSettings().episodicExtractInterval),
            episodicBudgetPct: clampInt(s.episodicBudgetPct, 15, 50, getDefaultSettings().episodicBudgetPct),
            episodicWireFormat: normalizeEpisodicWireFormat(s.episodicWireFormat, getDefaultSettings().episodicWireFormat),
            episodicConsolidationMode,
            episodicAutoConsolidateTurns: clampInt(
                s.episodicAutoConsolidateTurns,
                0,
                200,
                getDefaultSettings().episodicAutoConsolidateTurns,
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

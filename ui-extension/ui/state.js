/**
 * RavenVault UI: Centralized mutable runtime state store, cross-surface hook registry, and abort/DOM primitives (Layer 1).
 *
 * Note: `initialized` stays module-local inside `ui-extension/index.js` so query-busted
 * re-imports (`?reconcile=1`) preserve independent init lifecycles.
 */
import { stBridge } from './st-bridge.js';
import {
    decodeBase64ToUint8Array,
    raceWithAbortSignal,
} from './text-utils.js';

export const uiState = {
    cachedVaultList: [],
    cachedVaultCounts: {},
    cachedTotalNotes: null,
    hasFetchedVaultList: false,
    hasSyncedInitialOverrides: false,
    prevActiveOverridesCount: 0,
    serverPluginAvailable: true,
    statusRefreshSeq: 0,
    hasCompletedStatusCheck: false,
    serverPluginVersion: null,
    serverPluginOutdated: false,
    serverPluginOutdatedMessage: '',
    serverPluginCapabilities: {
        agentTools: false,
        episodicLedger: false,
        runtime: 'node',
        localKestrel: true,
        localTransformers: true,
        externalVaultPaths: true,
        fsWatch: true,
    },
    detectedNimoClient: false,
    nimoWalkthroughVariant: 'self_hosted',
    hydratedWalkthroughVariant: 'self_hosted',
    lastGuidedInstallResult: null,
    guidedInstallInFlight: false,
    savedTransformersOptionNode: null,
    serverPluginLastError: '',
    compilerTestedUrl: '',
    compilerTestedModelCount: null,
    observedOnlineStatus: null,
    lastSeenCtxOnlineStatus: undefined,
    isCompilerRunning: false,
    isCompilerTesting: false,
    activeCompilerAbortController: null,
    isCompactingLore: false,
    activeCompactAbortController: null,
    agentToolsRegistered: false,
    extensionDisabled: false,
    slashCommandsRegistered: false,
    registeredEventListeners: [],
    activeGenerationSeq: 0,
    activeGenerationMeta: {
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
    },
    episodicSyncQueue: Promise.resolve(),
    episodicSyncEpoch: 0,
    activeEpisodicSyncController: null,
    activeConsolidateAbortController: null,
    isConsolidationRunning: false,
    activeConsolidationBusyMessage: '',
    activeBackfillAbortController: null,
    isEpisodicBackfillRunning: false,
    activeBackfillBusyMessage: '',
    activeBackfillChatKey: '',
    activeBackfillDriftReason: '',
    cachedEpisodicInspectStats: null,
    cachedEpisodicBackfillPlan: null,
    drawerBackfillConfirmRefs: null,
    drawerBackfillConfirmSeq: 0,
    backfillPromptSeq: 0,
    pendingDrawerBackfillConfirm: null,
    activeModalEpisodicRefresh: null,
    activeModalEpisodicBusySync: null,
    activeModalEpisodicSectionSync: null,
    activeModalEpisodicPreflightSync: null,
    activeModalConsolidationSync: null,
    episodicStatusRequestSeq: 0,
    lastQueryMeta: {
        text: '',
        latencyMs: 0,
        tokenEstimate: 0,
        hitCount: 0,
        episodicHitCount: 0,
        linkCount: 0,
        hasRun: false,
        telemetry: null,
    },
    activeModalRefreshBanner: null,
    activeModalCompilerRefs: null,
    cachedDrawerPinnedSummary: { pinnedNoteCount: 0, pinnedTokenEstimate: 0 },
    pinnedSummaryRequestSeq: 0,
    modalFocusSessionSeq: 0,
    lastModalOpenerEl: null,
    cachedChangelogMarkdown: null,
    changelogCacheEpoch: 0,
    isChangelogModalOpen: false,
    activeModelStatus: null,
    modelStatusPollTimer: null,
    modelStatusPollSeq: 0,
    modelStatusPollFailures: 0,
    modelStatusPollInFlightToken: null,
    modelStatusOwnsDrawerStrip: false,
    modelDownloadToastShownFor: '',
    isModalIndexingPolling: false,
    isOnboardingModelSetupRunning: false,
    onboardingModelSetupSeq: 0,
    onboardingModelSetupError: '',
    activeOnboardingModelAbortController: null,
    activeOnboardingModelWatcher: null,
    onboardingModelSkippedWhileDownloading: false,
    lastEditorCharacterAvatar: null,
    lastGroupToggleSig: '',
    charSheetObserver: null,
    activeTooltipCleanup: null,
    pendingManageTriggerEl: null,
    pendingDeferredExtractTimers: new Set(),
    pendingGenerationEndExpiryTimers: new Set(),
    episodicExtractControllers: new Map(),
    episodicTurnCountsByChat: new Map(),
    episodicPendingBatchByChat: new Map(),
    pendingPostDeleteBatchChats: new Set(),
    copyResetTimers: new WeakMap(),
};

export const uiHooks = {
    syncAgentFunctionTools: null,
    closeDrawerBackfillConfirm: null,
    setMasterEnabled: null,
    hideTooltip: null,
    closeChangelogModal: null,
};

export function bindEventListener(eventName, handler) {
    if (typeof stBridge.eventSource?.on !== 'function' || !eventName || typeof handler !== 'function') {
        return;
    }
    stBridge.eventSource.on(eventName, handler);
    uiState.registeredEventListeners.push([eventName, handler]);
}

export function detachRegisteredEventListeners() {
    for (const [eventName, handler] of uiState.registeredEventListeners) {
        try {
            if (typeof stBridge.eventSource?.removeListener === 'function') {
                stBridge.eventSource.removeListener(eventName, handler);
            } else if (typeof stBridge.eventSource?.off === 'function') {
                stBridge.eventSource.off(eventName, handler);
            }
        } catch {
            // Ignore detach errors on minimal mock emitters.
        }
    }
    uiState.registeredEventListeners = [];
}

export function clearAllPendingDeferredExtractTimers() {
    for (const entry of uiState.pendingDeferredExtractTimers) {
        entry.cancelled = true;
        clearTimeout(entry.timerId);
    }
    uiState.pendingDeferredExtractTimers.clear();
}

export function clearDeferredExtractTimersForGen(gen) {
    if (!gen) return;
    for (const entry of [...uiState.pendingDeferredExtractTimers]) {
        if (entry.gen === gen) {
            entry.cancelled = true;
            clearTimeout(entry.timerId);
            uiState.pendingDeferredExtractTimers.delete(entry);
        }
    }
}

export function clearAllGenerationEndExpiryTimers() {
    for (const entry of uiState.pendingGenerationEndExpiryTimers) {
        clearTimeout(entry.timerId);
    }
    uiState.pendingGenerationEndExpiryTimers.clear();
}

export function clearGenerationEndExpiryTimersForGen(gen) {
    if (!gen) return;
    for (const entry of [...uiState.pendingGenerationEndExpiryTimers]) {
        if (entry.gen === gen) {
            clearTimeout(entry.timerId);
            uiState.pendingGenerationEndExpiryTimers.delete(entry);
        }
    }
}

export function resetActiveGenerationMeta() {
    clearAllPendingDeferredExtractTimers();
    clearAllGenerationEndExpiryTimers();
    uiState.activeGenerationSeq += 1;
    uiState.activeGenerationMeta = {
        inFlight: false,
        ended: false,
        ignoredQuietDepth: 0,
        prevStreamProc: stBridge.stScriptNamespace?.streamingProcessor ?? null,
        type: '',
        dryRun: false,
        stopped: false,
        suppressed: false,
        receivedMesId: null,
        startChatLen: 0,
        lastIdxAtStart: -1,
        startTailMes: '',
        startTailCleaned: '',
        seq: uiState.activeGenerationSeq,
    };
}

export function hasActiveStreamingErrorOrAbort(gen) {
    const liveProc = stBridge.stScriptNamespace?.streamingProcessor;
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

export function isActiveStreamStillRunning(gen) {
    const liveProc = stBridge.stScriptNamespace?.streamingProcessor;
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

export function isActiveStreamFinalizing(gen) {
    const liveProc = stBridge.stScriptNamespace?.streamingProcessor;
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

export function startCompilerAbortSignal() {
    if (uiState.activeCompilerAbortController) {
        try {
            uiState.activeCompilerAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    uiState.activeCompilerAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return uiState.activeCompilerAbortController?.signal ?? undefined;
}

export function clearCompilerAbortSignal(signal) {
    if (uiState.activeCompilerAbortController && (!signal || uiState.activeCompilerAbortController.signal === signal)) {
        uiState.activeCompilerAbortController = null;
    }
}

export function cancelActiveCompilation() {
    if (!uiState.activeCompilerAbortController) return false;
    try {
        uiState.activeCompilerAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    uiState.activeCompilerAbortController = null;
    return true;
}

export function startCompactAbortSignal() {
    if (uiState.activeCompactAbortController) {
        try {
            uiState.activeCompactAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    uiState.activeCompactAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return uiState.activeCompactAbortController?.signal ?? undefined;
}

export function clearCompactAbortSignal(signal) {
    if (uiState.activeCompactAbortController && (!signal || uiState.activeCompactAbortController.signal === signal)) {
        uiState.activeCompactAbortController = null;
    }
}

export function cancelActiveCompaction() {
    if (!uiState.activeCompactAbortController) return false;
    try {
        uiState.activeCompactAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    uiState.activeCompactAbortController = null;
    return true;
}

export function isEpisodicExtractionInFlight() {
    return uiState.episodicExtractControllers.size > 0 || uiState.pendingDeferredExtractTimers.size > 0;
}

export async function awaitInFlightEpisodicExtractionsForChat(chatKey = '', waitSignal = undefined) {
    const normalizedChat = String(chatKey ?? '').trim();
    while (true) {
        const timerPromises = [];
        let hasUnstartedTimer = false;
        for (const entry of uiState.pendingDeferredExtractTimers) {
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
        for (const entry of uiState.episodicExtractControllers.values()) {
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

export function abortEpisodicExtractionsFor({ chatKey = '', mesId = null, fromMesId = null, toMesId = null } = {}) {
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
    for (const entry of [...uiState.pendingDeferredExtractTimers]) {
        const entryChat = String(entry.chatKey ?? '').trim();
        const entryStart = parseMesIndex(entry.startMesId ?? entry.mesId);
        const entryEnd = parseMesIndex(entry.endMesId ?? entry.mesId);
        const matchesChat = !normalizedChat || !entryChat || entryChat === normalizedChat;
        if (matchesChat && rangeOverlaps(entryStart, entryEnd)) {
            entry.cancelled = true;
            clearTimeout(entry.timerId);
            uiState.pendingDeferredExtractTimers.delete(entry);
        }
    }
    for (const [key, entry] of uiState.episodicExtractControllers.entries()) {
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
            uiState.episodicExtractControllers.delete(key);
        }
    }
}

export function abortAllEpisodicExtractions() {
    clearAllPendingDeferredExtractTimers();
    for (const entry of uiState.episodicExtractControllers.values()) {
        const ctrl = entry?.ctrl ?? entry;
        try {
            ctrl?.abort?.();
        } catch {
            // Ignore abort exceptions.
        }
    }
    uiState.episodicExtractControllers.clear();
}

export function startConsolidateAbortSignal() {
    if (uiState.activeConsolidateAbortController) {
        try {
            uiState.activeConsolidateAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    uiState.activeConsolidateAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return uiState.activeConsolidateAbortController?.signal ?? undefined;
}

export function clearConsolidateAbortSignal(signal) {
    if (uiState.activeConsolidateAbortController && (!signal || uiState.activeConsolidateAbortController.signal === signal)) {
        uiState.activeConsolidateAbortController = null;
    }
}

export function cancelActiveConsolidation() {
    if (!uiState.activeConsolidateAbortController) return false;
    try {
        uiState.activeConsolidateAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    uiState.activeConsolidateAbortController = null;
    return true;
}

export function startBackfillAbortSignal() {
    if (uiState.activeBackfillAbortController) {
        try {
            uiState.activeBackfillAbortController.abort();
        } catch {
            // Ignore abort errors on superseded controllers.
        }
    }
    uiState.activeBackfillAbortController = typeof AbortController === 'function'
        ? new AbortController()
        : null;
    return uiState.activeBackfillAbortController?.signal ?? undefined;
}

export function clearBackfillAbortSignal(signal) {
    if (uiState.activeBackfillAbortController && (!signal || uiState.activeBackfillAbortController.signal === signal)) {
        uiState.activeBackfillAbortController = null;
    }
}

export function isEpisodicBackfillInFlight() {
    return Boolean(uiState.isEpisodicBackfillRunning);
}

export function cancelActiveEpisodicBackfill() {
    if (!uiState.activeBackfillAbortController) return false;
    try {
        uiState.activeBackfillAbortController.abort();
    } catch {
        // Ignore abort exceptions.
    }
    uiState.activeBackfillAbortController = null;
    return true;
}

export function abortActiveBackfillForDrift(reason = '') {
    if (!uiState.isEpisodicBackfillRunning) return false;
    if (reason && !uiState.activeBackfillDriftReason) {
        uiState.activeBackfillDriftReason = String(reason);
    }
    return cancelActiveEpisodicBackfill();
}

export function abortEpisodicSyncWork() {
    uiState.episodicSyncEpoch += 1;
    if (uiState.activeEpisodicSyncController) {
        try {
            uiState.activeEpisodicSyncController.abort();
        } catch {
            // Ignore abort exceptions.
        }
        uiState.activeEpisodicSyncController = null;
    }
}

export function abortAllEpisodicWork() {
    uiState.backfillPromptSeq += 1;
    clearAllPendingDeferredExtractTimers();
    abortAllEpisodicExtractions();
    abortEpisodicSyncWork();
    cancelActiveConsolidation();
    cancelActiveEpisodicBackfill();
    uiHooks.closeDrawerBackfillConfirm?.({ restoreFocus: false });
}

export function notifyToast(level, message, title = 'RavenVault') {
    const fn = globalThis.toastr?.[level];
    if (typeof fn === 'function') {
        fn.call(globalThis.toastr, message, title);
    }
}

export function getById(id) {
    return typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById(id)
        : null;
}

export function hasFullDom() {
    return typeof document !== 'undefined'
        && typeof document.createElement === 'function'
        && typeof document.createElement('div')?.appendChild === 'function';
}

export function clearElementChildren(el) {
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

export function setElementHidden(el, shouldHide) {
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

export async function readUploadedNoteText(file) {
    const lowerName = String(file?.name || '').toLowerCase();
    const needsExtractor = lowerName.endsWith('.pdf') || lowerName.endsWith('.docx') || lowerName.endsWith('.epub');
    if (needsExtractor && typeof stBridge.getFileText === 'function') {
        return await stBridge.getFileText(file);
    }
    if (typeof file?.text === 'function') {
        return await file.text();
    }
    if (typeof stBridge.getFileText === 'function') {
        return await stBridge.getFileText(file);
    }
    return '';
}

export function triggerBrowserFileDownload({ filename, mimeType, encoding, data }) {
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

export async function copyTextToClipboard(text, btnEl = null) {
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
        const prevTimer = uiState.copyResetTimers.get(labelTarget);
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
            uiState.copyResetTimers.delete(labelTarget);
            if (labelTarget.textContent === 'Copied!') {
                labelTarget.textContent = origLabel || 'Copy';
            }
        }, 1400);
        uiState.copyResetTimers.set(labelTarget, timerId);
    }
    return copied;
}

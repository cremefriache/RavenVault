/**
 * RavenVault UI: Opt-in episodic branch sync, post-turn extraction queue, chronological backfill, and Memory Sleep controller (Layer 4).
 */
import { getStContext, stBridge } from './st-bridge.js';
import {
    ALLOWED_CONSOLIDATION_MODES,
    clampInt,
    createAbortError,
    createLinkedAbortController,
    fnv1a64Hex,
    formatEpisodicBackfillConfirmMessage,
    formatEpisodicBackfillProgress,
    formatMemorySleepCompletion,
    hasMessageErrorFlag,
    hasModifiedConsolidationPages,
    isAbortError,
    normalizeEpisodicWireFormat,
    PLUGIN_BASE,
    raceWithAbortSignal,
    throwIfAborted,
} from './text-utils.js';
import {
    abortEpisodicExtractionsFor,
    awaitInFlightEpisodicExtractionsForChat,
    clearBackfillAbortSignal,
    clearConsolidateAbortSignal,
    notifyToast,
    startBackfillAbortSignal,
    startConsolidateAbortSignal,
    uiState,
} from './state.js';
import {
    canUseEpisodicMemory,
    computeEpisodicBackfillPlan,
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getBackfillPreflightError,
    getChatLineageKey,
    getCompilerOnlineStatus,
    getCurrentEpisodicChatKey,
    getEmbedderPayload,
    getMemorySleepPausedWarning,
    getSettings,
    hasActiveChatLineage,
    isRavenVaultActiveForContext,
    isRavenVaultDisabledForContext,
    isSkippableEpisodicTurnText,
    resolveActiveTiers,
} from './settings-tiers.js';
import { fetchFreshEpisodicInspectStats } from './api-client.js';
import { runStActiveStructuredGeneration } from './structured-gen.js';
import {
    closeDrawerBackfillConfirm,
    openDrawerBackfillConfirm,
    refreshVaultDropdown,
    resetPausedDrawerEpisodicStatusIfCurrentChat,
    setDrawerEpisodicStatus,
    syncConsolidationBusyUi,
    syncDrawerEpisodicPreflightUi,
    syncEpisodicOperationBusyUi,
} from './drawer-sync.js';

export function reconcilePendingBatchWithChat(
    chatKey,
    rawChat,
    serverLastExtractedMesId = undefined,
    { allowRecoveryFromLastExtracted = false, markQueuedByBatcher = undefined } = {},
) {
    const cleanKey = String(chatKey ?? '').trim();
    if (!cleanKey) return null;
    if (uiState.episodicPendingBatchByChat.size > 100 && !uiState.episodicPendingBatchByChat.has(cleanKey)) {
        const oldestKey = uiState.episodicPendingBatchByChat.keys().next().value;
        if (oldestKey !== undefined) uiState.episodicPendingBatchByChat.delete(oldestKey);
    }
    const existing = uiState.episodicPendingBatchByChat.get(cleanKey);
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
            uiState.episodicPendingBatchByChat.set(cleanKey, idleState);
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
    uiState.episodicPendingBatchByChat.set(cleanKey, nextState);
    return nextState;
}

export async function refreshEpisodicStatusReadout(
    context = getStContext(),
    {
        skipPendingBatchRecovery = false,
        preserveStatusText = '',
        preserveStatusState = 'neutral',
    } = {},
) {
    const reqSeq = ++uiState.episodicStatusRequestSeq;
    const settings = getSettings();
    if (uiState.extensionDisabled || !settings.enableEpisodicMemory || !canUseEpisodicMemory()) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus(
            'Off by default \u00B7 Tracks scene facts and plot threads per chat.',
            'neutral',
        );
        return null;
    }
    if (!settings.enabled) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Episodic memory paused.', 'neutral');
        return null;
    }
    if (isRavenVaultDisabledForContext(context, settings)) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('RavenVault is turned off for this character.', 'neutral');
        return null;
    }
    if (!uiState.serverPluginAvailable) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Server plugin unavailable.', 'warning');
        return null;
    }
    const lineage = extractChatLineageAndPresence(context);
    if (!hasActiveChatLineage(lineage)) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus('Open a chat to track episodic memory.', 'neutral');
        return null;
    }
    const expectedChatKey = getChatLineageKey(lineage);
    try {
        const resp = await fetch(`${PLUGIN_BASE}/episodic/inspect`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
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
            if (reqSeq !== uiState.episodicStatusRequestSeq || (expectedChatKey && getCurrentEpisodicChatKey() !== expectedChatKey)) {
                return null;
            }
            uiState.cachedEpisodicInspectStats = null;
            uiState.cachedEpisodicBackfillPlan = null;
            syncDrawerEpisodicPreflightUi(null);
            setDrawerEpisodicStatus(
                formatPluginHttpError(resp?.status, rawText, {
                    endpoint: '/episodic/inspect',
                    pluginConnected: uiState.serverPluginAvailable,
                }),
                'warning',
            );
            return null;
        }
        const data = await resp.json();
        const postSettings = getSettings();
        if (uiState.extensionDisabled || !isRavenVaultActiveForContext(getStContext() || context, postSettings) || !postSettings.enableEpisodicMemory) return null;
        if (expectedChatKey && getCurrentEpisodicChatKey() !== expectedChatKey) return null;
        const liveCtxNow = getStContext() || context;
        if (expectedChatKey && data?.stats && 'lastExtractedMesId' in data.stats) {
            const intervalNow = clampInt(postSettings.episodicExtractInterval, 1, 8, 1);
            const forceRecoverPostDelete = !skipPendingBatchRecovery
                && uiState.pendingPostDeleteBatchChats.delete(expectedChatKey);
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
        if (reqSeq !== uiState.episodicStatusRequestSeq) return data;
        const plan = computeEpisodicBackfillPlan(liveCtxNow?.chat, data?.stats ?? null, {
            windowSize: postSettings.episodicWindowSize,
        });
        uiState.cachedEpisodicInspectStats = { chatKey: expectedChatKey, stats: data?.stats ?? null };
        uiState.cachedEpisodicBackfillPlan = { chatKey: expectedChatKey, plan };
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
            reqSeq === uiState.episodicStatusRequestSeq
            && !uiState.extensionDisabled
            && isRavenVaultActiveForContext(getStContext() || context, liveSettings)
            && liveSettings.enableEpisodicMemory
            && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey)
        ) {
            uiState.cachedEpisodicInspectStats = null;
            uiState.cachedEpisodicBackfillPlan = null;
            syncDrawerEpisodicPreflightUi(null);
            setDrawerEpisodicStatus(`Episodic status unavailable: ${err?.message || 'Unknown error'}`, 'warning');
        }
        return null;
    }
}

export function enqueueSerializedEpisodicSync(taskFn) {
    const capturedEpoch = uiState.episodicSyncEpoch;
    const run = async () => {
        if (uiState.extensionDisabled || capturedEpoch !== uiState.episodicSyncEpoch) {
            return null;
        }
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        uiState.activeEpisodicSyncController = ctrl;
        try {
            return await taskFn({ signal: ctrl?.signal ?? undefined, epoch: capturedEpoch });
        } catch (err) {
            if (isAbortError(err)) {
                return null;
            }
            throw err;
        } finally {
            if (uiState.activeEpisodicSyncController === ctrl) {
                uiState.activeEpisodicSyncController = null;
            }
        }
    };
    const next = uiState.episodicSyncQueue.then(run, run);
    uiState.episodicSyncQueue = next.catch(() => null);
    return next;
}

export async function syncEpisodicBranchState(
    context = getStContext(),
    { pruneBeyondHead = false, swipeOnly = false, mesId = null, swipeId = null } = {},
) {
    const settings = getSettings();
    if (uiState.extensionDisabled || !isRavenVaultActiveForContext(context, settings) || !settings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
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
        if (uiState.extensionDisabled || !isRavenVaultActiveForContext(getStContext() || context, liveSettings) || !liveSettings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
            return null;
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/sync-state`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify(payload),
            });
            if (signal?.aborted || epoch !== uiState.episodicSyncEpoch) {
                return null;
            }
            if (!resp?.ok) {
                return null;
            }
            const data = await resp.json();
            if (signal?.aborted || epoch !== uiState.episodicSyncEpoch) {
                return null;
            }
            const liveCtx = getStContext();
            if (getChatLineageKey(extractChatLineageAndPresence(liveCtx)) === capturedChatKey) {
                void refreshEpisodicStatusReadout(liveCtx);
                if (typeof uiState.activeModalEpisodicRefresh === 'function') {
                    void uiState.activeModalEpisodicRefresh();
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
    if (uiState.extensionDisabled || !isRavenVaultActiveForContext(context, settings) || !settings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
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
        if (uiState.extensionDisabled || !isRavenVaultActiveForContext(getStContext() || context, liveSettings) || !liveSettings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
            return null;
        }
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/swipe-delete`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify(payload),
            });
            if (signal?.aborted || epoch !== uiState.episodicSyncEpoch) {
                return null;
            }
            if (!resp?.ok) {
                return null;
            }
            const data = await resp.json();
            if (signal?.aborted || epoch !== uiState.episodicSyncEpoch) {
                return null;
            }
            const liveCtx = getStContext();
            if (getChatLineageKey(extractChatLineageAndPresence(liveCtx)) === capturedChatKey) {
                void refreshEpisodicStatusReadout(liveCtx);
                if (typeof uiState.activeModalEpisodicRefresh === 'function') {
                    void uiState.activeModalEpisodicRefresh();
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

export async function runBackgroundAutoMemorySleep(expectedChatKey) {
    if (uiState.extensionDisabled || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return null;
    const liveSettings = getSettings();
    const ctx = getStContext();
    if (!isRavenVaultActiveForContext(ctx, liveSettings) || !liveSettings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
        return null;
    }
    const activeChatKey = getCurrentEpisodicChatKey(ctx);
    if (!activeChatKey || (expectedChatKey && activeChatKey !== expectedChatKey)) {
        return null;
    }
    const isStillTargetChat = () => {
        const s = getSettings();
        return Boolean(
            !uiState.extensionDisabled
            && isRavenVaultActiveForContext(getStContext(), s)
            && s.enableEpisodicMemory
            && getCurrentEpisodicChatKey() === activeChatKey,
        );
    };

    const signal = startConsolidateAbortSignal();
    uiState.isConsolidationRunning = true;
    uiState.episodicStatusRequestSeq += 1;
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
            if (sameChatNow && typeof uiState.activeModalConsolidationSync === 'function') {
                await uiState.activeModalConsolidationSync({ updatedFiles });
            } else {
                await refreshVaultDropdown();
            }
        }
        if (sameChatNow && typeof uiState.activeModalEpisodicRefresh === 'function') {
            void uiState.activeModalEpisodicRefresh();
        }
        return data;
    } catch (err) {
        if (isAbortError(err)) {
            if (isStillTargetChat()) {
                uiState.episodicStatusRequestSeq += 1;
                setDrawerEpisodicStatus('Auto Memory Sleep cancelled.', 'warning');
            } else {
                resetPausedDrawerEpisodicStatusIfCurrentChat(activeChatKey);
            }
            return null;
        }
        console.warn('[RavenVault] Automatic Memory Sleep failed:', err);
        if (isStillTargetChat()) {
            uiState.episodicStatusRequestSeq += 1;
            setDrawerEpisodicStatus(`Auto Memory Sleep skipped: ${err?.message || 'Unknown error'}`, 'warning');
        } else {
            resetPausedDrawerEpisodicStatusIfCurrentChat(activeChatKey);
        }
        return null;
    } finally {
        clearConsolidateAbortSignal(signal);
        uiState.isConsolidationRunning = false;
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
    if (uiState.extensionDisabled || !isRavenVaultActiveForContext(context, settings) || !settings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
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
    const capturedEpoch = uiState.episodicSyncEpoch;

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
        uiState.episodicExtractControllers.set(dedupeKey, controllerEntry);
    }
    const signal = ctrl?.signal;

    const isAbortedNow = (extraSignal = undefined) => Boolean(
        uiState.extensionDisabled
        || capturedEpoch !== uiState.episodicSyncEpoch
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
            if (typeof uiState.activeModalEpisodicRefresh === 'function') {
                void uiState.activeModalEpisodicRefresh();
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
            headers: stBridge.getRequestHeaders(),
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
                wireFormat: 'json',
                rawReply: '{"new_edges":[],"supersede_edges":[],"thread_updates":[]}',
                presentCharacters: commitLineage.presentCharacters,
            }),
        });
        if (!clearResp?.ok) {
            const rawText = await clearResp.text().catch(() => '');
            throw new Error(formatPluginHttpError(clearResp?.status, rawText, {
                endpoint: '/episodic/extract/finalize',
                pluginConnected: uiState.serverPluginAvailable,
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
                if (!isRavenVaultActiveForContext(getStContext() || context, live) || !live.enableEpisodicMemory || !uiState.serverPluginAvailable) {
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
            const pendingSync = uiState.episodicSyncQueue;
            await raceWithAbortSignal(
                pendingSync.catch(() => null),
                signal,
                'Episodic extraction cancelled.',
            );
            if (uiState.episodicSyncQueue === pendingSync) {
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
        if (!isRavenVaultActiveForContext(getStContext() || context, liveSettings) || !liveSettings.enableEpisodicMemory || !uiState.serverPluginAvailable) {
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
                wireFormat: normalizeEpisodicWireFormat(currentSettings.episodicWireFormat),
            };
        };
        const basePayload = buildExtractBasePayload(preExtractLineage, liveSettings);
        const initialWireFormat = basePayload.wireFormat;

        let result = null;
        if (liveSettings.compilerSource === 'custom' && liveSettings.compilerApiUrl) {
            throwIfAborted(signal, 'Episodic extraction cancelled.');
            let activeCustomBaseLineage = preExtractLineage;
            try {
                const resp = await fetch(`${PLUGIN_BASE}/episodic/extract`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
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
                        pluginConnected: uiState.serverPluginAvailable,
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
                        && isRavenVaultActiveForContext(getStContext() || context, retrySettings)
                        && retrySettings.enableEpisodicMemory
                        && uiState.serverPluginAvailable
                        && retrySettings.compilerSource === 'custom'
                        && retrySettings.compilerApiUrl
                    ) {
                        throwIfAborted(signal, 'Episodic extraction cancelled.');
                        activeCustomBaseLineage = retryLineage;
                        const retryResp = await fetch(`${PLUGIN_BASE}/episodic/extract`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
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
                                pluginConnected: uiState.serverPluginAvailable,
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
                headers: stBridge.getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify(basePayload),
            });
            if (!prepResp?.ok) {
                const rawText = await prepResp.text().catch(() => '');
                throw new Error(formatPluginHttpError(prepResp?.status, rawText, {
                    endpoint: '/episodic/extract/prepare',
                    pluginConnected: uiState.serverPluginAvailable,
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
                        headers: stBridge.getRequestHeaders(),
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
                            wireFormat: normalizeEpisodicWireFormat(activePrep?.wireFormat ?? initialWireFormat),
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
                                        pluginConnected: uiState.serverPluginAvailable,
                                    }),
                                },
                            );
                        }
                        const finErr = new Error(formatPluginHttpError(finResp?.status, rawText, {
                            endpoint: '/episodic/extract/finalize',
                            pluginConnected: uiState.serverPluginAvailable,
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
                        && isRavenVaultActiveForContext(getStContext() || context, retrySettings)
                        && retrySettings.enableEpisodicMemory
                        && uiState.serverPluginAvailable
                    ) {
                        throwIfAborted(signal, 'Episodic extraction cancelled.');
                        const retryPrepResp = await fetch(`${PLUGIN_BASE}/episodic/extract/prepare`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            ...(signal ? { signal } : {}),
                            body: JSON.stringify(buildExtractBasePayload(retryLineage, retrySettings)),
                        });
                        if (!retryPrepResp?.ok) {
                            const rawText = await retryPrepResp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(retryPrepResp?.status, rawText, {
                                endpoint: '/episodic/extract/prepare',
                                pluginConnected: uiState.serverPluginAvailable,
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
                const prevBatch = uiState.episodicPendingBatchByChat.get(chatKey);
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
            if (autoInterval > 0 && !uiState.extensionDisabled && isRavenVaultActiveForContext(getStContext() || context, postSettings) && postSettings.enableEpisodicMemory) {
                if (isStillSameChat()) {
                    if (uiState.episodicTurnCountsByChat.size > 100 && !uiState.episodicTurnCountsByChat.has(chatKey)) {
                        const firstKey = uiState.episodicTurnCountsByChat.keys().next().value;
                        if (firstKey !== undefined) uiState.episodicTurnCountsByChat.delete(firstKey);
                    }
                    const turnStep = Math.max(1, Math.floor(Number(batchTurnCount) || 1));
                    const nextCount = (uiState.episodicTurnCountsByChat.get(chatKey) || 0) + turnStep;
                    uiState.episodicTurnCountsByChat.set(chatKey, nextCount);
                    if (nextCount >= autoInterval && !uiState.isConsolidationRunning && !uiState.isEpisodicBackfillRunning) {
                        uiState.episodicTurnCountsByChat.set(chatKey, 0);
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
            && !uiState.extensionDisabled
            && isRavenVaultActiveForContext(getStContext() || context, postSettings)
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
        if (controllerEntry && uiState.episodicExtractControllers.get(dedupeKey) === controllerEntry) {
            uiState.episodicExtractControllers.delete(dedupeKey);
        }
    }
    };
    const taskPromise = runExtractionTask();
    if (controllerEntry) {
        controllerEntry.promise = taskPromise;
    }
    return taskPromise;
}

export async function runEpisodicBackfill({
    setStatus = null,
    onProgress = null,
} = {}) {
    if (uiState.isEpisodicBackfillRunning || uiState.isConsolidationRunning) {
        const busyWarn = uiState.isConsolidationRunning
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
    const capturedEpoch = uiState.episodicSyncEpoch;

    // Claim lock synchronously before the first await so concurrent Backfill / Memory Sleep calls
    // during preflight /episodic/inspect RTT can never double-enter or clobber abort state.
    uiState.backfillPromptSeq += 1;
    const signal = startBackfillAbortSignal();
    uiState.isEpisodicBackfillRunning = true;
    uiState.activeBackfillChatKey = initialChatKey;
    uiState.activeBackfillDriftReason = '';
    uiState.activeBackfillBusyMessage = 'Preparing episodic backfill...';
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
        if (uiState.activeBackfillDriftReason) return uiState.activeBackfillDriftReason;
        const s = getSettings();
        if (uiState.extensionDisabled || !isRavenVaultActiveForContext(getStContext(), s) || !s.enableEpisodicMemory || !uiState.serverPluginAvailable) {
            return 'Backfill stopped because Episodic Chat Memory was paused or disabled.';
        }
        if (uiState.episodicSyncEpoch !== capturedEpoch) {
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
                    uiState.activeBackfillChatKey = capturedChatKey;
                    const plan = computeEpisodicBackfillPlan(liveCtx?.chat, inspectInfo.stats, {
                        windowSize: liveSettings.episodicWindowSize,
                    });
                    uiState.cachedEpisodicInspectStats = { chatKey: capturedChatKey, stats: inspectInfo.stats };
                    uiState.cachedEpisodicBackfillPlan = { chatKey: capturedChatKey, plan };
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
                            uiState.activeBackfillBusyMessage = progressMsg;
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
        uiState.isEpisodicBackfillRunning = false;
        uiState.activeBackfillChatKey = '';
        uiState.activeBackfillBusyMessage = '';
        const finalDrift = driftReason || uiState.activeBackfillDriftReason;
        uiState.activeBackfillDriftReason = '';

        // Sync episodicPendingBatchByChat.lastExtractedMesId cleanly without queuing unbackfilled tail turns.
        if (enteredChunkLoop && capturedChatKey) {
            const existingPending = uiState.episodicPendingBatchByChat.get(capturedChatKey);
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
            uiState.episodicPendingBatchByChat.set(capturedChatKey, {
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
                !uiState.extensionDisabled
                && isRavenVaultActiveForContext(postCtx, postSettings)
                && postSettings.enableEpisodicMemory
                && uiState.serverPluginAvailable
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
                    if (typeof uiState.activeModalEpisodicRefresh === 'function') {
                        await uiState.activeModalEpisodicRefresh({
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

export async function promptEpisodicBackfillFromSurface({
    surface = 'drawer',
    returnFocusTo = null,
    openConfirm = null,
    setStatus = null,
    isSurfaceOpen = null,
} = {}) {
    if (uiState.isEpisodicBackfillRunning || uiState.isConsolidationRunning) return;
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

    const promptSeq = ++uiState.backfillPromptSeq;
    const currentChatKey = getCurrentEpisodicChatKey(ctx);
    let stats = (uiState.cachedEpisodicInspectStats && uiState.cachedEpisodicInspectStats.chatKey === currentChatKey)
        ? uiState.cachedEpisodicInspectStats.stats
        : null;
    if (!stats) {
        try {
            const fresh = await fetchFreshEpisodicInspectStats(ctx);
            if (
                promptSeq !== uiState.backfillPromptSeq
                || uiState.isEpisodicBackfillRunning
                || uiState.isConsolidationRunning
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
                uiState.cachedEpisodicInspectStats = { chatKey: fresh.chatKey, stats };
            }
        } catch (err) {
            if (
                promptSeq !== uiState.backfillPromptSeq
                || uiState.isEpisodicBackfillRunning
                || uiState.isConsolidationRunning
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
        promptSeq !== uiState.backfillPromptSeq
        || uiState.isEpisodicBackfillRunning
        || uiState.isConsolidationRunning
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
        uiState.cachedEpisodicBackfillPlan = { chatKey: currentChatKey, plan };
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
    if (uiState.isEpisodicBackfillRunning) {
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
    uiState.backfillPromptSeq += 1;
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
        if (uiState.extensionDisabled || !isRavenVaultActiveForContext(getStContext(), live) || !live.enableEpisodicMemory) {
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
            uiState.episodicSyncQueue.catch(() => null),
            signal,
            'Memory Sleep cancelled.',
        );
        assertSameChat();
        throwIfAborted(signal, 'Memory Sleep cancelled.');

        const currentInterval = clampInt(getSettings().episodicExtractInterval, 1, 8, 1);
        const needsPostDeleteRecovery = uiState.pendingPostDeleteBatchChats.has(expectedChatKey);
        const hasQueuedRamBatch = Boolean(uiState.episodicPendingBatchByChat.get(expectedChatKey)?.queuedByBatcher)
            || needsPostDeleteRecovery;
        if ((currentInterval > 1 || hasQueuedRamBatch) && !uiState.episodicPendingBatchByChat.has(expectedChatKey)) {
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
        const pendingBatch = (currentInterval > 1 || Boolean(uiState.episodicPendingBatchByChat.get(expectedChatKey)?.queuedByBatcher))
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
            headers: stBridge.getRequestHeaders(),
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
                pluginConnected: uiState.serverPluginAvailable,
            }));
        }
        const data = await resp.json();
        if (!data?.ok) {
            throw new Error(data?.error || 'Memory Sleep failed.');
        }
        return data;
    }

    if (typeof liveContext?.generateRaw !== 'function') {
        throw new Error('SillyTavern Active API (generateRaw) is unavailable. Switch Memory Sleep to Simple Cleanup (No AI calls) or connect an AI API.');
    }

    reportProgress('Preparing contradiction audit for this chat\'s ledger...');
    const prepResp = await fetch(`${PLUGIN_BASE}/episodic/consolidate/prepare`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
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
            pluginConnected: uiState.serverPluginAvailable,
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
        headers: stBridge.getRequestHeaders(),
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
            pluginConnected: uiState.serverPluginAvailable,
        }));
    }
    const finData = await finResp.json();
    if (!finData?.ok) {
        throw new Error(finData?.error || 'Memory Sleep finalize failed.');
    }
    return finData;
}

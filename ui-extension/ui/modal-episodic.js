/**
 * RavenVault UI: Modal Chat Memory tab controller, guided 4-part memory editor, and workspace tab switcher (Layer 5a).
 */
import {
    refreshVaultDropdown,
    resetPausedDrawerEpisodicStatusIfCurrentChat,
    setDrawerEpisodicStatus,
    syncConsolidationBusyUi,
    syncDrawerEpisodicPreflightUi,
} from './drawer-sync.js';
import { promptEpisodicBackfillFromSurface, refreshEpisodicStatusReadout, runMemorySleepConsolidation } from './episodic-controller.js';
import {
    canUseEpisodicMemory,
    computeEpisodicBackfillPlan,
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getChatLineageKey,
    getCurrentEpisodicChatKey,
    getMemorySleepPausedWarning,
    getSettings,
    hasActiveChatLineage,
    isRavenVaultActiveForContext,
    isRavenVaultDisabledForContext,
} from './settings-tiers.js';
import { getDefaultSettings, getStContext, stBridge } from './st-bridge.js';
import {
    cancelActiveConsolidation,
    cancelActiveEpisodicBackfill,
    clearConsolidateAbortSignal,
    notifyToast,
    startConsolidateAbortSignal,
    uiHooks,
    uiState,
} from './state.js';
import {
    ALLOWED_CONSOLIDATION_MODES,
    buildPreflightViewModel,
    formatMemorySleepCompletion,
    hasModifiedConsolidationPages,
    isAbortError,
    PLUGIN_BASE,
} from './text-utils.js';

export function createModalEpisodicController(session) {
    const ms = session.state;
    const {
        workspaceTabsEl,
        loreTabBtn,
        memoryTabBtn,
        setWorkspaceTabsVisible,
        setActiveWorkspace,
        setMemoryTabCount,
        vaultActionsMenu,
        modalEpisodic,
        autocomplete,
    } = session.dom;

    function serializeMemoryDraft(draft) {
        if (!draft || typeof draft !== 'object') return '';
        const knowers = Array.isArray(draft.knownBy)
            ? [...new Set(draft.knownBy.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean))].sort()
            : [];
        return JSON.stringify({
            factText: String(draft.factText ?? '').trim(),
            edgeKind: String(draft.edgeKind ?? 'state').trim().toLowerCase(),
            threadStatus: String(draft.threadStatus ?? 'none').trim().toLowerCase(),
            visibility: String(draft.visibility ?? 'public').trim().toLowerCase(),
            knownBy: knowers,
            subjectRaw: String(draft.subjectRaw ?? '').trim(),
            storyTimeLabel: String(draft.storyTimeLabel ?? '').trim(),
            isPinned: Boolean(draft.isPinned),
        });
    }

    function isMemoryDirty() {
        if (!modalEpisodic || ms.currentWorkspace !== 'memory') return false;
        const draft = modalEpisodic.getMemoryDraft?.();
        if (!draft) return false;
        const curSnap = serializeMemoryDraft(draft);
        if (!ms.loadedMemoryEdgeId) {
            const hasContent = Boolean(
                String(draft.factText ?? '').trim()
                || String(draft.subjectRaw ?? '').trim()
                || String(draft.storyTimeLabel ?? '').trim()
                || (Array.isArray(draft.knownBy) && draft.knownBy.length > 0),
            );
            return hasContent && curSnap !== ms.memoryBaselineSnapshot;
        }
        return curSnap !== ms.memoryBaselineSnapshot;
    }


    function syncMemoryDirtyUi() {
        if (!modalEpisodic) return;
        if (ms.isMemoryWriteBusy) {
            modalEpisodic.setMemoryDirtyBadge?.('saving', 'Saving...');
            return;
        }
        if (isMemoryDirty()) {
            modalEpisodic.setMemoryDirtyBadge?.('dirty', 'Unsaved changes');
            return;
        }
        if (!ms.loadedMemoryEdgeId) {
            modalEpisodic.setMemoryDirtyBadge?.('draft', 'New memory');
        } else {
            modalEpisodic.setMemoryDirtyBadge?.('saved', ms.loadedMemoryIsSuperseded ? 'Superseded' : 'Saved');
        }
    }

    function findVaultNoteMatchForEntity(rawName) {
        const needle = String(rawName ?? '').trim().toLowerCase();
        if (!needle || !Array.isArray(ms.currentNotes) || ms.currentNotes.length === 0) return null;
        for (const note of ms.currentNotes) {
            if (!note || typeof note !== 'object') continue;
            const title = String(note.title ?? '').trim().toLowerCase();
            const rel = String(note.rel_path ?? '').trim().toLowerCase();
            const stem = rel.replace(/\.md$/i, '').split('/').pop() || '';
            if (title === needle || rel === needle || stem === needle) return note;
            const aliases = Array.isArray(note.aliases) ? note.aliases : [];
            if (aliases.some(a => String(a ?? '').trim().toLowerCase() === needle)) return note;
        }
        return null;
    }

    function syncMemoryOpenInLoreButton() {
        if (!modalEpisodic) return;
        const entityName = String(modalEpisodic.subjectInputEl?.value ?? '').trim();
        const match = findVaultNoteMatchForEntity(entityName);
        if (match) {
            modalEpisodic.setOpenInLoreState?.({
                visible: true,
                label: 'Open in World Lore',
                title: `Open '${match.title || match.rel_path}' in World Lore`,
            });
        } else {
            modalEpisodic.setOpenInLoreState?.({ visible: false });
        }
    }

    function collectMemoryEntityCandidates(rawQuery = '') {
        const q = String(rawQuery ?? '').trim().toLowerCase();
        const out = [];
        const seen = new Set();
        const pushCandidate = (title, subtitle) => {
            const clean = String(title ?? '').trim();
            const key = clean.toLowerCase();
            if (!clean || seen.has(key)) return;
            if (q && !key.includes(q) && !String(subtitle ?? '').toLowerCase().includes(q)) return;
            seen.add(key);
            out.push({ title: clean, subtitle: subtitle || '', value: clean });
        };

        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        const activeCharName = String(ctxNow?.name2 ?? '').trim();
        if (activeCharName) pushCandidate(activeCharName, 'Active character');
        for (const ch of (Array.isArray(lineage.presentCharacters) ? lineage.presentCharacters : [])) {
            pushCandidate(ch, 'Present in scene');
        }
        for (const note of (Array.isArray(ms.currentNotes) ? ms.currentNotes : [])) {
            if (!note || typeof note !== 'object') continue;
            pushCandidate(note.title || note.rel_path, note.entity_type || note.rel_path || 'World Lore');
        }
        return out.slice(0, 12);
    }

    function applyMemoryAutocompleteItem(item, ctxInfo) {
        const ac = modalEpisodic?.memoryAutocomplete;
        if (!item?.value) return;
        const mode = ctxInfo?.mode || '';
        if (mode === 'knownBy') {
            modalEpisodic.knownByEditor?.addValue?.(item.value);
            if (modalEpisodic.knownByEditor?.inputEl) {
                modalEpisodic.knownByEditor.inputEl.value = '';
            }
            modalEpisodic.syncVisibilityUi?.();
            syncMemoryDirtyUi();
        } else if (mode === 'subject') {
            if (modalEpisodic.subjectInputEl) {
                modalEpisodic.subjectInputEl.value = item.value;
            }
            syncMemoryOpenInLoreButton();
            syncMemoryDirtyUi();
        }
        ac?.close?.({ restoreFocus: true });
    }

    function openMemoryAutocomplete(inputEl, rawQuery, mode) {
        const ac = modalEpisodic?.memoryAutocomplete;
        if (!ac || !inputEl) return;
        const candidates = collectMemoryEntityCandidates(rawQuery);
        if (candidates.length === 0) {
            ac.close({ restoreFocus: false });
            return;
        }
        ac.open({
            anchorInput: inputEl,
            items: candidates,
            context: { mode },
        });
    }

    function handleMemoryAutocompleteKeydown(ev, inputEl) {
        const ac = modalEpisodic?.memoryAutocomplete;
        if (!ac?.isOpen?.() || ac.getAnchorInput?.() !== inputEl) return false;
        const k = String(ev?.key ?? '');
        if (k === 'ArrowDown') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            ac.moveSelection(1);
            return true;
        }
        if (k === 'ArrowUp') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            ac.moveSelection(-1);
            return true;
        }
        if (k === 'Enter' || k === 'Tab') {
            const activeItem = ac.getActiveItem?.();
            if (activeItem) {
                ev?.preventDefault?.();
                ev?.stopPropagation?.();
                applyMemoryAutocompleteItem(activeItem, ac.getContext?.());
                return true;
            }
        }
        return false;
    }

    function resetMemoryEditorState({ focusFact = false } = {}) {
        if (!modalEpisodic) return;
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        const defaultPinned = lineage.headMesId < 0;
        ms.loadedMemoryEdgeId = '';
        ms.loadedMemoryIsSuperseded = false;
        ms.loadedMemoryEdgeObj = null;
        modalEpisodic.resetMemoryEditorToNew?.({ defaultPinned });
        ms.memoryBaselineSnapshot = serializeMemoryDraft(modalEpisodic.getMemoryDraft?.());
        syncMemoryDirtyUi();
        if (focusFact) {
            modalEpisodic.factInputEl?.focus?.();
        }
    }

    function loadMemoryEdgeIntoEditor(edge, { isSuperseded = false } = {}) {
        if (!modalEpisodic || !edge) return;
        ms.loadedMemoryEdgeId = String(edge.edgeId ?? edge.edge_id ?? '').trim();
        ms.loadedMemoryIsSuperseded = Boolean(isSuperseded);
        ms.loadedMemoryEdgeObj = edge;
        modalEpisodic.loadMemoryIntoEditor?.(edge, { isSuperseded });
        ms.memoryBaselineSnapshot = serializeMemoryDraft(modalEpisodic.getMemoryDraft?.());
        syncMemoryOpenInLoreButton();
        syncMemoryDirtyUi();
    }

    function discardMemoryDraftChanges() {
        if (!modalEpisodic) return;
        if (ms.loadedMemoryEdgeId && ms.loadedMemoryEdgeObj) {
            loadMemoryEdgeIntoEditor(ms.loadedMemoryEdgeObj, { isSuperseded: ms.loadedMemoryIsSuperseded });
        } else {
            resetMemoryEditorState();
        }
    }

    function getEpisodicWorkspaceWriteError() {
        const live = getSettings();
        if (uiState.extensionDisabled || !live.enabled) {
            return 'RavenVault is paused. Enable RavenVault before editing episodic memory.';
        }
        if (isRavenVaultDisabledForContext(getStContext(), live)) {
            return 'RavenVault is turned off for this character. Toggle the bird icon on the character sheet before editing episodic memory.';
        }
        if (!live.enableEpisodicMemory) {
            return 'Enable Episodic Chat Memory before adding or editing memories.';
        }
        return '';
    }

    async function saveActiveMemory() {
        if (!modalEpisodic || ms.isMemoryWriteBusy || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return false;
        const pauseErr = getEpisodicWorkspaceWriteError();
        if (pauseErr) {
            modalEpisodic.setStatus?.(pauseErr, 'warning');
            notifyToast('warning', pauseErr);
            return false;
        }
        const draft = modalEpisodic.getMemoryDraft?.();
        const cleanFact = String(draft?.factText ?? '').trim();
        if (!cleanFact) {
            modalEpisodic.setStatus?.('Enter memory text before saving.', 'warning');
            modalEpisodic.factInputEl?.focus?.();
            return false;
        }
        if (cleanFact.length > 400) {
            modalEpisodic.setStatus?.('Memory text must be 400 characters or fewer.', 'warning');
            modalEpisodic.factInputEl?.focus?.();
            return false;
        }
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        if (!hasActiveChatLineage(lineage)) {
            modalEpisodic.setStatus?.('Open a chat to save episodic memories.', 'warning');
            return false;
        }
        const activeChatKey = getChatLineageKey(lineage);
        if (ms.loadedMemoryEdgeId && (!ms.inspectedChatKey || activeChatKey !== ms.inspectedChatKey)) {
            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
            void refreshModalEpisodicInspector();
            return false;
        }

        const isCreate = !ms.loadedMemoryEdgeId;
        const reqSeq = ++ms.memoryWriteSeq;
        ms.isMemoryWriteBusy = true;
        modalEpisodic.setBusy?.(true, isCreate ? 'Adding episodic memory...' : 'Saving episodic memory...', { operation: 'memory-write' });
        syncMemoryDirtyUi();
        try {
            const endpoint = isCreate ? '/episodic/edge/create' : '/episodic/edge/update';
            const bodyPayload = {
                scopeKey: lineage.scopeKey,
                mainChat: lineage.mainChat,
                chatId: lineage.chatId,
                chatIntegrity: lineage.chatIntegrity,
                chatName: lineage.chatName,
                headMesId: lineage.headMesId,
                currentTick: lineage.currentTick,
                activeSwipes: lineage.activeSwipes,
                messageHashes: lineage.messageHashes,
                factText: cleanFact,
                edgeKind: draft.edgeKind,
                threadStatus: draft.threadStatus,
                visibility: draft.visibility,
                knownBy: draft.visibility !== 'public' ? draft.knownBy : [],
                subjectRaw: String(draft.subjectRaw ?? '').trim(),
                storyTimeLabel: String(draft.storyTimeLabel ?? '').trim(),
                isPinned: Boolean(draft.isPinned),
            };
            if (isCreate) {
                if (!draft.isPinned && lineage.headMesId >= 0) {
                    bodyPayload.sourceMesId = lineage.headMesId;
                    bodyPayload.sourceSwipeId = lineage.activeSwipes[lineage.headMesId] ?? 0;
                }
            } else {
                bodyPayload.edgeId = ms.loadedMemoryEdgeId;
                bodyPayload.currentMesId = lineage.headMesId;
                bodyPayload.currentSwipeId = lineage.headMesId >= 0 ? (lineage.activeSwipes[lineage.headMesId] ?? 0) : 0;
            }

            const resp = await fetch(`${PLUGIN_BASE}${endpoint}`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify(bodyPayload),
            });
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                    endpoint,
                    pluginConnected: uiState.serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            if (ms.isModalClosed || reqSeq !== ms.memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) {
                return false;
            }
            const savedId = String(data?.edgeId ?? ms.loadedMemoryEdgeId).trim();
            const savedEdge = data?.edge || null;
            ms.isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (savedEdge) {
                loadMemoryEdgeIntoEditor(savedEdge, { isSuperseded: ms.loadedMemoryIsSuperseded });
            } else {
                ms.loadedMemoryEdgeId = savedId;
                ms.memoryBaselineSnapshot = serializeMemoryDraft(modalEpisodic.getMemoryDraft?.());
                syncMemoryDirtyUi();
            }
            const doneMsg = isCreate ? 'Added manual episodic memory.' : 'Saved episodic memory changes.';
            notifyToast('success', doneMsg);
            await refreshModalEpisodicInspector({
                statusText: doneMsg,
                statusTone: 'success',
                selectEdgeId: savedId,
            });
            void refreshEpisodicStatusReadout(getStContext());
            return true;
        } catch (err) {
            ms.isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            syncMemoryDirtyUi();
            if (!ms.isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                const failMsg = `Save memory failed: ${err?.message || 'Unknown error'}`;
                modalEpisodic.setStatus?.(failMsg, 'error');
                notifyToast('error', failMsg);
            }
            return false;
        } finally {
            if (ms.isMemoryWriteBusy) {
                ms.isMemoryWriteBusy = false;
                modalEpisodic.setBusy?.(false);
            }
            syncModalEpisodicActionButtons();
            syncMemoryDirtyUi();
        }
    }

    async function runRestoreMemoryEdge(edgeId) {
        if (!edgeId || ms.isMemoryWriteBusy || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
        const pauseErr = getEpisodicWorkspaceWriteError();
        if (pauseErr) {
            modalEpisodic.setStatus?.(pauseErr, 'warning');
            notifyToast('warning', pauseErr);
            return;
        }
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        if (!hasActiveChatLineage(lineage)) return;
        const activeChatKey = getChatLineageKey(lineage);
        if (!ms.inspectedChatKey || activeChatKey !== ms.inspectedChatKey) {
            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
            void refreshModalEpisodicInspector();
            return;
        }
        const reqSeq = ++ms.memoryWriteSeq;
        ms.isMemoryWriteBusy = true;
        modalEpisodic.setBusy?.(true, 'Restoring episodic memory...', { operation: 'memory-write' });
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/edge/restore`, {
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
                    messageHashes: lineage.messageHashes,
                    edgeId,
                }),
            });
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                    endpoint: '/episodic/edge/restore',
                    pluginConnected: uiState.serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            if (ms.isModalClosed || reqSeq !== ms.memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) return;
            const restoredId = String(data?.edgeId ?? edgeId).trim();
            ms.isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            const doneMsg = 'Restored episodic memory to active timeline.';
            notifyToast('success', doneMsg);
            if (modalEpisodic.getFilterState?.().status === 'superseded') {
                modalEpisodic.setFilterState?.({ status: 'active' });
            }
            await refreshModalEpisodicInspector({
                statusText: doneMsg,
                statusTone: 'success',
                selectEdgeId: restoredId,
            });
            void refreshEpisodicStatusReadout(getStContext());
        } catch (err) {
            ms.isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (!ms.isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                const failMsg = `Restore failed: ${err?.message || 'Unknown error'}`;
                modalEpisodic.setStatus?.(failMsg, 'error');
                notifyToast('error', failMsg);
            }
        } finally {
            if (ms.isMemoryWriteBusy) {
                ms.isMemoryWriteBusy = false;
                modalEpisodic.setBusy?.(false);
            }
            syncModalEpisodicActionButtons();
        }
    }

    async function executeDeleteMemoryEdge(edgeId) {
        if (!edgeId || ms.isMemoryWriteBusy || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
        const pauseErr = getEpisodicWorkspaceWriteError();
        if (pauseErr) {
            modalEpisodic.setStatus?.(pauseErr, 'warning');
            notifyToast('warning', pauseErr);
            return;
        }
        const ctxNow = getStContext();
        const lineage = extractChatLineageAndPresence(ctxNow);
        if (!hasActiveChatLineage(lineage)) return;
        const activeChatKey = getChatLineageKey(lineage);
        if (!ms.inspectedChatKey || activeChatKey !== ms.inspectedChatKey) {
            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
            void refreshModalEpisodicInspector();
            return;
        }
        const reqSeq = ++ms.memoryWriteSeq;
        ms.isMemoryWriteBusy = true;
        modalEpisodic.setBusy?.(true, 'Deleting episodic memory...', { operation: 'memory-write' });
        try {
            const resp = await fetch(`${PLUGIN_BASE}/episodic/edge/delete`, {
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
                    messageHashes: lineage.messageHashes,
                    edgeId,
                }),
            });
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                    endpoint: '/episodic/edge/delete',
                    pluginConnected: uiState.serverPluginAvailable,
                }));
            }
            if (ms.isModalClosed || reqSeq !== ms.memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) return;
            ms.isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (ms.loadedMemoryEdgeId === edgeId) {
                resetMemoryEditorState();
            }
            const doneMsg = 'Deleted episodic memory from active branch.';
            notifyToast('info', doneMsg);
            await refreshModalEpisodicInspector({
                statusText: doneMsg,
                statusTone: 'neutral',
            });
            void refreshEpisodicStatusReadout(getStContext());
        } catch (err) {
            ms.isMemoryWriteBusy = false;
            modalEpisodic.setBusy?.(false);
            if (!ms.isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                const failMsg = `Delete memory failed: ${err?.message || 'Unknown error'}`;
                modalEpisodic.setStatus?.(failMsg, 'error');
                notifyToast('error', failMsg);
            }
        } finally {
            if (ms.isMemoryWriteBusy) {
                ms.isMemoryWriteBusy = false;
                modalEpisodic.setBusy?.(false);
            }
            syncModalEpisodicActionButtons();
        }
    }

    function syncWorkspaceTabsVisibility(enabledOverride = undefined) {
        const live = getSettings();
        const episodicOn = enabledOverride !== undefined ? Boolean(enabledOverride) : Boolean(live.enableEpisodicMemory);
        const showTabs = Boolean(canUseEpisodicMemory() && (episodicOn || session.openEpisodicInspector));
        setWorkspaceTabsVisible?.(showTabs);
        if (!showTabs && ms.currentWorkspace !== 'lore') {
            ms.currentWorkspace = 'lore';
            setActiveWorkspace?.('lore');
        }
    }

    function applyWorkspaceSwitch(nextWorkspace, { focusTab = false, refreshMemory = true } = {}) {
        const target = (nextWorkspace === 'memory' && canUseEpisodicMemory()) ? 'memory' : 'lore';
        uiHooks.hideTooltip?.();
        vaultActionsMenu?.close?.({ restoreFocus: false });
        autocomplete?.close?.({ restoreFocus: false });
        modalEpisodic?.memoryAutocomplete?.close?.({ restoreFocus: false });
        session.closeConfirmBar({ restoreFocus: false });
        ms.currentWorkspace = target;
        setActiveWorkspace?.(target);
        if (focusTab) {
            (target === 'memory' ? memoryTabBtn : loreTabBtn)?.focus?.();
        }
        if (target === 'memory' && refreshMemory) {
            void refreshModalEpisodicInspector();
        }
    }

    function requestWorkspaceSwitch(nextWorkspace, { focusTab = false, returnFocusTo = null } = {}) {
        const target = (nextWorkspace === 'memory' && canUseEpisodicMemory()) ? 'memory' : 'lore';
        if (target === ms.currentWorkspace) return;
        if (session.isWorkspaceDirty()) {
            session.openUnsavedGuard({
                workspace: ms.currentWorkspace,
                returnFocusTo: returnFocusTo || (target === 'memory' ? memoryTabBtn : loreTabBtn),
                onProceed: () => applyWorkspaceSwitch(target, { focusTab }),
            });
            return;
        }
        applyWorkspaceSwitch(target, { focusTab });
    }

    function syncModalEpisodicActionButtons() {
        if (!modalEpisodic) return;
        const live = getSettings();
        const shouldDisable = Boolean(
            ms.isModalClosed
            || uiState.extensionDisabled
            || uiState.isConsolidationRunning
            || uiState.isEpisodicBackfillRunning
            || ms.isMemoryWriteBusy
            || !isRavenVaultActiveForContext(getStContext(), live)
            || !live.enableEpisodicMemory,
        );
        for (const btn of [
            modalEpisodic.consolidateBtnEl,
            modalEpisodic.backfillBtnEl,
            modalEpisodic.refreshBtnEl,
            modalEpisodic.newMemoryBtnEl,
            modalEpisodic.saveBtnEl,
            modalEpisodic.editorSupersedeBtnEl,
            modalEpisodic.deleteBtnEl,
        ]) {
            if (!btn) continue;
            if ('disabled' in btn) btn.disabled = shouldDisable;
            btn.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
            btn.classList?.toggle?.('is-disabled', shouldDisable);
            btn.classList?.toggle?.('ravenvault-btn-disabled', shouldDisable);
        }
        if (modalEpisodic.modeSelectEl && 'disabled' in modalEpisodic.modeSelectEl) {
            modalEpisodic.modeSelectEl.disabled = shouldDisable;
            modalEpisodic.modeSelectEl.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
        }
    }

    async function refreshModalEpisodicInspector({
        statusText: overrideStatusText = '',
        statusTone: overrideStatusTone = 'neutral',
        selectEdgeId = '',
        chatChanged = false,
    } = {}) {
        const liveSettings = getSettings();
        if (ms.isModalClosed || !modalEpisodic) {
            return;
        }
        // C2: On CHAT_CHANGED, ALWAYS clear stale inspected state, dirty drafts from the previous chat,
        // and the tab count badge BEFORE the L7 World-Lore early return (0 network calls on World Lore!).
        if (chatChanged) {
            ms.episodicInspectSeq += 1;
            ms.inspectedChatKey = '';
            ms.activeMemoriesList = [];
            ms.supersededMemoriesList = [];
            setMemoryTabCount?.(-1);
            modalEpisodic.memoryAutocomplete?.close?.({ restoreFocus: false });
            modalEpisodic.closeBackfillConfirm?.({ restoreFocus: false });
            if (ms.pendingConfirmAction?.mode === 'delete-memory' || (ms.pendingConfirmAction?.mode === 'unsaved-guard' && ms.pendingConfirmAction?.workspace === 'memory')) {
                session.closeConfirmBar();
            }
            resetMemoryEditorState();
        }
        syncModalEpisodicActionButtons();
        const activeCtx = getStContext();
        const charDisabled = isRavenVaultDisabledForContext(activeCtx, liveSettings);
        if (!liveSettings.enabled || charDisabled || !liveSettings.enableEpisodicMemory) {
            ms.episodicInspectSeq += 1;
            ms.inspectedChatKey = '';
            ms.activeMemoriesList = [];
            ms.supersededMemoriesList = [];
            setMemoryTabCount?.(-1);
            resetMemoryEditorState();
            modalEpisodic.render({
                stats: null,
                activeEdges: [],
                supersededEdges: [],
                storyArcs: [],
                causalChains: {},
                preflight: { visible: false },
                statusText: !liveSettings.enabled
                    ? 'Episodic memory paused.'
                    : (charDisabled ? 'RavenVault is turned off for this character.' : 'Episodic chat memory is disabled.'),
                statusTone: 'neutral',
                emptyText: !liveSettings.enabled
                    ? 'RavenVault is paused. Enable RavenVault to inspect this chat timeline.'
                    : (charDisabled
                        ? 'RavenVault is turned off for this character. Toggle the bird icon on the character sheet to inspect this chat timeline.'
                        : 'Enable Episodic Chat Memory in the RavenVault drawer to track scene facts.'),
            });
            return;
        }
        // L7: Never fetch /episodic/inspect while on World Lore tab!
        if (ms.currentWorkspace !== 'memory') {
            return;
        }
        const reqSeq = ++ms.episodicInspectSeq;
        const ctx = getStContext();
        const lineage = extractChatLineageAndPresence(ctx);
        if (!hasActiveChatLineage(lineage)) {
            ms.inspectedChatKey = '';
            ms.activeMemoriesList = [];
            ms.supersededMemoriesList = [];
            setMemoryTabCount?.(-1);
            resetMemoryEditorState();
            modalEpisodic.render({
                stats: null,
                activeEdges: [],
                supersededEdges: [],
                storyArcs: [],
                causalChains: {},
                preflight: { visible: false },
                statusText: 'Open a chat to inspect its episodic timeline.',
                statusTone: 'neutral',
            });
            return;
        }
        const reqChatKey = getChatLineageKey(lineage);
        const switchedChat = Boolean(chatChanged || (ms.inspectedChatKey && ms.inspectedChatKey !== reqChatKey));
        if (switchedChat) {
            modalEpisodic.memoryAutocomplete?.close?.({ restoreFocus: false });
            modalEpisodic.closeBackfillConfirm?.({ restoreFocus: false });
            resetMemoryEditorState();
        }
        if (!overrideStatusText) {
            modalEpisodic.setStatus('Loading episodic timeline...', 'neutral');
        }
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
                    includeCausalChains: true,
                }),
            });
            if (ms.isModalClosed || reqSeq !== ms.episodicInspectSeq) return;
            if (getCurrentEpisodicChatKey() !== reqChatKey) return;
            if (!resp?.ok) {
                const rawText = await resp.text().catch(() => '');
                if (ms.isModalClosed || reqSeq !== ms.episodicInspectSeq || getCurrentEpisodicChatKey() !== reqChatKey) {
                    return;
                }
                modalEpisodic.setPreflight?.({ visible: false });
                modalEpisodic.setStatus(
                    formatPluginHttpError(resp?.status, rawText, {
                        endpoint: '/episodic/inspect',
                        pluginConnected: uiState.serverPluginAvailable,
                    }),
                    'warning',
                );
                return;
            }
            const data = await resp.json();
            if (ms.isModalClosed || reqSeq !== ms.episodicInspectSeq) return;
            if (getCurrentEpisodicChatKey() !== reqChatKey) return;
            const effectiveStatusText = overrideStatusText || (switchedChat ? 'Active chat changed \u2014 loaded new chat timeline.' : '');
            ms.inspectedChatKey = reqChatKey;
            ms.activeMemoriesList = Array.isArray(data?.activeEdges) ? data.activeEdges : [];
            ms.supersededMemoriesList = Array.isArray(data?.supersededEdges) ? data.supersededEdges : [];
            const liveCtxNow = getStContext() || ctx;
            const liveSettingsNow = getSettings();
            const plan = computeEpisodicBackfillPlan(liveCtxNow?.chat, data?.stats ?? null, {
                windowSize: liveSettingsNow.episodicWindowSize,
            });
            uiState.cachedEpisodicInspectStats = { chatKey: reqChatKey, stats: data?.stats ?? null };
            uiState.cachedEpisodicBackfillPlan = { chatKey: reqChatKey, plan };
            setMemoryTabCount?.(Number(data?.stats?.activeEdges ?? ms.activeMemoriesList.length));
            syncDrawerEpisodicPreflightUi(plan);
            modalEpisodic.render({
                stats: data?.stats ?? null,
                activeEdges: ms.activeMemoriesList,
                supersededEdges: ms.supersededMemoriesList,
                storyArcs: Array.isArray(data?.storyArcs) ? data.storyArcs : [],
                causalChains: (data?.causalChains && typeof data?.causalChains === 'object') ? data.causalChains : {},
                preflight: buildPreflightViewModel(plan),
                ...(effectiveStatusText ? { statusText: effectiveStatusText, statusTone: overrideStatusTone } : {}),
            });

            // Re-sync selected memory editor cleanly when not dirty (H2: never diverge molecules.js selectedEdgeId from loadedMemoryEdgeId)
            const targetId = switchedChat ? '' : String(selectEdgeId || ms.loadedMemoryEdgeId || '').trim();
            if (switchedChat || !isMemoryDirty()) {
                if (targetId) {
                    const foundActive = ms.activeMemoriesList.find(e => String(e?.edgeId ?? e?.edge_id ?? '') === targetId);
                    const foundSup = !foundActive
                        ? ms.supersededMemoriesList.find(e => String(e?.edgeId ?? e?.edge_id ?? '') === targetId)
                        : null;
                    if (foundActive) {
                        loadMemoryEdgeIntoEditor(foundActive, { isSuperseded: false });
                    } else if (foundSup) {
                        loadMemoryEdgeIntoEditor(foundSup, { isSuperseded: true });
                    } else if (ms.loadedMemoryEdgeId) {
                        resetMemoryEditorState();
                    }
                } else {
                    resetMemoryEditorState();
                }
            } else {
                modalEpisodic.setSelectedEdgeId?.(ms.loadedMemoryEdgeId);
            }
        } catch (err) {
            if (!ms.isModalClosed && reqSeq === ms.episodicInspectSeq && getCurrentEpisodicChatKey() === reqChatKey) {
                modalEpisodic.setPreflight?.({ visible: false });
                modalEpisodic.setStatus(`Timeline inspect failed: ${err?.message || 'Unknown error'}`, 'error');
            }
        }
    }

    function bindEvents() {
        loreTabBtn?.addEventListener?.('click', () => requestWorkspaceSwitch('lore', { returnFocusTo: loreTabBtn }));
        memoryTabBtn?.addEventListener?.('click', () => requestWorkspaceSwitch('memory', { returnFocusTo: memoryTabBtn }));
        workspaceTabsEl?.addEventListener?.('keydown', (ev) => {
            const k = String(ev?.key ?? '');
            if (k === 'ArrowRight' || k === 'ArrowLeft') {
                ev?.preventDefault?.();
                const next = ms.currentWorkspace === 'lore' ? 'memory' : 'lore';
                requestWorkspaceSwitch(next, { focusTab: true });
            } else if (k === 'Home') {
                ev?.preventDefault?.();
                requestWorkspaceSwitch('lore', { focusTab: true });
            } else if (k === 'End') {
                ev?.preventDefault?.();
                requestWorkspaceSwitch('memory', { focusTab: true });
            }
        });

        if (modalEpisodic) {
            modalEpisodic.memoryAutocomplete?.setOnSelect?.((item, ctxInfo) => {
                applyMemoryAutocompleteItem(item, ctxInfo);
            });
            syncWorkspaceTabsVisibility(session.settings.enableEpisodicMemory);
            if (uiState.cachedEpisodicInspectStats?.chatKey === getCurrentEpisodicChatKey() && uiState.cachedEpisodicInspectStats?.stats) {
                setMemoryTabCount?.(Number(uiState.cachedEpisodicInspectStats.stats.activeEdges ?? 0));
            }
            setActiveWorkspace?.(ms.currentWorkspace);
            resetMemoryEditorState();

            if (modalEpisodic.modeSelectEl) {
                modalEpisodic.modeSelectEl.value = session.settings.episodicConsolidationMode;
                modalEpisodic.modeSelectEl.addEventListener?.('change', () => {
                    const liveSettings = getSettings();
                    const rawMode = String(modalEpisodic.modeSelectEl.value ?? '').trim().toLowerCase();
                    liveSettings.episodicConsolidationMode = ALLOWED_CONSOLIDATION_MODES.has(rawMode)
                        ? rawMode
                        : getDefaultSettings().episodicConsolidationMode;
                    stBridge.saveSettingsDebounced();
                });
            }
            modalEpisodic.setHandlers?.({
                onRefresh: () => {
                    void refreshModalEpisodicInspector();
                },
                onSelectEdge: (edgeId, edgeObj, ev) => {
                    if (!edgeId || edgeId === ms.loadedMemoryEdgeId) return;
                    const proceed = () => loadMemoryEdgeIntoEditor(edgeObj, { isSuperseded: Boolean(edgeObj?._isSuperseded) });
                    if (isMemoryDirty()) {
                        session.openUnsavedGuard({
                            workspace: 'memory',
                            returnFocusTo: ev?.currentTarget || modalEpisodic.factInputEl,
                            onProceed: proceed,
                        });
                        return;
                    }
                    proceed();
                },
                onNewMemory: (ev) => {
                    const proceed = () => resetMemoryEditorState({ focusFact: true });
                    if (isMemoryDirty()) {
                        session.openUnsavedGuard({
                            workspace: 'memory',
                            returnFocusTo: ev?.currentTarget || modalEpisodic.newMemoryBtnEl,
                            onProceed: proceed,
                        });
                        return;
                    }
                    proceed();
                },
                onSaveMemory: () => {
                    void saveActiveMemory();
                },
                onDeleteMemory: (edgeId, edgeObj, ev) => {
                    if (!edgeId || ms.isMemoryWriteBusy || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
                    const previewText = String(edgeObj?.factText ?? edgeObj?.fact_text ?? '').trim();
                    const shortLabel = previewText.length > 64 ? `${previewText.slice(0, 61)}...` : (previewText || edgeId);
                    session.openDeleteConfirm({
                        type: 'delete-memory',
                        message: `Permanently delete memory "${shortLabel}" from this chat branch?`,
                        returnFocusTo: ev?.currentTarget || modalEpisodic.deleteBtnEl,
                        onConfirm: async () => {
                            session.closeConfirmBar();
                            await executeDeleteMemoryEdge(edgeId);
                        },
                    });
                },
                onRestore: (edgeId, _edgeObj, ev) => {
                    if (!edgeId || ms.isMemoryWriteBusy || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
                    const isTargetLoadedEdge = Boolean(ms.loadedMemoryEdgeId && edgeId === ms.loadedMemoryEdgeId);
                    const proceedWith = (targetId) => {
                        if (!targetId) return;
                        void runRestoreMemoryEdge(targetId);
                    };
                    if (isMemoryDirty()) {
                        session.openUnsavedGuard({
                            workspace: 'memory',
                            returnFocusTo: ev?.currentTarget || modalEpisodic.editorSupersedeBtnEl,
                            onProceed: () => {
                                const resolvedTargetId = (isTargetLoadedEdge && ms.loadedMemoryEdgeId) ? ms.loadedMemoryEdgeId : edgeId;
                                if (!isTargetLoadedEdge) {
                                    const stillExists = ms.activeMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId)
                                        || ms.supersededMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId);
                                    if (!stillExists) {
                                        const msg = 'Timeline updated after save \u2014 please select the memory again.';
                                        modalEpisodic.setStatus?.(msg, 'neutral');
                                        notifyToast('info', msg);
                                        return;
                                    }
                                }
                                proceedWith(resolvedTargetId);
                            },
                        });
                        return;
                    }
                    proceedWith(edgeId);
                },
                onOpenInLore: (entityName, ev) => {
                    const matched = findVaultNoteMatchForEntity(entityName);
                    if (!matched?.rel_path) return;
                    const jumpToNote = async () => {
                        applyWorkspaceSwitch('lore', { refreshMemory: false });
                        await session.editor.loadNoteIntoEditor(matched.rel_path, { preferredModeOverride: 'read' });
                    };
                    if (isMemoryDirty()) {
                        session.openUnsavedGuard({
                            workspace: 'memory',
                            returnFocusTo: ev?.currentTarget || modalEpisodic.openLoreBtnEl,
                            onProceed: jumpToNote,
                        });
                        return;
                    }
                    void jumpToNote();
                },
                onEditorInput: (reason) => {
                    if (reason === 'visibility-changed') {
                        const draft = modalEpisodic.getMemoryDraft?.();
                        if (draft?.visibility === 'scene_local' && (!draft.knownBy || draft.knownBy.length === 0)) {
                            const lineage = extractChatLineageAndPresence(getStContext());
                            const present = Array.isArray(lineage.presentCharacters) ? lineage.presentCharacters : [];
                            if (present.length > 0) {
                                modalEpisodic.knownByEditor?.setValues?.(present);
                                modalEpisodic.syncVisibilityUi?.();
                            }
                        }
                    }
                    if (reason === 'subject-changed') {
                        syncMemoryOpenInLoreButton();
                    }
                    syncMemoryDirtyUi();
                },
                onKnownByQuery: (q, inputEl) => openMemoryAutocomplete(inputEl, q, 'knownBy'),
                onKnownByKeydown: (ev, inputEl) => handleMemoryAutocompleteKeydown(ev, inputEl),
                onKnownByBlur: (_ev, inputEl) => {
                    const ac = modalEpisodic?.memoryAutocomplete;
                    if (!ac?.isOpen?.() || ac.getAnchorInput?.() !== inputEl) return;
                    setTimeout(() => {
                        if (!ms.isModalClosed && ac.isOpen?.() && ac.getAnchorInput?.() === inputEl) {
                            ac.close({ restoreFocus: false });
                        }
                    }, 120);
                },
                onSubjectQuery: (q, inputEl) => openMemoryAutocomplete(inputEl, q, 'subject'),
                onSubjectKeydown: (ev, inputEl) => handleMemoryAutocompleteKeydown(ev, inputEl),
                onSubjectBlur: (_ev, inputEl) => {
                    const ac = modalEpisodic?.memoryAutocomplete;
                    if (!ac?.isOpen?.() || ac.getAnchorInput?.() !== inputEl) return;
                    setTimeout(() => {
                        if (!ms.isModalClosed && ac.isOpen?.() && ac.getAnchorInput?.() === inputEl) {
                            ac.close({ restoreFocus: false });
                        }
                    }, 120);
                },
                onCancelConsolidate: () => {
                    if (cancelActiveConsolidation()) {
                        modalEpisodic.setStatus('Cancelling Memory Sleep...', 'warning');
                        setDrawerEpisodicStatus('Cancelling Memory Sleep...', 'warning');
                    }
                },
                onBackfill: (ev) => {
                    void promptEpisodicBackfillFromSurface({
                        surface: 'modal',
                        returnFocusTo: ev?.currentTarget || modalEpisodic.backfillBtnEl,
                        openConfirm: (opts) => modalEpisodic.openBackfillConfirm?.(opts),
                        isSurfaceOpen: () => !ms.isModalClosed,
                        setStatus: (msg, state) => {
                            if (!ms.isModalClosed) modalEpisodic.setStatus?.(msg, state);
                            setDrawerEpisodicStatus(msg, state);
                        },
                    });
                },
                onCancelBackfill: () => {
                    if (cancelActiveEpisodicBackfill()) {
                        modalEpisodic.setStatus('Cancelling episodic backfill...', 'warning');
                        setDrawerEpisodicStatus('Cancelling episodic backfill...', 'warning');
                    }
                },
                onConsolidate: async (selectedMode) => {
                    if (uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
                    const entryWarn = getMemorySleepPausedWarning(getSettings());
                    if (entryWarn) {
                        if (!ms.isModalClosed) modalEpisodic.setStatus?.(entryWarn, 'warning');
                        setDrawerEpisodicStatus(entryWarn, 'warning');
                        notifyToast('warning', entryWarn);
                        syncModalEpisodicActionButtons();
                        return;
                    }
                    const expectedChatKey = getCurrentEpisodicChatKey();
                    const isStillTargetChat = () => {
                        const s = getSettings();
                        return Boolean(
                            !uiState.extensionDisabled
                            && isRavenVaultActiveForContext(getStContext(), s)
                            && s.enableEpisodicMemory
                            && (!expectedChatKey || getCurrentEpisodicChatKey() === expectedChatKey),
                        );
                    };
                    const signal = startConsolidateAbortSignal();
                    uiState.isConsolidationRunning = true;
                    uiState.episodicStatusRequestSeq += 1;
                    const targetVaultId = session.browser.modalImportHooks.vaultId;
                    syncConsolidationBusyUi(true, 'Running Memory Sleep on this chat\'s ledger...');
                    try {
                        const data = await runMemorySleepConsolidation({
                            mode: selectedMode || getSettings().episodicConsolidationMode,
                            dryRun: false,
                            vaultId: targetVaultId,
                            onProgress: (msg) => {
                                if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
                            },
                            setStatus: (msg, state) => {
                                if (!isStillTargetChat()) return;
                                if (!ms.isModalClosed) modalEpisodic.setStatus?.(msg, state);
                                setDrawerEpisodicStatus(msg, state);
                            },
                            signal,
                        });
                        if (!data || data.ok === false || data.skipped) {
                            resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                            if (!ms.isModalClosed) {
                                await refreshModalEpisodicInspector();
                            }
                            return;
                        }
                        const updatedFiles = Array.isArray(data?.updatedFiles)
                            ? data.updatedFiles
                            : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
                        const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data);
                        const sameChatNow = isStillTargetChat();
                        if (sameChatNow) {
                            if (!ms.isModalClosed) modalEpisodic.setStatus?.(doneMsg, doneTone);
                            setDrawerEpisodicStatus(doneMsg, doneTone);
                            notifyToast(doneTone === 'warning' ? 'warning' : 'success', doneMsg);
                        } else {
                            resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                        }
                        if (hasModifiedConsolidationPages(data)) {
                            if (!ms.isModalClosed) {
                                await session.browser.reloadModalAll(targetVaultId);
                                if (
                                    !ms.isModalClosed
                                    && ms.loadedRelPath
                                    && !session.editor.isEditorDirty()
                                    && ms.currentNotes.some(n => n?.rel_path === ms.loadedRelPath)
                                ) {
                                    const modifiedSet = new Set(
                                        updatedFiles
                                            .map(f => String(typeof f === 'string' ? f : (f?.relPath ?? f?.rel_path ?? '')).trim())
                                            .filter(Boolean),
                                    );
                                    if (modifiedSet.size === 0 || modifiedSet.has(ms.loadedRelPath)) {
                                        await session.editor.loadNoteIntoEditor(ms.loadedRelPath);
                                    }
                                }
                            } else {
                                await refreshVaultDropdown();
                            }
                        }
                        if (!ms.isModalClosed) {
                            await refreshModalEpisodicInspector(
                                sameChatNow
                                    ? { statusText: doneMsg, statusTone: doneTone }
                                    : {},
                            );
                        }
                        if (sameChatNow) {
                            void refreshEpisodicStatusReadout(getStContext(), {
                                skipPendingBatchRecovery: true,
                                preserveStatusText: doneMsg,
                                preserveStatusState: doneTone,
                            });
                        }
                    } catch (err) {
                        const sameChatNow = isStillTargetChat();
                        if (isAbortError(err)) {
                            if (sameChatNow) {
                                uiState.episodicStatusRequestSeq += 1;
                                const cancelMsg = String(err?.message || '').includes('timeline changed')
                                    ? 'Memory Sleep cancelled: chat timeline changed.'
                                    : 'Memory Sleep cancelled.';
                                if (!ms.isModalClosed) modalEpisodic.setStatus?.(cancelMsg, 'warning');
                                setDrawerEpisodicStatus(cancelMsg, 'warning');
                                notifyToast('info', cancelMsg);
                            } else {
                                resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                                if (!ms.isModalClosed) {
                                    await refreshModalEpisodicInspector();
                                }
                            }
                        } else if (sameChatNow) {
                            uiState.episodicStatusRequestSeq += 1;
                            const failMsg = `Memory Sleep failed: ${err?.message || 'Unknown error'}`;
                            if (!ms.isModalClosed) modalEpisodic.setStatus?.(failMsg, 'error');
                            setDrawerEpisodicStatus(failMsg, 'error');
                            notifyToast('error', failMsg);
                        } else {
                            resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                            if (!ms.isModalClosed) {
                                await refreshModalEpisodicInspector();
                            }
                        }
                    } finally {
                        clearConsolidateAbortSignal(signal);
                        uiState.isConsolidationRunning = false;
                        syncConsolidationBusyUi(false);
                        syncModalEpisodicActionButtons();
                    }
                },
                onSupersede: async (edgeId, _edgeObj, ev) => {
                    if (!edgeId || ms.isMemoryWriteBusy || uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
                    const isTargetLoadedEdge = Boolean(ms.loadedMemoryEdgeId && edgeId === ms.loadedMemoryEdgeId);
                    const executeSupersede = async (targetEdgeId) => {
                        if (!targetEdgeId) return;
                        const pauseErr = getEpisodicWorkspaceWriteError();
                        if (pauseErr) {
                            modalEpisodic.setStatus?.(pauseErr, 'warning');
                            notifyToast('warning', pauseErr);
                            return;
                        }
                        const ctx = getStContext();
                        const lineage = extractChatLineageAndPresence(ctx);
                        if (!hasActiveChatLineage(lineage)) return;
                        const activeChatKey = getChatLineageKey(lineage);
                        if (!ms.inspectedChatKey || activeChatKey !== ms.inspectedChatKey) {
                            modalEpisodic.setStatus?.('Active chat changed — reloading timeline...', 'warning');
                            void refreshModalEpisodicInspector();
                            return;
                        }
                        const reqSeq = ++ms.memoryWriteSeq;
                        ms.isMemoryWriteBusy = true;
                        modalEpisodic.setBusy?.(true, 'Marking fact as superseded...', { operation: 'memory-write' });
                        try {
                            const resp = await fetch(`${PLUGIN_BASE}/episodic/edge/supersede`, {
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
                                    messageHashes: lineage.messageHashes,
                                    edgeId: targetEdgeId,
                                    sourceMesId: Math.max(0, lineage.headMesId),
                                    sourceSwipeId: lineage.activeSwipes[lineage.headMesId] ?? 0,
                                    supersededAtTick: lineage.currentTick,
                                    reason: 'manual',
                                }),
                            });
                            if (!resp?.ok) {
                                const rawText = await resp.text().catch(() => '');
                                throw new Error(formatPluginHttpError(resp?.status, rawText, {
                                    endpoint: '/episodic/edge/supersede',
                                    pluginConnected: uiState.serverPluginAvailable,
                                }));
                            }
                            if (ms.isModalClosed || reqSeq !== ms.memoryWriteSeq || getCurrentEpisodicChatKey() !== activeChatKey) return;
                            ms.isMemoryWriteBusy = false;
                            modalEpisodic.setBusy?.(false);
                            notifyToast('info', 'Marked episodic fact as superseded.');
                            await refreshModalEpisodicInspector({
                                selectEdgeId: ms.loadedMemoryEdgeId === targetEdgeId ? targetEdgeId : ms.loadedMemoryEdgeId,
                            });
                            void refreshEpisodicStatusReadout(getStContext());
                        } catch (err) {
                            ms.isMemoryWriteBusy = false;
                            modalEpisodic.setBusy?.(false);
                            if (!ms.isModalClosed && getCurrentEpisodicChatKey() === activeChatKey) {
                                const failMsg = `Supersede failed: ${err?.message || 'Unknown error'}`;
                                modalEpisodic.setStatus?.(failMsg, 'error');
                                notifyToast('error', failMsg);
                            }
                        } finally {
                            if (ms.isMemoryWriteBusy) {
                                ms.isMemoryWriteBusy = false;
                                modalEpisodic.setBusy?.(false);
                            }
                            syncModalEpisodicActionButtons();
                        }
                    };
                    if (isMemoryDirty()) {
                        session.openUnsavedGuard({
                            workspace: 'memory',
                            returnFocusTo: ev?.currentTarget || modalEpisodic.editorSupersedeBtnEl,
                            onProceed: () => {
                                const resolvedTargetId = (isTargetLoadedEdge && ms.loadedMemoryEdgeId) ? ms.loadedMemoryEdgeId : edgeId;
                                if (!isTargetLoadedEdge) {
                                    const stillExists = ms.activeMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId)
                                        || ms.supersededMemoriesList.some(e => String(e?.edgeId ?? e?.edge_id ?? '') === resolvedTargetId);
                                    if (!stillExists) {
                                        const msg = 'Timeline updated after save \u2014 please select the memory again.';
                                        modalEpisodic.setStatus?.(msg, 'neutral');
                                        notifyToast('info', msg);
                                        return;
                                    }
                                }
                                void executeSupersede(resolvedTargetId);
                            },
                        });
                        return;
                    }
                    await executeSupersede(edgeId);
                },
            });
            uiState.activeModalEpisodicRefresh = (opts) => refreshModalEpisodicInspector(opts);
            uiState.activeModalEpisodicSectionSync = (enabledFlag) => {
                if (ms.isModalClosed) return;
                syncWorkspaceTabsVisibility(enabledFlag);
                syncModalEpisodicActionButtons();
                if (ms.currentWorkspace === 'memory') {
                    void refreshModalEpisodicInspector();
                }
            };
            uiState.activeModalEpisodicPreflightSync = (vm) => {
                if (ms.isModalClosed) return;
                modalEpisodic.setPreflight?.(vm);
            };
            uiState.activeModalEpisodicBusySync = (busy, msg, opts) => {
                modalEpisodic.setBusy?.(busy, msg, opts);
                syncModalEpisodicActionButtons();
            };
            syncModalEpisodicActionButtons();
            if (uiState.cachedEpisodicBackfillPlan?.chatKey === getCurrentEpisodicChatKey()) {
                modalEpisodic.setPreflight?.(buildPreflightViewModel(uiState.cachedEpisodicBackfillPlan.plan));
            }
            if (uiState.isEpisodicBackfillRunning) {
                modalEpisodic.setBusy?.(true, uiState.activeBackfillBusyMessage || 'Backfilling earlier messages...', { operation: 'backfill' });
            } else if (uiState.isConsolidationRunning) {
                modalEpisodic.setBusy?.(true, uiState.activeConsolidationBusyMessage || 'Running Memory Sleep...', { operation: 'consolidate' });
            }
        }
    }

    return {
        serializeMemoryDraft,
        isMemoryDirty,
        syncMemoryDirtyUi,
        findVaultNoteMatchForEntity,
        syncMemoryOpenInLoreButton,
        collectMemoryEntityCandidates,
        applyMemoryAutocompleteItem,
        openMemoryAutocomplete,
        handleMemoryAutocompleteKeydown,
        resetMemoryEditorState,
        loadMemoryEdgeIntoEditor,
        discardMemoryDraftChanges,
        getEpisodicWorkspaceWriteError,
        saveActiveMemory,
        runRestoreMemoryEdge,
        executeDeleteMemoryEdge,
        syncWorkspaceTabsVisibility,
        applyWorkspaceSwitch,
        requestWorkspaceSwitch,
        syncModalEpisodicActionButtons,
        refreshModalEpisodicInspector,
        bindEvents,
    };
}

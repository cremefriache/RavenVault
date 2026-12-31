/**
 * RavenVault UI: Modal World-Lore left-pane browser, search, indexing poll, and import/compiler tools (Layer 5a).
 */
import {
    createButton,
    createEmptyStateCard,
    createNoteRow,
    createStatusLine,
    getNotePinTooltip,
    inspectMarkdownNoteClient,
    setStatusLineState,
} from '../molecules.js';
import { runStActiveStructuredGeneration } from './structured-gen.js';
import {
    compileDocumentFiles,
    evaluateCompilerReadiness,
    importActiveBoundWorldInfo,
    importLorebookFiles,
    importMarkdownFiles,
    importObsidianFolderFiles,
    refreshCompilerUi,
    runSingleDocumentCompilation,
    runTwoNoteMerge,
    setCompilerStatusAll,
    testCustomCompilerEndpoint,
} from './compiler-controller.js';
import {
    applyModelStatusToDrawer,
    refreshDrawerPinnedSummary,
    refreshVaultDropdown,
    scheduleModelStatusPoll,
    setStatusElementState,
    syncPinnedContextNoticeEl,
} from './drawer-sync.js';
import {
    formatPluginHttpError,
    getEffectiveExternalPath,
    getEmbedderPayload,
    getLiveMaxContext,
    getSettings,
    getTargetWriteVaultId,
} from './settings-tiers.js';
import { getDefaultSettings, getStContext, stBridge } from './st-bridge.js';
import {
    cancelActiveCompaction,
    cancelActiveCompilation,
    clearCompactAbortSignal,
    clearCompilerAbortSignal,
    clearElementChildren,
    notifyToast,
    setElementHidden,
    startCompactAbortSignal,
    startCompilerAbortSignal,
    uiHooks,
    uiState,
} from './state.js';
import {
    ALLOWED_COMPILER_SOURCES,
    ALLOWED_MODAL_SORT_ORDERS,
    CANONICAL_NOTE_CATEGORIES,
    classifyNoteCategory,
    filterAndSortVaultNotes,
    formatModelStatusMessage,
    isAbortError,
    LARGE_VAULT_FILTER_DEBOUNCE_THRESHOLD,
    naturalCompare,
    NOTE_LIST_RENDER_CAP,
    PLUGIN_BASE,
} from './text-utils.js';

export function createModalBrowserController(session) {
    const ms = session.state;
    const {
        vaultSelect,
        vaultActionsMenu,
        indexingStatusEl,
        modalPinnedNoticeEl,
        modalIngest,
        modalCompiler,
        modalCompact,
        setModalActivity,
        filterInput,
        filterClearBtn,
        typeFilterSelect,
        stateFilterSelect,
        sortSelect,
        notesCountEl,
        resetFiltersBtn,
        notesListEl,
        notePathInput,
        newNoteBtn,
        duplicateNoteBtn,
        transferNoteBtn,
        propsPanel,
        bodyEditorEl,
        noteContentEl,
        autocomplete,
        modalImportMdInput,
        modalImportFolderInput,
        modalImportLorebookInput,
        modalImportActiveWiBtn,
        modalCompilerSourceSelect,
        modalCompilerUrlInput,
        modalTestCompilerBtn,
        modalCompileDocLabel,
        modalCompileDocInput,
        modalCancelCompileBtn,
        modalCompileActiveNoteBtn,
        modalMergeTargetSelect,
        modalMergeNoteBtn,
        makeNode,
    } = session.dom;

    function stopIndexingPoll({ handoffModelPoll = false } = {}) {
        ms.indexingPollSeq += 1;
        uiState.isModalIndexingPolling = false;
        if (ms.indexingPollTimer) {
            clearTimeout(ms.indexingPollTimer);
            ms.indexingPollTimer = null;
        }
        if (
            handoffModelPoll
            && uiState.activeModelStatus?.active
            && !uiState.extensionDisabled
            && !uiState.modelStatusPollTimer
            && uiState.modelStatusPollInFlightToken === null
        ) {
            scheduleModelStatusPoll({ delayMs: 1000, allowToast: true });
        }
    }

    function scheduleIndexingPoll(polledVaultId, { pollMs = 1500 } = {}) {
        stopIndexingPoll();
        if (ms.isModalClosed || !polledVaultId || polledVaultId === 'none') return;
        const pollSeq = ms.indexingPollSeq;
        uiState.isModalIndexingPolling = true;
        ms.indexingPollTimer = setTimeout(async () => {
            ms.indexingPollTimer = null;
            if (ms.isModalClosed || pollSeq !== ms.indexingPollSeq || polledVaultId !== ms.currentVaultId) {
                return;
            }
            try {
                const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: stBridge.getRequestHeaders() });
                if (ms.isModalClosed || pollSeq !== ms.indexingPollSeq || polledVaultId !== ms.currentVaultId) {
                    return;
                }
                if (!resp?.ok) {
                    syncIndexingProgressUi(null, null, { handoffModelPoll: true });
                    return;
                }
                const data = await resp.json();
                if (ms.isModalClosed || pollSeq !== ms.indexingPollSeq || polledVaultId !== ms.currentVaultId) {
                    return;
                }
                const progress = data?.indexingProgress?.[polledVaultId] ?? null;
                const modelStatus = data?.modelStatus ?? null;
                applyModelStatusToDrawer(modelStatus, { allowToast: true });
                syncIndexingProgressUi(progress, modelStatus);
            } catch {
                if (!ms.isModalClosed && pollSeq === ms.indexingPollSeq && polledVaultId === ms.currentVaultId) {
                    syncIndexingProgressUi(null, null, { handoffModelPoll: true });
                }
            }
        }, pollMs);
    }

    function syncIndexingProgressUi(progress, modelStatus = null, { handoffModelPoll = false } = {}) {
        const modelMsg = formatModelStatusMessage(modelStatus);
        const isModelActive = Boolean(modelStatus?.active === true && modelMsg) && !ms.isModalClosed;
        if (isModelActive) {
            if (indexingStatusEl) {
                setStatusElementState(indexingStatusEl, modelMsg, 'accent');
                setElementHidden(indexingStatusEl, false);
            }
            scheduleIndexingPoll(ms.currentVaultId, { pollMs: 1000 });
            return;
        }
        const total = Math.max(0, Math.floor(Number(progress?.totalSections ?? 0) || 0));
        const pending = Math.max(0, Math.floor(Number(progress?.pendingSections ?? 0) || 0));
        const isIndexing = Boolean(progress?.indexing) && pending > 0 && total > 0 && !ms.isModalClosed;
        if (!isIndexing) {
            stopIndexingPoll({ handoffModelPoll });
            if (indexingStatusEl) {
                setStatusElementState(indexingStatusEl, '', 'accent');
                setElementHidden(indexingStatusEl, true);
            }
            return;
        }
        const done = Math.max(0, total - pending);
        if (indexingStatusEl) {
            setStatusElementState(indexingStatusEl, `Indexing vectors (${done}/${total})...`, 'accent');
            setElementHidden(indexingStatusEl, false);
        }
        scheduleIndexingPoll(ms.currentVaultId);
    }

    function syncActiveNoteRowHighlight() {
        if (!notesListEl) return;
        const rawRows = typeof notesListEl.querySelectorAll === 'function'
            ? notesListEl.querySelectorAll('.ravenvault-note-row')
            : (notesListEl.children ?? []);
        const rows = Array.isArray(rawRows) || (rawRows && typeof rawRows[Symbol.iterator] === 'function')
            ? rawRows
            : [];
        for (const row of rows) {
            if (!row) continue;
            const rowPath = String(
                row.getAttribute?.('data-rel-path')
                ?? row.dataset?.relPath
                ?? '',
            );
            const isActive = Boolean(ms.loadedRelPath && rowPath === ms.loadedRelPath);
            row.classList?.toggle?.('is-active', isActive);
            const selectEl = typeof row.querySelector === 'function'
                ? row.querySelector('.ravenvault-note-select')
                : (Array.isArray(row.children)
                    ? row.children.find(c => String(c?.className ?? '').includes('ravenvault-note-select'))
                    : null);
            if (selectEl) {
                if (isActive) {
                    selectEl.setAttribute?.('aria-current', 'true');
                } else {
                    selectEl.removeAttribute?.('aria-current');
                }
            }
        }
    }

    if (sortSelect) {
        sortSelect.value = ms.activeSortOrder;
    }

    function cancelPendingBodySearch() {
        if (ms.bodySearchTimer) {
            clearTimeout(ms.bodySearchTimer);
            ms.bodySearchTimer = null;
        }
        if (ms.bodySearchAbortController) {
            try {
                ms.bodySearchAbortController.abort();
            } catch {
                // Ignore abort errors.
            }
            ms.bodySearchAbortController = null;
        }
    }

    function scheduleBodySearch(rawQuery) {
        cancelPendingBodySearch();
        const q = String(rawQuery ?? '').trim();
        if (q.length < 2 || !ms.currentVaultId || ms.currentVaultId === 'none') {
            ms.bodySearchQuery = '';
            ms.bodySearchMatches = new Map();
            return;
        }
        const targetVault = ms.currentVaultId;
        ms.bodySearchTimer = setTimeout(async () => {
            ms.bodySearchTimer = null;
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            ms.bodySearchAbortController = ctrl;
            try {
                const resp = await fetch(`${PLUGIN_BASE}/notes/search`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    ...(ctrl ? { signal: ctrl.signal } : {}),
                    body: JSON.stringify({
                        vaultId: targetVault,
                        query: q,
                        ...getEmbedderPayload(getSettings()),
                    }),
                });
                if (!resp?.ok) return;
                const data = await resp.json();
                if (
                    targetVault !== ms.currentVaultId
                    || String(filterInput?.value ?? '').trim() !== q
                ) {
                    return;
                }
                const nextMap = new Map();
                for (const m of (Array.isArray(data?.matches) ? data.matches : [])) {
                    const rel = String(m?.rel_path ?? '').trim();
                    if (!rel) continue;
                    nextMap.set(rel, {
                        score: Number(m.score ?? 1) || 1,
                        snippet: String(m.snippet ?? ''),
                        headingPath: String(m.heading_path ?? ''),
                    });
                }
                ms.bodySearchQuery = q;
                ms.bodySearchMatches = nextMap;
                renderNotesList();
            } catch (err) {
                if (!isAbortError(err)) {
                    // Non-fatal: client metadata filter still works seamlessly.
                }
            } finally {
                if (ms.bodySearchAbortController === ctrl) {
                    ms.bodySearchAbortController = null;
                }
            }
        }, 110);
    }

    function setModalToolTray(target = null) {
        const openIngest = target === 'ingest';
        const openCompiler = target === 'compiler';
        const openCompact = target === 'compact';
        uiHooks.hideTooltip?.();
        if (modalIngest?.root) {
            setElementHidden(modalIngest.root, !openIngest);
        }
        if (modalIngest?.summaryEl) {
            modalIngest.summaryEl.setAttribute?.('aria-expanded', openIngest ? 'true' : 'false');
            modalIngest.summaryEl.classList?.toggle?.('is-active', openIngest);
        }
        if (modalCompiler?.root) {
            setElementHidden(modalCompiler.root, !openCompiler);
        }
        if (modalCompiler?.summaryEl) {
            modalCompiler.summaryEl.setAttribute?.('aria-expanded', openCompiler ? 'true' : 'false');
            modalCompiler.summaryEl.classList?.toggle?.('is-active', openCompiler);
        }
        if (modalCompact?.root) {
            setElementHidden(modalCompact.root, !openCompact);
        }
        if (modalCompact?.summaryEl) {
            modalCompact.summaryEl.setAttribute?.('aria-expanded', openCompact ? 'true' : 'false');
            modalCompact.summaryEl.classList?.toggle?.('is-active', openCompact);
        }
    }

    function setCompactStatusUi(msg, state = 'neutral', { busy = false } = {}) {
        if (!modalCompact?.statusEl) return;
        setStatusLineState(modalCompact.statusEl, msg, { state, busy });
    }

    function formatCompactStatusMessage(status) {
        if (!status || typeof status !== 'object') {
            return { text: 'Compact cache: unavailable.', state: 'neutral' };
        }
        const total = Math.max(0, Number(status.totalEligibleSections ?? 0) || 0);
        const compacted = Math.max(0, Number(status.compactedSections ?? 0) || 0);
        const stale = Math.max(0, Number(status.staleSections ?? 0) || 0);
        const pct = Number(status.tokenSavingsPct ?? 0) || 0;
        if (total === 0) {
            return { text: 'No eligible sections yet (>= 80 tokens, non-pinned).', state: 'neutral' };
        }
        const stalePart = stale > 0 ? ` · ${stale} stale` : '';
        const pctPart = compacted > 0 && pct > 0 ? ` (~${pct}% smaller)` : '';
        return {
            text: `Cached: ${compacted} / ${total} eligible section(s)${pctPart}${stalePart}.`,
            state: compacted === total && stale === 0 ? 'success' : 'neutral',
        };
    }

    function syncCompactControlsBusy(busy) {
        const isBusy = Boolean(busy);
        if (modalCompact?.buildBtnEl) {
            if ('disabled' in modalCompact.buildBtnEl) modalCompact.buildBtnEl.disabled = isBusy;
            modalCompact.buildBtnEl.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
            modalCompact.buildBtnEl.classList?.toggle?.('is-disabled', isBusy);
        }
        if (modalCompact?.clearBtnEl) {
            if ('disabled' in modalCompact.clearBtnEl) modalCompact.clearBtnEl.disabled = isBusy;
            modalCompact.clearBtnEl.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
            modalCompact.clearBtnEl.classList?.toggle?.('is-disabled', isBusy);
        }
        if (modalCompact?.cancelBtnEl) {
            setElementHidden(modalCompact.cancelBtnEl, !isBusy);
        }
    }

    let compactStatusSeq = 0;
    function setCompactStatusUiIfCurrent(targetVaultId, msg, state = 'neutral', opts = {}) {
        if (ms.isModalClosed || (targetVaultId && ms.currentVaultId !== targetVaultId)) return;
        compactStatusSeq += 1;
        setCompactStatusUi(msg, state, opts);
    }

    async function refreshCompactStatus() {
        if (!modalCompact?.statusEl) return;
        const vaultId = ms.currentVaultId && ms.currentVaultId !== 'none' ? ms.currentVaultId : '';
        const externalPath = getEffectiveExternalPath(getSettings());
        if (!vaultId && !externalPath) {
            setCompactStatusUi('Select or create a vault first.', 'neutral');
            return;
        }
        const seq = ++compactStatusSeq;
        try {
            const resp = await fetch(`${PLUGIN_BASE}/compact/status`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify({ vaultId, externalPath }),
            });
            if (seq !== compactStatusSeq || ms.isModalClosed) return;
            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                setCompactStatusUi(formatPluginHttpError(resp.status, errText, { endpoint: '/compact/status' }), 'warning');
                return;
            }
            const data = await resp.json();
            if (seq !== compactStatusSeq || ms.isModalClosed) return;
            const formatted = formatCompactStatusMessage(data);
            setCompactStatusUi(formatted.text, formatted.state);
        } catch (err) {
            if (seq !== compactStatusSeq || ms.isModalClosed) return;
            setCompactStatusUi(err?.message || 'Could not inspect compact cache.', 'warning');
        }
    }

    async function runBuildCompactCache() {
        if (uiState.isCompactingLore) return;
        const vaultId = ms.currentVaultId && ms.currentVaultId !== 'none' ? ms.currentVaultId : '';
        const settings = getSettings();
        const externalPath = getEffectiveExternalPath(settings);
        if (!vaultId && !externalPath) {
            setCompactStatusUi('Select or create a vault first.', 'warning');
            return;
        }
        const readiness = evaluateCompilerReadiness();
        if (!readiness.ready) {
            setCompactStatusUiIfCurrent(
                vaultId,
                settings.compilerSource === 'custom'
                    ? 'Test your custom /v1 endpoint in AI Wiki Builder first.'
                    : "Connect an LLM in SillyTavern's API panel (or switch AI Wiki Builder to Custom /v1).",
                'warning',
            );
            return;
        }
        const signal = startCompactAbortSignal();
        uiState.isCompactingLore = true;
        syncCompactControlsBusy(true);
        try {
            if (settings.compilerSource === 'custom') {
                setCompactStatusUiIfCurrent(vaultId, `Compacting eligible sections in '${vaultId || 'external'}' via custom /v1...`, 'neutral', { busy: true });
                const resp = await fetch(`${PLUGIN_BASE}/compact`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    ...(signal ? { signal } : {}),
                    body: JSON.stringify({
                        vaultId,
                        externalPath,
                        ...getEmbedderPayload(settings),
                        apiBaseUrl: settings.compilerApiUrl || getDefaultSettings().compilerApiUrl,
                    }),
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, errText, {
                        endpoint: '/compact',
                        compilerApiUrl: settings.compilerApiUrl,
                    }));
                }
                const data = await resp.json();
                if (!data?.ok) throw new Error(data?.error || 'Compact cache build failed.');
                const rejCount = Array.isArray(data.rejected) ? data.rejected.length : 0;
                const failCount = Array.isArray(data.failures) ? data.failures.length : 0;
                const summary = formatCompactStatusMessage(data.status);
                setCompactStatusUiIfCurrent(
                    vaultId,
                    `Saved ${data.saved ?? 0} section(s)${rejCount ? ` · ${rejCount} kept raw` : ''}${failCount ? ` · ${failCount} failed` : ''}. ${summary.text}`,
                    failCount > 0 ? 'warning' : 'success',
                );
                return;
            }

            const ctx = getStContext();
            if (typeof ctx?.generateRaw !== 'function') {
                throw new Error('SillyTavern Active API (generateRaw) is unavailable.');
            }
            setCompactStatusUiIfCurrent(vaultId, 'Preparing sections for compaction...', 'neutral', { busy: true });
            const prepResp = await fetch(`${PLUGIN_BASE}/compact/prepare`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                ...(signal ? { signal } : {}),
                body: JSON.stringify({ vaultId, externalPath, ...getEmbedderPayload(settings) }),
            });
            if (!prepResp.ok) {
                const errText = await prepResp.text().catch(() => '');
                throw new Error(formatPluginHttpError(prepResp.status, errText, { endpoint: '/compact/prepare' }));
            }
            const prepData = await prepResp.json();
            if (!prepData?.ok || !Array.isArray(prepData.sections)) {
                throw new Error(prepData?.error || 'Compact prepare failed.');
            }
            const todo = prepData.sections;
            if (todo.length === 0) {
                const summary = formatCompactStatusMessage(prepData.status);
                setCompactStatusUiIfCurrent(vaultId, `Up to date. ${summary.text}`, 'success');
                return;
            }
            const BATCH_SIZE = 5;
            let savedTotal = 0;
            let rejectedTotal = 0;
            let lastStatus = prepData.status;
            const flushItems = async (itemsBatch) => {
                if (itemsBatch.length === 0) return;
                const finResp = await fetch(`${PLUGIN_BASE}/compact/finalize`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    ...(signal ? { signal } : {}),
                    body: JSON.stringify({
                        vaultId,
                        externalPath,
                        ...getEmbedderPayload(settings),
                        modelId: String(ctx?.model ?? '').slice(0, 160),
                        items: itemsBatch,
                    }),
                });
                if (!finResp.ok) {
                    const errText = await finResp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(finResp.status, errText, { endpoint: '/compact/finalize' }));
                }
                const finData = await finResp.json();
                if (!finData?.ok) throw new Error(finData?.error || 'Compact finalize failed.');
                savedTotal += Number(finData.saved ?? 0) || 0;
                rejectedTotal += Array.isArray(finData.rejected) ? finData.rejected.length : 0;
                if (finData.status) lastStatus = finData.status;
            };
            let pending = [];
            for (let i = 0; i < todo.length; i += 1) {
                if (signal?.aborted) break;
                const sec = todo[i];
                setCompactStatusUiIfCurrent(vaultId, `Compacting ${i + 1} / ${todo.length} section(s)...`, 'neutral', { busy: true });
                const reply = await runStActiveStructuredGeneration(ctx, {
                    systemPrompt: prepData.systemPrompt,
                    prompt: sec.userPrompt,
                    responseLength: Math.min(1200, Math.max(512, Math.ceil((sec.tokenEstimate || 160) * 1.25) + 128)),
                    trimNames: false,
                    structuredJson: false,
                });
                if (signal?.aborted) break;
                pending.push({
                    sectionId: sec.sectionId,
                    sourceSha256: sec.sourceSha256,
                    rawLlmOutput: String(reply ?? ''),
                    finishReason: 'stop',
                });
                if (pending.length >= BATCH_SIZE) {
                    const batch = pending;
                    pending = [];
                    await flushItems(batch);
                }
            }
            if (!signal?.aborted && pending.length > 0) {
                await flushItems(pending);
            }
            const summary = formatCompactStatusMessage(lastStatus);
            if (signal?.aborted) {
                setCompactStatusUiIfCurrent(vaultId, `Cancelled (saved ${savedTotal} section(s)). ${summary.text}`, 'warning');
            } else {
                setCompactStatusUiIfCurrent(
                    vaultId,
                    `Saved ${savedTotal} section(s)${rejectedTotal ? ` · ${rejectedTotal} kept raw` : ''}. ${summary.text}`,
                    'success',
                );
            }
        } catch (err) {
            if (isAbortError(err) || signal?.aborted) {
                setCompactStatusUiIfCurrent(vaultId, 'Compaction cancelled. Already saved batches remain cached.', 'warning');
            } else {
                setCompactStatusUiIfCurrent(vaultId, err?.message || 'Compact cache build failed.', 'warning');
            }
        } finally {
            clearCompactAbortSignal(signal);
            uiState.isCompactingLore = false;
            syncCompactControlsBusy(false);
        }
    }

    function syncIngestDisclosureDefault() {
        if (!modalIngest?.root) return;
        if (uiState.isCompilerRunning) {
            setModalToolTray('compiler');
            return;
        }
        if (uiState.isCompactingLore) {
            setModalToolTray('compact');
            return;
        }
        if (
            ms.userToggledIngestDetails
            || (modalCompiler?.root && !modalCompiler.root.hidden)
            || (modalCompact?.root && !modalCompact.root.hidden)
        ) {
            return;
        }
        setModalToolTray(ms.currentNotes.length === 0 ? 'ingest' : null);
    }

    function syncBrowserFilterOptions() {
        const total = ms.currentNotes.length;
        if (typeFilterSelect && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            const countsByCat = new Map();
            const labelsByCat = new Map();
            for (const note of ms.currentNotes) {
                const cat = classifyNoteCategory(note);
                countsByCat.set(cat.key, (countsByCat.get(cat.key) || 0) + 1);
                labelsByCat.set(cat.key, cat.label);
            }

            const orderedEntries = [];
            for (const [canonKey, canonLabel] of CANONICAL_NOTE_CATEGORIES) {
                const c = countsByCat.get(canonKey) || 0;
                if (c > 0 || ms.activeTypeFilter === canonKey) {
                    orderedEntries.push([canonKey, `${canonLabel} (${c})`]);
                }
                countsByCat.delete(canonKey);
            }
            const extraKeys = [...countsByCat.keys()].sort((a, b) =>
                naturalCompare(labelsByCat.get(a) || a, labelsByCat.get(b) || b),
            );
            for (const key of extraKeys) {
                const c = countsByCat.get(key) || 0;
                orderedEntries.push([key, `${labelsByCat.get(key) || key} (${c})`]);
            }
            if (
                ms.activeTypeFilter !== 'all'
                && !orderedEntries.some(([k]) => k === ms.activeTypeFilter)
            ) {
                orderedEntries.push([ms.activeTypeFilter, `${ms.activeTypeFilter} (0)`]);
            }

            clearElementChildren(typeFilterSelect);
            const sink = typeof document.createDocumentFragment === 'function'
                ? document.createDocumentFragment()
                : typeFilterSelect;
            const allLabel = total > 0 ? `All Types (${total})` : 'All Types';
            for (const [val, label] of [['all', allLabel], ...orderedEntries]) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = val;
                opt.textContent = label;
                if (val === ms.activeTypeFilter) opt.selected = true;
                sink.appendChild?.(opt);
            }
            if (sink !== typeFilterSelect) {
                typeFilterSelect.appendChild?.(sink);
            }
            typeFilterSelect.value = ms.activeTypeFilter;
        }

        if (stateFilterSelect && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            let activeCount = 0;
            let pinnedCount = 0;
            let mutedCount = 0;
            let secretCount = 0;
            for (const note of ms.currentNotes) {
                const isMuted = Boolean(note?.disabled) || note?.ragEnabled === false;
                if (isMuted) mutedCount += 1;
                else activeCount += 1;
                if (Boolean(note?.pinned) && !isMuted) pinnedCount += 1;
                if (String(note?.visibility ?? '').trim().toLowerCase() === 'secret') secretCount += 1;
            }
            const stateOptions = total > 0
                ? [
                    ['all', 'All States'],
                    ['active', `Active (${activeCount})`],
                    ['pinned', `Pinned (${pinnedCount})`],
                    ['muted', `Muted (${mutedCount})`],
                    ['secret', `Secret (${secretCount})`],
                ]
                : [
                    ['all', 'All States'],
                    ['active', 'Active'],
                    ['pinned', 'Pinned'],
                    ['muted', 'Muted'],
                    ['secret', 'Secret'],
                ];
            clearElementChildren(stateFilterSelect);
            for (const [val, label] of stateOptions) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = val;
                opt.textContent = label;
                if (val === ms.activeStateFilter) opt.selected = true;
                stateFilterSelect.appendChild?.(opt);
            }
            stateFilterSelect.value = ms.activeStateFilter;
        }
    }

    function resetAllBrowserFilters({ focusSearch = false } = {}) {
        cancelPendingBodySearch();
        ms.bodySearchQuery = '';
        ms.bodySearchMatches = new Map();
        ms.activeTypeFilter = 'all';
        ms.activeStateFilter = 'all';
        ms.showAllNotes = false;
        if (filterInput) filterInput.value = '';
        if (typeFilterSelect) typeFilterSelect.value = 'all';
        if (stateFilterSelect) stateFilterSelect.value = 'all';
        syncBrowserFilterOptions();
        renderNotesList();
        if (focusSearch) {
            filterInput?.focus?.();
        }
    }

    function renderMergeTargetOptions({ force = false } = {}) {
        if (!modalMergeTargetSelect) return;
        const nextKey = `${ms.notesRevision}::${ms.loadedRelPath}`;
        if (!force && nextKey === ms.lastMergeOptionsKey) {
            return;
        }
        ms.lastMergeOptionsKey = nextKey;
        const prevSelected = String(modalMergeTargetSelect.value ?? '').trim();
        clearElementChildren(modalMergeTargetSelect);
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
            modalMergeTargetSelect.value = '';
            return;
        }
        const candidates = (Array.isArray(ms.currentNotes) ? ms.currentNotes : [])
            .filter(n => n?.rel_path && n.rel_path !== ms.loadedRelPath)
            .slice()
            .sort((a, b) => {
                const aMuted = Boolean(a?.disabled) || a?.ragEnabled === false ? 1 : 0;
                const bMuted = Boolean(b?.disabled) || b?.ragEnabled === false ? 1 : 0;
                if (aMuted !== bMuted) return aMuted - bMuted;
                const aLabel = String(a?.title || a?.rel_path || '');
                const bLabel = String(b?.title || b?.rel_path || '');
                return aLabel.localeCompare(bLabel);
            });

        const optionSink = typeof document.createDocumentFragment === 'function'
            ? document.createDocumentFragment()
            : modalMergeTargetSelect;

        const placeholderOpt = document.createElement('option');
        if (placeholderOpt) {
            placeholderOpt.value = '';
            placeholderOpt.textContent = candidates.length === 0
                ? '(No other notes in vault)'
                : '(Select target note...)';
            optionSink.appendChild?.(placeholderOpt);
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
            optionSink.appendChild?.(opt);
        }
        if (optionSink !== modalMergeTargetSelect) {
            modalMergeTargetSelect.appendChild?.(optionSink);
        }
        modalMergeTargetSelect.value = matchedPrev ? prevSelected : '';
    }

    function syncModalCompileActiveNoteUi(readiness = evaluateCompilerReadiness()) {
        const hasSavedNote = Boolean(
            ms.loadedRelPath
            && ms.currentVaultId
            && ms.currentVaultId !== 'none'
            && String(ms.baselineContent ?? '').trim().length > 0,
        );
        const isPathRenamed = Boolean(
            ms.loadedRelPath
            && String(notePathInput?.value ?? '').trim() !== ms.loadedRelPath,
        );
        if (modalCompileActiveNoteBtn) {
            const shouldDisable = !readiness.ready || uiState.isCompilerRunning || ms.isBusy || !hasSavedNote || isPathRenamed;
            if ('disabled' in modalCompileActiveNoteBtn) {
                modalCompileActiveNoteBtn.disabled = shouldDisable;
            }
            modalCompileActiveNoteBtn.classList?.toggle?.('is-disabled', shouldDisable);
            modalCompileActiveNoteBtn.classList?.toggle?.('ravenvault-btn-disabled', shouldDisable);
            modalCompileActiveNoteBtn.setAttribute?.('aria-disabled', shouldDisable ? 'true' : 'false');
            let nextTitle = `Split '${ms.loadedRelPath}' into cross-linked wiki pages and mute the original source note`;
            if (!readiness.ready) {
                nextTitle = readiness.message;
            } else if (uiState.isCompilerRunning) {
                nextTitle = 'AI Wiki Builder is currently running...';
            } else if (!hasSavedNote) {
                nextTitle = 'Select an existing non-empty note on the left to split it into cross-linked wiki pages';
            } else if (isPathRenamed) {
                nextTitle = 'Save or discard your note path rename before splitting this note';
            }
            modalCompileActiveNoteBtn.title = nextTitle;
            modalCompileActiveNoteBtn.setAttribute?.('title', nextTitle);
        }

        const mergeCandidatesCount = (Array.isArray(ms.currentNotes) ? ms.currentNotes : [])
            .filter(n => n?.rel_path && n.rel_path !== ms.loadedRelPath)
            .length;
        const selectDisabled = !readiness.ready || uiState.isCompilerRunning || ms.isBusy || !hasSavedNote || isPathRenamed || mergeCandidatesCount === 0;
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
                && selectedTarget !== ms.loadedRelPath
                && (Array.isArray(ms.currentNotes) ? ms.currentNotes : []).some(n => n?.rel_path === selectedTarget),
            );
            const btnDisabled = selectDisabled || !hasValidTarget;
            if ('disabled' in modalMergeNoteBtn) {
                modalMergeNoteBtn.disabled = btnDisabled;
            }
            modalMergeNoteBtn.classList?.toggle?.('is-disabled', btnDisabled);
            modalMergeNoteBtn.classList?.toggle?.('ravenvault-btn-disabled', btnDisabled);
            modalMergeNoteBtn.setAttribute?.('aria-disabled', btnDisabled ? 'true' : 'false');

            let mergeTitle = `Merge '${ms.loadedRelPath}' into '${selectedTarget}' with AI and mute '${ms.loadedRelPath}'`;
            if (!readiness.ready) {
                mergeTitle = readiness.message;
            } else if (uiState.isCompilerRunning) {
                mergeTitle = 'AI Wiki Builder is currently running...';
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
            ms.modalPinnedSummary = {
                pinnedNoteCount: Math.max(0, Number(data?.pinnedNoteCount ?? 0) || 0),
                pinnedTokenEstimate: Math.max(0, Number(data?.pinnedTokenEstimate ?? 0) || 0),
            };
        } else {
            ms.modalPinnedSummary = computeNotesPinnedFallback(ms.currentNotes);
        }
        return syncPinnedContextNoticeEl(modalPinnedNoticeEl, ms.modalPinnedSummary, getStContext());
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
        pinEl.classList?.toggle?.('ravenvault-btn-disabled', effectiveDisabled);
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


    function renderVaultSelectOptions(vaults, selected) {
        if (!vaultSelect) return;
        clearElementChildren(vaultSelect);
        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
            vaultSelect.value = selected;
            session.syncModalActionStates();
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
            session.syncModalActionStates();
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
        session.syncModalActionStates();
    }


    function renderNotesList() {
        if (!notesListEl) return;
        clearElementChildren(notesListEl);
        const rawQuery = String(filterInput?.value ?? '').trim();
        const hasSearchQuery = rawQuery.length > 0;
        const hasNonDefaultFilters = hasSearchQuery || ms.activeTypeFilter !== 'all' || ms.activeStateFilter !== 'all';

        setElementHidden(filterClearBtn, !hasSearchQuery);
        setElementHidden(resetFiltersBtn, !hasNonDefaultFilters || ms.currentNotes.length === 0);

        const activeBodyMap = hasSearchQuery && ms.bodySearchQuery.toLowerCase() === rawQuery.toLowerCase()
            ? ms.bodySearchMatches
            : null;
        const filteredEntries = filterAndSortVaultNotes(ms.currentNotes, {
            query: rawQuery,
            typeFilter: ms.activeTypeFilter,
            stateFilter: ms.activeStateFilter,
            sortOrder: ms.activeSortOrder,
            bodyMatches: activeBodyMap,
        });

        if (notesCountEl) {
            const total = ms.currentNotes.length;
            const matchCount = filteredEntries.length;
            if (total === 0) {
                notesCountEl.textContent = '0 notes';
            } else if (hasNonDefaultFilters) {
                notesCountEl.textContent = `${matchCount} of ${total} ${total === 1 ? 'note' : 'notes'}`;
            } else {
                notesCountEl.textContent = `${total} ${total === 1 ? 'note' : 'notes'}`;
            }
        }

        if (ms.currentNotes.length === 0) {
            const displayVault = ms.currentVaultId && ms.currentVaultId !== 'none'
                ? ms.currentVaultId
                : getTargetWriteVaultId();
            const emptyCard = createEmptyStateCard(document, {
                id: 'ravenvault_modal_empty_state',
                title: 'This vault has no notes yet',
                description: `Create a Markdown note or import .md/.txt/.pdf/.docx files, a Markdown or Obsidian folder, or a SillyTavern Lorebook into '${displayVault}'.`,
                actions: [
                    {
                        id: 'ravenvault_modal_empty_new_note_btn',
                        label: 'Create First Note',
                        icon: 'fa-file-circle-plus',
                        variant: 'primary',
                        size: 'sm',
                        className: 'ravenvault-primary-btn',
                        onClick: () => {
                            const btn = emptyCard.actionMap.get('ravenvault_modal_empty_new_note_btn');
                            if (session.editor.isEditorDirty()) {
                                session.openUnsavedGuard({
                                    returnFocusTo: btn,
                                    onProceed: () => session.editor.startNewNoteDraft(),
                                });
                                return;
                            }
                            session.editor.startNewNoteDraft();
                        },
                    },
                    {
                        id: 'ravenvault_modal_empty_import_md_btn',
                        label: 'Import Notes / .txt',
                        icon: 'fa-file-import',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportMdInput?.click?.(),
                    },
                    {
                        id: 'ravenvault_modal_empty_import_folder_btn',
                        label: 'Import Markdown Folder',
                        icon: 'fa-folder-open',
                        variant: 'secondary',
                        size: 'sm',
                        onClick: () => modalImportFolderInput?.click?.(),
                    },
                    {
                        id: 'ravenvault_modal_empty_import_lorebook_btn',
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

        if (filteredEntries.length === 0) {
            const mismatchBox = makeNode('div', { className: 'ravenvault-filter-empty' });
            const emptyMsg = createStatusLine(document, {
                text: 'No notes match the current search or filters.',
                className: 'ravenvault-modal-status',
            });
            const clearBtn = createButton(document, {
                id: 'ravenvault_modal_clear_filter_btn',
                label: 'Clear filters',
                variant: 'secondary',
                size: 'xs',
                className: 'ravenvault-mini-btn',
                onClick: () => {
                    resetAllBrowserFilters({ focusSearch: true });
                },
            });
            if (emptyMsg) mismatchBox.appendChild?.(emptyMsg);
            if (clearBtn) mismatchBox.appendChild?.(clearBtn);
            notesListEl.appendChild?.(mismatchBox);
            return;
        }

        const visibleEntries = !ms.showAllNotes && filteredEntries.length > NOTE_LIST_RENDER_CAP
            ? filteredEntries.slice(0, NOTE_LIST_RENDER_CAP)
            : filteredEntries;
        const rowSink = typeof document.createDocumentFragment === 'function'
            ? document.createDocumentFragment()
            : notesListEl;

        for (const entry of visibleEntries) {
            const { note, bodySnippet, titleMatches, pathMatches } = entry;
            const relPath = String(note.rel_path ?? '');
            const isActive = Boolean(ms.loadedRelPath && relPath === ms.loadedRelPath);
            const rowRes = createNoteRow(document, {
                note,
                isActive,
                bodySnippet,
                titleMatches,
                pathMatches,
                onToggle: async (_ev, { relPath: targetRel, toggleEl, pinEl, root: rowRoot }) => {
                    const nextDisabled = !toggleEl.checked;
                    if (toggleEl && 'disabled' in toggleEl) toggleEl.disabled = true;
                    toggleEl?.setAttribute?.('aria-busy', 'true');
                    session.setModalStatus(`${nextDisabled ? 'Disabling' : 'Enabling'} '${targetRel}'...`, 'neutral');
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/notes/toggle`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            body: JSON.stringify({
                                vaultId: ms.currentVaultId,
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
                        ms.notesRevision += 1;
                        rowRoot?.classList?.toggle?.('is-disabled', note.disabled);
                        toggleEl.checked = !note.disabled;
                        syncNoteRowPinControl(pinEl, note, { busy: ms.pinInFlightRelPaths.has(targetRel) });
                        updateModalPinnedSummaryFromResponse(data);
                        syncBrowserFilterOptions();
                        if (ms.activeStateFilter !== 'all' || ms.activeSortOrder === 'pinned_first') {
                            renderNotesList();
                        }
                        renderMergeTargetOptions({ force: true });
                        syncModalCompileActiveNoteUi();
                        session.setModalStatus(`${targetRel}: ${note.disabled ? 'disabled' : 'enabled'} for RAG.`, 'neutral');
                        void refreshDrawerPinnedSummary();
                    } catch (err) {
                        toggleEl.checked = !nextDisabled;
                        session.setModalStatus(`Toggle failed: ${err.message}`, 'error');
                        notifyToast('error', `Toggle failed: ${err.message}`);
                    } finally {
                        if (toggleEl && 'disabled' in toggleEl) toggleEl.disabled = false;
                        toggleEl?.setAttribute?.('aria-busy', 'false');
                    }
                },
                onPin: async (_ev, { relPath: targetRel, pinEl }) => {
                    if (!targetRel || ms.pinInFlightRelPaths.has(targetRel)) return;
                    if (note.disabled || note.ragEnabled === false) return;
                    const nextPinned = !Boolean(note.pinned);
                    ms.pinInFlightRelPaths.add(targetRel);
                    syncNoteRowPinControl(pinEl, note, { busy: true });
                    const pinIcon = pinEl?.querySelector?.('i');
                    pinEl?.setAttribute?.('aria-busy', 'true');
                    pinIcon?.classList?.remove?.('fa-thumbtack');
                    pinIcon?.classList?.add?.('fa-spinner', 'fa-spin');
                    session.setModalStatus(`${nextPinned ? 'Pinning' : 'Unpinning'} '${targetRel}'...`, 'neutral');
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/notes/pin`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            body: JSON.stringify({
                                vaultId: ms.currentVaultId,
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
                        const estTokens = Number(data?.pinnedTokenEstimate ?? ms.modalPinnedSummary.pinnedTokenEstimate ?? 0) || 0;
                        if (note.pinned && maxContext > 0 && (estTokens / maxContext) >= 0.80 && notice?.text) {
                            notifyToast('warning', notice.text);
                        }
                        syncBrowserFilterOptions();
                        if (ms.activeStateFilter === 'pinned' || ms.activeSortOrder === 'pinned_first') {
                            renderNotesList();
                        }
                        session.setModalStatus(
                            `${targetRel}: ${note.pinned ? 'pinned as Always Active' : 'unpinned from Always Active'}.`,
                            'neutral',
                        );
                        void refreshDrawerPinnedSummary();
                    } catch (err) {
                        session.setModalStatus(`Pin toggle failed: ${err.message}`, 'error');
                        notifyToast('error', `Pin toggle failed: ${err.message}`);
                    } finally {
                        ms.pinInFlightRelPaths.delete(targetRel);
                        pinEl?.setAttribute?.('aria-busy', 'false');
                        pinIcon?.classList?.remove?.('fa-spinner', 'fa-spin');
                        pinIcon?.classList?.add?.('fa-thumbtack');
                        syncNoteRowPinControl(pinEl, note, { busy: false });
                    }
                },
                onSelect: async (_ev, { relPath: targetRel, selectEl }) => {
                    if (session.editor.isEditorDirty()) {
                        session.openUnsavedGuard({
                            returnFocusTo: selectEl,
                            onProceed: () => session.editor.loadNoteIntoEditor(targetRel),
                        });
                        return;
                    }
                    await session.editor.loadNoteIntoEditor(targetRel);
                },
            });
            if (rowRes.root) {
                rowSink.appendChild?.(rowRes.root);
            }
        }

        if (visibleEntries.length < filteredEntries.length) {
            const showAllBtn = createButton(document, {
                id: 'ravenvault_modal_show_all_notes_btn',
                label: `Showing ${visibleEntries.length} of ${filteredEntries.length} notes \u2014 Show all ${filteredEntries.length}`,
                icon: 'fa-angles-down',
                variant: 'secondary',
                size: 'xs',
                className: 'ravenvault-notes-more-btn',
                onClick: () => {
                    const prevCount = visibleEntries.length;
                    ms.showAllNotes = true;
                    renderNotesList();
                    const revealedBtn = notesListEl?.querySelectorAll?.('.ravenvault-note-select')?.[prevCount];
                    (revealedBtn || filterInput)?.focus?.();
                },
            });
            if (showAllBtn) {
                rowSink.appendChild?.(showAllBtn);
            }
        }

        if (rowSink !== notesListEl) {
            notesListEl.appendChild?.(rowSink);
        }
    }

    async function loadModalNotes() {
        if (uiState.cachedVaultList.length === 0 || !ms.currentVaultId || ms.currentVaultId === 'none') {
            ms.currentNotes = [];
            ms.notesRevision += 1;
            ms.showAllNotes = false;
            cancelPendingBodySearch();
            ms.bodySearchQuery = '';
            ms.bodySearchMatches = new Map();
            ms.modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(modalPinnedNoticeEl, ms.modalPinnedSummary, getStContext());
            syncIndexingProgressUi(null, null, { handoffModelPoll: true });
            syncIngestDisclosureDefault();
            syncBrowserFilterOptions();
            renderNotesList();
            renderMergeTargetOptions({ force: true });
            session.syncModalActionStates();
            session.setModalStatus(
                uiState.cachedVaultList.length === 0
                    ? 'No vaults exist yet. Create a vault or import notes to begin.'
                    : 'No vault selected.',
                'neutral',
            );
            return;
        }
        const targetVaultId = ms.currentVaultId;
        const showLoadActivity = !ms.isBusy;
        if (showLoadActivity) {
            setModalActivity?.(`Loading notes for '${targetVaultId}'...`);
        }
        try {
            session.setModalStatus(`Loading notes for '${targetVaultId}'...`, 'neutral');
            const resp = await fetch(`${PLUGIN_BASE}/notes/list`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: targetVaultId,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (ms.isModalClosed || targetVaultId !== ms.currentVaultId) return;
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
            }
            const data = await resp.json();
            if (ms.isModalClosed || targetVaultId !== ms.currentVaultId) return;
            ms.currentNotes = Array.isArray(data.notes) ? data.notes : [];
            ms.notesRevision += 1;
            updateModalPinnedSummaryFromResponse(data);
            syncIndexingProgressUi(data?.stats ?? null, uiState.activeModelStatus);
            syncIngestDisclosureDefault();
            syncBrowserFilterOptions();
            renderNotesList();
            if (String(filterInput?.value ?? '').trim().length >= 2) {
                scheduleBodySearch(filterInput.value);
            }
            renderMergeTargetOptions({ force: true });
            session.syncModalActionStates();
            session.episodic.syncMemoryOpenInLoreButton();
            session.setModalStatus(`Loaded ${ms.currentNotes.length} note(s) from '${targetVaultId}'.`, 'neutral');
        } catch (err) {
            if (ms.isModalClosed || targetVaultId !== ms.currentVaultId) return;
            ms.currentNotes = [];
            ms.notesRevision += 1;
            ms.modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(modalPinnedNoticeEl, ms.modalPinnedSummary, getStContext());
            syncIndexingProgressUi(null, null, { handoffModelPoll: true });
            syncIngestDisclosureDefault();
            syncBrowserFilterOptions();
            renderNotesList();
            renderMergeTargetOptions({ force: true });
            session.syncModalActionStates();
            session.episodic.syncMemoryOpenInLoreButton();
            session.setModalStatus(`Failed to load notes: ${err.message}`, 'error');
        } finally {
            if (showLoadActivity && !ms.isBusy) {
                setModalActivity?.('');
            }
        }
    }

    async function switchModalVault(nextVaultId) {
        ms.noteLoadSeq += 1;
        stopIndexingPoll();
        if (indexingStatusEl) {
            setStatusElementState(indexingStatusEl, '', 'accent');
            setElementHidden(indexingStatusEl, true);
        }
        session.closeConfirmBar();
        vaultActionsMenu?.close?.({ restoreFocus: false });
        ms.currentVaultId = String(nextVaultId || 'none');
        ms.currentNotes = [];
        ms.notesRevision += 1;
        clearElementChildren(notesListEl);
        ms.userToggledIngestDetails = false;
        if (!uiState.isCompilerRunning && !uiState.isCompactingLore) {
            setModalToolTray(null);
        }
        ms.showAllNotes = false;
        ms.activeTypeFilter = 'all';
        ms.activeStateFilter = 'all';
        cancelPendingBodySearch();
        ms.bodySearchQuery = '';
        ms.bodySearchMatches = new Map();
        if (typeFilterSelect) typeFilterSelect.value = 'all';
        if (stateFilterSelect) stateFilterSelect.value = 'all';
        ms.modalPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
        if (vaultSelect) vaultSelect.value = ms.currentVaultId;
        ms.isSyncingCanonical = true;
        try {
            if (notePathInput) notePathInput.value = '';
            if (noteContentEl) noteContentEl.value = '';
            ms.baselinePath = '';
            ms.baselineContent = '';
            ms.loadedRelPath = '';
            ms.lastCanonicalRawContent = '';
            ms.seededExtraProperties = {};
            ms.seededId = '';
            ms.activeParsed = inspectMarkdownNoteClient({ content: '' });
            ms.activeYamlValid = true;
            ms.activeYamlError = '';
            ms.activeOutgoingLinks = [];
            ms.activeBacklinks = [];
            ms.vaultTargets = [];
            propsPanel?.setProperties?.(ms.activeParsed.properties);
            if (bodyEditorEl) bodyEditorEl.value = '';
        } finally {
            ms.isSyncingCanonical = false;
        }
        autocomplete?.close?.();
        session.editor.syncRawYamlWarningUi();
        session.editor.refreshIdeTelemetryAndJumper(ms.activeParsed);
        session.editor.setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
        session.editor.syncDirtyBadge();
        session.syncModalActionStates();
        session.refreshModalContextBanner();
        await loadModalNotes();
    }

    async function reloadModalAll(preferredVault = ms.currentVaultId) {
        const prevVaultId = ms.currentVaultId;
        await refreshVaultDropdown({ skipPinnedSummary: true });
        if (ms.isModalClosed) return;
        if (uiState.cachedVaultList.length === 0) {
            ms.currentVaultId = 'none';
        } else if (preferredVault && uiState.cachedVaultList.includes(preferredVault)) {
            ms.currentVaultId = preferredVault;
        } else {
            ms.currentVaultId = uiState.cachedVaultList[0];
        }
        if (ms.currentVaultId !== prevVaultId && !uiState.isCompilerRunning && !uiState.isCompactingLore) {
            ms.userToggledIngestDetails = false;
            setModalToolTray(null);
        } else if (modalCompact?.root && !modalCompact.root.hidden) {
            void refreshCompactStatus();
        }
        renderVaultSelectOptions(uiState.cachedVaultList, ms.currentVaultId);
        session.refreshModalContextBanner();
        session.syncModalActionStates();
        await loadModalNotes();
        if (ms.isModalClosed) return;
        ms.vaultTargets = session.editor.buildVaultTargetsFallback();
        if (ms.loadedRelPath && !session.editor.isEditorDirty() && ms.currentNotes.some(n => n?.rel_path === ms.loadedRelPath)) {
            await session.editor.refreshActiveNoteInspectMeta(ms.loadedRelPath);
        } else if (ms.currentEditorMode === 'read') {
            session.editor.refreshReaderView();
        }
    }

    const modalImportHooks = {
        get vaultId() {
            return ms.currentVaultId && ms.currentVaultId !== 'none'
                ? ms.currentVaultId
                : getTargetWriteVaultId();
        },
        setStatus: (msg, state) => session.setModalStatus(msg, state),
        onProgress: (msg) => setModalActivity?.(msg),
        onSuccess: async () => {
            await reloadModalAll(modalImportHooks.vaultId);
        },
    };

    function bindEvents() {
        modalIngest?.summaryEl?.addEventListener?.('click', () => {
            ms.userToggledIngestDetails = true;
            const willOpen = Boolean(modalIngest?.root?.hidden);
            setModalToolTray(willOpen ? 'ingest' : null);
        });

        modalCompiler?.summaryEl?.addEventListener?.('click', () => {
            ms.userToggledIngestDetails = true;
            const willOpen = Boolean(modalCompiler?.root?.hidden);
            setModalToolTray(willOpen ? 'compiler' : null);
        });

        modalCompact?.summaryEl?.addEventListener?.('click', () => {
            ms.userToggledIngestDetails = true;
            const willOpen = Boolean(modalCompact?.root?.hidden);
            setModalToolTray(willOpen ? 'compact' : null);
            syncCompactControlsBusy(uiState.isCompactingLore);
            if (willOpen && !uiState.isCompactingLore) {
                void refreshCompactStatus();
            }
        });

        syncCompactControlsBusy(uiState.isCompactingLore);
        if (modalCompact?.toggleEl) {
            modalCompact.toggleEl.checked = Boolean(getSettings().enableCompactLore);
            modalCompact.toggleEl.addEventListener?.('change', () => {
                const liveSettings = getSettings();
                liveSettings.enableCompactLore = Boolean(modalCompact.toggleEl.checked);
                stBridge.saveSettingsDebounced();
                compactStatusSeq += 1;
                setCompactStatusUi(
                    liveSettings.enableCompactLore
                        ? 'Compact Lore enabled for effective static lore budgets ≤1300 tokens.'
                        : 'Compact Lore disabled (using full verbatim Markdown notes).',
                    'neutral',
                );
            });
        }

        modalCompact?.buildBtnEl?.addEventListener?.('click', () => {
            void runBuildCompactCache();
        });

        modalCompact?.cancelBtnEl?.addEventListener?.('click', () => {
            if (cancelActiveCompaction()) {
                compactStatusSeq += 1;
                setCompactStatusUi('Cancelling compaction...', 'warning', { busy: true });
            }
        });

        modalCompact?.clearBtnEl?.addEventListener?.('click', () => {
            const vaultId = ms.currentVaultId && ms.currentVaultId !== 'none' ? ms.currentVaultId : '';
            const externalPath = getEffectiveExternalPath(getSettings());
            if ((!vaultId && !externalPath) || uiState.isCompactingLore) return;
            session.openDeleteConfirm({
                type: 'clear-compact-cache',
                message: `Clear derived compact cache for '${vaultId || 'external folder'}'? Your Markdown notes stay untouched.`,
                returnFocusTo: modalCompact.clearBtnEl,
                onConfirm: async () => {
                    compactStatusSeq += 1;
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/compact/clear`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            body: JSON.stringify({ vaultId, externalPath, ...getEmbedderPayload(getSettings()) }),
                        });
                        if (!resp.ok) {
                            const errText = await resp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/compact/clear' }));
                        }
                        const data = await resp.json();
                        compactStatusSeq += 1;
                        const summary = formatCompactStatusMessage(data.status);
                        setCompactStatusUiIfCurrent(vaultId, `Cleared ${data.cleared ?? 0} cached section(s). ${summary.text}`, 'success');
                    } catch (err) {
                        compactStatusSeq += 1;
                        setCompactStatusUiIfCurrent(vaultId, err?.message || 'Failed to clear compact cache.', 'warning');
                    }
                },
            });
        });

        vaultSelect?.addEventListener?.('change', async () => {
            const nextVault = String(vaultSelect.value || 'default');
            if (nextVault === ms.currentVaultId) return;
            if (session.editor.isEditorDirty()) {
                vaultSelect.value = ms.currentVaultId;
                session.openUnsavedGuard({
                    returnFocusTo: vaultSelect,
                    onProceed: () => switchModalVault(nextVault),
                });
                return;
            }
            await switchModalVault(nextVault);
        });

        filterInput?.addEventListener?.('input', () => {
            ms.showAllNotes = false;
            scheduleBodySearch(filterInput.value);
            if (ms.filterDebounceTimer) {
                clearTimeout(ms.filterDebounceTimer);
                ms.filterDebounceTimer = null;
            }
            if (ms.currentNotes.length > LARGE_VAULT_FILTER_DEBOUNCE_THRESHOLD) {
                ms.filterDebounceTimer = setTimeout(() => {
                    ms.filterDebounceTimer = null;
                    renderNotesList();
                }, 80);
                return;
            }
            renderNotesList();
        });

        filterClearBtn?.addEventListener?.('click', () => {
            cancelPendingBodySearch();
            ms.bodySearchQuery = '';
            ms.bodySearchMatches = new Map();
            ms.showAllNotes = false;
            if (filterInput) {
                filterInput.value = '';
                filterInput.focus?.();
            }
            renderNotesList();
        });

        typeFilterSelect?.addEventListener?.('change', () => {
            ms.activeTypeFilter = String(typeFilterSelect.value || 'all');
            ms.showAllNotes = false;
            renderNotesList();
        });

        stateFilterSelect?.addEventListener?.('change', () => {
            ms.activeStateFilter = String(stateFilterSelect.value || 'all').toLowerCase();
            ms.showAllNotes = false;
            renderNotesList();
        });

        sortSelect?.addEventListener?.('change', () => {
            const nextSort = String(sortSelect.value || 'smart');
            ms.activeSortOrder = ALLOWED_MODAL_SORT_ORDERS.has(nextSort) ? nextSort : 'smart';
            const liveSettings = getSettings();
            liveSettings.modalSortOrder = ms.activeSortOrder;
            stBridge.saveSettingsDebounced();
            renderNotesList();
        });

        resetFiltersBtn?.addEventListener?.('click', () => {
            resetAllBrowserFilters({ focusSearch: true });
        });

        duplicateNoteBtn?.addEventListener?.('click', () => {
            if (ms.isBusy || duplicateNoteBtn.disabled || !ms.loadedRelPath) return;
            void session.guardUnsavedIfNeeded('duplicate note', async () => {
                const sourceRel = ms.loadedRelPath;
                const sourceVault = ms.currentVaultId;
                const { hasManagedVault } = session.getModalExternalContext();
                if (!sourceRel || !sourceVault || sourceVault === 'none' || !hasManagedVault) {
                    return;
                }
                session.closeConfirmBar();
                session.setModalBusy(true, `Duplicating '${sourceRel}'...`);
                try {
                    const resp = await fetch(`${PLUGIN_BASE}/notes/duplicate`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: sourceVault,
                            relPath: sourceRel,
                            ...getEmbedderPayload(getSettings()),
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        throw new Error(formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/notes/duplicate',
                            pluginConnected: uiState.serverPluginAvailable,
                        }));
                    }
                    const data = await resp.json();
                    const newRel = String(data?.relPath ?? '').trim();
                    await reloadModalAll(sourceVault);
                    if (!ms.isModalClosed && newRel && ms.currentNotes.some(n => n?.rel_path === newRel)) {
                        await session.editor.loadNoteIntoEditor(newRel);
                    }
                    const doneMsg = `Duplicated '${sourceRel}' as '${newRel || 'copy'}'.`;
                    notifyToast('success', doneMsg);
                    session.setModalStatus(doneMsg, 'success');
                } catch (err) {
                    const failMsg = `Duplicate note failed: ${err.message}`;
                    session.setModalStatus(failMsg, 'error');
                    notifyToast('error', failMsg);
                } finally {
                    session.setModalBusy(false);
                    session.restoreActionFocus(duplicateNoteBtn, newNoteBtn);
                }
            }, duplicateNoteBtn);
        });

        transferNoteBtn?.addEventListener?.('click', () => {
            if (ms.isBusy || transferNoteBtn.disabled || !ms.loadedRelPath) return;
            void session.guardUnsavedIfNeeded('copy or move note', () => {
                session.openTransferNoteBar({ returnFocusTo: transferNoteBtn });
            }, transferNoteBtn);
        });


        modalImportMdInput?.addEventListener?.('change', async (ev) => {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            session.setModalBusy(true, `Reading ${fileCount} ${fileCount === 1 ? 'file' : 'files'}...`);
            try {
                await importMarkdownFiles(ev.target.files, {
                    vaultId: modalImportHooks.vaultId,
                    setStatus: modalImportHooks.setStatus,
                    onProgress: modalImportHooks.onProgress,
                    onSuccess: modalImportHooks.onSuccess,
                });
            } catch (err) {
                console.error('[RavenVault] Modal import failed:', err);
                session.setModalStatus(`Import failed: ${err.message}`, 'error');
                notifyToast('error', `Import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                session.setModalBusy(false);
            }
        });

        modalImportFolderInput?.addEventListener?.('change', async (ev) => {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            session.setModalBusy(true, `Scanning folder (${fileCount} ${fileCount === 1 ? 'file' : 'files'})...`);
            try {
                await importObsidianFolderFiles(ev.target.files, {
                    vaultId: modalImportHooks.vaultId,
                    setStatus: modalImportHooks.setStatus,
                    onProgress: modalImportHooks.onProgress,
                    onSuccess: modalImportHooks.onSuccess,
                });
            } catch (err) {
                console.error('[RavenVault] Modal folder import failed:', err);
                session.setModalStatus(`Folder import failed: ${err.message}`, 'error');
                notifyToast('error', `Folder import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                session.setModalBusy(false);
            }
        });

        modalImportLorebookInput?.addEventListener?.('change', async (ev) => {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            session.setModalBusy(true, 'Reading lorebook...');
            try {
                await importLorebookFiles(ev.target.files, {
                    vaultId: modalImportHooks.vaultId,
                    setStatus: modalImportHooks.setStatus,
                    onProgress: modalImportHooks.onProgress,
                    onSuccess: modalImportHooks.onSuccess,
                });
            } catch (err) {
                console.error('[RavenVault] Modal lorebook import failed:', err);
                session.setModalStatus(`Lorebook import failed: ${err.message}`, 'error');
                notifyToast('error', `Lorebook import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                session.setModalBusy(false);
            }
        });

        modalImportActiveWiBtn?.addEventListener?.('click', async () => {
            session.setModalBusy(true, 'Checking active character World Info...');
            try {
                await importActiveBoundWorldInfo({
                    vaultId: modalImportHooks.vaultId,
                    setStatus: modalImportHooks.setStatus,
                    onProgress: modalImportHooks.onProgress,
                    onSuccess: modalImportHooks.onSuccess,
                });
            } catch (err) {
                console.error('[RavenVault] Modal bound WI import failed:', err);
                session.setModalStatus(`Bound WI import failed: ${err.message}`, 'error');
                notifyToast('error', `Bound WI import failed: ${err.message}`);
            } finally {
                session.setModalBusy(false);
            }
        });

        const blockModalDisabledCompileClick = (ev) => {
            if (!evaluateCompilerReadiness().ready || uiState.isCompilerRunning || modalCompileDocInput?.disabled) {
                ev.preventDefault();
                ev.stopPropagation();
            }
        };

        modalCompilerSourceSelect?.addEventListener?.('change', () => {
            const liveSettings = getSettings();
            const rawSource = String(modalCompilerSourceSelect.value ?? '').trim().toLowerCase();
            liveSettings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawSource)
                ? rawSource
                : getDefaultSettings().compilerSource;
            stBridge.saveSettingsDebounced();
            refreshCompilerUi();
        });

        modalCompilerUrlInput?.addEventListener?.('input', () => {
            uiState.compilerTestedUrl = '';
            uiState.compilerTestedModelCount = null;
            const liveSettings = getSettings();
            liveSettings.compilerApiUrl = String(modalCompilerUrlInput.value ?? '').trim();
            stBridge.saveSettingsDebounced();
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

        modalCancelCompileBtn?.addEventListener?.('click', () => {
            if (cancelActiveCompilation()) {
                session.setModalStatus('Cancelling compilation...', 'warning');
                setCompilerStatusAll('Cancelling compilation...', 'warning');
            }
        });

        modalCompileActiveNoteBtn?.addEventListener?.('click', () => {
            if (
                !evaluateCompilerReadiness().ready
                || uiState.isCompilerRunning
                || ms.isBusy
                || !ms.loadedRelPath
                || String(notePathInput?.value ?? '').trim() !== ms.loadedRelPath
                || !String(ms.baselineContent ?? '').trim()
            ) {
                return;
            }
            const initialSourceRelPath = ms.loadedRelPath;
            void session.guardUnsavedIfNeeded('split note', async () => {
                const sourceRelPath = ms.loadedRelPath;
                const rawText = String(ms.baselineContent ?? '');
                if (
                    !evaluateCompilerReadiness().ready
                    || uiState.isCompilerRunning
                    || ms.isBusy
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
                    session.setModalStatus(msg, state);
                    setCompilerStatusAll(msg, state);
                    setModalActivity?.(state === 'neutral' ? msg : '');
                };
                const signal = startCompilerAbortSignal();

                uiState.isCompilerRunning = true;
                session.setModalBusy(true, `Splitting '${sourceRelPath}' into cross-linked wiki pages...`);
                refreshCompilerUi({ preserveStatus: true });
                try {
                    const startMsg = `Splitting '${sourceRelPath}' into cross-linked wiki pages...`;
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
                        signal,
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
                        const existingNote = ms.currentNotes.find(n => n.rel_path === sourceRelPath);
                        if (existingNote?.pinned) {
                            await fetch(`${PLUGIN_BASE}/notes/pin`, {
                                method: 'POST',
                                headers: stBridge.getRequestHeaders(),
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
                            headers: stBridge.getRequestHeaders(),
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
                    if (!session.editor.isEditorDirty() && firstSplitRel && ms.currentNotes.some(n => n.rel_path === firstSplitRel)) {
                        await session.editor.loadNoteIntoEditor(firstSplitRel);
                    }

                    const mergedCount = Number(data?.compiled?.mergedCount ?? 0);
                    const mergeNote = mergedCount > 0 ? ` (${Math.max(0, entityCount - mergedCount)} new, ${mergedCount} merged)` : '';
                    const doneMsg = mutedOriginal
                        ? `Split '${sourceRelPath}' into ${entityCount} wiki page(s)${mergeNote} in '${targetVaultId}' and muted the original note!`
                        : `Split '${sourceRelPath}' into ${entityCount} wiki page(s)${mergeNote} in '${targetVaultId}'!`;
                    reportCompilerProgress(doneMsg, 'success');
                    notifyToast('success', doneMsg);
                } catch (err) {
                    if (isAbortError(err)) {
                        reportCompilerProgress('Compilation cancelled.', 'warning');
                        notifyToast('info', 'Compilation cancelled.');
                    } else {
                        console.error('[RavenVault] Split open note failed:', err);
                        const failMsg = `Compile failed: ${err.message}`;
                        session.setModalStatus(failMsg, 'error');
                        setCompilerStatusAll(failMsg, 'error');
                        notifyToast('error', failMsg);
                    }
                } finally {
                    clearCompilerAbortSignal(signal);
                    uiState.isCompilerRunning = false;
                    session.setModalBusy(false);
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
                || uiState.isCompilerRunning
                || ms.isBusy
                || !ms.loadedRelPath
                || String(notePathInput?.value ?? '').trim() !== ms.loadedRelPath
                || !chosenTargetRelPath
                || chosenTargetRelPath === ms.loadedRelPath
                || !String(ms.baselineContent ?? '').trim()
            ) {
                return;
            }
            const initialSourceRelPath = ms.loadedRelPath;
            const initialTargetRelPath = chosenTargetRelPath;
            void session.guardUnsavedIfNeeded('merge note', async () => {
                const sourceRelPath = ms.loadedRelPath;
                const targetRelPath = String(modalMergeTargetSelect?.value || initialTargetRelPath).trim();
                if (
                    !evaluateCompilerReadiness().ready
                    || uiState.isCompilerRunning
                    || ms.isBusy
                    || !sourceRelPath
                    || sourceRelPath !== initialSourceRelPath
                    || String(notePathInput?.value ?? '').trim() !== sourceRelPath
                    || !targetRelPath
                    || sourceRelPath === targetRelPath
                    || !String(ms.baselineContent ?? '').trim()
                    || !(Array.isArray(ms.currentNotes) && ms.currentNotes.some(n => n?.rel_path === targetRelPath))
                ) {
                    return;
                }
                const targetVaultId = modalImportHooks.vaultId;
                const liveSettings = getSettings();
                const activeSource = liveSettings.compilerSource;
                const activeApiUrl = liveSettings.compilerApiUrl;
                const reportCompilerProgress = (msg, state = 'neutral') => {
                    session.setModalStatus(msg, state);
                    setCompilerStatusAll(msg, state);
                    setModalActivity?.(state === 'neutral' ? msg : '');
                };
                const signal = startCompilerAbortSignal();

                uiState.isCompilerRunning = true;
                session.setModalBusy(true, `Merging '${sourceRelPath}' into '${targetRelPath}'...`);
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
                        signal,
                    });

                    await reloadModalAll(targetVaultId);
                    void refreshDrawerPinnedSummary();
                    const mergedRel = String(data?.targetRelPath || targetRelPath).trim();
                    if (!session.editor.isEditorDirty() && mergedRel && ms.currentNotes.some(n => n.rel_path === mergedRel)) {
                        await session.editor.loadNoteIntoEditor(mergedRel);
                    }

                    const mutedFlag = data?.sourceMuted !== false;
                    const doneMsg = mutedFlag
                        ? `Merged '${sourceRelPath}' into '${mergedRel}' in '${targetVaultId}' and muted '${sourceRelPath}'!`
                        : `Merged '${sourceRelPath}' into '${mergedRel}' in '${targetVaultId}'!`;
                    reportCompilerProgress(doneMsg, 'success');
                    notifyToast('success', doneMsg);
                } catch (err) {
                    if (isAbortError(err)) {
                        reportCompilerProgress('Compilation cancelled.', 'warning');
                        notifyToast('info', 'Compilation cancelled.');
                    } else {
                        console.error('[RavenVault] Merge notes failed:', err);
                        const failMsg = `Merge failed: ${err.message}`;
                        session.setModalStatus(failMsg, 'error');
                        setCompilerStatusAll(failMsg, 'error');
                        notifyToast('error', failMsg);
                    }
                } finally {
                    clearCompilerAbortSignal(signal);
                    uiState.isCompilerRunning = false;
                    session.setModalBusy(false);
                    refreshCompilerUi({ preserveStatus: true });
                }
            }, modalMergeNoteBtn);
        });

        modalCompileDocInput?.addEventListener?.('change', async (ev) => {
            if (!evaluateCompilerReadiness().ready || uiState.isCompilerRunning) {
                ev.target.value = '';
                return;
            }
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            session.setModalBusy(true, `Preparing ${fileCount} ${fileCount === 1 ? 'document' : 'documents'} for AI compilation...`);
            try {
                await compileDocumentFiles(ev.target.files, {
                    vaultId: modalImportHooks.vaultId,
                    setStatus: modalImportHooks.setStatus,
                    onProgress: modalImportHooks.onProgress,
                    onSuccess: modalImportHooks.onSuccess,
                });
            } catch (err) {
                console.error('[RavenVault] Modal compile failed:', err);
                const failMsg = `Compile failed: ${err.message}`;
                session.setModalStatus(failMsg, 'error');
                setCompilerStatusAll(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                ev.target.value = '';
                session.setModalBusy(false);
                refreshCompilerUi({ preserveStatus: true });
            }
        });
    }

    return {
        stopIndexingPoll,
        scheduleIndexingPoll,
        syncIndexingProgressUi,
        syncActiveNoteRowHighlight,
        cancelPendingBodySearch,
        scheduleBodySearch,
        syncIngestDisclosureDefault,
        syncBrowserFilterOptions,
        resetAllBrowserFilters,
        renderMergeTargetOptions,
        syncModalCompileActiveNoteUi,
        computeNotesPinnedFallback,
        updateModalPinnedSummaryFromResponse,
        syncNoteRowPinControl,
        renderVaultSelectOptions,
        renderNotesList,
        loadModalNotes,
        switchModalVault,
        reloadModalAll,
        modalImportHooks,
        bindEvents,
    };
}

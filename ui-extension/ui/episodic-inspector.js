/**
 * RavenVault UI: Chat Memory workspace molecule (topbar, backfill band, searchable timeline, guided 4-part memory editor).
 */
import { estimateTokensClient } from './markdown-client.js';
import { fuzzyMatchText } from './text-utils.js';
import {
    addClasses,
    append,
    canAppend,
    createAutocompleteListbox,
    createBadge,
    createButton,
    createChipEditor,
    createConfirmBar,
    createEl,
    createFieldRow,
    createIcon,
    createInfoTipButton,
    createStatusLine,
    hasDocument,
    mapStateToTone,
    renderHighlightedText,
    setAttr,
    setDataset,
    setHiddenFlag,
    setStatusLineState,
    setText,
    toggleClass,
    wrapSelectWithCaret,
} from './atoms.js';

/**
 * Shared Composite: Full-Height Dual-Pane Chat Memory Workspace (`v2.0.0`).
 *
 * Mounts as the peer `Chat Memory` `role="tabpanel"` inside the Dual-Workspace Workbench,
 * pairing a searchable/filterable timeline browser on the left (200-row batched cap + Show All,
 * browsable Superseded & Expired history, sibling accessible row controls) with a Guided 4-Part
 * Memory Editor on the right (Add, Edit, Supersede/Restore, Delete, `isPinned`, `Known By` chips
 * for both `secret` and `scene_local`, and `Open in World Lore` entity jump).
 * Uses strictly DOM element creation + `.textContent` (zero `innerHTML`, zero XSS).
 */
export function createEpisodicInspectorSection(doc, {
    ids = {},
    onRefresh = null,
    onConsolidate = null,
    onCancelConsolidate = null,
    onBackfill = null,
    onCancelBackfill = null,
    onSupersede = null,
    onRestore = null,
    onSelectEdge = null,
    onNewMemory = null,
    onSaveMemory = null,
    onDeleteMemory = null,
    onOpenInLore = null,
    onEditorInput = null,
    onKnownByQuery = null,
    onKnownByKeydown = null,
    onKnownByBlur = null,
    onSubjectQuery = null,
    onSubjectKeydown = null,
    onSubjectBlur = null,
} = {}) {
    const noop = () => {};
    if (!hasDocument(doc)) {
        return {
            root: null,
            panelEl: null,
            detailsEl: null,
            summaryEl: null,
            activeBadgeEl: null,
            threadsBadgeEl: null,
            supersededBadgeEl: null,
            preflightEl: null,
            preflightHintEl: null,
            backfillBtnEl: null,
            cancelBackfillBtnEl: null,
            backfillConfirmEl: null,
            backfillConfirmRes: null,
            modeSelectEl: null,
            refreshBtnEl: null,
            consolidateBtnEl: null,
            cancelBtnEl: null,
            newMemoryBtnEl: null,
            activityEl: null,
            statusEl: null,
            filterInputEl: null,
            filterClearBtnEl: null,
            statusFilterEl: null,
            filteredCountEl: null,
            resetFiltersBtnEl: null,
            listEl: null,
            editorPaneEl: null,
            dirtyBadgeEl: null,
            originBadgeEl: null,
            saveBtnEl: null,
            editorSupersedeBtnEl: null,
            deleteBtnEl: null,
            factInputEl: null,
            factCounterEl: null,
            kindSelectEl: null,
            threadStatusSelectEl: null,
            visibilitySelectEl: null,
            knownByRowEl: null,
            knownByEditor: { root: null, chipsEl: null, inputEl: null, getValues: () => [], setValues: noop, addValue: noop, removeValue: noop },
            restrictedHintEl: null,
            provenanceRowEl: null,
            provenanceListEl: null,
            storyTimeInputEl: null,
            subjectInputEl: null,
            openLoreBtnEl: null,
            pinnedCheckboxEl: null,
            anchorHintEl: null,
            memoryAutocomplete: { root: null, open: noop, close: noop, isOpen: () => false, moveSelection: noop, getActiveItem: () => null, getAnchorInput: () => null, getContext: () => null, setOnSelect: noop },
            render: noop,
            rerenderList: noop,
            setSelectedEdgeId: noop,
            setFilterState: noop,
            getFilterState: () => ({ query: '', status: 'active', showAll: false }),
            loadMemoryIntoEditor: noop,
            resetMemoryEditorToNew: noop,
            getMemoryDraft: () => ({ factText: '', edgeKind: 'state', threadStatus: 'none', visibility: 'public', knownBy: [], subjectRaw: '', storyTimeLabel: '', isPinned: false }),
            setMemoryDirtyBadge: noop,
            syncVisibilityUi: noop,
            setOpenInLoreState: noop,
            setPreflight: noop,
            openBackfillConfirm: noop,
            closeBackfillConfirm: noop,
            isBackfillConfirmOpen: () => false,
            setBusy: noop,
            setStatus: noop,
            setHandlers: noop,
            setHidden: noop,
        };
    }

    const resolvedIds = {
        rootId: 'ravenvault_workspace_memory_panel',
        activeBadgeId: 'ravenvault_modal_episodic_active_badge',
        threadsBadgeId: 'ravenvault_modal_episodic_threads_badge',
        supersededBadgeId: 'ravenvault_modal_episodic_superseded_badge',
        preflightId: 'ravenvault_modal_episodic_preflight',
        preflightHintId: 'ravenvault_modal_episodic_preflight_hint',
        backfillBtnId: 'ravenvault_modal_episodic_backfill_btn',
        cancelBackfillBtnId: 'ravenvault_modal_episodic_cancel_backfill_btn',
        backfillConfirmId: 'ravenvault_modal_episodic_backfill_confirm',
        backfillConfirmMsgId: 'ravenvault_modal_episodic_backfill_confirm_msg',
        backfillConfirmYesId: 'ravenvault_modal_episodic_backfill_confirm_yes_btn',
        backfillConfirmNoId: 'ravenvault_modal_episodic_backfill_confirm_no_btn',
        modeSelectId: 'ravenvault_modal_episodic_mode',
        refreshBtnId: 'ravenvault_modal_episodic_refresh_btn',
        consolidateBtnId: 'ravenvault_modal_episodic_consolidate_btn',
        cancelBtnId: 'ravenvault_modal_episodic_cancel_btn',
        newMemoryBtnId: 'ravenvault_memory_new_btn',
        activityId: 'ravenvault_modal_episodic_activity',
        statusId: 'ravenvault_modal_episodic_status',
        filterInputId: 'ravenvault_memory_filter',
        filterClearBtnId: 'ravenvault_memory_filter_clear_btn',
        statusFilterId: 'ravenvault_memory_status_filter',
        filteredCountId: 'ravenvault_memory_filtered_count',
        resetFiltersBtnId: 'ravenvault_memory_reset_filters_btn',
        listId: 'ravenvault_modal_episodic_list',
        showAllBtnId: 'ravenvault_modal_episodic_show_all_btn',
        dirtyBadgeId: 'ravenvault_memory_dirty_badge',
        originBadgeId: 'ravenvault_memory_origin_badge',
        saveBtnId: 'ravenvault_memory_save_btn',
        editorSupersedeBtnId: 'ravenvault_memory_supersede_btn',
        deleteBtnId: 'ravenvault_memory_delete_btn',
        factInputId: 'ravenvault_memory_fact_input',
        factCounterId: 'ravenvault_memory_fact_counter',
        kindSelectId: 'ravenvault_memory_kind',
        threadStatusSelectId: 'ravenvault_memory_thread_status',
        visibilitySelectId: 'ravenvault_memory_visibility',
        knownByRowId: 'ravenvault_memory_known_by_row',
        knownByEditorId: 'ravenvault_memory_known_by',
        restrictedHintId: 'ravenvault_memory_restricted_hint',
        provenanceRowId: 'ravenvault_memory_provenance_row',
        storyTimeInputId: 'ravenvault_memory_story_time',
        subjectInputId: 'ravenvault_memory_subject',
        openLoreBtnId: 'ravenvault_memory_open_lore_btn',
        pinnedCheckboxId: 'ravenvault_memory_pinned',
        anchorHintId: 'ravenvault_memory_anchor_hint',
        autocompleteId: 'ravenvault_memory_autocomplete_listbox',
        ...(ids || {}),
    };

    const handlers = {
        onRefresh: typeof onRefresh === 'function' ? onRefresh : null,
        onConsolidate: typeof onConsolidate === 'function' ? onConsolidate : null,
        onCancelConsolidate: typeof onCancelConsolidate === 'function' ? onCancelConsolidate : null,
        onBackfill: typeof onBackfill === 'function' ? onBackfill : null,
        onCancelBackfill: typeof onCancelBackfill === 'function' ? onCancelBackfill : null,
        onSupersede: typeof onSupersede === 'function' ? onSupersede : null,
        onRestore: typeof onRestore === 'function' ? onRestore : null,
        onSelectEdge: typeof onSelectEdge === 'function' ? onSelectEdge : null,
        onNewMemory: typeof onNewMemory === 'function' ? onNewMemory : null,
        onSaveMemory: typeof onSaveMemory === 'function' ? onSaveMemory : null,
        onDeleteMemory: typeof onDeleteMemory === 'function' ? onDeleteMemory : null,
        onOpenInLore: typeof onOpenInLore === 'function' ? onOpenInLore : null,
        onEditorInput: typeof onEditorInput === 'function' ? onEditorInput : null,
        onKnownByQuery: typeof onKnownByQuery === 'function' ? onKnownByQuery : null,
        onKnownByKeydown: typeof onKnownByKeydown === 'function' ? onKnownByKeydown : null,
        onKnownByBlur: typeof onKnownByBlur === 'function' ? onKnownByBlur : null,
        onSubjectQuery: typeof onSubjectQuery === 'function' ? onSubjectQuery : null,
        onSubjectKeydown: typeof onSubjectKeydown === 'function' ? onSubjectKeydown : null,
        onSubjectBlur: typeof onSubjectBlur === 'function' ? onSubjectBlur : null,
    };

    const root = createEl(doc, 'section');
    if (root) {
        root.id = resolvedIds.rootId;
        addClasses(root, 'ravenvault-workspace-panel', 'ravenvault-memory-workspace');
        setAttr(root, 'role', 'tabpanel');
        setAttr(root, 'aria-labelledby', 'ravenvault_workspace_tab_memory');
        setHiddenFlag(root, true);
    }

    // 1. Memory Workspace Topbar (Stats + Refresh on left; Memory Sleep + Add Memory on right)
    const memoryTopBar = createEl(doc, 'div');
    if (memoryTopBar) {
        addClasses(memoryTopBar, 'ravenvault-modal-bar', 'ravenvault-memory-topbar');
    }

    const statsRow = createEl(doc, 'div');
    if (statsRow) {
        addClasses(statsRow, 'ravenvault-episodic-stats');
    }

    const activeBadgeEl = createBadge(doc, {
        id: resolvedIds.activeBadgeId,
        text: '0 active facts',
        tone: 'neutral',
        className: 'ravenvault-episodic-stat-badge',
    });
    const threadsBadgeEl = createBadge(doc, {
        id: resolvedIds.threadsBadgeId,
        text: '0 open threads',
        tone: 'neutral',
        className: 'ravenvault-episodic-stat-badge',
    });
    const supersededBadgeEl = createBadge(doc, {
        id: resolvedIds.supersededBadgeId,
        text: '0 superseded',
        tone: 'neutral',
        className: 'ravenvault-episodic-stat-badge',
    });
    const refreshBtnEl = createButton(doc, {
        id: resolvedIds.refreshBtnId,
        label: '',
        icon: 'fa-arrows-rotate',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-episodic-refresh-btn rv-icon-btn',
        title: 'Reload active timeline facts for the current chat branch',
        attrs: { 'aria-label': 'Refresh timeline' },
        onClick: (ev) => handlers.onRefresh?.(ev),
    });

    append(statsRow, activeBadgeEl);
    append(statsRow, threadsBadgeEl);
    append(statsRow, supersededBadgeEl);
    append(statsRow, refreshBtnEl);

    const actionsCluster = createEl(doc, 'div');
    if (actionsCluster) {
        addClasses(actionsCluster, 'ravenvault-memory-topbar-actions');
    }

    const modeSelectEl = createEl(doc, 'select');
    if (modeSelectEl) {
        modeSelectEl.id = resolvedIds.modeSelectId;
        addClasses(modeSelectEl, 'text_pole', 'ravenvault-memory-mode-select');
        setAttr(modeSelectEl, 'data-size', 'xs');
        setDataset(modeSelectEl, 'size', 'xs');
        setAttr(modeSelectEl, 'aria-label', 'Memory Sleep consolidation mode');
        const optDet = createEl(doc, 'option');
        if (optDet) {
            optDet.value = 'deterministic';
            setText(optDet, 'Simple Cleanup (No AI calls)');
            append(modeSelectEl, optDet);
        }
        const optLlm = createEl(doc, 'option');
        if (optLlm) {
            optLlm.value = 'llm';
            setText(optLlm, 'AI-Assisted Contradiction Audit');
            append(modeSelectEl, optLlm);
        }
        modeSelectEl.value = 'deterministic';
    }

    const consolidateBtnEl = createButton(doc, {
        id: resolvedIds.consolidateBtnId,
        label: 'Run Memory Sleep',
        icon: 'fa-moon',
        variant: 'secondary',
        size: 'xs',
        title: 'Clean up duplicate or outdated memories in this chat (never edits your note files)',
        onClick: (ev) => handlers.onConsolidate?.(modeSelectEl?.value || 'deterministic', ev),
    });

    const cancelBtnEl = createButton(doc, {
        id: resolvedIds.cancelBtnId,
        label: 'Cancel',
        icon: 'fa-stop',
        variant: 'ghost',
        tone: 'danger',
        size: 'xs',
        title: 'Abort the currently running Memory Sleep operation',
        onClick: (ev) => handlers.onCancelConsolidate?.(ev),
    });
    setHiddenFlag(cancelBtnEl, true);

    const newMemoryBtnEl = createButton(doc, {
        id: resolvedIds.newMemoryBtnId,
        label: 'Add Memory',
        icon: 'fa-plus',
        variant: 'primary',
        size: 'xs',
        className: 'ravenvault-primary-btn',
        title: 'Add a manual episodic memory to this chat timeline',
        onClick: (ev) => handlers.onNewMemory?.(ev),
    });

    const modeGroup = createEl(doc, 'div');
    if (modeGroup) {
        addClasses(modeGroup, 'ravenvault-memory-mode-group');
    }
    const modeInfoTip = createInfoTipButton(doc, {
        tooltip: "Choose how Memory Sleep cleans up this chat's memories: Simple Cleanup removes duplicate or outdated facts with no AI calls; AI-Assisted Contradiction Audit uses your LLM for deeper checks. Your note files are never edited.",
        ariaLabel: 'Help: Memory Sleep consolidation mode',
    });
    if (modeGroup && canAppend(modeGroup)) {
        append(modeGroup, wrapSelectWithCaret(doc, modeSelectEl, 'ravenvault-memory-mode-wrap'));
        append(modeGroup, modeInfoTip);
        append(actionsCluster, modeGroup);
    } else {
        append(actionsCluster, wrapSelectWithCaret(doc, modeSelectEl, 'ravenvault-memory-mode-wrap'));
    }
    append(actionsCluster, consolidateBtnEl);
    append(actionsCluster, cancelBtnEl);
    append(actionsCluster, newMemoryBtnEl);

    append(memoryTopBar, statsRow);
    append(memoryTopBar, actionsCluster);
    append(root, memoryTopBar);

    // 2. Aux Strips (Preflight, Inline Backfill Confirm, Activity Bar, Status)
    const auxBand = createEl(doc, 'div');
    if (auxBand) {
        addClasses(auxBand, 'ravenvault-memory-aux');
    }

    const preflightEl = createEl(doc, 'div');
    if (preflightEl) {
        preflightEl.id = resolvedIds.preflightId;
        addClasses(preflightEl, 'ravenvault-episodic-preflight');
        setHiddenFlag(preflightEl, true);
    }

    const preflightHintEl = createEl(doc, 'small');
    if (preflightHintEl) {
        preflightHintEl.id = resolvedIds.preflightHintId;
        addClasses(preflightHintEl, 'ravenvault-episodic-preflight-hint');
        setAttr(preflightHintEl, 'data-tone', 'accent');
        setDataset(preflightHintEl, 'tone', 'accent');
        setAttr(preflightHintEl, 'role', 'status');
        setAttr(preflightHintEl, 'aria-live', 'polite');
    }

    const preflightActionsEl = createEl(doc, 'div');
    if (preflightActionsEl) {
        addClasses(preflightActionsEl, 'ravenvault-episodic-preflight-actions');
    }

    const backfillBtnEl = createButton(doc, {
        id: resolvedIds.backfillBtnId,
        label: 'Scan Earlier Messages',
        icon: 'fa-layer-group',
        variant: 'secondary',
        size: 'xs',
        title: 'Scan earlier chat replies in chronological batches to build chat memory',
        onClick: (ev) => handlers.onBackfill?.(ev),
    });

    const cancelBackfillBtnEl = createButton(doc, {
        id: resolvedIds.cancelBackfillBtnId,
        label: 'Cancel',
        icon: 'fa-stop',
        variant: 'ghost',
        tone: 'danger',
        size: 'xs',
        title: 'Cancel the currently running message scan',
        onClick: (ev) => handlers.onCancelBackfill?.(ev),
    });
    setHiddenFlag(cancelBackfillBtnEl, true);

    append(preflightActionsEl, backfillBtnEl);
    append(preflightActionsEl, cancelBackfillBtnEl);
    append(preflightEl, preflightHintEl);
    append(preflightEl, preflightActionsEl);
    append(auxBand, preflightEl);

    let backfillConfirmSeq = 0;
    let pendingBackfillConfirm = null;

    const backfillConfirmRes = createConfirmBar(doc, {
        id: resolvedIds.backfillConfirmId,
        messageId: resolvedIds.backfillConfirmMsgId,
        className: 'ravenvault-inline-confirm-bar',
        tone: 'accent',
        actions: [
            {
                id: resolvedIds.backfillConfirmYesId,
                label: 'Start Scan',
                icon: 'fa-play',
                variant: 'primary',
                size: 'xs',
                title: 'Start scanning earlier messages now',
                onClick: async () => {
                    const action = pendingBackfillConfirm;
                    closeBackfillConfirm({ restoreFocus: false });
                    if (typeof action?.onConfirm === 'function') {
                        await action.onConfirm();
                    }
                },
            },
            {
                id: resolvedIds.backfillConfirmNoId,
                label: 'Cancel',
                variant: 'secondary',
                size: 'xs',
                title: 'Keep existing timeline without scanning',
                onClick: () => {
                    closeBackfillConfirm({ restoreFocus: true });
                },
            },
        ],
    });
    const backfillConfirmEl = backfillConfirmRes.root;
    const backfillConfirmNoBtn = backfillConfirmRes.actionMap.get(resolvedIds.backfillConfirmNoId);
    backfillConfirmEl?.addEventListener?.('keydown', (ev) => {
        if (ev?.key === 'Escape' && isBackfillConfirmOpen()) {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            closeBackfillConfirm({ restoreFocus: true });
        }
    });
    append(auxBand, backfillConfirmEl);

    const activityEl = createStatusLine(doc, {
        id: resolvedIds.activityId,
        strip: true,
        busy: true,
        hidden: true,
    });
    append(auxBand, activityEl);

    const statusEl = createStatusLine(doc, {
        id: resolvedIds.statusId,
        text: 'No episodic facts recorded for this chat yet.',
        tone: 'neutral',
        className: 'ravenvault-modal-status',
    });
    append(auxBand, statusEl);
    append(root, auxBand);

    // 3. Full-Height Split Canvas (Timeline Browser | Guided 4-Part Memory Editor)
    const memoryGrid = createEl(doc, 'div');
    if (memoryGrid) {
        addClasses(memoryGrid, 'ravenvault-modal-grid', 'ravenvault-memory-grid');
    }

    // 3a. Left Pane: Searchable & Filterable Timeline Browser (borderless)
    const browserPane = createEl(doc, 'div');
    if (browserPane) {
        addClasses(browserPane, 'ravenvault-modal-pane', 'ravenvault-browser-pane', 'ravenvault-memory-browser-pane');
    }

    const filterSearchRow = createEl(doc, 'div');
    if (filterSearchRow) {
        addClasses(filterSearchRow, 'ravenvault-browser-search-row');
    }
    const filterSearchIcon = createIcon(doc, 'fa-magnifying-glass', 'ravenvault-search-icon');
    const filterInputEl = createEl(doc, 'input');
    if (filterInputEl) {
        filterInputEl.id = resolvedIds.filterInputId;
        addClasses(filterInputEl, 'text_pole', 'flex1', 'ravenvault-search-input');
        setAttr(filterInputEl, 'type', 'text');
        if ('type' in filterInputEl) filterInputEl.type = 'text';
        const ph = 'Search memories, entities, or time...';
        setAttr(filterInputEl, 'placeholder', ph);
        if ('placeholder' in filterInputEl) filterInputEl.placeholder = ph;
        setAttr(filterInputEl, 'aria-label', 'Search chat episodic memories');
    }
    const filterClearBtnEl = createButton(doc, {
        id: resolvedIds.filterClearBtnId,
        icon: 'fa-xmark',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-mini-btn ravenvault-search-clear-btn',
        title: 'Clear memory search',
        attrs: { 'aria-label': 'Clear memory search' },
        onClick: () => {
            if (filterInputEl) filterInputEl.value = '';
            filterQuery = '';
            showAllRows = false;
            rerenderList();
            filterInputEl?.focus?.();
        },
    });
    setHiddenFlag(filterClearBtnEl, true);
    append(filterSearchRow, filterSearchIcon);
    append(filterSearchRow, filterInputEl);
    append(filterSearchRow, filterClearBtnEl);

    const filterBarRow = createEl(doc, 'div');
    if (filterBarRow) {
        addClasses(filterBarRow, 'ravenvault-memory-filter-row');
    }
    const statusFilterEl = createEl(doc, 'select');
    if (statusFilterEl) {
        statusFilterEl.id = resolvedIds.statusFilterId;
        addClasses(statusFilterEl, 'text_pole', 'ravenvault-browser-select');
        setAttr(statusFilterEl, 'data-size', 'xs');
        setDataset(statusFilterEl, 'size', 'xs');
        setAttr(statusFilterEl, 'aria-label', 'Filter chat memories by view');
        for (const [val, lbl] of [
            ['active', 'View: Active'],
            ['threads', 'View: Open Threads'],
            ['secrets', 'View: Secrets & Beliefs'],
            ['manual', 'View: Manual & Edited'],
            ['superseded', 'View: Superseded & Expired'],
        ]) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = val;
                setText(opt, lbl);
                append(statusFilterEl, opt);
            }
        }
        statusFilterEl.value = 'active';
    }
    const filteredCountEl = createStatusLine(doc, {
        id: resolvedIds.filteredCountId,
        text: '0 shown',
        className: 'ravenvault-browser-count',
    });
    const resetFiltersBtnEl = createButton(doc, {
        id: resolvedIds.resetFiltersBtnId,
        label: 'Reset',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-mini-btn',
        title: 'Reset memory search and view filter',
        onClick: () => {
            if (filterInputEl) filterInputEl.value = '';
            if (statusFilterEl) statusFilterEl.value = 'active';
            filterQuery = '';
            filterStatus = 'active';
            showAllRows = false;
            rerenderList();
        },
    });
    setHiddenFlag(resetFiltersBtnEl, true);

    append(filterBarRow, wrapSelectWithCaret(doc, statusFilterEl, 'ravenvault-memory-status-filter-wrap'));
    append(filterBarRow, filteredCountEl);
    append(filterBarRow, resetFiltersBtnEl);

    const listEl = createEl(doc, 'div');
    if (listEl) {
        listEl.id = resolvedIds.listId;
        addClasses(listEl, 'ravenvault-episodic-list');
        setAttr(listEl, 'role', 'list');
        setAttr(listEl, 'aria-label', 'Chat episodic memories');
    }

    append(browserPane, filterSearchRow);
    append(browserPane, filterBarRow);
    append(browserPane, listEl);

    // 3b. Right Pane: Guided 4-Part Memory Editor (borderless)
    const editorPaneEl = createEl(doc, 'div');
    if (editorPaneEl) {
        addClasses(editorPaneEl, 'ravenvault-modal-pane', 'ravenvault-workbench-pane', 'ravenvault-memory-workbench-pane');
    }

    const editorToolbar = createEl(doc, 'div');
    if (editorToolbar) {
        addClasses(editorToolbar, 'ravenvault-modal-bar', 'ravenvault-workbench-toolbar', 'ravenvault-memory-editor-toolbar');
    }

    const editorStatusGroup = createEl(doc, 'div');
    if (editorStatusGroup) {
        addClasses(editorStatusGroup, 'ravenvault-memory-editor-status-group');
    }
    const dirtyBadgeEl = createBadge(doc, {
        id: resolvedIds.dirtyBadgeId,
        text: 'New memory',
        tone: 'neutral',
        state: 'draft',
        live: 'polite',
        className: 'ravenvault-dirty-badge',
    });
    const originBadgeEl = createBadge(doc, {
        id: resolvedIds.originBadgeId,
        text: 'Manual \u00B7 Protected',
        tone: 'accent',
        className: 'ravenvault-note-badge ravenvault-memory-origin-badge',
    });
    append(editorStatusGroup, dirtyBadgeEl);
    append(editorStatusGroup, originBadgeEl);

    const editorActionsGroup = createEl(doc, 'div');
    if (editorActionsGroup) {
        addClasses(editorActionsGroup, 'ravenvault-editor-actions');
    }
    const saveBtnEl = createButton(doc, {
        id: resolvedIds.saveBtnId,
        label: '',
        icon: 'fa-floppy-disk',
        variant: 'primary',
        size: 'sm',
        className: 'ravenvault-primary-btn rv-compact-save-btn',
        title: 'Save episodic memory (Ctrl+S / Cmd+S)',
        attrs: { 'aria-label': 'Save memory' },
        onClick: (ev) => handlers.onSaveMemory?.(ev),
    });
    if (saveBtnEl && canAppend(saveBtnEl)) {
        const isApplePlatform = typeof navigator !== 'undefined'
            && /Mac|iPhone|iPad|iPod/i.test(String(navigator.platform || navigator.userAgent || ''));
        const kbdEl = createEl(doc, 'kbd');
        if (kbdEl) {
            addClasses(kbdEl, 'rv-kbd');
            setAttr(kbdEl, 'aria-hidden', 'true');
            setText(kbdEl, isApplePlatform ? '\u2318S' : 'Ctrl+S');
            append(saveBtnEl, kbdEl);
        }
    }
    const editorSupersedeBtnEl = createButton(doc, {
        id: resolvedIds.editorSupersedeBtnId,
        label: 'Supersede',
        icon: 'fa-box-archive',
        variant: 'secondary',
        size: 'sm',
        title: 'Mark this episodic memory as superseded (reversible)',
        onClick: (ev) => {
            if (!selectedEdgeId) return;
            const target = findStoredEdge(selectedEdgeId);
            if (!target) return;
            if (target._isSuperseded) {
                handlers.onRestore?.(selectedEdgeId, target, ev);
            } else {
                handlers.onSupersede?.(selectedEdgeId, target, ev);
            }
        },
    });
    setHiddenFlag(editorSupersedeBtnEl, true);

    const deleteBtnEl = createButton(doc, {
        id: resolvedIds.deleteBtnId,
        label: '',
        icon: 'fa-trash',
        variant: 'ghost',
        tone: 'danger',
        size: 'sm',
        className: 'ravenvault-danger-ghost rv-icon-btn',
        title: 'Permanently delete this episodic memory on the active branch',
        attrs: { 'aria-label': 'Delete memory' },
        onClick: (ev) => {
            if (!selectedEdgeId) return;
            handlers.onDeleteMemory?.(selectedEdgeId, findStoredEdge(selectedEdgeId), ev);
        },
    });
    setHiddenFlag(deleteBtnEl, true);

    append(editorActionsGroup, saveBtnEl);
    append(editorActionsGroup, editorSupersedeBtnEl);
    append(editorActionsGroup, deleteBtnEl);
    append(editorToolbar, editorStatusGroup);
    append(editorToolbar, editorActionsGroup);

    const editorFormEl = createEl(doc, 'div');
    if (editorFormEl) {
        addClasses(editorFormEl, 'ravenvault-memory-editor-form');
    }

    // Section 1: Memory Fact Text
    const factSection = createEl(doc, 'div');
    if (factSection) addClasses(factSection, 'ravenvault-memory-section');
    const factHeader = createEl(doc, 'div');
    if (factHeader) addClasses(factHeader, 'ravenvault-memory-fact-header');
    const factLabel = createEl(doc, 'label');
    if (factLabel) {
        setAttr(factLabel, 'for', resolvedIds.factInputId);
        setText(factLabel, 'Memory Fact:');
    }
    const factLabelGroup = createEl(doc, 'span');
    const factTipBtn = createInfoTipButton(doc, {
        tooltip: 'Short, self-contained fact injected into future prompts when relevant (max 400 chars). Keep it concise and concrete.',
        ariaLabel: 'Help: Memory Fact',
    });
    const factCounterEl = createStatusLine(doc, {
        id: resolvedIds.factCounterId,
        text: '0 / 400 chars \u00B7 ~0 tok',
        tone: 'neutral',
        className: 'ravenvault-ide-telemetry ravenvault-memory-counter',
    });
    if (factLabelGroup && canAppend(factLabelGroup)) {
        addClasses(factLabelGroup, 'ravenvault-field-label', 'ravenvault-label-with-tip', 'ravenvault-memory-fact-label-wrap');
        append(factLabelGroup, factLabel);
        append(factLabelGroup, factTipBtn);
        append(factHeader, factLabelGroup);
    } else {
        addClasses(factLabel, 'ravenvault-field-label');
        append(factHeader, factLabel);
    }
    append(factHeader, factCounterEl);

    const factInputEl = createEl(doc, 'textarea');
    if (factInputEl) {
        factInputEl.id = resolvedIds.factInputId;
        addClasses(factInputEl, 'text_pole', 'ravenvault-memory-fact-input');
        setAttr(factInputEl, 'rows', '4');
        setAttr(factInputEl, 'maxlength', '400');
        setAttr(factInputEl, 'aria-label', 'Episodic memory fact text');
        const factPh = 'Write a concise scene fact, plot thread, character state, or flavor detail...';
        setAttr(factInputEl, 'placeholder', factPh);
        if ('placeholder' in factInputEl) factInputEl.placeholder = factPh;
    }
    append(factSection, factHeader);
    append(factSection, factInputEl);

    // Section 2: Kind & Thread Status
    const metaSection = createEl(doc, 'div');
    if (metaSection) addClasses(metaSection, 'ravenvault-memory-section', 'ravenvault-memory-field-grid');

    const kindSelectEl = createEl(doc, 'select');
    if (kindSelectEl) {
        kindSelectEl.id = resolvedIds.kindSelectId;
        addClasses(kindSelectEl, 'text_pole');
        setAttr(kindSelectEl, 'aria-label', 'Memory kind');
        for (const [val, lbl] of [
            ['state', 'State'],
            ['event', 'Event'],
            ['plot_thread', 'Plot Thread'],
            ['relationship', 'Relationship'],
            ['belief', 'Belief'],
        ]) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = val;
                setText(opt, lbl);
                append(kindSelectEl, opt);
            }
        }
        kindSelectEl.value = 'state';
    }
    const kindField = createFieldRow(doc, {
        label: 'Kind:',
        forId: resolvedIds.kindSelectId,
        controlNode: wrapSelectWithCaret(doc, kindSelectEl),
        tooltip: 'Categorizes this memory for retrieval and display: State (ongoing condition), Event (happened once), Plot Thread (active quest or goal), Relationship, or Belief.',
        tooltipAriaLabel: 'Help: Kind',
    });

    const threadStatusSelectEl = createEl(doc, 'select');
    if (threadStatusSelectEl) {
        threadStatusSelectEl.id = resolvedIds.threadStatusSelectId;
        addClasses(threadStatusSelectEl, 'text_pole');
        setAttr(threadStatusSelectEl, 'aria-label', 'Plot thread status');
        for (const [val, lbl] of [
            ['none', 'None'],
            ['open', 'Open'],
            ['progressed', 'Progressed'],
            ['resolved', 'Resolved'],
            ['abandoned', 'Abandoned'],
        ]) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = val;
                setText(opt, lbl);
                append(threadStatusSelectEl, opt);
            }
        }
        threadStatusSelectEl.value = 'none';
    }
    const threadField = createFieldRow(doc, {
        label: 'Thread Status:',
        forId: resolvedIds.threadStatusSelectId,
        controlNode: wrapSelectWithCaret(doc, threadStatusSelectEl),
        tooltip: 'Tracks plot-thread progress (Open, Progressed, Resolved, or Abandoned). Open threads remain prioritized until resolved.',
        tooltipAriaLabel: 'Help: Thread Status',
    });
    append(metaSection, kindField.root);
    append(metaSection, threadField.root);

    // Section 3: Visibility & Who Knows / Witnesses (hairline-separated)
    const visSection = createEl(doc, 'div');
    if (visSection) addClasses(visSection, 'ravenvault-subsection', 'ravenvault-memory-section');

    const visibilitySelectEl = createEl(doc, 'select');
    if (visibilitySelectEl) {
        visibilitySelectEl.id = resolvedIds.visibilitySelectId;
        addClasses(visibilitySelectEl, 'text_pole');
        setAttr(visibilitySelectEl, 'aria-label', 'Memory visibility');
        for (const [val, lbl] of [
            ['public', 'Public (Everyone)'],
            ['scene_local', 'Scene Local (Present witnesses)'],
            ['secret', 'Secret (Known By only)'],
        ]) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = val;
                setText(opt, lbl);
                append(visibilitySelectEl, opt);
            }
        }
        visibilitySelectEl.value = 'public';
    }
    const visField = createFieldRow(doc, {
        label: 'Visibility:',
        forId: resolvedIds.visibilitySelectId,
        controlNode: wrapSelectWithCaret(doc, visibilitySelectEl),
        tooltip: 'Controls who can know this memory: Public (everyone), Scene Local (only characters present in the scene), or Secret (restricted to Known By characters).',
        tooltipAriaLabel: 'Help: Visibility',
    });
    append(visSection, visField.root);

    const knownByRowEl = createEl(doc, 'div');
    if (knownByRowEl) {
        knownByRowEl.id = resolvedIds.knownByRowId;
        addClasses(knownByRowEl, 'ravenvault-memory-known-by-row');
        setHiddenFlag(knownByRowEl, true);
    }
    const knownByEditor = createChipEditor(doc, {
        id: resolvedIds.knownByEditorId,
        label: 'Known By / Witnesses',
        placeholder: 'Add character or witness and press Enter...',
        onChange: () => {
            syncVisibilityUi();
            handlers.onEditorInput?.();
        },
        onInputQuery: (q, inputEl) => handlers.onKnownByQuery?.(q, inputEl),
        onInputKeydown: (ev, inputEl) => handlers.onKnownByKeydown?.(ev, inputEl),
        onInputBlur: (ev, inputEl) => handlers.onKnownByBlur?.(ev, inputEl),
    });
    const knownByField = createFieldRow(doc, {
        label: 'Known By / Witnesses:',
        forId: `${resolvedIds.knownByEditorId}_input`,
        controlNode: knownByEditor.root,
        tooltip: 'Characters who know this secret or witnessed this scene-local event. In Character view, unlisted characters will not be told this fact.',
        tooltipAriaLabel: 'Help: Known By / Witnesses',
    });
    const restrictedHintEl = createStatusLine(doc, {
        id: resolvedIds.restrictedHintId,
        text: 'Add at least one witness or knower so this restricted memory can surface during chat.',
        tone: 'warn',
        state: 'warning',
        className: 'ravenvault-kv-warning ravenvault-memory-restricted-hint',
    });
    setHiddenFlag(restrictedHintEl, true);
    append(knownByRowEl, knownByField.root);
    append(knownByRowEl, restrictedHintEl);
    append(visSection, knownByRowEl);

    const provenanceRowEl = createEl(doc, 'div');
    if (provenanceRowEl) {
        provenanceRowEl.id = resolvedIds.provenanceRowId;
        addClasses(provenanceRowEl, 'ravenvault-memory-provenance');
        setHiddenFlag(provenanceRowEl, true);
    }
    const provenanceLabelEl = createEl(doc, 'small');
    if (provenanceLabelEl) {
        addClasses(provenanceLabelEl, 'ravenvault-hint');
        setText(provenanceLabelEl, 'Recorded belief & provenance details:');
    }
    const provenanceListEl = createEl(doc, 'div');
    if (provenanceListEl) {
        addClasses(provenanceListEl, 'ravenvault-memory-provenance-list');
    }
    append(provenanceRowEl, provenanceLabelEl);
    append(provenanceRowEl, provenanceListEl);
    append(visSection, provenanceRowEl);

    // Section 4: Timeline Anchor, Story Time & Linked Entity (hairline-separated)
    const anchorSection = createEl(doc, 'div');
    if (anchorSection) addClasses(anchorSection, 'ravenvault-subsection', 'ravenvault-memory-section');

    const storyTimeInputEl = createEl(doc, 'input');
    if (storyTimeInputEl) {
        storyTimeInputEl.id = resolvedIds.storyTimeInputId;
        addClasses(storyTimeInputEl, 'text_pole');
        setAttr(storyTimeInputEl, 'type', 'text');
        if ('type' in storyTimeInputEl) storyTimeInputEl.type = 'text';
        setAttr(storyTimeInputEl, 'maxlength', '80');
        const stPh = 'Optional: e.g. Day 2, Dusk';
        setAttr(storyTimeInputEl, 'placeholder', stPh);
        if ('placeholder' in storyTimeInputEl) storyTimeInputEl.placeholder = stPh;
        setAttr(storyTimeInputEl, 'aria-label', 'Story time label');
    }
    const storyTimeField = createFieldRow(doc, {
        label: 'Story Time:',
        forId: resolvedIds.storyTimeInputId,
        controlNode: storyTimeInputEl,
        tooltip: 'Optional in-world timestamp (for example, Day 2, Dusk) anchoring when this fact happened on the story timeline.',
        tooltipAriaLabel: 'Help: Story Time',
    });

    const subjectControlWrap = createEl(doc, 'div');
    if (subjectControlWrap) addClasses(subjectControlWrap, 'ravenvault-memory-subject-wrap');
    const subjectInputEl = createEl(doc, 'input');
    if (subjectInputEl) {
        subjectInputEl.id = resolvedIds.subjectInputId;
        addClasses(subjectInputEl, 'text_pole', 'flex1');
        setAttr(subjectInputEl, 'type', 'text');
        if ('type' in subjectInputEl) subjectInputEl.type = 'text';
        setAttr(subjectInputEl, 'maxlength', '120');
        setAttr(subjectInputEl, 'autocomplete', 'off');
        const subPh = 'Optional: link a character, location, or faction...';
        setAttr(subjectInputEl, 'placeholder', subPh);
        if ('placeholder' in subjectInputEl) subjectInputEl.placeholder = subPh;
        setAttr(subjectInputEl, 'aria-label', 'Linked entity name');
    }
    const openLoreBtnEl = createButton(doc, {
        id: resolvedIds.openLoreBtnId,
        label: 'Open in World Lore',
        icon: 'fa-arrow-up-right-from-square',
        variant: 'secondary',
        size: 'xs',
        title: 'Jump to the linked note in World Lore',
        onClick: (ev) => handlers.onOpenInLore?.(String(subjectInputEl?.value ?? '').trim(), ev),
    });
    setHiddenFlag(openLoreBtnEl, true);
    append(subjectControlWrap, subjectInputEl);
    append(subjectControlWrap, openLoreBtnEl);
    const subjectField = createFieldRow(doc, {
        label: 'Linked Entity:',
        forId: resolvedIds.subjectInputId,
        controlNode: subjectControlWrap,
        tooltip: 'Optional character, location, or faction this memory belongs to. Matches a World Lore note when present so you can jump straight to it.',
        tooltipAriaLabel: 'Help: Linked Entity',
    });

    const pinnedToggleRow = createEl(doc, 'div');
    if (pinnedToggleRow) addClasses(pinnedToggleRow, 'ravenvault-toggle-row', 'ravenvault-memory-pin-row');
    const pinnedLabel = createEl(doc, 'label');
    if (pinnedLabel) {
        addClasses(pinnedLabel, 'checkbox_label');
        setAttr(pinnedLabel, 'for', resolvedIds.pinnedCheckboxId);
    }
    const pinnedCheckboxEl = createEl(doc, 'input');
    if (pinnedCheckboxEl) {
        pinnedCheckboxEl.id = resolvedIds.pinnedCheckboxId;
        setAttr(pinnedCheckboxEl, 'type', 'checkbox');
        if ('type' in pinnedCheckboxEl) pinnedCheckboxEl.type = 'checkbox';
    }
    const pinnedSpan = createEl(doc, 'span');
    setText(pinnedSpan, 'Pin to whole chat (survives swipes & rewinds)');
    append(pinnedLabel, pinnedCheckboxEl);
    append(pinnedLabel, pinnedSpan);
    append(pinnedToggleRow, pinnedLabel);
    append(pinnedToggleRow, createInfoTipButton(doc, {
        tooltip: 'Always keeps this memory active across the entire chat — even if you rewind, edit earlier turns, or switch Alternate Greetings.',
        ariaLabel: 'Help: Pin to whole chat',
    }));

    const anchorHintEl = createEl(doc, 'small');
    if (anchorHintEl) {
        anchorHintEl.id = resolvedIds.anchorHintId;
        addClasses(anchorHintEl, 'ravenvault-hint');
        setText(anchorHintEl, 'Manual & edited memories are protected from Memory Sleep and turn re-extraction.');
    }

    append(anchorSection, storyTimeField.root);
    append(anchorSection, subjectField.root);
    append(anchorSection, pinnedToggleRow);
    append(anchorSection, anchorHintEl);

    append(editorFormEl, factSection);
    append(editorFormEl, metaSection);
    append(editorFormEl, visSection);
    append(editorFormEl, anchorSection);

    const memoryAutocomplete = createAutocompleteListbox(doc, {
        id: resolvedIds.autocompleteId,
    });

    append(editorPaneEl, editorToolbar);
    append(editorPaneEl, editorFormEl);
    append(editorPaneEl, memoryAutocomplete.root);

    append(memoryGrid, browserPane);
    append(memoryGrid, editorPaneEl);
    append(root, memoryGrid);

    // Internal UI state
    let currentlyBusy = false;
    let currentBusyOperation = '';
    let hasPreflightPending = false;
    let lastActiveList = [];
    let lastSupersededList = [];
    let lastChainsMap = {};
    let lastEmptyText = '';
    let filterQuery = '';
    let filterStatus = 'active';
    let showAllRows = false;
    let selectedEdgeId = '';
    let isEditorLoading = false;

    const ROW_CAP = 200;

    function findStoredEdge(edgeId) {
        if (!edgeId) return null;
        for (let i = 0; i < lastActiveList.length; i++) {
            const e = lastActiveList[i];
            if (String(e?.edgeId ?? e?.edge_id ?? '') === edgeId) {
                return { ...e, _isSuperseded: false };
            }
        }
        for (let i = 0; i < lastSupersededList.length; i++) {
            const e = lastSupersededList[i];
            if (String(e?.edgeId ?? e?.edge_id ?? '') === edgeId) {
                return { ...e, _isSuperseded: true };
            }
        }
        return null;
    }

    function updateFactCounter() {
        if (!factCounterEl) return;
        const val = String(factInputEl?.value ?? '');
        const len = val.length;
        const tok = estimateTokensClient(val);
        const tone = len > 280 ? 'warn' : 'neutral';
        setText(factCounterEl, `${len} / 400 chars \u00B7 ~${tok} tok`);
        setAttr(factCounterEl, 'data-tone', tone);
        setDataset(factCounterEl, 'tone', tone);
    }

    function syncVisibilityUi() {
        const vis = String(visibilitySelectEl?.value ?? 'public').trim().toLowerCase();
        const isRestricted = vis !== 'public';
        setHiddenFlag(knownByRowEl, !isRestricted);
        const currentKnowers = knownByEditor.getValues();
        setHiddenFlag(restrictedHintEl, !isRestricted || currentKnowers.length > 0);
    }

    function setOpenInLoreState({ visible = false, label = 'Open in World Lore', title = '' } = {}) {
        setHiddenFlag(openLoreBtnEl, !visible);
        if (openLoreBtnEl) {
            const span = openLoreBtnEl.querySelector?.('span');
            if (span) setText(span, label);
            if (title) {
                openLoreBtnEl.title = title;
                setAttr(openLoreBtnEl, 'title', title);
            }
        }
    }

    function setMemoryDirtyBadge(state = 'draft', text = '') {
        if (!dirtyBadgeEl) return;
        const stateMap = {
            draft: { label: text || 'New memory', tone: 'neutral' },
            saved: { label: text || 'Saved', tone: 'ready' },
            saving: { label: text || 'Saving...', tone: 'accent' },
            dirty: { label: text || 'Unsaved changes', tone: 'warn' },
        };
        const cfg = stateMap[state] || stateMap.draft;
        setText(dirtyBadgeEl, cfg.label);
        setAttr(dirtyBadgeEl, 'data-tone', cfg.tone);
        setDataset(dirtyBadgeEl, 'tone', cfg.tone);
        setAttr(dirtyBadgeEl, 'data-state', state);
        setDataset(dirtyBadgeEl, 'state', state);
    }

    function setOriginBadge(origin = 'manual', isPinned = false) {
        if (!originBadgeEl) return;
        const cleanOrigin = String(origin ?? 'extracted').trim().toLowerCase();
        if (cleanOrigin === 'manual') {
            updateBadgeTone(originBadgeEl, isPinned ? 'Manual \u00B7 Pinned' : 'Manual \u00B7 Protected', 'accent');
        } else if (cleanOrigin === 'edited') {
            updateBadgeTone(originBadgeEl, isPinned ? 'Edited \u00B7 Pinned' : 'Edited \u00B7 Protected', 'accent');
        } else {
            updateBadgeTone(originBadgeEl, isPinned ? 'AI-Extracted \u00B7 Pinned' : 'AI-Extracted', 'neutral');
        }
    }

    function renderProvenancePills(edge) {
        if (!provenanceRowEl || !provenanceListEl) return;
        if (typeof provenanceListEl.replaceChildren === 'function') {
            provenanceListEl.replaceChildren();
        } else if (Array.isArray(provenanceListEl.children)) {
            provenanceListEl.children.length = 0;
        }
        const eps = Array.isArray(edge?.epistemics) ? edge.epistemics : [];
        const notable = eps.filter(ep => {
            const st = String(ep?.epistemicState ?? ep?.epistemic_state ?? '').trim().toLowerCase();
            return st === 'told_by' || st === 'false_belief';
        });
        if (notable.length === 0) {
            setHiddenFlag(provenanceRowEl, true);
            return;
        }
        for (const ep of notable) {
            const st = String(ep?.epistemicState ?? ep?.epistemic_state ?? '').trim().toLowerCase();
            const holder = String(ep?.holderRaw ?? ep?.holder_raw ?? ep?.holderKey ?? '').trim();
            if (st === 'false_belief') {
                const belief = String(ep?.believedFactText ?? ep?.believed_fact_text ?? '').trim();
                const badge = createBadge(doc, {
                    text: holder ? `False belief (${holder}): ${belief}` : `False belief: ${belief}`,
                    tone: 'warn',
                    className: 'ravenvault-note-badge',
                });
                append(provenanceListEl, badge);
            } else if (st === 'told_by') {
                const src = String(ep?.sourceEntityRaw ?? ep?.source_entity_raw ?? '').trim();
                const badge = createBadge(doc, {
                    text: src && holder ? `${holder} told by ${src}` : `Told by ${src || holder}`,
                    tone: 'accent',
                    className: 'ravenvault-note-badge',
                });
                append(provenanceListEl, badge);
            }
        }
        setHiddenFlag(provenanceRowEl, false);
    }

    function updateAnchorHint({ isNew = false, edge = null, isPinned = false } = {}) {
        if (!anchorHintEl) return;
        if (isPinned) {
            setText(
                anchorHintEl,
                'Pinned across the whole chat (survives Alternate Greetings, swipes & rewinds). Protected from Memory Sleep & turn re-extraction.',
            );
            return;
        }
        if (isNew) {
            setText(
                anchorHintEl,
                'Anchored to the current chat turn (rewinds cleanly if you rewind earlier). Protected from Memory Sleep & turn re-extraction.',
            );
            return;
        }
        const rawMes = edge?.sourceMesId ?? edge?.source_mes_id;
        const turnText = (rawMes !== null && rawMes !== undefined && Number.isFinite(Number(rawMes)) && Number(rawMes) >= 0)
            ? `Anchored to Turn ${Math.floor(Number(rawMes)) + 1}`
            : 'Turn-anchored';
        setText(
            anchorHintEl,
            `${turnText}. Manual & edited memories are protected from Memory Sleep & turn re-extraction.`,
        );
    }

    function getMemoryDraft() {
        const vis = String(visibilitySelectEl?.value ?? 'public').trim().toLowerCase();
        return {
            factText: String(factInputEl?.value ?? ''),
            edgeKind: String(kindSelectEl?.value ?? 'state').trim().toLowerCase() || 'state',
            threadStatus: String(threadStatusSelectEl?.value ?? 'none').trim().toLowerCase() || 'none',
            visibility: vis === 'secret' || vis === 'scene_local' ? vis : 'public',
            knownBy: knownByEditor.getValues(),
            subjectRaw: String(subjectInputEl?.value ?? ''),
            storyTimeLabel: String(storyTimeInputEl?.value ?? ''),
            isPinned: Boolean(pinnedCheckboxEl?.checked),
        };
    }

    function loadMemoryIntoEditor(edge, { isSuperseded = false } = {}) {
        isEditorLoading = true;
        try {
            const eid = String(edge?.edgeId ?? edge?.edge_id ?? '').trim();
            selectedEdgeId = eid;
            if (factInputEl) factInputEl.value = String(edge?.factText ?? edge?.fact_text ?? '');
            if (kindSelectEl) kindSelectEl.value = String(edge?.edgeKind ?? edge?.edge_kind ?? 'state').trim().toLowerCase() || 'state';
            if (threadStatusSelectEl) threadStatusSelectEl.value = String(edge?.threadStatus ?? edge?.thread_status ?? 'none').trim().toLowerCase() || 'none';
            const visRaw = String(edge?.visibility ?? 'public').trim().toLowerCase();
            if (visibilitySelectEl) visibilitySelectEl.value = (visRaw === 'secret' || visRaw === 'scene_local') ? visRaw : 'public';
            if (storyTimeInputEl) storyTimeInputEl.value = String(edge?.storyTimeLabel ?? edge?.story_time_label ?? '');
            if (subjectInputEl) subjectInputEl.value = String(edge?.subjectRaw ?? edge?.subject_raw ?? '');
            const isPinnedVal = Boolean(edge?.isPinned ?? edge?.is_pinned);
            if (pinnedCheckboxEl) pinnedCheckboxEl.checked = isPinnedVal;

            // Pre-populate Known By with all current truth-state holders (direct_witness, present_in_scene, told_by)
            const eps = Array.isArray(edge?.epistemics) ? edge.epistemics : [];
            const truthHolders = [];
            const seenKeys = new Set();
            for (const ep of eps) {
                const st = String(ep?.epistemicState ?? ep?.epistemic_state ?? '').trim().toLowerCase();
                if (st !== 'direct_witness' && st !== 'present_in_scene' && st !== 'told_by') continue;
                const hRaw = String(ep?.holderRaw ?? ep?.holder_raw ?? ep?.holderKey ?? ep?.holder_key ?? '').trim();
                const hk = hRaw.toLowerCase();
                if (!hRaw || seenKeys.has(hk)) continue;
                seenKeys.add(hk);
                truthHolders.push(hRaw);
            }
            knownByEditor.setValues(truthHolders);
            renderProvenancePills(edge);
            syncVisibilityUi();
            updateFactCounter();
            setOriginBadge(edge?.origin ?? 'extracted', isPinnedVal);
            updateAnchorHint({ isNew: false, edge, isPinned: isPinnedVal });
            setMemoryDirtyBadge('saved', isSuperseded ? 'Superseded' : 'Saved');

            if (editorSupersedeBtnEl) {
                setHiddenFlag(editorSupersedeBtnEl, !eid);
                const btnSpan = editorSupersedeBtnEl.querySelector?.('span');
                const btnIcon = editorSupersedeBtnEl.querySelector?.('i');
                if (btnSpan) setText(btnSpan, isSuperseded ? 'Restore' : 'Supersede');
                if (btnIcon) {
                    toggleClass(btnIcon, 'fa-rotate-left', isSuperseded);
                    toggleClass(btnIcon, 'fa-box-archive', !isSuperseded);
                }
                editorSupersedeBtnEl.title = isSuperseded
                    ? 'Restore this superseded or expired memory to active timeline'
                    : 'Mark this episodic memory as superseded (reversible)';
            }
            setHiddenFlag(deleteBtnEl, !eid);
            syncSelectedRowHighlight();
        } finally {
            isEditorLoading = false;
        }
    }

    function resetMemoryEditorToNew({ defaultPinned = false, defaultVisibility = 'public', defaultKnownBy = [] } = {}) {
        isEditorLoading = true;
        try {
            selectedEdgeId = '';
            if (factInputEl) factInputEl.value = '';
            if (kindSelectEl) kindSelectEl.value = 'state';
            if (threadStatusSelectEl) threadStatusSelectEl.value = 'none';
            if (visibilitySelectEl) visibilitySelectEl.value = defaultVisibility;
            if (storyTimeInputEl) storyTimeInputEl.value = '';
            if (subjectInputEl) subjectInputEl.value = '';
            if (pinnedCheckboxEl) pinnedCheckboxEl.checked = Boolean(defaultPinned);
            knownByEditor.setValues(Array.isArray(defaultKnownBy) ? defaultKnownBy : []);
            renderProvenancePills(null);
            syncVisibilityUi();
            updateFactCounter();
            setOriginBadge('manual', Boolean(defaultPinned));
            updateAnchorHint({ isNew: true, isPinned: Boolean(defaultPinned) });
            setMemoryDirtyBadge('draft', 'New memory');
            setOpenInLoreState({ visible: false });
            setHiddenFlag(editorSupersedeBtnEl, true);
            setHiddenFlag(deleteBtnEl, true);
            syncSelectedRowHighlight();
        } finally {
            isEditorLoading = false;
        }
    }

    function syncSelectedRowHighlight() {
        const rows = typeof listEl?.querySelectorAll === 'function'
            ? listEl.querySelectorAll('.ravenvault-episodic-row')
            : [];
        for (const row of (rows || [])) {
            const eid = row?.getAttribute?.('data-edge-id') || '';
            const active = Boolean(selectedEdgeId && eid === selectedEdgeId);
            toggleClass(row, 'is-active', active);
            const selBtn = row?.querySelector?.('.ravenvault-episodic-select');
            if (selBtn) {
                setAttr(selBtn, 'aria-current', active ? 'true' : 'false');
            }
        }
    }

    // Bind editor form listeners
    factInputEl?.addEventListener?.('input', () => {
        updateFactCounter();
        if (!isEditorLoading) handlers.onEditorInput?.();
    });
    kindSelectEl?.addEventListener?.('change', () => {
        if (!isEditorLoading) {
            if (kindSelectEl.value === 'plot_thread' && threadStatusSelectEl?.value === 'none') {
                threadStatusSelectEl.value = 'open';
            }
            handlers.onEditorInput?.();
        }
    });
    threadStatusSelectEl?.addEventListener?.('change', () => {
        if (!isEditorLoading) handlers.onEditorInput?.();
    });
    visibilitySelectEl?.addEventListener?.('change', () => {
        syncVisibilityUi();
        if (!isEditorLoading) handlers.onEditorInput?.('visibility-changed');
    });
    storyTimeInputEl?.addEventListener?.('input', () => {
        if (!isEditorLoading) handlers.onEditorInput?.();
    });
    subjectInputEl?.addEventListener?.('input', () => {
        if (!isEditorLoading) {
            handlers.onEditorInput?.('subject-changed');
            handlers.onSubjectQuery?.(String(subjectInputEl.value ?? ''), subjectInputEl);
        }
    });
    subjectInputEl?.addEventListener?.('keydown', (ev) => handlers.onSubjectKeydown?.(ev, subjectInputEl));
    subjectInputEl?.addEventListener?.('blur', (ev) => handlers.onSubjectBlur?.(ev, subjectInputEl));
    pinnedCheckboxEl?.addEventListener?.('change', () => {
        const pinVal = Boolean(pinnedCheckboxEl.checked);
        updateAnchorHint({ isNew: !selectedEdgeId, edge: findStoredEdge(selectedEdgeId), isPinned: pinVal });
        if (!isEditorLoading) handlers.onEditorInput?.();
    });

    filterInputEl?.addEventListener?.('input', () => {
        filterQuery = String(filterInputEl.value ?? '');
        showAllRows = false;
        rerenderList();
    });
    statusFilterEl?.addEventListener?.('change', () => {
        filterStatus = String(statusFilterEl.value ?? 'active');
        showAllRows = false;
        rerenderList();
    });

    function isBackfillConfirmOpen() {
        return Boolean(backfillConfirmEl && !backfillConfirmEl.hidden);
    }

    function closeBackfillConfirm({ restoreFocus = false } = {}) {
        const closeSeq = ++backfillConfirmSeq;
        const returnFocusTo = pendingBackfillConfirm?.returnFocusTo ?? null;
        pendingBackfillConfirm = null;
        setHiddenFlag(backfillConfirmEl, true);
        if (restoreFocus && typeof returnFocusTo?.focus === 'function' && backfillConfirmSeq === closeSeq) {
            returnFocusTo.focus();
        }
    }

    function openBackfillConfirm({
        message = '',
        tone = 'accent',
        returnFocusTo = backfillBtnEl,
        onConfirm = null,
    } = {}) {
        closeBackfillConfirm({ restoreFocus: false });
        backfillConfirmSeq += 1;
        pendingBackfillConfirm = {
            returnFocusTo: returnFocusTo || backfillBtnEl,
            onConfirm: typeof onConfirm === 'function' ? onConfirm : null,
        };
        if (backfillConfirmRes.messageEl) {
            setText(backfillConfirmRes.messageEl, message);
        }
        if (backfillConfirmEl) {
            const resolvedTone = mapStateToTone(tone, 'accent');
            setAttr(backfillConfirmEl, 'data-tone', resolvedTone);
            setDataset(backfillConfirmEl, 'tone', resolvedTone);
        }
        setHiddenFlag(backfillConfirmEl, false);
        backfillConfirmNoBtn?.focus?.();
    }

    function syncPreflightVisibility() {
        const showPreflight = Boolean(hasPreflightPending || (currentlyBusy && currentBusyOperation === 'backfill'));
        setHiddenFlag(preflightEl, !showPreflight);
    }

    function setPreflight(info = null) {
        const hintText = String(info?.hintText ?? '').trim();
        const visible = Boolean(info && info.visible && hintText);
        const tone = mapStateToTone(info?.tone, 'accent');
        hasPreflightPending = visible;
        if (preflightHintEl) {
            setText(preflightHintEl, visible ? hintText : '');
            setAttr(preflightHintEl, 'data-tone', tone);
            setDataset(preflightHintEl, 'tone', tone);
        }
        if (!visible && isBackfillConfirmOpen()) {
            closeBackfillConfirm({ restoreFocus: false });
        }
        syncPreflightVisibility();
    }

    function updateBadgeTone(badgeEl, text, tone) {
        if (!badgeEl) return;
        setText(badgeEl, text);
        setAttr(badgeEl, 'data-tone', tone);
        setDataset(badgeEl, 'tone', tone);
    }

    function setStatus(message, state = 'neutral') {
        if (!statusEl) return;
        setStatusLineState(statusEl, message, { state });
    }

    function setBusy(busy, activityMsg = '', { operation = 'consolidate' } = {}) {
        const wasBusy = currentlyBusy;
        const prevOp = currentBusyOperation;
        currentlyBusy = Boolean(busy);
        currentBusyOperation = currentlyBusy
            ? (operation === 'backfill' ? 'backfill' : (operation === 'memory-write' ? 'memory-write' : 'consolidate'))
            : '';
        const isBackfillBusy = currentlyBusy && currentBusyOperation === 'backfill';
        const isConsolidateBusy = currentlyBusy && currentBusyOperation === 'consolidate';
        const activeElBefore = doc?.activeElement ?? null;

        root?.setAttribute?.('aria-busy', currentlyBusy ? 'true' : 'false');
        setStatusLineState(
            activityEl,
            currentlyBusy
                ? (activityMsg || (isBackfillBusy ? 'Backfilling earlier messages...' : 'Running Memory Sleep...'))
                : '',
            { busy: currentlyBusy, tone: 'accent', hideWhenEmpty: true },
        );
        if (currentlyBusy && isBackfillConfirmOpen()) {
            closeBackfillConfirm({ restoreFocus: false });
        }
        setHiddenFlag(cancelBtnEl, !isConsolidateBusy);
        setHiddenFlag(cancelBackfillBtnEl, !isBackfillBusy);
        for (const btn of [consolidateBtnEl, backfillBtnEl, refreshBtnEl, newMemoryBtnEl, saveBtnEl, editorSupersedeBtnEl, deleteBtnEl]) {
            if (!btn) continue;
            if ('disabled' in btn) btn.disabled = currentlyBusy;
            setAttr(btn, 'aria-disabled', currentlyBusy ? 'true' : 'false');
            toggleClass(btn, 'is-disabled', currentlyBusy);
            toggleClass(btn, 'ravenvault-btn-disabled', currentlyBusy);
        }
        if (backfillBtnEl) {
            setAttr(backfillBtnEl, 'aria-busy', isBackfillBusy ? 'true' : 'false');
            const bfIcon = backfillBtnEl.querySelector?.('i');
            if (bfIcon) {
                toggleClass(bfIcon, 'fa-layer-group', !isBackfillBusy);
                toggleClass(bfIcon, 'fa-spinner', isBackfillBusy);
                toggleClass(bfIcon, 'fa-spin', isBackfillBusy);
            }
        }
        if (modeSelectEl && 'disabled' in modeSelectEl) {
            modeSelectEl.disabled = currentlyBusy;
            setAttr(modeSelectEl, 'aria-disabled', currentlyBusy ? 'true' : 'false');
        }
        const rawSupBtns = typeof listEl?.querySelectorAll === 'function'
            ? listEl.querySelectorAll('.ravenvault-episodic-supersede-btn')
            : [];
        for (const supBtn of (rawSupBtns || [])) {
            if (!supBtn) continue;
            if ('disabled' in supBtn) supBtn.disabled = currentlyBusy;
            setAttr(supBtn, 'aria-disabled', currentlyBusy ? 'true' : 'false');
            toggleClass(supBtn, 'is-disabled', currentlyBusy);
            toggleClass(supBtn, 'ravenvault-btn-disabled', currentlyBusy);
        }
        syncPreflightVisibility();

        if (wasBusy && !currentlyBusy) {
            if (prevOp === 'backfill' && activeElBefore === cancelBackfillBtnEl) {
                const nextFocus = (hasPreflightPending && backfillBtnEl && !backfillBtnEl.disabled)
                    ? backfillBtnEl
                    : refreshBtnEl;
                nextFocus?.focus?.();
            } else if (prevOp === 'consolidate' && activeElBefore === cancelBtnEl) {
                consolidateBtnEl?.focus?.();
            }
        }
    }

    function summarizeEpistemicBadges(edge) {
        const eps = Array.isArray(edge?.epistemics) ? edge.epistemics : [];
        const grouped = new Map();
        for (const ep of eps) {
            if (!ep || typeof ep !== 'object') continue;
            const rawState = String(ep.epistemicState ?? ep.epistemic_state ?? '').trim().toLowerCase();
            if (!rawState) continue;
            if (!grouped.has(rawState)) grouped.set(rawState, []);
            grouped.get(rawState).push(ep);
        }

        const badges = [];
        const order = [
            ['direct_witness', 'Witnessed', 'ready'],
            ['present_in_scene', 'Present', 'neutral'],
            ['told_by', 'Told by', 'accent'],
            ['false_belief', 'False belief', 'warn'],
        ];

        for (const [stateKey, baseLabel, tone] of order) {
            const rows = grouped.get(stateKey);
            if (!rows || rows.length === 0) continue;
            const holders = rows
                .map(r => String(r.holderRaw ?? r.holder_raw ?? r.holderKey ?? r.holder_key ?? '').trim())
                .filter(Boolean);
            let label = baseLabel;
            let titleText = holders.length > 0 ? `${baseLabel}: ${holders.join(', ')}` : baseLabel;
            if (stateKey === 'told_by') {
                const sources = [...new Set(
                    rows
                        .map(r => String(r.sourceEntityRaw ?? r.source_entity_raw ?? '').trim())
                        .filter(Boolean),
                )];
                if (sources.length === 1) {
                    label = `Told by ${sources[0]}`;
                }
                if (sources.length > 0 && holders.length > 0) {
                    titleText = `Told by ${sources.join(', ')} to ${holders.join(', ')}`;
                }
            } else if (stateKey === 'false_belief') {
                const beliefs = rows
                    .map(r => {
                        const h = String(r.holderRaw ?? r.holder_raw ?? '').trim();
                        const b = String(r.believedFactText ?? r.believed_fact_text ?? '').trim();
                        return h && b ? `${h}: ${b}` : (b || h);
                    })
                    .filter(Boolean);
                if (beliefs.length > 0) {
                    titleText = `False belief (${beliefs.join('; ')})`;
                }
            }
            badges.push({ label, tone, title: titleText });
        }

        if (badges.length === 0) {
            badges.push({
                label: 'Present',
                tone: 'neutral',
                title: 'Visible in active scene timeline',
            });
        }
        return badges;
    }

    function clearList() {
        if (!listEl) return;
        if (typeof listEl.replaceChildren === 'function') {
            listEl.replaceChildren();
        } else if (Array.isArray(listEl.children)) {
            listEl.children.length = 0;
        }
    }

    function getFilteredList() {
        const isSupView = filterStatus === 'superseded';
        const base = isSupView ? lastSupersededList : lastActiveList;
        const q = String(filterQuery ?? '').trim().toLowerCase();

        return base.filter(edge => {
            if (!edge || typeof edge !== 'object') return false;
            const factText = String(edge.factText ?? edge.fact_text ?? '').trim();
            if (!factText) return false;

            if (filterStatus === 'threads') {
                const st = String(edge.threadStatus ?? edge.thread_status ?? '').toLowerCase();
                const kd = String(edge.edgeKind ?? edge.edge_kind ?? '').toLowerCase();
                if (!(st === 'open' || st === 'progressed' || (kd === 'plot_thread' && st !== 'resolved' && st !== 'abandoned'))) {
                    return false;
                }
            } else if (filterStatus === 'secrets') {
                const vis = String(edge.visibility ?? 'public').toLowerCase();
                const eps = Array.isArray(edge.epistemics) ? edge.epistemics : [];
                const hasSpecialEp = eps.some(ep => {
                    const st = String(ep?.epistemicState ?? ep?.epistemic_state ?? '').toLowerCase();
                    return st === 'false_belief' || st === 'told_by';
                });
                if (vis === 'public' && !hasSpecialEp) return false;
            } else if (filterStatus === 'manual') {
                const orig = String(edge.origin ?? 'extracted').toLowerCase();
                if (orig !== 'manual' && orig !== 'edited') return false;
            }

            if (q) {
                const hay = [
                    factText,
                    String(edge.subjectRaw ?? edge.subject_raw ?? ''),
                    String(edge.storyTimeLabel ?? edge.story_time_label ?? ''),
                    String(edge.eventTimeLabel ?? edge.event_time_label ?? ''),
                    String(edge.arcId ?? edge.arc_id ?? ''),
                ].join(' ');
                if (!hay.toLowerCase().includes(q) && !fuzzyMatchText(factText, q).matched) {
                    return false;
                }
            }
            return true;
        });
    }

    function rerenderList() {
        const hasFilters = Boolean(String(filterQuery ?? '').trim() || filterStatus !== 'active');
        setHiddenFlag(filterClearBtnEl, !String(filterQuery ?? '').trim());
        setHiddenFlag(resetFiltersBtnEl, !hasFilters);

        const filtered = getFilteredList();
        const isSupView = filterStatus === 'superseded';
        if (filteredCountEl) {
            setText(
                filteredCountEl,
                `${filtered.length} ${isSupView ? 'superseded' : (filtered.length === 1 ? 'memory' : 'memories')}`,
            );
        }

        if (!listEl || !canAppend(listEl)) return;
        clearList();

        if (filtered.length === 0) {
            const emptyEl = createEl(doc, 'div');
            if (emptyEl) {
                addClasses(emptyEl, 'ravenvault-episodic-empty');
                const fallbackEmpty = hasFilters
                    ? 'No memories match the current search or filter.'
                    : (isSupView
                        ? 'No superseded or expired memories on this chat branch.'
                        : (lastEmptyText || 'No active episodic facts on this chat branch yet.'));
                setText(emptyEl, fallbackEmpty);
                append(listEl, emptyEl);
            }
            return;
        }

        const displayList = (!showAllRows && filtered.length > ROW_CAP)
            ? filtered.slice(0, ROW_CAP)
            : filtered;
        const sink = typeof doc.createDocumentFragment === 'function'
            ? doc.createDocumentFragment()
            : listEl;

        for (const edge of displayList) {
            const edgeId = String(edge.edgeId ?? edge.edge_id ?? '').trim();
            const factText = String(edge.factText ?? edge.fact_text ?? '').trim();
            if (!factText) continue;

            const isPinnedVal = Boolean(edge.isPinned ?? edge.is_pinned);
            const originVal = String(edge.origin ?? 'extracted').trim().toLowerCase();
            const timeLabel = String(edge.storyTimeLabel ?? edge.story_time_label ?? '').trim();
            const rawMesId = edge.sourceMesId ?? edge.source_mes_id;
            const hasValidMesId = (
                rawMesId !== null
                && rawMesId !== undefined
                && rawMesId !== ''
                && typeof rawMesId !== 'boolean'
                && Number.isFinite(Number(rawMesId))
                && Number(rawMesId) >= 0
            );
            const displayTime = timeLabel || (isPinnedVal ? 'Pinned' : (hasValidMesId ? `Turn ${Math.floor(Number(rawMesId)) + 1}` : ''));
            const visibility = String(edge.visibility ?? 'public').trim().toLowerCase();
            const threadStatus = String(edge.threadStatus ?? edge.thread_status ?? 'none').trim().toLowerCase();
            const isActiveSelected = Boolean(selectedEdgeId && edgeId === selectedEdgeId);

            const rowEl = createEl(doc, 'div');
            if (!rowEl) continue;
            addClasses(rowEl, 'ravenvault-episodic-row');
            if (isActiveSelected) addClasses(rowEl, 'is-active');
            setAttr(rowEl, 'role', 'listitem');
            if (edgeId) {
                setAttr(rowEl, 'data-edge-id', edgeId);
                setDataset(rowEl, 'edgeId', edgeId);
            }

            // Accessible sibling <button> for row selection (zero nested interactive roles!)
            const selectBtn = createEl(doc, 'button');
            if (selectBtn) {
                setAttr(selectBtn, 'type', 'button');
                if ('type' in selectBtn) selectBtn.type = 'button';
                addClasses(selectBtn, 'ravenvault-episodic-select');
                setAttr(selectBtn, 'aria-current', isActiveSelected ? 'true' : 'false');
                selectBtn.addEventListener?.('click', (ev) => {
                    handlers.onSelectEdge?.(edgeId, { ...edge, _isSuperseded: isSupView }, ev);
                });
            }

            const metaEl = createEl(doc, 'span');
            if (metaEl) {
                addClasses(metaEl, 'ravenvault-episodic-row-meta');

                if (displayTime) {
                    const timeEl = createEl(doc, 'span');
                    if (timeEl) {
                        addClasses(timeEl, 'ravenvault-episodic-time');
                        setText(timeEl, displayTime);
                        append(metaEl, timeEl);
                    }
                }

                if (isPinnedVal) {
                    append(metaEl, createBadge(doc, {
                        text: 'Pinned',
                        tone: 'accent',
                        className: 'ravenvault-note-badge',
                    }));
                }

                if (originVal === 'manual' || originVal === 'edited') {
                    append(metaEl, createBadge(doc, {
                        text: originVal === 'manual' ? 'Manual' : 'Edited',
                        tone: 'accent',
                        className: 'ravenvault-note-badge',
                    }));
                }

                if (visibility === 'secret') {
                    append(metaEl, createBadge(doc, {
                        text: 'Secret',
                        tone: 'warn',
                        className: 'ravenvault-note-badge',
                    }));
                } else if (visibility === 'scene_local') {
                    append(metaEl, createBadge(doc, {
                        text: 'Scene Local',
                        tone: 'warn',
                        className: 'ravenvault-note-badge',
                    }));
                }

                if (threadStatus === 'open' || threadStatus === 'progressed') {
                    append(metaEl, createBadge(doc, {
                        text: threadStatus === 'progressed' ? 'Thread progressed' : 'Open thread',
                        tone: 'accent',
                        className: 'ravenvault-note-badge',
                    }));
                }

                if (isSupView) {
                    const reasonLabel = String(edge.supersessionReason ?? edge.supersession_reason ?? '').toLowerCase() === 'expired'
                        ? 'Expired'
                        : 'Superseded';
                    append(metaEl, createBadge(doc, {
                        text: reasonLabel,
                        tone: 'neutral',
                        className: 'ravenvault-note-badge',
                    }));
                }

                for (const badgeInfo of summarizeEpistemicBadges(edge)) {
                    const epBadge = createBadge(doc, {
                        text: badgeInfo.label,
                        tone: badgeInfo.tone,
                        className: 'ravenvault-note-badge ravenvault-episodic-epistemic-badge',
                    });
                    if (epBadge && badgeInfo.title) {
                        epBadge.title = badgeInfo.title;
                        setAttr(epBadge, 'title', badgeInfo.title);
                    }
                    append(metaEl, epBadge);
                }

                append(selectBtn, metaEl);
            }

            const factEl = createEl(doc, 'span');
            if (factEl) {
                addClasses(factEl, 'ravenvault-episodic-fact');
                const activeQuery = String(filterQuery ?? '').trim();
                const factHit = activeQuery ? fuzzyMatchText(factText, activeQuery) : null;
                if (factHit?.matched && factHit.indices.length > 0) {
                    renderHighlightedText(doc, factEl, factText, factHit.indices);
                } else {
                    setText(factEl, factText);
                }
                append(selectBtn, factEl);
            }

            const chainEntry = !isSupView && edgeId && Object.prototype.hasOwnProperty.call(lastChainsMap, edgeId)
                ? lastChainsMap[edgeId]
                : null;
            const chainNodes = Array.isArray(chainEntry?.chain) ? chainEntry.chain : [];
            if (chainNodes.length > 1) {
                const stepLabels = chainNodes
                    .map(node => {
                        if (!node || typeof node !== 'object') return '';
                        const rawFact = String(node.factText ?? node.fact_text ?? '').trim();
                        const fallbackTriple = [
                            String(node.subjectRaw ?? node.subject_raw ?? '').trim(),
                            String(node.predicate ?? '').trim(),
                            String(node.objectRaw ?? node.object_raw ?? '').trim(),
                        ].filter(Boolean).join(' ');
                        const label = rawFact || fallbackTriple;
                        if (!label) return '';
                        return label.length > 52 ? `${label.slice(0, 49).trim()}...` : label;
                    })
                    .filter(Boolean);
                if (stepLabels.length > 1) {
                    const causalEl = createEl(doc, 'span');
                    if (causalEl) {
                        addClasses(causalEl, 'ravenvault-episodic-causal');
                        const fullChainText = stepLabels.join(' -> ');
                        causalEl.title = `Causal chain: ${fullChainText}`;
                        setAttr(causalEl, 'title', `Causal chain: ${fullChainText}`);
                        append(causalEl, createIcon(doc, 'fa-link', 'ravenvault-episodic-causal-icon'));
                        const causalTextEl = createEl(doc, 'span');
                        if (causalTextEl) {
                            setText(causalTextEl, fullChainText);
                            append(causalEl, causalTextEl);
                        }
                        append(selectBtn, causalEl);
                    }
                }
            }

            append(rowEl, selectBtn);

            if (edgeId) {
                const actionBtn = createButton(doc, {
                    label: isSupView ? 'Restore' : 'Supersede',
                    icon: isSupView ? 'fa-rotate-left' : 'fa-xmark',
                    variant: 'ghost',
                    size: 'xs',
                    disabled: currentlyBusy,
                    className: 'ravenvault-episodic-supersede-btn',
                    title: isSupView
                        ? 'Restore this superseded or expired memory to the active branch'
                        : 'Mark this episodic fact as superseded on the active branch',
                    attrs: { 'data-edge-id': edgeId },
                    onClick: (ev) => {
                        if (isSupView) {
                            handlers.onRestore?.(edgeId, edge, ev);
                        } else {
                            handlers.onSupersede?.(edgeId, edge, ev);
                        }
                    },
                });
                append(rowEl, actionBtn);
            }

            append(sink, rowEl);
        }

        if (!showAllRows && filtered.length > ROW_CAP) {
            const capWrap = createEl(doc, 'div');
            if (capWrap) {
                addClasses(capWrap, 'ravenvault-episodic-cap-row');
                const capNoteEl = createEl(doc, 'span');
                if (capNoteEl) {
                    addClasses(capNoteEl, 'ravenvault-episodic-cap-note');
                    setText(capNoteEl, `Showing ${ROW_CAP} of ${filtered.length} ${isSupView ? 'superseded' : 'active'} memories.`);
                    append(capWrap, capNoteEl);
                }
                const showAllBtn = createButton(doc, {
                    id: resolvedIds.showAllBtnId,
                    label: `Show all ${filtered.length}`,
                    variant: 'secondary',
                    size: 'xs',
                    onClick: () => {
                        showAllRows = true;
                        rerenderList();
                        const revealedBtn = listEl?.querySelectorAll?.('.ravenvault-episodic-select')?.[ROW_CAP];
                        (revealedBtn || filterInputEl)?.focus?.();
                    },
                });
                append(capWrap, showAllBtn);
                append(sink, capWrap);
            }
        }

        if (sink !== listEl) {
            append(listEl, sink);
        }
    }

    function render({
        stats = null,
        activeEdges = [],
        supersededEdges = [],
        storyArcs = [],
        causalChains = {},
        preflight = undefined,
        statusText = '',
        statusTone = 'neutral',
        emptyText = '',
    } = {}) {
        if (preflight !== undefined) {
            setPreflight(preflight);
        }
        lastActiveList = Array.isArray(activeEdges) ? activeEdges : [];
        lastSupersededList = Array.isArray(supersededEdges) ? supersededEdges : [];
        lastChainsMap = causalChains && typeof causalChains === 'object' ? causalChains : {};
        lastEmptyText = String(emptyText || '').trim();

        const activeCount = Math.max(0, Math.floor(Number(stats?.activeEdges ?? lastActiveList.length) || 0));
        const openThreadsCount = Math.max(
            0,
            Math.floor(Number(
                stats?.openThreads
                ?? lastActiveList.filter(e => {
                    const st = String(e?.threadStatus ?? e?.thread_status ?? '').toLowerCase();
                    const kd = String(e?.edgeKind ?? e?.edge_kind ?? '').toLowerCase();
                    return st === 'open' || st === 'progressed' || (kd === 'plot_thread' && st !== 'resolved' && st !== 'abandoned');
                }).length,
            ) || 0),
        );
        const supersededCount = Math.max(0, Math.floor(Number(stats?.supersededEdges ?? lastSupersededList.length) || 0));

        updateBadgeTone(
            activeBadgeEl,
            `${activeCount} ${activeCount === 1 ? 'active fact' : 'active facts'}`,
            activeCount > 0 ? 'accent' : 'neutral',
        );
        updateBadgeTone(
            threadsBadgeEl,
            `${openThreadsCount} ${openThreadsCount === 1 ? 'open thread' : 'open threads'}`,
            openThreadsCount > 0 ? 'warn' : 'neutral',
        );
        updateBadgeTone(
            supersededBadgeEl,
            `${supersededCount} superseded`,
            'neutral',
        );

        if (statusText) {
            setStatus(statusText, statusTone);
        } else {
            const arcCount = Array.isArray(storyArcs) ? storyArcs.length : 0;
            if (activeCount === 0 && supersededCount === 0) {
                setStatus('No episodic facts recorded for this chat yet.', 'neutral');
            } else {
                const arcPart = arcCount > 0 ? ` \u00B7 ${arcCount} ${arcCount === 1 ? 'story arc' : 'story arcs'}` : '';
                setStatus(`${activeCount} active, ${openThreadsCount} open threads, ${supersededCount} superseded${arcPart}.`, 'neutral');
            }
        }

        rerenderList();
    }

    function setHandlers(next = {}) {
        if (!next || typeof next !== 'object') return;
        for (const key of Object.keys(handlers)) {
            if (key in next) {
                handlers[key] = typeof next[key] === 'function' ? next[key] : null;
            }
        }
    }

    function setHidden(hidden) {
        if (hidden && isBackfillConfirmOpen()) {
            closeBackfillConfirm({ restoreFocus: false });
        }
        if (hidden) {
            memoryAutocomplete.close({ restoreFocus: false });
        }
        setHiddenFlag(root, hidden);
    }

    function setSelectedEdgeId(edgeId) {
        selectedEdgeId = String(edgeId ?? '').trim();
        syncSelectedRowHighlight();
    }

    function setFilterState({ query = undefined, status = undefined, showAll = undefined } = {}) {
        if (query !== undefined) {
            filterQuery = String(query ?? '');
            if (filterInputEl) filterInputEl.value = filterQuery;
        }
        if (status !== undefined) {
            filterStatus = String(status ?? 'active');
            if (statusFilterEl) statusFilterEl.value = filterStatus;
        }
        if (showAll !== undefined) {
            showAllRows = Boolean(showAll);
        }
        rerenderList();
    }

    function getFilterState() {
        return { query: filterQuery, status: filterStatus, showAll: showAllRows };
    }

    return {
        root,
        panelEl: root,
        detailsEl: null,
        summaryEl: null,
        activeBadgeEl,
        threadsBadgeEl,
        supersededBadgeEl,
        preflightEl,
        preflightHintEl,
        backfillBtnEl,
        cancelBackfillBtnEl,
        backfillConfirmEl,
        backfillConfirmRes,
        modeSelectEl,
        refreshBtnEl,
        consolidateBtnEl,
        cancelBtnEl,
        newMemoryBtnEl,
        activityEl,
        statusEl,
        filterInputEl,
        filterClearBtnEl,
        statusFilterEl,
        filteredCountEl,
        resetFiltersBtnEl,
        listEl,
        editorPaneEl,
        dirtyBadgeEl,
        originBadgeEl,
        saveBtnEl,
        editorSupersedeBtnEl,
        deleteBtnEl,
        factInputEl,
        factCounterEl,
        kindSelectEl,
        threadStatusSelectEl,
        visibilitySelectEl,
        knownByRowEl,
        knownByEditor,
        restrictedHintEl,
        provenanceRowEl,
        provenanceListEl,
        storyTimeInputEl,
        subjectInputEl,
        openLoreBtnEl,
        pinnedCheckboxEl,
        anchorHintEl,
        memoryAutocomplete,
        render,
        rerenderList,
        setSelectedEdgeId,
        setFilterState,
        getFilterState,
        loadMemoryIntoEditor,
        resetMemoryEditorToNew,
        getMemoryDraft,
        setMemoryDirtyBadge,
        syncVisibilityUi,
        setOpenInLoreState,
        setPreflight,
        openBackfillConfirm,
        closeBackfillConfirm,
        isBackfillConfirmOpen,
        setBusy,
        setStatus,
        setHandlers,
        setHidden,
    };
}

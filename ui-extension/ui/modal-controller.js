/**
 * RavenVault UI: Modal shell orchestrator, focus restoration, confirm/vault action bars, and 5-tier Escape/shortcut routing (Layer 5b).
 */
import { createChangelogModalView, createVaultManagerWorkspace, createWalkthroughView, inspectMarkdownNoteClient } from '../molecules.js';
import { refreshCompilerUi } from './compiler-controller.js';
import {
    refreshDrawerPinnedSummary,
    refreshVaultDropdown,
    scheduleModelStatusPoll,
    setStatusElementState,
    syncDrawerWalkthroughInstallState,
    syncPinnedContextNoticeEl,
} from './drawer-sync.js';
import { createModalBrowserController } from './modal-browser.js';
import { createModalEditorController } from './modal-editor.js';
import { createModalEpisodicController } from './modal-episodic.js';
import { bindWalkthroughGuidedInstaller, isGuidedPluginInstallSupported } from './plugin-installer.js';
import {
    canUseEpisodicMemory,
    formatPluginHttpError,
    formatTierChainText,
    getChatVaultOverride,
    getEffectiveExternalPath,
    getEmbedderPayload,
    getSettings,
    getTargetWriteVaultId,
    getWalkthroughOfflineStatus,
    isRavenVaultDisabledForContext,
    rewriteVaultBindingsOnRename,
    setChatVaultOverride,
} from './settings-tiers.js';
import { getDefaultSettings, getStContext, stBridge } from './st-bridge.js';
import {
    cancelActiveCompaction,
    clearElementChildren,
    copyTextToClipboard,
    getById,
    notifyToast,
    setElementHidden,
    triggerBrowserFileDownload,
    uiHooks,
    uiState,
} from './state.js';
import {
    ALLOWED_MODAL_EDITOR_MODES,
    formatGatedPreviewValue,
    formatRetrievalSummary,
    PLUGIN_BASE,
    SAFE_VAULT_ID_RE,
    suggestVaultCopyName,
} from './text-utils.js';

export function isValidModalOpener(el) {
    if (!el || typeof el.focus !== 'function') return false;
    if (el.isConnected === false) return false;
    if (typeof document !== 'undefined' && (el === document.body || el === document.documentElement)) {
        return false;
    }
    if (el.closest?.('dialog.popup')) return false;
    return true;
}

export function captureModalOpenerEl(explicitOpener = null) {
    if (isValidModalOpener(explicitOpener)) {
        uiState.lastModalOpenerEl = explicitOpener;
        return explicitOpener;
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (isValidModalOpener(active)) {
        uiState.lastModalOpenerEl = active;
        return active;
    }
    if (isValidModalOpener(uiState.lastModalOpenerEl)) {
        return uiState.lastModalOpenerEl;
    }
    return null;
}

export function isElementHiddenForFocus(el) {
    if (!el) return true;
    if (el.hidden || el.getAttribute?.('hidden') !== null) return true;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return true;
    return false;
}

export function resolveRestorableModalOpener(openerEl) {
    if (openerEl && !isElementHiddenForFocus(openerEl) && openerEl.isConnected !== false) {
        return openerEl;
    }
    const openerId = openerEl?.id || '';
    if (
        openerId === 'ravenvault_empty_vault_manage_btn'
        || openerId === 'ravenvault_onboarding_manage_btn'
        || openerId === 'ravenvault_manage_btn'
    ) {
        for (const candidateId of [
            'ravenvault_manage_btn',
            'ravenvault_empty_vault_manage_btn',
            'ravenvault_onboarding_manage_btn',
        ]) {
            const candidate = getById(candidateId);
            if (candidate && !isElementHiddenForFocus(candidate) && candidate.isConnected !== false) {
                return candidate;
            }
        }
    }
    return openerEl;
}

export function restoreModalOpenerFocus(openerEl, sessionId) {
    if (!openerEl || typeof openerEl.focus !== 'function') return;
    const tryRestore = () => {
        if (uiState.modalFocusSessionSeq !== sessionId) return;
        const targetEl = resolveRestorableModalOpener(openerEl);
        if (!targetEl || typeof targetEl.focus !== 'function' || targetEl.isConnected === false) return;
        if (typeof document !== 'undefined' && document.querySelector?.('dialog.popup[open]:not([closing])')) {
            return;
        }
        try {
            targetEl.focus();
        } catch {
            // Non-focusable or detached element in synthetic environments
        }
    };
    tryRestore();
    const resolvedTarget = resolveRestorableModalOpener(openerEl);
    if (typeof document !== 'undefined' && document.activeElement !== resolvedTarget) {
        const schedule = typeof globalThis.requestAnimationFrame === 'function'
            ? globalThis.requestAnimationFrame
            : (fn => Promise.resolve().then(fn));
        schedule(() => {
            tryRestore();
        });
    }
}

export function bindDialogBackdropClose(popupInstance) {
    const dlg = popupInstance?.dlg;
    if (!dlg || typeof dlg.addEventListener !== 'function') return;
    dlg.addEventListener('click', (ev) => {
        if (ev?.target !== dlg) return;
        const x = Number(ev?.clientX ?? 0);
        const y = Number(ev?.clientY ?? 0);
        if (x === 0 && y === 0 && Number(ev?.detail ?? 0) === 0) return;
        const rect = typeof dlg.getBoundingClientRect === 'function' ? dlg.getBoundingClientRect() : null;
        if (!rect) return;
        const isOutside = x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
        if (isOutside) {
            void popupInstance.completeCancelled?.();
        }
    });
}

export async function openPluginSetupModal(context = stBridge.getContext(), { returnFocusTo = null } = {}) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    const openerEl = captureModalOpenerEl(returnFocusTo);
    const sessionId = ++uiState.modalFocusSessionSeq;
    let currentVariant = uiState.nimoWalkthroughVariant;
    let currentView = createWalkthroughView(document, {
        mode: 'modal',
        variant: currentVariant,
        detail: uiState.serverPluginLastError,
        guidedInstallSupported: isGuidedPluginInstallSupported(),
        installResult: uiState.lastGuidedInstallResult,
        onCopy: (snippet, btn) => {
            void copyTextToClipboard(snippet, btn);
        },
    });
    const modalEl = currentView.root;
    if (!modalEl) return;

    let setupPopup = null;
    let shouldOpenManagerAfterClose = false;
    let setupCleanedUp = false;
    let disposeModalInstaller = bindWalkthroughGuidedInstaller({
        view: currentView,
        mode: 'modal',
        onInstalled: () => syncDrawerWalkthroughInstallState(),
    });

    const cleanupSetupModal = () => {
        if (setupCleanedUp) return;
        setupCleanedUp = true;
        disposeModalInstaller?.();
        disposeModalInstaller = null;
        uiHooks.hideTooltip?.();
        if (!shouldOpenManagerAfterClose) {
            restoreModalOpenerFocus(openerEl, sessionId);
        }
    };

    const wireModalRecheck = view => {
        const btn = view?.recheckBtn;
        btn?.addEventListener?.('click', async () => {
            if (btn && 'disabled' in btn) btn.disabled = true;
            btn?.setAttribute?.('aria-busy', 'true');
            setStatusElementState(view.statusEl, 'Checking connection to RavenVault Server Plugin...', 'neutral');
            try {
                const connected = await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
                if (connected) {
                    shouldOpenManagerAfterClose = true;
                    if (typeof setupPopup?.completeAffirmative === 'function') {
                        await setupPopup.completeAffirmative();
                    } else if (typeof setupPopup?.completeCancelled === 'function') {
                        await setupPopup.completeCancelled();
                    }
                    return;
                }
                if (uiState.nimoWalkthroughVariant !== currentVariant && typeof currentView.root?.replaceWith === 'function') {
                    const nextView = createWalkthroughView(document, {
                        mode: 'modal',
                        variant: uiState.nimoWalkthroughVariant,
                        detail: uiState.serverPluginLastError,
                        guidedInstallSupported: isGuidedPluginInstallSupported(),
                        installResult: uiState.lastGuidedInstallResult,
                        onCopy: (snippet, copyBtn) => {
                            void copyTextToClipboard(snippet, copyBtn);
                        },
                    });
                    if (nextView.root) {
                        uiHooks.hideTooltip?.();
                        disposeModalInstaller?.();
                        currentView.root.replaceWith(nextView.root);
                        currentView = nextView;
                        currentVariant = uiState.nimoWalkthroughVariant;
                        disposeModalInstaller = bindWalkthroughGuidedInstaller({
                            view: currentView,
                            mode: 'modal',
                            onInstalled: () => syncDrawerWalkthroughInstallState(),
                        });
                        wireModalRecheck(currentView);
                    }
                }
                if (uiState.nimoWalkthroughVariant === 'self_hosted') {
                    setStatusElementState(
                        currentView.statusEl,
                        'Server Plugin still not detected. Confirm SillyTavern was restarted with enableServerPlugins: true (Node v22.5+).',
                        'warning',
                    );
                } else {
                    const offlineStatus = getWalkthroughOfflineStatus(uiState.nimoWalkthroughVariant, uiState.serverPluginLastError);
                    setStatusElementState(currentView.statusEl, offlineStatus.text, offlineStatus.state);
                }
            } finally {
                if (btn && 'disabled' in btn) btn.disabled = false;
                btn?.setAttribute?.('aria-busy', 'false');
            }
        });
    };
    wireModalRecheck(currentView);

    const popupOptions = {
        wide: false,
        large: false,
        okButton: 'Close',
        cancelButton: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        defaultResult: null,
        onClose: () => {
            cleanupSetupModal();
        },
    };
    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    try {
        if (typeof context?.Popup === 'function') {
            setupPopup = new context.Popup(modalEl, textType, '', popupOptions);
            bindDialogBackdropClose(setupPopup);
            await setupPopup.show();
        } else {
            await context.callGenericPopup(modalEl, textType, '', popupOptions);
        }
    } finally {
        cleanupSetupModal();
    }

    if (shouldOpenManagerAfterClose && uiState.serverPluginAvailable) {
        await openVaultManagerModal({ returnFocusTo: openerEl });
    }
}

export function resolveChangelogUrl(metaUrl = stBridge.rootMetaUrl) {
    try {
        const parsed = new URL(String(metaUrl || ''));
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return new URL('./CHANGELOG.md', parsed).href;
        }
    } catch {
        // Fallback for non-browser / mock test environments.
    }
    return '/scripts/extensions/third-party/ravenvault/CHANGELOG.md';
}

export async function openChangelogModal({ returnFocusTo = null } = {}) {
    if (uiState.isChangelogModalOpen || uiState.extensionDisabled) return;
    const context = stBridge.getContext();
    if (typeof context?.Popup !== 'function' && typeof context?.callGenericPopup !== 'function') {
        notifyToast('warning', 'Popup API is unavailable in this environment.');
        return;
    }
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;

    uiState.isChangelogModalOpen = true;
    uiHooks.hideTooltip?.();
    const openerEl = captureModalOpenerEl(returnFocusTo);
    const sessionId = ++uiState.modalFocusSessionSeq;
    const openEpoch = uiState.changelogCacheEpoch;

    let modalClosed = false;
    let fetchSeq = 0;
    let activeFetchCtrl = null;
    let activePopup = null;
    let cleanedUp = false;

    const abortActiveFetch = () => {
        if (activeFetchCtrl) {
            try {
                activeFetchCtrl.abort();
            } catch {
                // Ignore abort errors on superseded fetch controllers.
            }
            activeFetchCtrl = null;
        }
    };

    const cleanupChangelogModal = ({ restoreFocus = true } = {}) => {
        if (cleanedUp) return;
        cleanedUp = true;
        modalClosed = true;
        if (uiHooks.closeChangelogModal === closeThisChangelogModal) {
            uiHooks.closeChangelogModal = null;
        }
        uiState.isChangelogModalOpen = false;
        abortActiveFetch();
        uiHooks.hideTooltip?.();
        if (restoreFocus && !uiState.extensionDisabled) {
            restoreModalOpenerFocus(openerEl, sessionId);
        }
    };

    const closeThisChangelogModal = () => {
        modalClosed = true;
        abortActiveFetch();
        try {
            if (typeof activePopup?.completeCancelled === 'function') {
                void activePopup.completeCancelled();
            }
        } catch {
            // Ignore popup close errors during lifecycle teardown.
        }
        cleanupChangelogModal({ restoreFocus: false });
    };
    uiHooks.closeChangelogModal = closeThisChangelogModal;

    const isStaleLifecycle = () => (
        modalClosed
        || uiState.extensionDisabled
        || uiState.changelogCacheEpoch !== openEpoch
    );

    const hasCached = typeof uiState.cachedChangelogMarkdown === 'string'
        && uiState.cachedChangelogMarkdown.trim().length > 0;

    let view = null;
    const restoreModalKeyboardFocus = (targetEl) => {
        if (!targetEl || typeof targetEl.focus !== 'function' || typeof document === 'undefined') return;
        const active = document.activeElement;
        const popupContainer = view?.root?.closest?.('dialog.popup') || view?.root;
        const focusDroppedOutsideModal = !active
            || active === document.body
            || active === document.documentElement
            || !popupContainer?.contains?.(active);
        if (!focusDroppedOutsideModal) return;
        try {
            targetEl.focus({ preventScroll: true });
        } catch {
            try {
                targetEl.focus();
            } catch {
                // Ignore non-focusable elements in synthetic environments.
            }
        }
    };

    const loadChangelog = async ({ force = false, fromRetry = false } = {}) => {
        if (isStaleLifecycle() || !view) return;
        if (!force && typeof uiState.cachedChangelogMarkdown === 'string' && uiState.cachedChangelogMarkdown.trim().length > 0) {
            view.setMarkdown(uiState.cachedChangelogMarkdown);
            return;
        }
        const mySeq = ++fetchSeq;
        abortActiveFetch();
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        activeFetchCtrl = ctrl;
        view.setLoading('Loading release notes...');

        try {
            if (typeof globalThis.fetch !== 'function') {
                throw new Error('Fetch API is unavailable in this environment.');
            }
            const res = await globalThis.fetch(resolveChangelogUrl(), {
                cache: 'no-cache',
                signal: ctrl?.signal,
            });
            if (isStaleLifecycle() || mySeq !== fetchSeq) return;
            if (!res || !res.ok) {
                const status = Number(res?.status || 0);
                throw new Error(status ? `Could not load CHANGELOG.md (HTTP ${status}).` : 'Could not load CHANGELOG.md.');
            }
            const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
            if (contentType.includes('text/html') || contentType.includes('application/xhtml')) {
                throw new Error('Changelog file was not found (received HTML page instead of Markdown).');
            }
            const text = String(await res.text() ?? '');
            if (isStaleLifecycle() || mySeq !== fetchSeq) return;
            const trimmed = text.trim();
            if (!trimmed) {
                throw new Error('Changelog file is empty.');
            }
            if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(trimmed)) {
                throw new Error('Changelog file was not found (received HTML page instead of Markdown).');
            }
            uiState.cachedChangelogMarkdown = text;
            view.setMarkdown(text);
            if (fromRetry) {
                restoreModalKeyboardFocus(view.bodyEl);
            }
        } catch (err) {
            if (isStaleLifecycle() || mySeq !== fetchSeq || err?.name === 'AbortError') return;
            const detail = String(err?.message || '').trim();
            view.setError(detail || 'Could not load CHANGELOG.md. Check that the extension files are installed and retry.');
            if (fromRetry) {
                restoreModalKeyboardFocus(view.retryBtnEl);
            }
        } finally {
            if (activeFetchCtrl === ctrl) {
                activeFetchCtrl = null;
            }
        }
    };

    try {
        view = createChangelogModalView(document, {
            version: stBridge.extensionVersion || '',
            markdown: hasCached ? uiState.cachedChangelogMarkdown : '',
            loading: !hasCached,
            onRetry: () => {
                void loadChangelog({ force: true, fromRetry: true });
            },
        });
        if (!view.root) return;

        if (!hasCached) {
            void loadChangelog();
        }

        const popupOptions = {
            wide: false,
            large: false,
            okButton: 'Close',
            cancelButton: false,
            allowVerticalScrolling: false,
            leftAlign: true,
            defaultResult: null,
            onClose: () => {
                cleanupChangelogModal();
            },
        };
        const textType = context?.POPUP_TYPE?.TEXT ?? 1;
        if (typeof context?.Popup === 'function') {
            activePopup = new context.Popup(view.root, textType, '', popupOptions);
            bindDialogBackdropClose(activePopup);
            await activePopup.show();
        } else {
            await context.callGenericPopup(view.root, textType, '', popupOptions);
        }
    } finally {
        cleanupChangelogModal();
    }
}

export async function openVaultManagerModal({ openEpisodicInspector = false, returnFocusTo = null } = {}) {
    const context = stBridge.getContext();
    const settings = getSettings();
    if (typeof context?.Popup !== 'function' && typeof context?.callGenericPopup !== 'function') {
        notifyToast('warning', 'Popup API is unavailable in this environment.');
        return;
    }

    const openerEl = captureModalOpenerEl(returnFocusTo);

    if (!uiState.serverPluginAvailable) {
        const reconnected = await refreshVaultDropdown({ toastOnReconnect: true });
        if (!reconnected) {
            await openPluginSetupModal(context, { returnFocusTo: openerEl });
            return;
        }
    }
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    const modalSessionId = ++uiState.modalFocusSessionSeq;

    const workspace = createVaultManagerWorkspace(document, {
        defaultCompilerApiUrl: getDefaultSettings().compilerApiUrl,
    });
    const {
        modalEl,
        workspaceTabsEl,
        loreTabBtn,
        memoryTabBtn,
        lorePanelEl,
        setWorkspaceTabsVisible,
        setActiveWorkspace,
        setMemoryTabCount,
        modalEnabledCheckbox,
        vaultSelect,
        newVaultBtn,
        vaultActionsBtn,
        vaultActionsMenu,
        createNameInput,
        createBtn,
        deleteVaultBtn,
        vaultNameInput,
        confirmControlsEl,
        confirmVaultSelect,
        confirmVaultSelectWrap,
        confirmCheckboxLabel,
        confirmCheckbox,
        confirmCheckboxText,
        confirmHintEl,
        tiersSummaryEl,
        targetBannerEl,
        retrievalSummaryEl,
        togglePreviewBtn,
        lastPreviewBox,
        lastPreviewEl,
        indexingStatusEl,
        modalPinnedNoticeEl,
        modalIngest,
        modalImport,
        modalCompiler,
        modalCompact,
        modalEpisodic,
        confirmBarRes,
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
        dirtyBadgeEl,
        newNoteBtn,
        saveNoteBtn,
        deleteNoteBtn,
        duplicateNoteBtn,
        transferNoteBtn,
        modeBarRes,
        rawYamlWarningEl,
        readerView,
        readerPaneEl,
        editPaneEl,
        propsPanel,
        ideHeadingBtn,
        ideBoldBtn,
        ideWikilinkBtn,
        ideListBtn,
        ideSectionJumper,
        ideTelemetryEl,
        bodyEditorEl,
        noteContentEl,
        autocomplete,
        modalStatusEl,
    } = workspace;
    if (!modalEl) return;

    const renameVaultBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_rename_vault_btn') || null;
    const duplicateVaultBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_duplicate_vault_btn') || null;
    const exportZipBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_export_zip_btn') || null;
    const exportLorebookBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_export_lorebook_btn') || null;
    const exportMarkdownBtn = vaultActionsMenu?.itemMap?.get?.('ravenvault_modal_export_markdown_btn') || null;

    const modalImportMdInput = modalImport.mdInput;
    const modalImportFolderInput = modalImport.folderInput;
    const modalImportLorebookInput = modalImport.lorebookInput;
    const modalImportActiveWiBtn = modalImport.activeWiBtn;

    const modalCompilerSourceSelect = modalCompiler.sourceEl;
    const modalCompilerCustomBox = modalCompiler.customBoxEl;
    const modalCompilerUrlInput = modalCompiler.urlEl;
    const modalTestCompilerBtn = modalCompiler.testBtnEl;
    const modalCompileDocLabel = modalCompiler.compileLabelEl;
    const modalCompileDocInput = modalCompiler.compileInputEl;
    const modalCancelCompileBtn = modalCompiler.cancelBtnEl;
    const modalCompileActiveNoteBtn = modalCompiler.compileActiveNoteBtnEl;
    const modalMergeTargetSelect = modalCompiler.mergeTargetEl;
    const modalMergeNoteBtn = modalCompiler.mergeNoteBtnEl;
    const modalCompilerStatusEl = modalCompiler.statusEl;

    const confirmBar = confirmBarRes.root;
    const confirmMsgEl = confirmBarRes.messageEl;
    const confirmSubmitBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_submit_btn');
    const confirmCopyBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_copy_btn');
    const confirmMoveBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_move_btn');
    const confirmKeepBothBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_keep_both_btn');
    const confirmOverwriteBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_overwrite_btn');
    const confirmYesBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_yes_btn');
    const confirmNoBtn = confirmBarRes.actionMap.get('ravenvault_modal_confirm_no_btn');
    const guardSaveBtn = confirmBarRes.actionMap.get('ravenvault_modal_guard_save_btn');
    const guardDiscardBtn = confirmBarRes.actionMap.get('ravenvault_modal_guard_discard_btn');
    const guardCancelBtn = confirmBarRes.actionMap.get('ravenvault_modal_guard_cancel_btn');

    const makeNode = (tag, { id = '', className = '', text = '', attrs = {} } = {}) => {
        const el = document.createElement(tag);
        if (!el) return null;
        if (id) el.id = id;
        if (className) el.className = className;
        if (text) el.textContent = text;
        for (const [key, val] of Object.entries(attrs)) {
            if (val !== undefined && val !== null) {
                el.setAttribute?.(key, String(val));
            }
        }
        return el;
    };


    const ms = {
        currentVaultId: getTargetWriteVaultId(context),
        currentNotes: [],
        notesRevision: 0,
        showAllNotes: false,
        filterDebounceTimer: null,
        lastMergeOptionsKey: '',
        activeTypeFilter: 'all',
        activeStateFilter: 'all',
        activeSortOrder: settings.modalSortOrder || 'smart',
        bodySearchQuery: '',
        bodySearchMatches: new Map(),
        bodySearchTimer: null,
        bodySearchAbortController: null,
        userToggledIngestDetails: false,
        noteLoadSeq: 0,
        indexingPollSeq: 0,
        indexingPollTimer: null,
        isModalClosed: false,
        modalPinnedSummary: { pinnedNoteCount: 0, pinnedTokenEstimate: 0 },
        pinInFlightRelPaths: new Set(),
        baselinePath: '',
        baselineContent: '',
        loadedRelPath: '',
        isBusy: false,
        isSaving: false,
        pendingConfirmAction: null,
        activePopup: null,
        bypassClosingGuard: false,
        currentEditorMode: ALLOWED_MODAL_EDITOR_MODES.has(settings.modalEditorMode)
            ? settings.modalEditorMode
            : 'read',
        activeYamlValid: true,
        activeYamlError: '',
        seededExtraProperties: {},
        seededId: '',
        lastCanonicalRawContent: '',
        activeParsed: inspectMarkdownNoteClient({ content: '' }),
        activeOutgoingLinks: [],
        activeBacklinks: [],
        vaultTargets: [],
        isSyncingCanonical: false,
        tabIndentBypassed: false,
        confirmBarSessionSeq: 0,
        currentWorkspace: (openEpisodicInspector && canUseEpisodicMemory()) ? 'memory' : 'lore',
        episodicInspectSeq: 0,
        memoryWriteSeq: 0,
        inspectedChatKey: '',
        isMemoryWriteBusy: false,
        loadedMemoryEdgeId: '',
        loadedMemoryIsSuperseded: false,
        loadedMemoryEdgeObj: null,
        memoryBaselineSnapshot: '',
        activeMemoriesList: [],
        supersededMemoriesList: [],
    };

    function setModalStatus(msg, state = 'neutral') {
        setStatusElementState(modalStatusEl, msg, state);
    }


    function getModalExternalContext() {
        const liveSettings = getSettings();
        const extPath = getEffectiveExternalPath(liveSettings);
        const hasManagedVault = Boolean(
            ms.currentVaultId
            && ms.currentVaultId !== 'none'
            && uiState.cachedVaultList.length > 0
            && uiState.cachedVaultList.includes(ms.currentVaultId),
        );
        const globalVaultId = String(liveSettings.globalVaultId ?? '').trim();
        const externalOverrideForCurrent = Boolean(
            extPath && (!hasManagedVault || ms.currentVaultId === globalVaultId),
        );
        return { extPath, hasManagedVault, externalOverrideForCurrent };
    }

    function setButtonDisabledWithTitle(btn, disabled, titleText) {
        if (!btn) return;
        const isDisabled = Boolean(disabled);
        if ('disabled' in btn) btn.disabled = isDisabled;
        btn.setAttribute?.('aria-disabled', isDisabled ? 'true' : 'false');
        btn.classList?.toggle?.('is-disabled', isDisabled);
        btn.classList?.toggle?.('ravenvault-btn-disabled', isDisabled);
        if (titleText !== undefined) {
            btn.title = titleText;
            btn.setAttribute?.('title', titleText);
        }
    }

    function syncModalActionStates() {
        const hasNotePath = Boolean(String(notePathInput?.value ?? '').trim());
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        const canManageVault = Boolean(hasManagedVault && !externalOverrideForCurrent);
        const canExportVault = Boolean(hasManagedVault || externalOverrideForCurrent);
        const otherManagedVaults = uiState.cachedVaultList.filter(v => v && v !== ms.currentVaultId);

        if (deleteNoteBtn && 'disabled' in deleteNoteBtn) {
            deleteNoteBtn.disabled = ms.isBusy || !hasNotePath;
        }
        if (newVaultBtn && 'disabled' in newVaultBtn) {
            newVaultBtn.disabled = ms.isBusy;
        }
        if (vaultActionsBtn && 'disabled' in vaultActionsBtn) {
            vaultActionsBtn.disabled = ms.isBusy;
        }
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_rename_vault_btn',
            ms.isBusy || !canManageVault,
            externalOverrideForCurrent
                ? 'Clear the external folder override before renaming this vault'
                : 'Select a managed vault to rename',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_duplicate_vault_btn',
            ms.isBusy || !canManageVault,
            externalOverrideForCurrent
                ? 'Clear the external folder override before duplicating a managed vault'
                : 'Select a managed vault to duplicate',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_export_zip_btn',
            ms.isBusy || !canExportVault,
            'Select a vault to export',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_export_lorebook_btn',
            ms.isBusy || !canExportVault,
            'Select a vault to export',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_export_markdown_btn',
            ms.isBusy || !canExportVault,
            'Select a vault to export',
        );
        vaultActionsMenu?.setItemDisabled?.(
            'ravenvault_modal_delete_vault_btn',
            ms.isBusy || !canManageVault,
            externalOverrideForCurrent
                ? 'Clear the external folder override before deleting a managed vault'
                : 'No managed vault selected to delete',
        );

        const canDuplicateNote = Boolean(!ms.isBusy && ms.loadedRelPath && hasManagedVault);
        setButtonDisabledWithTitle(
            duplicateNoteBtn,
            !canDuplicateNote,
            canDuplicateNote
                ? 'Create a sibling copy of this note in the current vault'
                : 'Select a saved note to duplicate',
        );

        const canTransferNote = Boolean(!ms.isBusy && ms.loadedRelPath && canManageVault && otherManagedVaults.length > 0);
        let transferTitle = 'Copy or move this note to another managed vault';
        if (externalOverrideForCurrent) {
            transferTitle = 'Clear the external folder override to copy or move notes between managed vaults';
        } else if (otherManagedVaults.length === 0) {
            transferTitle = 'Create a second vault to copy or move notes between vaults';
        } else if (!ms.loadedRelPath) {
            transferTitle = 'Select a saved note to copy or move to another vault';
        }
        setButtonDisabledWithTitle(transferNoteBtn, !canTransferNote, transferTitle);

        if (saveNoteBtn && 'disabled' in saveNoteBtn) {
            saveNoteBtn.disabled = ms.isBusy;
        }
        if (newNoteBtn && 'disabled' in newNoteBtn) {
            newNoteBtn.disabled = ms.isBusy;
        }
        if (createBtn && 'disabled' in createBtn) {
            createBtn.disabled = ms.isBusy;
        }
        for (const barCtrl of [
            createNameInput,
            vaultNameInput,
            confirmVaultSelect,
            confirmCheckbox,
            confirmSubmitBtn,
            confirmCopyBtn,
            confirmMoveBtn,
            confirmKeepBothBtn,
            confirmOverwriteBtn,
        ]) {
            if (barCtrl && 'disabled' in barCtrl) {
                barCtrl.disabled = ms.isBusy;
            }
        }
        if (vaultSelect && 'disabled' in vaultSelect) {
            vaultSelect.disabled = ms.isBusy;
        }
        if (modalImportActiveWiBtn && 'disabled' in modalImportActiveWiBtn) {
            modalImportActiveWiBtn.disabled = ms.isBusy;
        }
        modalImport?.triggers?.md?.setDisabled?.(ms.isBusy);
        modalImport?.triggers?.folder?.setDisabled?.(ms.isBusy);
        modalImport?.triggers?.lorebook?.setDisabled?.(ms.isBusy);
        for (const emptyBtnId of [
            'ravenvault_modal_empty_new_note_btn',
            'ravenvault_modal_empty_import_md_btn',
            'ravenvault_modal_empty_import_folder_btn',
            'ravenvault_modal_empty_import_lorebook_btn',
        ]) {
            const emptyBtn = getById(emptyBtnId);
            if (!emptyBtn) continue;
            if ('disabled' in emptyBtn) emptyBtn.disabled = ms.isBusy;
            emptyBtn.setAttribute?.('aria-disabled', ms.isBusy ? 'true' : 'false');
            emptyBtn.classList?.toggle?.('is-disabled', ms.isBusy);
            emptyBtn.classList?.toggle?.('ravenvault-btn-disabled', ms.isBusy);
        }
        session.browser.syncModalCompileActiveNoteUi();
    }

    function setModalBusy(nextBusy, activityMsg = '') {
        ms.isBusy = Boolean(nextBusy);
        if (ms.isBusy) {
            vaultActionsMenu?.close?.({ restoreFocus: false });
        }
        modalEl?.setAttribute?.('aria-busy', ms.isBusy ? 'true' : 'false');
        setModalActivity?.(ms.isBusy ? activityMsg : '');
        syncModalActionStates();
    }


    function refreshModalContextBanner(ctx = getStContext()) {
        if (tiersSummaryEl) {
            const settings = getSettings();
            tiersSummaryEl.textContent = !settings.enabled
                ? 'Active chat tiers: Paused'
                : (isRavenVaultDisabledForContext(ctx, settings)
                    ? 'Active chat tiers: Off for this character'
                    : `Active chat tiers: ${formatTierChainText(ctx)}`);
        }
        if (targetBannerEl) {
            const writeLabel = ms.currentVaultId && ms.currentVaultId !== 'none'
                ? ms.currentVaultId
                : `${getTargetWriteVaultId(ctx)} (new)`;
            const bannerText = `Importing into: ${writeLabel}`;
            targetBannerEl.textContent = bannerText;
            targetBannerEl.title = bannerText;
            targetBannerEl.setAttribute?.('title', bannerText);
        }
        if (retrievalSummaryEl) {
            retrievalSummaryEl.textContent = formatRetrievalSummary(uiState.lastQueryMeta);
        }
        if (lastPreviewEl) {
            lastPreviewEl.value = uiState.lastQueryMeta.text || formatGatedPreviewValue(uiState.lastQueryMeta);
        }
        syncPinnedContextNoticeEl(modalPinnedNoticeEl, ms.modalPinnedSummary, ctx);
    }


    function setConfirmHint(message = '', tone = 'neutral') {
        if (!confirmHintEl) return;
        const text = String(message ?? '').trim();
        confirmHintEl.textContent = text;
        confirmHintEl.setAttribute?.('data-tone', tone);
        if (confirmHintEl.dataset) confirmHintEl.dataset.tone = tone;
        setElementHidden(confirmHintEl, !text);
    }

    function setConfirmBarTone(tone = 'danger') {
        confirmBar?.setAttribute?.('data-tone', tone);
        if (confirmBar?.dataset) confirmBar.dataset.tone = tone;
    }

    function hideAllConfirmElements() {
        setElementHidden(confirmControlsEl, true);
        setElementHidden(createNameInput, true);
        setElementHidden(vaultNameInput, true);
        setElementHidden(confirmVaultSelectWrap, true);
        setElementHidden(confirmCheckboxLabel, true);
        setConfirmHint('', 'neutral');
        if (confirmCheckbox) confirmCheckbox.checked = false;
        for (const btn of [
            createBtn,
            confirmSubmitBtn,
            confirmCopyBtn,
            confirmMoveBtn,
            confirmKeepBothBtn,
            confirmOverwriteBtn,
            confirmYesBtn,
            confirmNoBtn,
            guardSaveBtn,
            guardDiscardBtn,
            guardCancelBtn,
        ]) {
            setElementHidden(btn, true);
        }
    }

    function closeConfirmBar({ restoreFocus = false } = {}) {
        uiHooks.hideTooltip?.();
        const closeSeq = ++ms.confirmBarSessionSeq;
        const returnFocusTo = ms.pendingConfirmAction?.returnFocusTo ?? null;
        ms.pendingConfirmAction = null;
        setElementHidden(confirmBar, true);
        hideAllConfirmElements();
        if (restoreFocus && typeof returnFocusTo?.focus === 'function' && ms.confirmBarSessionSeq === closeSeq && !ms.isModalClosed) {
            returnFocusTo.focus();
        }
    }

    function openDeleteConfirm({ type, message, returnFocusTo, onConfirm }) {
        uiHooks.hideTooltip?.();
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        ms.pendingConfirmAction = { mode: type, returnFocusTo, onConfirm };
        if (confirmMsgEl) confirmMsgEl.textContent = message;
        setConfirmBarTone('danger');
        setElementHidden(confirmYesBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    function openUnsavedGuard({ workspace: targetWorkspace = null, closeMode = false, returnFocusTo = null, onProceed }) {
        uiHooks.hideTooltip?.();
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        const resolvedWorkspace = targetWorkspace || ms.currentWorkspace;
        ms.pendingConfirmAction = { mode: 'unsaved-guard', workspace: resolvedWorkspace, closeMode, returnFocusTo, onProceed };
        if (confirmMsgEl) {
            if (resolvedWorkspace === 'memory') {
                confirmMsgEl.textContent = 'You have unsaved changes in this episodic memory.';
            } else {
                const label = String(notePathInput?.value ?? '').trim() || ms.loadedRelPath || 'this note';
                confirmMsgEl.textContent = `You have unsaved changes in '${label}'.`;
            }
        }
        setConfirmBarTone('warn');
        if (guardSaveBtn) {
            guardSaveBtn.textContent = closeMode ? 'Save & Close' : 'Save & Continue';
        }
        setElementHidden(guardSaveBtn, false);
        setElementHidden(guardDiscardBtn, false);
        setElementHidden(guardCancelBtn, false);
        setElementHidden(confirmBar, false);
        guardCancelBtn?.focus?.();
    }

    function validateVaultNameDraft(rawName, { disallowSameAs = '', disallowExisting = true } = {}) {
        const trimmed = String(rawName ?? '').trim();
        if (!trimmed) {
            return { ok: false, message: 'Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', tone: 'neutral' };
        }
        if (!SAFE_VAULT_ID_RE.test(trimmed)) {
            return { ok: false, message: 'Invalid vault ID. Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', tone: 'danger' };
        }
        if (disallowSameAs && trimmed === disallowSameAs) {
            return { ok: false, message: `Enter a different name from '${disallowSameAs}'.`, tone: 'warn' };
        }
        if (disallowExisting && uiState.cachedVaultList.some(v => String(v).toLowerCase() === trimmed.toLowerCase())) {
            return { ok: false, message: `A vault named '${trimmed}' already exists.`, tone: 'danger' };
        }
        return { ok: true, value: trimmed, message: '', tone: 'neutral' };
    }

    function openCreateVaultBar({ returnFocusTo = newVaultBtn } = {}) {
        uiHooks.hideTooltip?.();
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        ms.pendingConfirmAction = { mode: 'create-vault', returnFocusTo };
        if (confirmMsgEl) confirmMsgEl.textContent = 'Create a new managed Markdown vault:';
        setConfirmBarTone('accent');
        setElementHidden(confirmControlsEl, false);
        setElementHidden(createNameInput, false);
        setConfirmHint('Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'neutral');
        setElementHidden(createBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        createNameInput?.focus?.();
    }

    function restoreActionFocus(targetEl, fallbackEl = vaultActionsBtn) {
        if (ms.isModalClosed || (confirmBar && !confirmBar.hidden) || vaultActionsMenu?.isOpen?.()) {
            return;
        }
        const candidates = [targetEl, fallbackEl, vaultActionsBtn, vaultSelect, filterInput];
        for (const el of candidates) {
            if (!el || typeof el.focus !== 'function') continue;
            if (el.hidden || el.disabled || el.getAttribute?.('aria-disabled') === 'true') continue;
            if (el.closest?.('[hidden]')) continue;
            el.focus();
            return;
        }
    }

    function openRenameVaultBar({ returnFocusTo = vaultActionsBtn } = {}) {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault || externalOverrideForCurrent) return;
        const oldVaultId = ms.currentVaultId;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        ms.pendingConfirmAction = {
            mode: 'rename-vault',
            oldVaultId,
            returnFocusTo,
            onSubmit: async () => {
                if (ms.isBusy) return;
                const check = validateVaultNameDraft(vaultNameInput?.value ?? '', {
                    disallowSameAs: oldVaultId,
                    disallowExisting: true,
                });
                if (!check.ok) {
                    setConfirmHint(check.message, check.tone === 'neutral' ? 'warn' : check.tone);
                    setModalStatus(check.message, check.tone === 'danger' ? 'error' : 'warning');
                    vaultNameInput?.focus?.();
                    return;
                }
                const newVaultId = check.value;
                await guardUnsavedIfNeeded('rename vault', async () => {
                    closeConfirmBar();
                    setModalBusy(true, `Renaming vault '${oldVaultId}' to '${newVaultId}'...`);
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            body: JSON.stringify({
                                action: 'rename',
                                vaultId: oldVaultId,
                                newVaultId,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            const rawText = await resp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/vaults',
                                pluginConnected: uiState.serverPluginAvailable,
                            }));
                        }
                        await rewriteVaultBindingsOnRename(oldVaultId, newVaultId, {
                            settings: getSettings(),
                            context: stBridge.getContext(),
                        });
                        ms.currentVaultId = newVaultId;
                        await session.browser.reloadModalAll(newVaultId);
                        void refreshDrawerPinnedSummary();
                        const doneMsg = `Renamed vault '${oldVaultId}' to '${newVaultId}'.`;
                        notifyToast('success', doneMsg);
                        setModalStatus(doneMsg, 'success');
                    } catch (err) {
                        const failMsg = `Rename vault failed: ${err.message}`;
                        setModalStatus(failMsg, 'error');
                        notifyToast('error', failMsg);
                    } finally {
                        setModalBusy(false);
                        restoreActionFocus(returnFocusTo, vaultActionsBtn);
                    }
                }, returnFocusTo);
            },
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `Rename vault '${oldVaultId}' (updates all character, group, and chat bindings):`;
        }
        setConfirmBarTone('accent');
        if (vaultNameInput) {
            vaultNameInput.value = oldVaultId;
            vaultNameInput.placeholder = 'new-vault-name';
            vaultNameInput.setAttribute?.('aria-label', `New name for vault ${oldVaultId}`);
        }
        if (confirmSubmitBtn) {
            confirmSubmitBtn.textContent = 'Rename Vault';
        }
        setElementHidden(confirmControlsEl, false);
        setElementHidden(vaultNameInput, false);
        setConfirmHint('Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'neutral');
        setElementHidden(confirmSubmitBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        vaultNameInput?.focus?.();
        vaultNameInput?.select?.();
    }

    function openDuplicateVaultBar({ returnFocusTo = vaultActionsBtn } = {}) {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault || externalOverrideForCurrent) return;
        const sourceVaultId = ms.currentVaultId;
        const suggested = suggestVaultCopyName(sourceVaultId, uiState.cachedVaultList);
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        ms.pendingConfirmAction = {
            mode: 'duplicate-vault',
            sourceVaultId,
            returnFocusTo,
            onSubmit: async () => {
                if (ms.isBusy) return;
                const check = validateVaultNameDraft(vaultNameInput?.value ?? '', {
                    disallowSameAs: sourceVaultId,
                    disallowExisting: true,
                });
                if (!check.ok) {
                    setConfirmHint(check.message, check.tone === 'neutral' ? 'warn' : check.tone);
                    setModalStatus(check.message, check.tone === 'danger' ? 'error' : 'warning');
                    vaultNameInput?.focus?.();
                    return;
                }
                const newVaultId = check.value;
                await guardUnsavedIfNeeded('duplicate vault', async () => {
                    closeConfirmBar();
                    setModalBusy(true, `Duplicating vault '${sourceVaultId}' to '${newVaultId}'...`);
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            body: JSON.stringify({
                                action: 'duplicate',
                                vaultId: sourceVaultId,
                                newVaultId,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            const rawText = await resp.text().catch(() => '');
                            throw new Error(formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/vaults',
                                pluginConnected: uiState.serverPluginAvailable,
                            }));
                        }
                        const data = await resp.json();
                        session.editor.resetEditorToBlankState();
                        await session.browser.reloadModalAll(newVaultId);
                        const copiedCount = Number(data?.copiedCount ?? 0) || 0;
                        const doneMsg = `Duplicated '${sourceVaultId}' to '${newVaultId}' (${copiedCount} ${copiedCount === 1 ? 'note' : 'notes'}).`;
                        notifyToast('success', doneMsg);
                        setModalStatus(doneMsg, 'success');
                    } catch (err) {
                        const failMsg = `Duplicate vault failed: ${err.message}`;
                        setModalStatus(failMsg, 'error');
                        notifyToast('error', failMsg);
                    } finally {
                        setModalBusy(false);
                        restoreActionFocus(returnFocusTo, vaultActionsBtn);
                    }
                }, returnFocusTo);
            },
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `Duplicate vault '${sourceVaultId}' into a new managed vault:`;
        }
        setConfirmBarTone('accent');
        if (vaultNameInput) {
            vaultNameInput.value = suggested;
            vaultNameInput.placeholder = suggested;
            vaultNameInput.setAttribute?.('aria-label', `New vault ID for copy of ${sourceVaultId}`);
        }
        if (confirmSubmitBtn) {
            confirmSubmitBtn.textContent = 'Duplicate Vault';
        }
        setElementHidden(confirmControlsEl, false);
        setElementHidden(vaultNameInput, false);
        setConfirmHint('Copies all Markdown notes and pin/mute metadata into a new vault.', 'neutral');
        setElementHidden(confirmSubmitBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        vaultNameInput?.focus?.();
        vaultNameInput?.select?.();
    }

    async function runVaultExportRequest(format, { includeSecrets = false, returnFocusTo = vaultActionsBtn } = {}) {
        if (ms.isBusy) return;
        const { extPath, hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault && !externalOverrideForCurrent) return;
        const liveSettings = getSettings();
        const exportVaultId = hasManagedVault
            ? ms.currentVaultId
            : (String(liveSettings.globalVaultId ?? '').trim() || 'external');
        const formatLabel = format === 'zip'
            ? 'Markdown Vault (.zip)'
            : (format === 'lorebook' ? 'SillyTavern Lorebook (.json)' : 'Single Markdown (.md)');
        setModalBusy(true, `Exporting '${exportVaultId}' as ${formatLabel}...`);
        try {
            const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify({
                    action: 'export',
                    vaultId: exportVaultId,
                    format,
                    includeSecrets: Boolean(includeSecrets),
                    ...(externalOverrideForCurrent ? { externalPath: extPath } : {}),
                }),
            });
            if (!resp.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp.status, rawText, {
                    endpoint: '/vaults',
                    pluginConnected: uiState.serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            triggerBrowserFileDownload({
                filename: data.filename,
                mimeType: data.mimeType,
                encoding: data.encoding,
                data: data.data,
            });
            const exportedCount = Math.max(0, Number(data?.exportedCount ?? 0) || 0);
            const skippedSecretCount = Math.max(0, Number(data?.skippedSecretCount ?? 0) || 0);
            const secretNote = skippedSecretCount > 0
                ? ` (${skippedSecretCount} secret ${skippedSecretCount === 1 ? 'note' : 'notes'} excluded)`
                : '';
            const doneMsg = `Exported ${exportedCount} ${exportedCount === 1 ? 'note' : 'notes'} to ${data.filename || formatLabel}${secretNote}.`;
            notifyToast('success', doneMsg);
            setModalStatus(doneMsg, 'success');
        } catch (err) {
            const failMsg = `Export failed: ${err.message}`;
            setModalStatus(failMsg, 'error');
            notifyToast('error', failMsg);
        } finally {
            setModalBusy(false);
            restoreActionFocus(returnFocusTo, vaultActionsBtn);
        }
    }

    function handleVaultExportAction(format, { returnFocusTo = vaultActionsBtn } = {}) {
        if (ms.isBusy) return;
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        if (!hasManagedVault && !externalOverrideForCurrent) return;
        vaultActionsMenu?.close?.({ restoreFocus: false });

        if (format === 'zip') {
            closeConfirmBar();
            void runVaultExportRequest('zip', { includeSecrets: true, returnFocusTo });
            return;
        }

        const secretCount = externalOverrideForCurrent
            ? -1
            : (Array.isArray(ms.currentNotes) ? ms.currentNotes : [])
                .filter(n => String(n?.visibility ?? '').trim().toLowerCase() === 'secret')
                .length;
        if (!externalOverrideForCurrent && secretCount === 0) {
            closeConfirmBar();
            void runVaultExportRequest(format, { includeSecrets: false, returnFocusTo });
            return;
        }

        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        const isLorebook = format === 'lorebook';
        const vaultLabel = ms.currentVaultId && ms.currentVaultId !== 'none' ? ms.currentVaultId : 'external vault';
        const noteWord = secretCount === 1 ? 'note' : 'notes';

        ms.pendingConfirmAction = {
            mode: 'export-privacy',
            format,
            returnFocusTo,
            onSubmit: async () => {
                if (ms.isBusy) return;
                const includeSecrets = Boolean(confirmCheckbox?.checked);
                closeConfirmBar();
                await runVaultExportRequest(format, { includeSecrets, returnFocusTo });
            },
        };
        if (confirmMsgEl) {
            if (externalOverrideForCurrent) {
                confirmMsgEl.textContent = isLorebook
                    ? 'Export external folder as a SillyTavern Lorebook (.json)? Any secret notes will be excluded by default.'
                    : 'Export external folder as a single Markdown file (.md)? Any secret notes will be excluded by default.';
            } else {
                confirmMsgEl.textContent = isLorebook
                    ? `Export '${vaultLabel}' as a SillyTavern Lorebook (.json)? ${secretCount} secret ${noteWord} will be excluded by default.`
                    : `Export '${vaultLabel}' as a single Markdown file (.md)? ${secretCount} secret ${noteWord} will be excluded by default.`;
            }
        }
        setConfirmBarTone('warn');
        if (confirmCheckbox) confirmCheckbox.checked = false;
        if (confirmCheckboxText) {
            if (externalOverrideForCurrent) {
                confirmCheckboxText.textContent = isLorebook
                    ? 'Include secret notes \u2014 standard Lorebooks have no per-character privacy filter'
                    : 'Include secret notes \u2014 exported Markdown files have no per-character privacy filter';
            } else {
                confirmCheckboxText.textContent = isLorebook
                    ? `Include ${secretCount} secret ${noteWord} \u2014 standard Lorebooks have no per-character privacy filter`
                    : `Include ${secretCount} secret ${noteWord} \u2014 exported Markdown files have no per-character privacy filter`;
            }
        }
        if (confirmSubmitBtn) {
            confirmSubmitBtn.textContent = isLorebook ? 'Export Lorebook (.json)' : 'Export Markdown (.md)';
        }
        setElementHidden(confirmControlsEl, false);
        setElementHidden(confirmCheckboxLabel, false);
        setElementHidden(confirmSubmitBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    function openTransferCollisionBar({ sourceVaultId, targetVaultId, relPath, mode, returnFocusTo = transferNoteBtn }) {
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;
        ms.pendingConfirmAction = {
            mode: 'note-transfer-collision',
            sourceVaultId,
            targetVaultId,
            relPath,
            transferMode: mode,
            returnFocusTo,
            onKeepBoth: async () => {
                closeConfirmBar();
                await executeNoteTransfer({
                    sourceVaultId,
                    targetVaultId,
                    relPath,
                    mode,
                    autoRename: true,
                    overwrite: false,
                    returnFocusTo,
                });
            },
            onOverwrite: async () => {
                closeConfirmBar();
                await executeNoteTransfer({
                    sourceVaultId,
                    targetVaultId,
                    relPath,
                    mode,
                    autoRename: false,
                    overwrite: true,
                    returnFocusTo,
                });
            },
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `'${relPath}' already exists in '${targetVaultId}'. Keep both notes or overwrite the destination?`;
        }
        setConfirmBarTone('warn');
        setElementHidden(confirmKeepBothBtn, false);
        setElementHidden(confirmOverwriteBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmNoBtn?.focus?.();
    }

    async function executeNoteTransfer({
        sourceVaultId,
        targetVaultId,
        relPath,
        mode = 'copy',
        overwrite = false,
        autoRename = false,
        returnFocusTo = transferNoteBtn,
    }) {
        if (ms.isBusy || !sourceVaultId || !targetVaultId || !relPath) return;
        const verbIng = mode === 'move' ? 'Moving' : 'Copying';
        setModalBusy(true, `${verbIng} '${relPath}' to '${targetVaultId}'...`);
        let openedCollision = false;
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/transfer`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify({
                    sourceVaultId,
                    targetVaultId,
                    relPath,
                    mode,
                    overwrite: Boolean(overwrite),
                    autoRename: Boolean(autoRename),
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (resp.status === 409 && !overwrite && !autoRename) {
                if (ms.isModalClosed) return;
                openedCollision = true;
                setModalBusy(false);
                openTransferCollisionBar({ sourceVaultId, targetVaultId, relPath, mode, returnFocusTo });
                setModalStatus(`'${relPath}' already exists in '${targetVaultId}'. Choose Keep Both or Overwrite.`, 'warning');
                return;
            }
            if (!resp.ok) {
                const rawText = await resp.text().catch(() => '');
                throw new Error(formatPluginHttpError(resp.status, rawText, {
                    endpoint: '/notes/transfer',
                    pluginConnected: uiState.serverPluginAvailable,
                }));
            }
            const data = await resp.json();
            closeConfirmBar();
            if (mode === 'move' && sourceVaultId === ms.currentVaultId && ms.loadedRelPath === relPath) {
                session.editor.resetEditorToBlankState();
            }
            await session.browser.reloadModalAll(ms.currentVaultId);
            void refreshDrawerPinnedSummary();
            const verbDone = mode === 'move' ? 'Moved' : 'Copied';
            const destRel = String(data?.targetRelPath || relPath);
            const suffix = data?.renamed
                ? ' (kept both)'
                : (data?.overwrote ? ' (overwrote existing)' : '');
            const doneMsg = `${verbDone} '${relPath}' to '${targetVaultId}/${destRel}'${suffix}.`;
            notifyToast('success', doneMsg);
            setModalStatus(doneMsg, 'success');
        } catch (err) {
            const failMsg = `Note ${mode === 'move' ? 'move' : 'copy'} failed: ${err.message}`;
            setModalStatus(failMsg, 'error');
            notifyToast('error', failMsg);
        } finally {
            if (!openedCollision) {
                setModalBusy(false);
                restoreActionFocus(returnFocusTo, mode === 'move' ? newNoteBtn : transferNoteBtn);
            }
        }
    }

    function openTransferNoteBar({ returnFocusTo = transferNoteBtn } = {}) {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        const otherVaults = uiState.cachedVaultList.filter(v => v && v !== ms.currentVaultId);
        if (!ms.loadedRelPath || !hasManagedVault || externalOverrideForCurrent || otherVaults.length === 0) {
            return;
        }
        const sourceVaultId = ms.currentVaultId;
        const sourceRelPath = ms.loadedRelPath;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        closeConfirmBar();
        ms.confirmBarSessionSeq += 1;

        if (confirmVaultSelect && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            clearElementChildren(confirmVaultSelect);
            for (const v of otherVaults) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = v;
                opt.textContent = v;
                confirmVaultSelect.appendChild?.(opt);
            }
            confirmVaultSelect.value = otherVaults[0];
        }

        const runWithMode = async (mode) => {
            const targetVaultId = String(confirmVaultSelect?.value ?? '').trim();
            if (!targetVaultId || targetVaultId === sourceVaultId) {
                setConfirmHint('Choose a different destination vault.', 'warn');
                confirmVaultSelect?.focus?.();
                return;
            }
            closeConfirmBar();
            await executeNoteTransfer({
                sourceVaultId,
                targetVaultId,
                relPath: sourceRelPath,
                mode,
                returnFocusTo,
            });
        };

        ms.pendingConfirmAction = {
            mode: 'note-transfer',
            sourceVaultId,
            relPath: sourceRelPath,
            returnFocusTo,
            onCopy: () => runWithMode('copy'),
            onMove: () => runWithMode('move'),
        };
        if (confirmMsgEl) {
            confirmMsgEl.textContent = `Copy or move '${sourceRelPath}' to another vault:`;
        }
        setConfirmBarTone('accent');
        setElementHidden(confirmControlsEl, false);
        setElementHidden(confirmVaultSelectWrap, false);
        setElementHidden(confirmCopyBtn, false);
        setElementHidden(confirmMoveBtn, false);
        setElementHidden(confirmNoBtn, false);
        setElementHidden(confirmBar, false);
        confirmVaultSelect?.focus?.();
    }


    function guardUnsavedIfNeeded(_actionLabel, onProceed, returnFocusTo = null) {
        if (!session.editor.isEditorDirty()) {
            return Promise.resolve(onProceed());
        }
        openUnsavedGuard({
            returnFocusTo,
            onProceed,
        });
        return undefined;
    }

    async function handleCreateVault() {
        if (ms.isBusy) return;
        const rawInput = String(createNameInput?.value ?? '').trim();
        const check = validateVaultNameDraft(rawInput, { disallowExisting: true });
        if (!check.ok) {
            const msg = rawInput
                ? check.message
                : 'Enter a vault name to create (letters, numbers, _, -).';
            const hintTone = rawInput ? (check.tone === 'neutral' ? 'danger' : check.tone) : 'warn';
            setConfirmHint(msg, hintTone);
            setModalStatus(msg, hintTone === 'danger' ? 'error' : 'warning');
            createNameInput?.focus?.();
            return;
        }
        const newVaultId = check.value;
        await guardUnsavedIfNeeded('create a new vault', async () => {
            closeConfirmBar();
            setModalBusy(true, `Creating vault '${newVaultId}'...`);
            try {
                const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify({
                        action: 'create',
                        vaultId: newVaultId,
                        ...getEmbedderPayload(getSettings()),
                    }),
                });
                if (!resp.ok) {
                    const rawText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, rawText, {
                        endpoint: '/vaults',
                        pluginConnected: uiState.serverPluginAvailable,
                    }));
                }
                if (createNameInput) createNameInput.value = '';
                session.editor.resetEditorToBlankState();
                notifyToast('success', `Created vault '${newVaultId}'.`);
                await session.browser.reloadModalAll(newVaultId);
                setModalStatus(`Created vault '${newVaultId}'.`, 'success');
            } catch (err) {
                setModalStatus(`Create vault failed: ${err.message}`, 'error');
                notifyToast('error', `Create vault failed: ${err.message}`);
            } finally {
                setModalBusy(false);
                restoreActionFocus(newVaultBtn, vaultActionsBtn);
            }
        }, newVaultBtn);
    }

    function isWorkspaceDirty() {
        return ms.currentWorkspace === 'memory' ? session.episodic.isMemoryDirty() : session.editor.isEditorDirty();
    }


    const session = {
        context,
        settings,
        openEpisodicInspector,
        modalSessionId,
        openerEl,
        dom: {
            modalEl,
            workspaceTabsEl,
            loreTabBtn,
            memoryTabBtn,
            lorePanelEl,
            setWorkspaceTabsVisible,
            setActiveWorkspace,
            setMemoryTabCount,
            modalEnabledCheckbox,
            vaultSelect,
            newVaultBtn,
            vaultActionsBtn,
            vaultActionsMenu,
            createNameInput,
            createBtn,
            deleteVaultBtn,
            vaultNameInput,
            confirmControlsEl,
            confirmVaultSelect,
            confirmVaultSelectWrap,
            confirmCheckboxLabel,
            confirmCheckbox,
            confirmCheckboxText,
            confirmHintEl,
            tiersSummaryEl,
            targetBannerEl,
            retrievalSummaryEl,
            togglePreviewBtn,
            lastPreviewBox,
            lastPreviewEl,
            indexingStatusEl,
            modalPinnedNoticeEl,
            modalIngest,
            modalImport,
            modalCompiler,
            modalEpisodic,
            confirmBarRes,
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
            dirtyBadgeEl,
            newNoteBtn,
            saveNoteBtn,
            deleteNoteBtn,
            duplicateNoteBtn,
            transferNoteBtn,
            modeBarRes,
            rawYamlWarningEl,
            readerView,
            readerPaneEl,
            editPaneEl,
            propsPanel,
            ideHeadingBtn,
            ideBoldBtn,
            ideWikilinkBtn,
            ideListBtn,
            ideSectionJumper,
            ideTelemetryEl,
            bodyEditorEl,
            noteContentEl,
            autocomplete,
            modalStatusEl,
            renameVaultBtn,
            duplicateVaultBtn,
            exportZipBtn,
            exportLorebookBtn,
            exportMarkdownBtn,
            modalImportMdInput,
            modalImportFolderInput,
            modalImportLorebookInput,
            modalImportActiveWiBtn,
            modalCompilerSourceSelect,
            modalCompilerCustomBox,
            modalCompilerUrlInput,
            modalTestCompilerBtn,
            modalCompileDocLabel,
            modalCompileDocInput,
            modalCancelCompileBtn,
            modalCompileActiveNoteBtn,
            modalMergeTargetSelect,
            modalMergeNoteBtn,
            modalCompilerStatusEl,
            confirmBar,
            confirmMsgEl,
            confirmSubmitBtn,
            confirmCopyBtn,
            confirmMoveBtn,
            confirmKeepBothBtn,
            confirmOverwriteBtn,
            confirmYesBtn,
            confirmNoBtn,
            guardSaveBtn,
            guardDiscardBtn,
            guardCancelBtn,
            makeNode,
        },
        state: ms,
        setModalStatus,
        getModalExternalContext,
        setButtonDisabledWithTitle,
        syncModalActionStates,
        setModalBusy,
        refreshModalContextBanner,
        setConfirmHint,
        setConfirmBarTone,
        hideAllConfirmElements,
        closeConfirmBar,
        openDeleteConfirm,
        openUnsavedGuard,
        validateVaultNameDraft,
        openCreateVaultBar,
        restoreActionFocus,
        openRenameVaultBar,
        openDuplicateVaultBar,
        runVaultExportRequest,
        handleVaultExportAction,
        openTransferCollisionBar,
        executeNoteTransfer,
        openTransferNoteBar,
        guardUnsavedIfNeeded,
        isWorkspaceDirty,
        handleCreateVault,
        browser: null,
        editor: null,
        episodic: null,
    };

    session.browser = createModalBrowserController(session);
    session.editor = createModalEditorController(session);
    session.episodic = createModalEpisodicController(session);

    session.browser.bindEvents();
    session.editor.bindEvents();
    session.episodic.bindEvents();

    if (modalEnabledCheckbox) {
        modalEnabledCheckbox.checked = Boolean(settings.enabled);
        modalEnabledCheckbox.addEventListener?.('change', () => {
            const desired = Boolean(modalEnabledCheckbox.checked);
            const next = typeof uiHooks.setMasterEnabled === 'function'
                ? uiHooks.setMasterEnabled(desired)
                : desired;
            setModalStatus(`RavenVault retrieval ${next ? 'enabled' : 'disabled'}.`, 'neutral');
        });
    }

    if (togglePreviewBtn && lastPreviewBox) {
        togglePreviewBtn.addEventListener?.('click', () => {
            const isCurrentlyHidden = Boolean(lastPreviewBox.hidden);
            setElementHidden(lastPreviewBox, !isCurrentlyHidden);
            togglePreviewBtn.setAttribute?.('aria-expanded', isCurrentlyHidden ? 'true' : 'false');
            refreshModalContextBanner();
        });
    }


    uiState.activeModalRefreshBanner = ctx => refreshModalContextBanner(ctx);
    uiState.activeModalCompilerRefs = {
        containerEl: modalCompiler.root,
        sourceEl: modalCompilerSourceSelect,
        customBoxEl: modalCompilerCustomBox,
        urlEl: modalCompilerUrlInput,
        testBtnEl: modalTestCompilerBtn,
        statusEl: modalCompilerStatusEl,
        compileLabelEl: modalCompileDocLabel,
        compileInputEl: modalCompileDocInput,
        cancelBtnEl: modalCancelCompileBtn,
        syncActiveNoteBtn: session.browser.syncModalCompileActiveNoteUi,
    };

    // Capture-phase Tier-0 tooltip + 5-tier Escape precedence, WCAG 2.1.2 Tab indentation, and Ctrl/Cmd shortcuts
    modalEl?.addEventListener?.('keydown', async (ev) => {
        const key = String(ev?.key ?? '');
        const lowerKey = key.toLowerCase();
        const modKey = Boolean((ev?.ctrlKey || ev?.metaKey) && !ev?.altKey);

        if (key === 'Escape') {
            if (autocomplete?.isOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                autocomplete.close({ restoreFocus: true });
                return;
            }
            if (modalEpisodic?.memoryAutocomplete?.isOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                modalEpisodic.memoryAutocomplete.close({ restoreFocus: true });
                return;
            }
            if (vaultActionsMenu?.isOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                vaultActionsMenu.close({ restoreFocus: true });
                return;
            }
            if (confirmBar && !confirmBar.hidden) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                closeConfirmBar({ restoreFocus: true });
                return;
            }
            if (modalEpisodic?.isBackfillConfirmOpen?.()) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                modalEpisodic.closeBackfillConfirm({ restoreFocus: true });
                return;
            }
            if (ev.target === filterInput && String(filterInput?.value ?? '').length > 0) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                session.browser.cancelPendingBodySearch();
                ms.bodySearchQuery = '';
                ms.bodySearchMatches = new Map();
                ms.showAllNotes = false;
                filterInput.value = '';
                session.browser.renderNotesList();
                return;
            }
            if (ev.target === modalEpisodic?.filterInputEl && String(modalEpisodic?.filterInputEl?.value ?? '').length > 0) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                modalEpisodic.setFilterState?.({ query: '', showAll: false });
                return;
            }
            if (
                (ev.target === bodyEditorEl || ev.target === noteContentEl)
                && !ms.tabIndentBypassed
                && session.editor.isTextareaInListOrMultiline(ev.target)
            ) {
                ms.tabIndentBypassed = true;
                ev.preventDefault?.();
                ev.stopPropagation?.();
                setModalStatus('Tab indentation bypassed — press Tab to move focus, or Escape again to close.', 'neutral');
                return;
            }
            return;
        }

        if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl && ev.target === bodyEditorEl) {
            if (key === 'ArrowDown') {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                autocomplete.moveSelection(1);
                return;
            }
            if (key === 'ArrowUp') {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                autocomplete.moveSelection(-1);
                return;
            }
            if (key === 'Enter' || key === 'Tab') {
                const activeItem = autocomplete.getActiveItem();
                if (activeItem) {
                    ev.preventDefault?.();
                    ev.stopPropagation?.();
                    session.editor.applyAutocompleteItem(activeItem, autocomplete.getContext?.(), bodyEditorEl);
                    return;
                }
            }
        }

        if (key === 'Tab' && (ev.target === bodyEditorEl || ev.target === noteContentEl)) {
            if (!ms.tabIndentBypassed && session.editor.isTextareaInListOrMultiline(ev.target)) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                session.editor.indentTextareaLines(ev.target, Boolean(ev.shiftKey));
                return;
            }
            return;
        }

        if ((ev.target === bodyEditorEl || ev.target === noteContentEl) && (key.length === 1 || key === 'Backspace' || key === 'Delete' || key === 'Enter')) {
            ms.tabIndentBypassed = false;
        }

        if (modKey && lowerKey === 's') {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            if (ms.currentWorkspace === 'memory') {
                if (!ms.isMemoryWriteBusy && !uiState.isConsolidationRunning && !uiState.isEpisodicBackfillRunning) {
                    await session.episodic.saveActiveMemory();
                }
            } else if (!ms.isBusy) {
                await session.editor.saveActiveModalNote();
            }
            return;
        }

        if (modKey && lowerKey === 'e') {
            if (ms.currentWorkspace !== 'lore') return;
            ev.preventDefault?.();
            ev.stopPropagation?.();
            if (ms.activeYamlValid) {
                const nextMode = ms.currentEditorMode === 'read' ? 'edit' : 'read';
                session.editor.setWorkbenchMode(nextMode, { persist: true });
            }
            return;
        }

        if (modKey && lowerKey === 'b' && (ev.target === bodyEditorEl || ev.target === noteContentEl)) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            session.editor.wrapTextareaSelection(ev.target, '**', '**', 'bold text');
            return;
        }

        if (modKey && lowerKey === 'k' && (ev.target === bodyEditorEl || ev.target === noteContentEl)) {
            ev.preventDefault?.();
            ev.stopPropagation?.();
            session.editor.wrapTextareaSelection(ev.target, '[[', ']]', '');
            if (ev.target === bodyEditorEl) {
                session.editor.maybeTriggerBodyWikilinkAutocomplete();
            }
        }
    }, true);

    newVaultBtn?.addEventListener?.('click', () => {
        if (ms.isBusy) return;
        openCreateVaultBar({ returnFocusTo: newVaultBtn });
    });

    vaultActionsBtn?.addEventListener?.('click', () => {
        if (ms.isBusy) return;
        uiHooks.hideTooltip?.();
        vaultActionsMenu?.toggle?.({ triggerEl: vaultActionsBtn, focus: 'first' });
    });

    vaultActionsBtn?.addEventListener?.('keydown', (ev) => {
        if (ms.isBusy) return;
        const key = String(ev?.key ?? '');
        if (key === 'ArrowDown') {
            ev.preventDefault?.();
            uiHooks.hideTooltip?.();
            vaultActionsMenu?.open?.({ triggerEl: vaultActionsBtn, focus: 'first' });
        } else if (key === 'ArrowUp') {
            ev.preventDefault?.();
            uiHooks.hideTooltip?.();
            vaultActionsMenu?.open?.({ triggerEl: vaultActionsBtn, focus: 'last' });
        }
    });

    renameVaultBtn?.addEventListener?.('click', () => {
        if (ms.isBusy || renameVaultBtn.disabled) return;
        openRenameVaultBar({ returnFocusTo: vaultActionsBtn });
    });

    duplicateVaultBtn?.addEventListener?.('click', () => {
        if (ms.isBusy || duplicateVaultBtn.disabled) return;
        openDuplicateVaultBar({ returnFocusTo: vaultActionsBtn });
    });

    exportZipBtn?.addEventListener?.('click', () => {
        if (ms.isBusy || exportZipBtn.disabled) return;
        handleVaultExportAction('zip', { returnFocusTo: vaultActionsBtn });
    });

    exportLorebookBtn?.addEventListener?.('click', () => {
        if (ms.isBusy || exportLorebookBtn.disabled) return;
        handleVaultExportAction('lorebook', { returnFocusTo: vaultActionsBtn });
    });

    exportMarkdownBtn?.addEventListener?.('click', () => {
        if (ms.isBusy || exportMarkdownBtn.disabled) return;
        handleVaultExportAction('markdown', { returnFocusTo: vaultActionsBtn });
    });

    createBtn?.addEventListener?.('click', handleCreateVault);
    createNameInput?.addEventListener?.('input', () => {
        const raw = String(createNameInput.value ?? '').trim();
        if (!raw) {
            setConfirmHint('Use 1\u201364 letters, numbers, underscores (_), or hyphens (-).', 'neutral');
            return;
        }
        const check = validateVaultNameDraft(raw, { disallowExisting: true });
        setConfirmHint(check.ok ? '' : check.message, check.tone);
    });
    createNameInput?.addEventListener?.('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            if (ms.isBusy) return;
            void handleCreateVault();
        }
    });

    vaultNameInput?.addEventListener?.('input', () => {
        const disallowSameAs = ms.pendingConfirmAction?.mode === 'rename-vault'
            ? ms.pendingConfirmAction.oldVaultId
            : (ms.pendingConfirmAction?.mode === 'duplicate-vault' ? ms.pendingConfirmAction.sourceVaultId : '');
        const check = validateVaultNameDraft(vaultNameInput.value ?? '', {
            disallowSameAs,
            disallowExisting: true,
        });
        setConfirmHint(check.ok ? '' : check.message, check.tone);
    });
    vaultNameInput?.addEventListener?.('keydown', (ev) => {
        if (ev.key === 'Enter' && !ms.isBusy && typeof ms.pendingConfirmAction?.onSubmit === 'function') {
            ev.preventDefault();
            void ms.pendingConfirmAction.onSubmit();
        }
    });

    deleteVaultBtn?.addEventListener?.('click', () => {
        const { hasManagedVault, externalOverrideForCurrent } = getModalExternalContext();
        const target = String(vaultSelect?.value || ms.currentVaultId || '').trim();
        if (!hasManagedVault || externalOverrideForCurrent || !target || target === 'none') return;
        vaultActionsMenu?.close?.({ restoreFocus: false });
        openDeleteConfirm({
            type: 'delete-vault',
            message: `Delete vault '${target}' and all its notes? This cannot be undone.`,
            returnFocusTo: vaultActionsBtn,
            onConfirm: async () => {
                setModalBusy(true, `Deleting vault '${target}'...`);
                try {
                    const resp = await fetch(`${PLUGIN_BASE}/vaults`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            action: 'delete',
                            vaultId: target,
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        throw new Error(formatPluginHttpError(resp.status, rawText, {
                            endpoint: '/vaults',
                            pluginConnected: uiState.serverPluginAvailable,
                        }));
                    }
                    const remainingVaults = uiState.cachedVaultList.filter(v => v !== target);
                    const liveSettings = getSettings();
                    let settingsChanged = false;
                    if (liveSettings.globalVaultId === target) {
                        const fallbackGlobal = remainingVaults[0] || 'none';
                        liveSettings.globalVaultId = fallbackGlobal;
                        liveSettings.vaultId = fallbackGlobal;
                        settingsChanged = true;
                    }
                    for (const [key, val] of Object.entries(liveSettings.characterVaults || {})) {
                        if (val === target) {
                            delete liveSettings.characterVaults[key];
                            settingsChanged = true;
                        }
                    }
                    for (const [key, val] of Object.entries(liveSettings.groupVaults || {})) {
                        if (val === target) {
                            delete liveSettings.groupVaults[key];
                            settingsChanged = true;
                        }
                    }
                    if (settingsChanged) {
                        stBridge.saveSettingsDebounced();
                    }
                    const liveContext = stBridge.getContext();
                    if (getChatVaultOverride(liveContext) === target) {
                        setChatVaultOverride(liveContext, '');
                        if (typeof liveContext.saveMetadata === 'function') {
                            await liveContext.saveMetadata();
                        }
                    }

                    session.editor.resetEditorToBlankState();
                    ms.currentNotes = [];
                    notifyToast('success', `Deleted vault '${target}'.`);
                    await session.browser.reloadModalAll('');
                    setModalStatus(`Deleted vault '${target}'.`, 'success');
                } catch (err) {
                    setModalStatus(`Delete vault failed: ${err.message}`, 'error');
                    notifyToast('error', `Delete vault failed: ${err.message}`);
                } finally {
                    setModalBusy(false);
                    restoreActionFocus(vaultActionsBtn, newVaultBtn);
                }
            },
        });
    });

    const onMenuOutsidePointerDown = (ev) => {
        if (!vaultActionsMenu?.isOpen?.()) return;
        const target = ev?.target;
        if (vaultActionsMenu.root?.contains?.(target) || vaultActionsBtn?.contains?.(target)) {
            return;
        }
        vaultActionsMenu.close({ restoreFocus: false });
    };
    const onMenuWindowResize = () => {
        if (vaultActionsMenu?.isOpen?.()) {
            vaultActionsMenu.position(vaultActionsBtn);
        }
    };
    document?.addEventListener?.('pointerdown', onMenuOutsidePointerDown, true);
    if (typeof window !== 'undefined') {
        window.addEventListener?.('resize', onMenuWindowResize);
    }

    confirmNoBtn?.addEventListener?.('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    confirmYesBtn?.addEventListener?.('click', async () => {
        if (ms.isBusy) return;
        const action = ms.pendingConfirmAction;
        closeConfirmBar();
        if (typeof action?.onConfirm === 'function') {
            await action.onConfirm();
        }
    });

    confirmSubmitBtn?.addEventListener?.('click', async () => {
        if (ms.isBusy) return;
        if (typeof ms.pendingConfirmAction?.onSubmit === 'function') {
            await ms.pendingConfirmAction.onSubmit();
        }
    });

    confirmCopyBtn?.addEventListener?.('click', async () => {
        if (ms.isBusy) return;
        if (typeof ms.pendingConfirmAction?.onCopy === 'function') {
            await ms.pendingConfirmAction.onCopy();
        }
    });

    confirmMoveBtn?.addEventListener?.('click', async () => {
        if (ms.isBusy) return;
        if (typeof ms.pendingConfirmAction?.onMove === 'function') {
            await ms.pendingConfirmAction.onMove();
        }
    });

    confirmKeepBothBtn?.addEventListener?.('click', async () => {
        if (ms.isBusy) return;
        if (typeof ms.pendingConfirmAction?.onKeepBoth === 'function') {
            await ms.pendingConfirmAction.onKeepBoth();
        }
    });

    confirmOverwriteBtn?.addEventListener?.('click', async () => {
        if (ms.isBusy) return;
        if (typeof ms.pendingConfirmAction?.onOverwrite === 'function') {
            await ms.pendingConfirmAction.onOverwrite();
        }
    });

    guardCancelBtn?.addEventListener?.('click', () => {
        closeConfirmBar({ restoreFocus: true });
    });

    guardDiscardBtn?.addEventListener?.('click', async () => {
        const action = ms.pendingConfirmAction;
        if (action?.workspace === 'memory') {
            session.episodic.discardMemoryDraftChanges();
        } else {
            ms.noteLoadSeq += 1;
            if (notePathInput) {
                notePathInput.value = ms.baselinePath;
            }
            if (noteContentEl) {
                noteContentEl.value = ms.baselineContent;
            }
            session.editor.syncFromCanonicalInput({ forceRawOnInvalid: true });
            session.editor.syncDirtyBadge();
        }
        closeConfirmBar();
        if (typeof action?.onProceed === 'function') {
            await action.onProceed();
        }
    });

    guardSaveBtn?.addEventListener?.('click', async () => {
        const action = ms.pendingConfirmAction;
        closeConfirmBar();
        const saved = action?.workspace === 'memory'
            ? await session.episodic.saveActiveMemory()
            : await session.editor.saveActiveModalNote();
        if (!saved) return;
        if (typeof action?.onProceed === 'function') {
            await action.onProceed();
        }
    });

    uiState.activeModalConsolidationSync = async ({ updatedFiles = [] } = {}) => {
        if (ms.isModalClosed) return;
        await session.browser.reloadModalAll(ms.currentVaultId);
        if (
            !ms.isModalClosed
            && ms.loadedRelPath
            && !session.editor.isEditorDirty()
            && ms.currentNotes.some(n => n?.rel_path === ms.loadedRelPath)
        ) {
            const modifiedSet = new Set(
                (Array.isArray(updatedFiles) ? updatedFiles : [])
                    .map(f => String(typeof f === 'string' ? f : (f?.relPath ?? f?.rel_path ?? '')).trim())
                    .filter(Boolean),
            );
            if (modifiedSet.size === 0 || modifiedSet.has(ms.loadedRelPath)) {
                await session.editor.loadNoteIntoEditor(ms.loadedRelPath);
            }
        }
    };

    session.editor.syncRawYamlWarningUi();
    session.editor.refreshIdeTelemetryAndJumper(ms.activeParsed);
    session.editor.setWorkbenchMode(ms.currentEditorMode, { persist: false });
    session.editor.syncDirtyBadge();
    syncModalActionStates();
    refreshModalContextBanner(context);
    refreshCompilerUi();

    let modalCleanedUp = false;
    const cleanupModalSession = () => {
        if (modalCleanedUp) return;
        modalCleanedUp = true;
        ms.isModalClosed = true;
        ms.noteLoadSeq += 1;
        ms.episodicInspectSeq += 1;
        ms.memoryWriteSeq += 1;
        uiHooks.hideTooltip?.();
        vaultActionsMenu?.close?.({ restoreFocus: false });
        modalEpisodic?.memoryAutocomplete?.close?.({ restoreFocus: false });
        document?.removeEventListener?.('pointerdown', onMenuOutsidePointerDown, true);
        if (typeof window !== 'undefined') {
            window.removeEventListener?.('resize', onMenuWindowResize);
        }
        closeConfirmBar({ restoreFocus: false });
        cancelActiveCompaction();
        uiState.backfillPromptSeq += 1;
        modalEpisodic?.closeBackfillConfirm?.({ restoreFocus: false });
        session.browser.stopIndexingPoll();
        if (
            uiState.activeModelStatus?.active
            && !uiState.extensionDisabled
            && !uiState.modelStatusPollTimer
            && uiState.modelStatusPollInFlightToken === null
        ) {
            scheduleModelStatusPoll({ delayMs: 1000, allowToast: true });
        }
        if (ms.filterDebounceTimer) {
            clearTimeout(ms.filterDebounceTimer);
            ms.filterDebounceTimer = null;
        }
        session.browser.cancelPendingBodySearch();
        if (uiState.modalFocusSessionSeq === modalSessionId) {
            uiState.activeModalRefreshBanner = null;
            uiState.activeModalCompilerRefs = null;
            uiState.activeModalEpisodicRefresh = null;
            uiState.activeModalEpisodicBusySync = null;
            uiState.activeModalEpisodicSectionSync = null;
            uiState.activeModalEpisodicPreflightSync = null;
            uiState.activeModalConsolidationSync = null;
            restoreModalOpenerFocus(openerEl, modalSessionId);
        }
    };

    const popupOptions = {
        wide: true,
        large: true,
        okButton: 'Close',
        cancelButton: false,
        allowVerticalScrolling: true,
        leftAlign: true,
        defaultResult: null,
        onOpen: () => {
            if (ms.isModalClosed || uiState.modalFocusSessionSeq !== modalSessionId) return;
            if (
                typeof globalThis.matchMedia === 'function'
                && globalThis.matchMedia('(pointer: fine) and (min-width: 768px)').matches
            ) {
                if (ms.currentWorkspace === 'memory') {
                    modalEpisodic?.filterInputEl?.focus?.();
                } else {
                    filterInput?.focus?.();
                }
            }
            void session.browser.reloadModalAll(ms.currentVaultId).then(() => {
                if (!ms.isModalClosed) session.episodic.syncMemoryOpenInLoreButton();
            });
            refreshCompilerUi();
            if (ms.currentWorkspace === 'memory') {
                void session.episodic.refreshModalEpisodicInspector();
            }
        },
        onClosing: (popupArg) => {
            if (popupArg) {
                ms.activePopup = popupArg;
            }
            if (ms.bypassClosingGuard || !isWorkspaceDirty()) {
                return true;
            }
            const focusTarget = ms.currentWorkspace === 'memory'
                ? modalEpisodic?.factInputEl
                : (ms.currentEditorMode === 'raw'
                    ? noteContentEl
                    : (ms.currentEditorMode === 'edit' ? bodyEditorEl : modeBarRes?.buttons?.read));
            openUnsavedGuard({
                workspace: ms.currentWorkspace,
                closeMode: true,
                returnFocusTo: focusTarget,
                onProceed: async () => {
                    ms.bypassClosingGuard = true;
                    try {
                        await ms.activePopup?.completeCancelled?.();
                    } finally {
                        ms.bypassClosingGuard = false;
                    }
                },
            });
            return false;
        },
        onClose: () => {
            cleanupModalSession();
        },
    };

    const textType = context?.POPUP_TYPE?.TEXT ?? 1;
    try {
        if (typeof context?.Popup === 'function') {
            ms.activePopup = new context.Popup(modalEl, textType, '', popupOptions);
            bindDialogBackdropClose(ms.activePopup);
            await ms.activePopup.show();
        } else {
            await context.callGenericPopup(modalEl, textType, '', popupOptions);
        }
    } finally {
        cleanupModalSession();
    }
}

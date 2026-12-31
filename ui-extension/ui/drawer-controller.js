/**
 * RavenVault UI: Drawer lifecycle, master toggle, wand menu button, shared section hydration, and tooltips (Layer 6a).
 */
import {
    createCompilerSection,
    createConfirmBar,
    createImportToolbar,
    createOnboardingCard,
    createRetrievalPreview,
    createStatusLine,
    createWalkthroughView,
    setStatusLineState,
} from '../molecules.js';
import { syncAgentFunctionTools, unregisterAgentFunctionTools } from './agent-tools.js';
import { buildScrubbedDiagnosticsReport } from './api-client.js';
import {
    compileDocumentFiles,
    evaluateCompilerReadiness,
    importActiveBoundWorldInfo,
    importLorebookFiles,
    importMarkdownFiles,
    importObsidianFolderFiles,
    refreshCompilerUi,
    setCompilerStatusAll,
    testCustomCompilerEndpoint,
} from './compiler-controller.js';
import {
    bindDrawerRecheckButton,
    bindWalkthroughCopyButtons,
    cancelOnboardingModelSetup,
    clearPromptAndUi,
    closeDrawerBackfillConfirm,
    defaultDrawerSetStatus,
    isDrawerBackfillConfirmOpen,
    refreshScopeControls,
    refreshTargetIndicators,
    refreshVaultDropdown,
    registerDrawerWalkthroughView,
    resetPausedDrawerEpisodicStatusIfCurrentChat,
    scheduleModelStatusPoll,
    setDrawerEpisodicStatus,
    setDrawerImportActivity,
    setDrawerImportBusy,
    setDrawerStatusStrip,
    setTargetIndicatorDisplay,
    startColdModelStatusWatcher,
    stopModelStatusPoll,
    syncConsolidationBusyUi,
    syncDiagnosticsAboutUi,
    syncDrawerEpisodicPreflightUi,
    syncDrawerPreviewSummary,
    syncEmbedderModeSelectUi,
    syncEpisodicTuningBadge,
    syncLibraryStateUi,
    syncModalPreviewReadout,
    syncOnboardingCardUi,
    syncMasterEnabledUi,
    syncPinnedContextNoticeEl,
    updateEpisodicDrawerUi,
    updateKvWarning,
} from './drawer-sync.js';
import {
    deleteEpisodicSwipe,
    enqueuePostTurnEpisodicExtraction,
    promptEpisodicBackfillFromSurface,
    reconcilePendingBatchWithChat,
    refreshEpisodicStatusReadout,
    runMemorySleepConsolidation,
    syncEpisodicBranchState,
} from './episodic-controller.js';
import { openChangelogModal, openVaultManagerModal } from './modal-controller.js';
import {
    bindWalkthroughGuidedInstaller,
    disposeAllGuidedInstallers,
    isGuidedPluginInstallSupported,
} from './plugin-installer.js';
import {
    canUseEpisodicMemory,
    cleanMessageForQuery,
    computeIsNullLibrary,
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getActiveCharacterAvatar,
    getChatLineageKey,
    getCurrentEpisodicChatKey,
    getEffectiveEmbedderMode,
    getEmbedderPayload,
    getMemorySleepPausedWarning,
    getNextOnboardingStep,
    getSettings,
    getTargetWriteVaultId,
    isCharacterDisabledInSettings,
    isEpisodicActiveInUi,
    isRavenVaultActiveForContext,
    isRavenVaultDisabledForContext,
    setCharacterDisabledInSettings,
    setChatVaultOverride,
} from './settings-tiers.js';
import {
    getDefaultSettings,
    getPromptPositions,
    getStContext,
    stBridge,
} from './st-bridge.js';
import {
    abortActiveBackfillForDrift,
    abortAllEpisodicWork,
    abortEpisodicExtractionsFor,
    bindEventListener,
    cancelActiveCompilation,
    cancelActiveCompaction,
    cancelActiveConsolidation,
    cancelActiveEpisodicBackfill,
    clearAllGenerationEndExpiryTimers,
    clearConsolidateAbortSignal,
    clearDeferredExtractTimersForGen,
    clearGenerationEndExpiryTimersForGen,
    copyTextToClipboard,
    detachRegisteredEventListeners,
    getById,
    hasActiveStreamingErrorOrAbort,
    hasFullDom,
    isActiveStreamFinalizing,
    isActiveStreamStillRunning,
    notifyToast,
    resetActiveGenerationMeta,
    setElementHidden,
    startConsolidateAbortSignal,
    uiHooks,
    uiState,
} from './state.js';
import {
    ALLOWED_COMPILER_SOURCES,
    ALLOWED_EMBEDDER_MODES,
    ALLOWED_EMBEDDER_SECRET_KEYS,
    clampInt,
    EXTENSION_NAME,
    formatMemorySleepCompletion,
    hasMessageErrorFlag,
    hasModifiedConsolidationPages,
    isAbortError,
    LEGACY_EXTENSION_NAME,
    normalizeEpisodicWireFormat,
    normalizeUiEmbedderMode,
    PLUGIN_BASE,
    SCENE_GROUNDING_PROMPT_TEMPLATE,
} from './text-utils.js';

export function setMasterEnabled(nextEnabled, { toast = false } = {}) {
    const settings = getSettings();
    const normalized = Boolean(nextEnabled);
    settings.enabled = normalized;
    if (!normalized) {
        abortAllEpisodicWork();
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        clearPromptAndUi({ clearUi: false });
        if (settings.enableEpisodicMemory) {
            setDrawerEpisodicStatus('Episodic memory paused.', 'neutral');
        }
    }
    syncMasterEnabledUi(normalized);
    syncAgentFunctionTools();
    stBridge.saveSettingsDebounced();
    if (typeof uiState.activeModalEpisodicRefresh === 'function') {
        void uiState.activeModalEpisodicRefresh();
    }
    if (normalized && settings.enableEpisodicMemory && !uiState.extensionDisabled) {
        if (isRavenVaultActiveForContext(getStContext(), settings)) {
            void refreshEpisodicStatusReadout(getStContext());
        } else {
            updateEpisodicDrawerUi(settings.enableEpisodicMemory);
        }
    }
    syncCharToggleButton();
    if (toast) {
        notifyToast('info', normalized ? 'RavenVault enabled.' : 'RavenVault disabled.');
    }
    return normalized;
}

export function unmountWandMenuButton() {
    const existing = getById('ravenvault_wand_container');
    if (typeof existing?.remove === 'function') {
        existing.remove();
    }
}

function clearPreviewWithoutClobberingStatus() {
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
}

function resolveCharSheetAvatar() {
    if (typeof document === 'undefined') return '';
    const navPanel = getById('right-nav-panel');
    const menuType = String(navPanel?.dataset?.menuType ?? navPanel?.getAttribute?.('data-menu-type') ?? '').trim();
    if (menuType !== 'character_edit') return '';
    // Use `null` as "no CHARACTER_EDITOR_OPENED seen yet" so explicit clears (`''`) never fall back to stale #avatar_url_pole.
    if (uiState.lastEditorCharacterAvatar !== null) {
        return String(uiState.lastEditorCharacterAvatar).trim();
    }
    const pole = getById('avatar_url_pole');
    return String(pole?.value ?? '').trim();
}

function computeGroupToggleSig(ctx, settings) {
    if (!ctx?.groupId) return '';
    const gid = String(ctx.groupId).trim();
    const groups = Array.isArray(ctx.groups) ? ctx.groups : [];
    const group = groups.find(g => String(g?.id ?? '').trim() === gid) || null;
    const mutedSet = new Set(
        (Array.isArray(group?.disabled_members) ? group.disabled_members : [])
            .map(m => String(m ?? '').trim())
            .filter(Boolean),
    );
    const activeMembers = (Array.isArray(group?.members) ? group.members : [])
        .map(m => String(m ?? '').trim())
        .filter(m => m && !mutedSet.has(m))
        .sort();
    const rvActive = isRavenVaultActiveForContext(ctx, settings);
    return `${gid}|${rvActive ? 1 : 0}|${activeMembers.join(',')}`;
}

function applyActiveChatTransitionForToggle(ctx, settings, { wasActive, nowActive }) {
    if (nowActive === wasActive) return;
    if (!nowActive) {
        abortAllEpisodicWork();
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        syncDrawerEpisodicPreflightUi(null);
        clearPromptAndUi({ clearUi: false });
        clearPreviewWithoutClobberingStatus();
    }
    syncAgentFunctionTools();
    refreshTargetIndicators(ctx);
    updateEpisodicDrawerUi(settings.enableEpisodicMemory);
    if (nowActive && settings.enableEpisodicMemory && !uiState.extensionDisabled) {
        void refreshEpisodicStatusReadout(ctx);
    }
    if (typeof uiState.activeModalRefreshBanner === 'function') {
        uiState.activeModalRefreshBanner(ctx);
    }
    if (typeof uiState.activeModalEpisodicRefresh === 'function') {
        void uiState.activeModalEpisodicRefresh();
    }
}

export function unmountCharToggleButton() {
    try {
        uiState.charSheetObserver?.disconnect?.();
    } catch {
        // Ignore observer disconnect errors during teardown.
    }
    uiState.charSheetObserver = null;
    const existing = getById('ravenvault_char_toggle_btn');
    if (typeof existing?.remove === 'function') {
        existing.remove();
    }
}

export function syncCharToggleButton() {
    const btn = getById('ravenvault_char_toggle_btn');
    if (!btn) return;
    const sheetAvatar = resolveCharSheetAvatar();
    if (!sheetAvatar) {
        setElementHidden(btn, true);
        btn.setAttribute?.('hidden', '');
        return;
    }
    const settings = getSettings();
    const isCharActive = !isCharacterDisabledInSettings(settings, sheetAvatar);
    const globalPaused = !settings.enabled;
    const tip = isCharActive
        ? (globalPaused
            ? 'RavenVault is enabled for this character, but paused because the global RavenVault switch is off. Click to turn it off for this character.'
            : 'RavenVault is toggled "on" for this character. Click to disable RavenVault for all interactions for this character.')
        : (globalPaused
            ? 'RavenVault is toggled "off" for this character. Click to enable RavenVault for all interactions for this character (it will activate once the global switch is turned on).'
            : 'RavenVault is toggled "off" for this character. Click to enable RavenVault for all interactions for this character.');
    setElementHidden(btn, false);
    btn.removeAttribute?.('hidden');
    btn.setAttribute?.('aria-pressed', isCharActive ? 'true' : 'false');
    btn.setAttribute?.('data-global-paused', globalPaused ? 'true' : 'false');
    if (btn.dataset) btn.dataset.globalPaused = globalPaused ? 'true' : 'false';
    // Keep accessible name static per WAI-ARIA toggle-button guidance; aria-pressed conveys state.
    btn.setAttribute?.('aria-label', 'RavenVault for this character');
    btn.setAttribute?.('title', tip);
    btn.title = tip;
}

export function mountCharToggleButton() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return;
    }
    unmountCharToggleButton();
    const controlsBlock = document.querySelector?.('#avatar_controls .form_create_bottom_buttons_block') ?? null;
    if (!controlsBlock) return;

    const btn = document.createElement('button');
    if (!btn || typeof btn.appendChild !== 'function') return;
    btn.id = 'ravenvault_char_toggle_btn';
    btn.type = 'button';
    btn.className = 'menu_button ravenvault-char-toggle';
    btn.setAttribute?.('hidden', '');
    btn.hidden = true;

    const iconEl = document.createElement('i');
    iconEl.className = 'fa-solid fa-crow';
    iconEl.setAttribute?.('aria-hidden', 'true');
    btn.appendChild(iconEl);

    btn.addEventListener?.('click', (ev) => {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        const sheetAvatar = resolveCharSheetAvatar();
        if (!sheetAvatar) return;
        const ctx = getStContext();
        const settings = getSettings();
        const wasActive = isRavenVaultActiveForContext(ctx, settings);
        const nextDisabled = !isCharacterDisabledInSettings(settings, sheetAvatar);
        setCharacterDisabledInSettings(settings, sheetAvatar, nextDisabled);
        stBridge.saveSettingsDebounced();
        syncCharToggleButton();
        const nowActive = isRavenVaultActiveForContext(ctx, settings);
        applyActiveChatTransitionForToggle(ctx, settings, { wasActive, nowActive });
        const charObj = Array.isArray(ctx?.characters)
            ? ctx.characters.find(c => String(c?.avatar ?? '').trim() === sheetAvatar)
            : null;
        const label = String(charObj?.name ?? '').trim() || 'this character';
        notifyToast('info', nextDisabled ? `RavenVault turned off for ${label}.` : `RavenVault turned on for ${label}.`);
    });

    const anchor = controlsBlock.querySelector?.('.chat_lorebook_button') ?? null;
    if (anchor && typeof anchor.insertAdjacentElement === 'function') {
        anchor.insertAdjacentElement('afterend', btn);
    } else if (typeof controlsBlock.appendChild === 'function') {
        controlsBlock.appendChild(btn);
    }

    const navPanel = getById('right-nav-panel');
    if (navPanel && typeof MutationObserver === 'function') {
        const observer = new MutationObserver(() => {
            syncCharToggleButton();
        });
        observer.observe(navPanel, { attributes: true, attributeFilter: ['data-menu-type'] });
        uiState.charSheetObserver = observer;
    }

    syncCharToggleButton();
}

export function mountWandMenuButton() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return;
    }
    unmountWandMenuButton();

    const dataBankContainer = getById('data_bank_wand_container');
    const extensionsMenu = getById('extensionsMenu');
    if (!dataBankContainer && !extensionsMenu) return;

    const container = document.createElement('div');
    if (typeof container?.appendChild !== 'function') return;
    container.id = 'ravenvault_wand_container';
    container.className = 'extension_container';

    const wandRow = document.createElement('div');
    wandRow.className = 'list-group-item flex-container flexGap5 alignItemsCenter ravenvault-wand-row';

    const wandBtn = document.createElement('button');
    wandBtn.id = 'ravenvault_wand_button';
    wandBtn.type = 'button';
    wandBtn.className = 'ravenvault-wand-trigger';
    wandBtn.title = 'Open RavenVault Manager (Hybrid RAG)';

    const iconEl = document.createElement('span');
    iconEl.className = 'fa-fw fa-solid fa-feather-pointed extensionsMenuExtensionButton';
    iconEl.setAttribute?.('aria-hidden', 'true');

    const labelEl = document.createElement('span');
    labelEl.className = 'ravenvault-wand-label';
    labelEl.textContent = 'Open RavenVault';

    const badgeBtn = document.createElement('button');
    badgeBtn.id = 'ravenvault_wand_badge';
    badgeBtn.type = 'button';
    badgeBtn.className = 'ravenvault-wand-badge';
    badgeBtn.setAttribute?.('aria-label', 'Toggle RavenVault');
    badgeBtn.addEventListener?.('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!uiState.serverPluginAvailable) {
            await openVaultManagerModal({ returnFocusTo: badgeBtn });
            return;
        }
        setMasterEnabled(!getSettings().enabled, { toast: true });
    });

    wandBtn.appendChild(iconEl);
    wandBtn.appendChild(labelEl);
    const shouldWandAutoOpenMemory = () => Boolean(
        canUseEpisodicMemory()
        && isEpisodicActiveInUi(getSettings())
        && computeIsNullLibrary(),
    );
    wandBtn.addEventListener?.('click', async () => {
        await openVaultManagerModal({
            openEpisodicInspector: shouldWandAutoOpenMemory(),
            returnFocusTo: wandBtn,
        });
    });

    wandRow.appendChild(wandBtn);
    wandRow.appendChild(badgeBtn);
    wandRow.addEventListener?.('click', async (ev) => {
        if (ev.target === wandRow) {
            await openVaultManagerModal({
                openEpisodicInspector: shouldWandAutoOpenMemory(),
                returnFocusTo: wandBtn,
            });
        }
    });
    container.appendChild(wandRow);

    if (typeof dataBankContainer?.insertAdjacentElement === 'function') {
        dataBankContainer.insertAdjacentElement('afterend', container);
    } else if (typeof extensionsMenu?.appendChild === 'function') {
        extensionsMenu.appendChild(container);
    }

    syncMasterEnabledUi(getSettings().enabled);
}


export async function runOnDisable() {
    uiState.extensionDisabled = true;
    resetActiveGenerationMeta();
    detachRegisteredEventListeners();
    if (typeof uiState.activeTooltipCleanup === 'function') {
        uiState.activeTooltipCleanup();
        uiState.activeTooltipCleanup = null;
    }
    cancelActiveCompilation();
    cancelActiveCompaction();
    abortAllEpisodicWork();
    disposeAllGuidedInstallers();
    registerDrawerWalkthroughView(null);
    uiState.lastGuidedInstallResult = null;
    uiState.guidedInstallInFlight = false;
    cancelOnboardingModelSetup({ clearError: true, clearStrip: false, clearSkipped: true });
    stopModelStatusPoll({ clearStrip: false });
    uiState.activeModelStatus = null;
    uiState.modelStatusOwnsDrawerStrip = false;
    uiState.modelDownloadToastShownFor = '';
    uiState.isModalIndexingPolling = false;
    uiState.cachedEpisodicInspectStats = null;
    uiState.cachedEpisodicBackfillPlan = null;
    uiState.changelogCacheEpoch += 1;
    uiState.cachedChangelogMarkdown = null;
    uiHooks.closeChangelogModal?.();
    uiState.isChangelogModalOpen = false;
    uiState.drawerBackfillConfirmRefs = null;
    uiState.pendingDrawerBackfillConfirm = null;
    syncDrawerEpisodicPreflightUi(null);
    uiState.episodicTurnCountsByChat.clear();
    uiState.episodicPendingBatchByChat.clear();
    uiState.pendingPostDeleteBatchChats.clear();
    if (!uiState.isConsolidationRunning) {
        syncConsolidationBusyUi(false);
    }
    clearPromptAndUi({ clearUi: false });
    unregisterAgentFunctionTools();
    unmountWandMenuButton();
    unmountCharToggleButton();
    uiState.lastEditorCharacterAvatar = null;
    uiState.lastGroupToggleSig = '';
}


export async function runOnClean() {
    resetActiveGenerationMeta();
    cancelActiveCompilation();
    cancelActiveCompaction();
    abortAllEpisodicWork();
    disposeAllGuidedInstallers();
    registerDrawerWalkthroughView(null);
    uiState.lastGuidedInstallResult = null;
    uiState.guidedInstallInFlight = false;
    cancelOnboardingModelSetup({ clearError: true, clearStrip: false, clearSkipped: true });
    stopModelStatusPoll({ clearStrip: false });
    uiState.activeModelStatus = null;
    uiState.modelStatusOwnsDrawerStrip = false;
    uiState.modelDownloadToastShownFor = '';
    uiState.isModalIndexingPolling = false;
    uiState.cachedEpisodicInspectStats = null;
    uiState.cachedEpisodicBackfillPlan = null;
    uiState.changelogCacheEpoch += 1;
    uiState.cachedChangelogMarkdown = null;
    uiHooks.closeChangelogModal?.();
    uiState.isChangelogModalOpen = false;
    uiState.drawerBackfillConfirmRefs = null;
    uiState.pendingDrawerBackfillConfirm = null;
    syncDrawerEpisodicPreflightUi(null);
    uiState.episodicTurnCountsByChat.clear();
    uiState.episodicPendingBatchByChat.clear();
    uiState.pendingPostDeleteBatchChats.clear();
    if (!uiState.isConsolidationRunning) {
        syncConsolidationBusyUi(false);
    }
    clearPromptAndUi({ clearUi: true });
    unregisterAgentFunctionTools();
    unmountCharToggleButton();
    uiState.lastEditorCharacterAvatar = null;
    uiState.lastGroupToggleSig = '';
    delete stBridge.extension_settings[EXTENSION_NAME];
    delete stBridge.extension_settings[LEGACY_EXTENSION_NAME];
    uiState.detectedNimoClient = false;
    uiState.nimoWalkthroughVariant = 'self_hosted';
    uiState.hydratedWalkthroughVariant = 'self_hosted';
    uiState.prevActiveOverridesCount = 0;
    uiState.hasSyncedInitialOverrides = false;
    uiState.pinnedSummaryRequestSeq += 1;
    uiState.episodicStatusRequestSeq += 1;
    uiState.cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
    syncPinnedContextNoticeEl(
        getById('ravenvault_pinned_context_notice'),
        uiState.cachedDrawerPinnedSummary,
        getStContext(),
    );
    syncMasterEnabledUi(false);
    const agentToolsEl = getById('ravenvault_agent_tools');
    if (agentToolsEl) {
        agentToolsEl.checked = false;
    }
    const episodicEnabledEl = getById('ravenvault_episodic_enabled');
    if (episodicEnabledEl) {
        episodicEnabledEl.checked = false;
    }
    const worldDirectorEl = getById('ravenvault_world_director');
    if (worldDirectorEl) {
        worldDirectorEl.checked = false;
    }
    setElementHidden(getById('ravenvault_episodic_card_actions'), true);
    const episodicBoxEl = getById('ravenvault_episodic_box');
    if (episodicBoxEl && 'open' in episodicBoxEl) {
        episodicBoxEl.open = false;
    }
    setElementHidden(episodicBoxEl, true);
    const episodicWindowEl = getById('ravenvault_episodic_window');
    if (episodicWindowEl) {
        episodicWindowEl.value = String(getDefaultSettings().episodicWindowSize);
    }
    const episodicIntervalEl = getById('ravenvault_episodic_extract_interval');
    if (episodicIntervalEl) {
        episodicIntervalEl.value = String(getDefaultSettings().episodicExtractInterval);
    }
    const episodicBudgetEl = getById('ravenvault_episodic_budget_pct');
    if (episodicBudgetEl) {
        episodicBudgetEl.value = String(getDefaultSettings().episodicBudgetPct);
    }
    const episodicAutoSleepEl = getById('ravenvault_episodic_auto_sleep_turns');
    if (episodicAutoSleepEl) {
        episodicAutoSleepEl.value = String(getDefaultSettings().episodicAutoConsolidateTurns);
    }
    const episodicWireFormatEl = getById('ravenvault_episodic_wire_format');
    if (episodicWireFormatEl) {
        episodicWireFormatEl.value = getDefaultSettings().episodicWireFormat;
    }
    const splitPinnedEl = getById('ravenvault_split_pinned_prompt');
    if (splitPinnedEl) {
        splitPinnedEl.checked = false;
    }
    syncEpisodicTuningBadge(getDefaultSettings());
    setDrawerEpisodicStatus('Off by default \u00B7 Tracks scene facts and plot threads per chat.', 'neutral');
    const targetEl = getById('ravenvault_target_indicator');
    setTargetIndicatorDisplay(targetEl, 'Paused', 'neutral');
    syncLibraryStateUi(getDefaultSettings());
    const context = stBridge.getContext();
    if (setChatVaultOverride(context, '')) {
        if (typeof context.saveMetadata === 'function') {
            await context.saveMetadata();
        }
    }
    stBridge.saveSettingsDebounced();
}


export function hydrateDrawerSharedSections() {
    if (!hasFullDom()) {
        return { walkthroughHydrated: false };
    }
    let walkthroughHydrated = false;

    const existingWalkthrough = getById('ravenvault_setup_walkthrough');
    if (existingWalkthrough && typeof existingWalkthrough.replaceWith === 'function') {
        const walkthroughView = createWalkthroughView(document, {
            mode: 'drawer',
            variant: uiState.nimoWalkthroughVariant,
            detail: uiState.serverPluginLastError,
            guidedInstallSupported: isGuidedPluginInstallSupported(),
            installResult: uiState.lastGuidedInstallResult,
            onCopy: (snippet, btn) => {
                void copyTextToClipboard(snippet, btn);
            },
        });
        if (walkthroughView.root) {
            existingWalkthrough.replaceWith(walkthroughView.root);
            uiState.hydratedWalkthroughVariant = uiState.nimoWalkthroughVariant;
            registerDrawerWalkthroughView(walkthroughView);
            bindWalkthroughGuidedInstaller({ view: walkthroughView, mode: 'drawer' });
            walkthroughHydrated = true;
        }
    }

    const focusOnboardingTitleIfInside = () => {
        if (typeof document === 'undefined') return;
        const root = getById('ravenvault_empty_onboarding');
        const active = document.activeElement;
        if (!root || !active || typeof root.contains !== 'function' || !root.contains(active)) return;
        const titleEl = root.querySelector?.('.ravenvault-empty-title') ?? null;
        titleEl?.focus?.({ preventScroll: true });
    };

    const existingOnboarding = getById('ravenvault_empty_onboarding');
    if (existingOnboarding && typeof existingOnboarding.replaceWith === 'function') {
        const onboardingCard = createOnboardingCard(document, {
            id: 'ravenvault_empty_onboarding',
            guided: true,
            title: 'Your RavenVault is ready \u2014 add your first lore',
            description: 'Import existing Markdown notes, a Markdown or Obsidian folder, or a SillyTavern Lorebook (instant, no AI calls), or open Vault Manager to create a blank vault.',
            onSelectStep: (stepKey) => {
                if (uiState.isOnboardingModelSetupRunning && stepKey !== 'model') return;
                const live = getSettings();
                const wasInside = Boolean(
                    typeof document !== 'undefined'
                    && getById('ravenvault_empty_onboarding')?.contains?.(document.activeElement),
                );
                live.onboardingStep = stepKey;
                stBridge.saveSettingsDebounced();
                syncLibraryStateUi(live);
                if (wasInside) focusOnboardingTitleIfInside();
            },
            modelActions: [
                {
                    id: 'ravenvault_onboarding_model_enable_btn',
                    label: 'Download & Enable Model',
                    icon: 'fa-download',
                    variant: 'primary',
                    size: 'sm',
                    title: 'Download and warm up the built-in local Kestrel search model (harrier-oss-v1-270m Q8_0, ~287 MB, CPU only)',
                    onClick: async () => {
                        if (uiState.extensionDisabled || uiState.isOnboardingModelSetupRunning) return;
                        const seq = ++uiState.onboardingModelSetupSeq;
                        const controller = typeof AbortController === 'function' ? new AbortController() : null;
                        uiState.activeOnboardingModelAbortController = controller;
                        uiState.isOnboardingModelSetupRunning = true;
                        uiState.onboardingModelSetupError = '';
                        uiState.onboardingModelSkippedWhileDownloading = false;
                        const obActivity = getById('ravenvault_onboarding_activity');
                        if (obActivity) {
                            setStatusLineState(obActivity, 'Checking local search model (~287 MB, CPU only)...', {
                                tone: 'accent',
                                state: 'neutral',
                                busy: true,
                                hideWhenEmpty: true,
                            });
                        }
                        syncOnboardingCardUi(getSettings());
                        const watcher = startColdModelStatusWatcher({ delayMs: 350, allowToast: false });
                        uiState.activeOnboardingModelWatcher = watcher;
                        try {
                            const configuredModel = String(getSettings().embedderModel ?? '').trim();
                            const resp = await fetch(`${PLUGIN_BASE}/embedder/test`, {
                                method: 'POST',
                                headers: stBridge.getRequestHeaders(),
                                body: JSON.stringify({ embedderMode: 'kestrel', embedderModel: configuredModel }),
                                ...(controller ? { signal: controller.signal } : {}),
                            });
                            const rawText = await resp.text().catch(() => '');
                            let data = null;
                            try {
                                data = rawText ? JSON.parse(rawText) : null;
                            } catch {
                                data = null;
                            }
                            if (seq !== uiState.onboardingModelSetupSeq || uiState.extensionDisabled) return;
                            if (!resp.ok || !data?.ok) {
                                throw new Error(data?.error || rawText || `HTTP ${resp.status}`);
                            }
                            watcher.cancel();
                            uiState.activeOnboardingModelWatcher = null;
                            uiState.activeOnboardingModelAbortController = null;
                            uiState.isOnboardingModelSetupRunning = false;
                            uiState.onboardingModelSetupError = '';
                            if (obActivity) {
                                setStatusLineState(obActivity, '', { hideWhenEmpty: true });
                            }
                            const live = getSettings();
                            // Preserve completed state and explicit mid-download switches to lexical/openai.
                            if (!live.onboardingCompleted && getEffectiveEmbedderMode(live) === 'kestrel' && live.onboardingModelChoice !== 'lexical') {
                                live.embedderMode = 'kestrel';
                                live.onboardingModelChoice = 'kestrel';
                                syncEmbedderModeSelectUi(live);
                                live.onboardingStep = getNextOnboardingStep('model', live);
                                stBridge.saveSettingsDebounced();
                                syncLibraryStateUi(live);
                                focusOnboardingTitleIfInside();
                                notifyToast('success', 'Smart Search model ready!');
                            } else {
                                syncOnboardingCardUi(live);
                            }
                        } catch (err) {
                            if (seq !== uiState.onboardingModelSetupSeq || uiState.extensionDisabled || err?.name === 'AbortError') {
                                return;
                            }
                            watcher.cancel();
                            uiState.activeOnboardingModelWatcher = null;
                            uiState.activeOnboardingModelAbortController = null;
                            uiState.isOnboardingModelSetupRunning = false;
                            const failMsg = `Could not download search model: ${err?.message || 'Unknown error'}`;
                            uiState.onboardingModelSetupError = failMsg;
                            if (obActivity) {
                                setStatusLineState(obActivity, failMsg, {
                                    tone: 'danger',
                                    state: 'error',
                                    busy: false,
                                    hideWhenEmpty: true,
                                });
                            }
                            syncOnboardingCardUi(getSettings());
                        }
                    },
                },
                {
                    id: 'ravenvault_onboarding_model_skip_btn',
                    label: 'Skip (Keyword Only)',
                    icon: 'fa-forward',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Use instant zero-download SQLite keyword search instead',
                    onClick: () => {
                        const wasInside = Boolean(
                            typeof document !== 'undefined'
                            && getById('ravenvault_empty_onboarding')?.contains?.(document.activeElement),
                        );
                        const wasDownloading = uiState.isOnboardingModelSetupRunning || Boolean(uiState.activeModelStatus?.active);
                        cancelOnboardingModelSetup({ clearError: true, clearStrip: true });
                        if (wasDownloading) {
                            uiState.onboardingModelSkippedWhileDownloading = true;
                            notifyToast('info', 'Switched to Keyword Only immediately. The in-progress download will finish quietly in the background.');
                        }
                        const live = getSettings();
                        live.embedderMode = 'lexical';
                        live.onboardingModelChoice = 'lexical';
                        live.onboardingStep = getNextOnboardingStep('model', live);
                        syncEmbedderModeSelectUi(live);
                        stBridge.saveSettingsDebounced();
                        syncLibraryStateUi(live);
                        if (wasInside) focusOnboardingTitleIfInside();
                    },
                },
            ],
            memoryActions: [
                {
                    id: 'ravenvault_onboarding_memory_enable_btn',
                    label: 'Turn On Chat Memory',
                    icon: 'fa-brain',
                    variant: 'primary',
                    size: 'sm',
                    title: 'Enable opt-in episodic Chat Memory using your active AI connection',
                    onClick: () => {
                        const wasInside = Boolean(
                            typeof document !== 'undefined'
                            && getById('ravenvault_empty_onboarding')?.contains?.(document.activeElement),
                        );
                        const live = getSettings();
                        live.enableEpisodicMemory = true;
                        live.onboardingMemoryChoice = 'on';
                        live.onboardingStep = 'lore';
                        const toggleEl = getById('ravenvault_episodic_enabled');
                        if (toggleEl) toggleEl.checked = true;
                        if (!live.enabled) {
                            // setMasterEnabled sees enableEpisodicMemory === true and refreshes episodic status once.
                            setMasterEnabled(true);
                        } else {
                            syncAgentFunctionTools();
                            refreshTargetIndicators(stBridge.getContext());
                            if (isRavenVaultActiveForContext(getStContext(), live)) {
                                void refreshEpisodicStatusReadout(getStContext());
                            }
                            stBridge.saveSettingsDebounced();
                        }
                        updateEpisodicDrawerUi(true);
                        if (typeof uiState.activeModalEpisodicSectionSync === 'function') {
                            uiState.activeModalEpisodicSectionSync(true);
                        }
                        syncLibraryStateUi(live);
                        if (wasInside) focusOnboardingTitleIfInside();
                    },
                },
                {
                    id: 'ravenvault_onboarding_memory_skip_btn',
                    label: 'Not Now',
                    icon: 'fa-arrow-right',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Keep Chat Memory off for now (you can turn it on anytime)',
                    onClick: () => {
                        const wasInside = Boolean(
                            typeof document !== 'undefined'
                            && getById('ravenvault_empty_onboarding')?.contains?.(document.activeElement),
                        );
                        const live = getSettings();
                        live.onboardingMemoryChoice = 'skip';
                        live.onboardingStep = 'lore';
                        stBridge.saveSettingsDebounced();
                        syncLibraryStateUi(live);
                        if (wasInside) focusOnboardingTitleIfInside();
                    },
                },
            ],
            finishAction: {
                id: 'ravenvault_onboarding_finish_btn',
                label: 'Skip for Now',
                icon: 'fa-arrow-right',
                variant: 'secondary',
                size: 'sm',
                title: 'Finish guided setup (you can always import lore later)',
                onClick: () => {
                    const wasInside = Boolean(
                        typeof document !== 'undefined'
                        && getById('ravenvault_empty_onboarding')?.contains?.(document.activeElement),
                    );
                    const live = getSettings();
                    const episodicOn = isEpisodicActiveInUi(live);
                    live.onboardingCompleted = true;
                    live.onboardingStep = '';
                    stBridge.saveSettingsDebounced();
                    updateEpisodicDrawerUi(live.enableEpisodicMemory);
                    syncLibraryStateUi(live);
                    if (wasInside) {
                        if (episodicOn) {
                            getById('ravenvault_episodic_inspect_btn')?.focus?.({ preventScroll: true });
                        } else {
                            (getById('ravenvault_onboarding_import_md_btn') || getById('ravenvault_empty_onboarding')?.querySelector?.('.ravenvault-empty-title'))?.focus?.({ preventScroll: true });
                        }
                    }
                },
            },
            actions: [
                {
                    id: 'ravenvault_onboarding_import_md_btn',
                    label: 'Import Notes & Docs',
                    icon: 'fa-file-import',
                    variant: 'primary',
                    size: 'sm',
                    title: 'Import one or more .md, .txt, .pdf, .docx, or .epub files into your vault (instant, no AI calls)',
                    onClick: () => getById('ravenvault_import_md')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_import_folder_btn',
                    label: 'Import Markdown Folder',
                    icon: 'fa-folder-open',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Import a Markdown or Obsidian world lore folder (.md and .txt) while preserving subfolders',
                    onClick: () => getById('ravenvault_import_folder')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_import_lorebook_btn',
                    label: 'Import Lorebook .json',
                    icon: 'fa-book',
                    variant: 'secondary',
                    size: 'sm',
                    title: 'Convert one or more SillyTavern Lorebook .json files into cross-linked Markdown notes (instant, no AI calls)',
                    onClick: () => getById('ravenvault_import_lorebook')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_import_active_wi_btn',
                    label: 'Import Character World Info',
                    icon: 'fa-book-atlas',
                    variant: 'secondary',
                    size: 'sm',
                    title: "Import Active Character's Bound World Info or Character Book",
                    onClick: () => getById('ravenvault_import_active_wi')?.click?.(),
                },
                {
                    id: 'ravenvault_onboarding_manage_btn',
                    label: 'Open Vault Manager / Create Blank Vault',
                    icon: 'fa-folder-tree',
                    variant: 'secondary',
                    placement: 'secondary',
                    size: 'sm',
                    title: 'Open RavenVault Manager to create a blank vault or write your first Markdown note',
                    onClick: (ev) => {
                        uiState.pendingManageTriggerEl = ev?.currentTarget || getById('ravenvault_onboarding_manage_btn');
                        getById('ravenvault_manage_btn')?.click?.();
                    },
                },
            ],
        });
        if (onboardingCard.root) {
            existingOnboarding.replaceWith(onboardingCard.root);
            syncLibraryStateUi();
        }
    }

    const existingPreview = getById('ravenvault_last_preview');
    if (existingPreview && typeof existingPreview.replaceWith === 'function') {
        const previewView = createRetrievalPreview(document, {
            id: 'ravenvault_last_preview',
            rows: 3,
        });
        if (previewView.root) {
            existingPreview.replaceWith(previewView.root);
        }
    }

    const importSlotEl = getById('ravenvault_drawer_import_slot');
    if (importSlotEl && typeof importSlotEl.replaceChildren === 'function') {
        const importToolbar = createImportToolbar(document, { layout: 'grid' });
        if (importToolbar.root) {
            importSlotEl.replaceChildren(importToolbar.root);
        }
    }

    const existingCompilerCard = getById('ravenvault_compiler_card');
    if (existingCompilerCard && typeof existingCompilerCard.replaceWith === 'function') {
        const compilerSection = createCompilerSection(document, {
            layout: 'card',
            showTitle: false,
            defaultApiUrl: getDefaultSettings().compilerApiUrl,
        });
        if (compilerSection.root) {
            existingCompilerCard.replaceWith(compilerSection.root);
        }
    }

    const existingDrawerEpisodicActivity = getById('ravenvault_drawer_episodic_activity');
    if (existingDrawerEpisodicActivity && typeof existingDrawerEpisodicActivity.replaceWith === 'function') {
        const activityEl = createStatusLine(document, {
            id: 'ravenvault_drawer_episodic_activity',
            strip: true,
            busy: true,
            hidden: true,
        });
        if (activityEl) {
            existingDrawerEpisodicActivity.replaceWith(activityEl);
        }
    }

    const existingDrawerBackfillConfirm = getById('ravenvault_drawer_backfill_confirm');
    if (existingDrawerBackfillConfirm && typeof existingDrawerBackfillConfirm.replaceWith === 'function') {
        const confirmRes = createConfirmBar(document, {
            id: 'ravenvault_drawer_backfill_confirm',
            messageId: 'ravenvault_drawer_backfill_confirm_msg',
            className: 'ravenvault-inline-confirm-bar',
            tone: 'accent',
            actions: [
                {
                    id: 'ravenvault_drawer_backfill_confirm_yes_btn',
                    label: 'Start Scan',
                    icon: 'fa-play',
                    variant: 'primary',
                    size: 'xs',
                    title: 'Start scanning earlier messages now',
                    onClick: async () => {
                        const action = uiState.pendingDrawerBackfillConfirm;
                        closeDrawerBackfillConfirm({ restoreFocus: false });
                        if (typeof action?.onConfirm === 'function') {
                            await action.onConfirm();
                        }
                    },
                },
                {
                    id: 'ravenvault_drawer_backfill_confirm_no_btn',
                    label: 'Cancel',
                    variant: 'secondary',
                    size: 'xs',
                    title: 'Keep existing timeline without scanning',
                    onClick: () => {
                        closeDrawerBackfillConfirm({ restoreFocus: true });
                    },
                },
            ],
        });
        if (confirmRes.root) {
            confirmRes.root.addEventListener?.('keydown', (ev) => {
                if (ev?.key === 'Escape' && isDrawerBackfillConfirmOpen()) {
                    ev?.preventDefault?.();
                    ev?.stopPropagation?.();
                    closeDrawerBackfillConfirm({ restoreFocus: true });
                }
            });
            existingDrawerBackfillConfirm.replaceWith(confirmRes.root);
            uiState.drawerBackfillConfirmRefs = confirmRes;
        }
    }

    return { walkthroughHydrated };
}

export function bindDrawerInfoTooltips() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (typeof uiState.activeTooltipCleanup === 'function') {
        uiState.activeTooltipCleanup();
        uiState.activeTooltipCleanup = null;
    }

    const drawerRoot = document.querySelector?.('.ravenvault-settings');
    const tooltipEl = getById('ravenvault_tooltip');
    if (!drawerRoot || !tooltipEl || typeof document.addEventListener !== 'function') return;

    let activeTrigger = null;
    let pinnedTrigger = null;
    let hideTimer = null;

    const clearHideTimer = () => {
        if (hideTimer !== null) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    };

    const parkTooltipInDrawer = () => {
        if (
            drawerRoot.isConnected !== false
            && tooltipEl.parentNode !== drawerRoot
            && typeof drawerRoot.appendChild === 'function'
        ) {
            try {
                drawerRoot.appendChild(tooltipEl);
            } catch {
                // ignore synthetic DOM errors
            }
        }
    };

    const positionTooltip = (trigger) => {
        if (!trigger || typeof trigger.getBoundingClientRect !== 'function' || typeof tooltipEl.getBoundingClientRect !== 'function') {
            return;
        }
        // Reset inline coordinates before measuring so a previous right-edge position
        // never constrains available width and inflates measured height.
        if (tooltipEl.style) {
            tooltipEl.style.left = '0px';
            tooltipEl.style.top = '0px';
        }
        const tRect = trigger.getBoundingClientRect();
        const tipRect = tooltipEl.getBoundingClientRect();
        const vw = window.innerWidth || 1024;
        const vh = window.innerHeight || 768;
        const gap = 6;
        const pad = 8;

        let left = tRect.left + (tRect.width / 2) - (tipRect.width / 2);
        left = Math.max(pad, Math.min(left, vw - tipRect.width - pad));

        let top = tRect.top - tipRect.height - gap;
        if (top < pad) {
            top = Math.min(tRect.bottom + gap, vh - tipRect.height - pad);
        }

        if (tooltipEl.style) {
            tooltipEl.style.left = `${Math.round(left)}px`;
            tooltipEl.style.top = `${Math.round(Math.max(pad, top))}px`;
        }
    };

    const hideTooltip = () => {
        clearHideTimer();
        if (activeTrigger) {
            activeTrigger.removeAttribute?.('aria-describedby');
            activeTrigger.setAttribute?.('aria-expanded', 'false');
        }
        activeTrigger = null;
        pinnedTrigger = null;
        try {
            if (typeof tooltipEl.hidePopover === 'function' && tooltipEl.matches?.(':popover-open')) {
                tooltipEl.hidePopover();
            }
        } catch {
            // ignore popover API errors in older browsers or mocks
        }
        if (tooltipEl.style) {
            tooltipEl.style.left = '';
            tooltipEl.style.top = '';
        }
        setElementHidden(tooltipEl, true);
        parkTooltipInDrawer();
    };

    const showTooltip = (trigger, { pin = false } = {}) => {
        const text = String(trigger?.getAttribute?.('data-tooltip') ?? '').trim();
        if (!text) return;
        clearHideTimer();
        if (activeTrigger && activeTrigger !== trigger) {
            activeTrigger.removeAttribute?.('aria-describedby');
            activeTrigger.setAttribute?.('aria-expanded', 'false');
        }
        if (pinnedTrigger && pinnedTrigger !== trigger) {
            pinnedTrigger = null;
        }
        activeTrigger = trigger;
        if (pin) {
            pinnedTrigger = trigger;
        }
        // Reparent tooltip into the active RavenVault root (.ravenvault-modal, .ravenvault-setup-modal, or .ravenvault-settings)
        // only when crossing roots so Top-Layer popovers render non-inert above <dialog>.showModal()
        // even when #rm_extensions_block is display:none without flickering on same-root hover->focus->click.
        const hostRoot = trigger.closest?.('.ravenvault-modal, .ravenvault-setup-modal, .ravenvault-settings') || drawerRoot;
        const needsReparent = Boolean(
            hostRoot
            && tooltipEl.parentNode !== hostRoot
            && typeof hostRoot.appendChild === 'function',
        );
        if (needsReparent) {
            try {
                if (typeof tooltipEl.hidePopover === 'function' && tooltipEl.matches?.(':popover-open')) {
                    tooltipEl.hidePopover();
                }
            } catch {
                // ignore popover API errors in older browsers or mocks
            }
            try {
                hostRoot.appendChild(tooltipEl);
            } catch {
                // ignore synthetic DOM errors
            }
        }
        tooltipEl.textContent = text;
        trigger.setAttribute?.('aria-describedby', 'ravenvault_tooltip');
        trigger.setAttribute?.('aria-expanded', pin ? 'true' : 'false');
        setElementHidden(tooltipEl, false);
        try {
            if (typeof tooltipEl.showPopover === 'function' && !tooltipEl.matches?.(':popover-open')) {
                tooltipEl.showPopover();
            }
        } catch {
            // fallback uses fixed positioning + [hidden]=false
        }
        positionTooltip(trigger);
    };

    const scheduleHide = () => {
        clearHideTimer();
        if (pinnedTrigger) return;
        hideTimer = setTimeout(() => {
            hideTimer = null;
            if (!pinnedTrigger) hideTooltip();
        }, 120);
    };

    const findTipTrigger = (target) => {
        const trigger = target?.closest?.('.ravenvault-info-tip') || null;
        if (!trigger) return null;
        return trigger.closest?.('.ravenvault-modal, .ravenvault-setup-modal, .ravenvault-settings')
            ? trigger
            : null;
    };

    const onPointerOver = (ev) => {
        if (ev?.pointerType === 'touch') return;
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        if (pinnedTrigger && pinnedTrigger !== trigger) {
            pinnedTrigger = null;
        }
        showTooltip(trigger, { pin: Boolean(pinnedTrigger === trigger) });
    };

    const onPointerOut = (ev) => {
        if (ev?.pointerType === 'touch') return;
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        const next = ev?.relatedTarget;
        if (next && (trigger.contains?.(next) || tooltipEl.contains?.(next))) return;
        scheduleHide();
    };

    const onTooltipEnter = (ev) => {
        if (ev?.pointerType === 'touch') return;
        clearHideTimer();
    };

    const onTooltipLeave = (ev) => {
        if (ev?.pointerType === 'touch') return;
        const next = ev?.relatedTarget;
        if (next && activeTrigger?.contains?.(next)) return;
        scheduleHide();
    };

    const onFocusIn = (ev) => {
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        showTooltip(trigger, { pin: Boolean(pinnedTrigger === trigger) });
    };

    const onFocusOut = (ev) => {
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        if (pinnedTrigger === trigger) return;
        scheduleHide();
    };

    const onClick = (ev) => {
        const trigger = findTipTrigger(ev?.target);
        if (!trigger) return;
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        if (pinnedTrigger === trigger) {
            hideTooltip();
        } else {
            showTooltip(trigger, { pin: true });
        }
    };

    const onDocPointerDown = (ev) => {
        if (!activeTrigger) return;
        const target = ev?.target;
        if (target && (activeTrigger.contains?.(target) || tooltipEl.contains?.(target))) return;
        hideTooltip();
    };

    const onDocKeyDown = (ev) => {
        if (ev?.key === 'Escape' && !tooltipEl.hidden) {
            const liveTrigger = Boolean(activeTrigger && activeTrigger.isConnected !== false);
            if (liveTrigger) {
                ev?.preventDefault?.();
                ev?.stopPropagation?.();
            }
            hideTooltip();
        }
    };

    const onViewportChange = () => {
        if (!activeTrigger) return;
        if (activeTrigger.isConnected === false || typeof activeTrigger.getBoundingClientRect !== 'function') {
            hideTooltip();
            return;
        }
        const rect = activeTrigger.getBoundingClientRect();
        const vh = window.innerHeight || 768;
        if ((rect.width === 0 && rect.height === 0) || rect.bottom < 0 || rect.top > vh) {
            hideTooltip();
        } else {
            positionTooltip(activeTrigger);
        }
    };

    document.addEventListener('pointerover', onPointerOver);
    document.addEventListener('pointerout', onPointerOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('click', onClick);
    tooltipEl.addEventListener?.('pointerenter', onTooltipEnter);
    tooltipEl.addEventListener?.('pointerleave', onTooltipLeave);
    document.addEventListener?.('pointerdown', onDocPointerDown, true);
    document.addEventListener?.('keydown', onDocKeyDown, true);
    window.addEventListener?.('scroll', onViewportChange, true);
    window.addEventListener?.('resize', onViewportChange);

    uiHooks.hideTooltip = hideTooltip;
    uiState.activeTooltipCleanup = () => {
        hideTooltip();
        if (uiHooks.hideTooltip === hideTooltip) {
            uiHooks.hideTooltip = null;
        }
        document.removeEventListener?.('pointerover', onPointerOver);
        document.removeEventListener?.('pointerout', onPointerOut);
        document.removeEventListener?.('focusin', onFocusIn);
        document.removeEventListener?.('focusout', onFocusOut);
        document.removeEventListener?.('click', onClick);
        tooltipEl.removeEventListener?.('pointerenter', onTooltipEnter);
        tooltipEl.removeEventListener?.('pointerleave', onTooltipLeave);
        document.removeEventListener?.('pointerdown', onDocPointerDown, true);
        document.removeEventListener?.('keydown', onDocKeyDown, true);
        window.removeEventListener?.('scroll', onViewportChange, true);
        window.removeEventListener?.('resize', onViewportChange);
    };
}


export async function runInit({ templateDir, registerSlashCommands: registerCommandsFn } = {}) {
    uiState.extensionDisabled = false;
    resetActiveGenerationMeta();
    detachRegisteredEventListeners();

    const settings = getSettings();
    try {
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
            document.querySelector('.ravenvault-settings')?.remove?.();
        }
        const html = await stBridge.renderExtensionTemplateAsync(templateDir, 'settings');
        $('#extensions_settings2').append(html);
        const { walkthroughHydrated } = hydrateDrawerSharedSections();
        bindDrawerInfoTooltips();
        mountWandMenuButton();
        mountCharToggleButton();

        $('#ravenvault_enabled').prop('checked', Boolean(settings.enabled)).on('input', function () {
            setMasterEnabled(Boolean($(this).prop('checked')));
        });

        $('#ravenvault_vault_id').on('change', function () {
            const val = String($(this).val() || 'none');
            settings.globalVaultId = val;
            settings.vaultId = val;
            stBridge.saveSettingsDebounced();
            refreshScopeControls(stBridge.getContext());
        });

        $('#ravenvault_scope_vault_id').on('change', function () {
            const context = stBridge.getContext();
            const val = String($(this).val() || 'none');
            if (context?.groupId) {
                const gid = String(context.groupId);
                if (!val || val === 'none') {
                    delete settings.groupVaults[gid];
                } else {
                    settings.groupVaults[gid] = val;
                }
                stBridge.saveSettingsDebounced();
            } else {
                const avatar = getActiveCharacterAvatar(context);
                if (!avatar) return;
                if (!val || val === 'none') {
                    delete settings.characterVaults[avatar];
                } else {
                    settings.characterVaults[avatar] = val;
                }
                stBridge.saveSettingsDebounced();
            }
            refreshScopeControls(context);
        });

        $('#ravenvault_chat_vault_id').on('change', async function () {
            const context = stBridge.getContext();
            if (!context?.chatMetadata) return;
            const val = String($(this).val() ?? '').trim();
            setChatVaultOverride(context, val);
            if (typeof context.saveMetadata === 'function') {
                await context.saveMetadata();
            }
            refreshScopeControls(context);
        });

        $('#ravenvault_manage_btn').on('click', async () => {
            const manageBtn = uiState.pendingManageTriggerEl || getById('ravenvault_manage_btn');
            uiState.pendingManageTriggerEl = null;
            if (!uiState.serverPluginAvailable && manageBtn) {
                if ('disabled' in manageBtn) manageBtn.disabled = true;
                manageBtn.setAttribute?.('aria-busy', 'true');
                defaultDrawerSetStatus('Checking RavenVault Server Plugin connection...', 'neutral');
            }
            try {
                await openVaultManagerModal({ returnFocusTo: manageBtn });
            } finally {
                if (manageBtn) {
                    if ('disabled' in manageBtn) manageBtn.disabled = false;
                    manageBtn.setAttribute?.('aria-busy', 'false');
                }
            }
        });

        $('#ravenvault_empty_vault_import_btn').on('click', () => {
            getById('ravenvault_import_md')?.click?.();
        });

        $('#ravenvault_empty_vault_manage_btn').on('click', (ev) => {
            uiState.pendingManageTriggerEl = ev?.currentTarget || getById('ravenvault_empty_vault_manage_btn');
            getById('ravenvault_manage_btn')?.click?.();
        });

        $('#ravenvault_clear_external_path_btn').on('click', async () => {
            const clearBtn = getById('ravenvault_clear_external_path_btn');
            if (clearBtn && 'disabled' in clearBtn) clearBtn.disabled = true;
            clearBtn?.setAttribute?.('aria-busy', 'true');
            defaultDrawerSetStatus('Clearing external folder override...', 'neutral');
            try {
                settings.externalPath = '';
                stBridge.saveSettingsDebounced();
                await refreshVaultDropdown();
                notifyToast('info', 'Cleared external folder override.');
            } finally {
                if (clearBtn && 'disabled' in clearBtn) clearBtn.disabled = false;
                clearBtn?.setAttribute?.('aria-busy', 'false');
            }
        });

        $('#ravenvault_mode').val(settings.characterMode).on('change', function () {
            settings.characterMode = String($(this).val() || 'character');
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_embedder_mode').val(getEffectiveEmbedderMode(settings)).on('change', function () {
            const rawMode = String($(this).val() || '').trim().toLowerCase();
            const live = getSettings();
            live.embedderMode = normalizeUiEmbedderMode(rawMode, getDefaultSettings().embedderMode);
            if (live.embedderMode === 'kestrel') {
                uiState.onboardingModelSkippedWhileDownloading = false;
            } else {
                if (uiState.isOnboardingModelSetupRunning) {
                    cancelOnboardingModelSetup({ clearError: true, clearStrip: true });
                    uiState.onboardingModelSkippedWhileDownloading = Boolean(uiState.activeModelStatus?.active);
                }
                live.onboardingModelChoice = live.embedderMode;
            }
            syncEmbedderModeSelectUi(live);
            syncLibraryStateUi(live);
            stBridge.saveSettingsDebounced();
        });
        syncEmbedderModeSelectUi(settings);

        $('#ravenvault_embedder_api_url').val(settings.embedderApiUrl).on('input', function () {
            settings.embedderApiUrl = String($(this).val() ?? '').trim();
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_embedder_model').val(settings.embedderModel).on('input', function () {
            settings.embedderModel = String($(this).val() ?? '').trim();
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_embedder_secret_key').val(settings.embedderSecretKey).on('change', function () {
            const rawKey = String($(this).val() ?? '').trim();
            settings.embedderSecretKey = ALLOWED_EMBEDDER_SECRET_KEYS.has(rawKey) ? rawKey : '';
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_test_embedder_btn').on('click', async () => {
            uiState.onboardingModelSkippedWhileDownloading = false;
            const testBtn = getById('ravenvault_test_embedder_btn');
            const testIcon = testBtn?.querySelector?.('i');
            const testSpan = testBtn?.querySelector?.('span');
            const prevLabel = testSpan?.textContent ?? 'Test Search';
            const payload = getEmbedderPayload(getSettings());
            if (testBtn && 'disabled' in testBtn) testBtn.disabled = true;
            testBtn?.setAttribute?.('aria-busy', 'true');
            testIcon?.classList?.remove?.('fa-plug-circle-check');
            testIcon?.classList?.add?.('fa-spinner', 'fa-spin');
            if (testSpan) testSpan.textContent = 'Testing...';
            setDrawerStatusStrip(`Testing embedder (${payload.embedderMode})...`, 'accent', { busy: true });
            const isLocalKestrel = payload.embedderMode === 'kestrel'
                || payload.embedderMode === 'transformers'
                || payload.embedderMode === 'gguf';
            const modelWatcher = isLocalKestrel ? startColdModelStatusWatcher({ delayMs: 350 }) : null;
            try {
                const resp = await fetch(`${PLUGIN_BASE}/embedder/test`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify(payload),
                });
                const rawText = await resp.text().catch(() => '');
                let data = null;
                try {
                    data = rawText ? JSON.parse(rawText) : null;
                } catch {
                    data = null;
                }
                if (!resp.ok || !data?.ok) {
                    const errMsg = data?.error || rawText || `HTTP ${resp.status}`;
                    throw new Error(errMsg);
                }
                modelWatcher?.cancel();
                const dimsLabel = data.dimensions ? `${data.dimensions}d` : '0d (lexical)';
                const okMsg = `Embedder OK: ${data.embedderId} (${dimsLabel})`;
                setDrawerStatusStrip(okMsg, 'success');
                notifyToast('success', okMsg);
            } catch (err) {
                modelWatcher?.cancel();
                const failMsg = `Embedder test failed: ${err.message}`;
                setDrawerStatusStrip(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                modelWatcher?.cancel();
                if (testBtn && 'disabled' in testBtn) testBtn.disabled = false;
                testBtn?.setAttribute?.('aria-busy', 'false');
                testIcon?.classList?.remove?.('fa-spinner', 'fa-spin');
                testIcon?.classList?.add?.('fa-plug-circle-check');
                if (testSpan) testSpan.textContent = prevLabel;
            }
        });

        $('#ravenvault_budget').val(settings.tokenBudget).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 80) {
                settings.tokenBudget = clampInt(parsed, 80, 2500, getDefaultSettings().tokenBudget);
                stBridge.saveSettingsDebounced();
            }
        });

        $('#ravenvault_query_msgs').val(settings.queryMessages).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 1) {
                settings.queryMessages = clampInt(parsed, 1, 10, getDefaultSettings().queryMessages);
                stBridge.saveSettingsDebounced();
            }
        });

        $('#ravenvault_position').val(String(settings.position)).on('change', function () {
            const parsed = Number($(this).val());
            settings.position = getPromptPositions().ALLOWED_POSITIONS.has(parsed) ? parsed : getPromptPositions().IN_CHAT_POSITION;
            updateKvWarning(settings.position);
            stBridge.saveSettingsDebounced();
        });
        updateKvWarning(settings.position);

        $('#ravenvault_depth').val(settings.depth).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 0) {
                settings.depth = clampInt(parsed, 0, 20, getDefaultSettings().depth);
                stBridge.saveSettingsDebounced();
            }
        });

        $('#ravenvault_role').val(String(settings.role)).on('change', function () {
            settings.role = Number($(this).val());
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_split_pinned_prompt').prop('checked', Boolean(settings.splitPinnedPrompt)).on('change', function () {
            const liveSettings = getSettings();
            liveSettings.splitPinnedPrompt = Boolean($(this).prop('checked'));
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_expand_hops').prop('checked', Boolean(settings.expandHops)).on('input', function () {
            settings.expandHops = Boolean($(this).prop('checked'));
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_scan_wi').prop('checked', Boolean(settings.scanWorldInfo)).on('input', function () {
            settings.scanWorldInfo = Boolean($(this).prop('checked'));
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_agent_tools').prop('checked', Boolean(settings.enableAgentTools)).on('change', function () {
            settings.enableAgentTools = Boolean($(this).prop('checked'));
            stBridge.saveSettingsDebounced();
            syncAgentFunctionTools();
            if (settings.enableAgentTools && uiState.hasCompletedStatusCheck && uiState.serverPluginAvailable && !uiState.serverPluginCapabilities.agentTools) {
                notifyToast(
                    'warning',
                    uiState.serverPluginOutdatedMessage
                    || "Server Plugin update needed for AI tool lookups. Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.",
                );
            }
        });

        $('#ravenvault_episodic_enabled').prop('checked', Boolean(settings.enableEpisodicMemory)).on('change', function () {
            const liveSettings = getSettings();
            liveSettings.enableEpisodicMemory = Boolean($(this).prop('checked'));
            if (liveSettings.enableEpisodicMemory && computeIsNullLibrary(uiState.cachedVaultList, uiState.cachedTotalNotes, liveSettings)) {
                liveSettings.onboardingCompleted = true;
                liveSettings.onboardingStep = '';
                if (uiState.isOnboardingModelSetupRunning) {
                    uiState.isOnboardingModelSetupRunning = false;
                    uiState.onboardingModelSetupError = '';
                    uiState.onboardingModelSkippedWhileDownloading = false;
                    if (!uiState.modelStatusPollTimer && uiState.modelStatusPollInFlightToken === null) {
                        scheduleModelStatusPoll({ delayMs: 0, allowToast: true });
                    }
                }
            }
            stBridge.saveSettingsDebounced();
            updateEpisodicDrawerUi(liveSettings.enableEpisodicMemory);
            syncLibraryStateUi();
            refreshTargetIndicators(stBridge.getContext());
            syncAgentFunctionTools();
            if (!liveSettings.enableEpisodicMemory) {
                abortAllEpisodicWork();
            } else if (!uiState.extensionDisabled && isRavenVaultActiveForContext(getStContext(), liveSettings)) {
                void refreshEpisodicStatusReadout(getStContext());
            }
            if (typeof uiState.activeModalEpisodicSectionSync === 'function') {
                uiState.activeModalEpisodicSectionSync(liveSettings.enableEpisodicMemory);
            } else if (typeof uiState.activeModalEpisodicRefresh === 'function') {
                void uiState.activeModalEpisodicRefresh();
            }
        });

        $('#ravenvault_episodic_window').val(settings.episodicWindowSize).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 2) {
                settings.episodicWindowSize = clampInt(parsed, 2, 12, getDefaultSettings().episodicWindowSize);
                syncEpisodicTuningBadge(settings);
                stBridge.saveSettingsDebounced();
            }
        });

        $('#ravenvault_episodic_extract_interval').val(settings.episodicExtractInterval).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 1) {
                settings.episodicExtractInterval = clampInt(parsed, 1, 8, getDefaultSettings().episodicExtractInterval);
                syncEpisodicTuningBadge(settings);
                stBridge.saveSettingsDebounced();
            }
        }).on('change blur', function () {
            const rawVal = String($(this).val() ?? '').trim();
            const parsed = rawVal === '' ? NaN : Number(rawVal);
            settings.episodicExtractInterval = clampInt(
                parsed,
                1,
                8,
                settings.episodicExtractInterval || getDefaultSettings().episodicExtractInterval,
            );
            $(this).val(String(settings.episodicExtractInterval));
            syncEpisodicTuningBadge(settings);
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_episodic_budget_pct').val(settings.episodicBudgetPct).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 15) {
                settings.episodicBudgetPct = clampInt(parsed, 15, 50, getDefaultSettings().episodicBudgetPct);
                syncEpisodicTuningBadge(settings);
                stBridge.saveSettingsDebounced();
            }
        });

        $('#ravenvault_episodic_auto_sleep_turns').val(settings.episodicAutoConsolidateTurns).on('input', function () {
            const parsed = Number($(this).val());
            if (Number.isFinite(parsed) && parsed >= 0) {
                settings.episodicAutoConsolidateTurns = clampInt(
                    parsed,
                    0,
                    200,
                    getDefaultSettings().episodicAutoConsolidateTurns,
                );
                syncEpisodicTuningBadge(settings);
                stBridge.saveSettingsDebounced();
            }
        });

        $('#ravenvault_episodic_wire_format').val(normalizeEpisodicWireFormat(settings.episodicWireFormat)).on('change', function () {
            const liveSettings = getSettings();
            liveSettings.episodicWireFormat = normalizeEpisodicWireFormat(
                $(this).val(),
                getDefaultSettings().episodicWireFormat,
            );
            $(this).val(liveSettings.episodicWireFormat);
            syncEpisodicTuningBadge(liveSettings);
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_episodic_inspect_btn').on('click', async (ev) => {
            await openVaultManagerModal({
                openEpisodicInspector: true,
                returnFocusTo: ev?.currentTarget || null,
            });
        });

        $('#ravenvault_backfill_btn').on('click', (ev) => {
            void promptEpisodicBackfillFromSurface({
                surface: 'drawer',
                returnFocusTo: ev?.currentTarget || getById('ravenvault_backfill_btn'),
                setStatus: (msg, state) => setDrawerEpisodicStatus(msg, state),
            });
        });

        $('#ravenvault_cancel_backfill_btn').on('click', () => {
            if (cancelActiveEpisodicBackfill()) {
                setDrawerEpisodicStatus('Cancelling episodic backfill...', 'warning');
            }
        });

        $('#ravenvault_cancel_consolidate_btn').on('click', () => {
            if (cancelActiveConsolidation()) {
                setDrawerEpisodicStatus('Cancelling Memory Sleep...', 'warning');
            }
        });

        $('#ravenvault_consolidate_btn').on('click', async () => {
            if (uiState.isConsolidationRunning || uiState.isEpisodicBackfillRunning) return;
            const entryWarn = getMemorySleepPausedWarning(getSettings());
            if (entryWarn) {
                setDrawerEpisodicStatus(entryWarn, 'warning');
                notifyToast('warning', entryWarn);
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
            syncConsolidationBusyUi(true, 'Running Memory Sleep...');
            try {
                const liveSettings = getSettings();
                const data = await runMemorySleepConsolidation({
                    mode: liveSettings.episodicConsolidationMode,
                    dryRun: false,
                    onProgress: (msg) => {
                        if (isStillTargetChat()) syncConsolidationBusyUi(true, msg);
                    },
                    setStatus: (msg, state) => {
                        if (isStillTargetChat()) setDrawerEpisodicStatus(msg, state);
                    },
                    signal,
                });
                if (!data || data.ok === false || data.skipped) {
                    resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    return;
                }
                const updatedFiles = Array.isArray(data?.updatedFiles)
                    ? data.updatedFiles
                    : (Array.isArray(data?.consolidatedPages) ? data.consolidatedPages : []);
                const { message: doneMsg, tone: doneTone } = formatMemorySleepCompletion(data);
                const sameChatNow = isStillTargetChat();
                if (sameChatNow) {
                    setDrawerEpisodicStatus(doneMsg, doneTone);
                    notifyToast(doneTone === 'warning' ? 'warning' : 'success', doneMsg);
                    void refreshEpisodicStatusReadout(getStContext(), {
                        skipPendingBatchRecovery: true,
                        preserveStatusText: doneMsg,
                        preserveStatusState: doneTone,
                    });
                } else {
                    resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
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
            } catch (err) {
                const sameChatNow = isStillTargetChat();
                if (isAbortError(err)) {
                    if (sameChatNow) {
                        uiState.episodicStatusRequestSeq += 1;
                        const cancelMsg = String(err?.message || '').includes('timeline changed')
                            ? 'Memory Sleep cancelled: chat timeline changed.'
                            : 'Memory Sleep cancelled.';
                        setDrawerEpisodicStatus(cancelMsg, 'warning');
                        notifyToast('info', cancelMsg);
                    } else {
                        resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                    }
                } else if (sameChatNow) {
                    uiState.episodicStatusRequestSeq += 1;
                    const failMsg = `Memory Sleep failed: ${err?.message || 'Unknown error'}`;
                    setDrawerEpisodicStatus(failMsg, 'error');
                    notifyToast('error', failMsg);
                } else {
                    resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey);
                }
            } finally {
                clearConsolidateAbortSignal(signal);
                uiState.isConsolidationRunning = false;
                syncConsolidationBusyUi(false);
            }
        });

        $('#ravenvault_world_director').prop('checked', Boolean(settings.enableWorldDirector)).on('change', function () {
            const liveSettings = getSettings();
            liveSettings.enableWorldDirector = Boolean($(this).prop('checked'));
            stBridge.saveSettingsDebounced();
        });

        updateEpisodicDrawerUi(settings.enableEpisodicMemory);

        $('#ravenvault_template').val(settings.promptTemplate).on('input', function () {
            settings.promptTemplate = String($(this).val() ?? '');
            stBridge.saveSettingsDebounced();
        });

        $('#ravenvault_template_grounding_btn').on('click', () => {
            settings.promptTemplate = SCENE_GROUNDING_PROMPT_TEMPLATE;
            $('#ravenvault_template').val(settings.promptTemplate);
            stBridge.saveSettingsDebounced();
            notifyToast('info', 'Applied Scene-Grounding Lore Wrapper preset.');
        });

        $('#ravenvault_template_minimal_btn').on('click', () => {
            settings.promptTemplate = '{{text}}';
            $('#ravenvault_template').val(settings.promptTemplate);
            stBridge.saveSettingsDebounced();
            notifyToast('info', 'Reset Lore Wrapper to minimal {{text}}.');
        });

        const copyDiagBtn = getById('ravenvault_copy_diagnostics_btn');
        const onCopyDiagnosticsClick = async () => {
            const report = buildScrubbedDiagnosticsReport();
            const liveBtn = getById('ravenvault_copy_diagnostics_btn') || copyDiagBtn;
            const copied = await copyTextToClipboard(report, liveBtn);
            if (copied) {
                notifyToast('success', 'Copied scrubbed diagnostics to clipboard.');
            } else {
                notifyToast('warning', 'Could not copy diagnostics automatically. Check browser clipboard permissions.');
            }
        };
        if (typeof copyDiagBtn?.addEventListener === 'function') {
            copyDiagBtn.addEventListener('click', onCopyDiagnosticsClick);
        } else if (typeof $ === 'function') {
            $('#ravenvault_copy_diagnostics_btn').on('click', onCopyDiagnosticsClick);
        }

        const changelogBtn = getById('ravenvault_changelog_btn');
        const onChangelogClick = () => {
            const liveBtn = getById('ravenvault_changelog_btn') || changelogBtn;
            void openChangelogModal({ returnFocusTo: liveBtn });
        };
        if (typeof changelogBtn?.addEventListener === 'function') {
            changelogBtn.addEventListener('click', onChangelogClick);
        } else if (typeof $ === 'function') {
            $('#ravenvault_changelog_btn').on('click', onChangelogClick);
        }
        syncDiagnosticsAboutUi();

        $('#ravenvault_compiler_source').val(settings.compilerSource).on('change', function () {
            const rawSource = String($(this).val() ?? '').trim().toLowerCase();
            settings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawSource)
                ? rawSource
                : getDefaultSettings().compilerSource;
            stBridge.saveSettingsDebounced();
            refreshCompilerUi();
        });

        $('#ravenvault_compiler_api_url').val(settings.compilerApiUrl).on('input', function () {
            uiState.compilerTestedUrl = '';
            uiState.compilerTestedModelCount = null;
            settings.compilerApiUrl = String($(this).val() ?? '').trim();
            stBridge.saveSettingsDebounced();
            refreshCompilerUi();
        });

        $('#ravenvault_test_compiler_btn').on('click', async () => {
            const urlEl = getById('ravenvault_compiler_api_url');
            await testCustomCompilerEndpoint({ urlEl });
        });

        $('#ravenvault_sync_btn').on('click', async () => {
            const syncBtn = getById('ravenvault_sync_btn');
            const syncIcon = syncBtn?.querySelector?.('.fa-arrows-rotate');
            const targetVaultId = getTargetWriteVaultId();
            if (syncBtn && 'disabled' in syncBtn) syncBtn.disabled = true;
            syncBtn?.setAttribute?.('aria-busy', 'true');
            syncIcon?.classList?.add?.('fa-spin');
            setDrawerStatusStrip(`Syncing & indexing '${targetVaultId}'...`, 'accent', { busy: true });
            try {
                const resp = await fetch(`${PLUGIN_BASE}/sync`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: JSON.stringify({ vaultId: targetVaultId, ...getEmbedderPayload(getSettings()) }),
                });
                if (!resp.ok) {
                    const errText = await resp.text().catch(() => '');
                    throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/sync' }));
                }
                const data = await resp.json();
                if (data.ok) {
                    setDrawerStatusStrip(
                        `Synced '${targetVaultId}': ${data.sync.pageCount} pages, ${data.sync.sectionCount} sections, ${data.sync.linkCount} links (${data.sync.syncMs}ms)`,
                        'success',
                    );
                    await refreshVaultDropdown({ preserveStatus: true });
                } else {
                    setDrawerStatusStrip(`Sync failed: ${data.error || 'Unknown error'}`, 'error');
                }
            } catch (err) {
                console.error('[RavenVault] Sync failed:', err);
                setDrawerStatusStrip(`Sync failed: ${err.message}`, 'error');
            } finally {
                if (syncBtn && 'disabled' in syncBtn) syncBtn.disabled = false;
                syncBtn?.setAttribute?.('aria-busy', 'false');
                syncIcon?.classList?.remove?.('fa-spin');
            }
        });

        $('#ravenvault_import_md').on('change', async function (ev) {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportBusy(true, `Reading ${fileCount} ${fileCount === 1 ? 'file' : 'files'}...`);
            try {
                await importMarkdownFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Import failed:', err);
                defaultDrawerSetStatus(`Import failed: ${err.message}`, 'error');
                notifyToast('error', `Import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                setDrawerImportBusy(false);
            }
        });

        $('#ravenvault_import_folder').on('change', async function (ev) {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportBusy(true, `Scanning folder (${fileCount} ${fileCount === 1 ? 'file' : 'files'})...`);
            try {
                await importObsidianFolderFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Folder import failed:', err);
                defaultDrawerSetStatus(`Folder import failed: ${err.message}`, 'error');
                notifyToast('error', `Folder import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                setDrawerImportBusy(false);
            }
        });

        $('#ravenvault_import_lorebook').on('change', async function (ev) {
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportBusy(true, 'Reading lorebook...');
            try {
                await importLorebookFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Lorebook import failed:', err);
                defaultDrawerSetStatus(`Lorebook import failed: ${err.message}`, 'error');
                notifyToast('error', `Lorebook import failed: ${err.message}`);
            } finally {
                ev.target.value = '';
                setDrawerImportBusy(false);
            }
        });

        $('#ravenvault_import_active_wi').on('click', async () => {
            setDrawerImportBusy(true, 'Checking active character World Info...');
            try {
                await importActiveBoundWorldInfo({
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Bound World Info import failed:', err);
                defaultDrawerSetStatus(`Bound WI import failed: ${err.message}`, 'error');
                notifyToast('error', `Bound WI import failed: ${err.message}`);
            } finally {
                setDrawerImportBusy(false);
            }
        });

        const blockDrawerDisabledCompileClick = (ev) => {
            const inputEl = getById('ravenvault_compile_doc');
            if (!evaluateCompilerReadiness().ready || uiState.isCompilerRunning || inputEl?.disabled) {
                ev.preventDefault();
                ev.stopPropagation();
            }
        };

        $('#ravenvault_compile_doc_label').on('click', blockDrawerDisabledCompileClick);
        $('#ravenvault_compile_doc').on('click', blockDrawerDisabledCompileClick);

        $('#ravenvault_cancel_compile_btn').on('click', () => {
            if (cancelActiveCompilation()) {
                defaultDrawerSetStatus('Cancelling compilation...', 'warning');
                setCompilerStatusAll('Cancelling compilation...', 'warning');
            }
        });

        $('#ravenvault_compile_doc').on('change', async function (ev) {
            if (!evaluateCompilerReadiness().ready || uiState.isCompilerRunning) {
                ev.target.value = '';
                return;
            }
            const fileCount = ev?.target?.files?.length ?? 0;
            if (!fileCount) return;
            setDrawerImportActivity(`Preparing ${fileCount} ${fileCount === 1 ? 'document' : 'documents'} for AI compilation...`);
            try {
                await compileDocumentFiles(ev.target.files, {
                    onProgress: (msg) => setDrawerImportActivity(msg),
                });
            } catch (err) {
                console.error('[RavenVault] Compile failed:', err);
                const failMsg = `Compile failed: ${err.message}`;
                defaultDrawerSetStatus(failMsg, 'error');
                setCompilerStatusAll(failMsg, 'error');
                notifyToast('error', failMsg);
            } finally {
                ev.target.value = '';
                setDrawerImportActivity('');
                refreshCompilerUi({ preserveStatus: true });
            }
        });

        const scheduleDeferredEpisodicExtraction = ({
            targetMesId = null,
            gen,
            scheduledChatKey = '',
        }) => {
            const capturedGen = gen;
            clearDeferredExtractTimersForGen(capturedGen);
            const normalizedTargetMesId = (
                targetMesId !== null
                && targetMesId !== undefined
                && targetMesId !== ''
                && typeof targetMesId !== 'boolean'
                && Number.isFinite(Number(targetMesId))
            ) ? Math.floor(Number(targetMesId)) : null;
            const entry = {
                timerId: null,
                gen: capturedGen,
                chatKey: String(scheduledChatKey ?? '').trim(),
                mesId: normalizedTargetMesId,
                promise: null,
                cancelled: false,
            };
            entry.timerId = setTimeout(() => {
                entry.promise = (async () => {
                    try {
                        if (uiState.extensionDisabled || entry.cancelled) return;
                        if (!capturedGen || capturedGen.stopped || capturedGen.dryRun || capturedGen.suppressed) return;
                        if (capturedGen.type === 'quiet' || capturedGen.type === 'impersonate') return;
                        const liveSettings = getSettings();
                        const liveCtx = getStContext();
                        if (!isRavenVaultActiveForContext(liveCtx, liveSettings) || !liveSettings.enableEpisodicMemory) return;
                        const liveChatKey = getChatLineageKey(extractChatLineageAndPresence(liveCtx));
                        if (scheduledChatKey && liveChatKey !== scheduledChatKey) return;
                        const rawChat = Array.isArray(liveCtx?.chat) ? liveCtx.chat : [];
                        if (rawChat.length === 0) return;
                        const resolvedMesId = targetMesId !== null ? targetMesId : (rawChat.length - 1);
                        if (resolvedMesId < 0 || resolvedMesId >= rawChat.length) return;
                        const targetMsg = rawChat[resolvedMesId];
                        if (!targetMsg || targetMsg.is_user || targetMsg.is_system || targetMsg.extra?.is_quiet) return;

                        const rawInterval = clampInt(liveSettings.episodicExtractInterval, 1, 8, 1);
                        const autoSleepTurns = clampInt(liveSettings.episodicAutoConsolidateTurns, 0, 200, 0);
                        const effectiveInterval = (autoSleepTurns > 0 && autoSleepTurns < rawInterval)
                            ? autoSleepTurns
                            : rawInterval;
                        const isSingleTurnForced = effectiveInterval <= 1
                            || capturedGen.type === 'swipe'
                            || capturedGen.type === 'regenerate';

                        // Count generated assistant replies up to `resolvedMesId` (excluding index 0 `first_mes`).
                        let assistantCountUpToTarget = 0;
                        for (let idx = 1; idx <= resolvedMesId; idx += 1) {
                            const m = rawChat[idx];
                            if (m && !m.is_user && !m.is_system && !m.extra?.is_quiet && !hasMessageErrorFlag(m)) {
                                assistantCountUpToTarget += 1;
                            }
                        }

                        const needsPostDeleteRecovery = Boolean(liveChatKey && uiState.pendingPostDeleteBatchChats.has(liveChatKey));
                        if (needsPostDeleteRecovery) {
                            await uiState.episodicSyncQueue.catch(() => null);
                            if (entry.cancelled || uiState.extensionDisabled || (scheduledChatKey && getCurrentEpisodicChatKey() !== scheduledChatKey)) {
                                return;
                            }
                        }

                        // After a page reload or mid-chat delete before `/episodic/inspect` completes,
                        // recover `lastExtractedMesId` from SQLite so previously unextracted tail turns are never skipped!
                        if (
                            liveChatKey
                            && !uiState.episodicPendingBatchByChat.has(liveChatKey)
                            && ((effectiveInterval > 1 && assistantCountUpToTarget >= 2) || needsPostDeleteRecovery)
                        ) {
                            await refreshEpisodicStatusReadout(liveCtx);
                            if (entry.cancelled || uiState.extensionDisabled || (scheduledChatKey && getCurrentEpisodicChatKey() !== scheduledChatKey)) {
                                return;
                            }
                        }

                        const currentCtx = getStContext() || liveCtx;
                        const currentChat = Array.isArray(currentCtx?.chat) ? currentCtx.chat : rawChat;
                        if (resolvedMesId >= currentChat.length) return;
                        const batchState = liveChatKey
                            ? reconcilePendingBatchWithChat(
                                liveChatKey,
                                currentChat.slice(0, resolvedMesId + 1),
                                undefined,
                                { allowRecoveryFromLastExtracted: effectiveInterval > 1 },
                            )
                            : null;

                        let batchStartMesId = null;
                        let batchTurnCount = 1;
                        if (isSingleTurnForced) {
                            // Never strand earlier batcher-queued pending turns when a swipe, regenerate, or interval=1 change forces immediate extraction!
                            if (
                                batchState
                                && (batchState.queuedByBatcher || effectiveInterval > 1)
                                && batchState.firstPendingMesId !== null
                                && batchState.firstPendingMesId < resolvedMesId
                            ) {
                                batchStartMesId = batchState.firstPendingMesId;
                                batchTurnCount = Math.max(1, batchState.count || 1);
                            }
                        } else if (liveChatKey) {
                            if (assistantCountUpToTarget <= 1 && (!batchState || batchState.lastExtractedMesId === null)) {
                                const turn1Start = (
                                    resolvedMesId >= 2
                                    && currentChat[resolvedMesId - 1]
                                    && Boolean(currentChat[resolvedMesId - 1].is_user)
                                )
                                    ? resolvedMesId - 1
                                    : resolvedMesId;
                                uiState.episodicPendingBatchByChat.set(liveChatKey, {
                                    firstPendingMesId: turn1Start,
                                    count: 1,
                                    lastExtractedMesId: null,
                                    queuedByBatcher: true,
                                });
                                batchStartMesId = null;
                                batchTurnCount = 1;
                            } else {
                                const firstPending = batchState?.firstPendingMesId !== null && batchState?.firstPendingMesId !== undefined
                                    ? Math.min(batchState.firstPendingMesId, resolvedMesId)
                                    : Math.max(1, resolvedMesId - 1);
                                const pendingTurnCount = Math.max(1, batchState?.count || 1);
                                const turnsTowardSleep = (uiState.episodicTurnCountsByChat.get(liveChatKey) || 0) + pendingTurnCount;
                                const dueForAutoSleep = autoSleepTurns > 0 && turnsTowardSleep >= autoSleepTurns;
                                if (pendingTurnCount < effectiveInterval && !dueForAutoSleep) {
                                    uiState.episodicPendingBatchByChat.set(liveChatKey, {
                                        firstPendingMesId: firstPending,
                                        count: pendingTurnCount,
                                        lastExtractedMesId: batchState?.lastExtractedMesId ?? null,
                                        queuedByBatcher: true,
                                    });
                                    return;
                                }
                                uiState.episodicPendingBatchByChat.set(liveChatKey, {
                                    firstPendingMesId: firstPending,
                                    count: pendingTurnCount,
                                    lastExtractedMesId: batchState?.lastExtractedMesId ?? null,
                                    queuedByBatcher: true,
                                });
                                batchStartMesId = firstPending < resolvedMesId ? firstPending : null;
                                batchTurnCount = pendingTurnCount;
                            }
                        }

                        // Invoke synchronously before `finally` deletes `entry` from `pendingDeferredExtractTimers`
                        // so `episodicExtractControllers` is registered with zero observability gap!
                        void enqueuePostTurnEpisodicExtraction(currentCtx, {
                            targetMesId: resolvedMesId,
                            batchStartMesId,
                            batchTurnCount,
                            allowUserMessage: false,
                        });
                    } finally {
                        uiState.pendingDeferredExtractTimers.delete(entry);
                    }
                })();
            }, 0);
            uiState.pendingDeferredExtractTimers.add(entry);
        };

        bindEventListener(stBridge.event_types?.CHAT_CHANGED, () => {
            resetActiveGenerationMeta();
            abortAllEpisodicWork();
            uiState.cachedEpisodicInspectStats = null;
            uiState.cachedEpisodicBackfillPlan = null;
            syncDrawerEpisodicPreflightUi(null);
            uiState.episodicTurnCountsByChat.clear();
            clearPromptAndUi({ clearUi: true });
            const ctx = stBridge.getContext();
            refreshScopeControls(ctx, { forceSyncOverridesOpen: true });
            const liveSettings = getSettings();
            uiState.lastGroupToggleSig = computeGroupToggleSig(ctx, liveSettings);
            if (!uiState.extensionDisabled && isRavenVaultActiveForContext(ctx, liveSettings) && liveSettings.enableEpisodicMemory) {
                void refreshEpisodicStatusReadout(ctx);
            } else {
                setDrawerEpisodicStatus(
                    !liveSettings.enabled
                        ? 'Episodic memory paused.'
                        : (!liveSettings.enableEpisodicMemory
                            ? 'Off by default \u00B7 Tracks scene facts and plot threads per chat.'
                            : (isRavenVaultDisabledForContext(ctx, liveSettings)
                                ? 'RavenVault is turned off for this character.'
                                : 'Episodic chat memory is disabled.')),
                    'neutral',
                );
            }
            syncAgentFunctionTools();
            syncCharToggleButton();
            if (typeof uiState.activeModalRefreshBanner === 'function') {
                uiState.activeModalRefreshBanner(ctx);
            }
            if (typeof uiState.activeModalEpisodicRefresh === 'function') {
                void uiState.activeModalEpisodicRefresh({ chatChanged: true });
            }
        });

        bindEventListener(stBridge.event_types?.CHARACTER_EDITOR_OPENED, (chid) => {
            const ctx = getStContext();
            const charObj = ctx?.characters?.[chid];
            uiState.lastEditorCharacterAvatar = charObj?.avatar ? String(charObj.avatar).trim() : '';
            syncCharToggleButton();
        });

        bindEventListener(stBridge.event_types?.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
            const oldKey = String(oldAvatar ?? '').trim();
            const newKey = String(newAvatar ?? '').trim();
            if (!oldKey || !newKey || oldKey === newKey) return;
            const live = getSettings();
            if (isCharacterDisabledInSettings(live, oldKey)) {
                setCharacterDisabledInSettings(live, oldKey, false);
                setCharacterDisabledInSettings(live, newKey, true);
                stBridge.saveSettingsDebounced();
            }
            if (uiState.lastEditorCharacterAvatar === oldKey) {
                uiState.lastEditorCharacterAvatar = newKey;
            }
            syncCharToggleButton();
            const ctx = getStContext();
            refreshTargetIndicators(ctx);
            syncAgentFunctionTools();
        });

        bindEventListener(stBridge.event_types?.CHARACTER_DELETED, (payload) => {
            const deletedAvatar = String(payload?.character?.avatar ?? '').trim();
            if (!deletedAvatar) return;
            const live = getSettings();
            if (isCharacterDisabledInSettings(live, deletedAvatar)) {
                setCharacterDisabledInSettings(live, deletedAvatar, false);
                stBridge.saveSettingsDebounced();
            }
            if (uiState.lastEditorCharacterAvatar === deletedAvatar) {
                uiState.lastEditorCharacterAvatar = '';
            }
            syncCharToggleButton();
            const ctx = getStContext();
            refreshTargetIndicators(ctx);
            syncAgentFunctionTools();
        });

        bindEventListener(stBridge.event_types?.CHARACTER_DUPLICATED, (payload) => {
            const oldKey = String(payload?.oldAvatar ?? '').trim();
            const newKey = String(payload?.newAvatar ?? '').trim();
            if (!oldKey || !newKey || oldKey === newKey) return;
            const live = getSettings();
            if (isCharacterDisabledInSettings(live, oldKey)) {
                setCharacterDisabledInSettings(live, newKey, true);
                stBridge.saveSettingsDebounced();
            }
        });

        bindEventListener(stBridge.event_types?.GROUP_UPDATED, () => {
            const ctx = getStContext();
            const live = getSettings();
            if (!ctx?.groupId) return;
            const nextSig = computeGroupToggleSig(ctx, live);
            if (nextSig === uiState.lastGroupToggleSig) return;
            const prevActive = uiState.lastGroupToggleSig ? uiState.lastGroupToggleSig.split('|')[1] === '1' : null;
            const nowActive = isRavenVaultActiveForContext(ctx, live);
            uiState.lastGroupToggleSig = nextSig;
            syncAgentFunctionTools();
            refreshTargetIndicators(ctx);
            updateEpisodicDrawerUi(live.enableEpisodicMemory);
            if (!nowActive && prevActive !== false) {
                abortAllEpisodicWork();
                uiState.cachedEpisodicInspectStats = null;
                uiState.cachedEpisodicBackfillPlan = null;
                syncDrawerEpisodicPreflightUi(null);
                clearPromptAndUi({ clearUi: false });
                clearPreviewWithoutClobberingStatus();
            } else if (nowActive && prevActive === false && !uiState.extensionDisabled && live.enableEpisodicMemory) {
                void refreshEpisodicStatusReadout(ctx);
            }
            if (typeof uiState.activeModalRefreshBanner === 'function') {
                uiState.activeModalRefreshBanner(ctx);
            }
            if (prevActive !== nowActive && typeof uiState.activeModalEpisodicRefresh === 'function') {
                void uiState.activeModalEpisodicRefresh();
            }
        });

        bindEventListener(stBridge.event_types?.GENERATION_STARTED, (type, _opts, dryRun) => {
            const normalizedType = String(type ?? '').trim().toLowerCase();
            const isDryRun = Boolean(dryRun);
            const isBackgroundType = normalizedType === 'quiet' || normalizedType === 'impersonate';
            // M5: Never overwrite or clobber an active foreground generation on concurrent dryRun / quiet / impersonate.
            if (isDryRun || isBackgroundType) {
                if (uiState.activeGenerationMeta.inFlight && !uiState.activeGenerationMeta.ended) {
                    if (!isDryRun && isBackgroundType) {
                        uiState.activeGenerationMeta.ignoredQuietDepth += 1;
                    }
                }
                return;
            }
            if (uiState.isEpisodicBackfillRunning) {
                abortActiveBackfillForDrift('Backfill stopped because a new reply started.');
            }
            clearAllGenerationEndExpiryTimers();
            const ctx = getStContext();
            const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const lastIdxAtStart = rawChat.length - 1;
            const tailAtStart = lastIdxAtStart >= 0 ? rawChat[lastIdxAtStart] : null;
            const startTailMes = typeof tailAtStart?.mes === 'string' ? tailAtStart.mes : '';
            uiState.activeGenerationSeq += 1;
            uiState.activeGenerationMeta = {
                inFlight: true,
                ended: false,
                ignoredQuietDepth: 0,
                prevStreamProc: stBridge.stScriptNamespace?.streamingProcessor ?? null,
                type: normalizedType,
                dryRun: false,
                stopped: false,
                suppressed: false,
                receivedMesId: null,
                startChatLen: rawChat.length,
                lastIdxAtStart,
                startTailMes,
                startTailCleaned: cleanMessageForQuery(startTailMes),
                seq: uiState.activeGenerationSeq,
            };
        });

        bindEventListener(stBridge.event_types?.GENERATION_STOPPED, () => {
            const stoppedGen = uiState.activeGenerationMeta;
            stoppedGen.stopped = true;
            stoppedGen.inFlight = false;
            clearDeferredExtractTimersForGen(stoppedGen);
            clearGenerationEndExpiryTimersForGen(stoppedGen);
        });

        bindEventListener(stBridge.event_types?.MESSAGE_RECEIVED, (mesId, msgType) => {
            if (uiState.extensionDisabled) return;
            const gen = uiState.activeGenerationMeta;
            const normalizedMsgType = String(msgType ?? '').trim().toLowerCase();
            // M5: Ignore background / greeting message events without poisoning an in-flight foreground generation.
            if (
                normalizedMsgType === 'first_message'
                || normalizedMsgType === 'quiet'
                || normalizedMsgType === 'impersonate'
            ) {
                return;
            }
            if (
                !gen.inFlight
                || gen.dryRun
                || gen.stopped
                || gen.suppressed
                || gen.type === 'quiet'
                || gen.type === 'impersonate'
            ) {
                return;
            }
            // M4: Reject partial streaming errors (StreamingProcessor.onErrorStreaming sets isStopped = true, isFinished = false).
            if (hasActiveStreamingErrorOrAbort(gen)) {
                gen.stopped = true;
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            const liveSettings = getSettings();
            const ctx = getStContext();
            if (!isRavenVaultActiveForContext(ctx, liveSettings) || !liveSettings.enableEpisodicMemory) {
                if (gen.ended) {
                    gen.inFlight = false;
                }
                return;
            }
            const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const parsedMesId = (
                mesId !== null
                && mesId !== undefined
                && mesId !== ''
                && typeof mesId !== 'boolean'
                && Number.isFinite(Number(mesId))
            ) ? Math.floor(Number(mesId)) : (rawChat.length - 1);
            if (parsedMesId < 0 || parsedMesId >= rawChat.length) return;
            const targetMsg = rawChat[parsedMesId];
            if (
                !targetMsg
                || targetMsg.is_user
                || targetMsg.is_system
                || targetMsg.extra?.is_quiet
                || hasMessageErrorFlag(targetMsg)
            ) {
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            const isContinueTurn = (
                gen.type === 'continue'
                || normalizedMsgType === 'continue'
                || normalizedMsgType === 'appendfinal'
            );
            if (
                gen.ended
                && !isContinueTurn
                && (gen.type === 'normal' || gen.type === '')
                && !isActiveStreamFinalizing(gen)
                && parsedMesId < gen.startChatLen
            ) {
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            if (isContinueTurn && parsedMesId === gen.lastIdxAtStart) {
                const currentMes = typeof targetMsg.mes === 'string' ? targetMsg.mes : '';
                if (currentMes === gen.startTailMes || cleanMessageForQuery(currentMes) === gen.startTailCleaned) {
                    gen.suppressed = true;
                    gen.inFlight = false;
                    clearDeferredExtractTimersForGen(gen);
                    clearGenerationEndExpiryTimersForGen(gen);
                    return;
                }
            }

            clearGenerationEndExpiryTimersForGen(gen);
            gen.suppressed = false;
            gen.receivedMesId = parsedMesId;
            if (gen.ended) {
                gen.inFlight = false;
            }
            const scheduledChatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            scheduleDeferredEpisodicExtraction({
                targetMesId: parsedMesId,
                gen,
                scheduledChatKey,
            });
        });

        bindEventListener(stBridge.event_types?.GENERATION_ENDED, () => {
            const gen = uiState.activeGenerationMeta;
            if (!gen.inFlight) {
                return;
            }
            // M4: StreamingProcessor.onErrorStreaming emits GENERATION_ENDED before MESSAGE_RECEIVED while isStopped = true.
            if (hasActiveStreamingErrorOrAbort(gen)) {
                gen.stopped = true;
                gen.suppressed = true;
                gen.inFlight = false;
                clearDeferredExtractTimersForGen(gen);
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            // M5: Absorb synthetic GENERATION_ENDED from a concurrent background quiet generation if foreground hasn't finished.
            if (gen.ignoredQuietDepth > 0 && gen.receivedMesId === null && !isActiveStreamStillRunning(gen)) {
                if (!isActiveStreamFinalizing(gen)) {
                    gen.ignoredQuietDepth -= 1;
                    return;
                }
            }
            gen.ended = true;
            if (gen.receivedMesId !== null || gen.suppressed) {
                gen.inFlight = false;
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            if (
                uiState.extensionDisabled
                || gen.stopped
                || gen.dryRun
                || gen.type === 'quiet'
                || gen.type === 'impersonate'
            ) {
                gen.inFlight = false;
                clearGenerationEndExpiryTimersForGen(gen);
                return;
            }
            // M4: Only schedule a GENERATION_ENDED fallback for a valid completed `continue` whose target
            // assistant message genuinely grew without error. Never extract stale tail turns on failed sends,
            // failed swipes, or failed continues; normal streaming emits MESSAGE_RECEIVED immediately after GENERATION_ENDED.
            if (gen.type === 'continue') {
                const liveSettings = getSettings();
                const ctx = getStContext();
                const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
                const targetIdx = rawChat.length - 1;
                const targetMsg = targetIdx >= 0 ? rawChat[targetIdx] : null;
                const currentMes = typeof targetMsg?.mes === 'string' ? targetMsg.mes : '';
                const grewCleanly = Boolean(
                    isRavenVaultActiveForContext(ctx, liveSettings)
                    && liveSettings.enableEpisodicMemory
                    && targetMsg
                    && !targetMsg.is_user
                    && !targetMsg.is_system
                    && !targetMsg.extra?.is_quiet
                    && !hasMessageErrorFlag(targetMsg)
                    && rawChat.length === gen.startChatLen
                    && targetIdx === gen.lastIdxAtStart
                    && currentMes !== gen.startTailMes
                    && currentMes.length > gen.startTailMes.length
                    && cleanMessageForQuery(currentMes) !== gen.startTailCleaned,
                );
                if (grewCleanly) {
                    const scheduledChatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
                    scheduleDeferredEpisodicExtraction({
                        targetMesId: targetIdx,
                        gen,
                        scheduledChatKey,
                    });
                }
            }
            clearGenerationEndExpiryTimersForGen(gen);
            const armGenerationEndExpiry = () => {
                const expiryEntry = { timerId: null, gen };
                expiryEntry.timerId = setTimeout(() => {
                    uiState.pendingGenerationEndExpiryTimers.delete(expiryEntry);
                    if (uiState.activeGenerationMeta !== gen || !gen.inFlight) {
                        return;
                    }
                    if (isActiveStreamStillRunning(gen) || isActiveStreamFinalizing(gen)) {
                        armGenerationEndExpiry();
                        return;
                    }
                    gen.inFlight = false;
                }, 2500);
                uiState.pendingGenerationEndExpiryTimers.add(expiryEntry);
            };
            armGenerationEndExpiry();
        });

        bindEventListener(stBridge.event_types?.MESSAGE_SWIPED, (mesId) => {
            if (uiState.extensionDisabled) return;
            const liveSettings = getSettings();
            const ctx = getStContext();
            if (!isRavenVaultActiveForContext(ctx, liveSettings) || !liveSettings.enableEpisodicMemory) return;
            const lineage = extractChatLineageAndPresence(ctx);
            const chatKey = getChatLineageKey(lineage);
            if (uiState.isEpisodicBackfillRunning && (!uiState.activeBackfillChatKey || uiState.activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: message swipe changed while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey, fromMesId: mesId });
            const parsedMesId = (
                mesId !== null
                && mesId !== undefined
                && mesId !== ''
                && typeof mesId !== 'boolean'
                && Number.isFinite(Number(mesId))
                && Number(mesId) >= 0
            ) ? Math.floor(Number(mesId)) : null;
            if (parsedMesId !== null) {
                const resolvedSwipeId = lineage.activeSwipes[parsedMesId] ?? 0;
                void syncEpisodicBranchState(ctx, {
                    swipeOnly: true,
                    mesId: parsedMesId,
                    swipeId: resolvedSwipeId,
                });
            } else {
                void syncEpisodicBranchState(ctx);
            }
        });

        bindEventListener(stBridge.event_types?.MESSAGE_DELETED, () => {
            if (uiState.extensionDisabled) return;
            const liveSettings = getSettings();
            const ctx = getStContext();
            if (!isRavenVaultActiveForContext(ctx, liveSettings) || !liveSettings.enableEpisodicMemory) return;
            const chatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            if (uiState.isEpisodicBackfillRunning && (!uiState.activeBackfillChatKey || uiState.activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: chat message was deleted while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey });
            if (chatKey) {
                const intervalNow = clampInt(liveSettings.episodicExtractInterval, 1, 8, 1);
                const hadQueued = Boolean(uiState.episodicPendingBatchByChat.get(chatKey)?.queuedByBatcher) || intervalNow > 1;
                uiState.episodicPendingBatchByChat.delete(chatKey);
                if (hadQueued) {
                    uiState.pendingPostDeleteBatchChats.add(chatKey);
                }
            }
            void syncEpisodicBranchState(ctx, { pruneBeyondHead: true });
        });

        bindEventListener(stBridge.event_types?.MESSAGE_EDITED, (mesId) => {
            if (uiState.extensionDisabled) return;
            const liveSettings = getSettings();
            const ctx = getStContext();
            if (!isRavenVaultActiveForContext(ctx, liveSettings) || !liveSettings.enableEpisodicMemory) return;
            const rawChat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const parsedMesId = (
                mesId !== null
                && mesId !== undefined
                && mesId !== ''
                && typeof mesId !== 'boolean'
                && Number.isFinite(Number(mesId))
            ) ? Math.floor(Number(mesId)) : -1;
            if (parsedMesId < 0 || parsedMesId >= rawChat.length) return;
            const targetMsg = rawChat[parsedMesId];
            if (!targetMsg || targetMsg.is_system || targetMsg.extra?.is_quiet) return;
            const chatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            if (uiState.isEpisodicBackfillRunning && (!uiState.activeBackfillChatKey || uiState.activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: chat message was edited while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey, mesId: parsedMesId });
            void enqueuePostTurnEpisodicExtraction(ctx, {
                targetMesId: parsedMesId,
                allowUserMessage: true,
                isEdit: true,
            });
        });

        bindEventListener(stBridge.event_types?.MESSAGE_SWIPE_DELETED, (payload) => {
            if (uiState.extensionDisabled) return;
            const liveSettings = getSettings();
            if (!isRavenVaultActiveForContext(getStContext(), liveSettings) || !liveSettings.enableEpisodicMemory) return;
            if (!payload || typeof payload !== 'object') return;
            const rawMesId = payload.messageId ?? payload.mesId;
            const rawSwipeId = payload.swipeId ?? payload.deletedSwipeId;
            const rawNewSwipeId = payload.newSwipeId ?? payload.newActiveSwipeId;
            const mesId = (
                rawMesId !== null
                && rawMesId !== undefined
                && rawMesId !== ''
                && typeof rawMesId !== 'boolean'
                && Number.isFinite(Number(rawMesId))
            ) ? Math.floor(Number(rawMesId)) : -1;
            const deletedSwipeId = (
                rawSwipeId !== null
                && rawSwipeId !== undefined
                && rawSwipeId !== ''
                && typeof rawSwipeId !== 'boolean'
                && Number.isFinite(Number(rawSwipeId))
            ) ? Math.floor(Number(rawSwipeId)) : -1;
            if (mesId < 0 || deletedSwipeId < 0) return;
            const newActiveSwipeId = (
                rawNewSwipeId !== null
                && rawNewSwipeId !== undefined
                && rawNewSwipeId !== ''
                && typeof rawNewSwipeId !== 'boolean'
                && Number.isFinite(Number(rawNewSwipeId))
                && Number(rawNewSwipeId) >= 0
            ) ? Math.floor(Number(rawNewSwipeId)) : null;
            const ctx = getStContext();
            const chatKey = getChatLineageKey(extractChatLineageAndPresence(ctx));
            if (uiState.isEpisodicBackfillRunning && (!uiState.activeBackfillChatKey || uiState.activeBackfillChatKey === chatKey)) {
                abortActiveBackfillForDrift('Backfill stopped: message swipe was deleted while scanning.');
            }
            abortEpisodicExtractionsFor({ chatKey, fromMesId: mesId });
            void deleteEpisodicSwipe(ctx, { mesId, deletedSwipeId, newActiveSwipeId });
        });

        bindEventListener(stBridge.event_types?.SETTINGS_UPDATED, () => {
            const ctx = getStContext();
            syncPinnedContextNoticeEl(
                getById('ravenvault_pinned_context_notice'),
                uiState.cachedDrawerPinnedSummary,
                ctx,
            );
            if (typeof uiState.activeModalRefreshBanner === 'function') {
                uiState.activeModalRefreshBanner(ctx);
            }
        });

        bindEventListener(stBridge.event_types?.ONLINE_STATUS_CHANGED, status => {
            uiState.lastSeenCtxOnlineStatus = getStContext()?.onlineStatus;
            uiState.observedOnlineStatus = typeof status === 'string' ? status : '';
            refreshCompilerUi();
        });

        if (typeof document !== 'undefined') {
            document.querySelector?.('.ravenvault-settings .inline-drawer-toggle')?.addEventListener?.('click', () => {
                refreshCompilerUi();
            });
        }

        refreshCompilerUi();
        syncDrawerPreviewSummary();

        if (!walkthroughHydrated) {
            const walkthroughRoot = getById('ravenvault_setup_walkthrough');
            bindWalkthroughCopyButtons(walkthroughRoot);
        }

        bindDrawerRecheckButton();

        await refreshVaultDropdown();
        refreshCompilerUi();
        syncAgentFunctionTools();
        if (!uiState.extensionDisabled && isRavenVaultActiveForContext(getStContext(), settings) && settings.enableEpisodicMemory) {
            void refreshEpisodicStatusReadout(getStContext());
        }
    } catch (err) {
        console.error('[RavenVault] UI init failed:', err);
    }

    if (!uiState.slashCommandsRegistered) {
        registerCommandsFn?.();
        uiState.slashCommandsRegistered = true;
    }
}

uiHooks.setMasterEnabled = setMasterEnabled;

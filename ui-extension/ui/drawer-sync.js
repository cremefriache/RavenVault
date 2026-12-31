/**
 * RavenVault UI: DOM-only drawer/status/preview/dropdown/preflight UI projections (Layer 3).
 *
 * Strictly below Layers 4-6; triggers Layer 4+ side effects only via `uiHooks`.
 */
import { getDefaultSettings, getPromptPositions, getStContext, stBridge } from './st-bridge.js';
import {
    assessPluginCompatibility,
    buildPreflightViewModel,
    classifyPluginDisconnect,
    EXTENSION_NAME,
    formatDrawerPreviewSummary,
    formatGatedPreviewValue,
    formatModelStatusMessage,
    formatRetrievalSummary,
    LEGACY_PLUGIN_STATUS_URL,
    LEGACY_PLUGIN_UPGRADE_NOTICE,
    normalizeEpisodicWireFormat,
    PLUGIN_BASE,
} from './text-utils.js';
import {
    clearElementChildren,
    copyTextToClipboard,
    getById,
    hasFullDom,
    notifyToast,
    setElementHidden,
    uiHooks,
    uiState,
} from './state.js';
import { setStatusLineState } from './atoms.js';
import { createWalkthroughView, formatGuidedInstallStatusText } from './drawer-molecules.js';
import { bindWalkthroughGuidedInstaller, isGuidedPluginInstallSupported } from './plugin-installer.js';
import {
    canUseEpisodicMemory,
    canUseLocalTransformers,
    clearExtensionPrompts,
    computeIsNullLibrary,
    evaluatePinnedContextNotice,
    formatPluginHttpError,
    formatTargetIndicatorText,
    getActiveCharacterAvatar,
    getApplicableOnboardingSteps,
    getChatVaultOverride,
    getCurrentEpisodicChatKey,
    getEffectiveEmbedderMode,
    getEffectiveExternalPath,
    resolveActiveOnboardingStep,
    getEmbedderPayload,
    getLiveMaxContext,
    getSettings,
    getTargetWriteVaultId,
    getWalkthroughOfflineStatus,
    isEpisodicActiveInUi,
    isRavenVaultActiveForContext,
    isRavenVaultDisabledForContext,
    resolveActiveTiers,
} from './settings-tiers.js';

export function setStatusElementState(el, message, state = 'neutral') {
    if (!el) return;
    setStatusLineState(el, message, { state });
}

export function setDrawerStatusStrip(message = '', state = 'neutral', { busy = false, fromModelStatus = false } = {}) {
    const statusEl = getById('ravenvault_status_line');
    if (!statusEl) return;
    const msg = String(message ?? '').trim();
    uiState.modelStatusOwnsDrawerStrip = Boolean(fromModelStatus && msg);
    setStatusLineState(statusEl, message, {
        state,
        busy,
        hideWhenEmpty: true,
    });
}

const MAX_MODEL_POLL_FAILURES = 3;
const MODEL_STATUS_POLL_MS = 1000;

export function stopModelStatusPoll({ clearStrip = false } = {}) {
    uiState.modelStatusPollSeq += 1;
    if (uiState.modelStatusPollTimer) {
        clearTimeout(uiState.modelStatusPollTimer);
        uiState.modelStatusPollTimer = null;
    }
    uiState.modelStatusPollFailures = 0;
    if (clearStrip && uiState.modelStatusOwnsDrawerStrip) {
        setDrawerStatusStrip('', 'neutral');
    }
}

export function cancelOnboardingModelSetup({
    clearError = true,
    clearStrip = false,
    clearSkipped = false,
} = {}) {
    uiState.onboardingModelSetupSeq += 1;
    try {
        uiState.activeOnboardingModelWatcher?.cancel?.();
    } catch {
        // Ignore cancel errors during teardown.
    }
    uiState.activeOnboardingModelWatcher = null;
    try {
        uiState.activeOnboardingModelAbortController?.abort?.();
    } catch {
        // Ignore abort errors during teardown.
    }
    uiState.activeOnboardingModelAbortController = null;
    uiState.isOnboardingModelSetupRunning = false;
    if (clearError) {
        uiState.onboardingModelSetupError = '';
    }
    if (clearSkipped) {
        uiState.onboardingModelSkippedWhileDownloading = false;
    }
    if (clearStrip) {
        const obActivity = getById('ravenvault_onboarding_activity');
        if (obActivity) {
            setStatusLineState(obActivity, '', { hideWhenEmpty: true });
        }
    }
}

export function shouldShowGuidedOnboardingWithMemory(settings = getSettings()) {
    return Boolean(
        computeIsNullLibrary(uiState.cachedVaultList, uiState.cachedTotalNotes, settings)
        && isEpisodicActiveInUi(settings)
        && !settings?.onboardingCompleted
        && settings?.onboardingMemoryChoice === 'on',
    );
}

function shouldHideEpisodicCardForGuidedOnboarding(settings = getSettings()) {
    if (settings?.onboardingCompleted) return false;
    const isNull = computeIsNullLibrary(uiState.cachedVaultList, uiState.cachedTotalNotes, settings);
    const episodicOn = isEpisodicActiveInUi(settings);
    return (isNull && !episodicOn) || shouldShowGuidedOnboardingWithMemory(settings);
}

export function applyModelStatusToDrawer(modelStatus, { allowToast = true } = {}) {
    const msg = formatModelStatusMessage(modelStatus);
    if (modelStatus?.active === true && msg) {
        uiState.activeModelStatus = modelStatus;
        if (uiState.isOnboardingModelSetupRunning) {
            const heroEl = getById('ravenvault_empty_onboarding');
            const obActivity = getById('ravenvault_onboarding_activity');
            if (obActivity && !heroEl?.hidden) {
                setStatusLineState(obActivity, msg, { busy: true, tone: 'accent', hideWhenEmpty: true });
                return true;
            }
        }
        if (uiState.onboardingModelSkippedWhileDownloading) {
            return true;
        }
        setDrawerStatusStrip(msg, 'accent', { busy: true, fromModelStatus: true });
        if (allowToast && modelStatus.phase === 'downloading') {
            const toastKey = String(modelStatus.filename || '__kestrel_download__');
            if (uiState.modelDownloadToastShownFor !== toastKey) {
                uiState.modelDownloadToastShownFor = toastKey;
                notifyToast(
                    'info',
                    'First-time setup: downloading the local search model. You can keep browsing while it finishes.',
                );
            }
        }
        return true;
    }
    uiState.onboardingModelSkippedWhileDownloading = false;
    const wasActive = Boolean(uiState.activeModelStatus?.active);
    uiState.activeModelStatus = null;
    if (wasActive && uiState.modelStatusOwnsDrawerStrip) {
        setDrawerStatusStrip('', 'neutral');
    }
    return false;
}

export function scheduleModelStatusPoll({ delayMs = MODEL_STATUS_POLL_MS, allowToast = true, idleRetriesLeft = 0 } = {}) {
    if (uiState.extensionDisabled) return;
    if (uiState.modelStatusPollTimer) {
        clearTimeout(uiState.modelStatusPollTimer);
        uiState.modelStatusPollTimer = null;
    }
    const pollSeq = ++uiState.modelStatusPollSeq;
    const waitMs = Math.max(0, Math.floor(Number(delayMs) || 0));
    uiState.modelStatusPollTimer = setTimeout(async () => {
        uiState.modelStatusPollTimer = null;
        if (uiState.extensionDisabled || pollSeq !== uiState.modelStatusPollSeq) return;
        if (uiState.isModalIndexingPolling) return;
        if (uiState.modelStatusPollInFlightToken !== null) {
            scheduleModelStatusPoll({ delayMs: MODEL_STATUS_POLL_MS, allowToast, idleRetriesLeft });
            return;
        }
        const fetchToken = Symbol('modelStatusPoll');
        uiState.modelStatusPollInFlightToken = fetchToken;
        try {
            const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: stBridge.getRequestHeaders() });
            if (uiState.extensionDisabled || pollSeq !== uiState.modelStatusPollSeq) return;
            if (!resp || !resp.ok) {
                if (resp?.status === 401 || resp?.status === 403 || resp?.status === 404) {
                    stopModelStatusPoll({ clearStrip: false });
                    return;
                }
                uiState.modelStatusPollFailures += 1;
                if (uiState.modelStatusPollFailures >= MAX_MODEL_POLL_FAILURES) {
                    stopModelStatusPoll({ clearStrip: false });
                    return;
                }
                scheduleModelStatusPoll({ delayMs: MODEL_STATUS_POLL_MS, allowToast, idleRetriesLeft });
                return;
            }
            uiState.modelStatusPollFailures = 0;
            const data = await resp.json();
            if (uiState.extensionDisabled || pollSeq !== uiState.modelStatusPollSeq) return;
            const isActive = applyModelStatusToDrawer(data?.modelStatus ?? null, { allowToast });
            if (isActive && !uiState.isModalIndexingPolling) {
                scheduleModelStatusPoll({ delayMs: MODEL_STATUS_POLL_MS, allowToast, idleRetriesLeft: 0 });
            } else if (!isActive && idleRetriesLeft > 0 && !uiState.isModalIndexingPolling) {
                scheduleModelStatusPoll({
                    delayMs: MODEL_STATUS_POLL_MS,
                    allowToast,
                    idleRetriesLeft: idleRetriesLeft - 1,
                });
            }
        } catch {
            if (uiState.extensionDisabled || pollSeq !== uiState.modelStatusPollSeq) return;
            uiState.modelStatusPollFailures += 1;
            if (uiState.modelStatusPollFailures >= MAX_MODEL_POLL_FAILURES) {
                stopModelStatusPoll({ clearStrip: false });
                return;
            }
            scheduleModelStatusPoll({ delayMs: MODEL_STATUS_POLL_MS, allowToast, idleRetriesLeft });
        } finally {
            if (uiState.modelStatusPollInFlightToken === fetchToken) {
                uiState.modelStatusPollInFlightToken = null;
            }
        }
    }, waitMs);
}

/**
 * Starts a delayed per-call watcher for cold-start Kestrel model downloads/loads.
 * Zero network cost on warm turns (`< delayMs`) since `cancel()` clears the timer immediately.
 */
export function startColdModelStatusWatcher({ delayMs = 350, allowToast = true } = {}) {
    if (uiState.extensionDisabled) {
        return { cancel() {} };
    }
    let cancelled = false;
    let promotedSeq = null;
    const timer = setTimeout(() => {
        if (cancelled || uiState.extensionDisabled || uiState.isModalIndexingPolling) return;
        if (uiState.modelStatusPollTimer || uiState.modelStatusPollInFlightToken !== null) return;
        scheduleModelStatusPoll({ delayMs: 0, allowToast, idleRetriesLeft: 2 });
        promotedSeq = uiState.modelStatusPollSeq;
    }, Math.max(0, Math.floor(Number(delayMs) || 0)));
    return {
        cancel() {
            if (cancelled) return;
            cancelled = true;
            clearTimeout(timer);
            if (promotedSeq !== null && uiState.modelStatusPollSeq === promotedSeq) {
                stopModelStatusPoll({ clearStrip: false });
            }
        },
    };
}

export function setDrawerEpisodicStatus(message, state = 'neutral') {
    const statusEl = getById('ravenvault_episodic_status');
    setStatusElementState(statusEl, message, state);
}

export function resetPausedDrawerEpisodicStatusIfCurrentChat(expectedChatKey = '') {
    if (uiState.extensionDisabled) return;
    const live = getSettings();
    const ctx = getStContext();
    if (isRavenVaultActiveForContext(ctx, live) && live.enableEpisodicMemory) return;
    if (expectedChatKey && getCurrentEpisodicChatKey(ctx) !== expectedChatKey) return;
    setDrawerEpisodicStatus(
        !live.enabled
            ? 'Episodic memory paused.'
            : (isRavenVaultDisabledForContext(ctx, live)
                ? 'RavenVault is turned off for this character.'
                : 'Episodic chat memory is disabled.'),
        'neutral',
    );
}

export function defaultDrawerSetStatus(msg, state = 'neutral') {
    setDrawerStatusStrip(msg, state);
}

export function setActivityStripEl(el, message = '') {
    if (!el) return;
    const msg = String(message ?? '').trim();
    setStatusLineState(el, msg, {
        busy: Boolean(msg),
        tone: 'accent',
        hideWhenEmpty: true,
    });
}

export function setDrawerImportActivity(message = '') {
    if (!uiState.isOnboardingModelSetupRunning) {
        setActivityStripEl(getById('ravenvault_onboarding_activity'), message);
    }
    setActivityStripEl(getById('ravenvault_drawer_import_activity'), message);
}

export function setDrawerImportBusy(busy, message = '') {
    const isBusy = Boolean(busy);
    setDrawerImportActivity(isBusy ? message : '');

    const onboardingRoot = getById('ravenvault_empty_onboarding');
    if (!uiState.isOnboardingModelSetupRunning) {
        onboardingRoot?.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
    }

    const buttonIds = [
        'ravenvault_onboarding_import_md_btn',
        'ravenvault_onboarding_import_folder_btn',
        'ravenvault_onboarding_import_lorebook_btn',
        'ravenvault_onboarding_import_active_wi_btn',
        'ravenvault_empty_vault_import_btn',
        'ravenvault_import_active_wi',
    ];
    for (const id of buttonIds) {
        const btn = getById(id);
        if (!btn) continue;
        if ('disabled' in btn) btn.disabled = isBusy;
        btn.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
        btn.classList?.toggle?.('is-disabled', isBusy);
        btn.classList?.toggle?.('ravenvault-btn-disabled', isBusy);
    }

    const inputIds = [
        'ravenvault_import_md',
        'ravenvault_import_folder',
        'ravenvault_import_lorebook',
    ];
    for (const id of inputIds) {
        const inp = getById(id);
        if (inp && 'disabled' in inp) inp.disabled = isBusy;
        const lbl = typeof document !== 'undefined' && typeof document.querySelector === 'function'
            ? document.querySelector(`label[for="${id}"]`)
            : null;
        if (lbl) {
            lbl.setAttribute?.('aria-disabled', isBusy ? 'true' : 'false');
            lbl.setAttribute?.('tabindex', isBusy ? '-1' : '0');
            lbl.classList?.toggle?.('is-disabled', isBusy);
            lbl.classList?.toggle?.('ravenvault-btn-disabled', isBusy);
        }
    }
}

export function syncPinnedContextNoticeEl(
    el,
    summary = uiState.cachedDrawerPinnedSummary,
    context = getStContext(),
) {
    if (!el) return null;
    const maxContext = getLiveMaxContext(context);
    const notice = evaluatePinnedContextNotice({
        pinnedNoteCount: summary?.pinnedNoteCount ?? 0,
        pinnedTokenEstimate: summary?.pinnedTokenEstimate ?? 0,
        maxContext,
    });
    if (notice.hidden) {
        setStatusElementState(el, '', 'neutral');
        setElementHidden(el, true, '');
        return notice;
    }
    setStatusElementState(el, notice.text, notice.tone);
    setElementHidden(el, false, '');
    return notice;
}

export async function refreshDrawerPinnedSummary(context = getStContext()) {
    const reqSeq = ++uiState.pinnedSummaryRequestSeq;
    const noticeEl = getById('ravenvault_pinned_context_notice');
    const tiers = resolveActiveTiers(context);
    if (!uiState.serverPluginAvailable || computeIsNullLibrary() || tiers.length === 0) {
        uiState.cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
        syncPinnedContextNoticeEl(noticeEl, uiState.cachedDrawerPinnedSummary, context);
        return uiState.cachedDrawerPinnedSummary;
    }

    const settings = getSettings();
    try {
        const resp = await fetch(`${PLUGIN_BASE}/vaults/pinned-summary`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
            body: JSON.stringify({
                vaultId: tiers[0].vaultId,
                tiers,
                externalPath: getEffectiveExternalPath(settings),
                ...getEmbedderPayload(settings),
            }),
        });
        if (reqSeq !== uiState.pinnedSummaryRequestSeq) {
            return uiState.cachedDrawerPinnedSummary;
        }
        if (!resp?.ok) {
            uiState.cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(noticeEl, uiState.cachedDrawerPinnedSummary, getStContext() || context);
            return uiState.cachedDrawerPinnedSummary;
        }
        const data = await resp.json();
        if (reqSeq !== uiState.pinnedSummaryRequestSeq) {
            return uiState.cachedDrawerPinnedSummary;
        }
        uiState.cachedDrawerPinnedSummary = {
            pinnedNoteCount: Math.max(0, Number(data?.pinnedNoteCount ?? 0) || 0),
            pinnedTokenEstimate: Math.max(0, Number(data?.pinnedTokenEstimate ?? 0) || 0),
        };
        syncPinnedContextNoticeEl(noticeEl, uiState.cachedDrawerPinnedSummary, getStContext() || context);
        return uiState.cachedDrawerPinnedSummary;
    } catch {
        if (reqSeq === uiState.pinnedSummaryRequestSeq) {
            uiState.cachedDrawerPinnedSummary = { pinnedNoteCount: 0, pinnedTokenEstimate: 0 };
            syncPinnedContextNoticeEl(noticeEl, uiState.cachedDrawerPinnedSummary, getStContext() || context);
        }
        return uiState.cachedDrawerPinnedSummary;
    }
}

const ONBOARDING_STEP_SHORT_LABELS = {
    model: 'Search',
    memory: 'Memory',
    lore: 'Lore',
};

export function syncOnboardingCardUi(settings = getSettings()) {
    const root = getById('ravenvault_empty_onboarding');
    if (!root) return;
    const modelPanel = getById('ravenvault_onboarding_step_model');
    if (!modelPanel) return;

    const applicable = getApplicableOnboardingSteps(settings);
    const activeStep = resolveActiveOnboardingStep(settings);
    const completed = Boolean(settings?.onboardingCompleted);
    const episodicOn = isEpisodicActiveInUi(settings);
    const showStepper = !completed && applicable.length > 1;
    const activeIdx = applicable.indexOf(activeStep);
    void activeIdx;

    root.setAttribute?.('data-onboarding-step', activeStep);
    if (root.dataset) root.dataset.onboardingStep = activeStep;

    const stepperEl = getById('ravenvault_onboarding_stepper');
    setElementHidden(stepperEl, !showStepper, '');
    for (const key of ['model', 'memory', 'lore']) {
        const chip = getById(`ravenvault_onboarding_step_chip_${key}`);
        if (!chip) continue;
        const idx = applicable.indexOf(key);
        setElementHidden(chip, idx < 0, '');
        if (idx < 0) continue;
        const isDone = (
            (key === 'model' && Boolean(settings?.onboardingModelChoice))
            || (key === 'memory' && (Boolean(settings?.onboardingMemoryChoice) || Boolean(settings?.enableEpisodicMemory)))
        ) && key !== activeStep;
        const state = key === activeStep ? 'active' : (isDone ? 'done' : 'upcoming');
        chip.setAttribute?.('data-step-state', state);
        if (chip.dataset) chip.dataset.stepState = state;
        const shortLabel = `${idx + 2}. ${ONBOARDING_STEP_SHORT_LABELS[key] || key}`;
        if (key === activeStep) {
            chip.setAttribute?.('aria-current', 'step');
            chip.removeAttribute?.('aria-label');
        } else {
            chip.removeAttribute?.('aria-current');
            if (isDone) {
                chip.setAttribute?.('aria-label', `${shortLabel} (completed)`);
            } else {
                chip.removeAttribute?.('aria-label');
            }
        }
        const labelSpan = chip.querySelector?.('span');
        if (labelSpan) {
            labelSpan.textContent = shortLabel;
        }
        const iconEl = chip.querySelector?.('i');
        if (iconEl?.classList) {
            iconEl.classList.remove('fa-circle', 'fa-circle-check', 'fa-circle-dot');
            iconEl.classList.add(isDone ? 'fa-circle-check' : (key === activeStep ? 'fa-circle-dot' : 'fa-circle'));
        }
    }

    const titleEl = root.querySelector?.('.ravenvault-empty-title') ?? null;
    const descEl = root.querySelector?.('.ravenvault-empty-desc') ?? null;
    const recBadgeEl = getById('ravenvault_onboarding_rec_badge');
    const memoryPanel = getById('ravenvault_onboarding_step_memory');
    const loreActionsEl = root.querySelector?.('.ravenvault-empty-actions') ?? null;
    const finishBtn = getById('ravenvault_onboarding_finish_btn');
    const modelEnableBtn = getById('ravenvault_onboarding_model_enable_btn');
    const modelSkipBtn = getById('ravenvault_onboarding_model_skip_btn');
    const activityEl = getById('ravenvault_onboarding_activity');

    setElementHidden(recBadgeEl, activeStep !== 'model', '');
    setElementHidden(modelPanel, activeStep !== 'model', '');
    setElementHidden(memoryPanel, activeStep !== 'memory', '');
    setElementHidden(loreActionsEl, activeStep !== 'lore', '');

    if (activeStep === 'model') {
        if (titleEl) titleEl.textContent = 'Smart Search Model';
        if (descEl) {
            descEl.textContent = "Use RavenVault's built-in search model (~287 MB, CPU only, 0 MB GPU VRAM)? Downloaded once so lore searches are accurate and fast without freezing later.";
        }
        if (modelEnableBtn) {
            const running = Boolean(uiState.isOnboardingModelSetupRunning);
            const hasErr = Boolean(uiState.onboardingModelSetupError);
            const alreadyKestrel = settings?.onboardingModelChoice === 'kestrel';
            if ('disabled' in modelEnableBtn) modelEnableBtn.disabled = running;
            modelEnableBtn.setAttribute?.('aria-busy', running ? 'true' : 'false');
            modelEnableBtn.setAttribute?.('aria-disabled', running ? 'true' : 'false');
            modelEnableBtn.classList?.toggle?.('is-disabled', running);
            const mSpan = modelEnableBtn.querySelector?.('span');
            if (mSpan) {
                mSpan.textContent = running
                    ? 'Downloading Model\u2026'
                    : (hasErr ? 'Retry Download' : (alreadyKestrel ? 'Verify / Warm Up Model' : 'Download & Enable Model'));
            }
            const mIcon = modelEnableBtn.querySelector?.('i');
            if (mIcon?.classList) {
                mIcon.classList.remove('fa-download', 'fa-rotate-right', 'fa-spinner', 'fa-spin', 'fa-check');
                if (running) {
                    mIcon.classList.add('fa-spinner', 'fa-spin');
                } else if (hasErr) {
                    mIcon.classList.add('fa-rotate-right');
                } else if (alreadyKestrel) {
                    mIcon.classList.add('fa-check');
                } else {
                    mIcon.classList.add('fa-download');
                }
            }
        }
        if (modelSkipBtn && 'disabled' in modelSkipBtn) {
            modelSkipBtn.disabled = false;
        }
        if (!uiState.isOnboardingModelSetupRunning && uiState.onboardingModelSetupError && activityEl) {
            setStatusLineState(activityEl, uiState.onboardingModelSetupError, {
                tone: 'danger',
                state: 'error',
                busy: false,
                hideWhenEmpty: true,
            });
        }
    } else if (activeStep === 'memory') {
        if (titleEl) titleEl.textContent = 'Chat Memory';
        if (descEl) {
            descEl.textContent = 'Want RavenVault to remember important events across your chats? Uses your active AI connection after each reply (batchable in Memory Tuning) and never edits your chat history.';
        }
        if (!uiState.isOnboardingModelSetupRunning && uiState.onboardingModelSetupError && activityEl) {
            setStatusLineState(activityEl, '', { hideWhenEmpty: true });
        }
    } else {
        if (titleEl) {
            titleEl.textContent = completed
                ? 'Your RavenVault is ready \u2014 add your first lore'
                : 'Add Your World Lore (Optional)';
        }
        if (descEl) {
            descEl.textContent = 'Import existing Markdown notes, a Markdown or Obsidian folder, or a SillyTavern Lorebook (instant, no AI calls), or open Vault Manager to create a blank vault.';
        }
        if (finishBtn) {
            const showFinish = episodicOn || !completed;
            setElementHidden(finishBtn, !showFinish, '');
            const fSpan = finishBtn.querySelector?.('span');
            if (fSpan) {
                fSpan.textContent = episodicOn ? 'Finish \u2014 Use Chat Memory Only' : 'Skip for Now';
            }
            const fIcon = finishBtn.querySelector?.('i');
            if (fIcon?.classList) {
                fIcon.classList.remove('fa-check', 'fa-arrow-right');
                fIcon.classList.add(episodicOn ? 'fa-check' : 'fa-arrow-right');
            }
        }
        if (!uiState.isOnboardingModelSetupRunning && uiState.onboardingModelSetupError && activityEl) {
            setStatusLineState(activityEl, '', { hideWhenEmpty: true });
        }
    }
}

export function syncLibraryStateUi(settings = getSettings()) {
    const isNull = computeIsNullLibrary(uiState.cachedVaultList, uiState.cachedTotalNotes, settings);
    const episodicOn = isEpisodicActiveInUi(settings);
    const showGuidedLoreWithMemory = shouldShowGuidedOnboardingWithMemory(settings);
    const showHero = (isNull && !episodicOn) || showGuidedLoreWithMemory;
    const showCompactEmptyVault = isNull && episodicOn && !showGuidedLoreWithMemory;
    const mode = isNull && episodicOn ? 'episodic-only' : (isNull ? 'null' : 'active');

    const connectedEl = getById('ravenvault_connected_view');
    if (connectedEl) {
        connectedEl.setAttribute?.('data-drawer-mode', mode);
        if (connectedEl.dataset) connectedEl.dataset.drawerMode = mode;
    }

    setElementHidden(getById('ravenvault_empty_onboarding'), !showHero, '');
    syncOnboardingCardUi(settings);
    setElementHidden(getById('ravenvault_vault_card'), showHero, '');
    setElementHidden(getById('ravenvault_vault_active_body'), showCompactEmptyVault, '');
    setElementHidden(getById('ravenvault_vault_empty_prompt'), !showCompactEmptyVault, '');
    const emptyPromptTextEl = getById('ravenvault_vault_empty_prompt_text');
    if (emptyPromptTextEl) {
        emptyPromptTextEl.textContent = uiState.cachedVaultList.length > 0
            ? 'Your vault has no notes yet \u2014 add Markdown notes anytime to ground world details alongside Chat Memory.'
            : 'No world lore vault yet \u2014 running in Chat Memory only mode. Add Markdown notes anytime to ground world details too.';
    }
    setElementHidden(getById('ravenvault_import_details'), isNull, '');
    setElementHidden(getById('ravenvault_preview_details'), isNull && (!episodicOn || showGuidedLoreWithMemory), '');
    // Keep Peer Card 2 hidden throughout guided onboarding Steps 2-4 so Chat Memory isn't shown early or duplicated.
    const hideEpisodicForOnboarding = showHero && !Boolean(settings?.onboardingCompleted);
    setElementHidden(getById('ravenvault_episodic_card'), !canUseEpisodicMemory() || hideEpisodicForOnboarding);
    if (episodicOn) {
        setElementHidden(getById('ravenvault_episodic_card_actions'), showGuidedLoreWithMemory);
    }
}

export function setTargetIndicatorDisplay(targetEl, text, tone = 'neutral') {
    if (!targetEl) return;
    const textEl = targetEl.querySelector?.('#ravenvault_target_indicator_text') ?? null;
    if (textEl) {
        textEl.textContent = text;
    } else {
        targetEl.textContent = text;
    }
    targetEl.setAttribute?.('data-tone', tone);
    if (targetEl.dataset) targetEl.dataset.tone = tone;
}

export function refreshTargetIndicators(context = stBridge.getContext()) {
    const writeTarget = getTargetWriteVaultId(context);
    const settings = getSettings();
    const activeTiers = resolveActiveTiers(context);
    const episodicOn = isEpisodicActiveInUi(settings);
    const hasVault = activeTiers.length > 0;
    const hasActiveSource = hasVault || episodicOn;

    const targetEl = getById('ravenvault_target_indicator');
    if (targetEl) {
        const tone = (!settings.enabled || isRavenVaultDisabledForContext(context, settings))
            ? 'neutral'
            : (hasActiveSource ? 'ready' : 'warn');
        setTargetIndicatorDisplay(targetEl, formatTargetIndicatorText(context), tone);
    }

    const subtitleEl = getById('ravenvault_status_subtitle');
    if (subtitleEl) {
        if (episodicOn && !hasVault) {
            subtitleEl.textContent = 'Chat Memory only \u00B7 tracks per-chat facts without altering chat history.';
        } else if (episodicOn && hasVault) {
            subtitleEl.textContent = 'World Lore + Chat Memory \u00B7 never edits your chat history.';
        } else {
            subtitleEl.textContent = 'Automatic lore & memory \u00B7 never edits your chat history.';
        }
    }

    const drawerImportEl = getById('ravenvault_drawer_import_target');
    if (drawerImportEl) {
        drawerImportEl.textContent = `Importing into: ${writeTarget}`;
    }

    if (typeof uiState.activeModalRefreshBanner === 'function') {
        uiState.activeModalRefreshBanner(context);
    }
}

export function isDrawerBackfillConfirmOpen() {
    const root = uiState.drawerBackfillConfirmRefs?.root || getById('ravenvault_drawer_backfill_confirm');
    return Boolean(root && !root.hidden);
}

export function closeDrawerBackfillConfirm({ restoreFocus = false } = {}) {
    const closeSeq = ++uiState.drawerBackfillConfirmSeq;
    const returnFocusTo = uiState.pendingDrawerBackfillConfirm?.returnFocusTo ?? null;
    uiState.pendingDrawerBackfillConfirm = null;
    const root = uiState.drawerBackfillConfirmRefs?.root || getById('ravenvault_drawer_backfill_confirm');
    setElementHidden(root, true);
    if (
        restoreFocus
        && typeof returnFocusTo?.focus === 'function'
        && uiState.drawerBackfillConfirmSeq === closeSeq
    ) {
        returnFocusTo.focus();
    }
}

export function openDrawerBackfillConfirm({ message = '', returnFocusTo = null, onConfirm = null } = {}) {
    closeDrawerBackfillConfirm({ restoreFocus: false });
    uiState.drawerBackfillConfirmSeq += 1;
    const backfillBtn = getById('ravenvault_backfill_btn');
    uiState.pendingDrawerBackfillConfirm = {
        returnFocusTo: returnFocusTo || backfillBtn,
        onConfirm: typeof onConfirm === 'function' ? onConfirm : null,
    };
    const root = uiState.drawerBackfillConfirmRefs?.root || getById('ravenvault_drawer_backfill_confirm');
    const msgEl = uiState.drawerBackfillConfirmRefs?.messageEl || getById('ravenvault_drawer_backfill_confirm_msg');
    const noBtn = uiState.drawerBackfillConfirmRefs?.actionMap?.get('ravenvault_drawer_backfill_confirm_no_btn')
        || getById('ravenvault_drawer_backfill_confirm_no_btn');
    if (msgEl) {
        msgEl.textContent = String(message ?? '');
    }
    if (root) {
        root.setAttribute?.('data-tone', 'accent');
        if (root.dataset) root.dataset.tone = 'accent';
        setElementHidden(root, false);
    }
    noBtn?.focus?.();
}

export function syncDrawerEpisodicPreflightUi(plan = null) {
    const settings = getSettings();
    const canShow = Boolean(
        !uiState.extensionDisabled
        && canUseEpisodicMemory()
        && isRavenVaultActiveForContext(getStContext(), settings)
        && settings.enableEpisodicMemory
        && uiState.serverPluginAvailable,
    );
    const vm = canShow ? buildPreflightViewModel(plan) : { visible: false, hintText: '', tone: 'accent' };
    const preflightEl = getById('ravenvault_episodic_preflight');
    const hintEl = getById('ravenvault_episodic_preflight_hint');
    if (hintEl) {
        hintEl.textContent = vm.visible ? vm.hintText : '';
        hintEl.setAttribute?.('data-tone', vm.tone);
        if (hintEl.dataset) hintEl.dataset.tone = vm.tone;
    }
    if (!vm.visible && isDrawerBackfillConfirmOpen()) {
        closeDrawerBackfillConfirm({ restoreFocus: false });
    }
    const showContainer = Boolean(canShow && (vm.visible || uiState.isEpisodicBackfillRunning));
    setElementHidden(preflightEl, !showContainer);

    if (typeof uiState.activeModalEpisodicPreflightSync === 'function') {
        uiState.activeModalEpisodicPreflightSync(vm);
    }
}

export function syncEpisodicOperationBusyUi() {
    const isConsolidateBusy = Boolean(uiState.isConsolidationRunning);
    const isBackfillBusy = Boolean(uiState.isEpisodicBackfillRunning);
    const isAnyBusy = isConsolidateBusy || isBackfillBusy;
    const activeOp = isBackfillBusy ? 'backfill' : (isConsolidateBusy ? 'consolidate' : '');
    const activityMsg = isBackfillBusy
        ? (uiState.activeBackfillBusyMessage || 'Backfilling earlier messages...')
        : (isConsolidateBusy ? (uiState.activeConsolidationBusyMessage || 'Running Memory Sleep...') : '');

    const activeElBefore = typeof document !== 'undefined' ? document.activeElement : null;

    if (isAnyBusy && isDrawerBackfillConfirmOpen()) {
        closeDrawerBackfillConfirm({ restoreFocus: false });
    }

    const drawerCard = getById('ravenvault_episodic_card');
    drawerCard?.setAttribute?.('aria-busy', isAnyBusy ? 'true' : 'false');
    const drawerBox = getById('ravenvault_episodic_box');
    drawerBox?.setAttribute?.('aria-busy', isAnyBusy ? 'true' : 'false');

    const consolidateBtn = getById('ravenvault_consolidate_btn');
    if (consolidateBtn) {
        if ('disabled' in consolidateBtn) consolidateBtn.disabled = isAnyBusy;
        consolidateBtn.setAttribute?.('aria-disabled', isAnyBusy ? 'true' : 'false');
        consolidateBtn.setAttribute?.('aria-busy', isConsolidateBusy ? 'true' : 'false');
        consolidateBtn.classList?.toggle?.('is-disabled', isAnyBusy);
        consolidateBtn.classList?.toggle?.('ravenvault-btn-disabled', isAnyBusy);
        const iconEl = consolidateBtn.querySelector?.('i');
        if (iconEl) {
            iconEl.classList?.toggle?.('fa-moon', !isConsolidateBusy);
            iconEl.classList?.toggle?.('fa-spinner', isConsolidateBusy);
            iconEl.classList?.toggle?.('fa-spin', isConsolidateBusy);
        }
    }

    const backfillBtn = getById('ravenvault_backfill_btn');
    if (backfillBtn) {
        if ('disabled' in backfillBtn) backfillBtn.disabled = isAnyBusy;
        backfillBtn.setAttribute?.('aria-disabled', isAnyBusy ? 'true' : 'false');
        backfillBtn.setAttribute?.('aria-busy', isBackfillBusy ? 'true' : 'false');
        backfillBtn.classList?.toggle?.('is-disabled', isAnyBusy);
        backfillBtn.classList?.toggle?.('ravenvault-btn-disabled', isAnyBusy);
        const bfIcon = backfillBtn.querySelector?.('i');
        if (bfIcon) {
            bfIcon.classList?.toggle?.('fa-layer-group', !isBackfillBusy);
            bfIcon.classList?.toggle?.('fa-spinner', isBackfillBusy);
            bfIcon.classList?.toggle?.('fa-spin', isBackfillBusy);
        }
    }

    const cancelConsolidateBtn = getById('ravenvault_cancel_consolidate_btn');
    setElementHidden(cancelConsolidateBtn, !isConsolidateBusy);
    if (cancelConsolidateBtn) {
        if ('disabled' in cancelConsolidateBtn) cancelConsolidateBtn.disabled = false;
        cancelConsolidateBtn.setAttribute?.('aria-disabled', 'false');
    }

    const cancelBackfillBtn = getById('ravenvault_cancel_backfill_btn');
    setElementHidden(cancelBackfillBtn, !isBackfillBusy);
    if (cancelBackfillBtn) {
        if ('disabled' in cancelBackfillBtn) cancelBackfillBtn.disabled = false;
        cancelBackfillBtn.setAttribute?.('aria-disabled', 'false');
    }

    const preflightEl = getById('ravenvault_episodic_preflight');
    if (preflightEl && isBackfillBusy) {
        setElementHidden(preflightEl, false);
    } else if (preflightEl && !isBackfillBusy) {
        const hasPlan = Boolean(uiState.cachedEpisodicBackfillPlan?.plan?.hasUnindexed);
        const s = getSettings();
        const showPreflight = Boolean(
            hasPlan && !uiState.extensionDisabled && canUseEpisodicMemory() && isRavenVaultActiveForContext(getStContext(), s) && s.enableEpisodicMemory && uiState.serverPluginAvailable,
        );
        setElementHidden(preflightEl, !showPreflight);
    }

    setActivityStripEl(getById('ravenvault_drawer_episodic_activity'), activityMsg);

    if (typeof uiState.activeModalEpisodicBusySync === 'function') {
        uiState.activeModalEpisodicBusySync(isAnyBusy, activityMsg, { operation: activeOp || 'consolidate' });
    }

    if (!isAnyBusy) {
        if (activeElBefore && activeElBefore === cancelBackfillBtn) {
            const nextTarget = (backfillBtn && !preflightEl?.hidden && !backfillBtn.disabled)
                ? backfillBtn
                : getById('ravenvault_episodic_inspect_btn');
            nextTarget?.focus?.();
        } else if (activeElBefore && activeElBefore === cancelConsolidateBtn) {
            consolidateBtn?.focus?.();
        }
    }
}

export function syncConsolidationBusyUi(busy, msg = '') {
    const isBusy = Boolean(busy);
    uiState.activeConsolidationBusyMessage = isBusy ? (String(msg ?? '').trim() || 'Running Memory Sleep...') : '';
    syncEpisodicOperationBusyUi();
}

export function syncEpisodicTuningBadge(settings = getSettings()) {
    const badgeEl = getById('ravenvault_episodic_tuning_badge');
    if (!badgeEl) return;
    const defaults = getDefaultSettings();
    const isCustom = (
        Number(settings?.episodicWindowSize ?? defaults.episodicWindowSize) !== Number(defaults.episodicWindowSize)
        || Number(settings?.episodicExtractInterval ?? defaults.episodicExtractInterval) !== Number(defaults.episodicExtractInterval)
        || Number(settings?.episodicBudgetPct ?? defaults.episodicBudgetPct) !== Number(defaults.episodicBudgetPct)
        || normalizeEpisodicWireFormat(settings?.episodicWireFormat, defaults.episodicWireFormat) !== defaults.episodicWireFormat
        || Number(settings?.episodicAutoConsolidateTurns ?? defaults.episodicAutoConsolidateTurns) !== Number(defaults.episodicAutoConsolidateTurns)
    );
    const tone = isCustom ? 'accent' : 'neutral';
    badgeEl.textContent = isCustom ? 'Custom' : 'Defaults';
    badgeEl.setAttribute?.('data-tone', tone);
    if (badgeEl.dataset) {
        badgeEl.dataset.tone = tone;
    }
}

export function updateEpisodicDrawerUi(enabled = getSettings().enableEpisodicMemory) {
    const settings = getSettings();
    const episodicSupported = canUseEpisodicMemory();
    const isEnabled = Boolean(enabled && episodicSupported);
    const hideEpisodicForOnboarding = shouldHideEpisodicCardForGuidedOnboarding(settings);
    setElementHidden(getById('ravenvault_episodic_card'), !episodicSupported || hideEpisodicForOnboarding);
    const toggleEl = getById('ravenvault_episodic_enabled');
    if (toggleEl) {
        toggleEl.checked = isEnabled;
        if ('disabled' in toggleEl) toggleEl.disabled = !episodicSupported;
    }
    const hideForGuidedLore = isEnabled && shouldShowGuidedOnboardingWithMemory(settings);
    setElementHidden(getById('ravenvault_episodic_card_actions'), !isEnabled || hideForGuidedLore);
    setElementHidden(getById('ravenvault_episodic_box'), !isEnabled);
    const windowEl = getById('ravenvault_episodic_window');
    if (windowEl) {
        windowEl.value = String(settings.episodicWindowSize);
    }
    const intervalEl = getById('ravenvault_episodic_extract_interval');
    if (intervalEl) {
        intervalEl.value = String(settings.episodicExtractInterval);
    }
    const budgetEl = getById('ravenvault_episodic_budget_pct');
    if (budgetEl) {
        budgetEl.value = String(settings.episodicBudgetPct);
    }
    const autoSleepEl = getById('ravenvault_episodic_auto_sleep_turns');
    if (autoSleepEl) {
        autoSleepEl.value = String(settings.episodicAutoConsolidateTurns);
    }
    const wireFormatEl = getById('ravenvault_episodic_wire_format');
    if (wireFormatEl) {
        wireFormatEl.value = normalizeEpisodicWireFormat(settings.episodicWireFormat);
    }
    syncEpisodicTuningBadge(settings);
    const charDisabled = isRavenVaultDisabledForContext(getStContext(), settings);
    if (!isEnabled) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        closeDrawerBackfillConfirm({ restoreFocus: false });
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus(
            settings.enableEpisodicMemory && !settings.enabled
                ? 'Episodic memory paused.'
                : (settings.enableEpisodicMemory && charDisabled
                    ? 'RavenVault is turned off for this character.'
                    : 'Off by default \u00B7 Tracks scene facts and plot threads per chat.'),
            'neutral',
        );
    } else if (!settings.enabled || charDisabled) {
        uiState.cachedEpisodicInspectStats = null;
        uiState.cachedEpisodicBackfillPlan = null;
        closeDrawerBackfillConfirm({ restoreFocus: false });
        syncDrawerEpisodicPreflightUi(null);
        setDrawerEpisodicStatus(
            !settings.enabled ? 'Episodic memory paused.' : 'RavenVault is turned off for this character.',
            'neutral',
        );
    }
}

export function syncDrawerPreviewSummary() {
    const summaryEl = getById('ravenvault_preview_summary');
    if (!summaryEl) return;
    const text = formatDrawerPreviewSummary(uiState.lastQueryMeta);
    const spanEl = summaryEl.querySelector?.('span');
    if (spanEl) {
        spanEl.textContent = text;
    } else {
        summaryEl.textContent = text;
    }
}

export function syncModalPreviewReadout() {
    const summaryEl = getById('ravenvault_modal_retrieval_summary');
    if (summaryEl) {
        summaryEl.textContent = formatRetrievalSummary(uiState.lastQueryMeta);
    }
    const modalPreviewEl = getById('ravenvault_modal_last_preview');
    if (modalPreviewEl) {
        modalPreviewEl.value = uiState.lastQueryMeta.text || formatGatedPreviewValue(uiState.lastQueryMeta);
    }
}

export function updatePreviewUi(result, formattedPrompt = null) {
    const textToShow = formattedPrompt !== null ? formattedPrompt : (result?.injectedPrompt ?? '');
    const telemetry = result?.telemetry && typeof result.telemetry === 'object' ? result.telemetry : null;
    uiState.lastQueryMeta = {
        text: textToShow || '',
        latencyMs: Number(result?.latencyMs ?? 0) || 0,
        tokenEstimate: Number(result?.tokenEstimate ?? 0) || 0,
        hitCount: Array.isArray(result?.hits) ? result.hits.length : 0,
        episodicHitCount: Array.isArray(result?.episodicHits) ? result.episodicHits.length : 0,
        linkCount: Array.isArray(result?.neighborSummaries) ? result.neighborSummaries.length : 0,
        hasRun: Boolean(result),
        telemetry,
    };

    const previewEl = getById('ravenvault_last_preview');
    if (previewEl) {
        previewEl.value = textToShow || formatGatedPreviewValue(uiState.lastQueryMeta);
    }
    if (result) {
        const episodicPart = uiState.lastQueryMeta.episodicHitCount > 0
            ? `, ${uiState.lastQueryMeta.episodicHitCount} episodic`
            : '';
        const fallbackNote = telemetry?.embedderFallbackReason
            ? ` | Fallback: ${telemetry.embedderFallbackReason}`
            : '';
        if (uiState.serverPluginOutdated && uiState.serverPluginOutdatedMessage) {
            setDrawerStatusStrip(
                `${uiState.serverPluginOutdatedMessage}${fallbackNote}`,
                'warning',
            );
        } else {
            setDrawerStatusStrip(
                `Last query: ${uiState.lastQueryMeta.latencyMs}ms | ~${uiState.lastQueryMeta.tokenEstimate} tok | ${uiState.lastQueryMeta.hitCount} section(s), ${uiState.lastQueryMeta.linkCount} 1-hop link(s)${episodicPart}${fallbackNote}`,
                telemetry?.embedderFallbackReason ? 'warning' : 'neutral',
            );
        }
    }
    syncDrawerPreviewSummary();
    syncModalPreviewReadout();
}

export function clearPromptAndUi({ clearUi = false } = {}) {
    const settings = getSettings();
    clearExtensionPrompts(settings);
    if (clearUi) {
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
        if (!uiState.serverPluginAvailable) {
            const offlineTone = uiState.nimoWalkthroughVariant === 'nimo_multiplayer'
                ? 'neutral'
                : (uiState.nimoWalkthroughVariant === 'nimo_branch' || uiState.nimoWalkthroughVariant === 'legacy_plugin' ? 'warning' : 'error');
            const offlineFallback = uiState.nimoWalkthroughVariant === 'nimo_multiplayer'
                ? 'RavenVault is paused on NimoTavern Multiplayer.'
                : (uiState.nimoWalkthroughVariant === 'nimo_branch'
                    ? 'NimoFramework backend not loaded yet. Switch RavenVault to the nimo branch and reload.'
                    : (uiState.nimoWalkthroughVariant === 'legacy_plugin'
                        ? LEGACY_PLUGIN_UPGRADE_NOTICE
                        : 'Server plugin unavailable. Enable enableServerPlugins in config.yaml.'));
            setDrawerStatusStrip(
                uiState.serverPluginLastError || offlineFallback,
                offlineTone,
            );
        } else if (uiState.serverPluginOutdated && uiState.serverPluginOutdatedMessage) {
            setDrawerStatusStrip(uiState.serverPluginOutdatedMessage, 'warning');
        } else {
            setDrawerStatusStrip('', 'neutral');
        }
        syncDrawerPreviewSummary();
        syncModalPreviewReadout();
    }
}

export function updateKvWarning(position) {
    const warnEl = getById('ravenvault_kv_warning');
    if (!warnEl) return;
    const isNonInChat = Number(position) !== getPromptPositions().IN_CHAT_POSITION;
    setElementHidden(warnEl, !isNonInChat);
}

export function updateEmbedderUi(embedderMode) {
    const boxEl = getById('ravenvault_openai_embedder_box');
    if (!boxEl) return;
    const isOpenAi = embedderMode === 'openai';
    setElementHidden(boxEl, !isOpenAi);
}

export function syncEmbedderModeSelectUi(settings = getSettings()) {
    const selectEl = getById('ravenvault_embedder_mode');
    const effectiveMode = getEffectiveEmbedderMode(settings);
    if (selectEl) {
        const allowLocal = canUseLocalTransformers();
        const existingOpt = selectEl.querySelector?.('option[value="kestrel"]') ?? null;
        if (!allowLocal) {
            if (existingOpt) {
                uiState.savedTransformersOptionNode = existingOpt;
                existingOpt.remove?.();
            }
        } else if (!existingOpt && uiState.savedTransformersOptionNode) {
            if (typeof selectEl.prepend === 'function') {
                selectEl.prepend(uiState.savedTransformersOptionNode);
            } else {
                selectEl.insertBefore?.(uiState.savedTransformersOptionNode, selectEl.firstChild ?? null);
            }
        }
        if ('value' in selectEl) {
            selectEl.value = effectiveMode;
        }
    }
    updateEmbedderUi(effectiveMode);
}

export function populateVaultSelect(selectEl, vaults, { noneLabel, selectedValue, extraValue = '', extraSuffix = '' }) {
    if (!selectEl) return;
    clearElementChildren(selectEl);
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        selectEl.value = selectedValue;
        return;
    }
    const addOpt = (value, label) => {
        const opt = document.createElement('option');
        if (!opt) return;
        opt.value = value;
        opt.textContent = label;
        if (value === selectedValue) {
            opt.selected = true;
        }
        selectEl.appendChild?.(opt);
    };

    addOpt('none', noneLabel);
    const seen = new Set(['none']);
    for (const v of vaults) {
        if (seen.has(v)) continue;
        seen.add(v);
        addOpt(v, v);
    }
    if (extraValue && !seen.has(extraValue)) {
        addOpt(extraValue, extraSuffix ? `${extraValue} ${extraSuffix}` : extraValue);
    }
    selectEl.value = selectedValue;
}

export function refreshScopeControls(context = stBridge.getContext(), { forceSyncOverridesOpen = false, skipPinnedSummary = false } = {}) {
    const settings = getSettings();
    const globalEl = getById('ravenvault_vault_id');
    const activeCountEl = getById('ravenvault_active_vault_count');
    const scopeLabelEl = getById('ravenvault_scope_label');
    const scopeEl = getById('ravenvault_scope_vault_id');
    const scopeHintEl = getById('ravenvault_scope_hint');
    const chatEl = getById('ravenvault_chat_vault_id');
    const overridesDetailsEl = getById('ravenvault_overrides_details');
    const overridesBadgeEl = getById('ravenvault_overrides_badge');

    const globalVal = settings.globalVaultId || 'none';
    populateVaultSelect(globalEl, uiState.cachedVaultList, {
        noneLabel: '(None)',
        selectedValue: globalVal,
        extraValue: globalVal !== 'none' ? globalVal : '',
        extraSuffix: uiState.cachedVaultList.length === 0 ? '(new)' : '(missing)',
    });

    if (activeCountEl) {
        const activeCount = globalVal !== 'none' ? uiState.cachedVaultCounts?.[globalVal] : undefined;
        if (typeof activeCount === 'number' && Number.isFinite(activeCount)) {
            activeCountEl.textContent = `${activeCount} ${activeCount === 1 ? 'note' : 'notes'}`;
            setElementHidden(activeCountEl, false);
        } else {
            setElementHidden(activeCountEl, true);
        }
    }

    const extRowEl = getById('ravenvault_external_path_row');
    const extTextEl = getById('ravenvault_external_path_text');
    const extPath = getEffectiveExternalPath(settings);
    if (extRowEl) {
        if (extPath) {
            if (extTextEl) {
                extTextEl.textContent = `External folder: ${extPath}`;
                extTextEl.title = extPath;
                extTextEl.setAttribute?.('title', extPath);
            }
            setElementHidden(extRowEl, false);
        } else {
            if (extTextEl) {
                extTextEl.textContent = '';
                extTextEl.title = '';
                extTextEl.removeAttribute?.('title');
            }
            setElementHidden(extRowEl, true);
        }
    }

    const isGroup = Boolean(context?.groupId);
    const avatar = isGroup ? '' : getActiveCharacterAvatar(context);
    const hasScopeTarget = isGroup || Boolean(avatar);
    if (scopeLabelEl) {
        scopeLabelEl.textContent = isGroup ? 'Group Vault:' : 'Character Vault:';
    }
    let scopeVal = 'none';
    if (isGroup) {
        scopeVal = String(settings.groupVaults?.[String(context.groupId)] ?? '').trim() || 'none';
    } else if (avatar) {
        scopeVal = String(settings.characterVaults?.[avatar] ?? '').trim() || 'none';
    }
    populateVaultSelect(scopeEl, uiState.cachedVaultList, {
        noneLabel: '(None)',
        selectedValue: scopeVal,
        extraValue: scopeVal !== 'none' ? scopeVal : '',
        extraSuffix: '(missing)',
    });
    if (scopeEl && 'disabled' in scopeEl) {
        scopeEl.disabled = !hasScopeTarget;
    }
    setElementHidden(scopeHintEl, hasScopeTarget);

    const chatVal = getChatVaultOverride(context) || 'none';
    populateVaultSelect(chatEl, uiState.cachedVaultList, {
        noneLabel: '(None / Auto)',
        selectedValue: chatVal,
        extraValue: chatVal !== 'none' ? chatVal : '',
        extraSuffix: '(missing)',
    });

    const activeOverridesCount = (scopeVal !== 'none' ? 1 : 0) + (chatVal !== 'none' ? 1 : 0);
    if (overridesBadgeEl) {
        const hasOverrides = activeOverridesCount > 0;
        const tone = hasOverrides ? 'accent' : 'neutral';
        overridesBadgeEl.textContent = hasOverrides ? `${activeOverridesCount} active` : 'Optional';
        overridesBadgeEl.setAttribute?.('data-tone', tone);
        if (overridesBadgeEl.dataset) {
            overridesBadgeEl.dataset.tone = tone;
        }
    }
    if (overridesDetailsEl) {
        const becameActive = uiState.prevActiveOverridesCount === 0 && activeOverridesCount > 0;
        if (forceSyncOverridesOpen || !uiState.hasSyncedInitialOverrides) {
            overridesDetailsEl.open = activeOverridesCount > 0;
            uiState.hasSyncedInitialOverrides = true;
        } else if (becameActive) {
            overridesDetailsEl.open = true;
        }
    }
    uiState.prevActiveOverridesCount = activeOverridesCount;

    refreshTargetIndicators(context);
    syncLibraryStateUi();
    if (!skipPinnedSummary) {
        void refreshDrawerPinnedSummary(context);
    }
}

export function syncDiagnosticsAboutUi() {
    const aboutEl = getById('ravenvault_about_versions');
    if (!aboutEl) return;
    if (!uiState.hasCompletedStatusCheck) {
        aboutEl.textContent = `UI v${stBridge.extensionVersion} \u00B7 Server Plugin: checking...`;
        return;
    }
    if (!uiState.serverPluginAvailable) {
        aboutEl.textContent = uiState.nimoWalkthroughVariant === 'legacy_plugin'
            ? `UI v${stBridge.extensionVersion} \u00B7 Server Plugin: legacy st-vault-rag (update needed)`
            : `UI v${stBridge.extensionVersion} \u00B7 Server Plugin: disconnected`;
        return;
    }
    const runtimeSuffix = uiState.serverPluginCapabilities.runtime === 'nimo' ? ' (Nimo)' : '';
    const pluginLabel = uiState.serverPluginVersion ? `v${uiState.serverPluginVersion}` : 'connected';
    aboutEl.textContent = `UI v${stBridge.extensionVersion} \u00B7 Server Plugin ${pluginLabel}${runtimeSuffix}`;
}

export function bindWalkthroughCopyButtons(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    const copyBtns = rootEl.querySelectorAll('.ravenvault-copy-btn');
    for (const btn of copyBtns) {
        btn.addEventListener?.('click', async (ev) => {
            ev.preventDefault();
            const snippet = btn.getAttribute?.('data-copy-text') || '';
            await copyTextToClipboard(snippet, btn);
        });
    }
}

let currentDrawerWalkthroughView = null;

export function registerDrawerWalkthroughView(view) {
    currentDrawerWalkthroughView = view || null;
}

export function syncDrawerWalkthroughInstallState() {
    if (!uiState.lastGuidedInstallResult || !currentDrawerWalkthroughView) return;
    currentDrawerWalkthroughView.showPostInstallState?.(uiState.lastGuidedInstallResult);
    setStatusLineState(
        currentDrawerWalkthroughView.statusEl,
        formatGuidedInstallStatusText(uiState.lastGuidedInstallResult),
        { tone: 'ready', state: 'success', hideWhenEmpty: false },
    );
}

export function bindDrawerRecheckButton() {
    const recheckBtn = getById('ravenvault_recheck_btn');
    if (!recheckBtn || recheckBtn.dataset?.rvBoundRecheck === '1') return;
    if (recheckBtn.dataset) recheckBtn.dataset.rvBoundRecheck = '1';
    const onRecheckClick = async () => {
        const setupStatusEl = getById('ravenvault_setup_status');
        if ('disabled' in recheckBtn) recheckBtn.disabled = true;
        recheckBtn?.setAttribute?.('aria-busy', 'true');
        setStatusElementState(setupStatusEl, 'Checking connection to RavenVault Server Plugin...', 'neutral');
        try {
            const connected = await refreshVaultDropdown({ toastOnReconnect: true, toastOnStillMissing: true });
            if (!connected && uiState.nimoWalkthroughVariant === 'self_hosted') {
                const liveStatusEl = getById('ravenvault_setup_status');
                setStatusElementState(
                    liveStatusEl,
                    'Server Plugin still not detected. Confirm SillyTavern was restarted with enableServerPlugins: true (Node v22.5+).',
                    'warning',
                );
            }
        } finally {
            if ('disabled' in recheckBtn) recheckBtn.disabled = false;
            recheckBtn?.setAttribute?.('aria-busy', 'false');
        }
    };
    if (typeof recheckBtn.addEventListener === 'function') {
        recheckBtn.addEventListener('click', onRecheckClick);
    } else if (typeof $ === 'function') {
        $('#ravenvault_recheck_btn').on('click', onRecheckClick);
    }
}

export function syncPluginConnectionUi() {
    const preservePostInstall = Boolean(
        uiState.lastGuidedInstallResult && uiState.nimoWalkthroughVariant !== 'nimo_multiplayer',
    );
    if (!uiState.serverPluginAvailable && !preservePostInstall && uiState.hydratedWalkthroughVariant !== uiState.nimoWalkthroughVariant && hasFullDom()) {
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
                currentDrawerWalkthroughView = walkthroughView;
                bindDrawerRecheckButton();
                bindWalkthroughGuidedInstaller({ view: walkthroughView, mode: 'drawer' });
            }
        }
    }

    const walkthroughEl = getById('ravenvault_setup_walkthrough');
    const connectedViewEl = getById('ravenvault_connected_view');
    const setupStatusEl = getById('ravenvault_setup_status');

    if (uiState.serverPluginAvailable) {
        if (uiState.lastGuidedInstallResult || uiState.guidedInstallInFlight) {
            uiState.lastGuidedInstallResult = null;
            uiState.guidedInstallInFlight = false;
        }
        if (currentDrawerWalkthroughView && (currentDrawerWalkthroughView.root?.dataset?.installState || currentDrawerWalkthroughView.root?.getAttribute?.('data-install-state'))) {
            currentDrawerWalkthroughView.clearPostInstallState?.();
        } else if (walkthroughEl && (walkthroughEl.dataset?.installState || walkthroughEl.getAttribute?.('data-install-state'))) {
            walkthroughEl.removeAttribute?.('data-install-state');
            if (walkthroughEl.dataset) delete walkthroughEl.dataset.installState;
        }
    }

    setElementHidden(walkthroughEl, uiState.serverPluginAvailable);
    setElementHidden(connectedViewEl, !uiState.serverPluginAvailable);

    const walkthroughInstallState = walkthroughEl?.dataset?.installState || walkthroughEl?.getAttribute?.('data-install-state') || '';
    if (!uiState.serverPluginAvailable && setupStatusEl && !uiState.guidedInstallInFlight && !preservePostInstall && !walkthroughInstallState) {
        const offlineStatus = getWalkthroughOfflineStatus(uiState.nimoWalkthroughVariant, uiState.serverPluginLastError);
        setStatusElementState(setupStatusEl, offlineStatus.text, offlineStatus.state);
    }
    syncDiagnosticsAboutUi();
    syncMasterEnabledUi(getSettings().enabled);
}

export async function refreshVaultDropdown({ toastOnReconnect = false, toastOnStillMissing = false, skipPinnedSummary = false, preserveStatus = false } = {}) {
    const refreshSeq = ++uiState.statusRefreshSeq;
    const settings = getSettings();
    const wasOffline = !uiState.serverPluginAvailable;
    let lastHttpStatus = 0;
    let lastRawErrorBody = '';
    try {
        const resp = await fetch(`${PLUGIN_BASE}/status`, { headers: stBridge.getRequestHeaders() });
        if (refreshSeq !== uiState.statusRefreshSeq) {
            return uiState.serverPluginAvailable;
        }
        if (!resp.ok) {
            lastHttpStatus = Number(resp.status) || 0;
            lastRawErrorBody = await resp.text().catch(() => '');
            if (refreshSeq !== uiState.statusRefreshSeq) {
                return uiState.serverPluginAvailable;
            }
            throw new Error(formatPluginHttpError(resp.status, lastRawErrorBody, { endpoint: '/status' }));
        }
        const data = await resp.json();
        if (refreshSeq !== uiState.statusRefreshSeq) {
            return uiState.serverPluginAvailable;
        }
        const compat = assessPluginCompatibility(data, stBridge.extensionVersion);
        const rawCaps = data?.capabilities && typeof data.capabilities === 'object' ? data.capabilities : {};
        const runtime = String(data?.runtime ?? rawCaps.runtime ?? 'node').trim() || 'node';
        uiState.detectedNimoClient = runtime === 'nimo';
        uiState.hasCompletedStatusCheck = true;
        uiState.serverPluginAvailable = true;
        uiState.serverPluginVersion = compat.pluginVersion;
        uiState.serverPluginOutdated = compat.state === 'outdated';
        uiState.serverPluginOutdatedMessage = compat.message;
        uiState.serverPluginCapabilities = {
            agentTools: compat.supportsAgentTools,
            episodicLedger: compat.supportsEpisodicLedger,
            runtime,
            localKestrel: (rawCaps.localKestrel ?? rawCaps.localTransformers) !== false,
            localTransformers: rawCaps.localTransformers !== false,
            externalVaultPaths: rawCaps.externalVaultPaths !== false,
            fsWatch: rawCaps.fsWatch !== false,
        };
        uiState.nimoWalkthroughVariant = 'self_hosted';
        uiState.serverPluginLastError = '';
        const wasEmpty = uiState.hasFetchedVaultList && uiState.cachedVaultList.length === 0;
        if (Array.isArray(data.vaults)) {
            uiState.cachedVaultList = [...data.vaults];
            uiState.cachedVaultCounts = data?.vaultCounts && typeof data.vaultCounts === 'object'
                ? { ...data.vaultCounts }
                : {};
            uiState.cachedTotalNotes = typeof data?.totalNotes === 'number' && Number.isFinite(data.totalNotes)
                ? data.totalNotes
                : null;
            uiState.hasFetchedVaultList = true;

            if (data.vaults.length === 0) {
                if (!settings.globalVaultId) {
                    settings.globalVaultId = settings.vaultId || 'default';
                }
                settings.vaultId = settings.globalVaultId;
            } else if (wasEmpty && settings.globalVaultId === 'none') {
                const reconciled = data.vaults.includes('default') ? 'default' : data.vaults[0];
                settings.globalVaultId = reconciled;
                settings.vaultId = reconciled;
                stBridge.saveSettingsDebounced();
            } else if (settings.globalVaultId !== 'none' && !data.vaults.includes(settings.globalVaultId)) {
                const reconciled = data.vaults.includes('default') ? 'default' : data.vaults[0];
                settings.globalVaultId = reconciled;
                settings.vaultId = reconciled;
                stBridge.saveSettingsDebounced();
            }
        }
        syncEmbedderModeSelectUi(settings);
        if (
            (uiState.hasFetchedVaultList || Boolean(getEffectiveExternalPath(settings)))
            && !computeIsNullLibrary(uiState.cachedVaultList, uiState.cachedTotalNotes, settings)
            && !settings.onboardingCompleted
        ) {
            settings.onboardingCompleted = true;
            settings.onboardingStep = '';
            if (uiState.isOnboardingModelSetupRunning) {
                uiState.isOnboardingModelSetupRunning = false;
                uiState.onboardingModelSetupError = '';
                uiState.onboardingModelSkippedWhileDownloading = false;
            }
            stBridge.saveSettingsDebounced();
        }
        if (!canUseLocalTransformers()) {
            cancelOnboardingModelSetup({ clearError: true, clearStrip: true, clearSkipped: true });
        }
        $('#ravenvault_world_director').prop('checked', Boolean(settings.enableWorldDirector));

        updateEpisodicDrawerUi(settings.enableEpisodicMemory);
        syncPluginConnectionUi();
        refreshScopeControls(stBridge.getContext(), { skipPinnedSummary });
        uiHooks.syncAgentFunctionTools?.();
        const modelActive = applyModelStatusToDrawer(data?.modelStatus ?? null, { allowToast: true });
        if (
            modelActive
            && !uiState.isModalIndexingPolling
            && !uiState.modelStatusPollTimer
            && uiState.modelStatusPollInFlightToken === null
        ) {
            scheduleModelStatusPoll({ delayMs: MODEL_STATUS_POLL_MS, allowToast: true });
        }
        if (uiState.serverPluginOutdated && uiState.serverPluginOutdatedMessage) {
            if (!modelActive) {
                setDrawerStatusStrip(uiState.serverPluginOutdatedMessage, 'warning');
            }
        } else if (!preserveStatus && !modelActive) {
            setDrawerStatusStrip('', 'neutral');
        }
        if (toastOnReconnect && wasOffline) {
            if (uiState.serverPluginOutdated && uiState.serverPluginOutdatedMessage) {
                notifyToast('warning', uiState.serverPluginOutdatedMessage);
            } else {
                notifyToast('success', 'RavenVault Server Plugin connected!');
            }
        }
        return true;
    } catch (err) {
        if (refreshSeq !== uiState.statusRefreshSeq) {
            return uiState.serverPluginAvailable;
        }
        uiState.hasCompletedStatusCheck = true;
        uiState.serverPluginAvailable = false;
        uiState.serverPluginVersion = null;
        uiState.serverPluginOutdated = false;
        uiState.serverPluginOutdatedMessage = '';
        const disconnect = classifyPluginDisconnect(lastHttpStatus, lastRawErrorBody);
        let legacyPluginDetected = false;
        if (disconnect.variant === 'nimo_multiplayer') {
            uiState.detectedNimoClient = true;
            uiState.nimoWalkthroughVariant = 'nimo_multiplayer';
        } else if (
            disconnect.variant === 'nimo_branch'
            || Boolean(globalThis.window?.NimoTavern?.framework)
            || uiState.detectedNimoClient
        ) {
            uiState.detectedNimoClient = true;
            uiState.nimoWalkthroughVariant = 'nimo_branch';
        } else {
            // On self-hosted 404 ONLY (never on Nimo Multiplayer 404 or network errors), probe the legacy plugin route.
            if (lastHttpStatus === 404) {
                try {
                    const legacyResp = await fetch(LEGACY_PLUGIN_STATUS_URL, { headers: stBridge.getRequestHeaders() });
                    if (refreshSeq !== uiState.statusRefreshSeq) {
                        return uiState.serverPluginAvailable;
                    }
                    if (legacyResp && legacyResp.status === 200) {
                        legacyPluginDetected = true;
                    }
                } catch {
                    if (refreshSeq !== uiState.statusRefreshSeq) {
                        return uiState.serverPluginAvailable;
                    }
                    // Ignore probe failures and stay on standard disconnected state.
                }
            }
            uiState.nimoWalkthroughVariant = legacyPluginDetected ? 'legacy_plugin' : 'self_hosted';
        }
        if (refreshSeq !== uiState.statusRefreshSeq) {
            return uiState.serverPluginAvailable;
        }
        uiState.serverPluginCapabilities = {
            agentTools: false,
            episodicLedger: false,
            runtime: uiState.detectedNimoClient ? 'nimo' : 'unknown',
            localKestrel: !uiState.detectedNimoClient,
            localTransformers: !uiState.detectedNimoClient,
            externalVaultPaths: !uiState.detectedNimoClient,
            fsWatch: !uiState.detectedNimoClient,
        };
        uiState.serverPluginLastError = legacyPluginDetected
            ? LEGACY_PLUGIN_UPGRADE_NOTICE
            : (err.message || 'HTTP 404');
        syncEmbedderModeSelectUi(settings);
        if (!canUseLocalTransformers()) {
            cancelOnboardingModelSetup({ clearError: true, clearStrip: true, clearSkipped: true });
        }
        $('#ravenvault_world_director').prop('checked', Boolean(settings.enableWorldDirector));

        updateEpisodicDrawerUi(settings.enableEpisodicMemory);
        syncPluginConnectionUi();
        refreshScopeControls(stBridge.getContext(), { skipPinnedSummary });
        uiHooks.syncAgentFunctionTools?.();
        if (uiState.nimoWalkthroughVariant === 'nimo_multiplayer') {
            setDrawerStatusStrip('RavenVault is paused on NimoTavern Multiplayer.', 'neutral');
        } else if (uiState.nimoWalkthroughVariant === 'nimo_branch') {
            setDrawerStatusStrip(err.message, 'warning');
        } else if (uiState.nimoWalkthroughVariant === 'legacy_plugin') {
            setDrawerStatusStrip(LEGACY_PLUGIN_UPGRADE_NOTICE, 'warning');
        } else {
            setDrawerStatusStrip(
                err.message.includes('Server plugin not detected')
                    ? err.message
                    : `Server plugin unavailable (${err.message}). Enable enableServerPlugins in config.yaml.`,
                'error',
            );
        }
        if (toastOnStillMissing) {
            notifyToast(
                'warning',
                uiState.nimoWalkthroughVariant === 'nimo_multiplayer'
                    ? 'Extensions and plugins are disabled on NimoTavern Multiplayer.'
                    : uiState.nimoWalkthroughVariant === 'nimo_branch'
                        ? 'Switch RavenVault to the nimo branch in Manage Extensions and reload the page.'
                        : uiState.nimoWalkthroughVariant === 'legacy_plugin'
                            ? LEGACY_PLUGIN_UPGRADE_NOTICE
                            : 'Server Plugin still not detected. Make sure SillyTavern was restarted with enableServerPlugins: true.',
            );
        }
        return false;
    }
}

export function syncMasterEnabledUi(enabled = Boolean(stBridge.extension_settings?.[EXTENSION_NAME]?.enabled)) {
    const isEnabled = Boolean(enabled);

    const drawerCheckbox = getById('ravenvault_enabled');
    if (drawerCheckbox) {
        drawerCheckbox.checked = isEnabled;
    }

    const modalCheckbox = getById('ravenvault_modal_enabled');
    if (modalCheckbox) {
        modalCheckbox.checked = isEnabled;
    }

    if (stBridge.extension_settings?.[EXTENSION_NAME]) {
        refreshTargetIndicators(stBridge.getContext());
    }

    const wandBadge = getById('ravenvault_wand_badge');
    if (wandBadge) {
        if (!uiState.serverPluginAvailable) {
            const isMp = uiState.nimoWalkthroughVariant === 'nimo_multiplayer';
            const isNimoBranch = uiState.nimoWalkthroughVariant === 'nimo_branch';
            const isLegacyPlugin = uiState.nimoWalkthroughVariant === 'legacy_plugin';
            const offlineTone = isMp ? 'neutral' : 'warn';
            wandBadge.textContent = isMp ? 'PAUSED' : (isLegacyPlugin ? 'UPDATE' : 'SETUP');
            wandBadge.classList?.toggle?.('is-enabled', false);
            wandBadge.classList?.toggle?.('is-setup', !isMp);
            wandBadge.setAttribute?.('data-tone', offlineTone);
            if (wandBadge.dataset) wandBadge.dataset.tone = offlineTone;
            wandBadge.setAttribute?.('aria-pressed', 'false');
            wandBadge.title = isMp
                ? 'RavenVault is paused on NimoTavern Multiplayer'
                : (isNimoBranch
                    ? 'Switch RavenVault to the nimo branch (click for setup guide)'
                    : (isLegacyPlugin
                        ? LEGACY_PLUGIN_UPGRADE_NOTICE
                        : 'Server Plugin setup needed (click for quick walkthrough)'));
            return;
        }
        const liveSettings = stBridge.extension_settings?.[EXTENSION_NAME];
        const charDisabled = isEnabled && Boolean(liveSettings) && isRavenVaultDisabledForContext(getStContext(), liveSettings);
        const tone = isEnabled ? (charDisabled ? 'neutral' : 'ready') : 'neutral';
        wandBadge.textContent = isEnabled ? (charDisabled ? 'CHAR OFF' : 'ON') : 'OFF';
        wandBadge.classList?.toggle?.('is-setup', false);
        wandBadge.classList?.toggle?.('is-enabled', isEnabled && !charDisabled);
        wandBadge.setAttribute?.('data-tone', tone);
        if (wandBadge.dataset) wandBadge.dataset.tone = tone;
        wandBadge.setAttribute?.('aria-pressed', isEnabled ? 'true' : 'false');
        wandBadge.title = !isEnabled
            ? 'RavenVault is OFF (click to enable)'
            : (charDisabled
                ? 'RavenVault is ON globally, but turned off for this character (click to pause globally)'
                : 'RavenVault is ON (click to disable)');
    }
}

uiHooks.closeDrawerBackfillConfirm = closeDrawerBackfillConfirm;

/**
 * RavenVault UI: Drawer & onboarding shared composite molecules (empty state, onboarding, walkthrough, import toolbar, compiler, retrieval preview, changelog modal).
 */
import {
    addClasses,
    append,
    appendTextNode,
    canAppend,
    createActionMap,
    createBadge,
    createButton,
    createCodeCopyRow,
    createDisclosure,
    createEl,
    createFieldRow,
    createFileTrigger,
    createIcon,
    createSectionHeader,
    createStatusLine,
    setAttr,
    setDataset,
    setHiddenFlag,
    setStatusLineState,
    setText,
    toggleClass,
    wrapSelectWithCaret,
} from './atoms.js';
import { isFenceCloseClient, parseFenceOpenClient } from './markdown-client.js';

/**
 * Create a dashed empty-vault guidance card with action buttons.
 */
export function createEmptyStateCard(doc, {
    id = '',
    title = '',
    description = '',
    actions = [],
} = {}) {
    const root = createEl(doc, 'div');
    const actionMap = createActionMap();
    if (!root) {
        return { root: null, titleEl: null, descEl: null, actionsEl: null, actionMap };
    }
    if (id) root.id = id;
    addClasses(root, 'ravenvault-empty-card');

    const titleEl = createEl(doc, 'div');
    if (titleEl) {
        addClasses(titleEl, 'ravenvault-empty-title');
        setText(titleEl, title);
        append(root, titleEl);
    }

    const descEl = createEl(doc, 'p');
    if (descEl) {
        addClasses(descEl, 'ravenvault-empty-desc');
        setText(descEl, description);
        append(root, descEl);
    }

    const actionsEl = createEl(doc, 'div');
    if (actionsEl) {
        addClasses(actionsEl, 'ravenvault-empty-actions');
        for (const action of (Array.isArray(actions) ? actions : [])) {
            if (!action) continue;
            const btn = createButton(doc, {
                id: action.id || '',
                label: action.label || '',
                icon: action.icon || '',
                variant: action.variant || 'secondary',
                tone: action.tone || '',
                size: action.size || 'sm',
                title: action.title || '',
                control: action.control || '',
                disabled: Boolean(action.disabled),
                attrs: action.attrs || {},
                className: action.className || '',
                onClick: action.onClick || null,
            });
            if (btn) {
                append(actionsEl, btn);
                if (action.id) {
                    actionMap[action.id] = btn;
                }
            }
        }
        append(root, actionsEl);
    }

    return { root, titleEl, descEl, actionsEl, actionMap };
}

/**
 * Create the Null-State Onboarding Hero card with 2-column direct import grid
 * and a full-width secondary action.
 */
export function createOnboardingCard(doc, {
    id = 'ravenvault_empty_onboarding',
    title = '',
    description = '',
    actions = [],
    guided = false,
    modelActions = [],
    memoryActions = [],
    finishAction = null,
    onSelectStep = null,
} = {}) {
    const root = createEl(doc, 'div');
    const actionMap = createActionMap();
    if (!root) {
        return {
            root: null,
            titleEl: null,
            descEl: null,
            actionsEl: null,
            actionMap,
            activityEl: null,
            stepperEl: null,
            stepChips: {},
            recBadgeEl: null,
            modelPanelEl: null,
            memoryPanelEl: null,
            finishBtnEl: null,
        };
    }
    if (id) root.id = id;
    addClasses(root, 'ravenvault-card', 'ravenvault-onboarding-hero');

    let stepperEl = null;
    const stepChips = {};
    if (guided) {
        stepperEl = createEl(doc, 'nav');
        if (stepperEl) {
            stepperEl.id = id === 'ravenvault_empty_onboarding'
                ? 'ravenvault_onboarding_stepper'
                : `${id}_stepper`;
            addClasses(stepperEl, 'ravenvault-onboarding-stepper');
            setAttr(stepperEl, 'aria-label', 'Setup progress');
            setHiddenFlag(stepperEl, true);

            const pluginDone = createEl(doc, 'span');
            if (pluginDone) {
                pluginDone.id = id === 'ravenvault_empty_onboarding'
                    ? 'ravenvault_onboarding_step_plugin'
                    : `${id}_step_plugin`;
                addClasses(pluginDone, 'ravenvault-onboarding-step-done');
                setAttr(pluginDone, 'data-step-state', 'done');
                setAttr(pluginDone, 'data-tone', 'ready');
                setAttr(pluginDone, 'aria-label', '1. Plugin (connected)');
                append(pluginDone, createIcon(doc, 'fa-circle-check'));
                const pText = createEl(doc, 'span');
                setText(pText, '1. Plugin');
                append(pluginDone, pText);
                append(stepperEl, pluginDone);
            }

            const stepDefs = [
                { key: 'model', label: '2. Search' },
                { key: 'memory', label: '3. Memory' },
                { key: 'lore', label: '4. Lore' },
            ];
            for (const def of stepDefs) {
                const chip = createButton(doc, {
                    id: id === 'ravenvault_empty_onboarding'
                        ? `ravenvault_onboarding_step_chip_${def.key}`
                        : `${id}_step_chip_${def.key}`,
                    label: def.label,
                    icon: 'fa-circle',
                    variant: 'ghost',
                    size: 'xs',
                    className: 'ravenvault-onboarding-step-chip',
                    attrs: { 'data-step-key': def.key, 'data-step-state': 'upcoming' },
                    onClick: typeof onSelectStep === 'function' ? () => onSelectStep(def.key) : null,
                });
                if (chip) {
                    stepChips[def.key] = chip;
                    append(stepperEl, chip);
                }
            }
            append(root, stepperEl);
        }
    }

    const headerEl = createEl(doc, 'div');
    if (headerEl) {
        addClasses(headerEl, 'ravenvault-onboarding-header');
        append(headerEl, createIcon(doc, 'fa-feather-pointed', 'ravenvault-walkthrough-icon'));
    }

    const titleWrapEl = guided ? createEl(doc, 'div') : null;
    if (titleWrapEl) {
        addClasses(titleWrapEl, 'ravenvault-onboarding-title-wrap');
    }

    const titleEl = createEl(doc, 'div');
    if (titleEl) {
        addClasses(titleEl, 'ravenvault-empty-title');
        if (guided) {
            setAttr(titleEl, 'tabindex', '-1');
        }
        setText(titleEl, title);
    }

    let recBadgeEl = null;
    if (guided) {
        recBadgeEl = createBadge(doc, {
            id: id === 'ravenvault_empty_onboarding'
                ? 'ravenvault_onboarding_rec_badge'
                : `${id}_rec_badge`,
            text: 'Recommended',
            tone: 'accent',
            className: 'ravenvault-onboarding-rec-badge',
        });
        if (recBadgeEl) {
            setHiddenFlag(recBadgeEl, true);
        }
    }

    if (headerEl && canAppend(headerEl)) {
        if (titleWrapEl && canAppend(titleWrapEl)) {
            append(titleWrapEl, titleEl);
            if (recBadgeEl) append(titleWrapEl, recBadgeEl);
            append(headerEl, titleWrapEl);
        } else {
            append(headerEl, titleEl);
        }
        append(root, headerEl);
    } else {
        append(root, titleEl);
    }

    const descEl = createEl(doc, 'p');
    if (descEl) {
        addClasses(descEl, 'ravenvault-empty-desc');
        setText(descEl, description);
        append(root, descEl);
    }

    const activityEl = createStatusLine(doc, {
        id: id === 'ravenvault_empty_onboarding'
            ? 'ravenvault_onboarding_activity'
            : (id ? `${id}_activity` : 'ravenvault_onboarding_activity'),
        strip: true,
        busy: true,
        hidden: true,
    });
    if (activityEl) {
        append(root, activityEl);
    }

    const buildStepPanel = (panelId, stepActions) => {
        const panel = createEl(doc, 'div');
        if (!panel) return null;
        panel.id = panelId;
        addClasses(panel, 'ravenvault-onboarding-step-panel');
        setHiddenFlag(panel, true);
        const row = createEl(doc, 'div');
        if (row) {
            addClasses(row, 'ravenvault-action-row', 'ravenvault-onboarding-step-actions');
        }
        const list = Array.isArray(stepActions) ? stepActions.filter(Boolean) : [];
        for (let i = 0; i < list.length; i += 1) {
            const action = list[i];
            const btn = createButton(doc, {
                id: action.id || '',
                label: action.label || '',
                icon: action.icon || '',
                variant: action.variant || (i === 0 ? 'primary' : 'secondary'),
                tone: action.tone || '',
                size: action.size || 'sm',
                title: action.title || '',
                control: action.control || '',
                disabled: Boolean(action.disabled),
                attrs: action.attrs || {},
                className: action.className || 'textAlignCenter',
                onClick: action.onClick || null,
            });
            if (btn) {
                append(row || panel, btn);
                if (action.id) {
                    actionMap[action.id] = btn;
                }
            }
        }
        if (row && canAppend(panel)) {
            append(panel, row);
        }
        append(root, panel);
        return panel;
    };

    const modelPanelEl = guided
        ? buildStepPanel(
            id === 'ravenvault_empty_onboarding' ? 'ravenvault_onboarding_step_model' : `${id}_step_model`,
            modelActions,
        )
        : null;
    const memoryPanelEl = guided
        ? buildStepPanel(
            id === 'ravenvault_empty_onboarding' ? 'ravenvault_onboarding_step_memory' : `${id}_step_memory`,
            memoryActions,
        )
        : null;

    let finishBtnEl = null;
    const actionsEl = createEl(doc, 'div');
    if (actionsEl) {
        addClasses(actionsEl, 'ravenvault-empty-actions');
        const list = Array.isArray(actions) ? actions.filter(Boolean) : [];
        const gridActions = [];
        const secondaryActions = [];

        for (let i = 0; i < list.length; i += 1) {
            const action = list[i];
            if (action.placement === 'secondary' || action.fullWidth || gridActions.length >= 4) {
                secondaryActions.push(action);
            } else {
                gridActions.push(action);
            }
        }

        if (gridActions.length > 0) {
            const gridEl = createEl(doc, 'div');
            if (gridEl) {
                addClasses(gridEl, 'ravenvault-btn-grid');
            }
            for (let i = 0; i < gridActions.length; i += 1) {
                const action = gridActions[i];
                const btn = createButton(doc, {
                    id: action.id || '',
                    label: action.label || '',
                    icon: action.icon || '',
                    variant: action.variant || (i === 0 ? 'primary' : 'secondary'),
                    tone: action.tone || '',
                    size: action.size || 'sm',
                    title: action.title || '',
                    control: action.control || '',
                    disabled: Boolean(action.disabled),
                    attrs: action.attrs || {},
                    className: action.className || 'textAlignCenter',
                    onClick: action.onClick || null,
                });
                if (btn) {
                    append(gridEl || actionsEl, btn);
                    if (action.id) {
                        actionMap[action.id] = btn;
                    }
                }
            }
            if (gridEl) {
                append(actionsEl, gridEl);
            }
        }

        for (const action of secondaryActions) {
            const btn = createButton(doc, {
                id: action.id || '',
                label: action.label || '',
                icon: action.icon || '',
                variant: action.variant || 'secondary',
                tone: action.tone || '',
                size: action.size || 'sm',
                title: action.title || '',
                control: action.control || '',
                disabled: Boolean(action.disabled),
                attrs: action.attrs || {},
                className: action.className || 'textAlignCenter ravenvault-onboarding-secondary-btn',
                onClick: action.onClick || null,
            });
            if (btn) {
                append(actionsEl, btn);
                if (action.id) {
                    actionMap[action.id] = btn;
                }
            }
        }

        if (guided && finishAction) {
            finishBtnEl = createButton(doc, {
                id: finishAction.id || '',
                label: finishAction.label || 'Skip for Now',
                icon: finishAction.icon || 'fa-check',
                variant: finishAction.variant || 'secondary',
                tone: finishAction.tone || '',
                size: finishAction.size || 'sm',
                title: finishAction.title || '',
                control: finishAction.control || '',
                disabled: Boolean(finishAction.disabled),
                attrs: finishAction.attrs || {},
                className: finishAction.className || 'textAlignCenter ravenvault-onboarding-secondary-btn',
                onClick: finishAction.onClick || null,
            });
            if (finishBtnEl) {
                setHiddenFlag(finishBtnEl, true);
                append(actionsEl, finishBtnEl);
                if (finishAction.id) {
                    actionMap[finishAction.id] = finishBtnEl;
                }
            }
        }

        append(root, actionsEl);
    }

    return {
        root,
        titleEl,
        descEl,
        actionsEl,
        actionMap,
        activityEl,
        stepperEl,
        stepChips,
        recBadgeEl,
        modelPanelEl,
        memoryPanelEl,
        finishBtnEl,
    };
}

/**
 * Format a concise single-line summary for a completed guided Server Plugin install.
 */
export function formatGuidedInstallStatusText(result) {
    const versionSuffix = result?.version ? ` v${result.version}` : '';
    const countSuffix = Number.isFinite(result?.filesWritten) ? ` (${result.filesWritten} files)` : '';
    if (result?.configUpdated) {
        const backupSuffix = result.backupCreated && result.backupFilename
            ? ` (backup: ${result.backupFilename})`
            : '';
        return `Installed RavenVault${versionSuffix}${countSuffix} and enabled Server Plugins in config.yaml${backupSuffix}.`;
    }
    if (result?.configState === 'enabled') {
        return `Installed RavenVault${versionSuffix}${countSuffix}. Server Plugins are already enabled in config.yaml.`;
    }
    return `Installed RavenVault${versionSuffix}${countSuffix}. Complete the remaining steps below.`;
}

/**
 * Shared Composite: 3-step Server Plugin Setup Walkthrough (`mode: 'drawer' | 'modal'`).
 */
export function createWalkthroughView(doc, {
    mode = 'drawer',
    variant = 'self_hosted',
    detail = '',
    ids = {},
    guidedInstallSupported = false,
    installResult = null,
    onCopy = null,
    onRecheck = null,
} = {}) {
    const isModal = mode === 'modal';
    const isNimoMultiplayer = variant === 'nimo_multiplayer';
    const isNimoBranch = variant === 'nimo_branch';
    const isLegacyPlugin = variant === 'legacy_plugin';
    const showGuidedInstall = Boolean(!isNimoMultiplayer && !isNimoBranch && !isLegacyPlugin && guidedInstallSupported);
    const resolvedIds = {
        rootId: isModal ? 'ravenvault_setup_modal' : 'ravenvault_setup_walkthrough',
        statusId: isModal ? 'ravenvault_modal_setup_status' : 'ravenvault_setup_status',
        recheckId: isModal ? 'ravenvault_modal_recheck_btn' : 'ravenvault_recheck_btn',
        guidedBtnId: isModal ? 'ravenvault_modal_guided_install_btn' : 'ravenvault_guided_install_btn',
        guidedConfirmId: isModal ? 'ravenvault_modal_guided_install_confirm' : 'ravenvault_guided_install_confirm',
        ...(ids || {}),
    };

    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            statusEl: null,
            recheckBtn: null,
            copyBtns: [],
            guidedInstallBtn: null,
            guidedInstallConfirmEl: null,
            guidedBoxEl: null,
            stepsListEl: null,
            postInstallListEl: null,
            showPostInstallState: () => false,
            clearPostInstallState: () => {},
        };
    }
    root.id = resolvedIds.rootId;
    addClasses(
        root,
        isModal ? 'ravenvault-setup-modal' : 'ravenvault-card',
        'ravenvault-walkthrough',
    );
    setHiddenFlag(root, !isModal);

    const header = createEl(doc, 'div');
    if (header) {
        addClasses(header, 'ravenvault-walkthrough-header');
        append(header, createIcon(doc, 'fa-feather-pointed', 'ravenvault-walkthrough-icon'));

        const heading = createEl(doc, 'div');
        if (heading) {
            addClasses(heading, 'ravenvault-walkthrough-heading');
            const titleEl = createEl(doc, 'div');
            addClasses(titleEl, 'ravenvault-walkthrough-title');
            setText(
                titleEl,
                isNimoMultiplayer
                    ? 'RavenVault Paused on Multiplayer'
                    : isNimoBranch
                        ? 'Switch RavenVault to the NimoTavern Branch'
                        : isLegacyPlugin
                            ? 'Update RavenVault Server Plugin'
                            : 'Finish Setting Up RavenVault',
            );
            append(heading, titleEl);

            const introEl = createEl(doc, 'small');
            addClasses(introEl, 'ravenvault-hint');
            setText(
                introEl,
                isNimoMultiplayer
                    ? 'Extensions and server plugins are turned off on NimoTavern Multiplayer so every player\u2019s chats stay private. Switch back to your private tavern to use your Markdown vaults.'
                    : isNimoBranch
                        ? 'NimoTavern runs server plugins inside your browser via NimoFramework. Switch this extension to the nimo branch to enable RavenVault.'
                        : isLegacyPlugin
                            ? 'Your SillyTavern server is still running an older RavenVault plugin (st-vault-rag). Existing vaults, indexes, and chat memory migrate automatically once updated.'
                            : (isModal
                                ? 'SillyTavern installed the RavenVault browser UI! Enable the companion Server Plugin so RavenVault can index and search your Markdown vaults locally.'
                                : 'Browser UI is installed! Enable the companion Server Plugin so RavenVault can index your Markdown notes locally.'),
            );
            append(heading, introEl);
            append(header, heading);
        }
        append(root, header);
    }

    let guidedInstallBtn = null;
    let guidedInstallConfirmEl = null;
    let guidedBoxEl = null;
    if (showGuidedInstall) {
        const guidedBox = createEl(doc, 'div');
        if (guidedBox) {
            guidedBoxEl = guidedBox;
            addClasses(guidedBox, 'ravenvault-guided-install');
            const guidedTitle = createEl(doc, 'b');
            if (guidedTitle) {
                setText(guidedTitle, 'Guided Setup (No Terminal Needed)');
                append(guidedBox, guidedTitle);
            }
            const guidedHint = createEl(doc, 'small');
            if (guidedHint) {
                addClasses(guidedHint, 'ravenvault-hint');
                setText(guidedHint, 'Pick your SillyTavern folder on this PC to install the Server Plugin and enable it in config.yaml (with an automatic backup).');
                append(guidedBox, guidedHint);
            }
            const guidedActions = createEl(doc, 'div');
            if (guidedActions) {
                addClasses(guidedActions, 'ravenvault-action-row');
            }
            guidedInstallBtn = createButton(doc, {
                id: resolvedIds.guidedBtnId,
                label: 'Select SillyTavern Folder\u2026',
                icon: 'fa-folder-open',
                variant: 'primary',
                size: 'md',
                className: 'ravenvault-primary-btn',
                title: 'Choose your local SillyTavern root folder (where server.js and plugins.js live) to install the Server Plugin',
            });
            if (guidedActions && canAppend(guidedActions)) {
                append(guidedActions, guidedInstallBtn);
                append(guidedBox, guidedActions);
            } else {
                append(guidedBox, guidedInstallBtn);
            }
            guidedInstallConfirmEl = createEl(doc, 'div');
            if (guidedInstallConfirmEl) {
                guidedInstallConfirmEl.id = resolvedIds.guidedConfirmId;
                addClasses(guidedInstallConfirmEl, 'ravenvault-guided-confirm-slot');
                setHiddenFlag(guidedInstallConfirmEl, true);
                append(guidedBox, guidedInstallConfirmEl);
            }
            const orLabel = createEl(doc, 'small');
            if (orLabel) {
                addClasses(orLabel, 'ravenvault-hint', 'ravenvault-guided-or');
                setText(orLabel, 'Or set it up manually in a terminal:');
                append(guidedBox, orLabel);
            }
            append(root, guidedBox);
        }
    }

    const copyBtns = [];
    const stepsList = !isNimoMultiplayer ? createEl(doc, 'ol') : null;
    if (stepsList) {
        addClasses(stepsList, 'ravenvault-walkthrough-steps');

        const addCodeStep = ({ titleText, parenPrefix, parenCode, parenSuffix, codeText, copyTitle }) => {
            const li = createEl(doc, 'li');
            addClasses(li, 'ravenvault-walkthrough-step');
            const labelRow = createEl(doc, 'div');
            addClasses(labelRow, 'ravenvault-walkthrough-step-label');
            const bold = createEl(doc, 'b');
            setText(bold, titleText);
            append(labelRow, bold);

            const parenSpan = createEl(doc, 'span');
            addClasses(parenSpan, 'ravenvault-hint');
            if (parenCode && canAppend(parenSpan)) {
                if (parenPrefix) {
                    const p1 = createEl(doc, 'span');
                    setText(p1, parenPrefix);
                    append(parenSpan, p1);
                }
                const c = createEl(doc, 'code');
                setText(c, parenCode);
                append(parenSpan, c);
                if (parenSuffix) {
                    const p2 = createEl(doc, 'span');
                    setText(p2, parenSuffix);
                    append(parenSpan, p2);
                }
            } else {
                setText(parenSpan, `${parenPrefix || ''}${parenCode || ''}${parenSuffix || ''}`);
            }
            append(labelRow, parenSpan);
            append(li, labelRow);

            const codeRow = createCodeCopyRow(doc, {
                code: codeText,
                copyText: codeText,
                copyTitle,
                onCopy,
            });
            if (codeRow.copyBtn) {
                copyBtns.push(codeRow.copyBtn);
            }
            append(li, codeRow.root);
            append(stepsList, li);
        };

        if (isNimoBranch) {
            addCodeStep({
                titleText: '1. Switch to the nimo branch',
                parenPrefix: '(in ',
                parenCode: 'Extensions \u2192 Manage Extensions \u2192 RavenVault',
                parenSuffix: ', switch branch to nimo, or reinstall from this URL)',
                codeText: 'https://github.com/cremefriache/RavenVault/tree/nimo',
                copyTitle: 'Copy NimoTavern branch URL',
            });

            const step2 = createEl(doc, 'li');
            addClasses(step2, 'ravenvault-walkthrough-step');
            const step2Label = createEl(doc, 'div');
            addClasses(step2Label, 'ravenvault-walkthrough-step-label');
            const step2Bold = createEl(doc, 'b');
            setText(step2Bold, '2. Reload NimoTavern');
            append(step2Label, step2Bold);
            append(step2, step2Label);

            const step2Desc = createEl(doc, 'small');
            addClasses(step2Desc, 'ravenvault-hint');
            setText(
                step2Desc,
                'Reload the page so NimoFramework starts the browser backend, then click Check Connection below.',
            );
            append(step2, step2Desc);
            append(stepsList, step2);
        } else if (isLegacyPlugin) {
            const step1 = createEl(doc, 'li');
            addClasses(step1, 'ravenvault-walkthrough-step');
            const step1Label = createEl(doc, 'div');
            addClasses(step1Label, 'ravenvault-walkthrough-step-label');
            const step1Bold = createEl(doc, 'b');
            setText(step1Bold, '1. Restart your SillyTavern server');
            append(step1Label, step1Bold);
            append(step1, step1Label);

            const step1Desc = createEl(doc, 'small');
            addClasses(step1Desc, 'ravenvault-hint');
            setText(
                step1Desc,
                'Close and relaunch your SillyTavern server (not just this browser tab), then click Check Connection below. Plugins installed with plugins.js auto-update on startup.',
            );
            append(step1, step1Desc);
            append(stepsList, step1);

            addCodeStep({
                titleText: '2. Still outdated? Update the plugin',
                parenPrefix: '(run from your SillyTavern root folder, then restart your SillyTavern server again)',
                codeText: 'node plugins.js update',
                copyTitle: 'Copy plugin update command',
            });

            addCodeStep({
                titleText: '3. Installed manually into plugins/st-vault-rag?',
                parenPrefix: '(delete old ',
                parenCode: 'plugins/st-vault-rag',
                parenSuffix: ', run this from your SillyTavern root folder, then restart your SillyTavern server)',
                codeText: 'node plugins.js install https://github.com/cremefriache/RavenVault.git',
                copyTitle: 'Copy plugin install command',
            });
        } else {
            addCodeStep({
                titleText: '1. Install the Server Plugin',
                parenPrefix: isModal
                    ? '(run inside your SillyTavern root folder, where server.js & plugins.js live)'
                    : '(from your SillyTavern root folder)',
                codeText: 'node plugins.js install https://github.com/cremefriache/RavenVault.git',
                copyTitle: 'Copy plugin install command',
            });

            const step2 = createEl(doc, 'li');
            addClasses(step2, 'ravenvault-walkthrough-step');
            const step2Label = createEl(doc, 'div');
            addClasses(step2Label, 'ravenvault-walkthrough-step-label');
            const step2Bold = createEl(doc, 'b');
            setText(step2Bold, '2. Enable Server Plugins');
            append(step2Label, step2Bold);

            const step2Meta = createEl(doc, 'span');
            addClasses(step2Meta, 'ravenvault-hint');
            if (canAppend(step2Meta)) {
                const pPre = createEl(doc, 'span');
                setText(pPre, '(in ');
                const pCode = createEl(doc, 'code');
                setText(pCode, 'SillyTavern/config.yaml');
                const pPost = createEl(doc, 'span');
                setText(pPost, ')');
                append(step2Meta, pPre);
                append(step2Meta, pCode);
                append(step2Meta, pPost);
            } else {
                setText(step2Meta, '(in SillyTavern/config.yaml)');
            }
            append(step2Label, step2Meta);
            append(step2, step2Label);

            const step2Desc = createEl(doc, 'small');
            addClasses(step2Desc, 'ravenvault-hint');
            if (canAppend(step2Desc)) {
                const d1 = createEl(doc, 'span');
                setText(d1, 'Find ');
                const dCodeEntry = createEl(doc, 'code');
                setText(dCodeEntry, 'enableServerPlugins: false');
                const d2 = createEl(doc, 'span');
                setText(d2, ' near the bottom and change ');
                const dCodeFalse = createEl(doc, 'code');
                setText(dCodeFalse, 'false');
                const d3 = createEl(doc, 'span');
                setText(d3, ' to ');
                const dCodeTrue = createEl(doc, 'code');
                setText(dCodeTrue, 'true');
                const d4 = createEl(doc, 'span');
                setText(d4, ' (or add ');
                const dCodeLine = createEl(doc, 'code');
                setText(dCodeLine, 'enableServerPlugins: true');
                const d5 = createEl(doc, 'span');
                setText(d5, ' if missing).');
                append(step2Desc, d1);
                append(step2Desc, dCodeEntry);
                append(step2Desc, d2);
                append(step2Desc, dCodeFalse);
                append(step2Desc, d3);
                append(step2Desc, dCodeTrue);
                append(step2Desc, d4);
                append(step2Desc, dCodeLine);
                append(step2Desc, d5);
            } else {
                setText(
                    step2Desc,
                    'Find enableServerPlugins: false near the bottom and change false to true (or add enableServerPlugins: true if missing).',
                );
            }
            append(step2, step2Desc);
            append(stepsList, step2);

            const step3 = createEl(doc, 'li');
            addClasses(step3, 'ravenvault-walkthrough-step');
            const step3Label = createEl(doc, 'div');
            addClasses(step3Label, 'ravenvault-walkthrough-step-label');
            const step3Bold = createEl(doc, 'b');
            setText(step3Bold, '3. Restart your SillyTavern server');
            append(step3Label, step3Bold);

            const step3Meta = createEl(doc, 'span');
            addClasses(step3Meta, 'ravenvault-hint');
            if (canAppend(step3Meta)) {
                const pPre = createEl(doc, 'span');
                setText(pPre, '(requires ');
                const pCode = createEl(doc, 'code');
                setText(pCode, 'Node.js v22.5+');
                const pPost = createEl(doc, 'span');
                setText(pPost, isModal ? ' for built-in SQLite)' : ')');
                append(step3Meta, pPre);
                append(step3Meta, pCode);
                append(step3Meta, pPost);
            } else {
                setText(step3Meta, isModal ? '(requires Node.js v22.5+ for built-in SQLite)' : '(requires Node.js v22.5+)');
            }
            append(step3Label, step3Meta);
            append(step3, step3Label);

            const recheckLabel = isModal ? 'Check Connection & Open RavenVault' : 'Check Connection';
            const step3Desc = createEl(doc, 'small');
            addClasses(step3Desc, 'ravenvault-hint');
            if (canAppend(step3Desc)) {
                const s1 = createEl(doc, 'span');
                setText(s1, 'Restart ');
                const sCode = createEl(doc, 'code');
                setText(sCode, 'node server.js');
                const s2 = createEl(doc, 'span');
                setText(s2, ', then click ');
                const sBold = createEl(doc, 'b');
                setText(sBold, recheckLabel);
                const s3 = createEl(doc, 'span');
                setText(s3, isModal ? ' below.' : ' below to unlock RavenVault.');
                append(step3Desc, s1);
                append(step3Desc, sCode);
                append(step3Desc, s2);
                append(step3Desc, sBold);
                append(step3Desc, s3);
            } else {
                setText(
                    step3Desc,
                    isModal
                        ? `Restart node server.js, then click ${recheckLabel} below.`
                        : `Restart node server.js, then click ${recheckLabel} below to unlock RavenVault.`,
                );
            }
            append(step3, step3Desc);
            append(stepsList, step3);
        }

        append(root, stepsList);
    }

    const cleanDetail = String(detail ?? '').trim();
    const defaultStatusText = isNimoMultiplayer
        ? (cleanDetail || 'RavenVault is paused on NimoTavern Multiplayer.')
        : isNimoBranch
            ? (cleanDetail || 'NimoFramework backend not loaded yet. Switch to the nimo branch and reload.')
            : isLegacyPlugin
                ? (cleanDetail || 'Legacy companion plugin (st-vault-rag) detected \u2014 restart your SillyTavern server to update to ravenvault.')
                : (isModal
                    ? 'Waiting for RavenVault Server Plugin...'
                    : 'Server Plugin not detected yet. Complete the 3 steps above and click Check Connection.');

    const statusEl = createStatusLine(doc, {
        id: resolvedIds.statusId,
        text: defaultStatusText,
        tone: isNimoMultiplayer ? 'neutral' : 'warn',
        state: isNimoMultiplayer ? 'neutral' : 'warning',
    });
    append(root, statusEl);

    // Post-install checklist sits directly under statusEl so no DOM reparenting is needed.
    const postInstallListEl = !isNimoMultiplayer ? createEl(doc, 'ol') : null;
    if (postInstallListEl) {
        addClasses(postInstallListEl, 'ravenvault-walkthrough-steps');
        setHiddenFlag(postInstallListEl, true);
        append(root, postInstallListEl);
    }

    const actionRow = createEl(doc, 'div');
    if (actionRow) {
        addClasses(actionRow, 'ravenvault-action-row');
    }
    const recheckBtn = createButton(doc, {
        id: resolvedIds.recheckId,
        label: isModal ? 'Check Connection & Open RavenVault' : 'Check Connection',
        icon: 'fa-plug-circle-check',
        variant: showGuidedInstall ? 'secondary' : 'primary',
        size: 'md',
        className: showGuidedInstall ? 'ravenvault-secondary-btn' : 'ravenvault-primary-btn',
        title: isNimoMultiplayer
            ? 'Check if you have returned to your private tavern'
            : (isNimoBranch
                ? 'Check if the NimoFramework backend is now loaded'
                : 'Check if the RavenVault Server Plugin is now online'),
        onClick: typeof onRecheck === 'function' ? onRecheck : null,
    });
    if (actionRow && canAppend(actionRow)) {
        append(actionRow, recheckBtn);
        append(root, actionRow);
    } else {
        append(root, recheckBtn);
    }

    const appendInlineParts = (parent, parts) => {
        if (!parent) return;
        if (canAppend(parent)) {
            for (const part of parts) {
                const node = createEl(doc, part.code ? 'code' : 'span');
                setText(node, part.text);
                append(parent, node);
            }
        } else {
            setText(parent, parts.map(p => p.text).join(''));
        }
    };

    const clearPostInstallChildren = () => {
        if (!postInstallListEl) return;
        if (typeof postInstallListEl.replaceChildren === 'function') {
            postInstallListEl.replaceChildren();
        } else if (Array.isArray(postInstallListEl.children)) {
            postInstallListEl.children.length = 0;
        }
    };

    const applyBtnVariant = (btn, variant) => {
        if (!btn) return;
        setAttr(btn, 'data-variant', variant);
        setDataset(btn, 'variant', variant);
        toggleClass(btn, 'ravenvault-primary-btn', variant === 'primary');
        toggleClass(btn, 'ravenvault-secondary-btn', variant === 'secondary');
    };

    const showPostInstallState = result => {
        if (!result || isNimoMultiplayer) return false;
        const configDone = Boolean(result.configUpdated || result.configState === 'enabled');
        const installState = configDone ? 'restart_required' : 'needs_config';
        if (guidedBoxEl) setHiddenFlag(guidedBoxEl, true);
        if (stepsList) setHiddenFlag(stepsList, true);
        clearPostInstallChildren();

        if (postInstallListEl) {
            const addStep = (titleText, metaParts, descParts) => {
                const li = createEl(doc, 'li');
                if (!li) return;
                addClasses(li, 'ravenvault-walkthrough-step');
                const labelRow = createEl(doc, 'div');
                if (labelRow) {
                    addClasses(labelRow, 'ravenvault-walkthrough-step-label');
                    const bold = createEl(doc, 'b');
                    setText(bold, titleText);
                    append(labelRow, bold);
                    if (metaParts?.length) {
                        const meta = createEl(doc, 'span');
                        addClasses(meta, 'ravenvault-hint');
                        appendInlineParts(meta, metaParts);
                        append(labelRow, meta);
                    }
                    append(li, labelRow);
                }
                if (descParts?.length) {
                    const desc = createEl(doc, 'small');
                    addClasses(desc, 'ravenvault-hint');
                    appendInlineParts(desc, descParts);
                    append(li, desc);
                }
                append(postInstallListEl, li);
            };

            let nextNum = 1;
            if (!configDone) {
                if (result.configState === 'missing_file') {
                    addStep(
                        `${nextNum}. Enable Server Plugins`,
                        [{ text: '(in your active ' }, { text: 'config.yaml', code: true }, { text: ')' }],
                        [
                            { text: 'No root ' },
                            { text: 'config.yaml', code: true },
                            { text: ' was found. If using ' },
                            { text: '--global', code: true },
                            { text: ' or ' },
                            { text: '--configPath', code: true },
                            { text: ', change ' },
                            { text: 'enableServerPlugins: false', code: true },
                            { text: ' to ' },
                            { text: 'true', code: true },
                            { text: ' there (or add ' },
                            { text: 'enableServerPlugins: true', code: true },
                            { text: ' if missing).' },
                        ],
                    );
                } else if (result.configState === 'ambiguous') {
                    addStep(
                        `${nextNum}. Enable Server Plugins`,
                        [{ text: '(in ' }, { text: 'SillyTavern/config.yaml', code: true }, { text: ')' }],
                        [
                            { text: 'config.yaml', code: true },
                            { text: ' was left unchanged for safety (duplicate, quoted, non-boolean, or multi-document YAML). Set ' },
                            { text: 'enableServerPlugins: true', code: true },
                            { text: ' once at the top level.' },
                        ],
                    );
                } else {
                    addStep(
                        `${nextNum}. Enable Server Plugins`,
                        [{ text: '(in your active ' }, { text: 'config.yaml', code: true }, { text: ')' }],
                        [
                            { text: 'Find ' },
                            { text: 'enableServerPlugins: false', code: true },
                            { text: ' near the bottom and change ' },
                            { text: 'false', code: true },
                            { text: ' to ' },
                            { text: 'true', code: true },
                            { text: ' (or add ' },
                            { text: 'enableServerPlugins: true', code: true },
                            { text: ' if missing).' },
                        ],
                    );
                }
                nextNum += 1;
            }

            const recheckLabel = isModal ? 'Check Connection & Open RavenVault' : 'Check Connection';
            addStep(
                `${nextNum}. Restart your SillyTavern server`,
                [
                    { text: '(requires ' },
                    { text: 'Node.js v22.5+', code: true },
                    { text: isModal ? ' for built-in SQLite)' : ')' },
                ],
                [
                    { text: 'Restart ' },
                    { text: 'node server.js', code: true },
                    { text: `, then click ${recheckLabel} below.` },
                ],
            );
            nextNum += 1;

            if (result.hasLegacyPlugin) {
                addStep(
                    `${nextNum}. Remove legacy plugin`,
                    [{ text: '(if still present)' }],
                    [
                        { text: 'Delete old ' },
                        { text: 'plugins/st-vault-rag', code: true },
                        { text: ' so it cannot conflict with RavenVault.' },
                    ],
                );
            }
            setHiddenFlag(postInstallListEl, false);
        }

        setAttr(root, 'data-install-state', installState);
        setDataset(root, 'installState', installState);
        applyBtnVariant(guidedInstallBtn, 'secondary');
        applyBtnVariant(recheckBtn, 'primary');
        return true;
    };

    const clearPostInstallState = () => {
        if (guidedBoxEl) setHiddenFlag(guidedBoxEl, false);
        if (stepsList) setHiddenFlag(stepsList, false);
        if (postInstallListEl) {
            clearPostInstallChildren();
            setHiddenFlag(postInstallListEl, true);
        }
        root.removeAttribute?.('data-install-state');
        if (root.dataset) {
            delete root.dataset.installState;
        }
        applyBtnVariant(guidedInstallBtn, 'primary');
        applyBtnVariant(recheckBtn, showGuidedInstall ? 'secondary' : 'primary');
        setStatusLineState(statusEl, defaultStatusText, {
            tone: isNimoMultiplayer ? 'neutral' : 'warn',
            state: isNimoMultiplayer ? 'neutral' : 'warning',
            hideWhenEmpty: false,
        });
    };

    if (installResult && showPostInstallState(installResult)) {
        setStatusLineState(statusEl, formatGuidedInstallStatusText(installResult), {
            tone: 'ready',
            state: 'success',
            hideWhenEmpty: false,
        });
    }

    return {
        root,
        statusEl,
        recheckBtn,
        copyBtns,
        guidedInstallBtn,
        guidedInstallConfirmEl,
        guidedBoxEl,
        stepsListEl: stepsList,
        postInstallListEl,
        showPostInstallState,
        clearPostInstallState,
    };
}

/**
 * Shared Composite: Direct Import Toolbar (no AI calls; `layout: 'grid' | 'bar'`).
 */
export function createImportToolbar(doc, {
    layout = 'grid',
    ids = {},
    hintId = '',
    targetText = '',
} = {}) {
    const isBar = layout === 'bar';
    const resolvedIds = isBar
        ? {
            rootId: 'ravenvault_modal_import_bar',
            mdId: 'ravenvault_modal_import_md',
            folderId: 'ravenvault_modal_import_folder',
            lorebookId: 'ravenvault_modal_import_lorebook',
            activeWiId: 'ravenvault_modal_import_active_wi',
            ...(ids || {}),
        }
        : {
            rootId: '',
            mdId: 'ravenvault_import_md',
            folderId: 'ravenvault_import_folder',
            lorebookId: 'ravenvault_import_lorebook',
            activeWiId: 'ravenvault_import_active_wi',
            hintId: hintId || 'ravenvault_drawer_import_target',
            ...(ids || {}),
        };

    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            hintEl: null,
            mdInput: null,
            folderInput: null,
            lorebookInput: null,
            activeWiBtn: null,
            triggers: {},
        };
    }
    if (resolvedIds.rootId) {
        root.id = resolvedIds.rootId;
    }

    let hintEl = null;
    let controlsContainer = root;
    if (isBar) {
        addClasses(root, 'ravenvault-import-bar');
        const labelSpan = createEl(doc, 'span');
        addClasses(labelSpan, 'ravenvault-import-label');
        setText(labelSpan, 'Direct Import (No AI calls):');
        append(root, labelSpan);
    } else {
        addClasses(root, 'ravenvault-subsection');
        const header = createSectionHeader(doc, {
            title: 'Import & Add Lore',
            hint: targetText || 'Importing into: default',
            hintId: resolvedIds.hintId,
        });
        hintEl = header.hintEl;
        append(root, header.root);
        controlsContainer = createEl(doc, 'div');
        addClasses(controlsContainer, 'ravenvault-btn-grid');
        append(root, controlsContainer);
    }

    const triggerSize = isBar ? 'xs' : 'sm';
    const triggerClass = isBar ? '' : 'textAlignCenter';

    const mdTrigger = createFileTrigger(doc, {
        inputId: resolvedIds.mdId,
        label: isBar ? 'Import Notes / .txt' : 'Import Notes & Docs',
        icon: 'fa-file-import',
        accept: '.md,.markdown,.txt,.pdf,.docx,.epub',
        multiple: true,
        variant: 'secondary',
        size: triggerSize,
        className: triggerClass,
        title: isBar
            ? 'Import one or more .md, .txt, .pdf, .docx, or .epub files directly into the selected vault (instant, no AI calls)'
            : 'Import one or more .md, .txt, .pdf, .docx, or .epub files directly into the active vault (instant, no AI calls)',
    });
    append(controlsContainer, mdTrigger.labelEl);
    append(controlsContainer, mdTrigger.inputEl);

    const folderTrigger = createFileTrigger(doc, {
        inputId: resolvedIds.folderId,
        label: isBar ? 'Import Folder' : 'Import Markdown Folder',
        icon: 'fa-folder-open',
        multiple: true,
        directory: true,
        variant: 'secondary',
        size: triggerSize,
        className: triggerClass,
        title: isBar
            ? 'Import a Markdown or Obsidian world lore folder (.md and .txt) into the selected vault'
            : 'Import a Markdown or Obsidian world lore folder (.md and .txt) while preserving subfolders',
    });
    append(controlsContainer, folderTrigger.labelEl);
    append(controlsContainer, folderTrigger.inputEl);

    const lorebookTrigger = createFileTrigger(doc, {
        inputId: resolvedIds.lorebookId,
        label: isBar ? 'Import Lorebook' : 'Import Lorebook .json',
        icon: 'fa-book',
        accept: '.json',
        multiple: true,
        variant: 'secondary',
        size: triggerSize,
        className: triggerClass,
        title: isBar
            ? 'Import one or more SillyTavern Lorebook .json files into the selected vault (instant, no AI calls)'
            : 'Convert one or more SillyTavern Lorebook .json files into cross-linked Markdown notes (instant, no AI calls)',
    });
    append(controlsContainer, lorebookTrigger.labelEl);
    append(controlsContainer, lorebookTrigger.inputEl);

    const activeWiBtn = createButton(doc, {
        id: resolvedIds.activeWiId,
        label: 'Import Character World Info',
        icon: 'fa-book-atlas',
        variant: 'secondary',
        size: triggerSize,
        className: triggerClass,
        title: isBar
            ? "Import active character's bound World Info or Character Book into the selected vault"
            : "Import Active Character's Bound World Info or Character Book",
    });
    append(controlsContainer, activeWiBtn);

    const activityEl = isBar
        ? null
        : createStatusLine(doc, {
            id: resolvedIds.activityId || 'ravenvault_drawer_import_activity',
            strip: true,
            busy: true,
            hidden: true,
        });
    if (activityEl) {
        append(root, activityEl);
    }

    return {
        root,
        hintEl,
        mdInput: mdTrigger.inputEl,
        folderInput: folderTrigger.inputEl,
        lorebookInput: lorebookTrigger.inputEl,
        activeWiBtn,
        activityEl,
        triggers: {
            md: mdTrigger,
            folder: folderTrigger,
            lorebook: lorebookTrigger,
        },
    };
}

/**
 * Shared Composite: Optional AI Wiki Compiler (`layout: 'card' | 'disclosure' | 'tray'`).
 */
export function createCompilerSection(doc, {
    layout = 'card',
    inline = false,
    showTitle = true,
    ids = {},
    defaultApiUrl = 'http://127.0.0.1:5001/v1',
} = {}) {
    const isDisclosure = layout === 'disclosure';
    const isTray = layout === 'tray';
    const isModalLayout = isDisclosure || isTray;
    const resolvedIds = isModalLayout
        ? {
            rootId: 'ravenvault_modal_compiler_details',
            summaryId: 'ravenvault_modal_compiler_summary',
            sourceId: 'ravenvault_modal_compiler_source',
            customBoxId: 'ravenvault_modal_compiler_custom_box',
            urlId: 'ravenvault_modal_compiler_api_url',
            testBtnId: 'ravenvault_modal_test_compiler_btn',
            statusId: 'ravenvault_modal_compiler_status',
            compileLabelId: 'ravenvault_modal_compile_doc_label',
            compileInputId: 'ravenvault_modal_compile_doc',
            cancelBtnId: 'ravenvault_modal_cancel_compile_btn',
            compileActiveNoteBtnId: 'ravenvault_modal_compile_active_note_btn',
            mergeTargetId: 'ravenvault_modal_merge_target',
            mergeNoteBtnId: 'ravenvault_modal_merge_note_btn',
            ...(ids || {}),
        }
        : {
            rootId: 'ravenvault_compiler_card',
            sourceId: 'ravenvault_compiler_source',
            customBoxId: 'ravenvault_compiler_custom_box',
            urlId: 'ravenvault_compiler_api_url',
            testBtnId: 'ravenvault_test_compiler_btn',
            statusId: 'ravenvault_compiler_status',
            compileLabelId: 'ravenvault_compile_doc_label',
            compileInputId: 'ravenvault_compile_doc',
            cancelBtnId: 'ravenvault_cancel_compile_btn',
            ...(ids || {}),
        };

    let root = null;
    let detailsEl = null;
    let summaryEl = null;
    let bodyEl = null;

    if (isDisclosure) {
        const disclosure = createDisclosure(doc, {
            id: resolvedIds.rootId,
            summaryId: resolvedIds.summaryId,
            summary: 'AI Wiki Builder',
            tag: 'Import, Split & Merge',
            open: false,
            inline: Boolean(inline),
            className: 'ravenvault-modal-compiler',
            bodyClassName: 'ravenvault-modal-compiler-body',
        });
        root = disclosure.root;
        detailsEl = disclosure.root;
        summaryEl = disclosure.summaryEl;
        bodyEl = disclosure.bodyEl || root;
    } else if (isTray) {
        summaryEl = createButton(doc, {
            id: resolvedIds.summaryId,
            label: 'AI Wiki Builder',
            icon: 'fa-wand-magic-sparkles',
            variant: 'ghost',
            size: 'xs',
            className: 'ravenvault-modal-tool-btn',
            title: 'AI Wiki Builder — import, split & merge documents into cross-linked wiki pages',
            attrs: {
                'aria-expanded': 'false',
                'aria-controls': resolvedIds.rootId,
            },
        });
        root = createEl(doc, 'div');
        if (root) {
            root.id = resolvedIds.rootId;
            addClasses(root, 'ravenvault-modal-compiler', 'ravenvault-modal-tool-tray');
            setAttr(root, 'role', 'region');
            setAttr(root, 'aria-labelledby', resolvedIds.summaryId);
            setHiddenFlag(root, true);
            bodyEl = createEl(doc, 'div');
            if (bodyEl) {
                addClasses(bodyEl, 'ravenvault-modal-compiler-body');
                append(root, bodyEl);
            } else {
                bodyEl = root;
            }
        }
        detailsEl = root;
    } else {
        root = createEl(doc, 'div');
        if (root) {
            root.id = resolvedIds.rootId;
            addClasses(root, 'ravenvault-subsection');
        }
        bodyEl = root;
    }

    if (!root) {
        return {
            root: null,
            detailsEl: null,
            summaryEl: null,
            sourceEl: null,
            customBoxEl: null,
            urlEl: null,
            testBtnEl: null,
            statusEl: null,
            compileLabelEl: null,
            compileInputEl: null,
            compileTrigger: null,
            cancelBtnEl: null,
            compileActiveNoteBtnEl: null,
            mergeTargetEl: null,
            mergeNoteBtnEl: null,
        };
    }

    if (isModalLayout || !showTitle) {
        const hintEl = createEl(doc, 'small');
        addClasses(hintEl, 'ravenvault-hint');
        setText(
            hintEl,
            isModalLayout
                ? 'Use an AI model to turn raw documents or open notes into cross-linked wiki pages, or merge notes together.'
                : 'Use an AI model to turn raw lore documents into cross-linked wiki pages. Direct imports above work instantly with no AI calls.',
        );
        append(bodyEl, hintEl);
    } else {
        const header = createSectionHeader(doc, {
            title: 'AI Wiki Builder',
            hint: 'Use an AI model to turn raw lore documents into cross-linked wiki pages. Direct imports above work instantly with no AI calls.',
        });
        append(bodyEl, header.root);
    }

    const sourceEl = createEl(doc, 'select');
    if (sourceEl) {
        sourceEl.id = resolvedIds.sourceId;
        addClasses(sourceEl, 'text_pole');
        const optActive = createEl(doc, 'option');
        if (optActive) {
            optActive.value = 'st_active';
            setText(optActive, 'SillyTavern Active API');
            append(sourceEl, optActive);
        }
        const optCustom = createEl(doc, 'option');
        if (optCustom) {
            optCustom.value = 'custom';
            setText(optCustom, 'Custom OpenAI-Compatible /v1 Endpoint');
            append(sourceEl, optCustom);
        }
        sourceEl.value = 'st_active';
    }

    const sourceRow = createFieldRow(doc, {
        label: 'Compiler LLM:',
        forId: resolvedIds.sourceId,
        controlNode: wrapSelectWithCaret(doc, sourceEl),
        className: isModalLayout ? 'ravenvault-modal-compiler-row' : '',
        title: "Choose between SillyTavern's currently connected LLM API or a custom OpenAI-compatible /v1 endpoint.",
    });
    append(bodyEl, sourceRow.root);

    const customBoxEl = createEl(doc, 'div');
    if (customBoxEl) {
        customBoxEl.id = resolvedIds.customBoxId;
        addClasses(customBoxEl, 'ravenvault-subpanel', 'flex-container', 'flexFlowColumn', 'gap5px');
        setHiddenFlag(customBoxEl, true);
    }

    const urlEl = createEl(doc, 'input');
    if (urlEl) {
        urlEl.id = resolvedIds.urlId;
        setAttr(urlEl, 'type', 'text');
        if ('type' in urlEl) urlEl.type = 'text';
        addClasses(urlEl, 'text_pole');
        if ('placeholder' in urlEl) urlEl.placeholder = defaultApiUrl;
        setAttr(urlEl, 'placeholder', defaultApiUrl);
        urlEl.value = defaultApiUrl;
    }

    const testBtnEl = createButton(doc, {
        id: resolvedIds.testBtnId,
        label: 'Test Compiler',
        icon: 'fa-plug-circle-check',
        variant: 'secondary',
        size: isModalLayout ? 'xs' : 'sm',
        className: isModalLayout ? '' : 'flex1 textAlignCenter',
    });

    if (isModalLayout) {
        const customRow = createFieldRow(doc, {
            label: 'Compiler LLM URL:',
            forId: resolvedIds.urlId,
            controlNode: urlEl,
            className: 'ravenvault-modal-compiler-row',
        });
        append(customRow.root, testBtnEl);
        append(customBoxEl, customRow.root);
    } else {
        const urlRow = createFieldRow(doc, {
            label: 'Compiler LLM URL:',
            forId: resolvedIds.urlId,
            controlNode: urlEl,
            title: "OpenAI-compatible /v1 endpoint used only by 'AI Wiki Builder' (e.g. KoboldCpp :5001/v1, Ollama :11434/v1, LM Studio :1234/v1).",
        });
        append(customBoxEl, urlRow.root);
        const btnWrap = createEl(doc, 'div');
        addClasses(btnWrap, 'flex-container', 'gap5px');
        append(btnWrap, testBtnEl);
        append(customBoxEl, btnWrap);
    }
    append(bodyEl, customBoxEl);

    const disconnectedMessage = "Disconnected \u2014 connect an LLM in SillyTavern's API panel to enable";
    const statusEl = createStatusLine(doc, {
        id: resolvedIds.statusId,
        text: disconnectedMessage,
        tone: 'warn',
        state: 'warning',
    });

    const compileTrigger = createFileTrigger(doc, {
        inputId: resolvedIds.compileInputId,
        labelId: resolvedIds.compileLabelId,
        label: 'AI Import & Split Doc',
        icon: 'fa-wand-magic-sparkles',
        accept: '.txt,.md,.pdf,.docx,.epub',
        multiple: true,
        variant: 'secondary',
        size: isModalLayout ? 'xs' : 'sm',
        disabled: true,
        className: isModalLayout ? 'ravenvault-compile-btn' : 'textAlignCenter ravenvault-compile-btn',
        title: 'Upload one or more raw documents to your selected Compiler LLM to generate cross-linked wiki pages',
    });

    const cancelBtnEl = createButton(doc, {
        id: resolvedIds.cancelBtnId,
        label: isModalLayout ? 'Cancel' : 'Cancel Compilation',
        icon: 'fa-ban',
        variant: 'destructive',
        size: isModalLayout ? 'xs' : 'sm',
        className: isModalLayout ? 'ravenvault-danger-btn' : 'textAlignCenter ravenvault-danger-btn',
        title: 'Abort the currently running AI Wiki Builder operation',
    });
    setHiddenFlag(cancelBtnEl, true);

    let compileActiveNoteBtnEl = null;
    let mergeTargetEl = null;
    let mergeNoteBtnEl = null;
    if (isModalLayout) {
        compileActiveNoteBtnEl = createButton(doc, {
            id: resolvedIds.compileActiveNoteBtnId,
            label: 'AI Split Open Note',
            icon: 'fa-sitemap',
            variant: 'secondary',
            size: 'xs',
            disabled: true,
            className: 'ravenvault-compile-btn ravenvault-btn-disabled is-disabled',
            attrs: { 'aria-disabled': 'true' },
            title: 'Select an existing note on the left to split it into cross-linked wiki pages (mutes the original note on completion)',
        });
        const compileRow = createEl(doc, 'div');
        addClasses(compileRow, 'ravenvault-modal-compiler-row');
        append(compileRow, compileTrigger.labelEl);
        append(compileRow, compileTrigger.inputEl);
        append(compileRow, compileActiveNoteBtnEl);
        append(compileRow, cancelBtnEl);
        append(bodyEl, compileRow);

        mergeTargetEl = createEl(doc, 'select');
        if (mergeTargetEl) {
            mergeTargetEl.id = resolvedIds.mergeTargetId;
            setAttr(mergeTargetEl, 'name', 'merge_target');
            addClasses(mergeTargetEl, 'text_pole', 'is-disabled');
            if ('disabled' in mergeTargetEl) {
                mergeTargetEl.disabled = true;
            }
            setAttr(mergeTargetEl, 'aria-disabled', 'true');
            const placeholderOpt = createEl(doc, 'option');
            if (placeholderOpt) {
                placeholderOpt.value = '';
                setText(placeholderOpt, '(Select target note...)');
                append(mergeTargetEl, placeholderOpt);
            }
            mergeTargetEl.value = '';
        }

        const mergeRow = createFieldRow(doc, {
            label: 'Merge open note into:',
            forId: resolvedIds.mergeTargetId,
            controlNode: wrapSelectWithCaret(doc, mergeTargetEl),
            className: 'ravenvault-modal-compiler-row ravenvault-modal-merge-row',
        });
        mergeRow.setDisabled(true);

        mergeNoteBtnEl = createButton(doc, {
            id: resolvedIds.mergeNoteBtnId,
            label: 'AI Merge Into Target',
            icon: 'fa-code-merge',
            variant: 'secondary',
            size: 'xs',
            disabled: true,
            className: 'ravenvault-compile-btn ravenvault-btn-disabled is-disabled',
            attrs: { 'aria-disabled': 'true' },
            title: 'Select an existing note on the left and pick a target note to consolidate both notes with AI',
        });
        append(mergeRow.root, mergeNoteBtnEl);
        append(bodyEl, mergeRow.root);
        append(bodyEl, statusEl);
    } else {
        append(bodyEl, statusEl);
        append(bodyEl, compileTrigger.labelEl);
        append(bodyEl, compileTrigger.inputEl);
        append(bodyEl, cancelBtnEl);
    }

    return {
        root,
        detailsEl,
        summaryEl,
        sourceEl,
        customBoxEl,
        urlEl,
        testBtnEl,
        statusEl,
        compileLabelEl: compileTrigger.labelEl,
        compileInputEl: compileTrigger.inputEl,
        compileTrigger,
        cancelBtnEl,
        compileActiveNoteBtnEl,
        mergeTargetEl,
        mergeNoteBtnEl,
    };
}

/**
 * Shared Composite: Readonly retrieved lore preview `<textarea>` (optionally boxed).
 */
export function createRetrievalPreview(doc, {
    id = '',
    boxId = '',
    boxClassName = 'ravenvault-modal-preview-box',
    hidden = false,
    rows = 3,
    placeholder = 'Last retrieved lore preview will appear here...',
    ariaLabel = 'Last retrieved lore preview',
    className = '',
} = {}) {
    const textareaEl = createEl(doc, 'textarea');
    if (textareaEl) {
        if (id) textareaEl.id = id;
        addClasses(textareaEl, 'text_pole', 'ravenvault-preview', className);
        if ('rows' in textareaEl) textareaEl.rows = rows;
        setAttr(textareaEl, 'rows', rows);
        if ('readOnly' in textareaEl) textareaEl.readOnly = true;
        setAttr(textareaEl, 'readonly', '');
        setAttr(textareaEl, 'aria-label', ariaLabel);
        if ('placeholder' in textareaEl) textareaEl.placeholder = placeholder;
        setAttr(textareaEl, 'placeholder', placeholder);
    }

    if (boxId) {
        const boxEl = createEl(doc, 'div');
        if (boxEl) {
            boxEl.id = boxId;
            addClasses(boxEl, boxClassName || 'ravenvault-modal-preview-box');
            if (hidden) {
                setHiddenFlag(boxEl, true);
            }
            append(boxEl, textareaEl);
        }
        return { root: boxEl, textareaEl };
    }

    return { root: textareaEl, textareaEl };
}

function findMatchingCodeSpanClose(str, startIdx, tickLen) {
    let j = startIdx + tickLen;
    while (j < str.length) {
        if (str[j] === '`') {
            let run = 0;
            while (j + run < str.length && str[j + run] === '`') run += 1;
            if (run === tickLen) return j;
            j += run;
            continue;
        }
        j += 1;
    }
    return -1;
}

function skipChangelogCodeSpan(str, startIdx) {
    let tickLen = 0;
    while (startIdx + tickLen < str.length && str[startIdx + tickLen] === '`') {
        tickLen += 1;
    }
    if (tickLen === 0) return startIdx;
    const closeIdx = findMatchingCodeSpanClose(str, startIdx, tickLen);
    return closeIdx >= 0 ? closeIdx + tickLen : startIdx + tickLen;
}

function findClosingDoubleAsterisk(str, fromIdx) {
    let j = fromIdx;
    while (j + 1 < str.length) {
        if (str[j] === '`') {
            j = skipChangelogCodeSpan(str, j);
            continue;
        }
        if (str[j] === '*' && str[j + 1] === '*') {
            let run = 0;
            while (j + run < str.length && str[j + run] === '*') run += 1;
            if (j > fromIdx && str[j - 1] !== ' ' && str[j - 1] !== '\t') {
                return j;
            }
            j += run;
            continue;
        }
        j += 1;
    }
    return -1;
}

function findClosingSingleAsterisk(str, fromIdx) {
    let j = fromIdx;
    while (j < str.length) {
        if (str[j] === '`') {
            j = skipChangelogCodeSpan(str, j);
            continue;
        }
        if (str[j] === '*') {
            let run = 0;
            while (j + run < str.length && str[j + run] === '*') run += 1;
            if (run === 1 && j > fromIdx && str[j - 1] !== ' ' && str[j - 1] !== '\t') {
                return j;
            }
            j += run;
            continue;
        }
        j += 1;
    }
    return -1;
}

function findClosingStrikethrough(str, fromIdx) {
    let j = fromIdx;
    while (j + 1 < str.length) {
        if (str[j] === '`') {
            j = skipChangelogCodeSpan(str, j);
            continue;
        }
        if (str[j] === '~' && str[j + 1] === '~' && j > fromIdx && str[j - 1] !== ' ' && str[j - 1] !== '\t') {
            return j;
        }
        j += 1;
    }
    return -1;
}

function appendChangelogInline(doc, container, rawText, depth = 0) {
    const str = String(rawText ?? '');
    if (!str || !canAppend(container)) return;
    if (depth > 4) {
        appendTextNode(doc, container, str);
        return;
    }

    let plain = '';
    const flushPlain = () => {
        if (plain) {
            appendTextNode(doc, container, plain);
            plain = '';
        }
    };

    let i = 0;
    while (i < str.length) {
        const ch = str[i];

        // 1. Inline code spans have highest precedence so asterisks inside backticks stay literal.
        if (ch === '`') {
            let tickLen = 0;
            while (i + tickLen < str.length && str[i + tickLen] === '`') tickLen += 1;
            const closeIdx = findMatchingCodeSpanClose(str, i, tickLen);
            if (closeIdx >= 0) {
                flushPlain();
                let codeText = str.slice(i + tickLen, closeIdx);
                if (codeText.length >= 2 && codeText.startsWith(' ') && codeText.endsWith(' ') && codeText.trim().length > 0) {
                    codeText = codeText.slice(1, -1);
                }
                const codeEl = createEl(doc, 'code');
                if (codeEl) {
                    addClasses(codeEl, 'ravenvault-reader-inline-code');
                    setText(codeEl, codeText);
                    append(container, codeEl);
                } else {
                    appendTextNode(doc, container, codeText);
                }
                i = closeIdx + tickLen;
                continue;
            }
            plain += str.slice(i, i + tickLen);
            i += tickLen;
            continue;
        }

        // 2. Bold (**...**) with recursive inline tokenization (handles `code` and *italic* inside bold).
        if (ch === '*' && str[i + 1] === '*' && str[i + 2] && str[i + 2] !== ' ' && str[i + 2] !== '\t' && str[i + 2] !== '*') {
            const closeIdx = findClosingDoubleAsterisk(str, i + 2);
            if (closeIdx > i + 2) {
                flushPlain();
                const strongEl = createEl(doc, 'strong');
                if (strongEl && canAppend(strongEl)) {
                    appendChangelogInline(doc, strongEl, str.slice(i + 2, closeIdx), depth + 1);
                    append(container, strongEl);
                } else {
                    appendTextNode(doc, container, str.slice(i + 2, closeIdx));
                }
                i = closeIdx + 2;
                continue;
            }
        }

        // 3. Italic (*...*) — non-doubled, non-whitespace-padded asterisks only (snake_case underscores stay literal).
        if (ch === '*' && str[i + 1] !== '*' && (i === 0 || str[i - 1] !== '*') && str[i + 1] && str[i + 1] !== ' ' && str[i + 1] !== '\t') {
            const closeIdx = findClosingSingleAsterisk(str, i + 1);
            if (closeIdx > i + 1) {
                flushPlain();
                const emEl = createEl(doc, 'em');
                if (emEl && canAppend(emEl)) {
                    appendChangelogInline(doc, emEl, str.slice(i + 1, closeIdx), depth + 1);
                    append(container, emEl);
                } else {
                    appendTextNode(doc, container, str.slice(i + 1, closeIdx));
                }
                i = closeIdx + 1;
                continue;
            }
        }

        // 4. Strikethrough (~~...~~).
        if (ch === '~' && str[i + 1] === '~' && str[i + 2] && str[i + 2] !== ' ' && str[i + 2] !== '\t' && str[i + 2] !== '~') {
            const closeIdx = findClosingStrikethrough(str, i + 2);
            if (closeIdx > i + 2) {
                flushPlain();
                const delEl = createEl(doc, 'del');
                if (delEl && canAppend(delEl)) {
                    appendChangelogInline(doc, delEl, str.slice(i + 2, closeIdx), depth + 1);
                    append(container, delEl);
                } else {
                    appendTextNode(doc, container, str.slice(i + 2, closeIdx));
                }
                i = closeIdx + 2;
                continue;
            }
        }

        plain += ch;
        i += 1;
    }

    flushPlain();
}

function clearChangelogNodeChildren(el) {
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

function renderChangelogMarkdown(doc, bodyEl, markdown) {
    if (!bodyEl) return;
    clearChangelogNodeChildren(bodyEl);
    const normalized = String(markdown ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    if (!normalized.trim()) return;

    const lines = normalized.split('\n');
    const listStack = [];
    let paragraphLines = [];
    let quoteLines = [];
    let seenAnyBlock = false;
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    let fenceLines = [];

    const flushParagraph = () => {
        if (paragraphLines.length === 0) return;
        const text = paragraphLines.join(' ').trim();
        paragraphLines = [];
        if (!text) return;
        const p = createEl(doc, 'p');
        if (p) {
            addClasses(p, 'ravenvault-reader-p');
            appendChangelogInline(doc, p, text);
            append(bodyEl, p);
        }
        seenAnyBlock = true;
    };

    const flushQuote = () => {
        if (quoteLines.length === 0) return;
        const text = quoteLines.join(' ').trim();
        quoteLines = [];
        if (!text) return;
        const bq = createEl(doc, 'blockquote');
        if (bq) {
            addClasses(bq, 'ravenvault-reader-quote');
            appendChangelogInline(doc, bq, text);
            append(bodyEl, bq);
        }
        seenAnyBlock = true;
    };

    const flushLists = () => {
        listStack.length = 0;
    };

    const flushFence = () => {
        const pre = createEl(doc, 'pre');
        const code = createEl(doc, 'code');
        if (pre) {
            addClasses(pre, 'ravenvault-reader-code', 'ravenvault-changelog-code');
            if (code) {
                setText(code, fenceLines.join('\n'));
                append(pre, code);
            } else {
                setText(pre, fenceLines.join('\n'));
            }
            append(bodyEl, pre);
        }
        fenceLines = [];
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        seenAnyBlock = true;
    };

    for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];

        if (inFence) {
            if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                flushFence();
            } else {
                fenceLines.push(line);
            }
            continue;
        }

        const fenceOpen = parseFenceOpenClient(line);
        if (fenceOpen) {
            flushParagraph();
            flushQuote();
            flushLists();
            inFence = true;
            fenceChar = fenceOpen.char;
            fenceLen = fenceOpen.len;
            fenceLines = [];
            continue;
        }

        const trimmed = line.trim();
        if (!trimmed) {
            flushParagraph();
            flushQuote();
            flushLists();
            continue;
        }

        if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
            flushParagraph();
            flushQuote();
            flushLists();
            const hr = createEl(doc, 'hr');
            if (hr) {
                addClasses(hr, 'ravenvault-reader-hr');
                append(bodyEl, hr);
            }
            seenAnyBlock = true;
            continue;
        }

        const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
        if (headingMatch) {
            flushParagraph();
            flushQuote();
            flushLists();
            const level = headingMatch[1].length;
            const headingText = headingMatch[2].replace(/\s+#+\s*$/, '').trim();
            if (!seenAnyBlock && level === 1 && /^ravenvault\s+changelog\b/i.test(headingText)) {
                seenAnyBlock = true;
                continue;
            }
            const tag = level <= 2 ? 'h2' : (level === 3 ? 'h3' : 'h4');
            const hEl = createEl(doc, tag);
            if (hEl) {
                addClasses(
                    hEl,
                    'ravenvault-reader-heading',
                    tag === 'h2' ? 'ravenvault-changelog-version' : '',
                );
                appendChangelogInline(doc, hEl, headingText);
                append(bodyEl, hEl);
            }
            seenAnyBlock = true;
            continue;
        }

        const quoteMatch = line.match(/^\s*>\s?(.*)$/);
        if (quoteMatch) {
            flushParagraph();
            flushLists();
            quoteLines.push(quoteMatch[1].trim());
            continue;
        }

        const listMatch = line.match(/^([ \t]*)(?:([-*+])|(\d+)\.)\s+(.*)$/);
        if (listMatch) {
            flushParagraph();
            flushQuote();
            const indent = listMatch[1].replace(/\t/g, '  ').length;
            const tag = listMatch[3] ? 'ol' : 'ul';
            const itemText = listMatch[4].trim();

            while (listStack.length > 0 && indent < listStack[listStack.length - 1].indent) {
                listStack.pop();
            }
            if (
                listStack.length > 0
                && indent === listStack[listStack.length - 1].indent
                && listStack[listStack.length - 1].tag !== tag
            ) {
                listStack.pop();
            }

            if (listStack.length === 0) {
                const listEl = createEl(doc, tag);
                if (listEl) {
                    addClasses(listEl, 'ravenvault-reader-list', 'ravenvault-changelog-list');
                    append(bodyEl, listEl);
                    listStack.push({ indent, tag, listEl, lastLi: null });
                }
            } else if (indent > listStack[listStack.length - 1].indent) {
                const parentFrame = listStack[listStack.length - 1];
                const subListEl = createEl(doc, tag);
                if (subListEl) {
                    addClasses(subListEl, 'ravenvault-reader-list', 'ravenvault-changelog-list', 'ravenvault-changelog-sublist');
                    append(parentFrame.lastLi || parentFrame.listEl, subListEl);
                    listStack.push({ indent, tag, listEl: subListEl, lastLi: null });
                }
            }

            const activeFrame = listStack[listStack.length - 1];
            const li = createEl(doc, 'li');
            if (li && activeFrame?.listEl) {
                appendChangelogInline(doc, li, itemText);
                append(activeFrame.listEl, li);
                activeFrame.lastLi = li;
            }
            seenAnyBlock = true;
            continue;
        }

        flushQuote();
        flushLists();
        paragraphLines.push(trimmed);
    }

    if (inFence) {
        flushFence();
    }
    flushParagraph();
    flushQuote();
    flushLists();
}

/**
 * Shared Composite: Editorial Markdown Changelog Popup (`#ravenvault_changelog_modal`).
 */
export function createChangelogModalView(doc, {
    id = 'ravenvault_changelog_modal',
    version = '',
    markdown = '',
    loading = false,
    error = '',
    onRetry = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            titleEl: null,
            badgeEl: null,
            statusEl: null,
            retryRowEl: null,
            retryBtnEl: null,
            bodyEl: null,
            setLoading: () => {},
            setError: () => {},
            setMarkdown: () => {},
        };
    }
    if (id) root.id = id;
    addClasses(root, 'ravenvault-changelog-modal');

    const normalizedVersion = String(version ?? '').trim().replace(/^v/i, '');
    const headerEl = createEl(doc, 'div');
    let titleEl = null;
    let badgeEl = null;
    if (headerEl) {
        addClasses(headerEl, 'ravenvault-walkthrough-header');
        append(headerEl, createIcon(doc, 'fa-scroll', 'ravenvault-walkthrough-icon'));

        const headingEl = createEl(doc, 'div');
        if (headingEl) {
            addClasses(headingEl, 'ravenvault-walkthrough-heading');
            const titleRow = createEl(doc, 'div');
            if (titleRow) {
                addClasses(titleRow, 'ravenvault-changelog-title-row');
            }
            titleEl = createEl(doc, 'div');
            if (titleEl) {
                addClasses(titleEl, 'ravenvault-walkthrough-title');
                setText(titleEl, 'RavenVault Changelog');
            }
            badgeEl = createBadge(doc, {
                id: 'ravenvault_changelog_version_badge',
                text: normalizedVersion ? `v${normalizedVersion}` : '',
                tone: 'accent',
                className: 'ravenvault-changelog-version-badge',
            });
            if (badgeEl && !normalizedVersion) {
                setHiddenFlag(badgeEl, true);
            }
            if (titleRow && canAppend(titleRow)) {
                append(titleRow, titleEl);
                append(titleRow, badgeEl);
                append(headingEl, titleRow);
            } else {
                append(headingEl, titleEl);
                append(headingEl, badgeEl);
            }

            const subtitleRow = createEl(doc, 'div');
            if (subtitleRow) {
                addClasses(subtitleRow, 'ravenvault-changelog-subtitle-row');
            }
            const subtitleEl = createEl(doc, 'small');
            if (subtitleEl) {
                addClasses(subtitleEl, 'ravenvault-hint');
                setText(subtitleEl, 'Newest changes first');
            }
            const issuesLinkEl = createEl(doc, 'a');
            if (issuesLinkEl) {
                issuesLinkEl.id = 'ravenvault_changelog_issues_link';
                addClasses(issuesLinkEl, 'menu_button', 'ravenvault-btn-sm', 'ravenvault-ext-link');
                setAttr(issuesLinkEl, 'data-variant', 'ghost');
                setAttr(issuesLinkEl, 'data-size', 'xs');
                setAttr(issuesLinkEl, 'href', 'https://github.com/cremefriache/RavenVault/issues/new/choose');
                setAttr(issuesLinkEl, 'target', '_blank');
                setAttr(issuesLinkEl, 'rel', 'noopener noreferrer');
                setAttr(issuesLinkEl, 'title', 'Open a bug report or feature request on GitHub (opens in a new tab)');
                append(issuesLinkEl, createIcon(doc, 'fa-bug'));
                const linkLabelEl = createEl(doc, 'span');
                if (linkLabelEl) {
                    setText(linkLabelEl, 'Report Issue');
                    append(issuesLinkEl, linkLabelEl);
                } else {
                    setText(issuesLinkEl, 'Report Issue');
                }
            }
            if (subtitleRow && canAppend(subtitleRow)) {
                append(subtitleRow, subtitleEl);
                append(subtitleRow, issuesLinkEl);
                append(headingEl, subtitleRow);
            } else {
                append(headingEl, subtitleEl);
                append(headingEl, issuesLinkEl);
            }
            append(headerEl, headingEl);
        }
        append(root, headerEl);
    }

    const statusEl = createStatusLine(doc, {
        id: 'ravenvault_changelog_status',
        strip: true,
        busy: true,
        hidden: true,
    });
    append(root, statusEl);

    const retryRowEl = createEl(doc, 'div');
    if (retryRowEl) {
        retryRowEl.id = 'ravenvault_changelog_retry_row';
        addClasses(retryRowEl, 'ravenvault-changelog-retry-row');
        setHiddenFlag(retryRowEl, true);
    }
    const retryBtnEl = createButton(doc, {
        id: 'ravenvault_changelog_retry_btn',
        label: 'Retry',
        icon: 'fa-arrows-rotate',
        variant: 'secondary',
        size: 'sm',
        title: 'Try loading CHANGELOG.md again',
        onClick: typeof onRetry === 'function' ? onRetry : null,
    });
    const retryTargetEl = retryRowEl && canAppend(retryRowEl) ? retryRowEl : retryBtnEl;
    if (retryRowEl && canAppend(retryRowEl)) {
        append(retryRowEl, retryBtnEl);
        append(root, retryRowEl);
    } else {
        setHiddenFlag(retryBtnEl, true);
        append(root, retryBtnEl);
    }

    const bodyEl = createEl(doc, 'div');
    if (bodyEl) {
        bodyEl.id = 'ravenvault_changelog_body';
        addClasses(bodyEl, 'ravenvault-changelog-body');
        setAttr(bodyEl, 'tabindex', '0');
        setAttr(bodyEl, 'role', 'region');
        setAttr(bodyEl, 'aria-label', 'RavenVault release notes');
        append(root, bodyEl);
    }

    const setLoading = (message = 'Loading release notes...') => {
        setStatusLineState(statusEl, message, { tone: 'accent', busy: true, hideWhenEmpty: false });
        setHiddenFlag(statusEl, false);
        setHiddenFlag(retryTargetEl, true);
        setHiddenFlag(bodyEl, true);
    };

    const setError = (message = 'Could not load CHANGELOG.md.') => {
        setStatusLineState(statusEl, message, { tone: 'danger', state: 'error', busy: false, hideWhenEmpty: false });
        setHiddenFlag(statusEl, false);
        setHiddenFlag(retryTargetEl, false);
        setHiddenFlag(bodyEl, true);
    };

    const setMarkdown = (md = '') => {
        renderChangelogMarkdown(doc, bodyEl, md);
        setStatusLineState(statusEl, '', { tone: 'neutral', busy: false, hideWhenEmpty: true });
        setHiddenFlag(statusEl, true);
        setHiddenFlag(retryTargetEl, true);
        setHiddenFlag(bodyEl, false);
    };

    if (loading) {
        setLoading();
    } else if (error) {
        setError(error);
    } else {
        setMarkdown(markdown);
    }

    return {
        root,
        titleEl,
        badgeEl,
        statusEl,
        retryRowEl,
        retryBtnEl,
        bodyEl,
        setLoading,
        setError,
        setMarkdown,
    };
}

/* ==========================================================================
   Zero-Dependency Client Markdown & YAML Mirror (`v2.4`)
   ========================================================================== */

/**
 * RavenVault Shared Atom -> Molecule DOM Composition Library (`v2`).
 *
 * Standalone browser ES module with zero external dependencies and defensive
 * DOM guards so every factory runs safely in real browsers and minimal mocks.
 */

function hasDocument(doc) {
    return Boolean(doc && typeof doc.createElement === 'function');
}

function createEl(doc, tag) {
    return hasDocument(doc) ? doc.createElement(tag) : null;
}

function canAppend(node) {
    return Boolean(node && typeof node.appendChild === 'function');
}

function append(parent, child) {
    if (canAppend(parent) && child) {
        parent.appendChild(child);
    }
}

function addClasses(el, ...names) {
    if (!el) return;
    const tokens = [];
    for (const entry of names) {
        if (!entry) continue;
        for (const token of String(entry).trim().split(/\s+/)) {
            if (token) tokens.push(token);
        }
    }
    if (tokens.length === 0) return;
    if (el.classList && typeof el.classList.add === 'function') {
        el.classList.add(...tokens);
    } else if (typeof el.className === 'string') {
        const merged = new Set(el.className.trim().split(/\s+/).filter(Boolean));
        for (const token of tokens) merged.add(token);
        el.className = [...merged].join(' ');
    }
}

function toggleClass(el, name, force) {
    if (el?.classList && typeof el.classList.toggle === 'function') {
        el.classList.toggle(name, Boolean(force));
    }
}

function setAttr(el, key, val) {
    el?.setAttribute?.(key, String(val));
}

function setDataset(el, key, val) {
    if (el?.dataset) {
        el.dataset[key] = String(val);
    }
}

function setText(el, text) {
    if (el) {
        el.textContent = String(text ?? '');
    }
}

function setHiddenFlag(el, hidden) {
    if (!el) return;
    const hide = Boolean(hidden);
    if ('hidden' in el) {
        el.hidden = hide;
    } else if (hide) {
        setAttr(el, 'hidden', '');
    } else {
        el.removeAttribute?.('hidden');
    }
}

function mountChildren(container, ...nodes) {
    if (!canAppend(container)) return false;
    if (typeof container.replaceChildren === 'function') {
        container.replaceChildren();
    } else if (Array.isArray(container.children)) {
        container.children.length = 0;
    } else {
        while (container.firstChild && typeof container.removeChild === 'function') {
            container.removeChild(container.firstChild);
        }
    }
    for (const node of nodes.flat(Infinity)) {
        if (node) {
            container.appendChild(node);
        }
    }
    return true;
}

function mapStateToTone(state, fallbackTone = 'neutral') {
    const normalized = String(state ?? '').trim().toLowerCase();
    if (normalized === 'success' || normalized === 'ready') return 'ready';
    if (normalized === 'warning' || normalized === 'warn') return 'warn';
    if (normalized === 'error' || normalized === 'danger') return 'danger';
    if (normalized === 'accent') return 'accent';
    if (normalized === 'neutral') return 'neutral';
    return fallbackTone;
}

function createActionMap() {
    const map = {};
    Object.defineProperty(map, 'get', {
        value: key => map[key],
        enumerable: false,
    });
    Object.defineProperty(map, 'has', {
        value: key => Object.prototype.hasOwnProperty.call(map, key),
        enumerable: false,
    });
    return map;
}

/**
 * Create a Font Awesome solid icon element (`aria-hidden="true"`).
 */
export function createIcon(doc, faClass, extraClass = '') {
    const el = createEl(doc, 'i');
    if (!el) return null;
    const tokens = String(faClass ?? '').trim().split(/\s+/).filter(Boolean);
    if (!tokens.includes('fa-solid')) {
        addClasses(el, 'fa-solid');
    }
    if (tokens.length > 0) {
        addClasses(el, ...tokens);
    }
    if (extraClass) {
        addClasses(el, extraClass);
    }
    setAttr(el, 'aria-hidden', 'true');
    return el;
}

/**
 * Apply unified `.menu_button`, `data-variant`, `data-size`, and disabled semantics.
 */
export function decorateButton(el, {
    variant = 'secondary',
    size = 'md',
    control = '',
    disabled = false,
    attrs = {},
} = {}) {
    if (!el) return el;
    addClasses(el, 'menu_button');
    if (variant) {
        setAttr(el, 'data-variant', variant);
        setDataset(el, 'variant', variant);
    }
    if (size) {
        setAttr(el, 'data-size', size);
        setDataset(el, 'size', size);
    }
    if (control) {
        setAttr(el, 'data-control', control);
        setDataset(el, 'control', control);
    }
    if (attrs && typeof attrs === 'object') {
        for (const [key, value] of Object.entries(attrs)) {
            if (value !== undefined && value !== null) {
                setAttr(el, key, value);
            }
        }
    }
    const isDisabled = Boolean(disabled);
    toggleClass(el, 'is-disabled', isDisabled);
    toggleClass(el, 'st-vault-rag-btn-disabled', isDisabled);
    setAttr(el, 'aria-disabled', isDisabled ? 'true' : 'false');
    if ('disabled' in el) {
        el.disabled = isDisabled;
    }
    return el;
}

/**
 * Create a styled `<button type="button">` with optional icon and click listener.
 */
export function createButton(doc, {
    id = '',
    label = '',
    icon = '',
    variant = 'secondary',
    size = 'md',
    title = '',
    control = '',
    disabled = false,
    attrs = {},
    className = '',
    onClick = null,
} = {}) {
    const el = createEl(doc, 'button');
    if (!el) return null;
    if (id) el.id = id;
    setAttr(el, 'type', 'button');
    if ('type' in el) {
        el.type = 'button';
    }
    if (className) {
        addClasses(el, className);
    }
    decorateButton(el, { variant, size, control, disabled, attrs });
    if (title) {
        el.title = title;
        setAttr(el, 'title', title);
    }
    if (icon && canAppend(el)) {
        append(el, createIcon(doc, icon));
        if (label) {
            const span = createEl(doc, 'span');
            setText(span, label);
            append(el, span);
        }
    } else if (label) {
        setText(el, label);
    }
    if (typeof onClick === 'function') {
        el.addEventListener?.('click', onClick);
    }
    return el;
}

/**
 * Create a paired `<label class="menu_button">` trigger + hidden `<input type="file">`.
 */
export function createFileTrigger(doc, {
    inputId = '',
    labelId = '',
    label = '',
    icon = '',
    accept = '',
    multiple = false,
    directory = false,
    variant = 'secondary',
    size = 'sm',
    title = '',
    disabled = false,
    attrs = {},
    className = '',
    hiddenInput = true,
} = {}) {
    const labelEl = createEl(doc, 'label');
    const inputEl = createEl(doc, 'input');
    const baseTitle = String(title ?? '');

    if (labelEl) {
        if (labelId) labelEl.id = labelId;
        if (inputId) {
            setAttr(labelEl, 'for', inputId);
            if ('htmlFor' in labelEl) {
                labelEl.htmlFor = inputId;
            }
        }
        if (className) {
            addClasses(labelEl, className);
        }
        decorateButton(labelEl, { variant, size, disabled, attrs });
        if (baseTitle) {
            labelEl.title = baseTitle;
            setAttr(labelEl, 'title', baseTitle);
        }
        if (icon && canAppend(labelEl)) {
            append(labelEl, createIcon(doc, icon));
            if (label) {
                const span = createEl(doc, 'span');
                setText(span, label);
                append(labelEl, span);
            }
        } else if (label) {
            setText(labelEl, label);
        }
    }

    if (inputEl) {
        if (inputId) inputEl.id = inputId;
        setAttr(inputEl, 'type', 'file');
        if ('type' in inputEl) {
            inputEl.type = 'file';
        }
        if (accept) {
            inputEl.accept = accept;
            setAttr(inputEl, 'accept', accept);
        }
        if (multiple) {
            inputEl.multiple = true;
            setAttr(inputEl, 'multiple', '');
        }
        if (directory === true) {
            setAttr(inputEl, 'webkitdirectory', '');
            setAttr(inputEl, 'directory', '');
            if ('webkitdirectory' in inputEl) {
                inputEl.webkitdirectory = true;
            }
        }
        if (hiddenInput) {
            setHiddenFlag(inputEl, true);
        }
    }

    function setDisabled(nextDisabled, reason = '') {
        const isDisabled = Boolean(nextDisabled);
        if (inputEl) {
            if ('disabled' in inputEl) {
                inputEl.disabled = isDisabled;
            }
            if (isDisabled) {
                setAttr(inputEl, 'disabled', '');
            } else {
                inputEl.removeAttribute?.('disabled');
            }
        }
        if (labelEl) {
            toggleClass(labelEl, 'is-disabled', isDisabled);
            toggleClass(labelEl, 'st-vault-rag-btn-disabled', isDisabled);
            setAttr(labelEl, 'aria-disabled', isDisabled ? 'true' : 'false');
            if (isDisabled && reason) {
                labelEl.title = reason;
                setAttr(labelEl, 'title', reason);
            } else if (!isDisabled) {
                if (baseTitle) {
                    labelEl.title = baseTitle;
                    setAttr(labelEl, 'title', baseTitle);
                } else {
                    labelEl.title = '';
                    labelEl.removeAttribute?.('title');
                }
            }
        }
    }

    setDisabled(disabled);
    return { labelEl, inputEl, setDisabled };
}

/**
 * Create a semantic badge or pill (`data-tone`, optional `data-state`).
 */
export function createBadge(doc, {
    id = '',
    text = '',
    tone = 'neutral',
    state = '',
    live = '',
    className = '',
} = {}) {
    const el = createEl(doc, 'span');
    if (!el) return null;
    if (id) el.id = id;
    addClasses(el, 'rv-badge', className);
    setAttr(el, 'data-tone', tone);
    setDataset(el, 'tone', tone);
    if (state) {
        setAttr(el, 'data-state', state);
        setDataset(el, 'state', state);
    }
    if (live) {
        setAttr(el, 'aria-live', live);
    }
    setText(el, text);
    return el;
}

/**
 * Create an accessible live status line (`role="status"`, `aria-live="polite"`).
 */
export function createStatusLine(doc, {
    id = '',
    text = '',
    tone = 'neutral',
    state = '',
    className = 'st-vault-rag-status',
} = {}) {
    const el = createEl(doc, 'small');
    if (!el) return null;
    if (id) el.id = id;
    if (className) addClasses(el, className);
    setAttr(el, 'role', 'status');
    setAttr(el, 'aria-live', 'polite');

    const resolvedTone = tone && tone !== 'neutral'
        ? tone
        : mapStateToTone(state, 'neutral');
    setAttr(el, 'data-tone', resolvedTone);
    setDataset(el, 'tone', resolvedTone);

    const isSuccess = state === 'success' || state === 'ready' || resolvedTone === 'ready';
    const isWarning = state === 'warning' || state === 'warn' || resolvedTone === 'warn';
    const isError = state === 'error' || state === 'danger' || resolvedTone === 'danger';
    toggleClass(el, 'is-success', isSuccess);
    toggleClass(el, 'is-warning', isWarning);
    toggleClass(el, 'is-error', isError);

    setText(el, text);
    return el;
}

/**
 * Create a lightweight section header with optional icon, badge, actions, and hint.
 */
export function createSectionHeader(doc, {
    title = '',
    hint = '',
    hintId = '',
    icon = '',
    badge = null,
    actions = [],
    className = '',
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, titleEl: null, hintEl: null };
    }
    addClasses(root, 'rv-section-header', className);

    const titleEl = createEl(doc, 'div');
    if (titleEl) {
        addClasses(titleEl, 'st-vault-rag-card-title');
        const hasExtras = Boolean(icon || badge || (Array.isArray(actions) && actions.length > 0));
        if (hasExtras && canAppend(titleEl)) {
            if (icon) {
                append(titleEl, createIcon(doc, icon));
            }
            if (title) {
                const span = createEl(doc, 'span');
                setText(span, title);
                append(titleEl, span);
            }
            if (badge) {
                append(titleEl, badge);
            }
            if (Array.isArray(actions)) {
                for (const action of actions) {
                    if (!action) continue;
                    const node = typeof action.tagName === 'string'
                        ? action
                        : createButton(doc, action);
                    append(titleEl, node);
                }
            }
        } else {
            setText(titleEl, title);
        }
        append(root, titleEl);
    }

    let hintEl = null;
    if (hint || hintId) {
        hintEl = createEl(doc, 'small');
        if (hintEl) {
            if (hintId) hintEl.id = hintId;
            addClasses(hintEl, 'st-vault-rag-hint');
            setText(hintEl, hint);
            append(root, hintEl);
        }
    }

    return { root, titleEl, hintEl };
}

/**
 * Create a responsive label + control field row with `setDisabled(disabled, reason)`.
 */
export function createFieldRow(doc, {
    label = '',
    labelId = '',
    forId = '',
    controlNode = null,
    hint = '',
    hintId = '',
    title = '',
    className = '',
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, labelEl: null, controlNode, hintEl: null, setDisabled: () => {} };
    }
    addClasses(root, 'st-vault-rag-field-row', 'rv-field', className);
    const baseTitle = String(title ?? '');
    if (baseTitle) {
        root.title = baseTitle;
        setAttr(root, 'title', baseTitle);
    }

    const labelEl = createEl(doc, 'label');
    if (labelEl) {
        if (labelId) labelEl.id = labelId;
        if (forId) {
            setAttr(labelEl, 'for', forId);
            if ('htmlFor' in labelEl) {
                labelEl.htmlFor = forId;
            }
        }
        addClasses(labelEl, 'st-vault-rag-field-label');
        setText(labelEl, label);
        append(root, labelEl);
    }

    if (controlNode) {
        addClasses(controlNode, 'st-vault-rag-field-control', 'rv-field-control');
        append(root, controlNode);
    }

    let hintEl = null;
    const baseHint = String(hint ?? '');
    if (baseHint || hintId) {
        hintEl = createEl(doc, 'small');
        if (hintEl) {
            if (hintId) hintEl.id = hintId;
            addClasses(hintEl, 'st-vault-rag-hint');
            setText(hintEl, baseHint);
            append(root, hintEl);
        }
    }

    function setDisabled(nextDisabled, reason = '') {
        const isDisabled = Boolean(nextDisabled);
        toggleClass(root, 'is-disabled', isDisabled);
        if (controlNode) {
            if ('disabled' in controlNode) {
                controlNode.disabled = isDisabled;
            }
            setAttr(controlNode, 'aria-disabled', isDisabled ? 'true' : 'false');
        }
        if (isDisabled && reason) {
            root.title = reason;
            setAttr(root, 'title', reason);
            if (hintEl) {
                setText(hintEl, reason);
            }
        } else if (!isDisabled) {
            if (baseTitle) {
                root.title = baseTitle;
                setAttr(root, 'title', baseTitle);
            } else {
                root.title = '';
                root.removeAttribute?.('title');
            }
            if (hintEl) {
                setText(hintEl, baseHint);
            }
        }
    }

    return { root, labelEl, controlNode, hintEl, setDisabled };
}

/**
 * Create a `<details>` progressive-disclosure shell with summary and body container.
 */
export function createDisclosure(doc, {
    id = '',
    summaryId = '',
    summary = '',
    open = false,
    className = '',
    bodyClassName = '',
} = {}) {
    const root = createEl(doc, 'details');
    if (!root) {
        return { root: null, summaryEl: null, bodyEl: null };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-details', className);
    if (open) {
        if ('open' in root) root.open = true;
        setAttr(root, 'open', '');
    } else if ('open' in root) {
        root.open = false;
    }

    const summaryEl = createEl(doc, 'summary');
    if (summaryEl) {
        if (summaryId) summaryEl.id = summaryId;
        addClasses(summaryEl, 'st-vault-rag-details-summary');
        setText(summaryEl, summary);
        append(root, summaryEl);
    }

    const bodyEl = createEl(doc, 'div');
    if (bodyEl) {
        if (bodyClassName) {
            addClasses(bodyEl, bodyClassName);
        }
        append(root, bodyEl);
    }

    return { root, summaryEl, bodyEl };
}

/**
 * Create a monospace code snippet row paired with an `xs` outline Copy button.
 */
export function createCodeCopyRow(doc, {
    code = '',
    copyText = code,
    copyTitle = 'Copy',
    onCopy = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, codeEl: null, copyBtn: null };
    }
    addClasses(root, 'st-vault-rag-code-row');

    const codeEl = createEl(doc, 'code');
    if (codeEl) {
        addClasses(codeEl, 'st-vault-rag-code-snippet');
        setText(codeEl, code);
        append(root, codeEl);
    }

    let copyBtn = null;
    copyBtn = createButton(doc, {
        label: 'Copy',
        variant: 'outline',
        size: 'xs',
        className: 'st-vault-rag-copy-btn',
        attrs: { 'data-copy-text': String(copyText ?? '') },
        title: copyTitle,
        onClick: typeof onCopy === 'function'
            ? (ev) => onCopy(String(copyText ?? ''), copyBtn, ev)
            : null,
    });
    append(root, copyBtn);

    return { root, codeEl, copyBtn };
}

/**
 * Create an inline `[role="alertdialog"]` confirmation & unsaved-changes guard bar.
 */
export function createConfirmBar(doc, {
    id = '',
    messageId = '',
    actions = [],
} = {}) {
    const root = createEl(doc, 'div');
    const actionMap = createActionMap();
    if (!root) {
        return { root: null, messageEl: null, actionsEl: null, actionMap };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-confirm-bar');
    setAttr(root, 'role', 'alertdialog');
    setAttr(root, 'aria-live', 'assertive');
    setHiddenFlag(root, true);

    const messageEl = createEl(doc, 'span');
    if (messageEl) {
        if (messageId) messageEl.id = messageId;
        addClasses(messageEl, 'st-vault-rag-confirm-message');
        append(root, messageEl);
    }

    const actionsEl = createEl(doc, 'div');
    if (actionsEl) {
        addClasses(actionsEl, 'st-vault-rag-confirm-actions');
        for (const action of (Array.isArray(actions) ? actions : [])) {
            if (!action) continue;
            const btn = createButton(doc, {
                id: action.id || '',
                label: action.label || '',
                icon: action.icon || '',
                variant: action.variant || 'secondary',
                size: action.size || 'sm',
                title: action.title || '',
                control: action.control || '',
                disabled: Boolean(action.disabled),
                attrs: action.attrs || {},
                className: action.className || '',
                onClick: action.onClick || null,
            });
            if (btn) {
                if (action.hidden) {
                    setHiddenFlag(btn, true);
                }
                append(actionsEl, btn);
                if (action.id) {
                    actionMap[action.id] = btn;
                }
            }
        }
        append(root, actionsEl);
    }

    return { root, messageEl, actionsEl, actionMap };
}

export function getNotePinTooltip({ disabled = false, ragEnabled = true, pinned = false, yamlConstant = false } = {}) {
    if (Boolean(disabled) || ragEnabled === false) {
        return 'Enable this note to pin it as Always Active';
    }
    if (Boolean(pinned) && Boolean(yamlConstant)) {
        return 'Always Active (from YAML constant: true) \u2014 always included on every turn. Click to unpin without editing the file.';
    }
    if (Boolean(pinned)) {
        return 'Always Active \u2014 always included on every turn (like a Constant / Blue-Dot Lorebook entry). Click to unpin.';
    }
    return 'Always include this note on every turn (like a Constant / Blue-Dot Lorebook entry)';
}

/**
 * Create a Vault Manager list item row for a Markdown note.
 */
export function createNoteRow(doc, {
    note = {},
    isActive = false,
    onToggle = null,
    onPin = null,
    onSelect = null,
} = {}) {
    const relPath = String(note?.rel_path ?? note?.relPath ?? '');
    const title = String(note?.title || relPath);
    const isDisabled = Boolean(note?.disabled);
    const isRagOff = note?.ragEnabled === false;
    const isMuted = isDisabled || isRagOff;
    const isPinned = Boolean(note?.pinned);
    const isYamlConstant = Boolean(note?.yamlConstant);
    const active = Boolean(isActive);

    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, toggleEl: null, selectEl: null, tokenEl: null, badgeEl: null, pinEl: null };
    }
    addClasses(root, 'st-vault-rag-note-row');
    if (isDisabled) addClasses(root, 'is-disabled');
    if (active) addClasses(root, 'is-active');
    setAttr(root, 'role', 'listitem');
    setAttr(root, 'data-rel-path', relPath);
    setDataset(root, 'relPath', relPath);

    let pinEl = null;

    const toggleEl = createEl(doc, 'input');
    if (toggleEl) {
        setAttr(toggleEl, 'type', 'checkbox');
        if ('type' in toggleEl) toggleEl.type = 'checkbox';
        addClasses(toggleEl, 'st-vault-rag-note-toggle');
        setAttr(toggleEl, 'data-rel-path', relPath);
        setDataset(toggleEl, 'relPath', relPath);
        if ('checked' in toggleEl) toggleEl.checked = !isDisabled;
        setAttr(toggleEl, 'aria-label', `Enable ${relPath} in retrieval`);
        toggleEl.title = isDisabled ? 'Disabled in ST RAG (.meta.json)' : 'Enabled in ST RAG';
        setAttr(toggleEl, 'title', toggleEl.title);
        if (typeof onToggle === 'function') {
            toggleEl.addEventListener?.('change', (ev) => onToggle(ev, { note, relPath, toggleEl, pinEl, root }));
        }
        append(root, toggleEl);
    }

    const selectEl = createEl(doc, 'button');
    if (selectEl) {
        setAttr(selectEl, 'type', 'button');
        if ('type' in selectEl) selectEl.type = 'button';
        addClasses(selectEl, 'st-vault-rag-note-select');
        setAttr(selectEl, 'data-rel-path', relPath);
        setDataset(selectEl, 'relPath', relPath);
        if (active) {
            setAttr(selectEl, 'aria-current', 'true');
        }
        const titleSpan = createEl(doc, 'span');
        if (titleSpan) {
            addClasses(titleSpan, 'st-vault-rag-note-title');
            setText(titleSpan, title);
            titleSpan.title = title;
            setAttr(titleSpan, 'title', title);
            append(selectEl, titleSpan);
        }
        const pathSpan = createEl(doc, 'span');
        if (pathSpan) {
            addClasses(pathSpan, 'st-vault-rag-note-path');
            setText(pathSpan, relPath);
            pathSpan.title = relPath;
            setAttr(pathSpan, 'title', relPath);
            append(selectEl, pathSpan);
        }
        if (typeof onSelect === 'function') {
            selectEl.addEventListener?.('click', (ev) => onSelect(ev, { note, relPath, selectEl, root }));
        }
        append(root, selectEl);
    }

    let tokenEl = null;
    const rawTokenEstimate = note?.tokenEstimate;
    if (
        rawTokenEstimate !== null
        && rawTokenEstimate !== undefined
        && rawTokenEstimate !== ''
        && Number.isFinite(Number(rawTokenEstimate))
    ) {
        const roundedTokens = Math.max(0, Math.round(Number(rawTokenEstimate)));
        tokenEl = createEl(doc, 'span');
        if (tokenEl) {
            addClasses(tokenEl, 'st-vault-rag-note-tokens');
            setText(tokenEl, `~${roundedTokens} tok`);
            const tokenTitle = `~${roundedTokens} estimated tokens`;
            tokenEl.title = tokenTitle;
            setAttr(tokenEl, 'title', tokenTitle);
            append(root, tokenEl);
        }
    }

    let badgeEl = null;
    if (isRagOff) {
        badgeEl = createBadge(doc, {
            text: 'YAML off',
            tone: 'warn',
            className: 'st-vault-rag-note-badge',
        });
        append(root, badgeEl);
    }

    const pinTitle = getNotePinTooltip({
        disabled: isDisabled,
        ragEnabled: !isRagOff,
        pinned: isPinned,
        yamlConstant: isYamlConstant,
    });
    const pinClasses = ['st-vault-rag-note-pin'];
    if (isPinned && !isMuted) pinClasses.push('is-pinned');
    if (isYamlConstant) pinClasses.push('is-yaml-constant');

    pinEl = createButton(doc, {
        icon: 'fa-thumbtack',
        variant: 'outline',
        size: 'xs',
        disabled: isMuted,
        title: pinTitle,
        className: pinClasses.join(' '),
        attrs: {
            'aria-pressed': isPinned ? 'true' : 'false',
            'aria-label': `Always active: ${title}`,
            'data-rel-path': relPath,
        },
        onClick: typeof onPin === 'function'
            ? (ev) => onPin(ev, { note, relPath, pinEl, root })
            : null,
    });
    if (pinEl) {
        setDataset(pinEl, 'relPath', relPath);
        append(root, pinEl);
    }

    return { root, toggleEl, selectEl, tokenEl, badgeEl, pinEl };
}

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
    addClasses(root, 'st-vault-rag-empty-card');

    const titleEl = createEl(doc, 'div');
    if (titleEl) {
        addClasses(titleEl, 'st-vault-rag-empty-title');
        setText(titleEl, title);
        append(root, titleEl);
    }

    const descEl = createEl(doc, 'p');
    if (descEl) {
        addClasses(descEl, 'st-vault-rag-empty-desc');
        setText(descEl, description);
        append(root, descEl);
    }

    const actionsEl = createEl(doc, 'div');
    if (actionsEl) {
        addClasses(actionsEl, 'st-vault-rag-empty-actions');
        for (const action of (Array.isArray(actions) ? actions : [])) {
            if (!action) continue;
            const btn = createButton(doc, {
                id: action.id || '',
                label: action.label || '',
                icon: action.icon || '',
                variant: action.variant || 'secondary',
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
 * Create the Null-State Onboarding Hero card with 2-column zero-LLM import grid
 * and a full-width outline secondary action.
 */
export function createOnboardingCard(doc, {
    id = 'st_vault_rag_empty_onboarding',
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
    addClasses(root, 'st-vault-rag-card', 'st-vault-rag-onboarding-hero');

    const headerEl = createEl(doc, 'div');
    if (headerEl) {
        addClasses(headerEl, 'st-vault-rag-onboarding-header');
        append(headerEl, createIcon(doc, 'fa-feather-pointed', 'st-vault-rag-walkthrough-icon'));
    }

    const titleEl = createEl(doc, 'div');
    if (titleEl) {
        addClasses(titleEl, 'st-vault-rag-empty-title');
        setText(titleEl, title);
    }

    if (headerEl && canAppend(headerEl)) {
        append(headerEl, titleEl);
        append(root, headerEl);
    } else {
        append(root, titleEl);
    }

    const descEl = createEl(doc, 'p');
    if (descEl) {
        addClasses(descEl, 'st-vault-rag-empty-desc');
        setText(descEl, description);
        append(root, descEl);
    }

    const actionsEl = createEl(doc, 'div');
    if (actionsEl) {
        addClasses(actionsEl, 'st-vault-rag-empty-actions');
        const list = Array.isArray(actions) ? actions.filter(Boolean) : [];
        const gridActions = [];
        const secondaryActions = [];

        for (let i = 0; i < list.length; i += 1) {
            const action = list[i];
            if (action.placement === 'secondary' || action.fullWidth || action.variant === 'outline' || gridActions.length >= 4) {
                secondaryActions.push(action);
            } else {
                gridActions.push(action);
            }
        }

        if (gridActions.length > 0) {
            const gridEl = createEl(doc, 'div');
            if (gridEl) {
                addClasses(gridEl, 'st-vault-rag-btn-grid');
            }
            for (let i = 0; i < gridActions.length; i += 1) {
                const action = gridActions[i];
                const btn = createButton(doc, {
                    id: action.id || '',
                    label: action.label || '',
                    icon: action.icon || '',
                    variant: action.variant || (i === 0 ? 'primary' : 'secondary'),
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
                variant: action.variant || 'outline',
                size: action.size || 'sm',
                title: action.title || '',
                control: action.control || '',
                disabled: Boolean(action.disabled),
                attrs: action.attrs || {},
                className: action.className || 'textAlignCenter st-vault-rag-onboarding-secondary-btn',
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
 * Shared Composite: 3-step Server Plugin Setup Walkthrough (`mode: 'drawer' | 'modal'`).
 */
export function createWalkthroughView(doc, {
    mode = 'drawer',
    ids = {},
    onCopy = null,
    onRecheck = null,
} = {}) {
    const isModal = mode === 'modal';
    const resolvedIds = {
        rootId: isModal ? 'st_vault_rag_setup_modal' : 'st_vault_rag_setup_walkthrough',
        statusId: isModal ? 'st_vault_rag_modal_setup_status' : 'st_vault_rag_setup_status',
        recheckId: isModal ? 'st_vault_rag_modal_recheck_btn' : 'st_vault_rag_recheck_btn',
        ...(ids || {}),
    };

    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, statusEl: null, recheckBtn: null, copyBtns: [] };
    }
    root.id = resolvedIds.rootId;
    addClasses(
        root,
        isModal ? 'st-vault-rag-setup-modal' : 'st-vault-rag-card',
        'st-vault-rag-walkthrough',
    );
    setHiddenFlag(root, !isModal);

    // Header
    const header = createEl(doc, 'div');
    if (header) {
        addClasses(header, 'st-vault-rag-walkthrough-header');
        append(header, createIcon(doc, 'fa-feather-pointed', 'st-vault-rag-walkthrough-icon'));

        const heading = createEl(doc, 'div');
        if (heading) {
            addClasses(heading, 'st-vault-rag-walkthrough-heading');
            const titleEl = createEl(doc, 'div');
            addClasses(titleEl, 'st-vault-rag-walkthrough-title');
            setText(titleEl, 'Finish Setting Up RavenVault');
            append(heading, titleEl);

            const introEl = createEl(doc, 'small');
            addClasses(introEl, 'st-vault-rag-hint');
            setText(
                introEl,
                isModal
                    ? 'SillyTavern installed the RavenVault browser UI! Enable the companion Server Plugin so RavenVault can index and search your Markdown vaults locally.'
                    : 'Browser UI is installed! Enable the companion Server Plugin so RavenVault can index your Markdown notes locally.',
            );
            append(heading, introEl);
            append(header, heading);
        }
        append(root, header);
    }

    // 3-step ordered list
    const stepsList = createEl(doc, 'ol');
    const copyBtns = [];
    if (stepsList) {
        addClasses(stepsList, 'st-vault-rag-walkthrough-steps');

        const addCodeStep = ({ titleText, parenPrefix, parenCode, parenSuffix, codeText, copyTitle }) => {
            const li = createEl(doc, 'li');
            addClasses(li, 'st-vault-rag-walkthrough-step');
            const labelRow = createEl(doc, 'div');
            addClasses(labelRow, 'st-vault-rag-walkthrough-step-label');
            const bold = createEl(doc, 'b');
            setText(bold, titleText);
            append(labelRow, bold);

            const parenSpan = createEl(doc, 'span');
            addClasses(parenSpan, 'st-vault-rag-hint');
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

        // Step 1
        addCodeStep({
            titleText: '1. Install the Server Plugin',
            parenPrefix: isModal
                ? '(run inside your SillyTavern root folder, where server.js & plugins.js live)'
                : '(from your SillyTavern root folder)',
            codeText: 'node plugins.js install https://github.com/cremefriache/RavenVault.git',
            copyTitle: 'Copy plugin install command',
        });

        // Step 2
        addCodeStep({
            titleText: '2. Enable Server Plugins',
            parenPrefix: '(in ',
            parenCode: 'SillyTavern/config.yaml',
            parenSuffix: ')',
            codeText: 'enableServerPlugins: true',
            copyTitle: 'Copy config.yaml setting',
        });

        // Step 3
        const step3 = createEl(doc, 'li');
        addClasses(step3, 'st-vault-rag-walkthrough-step');
        const step3Label = createEl(doc, 'div');
        addClasses(step3Label, 'st-vault-rag-walkthrough-step-label');
        const step3Bold = createEl(doc, 'b');
        setText(step3Bold, '3. Restart SillyTavern');
        append(step3Label, step3Bold);

        const step3Meta = createEl(doc, 'span');
        addClasses(step3Meta, 'st-vault-rag-hint');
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
        addClasses(step3Desc, 'st-vault-rag-hint');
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

        append(root, stepsList);
    }

    const statusEl = createStatusLine(doc, {
        id: resolvedIds.statusId,
        text: isModal
            ? 'Waiting for RavenVault Server Plugin...'
            : 'Server Plugin not detected yet. Complete the 3 steps above and click Check Connection.',
        tone: 'warn',
        state: 'warning',
    });
    append(root, statusEl);

    const actionRow = createEl(doc, 'div');
    if (actionRow) {
        addClasses(actionRow, 'st-vault-rag-action-row');
    }
    const recheckBtn = createButton(doc, {
        id: resolvedIds.recheckId,
        label: isModal ? 'Check Connection & Open RavenVault' : 'Check Connection',
        icon: 'fa-plug-circle-check',
        variant: 'primary',
        size: 'md',
        className: 'st-vault-rag-primary-btn',
        title: 'Check if the RavenVault Server Plugin is now online',
        onClick: typeof onRecheck === 'function' ? onRecheck : null,
    });
    if (actionRow && canAppend(actionRow)) {
        append(actionRow, recheckBtn);
        append(root, actionRow);
    } else {
        append(root, recheckBtn);
    }

    return { root, statusEl, recheckBtn, copyBtns };
}

/**
 * Shared Composite: Zero-LLM Import Toolbar (`layout: 'grid' | 'bar'`).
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
            rootId: 'st_vault_rag_modal_import_bar',
            mdId: 'st_vault_rag_modal_import_md',
            folderId: 'st_vault_rag_modal_import_folder',
            lorebookId: 'st_vault_rag_modal_import_lorebook',
            activeWiId: 'st_vault_rag_modal_import_active_wi',
            ...(ids || {}),
        }
        : {
            rootId: '',
            mdId: 'st_vault_rag_import_md',
            folderId: 'st_vault_rag_import_folder',
            lorebookId: 'st_vault_rag_import_lorebook',
            activeWiId: 'st_vault_rag_import_active_wi',
            hintId: hintId || 'st_vault_rag_drawer_import_target',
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
        addClasses(root, 'st-vault-rag-import-bar');
        const labelSpan = createEl(doc, 'span');
        addClasses(labelSpan, 'st-vault-rag-import-label');
        setText(labelSpan, 'Import into selected vault:');
        append(root, labelSpan);
    } else {
        addClasses(root, 'st-vault-rag-subsection');
        const header = createSectionHeader(doc, {
            title: 'Import & Add Lore',
            hint: targetText || 'Importing into: default',
            hintId: resolvedIds.hintId,
        });
        hintEl = header.hintEl;
        append(root, header.root);
        controlsContainer = createEl(doc, 'div');
        addClasses(controlsContainer, 'st-vault-rag-btn-grid');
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
            ? 'Import one or more .md, .txt, .pdf, .docx, or .epub files directly into the selected vault (0 LLM calls)'
            : 'Import one or more .md, .txt, .pdf, .docx, or .epub files directly into the active vault (0 LLM calls)',
    });
    append(controlsContainer, mdTrigger.labelEl);
    append(controlsContainer, mdTrigger.inputEl);

    const folderTrigger = createFileTrigger(doc, {
        inputId: resolvedIds.folderId,
        label: isBar ? 'Import Folder' : 'Import Obsidian Folder',
        icon: 'fa-folder-open',
        multiple: true,
        directory: true,
        variant: 'secondary',
        size: triggerSize,
        className: triggerClass,
        title: isBar
            ? 'Import an Obsidian or world lore folder (.md and .txt) into the selected vault'
            : 'Import an Obsidian or world lore folder (.md and .txt) while preserving subfolders',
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
            ? 'Import one or more SillyTavern Lorebook .json files into the selected vault (0 LLM calls)'
            : 'Convert one or more SillyTavern Lorebook .json files into cross-linked Markdown notes (0 LLM calls)',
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

    return {
        root,
        hintEl,
        mdInput: mdTrigger.inputEl,
        folderInput: folderTrigger.inputEl,
        lorebookInput: lorebookTrigger.inputEl,
        activeWiBtn,
        triggers: {
            md: mdTrigger,
            folder: folderTrigger,
            lorebook: lorebookTrigger,
        },
    };
}

/**
 * Shared Composite: Optional AI Wiki Compiler (`layout: 'card' | 'disclosure'`).
 */
export function createCompilerSection(doc, {
    layout = 'card',
    showTitle = true,
    ids = {},
    defaultApiUrl = 'http://127.0.0.1:5001/v1',
} = {}) {
    const isDisclosure = layout === 'disclosure';
    const resolvedIds = isDisclosure
        ? {
            rootId: 'st_vault_rag_modal_compiler_details',
            summaryId: 'st_vault_rag_modal_compiler_summary',
            sourceId: 'st_vault_rag_modal_compiler_source',
            customBoxId: 'st_vault_rag_modal_compiler_custom_box',
            urlId: 'st_vault_rag_modal_compiler_api_url',
            testBtnId: 'st_vault_rag_modal_test_compiler_btn',
            statusId: 'st_vault_rag_modal_compiler_status',
            compileLabelId: 'st_vault_rag_modal_compile_doc_label',
            compileInputId: 'st_vault_rag_modal_compile_doc',
            compileActiveNoteBtnId: 'st_vault_rag_modal_compile_active_note_btn',
            mergeTargetId: 'st_vault_rag_modal_merge_target',
            mergeNoteBtnId: 'st_vault_rag_modal_merge_note_btn',
            ...(ids || {}),
        }
        : {
            rootId: 'st_vault_rag_compiler_card',
            sourceId: 'st_vault_rag_compiler_source',
            customBoxId: 'st_vault_rag_compiler_custom_box',
            urlId: 'st_vault_rag_compiler_api_url',
            testBtnId: 'st_vault_rag_test_compiler_btn',
            statusId: 'st_vault_rag_compiler_status',
            compileLabelId: 'st_vault_rag_compile_doc_label',
            compileInputId: 'st_vault_rag_compile_doc',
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
            summary: 'Optional: AI Wiki Compiler',
            open: false,
            className: 'st-vault-rag-modal-compiler',
            bodyClassName: 'st-vault-rag-modal-compiler-body',
        });
        root = disclosure.root;
        detailsEl = disclosure.root;
        summaryEl = disclosure.summaryEl;
        bodyEl = disclosure.bodyEl || root;
    } else {
        root = createEl(doc, 'div');
        if (root) {
            root.id = resolvedIds.rootId;
            addClasses(root, 'st-vault-rag-subsection');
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
            compileActiveNoteBtnEl: null,
            mergeTargetEl: null,
            mergeNoteBtnEl: null,
        };
    }

    if (isDisclosure || !showTitle) {
        const hintEl = createEl(doc, 'small');
        addClasses(hintEl, 'st-vault-rag-hint');
        setText(
            hintEl,
            isDisclosure
                ? 'Optional LLM-powered document splitter into Obsidian wiki pages. Standard imports above use 0 LLM calls.'
                : 'Optional LLM-powered document splitter that turns raw lore docs into cross-linked Obsidian wiki pages. Standard imports above use 0 LLM calls.',
        );
        append(bodyEl, hintEl);
    } else {
        const header = createSectionHeader(doc, {
            title: 'Optional: AI Wiki Compiler',
            hint: 'Optional LLM-powered document splitter that turns raw lore docs into cross-linked Obsidian wiki pages. Standard imports above use 0 LLM calls.',
        });
        append(bodyEl, header.root);
    }

    // Source select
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
        controlNode: sourceEl,
        className: isDisclosure ? 'st-vault-rag-modal-compiler-row' : '',
        title: "Choose between SillyTavern's currently connected LLM API or a custom OpenAI-compatible /v1 endpoint.",
    });
    append(bodyEl, sourceRow.root);

    // Custom /v1 subpanel (hidden by default)
    const customBoxEl = createEl(doc, 'div');
    if (customBoxEl) {
        customBoxEl.id = resolvedIds.customBoxId;
        addClasses(customBoxEl, 'st-vault-rag-subpanel', 'flex-container', 'flexFlowColumn', 'gap5px');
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
        size: isDisclosure ? 'xs' : 'sm',
        className: isDisclosure ? '' : 'flex1 textAlignCenter',
    });

    if (isDisclosure) {
        const customRow = createFieldRow(doc, {
            label: 'Compiler LLM URL:',
            forId: resolvedIds.urlId,
            controlNode: urlEl,
            className: 'st-vault-rag-modal-compiler-row',
        });
        append(customRow.root, testBtnEl);
        append(customBoxEl, customRow.root);
    } else {
        const urlRow = createFieldRow(doc, {
            label: 'Compiler LLM URL:',
            forId: resolvedIds.urlId,
            controlNode: urlEl,
            title: "OpenAI-compatible /v1 endpoint used only by 'AI Compile Doc to Wiki' (e.g. KoboldCpp :5001/v1, Ollama :11434/v1, LM Studio :1234/v1).",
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
        label: 'AI Compile Doc to Wiki',
        icon: 'fa-wand-magic-sparkles',
        accept: '.txt,.md,.pdf,.docx,.epub',
        multiple: true,
        variant: 'secondary',
        size: isDisclosure ? 'xs' : 'sm',
        disabled: true,
        className: isDisclosure ? 'st-vault-rag-compile-btn' : 'textAlignCenter st-vault-rag-compile-btn',
        title: 'Optional AI wiki-splitter: send one or more raw documents to your selected Compiler LLM to generate cross-linked Obsidian wiki pages',
    });

    let compileActiveNoteBtnEl = null;
    let mergeTargetEl = null;
    let mergeNoteBtnEl = null;
    if (isDisclosure) {
        compileActiveNoteBtnEl = createButton(doc, {
            id: resolvedIds.compileActiveNoteBtnId,
            label: 'AI Split Open Note to Wiki',
            icon: 'fa-sitemap',
            variant: 'secondary',
            size: 'xs',
            disabled: true,
            className: 'st-vault-rag-compile-btn st-vault-rag-btn-disabled is-disabled',
            attrs: { 'aria-disabled': 'true' },
            title: 'Select an existing note on the left to split it into cross-linked Obsidian wiki pages (mutes the original note on completion)',
        });
        const compileRow = createEl(doc, 'div');
        addClasses(compileRow, 'st-vault-rag-modal-compiler-row');
        append(compileRow, compileTrigger.labelEl);
        append(compileRow, compileTrigger.inputEl);
        append(compileRow, compileActiveNoteBtnEl);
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
            controlNode: mergeTargetEl,
            className: 'st-vault-rag-modal-compiler-row st-vault-rag-modal-merge-row',
        });
        mergeRow.setDisabled(true);

        mergeNoteBtnEl = createButton(doc, {
            id: resolvedIds.mergeNoteBtnId,
            label: 'AI Merge Into Target',
            icon: 'fa-code-merge',
            variant: 'secondary',
            size: 'xs',
            disabled: true,
            className: 'st-vault-rag-compile-btn st-vault-rag-btn-disabled is-disabled',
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
    boxClassName = 'st-vault-rag-modal-preview-box',
    hidden = false,
    rows = 3,
    placeholder = 'Last retrieved lore preview will appear here...',
    ariaLabel = 'Last retrieved lore preview',
    className = '',
} = {}) {
    const textareaEl = createEl(doc, 'textarea');
    if (textareaEl) {
        if (id) textareaEl.id = id;
        addClasses(textareaEl, 'text_pole', 'st-vault-rag-preview', className);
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
            addClasses(boxEl, boxClassName || 'st-vault-rag-modal-preview-box');
            if (hidden) {
                setHiddenFlag(boxEl, true);
            }
            append(boxEl, textareaEl);
        }
        return { root: boxEl, textareaEl };
    }

    return { root: textareaEl, textareaEl };
}

/**
 * RavenVault Shared Atom -> Molecule DOM Composition Library (`v2.2`).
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
 * Wrap a native `<select>` in an unbordered container with a Font Awesome chevron caret
 * so dropdowns are unmistakably distinct from text inputs across all SmartThemes.
 */
function wrapSelectWithCaret(doc, selectEl, extraClass = '') {
    if (!selectEl || !hasDocument(doc)) return selectEl;
    const wrap = createEl(doc, 'span');
    if (!wrap || !canAppend(wrap)) return selectEl;
    addClasses(wrap, 'st-vault-rag-select-wrap', extraClass);
    addClasses(selectEl, 'st-vault-rag-select-native');
    append(wrap, selectEl);
    append(wrap, createIcon(doc, 'fa-chevron-down', 'st-vault-rag-select-caret'));
    return wrap;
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
 * Create a keyboard-operable `<label class="menu_button" role="button">` trigger
 * paired with a hidden `<input type="file">`.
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
    let currentlyDisabled = Boolean(disabled);

    if (labelEl) {
        if (labelId) labelEl.id = labelId;
        if (inputId) {
            setAttr(labelEl, 'for', inputId);
            if ('htmlFor' in labelEl) {
                labelEl.htmlFor = inputId;
            }
        }
        setAttr(labelEl, 'role', 'button');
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

        const isGated = () => Boolean(
            currentlyDisabled
            || inputEl?.disabled
            || labelEl?.getAttribute?.('aria-disabled') === 'true',
        );

        labelEl.addEventListener?.('click', (ev) => {
            if (isGated()) {
                ev?.preventDefault?.();
                ev?.stopPropagation?.();
            }
        });

        labelEl.addEventListener?.('keydown', (ev) => {
            const key = ev?.key;
            if (key === 'Enter' || key === ' ') {
                ev?.preventDefault?.();
                if (!isGated()) {
                    inputEl?.click?.();
                } else {
                    ev?.stopPropagation?.();
                }
            }
        });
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
        currentlyDisabled = isDisabled;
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
            setAttr(labelEl, 'tabindex', isDisabled ? '-1' : '0');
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
 * Create an inline live activity / progress bar with a Font Awesome spinner
 * for immediate (<400ms Doherty Threshold) feedback during uploads, indexing, and sync.
 */
export function createActivityBar(doc, {
    id = '',
    text = '',
    hidden = true,
    className = '',
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, spinnerEl: null, textEl: null, setActivity: () => {} };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-activity-bar', className);
    setAttr(root, 'role', 'status');
    setAttr(root, 'aria-live', 'polite');
    setAttr(root, 'aria-busy', hidden ? 'false' : 'true');

    const spinnerEl = createIcon(doc, 'fa-spinner fa-spin', 'st-vault-rag-activity-spinner');
    const textEl = createEl(doc, 'span');
    if (textEl) {
        addClasses(textEl, 'st-vault-rag-activity-text');
        setText(textEl, text);
    }
    append(root, spinnerEl);
    append(root, textEl);
    setHiddenFlag(root, hidden);

    function setActivity(message = '') {
        const msg = String(message ?? '').trim();
        const active = Boolean(msg);
        if (textEl) {
            setText(textEl, msg);
        } else {
            setText(root, msg);
        }
        setAttr(root, 'aria-busy', active ? 'true' : 'false');
        setHiddenFlag(root, !active);
    }

    return { root, spinnerEl, textEl, setActivity };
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
            const innerControl = controlNode?.classList?.contains?.('st-vault-rag-select-wrap')
                ? (controlNode.querySelector?.('select') || controlNode)
                : controlNode;
            if ('disabled' in innerControl) {
                innerControl.disabled = isDisabled;
            }
            setAttr(innerControl, 'aria-disabled', isDisabled ? 'true' : 'false');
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
 * Create a `<details>` progressive-disclosure shell with unified Font Awesome caret and body container.
 */
export function createDisclosure(doc, {
    id = '',
    summaryId = '',
    summary = '',
    tag = '',
    open = false,
    inline = false,
    className = '',
    bodyClassName = '',
} = {}) {
    const root = createEl(doc, 'details');
    if (!root) {
        return { root: null, summaryEl: null, bodyEl: null };
    }
    if (id) root.id = id;
    addClasses(root, inline ? 'st-vault-rag-inline-details' : 'st-vault-rag-details', className);
    if (open) {
        if ('open' in root) root.open = true;
        setAttr(root, 'open', '');
    } else if ('open' in root) {
        root.open = false;
    }

    const summaryEl = createEl(doc, 'summary');
    if (summaryEl) {
        if (summaryId) summaryEl.id = summaryId;
        addClasses(summaryEl, inline ? 'st-vault-rag-inline-summary' : 'st-vault-rag-details-summary');
        if (canAppend(summaryEl)) {
            append(
                summaryEl,
                createIcon(doc, 'fa-chevron-right', inline ? 'st-vault-rag-inline-caret' : 'st-vault-rag-details-caret'),
            );
            const labelSpan = createEl(doc, 'span');
            setText(labelSpan, summary);
            append(summaryEl, labelSpan);
            if (tag) {
                const tagSpan = createEl(doc, 'span');
                addClasses(tagSpan, 'st-vault-rag-disclosure-tag');
                setText(tagSpan, tag);
                append(summaryEl, tagSpan);
            }
        } else {
            setText(summaryEl, summary);
        }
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
 * Create an inline non-modal `[role="region"]` confirmation & unsaved-changes guard strip.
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
    setAttr(root, 'role', 'region');
    if (messageId) {
        setAttr(root, 'aria-labelledby', messageId);
    } else {
        setAttr(root, 'aria-label', 'Confirmation required');
    }
    setHiddenFlag(root, true);

    const messageEl = createEl(doc, 'span');
    if (messageEl) {
        if (messageId) messageEl.id = messageId;
        addClasses(messageEl, 'st-vault-rag-confirm-message');
        setAttr(messageEl, 'role', 'status');
        setAttr(messageEl, 'aria-live', 'assertive');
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
    bodySnippet = '',
    onToggle = null,
    onPin = null,
    onSelect = null,
} = {}) {
    const relPath = String(note?.rel_path ?? note?.relPath ?? '');
    const title = String(note?.title || relPath);
    const isDisabled = Boolean(note?.disabled);
    const isRagOff = note?.ragEnabled === false;
    const isSecret = String(note?.visibility ?? '').trim().toLowerCase() === 'secret';
    const isMuted = isDisabled || isRagOff;
    const isPinned = Boolean(note?.pinned);
    const isYamlConstant = Boolean(note?.yamlConstant);
    const active = Boolean(isActive);
    const snippetText = String(bodySnippet ?? '').trim();

    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            toggleEl: null,
            selectEl: null,
            snippetEl: null,
            tokenEl: null,
            secretBadgeEl: null,
            badgeEl: null,
            pinEl: null,
        };
    }
    addClasses(root, 'st-vault-rag-note-row');
    if (isDisabled) addClasses(root, 'is-disabled');
    if (active) addClasses(root, 'is-active');
    setAttr(root, 'role', 'listitem');
    setAttr(root, 'data-rel-path', relPath);
    setDataset(root, 'relPath', relPath);

    let pinEl = null;
    let snippetEl = null;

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
        if (snippetText) {
            snippetEl = createEl(doc, 'span');
            if (snippetEl) {
                addClasses(snippetEl, 'st-vault-rag-note-snippet');
                setText(snippetEl, snippetText);
                snippetEl.title = snippetText;
                setAttr(snippetEl, 'title', snippetText);
                append(selectEl, snippetEl);
            }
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

    let secretBadgeEl = null;
    if (isSecret) {
        secretBadgeEl = createBadge(doc, {
            text: 'Secret',
            tone: 'accent',
            className: 'st-vault-rag-note-badge st-vault-rag-note-secret-badge',
        });
        append(root, secretBadgeEl);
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

    return { root, toggleEl, selectEl, snippetEl, tokenEl, secretBadgeEl, badgeEl, pinEl };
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

    const activityBar = createActivityBar(doc, {
        id: id === 'st_vault_rag_empty_onboarding'
            ? 'st_vault_rag_onboarding_activity'
            : (id ? `${id}_activity` : 'st_vault_rag_onboarding_activity'),
        hidden: true,
    });
    if (activityBar.root) {
        append(root, activityBar.root);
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

    return {
        root,
        titleEl,
        descEl,
        actionsEl,
        actionMap,
        activityBar,
        activityEl: activityBar.root,
    };
}

/**
 * Shared Composite: 3-step Server Plugin Setup Walkthrough (`mode: 'drawer' | 'modal'`).
 */
export function createWalkthroughView(doc, {
    mode = 'drawer',
    variant = 'self_hosted',
    detail = '',
    ids = {},
    onCopy = null,
    onRecheck = null,
} = {}) {
    const isModal = mode === 'modal';
    const isNimoMultiplayer = variant === 'nimo_multiplayer';
    const isNimoBranch = variant === 'nimo_branch';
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

    const header = createEl(doc, 'div');
    if (header) {
        addClasses(header, 'st-vault-rag-walkthrough-header');
        append(header, createIcon(doc, 'fa-feather-pointed', 'st-vault-rag-walkthrough-icon'));

        const heading = createEl(doc, 'div');
        if (heading) {
            addClasses(heading, 'st-vault-rag-walkthrough-heading');
            const titleEl = createEl(doc, 'div');
            addClasses(titleEl, 'st-vault-rag-walkthrough-title');
            setText(
                titleEl,
                isNimoMultiplayer
                    ? 'RavenVault Paused on Multiplayer'
                    : (isNimoBranch ? 'Switch RavenVault to the NimoTavern Branch' : 'Finish Setting Up RavenVault'),
            );
            append(heading, titleEl);

            const introEl = createEl(doc, 'small');
            addClasses(introEl, 'st-vault-rag-hint');
            setText(
                introEl,
                isNimoMultiplayer
                    ? 'Extensions and server plugins are turned off on NimoTavern Multiplayer so every player\u2019s chats stay private. Switch back to your private tavern to use your Markdown vaults.'
                    : isNimoBranch
                        ? 'NimoTavern runs server plugins inside your browser via NimoFramework. Switch this extension to the nimo branch to enable RavenVault.'
                        : (isModal
                            ? 'SillyTavern installed the RavenVault browser UI! Enable the companion Server Plugin so RavenVault can index and search your Markdown vaults locally.'
                            : 'Browser UI is installed! Enable the companion Server Plugin so RavenVault can index your Markdown notes locally.'),
            );
            append(heading, introEl);
            append(header, heading);
        }
        append(root, header);
    }

    const copyBtns = [];
    const stepsList = !isNimoMultiplayer ? createEl(doc, 'ol') : null;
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
            addClasses(step2, 'st-vault-rag-walkthrough-step');
            const step2Label = createEl(doc, 'div');
            addClasses(step2Label, 'st-vault-rag-walkthrough-step-label');
            const step2Bold = createEl(doc, 'b');
            setText(step2Bold, '2. Reload NimoTavern');
            append(step2Label, step2Bold);
            append(step2, step2Label);

            const step2Desc = createEl(doc, 'small');
            addClasses(step2Desc, 'st-vault-rag-hint');
            setText(
                step2Desc,
                'Reload the page so NimoFramework starts the browser backend, then click Check Connection below.',
            );
            append(step2, step2Desc);
            append(stepsList, step2);
        } else {
            addCodeStep({
                titleText: '1. Install the Server Plugin',
                parenPrefix: isModal
                    ? '(run inside your SillyTavern root folder, where server.js & plugins.js live)'
                    : '(from your SillyTavern root folder)',
                codeText: 'node plugins.js install https://github.com/cremefriache/RavenVault.git',
                copyTitle: 'Copy plugin install command',
            });

            addCodeStep({
                titleText: '2. Enable Server Plugins',
                parenPrefix: '(in ',
                parenCode: 'SillyTavern/config.yaml',
                parenSuffix: ')',
                codeText: 'enableServerPlugins: true',
                copyTitle: 'Copy config.yaml setting',
            });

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
        }

        append(root, stepsList);
    }

    const cleanDetail = String(detail ?? '').trim();
    const defaultStatusText = isNimoMultiplayer
        ? (cleanDetail || 'RavenVault is paused on NimoTavern Multiplayer.')
        : isNimoBranch
            ? (cleanDetail || 'NimoFramework backend not loaded yet. Switch to the nimo branch and reload.')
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

    const activityBar = isBar
        ? null
        : createActivityBar(doc, {
            id: resolvedIds.activityId || 'st_vault_rag_drawer_import_activity',
            hidden: true,
        });
    if (activityBar?.root) {
        append(root, activityBar.root);
    }

    return {
        root,
        hintEl,
        mdInput: mdTrigger.inputEl,
        folderInput: folderTrigger.inputEl,
        lorebookInput: lorebookTrigger.inputEl,
        activeWiBtn,
        activityBar,
        activityEl: activityBar?.root || null,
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
    inline = false,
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
            cancelBtnId: 'st_vault_rag_modal_cancel_compile_btn',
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
            cancelBtnId: 'st_vault_rag_cancel_compile_btn',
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
            cancelBtnEl: null,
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
                ? 'Use an LLM to turn raw documents or open notes into cross-linked wiki pages, or merge notes together.'
                : 'Use an LLM to turn raw lore documents into cross-linked wiki pages. Direct imports above use 0 LLM calls.',
        );
        append(bodyEl, hintEl);
    } else {
        const header = createSectionHeader(doc, {
            title: 'AI Wiki Builder',
            hint: 'Use an LLM to turn raw lore documents into cross-linked wiki pages. Direct imports above use 0 LLM calls.',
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
        className: isDisclosure ? 'st-vault-rag-modal-compiler-row' : '',
        title: "Choose between SillyTavern's currently connected LLM API or a custom OpenAI-compatible /v1 endpoint.",
    });
    append(bodyEl, sourceRow.root);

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
        label: 'AI Import & Split Doc',
        icon: 'fa-wand-magic-sparkles',
        accept: '.txt,.md,.pdf,.docx,.epub',
        multiple: true,
        variant: 'secondary',
        size: isDisclosure ? 'xs' : 'sm',
        disabled: true,
        className: isDisclosure ? 'st-vault-rag-compile-btn' : 'textAlignCenter st-vault-rag-compile-btn',
        title: 'Upload one or more raw documents to your selected Compiler LLM to generate cross-linked wiki pages',
    });

    const cancelBtnEl = createButton(doc, {
        id: resolvedIds.cancelBtnId,
        label: isDisclosure ? 'Cancel' : 'Cancel Compilation',
        icon: 'fa-ban',
        variant: 'destructive',
        size: isDisclosure ? 'xs' : 'sm',
        className: isDisclosure ? 'st-vault-rag-danger-btn' : 'textAlignCenter st-vault-rag-danger-btn',
        title: 'Abort the currently running AI Wiki Builder operation',
    });
    setHiddenFlag(cancelBtnEl, true);

    let compileActiveNoteBtnEl = null;
    let mergeTargetEl = null;
    let mergeNoteBtnEl = null;
    if (isDisclosure) {
        compileActiveNoteBtnEl = createButton(doc, {
            id: resolvedIds.compileActiveNoteBtnId,
            label: 'AI Split Open Note',
            icon: 'fa-sitemap',
            variant: 'secondary',
            size: 'xs',
            disabled: true,
            className: 'st-vault-rag-compile-btn st-vault-rag-btn-disabled is-disabled',
            attrs: { 'aria-disabled': 'true' },
            title: 'Select an existing note on the left to split it into cross-linked wiki pages (mutes the original note on completion)',
        });
        const compileRow = createEl(doc, 'div');
        addClasses(compileRow, 'st-vault-rag-modal-compiler-row');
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

/* ==========================================================================
   Zero-Dependency Client Markdown & YAML Mirror (`v2.2`)
   ========================================================================== */

const CLIENT_CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const CLIENT_BOLD_HEADING_RE = /^\*\*([^*\n]{2,70})\*\*:?\s*$/;
const CLIENT_CANONICAL_KEYS = new Set([
    'id', 'title', 'type', 'visibility', 'secret',
    'known_by', 'knownby', 'witnesses',
    'aliases', 'alias', 'tags', 'tag',
    'summary', 'rag', 'enabled', 'draft',
    'constant', 'always', 'pinned',
]);
const CLIENT_RESERVED_COMPOSE_KEYS = new Set([
    'id', 'title', 'type', 'visibility', 'known_by',
    'aliases', 'tags', 'summary', 'rag', 'constant',
]);

export function estimateTokensClient(text) {
    const str = String(text ?? '').trim();
    if (!str) return 0;
    const cjkMatches = str.match(CLIENT_CJK_SCRIPT_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const cjkTokens = Math.ceil(cjkCount * 1.5);
    const nonCjkText = cjkCount > 0 ? str.replace(CLIENT_CJK_SCRIPT_RE, '').trim() : str;
    if (!nonCjkText) return cjkTokens;
    const charEstimate = Math.ceil(nonCjkText.length / 3.8);
    const words = nonCjkText.split(/\s+/).length;
    const wordEstimate = Math.ceil(words * 1.35);
    return cjkTokens + Math.max(charEstimate, wordEstimate);
}

function normalizeLookupKeyClient(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/^\[\[|\]\]$/g, '')
        .split('|')[0]
        .split('#')[0]
        .trim()
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        .replace(/\.md$/i, '')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function unwrapWikilinkTargetClient(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]$/);
    if (!m) return str;
    return m[1].trim();
}

function unwrapWikilinkTextClient(raw) {
    const str = String(raw ?? '').trim();
    const m = str.match(/^\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]$/);
    if (!m) return str;
    return (m[2] ?? m[1]).trim();
}

function toStringListClient(value) {
    if (Array.isArray(value)) {
        return value.flatMap(v => (v == null ? [] : [String(v).trim()])).filter(Boolean);
    }
    if (typeof value === 'string' && value.trim()) {
        return [value.trim()];
    }
    return [];
}

function dedupeStringsClient(items) {
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const trimmed = String(item ?? '').trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(trimmed);
    }
    return out;
}

function setSafePropertyClient(target, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(target, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
        return;
    }
    target[key] = value;
}

function stripYamlCommentClient(rawLine) {
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < rawLine.length; i += 1) {
        const ch = rawLine[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"' && (inDouble || i === 0 || /[\s:\[,{]/.test(rawLine[i - 1]))) {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && rawLine[i + 1] === "'") {
                i += 1;
                continue;
            }
            if (inSingle || i === 0 || /[\s:\[,{]/.test(rawLine[i - 1])) {
                inSingle = !inSingle;
            }
            continue;
        }
        if (!inSingle && !inDouble && ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
            return rawLine.slice(0, i);
        }
    }
    return rawLine;
}

function unescapeDoubleQuotedClient(inner) {
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        const next = inner[i + 1];
        if (next === undefined) {
            throw new Error('Trailing escape in double-quoted YAML string.');
        }
        i += 1;
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '\\') out += '\\';
        else if (next === '"') out += '"';
        else out += next;
    }
    return out;
}

function parseQuotedScalarClient(raw, lineNo) {
    const trimmed = raw.trim();
    const quote = trimmed[0];
    let escaped = false;
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (quote === '"') {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === '\\') {
                escaped = true;
                continue;
            }
            if (ch === '"') {
                endIdx = i;
                break;
            }
        } else {
            if (ch === "'") {
                if (trimmed[i + 1] === "'") {
                    i += 1;
                    continue;
                }
                endIdx = i;
                break;
            }
        }
    }
    if (endIdx === -1 || endIdx !== trimmed.length - 1) {
        throw new Error(`Malformed quoted YAML scalar on line ${lineNo}.`);
    }
    const inner = trimmed.slice(1, -1);
    return quote === '"'
        ? unescapeDoubleQuotedClient(inner)
        : inner.replace(/''/g, "'");
}

function splitTopLevelCommasClient(inner, openChar, closeChar, lineNo) {
    const items = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    const stack = [];
    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (inDouble && ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            current += ch;
            continue;
        }
        if (!inDouble && ch === "'") {
            if (inSingle && inner[i + 1] === "'") {
                current += "''";
                i += 1;
                continue;
            }
            inSingle = !inSingle;
            current += ch;
            continue;
        }
        if (!inSingle && !inDouble) {
            if (ch === '[' || ch === '{') {
                stack.push(ch === '[' ? ']' : '}');
            } else if (ch === ']' || ch === '}') {
                const expected = stack.pop();
                if (expected !== ch) {
                    throw new Error(`Mismatched '${ch}' in inline YAML collection on line ${lineNo}.`);
                }
            } else if (ch === ',' && stack.length === 0) {
                items.push(current);
                current = '';
                continue;
            }
        }
        current += ch;
    }
    if (inSingle || inDouble || stack.length > 0) {
        throw new Error(`Unclosed '${openChar}' or quote in inline YAML collection on line ${lineNo}.`);
    }
    items.push(current);
    return items;
}

function parseKeyValueStrictClient(line, lineNo) {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let key = '';
    let restIdx = -1;
    if (trimmed[0] === '"' || trimmed[0] === "'") {
        const quote = trimmed[0];
        let escaped = false;
        let closeIdx = -1;
        for (let i = 1; i < trimmed.length; i += 1) {
            const ch = trimmed[i];
            if (quote === '"') {
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === '\\') {
                    escaped = true;
                    continue;
                }
                if (ch === '"') {
                    closeIdx = i;
                    break;
                }
            } else if (ch === "'") {
                if (trimmed[i + 1] === "'") {
                    i += 1;
                    continue;
                }
                closeIdx = i;
                break;
            }
        }
        if (closeIdx === -1) {
            throw new Error(`Unclosed quote in YAML key on line ${lineNo}.`);
        }
        const rawKey = trimmed.slice(0, closeIdx + 1);
        key = parseQuotedScalarClient(rawKey, lineNo);
        const afterKey = trimmed.slice(closeIdx + 1);
        const colonMatch = afterKey.match(/^\s*:(?:\s+(.*)|\s*)$/);
        if (!colonMatch) {
            throw new Error(`Invalid YAML mapping syntax after key on line ${lineNo}.`);
        }
        return { key, rest: (colonMatch[1] ?? '').trim() };
    }

    let inBracket = 0;
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (ch === '[' || ch === '{') inBracket += 1;
        else if ((ch === ']' || ch === '}') && inBracket > 0) inBracket -= 1;
        else if (ch === ':' && inBracket === 0) {
            const nextCh = trimmed[i + 1];
            if (nextCh === undefined || /\s/.test(nextCh)) {
                restIdx = i;
                break;
            }
        }
    }
    if (restIdx <= 0) {
        throw new Error(`Invalid YAML mapping on line ${lineNo}: expected 'key: value'.`);
    }
    key = trimmed.slice(0, restIdx).trim();
    if (!key) {
        throw new Error(`Empty YAML mapping key on line ${lineNo}.`);
    }
    return { key, rest: trimmed.slice(restIdx + 1).trim() };
}

function parseInlineValueStrictClient(raw, lineNo) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;
    if (trimmed[0] === '"' || trimmed[0] === "'") {
        return parseQuotedScalarClient(trimmed, lineNo);
    }
    if (trimmed.startsWith('[')) {
        if (!trimmed.endsWith(']')) {
            throw new Error(`Unclosed '[' in YAML inline array on line ${lineNo}.`);
        }
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        const parts = splitTopLevelCommasClient(inner, '[', ']', lineNo);
        const arr = [];
        for (let i = 0; i < parts.length; i += 1) {
            const part = parts[i].trim();
            if (!part) {
                if (i === parts.length - 1) continue;
                throw new Error(`Empty element in YAML inline array on line ${lineNo}.`);
            }
            arr.push(parseInlineValueStrictClient(part, lineNo));
        }
        return arr;
    }
    if (trimmed.startsWith('{')) {
        if (!trimmed.endsWith('}')) {
            throw new Error(`Unclosed '{' in YAML inline object on line ${lineNo}.`);
        }
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return {};
        const parts = splitTopLevelCommasClient(inner, '{', '}', lineNo);
        const obj = {};
        for (let i = 0; i < parts.length; i += 1) {
            const part = parts[i].trim();
            if (!part) {
                if (i === parts.length - 1) continue;
                throw new Error(`Empty entry in YAML inline object on line ${lineNo}.`);
            }
            const kv = parseKeyValueStrictClient(part, lineNo);
            setSafePropertyClient(obj, kv.key, kv.rest === '' ? null : parseInlineValueStrictClient(kv.rest, lineNo));
        }
        return obj;
    }
    if (trimmed.includes(']')) {
        throw new Error(`Unexpected ']' in YAML scalar on line ${lineNo}.`);
    }
    if (trimmed.includes('}')) {
        throw new Error(`Unexpected '}' in YAML scalar on line ${lineNo}.`);
    }
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null' || trimmed === '~') return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num)) return num;
    }
    return trimmed;
}

export function fallbackParseYamlStrictClient(yamlText) {
    const rawLines = String(yamlText ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    const tokens = [];
    for (let i = 0; i < rawLines.length; i += 1) {
        const lineNo = i + 1;
        const rawLine = rawLines[i];
        const leadingMatch = rawLine.match(/^([ \t]*)/);
        const leading = leadingMatch ? leadingMatch[1] : '';
        if (leading.includes('\t') && rawLine.trim().length > 0) {
            throw new Error(`Tab indentation is not allowed in YAML frontmatter on line ${lineNo}.`);
        }
        const withoutComment = stripYamlCommentClient(rawLine);
        if (!withoutComment.trim()) continue;
        tokens.push({
            lineNo,
            indent: leading.length,
            text: withoutComment.trim(),
        });
    }

    if (tokens.length === 0) return {};

    const rootObj = {};
    const stack = [{ type: 'map', indent: -1, value: rootObj, pendingKey: null, pendingIndent: -1 }];

    for (const tok of tokens) {
        const { lineNo, indent, text } = tok;
        const seqMatch = text.match(/^-(?:\s+(.*))?$/);
        const isSeqItem = Boolean(seqMatch);

        let top = stack[stack.length - 1];
        if (top.type === 'map' && top.pendingKey !== null) {
            if (isSeqItem && indent >= top.pendingIndent) {
                const arr = [];
                setSafePropertyClient(top.value, top.pendingKey, arr);
                top.pendingKey = null;
                top.pendingIndent = -1;
                stack.push({ type: 'seq', indent, value: arr });
            } else if (!isSeqItem && indent > top.pendingIndent) {
                const childMap = {};
                setSafePropertyClient(top.value, top.pendingKey, childMap);
                top.pendingKey = null;
                top.pendingIndent = -1;
                stack.push({ type: 'map', indent, value: childMap, pendingKey: null, pendingIndent: -1 });
            } else {
                top.pendingKey = null;
                top.pendingIndent = -1;
            }
        }

        while (stack.length > 1) {
            top = stack[stack.length - 1];
            if (top.type === 'seq') {
                if (indent < top.indent || (!isSeqItem && indent === top.indent)) {
                    stack.pop();
                    continue;
                }
                break;
            }
            if (indent < top.indent) {
                stack.pop();
                continue;
            }
            break;
        }

        top = stack[stack.length - 1];

        if (isSeqItem) {
            if (top.type !== 'seq' || indent !== top.indent) {
                throw new Error(`Unexpected sequence item on line ${lineNo}.`);
            }
            const itemRest = (seqMatch[1] ?? '').trim();
            if (!itemRest) {
                top.value.push(null);
                continue;
            }
            // Support `- key: val` object items inside sequences
            if (/^(?:[A-Za-z0-9_.-]+|"[^"]*"|'[^']*')\s*:(?:\s|$)/.test(itemRest)) {
                const kv = parseKeyValueStrictClient(itemRest, lineNo);
                const itemObj = {};
                const itemMapIndent = indent + text.indexOf(itemRest);
                const frame = { type: 'map', indent: itemMapIndent, value: itemObj, pendingKey: null, pendingIndent: -1 };
                if (kv.rest === '') {
                    setSafePropertyClient(itemObj, kv.key, null);
                    frame.pendingKey = kv.key;
                    frame.pendingIndent = itemMapIndent;
                } else {
                    setSafePropertyClient(itemObj, kv.key, parseInlineValueStrictClient(kv.rest, lineNo));
                }
                top.value.push(itemObj);
                stack.push(frame);
            } else {
                top.value.push(parseInlineValueStrictClient(itemRest, lineNo));
            }
            continue;
        }

        if (top.type !== 'map') {
            throw new Error(`Invalid YAML indentation on line ${lineNo}.`);
        }
        if (top.indent === -1) {
            if (indent !== 0) {
                throw new Error(`Invalid root indentation on line ${lineNo}.`);
            }
            top.indent = 0;
        } else if (indent !== top.indent) {
            throw new Error(`Invalid YAML indentation on line ${lineNo}.`);
        }

        const kv = parseKeyValueStrictClient(text, lineNo);
        if (kv.rest === '') {
            setSafePropertyClient(top.value, kv.key, null);
            top.pendingKey = kv.key;
            top.pendingIndent = indent;
        } else {
            setSafePropertyClient(top.value, kv.key, parseInlineValueStrictClient(kv.rest, lineNo));
        }
    }

    return rootObj;
}

const CLIENT_YAML_IDENTIFIER_KEY_RE = /^[A-Za-z0-9_.-]+$/;
const CLIENT_YAML_UNSAFE_PLAIN_CHAR_RE = /[:#{}\[\],&*!|>'"%@`\\]/;
const CLIENT_YAML_CONTROL_ESCAPE_RE = /[\n\r\t]/;
const CLIENT_YAML_LITERAL_WORD_RE = /^(?:true|false|yes|no|on|off|null|~|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/i;

function quoteYamlDoubleStringClient(str) {
    return `"${String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}

function formatYamlKeyClient(key) {
    const str = String(key ?? '');
    if (!str || !CLIENT_YAML_IDENTIFIER_KEY_RE.test(str) || CLIENT_YAML_LITERAL_WORD_RE.test(str)) {
        return quoteYamlDoubleStringClient(str);
    }
    return str;
}

function formatYamlScalarClient(val) {
    if (val === null || val === undefined) return 'null';
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'null';
    const str = String(val);
    const needsQuote = (
        str === ''
        || /^\s|\s$/.test(str)
        || CLIENT_YAML_UNSAFE_PLAIN_CHAR_RE.test(str)
        || /\[\[|\]\]/.test(str)
        || CLIENT_YAML_CONTROL_ESCAPE_RE.test(str)
        || CLIENT_YAML_LITERAL_WORD_RE.test(str)
        || /^(?:-\s|-|\?\s|\?)/.test(str)
    );
    if (!needsQuote) return str;
    return quoteYamlDoubleStringClient(str);
}

function stringifyYamlValueClient(value, indentLevel) {
    const pad = '  '.repeat(indentLevel);
    if (Array.isArray(value)) {
        if (value.length === 0) return ['[]'];
        const lines = [];
        for (const item of value) {
            if (Array.isArray(item)) {
                if (item.length === 0) {
                    lines.push(`${pad}- []`);
                } else {
                    lines.push(`${pad}-`);
                    lines.push(...stringifyYamlValueClient(item, indentLevel + 1));
                }
            } else if (item && typeof item === 'object') {
                const entries = Object.entries(item);
                if (entries.length === 0) {
                    lines.push(`${pad}- {}`);
                } else {
                    entries.filter(([, v]) => v !== undefined).forEach(([k, v], idx) => {
                        const prefix = idx === 0 ? `${pad}- ` : `${pad}  `;
                        const fmtKey = formatYamlKeyClient(k);
                        if (Array.isArray(v)) {
                            if (v.length === 0) {
                                lines.push(`${prefix}${fmtKey}: []`);
                            } else {
                                lines.push(`${prefix}${fmtKey}:`);
                                lines.push(...stringifyYamlValueClient(v, indentLevel + 2));
                            }
                        } else if (v && typeof v === 'object') {
                            const subEntries = Object.entries(v).filter(([, sv]) => sv !== undefined);
                            if (subEntries.length === 0) {
                                lines.push(`${prefix}${fmtKey}: {}`);
                            } else {
                                lines.push(`${prefix}${fmtKey}:`);
                                lines.push(...stringifyYamlValueClient(v, indentLevel + 2));
                            }
                        } else {
                            lines.push(`${prefix}${fmtKey}: ${formatYamlScalarClient(v)}`);
                        }
                    });
                }
            } else {
                lines.push(`${pad}- ${formatYamlScalarClient(item)}`);
            }
        }
        return lines;
    }
    if (value && typeof value === 'object') {
        const entries = Object.entries(value).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return ['{}'];
        const lines = [];
        for (const [k, v] of entries) {
            const fmtKey = formatYamlKeyClient(k);
            if (Array.isArray(v)) {
                if (v.length === 0) {
                    lines.push(`${pad}${fmtKey}: []`);
                } else {
                    lines.push(`${pad}${fmtKey}:`);
                    lines.push(...stringifyYamlValueClient(v, indentLevel + 1));
                }
            } else if (v && typeof v === 'object') {
                const subEntries = Object.entries(v).filter(([, sv]) => sv !== undefined);
                if (subEntries.length === 0) {
                    lines.push(`${pad}${fmtKey}: {}`);
                } else {
                    lines.push(`${pad}${fmtKey}:`);
                    lines.push(...stringifyYamlValueClient(v, indentLevel + 1));
                }
            } else {
                lines.push(`${pad}${fmtKey}: ${formatYamlScalarClient(v)}`);
            }
        }
        return lines;
    }
    return [`${pad}${formatYamlScalarClient(value)}`];
}

export function fallbackStringifyYamlClient(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return '';
    }
    if (Object.keys(obj).length === 0) {
        return '';
    }
    return stringifyYamlValueClient(obj, 0).join('\n');
}

function parseFenceOpenClient(line) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) return null;
    const markerChar = m[1][0];
    const markerLen = m[1].length;
    if (markerChar === '`' && m[2].includes('`')) return null;
    return { char: markerChar, len: markerLen };
}

function isFenceCloseClient(line, openChar, openLen) {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (!m) return false;
    return m[1][0] === openChar && m[1].length >= openLen;
}

function splitOversizedSectionBodyClient(body, maxSectionTokens = 320) {
    const trimmed = String(body ?? '').trim();
    if (!trimmed) return [];
    if (estimateTokensClient(trimmed) <= maxSectionTokens) {
        return [trimmed];
    }
    const paragraphs = trimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    const chunks = [];
    let current = [];
    const flushCurrent = () => {
        if (current.length > 0) {
            chunks.push(current.join('\n\n'));
            current = [];
        }
    };
    for (const para of paragraphs) {
        const paraTokens = estimateTokensClient(para);
        if (paraTokens > maxSectionTokens) {
            flushCurrent();
            const units = para.includes('\n')
                ? para.split(/\n+/).map(u => u.trim()).filter(Boolean)
                : para.split(/(?<=[.!?])\s+/).map(u => u.trim()).filter(Boolean);
            let unitBuf = [];
            const sep = para.includes('\n') ? '\n' : ' ';
            for (const u of units) {
                if (unitBuf.length > 0 && estimateTokensClient([...unitBuf, u].join(sep)) > maxSectionTokens) {
                    chunks.push(unitBuf.join(sep));
                    unitBuf = [];
                }
                unitBuf.push(u);
            }
            if (unitBuf.length > 0) chunks.push(unitBuf.join(sep));
            continue;
        }
        if (current.length > 0 && estimateTokensClient([...current, para].join('\n\n')) > maxSectionTokens) {
            flushCurrent();
        }
        current.push(para);
    }
    flushCurrent();
    return chunks;
}

function parseBoldHeadingCandidateClient(line) {
    const match = String(line ?? '').match(CLIENT_BOLD_HEADING_RE);
    if (!match) return null;
    const candidate = match[1].replace(/:\s*$/, '').trim();
    if (candidate.length < 2 || /[.!?]$/.test(candidate)) return null;
    return candidate;
}

function parseOptionalBooleanClient(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'true' || lower === 'yes' || lower === 'on') return true;
        if (lower === 'false' || lower === 'no' || lower === 'off') return false;
    }
    return undefined;
}

function looksLikeYamlBlockClient(yamlText) {
    const lines = String(yamlText ?? '').split('\n');
    let hasKey = false;
    for (const rawLine of lines) {
        const line = stripYamlCommentClient(rawLine).trimEnd();
        if (!line.trim()) continue;
        if (/^(?:[A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+')\s*:/.test(line)) {
            hasKey = true;
            continue;
        }
        if (/^\s*-\s+/.test(line) || /^\s+\S/.test(line)) {
            continue;
        }
        return false;
    }
    return hasKey;
}

function isMarkdownHorizontalRuleBlockClient(innerText) {
    const lines = String(innerText ?? '').split('\n');
    const firstNonEmptyIdx = lines.findIndex(l => l.trim() !== '');
    if (firstNonEmptyIdx === -1) return false;
    const firstNonEmpty = lines[firstNonEmptyIdx].trim();
    if (/^#{1,6}\s+/.test(firstNonEmpty)) return true;
    if (firstNonEmptyIdx > 0 && !looksLikeYamlBlockClient(innerText)) return true;
    return false;
}

function looksLikeUnclosedFrontmatterClient(afterOpen) {
    const lines = String(afterOpen ?? '').split('\n');
    for (const rawLine of lines) {
        const line = stripYamlCommentClient(rawLine).trim();
        if (!line) continue;
        if (/^(?:[A-Za-z0-9_.-]+|"[^"\n]+"|'[^'\n]+')\s*:/.test(line)) {
            return true;
        }
        if (/^["']/.test(line)) {
            return true;
        }
        if (line.startsWith('[') || line.startsWith('{')) {
            return true;
        }
    }
    try {
        fallbackParseYamlStrictClient(afterOpen);
    } catch (err) {
        if (/Unclosed|Unterminated/i.test(err?.message ?? '')) {
            return true;
        }
    }
    return false;
}

function isPureWikilinkStringClient(val) {
    return typeof val === 'string' && /^\[\[[^\]\n]+\]\]$/.test(val.trim());
}

export function extractHeadingOutlineClient(body) {
    const lines = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    const outline = [];
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!inFence) {
            const opened = parseFenceOpenClient(line);
            if (opened) {
                inFence = true;
                fenceChar = opened.char;
                fenceLen = opened.len;
                continue;
            }
        } else {
            if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
            continue;
        }

        const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
        if (hMatch) {
            const headingText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
            outline.push({
                level: hMatch[1].length,
                text: headingText,
                lineIndex: i,
                isBoldHeading: false,
            });
            continue;
        }

        if (i === 0 || lines[i - 1].trim() === '') {
            const boldCandidate = parseBoldHeadingCandidateClient(line);
            if (boldCandidate !== null) {
                let hasFollowingProse = false;
                for (let j = i + 1; j < lines.length; j += 1) {
                    const nextLine = lines[j];
                    if (nextLine.trim() === '') continue;
                    if (
                        /^(#{1,4})\s+/.test(nextLine)
                        || /^\s*---+\s*$/.test(nextLine)
                        || parseBoldHeadingCandidateClient(nextLine) !== null
                    ) {
                        break;
                    }
                    hasFollowingProse = true;
                    break;
                }
                if (hasFollowingProse) {
                    outline.push({
                        level: 2,
                        text: boldCandidate,
                        lineIndex: i,
                        isBoldHeading: true,
                    });
                }
            }
        }
    }

    return outline;
}

export function inspectMarkdownNoteClient({
    relPath = 'note.md',
    content = '',
    maxSectionTokens = 320,
    seededExtraProperties = null,
    seededId = '',
} = {}) {
    const cleanRelPath = String(relPath ?? 'note.md').replace(/\\/g, '/').replace(/^\/+/, '');
    const fileStem = (cleanRelPath.split('/').pop() || 'note').replace(/\.[^.]+$/, '') || 'note';
    const normalized = String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    let hasFrontmatter = false;
    let yamlValid = true;
    let yamlError = null;
    let frontmatterText = '';
    let body = normalized;
    let frontmatter = {};

    const emptyFmMatch = normalized.match(/^---\n---(?:\n|$)/);
    const closedFmMatch = !emptyFmMatch ? normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/) : null;

    if (emptyFmMatch) {
        hasFrontmatter = true;
        frontmatterText = '';
        body = normalized.slice(emptyFmMatch[0].length);
    } else if (closedFmMatch) {
        const inner = closedFmMatch[1];
        if (!isMarkdownHorizontalRuleBlockClient(inner)) {
            hasFrontmatter = true;
            frontmatterText = inner;
            body = normalized.slice(closedFmMatch[0].length);
            if (frontmatterText.trim()) {
                try {
                    const parsed = fallbackParseYamlStrictClient(frontmatterText);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        frontmatter = parsed;
                    } else {
                        yamlValid = false;
                        yamlError = 'YAML frontmatter root must be a key-value mapping.';
                    }
                } catch (err) {
                    yamlValid = false;
                    yamlError = err?.message || 'Invalid YAML frontmatter.';
                }
            }
        }
    } else if (/^---\n/.test(normalized)) {
        const restAfterOpen = normalized.slice(4);
        if (looksLikeUnclosedFrontmatterClient(restAfterOpen)) {
            hasFrontmatter = true;
            yamlValid = false;
            yamlError = 'Unclosed YAML frontmatter delimiter (missing closing ---).';
            frontmatterText = restAfterOpen;
            body = '';
        }
    }

    const rawId = frontmatter.id != null ? String(frontmatter.id) : (seededId ? String(seededId) : '');
    const title = frontmatter.title != null ? String(frontmatter.title) : '';
    const type = String(frontmatter.type ?? 'note').trim().toLowerCase() || 'note';

    const knownBy = dedupeStringsClient([
        ...toStringListClient(frontmatter.known_by),
        ...toStringListClient(frontmatter.knownBy),
        ...toStringListClient(frontmatter.witnesses),
    ].map(unwrapWikilinkTargetClient)).filter(k => k.toLowerCase() !== 'public');

    const rawVis = String(frontmatter.visibility ?? '').trim().toLowerCase();
    const isSecretFlag = frontmatter.secret === true || rawVis === 'secret' || rawVis === 'private';
    const visibility = (isSecretFlag || (knownBy.length > 0 && rawVis !== 'public')) ? 'secret' : 'public';

    const aliases = dedupeStringsClient([
        ...toStringListClient(frontmatter.aliases),
        ...toStringListClient(frontmatter.alias),
    ].map(unwrapWikilinkTextClient));

    const tags = dedupeStringsClient([
        ...toStringListClient(frontmatter.tags),
        ...toStringListClient(frontmatter.tag),
    ].map(t => t.replace(/^#+/, '').trim()));

    const summary = frontmatter.summary != null ? String(frontmatter.summary) : '';
    const ragFlag = parseOptionalBooleanClient(frontmatter.rag);
    const enabledFlag = parseOptionalBooleanClient(frontmatter.enabled);
    const draftFlag = parseOptionalBooleanClient(frontmatter.draft);
    const rag = !(ragFlag === false || enabledFlag === false || draftFlag === true);
    const constantFlag = parseOptionalBooleanClient(frontmatter.constant)
        ?? parseOptionalBooleanClient(frontmatter.always)
        ?? parseOptionalBooleanClient(frontmatter.pinned);
    const constant = Boolean(constantFlag === true);

    const relations = [];
    const extraProperties = (seededExtraProperties && typeof seededExtraProperties === 'object' && !Array.isArray(seededExtraProperties))
        ? { ...seededExtraProperties }
        : {};

    for (const [key, val] of Object.entries(frontmatter)) {
        if (CLIENT_CANONICAL_KEYS.has(key.toLowerCase())) continue;
        if (isPureWikilinkStringClient(val)) {
            relations.push({ predicate: key, target: unwrapWikilinkTargetClient(val) });
        } else if (Array.isArray(val) && val.length > 0 && val.every(isPureWikilinkStringClient)) {
            for (const item of val) {
                relations.push({ predicate: key, target: unwrapWikilinkTargetClient(item) });
            }
        } else {
            extraProperties[key] = val;
        }
    }

    const extraKeys = Object.keys(extraProperties);
    const sections = [];
    let totalTokens = 0;

    if (body.trim() !== '') {
        const lines = body.split('\n');
        const h1Match = body.match(/^#\s+(.+?)\s*$/m);
        const sectionRootTitle = title.trim() || h1Match?.[1]?.trim() || fileStem;
        const rawSections = [];
        const headingStack = [];
        let currentBuf = [];
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;

        const flushSection = () => {
            const text = currentBuf
                .join('\n')
                .replace(/^(?:\s*---+\s*\n)+/, '')
                .replace(/(?:\n\s*---+\s*)+$/, '')
                .trim();
            currentBuf = [];
            if (!text) return;
            const pathParts = headingStack.map(h => h.text);
            if (pathParts.length === 0 || pathParts[0].toLowerCase() !== sectionRootTitle.toLowerCase()) {
                pathParts.unshift(sectionRootTitle);
            }
            if (pathParts.length === 1) {
                pathParts.push('Overview');
            }
            rawSections.push({ headingPath: pathParts.join(' > '), body: text });
        };

        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            if (!inFence) {
                const opened = parseFenceOpenClient(line);
                if (opened) {
                    inFence = true;
                    fenceChar = opened.char;
                    fenceLen = opened.len;
                    currentBuf.push(line);
                    continue;
                }
            } else {
                currentBuf.push(line);
                if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                    inFence = false;
                    fenceChar = '';
                    fenceLen = 0;
                }
                continue;
            }

            const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
            if (hMatch) {
                flushSection();
                const level = hMatch[1].length;
                const headingText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
                while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
                    headingStack.pop();
                }
                headingStack.push({ level, text: headingText, isImplicit: false });
                continue;
            }

            if (i === 0 || lines[i - 1].trim() === '') {
                const boldCandidate = parseBoldHeadingCandidateClient(line);
                if (boldCandidate !== null) {
                    let hasFollowingProse = false;
                    for (let j = i + 1; j < lines.length; j += 1) {
                        const nextLine = lines[j];
                        if (nextLine.trim() === '') continue;
                        if (
                            /^(#{1,4})\s+/.test(nextLine)
                            || /^\s*---+\s*$/.test(nextLine)
                            || parseBoldHeadingCandidateClient(nextLine) !== null
                        ) {
                            break;
                        }
                        hasFollowingProse = true;
                        break;
                    }
                    if (hasFollowingProse) {
                        flushSection();
                        while (headingStack.length > 0 && headingStack[headingStack.length - 1].isImplicit) {
                            headingStack.pop();
                        }
                        const activeMdLevel = headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 0;
                        const implicitLevel = activeMdLevel === 0 ? 2 : Math.min(4, activeMdLevel + 1);
                        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= implicitLevel) {
                            headingStack.pop();
                        }
                        headingStack.push({ level: implicitLevel, text: boldCandidate, isImplicit: true });
                        continue;
                    }
                }
            }
            currentBuf.push(line);
        }
        flushSection();

        const effectiveRawSections = rawSections.length > 0
            ? rawSections
            : [{ headingPath: `${sectionRootTitle} > Overview`, body: body.trim() }];

        for (const sec of effectiveRawSections) {
            const subBodies = splitOversizedSectionBodyClient(sec.body, maxSectionTokens);
            subBodies.forEach((subBody, idx) => {
                const isOversizedSplit = subBodies.length > 1;
                const headingPath = isOversizedSplit ? `${sec.headingPath} (Part ${idx + 1})` : sec.headingPath;
                const tokenEstimate = estimateTokensClient(subBody);
                sections.push({ headingPath, tokenEstimate, isOversizedSplit });
                totalTokens += tokenEstimate;
            });
        }
    }

    return {
        hasFrontmatter,
        yamlValid,
        yamlError,
        frontmatterText,
        properties: {
            id: rawId,
            title,
            type,
            visibility,
            knownBy,
            aliases,
            tags,
            summary,
            rag,
            constant,
            relations,
            extraProperties,
            extraKeys,
        },
        body,
        sections,
        totalTokens,
    };
}

export function composeMarkdownNoteClient({
    existingRawContent = '',
    properties = {},
    body = '',
    seededExtraProperties = null,
    seededId = '',
} = {}) {
    const existing = inspectMarkdownNoteClient({ content: existingRawContent });
    const normalizedBody = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

    const props = (properties && typeof properties === 'object' && !Array.isArray(properties)) ? properties : {};
    const effectiveId = props.id !== undefined
        ? String(props.id ?? '').trim()
        : (String(existing.properties.id ?? '').trim() || String(seededId ?? '').trim());
    const effectiveTitle = String(props.title ?? '').trim();
    const rawType = String(props.type ?? '').trim().toLowerCase();
    const effectiveType = rawType || 'note';
    const rawVis = String(props.visibility ?? '').trim().toLowerCase();
    const effectiveVisibility = rawVis === 'secret' ? 'secret' : 'public';
    const effectiveKnownBy = dedupeStringsClient(
        toStringListClient(props.knownBy).map(unwrapWikilinkTargetClient),
    ).filter(k => k.toLowerCase() !== 'public');
    const effectiveAliases = dedupeStringsClient(toStringListClient(props.aliases));
    const effectiveTags = dedupeStringsClient(
        toStringListClient(props.tags).map(t => t.replace(/^#+/, '').trim()),
    );
    const effectiveRelations = Array.isArray(props.relations) ? props.relations : [];
    const effectiveSummary = String(props.summary ?? '').trim();
    const effectiveRag = props.rag !== false;
    const effectiveConstant = props.constant === true;

    const groupedRelations = new Map();
    for (const rel of effectiveRelations) {
        if (!rel || typeof rel !== 'object') continue;
        const pred = String(rel.predicate ?? '').trim();
        if (!pred || CLIENT_CANONICAL_KEYS.has(pred.toLowerCase())) continue;
        let cleanTarget = String(rel.target ?? '').trim();
        while (cleanTarget.startsWith('[[')) cleanTarget = cleanTarget.slice(2);
        while (cleanTarget.endsWith(']]')) cleanTarget = cleanTarget.slice(0, -2);
        cleanTarget = cleanTarget.trim();
        if (!cleanTarget) continue;
        const wrapped = `[[${cleanTarget}]]`;
        if (!groupedRelations.has(pred)) groupedRelations.set(pred, []);
        const list = groupedRelations.get(pred);
        if (!list.includes(wrapped)) list.push(wrapped);
    }

    const baseExtra = props.extraProperties !== undefined
        ? props.extraProperties
        : (Object.keys(existing.properties.extraProperties).length > 0
            ? existing.properties.extraProperties
            : (seededExtraProperties && typeof seededExtraProperties === 'object' ? seededExtraProperties : {}));
    const effectiveExtra = (baseExtra && typeof baseExtra === 'object' && !Array.isArray(baseExtra))
        ? baseExtra
        : {};

    const hasNoExtraProps = Object.entries(effectiveExtra).every(([k, v]) => (
        v === undefined || CLIENT_CANONICAL_KEYS.has(k.toLowerCase()) || groupedRelations.has(k)
    ));

    const onlyDefaults = (
        !effectiveId
        && !effectiveTitle
        && (!rawType || effectiveType === 'note')
        && (!rawVis || effectiveVisibility === 'public')
        && effectiveKnownBy.length === 0
        && effectiveAliases.length === 0
        && effectiveTags.length === 0
        && groupedRelations.size === 0
        && !effectiveSummary
        && effectiveRag === true
        && effectiveConstant === false
        && hasNoExtraProps
    );

    if (existing.hasFrontmatter === false && onlyDefaults) {
        return {
            content: normalizedBody,
            parsed: inspectMarkdownNoteClient({ content: normalizedBody }),
        };
    }

    const fmObj = {};
    if (effectiveId) fmObj.id = effectiveId;
    if (effectiveTitle) fmObj.title = effectiveTitle;
    if (effectiveType && effectiveType !== 'note') {
        fmObj.type = effectiveType;
    }
    if (effectiveVisibility === 'secret' || effectiveKnownBy.length > 0) {
        fmObj.visibility = effectiveVisibility;
    }
    if (effectiveKnownBy.length > 0) {
        fmObj.known_by = effectiveKnownBy;
    }
    if (effectiveAliases.length > 0) fmObj.aliases = effectiveAliases;
    if (effectiveTags.length > 0) fmObj.tags = effectiveTags;

    for (const [pred, list] of groupedRelations.entries()) {
        setSafePropertyClient(fmObj, pred, list.length === 1 ? list[0] : list);
    }

    if (effectiveSummary) fmObj.summary = effectiveSummary;
    if (effectiveRag === false) fmObj.rag = false;
    if (effectiveConstant === true) fmObj.constant = true;

    for (const [k, v] of Object.entries(effectiveExtra)) {
        if (v === undefined) continue;
        if (CLIENT_CANONICAL_KEYS.has(k.toLowerCase())) continue;
        if (Object.prototype.hasOwnProperty.call(fmObj, k)) continue;
        setSafePropertyClient(fmObj, k, v);
    }

    if (Object.keys(fmObj).length === 0) {
        return {
            content: normalizedBody,
            parsed: inspectMarkdownNoteClient({ content: normalizedBody }),
        };
    }

    const yamlOut = fallbackStringifyYamlClient(fmObj).trimEnd();
    let content;
    if (!normalizedBody) {
        content = `---\n${yamlOut}\n---\n`;
    } else if (normalizedBody.startsWith('\n')) {
        content = `---\n${yamlOut}\n---\n${normalizedBody}`;
    } else {
        content = `---\n${yamlOut}\n---\n\n${normalizedBody}`;
    }

    return {
        content,
        parsed: inspectMarkdownNoteClient({ content }),
    };
}

/* ==========================================================================
   Structured Note Workbench, Reader, Chip Editor & Autocomplete (`v2.2`)
   ========================================================================== */

/**
 * Create the 3-mode segmented bar (`Read` · `Edit` · `Raw .md`).
 */
export function createSegmentedModeBar(doc, {
    id = 'st_vault_rag_editor_mode_bar',
    mode = 'read',
    onChange = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            buttons: { read: null, edit: null, raw: null },
            setMode: () => {},
            setModeDisabled: () => {},
        };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-mode-bar');
    setAttr(root, 'role', 'group');
    setAttr(root, 'aria-label', 'Note workbench mode');

    let currentMode = mode === 'edit' || mode === 'raw' ? mode : 'read';

    const specs = [
        { key: 'read', id: 'st_vault_rag_editor_mode_read', label: 'Read', icon: 'fa-book-open', title: 'Read rendered wiki view (Ctrl+E to toggle)' },
        { key: 'edit', id: 'st_vault_rag_editor_mode_edit', label: 'Edit', icon: 'fa-pen-to-square', title: 'Edit structured properties and Markdown body (Ctrl+E to toggle)' },
        { key: 'raw', id: 'st_vault_rag_editor_mode_raw', label: 'Raw .md', icon: 'fa-code', title: 'Edit raw YAML frontmatter and Markdown text' },
    ];
    const buttons = {};

    function applyButtonState() {
        for (const [key, btn] of Object.entries(buttons)) {
            if (!btn) continue;
            const active = key === currentMode;
            setAttr(btn, 'aria-pressed', active ? 'true' : 'false');
            toggleClass(btn, 'is-active', active);
            setAttr(btn, 'data-variant', active ? 'primary' : 'ghost');
            setDataset(btn, 'variant', active ? 'primary' : 'ghost');
        }
    }

    let changeHandler = typeof onChange === 'function' ? onChange : null;

    for (const spec of specs) {
        const btn = createButton(doc, {
            id: spec.id,
            label: spec.label,
            icon: spec.icon,
            variant: spec.key === currentMode ? 'primary' : 'ghost',
            size: 'xs',
            title: spec.title,
            className: 'st-vault-rag-mode-btn',
            attrs: {
                'data-mode': spec.key,
                'aria-pressed': spec.key === currentMode ? 'true' : 'false',
            },
            onClick: () => {
                if (btn?.disabled || btn?.getAttribute?.('aria-disabled') === 'true') return;
                if (typeof changeHandler === 'function') {
                    changeHandler(spec.key, btn);
                } else {
                    setMode(spec.key);
                }
            },
        });
        buttons[spec.key] = btn;
        append(root, btn);
    }

    function setMode(nextMode) {
        currentMode = nextMode === 'edit' || nextMode === 'raw' ? nextMode : 'read';
        applyButtonState();
    }

    function setOnChange(fn) {
        changeHandler = typeof fn === 'function' ? fn : null;
    }

    function setModeDisabled(targetKey, disabled, reason = '') {
        const btn = buttons[targetKey];
        if (!btn) return;
        const isDisabled = Boolean(disabled);
        if ('disabled' in btn) btn.disabled = isDisabled;
        setAttr(btn, 'aria-disabled', isDisabled ? 'true' : 'false');
        toggleClass(btn, 'is-disabled', isDisabled);
        toggleClass(btn, 'st-vault-rag-btn-disabled', isDisabled);
        if (reason) {
            btn.title = reason;
            setAttr(btn, 'title', reason);
        }
    }

    applyButtonState();
    return { root, buttons, setMode, setModeDisabled, setOnChange };
}

/**
 * Create a Two-Box compliant Pill/Chip Editor (`.st-vault-rag-chip-editor` single box).
 */
export function createChipEditor(doc, {
    id = '',
    label = '',
    placeholder = 'Type and press Enter...',
    values = [],
    onChange = null,
    onInputQuery = null,
    onInputKeydown = null,
    onInputBlur = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            chipsEl: null,
            inputEl: null,
            getValues: () => [],
            setValues: () => {},
            addValue: () => {},
            removeValue: () => {},
        };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-chip-editor');

    const chipsEl = createEl(doc, 'span');
    if (chipsEl) {
        addClasses(chipsEl, 'st-vault-rag-chip-list');
    }
    append(root, chipsEl);

    const inputEl = createEl(doc, 'input');
    if (inputEl) {
        if (id) inputEl.id = `${id}_input`;
        setAttr(inputEl, 'type', 'text');
        if ('type' in inputEl) inputEl.type = 'text';
        addClasses(inputEl, 'st-vault-rag-chip-input');
        setAttr(inputEl, 'placeholder', placeholder);
        if ('placeholder' in inputEl) inputEl.placeholder = placeholder;
        if (label) setAttr(inputEl, 'aria-label', label);
        setAttr(inputEl, 'autocomplete', 'off');
    }
    append(root, inputEl);

    let items = dedupeStringsClient(Array.isArray(values) ? values : []);

    function clearEl(el) {
        if (!el) return;
        if (typeof el.replaceChildren === 'function') el.replaceChildren();
        else el.textContent = '';
        if (Array.isArray(el.children)) el.children.length = 0;
    }

    function renderChips() {
        clearEl(chipsEl);
        for (const val of items) {
            const chip = createEl(doc, 'span');
            if (!chip) continue;
            addClasses(chip, 'st-vault-rag-chip');
            const txt = createEl(doc, 'span');
            addClasses(txt, 'st-vault-rag-chip-text');
            setText(txt, val);
            append(chip, txt);

            const rmBtn = createEl(doc, 'button');
            if (rmBtn) {
                setAttr(rmBtn, 'type', 'button');
                if ('type' in rmBtn) rmBtn.type = 'button';
                addClasses(rmBtn, 'st-vault-rag-chip-remove');
                setAttr(rmBtn, 'aria-label', `Remove ${val}`);
                setAttr(rmBtn, 'title', `Remove ${val}`);
                rmBtn.title = `Remove ${val}`;
                append(rmBtn, createIcon(doc, 'fa-xmark'));
                rmBtn.addEventListener?.('click', (ev) => {
                    ev?.stopPropagation?.();
                    removeValue(val);
                });
                append(chip, rmBtn);
            }
            append(chipsEl, chip);
        }
    }

    function emitChange() {
        if (typeof onChange === 'function') {
            onChange([...items]);
        }
    }

    function addValue(rawVal, { silent = false } = {}) {
        const clean = String(rawVal ?? '').trim().replace(/^,+|,+$/g, '').trim();
        if (!clean) return false;
        if (items.some(v => v.toLowerCase() === clean.toLowerCase())) {
            return false;
        }
        items.push(clean);
        renderChips();
        if (!silent) emitChange();
        return true;
    }

    function removeValue(targetVal, { silent = false } = {}) {
        const idx = items.findIndex(v => v.toLowerCase() === String(targetVal ?? '').toLowerCase());
        if (idx < 0) return false;
        items.splice(idx, 1);
        renderChips();
        if (!silent) emitChange();
        return true;
    }

    function setValues(nextValues = []) {
        items = dedupeStringsClient(Array.isArray(nextValues) ? nextValues : []);
        renderChips();
    }

    function getValues() {
        return [...items];
    }

    root.addEventListener?.('click', (ev) => {
        if (ev?.target === root || ev?.target === chipsEl) {
            inputEl?.focus?.();
        }
    });

    inputEl?.addEventListener?.('input', () => {
        const raw = String(inputEl.value ?? '');
        if (raw.includes(',')) {
            const parts = raw.split(',');
            const remainder = parts.pop() || '';
            let changed = false;
            for (const part of parts) {
                if (addValue(part, { silent: true })) changed = true;
            }
            inputEl.value = remainder.trimStart();
            if (changed) emitChange();
        }
        if (typeof onInputQuery === 'function') {
            onInputQuery(String(inputEl.value ?? ''), inputEl);
        }
    });

    inputEl?.addEventListener?.('keydown', (ev) => {
        if (typeof onInputKeydown === 'function') {
            const handled = onInputKeydown(ev, inputEl);
            if (handled) return;
        }
        if (ev?.key === 'Enter' || ev?.key === ',') {
            const val = String(inputEl.value ?? '').trim();
            if (val) {
                ev.preventDefault?.();
                ev.stopPropagation?.();
                addValue(val);
                inputEl.value = '';
                onInputQuery?.('', inputEl);
            }
        } else if (ev?.key === 'Backspace' && !String(inputEl.value ?? '')) {
            if (items.length > 0) {
                items.pop();
                renderChips();
                emitChange();
            }
        }
    });

    inputEl?.addEventListener?.('blur', (ev) => {
        if (typeof onInputBlur === 'function') {
            onInputBlur(ev, inputEl);
        }
    });

    renderChips();
    return { root, chipsEl, inputEl, getValues, setValues, addValue, removeValue };
}

/**
 * Create the collapsible Structured Note Properties Panel (`.st-vault-rag-inline-details`).
 */
export function createNotePropertiesPanel(doc, {
    onChange = null,
    onAutocompleteQuery = null,
    onAutocompleteKeydown = null,
    onAutocompleteBlur = null,
} = {}) {
    const disc = createDisclosure(doc, {
        id: 'st_vault_rag_note_props_details',
        summaryId: 'st_vault_rag_note_props_summary',
        summary: 'Note Properties',
        open: false,
        inline: true,
        className: 'st-vault-rag-note-props',
        bodyClassName: 'st-vault-rag-inline-details-body',
    });

    const customBadgeEl = createBadge(doc, {
        id: 'st_vault_rag_note_props_custom_badge',
        text: '',
        tone: 'accent',
        className: 'st-vault-rag-props-custom-badge',
    });
    setHiddenFlag(customBadgeEl, true);
    append(disc.summaryEl, customBadgeEl);

    let suppressChange = false;
    let relationsState = [];
    let changeHandler = typeof onChange === 'function' ? onChange : null;
    let acQueryHandler = typeof onAutocompleteQuery === 'function' ? onAutocompleteQuery : null;
    let acKeydownHandler = typeof onAutocompleteKeydown === 'function' ? onAutocompleteKeydown : null;
    let acBlurHandler = typeof onAutocompleteBlur === 'function' ? onAutocompleteBlur : null;

    const triggerChange = () => {
        if (!suppressChange && typeof changeHandler === 'function') {
            changeHandler(getProperties());
        }
    };

    const titleInput = createEl(doc, 'input');
    if (titleInput) {
        titleInput.id = 'st_vault_rag_prop_title';
        setAttr(titleInput, 'type', 'text');
        if ('type' in titleInput) titleInput.type = 'text';
        addClasses(titleInput, 'text_pole');
        setAttr(titleInput, 'placeholder', 'Entity or page title');
        if ('placeholder' in titleInput) titleInput.placeholder = 'Entity or page title';
        titleInput.addEventListener?.('input', triggerChange);
    }
    const titleRow = createFieldRow(doc, {
        label: 'Title:',
        forId: 'st_vault_rag_prop_title',
        controlNode: titleInput,
    });
    append(disc.bodyEl, titleRow.root);

    const DEFAULT_TYPES = ['note', 'character', 'location', 'faction', 'item', 'event', 'lore'];
    const typeSelect = createEl(doc, 'select');
    if (typeSelect) {
        typeSelect.id = 'st_vault_rag_prop_type';
        addClasses(typeSelect, 'text_pole');
        for (const t of DEFAULT_TYPES) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = t;
                setText(opt, t.charAt(0).toUpperCase() + t.slice(1));
                append(typeSelect, opt);
            }
        }
        typeSelect.value = 'note';
        typeSelect.addEventListener?.('change', triggerChange);
    }
    const typeRow = createFieldRow(doc, {
        label: 'Type:',
        forId: 'st_vault_rag_prop_type',
        controlNode: wrapSelectWithCaret(doc, typeSelect),
    });
    append(disc.bodyEl, typeRow.root);

    const visibilitySelect = createEl(doc, 'select');
    if (visibilitySelect) {
        visibilitySelect.id = 'st_vault_rag_prop_visibility';
        addClasses(visibilitySelect, 'text_pole');
        for (const [val, lbl] of [['public', 'Public'], ['secret', 'Secret']]) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = val;
                setText(opt, lbl);
                append(visibilitySelect, opt);
            }
        }
        visibilitySelect.value = 'public';
        visibilitySelect.addEventListener?.('change', () => {
            syncKnownByVisibility();
            triggerChange();
        });
    }
    const visRow = createFieldRow(doc, {
        label: 'Visibility:',
        forId: 'st_vault_rag_prop_visibility',
        controlNode: wrapSelectWithCaret(doc, visibilitySelect),
    });
    append(disc.bodyEl, visRow.root);

    const knownByEditor = createChipEditor(doc, {
        id: 'st_vault_rag_prop_known_by',
        label: 'Known By characters',
        placeholder: 'Character who knows this secret...',
        onChange: triggerChange,
        onInputQuery: (q, inp) => acQueryHandler?.('knownBy', q, inp),
        onInputKeydown: (ev, inp) => acKeydownHandler?.('knownBy', ev, inp),
        onInputBlur: (ev, inp) => acBlurHandler?.('knownBy', ev, inp),
    });
    const knownByRow = createFieldRow(doc, {
        label: 'Known By:',
        forId: 'st_vault_rag_prop_known_by_input',
        controlNode: knownByEditor.root,
    });
    if (knownByRow.root) {
        knownByRow.root.id = 'st_vault_rag_prop_known_by_row';
        setHiddenFlag(knownByRow.root, true);
    }
    append(disc.bodyEl, knownByRow.root);

    const aliasesEditor = createChipEditor(doc, {
        id: 'st_vault_rag_prop_aliases',
        label: 'Aliases',
        placeholder: 'Add alias + Enter...',
        onChange: triggerChange,
    });
    const aliasesRow = createFieldRow(doc, {
        label: 'Aliases:',
        forId: 'st_vault_rag_prop_aliases_input',
        controlNode: aliasesEditor.root,
    });
    append(disc.bodyEl, aliasesRow.root);

    const tagsEditor = createChipEditor(doc, {
        id: 'st_vault_rag_prop_tags',
        label: 'Tags',
        placeholder: 'Add tag + Enter...',
        onChange: triggerChange,
    });
    const tagsRow = createFieldRow(doc, {
        label: 'Tags:',
        forId: 'st_vault_rag_prop_tags_input',
        controlNode: tagsEditor.root,
    });
    append(disc.bodyEl, tagsRow.root);

    // Relations editor
    const relationsWrap = createEl(doc, 'div');
    if (relationsWrap) {
        relationsWrap.id = 'st_vault_rag_prop_relations';
        addClasses(relationsWrap, 'st-vault-rag-relations-editor');
    }
    const relControlsRow = createEl(doc, 'div');
    addClasses(relControlsRow, 'st-vault-rag-relations-add-row');

    const relPredicateSelect = createEl(doc, 'select');
    if (relPredicateSelect) {
        relPredicateSelect.id = 'st_vault_rag_prop_rel_predicate';
        addClasses(relPredicateSelect, 'text_pole');
        setAttr(relPredicateSelect, 'data-size', 'xs');
        setAttr(relPredicateSelect, 'aria-label', 'Relation type');
        for (const p of ['related', 'located_in', 'faction', 'ally_of', 'member_of', 'enemy_of', 'owns', 'leader']) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = p;
                setText(opt, p);
                append(relPredicateSelect, opt);
            }
        }
        relPredicateSelect.value = 'related';
    }

    const relTargetInput = createEl(doc, 'input');
    if (relTargetInput) {
        relTargetInput.id = 'st_vault_rag_prop_rel_target';
        setAttr(relTargetInput, 'type', 'text');
        if ('type' in relTargetInput) relTargetInput.type = 'text';
        addClasses(relTargetInput, 'text_pole');
        setAttr(relTargetInput, 'placeholder', 'Linked entity...');
        if ('placeholder' in relTargetInput) relTargetInput.placeholder = 'Linked entity...';
        setAttr(relTargetInput, 'aria-label', 'Relation target');
        setAttr(relTargetInput, 'autocomplete', 'off');
        relTargetInput.addEventListener?.('input', () => {
            acQueryHandler?.('relation', String(relTargetInput.value ?? ''), relTargetInput);
        });
        relTargetInput.addEventListener?.('keydown', (ev) => {
            if (acKeydownHandler?.('relation', ev, relTargetInput)) return;
            if (ev?.key === 'Enter') {
                ev.preventDefault?.();
                addRelationFromInputs();
            }
        });
        relTargetInput.addEventListener?.('blur', (ev) => {
            acBlurHandler?.('relation', ev, relTargetInput);
        });
    }

    const relAddBtn = createButton(doc, {
        id: 'st_vault_rag_prop_rel_add_btn',
        label: 'Add',
        icon: 'fa-plus',
        variant: 'secondary',
        size: 'xs',
        onClick: () => addRelationFromInputs(),
    });

    append(relControlsRow, wrapSelectWithCaret(doc, relPredicateSelect, 'st-vault-rag-rel-predicate-wrap'));
    append(relControlsRow, relTargetInput);
    append(relControlsRow, relAddBtn);

    const relChipsEl = createEl(doc, 'div');
    addClasses(relChipsEl, 'st-vault-rag-relations-chips');

    append(relationsWrap, relControlsRow);
    append(relationsWrap, relChipsEl);

    const relationsRow = createFieldRow(doc, {
        label: 'Relations:',
        forId: 'st_vault_rag_prop_rel_target',
        controlNode: relationsWrap,
    });
    append(disc.bodyEl, relationsRow.root);

    function renderRelationChips() {
        if (!relChipsEl) return;
        if (typeof relChipsEl.replaceChildren === 'function') relChipsEl.replaceChildren();
        else relChipsEl.textContent = '';
        if (Array.isArray(relChipsEl.children)) relChipsEl.children.length = 0;

        for (let i = 0; i < relationsState.length; i += 1) {
            const rel = relationsState[i];
            const chip = createEl(doc, 'span');
            if (!chip) continue;
            addClasses(chip, 'st-vault-rag-chip');
            const labelSpan = createEl(doc, 'span');
            addClasses(labelSpan, 'st-vault-rag-chip-text');
            setText(labelSpan, `${rel.predicate}: [[${rel.target}]]`);
            append(chip, labelSpan);

            const rmBtn = createEl(doc, 'button');
            if (rmBtn) {
                setAttr(rmBtn, 'type', 'button');
                if ('type' in rmBtn) rmBtn.type = 'button';
                addClasses(rmBtn, 'st-vault-rag-chip-remove');
                setAttr(rmBtn, 'aria-label', `Remove relation ${rel.predicate} ${rel.target}`);
                append(rmBtn, createIcon(doc, 'fa-xmark'));
                rmBtn.addEventListener?.('click', () => {
                    relationsState.splice(i, 1);
                    renderRelationChips();
                    triggerChange();
                });
                append(chip, rmBtn);
            }
            append(relChipsEl, chip);
        }
    }

    function addRelationFromInputs(explicitTarget = '') {
        const predicate = String(relPredicateSelect?.value ?? 'related').trim() || 'related';
        const target = String(explicitTarget || relTargetInput?.value || '')
            .trim()
            .replace(/^\[\[|\]\]$/g, '')
            .trim();
        if (!target) return false;
        const exists = relationsState.some(
            r => r.predicate.toLowerCase() === predicate.toLowerCase() && r.target.toLowerCase() === target.toLowerCase(),
        );
        if (!exists) {
            relationsState.push({ predicate, target });
            renderRelationChips();
            triggerChange();
        }
        if (relTargetInput) relTargetInput.value = '';
        return true;
    }

    const summaryInput = createEl(doc, 'input');
    if (summaryInput) {
        summaryInput.id = 'st_vault_rag_prop_summary';
        setAttr(summaryInput, 'type', 'text');
        if ('type' in summaryInput) summaryInput.type = 'text';
        addClasses(summaryInput, 'text_pole');
        setAttr(summaryInput, 'placeholder', 'Optional 1-sentence retrieval summary...');
        if ('placeholder' in summaryInput) summaryInput.placeholder = 'Optional 1-sentence retrieval summary...';
        summaryInput.addEventListener?.('input', triggerChange);
    }
    const summaryRow = createFieldRow(doc, {
        label: 'Summary:',
        forId: 'st_vault_rag_prop_summary',
        controlNode: summaryInput,
    });
    append(disc.bodyEl, summaryRow.root);

    const flagsRow = createEl(doc, 'div');
    addClasses(flagsRow, 'st-vault-rag-props-flags');

    const ragLabel = createEl(doc, 'label');
    addClasses(ragLabel, 'checkbox_label');
    setAttr(ragLabel, 'for', 'st_vault_rag_prop_rag');
    const ragCheckbox = createEl(doc, 'input');
    if (ragCheckbox) {
        ragCheckbox.id = 'st_vault_rag_prop_rag';
        setAttr(ragCheckbox, 'type', 'checkbox');
        if ('type' in ragCheckbox) ragCheckbox.type = 'checkbox';
        if ('checked' in ragCheckbox) ragCheckbox.checked = true;
        ragCheckbox.addEventListener?.('change', triggerChange);
    }
    const ragText = createEl(doc, 'span');
    setText(ragText, 'Include in RAG');
    append(ragLabel, ragCheckbox);
    append(ragLabel, ragText);

    const constantLabel = createEl(doc, 'label');
    addClasses(constantLabel, 'checkbox_label');
    setAttr(constantLabel, 'for', 'st_vault_rag_prop_constant');
    const constantCheckbox = createEl(doc, 'input');
    if (constantCheckbox) {
        constantCheckbox.id = 'st_vault_rag_prop_constant';
        setAttr(constantCheckbox, 'type', 'checkbox');
        if ('type' in constantCheckbox) constantCheckbox.type = 'checkbox';
        if ('checked' in constantCheckbox) constantCheckbox.checked = false;
        constantCheckbox.addEventListener?.('change', triggerChange);
    }
    const constantText = createEl(doc, 'span');
    setText(constantText, 'Always Active');
    append(constantLabel, constantCheckbox);
    append(constantLabel, constantText);

    append(flagsRow, ragLabel);
    append(flagsRow, constantLabel);
    append(disc.bodyEl, flagsRow);

    function syncKnownByVisibility() {
        const isSecret = String(visibilitySelect?.value ?? 'public').toLowerCase() === 'secret';
        setHiddenFlag(knownByRow.root, !isSecret);
    }

    function ensureTypeOption(typeVal) {
        if (!typeSelect) return;
        const clean = String(typeVal || 'note').trim().toLowerCase() || 'note';
        const children = Array.isArray(typeSelect.children) ? typeSelect.children : [];
        const exists = children.some(opt => String(opt.value || '').toLowerCase() === clean);
        if (!exists) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = clean;
                setText(opt, clean.charAt(0).toUpperCase() + clean.slice(1));
                append(typeSelect, opt);
            }
        }
        typeSelect.value = clean;
    }

    function setProperties(props = {}) {
        suppressChange = true;
        try {
            if (titleInput) titleInput.value = String(props.title ?? '');
            ensureTypeOption(props.type ?? 'note');
            if (visibilitySelect) {
                visibilitySelect.value = props.visibility === 'secret' ? 'secret' : 'public';
            }
            knownByEditor.setValues(Array.isArray(props.knownBy) ? props.knownBy : []);
            aliasesEditor.setValues(Array.isArray(props.aliases) ? props.aliases : []);
            tagsEditor.setValues(Array.isArray(props.tags) ? props.tags : []);
            relationsState = Array.isArray(props.relations)
                ? props.relations
                    .filter(r => r && r.predicate && r.target)
                    .map(r => ({ predicate: String(r.predicate), target: String(r.target) }))
                : [];
            renderRelationChips();
            if (summaryInput) summaryInput.value = String(props.summary ?? '');
            if (ragCheckbox && 'checked' in ragCheckbox) ragCheckbox.checked = props.rag !== false;
            if (constantCheckbox && 'checked' in constantCheckbox) constantCheckbox.checked = props.constant === true;

            const extraCount = Array.isArray(props.extraKeys)
                ? props.extraKeys.length
                : (props.extraProperties && typeof props.extraProperties === 'object'
                    ? Object.keys(props.extraProperties).length
                    : 0);
            if (customBadgeEl) {
                if (extraCount > 0) {
                    setText(customBadgeEl, `+${extraCount} custom ${extraCount === 1 ? 'field' : 'fields'} preserved`);
                    setHiddenFlag(customBadgeEl, false);
                } else {
                    setText(customBadgeEl, '');
                    setHiddenFlag(customBadgeEl, true);
                }
            }
            syncKnownByVisibility();
        } finally {
            suppressChange = false;
        }
    }

    function getProperties() {
        return {
            title: String(titleInput?.value ?? ''),
            type: String(typeSelect?.value ?? 'note').trim().toLowerCase() || 'note',
            visibility: visibilitySelect?.value === 'secret' ? 'secret' : 'public',
            knownBy: knownByEditor.getValues(),
            aliases: aliasesEditor.getValues(),
            tags: tagsEditor.getValues(),
            relations: relationsState.map(r => ({ ...r })),
            summary: String(summaryInput?.value ?? ''),
            rag: ragCheckbox ? Boolean(ragCheckbox.checked) : true,
            constant: constantCheckbox ? Boolean(constantCheckbox.checked) : false,
        };
    }

    function setHandlers(handlers = {}) {
        if ('onChange' in handlers) changeHandler = typeof handlers.onChange === 'function' ? handlers.onChange : null;
        if ('onAutocompleteQuery' in handlers) acQueryHandler = typeof handlers.onAutocompleteQuery === 'function' ? handlers.onAutocompleteQuery : null;
        if ('onAutocompleteKeydown' in handlers) acKeydownHandler = typeof handlers.onAutocompleteKeydown === 'function' ? handlers.onAutocompleteKeydown : null;
        if ('onAutocompleteBlur' in handlers) acBlurHandler = typeof handlers.onAutocompleteBlur === 'function' ? handlers.onAutocompleteBlur : null;
    }

    return {
        root: disc.root,
        summaryEl: disc.summaryEl,
        bodyEl: disc.bodyEl,
        customBadgeEl,
        titleInput,
        typeSelect,
        visibilitySelect,
        knownByRow: knownByRow.root,
        knownByEditor,
        aliasesEditor,
        tagsEditor,
        relationsWrap,
        relPredicateSelect,
        relTargetInput,
        relAddBtn,
        summaryInput,
        ragCheckbox,
        constantCheckbox,
        addRelationFromInputs,
        setProperties,
        getProperties,
        setHandlers,
    };
}

/**
 * Create the zero-XSS Human Wiki Reader view (`Read` mode).
 * Strictly uses `createElement` + `.textContent` (never `innerHTML`).
 */
export function createNoteReaderView(doc, {
    id = 'st_vault_rag_modal_reader_pane',
    onNavigateLink = null,
    onCreateMissingNote = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, render: () => {}, setHandlers: () => {} };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-reader-pane');
    setHiddenFlag(root, true);

    let navigateHandler = typeof onNavigateLink === 'function' ? onNavigateLink : null;
    let createMissingHandler = typeof onCreateMissingNote === 'function' ? onCreateMissingNote : null;

    function clearRoot() {
        if (typeof root.replaceChildren === 'function') root.replaceChildren();
        else root.textContent = '';
        if (Array.isArray(root.children)) root.children.length = 0;
    }

    function buildTargetMap(vaultTargets = [], outgoingLinks = []) {
        const byKey = new Map();
        for (const t of (Array.isArray(vaultTargets) ? vaultTargets : [])) {
            if (!t?.relPath) continue;
            const keys = [
                normalizeLookupKeyClient(t.title),
                normalizeLookupKeyClient(t.relPath),
                ...(Array.isArray(t.aliases) ? t.aliases.map(normalizeLookupKeyClient) : []),
            ].filter(Boolean);
            for (const k of keys) {
                if (!byKey.has(k)) byKey.set(k, t);
            }
        }
        for (const link of (Array.isArray(outgoingLinks) ? outgoingLinks : [])) {
            if (link?.resolved && link.targetRelPath && link.targetKey && !byKey.has(link.targetKey)) {
                byKey.set(link.targetKey, {
                    relPath: link.targetRelPath,
                    title: link.targetTitle || link.targetRaw,
                    entityType: link.targetEntityType || 'note',
                });
            }
        }
        return byKey;
    }

    function appendPlainOrText(parent, text) {
        if (!text || !canAppend(parent)) return;
        if (typeof doc.createTextNode === 'function') {
            parent.appendChild(doc.createTextNode(text));
        } else {
            const span = createEl(doc, 'span');
            setText(span, text);
            append(parent, span);
        }
    }

    function appendInlineTokens(parent, text, targetMap) {
        const str = String(text ?? '');
        if (!str) return;
        const tokenRe = /(`[^`\n]+`|(?<!!)\[\[[^\]\n]+\]\]|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_)/g;
        let lastIndex = 0;
        let m;
        while ((m = tokenRe.exec(str)) !== null) {
            if (m.index > lastIndex) {
                appendPlainOrText(parent, str.slice(lastIndex, m.index));
            }
            const tok = m[0];
            if (tok.startsWith('`') && tok.endsWith('`')) {
                const code = createEl(doc, 'code');
                addClasses(code, 'st-vault-rag-reader-inline-code');
                setText(code, tok.slice(1, -1));
                append(parent, code);
            } else if (tok.startsWith('[[')) {
                const inner = tok.slice(2, -2);
                const pipeIdx = inner.indexOf('|');
                const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).split('#')[0].trim();
                const display = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : rawTarget).trim() || rawTarget;
                const key = normalizeLookupKeyClient(rawTarget);
                const match = targetMap.get(key) || null;
                const btn = createEl(doc, 'button');
                if (btn) {
                    setAttr(btn, 'type', 'button');
                    if ('type' in btn) btn.type = 'button';
                    addClasses(btn, 'st-vault-rag-wikilink');
                    setAttr(btn, 'data-target', rawTarget);
                    setDataset(btn, 'target', rawTarget);
                    setText(btn, display);
                    if (match) {
                        setAttr(btn, 'data-rel-path', match.relPath);
                        setDataset(btn, 'relPath', match.relPath);
                        const linkTitle = `Open ${match.title || match.relPath} (${match.relPath})`;
                        btn.title = linkTitle;
                        setAttr(btn, 'title', linkTitle);
                        btn.addEventListener?.('click', () => navigateHandler?.(match.relPath, rawTarget, btn));
                    } else {
                        addClasses(btn, 'is-missing');
                        setAttr(btn, 'data-missing', 'true');
                        setDataset(btn, 'missing', 'true');
                        const missingTitle = `Note '${rawTarget}' does not exist yet — click to create a draft`;
                        btn.title = missingTitle;
                        setAttr(btn, 'title', missingTitle);
                        btn.addEventListener?.('click', () => createMissingHandler?.(rawTarget, btn));
                    }
                    append(parent, btn);
                }
            } else if (tok.startsWith('**') && tok.endsWith('**')) {
                const strong = createEl(doc, 'strong');
                appendInlineTokens(strong, tok.slice(2, -2), targetMap);
                append(parent, strong);
            } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
                const del = createEl(doc, 'del');
                appendInlineTokens(del, tok.slice(2, -2), targetMap);
                append(parent, del);
            } else if ((tok.startsWith('*') && tok.endsWith('*')) || (tok.startsWith('_') && tok.endsWith('_'))) {
                const em = createEl(doc, 'em');
                appendInlineTokens(em, tok.slice(1, -1), targetMap);
                append(parent, em);
            } else {
                appendPlainOrText(parent, tok);
            }
            lastIndex = tokenRe.lastIndex;
        }
        if (lastIndex < str.length) {
            appendPlainOrText(parent, str.slice(lastIndex));
        }
    }

    function render({
        relPath = '',
        parsed = null,
        outgoingLinks = [],
        backlinks = [],
        vaultTargets = [],
    } = {}) {
        clearRoot();
        const props = parsed?.properties || {};
        const body = String(parsed?.body ?? '');
        const hasNote = Boolean(relPath || body.trim() || props.title);

        if (!hasNote) {
            const emptyP = createEl(doc, 'p');
            addClasses(emptyP, 'st-vault-rag-reader-empty', 'st-vault-rag-hint');
            setText(emptyP, 'Select a note on the left, or click New Note to write a Markdown page.');
            append(root, emptyP);
            return;
        }

        const targetMap = buildTargetMap(vaultTargets, outgoingLinks);
        const h1Match = body.match(/^#\s+(.+?)\s*$/m);
        const fileStem = relPath ? (relPath.split('/').pop() || relPath).replace(/\.[^.]+$/, '') : 'Untitled';
        const displayTitle = String(props.title || h1Match?.[1] || fileStem).trim() || 'Untitled';

        // Metadata header
        const metaHeader = createEl(doc, 'div');
        addClasses(metaHeader, 'st-vault-rag-reader-meta');
        const titleEl = createEl(doc, 'h1');
        addClasses(titleEl, 'st-vault-rag-reader-title');
        setText(titleEl, displayTitle);
        append(metaHeader, titleEl);

        const badgesRow = createEl(doc, 'div');
        addClasses(badgesRow, 'st-vault-rag-reader-badges');
        if (props.type) {
            append(badgesRow, createBadge(doc, { text: props.type, tone: 'neutral' }));
        }
        if (props.visibility === 'secret') {
            const visText = Array.isArray(props.knownBy) && props.knownBy.length > 0
                ? `Secret (${props.knownBy.join(', ')})`
                : 'Secret';
            append(badgesRow, createBadge(doc, { text: visText, tone: 'accent' }));
        }
        if (props.rag === false) {
            append(badgesRow, createBadge(doc, { text: 'RAG off', tone: 'warn' }));
        }
        if (props.constant === true) {
            append(badgesRow, createBadge(doc, { text: 'Always Active', tone: 'accent' }));
        }
        for (const alias of (Array.isArray(props.aliases) ? props.aliases : [])) {
            const pill = createEl(doc, 'span');
            addClasses(pill, 'st-vault-rag-reader-meta-pill');
            setText(pill, `aka ${alias}`);
            append(badgesRow, pill);
        }
        for (const tag of (Array.isArray(props.tags) ? props.tags : [])) {
            const pill = createEl(doc, 'span');
            addClasses(pill, 'st-vault-rag-reader-meta-pill');
            setText(pill, `#${tag}`);
            append(badgesRow, pill);
        }
        append(metaHeader, badgesRow);

        if (props.summary) {
            const sumEl = createEl(doc, 'p');
            addClasses(sumEl, 'st-vault-rag-reader-summary');
            setText(sumEl, props.summary);
            append(metaHeader, sumEl);
        }
        append(root, metaHeader);

        // Body Markdown rendering (zero-XSS)
        const bodyWrap = createEl(doc, 'div');
        addClasses(bodyWrap, 'st-vault-rag-reader-body');

        const lines = body.replace(/\r\n/g, '\n').split('\n');
        let i = 0;
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        let fenceLines = [];

        while (i < lines.length) {
            const line = lines[i];
            if (!inFence) {
                const opened = parseFenceOpenClient(line);
                if (opened) {
                    inFence = true;
                    fenceChar = opened.char;
                    fenceLen = opened.len;
                    fenceLines = [];
                    i += 1;
                    continue;
                }
            } else {
                if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                    const pre = createEl(doc, 'pre');
                    addClasses(pre, 'st-vault-rag-reader-code');
                    const code = createEl(doc, 'code');
                    setText(code, fenceLines.join('\n'));
                    append(pre, code);
                    append(bodyWrap, pre);
                    inFence = false;
                    fenceLines = [];
                } else {
                    fenceLines.push(line);
                }
                i += 1;
                continue;
            }

            if (!line.trim()) {
                i += 1;
                continue;
            }

            if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
                const hr = createEl(doc, 'hr');
                addClasses(hr, 'st-vault-rag-reader-hr');
                append(bodyWrap, hr);
                i += 1;
                continue;
            }

            const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
            if (hMatch) {
                const level = Math.min(4, Math.max(1, hMatch[1].length));
                const hEl = createEl(doc, `h${level}`);
                addClasses(hEl, 'st-vault-rag-reader-heading');
                appendInlineTokens(hEl, hMatch[2].replace(/\s+#+\s*$/, '').trim(), targetMap);
                append(bodyWrap, hEl);
                i += 1;
                continue;
            }

            if (i === 0 || lines[i - 1].trim() === '') {
                const boldCand = parseBoldHeadingCandidateClient(line);
                if (boldCand !== null) {
                    let hasProse = false;
                    for (let j = i + 1; j < lines.length; j += 1) {
                        const nxt = lines[j];
                        if (!nxt.trim()) continue;
                        if (/^(#{1,4})\s+/.test(nxt) || /^\s*---+\s*$/.test(nxt) || parseBoldHeadingCandidateClient(nxt) !== null) break;
                        hasProse = true;
                        break;
                    }
                    if (hasProse) {
                        const bh = createEl(doc, 'h3');
                        addClasses(bh, 'st-vault-rag-reader-heading', 'st-vault-rag-reader-bold-heading');
                        setText(bh, boldCand);
                        append(bodyWrap, bh);
                        i += 1;
                        continue;
                    }
                }
            }

            if (/^\s*>\s?/.test(line)) {
                const quoteLines = [];
                while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                    quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
                    i += 1;
                }
                const bq = createEl(doc, 'blockquote');
                addClasses(bq, 'st-vault-rag-reader-quote');
                appendInlineTokens(bq, quoteLines.join(' '), targetMap);
                append(bodyWrap, bq);
                continue;
            }

            if (/^\s*[-*+]\s+/.test(line)) {
                const ul = createEl(doc, 'ul');
                addClasses(ul, 'st-vault-rag-reader-list');
                while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                    const li = createEl(doc, 'li');
                    appendInlineTokens(li, lines[i].replace(/^\s*[-*+]\s+/, ''), targetMap);
                    append(ul, li);
                    i += 1;
                }
                append(bodyWrap, ul);
                continue;
            }

            if (/^\s*\d+\.\s+/.test(line)) {
                const ol = createEl(doc, 'ol');
                addClasses(ol, 'st-vault-rag-reader-list');
                while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                    const li = createEl(doc, 'li');
                    appendInlineTokens(li, lines[i].replace(/^\s*\d+\.\s+/, ''), targetMap);
                    append(ol, li);
                    i += 1;
                }
                append(bodyWrap, ol);
                continue;
            }

            const paraLines = [];
            while (
                i < lines.length
                && lines[i].trim() !== ''
                && !/^(#{1,4})\s+/.test(lines[i])
                && !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])
                && !/^\s*>\s?/.test(lines[i])
                && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])
                && !parseFenceOpenClient(lines[i])
            ) {
                paraLines.push(lines[i]);
                i += 1;
            }
            const p = createEl(doc, 'p');
            addClasses(p, 'st-vault-rag-reader-p');
            appendInlineTokens(p, paraLines.join(' '), targetMap);
            append(bodyWrap, p);
        }

        if (inFence && fenceLines.length > 0) {
            const pre = createEl(doc, 'pre');
            addClasses(pre, 'st-vault-rag-reader-code');
            const code = createEl(doc, 'code');
            setText(code, fenceLines.join('\n'));
            append(pre, code);
            append(bodyWrap, pre);
        }

        append(root, bodyWrap);

        // Connections & Backlinks Footer
        const connEl = createEl(doc, 'div');
        addClasses(connEl, 'st-vault-rag-reader-connections');

        const connHeading = createEl(doc, 'div');
        addClasses(connHeading, 'st-vault-rag-reader-conn-title');
        setText(connHeading, 'Connections & Backlinks');
        append(connEl, connHeading);

        const outList = Array.isArray(outgoingLinks) ? outgoingLinks : [];
        const inList = Array.isArray(backlinks) ? backlinks : [];

        if (outList.length === 0 && inList.length === 0) {
            const noneHint = createEl(doc, 'small');
            addClasses(noneHint, 'st-vault-rag-hint');
            setText(noneHint, 'No linked notes or backlinks yet.');
            append(connEl, noneHint);
        } else {
            if (outList.length > 0) {
                const outRow = createEl(doc, 'div');
                addClasses(outRow, 'st-vault-rag-reader-conn-group');
                const outLbl = createEl(doc, 'span');
                addClasses(outLbl, 'st-vault-rag-reader-conn-label');
                setText(outLbl, 'Outgoing:');
                append(outRow, outLbl);
                for (const link of outList) {
                    const chipBtn = createEl(doc, 'button');
                    if (!chipBtn) continue;
                    setAttr(chipBtn, 'type', 'button');
                    if ('type' in chipBtn) chipBtn.type = 'button';
                    addClasses(chipBtn, 'st-vault-rag-connection-chip');
                    const prefix = link.relationType && link.relationType !== 'mentions' ? `${link.relationType}: ` : '';
                    const labelText = `${prefix}${link.targetTitle || link.targetRaw}`;
                    setText(chipBtn, labelText);
                    if (link.resolved && link.targetRelPath) {
                        setAttr(chipBtn, 'data-rel-path', link.targetRelPath);
                        setAttr(chipBtn, 'title', `Open ${link.targetRelPath}`);
                        chipBtn.addEventListener?.('click', () => navigateHandler?.(link.targetRelPath, link.targetRaw, chipBtn));
                    } else {
                        addClasses(chipBtn, 'is-missing');
                        setAttr(chipBtn, 'data-missing', 'true');
                        setAttr(chipBtn, 'title', `Create missing note '${link.targetRaw}'`);
                        chipBtn.addEventListener?.('click', () => createMissingHandler?.(link.targetRaw, chipBtn));
                    }
                    append(outRow, chipBtn);
                }
                append(connEl, outRow);
            }

            if (inList.length > 0) {
                const inRow = createEl(doc, 'div');
                addClasses(inRow, 'st-vault-rag-reader-conn-group');
                const inLbl = createEl(doc, 'span');
                addClasses(inLbl, 'st-vault-rag-reader-conn-label');
                setText(inLbl, 'Backlinks:');
                append(inRow, inLbl);
                for (const bl of inList) {
                    const chipBtn = createEl(doc, 'button');
                    if (!chipBtn) continue;
                    setAttr(chipBtn, 'type', 'button');
                    if ('type' in chipBtn) chipBtn.type = 'button';
                    addClasses(chipBtn, 'st-vault-rag-connection-chip');
                    setAttr(chipBtn, 'data-rel-path', bl.relPath);
                    const relNote = bl.relationType && bl.relationType !== 'mentions' ? ` (${bl.relationType})` : '';
                    setText(chipBtn, `${bl.title || bl.relPath}${relNote}`);
                    setAttr(chipBtn, 'title', `Open ${bl.relPath}`);
                    chipBtn.addEventListener?.('click', () => navigateHandler?.(bl.relPath, bl.title || bl.relPath, chipBtn));
                    append(inRow, chipBtn);
                }
                append(connEl, inRow);
            }
        }

        append(root, connEl);
    }

    function setHandlers(handlers = {}) {
        if ('onNavigateLink' in handlers) navigateHandler = typeof handlers.onNavigateLink === 'function' ? handlers.onNavigateLink : null;
        if ('onCreateMissingNote' in handlers) createMissingHandler = typeof handlers.onCreateMissingNote === 'function' ? handlers.onCreateMissingNote : null;
    }

    return { root, render, setHandlers };
}

/**
 * Create the keyboard-navigable Autocomplete Listbox (`role="listbox"`),
 * mounted directly inside `.st-vault-rag-modal-pane` while focus stays on input/textarea.
 */
export function createAutocompleteListbox(doc, {
    id = 'st_vault_rag_autocomplete_listbox',
    onSelect = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            open: () => {},
            close: () => {},
            isOpen: () => false,
            moveSelection: () => {},
            getActiveItem: () => null,
            getAnchorInput: () => null,
        };
    }
    if (id) root.id = id;
    addClasses(root, 'st-vault-rag-autocomplete-listbox');
    setAttr(root, 'role', 'listbox');
    setAttr(root, 'aria-label', 'Vault entity suggestions');
    setHiddenFlag(root, true);

    let activeItems = [];
    let activeIndex = -1;
    let currentAnchorInput = null;
    let currentContext = null;
    let optionEls = [];
    let selectHandler = typeof onSelect === 'function' ? onSelect : null;

    function clearOptions() {
        if (typeof root.replaceChildren === 'function') root.replaceChildren();
        else root.textContent = '';
        if (Array.isArray(root.children)) root.children.length = 0;
        optionEls = [];
    }

    function syncActiveDescendant() {
        for (let i = 0; i < optionEls.length; i += 1) {
            const opt = optionEls[i];
            const selected = i === activeIndex;
            setAttr(opt, 'aria-selected', selected ? 'true' : 'false');
            toggleClass(opt, 'is-active', selected);
        }
        if (currentAnchorInput) {
            if (activeIndex >= 0 && optionEls[activeIndex]?.id) {
                setAttr(currentAnchorInput, 'aria-activedescendant', optionEls[activeIndex].id);
            } else {
                currentAnchorInput.removeAttribute?.('aria-activedescendant');
            }
        }
    }

    function open({ anchorInput = null, items = [], context = null } = {}) {
        const list = Array.isArray(items) ? items.filter(Boolean) : [];
        if (list.length === 0) {
            close();
            return;
        }
        if (currentAnchorInput && currentAnchorInput !== anchorInput) {
            setAttr(currentAnchorInput, 'aria-expanded', 'false');
            currentAnchorInput.removeAttribute?.('aria-activedescendant');
        }
        currentAnchorInput = anchorInput;
        currentContext = context;
        activeItems = list;
        activeIndex = 0;
        clearOptions();

        for (let i = 0; i < list.length; i += 1) {
            const item = list[i];
            const opt = createEl(doc, 'div');
            if (!opt) continue;
            opt.id = `${id}_opt_${i}`;
            setAttr(opt, 'role', 'option');
            setAttr(opt, 'data-index', String(i));
            addClasses(opt, 'st-vault-rag-autocomplete-option');
            setAttr(opt, 'aria-selected', i === 0 ? 'true' : 'false');
            if (i === 0) addClasses(opt, 'is-active');

            const titleSpan = createEl(doc, 'span');
            addClasses(titleSpan, 'st-vault-rag-autocomplete-title');
            setText(titleSpan, item.title || item.relPath || '');
            append(opt, titleSpan);

            const metaText = [item.entityType, item.relPath].filter(Boolean).join(' · ');
            if (metaText) {
                const metaSpan = createEl(doc, 'span');
                addClasses(metaSpan, 'st-vault-rag-autocomplete-meta');
                setText(metaSpan, metaText);
                append(opt, metaSpan);
            }

            opt.addEventListener?.('mousedown', (ev) => {
                ev?.preventDefault?.();
            });
            opt.addEventListener?.('click', () => {
                activeIndex = i;
                syncActiveDescendant();
                if (typeof selectHandler === 'function') {
                    selectHandler(item, currentContext, currentAnchorInput);
                }
            });

            optionEls.push(opt);
            append(root, opt);
        }

        if (currentAnchorInput) {
            setAttr(currentAnchorInput, 'aria-controls', id);
            setAttr(currentAnchorInput, 'aria-expanded', 'true');
        }
        setHiddenFlag(root, false);
        syncActiveDescendant();
    }

    function close({ restoreFocus = false } = {}) {
        const anchor = currentAnchorInput;
        if (anchor) {
            setAttr(anchor, 'aria-expanded', 'false');
            anchor.removeAttribute?.('aria-activedescendant');
        }
        activeItems = [];
        activeIndex = -1;
        currentContext = null;
        clearOptions();
        setHiddenFlag(root, true);
        if (restoreFocus && typeof anchor?.focus === 'function') {
            anchor.focus();
        }
    }

    function isOpen() {
        return !root.hidden && activeItems.length > 0;
    }

    function moveSelection(delta) {
        if (!isOpen()) return;
        const len = activeItems.length;
        activeIndex = (activeIndex + delta + len) % len;
        syncActiveDescendant();
    }

    function getActiveItem() {
        if (!isOpen() || activeIndex < 0 || activeIndex >= activeItems.length) return null;
        return activeItems[activeIndex];
    }

    function setOnSelect(fn) {
        selectHandler = typeof fn === 'function' ? fn : null;
    }

    return {
        root,
        open,
        close,
        isOpen,
        moveSelection,
        getActiveItem,
        getAnchorInput: () => currentAnchorInput,
        getContext: () => currentContext,
        setOnSelect,
    };
}

/**
 * Primary Workspace Molecule: Composes the entire Vault Manager Modal DOM tree.
 */
export function createVaultManagerWorkspace(doc, {
    defaultCompilerApiUrl = 'http://127.0.0.1:5001/v1',
} = {}) {
    const modalEl = createEl(doc, 'div');
    if (!modalEl) {
        return { modalEl: null };
    }
    addClasses(modalEl, 'st-vault-rag-modal');

    // 1. Top Vault Management Bar (Primary everyday cluster + secondary lifecycle cluster)
    const topBar = createEl(doc, 'div');
    addClasses(topBar, 'st-vault-rag-modal-bar', 'st-vault-rag-modal-topbar');

    const primaryCluster = createEl(doc, 'div');
    addClasses(primaryCluster, 'st-vault-rag-modal-topbar-primary');

    const enableLabel = createEl(doc, 'label');
    addClasses(enableLabel, 'checkbox_label', 'st-vault-rag-modal-enable');
    setAttr(enableLabel, 'for', 'st_vault_rag_modal_enabled');
    setAttr(enableLabel, 'title', 'Enable or disable passive RavenVault retrieval');
    if (enableLabel) enableLabel.title = 'Enable or disable passive RavenVault retrieval';

    const modalEnabledCheckbox = createEl(doc, 'input');
    if (modalEnabledCheckbox) {
        modalEnabledCheckbox.id = 'st_vault_rag_modal_enabled';
        setAttr(modalEnabledCheckbox, 'type', 'checkbox');
        if ('type' in modalEnabledCheckbox) modalEnabledCheckbox.type = 'checkbox';
    }
    const enableSpan = createEl(doc, 'span');
    setText(enableSpan, 'Active');
    append(enableLabel, modalEnabledCheckbox);
    append(enableLabel, enableSpan);

    const vaultLabel = createEl(doc, 'label');
    setAttr(vaultLabel, 'for', 'st_vault_rag_modal_vault');
    setText(vaultLabel, 'Vault:');

    const vaultSelect = createEl(doc, 'select');
    if (vaultSelect) {
        vaultSelect.id = 'st_vault_rag_modal_vault';
        addClasses(vaultSelect, 'text_pole', 'flex1');
        setAttr(vaultSelect, 'aria-label', 'Select vault to view or edit');
    }

    append(primaryCluster, enableLabel);
    append(primaryCluster, vaultLabel);
    append(primaryCluster, wrapSelectWithCaret(doc, vaultSelect, 'flex1 st-vault-rag-vault-select-wrap'));

    const manageCluster = createEl(doc, 'div');
    addClasses(manageCluster, 'st-vault-rag-modal-topbar-manage');

    const createNameInput = createEl(doc, 'input');
    if (createNameInput) {
        createNameInput.id = 'st_vault_rag_modal_create_name';
        addClasses(createNameInput, 'text_pole', 'flex1', 'st-vault-rag-create-vault-input');
        setAttr(createNameInput, 'type', 'text');
        if ('type' in createNameInput) createNameInput.type = 'text';
        setAttr(createNameInput, 'placeholder', 'new-vault-id');
        if ('placeholder' in createNameInput) createNameInput.placeholder = 'new-vault-id';
        setAttr(createNameInput, 'aria-label', 'New vault ID');
    }
    const createBtn = createButton(doc, {
        id: 'st_vault_rag_modal_create_btn',
        label: 'Create Vault',
        icon: 'fa-plus',
        variant: 'outline',
        size: 'xs',
    });
    const deleteVaultBtn = createButton(doc, {
        id: 'st_vault_rag_modal_delete_vault_btn',
        label: 'Delete Vault',
        icon: 'fa-trash',
        variant: 'ghost',
        size: 'xs',
        className: 'st-vault-rag-danger-btn st-vault-rag-danger-ghost',
        title: 'Delete selected vault and all its notes',
    });

    append(manageCluster, createNameInput);
    append(manageCluster, createBtn);
    append(manageCluster, deleteVaultBtn);

    append(topBar, primaryCluster);
    append(topBar, manageCluster);
    append(modalEl, topBar);

    // 2. Peer 1-Click Utility Drawers: Direct Import (0 LLM) & AI Wiki Builder (Import, Split & Merge)
    const modalIngest = createDisclosure(doc, {
        id: 'st_vault_rag_modal_ingest_details',
        summaryId: 'st_vault_rag_modal_ingest_summary',
        summary: 'Direct Import',
        tag: '0 LLM',
        open: false,
        className: 'st-vault-rag-modal-ingest',
        bodyClassName: 'st-vault-rag-modal-ingest-body',
    });
    const modalImport = createImportToolbar(doc, { layout: 'bar' });
    const ingestBody = modalIngest.bodyEl || modalIngest.root;
    append(ingestBody, modalImport.root);
    append(modalEl, modalIngest.root);

    const modalCompiler = createCompilerSection(doc, {
        layout: 'disclosure',
        inline: false,
        defaultApiUrl: defaultCompilerApiUrl,
    });
    append(modalEl, modalCompiler.root);

    // 3. Inline Confirmation & Unsaved Guard Strip
    const confirmBarRes = createConfirmBar(doc, {
        id: 'st_vault_rag_modal_confirm_bar',
        messageId: 'st_vault_rag_modal_confirm_message',
        actions: [
            {
                id: 'st_vault_rag_modal_confirm_yes_btn',
                label: 'Confirm Delete',
                variant: 'destructive',
                size: 'sm',
                className: 'st-vault-rag-danger-btn',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_confirm_no_btn',
                label: 'Cancel',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_guard_save_btn',
                label: 'Save & Continue',
                variant: 'primary',
                size: 'sm',
                className: 'st-vault-rag-primary-btn',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_guard_discard_btn',
                label: 'Discard Changes',
                variant: 'destructive',
                size: 'sm',
                className: 'st-vault-rag-danger-btn',
                hidden: true,
            },
            {
                id: 'st_vault_rag_modal_guard_cancel_btn',
                label: 'Keep Editing',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
        ],
    });
    append(modalEl, confirmBarRes.root);

    // 3b. Live Activity / Upload Progress Strip (hidden when idle; instant <400ms feedback during imports/sync)
    const modalActivity = createActivityBar(doc, {
        id: 'st_vault_rag_modal_activity_bar',
        hidden: true,
        className: 'st-vault-rag-modal-activity-bar',
    });
    append(modalEl, modalActivity.root);

    // 4. Master-Detail Workspace
    const modalGrid = createEl(doc, 'div');
    addClasses(modalGrid, 'st-vault-rag-modal-grid');

    const leftPane = createEl(doc, 'div');
    addClasses(leftPane, 'st-vault-rag-modal-pane', 'st-vault-rag-browser-pane');

    const searchRow = createEl(doc, 'div');
    addClasses(searchRow, 'st-vault-rag-browser-search-row');

    const searchIconEl = createIcon(doc, 'fa-magnifying-glass', 'st-vault-rag-search-icon');

    const filterInput = createEl(doc, 'input');
    if (filterInput) {
        filterInput.id = 'st_vault_rag_modal_filter';
        addClasses(filterInput, 'text_pole', 'flex1', 'st-vault-rag-search-input');
        setAttr(filterInput, 'type', 'text');
        if ('type' in filterInput) filterInput.type = 'text';
        const searchPlaceholder = 'Search title, tags, aliases, or note text...';
        setAttr(filterInput, 'placeholder', searchPlaceholder);
        if ('placeholder' in filterInput) filterInput.placeholder = searchPlaceholder;
        setAttr(filterInput, 'aria-label', 'Search notes by title, path, tags, aliases, or contents');
    }

    const filterClearBtn = createButton(doc, {
        id: 'st_vault_rag_modal_filter_clear_btn',
        icon: 'fa-xmark',
        variant: 'ghost',
        size: 'xs',
        className: 'st-vault-rag-mini-btn st-vault-rag-search-clear-btn',
        title: 'Clear search query',
        attrs: { 'aria-label': 'Clear search query' },
    });
    setHiddenFlag(filterClearBtn, true);

    append(searchRow, searchIconEl);
    append(searchRow, filterInput);
    append(searchRow, filterClearBtn);

    const browserControls = createEl(doc, 'div');
    addClasses(browserControls, 'st-vault-rag-browser-controls');

    const makeCompactSelect = (id, ariaLabel, options) => {
        const sel = createEl(doc, 'select');
        if (!sel) return null;
        sel.id = id;
        addClasses(sel, 'text_pole', 'st-vault-rag-browser-select');
        setAttr(sel, 'data-size', 'xs');
        setDataset(sel, 'size', 'xs');
        setAttr(sel, 'aria-label', ariaLabel);
        for (const [val, text] of options) {
            const opt = createEl(doc, 'option');
            if (opt) {
                opt.value = val;
                setText(opt, text);
                append(sel, opt);
            }
        }
        if (options.length > 0) {
            sel.value = options[0][0];
        }
        return sel;
    };

    const typeFilterSelect = makeCompactSelect(
        'st_vault_rag_modal_type_filter',
        'Filter notes by category',
        [['all', 'All Types']],
    );

    const stateFilterSelect = makeCompactSelect(
        'st_vault_rag_modal_state_filter',
        'Filter notes by status',
        [
            ['all', 'All States'],
            ['active', 'Active'],
            ['pinned', 'Pinned'],
            ['muted', 'Muted'],
            ['secret', 'Secret'],
        ],
    );

    const sortSelect = makeCompactSelect(
        'st_vault_rag_modal_sort',
        'Sort notes',
        [
            ['smart', 'Sort: Smart'],
            ['title_asc', 'Sort: Title (A-Z)'],
            ['title_desc', 'Sort: Title (Z-A)'],
            ['path_asc', 'Sort: Folder / Path'],
            ['updated_desc', 'Sort: Recent'],
            ['pinned_first', 'Sort: Pinned First'],
            ['tokens_desc', 'Sort: Largest'],
            ['tokens_asc', 'Sort: Smallest'],
        ],
    );

    append(browserControls, wrapSelectWithCaret(doc, typeFilterSelect, 'st-vault-rag-browser-select-wrap'));
    append(browserControls, wrapSelectWithCaret(doc, stateFilterSelect, 'st-vault-rag-browser-select-wrap'));
    append(browserControls, wrapSelectWithCaret(doc, sortSelect, 'st-vault-rag-browser-select-wrap'));

    const browserMetaRow = createEl(doc, 'div');
    addClasses(browserMetaRow, 'st-vault-rag-browser-meta');

    const notesCountEl = createStatusLine(doc, {
        id: 'st_vault_rag_modal_notes_count',
        text: '0 notes',
        className: 'st-vault-rag-browser-count',
    });

    const resetFiltersBtn = createButton(doc, {
        id: 'st_vault_rag_modal_reset_filters_btn',
        label: 'Reset filters',
        variant: 'ghost',
        size: 'xs',
        className: 'st-vault-rag-mini-btn',
        title: 'Reset search, category, and status filters',
    });
    setHiddenFlag(resetFiltersBtn, true);

    append(browserMetaRow, notesCountEl);
    append(browserMetaRow, resetFiltersBtn);

    const notesListEl = createEl(doc, 'div');
    if (notesListEl) {
        notesListEl.id = 'st_vault_rag_modal_notes_list';
        addClasses(notesListEl, 'st-vault-rag-modal-notes-list');
        setAttr(notesListEl, 'role', 'list');
    }
    append(leftPane, searchRow);
    append(leftPane, browserControls);
    append(leftPane, browserMetaRow);
    append(leftPane, notesListEl);

    const rightPane = createEl(doc, 'div');
    addClasses(rightPane, 'st-vault-rag-modal-pane', 'st-vault-rag-workbench-pane');

    // Unified Workbench Toolbar (Mode Segmented Control + Status & Primary/Secondary Note Actions)
    const workbenchToolbar = createEl(doc, 'div');
    addClasses(workbenchToolbar, 'st-vault-rag-modal-bar', 'st-vault-rag-workbench-toolbar');

    const modeBarRes = createSegmentedModeBar(doc, {
        id: 'st_vault_rag_editor_mode_bar',
        mode: 'read',
    });

    const editorActionsBar = createEl(doc, 'div');
    addClasses(editorActionsBar, 'st-vault-rag-editor-actions');

    const dirtyBadgeEl = createBadge(doc, {
        id: 'st_vault_rag_modal_dirty_badge',
        text: 'Ready',
        tone: 'neutral',
        state: 'ready',
        live: 'polite',
        className: 'st-vault-rag-dirty-badge',
    });
    const newNoteBtn = createButton(doc, {
        id: 'st_vault_rag_modal_new_note_btn',
        label: 'New Note',
        icon: 'fa-file-circle-plus',
        variant: 'ghost',
        size: 'sm',
    });
    const saveNoteBtn = createButton(doc, {
        id: 'st_vault_rag_modal_save_note_btn',
        label: 'Save Note',
        icon: 'fa-floppy-disk',
        variant: 'primary',
        size: 'sm',
        className: 'st-vault-rag-primary-btn',
        title: 'Save note (Ctrl+S / Cmd+S)',
    });
    const deleteNoteBtn = createButton(doc, {
        id: 'st_vault_rag_modal_delete_note_btn',
        label: 'Delete Note',
        icon: 'fa-trash',
        variant: 'ghost',
        size: 'sm',
        className: 'st-vault-rag-danger-btn st-vault-rag-danger-ghost',
        title: 'Delete active note',
    });
    append(editorActionsBar, dirtyBadgeEl);
    append(editorActionsBar, newNoteBtn);
    append(editorActionsBar, saveNoteBtn);
    append(editorActionsBar, deleteNoteBtn);

    append(workbenchToolbar, modeBarRes.root);
    append(workbenchToolbar, editorActionsBar);

    // Quiet Document Path Breadcrumb Bar
    const editorPathBar = createEl(doc, 'div');
    addClasses(editorPathBar, 'st-vault-rag-modal-bar', 'st-vault-rag-editor-path-bar');

    const pathIconEl = createIcon(doc, 'fa-file-lines', 'st-vault-rag-path-icon');

    const notePathInput = createEl(doc, 'input');
    if (notePathInput) {
        notePathInput.id = 'st_vault_rag_modal_note_path';
        addClasses(notePathInput, 'text_pole', 'flex1', 'st-vault-rag-path-input');
        setAttr(notePathInput, 'type', 'text');
        if ('type' in notePathInput) notePathInput.type = 'text';
        setAttr(notePathInput, 'placeholder', 'folder/note-name.md');
        if ('placeholder' in notePathInput) notePathInput.placeholder = 'folder/note-name.md';
        setAttr(notePathInput, 'aria-label', 'Note relative path');
    }
    append(editorPathBar, pathIconEl);
    append(editorPathBar, notePathInput);

    const rawYamlWarningEl = createStatusLine(doc, {
        id: 'st_vault_rag_raw_yaml_warning',
        text: '',
        tone: 'warn',
        state: 'warning',
        className: 'st-vault-rag-kv-warning',
    });
    if (rawYamlWarningEl) {
        setAttr(rawYamlWarningEl, 'role', 'alert');
        setHiddenFlag(rawYamlWarningEl, true);
    }

    const readerView = createNoteReaderView(doc, {
        id: 'st_vault_rag_modal_reader_pane',
    });

    const editPaneEl = createEl(doc, 'div');
    if (editPaneEl) {
        editPaneEl.id = 'st_vault_rag_modal_edit_pane';
        addClasses(editPaneEl, 'st-vault-rag-edit-pane');
        setHiddenFlag(editPaneEl, true);
    }

    const propsPanel = createNotePropertiesPanel(doc);

    const ideToolbarEl = createEl(doc, 'div');
    if (ideToolbarEl) {
        ideToolbarEl.id = 'st_vault_rag_ide_toolbar';
        addClasses(ideToolbarEl, 'st-vault-rag-ide-toolbar');
    }
    const ideHeadingBtn = createButton(doc, {
        id: 'st_vault_rag_ide_btn_heading',
        label: '##',
        variant: 'ghost',
        size: 'xs',
        title: 'Insert ## Heading',
    });
    const ideBoldBtn = createButton(doc, {
        id: 'st_vault_rag_ide_btn_bold',
        icon: 'fa-bold',
        variant: 'ghost',
        size: 'xs',
        title: 'Bold selection (Ctrl+B / Cmd+B)',
        attrs: { 'aria-label': 'Bold selection' },
    });
    const ideWikilinkBtn = createButton(doc, {
        id: 'st_vault_rag_ide_btn_wikilink',
        label: '[[Link]]',
        variant: 'ghost',
        size: 'xs',
        title: 'Insert [[Wikilink]] (Ctrl+K / Cmd+K)',
    });
    const ideListBtn = createButton(doc, {
        id: 'st_vault_rag_ide_btn_list',
        icon: 'fa-list-ul',
        variant: 'ghost',
        size: 'xs',
        title: 'Insert bullet list item',
        attrs: { 'aria-label': 'Insert bullet list item' },
    });
    const ideSectionJumper = createEl(doc, 'select');
    if (ideSectionJumper) {
        ideSectionJumper.id = 'st_vault_rag_ide_section_jumper';
        addClasses(ideSectionJumper, 'text_pole', 'st-vault-rag-ide-jumper');
        setAttr(ideSectionJumper, 'data-size', 'xs');
        setDataset(ideSectionJumper, 'size', 'xs');
        setAttr(ideSectionJumper, 'aria-label', 'Jump to section');
        const defOpt = createEl(doc, 'option');
        if (defOpt) {
            defOpt.value = '';
            setText(defOpt, 'Sections...');
            append(ideSectionJumper, defOpt);
        }
    }
    const ideTelemetryEl = createStatusLine(doc, {
        id: 'st_vault_rag_ide_telemetry',
        text: '0 sections \u00B7 ~0 tok',
        tone: 'neutral',
        className: 'st-vault-rag-ide-telemetry',
    });

    append(ideToolbarEl, ideHeadingBtn);
    append(ideToolbarEl, ideBoldBtn);
    append(ideToolbarEl, ideWikilinkBtn);
    append(ideToolbarEl, ideListBtn);
    append(ideToolbarEl, wrapSelectWithCaret(doc, ideSectionJumper, 'st-vault-rag-ide-jumper-wrap'));
    append(ideToolbarEl, ideTelemetryEl);

    const bodyEditorEl = createEl(doc, 'textarea');
    if (bodyEditorEl) {
        bodyEditorEl.id = 'st_vault_rag_modal_body_editor';
        addClasses(bodyEditorEl, 'text_pole', 'st-vault-rag-modal-editor');
        setAttr(bodyEditorEl, 'aria-label', 'Markdown note body');
        setAttr(bodyEditorEl, 'autocomplete', 'off');
        const bodyPlaceholder = 'Write Markdown prose here... Type [[ to link vault pages.';
        setAttr(bodyEditorEl, 'placeholder', bodyPlaceholder);
        if ('placeholder' in bodyEditorEl) bodyEditorEl.placeholder = bodyPlaceholder;
    }

    append(editPaneEl, propsPanel.root);
    append(editPaneEl, ideToolbarEl);
    append(editPaneEl, bodyEditorEl);

    const noteContentEl = createEl(doc, 'textarea');
    if (noteContentEl) {
        noteContentEl.id = 'st_vault_rag_modal_note_content';
        addClasses(noteContentEl, 'text_pole', 'st-vault-rag-modal-editor');
        setAttr(noteContentEl, 'aria-label', 'Raw Markdown and YAML frontmatter');
        const editorPlaceholder = 'Select a note on the left, or click New Note to write a Markdown page...';
        setAttr(noteContentEl, 'placeholder', editorPlaceholder);
        if ('placeholder' in noteContentEl) noteContentEl.placeholder = editorPlaceholder;
        setHiddenFlag(noteContentEl, true);
    }

    const autocomplete = createAutocompleteListbox(doc, {
        id: 'st_vault_rag_autocomplete_listbox',
    });

    const modalStatusEl = createStatusLine(doc, {
        id: 'st_vault_rag_modal_status',
        className: 'st-vault-rag-modal-status',
    });

    append(rightPane, workbenchToolbar);
    append(rightPane, editorPathBar);
    append(rightPane, rawYamlWarningEl);
    append(rightPane, readerView.root);
    append(rightPane, editPaneEl);
    append(rightPane, noteContentEl);
    append(rightPane, autocomplete.root);
    append(rightPane, modalStatusEl);

    append(modalGrid, leftPane);
    append(modalGrid, rightPane);
    append(modalEl, modalGrid);

    // 5. Quiet Bottom Status Footer (Context, Pinned Gauge & Last Retrieval)
    const contextBanner = createEl(doc, 'div');
    if (contextBanner) contextBanner.id = 'st_vault_rag_modal_context_banner';
    addClasses(contextBanner, 'st-vault-rag-context-banner');

    const bannerRow = createEl(doc, 'div');
    addClasses(bannerRow, 'st-vault-rag-banner-row');

    const tiersSummaryEl = createEl(doc, 'span');
    if (tiersSummaryEl) tiersSummaryEl.id = 'st_vault_rag_modal_tiers_summary';
    addClasses(tiersSummaryEl, 'st-vault-rag-banner-item');

    const targetBannerEl = createBadge(doc, {
        id: 'st_vault_rag_modal_target_banner',
        tone: 'neutral',
        className: 'st-vault-rag-target-banner',
    });

    const modalPinnedNoticeEl = createStatusLine(doc, {
        id: 'st_vault_rag_modal_pinned_notice',
        className: 'st-vault-rag-pinned-notice st-vault-rag-modal-pinned-inline',
    });
    setHiddenFlag(modalPinnedNoticeEl, true);

    const indexingStatusEl = createStatusLine(doc, {
        id: 'st_vault_rag_modal_indexing_status',
        text: '',
        tone: 'accent',
        className: 'st-vault-rag-indexing-status',
    });
    setHiddenFlag(indexingStatusEl, true);

    const retrievalWrap = createEl(doc, 'span');
    addClasses(retrievalWrap, 'st-vault-rag-banner-retrieval');

    const retrievalSummaryEl = createEl(doc, 'span');
    if (retrievalSummaryEl) retrievalSummaryEl.id = 'st_vault_rag_modal_retrieval_summary';
    addClasses(retrievalSummaryEl, 'st-vault-rag-banner-item');

    const togglePreviewBtn = createButton(doc, {
        id: 'st_vault_rag_modal_toggle_preview_btn',
        label: 'Last Retrieval',
        variant: 'ghost',
        size: 'xs',
        className: 'st-vault-rag-mini-btn',
        attrs: { 'aria-expanded': 'false' },
    });

    append(retrievalWrap, retrievalSummaryEl);
    append(retrievalWrap, togglePreviewBtn);
    append(bannerRow, tiersSummaryEl);
    append(bannerRow, targetBannerEl);
    append(bannerRow, indexingStatusEl);
    append(bannerRow, modalPinnedNoticeEl);
    append(bannerRow, retrievalWrap);

    const modalPreview = createRetrievalPreview(doc, {
        id: 'st_vault_rag_modal_last_preview',
        boxId: 'st_vault_rag_modal_last_preview_box',
        hidden: true,
        rows: 4,
    });

    append(contextBanner, bannerRow);
    append(contextBanner, modalPreview.root);
    append(modalEl, contextBanner);

    return {
        modalEl,
        rightPane,
        modalEnabledCheckbox,
        vaultSelect,
        createNameInput,
        createBtn,
        deleteVaultBtn,
        tiersSummaryEl,
        targetBannerEl,
        retrievalSummaryEl,
        togglePreviewBtn,
        lastPreviewBox: modalPreview.root,
        lastPreviewEl: modalPreview.textareaEl,
        indexingStatusEl,
        modalPinnedNoticeEl,
        modalIngest,
        modalImport,
        modalCompiler,
        confirmBarRes,
        modalActivity,
        modalActivityEl: modalActivity.root,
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
        modeBarRes,
        modeBarEl: modeBarRes.root,
        rawYamlWarningEl,
        readerView,
        readerPaneEl: readerView.root,
        editPaneEl,
        propsPanel,
        ideToolbarEl,
        ideHeadingBtn,
        ideBoldBtn,
        ideWikilinkBtn,
        ideListBtn,
        ideSectionJumper,
        ideTelemetryEl,
        bodyEditorEl,
        noteContentEl,
        autocomplete,
        autocompleteEl: autocomplete.root,
        modalStatusEl,
    };
}

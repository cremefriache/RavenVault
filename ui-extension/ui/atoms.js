/**
 * RavenVault UI: Archival Workbench UI v2.4 pure-DOM primitives (buttons, status strip, chip editor, autocomplete, highlights).
 */
import { dedupeStringsClient } from './markdown-client.js';
import { normalizeMatchIndices } from './text-utils.js';

export function hasDocument(doc) {
    return Boolean(doc && typeof doc.createElement === 'function');
}

export function createEl(doc, tag) {
    return hasDocument(doc) ? doc.createElement(tag) : null;
}

export function canAppend(node) {
    return Boolean(node && typeof node.appendChild === 'function');
}

export function append(parent, child) {
    if (canAppend(parent) && child) {
        parent.appendChild(child);
    }
}

export function addClasses(el, ...names) {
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

export function toggleClass(el, name, force) {
    if (el?.classList && typeof el.classList.toggle === 'function') {
        el.classList.toggle(name, Boolean(force));
    }
}

export function setAttr(el, key, val) {
    el?.setAttribute?.(key, String(val));
}

export function setDataset(el, key, val) {
    if (el?.dataset) {
        el.dataset[key] = String(val);
    }
}

export function setText(el, text) {
    if (el) {
        el.textContent = String(text ?? '');
    }
}

export function setHiddenFlag(el, hidden) {
    if (!el) return;
    const hide = Boolean(hidden);
    if ('hidden' in el || typeof el.setAttribute !== 'function') {
        el.hidden = hide;
    } else if (hide) {
        setAttr(el, 'hidden', '');
    } else {
        el.removeAttribute?.('hidden');
    }
}

export function mapStateToTone(state, fallbackTone = 'neutral') {
    const normalized = String(state ?? '').trim().toLowerCase();
    if (normalized === 'success' || normalized === 'ready') return 'ready';
    if (normalized === 'warning' || normalized === 'warn') return 'warn';
    if (normalized === 'error' || normalized === 'danger') return 'danger';
    if (normalized === 'accent') return 'accent';
    if (normalized === 'neutral') return 'neutral';
    return fallbackTone;
}

export function createActionMap() {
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

export function appendTextNode(doc, parent, text) {
    if (!text || !canAppend(parent)) return;
    if (typeof doc?.createTextNode === 'function') {
        parent.appendChild(doc.createTextNode(text));
    } else {
        const span = createEl(doc, 'span');
        setText(span, text);
        append(parent, span);
    }
}

export const ENTITY_TYPE_ICON_MAP = Object.assign(Object.create(null), {
    character: 'fa-user',
    npc: 'fa-user',
    person: 'fa-user',
    pc: 'fa-user',
    location: 'fa-location-dot',
    place: 'fa-location-dot',
    region: 'fa-location-dot',
    city: 'fa-location-dot',
    world: 'fa-location-dot',
    faction: 'fa-shield-halved',
    organization: 'fa-shield-halved',
    guild: 'fa-shield-halved',
    group: 'fa-shield-halved',
    item: 'fa-gem',
    artifact: 'fa-gem',
    weapon: 'fa-gem',
    object: 'fa-gem',
    relic: 'fa-gem',
    lore: 'fa-scroll',
    rule: 'fa-scroll',
    rules: 'fa-scroll',
    magic: 'fa-scroll',
    religion: 'fa-scroll',
    culture: 'fa-scroll',
    law: 'fa-scroll',
    event: 'fa-calendar-day',
    history: 'fa-calendar-day',
    quest: 'fa-calendar-day',
    arc: 'fa-calendar-day',
    timeline: 'fa-calendar-day',
    concept: 'fa-lightbulb',
    theme: 'fa-lightbulb',
});

/**
 * Resolve a muted Font Awesome solid glyph class for a RavenVault entity type.
 */
export function resolveEntityTypeIcon(entityType = '') {
    const key = String(entityType ?? '').trim().toLowerCase();
    return Object.hasOwn(ENTITY_TYPE_ICON_MAP, key) ? ENTITY_TYPE_ICON_MAP[key] : 'fa-file-lines';
}

/**
 * Pure-DOM XSS-safe text highlighter wrapping matched `[start, end]` spans in `<mark class="rv-match">`.
 */
export function renderHighlightedText(doc, container, text, matchIndices = []) {
    if (!container) return container;
    const str = String(text ?? '');
    const merged = normalizeMatchIndices(matchIndices, str.length);
    if (merged.length === 0 || !hasDocument(doc) || !canAppend(container)) {
        setText(container, str);
        return container;
    }
    if (typeof container.replaceChildren === 'function') {
        container.replaceChildren();
    } else {
        setText(container, '');
    }
    let cursor = 0;
    for (const [start, end] of merged) {
        if (start > cursor) {
            appendTextNode(doc, container, str.slice(cursor, start));
        }
        const markEl = createEl(doc, 'mark');
        if (markEl) {
            addClasses(markEl, 'rv-match');
            setText(markEl, str.slice(start, end + 1));
            append(container, markEl);
        } else {
            appendTextNode(doc, container, str.slice(start, end + 1));
        }
        cursor = end + 1;
    }
    if (cursor < str.length) {
        appendTextNode(doc, container, str.slice(cursor));
    }
    return container;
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
export function wrapSelectWithCaret(doc, selectEl, extraClass = '') {
    if (!selectEl || !hasDocument(doc)) return selectEl;
    const wrap = createEl(doc, 'span');
    if (!wrap || !canAppend(wrap)) return selectEl;
    addClasses(wrap, 'ravenvault-select-wrap', extraClass);
    addClasses(selectEl, 'ravenvault-select-native');
    append(wrap, selectEl);
    append(wrap, createIcon(doc, 'fa-chevron-down', 'ravenvault-select-caret'));
    return wrap;
}

/**
 * Apply unified `.menu_button`, `data-variant`, optional `data-tone`, `data-size`, and disabled semantics.
 */
export function decorateButton(el, {
    variant = 'secondary',
    tone = '',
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
    if (tone) {
        setAttr(el, 'data-tone', tone);
        setDataset(el, 'tone', tone);
    } else {
        el.removeAttribute?.('data-tone');
        if (el.dataset) {
            delete el.dataset.tone;
        }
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
    toggleClass(el, 'ravenvault-btn-disabled', isDisabled);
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
    tone = '',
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
    decorateButton(el, { variant, tone, size, control, disabled, attrs });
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
    tone = '',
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
        decorateButton(labelEl, { variant, tone, size, disabled, attrs });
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
            toggleClass(labelEl, 'ravenvault-btn-disabled', isDisabled);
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

export function resolveStatusStripIcon(tone = 'neutral', busy = false, explicitIcon = '') {
    if (busy) return 'fa-spinner fa-spin';
    if (explicitIcon) return explicitIcon;
    if (tone === 'ready') return 'fa-circle-check';
    if (tone === 'warn') return 'fa-triangle-exclamation';
    if (tone === 'danger') return 'fa-circle-exclamation';
    return 'fa-circle-info';
}

export function applyStatusStripIcon(iconEl, tone, busy, explicitIcon = '') {
    if (!iconEl) return;
    const tokens = String(resolveStatusStripIcon(tone, busy, explicitIcon)).trim().split(/\s+/).filter(Boolean);
    const deduped = ['fa-solid', ...tokens.filter(t => t !== 'fa-solid' && t !== 'ravenvault-status-icon'), 'ravenvault-status-icon'];
    const classes = deduped.join(' ');
    if ('className' in iconEl) {
        iconEl.className = classes;
    } else if (typeof iconEl.setAttribute === 'function') {
        iconEl.setAttribute('class', classes);
    } else {
        iconEl.className = classes;
    }
}

/**
 * Update an inline status line or unified status/activity strip element in place.
 */
export function setStatusLineState(el, message, {
    tone = '',
    state = '',
    busy = undefined,
    hideWhenEmpty = false,
    icon = '',
} = {}) {
    if (!el) return el;
    const isStrip = Boolean(
        el.classList?.contains?.('ravenvault-status-strip')
        || el.querySelector?.('.ravenvault-status-text, #ravenvault_status_line_text'),
    );
    const hasMessage = message !== undefined;
    const rawMsg = hasMessage
        ? (isStrip || hideWhenEmpty ? String(message ?? '').trim() : String(message ?? ''))
        : '';

    const textEl = isStrip
        ? (el.querySelector?.('.ravenvault-status-text, #ravenvault_status_line_text') ?? null)
        : null;
    if (hasMessage) {
        if (textEl) {
            setText(textEl, rawMsg);
        } else {
            setText(el, rawMsg);
        }
    }

    const active = hasMessage
        ? Boolean(String(rawMsg).trim())
        : Boolean(String((textEl ? textEl.textContent : el.textContent) ?? '').trim());
    const isBusy = Boolean(busy && active);
    const defaultTone = isBusy ? 'accent' : 'neutral';
    const rawTone = (tone && tone !== 'neutral')
        ? tone
        : (state ? mapStateToTone(state, defaultTone) : (tone || defaultTone));
    const resolvedTone = (!active && (isStrip || hideWhenEmpty)) ? 'neutral' : rawTone;

    if (isStrip) {
        const iconEl = el.querySelector?.('.ravenvault-status-icon, #ravenvault_status_line_icon') ?? null;
        applyStatusStripIcon(iconEl, resolvedTone, isBusy, icon);
        setAttr(el, 'data-busy', isBusy ? 'true' : 'false');
        setDataset(el, 'busy', isBusy ? 'true' : 'false');
        setAttr(el, 'aria-busy', isBusy ? 'true' : 'false');
    } else if (busy !== undefined) {
        setAttr(el, 'aria-busy', isBusy ? 'true' : 'false');
    }

    setAttr(el, 'data-tone', resolvedTone);
    setDataset(el, 'tone', resolvedTone);

    toggleClass(el, 'is-success', resolvedTone === 'ready');
    toggleClass(el, 'is-warning', resolvedTone === 'warn');
    toggleClass(el, 'is-error', resolvedTone === 'danger');

    if (hideWhenEmpty) {
        setHiddenFlag(el, !active);
    }
    return el;
}

/**
 * Create an accessible live status primitive (`role="status"`, `aria-live="polite"`).
 * Renders a lightweight inline `<small>` by default, or a Two-Box-safe left-accented
 * `.ravenvault-status-strip` with icon / spinning progress state when `strip` or `busy` is true.
 */
export function createStatusLine(doc, {
    id = '',
    text = '',
    tone = 'neutral',
    state = '',
    strip = false,
    busy = false,
    hidden = false,
    icon = '',
    className = '',
} = {}) {
    const isStrip = Boolean(strip || busy);
    const el = createEl(doc, isStrip ? 'div' : 'small');
    if (!el) return null;
    if (id) el.id = id;
    if (isStrip) {
        addClasses(el, 'ravenvault-status-strip', className);
    } else {
        addClasses(el, className || 'ravenvault-status');
    }
    setAttr(el, 'role', 'status');
    setAttr(el, 'aria-live', 'polite');

    const active = Boolean(String(text ?? '').trim());
    const isBusy = Boolean(isStrip && busy && !hidden && active);
    const defaultTone = isBusy ? 'accent' : 'neutral';
    const rawTone = (tone && tone !== 'neutral')
        ? tone
        : mapStateToTone(state, defaultTone);
    const resolvedTone = (isStrip && (!active || hidden)) ? 'neutral' : rawTone;
    setAttr(el, 'data-tone', resolvedTone);
    setDataset(el, 'tone', resolvedTone);

    if (isStrip) {
        setAttr(el, 'data-busy', isBusy ? 'true' : 'false');
        setDataset(el, 'busy', isBusy ? 'true' : 'false');
        setAttr(el, 'aria-busy', isBusy ? 'true' : 'false');
        const iconEl = createIcon(doc, resolveStatusStripIcon(resolvedTone, isBusy, icon), 'ravenvault-status-icon');
        const textEl = createEl(doc, 'span');
        if (textEl) {
            addClasses(textEl, 'ravenvault-status-text');
            setText(textEl, text);
        }
        if (canAppend(el)) {
            append(el, iconEl);
            append(el, textEl);
        } else {
            setText(el, text);
        }
    } else {
        setText(el, text);
    }

    toggleClass(el, 'is-success', resolvedTone === 'ready');
    toggleClass(el, 'is-warning', resolvedTone === 'warn');
    toggleClass(el, 'is-error', resolvedTone === 'danger');

    if (hidden) {
        setHiddenFlag(el, true);
    }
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
        addClasses(titleEl, 'ravenvault-card-title');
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
            addClasses(hintEl, 'ravenvault-hint');
            setText(hintEl, hint);
            append(root, hintEl);
        }
    }

    return { root, titleEl, hintEl };
}

/**
 * Create a compact ST-native `(i)` info-tooltip trigger button bound to `#ravenvault_tooltip`.
 */
export function createInfoTipButton(doc, {
    tooltip = '',
    ariaLabel = 'Help',
    className = '',
} = {}) {
    const cleanTip = String(tooltip ?? '').trim();
    if (!cleanTip) return null;
    const btn = createEl(doc, 'button');
    if (!btn) return null;
    setAttr(btn, 'type', 'button');
    if ('type' in btn) btn.type = 'button';
    addClasses(btn, 'ravenvault-info-tip', className);
    setAttr(btn, 'data-tooltip', cleanTip);
    setDataset(btn, 'tooltip', cleanTip);
    setAttr(btn, 'aria-label', String(ariaLabel || 'Help'));
    setAttr(btn, 'aria-expanded', 'false');
    if (canAppend(btn)) {
        append(btn, createIcon(doc, 'fa-circle-info'));
    }
    return btn;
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
    tooltip = '',
    tooltipAriaLabel = '',
    className = '',
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, labelEl: null, tipBtnEl: null, controlNode, hintEl: null, setDisabled: () => {} };
    }
    addClasses(root, 'ravenvault-field-row', 'rv-field', className);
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
        setText(labelEl, label);
    }

    let tipBtnEl = null;
    const cleanTooltip = String(tooltip ?? '').trim();
    if (cleanTooltip && labelEl && canAppend(root)) {
        const cleanLabelName = String(label ?? '').replace(/:\s*$/, '').trim();
        tipBtnEl = createInfoTipButton(doc, {
            tooltip: cleanTooltip,
            ariaLabel: tooltipAriaLabel || (cleanLabelName ? `Help: ${cleanLabelName}` : 'Help'),
        });
        const wrap = createEl(doc, 'span');
        if (wrap && canAppend(wrap) && tipBtnEl) {
            addClasses(wrap, 'ravenvault-field-label', 'ravenvault-label-with-tip');
            append(wrap, labelEl);
            append(wrap, tipBtnEl);
            append(root, wrap);
        } else {
            addClasses(labelEl, 'ravenvault-field-label');
            append(root, labelEl);
        }
    } else if (labelEl) {
        addClasses(labelEl, 'ravenvault-field-label');
        append(root, labelEl);
    }

    if (controlNode) {
        addClasses(controlNode, 'ravenvault-field-control', 'rv-field-control');
        append(root, controlNode);
    }

    let hintEl = null;
    const baseHint = String(hint ?? '');
    if (baseHint || hintId) {
        hintEl = createEl(doc, 'small');
        if (hintEl) {
            if (hintId) hintEl.id = hintId;
            addClasses(hintEl, 'ravenvault-hint');
            setText(hintEl, baseHint);
            append(root, hintEl);
        }
    }

    function setDisabled(nextDisabled, reason = '') {
        const isDisabled = Boolean(nextDisabled);
        toggleClass(root, 'is-disabled', isDisabled);
        if (controlNode) {
            const innerControl = controlNode?.classList?.contains?.('ravenvault-select-wrap')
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

    return { root, labelEl, tipBtnEl, controlNode, hintEl, setDisabled };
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
    addClasses(root, inline ? 'ravenvault-inline-details' : 'ravenvault-details', className);
    if (open) {
        if ('open' in root) root.open = true;
        setAttr(root, 'open', '');
    } else if ('open' in root) {
        root.open = false;
    }

    const summaryEl = createEl(doc, 'summary');
    if (summaryEl) {
        if (summaryId) summaryEl.id = summaryId;
        addClasses(summaryEl, inline ? 'ravenvault-inline-summary' : 'ravenvault-details-summary');
        if (canAppend(summaryEl)) {
            append(
                summaryEl,
                createIcon(doc, 'fa-chevron-right', inline ? 'ravenvault-inline-caret' : 'ravenvault-details-caret'),
            );
            const labelSpan = createEl(doc, 'span');
            setText(labelSpan, summary);
            append(summaryEl, labelSpan);
            if (tag) {
                const tagSpan = createEl(doc, 'span');
                addClasses(tagSpan, 'ravenvault-disclosure-tag');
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
 * Create a monospace code snippet row paired with an `xs` secondary Copy button.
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
    addClasses(root, 'ravenvault-code-row');

    const codeEl = createEl(doc, 'code');
    if (codeEl) {
        addClasses(codeEl, 'ravenvault-code-snippet');
        setText(codeEl, code);
        append(root, codeEl);
    }

    let copyBtn = null;
    copyBtn = createButton(doc, {
        label: 'Copy',
        variant: 'secondary',
        size: 'xs',
        className: 'ravenvault-copy-btn',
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
    className = '',
    tone = '',
} = {}) {
    const root = createEl(doc, 'div');
    const actionMap = createActionMap();
    if (!root) {
        return { root: null, messageEl: null, actionsEl: null, actionMap };
    }
    if (id) root.id = id;
    addClasses(root, 'ravenvault-confirm-bar', className);
    if (tone) {
        setAttr(root, 'data-tone', tone);
        setDataset(root, 'tone', tone);
    }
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
        addClasses(messageEl, 'ravenvault-confirm-message');
        setAttr(messageEl, 'role', 'status');
        setAttr(messageEl, 'aria-live', 'assertive');
        append(root, messageEl);
    }

    const actionsEl = createEl(doc, 'div');
    if (actionsEl) {
        addClasses(actionsEl, 'ravenvault-confirm-actions');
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

/**
 * Create the 3-mode segmented bar (`Read` · `Edit` · `Raw .md`).
 */
export function createSegmentedModeBar(doc, {
    id = 'ravenvault_editor_mode_bar',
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
    addClasses(root, 'ravenvault-mode-bar');
    setAttr(root, 'role', 'group');
    setAttr(root, 'aria-label', 'Note workbench mode');

    let currentMode = mode === 'edit' || mode === 'raw' ? mode : 'read';

    const specs = [
        { key: 'read', id: 'ravenvault_editor_mode_read', label: 'Read', icon: 'fa-book-open', title: 'Read rendered wiki view (Ctrl+E to toggle)' },
        { key: 'edit', id: 'ravenvault_editor_mode_edit', label: 'Edit', icon: 'fa-pen-to-square', title: 'Edit structured properties and Markdown body (Ctrl+E to toggle)' },
        { key: 'raw', id: 'ravenvault_editor_mode_raw', label: 'Raw .md', icon: 'fa-code', title: 'Edit raw YAML frontmatter and Markdown text' },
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
            className: 'ravenvault-mode-btn',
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
        toggleClass(btn, 'ravenvault-btn-disabled', isDisabled);
        if (reason) {
            btn.title = reason;
            setAttr(btn, 'title', reason);
        }
    }

    applyButtonState();
    return { root, buttons, setMode, setModeDisabled, setOnChange };
}

/**
 * Create a Two-Box compliant Pill/Chip Editor (`.ravenvault-chip-editor` single box).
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
    addClasses(root, 'ravenvault-chip-editor');

    const chipsEl = createEl(doc, 'span');
    if (chipsEl) {
        addClasses(chipsEl, 'ravenvault-chip-list');
    }
    append(root, chipsEl);

    const inputEl = createEl(doc, 'input');
    if (inputEl) {
        if (id) inputEl.id = `${id}_input`;
        setAttr(inputEl, 'type', 'text');
        if ('type' in inputEl) inputEl.type = 'text';
        addClasses(inputEl, 'ravenvault-chip-input');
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
            addClasses(chip, 'ravenvault-chip');
            const txt = createEl(doc, 'span');
            addClasses(txt, 'ravenvault-chip-text');
            setText(txt, val);
            append(chip, txt);

            const rmBtn = createEl(doc, 'button');
            if (rmBtn) {
                setAttr(rmBtn, 'type', 'button');
                if ('type' in rmBtn) rmBtn.type = 'button';
                addClasses(rmBtn, 'ravenvault-chip-remove');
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
 * Create the keyboard-navigable Autocomplete Listbox (`role="listbox"`),
 * mounted directly inside `.ravenvault-modal-pane` while focus stays on input/textarea.
 */
export function createAutocompleteListbox(doc, {
    id = 'ravenvault_autocomplete_listbox',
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
    addClasses(root, 'ravenvault-autocomplete-listbox');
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
            addClasses(opt, 'ravenvault-autocomplete-option');
            setAttr(opt, 'aria-selected', i === 0 ? 'true' : 'false');
            if (i === 0) addClasses(opt, 'is-active');

            const titleSpan = createEl(doc, 'span');
            addClasses(titleSpan, 'ravenvault-autocomplete-title');
            setText(titleSpan, item.title || item.relPath || '');
            append(opt, titleSpan);

            const metaText = [item.subtitle, item.entityType, item.relPath].filter(Boolean).join(' \u00B7 ');
            if (metaText) {
                const metaSpan = createEl(doc, 'span');
                addClasses(metaSpan, 'ravenvault-autocomplete-meta');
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

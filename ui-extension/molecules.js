/**
 * RavenVault Shared Atom -> Molecule DOM Composition Library (`v2.4`).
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
    if ('hidden' in el || typeof el.setAttribute !== 'function') {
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

function appendTextNode(doc, parent, text) {
    if (!text || !canAppend(parent)) return;
    if (typeof doc?.createTextNode === 'function') {
        parent.appendChild(doc.createTextNode(text));
    } else {
        const span = createEl(doc, 'span');
        setText(span, text);
        append(parent, span);
    }
}

const ENTITY_TYPE_ICON_MAP = Object.assign(Object.create(null), {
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

function normalizeMatchIndices(indices, textLength) {
    if (!Array.isArray(indices) || textLength <= 0) return [];
    const valid = [];
    for (const pair of indices) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        if (pair[0] === null || pair[0] === undefined || typeof pair[0] === 'boolean') continue;
        if (pair[1] === null || pair[1] === undefined || typeof pair[1] === 'boolean') continue;
        const rawStart = Number(pair[0]);
        const rawEnd = Number(pair[1]);
        if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
        const start = Math.floor(rawStart);
        const end = Math.floor(rawEnd);
        if (start < 0 || end < start || end >= textLength) continue;
        valid.push([start, end]);
    }
    if (valid.length === 0) return [];
    valid.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const merged = [valid[0]];
    for (let i = 1; i < valid.length; i += 1) {
        const prev = merged[merged.length - 1];
        const cur = valid[i];
        if (cur[0] <= prev[1] + 1) {
            prev[1] = Math.max(prev[1], cur[1]);
        } else {
            merged.push(cur);
        }
    }
    return merged;
}

function buildLowercaseWithIndexMap(str) {
    const low = str.toLowerCase();
    if (low.length === str.length) {
        return { low, map: null };
    }
    let out = '';
    const map = [];
    for (let i = 0; i < str.length; i += 1) {
        const lc = str[i].toLowerCase();
        out += lc;
        for (let k = 0; k < lc.length; k += 1) {
            map.push(i);
        }
    }
    return { low: out, map };
}

function mapLowerInterval(start, end, map) {
    if (!map) return [start, end];
    const s = map[start];
    const e = map[end];
    if (s === undefined || e === undefined || e < s) return null;
    return [s, e];
}

function matchSingleTermInLower(low, map, term) {
    if (!term) return null;
    const directIdx = low.indexOf(term);
    if (directIdx >= 0) {
        const mapped = mapLowerInterval(directIdx, directIdx + term.length - 1, map);
        return {
            kind: directIdx === 0 ? 'prefix' : 'substring',
            score: directIdx === 0 ? 1 : 10 + directIdx,
            indices: mapped ? [mapped] : [],
        };
    }

    // Require >= 3 characters for non-contiguous subsequence matching to avoid 2-char false-positive noise
    if (term.length < 3) {
        return null;
    }

    const maxSpan = Math.max(term.length * 3, term.length + 6);
    let bestSpan = Infinity;
    let bestIndices = null;
    for (let start = 0; start < low.length; start += 1) {
        if (low[start] !== term[0]) continue;
        let qi = 0;
        const indices = [];
        const limit = Math.min(low.length, start + maxSpan);
        for (let hi = start; hi < limit && qi < term.length; hi += 1) {
            if (low[hi] === term[qi]) {
                if (indices.length > 0 && indices[indices.length - 1][1] === hi - 1) {
                    indices[indices.length - 1][1] = hi;
                } else {
                    indices.push([hi, hi]);
                }
                qi += 1;
            }
        }
        if (qi === term.length) {
            const span = indices[indices.length - 1][1] - indices[0][0] + 1;
            if (span <= maxSpan && span < bestSpan) {
                bestSpan = span;
                bestIndices = indices;
            }
        }
    }

    if (!bestIndices) return null;
    const mappedIndices = [];
    for (const [s, e] of bestIndices) {
        const mapped = mapLowerInterval(s, e, map);
        if (mapped) mappedIndices.push(mapped);
    }
    return {
        kind: 'fuzzy',
        score: 50 + bestSpan,
        indices: mappedIndices,
    };
}

/**
 * Substring, multi-word, and bounded ordered-subsequence fuzzy matcher returning UTF-16 highlight intervals.
 */
export function fuzzyMatchText(text, query) {
    const hay = String(text ?? '');
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return { matched: true, kind: 'empty', score: 0, indices: [] };
    if (!hay) return { matched: false, kind: 'none', score: 9999, indices: [] };

    const { low, map } = buildLowercaseWithIndexMap(hay);
    const directIdx = low.indexOf(needle);
    if (directIdx >= 0) {
        const mapped = mapLowerInterval(directIdx, directIdx + needle.length - 1, map);
        return {
            matched: true,
            kind: directIdx === 0 ? 'prefix' : 'substring',
            score: directIdx === 0 ? 1 : 10 + directIdx,
            indices: mapped ? [mapped] : [],
        };
    }

    const terms = needle.split(/\s+/).filter(Boolean);
    if (terms.length === 1) {
        const hit = matchSingleTermInLower(low, map, terms[0]);
        if (!hit) return { matched: false, kind: 'none', score: 9999, indices: [] };
        return {
            matched: true,
            kind: hit.kind,
            score: hit.score,
            indices: normalizeMatchIndices(hit.indices, hay.length),
        };
    }

    if (terms.length > 8) {
        return { matched: false, kind: 'none', score: 9999, indices: [] };
    }

    const allIndices = [];
    let allDirect = true;
    let totalScore = 0;
    for (const term of terms) {
        const hit = matchSingleTermInLower(low, map, term);
        if (!hit) {
            return { matched: false, kind: 'none', score: 9999, indices: [] };
        }
        if (hit.kind === 'fuzzy') allDirect = false;
        totalScore += hit.score;
        allIndices.push(...hit.indices);
    }

    return {
        matched: true,
        kind: allDirect ? 'multi' : 'fuzzy',
        score: (allDirect ? 20 : 60) + totalScore,
        indices: normalizeMatchIndices(allIndices, hay.length),
    };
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

function splitYamlTrailingCommentClient(val) {
    const str = String(val ?? '');
    if (!str) return { main: '', comment: '' };
    const trimmedLead = str.trimStart();
    if (trimmedLead.startsWith('"') || trimmedLead.startsWith('\'')) {
        const quote = trimmedLead[0];
        const quoteIdx = str.indexOf(quote);
        let escaped = false;
        let closeIdx = -1;
        for (let i = quoteIdx + 1; i < str.length; i += 1) {
            const ch = str[i];
            if (quote === '"' && ch === '\\' && !escaped) {
                escaped = true;
                continue;
            }
            if (ch === quote && !escaped) {
                closeIdx = i;
                break;
            }
            escaped = false;
        }
        if (closeIdx >= 0) {
            const rest = str.slice(closeIdx + 1);
            const cMatch = rest.match(/^(\s*#.*)$/);
            if (cMatch) {
                return { main: str.slice(0, closeIdx + 1), comment: cMatch[1] };
            }
        }
        return { main: str, comment: '' };
    }
    const cMatch = str.match(/^(.*?)(\s+#.*)$/);
    if (cMatch) {
        return { main: cMatch[1], comment: cMatch[2] };
    }
    return { main: str, comment: '' };
}

function renderSyntaxHighlightedCode(doc, codeEl, lines, fenceLang = '') {
    if (!codeEl) return;
    const lineArr = Array.isArray(lines) ? lines : String(lines ?? '').split('\n');
    const rawText = lineArr.join('\n');
    if (!hasDocument(doc) || !canAppend(codeEl)) {
        setText(codeEl, rawText);
        return;
    }

    const lang = String(fenceLang ?? '').trim().toLowerCase();
    const disableHashComments = /^(?:md|markdown|css|scss|sass|less|html|htm|xml|svg)$/.test(lang);
    const disableKeyValues = /^(?:md|markdown|text|txt|plain)$/.test(lang);
    const allowSlashComments = !/^(?:yaml|yml|toml|ini|sh|bash|zsh|py|python|rb|ruby)$/.test(lang);
    const allowYamlTrailingComment = !disableHashComments && !/^(?:json|jsonc|js|javascript|ts|typescript|c|cpp|java|go|rust)$/.test(lang);

    const appendSpan = (cls, value) => {
        if (!value) return;
        const sp = createEl(doc, 'span');
        if (sp) {
            addClasses(sp, cls);
            setText(sp, value);
            append(codeEl, sp);
        } else {
            appendTextNode(doc, codeEl, value);
        }
    };

    for (let idx = 0; idx < lineArr.length; idx += 1) {
        if (idx > 0) appendTextNode(doc, codeEl, '\n');
        const line = lineArr[idx];
        if ((!disableHashComments && /^\s*#/.test(line)) || (allowSlashComments && /^\s*\/\//.test(line))) {
            appendSpan('rv-hl-comment', line);
            continue;
        }
        if (!disableKeyValues) {
            // Require `:` followed by whitespace or end-of-line so URLs (`https://...`, `mailto:...`) stay plain text
            const kvMatch = line.match(/^(\s*(?:-\s+)?(?:"[^"\n]+"|[A-Za-z0-9_.-]+)\s*:)(?:(\s+)(.*)|(\s*))$/);
            if (kvMatch) {
                appendSpan('rv-hl-key', kvMatch[1]);
                if (kvMatch[2]) appendTextNode(doc, codeEl, kvMatch[2]);
                else if (kvMatch[4]) appendTextNode(doc, codeEl, kvMatch[4]);
                const rawVal = kvMatch[3] || '';
                if (rawVal) {
                    const { main, comment } = allowYamlTrailingComment
                        ? splitYamlTrailingCommentClient(rawVal)
                        : { main: rawVal, comment: '' };
                    const trimmedMain = main.trim();
                    if (!trimmedMain) {
                        appendTextNode(doc, codeEl, main);
                    } else if (/^[\[\]{},]+$/.test(trimmedMain)) {
                        appendTextNode(doc, codeEl, main);
                    } else {
                        const numMatch = main.match(/^(\s*)(true|false|null|-?\d+(?:\.\d+)?)(,?\s*)$/i);
                        if (numMatch) {
                            if (numMatch[1]) appendTextNode(doc, codeEl, numMatch[1]);
                            appendSpan('rv-hl-num', numMatch[2]);
                            if (numMatch[3]) appendTextNode(doc, codeEl, numMatch[3]);
                        } else {
                            appendSpan('rv-hl-str', main);
                        }
                    }
                    if (comment) {
                        appendSpan('rv-hl-comment', comment);
                    }
                }
                continue;
            }
        }
        appendTextNode(doc, codeEl, line);
    }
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

function resolveStatusStripIcon(tone = 'neutral', busy = false, explicitIcon = '') {
    if (busy) return 'fa-spinner fa-spin';
    if (explicitIcon) return explicitIcon;
    if (tone === 'ready') return 'fa-circle-check';
    if (tone === 'warn') return 'fa-triangle-exclamation';
    if (tone === 'danger') return 'fa-circle-exclamation';
    return 'fa-circle-info';
}

function applyStatusStripIcon(iconEl, tone, busy, explicitIcon = '') {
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
        addClasses(labelEl, 'ravenvault-field-label');
        setText(labelEl, label);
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
    titleMatches = [],
    pathMatches = [],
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
    addClasses(root, 'ravenvault-note-row');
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
        addClasses(toggleEl, 'ravenvault-note-toggle');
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
        addClasses(selectEl, 'ravenvault-note-select');
        setAttr(selectEl, 'data-rel-path', relPath);
        setDataset(selectEl, 'relPath', relPath);
        if (active) {
            setAttr(selectEl, 'aria-current', 'true');
        }
        const titleSpan = createEl(doc, 'span');
        if (titleSpan) {
            addClasses(titleSpan, 'ravenvault-note-title');
            renderHighlightedText(doc, titleSpan, title, titleMatches);
            titleSpan.title = title;
            setAttr(titleSpan, 'title', title);
            const entityGlyph = createIcon(doc, resolveEntityTypeIcon(note?.entity_type ?? note?.entityType ?? ''), 'rv-entity-glyph');
            const titleLine = createEl(doc, 'span');
            if (titleLine && canAppend(titleLine)) {
                addClasses(titleLine, 'ravenvault-note-title-line');
                append(titleLine, entityGlyph);
                append(titleLine, titleSpan);
                append(selectEl, titleLine);
            } else {
                append(selectEl, titleSpan);
            }
        }
        const pathSpan = createEl(doc, 'span');
        if (pathSpan) {
            addClasses(pathSpan, 'ravenvault-note-path');
            renderHighlightedText(doc, pathSpan, relPath, pathMatches);
            pathSpan.title = relPath;
            setAttr(pathSpan, 'title', relPath);
            append(selectEl, pathSpan);
        }
        if (snippetText) {
            snippetEl = createEl(doc, 'span');
            if (snippetEl) {
                addClasses(snippetEl, 'ravenvault-note-snippet');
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
            addClasses(tokenEl, 'ravenvault-note-tokens');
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
            className: 'ravenvault-note-badge ravenvault-note-secret-badge',
        });
        append(root, secretBadgeEl);
    }

    let badgeEl = null;
    if (isRagOff) {
        badgeEl = createBadge(doc, {
            text: 'YAML off',
            tone: 'warn',
            className: 'ravenvault-note-badge',
        });
        append(root, badgeEl);
    }

    const pinTitle = getNotePinTooltip({
        disabled: isDisabled,
        ragEnabled: !isRagOff,
        pinned: isPinned,
        yamlConstant: isYamlConstant,
    });
    const pinClasses = ['ravenvault-note-pin'];
    if (isPinned && !isMuted) pinClasses.push('is-pinned');
    if (isYamlConstant) pinClasses.push('is-yaml-constant');

    pinEl = createButton(doc, {
        icon: 'fa-thumbtack',
        variant: 'ghost',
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
} = {}) {
    const root = createEl(doc, 'div');
    const actionMap = createActionMap();
    if (!root) {
        return { root: null, titleEl: null, descEl: null, actionsEl: null, actionMap, activityEl: null };
    }
    if (id) root.id = id;
    addClasses(root, 'ravenvault-card', 'ravenvault-onboarding-hero');

    const headerEl = createEl(doc, 'div');
    if (headerEl) {
        addClasses(headerEl, 'ravenvault-onboarding-header');
        append(headerEl, createIcon(doc, 'fa-feather-pointed', 'ravenvault-walkthrough-icon'));
    }

    const titleEl = createEl(doc, 'div');
    if (titleEl) {
        addClasses(titleEl, 'ravenvault-empty-title');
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

        append(root, actionsEl);
    }

    return {
        root,
        titleEl,
        descEl,
        actionsEl,
        actionMap,
        activityEl,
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
    const isLegacyPlugin = variant === 'legacy_plugin';
    const resolvedIds = {
        rootId: isModal ? 'ravenvault_setup_modal' : 'ravenvault_setup_walkthrough',
        statusId: isModal ? 'ravenvault_modal_setup_status' : 'ravenvault_setup_status',
        recheckId: isModal ? 'ravenvault_modal_recheck_btn' : 'ravenvault_recheck_btn',
        ...(ids || {}),
    };

    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, statusEl: null, recheckBtn: null, copyBtns: [] };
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

            addCodeStep({
                titleText: '2. Enable Server Plugins',
                parenPrefix: '(in ',
                parenCode: 'SillyTavern/config.yaml',
                parenSuffix: ')',
                codeText: 'enableServerPlugins: true',
                copyTitle: 'Copy config.yaml setting',
            });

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

    const actionRow = createEl(doc, 'div');
    if (actionRow) {
        addClasses(actionRow, 'ravenvault-action-row');
    }
    const recheckBtn = createButton(doc, {
        id: resolvedIds.recheckId,
        label: isModal ? 'Check Connection & Open RavenVault' : 'Check Connection',
        icon: 'fa-plug-circle-check',
        variant: 'primary',
        size: 'md',
        className: 'ravenvault-primary-btn',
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
        setText(labelSpan, 'Import into selected vault:');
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

    if (isDisclosure || !showTitle) {
        const hintEl = createEl(doc, 'small');
        addClasses(hintEl, 'ravenvault-hint');
        setText(
            hintEl,
            isDisclosure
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
        className: isDisclosure ? 'ravenvault-modal-compiler-row' : '',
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
        size: isDisclosure ? 'xs' : 'sm',
        className: isDisclosure ? '' : 'flex1 textAlignCenter',
    });

    if (isDisclosure) {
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
        size: isDisclosure ? 'xs' : 'sm',
        disabled: true,
        className: isDisclosure ? 'ravenvault-compile-btn' : 'textAlignCenter ravenvault-compile-btn',
        title: 'Upload one or more raw documents to your selected Compiler LLM to generate cross-linked wiki pages',
    });

    const cancelBtnEl = createButton(doc, {
        id: resolvedIds.cancelBtnId,
        label: isDisclosure ? 'Cancel' : 'Cancel Compilation',
        icon: 'fa-ban',
        variant: 'destructive',
        size: isDisclosure ? 'xs' : 'sm',
        className: isDisclosure ? 'ravenvault-danger-btn' : 'textAlignCenter ravenvault-danger-btn',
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

/* ==========================================================================
   Zero-Dependency Client Markdown & YAML Mirror (`v2.4`)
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
    const lang = String(m[2] ?? '').trim().split(/\s+/)[0].toLowerCase();
    return { char: markerChar, len: markerLen, lang };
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
   Structured Note Workbench, Reader, Chip Editor & Autocomplete (`v2.4`)
   ========================================================================== */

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
 * Create the collapsible Structured Note Properties Panel (`.ravenvault-inline-details`).
 */
export function createNotePropertiesPanel(doc, {
    onChange = null,
    onAutocompleteQuery = null,
    onAutocompleteKeydown = null,
    onAutocompleteBlur = null,
} = {}) {
    const disc = createDisclosure(doc, {
        id: 'ravenvault_note_props_details',
        summaryId: 'ravenvault_note_props_summary',
        summary: 'Note Properties',
        open: false,
        inline: true,
        className: 'ravenvault-note-props',
        bodyClassName: 'ravenvault-inline-details-body',
    });

    const customBadgeEl = createBadge(doc, {
        id: 'ravenvault_note_props_custom_badge',
        text: '',
        tone: 'accent',
        className: 'ravenvault-props-custom-badge',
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
        titleInput.id = 'ravenvault_prop_title';
        setAttr(titleInput, 'type', 'text');
        if ('type' in titleInput) titleInput.type = 'text';
        addClasses(titleInput, 'text_pole');
        setAttr(titleInput, 'placeholder', 'Entity or page title');
        if ('placeholder' in titleInput) titleInput.placeholder = 'Entity or page title';
        titleInput.addEventListener?.('input', triggerChange);
    }
    const titleRow = createFieldRow(doc, {
        label: 'Title:',
        forId: 'ravenvault_prop_title',
        controlNode: titleInput,
    });
    append(disc.bodyEl, titleRow.root);

    const DEFAULT_TYPES = ['note', 'character', 'location', 'faction', 'item', 'event', 'lore'];
    const typeSelect = createEl(doc, 'select');
    if (typeSelect) {
        typeSelect.id = 'ravenvault_prop_type';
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
        forId: 'ravenvault_prop_type',
        controlNode: wrapSelectWithCaret(doc, typeSelect),
    });
    append(disc.bodyEl, typeRow.root);

    const visibilitySelect = createEl(doc, 'select');
    if (visibilitySelect) {
        visibilitySelect.id = 'ravenvault_prop_visibility';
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
        forId: 'ravenvault_prop_visibility',
        controlNode: wrapSelectWithCaret(doc, visibilitySelect),
    });
    append(disc.bodyEl, visRow.root);

    const knownByEditor = createChipEditor(doc, {
        id: 'ravenvault_prop_known_by',
        label: 'Known By characters',
        placeholder: 'Character who knows this secret...',
        onChange: triggerChange,
        onInputQuery: (q, inp) => acQueryHandler?.('knownBy', q, inp),
        onInputKeydown: (ev, inp) => acKeydownHandler?.('knownBy', ev, inp),
        onInputBlur: (ev, inp) => acBlurHandler?.('knownBy', ev, inp),
    });
    const knownByRow = createFieldRow(doc, {
        label: 'Known By:',
        forId: 'ravenvault_prop_known_by_input',
        controlNode: knownByEditor.root,
    });
    if (knownByRow.root) {
        knownByRow.root.id = 'ravenvault_prop_known_by_row';
        setHiddenFlag(knownByRow.root, true);
    }
    append(disc.bodyEl, knownByRow.root);

    const aliasesEditor = createChipEditor(doc, {
        id: 'ravenvault_prop_aliases',
        label: 'Aliases',
        placeholder: 'Add alias + Enter...',
        onChange: triggerChange,
    });
    const aliasesRow = createFieldRow(doc, {
        label: 'Aliases:',
        forId: 'ravenvault_prop_aliases_input',
        controlNode: aliasesEditor.root,
    });
    append(disc.bodyEl, aliasesRow.root);

    const tagsEditor = createChipEditor(doc, {
        id: 'ravenvault_prop_tags',
        label: 'Tags',
        placeholder: 'Add tag + Enter...',
        onChange: triggerChange,
    });
    const tagsRow = createFieldRow(doc, {
        label: 'Tags:',
        forId: 'ravenvault_prop_tags_input',
        controlNode: tagsEditor.root,
    });
    append(disc.bodyEl, tagsRow.root);

    // Relations editor
    const relationsWrap = createEl(doc, 'div');
    if (relationsWrap) {
        relationsWrap.id = 'ravenvault_prop_relations';
        addClasses(relationsWrap, 'ravenvault-relations-editor');
    }
    const relControlsRow = createEl(doc, 'div');
    addClasses(relControlsRow, 'ravenvault-relations-add-row');

    const relPredicateSelect = createEl(doc, 'select');
    if (relPredicateSelect) {
        relPredicateSelect.id = 'ravenvault_prop_rel_predicate';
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
        relTargetInput.id = 'ravenvault_prop_rel_target';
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
        id: 'ravenvault_prop_rel_add_btn',
        label: 'Add',
        icon: 'fa-plus',
        variant: 'secondary',
        size: 'xs',
        onClick: () => addRelationFromInputs(),
    });

    append(relControlsRow, wrapSelectWithCaret(doc, relPredicateSelect, 'ravenvault-rel-predicate-wrap'));
    append(relControlsRow, relTargetInput);
    append(relControlsRow, relAddBtn);

    const relChipsEl = createEl(doc, 'div');
    addClasses(relChipsEl, 'ravenvault-relations-chips');

    append(relationsWrap, relControlsRow);
    append(relationsWrap, relChipsEl);

    const relationsRow = createFieldRow(doc, {
        label: 'Relations:',
        forId: 'ravenvault_prop_rel_target',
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
            addClasses(chip, 'ravenvault-chip');
            const labelSpan = createEl(doc, 'span');
            addClasses(labelSpan, 'ravenvault-chip-text');
            setText(labelSpan, `${rel.predicate}: [[${rel.target}]]`);
            append(chip, labelSpan);

            const rmBtn = createEl(doc, 'button');
            if (rmBtn) {
                setAttr(rmBtn, 'type', 'button');
                if ('type' in rmBtn) rmBtn.type = 'button';
                addClasses(rmBtn, 'ravenvault-chip-remove');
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
        summaryInput.id = 'ravenvault_prop_summary';
        setAttr(summaryInput, 'type', 'text');
        if ('type' in summaryInput) summaryInput.type = 'text';
        addClasses(summaryInput, 'text_pole');
        setAttr(summaryInput, 'placeholder', 'Optional 1-sentence retrieval summary...');
        if ('placeholder' in summaryInput) summaryInput.placeholder = 'Optional 1-sentence retrieval summary...';
        summaryInput.addEventListener?.('input', triggerChange);
    }
    const summaryRow = createFieldRow(doc, {
        label: 'Summary:',
        forId: 'ravenvault_prop_summary',
        controlNode: summaryInput,
    });
    append(disc.bodyEl, summaryRow.root);

    const flagsRow = createEl(doc, 'div');
    addClasses(flagsRow, 'ravenvault-props-flags');

    const ragLabel = createEl(doc, 'label');
    addClasses(ragLabel, 'checkbox_label');
    setAttr(ragLabel, 'for', 'ravenvault_prop_rag');
    const ragCheckbox = createEl(doc, 'input');
    if (ragCheckbox) {
        ragCheckbox.id = 'ravenvault_prop_rag';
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
    setAttr(constantLabel, 'for', 'ravenvault_prop_constant');
    const constantCheckbox = createEl(doc, 'input');
    if (constantCheckbox) {
        constantCheckbox.id = 'ravenvault_prop_constant';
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
    id = 'ravenvault_modal_reader_pane',
    onNavigateLink = null,
    onCreateMissingNote = null,
} = {}) {
    const root = createEl(doc, 'div');
    if (!root) {
        return { root: null, render: () => {}, setHandlers: () => {} };
    }
    if (id) root.id = id;
    addClasses(root, 'ravenvault-reader-pane');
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
        appendTextNode(doc, parent, text);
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
                addClasses(code, 'ravenvault-reader-inline-code');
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
                    addClasses(btn, 'ravenvault-wikilink');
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
            addClasses(emptyP, 'ravenvault-reader-empty', 'ravenvault-hint');
            setText(emptyP, 'Select a note on the left, or click New Note to write a Markdown page.');
            append(root, emptyP);
            return;
        }

        const extractFirstNonFencedH1 = (text) => {
            const rawLines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
            let fenced = false;
            let fChar = '';
            let fLen = 0;
            for (const rawLine of rawLines) {
                if (!fenced) {
                    const opened = parseFenceOpenClient(rawLine);
                    if (opened) {
                        fenced = true;
                        fChar = opened.char;
                        fLen = opened.len;
                        continue;
                    }
                    const m = rawLine.match(/^#\s+(.+?)\s*$/);
                    if (m) {
                        return m[1].replace(/\s+#+\s*$/, '').trim();
                    }
                } else if (isFenceCloseClient(rawLine, fChar, fLen)) {
                    fenced = false;
                }
            }
            return '';
        };

        const unwrapWikilinkDisplay = (text) => String(text ?? '').replace(
            /\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g,
            (_, target, alias) => String(alias ?? target ?? '').trim(),
        );

        const stripInlineHeadingFormatting = (text) => {
            let cur = unwrapWikilinkDisplay(String(text ?? '').trim());
            let prev = '';
            while (cur !== prev) {
                prev = cur;
                cur = cur
                    .replace(/^\*\*([\s\S]+?)\*\*$/, '$1')
                    .replace(/^__([\s\S]+?)__$/, '$1')
                    .replace(/^\*([\s\S]+?)\*$/, '$1')
                    .replace(/^_([\s\S]+?)_$/, '$1')
                    .replace(/^`([\s\S]+?)`$/, '$1')
                    .trim();
            }
            return cur;
        };

        const targetMap = buildTargetMap(vaultTargets, outgoingLinks);
        const firstH1Raw = extractFirstNonFencedH1(body);
        const hasExplicitPropTitle = Boolean(String(props.title ?? '').trim());
        const fileStem = relPath ? (relPath.split('/').pop() || relPath).replace(/\.[^.]+$/, '') : 'Untitled';
        const fallbackTitle = firstH1Raw ? stripInlineHeadingFormatting(firstH1Raw) : fileStem;
        const displayTitle = String(props.title || fallbackTitle || fileStem).trim() || 'Untitled';
        const normalizedDisplayTitle = stripInlineHeadingFormatting(displayTitle).toLowerCase();

        // Metadata header
        const metaHeader = createEl(doc, 'div');
        addClasses(metaHeader, 'ravenvault-reader-meta');
        const titleEl = createEl(doc, 'h1');
        addClasses(titleEl, 'ravenvault-reader-title');
        setText(titleEl, displayTitle);
        const titleRowEl = createEl(doc, 'div');
        const entityIconWrap = createEl(doc, 'span');
        if (titleRowEl && entityIconWrap && canAppend(titleRowEl)) {
            addClasses(titleRowEl, 'ravenvault-reader-title-row');
            addClasses(entityIconWrap, 'ravenvault-reader-entity-icon');
            setAttr(entityIconWrap, 'aria-hidden', 'true');
            append(entityIconWrap, createIcon(doc, resolveEntityTypeIcon(props.type || '')));
            append(titleRowEl, entityIconWrap);
            append(titleRowEl, titleEl);
            append(metaHeader, titleRowEl);
        } else {
            append(metaHeader, titleEl);
        }

        const badgesRow = createEl(doc, 'div');
        addClasses(badgesRow, 'ravenvault-reader-badges');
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
            addClasses(pill, 'ravenvault-reader-meta-pill');
            setText(pill, `aka ${alias}`);
            append(badgesRow, pill);
        }
        for (const tag of (Array.isArray(props.tags) ? props.tags : [])) {
            const pill = createEl(doc, 'span');
            addClasses(pill, 'ravenvault-reader-meta-pill');
            setText(pill, `#${tag}`);
            append(badgesRow, pill);
        }
        append(metaHeader, badgesRow);

        if (props.summary) {
            const sumEl = createEl(doc, 'p');
            addClasses(sumEl, 'ravenvault-reader-summary');
            setText(sumEl, props.summary);
            append(metaHeader, sumEl);
        }
        append(root, metaHeader);

        // Body Markdown rendering (zero-XSS)
        const bodyWrap = createEl(doc, 'div');
        addClasses(bodyWrap, 'ravenvault-reader-body');

        const lines = body.replace(/\r\n/g, '\n').split('\n');
        let i = 0;
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        let fenceLang = '';
        let fenceLines = [];
        let emittedBodyBlocks = 0;

        while (i < lines.length) {
            const line = lines[i];
            if (!inFence) {
                const opened = parseFenceOpenClient(line);
                if (opened) {
                    inFence = true;
                    fenceChar = opened.char;
                    fenceLen = opened.len;
                    fenceLang = opened.lang || '';
                    fenceLines = [];
                    i += 1;
                    continue;
                }
            } else {
                if (isFenceCloseClient(line, fenceChar, fenceLen)) {
                    const pre = createEl(doc, 'pre');
                    addClasses(pre, 'ravenvault-reader-code');
                    const code = createEl(doc, 'code');
                    renderSyntaxHighlightedCode(doc, code, fenceLines, fenceLang);
                    append(pre, code);
                    append(bodyWrap, pre);
                    emittedBodyBlocks += 1;
                    inFence = false;
                    fenceLang = '';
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
                addClasses(hr, 'ravenvault-reader-hr');
                append(bodyWrap, hr);
                emittedBodyBlocks += 1;
                i += 1;
                continue;
            }

            const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
            if (hMatch) {
                const level = Math.min(4, Math.max(1, hMatch[1].length));
                const headingText = hMatch[2].replace(/\s+#+\s*$/, '').trim();
                const headingHasWikilink = /\[\[[^\]\n]+\]\]/.test(headingText);
                const normalizedHeading = stripInlineHeadingFormatting(headingText).toLowerCase();
                // Suppress redundant leading H1 when it duplicates the metadata header title,
                // while preserving interactive [[wikilink]] H1s on plain notes without explicit props.title
                if (
                    emittedBodyBlocks === 0
                    && level === 1
                    && normalizedHeading === normalizedDisplayTitle
                    && (hasExplicitPropTitle || !headingHasWikilink)
                ) {
                    i += 1;
                    continue;
                }
                const hEl = createEl(doc, `h${level}`);
                addClasses(hEl, 'ravenvault-reader-heading');
                appendInlineTokens(hEl, headingText, targetMap);
                append(bodyWrap, hEl);
                emittedBodyBlocks += 1;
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
                        addClasses(bh, 'ravenvault-reader-heading', 'ravenvault-reader-bold-heading');
                        setText(bh, boldCand);
                        append(bodyWrap, bh);
                        emittedBodyBlocks += 1;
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
                addClasses(bq, 'ravenvault-reader-quote');
                appendInlineTokens(bq, quoteLines.join(' '), targetMap);
                append(bodyWrap, bq);
                emittedBodyBlocks += 1;
                continue;
            }

            if (/^\s*[-*+]\s+/.test(line)) {
                const ul = createEl(doc, 'ul');
                addClasses(ul, 'ravenvault-reader-list');
                while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                    const li = createEl(doc, 'li');
                    appendInlineTokens(li, lines[i].replace(/^\s*[-*+]\s+/, ''), targetMap);
                    append(ul, li);
                    i += 1;
                }
                append(bodyWrap, ul);
                emittedBodyBlocks += 1;
                continue;
            }

            if (/^\s*\d+\.\s+/.test(line)) {
                const ol = createEl(doc, 'ol');
                addClasses(ol, 'ravenvault-reader-list');
                while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                    const li = createEl(doc, 'li');
                    appendInlineTokens(li, lines[i].replace(/^\s*\d+\.\s+/, ''), targetMap);
                    append(ol, li);
                    i += 1;
                }
                append(bodyWrap, ol);
                emittedBodyBlocks += 1;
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
            addClasses(p, 'ravenvault-reader-p');
            appendInlineTokens(p, paraLines.join(' '), targetMap);
            append(bodyWrap, p);
            emittedBodyBlocks += 1;
        }

        if (inFence && fenceLines.length > 0) {
            const pre = createEl(doc, 'pre');
            addClasses(pre, 'ravenvault-reader-code');
            const code = createEl(doc, 'code');
            renderSyntaxHighlightedCode(doc, code, fenceLines, fenceLang);
            append(pre, code);
            append(bodyWrap, pre);
        }

        append(root, bodyWrap);

        // Connections & Backlinks Footer
        const connEl = createEl(doc, 'div');
        addClasses(connEl, 'ravenvault-reader-connections');

        const connHeading = createEl(doc, 'div');
        addClasses(connHeading, 'ravenvault-reader-conn-title');
        setText(connHeading, 'Connections & Backlinks');
        append(connEl, connHeading);

        const outList = Array.isArray(outgoingLinks) ? outgoingLinks : [];
        const inList = Array.isArray(backlinks) ? backlinks : [];

        if (outList.length === 0 && inList.length === 0) {
            const noneHint = createEl(doc, 'small');
            addClasses(noneHint, 'ravenvault-hint');
            setText(noneHint, 'No linked notes or backlinks yet.');
            append(connEl, noneHint);
        } else {
            if (outList.length > 0) {
                const outRow = createEl(doc, 'div');
                addClasses(outRow, 'ravenvault-reader-conn-group');
                const outLbl = createEl(doc, 'span');
                addClasses(outLbl, 'ravenvault-reader-conn-label');
                setText(outLbl, 'Outgoing:');
                append(outRow, outLbl);
                for (const link of outList) {
                    const chipBtn = createEl(doc, 'button');
                    if (!chipBtn) continue;
                    setAttr(chipBtn, 'type', 'button');
                    if ('type' in chipBtn) chipBtn.type = 'button';
                    addClasses(chipBtn, 'ravenvault-connection-chip');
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
                addClasses(inRow, 'ravenvault-reader-conn-group');
                const inLbl = createEl(doc, 'span');
                addClasses(inLbl, 'ravenvault-reader-conn-label');
                setText(inLbl, 'Backlinks:');
                append(inRow, inLbl);
                for (const bl of inList) {
                    const chipBtn = createEl(doc, 'button');
                    if (!chipBtn) continue;
                    setAttr(chipBtn, 'type', 'button');
                    if ('type' in chipBtn) chipBtn.type = 'button';
                    addClasses(chipBtn, 'ravenvault-connection-chip');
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
        label: 'Refresh',
        icon: 'fa-arrows-rotate',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-episodic-refresh-btn',
        title: 'Reload active timeline facts for the current chat branch',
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
            setText(optDet, 'Deterministic Pruning (No AI calls)');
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
        title: "Prune contradictions in this chat's episodic ledger (leaves Markdown vaults read-only)",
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

    append(actionsCluster, wrapSelectWithCaret(doc, modeSelectEl, 'ravenvault-memory-mode-wrap'));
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
        label: 'Backfill Earlier Messages',
        icon: 'fa-layer-group',
        variant: 'secondary',
        size: 'xs',
        title: 'Scan earlier chat replies in chronological batches to build episodic memory',
        onClick: (ev) => handlers.onBackfill?.(ev),
    });

    const cancelBackfillBtnEl = createButton(doc, {
        id: resolvedIds.cancelBackfillBtnId,
        label: 'Cancel',
        icon: 'fa-stop',
        variant: 'ghost',
        tone: 'danger',
        size: 'xs',
        title: 'Cancel the currently running episodic backfill',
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
                label: 'Start Backfill',
                icon: 'fa-play',
                variant: 'primary',
                size: 'xs',
                title: 'Start chronological episodic backfill now',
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
                title: 'Keep existing timeline without running backfill',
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
        label: 'Save Memory',
        icon: 'fa-floppy-disk',
        variant: 'primary',
        size: 'sm',
        className: 'ravenvault-primary-btn',
        title: 'Save episodic memory (Ctrl+S / Cmd+S)',
        onClick: (ev) => handlers.onSaveMemory?.(ev),
    });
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
        label: 'Delete',
        icon: 'fa-trash',
        variant: 'ghost',
        tone: 'danger',
        size: 'sm',
        className: 'ravenvault-danger-ghost',
        title: 'Permanently delete this episodic memory on the active branch',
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
        addClasses(factLabel, 'ravenvault-field-label');
        setAttr(factLabel, 'for', resolvedIds.factInputId);
        setText(factLabel, 'Memory Fact:');
    }
    const factCounterEl = createStatusLine(doc, {
        id: resolvedIds.factCounterId,
        text: '0 / 400 chars \u00B7 ~0 tok',
        tone: 'neutral',
        className: 'ravenvault-ide-telemetry ravenvault-memory-counter',
    });
    append(factHeader, factLabel);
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

/**
 * Create a SmartTheme top-layer popover menu (`role="menu"` / `role="menuitem"`)
 * mounted directly inside `.ravenvault-modal` to respect the Two-Box Depth Ceiling.
 */
export function createVaultActionsMenu(doc, {
    id = 'ravenvault_modal_vault_actions_menu',
    triggerId = 'ravenvault_modal_vault_actions_btn',
    items = [],
} = {}) {
    const itemMap = createActionMap();
    const itemMeta = new Map();
    const root = createEl(doc, 'div');
    if (!root) {
        return {
            root: null,
            itemMap,
            isOpen: () => false,
            open: () => {},
            close: () => {},
            toggle: () => {},
            position: () => {},
            setItemDisabled: () => {},
            focusItem: () => {},
            getEnabledItems: () => [],
        };
    }

    if (id) root.id = id;
    addClasses(root, 'ravenvault-menu-popover');
    setAttr(root, 'role', 'menu');
    if (triggerId) {
        setAttr(root, 'aria-labelledby', triggerId);
    } else {
        setAttr(root, 'aria-label', 'Vault actions');
    }
    setAttr(root, 'popover', 'manual');
    setAttr(root, 'tabindex', '-1');
    setHiddenFlag(root, true);

    const itemButtons = [];
    for (const entry of (Array.isArray(items) ? items : [])) {
        if (!entry) continue;
        if (entry.separator) {
            const sep = createEl(doc, 'div');
            if (sep) {
                addClasses(sep, 'ravenvault-menu-divider');
                setAttr(sep, 'role', 'separator');
                append(root, sep);
            }
            continue;
        }
        const btn = createEl(doc, 'button');
        if (!btn) continue;
        if (entry.id) btn.id = entry.id;
        setAttr(btn, 'type', 'button');
        if ('type' in btn) btn.type = 'button';
        setAttr(btn, 'role', 'menuitem');
        addClasses(btn, 'ravenvault-menu-item', entry.className || '');
        if (entry.danger) {
            setAttr(btn, 'data-variant', 'ghost');
            setDataset(btn, 'variant', 'ghost');
            setAttr(btn, 'data-tone', 'danger');
            setDataset(btn, 'tone', 'danger');
        }
        setAttr(btn, 'data-size', 'xs');
        setDataset(btn, 'size', 'xs');

        const baseTitle = String(entry.title ?? '');
        if (baseTitle) {
            btn.title = baseTitle;
            setAttr(btn, 'title', baseTitle);
        }

        if (canAppend(btn)) {
            if (entry.icon) {
                append(btn, createIcon(doc, entry.icon, 'ravenvault-menu-item-icon'));
            }
            const textWrap = createEl(doc, 'span');
            if (textWrap) {
                addClasses(textWrap, 'ravenvault-menu-item-text');
                const labelEl = createEl(doc, 'span');
                if (labelEl) {
                    addClasses(labelEl, 'ravenvault-menu-item-label');
                    setText(labelEl, entry.label || '');
                    append(textWrap, labelEl);
                }
                if (entry.description) {
                    const descEl = createEl(doc, 'span');
                    if (descEl) {
                        addClasses(descEl, 'ravenvault-menu-item-desc');
                        setText(descEl, entry.description);
                        append(textWrap, descEl);
                    }
                }
                append(btn, textWrap);
            }
        } else {
            setText(btn, entry.label || '');
        }

        const isInitiallyDisabled = Boolean(entry.disabled);
        if ('disabled' in btn) btn.disabled = isInitiallyDisabled;
        setAttr(btn, 'aria-disabled', isInitiallyDisabled ? 'true' : 'false');
        toggleClass(btn, 'is-disabled', isInitiallyDisabled);
        toggleClass(btn, 'ravenvault-btn-disabled', isInitiallyDisabled);

        itemButtons.push(btn);
        if (entry.id) {
            itemMap[entry.id] = btn;
            itemMeta.set(entry.id, { btn, baseTitle });
        }
        if (typeof entry.onSelect === 'function') {
            btn.addEventListener?.('click', (ev) => {
                if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') {
                    ev?.preventDefault?.();
                    ev?.stopPropagation?.();
                    return;
                }
                entry.onSelect(ev, btn);
            });
        }
        append(root, btn);
    }

    let openState = false;
    let activeTriggerEl = null;
    let menuSessionSeq = 0;

    function isOpen() {
        return openState && !root.hidden;
    }

    function getEnabledItems() {
        return itemButtons.filter(
            btn => btn && !btn.hidden && !btn.disabled && btn.getAttribute?.('aria-disabled') !== 'true',
        );
    }

    function focusItem(target = 'first') {
        const enabled = getEnabledItems();
        if (enabled.length === 0) {
            root.focus?.();
            return;
        }
        if (target === 'last') {
            enabled[enabled.length - 1]?.focus?.();
            return;
        }
        if (typeof target === 'number' && Number.isInteger(target)) {
            const idx = ((target % enabled.length) + enabled.length) % enabled.length;
            enabled[idx]?.focus?.();
            return;
        }
        enabled[0]?.focus?.();
    }

    function position(triggerEl = activeTriggerEl) {
        if (!triggerEl || typeof triggerEl.getBoundingClientRect !== 'function' || typeof root.getBoundingClientRect !== 'function') {
            return;
        }
        const tRect = triggerEl.getBoundingClientRect();
        if (!tRect || (tRect.width === 0 && tRect.height === 0)) return;
        const mRect = root.getBoundingClientRect();
        const win = typeof window !== 'undefined' ? window : null;
        const vw = win?.innerWidth || 1024;
        const vh = win?.innerHeight || 768;
        const pad = 8;
        const gap = 4;
        const menuW = mRect.width || 248;
        const menuH = mRect.height || 220;

        let left = tRect.right - menuW;
        if (left + menuW > vw - pad) left = vw - menuW - pad;
        if (left < pad) left = pad;

        let top = tRect.bottom + gap;
        if (top + menuH > vh - pad) {
            const above = tRect.top - menuH - gap;
            top = above >= pad ? above : Math.max(pad, vh - menuH - pad);
        }

        if (root.style) {
            root.style.left = `${Math.round(left)}px`;
            root.style.top = `${Math.round(top)}px`;
        }
    }

    function open({ triggerEl = activeTriggerEl, focus = 'first' } = {}) {
        menuSessionSeq += 1;
        openState = true;
        if (triggerEl) {
            activeTriggerEl = triggerEl;
        }
        setHiddenFlag(root, false);
        try {
            if (typeof root.showPopover === 'function' && !root.matches?.(':popover-open')) {
                root.showPopover();
            }
        } catch {
            // Fallback uses fixed positioning + [hidden]=false.
        }
        if (activeTriggerEl) {
            setAttr(activeTriggerEl, 'aria-expanded', 'true');
        }
        position(activeTriggerEl);
        if (focus !== false && focus !== null) {
            focusItem(focus);
        }
    }

    function close({ restoreFocus = false, triggerEl = activeTriggerEl } = {}) {
        const closeSeq = ++menuSessionSeq;
        const targetTrigger = triggerEl || activeTriggerEl;
        openState = false;
        try {
            if (typeof root.hidePopover === 'function' && root.matches?.(':popover-open')) {
                root.hidePopover();
            }
        } catch {
            // Ignore popover errors in older browsers or mocks.
        }
        setHiddenFlag(root, true);
        if (targetTrigger) {
            setAttr(targetTrigger, 'aria-expanded', 'false');
        }
        if (restoreFocus && typeof targetTrigger?.focus === 'function' && menuSessionSeq === closeSeq) {
            targetTrigger.focus();
        }
    }

    function toggle({ triggerEl = activeTriggerEl, focus = 'first' } = {}) {
        if (isOpen()) {
            close({ restoreFocus: false, triggerEl });
        } else {
            open({ triggerEl, focus });
        }
    }

    function setItemDisabled(itemId, disabled, reason = '') {
        const meta = itemMeta.get(itemId);
        if (!meta?.btn) return;
        const btn = meta.btn;
        const isDisabled = Boolean(disabled);
        if ('disabled' in btn) btn.disabled = isDisabled;
        setAttr(btn, 'aria-disabled', isDisabled ? 'true' : 'false');
        toggleClass(btn, 'is-disabled', isDisabled);
        toggleClass(btn, 'ravenvault-btn-disabled', isDisabled);
        const nextTitle = isDisabled && reason ? String(reason) : meta.baseTitle;
        if (nextTitle) {
            btn.title = nextTitle;
            setAttr(btn, 'title', nextTitle);
        } else {
            btn.title = '';
            btn.removeAttribute?.('title');
        }
    }

    root.addEventListener?.('keydown', (ev) => {
        if (!isOpen()) return;
        const key = String(ev?.key ?? '');
        if (key === 'Escape') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            close({ restoreFocus: true });
            return;
        }
        if (key === 'Tab') {
            close({ restoreFocus: true });
            return;
        }
        const enabled = getEnabledItems();
        if (enabled.length === 0) return;
        const activeEl = doc?.activeElement ?? ev?.target ?? null;
        const curIdx = enabled.indexOf(activeEl);

        if (key === 'ArrowDown') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            focusItem(curIdx < 0 ? 0 : curIdx + 1);
            return;
        }
        if (key === 'ArrowUp') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            focusItem(curIdx < 0 ? enabled.length - 1 : curIdx - 1);
            return;
        }
        if (key === 'Home') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            focusItem('first');
            return;
        }
        if (key === 'End') {
            ev?.preventDefault?.();
            ev?.stopPropagation?.();
            focusItem('last');
        }
    });

    return {
        root,
        itemMap,
        isOpen,
        open,
        close,
        toggle,
        position,
        setItemDisabled,
        focusItem,
        getEnabledItems,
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
    addClasses(modalEl, 'ravenvault-modal');

    // 0. Dual-Workspace Shell Header (Active Toggle + WAI-ARIA Tabs: World Lore | Chat Memory)
    const shellHeader = createEl(doc, 'div');
    addClasses(shellHeader, 'ravenvault-modal-bar', 'ravenvault-shell-header');

    const enableLabel = createEl(doc, 'label');
    addClasses(enableLabel, 'checkbox_label', 'ravenvault-modal-enable');
    setAttr(enableLabel, 'for', 'ravenvault_modal_enabled');
    setAttr(enableLabel, 'title', 'Enable or disable passive RavenVault retrieval');
    if (enableLabel) enableLabel.title = 'Enable or disable passive RavenVault retrieval';

    const modalEnabledCheckbox = createEl(doc, 'input');
    if (modalEnabledCheckbox) {
        modalEnabledCheckbox.id = 'ravenvault_modal_enabled';
        setAttr(modalEnabledCheckbox, 'type', 'checkbox');
        if ('type' in modalEnabledCheckbox) modalEnabledCheckbox.type = 'checkbox';
        addClasses(modalEnabledCheckbox, 'rv-switch');
        setAttr(modalEnabledCheckbox, 'role', 'switch');
    }
    const enableSpan = createEl(doc, 'span');
    setText(enableSpan, 'Active');
    append(enableLabel, modalEnabledCheckbox);
    append(enableLabel, enableSpan);

    const workspaceTabsEl = createEl(doc, 'div');
    if (workspaceTabsEl) {
        workspaceTabsEl.id = 'ravenvault_workspace_tabs';
        addClasses(workspaceTabsEl, 'ravenvault-workspace-tabs');
        setAttr(workspaceTabsEl, 'role', 'tablist');
        setAttr(workspaceTabsEl, 'aria-label', 'RavenVault workspace');
        setHiddenFlag(workspaceTabsEl, true);
    }

    const loreTabBtn = createButton(doc, {
        id: 'ravenvault_workspace_tab_lore',
        label: 'World Lore',
        icon: 'fa-book',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-workspace-tab',
        title: 'Browse and edit static Markdown worldbuilding vaults',
        attrs: {
            role: 'tab',
            'aria-selected': 'true',
            'aria-controls': 'ravenvault_workspace_lore_panel',
            tabindex: '0',
        },
    });

    const memoryTabBtn = createButton(doc, {
        id: 'ravenvault_workspace_tab_memory',
        label: 'Chat Memory',
        icon: 'fa-clock-rotate-left',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-workspace-tab',
        title: "Inspect, add, and edit this chat's per-branch episodic memories",
        attrs: {
            role: 'tab',
            'aria-selected': 'false',
            'aria-controls': 'ravenvault_workspace_memory_panel',
            tabindex: '-1',
        },
    });
    const memoryTabCountEl = createBadge(doc, {
        id: 'ravenvault_workspace_memory_count',
        text: '0',
        tone: 'neutral',
        className: 'ravenvault-tab-count',
    });
    setHiddenFlag(memoryTabCountEl, true);
    append(memoryTabBtn, memoryTabCountEl);

    append(workspaceTabsEl, loreTabBtn);
    append(workspaceTabsEl, memoryTabBtn);
    append(shellHeader, enableLabel);
    append(shellHeader, workspaceTabsEl);

    // Contextual World Lore controls live directly inside the unified App-Shell Header
    // so passive-by-default mode keeps a single 44px header row (zero vertical height loss)
    // and hides cleanly when the user switches to Chat Memory.
    const topBar = createEl(doc, 'div');
    addClasses(topBar, 'ravenvault-modal-bar', 'ravenvault-modal-topbar');

    const primaryCluster = createEl(doc, 'div');
    addClasses(primaryCluster, 'ravenvault-modal-topbar-primary');

    const vaultLabel = createEl(doc, 'label');
    setAttr(vaultLabel, 'for', 'ravenvault_modal_vault');
    setText(vaultLabel, 'Vault:');

    const vaultSelect = createEl(doc, 'select');
    if (vaultSelect) {
        vaultSelect.id = 'ravenvault_modal_vault';
        addClasses(vaultSelect, 'text_pole', 'flex1');
        setAttr(vaultSelect, 'aria-label', 'Select vault to view or edit');
    }

    append(primaryCluster, vaultLabel);
    append(primaryCluster, wrapSelectWithCaret(doc, vaultSelect, 'flex1 ravenvault-vault-select-wrap'));

    const manageCluster = createEl(doc, 'div');
    addClasses(manageCluster, 'ravenvault-modal-topbar-manage');

    const newVaultBtn = createButton(doc, {
        id: 'ravenvault_modal_new_vault_btn',
        label: 'New Vault',
        icon: 'fa-plus',
        variant: 'secondary',
        size: 'xs',
        title: 'Create a new managed Markdown vault',
    });

    const vaultActionsBtn = createButton(doc, {
        id: 'ravenvault_modal_vault_actions_btn',
        label: 'Vault Actions',
        variant: 'secondary',
        size: 'xs',
        className: 'ravenvault-vault-actions-btn',
        title: 'Rename, duplicate, export, or delete the selected vault',
        attrs: {
            'aria-haspopup': 'menu',
            'aria-expanded': 'false',
            'aria-controls': 'ravenvault_modal_vault_actions_menu',
        },
    });
    if (vaultActionsBtn && canAppend(vaultActionsBtn)) {
        const labelText = vaultActionsBtn.textContent;
        if (typeof vaultActionsBtn.replaceChildren === 'function') {
            vaultActionsBtn.replaceChildren();
        } else if (Array.isArray(vaultActionsBtn.children)) {
            vaultActionsBtn.children.length = 0;
        }
        const actionsSpan = createEl(doc, 'span');
        setText(actionsSpan, labelText || 'Vault Actions');
        append(vaultActionsBtn, actionsSpan);
        append(vaultActionsBtn, createIcon(doc, 'fa-chevron-down', 'ravenvault-menu-caret'));
    }

    append(manageCluster, newVaultBtn);
    append(manageCluster, vaultActionsBtn);
    append(topBar, primaryCluster);
    append(topBar, manageCluster);
    append(shellHeader, topBar);
    append(modalEl, shellHeader);

    // 1. Vault Actions Popover Menu (mounted directly inside .ravenvault-modal for Two-Box safety)
    const vaultActionsMenu = createVaultActionsMenu(doc, {
        id: 'ravenvault_modal_vault_actions_menu',
        triggerId: 'ravenvault_modal_vault_actions_btn',
        items: [
            {
                id: 'ravenvault_modal_rename_vault_btn',
                label: 'Rename Vault\u2026',
                icon: 'fa-pen-to-square',
                title: 'Rename this managed vault and update all character and chat bindings',
            },
            {
                id: 'ravenvault_modal_duplicate_vault_btn',
                label: 'Duplicate Vault\u2026',
                icon: 'fa-copy',
                title: 'Clone this managed vault and its notes into a new vault',
            },
            { separator: true },
            {
                id: 'ravenvault_modal_export_zip_btn',
                label: 'Export Markdown Vault (.zip)',
                description: 'Lossless backup \u2014 unzip to open in Obsidian or re-import',
                icon: 'fa-file-zipper',
                title: 'Lossless Markdown archive \u2014 unzip to open directly in Obsidian or re-import',
            },
            {
                id: 'ravenvault_modal_export_lorebook_btn',
                label: 'Export SillyTavern Lorebook (.json)',
                description: 'Standard World Info JSON (excludes secret notes by default)',
                icon: 'fa-book-open',
                title: 'Export notes as a SillyTavern Lorebook (.json); secret notes excluded by default',
            },
            {
                id: 'ravenvault_modal_export_markdown_btn',
                label: 'Export Single Markdown (.md)',
                description: 'Combined handbook with table of contents',
                icon: 'fa-file-lines',
                title: 'Export active notes as a combined single Markdown handbook (.md)',
            },
            { separator: true },
            {
                id: 'ravenvault_modal_delete_vault_btn',
                label: 'Delete Vault\u2026',
                icon: 'fa-trash',
                danger: true,
                title: 'Delete selected vault and all its notes',
            },
        ],
    });
    const deleteVaultBtn = vaultActionsMenu.itemMap.get('ravenvault_modal_delete_vault_btn') || null;
    append(modalEl, vaultActionsMenu.root);

    // 2. Shared Inline Confirmation, Vault Form, Export Privacy, Transfer & Unsaved Guard Strip
    //    (mounted directly inside .ravenvault-modal outside both tabpanels!)
    const confirmBarRes = createConfirmBar(doc, {
        id: 'ravenvault_modal_confirm_bar',
        messageId: 'ravenvault_modal_confirm_message',
        actions: [
            {
                id: 'ravenvault_modal_create_btn',
                label: 'Create Vault',
                icon: 'fa-plus',
                variant: 'primary',
                size: 'sm',
                className: 'ravenvault-primary-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_submit_btn',
                label: 'Confirm',
                variant: 'primary',
                size: 'sm',
                className: 'ravenvault-primary-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_copy_btn',
                label: 'Copy',
                icon: 'fa-copy',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_move_btn',
                label: 'Move',
                icon: 'fa-right-left',
                variant: 'primary',
                size: 'sm',
                className: 'ravenvault-primary-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_keep_both_btn',
                label: 'Keep Both',
                icon: 'fa-clone',
                variant: 'primary',
                size: 'sm',
                className: 'ravenvault-primary-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_overwrite_btn',
                label: 'Overwrite',
                icon: 'fa-triangle-exclamation',
                variant: 'destructive',
                size: 'sm',
                className: 'ravenvault-danger-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_yes_btn',
                label: 'Confirm Delete',
                variant: 'destructive',
                size: 'sm',
                className: 'ravenvault-danger-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_confirm_no_btn',
                label: 'Cancel',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_guard_save_btn',
                label: 'Save & Continue',
                variant: 'primary',
                size: 'sm',
                className: 'ravenvault-primary-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_guard_discard_btn',
                label: 'Discard Changes',
                variant: 'destructive',
                size: 'sm',
                className: 'ravenvault-danger-btn',
                hidden: true,
            },
            {
                id: 'ravenvault_modal_guard_cancel_btn',
                label: 'Keep Editing',
                variant: 'secondary',
                size: 'sm',
                hidden: true,
            },
        ],
    });
    const createBtn = confirmBarRes.actionMap.get('ravenvault_modal_create_btn') || null;

    const confirmControlsEl = createEl(doc, 'div');
    if (confirmControlsEl) {
        confirmControlsEl.id = 'ravenvault_modal_confirm_controls';
        addClasses(confirmControlsEl, 'ravenvault-confirm-controls');
        setHiddenFlag(confirmControlsEl, true);
    }

    const createNameInput = createEl(doc, 'input');
    if (createNameInput) {
        createNameInput.id = 'ravenvault_modal_create_name';
        addClasses(createNameInput, 'text_pole', 'ravenvault-confirm-input');
        setAttr(createNameInput, 'type', 'text');
        if ('type' in createNameInput) createNameInput.type = 'text';
        setAttr(createNameInput, 'placeholder', 'new-vault-id');
        if ('placeholder' in createNameInput) createNameInput.placeholder = 'new-vault-id';
        setAttr(createNameInput, 'aria-label', 'New vault ID');
        setHiddenFlag(createNameInput, true);
    }

    const vaultNameInput = createEl(doc, 'input');
    if (vaultNameInput) {
        vaultNameInput.id = 'ravenvault_modal_vault_name_input';
        addClasses(vaultNameInput, 'text_pole', 'ravenvault-confirm-input');
        setAttr(vaultNameInput, 'type', 'text');
        if ('type' in vaultNameInput) vaultNameInput.type = 'text';
        setAttr(vaultNameInput, 'placeholder', 'vault-id');
        if ('placeholder' in vaultNameInput) vaultNameInput.placeholder = 'vault-id';
        setAttr(vaultNameInput, 'aria-label', 'Target vault ID');
        setHiddenFlag(vaultNameInput, true);
    }

    const confirmVaultSelect = createEl(doc, 'select');
    if (confirmVaultSelect) {
        confirmVaultSelect.id = 'ravenvault_modal_confirm_vault_select';
        addClasses(confirmVaultSelect, 'text_pole');
        setAttr(confirmVaultSelect, 'aria-label', 'Destination vault');
    }
    const confirmVaultSelectWrap = wrapSelectWithCaret(doc, confirmVaultSelect, 'ravenvault-confirm-select-wrap');
    if (confirmVaultSelectWrap) {
        confirmVaultSelectWrap.id = 'ravenvault_modal_confirm_vault_select_wrap';
        setHiddenFlag(confirmVaultSelectWrap, true);
    }

    const confirmCheckboxLabel = createEl(doc, 'label');
    const confirmCheckbox = createEl(doc, 'input');
    const confirmCheckboxText = createEl(doc, 'span');
    if (confirmCheckbox) {
        confirmCheckbox.id = 'ravenvault_modal_confirm_checkbox';
        setAttr(confirmCheckbox, 'type', 'checkbox');
        if ('type' in confirmCheckbox) confirmCheckbox.type = 'checkbox';
    }
    if (confirmCheckboxText) {
        confirmCheckboxText.id = 'ravenvault_modal_confirm_checkbox_text';
    }
    if (confirmCheckboxLabel) {
        confirmCheckboxLabel.id = 'ravenvault_modal_confirm_checkbox_label';
        addClasses(confirmCheckboxLabel, 'checkbox_label', 'ravenvault-confirm-checkbox-label');
        setAttr(confirmCheckboxLabel, 'for', 'ravenvault_modal_confirm_checkbox');
        append(confirmCheckboxLabel, confirmCheckbox);
        append(confirmCheckboxLabel, confirmCheckboxText);
        setHiddenFlag(confirmCheckboxLabel, true);
    }

    const confirmHintEl = createEl(doc, 'small');
    if (confirmHintEl) {
        confirmHintEl.id = 'ravenvault_modal_confirm_hint';
        addClasses(confirmHintEl, 'ravenvault-confirm-hint');
        setAttr(confirmHintEl, 'role', 'status');
        setAttr(confirmHintEl, 'aria-live', 'polite');
        setHiddenFlag(confirmHintEl, true);
    }

    append(confirmControlsEl, createNameInput);
    append(confirmControlsEl, vaultNameInput);
    append(confirmControlsEl, confirmVaultSelectWrap);
    append(confirmControlsEl, confirmCheckboxLabel);
    append(confirmControlsEl, confirmHintEl);

    if (confirmBarRes.root && canAppend(confirmBarRes.root)) {
        const confirmBodyEl = createEl(doc, 'div');
        if (confirmBodyEl && canAppend(confirmBodyEl)) {
            addClasses(confirmBodyEl, 'ravenvault-confirm-body');
            if (typeof confirmBarRes.root.replaceChildren === 'function') {
                confirmBarRes.root.replaceChildren();
            } else if (Array.isArray(confirmBarRes.root.children)) {
                confirmBarRes.root.children.length = 0;
            }
            append(confirmBodyEl, confirmBarRes.messageEl);
            append(confirmBodyEl, confirmControlsEl);
            append(confirmBarRes.root, confirmBodyEl);
            append(confirmBarRes.root, confirmBarRes.actionsEl);
        } else {
            append(confirmBarRes.root, confirmControlsEl);
        }
    }
    append(modalEl, confirmBarRes.root);

    // 3b. Unified Live Activity / Upload Progress Strip (hidden when idle; instant <400ms feedback during imports/sync)
    const modalActivityEl = createStatusLine(doc, {
        id: 'ravenvault_modal_activity_bar',
        strip: true,
        busy: true,
        hidden: true,
        className: 'ravenvault-modal-activity-bar',
    });
    append(modalEl, modalActivityEl);
    function setModalActivity(message = '') {
        const msg = String(message ?? '').trim();
        setStatusLineState(modalActivityEl, msg, {
            busy: Boolean(msg),
            tone: 'accent',
            hideWhenEmpty: true,
        });
    }

    // 4. Workspace Panel 1: World Lore (borderless tabpanel housing utility strips & Note Workbench)
    const lorePanelEl = createEl(doc, 'section');
    if (lorePanelEl) {
        lorePanelEl.id = 'ravenvault_workspace_lore_panel';
        addClasses(lorePanelEl, 'ravenvault-workspace-panel', 'ravenvault-lore-workspace');
        setAttr(lorePanelEl, 'role', 'tabpanel');
        setAttr(lorePanelEl, 'aria-labelledby', 'ravenvault_workspace_tab_lore');
    }

    const modalToolsRow = createEl(doc, 'div');
    if (modalToolsRow) {
        addClasses(modalToolsRow, 'ravenvault-modal-tools-row');
    }

    const modalIngest = createDisclosure(doc, {
        id: 'ravenvault_modal_ingest_details',
        summaryId: 'ravenvault_modal_ingest_summary',
        summary: 'Direct Import',
        tag: 'No AI calls',
        open: false,
        className: 'ravenvault-modal-ingest',
        bodyClassName: 'ravenvault-modal-ingest-body',
    });
    const modalImport = createImportToolbar(doc, { layout: 'bar' });
    const ingestBody = modalIngest.bodyEl || modalIngest.root;
    append(ingestBody, modalImport.root);

    const modalCompiler = createCompilerSection(doc, {
        layout: 'disclosure',
        inline: false,
        defaultApiUrl: defaultCompilerApiUrl,
    });

    if (modalToolsRow && canAppend(modalToolsRow)) {
        append(modalToolsRow, modalIngest.root);
        append(modalToolsRow, modalCompiler.root);
        append(lorePanelEl, modalToolsRow);
    } else {
        append(lorePanelEl, modalIngest.root);
        append(lorePanelEl, modalCompiler.root);
    }

    // Master-Detail Lore Workspace
    const modalGrid = createEl(doc, 'div');
    addClasses(modalGrid, 'ravenvault-modal-grid');

    const leftPane = createEl(doc, 'div');
    addClasses(leftPane, 'ravenvault-modal-pane', 'ravenvault-browser-pane');

    const searchRow = createEl(doc, 'div');
    addClasses(searchRow, 'ravenvault-browser-search-row');

    const searchIconEl = createIcon(doc, 'fa-magnifying-glass', 'ravenvault-search-icon');

    const filterInput = createEl(doc, 'input');
    if (filterInput) {
        filterInput.id = 'ravenvault_modal_filter';
        addClasses(filterInput, 'text_pole', 'flex1', 'ravenvault-search-input');
        setAttr(filterInput, 'type', 'text');
        if ('type' in filterInput) filterInput.type = 'text';
        const searchPlaceholder = 'Search title, tags, aliases, or note text...';
        setAttr(filterInput, 'placeholder', searchPlaceholder);
        if ('placeholder' in filterInput) filterInput.placeholder = searchPlaceholder;
        setAttr(filterInput, 'aria-label', 'Search notes by title, path, tags, aliases, or contents');
    }

    const filterClearBtn = createButton(doc, {
        id: 'ravenvault_modal_filter_clear_btn',
        icon: 'fa-xmark',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-mini-btn ravenvault-search-clear-btn',
        title: 'Clear search query',
        attrs: { 'aria-label': 'Clear search query' },
    });
    setHiddenFlag(filterClearBtn, true);

    append(searchRow, searchIconEl);
    append(searchRow, filterInput);
    append(searchRow, filterClearBtn);

    const browserControls = createEl(doc, 'div');
    addClasses(browserControls, 'ravenvault-browser-controls');

    const makeCompactSelect = (id, ariaLabel, options) => {
        const sel = createEl(doc, 'select');
        if (!sel) return null;
        sel.id = id;
        addClasses(sel, 'text_pole', 'ravenvault-browser-select');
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
        'ravenvault_modal_type_filter',
        'Filter notes by category',
        [['all', 'All Types']],
    );

    const stateFilterSelect = makeCompactSelect(
        'ravenvault_modal_state_filter',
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
        'ravenvault_modal_sort',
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

    append(browserControls, wrapSelectWithCaret(doc, typeFilterSelect, 'ravenvault-browser-select-wrap'));
    append(browserControls, wrapSelectWithCaret(doc, stateFilterSelect, 'ravenvault-browser-select-wrap'));
    append(browserControls, wrapSelectWithCaret(doc, sortSelect, 'ravenvault-browser-select-wrap'));

    const browserMetaRow = createEl(doc, 'div');
    addClasses(browserMetaRow, 'ravenvault-browser-meta');

    const notesCountEl = createStatusLine(doc, {
        id: 'ravenvault_modal_notes_count',
        text: '0 notes',
        className: 'ravenvault-browser-count',
    });

    const resetFiltersBtn = createButton(doc, {
        id: 'ravenvault_modal_reset_filters_btn',
        label: 'Reset filters',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-mini-btn',
        title: 'Reset search, category, and status filters',
    });
    setHiddenFlag(resetFiltersBtn, true);

    append(browserMetaRow, notesCountEl);
    append(browserMetaRow, resetFiltersBtn);

    const notesListEl = createEl(doc, 'div');
    if (notesListEl) {
        notesListEl.id = 'ravenvault_modal_notes_list';
        addClasses(notesListEl, 'ravenvault-modal-notes-list');
        setAttr(notesListEl, 'role', 'list');
    }
    append(leftPane, searchRow);
    append(leftPane, browserControls);
    append(leftPane, browserMetaRow);
    append(leftPane, notesListEl);

    const rightPane = createEl(doc, 'div');
    addClasses(rightPane, 'ravenvault-modal-pane', 'ravenvault-workbench-pane');

    // Unified Workbench Toolbar (Mode Segmented Control + Status & Primary/Secondary Note Actions)
    const workbenchToolbar = createEl(doc, 'div');
    addClasses(workbenchToolbar, 'ravenvault-modal-bar', 'ravenvault-workbench-toolbar');

    const modeBarRes = createSegmentedModeBar(doc, {
        id: 'ravenvault_editor_mode_bar',
        mode: 'read',
    });

    const editorActionsBar = createEl(doc, 'div');
    addClasses(editorActionsBar, 'ravenvault-editor-actions');

    const dirtyBadgeEl = createBadge(doc, {
        id: 'ravenvault_modal_dirty_badge',
        text: 'New draft',
        tone: 'neutral',
        state: 'draft',
        live: 'polite',
        className: 'ravenvault-dirty-badge',
    });
    const newNoteBtn = createButton(doc, {
        id: 'ravenvault_modal_new_note_btn',
        label: 'New Note',
        icon: 'fa-file-circle-plus',
        variant: 'ghost',
        size: 'sm',
    });
    const saveNoteBtn = createButton(doc, {
        id: 'ravenvault_modal_save_note_btn',
        label: 'Save Note',
        icon: 'fa-floppy-disk',
        variant: 'primary',
        size: 'sm',
        className: 'ravenvault-primary-btn',
        title: 'Save note (Ctrl+S / Cmd+S)',
    });
    if (saveNoteBtn && canAppend(saveNoteBtn)) {
        const isApplePlatform = typeof navigator !== 'undefined'
            && /Mac|iPhone|iPad|iPod/i.test(String(navigator.platform || navigator.userAgent || ''));
        const kbdEl = createEl(doc, 'kbd');
        if (kbdEl) {
            addClasses(kbdEl, 'rv-kbd');
            setAttr(kbdEl, 'aria-hidden', 'true');
            setText(kbdEl, isApplePlatform ? '\u2318S' : 'Ctrl+S');
            append(saveNoteBtn, kbdEl);
        }
    }
    const deleteNoteBtn = createButton(doc, {
        id: 'ravenvault_modal_delete_note_btn',
        label: 'Delete Note',
        icon: 'fa-trash',
        variant: 'ghost',
        tone: 'danger',
        size: 'sm',
        className: 'ravenvault-danger-ghost',
        title: 'Delete active note',
    });
    append(editorActionsBar, dirtyBadgeEl);
    append(editorActionsBar, newNoteBtn);
    append(editorActionsBar, saveNoteBtn);
    append(editorActionsBar, deleteNoteBtn);

    append(workbenchToolbar, modeBarRes.root);
    append(workbenchToolbar, editorActionsBar);

    // Quiet Document Path Breadcrumb Bar + Compact Note Lifecycle Actions
    const editorPathBar = createEl(doc, 'div');
    addClasses(editorPathBar, 'ravenvault-modal-bar', 'ravenvault-editor-path-bar');

    const editorPathMain = createEl(doc, 'div');
    addClasses(editorPathMain, 'ravenvault-editor-path-main');

    const pathIconEl = createIcon(doc, 'fa-file-lines', 'ravenvault-path-icon');

    const notePathInput = createEl(doc, 'input');
    if (notePathInput) {
        notePathInput.id = 'ravenvault_modal_note_path';
        addClasses(notePathInput, 'text_pole', 'flex1', 'ravenvault-path-input');
        setAttr(notePathInput, 'type', 'text');
        if ('type' in notePathInput) notePathInput.type = 'text';
        setAttr(notePathInput, 'placeholder', 'folder/note-name.md');
        if ('placeholder' in notePathInput) notePathInput.placeholder = 'folder/note-name.md';
        setAttr(notePathInput, 'aria-label', 'Note relative path');
    }
    append(editorPathMain, pathIconEl);
    append(editorPathMain, notePathInput);

    const noteFileActions = createEl(doc, 'div');
    addClasses(noteFileActions, 'ravenvault-note-file-actions');

    const duplicateNoteBtn = createButton(doc, {
        id: 'ravenvault_modal_duplicate_note_btn',
        label: 'Duplicate',
        icon: 'fa-clone',
        variant: 'ghost',
        size: 'xs',
        disabled: true,
        title: 'Select a saved note to duplicate',
    });

    const transferNoteBtn = createButton(doc, {
        id: 'ravenvault_modal_transfer_note_btn',
        label: 'Copy / Move\u2026',
        icon: 'fa-right-left',
        variant: 'ghost',
        size: 'xs',
        disabled: true,
        title: 'Create a second vault to copy or move notes between vaults',
    });

    append(noteFileActions, duplicateNoteBtn);
    append(noteFileActions, transferNoteBtn);

    append(editorPathBar, editorPathMain);
    append(editorPathBar, noteFileActions);

    const rawYamlWarningEl = createStatusLine(doc, {
        id: 'ravenvault_raw_yaml_warning',
        text: '',
        tone: 'warn',
        state: 'warning',
        className: 'ravenvault-kv-warning',
    });
    if (rawYamlWarningEl) {
        setAttr(rawYamlWarningEl, 'role', 'alert');
        setHiddenFlag(rawYamlWarningEl, true);
    }

    const readerView = createNoteReaderView(doc, {
        id: 'ravenvault_modal_reader_pane',
    });

    const editPaneEl = createEl(doc, 'div');
    if (editPaneEl) {
        editPaneEl.id = 'ravenvault_modal_edit_pane';
        addClasses(editPaneEl, 'ravenvault-edit-pane');
        setHiddenFlag(editPaneEl, true);
    }

    const propsPanel = createNotePropertiesPanel(doc);

    const ideToolbarEl = createEl(doc, 'div');
    if (ideToolbarEl) {
        ideToolbarEl.id = 'ravenvault_ide_toolbar';
        addClasses(ideToolbarEl, 'ravenvault-ide-toolbar');
    }
    const ideHeadingBtn = createButton(doc, {
        id: 'ravenvault_ide_btn_heading',
        label: '##',
        variant: 'ghost',
        size: 'xs',
        title: 'Insert ## Heading',
    });
    const ideBoldBtn = createButton(doc, {
        id: 'ravenvault_ide_btn_bold',
        icon: 'fa-bold',
        variant: 'ghost',
        size: 'xs',
        title: 'Bold selection (Ctrl+B / Cmd+B)',
        attrs: { 'aria-label': 'Bold selection' },
    });
    const ideWikilinkBtn = createButton(doc, {
        id: 'ravenvault_ide_btn_wikilink',
        label: '[[Link]]',
        variant: 'ghost',
        size: 'xs',
        title: 'Insert [[Wikilink]] (Ctrl+K / Cmd+K)',
    });
    const ideListBtn = createButton(doc, {
        id: 'ravenvault_ide_btn_list',
        icon: 'fa-list-ul',
        variant: 'ghost',
        size: 'xs',
        title: 'Insert bullet list item',
        attrs: { 'aria-label': 'Insert bullet list item' },
    });
    const ideSectionJumper = createEl(doc, 'select');
    if (ideSectionJumper) {
        ideSectionJumper.id = 'ravenvault_ide_section_jumper';
        addClasses(ideSectionJumper, 'text_pole', 'ravenvault-ide-jumper');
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
        id: 'ravenvault_ide_telemetry',
        text: '0 sections \u00B7 ~0 tok',
        tone: 'neutral',
        className: 'ravenvault-ide-telemetry',
    });

    append(ideToolbarEl, ideHeadingBtn);
    append(ideToolbarEl, ideBoldBtn);
    append(ideToolbarEl, ideWikilinkBtn);
    append(ideToolbarEl, ideListBtn);
    append(ideToolbarEl, wrapSelectWithCaret(doc, ideSectionJumper, 'ravenvault-ide-jumper-wrap'));
    append(ideToolbarEl, ideTelemetryEl);

    const bodyEditorEl = createEl(doc, 'textarea');
    if (bodyEditorEl) {
        bodyEditorEl.id = 'ravenvault_modal_body_editor';
        addClasses(bodyEditorEl, 'text_pole', 'ravenvault-modal-editor');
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
        noteContentEl.id = 'ravenvault_modal_note_content';
        addClasses(noteContentEl, 'text_pole', 'ravenvault-modal-editor');
        setAttr(noteContentEl, 'aria-label', 'Raw Markdown and YAML frontmatter');
        const editorPlaceholder = 'Select a note on the left, or click New Note to write a Markdown page...';
        setAttr(noteContentEl, 'placeholder', editorPlaceholder);
        if ('placeholder' in noteContentEl) noteContentEl.placeholder = editorPlaceholder;
        setHiddenFlag(noteContentEl, true);
    }

    const autocomplete = createAutocompleteListbox(doc, {
        id: 'ravenvault_autocomplete_listbox',
    });

    const modalStatusEl = createStatusLine(doc, {
        id: 'ravenvault_modal_status',
        className: 'ravenvault-modal-status',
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
    append(lorePanelEl, modalGrid);
    append(modalEl, lorePanelEl);

    // 4b. Workspace Panel 2: Chat Memory (full-height sibling tabpanel, hidden by default)
    const modalEpisodic = createEpisodicInspectorSection(doc);
    append(modalEl, modalEpisodic.root);

    // Workspace Switcher helpers (strict WAI-ARIA Tabs pattern)
    let activeWorkspace = 'lore';
    function setWorkspaceTabsVisible(visible) {
        setHiddenFlag(workspaceTabsEl, !visible);
        if (!visible && activeWorkspace !== 'lore') {
            setActiveWorkspace('lore');
        }
    }
    function setActiveWorkspace(nextWorkspace = 'lore') {
        const target = nextWorkspace === 'memory' ? 'memory' : 'lore';
        activeWorkspace = target;
        const isMemory = target === 'memory';
        setAttr(loreTabBtn, 'aria-selected', isMemory ? 'false' : 'true');
        setAttr(loreTabBtn, 'tabindex', isMemory ? '-1' : '0');
        toggleClass(loreTabBtn, 'is-active', !isMemory);
        setAttr(memoryTabBtn, 'aria-selected', isMemory ? 'true' : 'false');
        setAttr(memoryTabBtn, 'tabindex', isMemory ? '0' : '-1');
        toggleClass(memoryTabBtn, 'is-active', isMemory);
        setHiddenFlag(topBar, isMemory);
        setHiddenFlag(lorePanelEl, isMemory);
        modalEpisodic.setHidden(!isMemory);
    }
    function setMemoryTabCount(count) {
        if (!memoryTabCountEl) return;
        const n = Number(count);
        if (!Number.isFinite(n) || n < 0) {
            setHiddenFlag(memoryTabCountEl, true);
            return;
        }
        const safe = Math.floor(n);
        setText(memoryTabCountEl, String(safe));
        const tone = safe > 0 ? 'accent' : 'neutral';
        setAttr(memoryTabCountEl, 'data-tone', tone);
        setDataset(memoryTabCountEl, 'tone', tone);
        setHiddenFlag(memoryTabCountEl, false);
    }

    // 5. Quiet Bottom Status Footer (Context, Pinned Gauge & Last Retrieval)
    const contextBanner = createEl(doc, 'div');
    if (contextBanner) contextBanner.id = 'ravenvault_modal_context_banner';
    addClasses(contextBanner, 'ravenvault-context-banner');

    const bannerRow = createEl(doc, 'div');
    addClasses(bannerRow, 'ravenvault-banner-row');

    const tiersSummaryEl = createEl(doc, 'span');
    if (tiersSummaryEl) tiersSummaryEl.id = 'ravenvault_modal_tiers_summary';
    addClasses(tiersSummaryEl, 'ravenvault-banner-item');

    const targetBannerEl = createBadge(doc, {
        id: 'ravenvault_modal_target_banner',
        tone: 'neutral',
        className: 'ravenvault-target-banner',
    });

    const modalPinnedNoticeEl = createStatusLine(doc, {
        id: 'ravenvault_modal_pinned_notice',
        className: 'ravenvault-pinned-notice ravenvault-modal-pinned-inline',
    });
    setHiddenFlag(modalPinnedNoticeEl, true);

    const indexingStatusEl = createStatusLine(doc, {
        id: 'ravenvault_modal_indexing_status',
        text: '',
        tone: 'accent',
        className: 'ravenvault-indexing-status',
    });
    setHiddenFlag(indexingStatusEl, true);

    const retrievalWrap = createEl(doc, 'span');
    addClasses(retrievalWrap, 'ravenvault-banner-retrieval');

    const retrievalSummaryEl = createEl(doc, 'span');
    if (retrievalSummaryEl) retrievalSummaryEl.id = 'ravenvault_modal_retrieval_summary';
    addClasses(retrievalSummaryEl, 'ravenvault-banner-item');

    const togglePreviewBtn = createButton(doc, {
        id: 'ravenvault_modal_toggle_preview_btn',
        label: 'Last Retrieval',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-mini-btn',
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
        id: 'ravenvault_modal_last_preview',
        boxId: 'ravenvault_modal_last_preview_box',
        hidden: true,
        rows: 4,
    });

    append(contextBanner, bannerRow);
    append(contextBanner, modalPreview.root);
    append(modalEl, contextBanner);

    return {
        modalEl,
        shellHeader,
        workspaceTabsEl,
        loreTabBtn,
        memoryTabBtn,
        memoryTabCountEl,
        lorePanelEl,
        memoryPanelEl: modalEpisodic.root,
        setWorkspaceTabsVisible,
        setActiveWorkspace,
        getActiveWorkspace: () => activeWorkspace,
        setMemoryTabCount,
        rightPane,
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
        lastPreviewBox: modalPreview.root,
        lastPreviewEl: modalPreview.textareaEl,
        indexingStatusEl,
        modalPinnedNoticeEl,
        modalIngest,
        modalImport,
        modalCompiler,
        modalEpisodic,
        confirmBarRes,
        modalActivityEl,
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

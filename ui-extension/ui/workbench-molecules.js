/**
 * RavenVault UI: World Lore Note Workbench & Vault Manager App-Shell molecules (note rows, properties, reader, vault actions menu, workspace).
 */
import {
    CLIENT_DECORATIVE_DIVIDER_RE,
    isFenceCloseClient,
    normalizeLookupKeyClient,
    parseBoldHeadingCandidateClient,
    parseFenceOpenClient,
    scanNonMarkdownSectionBlocksClient,
    splitYamlTrailingCommentClient,
} from './markdown-client.js';
import {
    addClasses,
    append,
    appendTextNode,
    canAppend,
    createActionMap,
    createAutocompleteListbox,
    createBadge,
    createButton,
    createChipEditor,
    createConfirmBar,
    createDisclosure,
    createEl,
    createFieldRow,
    createIcon,
    createInfoTipButton,
    createSegmentedModeBar,
    createStatusLine,
    hasDocument,
    renderHighlightedText,
    resolveEntityTypeIcon,
    setAttr,
    setDataset,
    setHiddenFlag,
    setStatusLineState,
    setText,
    toggleClass,
    wrapSelectWithCaret,
} from './atoms.js';
import { createCompilerSection, createImportToolbar, createRetrievalPreview } from './drawer-molecules.js';
import { createEpisodicInspectorSection } from './episodic-inspector.js';

export function renderSyntaxHighlightedCode(doc, codeEl, lines, fenceLang = '') {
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
        const nonMd = scanNonMarkdownSectionBlocksClient(lines);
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

            if (CLIENT_DECORATIVE_DIVIDER_RE.test(line)) {
                const hr = createEl(doc, 'hr');
                addClasses(hr, 'ravenvault-reader-hr');
                append(bodyWrap, hr);
                emittedBodyBlocks += 1;
                i += 1;
                continue;
            }

            if (nonMd.xmlCloseByLine.has(i)) {
                i += 1;
                continue;
            }

            const nonMdHeading = nonMd.xmlOpenByLine.get(i)?.headingText
                ?? nonMd.bracketHeadingByLine.get(i)
                ?? nonMd.plainHeadingByLine.get(i);
            if (nonMdHeading) {
                const sh = createEl(doc, 'h3');
                addClasses(sh, 'ravenvault-reader-heading', 'ravenvault-reader-bold-heading');
                appendInlineTokens(sh, nonMdHeading, targetMap);
                append(bodyWrap, sh);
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

            if (i === 0 || lines[i - 1].trim() === '' || CLIENT_DECORATIVE_DIVIDER_RE.test(lines[i - 1])) {
                const boldCand = parseBoldHeadingCandidateClient(line);
                if (boldCand !== null) {
                    let hasProse = false;
                    for (let j = i + 1; j < lines.length; j += 1) {
                        const nxt = lines[j];
                        if (!nxt.trim()) continue;
                        if (
                            /^(#{1,4})\s+/.test(nxt)
                            || CLIENT_DECORATIVE_DIVIDER_RE.test(nxt)
                            || parseBoldHeadingCandidateClient(nxt) !== null
                            || nonMd.bracketHeadingByLine.has(j)
                            || nonMd.plainHeadingByLine.has(j)
                            || nonMd.xmlOpenByLine.has(j)
                            || nonMd.xmlCloseByLine.has(j)
                        ) {
                            break;
                        }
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
                && !CLIENT_DECORATIVE_DIVIDER_RE.test(lines[i])
                && !/^\s*>\s?/.test(lines[i])
                && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])
                && !parseFenceOpenClient(lines[i])
                && !nonMd.xmlOpenByLine.has(i)
                && !nonMd.xmlCloseByLine.has(i)
                && !nonMd.bracketHeadingByLine.has(i)
                && !nonMd.plainHeadingByLine.has(i)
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
    const switchWrap = createEl(doc, 'span');
    if (switchWrap && canAppend(switchWrap) && modalEnabledCheckbox) {
        addClasses(switchWrap, 'rv-switch-wrap');
        append(switchWrap, modalEnabledCheckbox);
        const switchTrack = createEl(doc, 'span');
        if (switchTrack) {
            addClasses(switchTrack, 'rv-switch-track');
            setAttr(switchTrack, 'aria-hidden', 'true');
            const switchThumb = createEl(doc, 'span');
            if (switchThumb) {
                addClasses(switchThumb, 'rv-switch-thumb');
                append(switchTrack, switchThumb);
            }
            append(switchWrap, switchTrack);
        }
        append(enableLabel, switchWrap);
    } else {
        append(enableLabel, modalEnabledCheckbox);
    }
    const enableSpan = createEl(doc, 'span');
    setText(enableSpan, 'Active');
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
        label: '',
        icon: 'fa-plus',
        variant: 'secondary',
        size: 'xs',
        className: 'rv-icon-btn',
        title: 'Create a new managed Markdown vault',
        attrs: { 'aria-label': 'New vault' },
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

    const modalToolsBar = createEl(doc, 'div');
    if (modalToolsBar) {
        addClasses(modalToolsBar, 'ravenvault-modal-tools-bar');
    }

    const modalIngestSummaryEl = createButton(doc, {
        id: 'ravenvault_modal_ingest_summary',
        label: 'Direct Import',
        icon: 'fa-file-import',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-modal-tool-btn',
        title: 'Direct Import (No AI calls) — import Markdown notes, folders, or Lorebooks instantly',
        attrs: {
            'aria-expanded': 'false',
            'aria-controls': 'ravenvault_modal_ingest_details',
        },
    });
    const modalIngestRootEl = createEl(doc, 'div');
    const modalIngestBodyEl = createEl(doc, 'div');
    if (modalIngestRootEl) {
        modalIngestRootEl.id = 'ravenvault_modal_ingest_details';
        addClasses(modalIngestRootEl, 'ravenvault-modal-ingest', 'ravenvault-modal-tool-tray');
        setAttr(modalIngestRootEl, 'role', 'region');
        setAttr(modalIngestRootEl, 'aria-labelledby', 'ravenvault_modal_ingest_summary');
        setHiddenFlag(modalIngestRootEl, true);
    }
    if (modalIngestBodyEl) {
        addClasses(modalIngestBodyEl, 'ravenvault-modal-ingest-body');
        append(modalIngestRootEl, modalIngestBodyEl);
    }
    const modalIngest = {
        root: modalIngestRootEl,
        summaryEl: modalIngestSummaryEl,
        bodyEl: modalIngestBodyEl || modalIngestRootEl,
    };
    const modalImport = createImportToolbar(doc, { layout: 'bar' });
    append(modalIngest.bodyEl, modalImport.root);

    const modalCompiler = createCompilerSection(doc, {
        layout: 'tray',
        inline: false,
        defaultApiUrl: defaultCompilerApiUrl,
    });

    const modalCompactSummaryEl = createButton(doc, {
        id: 'ravenvault_modal_compact_summary',
        label: 'Compact Lore',
        icon: 'fa-compress',
        variant: 'ghost',
        size: 'xs',
        className: 'ravenvault-modal-tool-btn',
        title: 'Compact Lore (PList) — opt-in offline LLM shorthand for tighter budgets (original Markdown notes stay untouched)',
        attrs: {
            'aria-expanded': 'false',
            'aria-controls': 'ravenvault_modal_compact_details',
        },
    });
    const modalCompactRootEl = createEl(doc, 'div');
    const modalCompactBodyEl = createEl(doc, 'div');
    let compactToggleEl = null;
    let compactStatusEl = null;
    let compactBuildBtnEl = null;
    let compactCancelBtnEl = null;
    let compactClearBtnEl = null;
    if (modalCompactRootEl) {
        modalCompactRootEl.id = 'ravenvault_modal_compact_details';
        addClasses(modalCompactRootEl, 'ravenvault-modal-compact', 'ravenvault-modal-tool-tray');
        setAttr(modalCompactRootEl, 'role', 'region');
        setAttr(modalCompactRootEl, 'aria-labelledby', 'ravenvault_modal_compact_summary');
        setHiddenFlag(modalCompactRootEl, true);
    }
    if (modalCompactBodyEl) {
        addClasses(modalCompactBodyEl, 'ravenvault-modal-compact-body');
        const toggleRow = createEl(doc, 'div');
        addClasses(toggleRow, 'ravenvault-toggle-row');
        const toggleLabel = createEl(doc, 'label');
        addClasses(toggleLabel, 'checkbox_label');
        setAttr(toggleLabel, 'for', 'ravenvault_modal_compact_enabled');
        compactToggleEl = createEl(doc, 'input');
        if (compactToggleEl) {
            compactToggleEl.id = 'ravenvault_modal_compact_enabled';
            setAttr(compactToggleEl, 'type', 'checkbox');
            if ('type' in compactToggleEl) compactToggleEl.type = 'checkbox';
        }
        const toggleText = createEl(doc, 'span');
        setText(toggleText, 'Compact Lore (PList)');
        append(toggleLabel, compactToggleEl);
        append(toggleLabel, toggleText);
        const tipBtn = createInfoTipButton(doc, {
            tooltip: 'Opt-in: uses pre-built offline LLM shorthand during prompt packing when effective static lore budget is 1300 tokens or less. Original Markdown notes, FTS5 search, and embeddings stay untouched.',
            ariaLabel: 'Help: Compact Lore (PList)',
        });
        append(toggleRow, toggleLabel);
        append(toggleRow, tipBtn);
        append(modalCompactBodyEl, toggleRow);

        const helperEl = createEl(doc, 'small');
        addClasses(helperEl, 'ravenvault-hint');
        setText(helperEl, 'Opt-in offline LLM shorthand for tighter budgets (≤1300t effective static lore); original Markdown notes stay untouched.');
        append(modalCompactBodyEl, helperEl);

        compactStatusEl = createStatusLine(doc, {
            id: 'ravenvault_modal_compact_status',
            strip: true,
            text: 'Compact cache: open tray to inspect coverage.',
        });
        append(modalCompactBodyEl, compactStatusEl);

        const actionsRow = createEl(doc, 'div');
        addClasses(actionsRow, 'ravenvault-modal-compact-row');
        compactBuildBtnEl = createButton(doc, {
            id: 'ravenvault_modal_compact_build_btn',
            label: 'Build Compact Cache',
            icon: 'fa-layer-group',
            variant: 'secondary',
            size: 'xs',
            title: 'Compress eligible notes (>= 80 tokens, non-pinned) using the LLM configured in AI Wiki Builder',
        });
        compactCancelBtnEl = createButton(doc, {
            id: 'ravenvault_modal_compact_cancel_btn',
            label: 'Cancel',
            icon: 'fa-stop',
            variant: 'ghost',
            tone: 'danger',
            size: 'xs',
            hidden: true,
            title: 'Cancel the running compact cache build (already saved batches stay cached)',
        });
        compactClearBtnEl = createButton(doc, {
            id: 'ravenvault_modal_compact_clear_btn',
            label: 'Clear Cache',
            icon: 'fa-trash-can',
            variant: 'ghost',
            tone: 'danger',
            size: 'xs',
            title: 'Clear derived compact cache for this vault (Markdown notes stay untouched)',
        });
        append(actionsRow, compactBuildBtnEl);
        append(actionsRow, compactCancelBtnEl);
        append(actionsRow, compactClearBtnEl);
        append(modalCompactBodyEl, actionsRow);
        append(modalCompactRootEl, modalCompactBodyEl);
    }
    const modalCompact = {
        root: modalCompactRootEl,
        summaryEl: modalCompactSummaryEl,
        bodyEl: modalCompactBodyEl || modalCompactRootEl,
        toggleEl: compactToggleEl,
        statusEl: compactStatusEl,
        buildBtnEl: compactBuildBtnEl,
        cancelBtnEl: compactCancelBtnEl,
        clearBtnEl: compactClearBtnEl,
    };

    if (modalToolsRow && canAppend(modalToolsRow)) {
        if (modalToolsBar && canAppend(modalToolsBar)) {
            append(modalToolsBar, modalIngest.summaryEl);
            append(modalToolsBar, modalCompiler.summaryEl);
            append(modalToolsBar, modalCompact.summaryEl);
            append(modalToolsRow, modalToolsBar);
        } else {
            append(modalToolsRow, modalIngest.summaryEl);
            append(modalToolsRow, modalCompiler.summaryEl);
            append(modalToolsRow, modalCompact.summaryEl);
        }
        append(modalToolsRow, modalIngest.root);
        append(modalToolsRow, modalCompiler.root);
        append(modalToolsRow, modalCompact.root);
        append(lorePanelEl, modalToolsRow);
    } else {
        append(lorePanelEl, modalIngest.summaryEl);
        append(lorePanelEl, modalIngest.root);
        append(lorePanelEl, modalCompiler.summaryEl);
        append(lorePanelEl, modalCompiler.root);
        append(lorePanelEl, modalCompact.summaryEl);
        append(lorePanelEl, modalCompact.root);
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
        label: '',
        icon: 'fa-file-circle-plus',
        variant: 'ghost',
        size: 'sm',
        className: 'rv-icon-btn',
        title: 'New note',
        attrs: { 'aria-label': 'New note' },
    });
    const saveNoteBtn = createButton(doc, {
        id: 'ravenvault_modal_save_note_btn',
        label: '',
        icon: 'fa-floppy-disk',
        variant: 'primary',
        size: 'sm',
        className: 'ravenvault-primary-btn rv-compact-save-btn',
        title: 'Save note (Ctrl+S / Cmd+S)',
        attrs: { 'aria-label': 'Save note' },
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
        label: '',
        icon: 'fa-trash',
        variant: 'ghost',
        tone: 'danger',
        size: 'sm',
        className: 'ravenvault-danger-ghost rv-icon-btn',
        title: 'Delete active note',
        attrs: { 'aria-label': 'Delete note' },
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
        label: '',
        icon: 'fa-clone',
        variant: 'ghost',
        size: 'xs',
        className: 'rv-icon-btn',
        disabled: true,
        title: 'Select a saved note to duplicate',
        attrs: { 'aria-label': 'Duplicate note' },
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
        modalCompact,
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

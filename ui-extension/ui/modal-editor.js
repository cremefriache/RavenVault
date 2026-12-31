/**
 * RavenVault UI: Modal right-pane 3-mode Note Workbench (Read / Edit / Raw .md), 0ms canonical sync, and Lite Lore IDE (Layer 5a).
 */
import { composeMarkdownNoteClient, extractHeadingOutlineClient, inspectMarkdownNoteClient } from '../molecules.js';
import { setStatusElementState } from './drawer-sync.js';
import { getEmbedderPayload, getSettings, getTargetWriteVaultId } from './settings-tiers.js';
import { stBridge } from './st-bridge.js';
import { clearElementChildren, notifyToast, setElementHidden } from './state.js';
import {
    ALLOWED_MODAL_EDITOR_MODES,
    naturalCompare,
    NEW_NOTE_TEMPLATE,
    PLUGIN_BASE,
} from './text-utils.js';

export function createModalEditorController(session) {
    const ms = session.state;
    const {
        vaultSelect,
        indexingStatusEl,
        notePathInput,
        dirtyBadgeEl,
        newNoteBtn,
        saveNoteBtn,
        deleteNoteBtn,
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
    } = session.dom;

    const isEditorDirty = () => (
        String(notePathInput?.value ?? '') !== ms.baselinePath
        || String(noteContentEl?.value ?? '') !== ms.baselineContent
    );

    function clonePlainObject(obj) {
        if (!obj || typeof obj !== 'object') return {};
        try {
            return JSON.parse(JSON.stringify(obj));
        } catch {
            return { ...obj };
        }
    }

    function normalizeClientKey(raw) {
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

    function buildVaultTargetsFallback() {
        return (Array.isArray(ms.currentNotes) ? ms.currentNotes : [])
            .filter(n => n?.rel_path)
            .map(n => ({
                relPath: String(n.rel_path),
                title: String(n.title || n.rel_path),
                entityType: String(n.entity_type || 'note'),
                aliases: Array.isArray(n.aliases) ? [...n.aliases] : [],
                visibility: String(n.visibility || 'public'),
            }));
    }

    function getEffectiveVaultTargets() {
        return ms.vaultTargets.length > 0 ? ms.vaultTargets : buildVaultTargetsFallback();
    }

    function computeLiveOutgoingLinks(parsed) {
        const targets = getEffectiveVaultTargets();
        const byKey = new Map();
        for (const t of targets) {
            const keys = [
                normalizeClientKey(t.title),
                normalizeClientKey(t.relPath),
                ...(Array.isArray(t.aliases) ? t.aliases.map(normalizeClientKey) : []),
            ].filter(Boolean);
            for (const k of keys) {
                if (!byKey.has(k)) byKey.set(k, t);
            }
        }

        const out = [];
        const seen = new Set();
        const addLink = (rawTarget, relationType = 'mentions') => {
            const cleanTarget = String(rawTarget ?? '').split('|')[0].split('#')[0].trim();
            if (!cleanTarget) return;
            const key = normalizeClientKey(cleanTarget);
            if (!key) return;
            const rel = String(relationType || 'mentions').trim().toLowerCase() || 'mentions';
            const dedupe = `${key}::${rel}`;
            if (seen.has(dedupe)) return;
            seen.add(dedupe);
            const match = byKey.get(key) || null;
            out.push({
                targetRaw: cleanTarget,
                targetKey: key,
                relationType: rel,
                resolved: Boolean(match),
                targetRelPath: match?.relPath || null,
                targetTitle: match?.title || null,
                targetEntityType: match?.entityType || null,
            });
        };

        for (const r of (Array.isArray(parsed?.properties?.relations) ? parsed.properties.relations : [])) {
            addLink(r.target, r.predicate || 'related');
        }

        const body = String(parsed?.body ?? '');
        const lines = body.replace(/\r\n/g, '\n').split('\n');
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        for (const line of lines) {
            const openM = !inFence ? line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/) : null;
            if (!inFence && openM && !(openM[1][0] === '`' && openM[2].includes('`'))) {
                inFence = true;
                fenceChar = openM[1][0];
                fenceLen = openM[1].length;
                continue;
            }
            if (inFence) {
                const closeM = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
                if (closeM && closeM[1][0] === fenceChar && closeM[1].length >= fenceLen) {
                    inFence = false;
                }
                continue;
            }
            const noInlineCode = line.replace(/`[^`]*`/g, ' ');
            for (const m of noInlineCode.matchAll(/(?<!!)\[\[([^\]\n]+)\]\]/g)) {
                addLink(m[1], 'mentions');
            }
        }
        return out;
    }

    function refreshIdeTelemetryAndJumper(parsed) {
        const sections = Array.isArray(parsed?.sections) ? parsed.sections : [];
        const totalTokens = Math.max(0, Number(parsed?.totalTokens ?? 0) || 0);
        const hasOversized = sections.some(s => Boolean(s?.isOversizedSplit));

        if (ideTelemetryEl) {
            const secWord = sections.length === 1 ? 'section' : 'sections';
            const warnNote = hasOversized ? ' \u00B7 oversized split' : '';
            setStatusElementState(
                ideTelemetryEl,
                `${sections.length} ${secWord} \u00B7 ~${totalTokens} tok${warnNote}`,
                hasOversized ? 'warning' : 'neutral',
            );
        }

        if (ideSectionJumper && typeof document !== 'undefined' && typeof document.createElement === 'function') {
            const outline = extractHeadingOutlineClient(String(parsed?.body ?? ''));
            clearElementChildren(ideSectionJumper);
            const placeholderOpt = document.createElement('option');
            if (placeholderOpt) {
                placeholderOpt.value = '';
                placeholderOpt.textContent = outline.length > 0 ? `Sections (${outline.length})...` : 'No sections';
                ideSectionJumper.appendChild?.(placeholderOpt);
            }
            for (const h of outline) {
                const opt = document.createElement('option');
                if (!opt) continue;
                opt.value = String(h.lineIndex);
                const indent = h.level > 1 ? '\u00A0\u00A0'.repeat(Math.min(3, h.level - 1)) : '';
                opt.textContent = `${indent}${h.text}`;
                ideSectionJumper.appendChild?.(opt);
            }
            ideSectionJumper.value = '';
        }
    }

    function refreshReaderView() {
        if (!readerView?.render) return;
        const currentRel = String(notePathInput?.value ?? ms.loadedRelPath ?? '').trim();
        const isUnmodifiedLoaded = Boolean(ms.loadedRelPath && currentRel === ms.loadedRelPath && String(noteContentEl?.value ?? '') === ms.baselineContent);
        const outgoing = isUnmodifiedLoaded && ms.activeOutgoingLinks.length > 0
            ? ms.activeOutgoingLinks
            : computeLiveOutgoingLinks(ms.activeParsed);
        readerView.render({
            relPath: currentRel,
            parsed: ms.activeParsed,
            outgoingLinks: outgoing,
            backlinks: ms.activeBacklinks,
            vaultTargets: getEffectiveVaultTargets(),
        });
    }

    function syncRawYamlWarningUi() {
        if (ms.activeYamlValid) {
            setElementHidden(rawYamlWarningEl, true);
            modeBarRes?.setModeDisabled?.('read', false, 'Read rendered wiki view (Ctrl+E to toggle)');
            modeBarRes?.setModeDisabled?.('edit', false, 'Edit structured properties and Markdown body (Ctrl+E to toggle)');
            return;
        }
        const errDetail = ms.activeYamlError ? `: ${ms.activeYamlError}` : '';
        setStatusElementState(
            rawYamlWarningEl,
            `Malformed YAML frontmatter${errDetail}. Fix YAML syntax in Raw .md to unlock Read and Edit modes.`,
            'warning',
        );
        setElementHidden(rawYamlWarningEl, false);
        modeBarRes?.setModeDisabled?.('read', true, 'Fix malformed YAML frontmatter in Raw .md first');
        modeBarRes?.setModeDisabled?.('edit', true, 'Fix malformed YAML frontmatter in Raw .md first');
    }

    function setWorkbenchMode(nextMode, { persist = false } = {}) {
        let targetMode = ALLOWED_MODAL_EDITOR_MODES.has(nextMode) ? nextMode : 'read';
        let shouldPersist = Boolean(persist);
        if (!ms.activeYamlValid && targetMode !== 'raw') {
            targetMode = 'raw';
            shouldPersist = false;
        }
        ms.currentEditorMode = targetMode;
        modeBarRes?.setMode?.(targetMode);
        setElementHidden(readerPaneEl, targetMode !== 'read');
        setElementHidden(editPaneEl, targetMode !== 'edit');
        setElementHidden(noteContentEl, targetMode !== 'raw');
        if (targetMode === 'read') {
            autocomplete?.close?.();
            refreshReaderView();
        } else if (targetMode === 'raw') {
            autocomplete?.close?.();
        }
        if (shouldPersist && ms.activeYamlValid) {
            const liveSettings = getSettings();
            liveSettings.modalEditorMode = targetMode;
            stBridge.saveSettingsDebounced();
        }
    }

    function syncCanonicalFromEdit() {
        if (ms.isSyncingCanonical || !ms.activeYamlValid) return;
        ms.isSyncingCanonical = true;
        try {
            const props = propsPanel?.getProperties?.() || {};
            const body = String(bodyEditorEl?.value ?? '');
            const composed = composeMarkdownNoteClient({
                existingRawContent: ms.lastCanonicalRawContent,
                properties: {
                    ...props,
                    id: ms.seededId,
                    extraProperties: ms.seededExtraProperties,
                },
                body,
                seededExtraProperties: ms.seededExtraProperties,
                seededId: ms.seededId,
            });
            if (noteContentEl) {
                noteContentEl.value = composed.content;
            }
            ms.lastCanonicalRawContent = composed.content;
            ms.activeParsed = composed.parsed;
            refreshIdeTelemetryAndJumper(ms.activeParsed);
            if (ms.currentEditorMode === 'read') {
                refreshReaderView();
            }
            syncDirtyBadge();
            session.syncModalActionStates();
        } finally {
            ms.isSyncingCanonical = false;
        }
    }

    function syncFromCanonicalInput({ forceRawOnInvalid = true } = {}) {
        if (ms.isSyncingCanonical) return;
        ms.isSyncingCanonical = true;
        try {
            const raw = String(noteContentEl?.value ?? '');
            const rel = String(notePathInput?.value ?? ms.loadedRelPath ?? 'note.md').trim() || 'note.md';
            const inspected = inspectMarkdownNoteClient({
                relPath: rel,
                content: raw,
                maxSectionTokens: 320,
            });
            ms.activeParsed = inspected;
            ms.activeYamlValid = Boolean(inspected.yamlValid);
            ms.activeYamlError = String(inspected.yamlError || '');
            if (ms.activeYamlValid) {
                ms.lastCanonicalRawContent = raw;
                ms.seededExtraProperties = clonePlainObject(inspected.properties?.extraProperties);
                ms.seededId = String(inspected.properties?.id || '');
                propsPanel?.setProperties?.(inspected.properties);
                if (bodyEditorEl) {
                    bodyEditorEl.value = inspected.body;
                }
            }
            syncRawYamlWarningUi();
            if (!ms.activeYamlValid && forceRawOnInvalid && ms.currentEditorMode !== 'raw') {
                setWorkbenchMode('raw', { persist: false });
            }
            refreshIdeTelemetryAndJumper(ms.activeParsed);
            if (ms.currentEditorMode === 'read') {
                refreshReaderView();
            }
            syncDirtyBadge();
            session.syncModalActionStates();
        } finally {
            ms.isSyncingCanonical = false;
        }
    }

    function createMissingNoteStub(targetRaw) {
        ms.noteLoadSeq += 1;
        session.closeConfirmBar();
        autocomplete?.close?.();
        const rawLabel = String(targetRaw ?? '').split('|')[0].split('#')[0].trim() || 'Untitled Note';
        const slug = rawLabel
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'untitled-note';
        const stubPath = `${slug}.md`;

        ms.baselinePath = '';
        ms.baselineContent = '';
        ms.loadedRelPath = '';
        ms.lastCanonicalRawContent = '';
        ms.seededId = '';
        ms.seededExtraProperties = {};
        ms.activeYamlValid = true;
        ms.activeYamlError = '';
        ms.activeOutgoingLinks = [];
        ms.activeBacklinks = [];

        ms.isSyncingCanonical = true;
        try {
            if (notePathInput) notePathInput.value = stubPath;
            propsPanel?.setProperties?.({
                title: rawLabel,
                type: 'note',
                visibility: 'public',
                knownBy: [],
                aliases: [],
                tags: [],
                relations: [],
                summary: '',
                rag: true,
                constant: false,
                extraKeys: [],
            });
            if (bodyEditorEl) {
                bodyEditorEl.value = `# ${rawLabel}\n\n`;
            }
        } finally {
            ms.isSyncingCanonical = false;
        }

        syncRawYamlWarningUi();
        syncCanonicalFromEdit();
        setWorkbenchMode('edit', { persist: false });
        session.browser.syncActiveNoteRowHighlight();
        session.browser.renderMergeTargetOptions();
        bodyEditorEl?.focus?.();
        session.setModalStatus(`Drafting new note '${stubPath}'. Press Ctrl+S or click Save Note to save.`, 'neutral');
    }


    function syncDirtyBadge() {
        if (!dirtyBadgeEl) return;
        let state = 'draft';
        let label = 'New draft';
        let tone = 'neutral';
        if (ms.isSaving) {
            state = 'saving';
            label = 'Saving...';
            tone = 'accent';
        } else if (isEditorDirty()) {
            state = 'dirty';
            label = 'Unsaved changes';
            tone = 'warn';
        } else if (ms.loadedRelPath) {
            state = 'saved';
            label = 'Saved';
            tone = 'ready';
        }
        dirtyBadgeEl.setAttribute?.('data-state', state);
        dirtyBadgeEl.setAttribute?.('data-tone', tone);
        if (dirtyBadgeEl.dataset) {
            dirtyBadgeEl.dataset.state = state;
            dirtyBadgeEl.dataset.tone = tone;
        }
        dirtyBadgeEl.textContent = label;
    }


    function resetEditorToBlankState() {
        ms.noteLoadSeq += 1;
        session.browser.stopIndexingPoll();
        if (indexingStatusEl) {
            setStatusElementState(indexingStatusEl, '', 'accent');
            setElementHidden(indexingStatusEl, true);
        }
        ms.isSyncingCanonical = true;
        try {
            if (notePathInput) notePathInput.value = '';
            if (noteContentEl) noteContentEl.value = '';
            ms.baselinePath = '';
            ms.baselineContent = '';
            ms.loadedRelPath = '';
            ms.lastCanonicalRawContent = '';
            ms.seededExtraProperties = {};
            ms.seededId = '';
            ms.activeParsed = inspectMarkdownNoteClient({ content: '' });
            ms.activeYamlValid = true;
            ms.activeYamlError = '';
            ms.activeOutgoingLinks = [];
            ms.activeBacklinks = [];
            propsPanel?.setProperties?.(ms.activeParsed.properties);
            if (bodyEditorEl) bodyEditorEl.value = '';
        } finally {
            ms.isSyncingCanonical = false;
        }
        autocomplete?.close?.();
        syncRawYamlWarningUi();
        refreshIdeTelemetryAndJumper(ms.activeParsed);
        setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
        session.browser.syncActiveNoteRowHighlight();
        session.browser.renderMergeTargetOptions();
        syncDirtyBadge();
        session.syncModalActionStates();
    }


    async function loadNoteIntoEditor(relPath, { preferredModeOverride = '' } = {}) {
        const reqSeq = ++ms.noteLoadSeq;
        session.closeConfirmBar();
        autocomplete?.close?.();
        try {
            session.setModalStatus(`Loading ${relPath}...`, 'neutral');
            const payload = JSON.stringify({
                vaultId: ms.currentVaultId,
                relPath,
                ...getEmbedderPayload(getSettings()),
            });
            let data = null;
            let resp = await fetch(`${PLUGIN_BASE}/notes/inspect`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: payload,
            });
            if (reqSeq !== ms.noteLoadSeq) return false;
            if (resp.ok) {
                data = await resp.json();
                if (reqSeq !== ms.noteLoadSeq) return false;
            }
            if (!resp.ok || !data?.parsed) {
                resp = await fetch(`${PLUGIN_BASE}/notes/read`, {
                    method: 'POST',
                    headers: stBridge.getRequestHeaders(),
                    body: payload,
                });
                if (reqSeq !== ms.noteLoadSeq) return false;
                if (!resp.ok) {
                    throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                }
                data = await resp.json();
                if (reqSeq !== ms.noteLoadSeq) return false;
            }
            if (reqSeq !== ms.noteLoadSeq || ms.isModalClosed) return false;
            const savedPath = data.relPath || relPath;
            const savedContent = data.content ?? '';
            const serverParsed = data.parsed && typeof data.parsed === 'object' ? data.parsed : null;
            const parsed = serverParsed || inspectMarkdownNoteClient({
                relPath: savedPath,
                content: savedContent,
                maxSectionTokens: 320,
            });

            ms.isSyncingCanonical = true;
            try {
                if (notePathInput) notePathInput.value = savedPath;
                if (noteContentEl) noteContentEl.value = savedContent;
                ms.baselinePath = savedPath;
                ms.baselineContent = savedContent;
                ms.loadedRelPath = savedPath;
                ms.lastCanonicalRawContent = savedContent;
                ms.seededExtraProperties = clonePlainObject(parsed.properties?.extraProperties);
                ms.seededId = String(parsed.properties?.id || '');
                ms.activeParsed = parsed;
                // Server yamlValid === true takes precedence over stricter client checks.
                ms.activeYamlValid = serverParsed ? Boolean(serverParsed.yamlValid) : Boolean(parsed.yamlValid);
                ms.activeYamlError = String(parsed.yamlError || '');
                if (Array.isArray(data.vaultTargets)) {
                    ms.vaultTargets = data.vaultTargets;
                }
                ms.activeOutgoingLinks = Array.isArray(data.outgoingLinks) ? data.outgoingLinks : [];
                ms.activeBacklinks = Array.isArray(data.backlinks) ? data.backlinks : [];

                if (ms.activeYamlValid) {
                    propsPanel?.setProperties?.(parsed.properties);
                    if (bodyEditorEl) {
                        bodyEditorEl.value = parsed.body ?? '';
                    }
                }
            } finally {
                ms.isSyncingCanonical = false;
            }

            syncRawYamlWarningUi();
            refreshIdeTelemetryAndJumper(ms.activeParsed);
            const preferredMode = preferredModeOverride || getSettings().modalEditorMode || 'read';
            setWorkbenchMode(ms.activeYamlValid ? preferredMode : 'raw', { persist: false });
            session.browser.syncActiveNoteRowHighlight();
            session.browser.renderMergeTargetOptions();
            syncDirtyBadge();
            session.syncModalActionStates();
            session.setModalStatus(`Loaded ${savedPath}.`, ms.activeYamlValid ? 'neutral' : 'warning');
            return true;
        } catch (err) {
            if (reqSeq !== ms.noteLoadSeq) return false;
            session.setModalStatus(`Read failed: ${err.message}`, 'error');
            notifyToast('error', `Read failed: ${err.message}`);
            return false;
        }
    }

    async function refreshActiveNoteInspectMeta(relPath) {
        if (!relPath || !ms.currentVaultId || ms.currentVaultId === 'none') return;
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/inspect`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: ms.currentVaultId,
                    relPath,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (!resp.ok) return;
            const data = await resp.json();
            if (Array.isArray(data.vaultTargets)) {
                ms.vaultTargets = data.vaultTargets;
            }
            if (ms.loadedRelPath === (data.relPath || relPath) && !isEditorDirty()) {
                ms.activeOutgoingLinks = Array.isArray(data.outgoingLinks) ? data.outgoingLinks : [];
                ms.activeBacklinks = Array.isArray(data.backlinks) ? data.backlinks : [];
                if (data.parsed && typeof data.parsed === 'object') {
                    ms.activeParsed = data.parsed;
                    ms.seededExtraProperties = clonePlainObject(data.parsed.properties?.extraProperties);
                    ms.seededId = String(data.parsed.properties?.id || '');
                }
                if (ms.currentEditorMode === 'read') {
                    refreshReaderView();
                }
            }
        } catch {
            // Non-fatal background metadata refresh.
        }
    }

    function startNewNoteDraft() {
        ms.noteLoadSeq += 1;
        session.closeConfirmBar();
        autocomplete?.close?.();
        const templateParsed = inspectMarkdownNoteClient({ content: NEW_NOTE_TEMPLATE });
        ms.isSyncingCanonical = true;
        try {
            if (notePathInput) {
                notePathInput.value = '';
            }
            if (noteContentEl) {
                noteContentEl.value = NEW_NOTE_TEMPLATE;
            }
            ms.baselinePath = '';
            ms.baselineContent = NEW_NOTE_TEMPLATE;
            ms.loadedRelPath = '';
            ms.lastCanonicalRawContent = NEW_NOTE_TEMPLATE;
            ms.seededExtraProperties = {};
            ms.seededId = '';
            ms.activeParsed = templateParsed;
            ms.activeYamlValid = true;
            ms.activeYamlError = '';
            ms.activeOutgoingLinks = [];
            ms.activeBacklinks = [];
            propsPanel?.setProperties?.(templateParsed.properties);
            if (bodyEditorEl) {
                bodyEditorEl.value = templateParsed.body ?? '';
            }
        } finally {
            ms.isSyncingCanonical = false;
        }
        syncRawYamlWarningUi();
        refreshIdeTelemetryAndJumper(ms.activeParsed);
        setWorkbenchMode('edit', { persist: false });
        session.browser.syncActiveNoteRowHighlight();
        session.browser.renderMergeTargetOptions();
        syncDirtyBadge();
        session.syncModalActionStates();
        notePathInput?.focus?.();
        session.setModalStatus('Enter a .md path (e.g. lore/new-note.md) and press Ctrl+S or click Save Note.', 'neutral');
    }

    async function saveActiveModalNote() {
        const relPath = String(notePathInput?.value ?? '').trim();
        const content = String(noteContentEl?.value ?? '');
        if (!relPath) {
            session.setModalStatus('Enter a note path (e.g. lore/entry.md) before saving.', 'warning');
            notePathInput?.focus?.();
            return false;
        }
        const targetVaultId = ms.currentVaultId && ms.currentVaultId !== 'none'
            ? ms.currentVaultId
            : getTargetWriteVaultId();
        ms.isSaving = true;
        syncDirtyBadge();
        session.setModalBusy(true, `Saving & indexing '${relPath}'...`);
        try {
            const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
                method: 'POST',
                headers: stBridge.getRequestHeaders(),
                body: JSON.stringify({
                    vaultId: targetVaultId,
                    relPath,
                    content,
                    ...getEmbedderPayload(getSettings()),
                }),
            });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
            }
            const data = await resp.json();
            const savedRel = data.written?.[0] || relPath;
            if (notePathInput) notePathInput.value = savedRel;
            ms.baselinePath = savedRel;
            ms.baselineContent = content;
            ms.loadedRelPath = savedRel;
            ms.isSaving = false;
            syncDirtyBadge();
            if (ms.pendingConfirmAction?.mode === 'unsaved-guard') {
                session.closeConfirmBar();
            }
            notifyToast('success', `Saved '${savedRel}' in '${targetVaultId}'.`);
            await session.browser.reloadModalAll(targetVaultId);
            session.setModalStatus(`Saved '${savedRel}'.`, 'success');
            return true;
        } catch (err) {
            session.setModalStatus(`Save failed: ${err.message}`, 'error');
            notifyToast('error', `Save failed: ${err.message}`);
            return false;
        } finally {
            ms.isSaving = false;
            session.setModalBusy(false);
            syncDirtyBadge();
        }
    }


    const isTextareaInListOrMultiline = (ta) => {
        if (!ta || typeof ta.value !== 'string') return false;
        const start = Number(ta.selectionStart ?? 0) || 0;
        const end = Number(ta.selectionEnd ?? start) || 0;
        if (end > start && ta.value.slice(start, end).includes('\n')) {
            return true;
        }
        const lineStart = ta.value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const lineEndRaw = ta.value.indexOf('\n', start);
        const lineEnd = lineEndRaw === -1 ? ta.value.length : lineEndRaw;
        const currentLine = ta.value.slice(lineStart, lineEnd);
        return /^\s*(?:[-*+]|\d+\.)\s/.test(currentLine);
    };

    const indentTextareaLines = (ta, outdent = false) => {
        if (!ta || typeof ta.value !== 'string') return;
        const val = ta.value;
        const start = Number(ta.selectionStart ?? 0) || 0;
        const end = Number(ta.selectionEnd ?? start) || 0;
        const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const lineEndRaw = val.indexOf('\n', end);
        const lineEnd = lineEndRaw === -1 ? val.length : lineEndRaw;
        const block = val.slice(lineStart, lineEnd);
        const lines = block.split('\n');
        let firstLineDelta = 0;
        let totalDelta = 0;
        const updated = lines.map((line, idx) => {
            if (!outdent) {
                if (idx === 0) firstLineDelta = 2;
                totalDelta += 2;
                return `  ${line}`;
            }
            const m = line.match(/^( {1,2}|\t)/);
            if (!m) return line;
            const removed = m[1].length;
            if (idx === 0) firstLineDelta = -removed;
            totalDelta -= removed;
            return line.slice(removed);
        });
        ta.value = `${val.slice(0, lineStart)}${updated.join('\n')}${val.slice(lineEnd)}`;
        const nextStart = Math.max(lineStart, start + firstLineDelta);
        const nextEnd = Math.max(nextStart, end + totalDelta);
        ta.setSelectionRange?.(nextStart, nextEnd);
        if (ta === bodyEditorEl) {
            syncCanonicalFromEdit();
        } else if (ta === noteContentEl) {
            syncFromCanonicalInput({ forceRawOnInvalid: false });
        }
    };

    const wrapTextareaSelection = (ta, prefix, suffix, placeholder = '') => {
        if (!ta || typeof ta.value !== 'string') return;
        const val = ta.value;
        const start = Number(ta.selectionStart ?? 0) || 0;
        const end = Number(ta.selectionEnd ?? start) || 0;
        const selected = val.slice(start, end);
        const inner = selected || placeholder;
        const replacement = `${prefix}${inner}${suffix}`;
        ta.value = `${val.slice(0, start)}${replacement}${val.slice(end)}`;
        if (selected) {
            ta.setSelectionRange?.(start + prefix.length, start + prefix.length + selected.length);
        } else {
            ta.setSelectionRange?.(start + prefix.length, start + prefix.length + inner.length);
        }
        ta.focus?.();
        if (ta === bodyEditorEl) {
            syncCanonicalFromEdit();
        } else if (ta === noteContentEl) {
            syncFromCanonicalInput({ forceRawOnInvalid: false });
        }
    };

    const prependLinePrefixInBody = (prefix) => {
        if (!bodyEditorEl) return;
        const val = String(bodyEditorEl.value ?? '');
        const start = Number(bodyEditorEl.selectionStart ?? val.length) || 0;
        const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        bodyEditorEl.value = `${val.slice(0, lineStart)}${prefix}${val.slice(lineStart)}`;
        const nextPos = start + prefix.length;
        bodyEditorEl.setSelectionRange?.(nextPos, nextPos);
        bodyEditorEl.focus?.();
        syncCanonicalFromEdit();
    };

    const findAutocompleteItems = (query, { preferType = '' } = {}) => {
        const q = String(query ?? '').trim().toLowerCase();
        const targets = getEffectiveVaultTargets();
        const matches = [];
        for (const t of targets) {
            const title = String(t.title || t.relPath || '');
            const rel = String(t.relPath || '');
            const aliases = Array.isArray(t.aliases) ? t.aliases : [];
            const titleLower = title.toLowerCase();
            const relLower = rel.toLowerCase();
            const aliasMatch = aliases.some(a => String(a).toLowerCase().includes(q));
            if (q && !titleLower.includes(q) && !relLower.includes(q) && !aliasMatch) {
                continue;
            }
            let score = 0;
            if (q && titleLower.startsWith(q)) score += 3;
            else if (q && titleLower.includes(q)) score += 2;
            if (preferType && String(t.entityType || '').toLowerCase() === preferType) score += 2;
            matches.push({ item: t, score });
        }
        matches.sort((a, b) => b.score - a.score || naturalCompare(a.item.title || a.item.relPath, b.item.title || b.item.relPath));
        return matches.slice(0, 12).map(m => m.item);
    };

    const maybeTriggerBodyWikilinkAutocomplete = () => {
        if (!bodyEditorEl || ms.currentEditorMode !== 'edit') return;
        const val = String(bodyEditorEl.value ?? '');
        const cursor = Number(bodyEditorEl.selectionStart ?? val.length) || 0;
        const before = val.slice(0, cursor);
        const lineStart = before.lastIndexOf('\n') + 1;
        const lineBefore = before.slice(lineStart);
        const openMatch = lineBefore.match(/\[\[([^\]|\n]*)$/);
        if (!openMatch) {
            if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl) {
                autocomplete.close();
            }
            return;
        }
        const query = openMatch[1];
        const matchStart = cursor - openMatch[0].length;
        const items = findAutocompleteItems(query);
        if (items.length === 0) {
            autocomplete?.close?.();
            return;
        }
        autocomplete?.open?.({
            anchorInput: bodyEditorEl,
            items,
            context: { kind: 'wikilink', startIdx: matchStart, endIdx: cursor },
        });
    };

    const applyAutocompleteItem = (item, context, anchorInput) => {
        if (!item) return;
        const label = String(item.title || item.relPath || '').trim();
        if (!label) return;
        if (context?.kind === 'wikilink' && bodyEditorEl) {
            const val = String(bodyEditorEl.value ?? '');
            const startIdx = Number(context.startIdx ?? 0);
            const endIdx = Number(context.endIdx ?? startIdx);
            const hasClosing = val.slice(endIdx, endIdx + 2) === ']]';
            const inserted = `[[${label}]]`;
            const nextVal = `${val.slice(0, startIdx)}${inserted}${val.slice(hasClosing ? endIdx + 2 : endIdx)}`;
            bodyEditorEl.value = nextVal;
            const caretPos = startIdx + inserted.length;
            bodyEditorEl.setSelectionRange?.(caretPos, caretPos);
            autocomplete?.close?.({ restoreFocus: true });
            syncCanonicalFromEdit();
            return;
        }
        if (context?.kind === 'knownBy' && propsPanel?.knownByEditor) {
            propsPanel.knownByEditor.addValue(label);
            if (anchorInput) anchorInput.value = '';
            autocomplete?.close?.({ restoreFocus: true });
            syncCanonicalFromEdit();
            return;
        }
        if (context?.kind === 'relation' && propsPanel?.addRelationFromInputs) {
            propsPanel.addRelationFromInputs(label);
            autocomplete?.close?.({ restoreFocus: true });
            syncCanonicalFromEdit();
        }
    };

    function bindEvents() {
        autocomplete?.setOnSelect?.(applyAutocompleteItem);

        modeBarRes?.setOnChange?.((nextMode) => {
            setWorkbenchMode(nextMode, { persist: true });
        });

        readerView?.setHandlers?.({
            onNavigateLink: (targetRelPath, _targetRaw, triggerEl) => {
                if (!targetRelPath) return;
                if (isEditorDirty()) {
                    session.openUnsavedGuard({
                        returnFocusTo: triggerEl,
                        onProceed: () => loadNoteIntoEditor(targetRelPath),
                    });
                    return;
                }
                void loadNoteIntoEditor(targetRelPath);
            },
            onCreateMissingNote: (targetRaw, triggerEl) => {
                if (isEditorDirty()) {
                    session.openUnsavedGuard({
                        returnFocusTo: triggerEl,
                        onProceed: () => createMissingNoteStub(targetRaw),
                    });
                    return;
                }
                createMissingNoteStub(targetRaw);
            },
        });

        propsPanel?.setHandlers?.({
            onChange: () => {
                syncCanonicalFromEdit();
            },
            onAutocompleteQuery: (kind, query, inputEl) => {
                const trimmed = String(query ?? '').trim();
                if (!trimmed && kind !== 'knownBy' && kind !== 'relation') {
                    autocomplete?.close?.();
                    return;
                }
                const items = findAutocompleteItems(trimmed, {
                    preferType: kind === 'knownBy' ? 'character' : '',
                });
                if (items.length === 0) {
                    autocomplete?.close?.();
                    return;
                }
                autocomplete?.open?.({
                    anchorInput: inputEl,
                    items,
                    context: { kind },
                });
            },
            onAutocompleteKeydown: (_kind, ev, inputEl) => {
                if (!autocomplete?.isOpen?.() || autocomplete?.getAnchorInput?.() !== inputEl) {
                    return false;
                }
                if (ev?.key === 'ArrowDown') {
                    ev.preventDefault?.();
                    autocomplete.moveSelection(1);
                    return true;
                }
                if (ev?.key === 'ArrowUp') {
                    ev.preventDefault?.();
                    autocomplete.moveSelection(-1);
                    return true;
                }
                if (ev?.key === 'Enter' || ev?.key === 'Tab') {
                    const activeItem = autocomplete.getActiveItem();
                    if (activeItem) {
                        ev.preventDefault?.();
                        ev.stopPropagation?.();
                        const ctxKind = inputEl === propsPanel?.relTargetInput ? 'relation' : 'knownBy';
                        applyAutocompleteItem(activeItem, { kind: ctxKind }, inputEl);
                        return true;
                    }
                }
                return false;
            },
            onAutocompleteBlur: (_kind, _ev, inputEl) => {
                if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === inputEl) {
                    setTimeout(() => {
                        if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === inputEl) {
                            autocomplete.close();
                        }
                    }, 120);
                }
            },
        });

        ideHeadingBtn?.addEventListener?.('click', () => prependLinePrefixInBody('## '));
        ideBoldBtn?.addEventListener?.('click', () => wrapTextareaSelection(bodyEditorEl, '**', '**', 'bold text'));
        ideWikilinkBtn?.addEventListener?.('click', () => {
            wrapTextareaSelection(bodyEditorEl, '[[', ']]', '');
            maybeTriggerBodyWikilinkAutocomplete();
        });
        ideListBtn?.addEventListener?.('click', () => prependLinePrefixInBody('- '));
        ideSectionJumper?.addEventListener?.('change', () => {
            if (!bodyEditorEl) return;
            const lineIdx = Number(ideSectionJumper.value);
            if (!Number.isInteger(lineIdx) || lineIdx < 0) return;
            const lines = String(bodyEditorEl.value ?? '').split('\n');
            let offset = 0;
            for (let i = 0; i < Math.min(lineIdx, lines.length); i += 1) {
                offset += lines[i].length + 1;
            }
            bodyEditorEl.focus?.();
            bodyEditorEl.setSelectionRange?.(offset, offset);
            ideSectionJumper.value = '';
        });

        bodyEditorEl?.addEventListener?.('input', () => {
            ms.tabIndentBypassed = false;
            syncCanonicalFromEdit();
            maybeTriggerBodyWikilinkAutocomplete();
        });
        bodyEditorEl?.addEventListener?.('blur', () => {
            ms.tabIndentBypassed = false;
            if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl) {
                setTimeout(() => {
                    if (autocomplete?.isOpen?.() && autocomplete?.getAnchorInput?.() === bodyEditorEl) {
                        autocomplete.close();
                    }
                }, 120);
            }
        });
        bodyEditorEl?.addEventListener?.('focus', () => { ms.tabIndentBypassed = false; });
        bodyEditorEl?.addEventListener?.('mousedown', () => { ms.tabIndentBypassed = false; });
        noteContentEl?.addEventListener?.('blur', () => { ms.tabIndentBypassed = false; });
        noteContentEl?.addEventListener?.('focus', () => { ms.tabIndentBypassed = false; });
        noteContentEl?.addEventListener?.('mousedown', () => { ms.tabIndentBypassed = false; });


        notePathInput?.addEventListener?.('input', () => {
            if (
                ms.pendingConfirmAction?.mode === 'delete-note'
                || ms.pendingConfirmAction?.mode === 'delete-vault'
                || ms.pendingConfirmAction?.mode === 'note-transfer'
                || ms.pendingConfirmAction?.mode === 'note-transfer-collision'
            ) {
                session.closeConfirmBar();
            }
            syncDirtyBadge();
            session.syncModalActionStates();
        });

        noteContentEl?.addEventListener?.('input', () => {
            ms.tabIndentBypassed = false;
            syncFromCanonicalInput({ forceRawOnInvalid: false });
        });

        newNoteBtn?.addEventListener?.('click', () => {
            if (isEditorDirty()) {
                session.openUnsavedGuard({
                    returnFocusTo: newNoteBtn,
                    onProceed: () => startNewNoteDraft(),
                });
                return;
            }
            startNewNoteDraft();
        });

        saveNoteBtn?.addEventListener?.('click', async () => {
            await saveActiveModalNote();
        });

        deleteNoteBtn?.addEventListener?.('click', () => {
            const targetVaultId = ms.currentVaultId;
            const targetRelPath = String(notePathInput?.value ?? '').trim();
            if (!targetRelPath) {
                session.setModalStatus('Select or enter a note path to delete.', 'warning');
                notePathInput?.focus?.();
                return;
            }
            if (!targetVaultId || targetVaultId === 'none') {
                session.setModalStatus('No vault selected.', 'warning');
                return;
            }
            session.openDeleteConfirm({
                type: 'delete-note',
                message: `Delete note '${targetRelPath}' from '${targetVaultId}'? This cannot be undone.`,
                returnFocusTo: deleteNoteBtn,
                onConfirm: async () => {
                    session.setModalBusy(true, `Deleting '${targetRelPath}'...`);
                    try {
                        const resp = await fetch(`${PLUGIN_BASE}/notes/delete`, {
                            method: 'POST',
                            headers: stBridge.getRequestHeaders(),
                            body: JSON.stringify({
                                vaultId: targetVaultId,
                                relPath: targetRelPath,
                                ...getEmbedderPayload(getSettings()),
                            }),
                        });
                        if (!resp.ok) {
                            throw new Error(`HTTP ${resp.status}: ${await resp.text().catch(() => '')}`);
                        }
                        if (targetVaultId === ms.currentVaultId) {
                            ms.noteLoadSeq += 1;
                            ms.isSyncingCanonical = true;
                            try {
                                if (notePathInput) notePathInput.value = '';
                                if (noteContentEl) noteContentEl.value = '';
                                ms.baselinePath = '';
                                ms.baselineContent = '';
                                ms.loadedRelPath = '';
                                ms.lastCanonicalRawContent = '';
                                ms.seededExtraProperties = {};
                                ms.seededId = '';
                                ms.activeParsed = inspectMarkdownNoteClient({ content: '' });
                                ms.activeYamlValid = true;
                                ms.activeYamlError = '';
                                ms.activeOutgoingLinks = [];
                                ms.activeBacklinks = [];
                                propsPanel?.setProperties?.(ms.activeParsed.properties);
                                if (bodyEditorEl) bodyEditorEl.value = '';
                            } finally {
                                ms.isSyncingCanonical = false;
                            }
                            syncRawYamlWarningUi();
                            refreshIdeTelemetryAndJumper(ms.activeParsed);
                            setWorkbenchMode(getSettings().modalEditorMode || 'read', { persist: false });
                            syncDirtyBadge();
                        }
                        notifyToast('success', `Deleted '${targetRelPath}' from '${targetVaultId}'.`);
                        await session.browser.reloadModalAll(ms.currentVaultId);
                        session.setModalStatus(`Deleted '${targetRelPath}'.`, 'success');
                    } catch (err) {
                        session.setModalStatus(`Delete failed: ${err.message}`, 'error');
                        notifyToast('error', `Delete failed: ${err.message}`);
                    } finally {
                        session.setModalBusy(false);
                        session.restoreActionFocus(newNoteBtn, vaultSelect);
                    }
                },
            });
        });
    }

    return {
        isEditorDirty,
        clonePlainObject,
        normalizeClientKey,
        buildVaultTargetsFallback,
        getEffectiveVaultTargets,
        computeLiveOutgoingLinks,
        refreshIdeTelemetryAndJumper,
        refreshReaderView,
        syncRawYamlWarningUi,
        setWorkbenchMode,
        syncCanonicalFromEdit,
        syncFromCanonicalInput,
        createMissingNoteStub,
        syncDirtyBadge,
        resetEditorToBlankState,
        loadNoteIntoEditor,
        refreshActiveNoteInspectMeta,
        startNewNoteDraft,
        saveActiveModalNote,
        isTextareaInListOrMultiline,
        indentTextareaLines,
        wrapTextareaSelection,
        prependLinePrefixInBody,
        findAutocompleteItems,
        maybeTriggerBodyWikilinkAutocomplete,
        applyAutocompleteItem,
        bindEvents,
    };
}

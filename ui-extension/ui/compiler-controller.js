/**
 * RavenVault UI: Direct Markdown/Lorebook/World-Info import and 3-stage AI Wiki Builder & Note Merge controller (Layer 4).
 */
import { getStContext, stBridge } from './st-bridge.js';
import {
    isAbortError,
    normalizeCompilerUrlKey,
    normalizeImportedNoteFilename,
    PLUGIN_BASE,
    throwIfAborted,
} from './text-utils.js';
import {
    clearCompilerAbortSignal,
    getById,
    notifyToast,
    readUploadedNoteText,
    setElementHidden,
    startCompilerAbortSignal,
    uiState,
} from './state.js';
import {
    formatPluginHttpError,
    getCompilerOnlineStatus,
    getEmbedderPayload,
    getSettings,
    getTargetWriteVaultId,
} from './settings-tiers.js';
import { runStActiveStructuredGeneration } from './structured-gen.js';
import { defaultDrawerSetStatus, refreshVaultDropdown, setStatusElementState } from './drawer-sync.js';

const LOREBOOK_CONSTANT_TOKEN_NOTICE_THRESHOLD = 2000;

function formatUiConstantTokenNotice(constantTokenEstimate, constantCount) {
    const tokens = Math.max(0, Math.round(Number(constantTokenEstimate) || 0));
    const count = Math.max(0, Math.round(Number(constantCount) || 0));
    if (tokens < LOREBOOK_CONSTANT_TOKEN_NOTICE_THRESHOLD || count <= 0) return '';
    return `High always-on context (~${tokens} tokens across ${count} constant ${count === 1 ? 'note' : 'notes'}) \u2014 unpin background entries in Vault Manager to save per-turn budget.`;
}

export async function importLorebookPayload({
    lorebook,
    sourceName,
    subDir = 'lorebook',
    vaultId = null,
    setStatus = null,
    onProgress = null,
    onSuccess = null,
    suppressCompletionNotice = false,
}) {
    const settings = getSettings();
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const label = sourceName || 'lorebook';
    reportProgress(`Importing & indexing lorebook '${label}' into '${targetVaultId}'...`);
    notifyToast('info', `Importing '${label}' into '${targetVaultId}'...`);

    const resp = await fetch(`${PLUGIN_BASE}/import-lorebook`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        body: JSON.stringify({
            vaultId: targetVaultId,
            ...getEmbedderPayload(settings),
            lorebook,
            sourceName: label,
            subDir,
        }),
    });
    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/import-lorebook' }));
    }
    const data = await resp.json();
    if (!data.ok) {
        throw new Error(data.error || 'Lorebook import failed');
    }
    if (typeof onSuccess === 'function') {
        await onSuccess(data);
    } else {
        await refreshVaultDropdown({ preserveStatus: true });
    }
    if (!suppressCompletionNotice) {
        const baseMsg = `Imported ${data.imported} lorebook note(s) into '${targetVaultId}' (${data.skippedDisabled ?? 0} disabled skipped, ${data.stats?.autoLinkCount ?? 0} auto-links).`;
        const serverWarning = Array.isArray(data.warnings) && data.warnings.length > 0
            ? String(data.warnings[0] || '').trim()
            : '';
        const constantNotice = serverWarning || formatUiConstantTokenNotice(
            data.stats?.constantTokenEstimate ?? 0,
            data.stats?.constantCount ?? 0,
        );
        if (constantNotice) {
            const warnMsg = `${baseMsg} ${constantNotice}`;
            reportStatus(warnMsg, 'warning');
            notifyToast('warning', warnMsg);
        } else {
            reportStatus(baseMsg, 'success');
            notifyToast('success', baseMsg);
        }
    }
    return data;
}

export async function importMarkdownFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const list = Array.from(files ?? []);
    if (!list.length) return;

    reportProgress(`Reading ${list.length} ${list.length === 1 ? 'file' : 'files'}...`);
    notifyToast('info', `Importing ${list.length} ${list.length === 1 ? 'file' : 'files'} into '${targetVaultId}'...`);

    const notes = [];
    for (let i = 0; i < list.length; i += 1) {
        const f = list[i];
        const fileName = String(f?.name || 'note.md');
        if (list.length > 1 || /\.(?:pdf|docx|epub)$/i.test(fileName)) {
            reportProgress(`Reading ${i + 1}/${list.length}: ${fileName}...`);
        }
        const text = await readUploadedNoteText(f);
        const safeName = normalizeImportedNoteFilename(fileName);
        notes.push({ relPath: `wiki/${safeName}`, content: text });
    }
    reportProgress(`Uploading & indexing ${notes.length} ${notes.length === 1 ? 'note' : 'notes'} into '${targetVaultId}'...`);
    const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        body: JSON.stringify({ vaultId: targetVaultId, ...getEmbedderPayload(getSettings()), notes }),
    });
    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/notes/upsert' }));
    }
    const data = await resp.json();
    if (data.ok) {
        const msg = `Imported ${notes.length} note(s) into '${targetVaultId}' (${data.sync.pageCount} total pages)`;
        reportStatus(msg, 'success');
        notifyToast('success', msg);
        if (typeof onSuccess === 'function') {
            await onSuccess(data);
        } else {
            await refreshVaultDropdown();
        }
    } else {
        const errMsg = `Import failed: ${data.error || 'Unknown error'}`;
        reportStatus(errMsg, 'error');
        notifyToast('error', errMsg);
    }
}

export async function importObsidianFolderFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const list = Array.from(files ?? []);
    if (!list.length) return;

    reportProgress(`Scanning folder (${list.length} ${list.length === 1 ? 'file' : 'files'})...`);

    const notes = [];
    let skipped = 0;
    for (let i = 0; i < list.length; i += 1) {
        const f = list[i];
        const rawRel = String(f.webkitRelativePath || f.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const parts = rawRel.split('/').filter(Boolean);
        const innerParts = parts.length > 1 ? parts.slice(1) : parts;
        if (innerParts.length === 0 || innerParts.some(seg => seg === '.' || seg === '..' || seg.startsWith('.'))) {
            skipped += 1;
            continue;
        }
        const joined = innerParts.join('/');
        const lower = joined.toLowerCase();
        if (!lower.endsWith('.md') && !lower.endsWith('.markdown') && !lower.endsWith('.txt')) {
            skipped += 1;
            continue;
        }
        const relPath = joined.replace(/\.(?:markdown|txt)$/i, '.md');
        if (notes.length === 0 || notes.length % 10 === 0) {
            reportProgress(`Reading folder files (${notes.length + 1}/${list.length})...`);
        }
        const content = await readUploadedNoteText(f);
        notes.push({ relPath, content });
    }

    if (notes.length === 0) {
        const msg = `No valid .md, .markdown, or .txt files found in folder (skipped ${skipped}).`;
        reportStatus(msg, 'warning');
        notifyToast('warning', msg);
        return;
    }

    const BATCH_SIZE = 40;
    const totalBatches = Math.ceil(notes.length / BATCH_SIZE);
    let lastSync = null;
    notifyToast('info', `Uploading ${notes.length} note(s) to '${targetVaultId}'...`);
    for (let i = 0; i < notes.length; i += BATCH_SIZE) {
        const batch = notes.slice(i, i + BATCH_SIZE);
        const isFinal = i + BATCH_SIZE >= notes.length;
        const batchNum = Math.floor(i / BATCH_SIZE) + 1;
        reportProgress(
            isFinal
                ? `Uploading & indexing batch ${batchNum}/${totalBatches} (${batch.length} notes) in '${targetVaultId}'...`
                : `Uploading folder batch ${batchNum}/${totalBatches} (${batch.length} notes)...`,
        );
        const resp = await fetch(`${PLUGIN_BASE}/notes/upsert`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(getSettings()),
                notes: batch,
                sync: isFinal,
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(formatPluginHttpError(resp.status, errText, { endpoint: '/notes/upsert' }));
        }
        const data = await resp.json();
        if (!data.ok) {
            throw new Error(data.error || 'Folder upload failed');
        }
        lastSync = data.sync;
    }

    const msg = `Imported ${notes.length} folder note(s) into '${targetVaultId}' (${lastSync?.pageCount ?? notes.length} total pages, ${skipped} skipped).`;
    reportStatus(msg, 'success');
    notifyToast('success', msg);
    if (typeof onSuccess === 'function') {
        await onSuccess(lastSync);
    } else {
        await refreshVaultDropdown();
    }
}

export async function importLorebookFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    const list = Array.from(files ?? []);
    if (!list.length) return;
    if (list.length === 1) {
        const file = list[0];
        const sourceName = String(file.name || 'lorebook').replace(/\.json$/i, '') || 'lorebook';
        reportProgress(`Reading lorebook '${sourceName}'...`);
        const rawJson = await readUploadedNoteText(file);
        const parsed = JSON.parse(rawJson);
        return importLorebookPayload({
            lorebook: parsed,
            sourceName,
            subDir: 'lorebook',
            vaultId,
            setStatus,
            onProgress,
            onSuccess,
        });
    }

    const targetVaultId = vaultId || getTargetWriteVaultId();
    let lastData = null;
    let totalImported = 0;
    let totalSkippedDisabled = 0;
    let totalAutoLinks = 0;
    let totalConstantCount = 0;
    let totalConstantTokens = 0;
    for (let i = 0; i < list.length; i += 1) {
        const file = list[i];
        const isFinal = i === list.length - 1;
        const sourceName = String(file.name || 'lorebook').replace(/\.json$/i, '') || 'lorebook';
        reportProgress(`Reading lorebook ${i + 1}/${list.length}: '${sourceName}'...`);
        const rawJson = await readUploadedNoteText(file);
        const parsed = JSON.parse(rawJson);
        lastData = await importLorebookPayload({
            lorebook: parsed,
            sourceName,
            subDir: 'lorebook',
            vaultId: targetVaultId,
            setStatus,
            onProgress,
            onSuccess: isFinal ? onSuccess : async () => {},
            suppressCompletionNotice: true,
        });
        totalImported += Number(lastData?.imported ?? 0) || 0;
        totalSkippedDisabled += Number(lastData?.skippedDisabled ?? 0) || 0;
        totalAutoLinks += Number(lastData?.stats?.autoLinkCount ?? 0) || 0;
        totalConstantCount += Number(lastData?.stats?.constantCount ?? 0) || 0;
        totalConstantTokens += Number(lastData?.stats?.constantTokenEstimate ?? 0) || 0;
    }

    const baseMsg = `Imported ${totalImported} lorebook note(s) across ${list.length} files into '${targetVaultId}' (${totalSkippedDisabled} disabled skipped, ${totalAutoLinks} auto-links).`;
    const constantNotice = formatUiConstantTokenNotice(totalConstantTokens, totalConstantCount);
    if (constantNotice) {
        const warnMsg = `${baseMsg} ${constantNotice}`;
        reportStatus(warnMsg, 'warning');
        notifyToast('warning', warnMsg);
    } else {
        reportStatus(baseMsg, 'success');
        notifyToast('success', baseMsg);
    }
    return lastData;
}

export async function importActiveBoundWorldInfo({ vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportProgress = (msg) => {
        reportStatus(msg, 'neutral');
        if (typeof onProgress === 'function') onProgress(msg);
    };
    reportProgress('Checking active character World Info...');
    const context = stBridge.getContext();
    const charObj = context?.characters?.[context?.characterId];
    const worldName = String(charObj?.data?.extensions?.world ?? '').trim();
    const charBook = charObj?.data?.character_book ?? charObj?.character_book ?? null;

    let lorebookPayload = null;
    let sourceName = '';

    if (worldName) {
        reportProgress(`Fetching World Info '${worldName}'...`);
        const wiResp = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
            body: JSON.stringify({ name: worldName }),
        });
        if (wiResp.ok) {
            const wiData = await wiResp.json();
            if (wiData && typeof wiData === 'object' && wiData.entries !== undefined) {
                lorebookPayload = wiData;
                sourceName = worldName;
            }
        } else if (!charBook) {
            const errText = await wiResp.text().catch(() => '');
            throw new Error(`World Info fetch HTTP ${wiResp.status}${errText ? `: ${errText}` : ''}`);
        }
    }

    if (!lorebookPayload && charBook) {
        lorebookPayload = charBook;
        sourceName = String(charBook.name || charObj?.name || 'character-book');
    }

    if (!lorebookPayload) {
        const msg = 'No bound World Info or embedded character_book found on active character.';
        reportStatus(msg, 'warning');
        notifyToast('warning', msg);
        return;
    }

    await importLorebookPayload({
        lorebook: lorebookPayload,
        sourceName,
        subDir: 'lorebook',
        vaultId,
        setStatus,
        onProgress,
        onSuccess,
    });
}

export function evaluateCompilerReadiness(ctx = getStContext()) {
    const settings = getSettings();
    const source = settings.compilerSource;
    if (source === 'custom') {
        const currentUrl = normalizeCompilerUrlKey(settings.compilerApiUrl);
        const ready = Boolean(currentUrl && uiState.compilerTestedUrl && uiState.compilerTestedUrl === currentUrl);
        if (ready) {
            const countSuffix = uiState.compilerTestedModelCount !== null
                ? ` (${uiState.compilerTestedModelCount} model(s))`
                : '';
            return {
                source,
                ready: true,
                state: 'success',
                message: `Custom compiler verified: ${uiState.compilerTestedUrl}${countSuffix}`,
            };
        }
        return {
            source,
            ready: false,
            state: 'warning',
            message: 'Untested \u2014 enter your /v1 URL and click Test Compiler to enable',
        };
    }

    const status = getCompilerOnlineStatus(ctx);
    const ready = Boolean(status && status !== 'no_connection' && typeof ctx?.generateRaw === 'function');
    if (ready) {
        return {
            source,
            ready: true,
            state: 'success',
            message: `Connected via SillyTavern API: ${status}`,
        };
    }
    return {
        source,
        ready: false,
        state: 'warning',
        message: "Disconnected \u2014 connect an LLM in SillyTavern's API panel to enable",
    };
}

export function getCompilerDomTargets() {
    const drawer = {
        containerEl: getById('ravenvault_compiler_card'),
        sourceEl: getById('ravenvault_compiler_source'),
        customBoxEl: getById('ravenvault_compiler_custom_box'),
        urlEl: getById('ravenvault_compiler_api_url'),
        testBtnEl: getById('ravenvault_test_compiler_btn'),
        statusEl: getById('ravenvault_compiler_status'),
        compileLabelEl: getById('ravenvault_compile_doc_label'),
        compileInputEl: getById('ravenvault_compile_doc'),
        cancelBtnEl: getById('ravenvault_cancel_compile_btn'),
    };
    const modal = uiState.activeModalCompilerRefs || {
        containerEl: getById('ravenvault_modal_compiler_details'),
        sourceEl: getById('ravenvault_modal_compiler_source'),
        customBoxEl: getById('ravenvault_modal_compiler_custom_box'),
        urlEl: getById('ravenvault_modal_compiler_api_url'),
        testBtnEl: getById('ravenvault_modal_test_compiler_btn'),
        statusEl: getById('ravenvault_modal_compiler_status'),
        compileLabelEl: getById('ravenvault_modal_compile_doc_label'),
        compileInputEl: getById('ravenvault_modal_compile_doc'),
        cancelBtnEl: getById('ravenvault_modal_cancel_compile_btn'),
    };
    return [drawer, modal];
}

export function setCompilerStatusAll(msg, state = 'neutral') {
    for (const target of getCompilerDomTargets()) {
        if (target?.statusEl) {
            setStatusElementState(target.statusEl, msg, state);
        }
    }
}

export function refreshCompilerUi({ preserveStatus = false } = {}) {
    const settings = getSettings();
    const readiness = evaluateCompilerReadiness();
    const isCustom = settings.compilerSource === 'custom';
    const effectiveDisabled = !readiness.ready || uiState.isCompilerRunning;
    const testDisabled = uiState.isCompilerTesting || uiState.isCompilerRunning;
    const isBusy = uiState.isCompilerRunning || uiState.isCompilerTesting;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

    for (const target of getCompilerDomTargets()) {
        if (!target) continue;
        if (target.containerEl) {
            target.containerEl.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
        }
        if (target.statusEl) {
            target.statusEl.setAttribute?.('aria-busy', isBusy ? 'true' : 'false');
        }
        if (target.customBoxEl) {
            setElementHidden(target.customBoxEl, !isCustom);
        }
        if (target.cancelBtnEl) {
            setElementHidden(target.cancelBtnEl, !uiState.isCompilerRunning);
        }
        if (target.sourceEl) {
            if (activeEl !== target.sourceEl) {
                target.sourceEl.value = settings.compilerSource;
            }
            if ('disabled' in target.sourceEl) {
                target.sourceEl.disabled = uiState.isCompilerRunning;
            }
        }
        if (target.urlEl) {
            if (activeEl !== target.urlEl) {
                target.urlEl.value = settings.compilerApiUrl;
            }
            if ('disabled' in target.urlEl) {
                target.urlEl.disabled = uiState.isCompilerRunning;
            }
        }
        if (target.compileInputEl && 'disabled' in target.compileInputEl) {
            target.compileInputEl.disabled = effectiveDisabled;
        }
        if (target.compileLabelEl) {
            target.compileLabelEl.classList?.toggle?.('is-disabled', effectiveDisabled);
            target.compileLabelEl.classList?.toggle?.('ravenvault-btn-disabled', effectiveDisabled);
            target.compileLabelEl.setAttribute?.('aria-disabled', effectiveDisabled ? 'true' : 'false');
            target.compileLabelEl.setAttribute?.('tabindex', effectiveDisabled ? '-1' : '0');
        }
        if (target.testBtnEl && 'disabled' in target.testBtnEl) {
            target.testBtnEl.disabled = testDisabled;
        }
        if (typeof target.syncActiveNoteBtn === 'function') {
            target.syncActiveNoteBtn(readiness);
        }
        if (target.statusEl && !uiState.isCompilerRunning && !uiState.isCompilerTesting && !preserveStatus) {
            setStatusElementState(target.statusEl, readiness.message, readiness.state);
        }
    }

    return readiness;
}

export async function testCustomCompilerEndpoint({ urlEl = null, setStatus = null } = {}) {
    const settings = getSettings();
    const fallbackInput = getById('ravenvault_compiler_api_url');
    const activeInput = urlEl || fallbackInput;
    const rawUrl = String(activeInput?.value ?? settings.compilerApiUrl ?? '').trim();
    const testedKey = normalizeCompilerUrlKey(rawUrl);

    if (!testedKey) {
        uiState.compilerTestedUrl = '';
        uiState.compilerTestedModelCount = null;
        const msg = 'Enter a Compiler LLM URL first.';
        setCompilerStatusAll(msg, 'error');
        if (typeof setStatus === 'function') {
            setStatus(msg, 'error');
        } else {
            defaultDrawerSetStatus(msg, 'error');
        }
        refreshCompilerUi({ preserveStatus: true });
        return false;
    }

    settings.compilerApiUrl = rawUrl;
    stBridge.saveSettingsDebounced();

    uiState.isCompilerTesting = true;
    refreshCompilerUi({ preserveStatus: true });
    setCompilerStatusAll('Testing custom compiler endpoint...', 'neutral');
    if (typeof setStatus === 'function') {
        setStatus('Testing custom compiler endpoint...', 'neutral');
    }

    try {
        const resp = await fetch(`${PLUGIN_BASE}/compiler/test`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
            body: JSON.stringify({ apiBaseUrl: rawUrl }),
        });
        const rawText = await resp.text().catch(() => '');
        let data = null;
        try {
            data = rawText ? JSON.parse(rawText) : null;
        } catch {
            data = null;
        }

        const currentSettings = getSettings();
        const currentKey = normalizeCompilerUrlKey(currentSettings.compilerApiUrl);
        if (currentSettings.compilerSource !== 'custom' || currentKey !== testedKey) {
            return false;
        }

        if (!resp.ok || !data?.ok) {
            const errMsg = data?.error
                ? `Compiler test failed: ${data.error}`
                : `Compiler test failed: ${formatPluginHttpError(resp.status, rawText, { endpoint: '/compiler/test', compilerApiUrl: rawUrl })}`;
            throw new Error(errMsg);
        }

        uiState.compilerTestedUrl = testedKey;
        uiState.compilerTestedModelCount = data.modelCount !== null && data.modelCount !== undefined && Number.isFinite(Number(data.modelCount))
            ? Number(data.modelCount)
            : null;
        const countSuffix = uiState.compilerTestedModelCount !== null
            ? ` (${uiState.compilerTestedModelCount} model(s))`
            : '';
        const okMsg = `Custom compiler verified: ${testedKey}${countSuffix}`;
        if (typeof setStatus === 'function') {
            setStatus(okMsg, 'success');
        } else {
            defaultDrawerSetStatus(okMsg, 'success');
        }
        notifyToast('success', okMsg);
        return true;
    } catch (err) {
        const currentSettings = getSettings();
        const currentKey = normalizeCompilerUrlKey(currentSettings.compilerApiUrl);
        if (currentSettings.compilerSource === 'custom' && currentKey === testedKey) {
            uiState.compilerTestedUrl = '';
            uiState.compilerTestedModelCount = null;
            const failMsg = err?.message?.startsWith('Compiler test failed:')
                ? err.message
                : `Compiler test failed: ${err?.message || 'Unknown error'}`;
            setCompilerStatusAll(failMsg, 'error');
            if (typeof setStatus === 'function') {
                setStatus(failMsg, 'error');
            } else {
                defaultDrawerSetStatus(failMsg, 'error');
            }
            notifyToast('error', failMsg);
        }
        return false;
    } finally {
        uiState.isCompilerTesting = false;
        const currentSettings = getSettings();
        const currentKey = normalizeCompilerUrlKey(currentSettings.compilerApiUrl);
        const stale = currentSettings.compilerSource !== 'custom' || currentKey !== testedKey;
        if (stale || uiState.compilerTestedUrl === testedKey) {
            refreshCompilerUi();
        } else {
            refreshCompilerUi({ preserveStatus: true });
        }
    }
}

export async function runSingleDocumentCompilation({
    sourceName,
    rawText,
    targetVaultId,
    settings,
    activeSource,
    activeApiUrl,
    excludeRelPath = '',
    prefix = '',
    reportCompilerProgress,
    signal = undefined,
}) {
    throwIfAborted(signal);
    if (activeSource === 'custom') {
        const resp = await fetch(`${PLUGIN_BASE}/compile`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
            ...(signal ? { signal } : {}),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(settings),
                sourceName,
                rawText,
                apiBaseUrl: activeApiUrl,
                ...(excludeRelPath ? { excludeRelPath } : {}),
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(
                formatPluginHttpError(resp.status, errText, {
                    endpoint: '/compile',
                    compilerApiUrl: activeApiUrl,
                }),
            );
        }
        const data = await resp.json();
        if (!data.ok) {
            throw new Error(data.error || 'Compile failed');
        }
        return data;
    }

    const ctx = getStContext();
    if (typeof ctx?.generateRaw !== 'function') {
        throw new Error('SillyTavern Active API (generateRaw) is unavailable.');
    }

    // 1. Prepare chunks
    const prepResp = await fetch(`${PLUGIN_BASE}/compiler/prepare`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({ rawText }),
    });
    if (!prepResp.ok) {
        const errText = await prepResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(prepResp.status, errText, { endpoint: '/compiler/prepare' }));
    }
    const prepData = await prepResp.json();
    if (!prepData?.ok || !Array.isArray(prepData.chunks) || prepData.chunks.length === 0) {
        throw new Error(prepData?.error || 'Compiler prepare returned no chunks.');
    }

    const { chunks, extractSystemPrompt, chunkPrompts } = prepData;

    // 2. Extract entities per chunk via SillyTavern Active API (generateRaw)
    const rawChunkReplies = [];
    for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
        throwIfAborted(signal);
        reportCompilerProgress(
            `${prefix}Extracting entities (chunk ${cIdx + 1}/${chunks.length})...`,
            'neutral',
        );
        const chunkPrompt = chunkPrompts?.[cIdx]
            ?? `Extract the distinct worldbuilding entities from chunk ${cIdx + 1}/${chunks.length}:\n\n${chunks[cIdx]}`;
        const reply = await runStActiveStructuredGeneration(ctx, {
            systemPrompt: extractSystemPrompt,
            prompt: chunkPrompt,
            responseLength: 1800,
            trimNames: false,
            structuredJson: true,
        });
        throwIfAborted(signal);
        rawChunkReplies.push(String(reply ?? ''));
    }

    // 3. Plan deduplicated wiki pages
    reportCompilerProgress(
        `${prefix}Planning cross-linked wiki pages from extracted entities...`,
        'neutral',
    );
    const planResp = await fetch(`${PLUGIN_BASE}/compiler/plan`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            chunks,
            rawChunkReplies,
            ...(excludeRelPath ? { excludeRelPath } : {}),
        }),
    });
    if (!planResp.ok) {
        const errText = await planResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(planResp.status, errText, { endpoint: '/compiler/plan' }));
    }
    const planData = await planResp.json();
    if (!planData?.ok || !Array.isArray(planData.entities)) {
        throw new Error(planData?.error || 'Compiler plan failed.');
    }

    const { entities, pageSystemPrompt } = planData;

    // 4. Write each wiki page via SillyTavern Active API (generateRaw)
    const rawPageReplies = [];
    for (let eIdx = 0; eIdx < entities.length; eIdx += 1) {
        throwIfAborted(signal);
        const entity = entities[eIdx];
        const mergeSuffix = entity.isMerge ? ' (enriching existing note)' : '';
        reportCompilerProgress(
            `${prefix}Writing wiki page ${eIdx + 1}/${entities.length}: ${entity.title}${mergeSuffix}...`,
            'neutral',
        );
        const pageReply = await runStActiveStructuredGeneration(ctx, {
            systemPrompt: pageSystemPrompt,
            prompt: entity.userPrompt,
            responseLength: entity.isMerge ? 1800 : 1400,
            trimNames: false,
            structuredJson: false,
        });
        throwIfAborted(signal);
        rawPageReplies.push(String(pageReply ?? ''));
    }

    // 5. Finalize, write Markdown files, & sync SQLite index
    reportCompilerProgress(
        `${prefix}Saving & indexing ${entities.length} wiki page(s) into '${targetVaultId}'...`,
        'neutral',
    );
    const finResp = await fetch(`${PLUGIN_BASE}/compiler/finalize`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            ...getEmbedderPayload(settings),
            sourceName,
            rawText,
            chunkCount: chunks.length,
            entities,
            rawPageReplies,
            ...(excludeRelPath ? { excludeRelPath } : {}),
        }),
    });
    if (!finResp.ok) {
        const errText = await finResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(finResp.status, errText, { endpoint: '/compiler/finalize' }));
    }
    const data = await finResp.json();
    if (!data?.ok) {
        throw new Error(data?.error || 'Compiler finalize failed.');
    }
    return data;
}

export async function runTwoNoteMerge({
    sourceRelPath,
    targetRelPath,
    targetVaultId,
    settings,
    activeSource,
    activeApiUrl,
    reportCompilerProgress,
    signal = undefined,
}) {
    throwIfAborted(signal);
    if (activeSource === 'custom') {
        const resp = await fetch(`${PLUGIN_BASE}/compiler/merge`, {
            method: 'POST',
            headers: stBridge.getRequestHeaders(),
            ...(signal ? { signal } : {}),
            body: JSON.stringify({
                vaultId: targetVaultId,
                ...getEmbedderPayload(settings),
                sourceRelPath,
                targetRelPath,
                apiBaseUrl: activeApiUrl,
            }),
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new Error(
                formatPluginHttpError(resp.status, errText, {
                    endpoint: '/compiler/merge',
                    compilerApiUrl: activeApiUrl,
                }),
            );
        }
        const data = await resp.json();
        if (!data?.ok) {
            throw new Error(data?.error || 'Note merge failed.');
        }
        return data;
    }

    const ctx = getStContext();
    if (typeof ctx?.generateRaw !== 'function') {
        throw new Error('SillyTavern Active API (generateRaw) is unavailable.');
    }

    const prepResp = await fetch(`${PLUGIN_BASE}/compiler/merge/prepare`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            sourceRelPath,
            targetRelPath,
        }),
    });
    if (!prepResp.ok) {
        const errText = await prepResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(prepResp.status, errText, { endpoint: '/compiler/merge/prepare' }));
    }
    const prepData = await prepResp.json();
    if (!prepData?.ok || !prepData.userPrompt || !prepData.systemPrompt) {
        throw new Error(prepData?.error || 'Merge preparation failed.');
    }

    throwIfAborted(signal);
    reportCompilerProgress(
        `Synthesizing '${prepData.sourceTitle || sourceRelPath}' into '${prepData.targetTitle || targetRelPath}'...`,
        'neutral',
    );
    const rawReply = await runStActiveStructuredGeneration(ctx, {
        systemPrompt: prepData.systemPrompt,
        prompt: prepData.userPrompt,
        responseLength: 1800,
        trimNames: false,
        structuredJson: false,
    });
    throwIfAborted(signal);

    reportCompilerProgress(
        `Saving merged '${prepData.targetTitle || targetRelPath}' & indexing '${targetVaultId}'...`,
        'neutral',
    );
    const finResp = await fetch(`${PLUGIN_BASE}/compiler/merge/finalize`, {
        method: 'POST',
        headers: stBridge.getRequestHeaders(),
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
            vaultId: targetVaultId,
            ...getEmbedderPayload(settings),
            sourceRelPath,
            targetRelPath,
            ...(prepData.sourceSha256 ? { sourceSha256: prepData.sourceSha256 } : {}),
            ...(prepData.targetSha256 ? { targetSha256: prepData.targetSha256 } : {}),
            rawReply: String(rawReply ?? ''),
        }),
    });
    if (!finResp.ok) {
        const errText = await finResp.text().catch(() => '');
        throw new Error(formatPluginHttpError(finResp.status, errText, { endpoint: '/compiler/merge/finalize' }));
    }
    const finData = await finResp.json();
    if (!finData?.ok) {
        throw new Error(finData?.error || 'Merge finalize failed.');
    }
    return finData;
}

export async function compileDocumentFiles(files, { vaultId = null, setStatus = null, onProgress = null, onSuccess = null } = {}) {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    if (!evaluateCompilerReadiness().ready || uiState.isCompilerRunning) {
        return;
    }

    const settings = getSettings();
    const activeSource = settings.compilerSource;
    const activeApiUrl = settings.compilerApiUrl;
    const reportStatus = setStatus || defaultDrawerSetStatus;
    const reportCompilerProgress = (msg, state = 'neutral') => {
        reportStatus(msg, state);
        setCompilerStatusAll(msg, state);
        if (typeof onProgress === 'function') {
            onProgress(state === 'neutral' ? msg : '');
        }
    };
    const targetVaultId = vaultId || getTargetWriteVaultId();
    const signal = startCompilerAbortSignal();
    let totalEntities = 0;
    let totalMerged = 0;
    let lastData = null;

    uiState.isCompilerRunning = true;
    refreshCompilerUi({ preserveStatus: true });

    try {
        for (let i = 0; i < list.length; i += 1) {
            throwIfAborted(signal);
            const file = list[i];
            const prefix = list.length > 1 ? `(${i + 1}/${list.length}) ` : '';
            const compilingMsg = `${prefix}Compiling '${file.name}' into cross-linked wiki pages...`;
            reportCompilerProgress(compilingMsg, 'neutral');
            notifyToast('info', compilingMsg);
            const rawText = await readUploadedNoteText(file);

            const data = await runSingleDocumentCompilation({
                sourceName: file.name,
                rawText,
                targetVaultId,
                settings,
                activeSource,
                activeApiUrl,
                prefix,
                reportCompilerProgress,
                signal,
            });

            totalEntities += Number(data.compiled?.entityCount ?? 0);
            totalMerged += Number(data.compiled?.mergedCount ?? 0);
            lastData = data;
        }

        if (lastData) {
            const mergeDetail = totalMerged > 0
                ? `${Math.max(0, totalEntities - totalMerged)} new, ${totalMerged} merged · `
                : '';
            const doneMsg = `Compiled ${totalEntities} wiki page(s) into '${targetVaultId}' (${mergeDetail}${lastData.sync?.sectionCount ?? 0} sections)!`;
            reportCompilerProgress(doneMsg, 'success');
            notifyToast('success', doneMsg);
            if (typeof onSuccess === 'function') {
                await onSuccess(lastData);
            } else {
                await refreshVaultDropdown();
            }
        }
    } catch (err) {
        if (isAbortError(err)) {
            reportCompilerProgress('Compilation cancelled.', 'warning');
            notifyToast('info', 'Compilation cancelled.');
            return;
        }
        throw err;
    } finally {
        clearCompilerAbortSignal(signal);
        uiState.isCompilerRunning = false;
        refreshCompilerUi({ preserveStatus: true });
    }
}

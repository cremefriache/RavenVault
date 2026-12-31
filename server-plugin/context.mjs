/**
 * Shared RavenVault Server Plugin runtime context, constants, lock pools, and error helpers.
 */
import { createHash } from 'node:crypto';
import { disposeEmbedderWorker } from './core/embedder.mjs';
import { RUNTIME_CAPABILITIES, UPSTREAM_ERROR_MAX_CHARS } from './core/runtime.mjs';

export const PLUGIN_CAPABILITIES = RUNTIME_CAPABILITIES;

export const SAFE_VAULT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export const ALLOWED_EMBEDDER_MODES = new Set(['kestrel', 'lexical', 'openai', 'transformers', 'gguf']);

export const ALLOWED_EMBEDDER_SECRET_KEYS = new Set(['', 'api_key_openai', 'api_key_openrouter', 'api_key_custom']);

export const MAX_COMPILE_RAW_TEXT_CHARS = 500_000;

export const MAX_LOREBOOK_JSON_CHARS = 2_000_000;

export const MAX_VAULT_EXPORT_BYTES = 20 * 1024 * 1024;

export const MAX_VAULT_EXPORT_FILES = 5000;

export const MAX_VAULT_WALK_DEPTH = 32;

export const MAX_NOTE_OPERATION_BYTES = 2_000_000;

export const ALLOWED_VAULT_EXPORT_FORMATS = new Set(['zip', 'lorebook', 'markdown']);

export const MAX_STATUS_NOTE_SCAN_DEPTH = 8;

export const MAX_OPEN_LEDGERS = 32;

export const MAX_BRANCH_PRUNE_EPOCH_ENTRIES = 1024;

export const MAX_BRANCH_PRUNE_HISTORY_EVENTS = 64;

export const MAX_TURN_SLOT_EDIT_ENTRIES = 2048;

export const MAX_EPISODIC_CHAT_MESSAGES = 500;

export const MAX_EPISODIC_CHAT_MESSAGE_SLOTS = 10_000;

export const MAX_EPISODIC_SWIPES_PER_MESSAGE = 512;

export const MAX_EPISODIC_TOTAL_TEXT_CHARS = 512_000;

export const MAX_EPISODIC_MESSAGE_HASHES = 10_000;

export const MAX_EPISODIC_ACTIVE_SWIPES = 10_000;

export const MAX_EPISODIC_RAW_REPLY_CHARS = 100_000;

export const MAX_CONSOLIDATE_LLM_REPLY_KEYS = 100;

export const MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS = 100_000;

export const TIER_PRECEDENCE = Object.freeze({
    chat: 3,
    character: 2,
    group: 2,
    global: 1,
});

/**
 * @typedef {{
 *   idx: ObsidianVaultIndex,
 *   resolved: { vaultId: string, vaultDir: string, dbPath: string, isExternal: boolean },
 *   inFlight: number,
 *   drainWaiters: Array<() => void>,
 * }} OpenIndexEntry
 */
/** @type {Map<string, OpenIndexEntry>} */

export const MAX_EPISODIC_PROMPT_HANDLES = 256;

export const MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS = 128;

export const TRUTH_EPISTEMIC_STATE_SET = new Set(['direct_witness', 'present_in_scene', 'told_by']);

export function createRequestAbortController(req, res) {
    const ctrl = new AbortController();
    const onClose = () => {
        if (!res?.writableEnded && !ctrl.signal.aborted) {
            ctrl.abort(new Error('Client disconnected before response completed.'));
        }
    };
    if (
        req?.aborted === true
        || req?.destroyed === true
        || res?.destroyed === true
        || (res?.closed === true && !res?.writableEnded)
    ) {
        onClose();
    }
    if (res && typeof res.on === 'function') {
        res.on('close', onClose);
    }
    if (req && typeof req.on === 'function') {
        req.on('aborted', onClose);
    }
    const cleanup = () => {
        if (res && typeof res.off === 'function') {
            res.off('close', onClose);
        } else if (res && typeof res.removeListener === 'function') {
            res.removeListener('close', onClose);
        }
        if (req && typeof req.off === 'function') {
            req.off('aborted', onClose);
        } else if (req && typeof req.removeListener === 'function') {
            req.removeListener('aborted', onClose);
        }
    };
    return { ctrl, signal: ctrl.signal, cleanup };
}

export function sha256Utf8(text) {
    return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function redactSensitiveErrorMessage(rawText, rawApiKey = '') {
    let message = String(rawText ?? '');
    const key = typeof rawApiKey === 'string' ? rawApiKey : '';
    const trimmedKey = key.trim();
    if (key && key !== 'not-needed') {
        message = message.split(key).join('[REDACTED]');
    }
    if (trimmedKey && trimmedKey !== 'not-needed') {
        if (trimmedKey !== key) {
            message = message.split(trimmedKey).join('[REDACTED]');
        }
        if (trimmedKey.length >= 4) {
            const encoded = encodeURIComponent(trimmedKey);
            if (encoded && encoded !== trimmedKey) {
                message = message.split(encoded).join('[REDACTED]');
            }
        }
    }
    return message
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, '$1?[REDACTED]')
        .replace(
            /([?&](?:api[_-]?key|key|token|secret|access[_-]?token|auth|authorization|password|passwd|credential|sig|signature)=)[^&\s"'<>]+/gi,
            '$1[REDACTED]',
        )
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/Basic\s+\S+/gi, 'Basic [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, UPSTREAM_ERROR_MAX_CHARS);
}

export function sanitizeCompilerUpstreamError(rawErr, rawApiKey = '') {
    const rawMsg = rawErr instanceof Error ? rawErr.message : String(rawErr ?? '');
    const isClientUrlError = (
        rawErr?.statusCode === 400
        || rawErr?.code === 'INVALID_EXTRACTOR_URL'
        || /embedded credentials/i.test(rawMsg)
    );
    const message = redactSensitiveErrorMessage(rawMsg, rawApiKey)
        || (isClientUrlError ? 'Invalid upstream API URL.' : 'Upstream compiler request failed.');
    const err = new Error(message);
    if (isClientUrlError) {
        err.statusCode = 400;
        err.code = rawErr?.code || 'INVALID_EXTRACTOR_URL';
    } else if (rawErr?.statusCode === 403 || rawErr?.statusCode === 413 || rawErr?.statusCode === 504) {
        err.statusCode = rawErr.statusCode;
    } else {
        err.statusCode = 502;
    }
    return err;
}

export function sendError(res, err) {
    let code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    if (err?.code === 'INVALID_EXTRACTOR_URL') {
        code = 400;
    } else if (code === 500) {
        if (err?.code === 'ENOENT') code = 404;
        else if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR') code = 400;
    }
    let message = err?.message || 'Internal server error.';
    if (code === 500) {
        message = 'Internal server error.';
    } else {
        message = redactSensitiveErrorMessage(message)
            || (code === 502 ? 'Upstream request failed.' : 'Request failed.');
    }
    const payload = { ok: false, error: message };
    if (code !== 500 && typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(err.code)) {
        payload.code = err.code;
    }
    res.status(code).json(payload);
}

export function branchPruneEpochKey(dbPath, branchId) {
    return `${dbPath}::${branchId}`;
}

export function createStalePrunedBranchError() {
    const err = new Error('Branch history was pruned or modified during consolidation; retry Memory Sleep.');
    err.statusCode = 409;
    err.code = 'STALE_PRUNED_BRANCH';
    return err;
}

export function createPluginContext({ pluginVersion = '2.0.0', pluginInfo = { id: 'ravenvault' } } = {}) {
    const openIndexes = new Map();
    const pendingOpens = new Map();
    const dbOpenLocks = new Map();
    const metaWriteLocks = new Map();

    const openLedgers = new Map();
    const pendingLedgerOpens = new Map();
    const ledgerOpenLocks = new Map();

    const branchPruneHistory = new Map();
    const preparedMissingLedgerBranches = new Map();
    const branchConsolidationEpochs = new Map();
    const activeConsolidationControllers = new Map();
    const turnSlotEditStates = new Map();
    const resourceLocks = new Map();

    const counters = {
        ledgerLruSeq: 0,
        turnSlotEditCounter: 0,
        missingDbEventSeq: 0,
        shuttingDown: false,
    };
    const sharedEmbedders = new Map();
    const activeEdgeBackfills = new Map();
    let activeDisposePromise = null;

    async function withSingleResourceLock(key, fn) {
        const prev = resourceLocks.get(key) ?? Promise.resolve();
        let release;
        const next = new Promise(resolve => {
            release = resolve;
        });
        const chained = prev.then(() => next, () => next);
        resourceLocks.set(key, chained);
        await prev.catch(() => {});
        try {
            return await fn();
        } finally {
            release();
            if (resourceLocks.get(key) === chained) {
                resourceLocks.delete(key);
            }
        }
    }

    async function withResourceLocks(keys, fn) {
        const uniqueSorted = [...new Set((Array.isArray(keys) ? keys : []).filter(Boolean))].sort();
        if (uniqueSorted.length === 0) {
            return fn();
        }
        const acquireAt = idx => {
            if (idx >= uniqueSorted.length) {
                return fn();
            }
            return withSingleResourceLock(uniqueSorted[idx], () => acquireAt(idx + 1));
        };
        return acquireAt(0);
    }

    function abortInFlightConsolidations(dbPath, branchId = null) {
        if (branchId !== null && branchId !== undefined) {
            const key = branchPruneEpochKey(dbPath, branchId);
            const controllers = activeConsolidationControllers.get(key);
            if (!controllers) return;
            for (const handle of controllers) {
                handle.abortedByPrune = true;
                if (!handle.ctrl.signal.aborted) {
                    handle.ctrl.abort(createStalePrunedBranchError());
                }
            }
            return;
        }
        const prefix = `${dbPath}::`;
        for (const [key, controllers] of activeConsolidationControllers.entries()) {
            if (!key.startsWith(prefix)) continue;
            for (const handle of controllers) {
                handle.abortedByPrune = true;
                if (!handle.ctrl.signal.aborted) {
                    handle.ctrl.abort(createStalePrunedBranchError());
                }
            }
        }
    }

    function clearBranchPruneEpochsForDb(dbPath) {
        abortInFlightConsolidations(dbPath);
        const prefix = `${dbPath}::`;
        for (const key of [...branchPruneHistory.keys()]) {
            if (key.startsWith(prefix)) {
                branchPruneHistory.delete(key);
            }
        }
        for (const key of [...preparedMissingLedgerBranches.keys()]) {
            if (key.startsWith(prefix)) {
                preparedMissingLedgerBranches.delete(key);
            }
        }
        for (const key of [...branchConsolidationEpochs.keys()]) {
            if (key.startsWith(prefix)) {
                branchConsolidationEpochs.delete(key);
            }
        }
        for (const [key, state] of [...turnSlotEditStates.entries()]) {
            if (key.startsWith(prefix) && state.controllers.size === 0) {
                turnSlotEditStates.delete(key);
            }
        }
    }

    function evictIdleLedgersIfNeeded(excludeCacheKey = '') {
        if (openLedgers.size <= MAX_OPEN_LEDGERS) return;
        const idleCandidates = [];
        for (const [key, entry] of openLedgers.entries()) {
            if (key === excludeCacheKey) continue;
            if (entry.inFlight === 0 && !ledgerOpenLocks.has(key) && !pendingLedgerOpens.has(key)) {
                idleCandidates.push([key, entry]);
            }
        }
        idleCandidates.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
        for (const [key, entry] of idleCandidates) {
            if (openLedgers.size <= MAX_OPEN_LEDGERS) break;
            openLedgers.delete(key);
            clearBranchPruneEpochsForDb(key);
            try {
                entry.ledger.close();
            } catch {
                // Ignore close errors during LRU eviction.
            }
        }
    }

    function acquireLedgerEntryLease(entry) {
        entry.lastUsedAt = ++counters.ledgerLruSeq;
        const baseRelease = acquireEntryLease(entry);
        return () => {
            baseRelease();
            if (openLedgers.size > MAX_OPEN_LEDGERS) {
                evictIdleLedgersIfNeeded();
            }
        };
    }

    async function withLedgerOpenLock(dbPath, fn) {
        const prev = ledgerOpenLocks.get(dbPath) ?? Promise.resolve();
        let release;
        const next = new Promise(resolve => {
            release = resolve;
        });
        const chained = prev.then(() => next, () => next);
        ledgerOpenLocks.set(dbPath, chained);
        await prev.catch(() => {});
        try {
            return await fn();
        } finally {
            release();
            if (ledgerOpenLocks.get(dbPath) === chained) {
                ledgerOpenLocks.delete(dbPath);
            }
        }
    }

    async function drainAndCloseLedgerEntry(entry) {
        if (!entry) return;
        await waitForEntryDrain(entry);
        try {
            entry.ledger.close();
        } catch {
            // Ignore shutdown errors.
        }
    }

    async function withDbOpenLock(dbPath, fn) {
        const prev = dbOpenLocks.get(dbPath) ?? Promise.resolve();
        let release;
        const next = new Promise(resolve => {
            release = resolve;
        });
        const chained = prev.then(() => next, () => next);
        dbOpenLocks.set(dbPath, chained);
        await prev.catch(() => {});
        try {
            return await fn();
        } finally {
            release();
            if (dbOpenLocks.get(dbPath) === chained) {
                dbOpenLocks.delete(dbPath);
            }
        }
    }

    async function withDbOpenLocks(dbPaths, fn) {
        const uniqueSorted = [...new Set((Array.isArray(dbPaths) ? dbPaths : []).filter(Boolean))].sort();
        if (uniqueSorted.length === 0) {
            return fn();
        }
        const acquireAt = idx => {
            if (idx >= uniqueSorted.length) {
                return fn();
            }
            return withDbOpenLock(uniqueSorted[idx], () => acquireAt(idx + 1));
        };
        return acquireAt(0);
    }

    async function evictOpenIndexesForDbPaths(dbPaths) {
        const targets = [...new Set((Array.isArray(dbPaths) ? dbPaths : []).filter(Boolean))];
        if (targets.length === 0) return;

        const matchingPending = [];
        for (const [key, promise] of pendingOpens.entries()) {
            if (targets.some(dbPath => key.startsWith(`${dbPath}::`))) {
                matchingPending.push(promise.catch(() => null));
            }
        }
        if (matchingPending.length > 0) {
            await Promise.allSettled(matchingPending);
        }

        const toEvict = [];
        for (const [key, entry] of openIndexes.entries()) {
            if (targets.some(dbPath => entry.idx.dbPath === dbPath || key.startsWith(`${dbPath}::`))) {
                openIndexes.delete(key);
                toEvict.push(entry);
            }
        }
        if (toEvict.length > 0) {
            await Promise.all(toEvict.map(drainAndCloseEntry));
        }
    }

    function acquireEntryLease(entry) {
        entry.inFlight += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            entry.inFlight = Math.max(0, entry.inFlight - 1);
            if (entry.inFlight === 0 && entry.drainWaiters.length > 0) {
                const waiters = entry.drainWaiters.splice(0);
                for (const resolve of waiters) {
                    resolve();
                }
            }
        };
    }

    async function waitForEntryDrain(entry) {
        if (!entry || entry.inFlight <= 0) return;
        await new Promise(resolve => {
            entry.drainWaiters.push(resolve);
        });
    }

    async function drainAndCloseEntry(entry) {
        if (!entry) return;
        await waitForEntryDrain(entry);
        await Promise.resolve(entry.idx.close()).catch(() => {});
    }

    async function withMetaLock(metaPath, fn) {
        const prev = metaWriteLocks.get(metaPath) ?? Promise.resolve();
        let release;
        const next = new Promise(resolve => {
            release = resolve;
        });
        const chained = prev.then(() => next, () => next);
        metaWriteLocks.set(metaPath, chained);
        await prev.catch(() => {});
        try {
            return await fn();
        } finally {
            release();
            if (metaWriteLocks.get(metaPath) === chained) {
                metaWriteLocks.delete(metaPath);
            }
        }
    }

    async function withMetaLocks(metaPaths, fn) {
        const uniqueSorted = [...new Set((Array.isArray(metaPaths) ? metaPaths : []).filter(Boolean))].sort();
        if (uniqueSorted.length === 0) {
            return fn();
        }
        const acquireAt = idx => {
            if (idx >= uniqueSorted.length) {
                return fn();
            }
            return withMetaLock(uniqueSorted[idx], () => acquireAt(idx + 1));
        };
        return acquireAt(0);
    }

    function disposeAll() {
        if (activeDisposePromise) return activeDisposePromise;
        counters.shuttingDown = true;
        const p = (async () => {
            for (const controllers of activeConsolidationControllers.values()) {
                for (const handle of controllers) {
                    if (!handle.ctrl.signal.aborted) {
                        const abortErr = new Error('Server plugin shutting down.');
                        abortErr.name = 'AbortError';
                        handle.ctrl.abort(abortErr);
                    }
                }
            }
            activeConsolidationControllers.clear();
            while (activeEdgeBackfills.size > 0) {
                await Promise.allSettled([...activeEdgeBackfills.values()].map(entry => entry.promise));
            }
            sharedEmbedders.clear();
            while (
                resourceLocks.size > 0
                || metaWriteLocks.size > 0
                || pendingOpens.size > 0
                || dbOpenLocks.size > 0
                || pendingLedgerOpens.size > 0
                || ledgerOpenLocks.size > 0
            ) {
                await Promise.allSettled([
                    ...resourceLocks.values(),
                    ...metaWriteLocks.values(),
                    ...pendingOpens.values(),
                    ...dbOpenLocks.values(),
                    ...pendingLedgerOpens.values(),
                    ...ledgerOpenLocks.values(),
                ]);
            }
            const entries = [...openIndexes.values()];
            openIndexes.clear();
            for (const entry of entries) {
                try {
                    await drainAndCloseEntry(entry);
                } catch {
                    // Ignore shutdown errors.
                }
            }
            const ledgerEntries = [...openLedgers.values()];
            openLedgers.clear();
            for (const entry of ledgerEntries) {
                try {
                    await drainAndCloseLedgerEntry(entry);
                } catch {
                    // Ignore shutdown errors.
                }
            }
            for (const state of turnSlotEditStates.values()) {
                for (const handle of state.controllers) {
                    if (!handle.ctrl.signal.aborted) {
                        const abortErr = new Error('Server plugin shutting down.');
                        abortErr.name = 'AbortError';
                        handle.ctrl.abort(abortErr);
                    }
                }
            }
            turnSlotEditStates.clear();
            branchPruneHistory.clear();
            preparedMissingLedgerBranches.clear();
            branchConsolidationEpochs.clear();
            await disposeEmbedderWorker().catch(() => {});
        })().finally(() => {
            if (activeDisposePromise === p) {
                activeDisposePromise = null;
            }
        });
        activeDisposePromise = p;
        return p;
    }

    async function prepareForInit() {
        while (activeDisposePromise) {
            await activeDisposePromise;
        }
        counters.shuttingDown = false;
    }

    return {
        pluginVersion,
        pluginInfo,
        openIndexes,
        pendingOpens,
        dbOpenLocks,
        metaWriteLocks,
        openLedgers,
        pendingLedgerOpens,
        ledgerOpenLocks,
        branchPruneHistory,
        preparedMissingLedgerBranches,
        branchConsolidationEpochs,
        activeConsolidationControllers,
        turnSlotEditStates,
        resourceLocks,
        sharedEmbedders,
        activeEdgeBackfills,
        counters,
        withSingleResourceLock,
        withResourceLocks,
        evictIdleLedgersIfNeeded,
        acquireLedgerEntryLease,
        withLedgerOpenLock,
        drainAndCloseLedgerEntry,
        withDbOpenLock,
        withDbOpenLocks,
        evictOpenIndexesForDbPaths,
        acquireEntryLease,
        waitForEntryDrain,
        drainAndCloseEntry,
        withMetaLock,
        withMetaLocks,
        abortInFlightConsolidations,
        clearBranchPruneEpochsForDb,
        prepareForInit,
        disposeAll,
    };
}

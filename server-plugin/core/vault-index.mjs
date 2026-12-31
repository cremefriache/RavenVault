/**
 * Embedded `node:sqlite` Hybrid Indexer & 4-Signal Passive Retriever (`v1`/`v2` 4NF Vault-RAG).
 *
 * Public facade over `core/vault-index/{constants,schema,formatting,sync,retrieval,unified}.mjs`.
 */
import { existsSync, watch } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver, openDatabase } from './db-driver.mjs';
import { createVaultEmbedder } from './embedder.mjs';
import { RUNTIME_CAPABILITIES } from './runtime.mjs';
import {
    buildSafeFts5Query,
    escapeStMacros,
    IGNORED_DIRS,
    normalizeRelPathSet,
    SCHEMA_VERSION,
} from './vault-index/constants.mjs';
import {
    buildCompactUserPrompt,
    clampCompactMinTokens,
    COMPACT_MAX_MODEL_ID_CHARS,
    COMPACT_MIN_SECTION_TOKENS,
    COMPACT_MODE,
    COMPACT_SHA256_RE,
    hashCompactSourceBody,
    isSectionEligibleForCompaction,
    unwrapCompactWikilinks,
} from './lore-compactor.mjs';
import { estimateTokens } from './markdown-parser.mjs';
import {
    buildPageLookupMaps,
    buildVaultSnapshot,
    isDirectorEntityType,
    isDirectRecallOrQuestionTurn,
    isPhaticSmallTalkTurn,
    matchesSecondaryKeyTerm,
    satisfiesSelectiveSecondaryGate,
    shouldDeferWorldDirectorForEpisodic,
} from './vault-index/formatting.mjs';
import {
    buildAllowedPageIdsSqlImpl,
    buildPagesByAliasSqlImpl,
    buildPagesByTagSqlImpl,
    buildPagesKnownBySqlImpl,
    buildResolveIdentitySqlImpl,
    buildTypedLinksSqlImpl,
    hydratePagesByIdsImpl,
    hydratePagesWithJunctionsImpl,
    listPagesWithSummaryImpl,
    loadPagesAndVisibilityImpl,
    queryAllowedPageIdsSqlImpl,
    queryPagesByAliasImpl,
    queryPagesByTagImpl,
    queryPagesKnownByImpl,
    queryTypedLinksImpl,
    queryVaultImpl,
    readAllPagesImpl,
    resolveCanonicalIdentityInternalImpl,
    resolveCanonicalIdentitySqlImpl,
    resolveIdentityKeysSqlImpl,
} from './vault-index/retrieval.mjs';
import {
    hasCompactProjectionsTable,
    initVaultSchema,
    validateReadOnlyVaultSchema,
    wipeAllTables,
} from './vault-index/schema.mjs';
import {
    computeVaultStatSignature,
    ensureVaultFresh,
    runEmbeddingBackfill,
    runSyncVault,
    scanVaultFiles,
} from './vault-index/sync.mjs';
import { queryVaultNeighborsUnified, queryVaultsUnified, readVaultPageUnified } from './vault-index/unified.mjs';

export {
    buildPageLookupMaps,
    buildSafeFts5Query,
    escapeStMacros,
    isDirectRecallOrQuestionTurn,
    isDirectorEntityType,
    isPhaticSmallTalkTurn,
    matchesSecondaryKeyTerm,
    queryVaultNeighborsUnified,
    queryVaultsUnified,
    readVaultPageUnified,
    satisfiesSelectiveSecondaryGate,
    SCHEMA_VERSION,
    shouldDeferWorldDirectorForEpisodic,
};

function _isReadOnlyCantOpenError(err) {
    const code = Number(err?.errcode);
    if (Number.isInteger(code) && code > 0 && ((code & 0xff) === 8 || (code & 0xff) === 14)) return true; // SQLITE_READONLY (8), SQLITE_CANTOPEN (14) + extended codes
    const msg = String(err?.message ?? '');
    return /readonly|cantopen|unable to open|permission denied|SQLITE_READONLY|SQLITE_CANTOPEN/i.test(msg);
}

function _makeReadOnlyVaultError(op) {
    const err = new Error(`ObsidianVaultIndex is opened in readOnly mode; refusing mutating operation '${op}'.`);
    err.code = 'ERR_READONLY_VAULT_INDEX';
    err.statusCode = 403;
    return err;
}

export class ObsidianVaultIndex {
    /**
     * @param {object} opts
     * @param {string} opts.vaultDir Root directory of the Obsidian Markdown vault
     * @param {string} opts.dbPath Path to the derived SQLite index (kept outside vaultDir!)
     * @param {ReturnType<typeof createVaultEmbedder>} [opts.embedder]
     * @param {number} [opts.maxSectionTokens]
     * @param {string[]} [opts.candidateHostDirs]
     * @param {boolean} [opts.createMissingVaultDir]
     * @param {string | null} [opts.embeddingCachePath] Optional sidecar cache for ephemeral WASM DBs
     * @param {boolean} [opts.readOnly] Fail-closed read-only SQLite open (zero DDL/WAL/backfill writes)
     */
    constructor({
        vaultDir,
        dbPath,
        embedder = null,
        maxSectionTokens = 320,
        candidateHostDirs = [],
        createMissingVaultDir = true,
        embeddingCachePath = null,
        readOnly = false,
    }) {
        this.vaultDir = path.resolve(vaultDir);
        const rawDb = String(dbPath ?? '').trim();
        this.dbPath = rawDb === ':memory:' ? ':memory:' : path.resolve(rawDb);
        this.embedder = embedder ?? createVaultEmbedder({ hostDirs: candidateHostDirs });
        this.maxSectionTokens = maxSectionTokens;
        this.candidateHostDirs = candidateHostDirs;
        this.createMissingVaultDir = Boolean(createMissingVaultDir);
        this.embeddingCachePath = embeddingCachePath ? path.resolve(embeddingCachePath) : null;
        this.readOnly = Boolean(readOnly);
        this._hasUnspacedFts = false;
        this.isImmutableReadOnly = false;
        this.db = null;
        this.watcher = null;
        this.watchTimer = null;
        this._openPromise = null;
        this._syncPromise = null;
        this._freshPromise = null;
        this._backfillPromise = null;
        this._backfillGeneration = 0;
        this._closeResolvers = new Set();
        this._backfillWakeResolvers = new Set();
        this._embeddingCache = null;
        this._embeddingCacheEmbedderId = null;
        this._lastStatSignature = null;
        this._lastStatCheckAt = 0;
        this._syncSeq = 0;
        this._mutationSeq = 0;
        this._snapshot = null;
        this._snapshotKey = null;
        this._dataVersionStmt = null;
        this._totalChangesStmt = null;
        this._fileStatCache = new Map();
        this._closed = false;
        this._watcherSyncCount = 0;
    }

    async open({ readOnly = this.readOnly } = {}) {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        const effectiveReadOnly = Boolean(readOnly);
        const readOnlyReopenMsg =
            'ObsidianVaultIndex is already open in readOnly mode; create a new ObsidianVaultIndex instance for read-write access.';
        if (this.db) {
            if (this.readOnly && !effectiveReadOnly) {
                throw new Error(readOnlyReopenMsg);
            }
            return;
        }
        if (this._openPromise) {
            await this._openPromise;
            if (this.readOnly && !effectiveReadOnly) {
                throw new Error(readOnlyReopenMsg);
            }
            return;
        }
        const openP = (async () => {
            if (effectiveReadOnly) {
                if (!isEphemeralDbDriver && this.dbPath !== ':memory:' && !existsSync(this.dbPath)) {
                    const err = new Error(`ObsidianVaultIndex file does not exist: ${this.dbPath}`);
                    err.code = 'ENOENT';
                    throw err;
                }
                if (this._closed) {
                    throw new Error('ObsidianVaultIndex is closed.');
                }

                let db = null;
                let immutableOpened = false;
                try {
                    db = await openDatabase(this.dbPath, { readOnly: true });
                    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
                } catch (err) {
                    if (db) {
                        try { db.close(); } catch { /* ignore */ }
                        db = null;
                    }
                    if (isEphemeralDbDriver || this.dbPath === ':memory:' || !_isReadOnlyCantOpenError(err)) {
                        throw err;
                    }
                    const normalizedUriPath = this.dbPath.replace(/\\/g, '/');
                    const uriPath = /^[A-Za-z]:\//.test(normalizedUriPath)
                        ? `/${normalizedUriPath}`
                        : normalizedUriPath;
                    const encodedPath = encodeURI(uriPath)
                        .replace(/#/g, '%23')
                        .replace(/\?/g, '%3F');
                    const immutableUri = `file:${encodedPath}?mode=ro&immutable=1`;
                    db = await openDatabase(immutableUri, { readOnly: true });
                    try {
                        db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
                        immutableOpened = true;
                    } catch (immErr) {
                        try { db.close(); } catch { /* ignore */ }
                        throw immErr;
                    }
                }

                if (this._closed) {
                    try { db.close(); } catch { /* ignore */ }
                    throw new Error('ObsidianVaultIndex is closed.');
                }

                try {
                    const schemaInfo = validateReadOnlyVaultSchema(db);
                    this.readOnly = true;
                    this.isImmutableReadOnly = immutableOpened;
                    this._hasUnspacedFts = Boolean(schemaInfo.hasUnspacedFts);
                    this.db = db;
                } catch (schemaErr) {
                    try { db.close(); } catch { /* ignore */ }
                    throw schemaErr;
                }
                return;
            }

            const prepTasks = [
                this.createMissingVaultDir
                    ? mkdir(this.vaultDir, { recursive: true })
                    : stat(this.vaultDir).then(st => {
                        if (!st.isDirectory()) {
                            throw new Error(`Vault directory is not a directory: ${this.vaultDir}`);
                        }
                    }),
            ];
            if (!isEphemeralDbDriver && this.dbPath !== ':memory:') {
                prepTasks.push(mkdir(path.dirname(this.dbPath), { recursive: true }));
            }
            await Promise.all(prepTasks);
            if (this._closed) {
                throw new Error('ObsidianVaultIndex is closed.');
            }

            const db = await openDatabase(this.dbPath);
            if (this._closed) {
                try {
                    db.close();
                } catch {
                    // Ignore close errors on aborted open.
                }
                throw new Error('ObsidianVaultIndex is closed.');
            }

            this.readOnly = false;
            this.isImmutableReadOnly = false;
            this.db = db;
            try {
                this.db.exec('PRAGMA synchronous = NORMAL;');
                this.db.exec('PRAGMA journal_mode = WAL;');
                this.db.exec('PRAGMA foreign_keys = ON;');
                this.db.exec('PRAGMA busy_timeout = 5000;');
                this._initSchema();
            } catch (initErr) {
                this.db = null;
                this._snapshot = null;
                this._snapshotKey = null;
                this._dataVersionStmt = null;
                this._totalChangesStmt = null;
                try {
                    db.close();
                } catch {
                    // Ignore close errors after failed schema init.
                }
                throw initErr;
            }
        })().finally(() => {
            if (this._openPromise === openP) {
                this._openPromise = null;
            }
        });
        this._openPromise = openP;
        return openP;
    }

    _bumpMutationSeq() {
        this._mutationSeq += 1;
        this._snapshot = null;
        this._snapshotKey = null;
    }

    _readDataVersion() {
        if (!this.db) return -1;
        if (!this._dataVersionStmt) {
            this._dataVersionStmt = this.db.prepare('PRAGMA data_version');
        }
        const row = this._dataVersionStmt.get();
        return Number(row?.data_version ?? 0);
    }

    _readTotalChanges() {
        if (!this.db) return -1;
        if (!this._totalChangesStmt) {
            this._totalChangesStmt = this.db.prepare('SELECT total_changes() AS tc');
        }
        const row = this._totalChangesStmt.get();
        return Number(row?.tc ?? 0);
    }

    _getVaultSnapshot() {
        this._assertOpen();
        const dataVer = this._readDataVersion();
        const totalChanges = this._readTotalChanges();
        const mutationSeq = this._mutationSeq;
        if (
            this._snapshot
            && this._snapshotKey
            && this._snapshotKey.dataVer === dataVer
            && this._snapshotKey.totalChanges === totalChanges
            && this._snapshotKey.mutationSeq === mutationSeq
        ) {
            return this._snapshot;
        }
        const snap = buildVaultSnapshot(this.db);
        this._snapshot = snap;
        this._snapshotKey = { dataVer, totalChanges, mutationSeq };
        return snap;
    }

    _deletePageById(pageId) {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('_deletePageById');
        }
        this.db.prepare('DELETE FROM pages WHERE page_id = ?').run(pageId);
        this._bumpMutationSeq();
    }

    _raceWithClose(promise) {
        const safePromise = Promise.resolve(promise);
        // Attach a no-op rejection handler so if close() wakes the race first and the
        // underlying worker RPC rejects later, Node never emits unhandledRejection.
        safePromise.catch(() => {});
        if (this._closed) {
            return Promise.resolve(undefined);
        }
        let onClose;
        const closePromise = new Promise(resolve => {
            onClose = () => resolve(undefined);
            this._closeResolvers.add(onClose);
        });
        return Promise.race([safePromise, closePromise]).finally(() => {
            this._closeResolvers.delete(onClose);
        });
    }

    _wakeBackfill() {
        if (this._backfillWakeResolvers.size > 0) {
            const resolvers = [...this._backfillWakeResolvers];
            this._backfillWakeResolvers.clear();
            for (const resolve of resolvers) {
                resolve();
            }
        }
    }

    _startEmbeddingBackfill({ deferMs = 0 } = {}) {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('_startEmbeddingBackfill');
        }
        if (this._closed || !this.db || this.embedder.mode === 'lexical') {
            return Promise.resolve();
        }
        if (this._backfillPromise) {
            if (deferMs <= 0) {
                this._wakeBackfill();
            }
            return this._backfillPromise;
        }
        const runGeneration = this._backfillGeneration;
        const runEmbedderId = this.embedder.id;
        let myPromise = null;
        let finishedSynchronously = false;
        myPromise = this._runEmbeddingBackfill({
            runGeneration,
            runEmbedderId,
            deferMs,
            clearIfCurrent: () => {
                finishedSynchronously = true;
                if (myPromise && this._backfillPromise === myPromise) {
                    this._backfillPromise = null;
                }
            },
        }).finally(() => {
            if (this._backfillPromise === myPromise) {
                this._backfillPromise = null;
            }
        });
        if (!finishedSynchronously && !this._closed && runGeneration === this._backfillGeneration) {
            this._backfillPromise = myPromise;
        }
        return myPromise;
    }

    /**
     * Two-phase incremental synchronization of all `.md` files in `vaultDir` into `node:sqlite`.
     * Phase 1 (`<30ms`, zero ONNX) parses & commits Markdown/FTS5/links, preserving existing
     * embeddings on unchanged files. Phase 2 backfills `embedding_f32 IS NULL` sections in the
     * background via `'low'`-priority worker RPCs.
     */
    async syncVault({ force = false, waitForEmbeddings = true, _prescanned = null } = {}) {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('syncVault');
        }
        const t0 = performance.now();
        while (this._syncPromise) {
            if (!force) {
                break;
            }
            try {
                await this._syncPromise;
            } catch {
                // Retry forced sync if still open.
            }
            if (this._closed) {
                throw new Error('ObsidianVaultIndex is closed.');
            }
        }
        let phase1Promise = this._syncPromise;
        if (!phase1Promise) {
            this._syncSeq += 1;
            const prescanned = !force && _prescanned ? _prescanned : null;
            const runP = this._runSyncVault({ force, waitForEmbeddings, _prescanned: prescanned }).finally(() => {
                if (this._syncPromise === runP) {
                    this._syncPromise = null;
                }
            });
            this._syncPromise = runP;
            phase1Promise = runP;
        }
        const phase1Result = await phase1Promise;
        if (waitForEmbeddings) {
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
            if (this._backfillPromise) {
                this._wakeBackfill();
                await this._backfillPromise;
            }
            if (
                !this._closed
                && this.db
                && this.embedder.mode !== 'lexical'
                && !this.embedder.fallbackReason
                && this.db.prepare('SELECT 1 FROM sections WHERE embedding_f32 IS NULL LIMIT 1').get()
            ) {
                await this._startEmbeddingBackfill({ deferMs: 0 });
            }
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
            const refreshedStats = this.getStats();
            return {
                ...phase1Result,
                ...refreshedStats,
                syncMs: Number((performance.now() - t0).toFixed(2)),
            };
        }
        return phase1Result;
    }

    getIndexingStatus() {
        if (this._closed || !this.db) {
            return {
                pendingSections: 0,
                totalSections: 0,
                indexing: false,
            };
        }
        const row = this.db.prepare(`
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN embedding_f32 IS NULL THEN 1 ELSE 0 END) AS pending
            FROM sections
        `).get();
        const totalSections = Number(row?.total ?? 0) || 0;
        const pendingSections = this.embedder.mode === 'lexical'
            ? 0
            : (Number(row?.pending ?? 0) || 0);
        const indexing = this.embedder.mode !== 'lexical' && Boolean(this._backfillPromise);
        return {
            pendingSections,
            totalSections,
            indexing,
        };
    }

    getStats() {
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        const pageCount = this.db.prepare('SELECT COUNT(*) AS c FROM pages').get().c;
        const sectionCount = this.db.prepare('SELECT COUNT(*) AS c FROM sections').get().c;
        const linkCount = this.db.prepare('SELECT COUNT(*) AS c FROM page_links').get().c;
        return {
            vaultDir: this.vaultDir,
            dbPath: this.dbPath,
            pageCount: Number(pageCount),
            sectionCount: Number(sectionCount),
            linkCount: Number(linkCount),
            embedderMode: this.embedder.mode,
            embedderId: this.embedder.id,
            watcherSyncCount: this._watcherSyncCount,
            ...this.getIndexingStatus(),
        };
    }

    /**
     * Starts a debounced recursive directory watcher for live Obsidian saves.
     */
    startWatcher({ debounceMs = 200, onSync = null } = {}) {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('startWatcher');
        }
        if (this._closed || this.watcher || !RUNTIME_CAPABILITIES.fsWatch) return;
        try {
            this.watcher = watch(this.vaultDir, { recursive: true }, (_eventType, filename) => {
                if (this._closed) return;
                if (filename) {
                    const norm = String(filename).replace(/\\/g, '/');
                    const segs = norm.split('/').filter(Boolean);
                    if (segs.some(seg => seg.startsWith('.') || IGNORED_DIRS.has(seg))) return;
                    const ext = path.extname(norm).toLowerCase();
                    if (ext && ext !== '.md') return;
                }

                if (this.watchTimer) clearTimeout(this.watchTimer);
                this.watchTimer = setTimeout(async () => {
                    if (this._closed) return;
                    try {
                        const res = await this.syncVault({ waitForEmbeddings: false });
                        if (this._closed) return;
                        this._watcherSyncCount += 1;
                        if (typeof onSync === 'function') onSync(res);
                    } catch (err) {
                        if (!this._closed) {
                            console.error('[VaultRAG] Live sync error:', err);
                        }
                    }
                }, debounceMs);
                this.watchTimer.unref?.();
            });
        } catch (err) {
            console.warn('[VaultRAG] Recursive fs.watch unavailable on this platform:', err.message);
        }
    }

    stopWatcher() {
        if (this.watchTimer) {
            clearTimeout(this.watchTimer);
            this.watchTimer = null;
        }
        if (this.watcher) {
            this.watcher.close();
            this.watcher = null;
        }
    }

    async close() {
        this._closed = true;
        this._backfillGeneration += 1;
        const backfillP = this._backfillPromise;
        this._backfillPromise = null;
        this._wakeBackfill();
        if (this._closeResolvers.size > 0) {
            const resolvers = [...this._closeResolvers];
            this._closeResolvers.clear();
            for (const resolve of resolvers) {
                resolve();
            }
        }
        this.stopWatcher();
        if (this._openPromise) {
            try {
                await this._openPromise;
            } catch {
                // Swallow in-flight open errors during shutdown.
            }
        }
        if (this._syncPromise) {
            try {
                await this._syncPromise;
            } catch {
                // Swallow in-flight sync errors during shutdown.
            }
        }
        if (this._freshPromise) {
            try {
                await this._freshPromise;
            } catch {
                // Swallow in-flight freshness check errors during shutdown.
            }
        }
        if (backfillP) {
            try {
                await backfillP;
            } catch {
                // Swallow in-flight backfill errors during shutdown.
            }
        }
        this._snapshot = null;
        this._snapshotKey = null;
        this._dataVersionStmt = null;
        this._totalChangesStmt = null;
        this._fileStatCache.clear();
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }

    _assertOpen() {
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    _initSchema() {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('_initSchema');
        }
        return initVaultSchema.call(this);
    }

    _wipeAllTables() {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('_wipeAllTables');
        }
        return wipeAllTables.call(this);
    }

    async _runEmbeddingBackfill(opts) {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('_runEmbeddingBackfill');
        }
        return runEmbeddingBackfill.call(this, opts);
    }

    async _runSyncVault(opts) {
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('_runSyncVault');
        }
        return runSyncVault.call(this, opts);
    }

    async _computeVaultStatSignature(relPaths = null) {
        return computeVaultStatSignature.call(this, relPaths);
    }

    async _scanVaultFiles(relPaths = null) {
        return scanVaultFiles.call(this, relPaths);
    }

    async ensureFresh(opts) {
        return ensureVaultFresh.call(this, opts);
    }

    _hydratePagesWithJunctions(...args) {
        return hydratePagesWithJunctionsImpl.call(this, ...args);
    }

    _hydratePagesByIds(...args) {
        return hydratePagesByIdsImpl.call(this, ...args);
    }

    _readAllPages(...args) {
        return readAllPagesImpl.call(this, ...args);
    }

    _buildResolveIdentitySql(...args) {
        return buildResolveIdentitySqlImpl.call(this, ...args);
    }

    _resolveCanonicalIdentityInternal(...args) {
        return resolveCanonicalIdentityInternalImpl.call(this, ...args);
    }

    resolveCanonicalIdentitySql(...args) {
        return resolveCanonicalIdentitySqlImpl.call(this, ...args);
    }

    resolveIdentityKeysSql(...args) {
        return resolveIdentityKeysSqlImpl.call(this, ...args);
    }

    _buildAllowedPageIdsSql(...args) {
        return buildAllowedPageIdsSqlImpl.call(this, ...args);
    }

    queryAllowedPageIdsSql(...args) {
        return queryAllowedPageIdsSqlImpl.call(this, ...args);
    }

    _buildPagesByTagSql(...args) {
        return buildPagesByTagSqlImpl.call(this, ...args);
    }

    queryPagesByTag(...args) {
        return queryPagesByTagImpl.call(this, ...args);
    }

    _buildPagesByAliasSql(...args) {
        return buildPagesByAliasSqlImpl.call(this, ...args);
    }

    queryPagesByAlias(...args) {
        return queryPagesByAliasImpl.call(this, ...args);
    }

    _buildPagesKnownBySql(...args) {
        return buildPagesKnownBySqlImpl.call(this, ...args);
    }

    queryPagesKnownBy(...args) {
        return queryPagesKnownByImpl.call(this, ...args);
    }

    _buildTypedLinksSql(...args) {
        return buildTypedLinksSqlImpl.call(this, ...args);
    }

    queryTypedLinks(...args) {
        return queryTypedLinksImpl.call(this, ...args);
    }

    listPagesWithSummary(...args) {
        return listPagesWithSummaryImpl.call(this, ...args);
    }

    _loadPagesAndVisibility(...args) {
        return loadPagesAndVisibilityImpl.call(this, ...args);
    }

    async queryVault(...args) {
        return queryVaultImpl.call(this, ...args);
    }

    _isCompactPageExcluded(pageRow, { disabledSet, pinnedSet, unpinnedSet }) {
        if (!pageRow || Number(pageRow.rag_enabled) === 0) return true;
        if (disabledSet.has(pageRow.rel_path)) return true;
        const isEffectivelyPinned = pinnedSet.has(pageRow.rel_path)
            || (Number(pageRow.is_constant) === 1 && !unpinnedSet.has(pageRow.rel_path));
        return isEffectivelyPinned;
    }

    getCompactStatus({
        minTokens = COMPACT_MIN_SECTION_TOKENS,
        disabledRelPaths = null,
        pinnedRelPaths = null,
        unpinnedRelPaths = null,
    } = {}) {
        this._assertOpen();
        const threshold = clampCompactMinTokens(minTokens);
        const filterSets = {
            disabledSet: normalizeRelPathSet(disabledRelPaths),
            pinnedSet: normalizeRelPathSet(pinnedRelPaths),
            unpinnedSet: normalizeRelPathSet(unpinnedRelPaths),
        };
        const tablePresent = hasCompactProjectionsTable(this.db);
        const rows = this.db.prepare(`
            SELECT s.section_id, s.page_id, s.raw_body, s.token_estimate,
                   p.rel_path, p.rag_enabled, p.is_constant
            FROM sections s
            JOIN pages p ON p.page_id = s.page_id
        `).all();
        const projBySecId = new Map();
        let lastModelId = '';
        if (tablePresent) {
            for (const c of this.db.prepare(`
                SELECT section_id, source_sha256, mode, compact_body,
                       compact_token_estimate, model_id, updated_at
                FROM section_compact_projections
                WHERE mode = ?
            `).all(COMPACT_MODE)) {
                projBySecId.set(c.section_id, c);
                if (c.model_id) lastModelId = c.model_id;
            }
        }
        let totalEligibleSections = 0;
        let compactedSections = 0;
        let staleSections = 0;
        let bytesSaved = 0;
        let rawTokensSum = 0;
        let compactTokensSum = 0;
        for (const r of rows) {
            if (this._isCompactPageExcluded(r, filterSets)) continue;
            if (!isSectionEligibleForCompaction({ isConstant: false, rawBody: r.raw_body, tokenEstimate: r.token_estimate }, threshold)) {
                continue;
            }
            totalEligibleSections += 1;
            const proj = projBySecId.get(r.section_id);
            if (!proj) continue;
            const liveHash = hashCompactSourceBody(r.raw_body);
            if (proj.source_sha256 !== liveHash) {
                staleSections += 1;
                continue;
            }
            compactedSections += 1;
            const unwrapped = unwrapCompactWikilinks(r.raw_body);
            const rawBytes = Buffer.byteLength(unwrapped, 'utf8');
            const compBytes = Buffer.byteLength(String(proj.compact_body ?? ''), 'utf8');
            bytesSaved += Math.max(0, rawBytes - compBytes);
            rawTokensSum += estimateTokens(unwrapped);
            compactTokensSum += Number(proj.compact_token_estimate) || estimateTokens(proj.compact_body);
        }
        const tokenSavingsPct = rawTokensSum > 0
            ? Number((((rawTokensSum - compactTokensSum) / rawTokensSum) * 100).toFixed(1))
            : 0;
        return {
            tablePresent,
            mode: COMPACT_MODE,
            totalEligibleSections,
            compactedSections,
            staleSections,
            bytesSaved,
            tokenSavingsPct: Math.max(0, tokenSavingsPct),
            modelId: lastModelId,
        };
    }

    listSectionsNeedingCompaction({
        force = false,
        minTokens = COMPACT_MIN_SECTION_TOKENS,
        disabledRelPaths = null,
        pinnedRelPaths = null,
        unpinnedRelPaths = null,
    } = {}) {
        this._assertOpen();
        const threshold = clampCompactMinTokens(minTokens);
        const filterSets = {
            disabledSet: normalizeRelPathSet(disabledRelPaths),
            pinnedSet: normalizeRelPathSet(pinnedRelPaths),
            unpinnedSet: normalizeRelPathSet(unpinnedRelPaths),
        };
        const existingHashBySec = new Map();
        if (!force && hasCompactProjectionsTable(this.db)) {
            for (const c of this.db.prepare('SELECT section_id, source_sha256 FROM section_compact_projections WHERE mode = ?').all(COMPACT_MODE)) {
                existingHashBySec.set(c.section_id, c.source_sha256);
            }
        }
        const rows = this.db.prepare(`
            SELECT s.section_id, s.page_id, s.section_ord, s.heading_path, s.raw_body, s.token_estimate,
                   p.title, p.rel_path, p.rag_enabled, p.is_constant
            FROM sections s
            JOIN pages p ON p.page_id = s.page_id
            ORDER BY p.rel_path ASC, s.section_ord ASC, s.section_id ASC
        `).all();
        const out = [];
        for (const r of rows) {
            if (this._isCompactPageExcluded(r, filterSets)) continue;
            if (!isSectionEligibleForCompaction({ isConstant: false, rawBody: r.raw_body, tokenEstimate: r.token_estimate }, threshold)) {
                continue;
            }
            const sourceSha256 = hashCompactSourceBody(r.raw_body);
            if (!force && existingHashBySec.get(r.section_id) === sourceSha256) {
                continue;
            }
            out.push({
                sectionId: r.section_id,
                pageId: r.page_id,
                title: r.title,
                headingPath: r.heading_path,
                rawBody: r.raw_body,
                sourceSha256,
                tokenEstimate: estimateTokens(unwrapCompactWikilinks(r.raw_body)),
                userPrompt: buildCompactUserPrompt(r.raw_body),
            });
        }
        return out;
    }

    saveCompactProjections(rows, {
        disabledRelPaths = null,
        pinnedRelPaths = null,
        unpinnedRelPaths = null,
    } = {}) {
        this._assertOpen();
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('saveCompactProjections');
        }
        if (!Array.isArray(rows) || rows.length === 0) {
            return { saved: 0, skippedStale: 0, skippedMissing: 0 };
        }
        if (!hasCompactProjectionsTable(this.db)) {
            initVaultSchema.call(this);
        }
        const filterSets = {
            disabledSet: normalizeRelPathSet(disabledRelPaths),
            pinnedSet: normalizeRelPathSet(pinnedRelPaths),
            unpinnedSet: normalizeRelPathSet(unpinnedRelPaths),
        };
        const selectLive = this.db.prepare(`
            SELECT s.raw_body, p.rel_path, p.rag_enabled, p.is_constant
            FROM sections s
            JOIN pages p ON p.page_id = s.page_id
            WHERE s.section_id = ?
        `);
        const upsert = this.db.prepare(`
            INSERT OR REPLACE INTO section_compact_projections (
                section_id, source_sha256, mode, compact_body,
                compact_token_estimate, model_id, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        let saved = 0;
        let skippedStale = 0;
        let skippedMissing = 0;
        this.db.exec('BEGIN IMMEDIATE;');
        try {
            for (const row of rows) {
                const secId = typeof row?.sectionId === 'string' ? row.sectionId.trim() : '';
                const srcHash = typeof row?.sourceSha256 === 'string' ? row.sourceSha256.trim().toLowerCase() : '';
                const compactBody = typeof row?.compactBody === 'string' ? row.compactBody.trim() : '';
                if (!secId || !COMPACT_SHA256_RE.test(srcHash) || !compactBody) {
                    skippedMissing += 1;
                    continue;
                }
                const live = selectLive.get(secId);
                if (!live || this._isCompactPageExcluded(live, filterSets)) {
                    skippedMissing += 1;
                    continue;
                }
                if (hashCompactSourceBody(live.raw_body) !== srcHash) {
                    skippedStale += 1;
                    continue;
                }
                const estTokens = Number.isFinite(Number(row.compactTokenEstimate)) && Number(row.compactTokenEstimate) > 0
                    ? Math.floor(Number(row.compactTokenEstimate))
                    : estimateTokens(compactBody);
                const modelId = String(row.modelId ?? '').trim().slice(0, COMPACT_MAX_MODEL_ID_CHARS);
                const updatedAt = typeof row.updatedAt === 'string' && row.updatedAt.trim()
                    ? row.updatedAt.trim()
                    : new Date().toISOString();
                upsert.run(secId, srcHash, COMPACT_MODE, compactBody, estTokens, modelId, updatedAt);
                saved += 1;
            }
            this.db.exec('COMMIT;');
            this._bumpMutationSeq?.();
        } catch (err) {
            this.db.exec('ROLLBACK;');
            throw err;
        }
        return { saved, skippedStale, skippedMissing };
    }

    clearCompactProjections() {
        this._assertOpen();
        if (this.readOnly) {
            throw _makeReadOnlyVaultError('clearCompactProjections');
        }
        if (!hasCompactProjectionsTable(this.db)) {
            return { cleared: 0 };
        }
        let cleared = 0;
        this.db.exec('BEGIN IMMEDIATE;');
        try {
            const res = this.db.prepare('DELETE FROM section_compact_projections').run();
            cleared = Number(res?.changes ?? 0);
            this.db.exec('COMMIT;');
            this._bumpMutationSeq?.();
        } catch (err) {
            this.db.exec('ROLLBACK;');
            throw err;
        }
        return { cleared };
    }
}

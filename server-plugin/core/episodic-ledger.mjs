/**
 * Opt-In Branch-Temporal & Epistemic Episodic Memory Ledger (`v2.0.0`, `LEDGER_SCHEMA_VERSION = '3'`).
 *
 * Public facade over `core/episodic-ledger/{constants,schema,epistemic,lineage,mutations,query}.mjs`.
 */
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openDatabase } from './db-driver.mjs';
import { float32ToBuffer, inspectVectorBlobHeader } from './embedder.mjs';
import {
    computeDefaultSalience,
    computeMessageFingerprint,
    computeTurnContentSha256,
    deriveBranchId,
    deriveChatLedgerKey,
    EDGE_KINDS,
    EDGE_ORIGINS,
    EDGES_FTS_BM25_WEIGHTS_V2,
    EDGES_FTS_BM25_WEIGHTS_V3,
    EPISTEMIC_STATES,
    escapePromptTokens,
    escapeStMacros,
    fnv1a64Hex,
    isReadOnlyCantOpenError,
    LEDGER_SCHEMA_VERSION,
    MAX_EXTRACTED_MES_IDS,
    OPAQUE_UNAVAILABLE_TURN_MESSAGE,
    stripReasoningBlocks,
    stripStBranchSuffix,
    SUPERSESSION_REASONS,
    THREAD_STATUSES,
    VISIBILITIES,
} from './episodic-ledger/constants.mjs';
import { computeVisibleEntityDfImpl } from './episodic-ledger/epistemic.mjs';
import {
    applyMonotonicAlignmentTxImpl,
    assertNoParentCycleImpl,
    clearTurnExtractedRowsRangeTxImpl,
    collectEffectiveBranchMessagesMapUpToImpl,
    collectTimelineStateMesSetImpl,
    copyEpistemicsIgnoreTxImpl,
    copyOnWriteForkedChildrenTxImpl,
    copySegmentRowsIntoBranchTxImpl,
    copySwipesAndMetaIgnoreTxImpl,
    deleteSwipeImpl,
    detectContiguousSplice,
    findExistingCowEdgeOnBranchImpl,
    findParentBranchByMainChatImpl,
    getDescendantBranchIdsImpl,
    getEffectiveBranchMessagesMapImpl,
    getEffectiveBranchMessagesMetaMapImpl,
    getEffectiveExtractionLogImpl,
    getEffectiveSwipeAtImpl,
    getMaxValidFromTickForBranchImpl,
    getStaleHashCandidateSetImpl,
    hasBranchImpl,
    hasExtractionLogImpl,
    hasInheritedRowsAtTurnSwipeImpl,
    hasOwnRowsAtTurnSwipeImpl,
    hasTimelineStateAtMesImpl,
    hasTurnStateImpl,
    inferForkMesIdFromHashesImpl,
    materializeInheritedRowsOntoBranchTxImpl,
    mintCowIdImpl,
    pruneBranchBeyondHeadTxImpl,
    recordCowLineageImpl,
    remapReferencesInBranchesTxImpl,
    resolveTimelineImpl,
    rewindToMessageImpl,
    setActiveSwipeImpl,
    shiftBranchMesIdsDownTxImpl,
    spliceBranchMessagesTxImpl,
    spliceMessagesImpl,
    syncBranchMessagesInputTxImpl,
    syncBranchStateImpl,
    wouldCreateParentCycleImpl,
} from './episodic-ledger/lineage.mjs';
import {
    addManualEdgeImpl,
    deleteEdgeImpl,
    markEdgesConsolidatedImpl,
    normalizeManualKnownByListImpl,
    recordThreadEventImpl,
    recordTurnDeltaImpl,
    resolveBranchVisibleEdgeImpl,
    restoreSupersededEdgeImpl,
    supersedeEdgeImpl,
    updateEdgeImpl,
} from './episodic-ledger/mutations.mjs';
import {
    collectDirectorExclusionKeysImpl,
    collectTimelineEdgesAndSupersessionsImpl,
    computeExtractedTurnCoverageImpl,
    computeTimelineSummaryImpl,
    deriveActiveNarrativeClockImpl,
    getActiveEdgesImpl,
    getExtractedTurnCoverageImpl,
    getFtsCountForExprImpl,
    getFtsRowidsForExprImpl,
    getLatestStoryTimeLabelImpl,
    getNarrativeClockImpl,
    getSegmentExpiryBucketImpl,
    getSegmentMetaImpl,
    getSegmentRestrictedHoldersImpl,
    getStatsImpl,
    getSupersededAndExpiredEdgesImpl,
    hasPinnedTimelineEdgesImpl,
    isRowOnTimelineImpl,
    loadActiveEpistemicsMapForEdgeIdsImpl,
    queryEpisodicMemoryImpl,
    queryFilteredFtsFallbackImpl,
    queryRelatedActiveEdgesImpl,
    resolveAuthorizedTurnForEdgeImpl,
} from './episodic-ledger/query.mjs';
import {
    initSchemaImpl,
    prepareStatementsImpl,
    REQUIRED_LEDGER_TABLES_V2,
    validateSchemaBeforePragmasImpl,
} from './episodic-ledger/schema.mjs';

export {
    computeDefaultSalience,
    computeMessageFingerprint,
    computeTurnContentSha256,
    deriveBranchId,
    deriveChatLedgerKey,
    detectContiguousSplice,
    EDGE_KINDS,
    EDGE_ORIGINS,
    EPISTEMIC_STATES,
    escapePromptTokens,
    escapeStMacros,
    fnv1a64Hex,
    LEDGER_SCHEMA_VERSION,
    MAX_EXTRACTED_MES_IDS,
    OPAQUE_UNAVAILABLE_TURN_MESSAGE,
    stripReasoningBlocks,
    stripStBranchSuffix,
    SUPERSESSION_REASONS,
    THREAD_STATUSES,
    VISIBILITIES,
};

export class EpisodicLedger {
    /**
     * @param {object} opts
     * @param {string} opts.dbPath Path to the per-chat SQLite ledger (must be outside Markdown vaults)
     * @param {boolean} [opts.readOnly=false] Open without mkdir, WAL, DDL, or writes
     */
    constructor({ dbPath, readOnly = false } = {}) {
        if (!dbPath || typeof dbPath !== 'string' || !dbPath.trim()) {
            throw new Error('EpisodicLedger requires a valid dbPath.');
        }
        const rawDb = dbPath.trim();
        this.dbPath = rawDb === ':memory:' ? ':memory:' : path.resolve(rawDb);
        this.readOnly = Boolean(readOnly);
        this.isImmutableReadOnly = false;
        this.db = null;
        this._stmts = null;
        this._dynStmtCache = new Map();
        this._inTx = false;
        this._mutationSeq = 0;
        this._segmentMutationSeq = 0;
        this._telemetryCache = new Map();
        this._segmentMetaCache = new Map();
        this._edgeEmbCache = new Map();
        this._cowLineageByBranch = new Map();
        this._hasEdgeTemporalCols = true;
        this._hasEdgeOriginCol = true;
        this._hasEdgePinnedCol = true;
        this._hasLogClockCols = true;
        this._hasFtsEventTimeCol = true;
        this._hasBranchChatIdCol = true;
        this._hasBranchScopeKeyCol = true;
        this._hasBranchDetachedCol = true;
        this._hasEdgeEmbeddingsTable = false;
        this._edgesFtsBm25Weights = EDGES_FTS_BM25_WEIGHTS_V3;
    }

    _detectSchemaCapabilities(db) {
        const branchCols = new Set(db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name));
        const edgeCols = new Set(db.prepare(`PRAGMA table_info(edges)`).all().map(r => r.name));
        const logCols = new Set(db.prepare(`PRAGMA table_info(extraction_log)`).all().map(r => r.name));
        const ftsCols = new Set(db.prepare(`PRAGMA table_info(edges_fts)`).all().map(r => r.name));
        const embTable = db.prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'edge_embeddings' LIMIT 1`,
        ).get();
        this._hasBranchChatIdCol = branchCols.has('chat_id');
        this._hasBranchScopeKeyCol = branchCols.has('scope_key');
        this._hasBranchDetachedCol = branchCols.has('lineage_detached');
        this._hasEdgeTemporalCols = (
            edgeCols.has('event_time_label')
            && edgeCols.has('time_epoch')
            && edgeCols.has('story_day')
            && edgeCols.has('event_day')
        );
        this._hasEdgeOriginCol = edgeCols.has('origin');
        this._hasEdgePinnedCol = edgeCols.has('is_pinned');
        this._hasLogClockCols = logCols.has('time_epoch') && logCols.has('story_day');
        this._hasFtsEventTimeCol = ftsCols.has('event_time_label');
        this._hasEdgeEmbeddingsTable = Boolean(embTable);
        this._edgesFtsBm25Weights = this._hasFtsEventTimeCol
            ? EDGES_FTS_BM25_WEIGHTS_V3
            : EDGES_FTS_BM25_WEIGHTS_V2;
    }

    async open({ readOnly = this.readOnly } = {}) {
        const effectiveReadOnly = Boolean(readOnly);
        if (this.db) {
            if (this.readOnly && !effectiveReadOnly) {
                throw new Error('EpisodicLedger is already open in readOnly mode; close() before reopening read-write.');
            }
            return this;
        }
        this.readOnly = effectiveReadOnly;
        this.isImmutableReadOnly = false;

        if (effectiveReadOnly) {
            if (!existsSync(this.dbPath)) {
                const err = new Error(`EpisodicLedger file does not exist: ${this.dbPath}`);
                err.code = 'ENOENT';
                throw err;
            }
            let db = null;
            try {
                db = await openDatabase(this.dbPath, { readOnly: true });
                db.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get();
            } catch (err) {
                if (db) {
                    try { db.close(); } catch { /* ignore */ }
                    db = null;
                }
                if (!isReadOnlyCantOpenError(err)) {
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
                    db.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get();
                    this.isImmutableReadOnly = true;
                } catch (immErr) {
                    try { db.close(); } catch { /* ignore */ }
                    throw immErr;
                }
            }

            try {
                const tables = new Set(
                    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name),
                );
                for (const req of REQUIRED_LEDGER_TABLES_V2) {
                    if (!tables.has(req)) {
                        throw new Error(
                            `Invalid or incompatible EpisodicLedger schema in readOnly mode: missing required table '${req}'.`,
                        );
                    }
                }
                const verRow = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get();
                if (verRow?.value !== LEDGER_SCHEMA_VERSION && verRow?.value !== '2') {
                    throw new Error(
                        `Incompatible EpisodicLedger schema_version '${verRow?.value ?? 'missing'}' in readOnly mode (expected '${LEDGER_SCHEMA_VERSION}' or '2').`,
                    );
                }
                const branchCols = new Set(db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name));
                const baseBranchCols = [
                    'branch_id',
                    'main_chat',
                    'chat_name',
                    'parent_branch_id',
                    'fork_mes_id',
                    'head_mes_id',
                    'current_tick',
                    'created_at',
                    'updated_at',
                ];
                for (const reqCol of baseBranchCols) {
                    if (!branchCols.has(reqCol)) {
                        throw new Error(
                            `Incompatible EpisodicLedger schema in readOnly mode: branches table missing required column '${reqCol}'.`,
                        );
                    }
                }
                if (
                    verRow?.value === LEDGER_SCHEMA_VERSION
                    && (!branchCols.has('chat_id') || !branchCols.has('scope_key') || !branchCols.has('lineage_detached'))
                ) {
                    throw new Error(
                        'Incompatible EpisodicLedger schema in readOnly mode: branches table missing chat_id/scope_key/lineage_detached columns.',
                    );
                }
            } catch (valErr) {
                try { db.close(); } catch { /* ignore */ }
                throw valErr;
            }

            this.db = db;
            this._detectSchemaCapabilities(db);
            this._prepareStatements();
            this._dynStmtCache.clear();
            this._mutationSeq = 0;
            this._segmentMutationSeq = 0;
            this._telemetryCache.clear();
            this._segmentMetaCache.clear();
            this._edgeEmbCache.clear();
            return this;
        }

        if (this.dbPath !== ':memory:') {
            await mkdir(path.dirname(this.dbPath), { recursive: true });
        }
        this.db = await openDatabase(this.dbPath);
        try {
            // Validate existing non-empty DB schema BEFORE PRAGMA journal_mode = WAL so
            // incompatible foreign DBs (e.g. Vault Index in 'delete' journal_mode) stay byte-untouched!
            this._validateSchemaBeforePragmas();
            this.db.exec(`
                PRAGMA synchronous = NORMAL;
                PRAGMA journal_mode = WAL;
                PRAGMA foreign_keys = ON;
                PRAGMA busy_timeout = 5000;
            `);
            this._initSchema();
            this._detectSchemaCapabilities(this.db);
            this._prepareStatements();
        } catch (err) {
            try { this.db.close(); } catch { /* ignore */ }
            this.db = null;
            this._stmts = null;
            throw err;
        }
        this._dynStmtCache.clear();
        this._mutationSeq = 0;
        this._segmentMutationSeq = 0;
        this._telemetryCache.clear();
        this._segmentMetaCache.clear();
        this._edgeEmbCache.clear();
        this._cowLineageByBranch.clear();
        return this;
    }

    close() {
        if (!this.db) return;
        try {
            this.db.close();
        } finally {
            this.db = null;
            this._stmts = null;
            this._dynStmtCache.clear();
            this._inTx = false;
            this.isImmutableReadOnly = false;
            this._telemetryCache.clear();
            this._segmentMetaCache.clear();
            this._edgeEmbCache.clear();
            this._cowLineageByBranch.clear();
        }
    }

    _getCachedStmt(sql) {
        let stmt = this._dynStmtCache.get(sql);
        if (!stmt) {
            if (this._dynStmtCache.size >= 64) {
                this._dynStmtCache.clear();
            }
            stmt = this.db.prepare(sql);
            this._dynStmtCache.set(sql, stmt);
        }
        return stmt;
    }

    _assertOpen() {
        if (!this.db || !this._stmts) {
            throw new Error('EpisodicLedger is not open. Call await ledger.open() first.');
        }
    }

    _assertWritable(methodName = 'mutation') {
        this._assertOpen();
        if (this.readOnly) {
            throw new Error(`EpisodicLedger is open in readOnly mode; '${methodName}' is not permitted.`);
        }
    }

    _markMutated({ swipeOnly = false } = {}) {
        this._mutationSeq += 1;
        this._telemetryCache.clear();
        if (!swipeOnly) {
            this._segmentMutationSeq += 1;
            this._segmentMetaCache.clear();
            this._edgeEmbCache.clear();
        }
    }

    runInTransaction(fn) {
        this._assertWritable('runInTransaction');
        if (typeof fn !== 'function') {
            throw new Error('runInTransaction requires a callback function.');
        }
        return this._runInTransaction(fn);
    }

    _runInTransaction(fn) {
        if (this._inTx) return fn();
        this._inTx = true;
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const res = fn();
            this.db.exec('COMMIT');
            return res;
        } catch (err) {
            try {
                this.db.exec('ROLLBACK');
            } catch {
                // Ignore rollback error if already rolled back.
            }
            throw err;
        } finally {
            this._inTx = false;
        }
    }

    _validateSchemaBeforePragmas(...args) {
        return validateSchemaBeforePragmasImpl.call(this, ...args);
    }

    _initSchema(...args) {
        return initSchemaImpl.call(this, ...args);
    }

    _prepareStatements(...args) {
        return prepareStatementsImpl.call(this, ...args);
    }

    _computeVisibleEntityDf(...args) {
        return computeVisibleEntityDfImpl.call(this, ...args);
    }

    _mintCowId(...args) {
        return mintCowIdImpl.call(this, ...args);
    }

    _getDescendantBranchIds(...args) {
        return getDescendantBranchIdsImpl.call(this, ...args);
    }

    _assertNoParentCycle(...args) {
        return assertNoParentCycleImpl.call(this, ...args);
    }

    _wouldCreateParentCycle(...args) {
        return wouldCreateParentCycleImpl.call(this, ...args);
    }

    _findParentBranchByMainChat(...args) {
        return findParentBranchByMainChatImpl.call(this, ...args);
    }

    _getEffectiveSwipeAt(...args) {
        return getEffectiveSwipeAtImpl.call(this, ...args);
    }

    _getEffectiveBranchMessagesMetaMap(...args) {
        return getEffectiveBranchMessagesMetaMapImpl.call(this, ...args);
    }

    _getEffectiveBranchMessagesMap(...args) {
        return getEffectiveBranchMessagesMapImpl.call(this, ...args);
    }

    _getStaleHashCandidateSet(...args) {
        return getStaleHashCandidateSetImpl.call(this, ...args);
    }

    _hasTimelineStateAtMes(...args) {
        return hasTimelineStateAtMesImpl.call(this, ...args);
    }

    _collectTimelineStateMesSet(...args) {
        return collectTimelineStateMesSetImpl.call(this, ...args);
    }

    _recordCowLineage(...args) {
        return recordCowLineageImpl.call(this, ...args);
    }

    _findExistingCowEdgeOnBranch(...args) {
        return findExistingCowEdgeOnBranchImpl.call(this, ...args);
    }

    _collectEffectiveBranchMessagesMapUpTo(...args) {
        return collectEffectiveBranchMessagesMapUpToImpl.call(this, ...args);
    }

    _syncBranchMessagesInputTx(...args) {
        return syncBranchMessagesInputTxImpl.call(this, ...args);
    }

    _inferForkMesIdFromHashes(...args) {
        return inferForkMesIdFromHashesImpl.call(this, ...args);
    }

    _copySegmentRowsIntoBranchTx(...args) {
        return copySegmentRowsIntoBranchTxImpl.call(this, ...args);
    }

    _copyEpistemicsIgnoreTx(...args) {
        return copyEpistemicsIgnoreTxImpl.call(this, ...args);
    }

    _copySwipesAndMetaIgnoreTx(...args) {
        return copySwipesAndMetaIgnoreTxImpl.call(this, ...args);
    }

    _remapReferencesInBranchesTx(...args) {
        return remapReferencesInBranchesTxImpl.call(this, ...args);
    }

    _copyOnWriteForkedChildrenTx(...args) {
        return copyOnWriteForkedChildrenTxImpl.call(this, ...args);
    }

    _materializeInheritedRowsOntoBranchTx(...args) {
        return materializeInheritedRowsOntoBranchTxImpl.call(this, ...args);
    }

    _getMaxValidFromTickForBranch(...args) {
        return getMaxValidFromTickForBranchImpl.call(this, ...args);
    }

    _shiftBranchMesIdsDownTx(...args) {
        return shiftBranchMesIdsDownTxImpl.call(this, ...args);
    }

    _pruneBranchBeyondHeadTx(...args) {
        return pruneBranchBeyondHeadTxImpl.call(this, ...args);
    }

    _spliceBranchMessagesTx(...args) {
        return spliceBranchMessagesTxImpl.call(this, ...args);
    }

    _clearTurnExtractedRowsRangeTx(...args) {
        return clearTurnExtractedRowsRangeTxImpl.call(this, ...args);
    }

    _applyMonotonicAlignmentTx(...args) {
        return applyMonotonicAlignmentTxImpl.call(this, ...args);
    }

    syncBranchState(...args) {
        return syncBranchStateImpl.call(this, ...args);
    }

    spliceMessages(...args) {
        return spliceMessagesImpl.call(this, ...args);
    }

    deleteSwipe(...args) {
        return deleteSwipeImpl.call(this, ...args);
    }

    setActiveSwipe(...args) {
        return setActiveSwipeImpl.call(this, ...args);
    }

    rewindToMessage(...args) {
        return rewindToMessageImpl.call(this, ...args);
    }

    resolveTimeline(...args) {
        return resolveTimelineImpl.call(this, ...args);
    }

    _getEffectiveExtractionLog(...args) {
        return getEffectiveExtractionLogImpl.call(this, ...args);
    }

    _hasOwnRowsAtTurnSwipe(...args) {
        return hasOwnRowsAtTurnSwipeImpl.call(this, ...args);
    }

    _hasInheritedRowsAtTurnSwipe(...args) {
        return hasInheritedRowsAtTurnSwipeImpl.call(this, ...args);
    }

    hasBranch(...args) {
        return hasBranchImpl.call(this, ...args);
    }

    hasTurnState(...args) {
        return hasTurnStateImpl.call(this, ...args);
    }

    hasExtractionLog(...args) {
        return hasExtractionLogImpl.call(this, ...args);
    }

    recordTurnDelta(...args) {
        return recordTurnDeltaImpl.call(this, ...args);
    }

    supersedeEdge(...args) {
        return supersedeEdgeImpl.call(this, ...args);
    }

    _normalizeManualKnownByList(...args) {
        return normalizeManualKnownByListImpl.call(this, ...args);
    }

    _resolveBranchVisibleEdge(...args) {
        return resolveBranchVisibleEdgeImpl.call(this, ...args);
    }

    addManualEdge(...args) {
        return addManualEdgeImpl.call(this, ...args);
    }

    updateEdge(...args) {
        return updateEdgeImpl.call(this, ...args);
    }

    restoreSupersededEdge(...args) {
        return restoreSupersededEdgeImpl.call(this, ...args);
    }

    deleteEdge(...args) {
        return deleteEdgeImpl.call(this, ...args);
    }

    recordThreadEvent(...args) {
        return recordThreadEventImpl.call(this, ...args);
    }

    markEdgesConsolidated(...args) {
        return markEdgesConsolidatedImpl.call(this, ...args);
    }

    _hasPinnedTimelineEdges(...args) {
        return hasPinnedTimelineEdgesImpl.call(this, ...args);
    }

    _isRowOnTimeline(...args) {
        return isRowOnTimelineImpl.call(this, ...args);
    }

    _loadActiveEpistemicsMapForEdgeIds(...args) {
        return loadActiveEpistemicsMapForEdgeIdsImpl.call(this, ...args);
    }

    _collectTimelineEdgesAndSupersessions(...args) {
        return collectTimelineEdgesAndSupersessionsImpl.call(this, ...args);
    }

    _getFtsCountForExpr(...args) {
        return getFtsCountForExprImpl.call(this, ...args);
    }

    _getFtsRowidsForExpr(...args) {
        return getFtsRowidsForExprImpl.call(this, ...args);
    }

    _getSegmentExpiryBucket(...args) {
        return getSegmentExpiryBucketImpl.call(this, ...args);
    }

    _getSegmentRestrictedHolders(...args) {
        return getSegmentRestrictedHoldersImpl.call(this, ...args);
    }

    _getSegmentMeta(...args) {
        return getSegmentMetaImpl.call(this, ...args);
    }

    _computeTimelineSummary(...args) {
        return computeTimelineSummaryImpl.call(this, ...args);
    }

    _queryFilteredFtsFallback(...args) {
        return queryFilteredFtsFallbackImpl.call(this, ...args);
    }

    getActiveEdges(...args) {
        return getActiveEdgesImpl.call(this, ...args);
    }

    getSupersededAndExpiredEdges(...args) {
        return getSupersededAndExpiredEdgesImpl.call(this, ...args);
    }

    _deriveActiveNarrativeClock(...args) {
        return deriveActiveNarrativeClockImpl.call(this, ...args);
    }

    getNarrativeClock(...args) {
        return getNarrativeClockImpl.call(this, ...args);
    }

    getLatestStoryTimeLabel(...args) {
        return getLatestStoryTimeLabelImpl.call(this, ...args);
    }

    collectDirectorExclusionKeys(...args) {
        return collectDirectorExclusionKeysImpl.call(this, ...args);
    }

    queryEpisodicMemory(...args) {
        return queryEpisodicMemoryImpl.call(this, ...args);
    }

    queryRelatedActiveEdges(opts = {}) {
        return queryRelatedActiveEdgesImpl.call(this, opts);
    }

    _computeExtractedTurnCoverage(...args) {
        return computeExtractedTurnCoverageImpl.call(this, ...args);
    }

    getExtractedTurnCoverage(...args) {
        return getExtractedTurnCoverageImpl.call(this, ...args);
    }

    getStats(...args) {
        return getStatsImpl.call(this, ...args);
    }

    resolveAuthorizedTurnForEdge(...args) {
        return resolveAuthorizedTurnForEdgeImpl.call(this, ...args);
    }

    hasMatchingEmbeddings(modelId, dim = null) {
        this._assertOpen();
        if (!this._hasEdgeEmbeddingsTable) return false;
        const cleanModel = String(modelId ?? '').trim();
        if (!cleanModel) return false;
        const safeDim = dim === null || dim === undefined || dim === 0 ? 0 : Number(dim);
        if (safeDim > 0 && Number.isInteger(safeDim) && this._stmts.hasEdgeEmbeddingForModelDim) {
            return Boolean(this._stmts.hasEdgeEmbeddingForModelDim.get(cleanModel, safeDim));
        }
        return Boolean(this._stmts.hasEdgeEmbeddingForModel?.get(cleanModel));
    }

    getUnembeddedEdges({ modelId, dim = null, limit = 128 } = {}) {
        this._assertOpen();
        if (!this._hasEdgeEmbeddingsTable) return [];
        const cleanModel = String(modelId ?? '').trim();
        if (!cleanModel) return [];
        const safeLimit = Math.max(1, Math.min(512, Math.floor(Number(limit) || 128)));
        const safeDim = dim === null || dim === undefined || dim === 0 ? 0 : Number(dim);
        if (safeDim > 0 && Number.isInteger(safeDim) && this._stmts.getUnembeddedEdgesByModelDim) {
            return this._stmts.getUnembeddedEdgesByModelDim.all(cleanModel, safeDim, safeLimit);
        }
        return this._stmts.getUnembeddedEdgesByModel?.all(cleanModel, safeLimit) ?? [];
    }

    upsertEdgeEmbeddings(entries = []) {
        this._assertWritable('upsertEdgeEmbeddings');
        if (!this._hasEdgeEmbeddingsTable || !this._stmts.upsertEdgeEmbeddingIfExists) return 0;
        if (!Array.isArray(entries) || entries.length === 0) return 0;
        let written = 0;
        this._runInTransaction(() => {
            for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                if (!entry || typeof entry !== 'object') continue;
                const edgeId = String(entry.edgeId ?? entry.edge_id ?? '').trim();
                const modelId = String(entry.modelId ?? entry.model_id ?? '').trim();
                const dim = Number(entry.dim);
                const vec = entry.vec ?? entry.embedding;
                const rawBlob = entry.blob ?? entry.embedding_i8 ?? null;
                if (!edgeId || !modelId || !Number.isInteger(dim) || dim <= 0) continue;
                let buf = null;
                if (rawBlob instanceof Uint8Array || Buffer.isBuffer(rawBlob)) {
                    const hdr = inspectVectorBlobHeader(rawBlob);
                    if (!hdr || hdr.dim !== dim) continue;
                    buf = rawBlob;
                } else if (vec && vec.length === dim) {
                    buf = float32ToBuffer(vec);
                }
                if (!buf || buf.byteLength === 0) continue;
                const info = this._stmts.upsertEdgeEmbeddingIfExists.run(edgeId, modelId, dim, buf, edgeId);
                if (info?.changes > 0) written += 1;
            }
        });
        if (written > 0) {
            this._markMutated();
        }
        return written;
    }

    async backfillEmbeddings(embedder, { batchSize = 32, priority = 'low', limit = 256 } = {}) {
        if (
            !this.db
            || !this._stmts
            || this.readOnly
            || !this._hasEdgeEmbeddingsTable
            || !embedder
            || embedder.mode === 'lexical'
            || typeof embedder.embedBatch !== 'function'
        ) {
            return { embedded: 0, skipped: true };
        }
        const modelId = String(embedder.id ?? '').trim();
        let dim = Number(embedder.dim ?? embedder.profile?.mrlDim ?? embedder.profile?.nativeDim ?? 0);
        if (!modelId || !Number.isFinite(dim) || dim < 0) {
            return { embedded: 0, skipped: true };
        }
        dim = Math.trunc(dim);
        const pending = this.getUnembeddedEdges({ modelId, dim: dim > 0 ? dim : null, limit });
        if (pending.length === 0) {
            return { embedded: 0, skipped: false };
        }
        const safeBatch = Math.max(1, Math.min(64, Math.floor(Number(batchSize) || 32)));
        let embedded = 0;
        for (let offset = 0; offset < pending.length; offset += safeBatch) {
            if (!this.db || !this._stmts || this.readOnly) break;
            const batch = pending.slice(offset, offset + safeBatch);
            const texts = batch.map(e => `${e.subject_raw ? `${e.subject_raw}: ` : ''}${e.fact_text}`);
            const titles = batch.map(e => e.subject_raw ?? '');
            const vecs = await embedder.embedBatch(texts, {
                role: 'document',
                priority: priority === 'high' ? 'high' : 'low',
                titles,
            });
            if (!this.db || !this._stmts || this.readOnly) break;
            const toWrite = [];
            for (let i = 0; i < batch.length; i++) {
                const v = vecs?.[i];
                if (!v || !v.length) continue;
                if (dim <= 0) dim = v.length;
                if (v.length !== dim) continue;
                toWrite.push({ edgeId: batch[i].edge_id, modelId, dim, vec: v });
            }
            if (toWrite.length > 0) {
                embedded += this.upsertEdgeEmbeddings(toWrite);
            }
        }
        return { embedded, skipped: false };
    }
}

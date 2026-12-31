/**
 * RavenVault Server Plugin episodic ledger lifecycle, branch sync, edit-seq, and verification service.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { buildCausalChainsMap as buildCausalChainsMapCore } from '../core/episodic-extractor.mjs';
import {
    deriveBranchId,
    deriveChatLedgerKey,
    EpisodicLedger,
    escapeStMacros,
} from '../core/episodic-ledger.mjs';
import { normalizeLookupKey } from '../core/markdown-parser.mjs';
import { ensureLegacyStorageMigrated, RUNTIME_CAPABILITIES } from '../core/runtime.mjs';
import {
    branchPruneEpochKey,
    createStalePrunedBranchError,
    MAX_BRANCH_PRUNE_EPOCH_ENTRIES,
    MAX_BRANCH_PRUNE_HISTORY_EVENTS,
    MAX_TURN_SLOT_EDIT_ENTRIES,
    TRUTH_EPISTEMIC_STATE_SET,
} from '../context.mjs';
import {
    assertPathUnderRoot,
    getUserEpisodicRoot,
    normalizeMetaRelPath,
    parseOptionalActiveSwipes,
    parseOptionalIntArg,
    parseOptionalMessageHashes,
    parseOptionalNullableString,
    statRegularFileOrNull,
    validateNotePath,
} from './path-guard.mjs';

export function createEpisodicService(ctx) {
    const {
        openLedgers,
        pendingLedgerOpens,
        ledgerOpenLocks,
        branchPruneHistory,
        preparedMissingLedgerBranches,
        branchConsolidationEpochs,
        activeConsolidationControllers,
        turnSlotEditStates,
        counters,
        activeEdgeBackfills,
        withResourceLocks,
        evictIdleLedgersIfNeeded,
        acquireLedgerEntryLease,
        withLedgerOpenLock,
        drainAndCloseLedgerEntry,
        abortInFlightConsolidations,
        clearBranchPruneEpochsForDb,
    } = ctx;

    function assertEpisodicRuntimeSupported() {
        if (!RUNTIME_CAPABILITIES.episodicLedger) {
            const err = new Error(
                'Episodic Chat Memory requires self-hosted SillyTavern (Node.js v22.5+); browser/NimoFramework Service Workers are ephemeral.',
            );
            err.statusCode = 501;
            throw err;
        }
    }

    function getBranchPruneEpoch(dbPath, branchId) {
        return branchPruneHistory.get(branchPruneEpochKey(dbPath, branchId))?.currentEpoch ?? 0;
    }

    function getBranchConsolidationEpoch(dbPath, branchId) {
        return branchConsolidationEpochs.get(branchPruneEpochKey(dbPath, branchId)) ?? 0;
    }

    function isPruneEpochStaleForTarget(dbPath, branchId, expectedPruneEpoch, targetMesId) {
        if (expectedPruneEpoch === null || expectedPruneEpoch === undefined) {
            return false;
        }
        const state = branchPruneHistory.get(branchPruneEpochKey(dbPath, branchId));
        const currentEpoch = state?.currentEpoch ?? 0;
        if (expectedPruneEpoch === currentEpoch) {
            return false;
        }
        if (expectedPruneEpoch > currentEpoch) {
            return true;
        }
        const events = state?.events;
        if (!Array.isArray(events) || events.length === 0) {
            return true;
        }
        if (events[0].epoch > expectedPruneEpoch + 1) {
            return true;
        }
        const safeTargetMesId = Number.isInteger(targetMesId) && targetMesId >= 0 ? targetMesId : 0;
        for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            if (ev.epoch > expectedPruneEpoch && safeTargetMesId >= ev.minInvalidatedMesId) {
                return true;
            }
        }
        return false;
    }

    function markBranchPreparedWithoutDb(dbPath, branchId, targetMesId = 0, targetSwipeId = 0) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const prev = preparedMissingLedgerBranches.get(key);
        const state = prev || { preparedSeqBySlot: new Map(), invalidations: [] };
        const safeMes = Number.isInteger(targetMesId) && targetMesId >= 0 ? targetMesId : 0;
        const safeSwipe = Number.isInteger(targetSwipeId) && targetSwipeId >= 0 ? targetSwipeId : 0;
        state.preparedSeqBySlot.set(`${safeMes}:${safeSwipe}`, ++counters.missingDbEventSeq);
        if (state.preparedSeqBySlot.size > 64) {
            const oldestSlot = state.preparedSeqBySlot.keys().next().value;
            if (oldestSlot !== undefined) state.preparedSeqBySlot.delete(oldestSlot);
        }
        preparedMissingLedgerBranches.delete(key);
        preparedMissingLedgerBranches.set(key, state);
        while (preparedMissingLedgerBranches.size > MAX_BRANCH_PRUNE_EPOCH_ENTRIES) {
            const oldestKey = preparedMissingLedgerBranches.keys().next().value;
            if (oldestKey === undefined) break;
            preparedMissingLedgerBranches.delete(oldestKey);
        }
    }

    function invalidateMissingDbPreparedBranch(dbPath, branchId, minInvalidatedMesId = 0) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const state = preparedMissingLedgerBranches.get(key);
        if (!state) return;
        const safeMin = Number.isInteger(minInvalidatedMesId) && minInvalidatedMesId > 0 ? minInvalidatedMesId : 0;
        state.invalidations.push({ seq: ++counters.missingDbEventSeq, minInvalidatedMesId: safeMin });
        if (state.invalidations.length > MAX_BRANCH_PRUNE_HISTORY_EVENTS) {
            state.invalidations.splice(0, state.invalidations.length - MAX_BRANCH_PRUNE_HISTORY_EVENTS);
        }
    }

    function isMissingDbFinalizeStale(dbPath, branchId, targetMesId, targetSwipeId = 0) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const state = preparedMissingLedgerBranches.get(key);
        if (!state) {
            return true;
        }
        const safeTarget = Number.isInteger(targetMesId) && targetMesId >= 0 ? targetMesId : 0;
        const safeSwipe = Number.isInteger(targetSwipeId) && targetSwipeId >= 0 ? targetSwipeId : 0;
        const slotPrepSeq = state.preparedSeqBySlot.get(`${safeTarget}:${safeSwipe}`);
        if (slotPrepSeq === undefined) {
            return true;
        }
        for (let i = 0; i < state.invalidations.length; i++) {
            const ev = state.invalidations[i];
            if (ev.seq > slotPrepSeq && safeTarget >= ev.minInvalidatedMesId) {
                return true;
            }
        }
        return false;
    }

    function turnSlotEditKey(dbPath, branchId, mesId, swipeId) {
        return `${dbPath}::${branchId}::${mesId}::${swipeId}`;
    }

    function evictIdleTurnSlotEditStatesIfNeeded(excludeKey = '') {
        if (turnSlotEditStates.size <= MAX_TURN_SLOT_EDIT_ENTRIES) return;
        for (const [key, state] of turnSlotEditStates.entries()) {
            if (turnSlotEditStates.size <= MAX_TURN_SLOT_EDIT_ENTRIES) break;
            if (key === excludeKey || state.controllers.size > 0) continue;
            turnSlotEditStates.delete(key);
        }
    }

    function getOrCreateTurnSlotEditState(slotKey) {
        let state = turnSlotEditStates.get(slotKey);
        if (state) {
            turnSlotEditStates.delete(slotKey);
            turnSlotEditStates.set(slotKey, state);
            return state;
        }
        state = {
            latestEditSeq: 0,
            committedSeq: 0,
            controllers: new Set(),
        };
        turnSlotEditStates.set(slotKey, state);
        evictIdleTurnSlotEditStatesIfNeeded(slotKey);
        return state;
    }

    function createSupersededEditAbortError() {
        const err = new Error('Episodic edit extraction superseded by a newer edit on the same turn slot.');
        err.name = 'AbortError';
        err.code = 'RV_SUPERSEDED_BY_NEWER_EDIT';
        return err;
    }

    function abortSupersededTurnSlotControllers(state, newerSeq) {
        if (!state || state.controllers.size === 0) return;
        for (const handle of state.controllers) {
            if (handle.seq < newerSeq) {
                handle.superseded = true;
                if (!handle.ctrl.signal.aborted) {
                    handle.ctrl.abort(createSupersededEditAbortError());
                }
            }
        }
    }

    function abortOverlappingBatchControllersOnEdit(dbPath, branchId, editedMesId, newerSeq) {
        if (!Number.isInteger(editedMesId) || editedMesId < 0) return;
        const prefix = `${dbPath}::${branchId}::`;
        for (const [key, state] of turnSlotEditStates.entries()) {
            if (!key.startsWith(prefix) || state.controllers.size === 0) continue;
            for (const handle of state.controllers) {
                if (
                    handle.seq < newerSeq
                    && Number.isInteger(handle.startMesId)
                    && Number.isInteger(handle.endMesId)
                    && handle.startMesId <= editedMesId
                    && editedMesId <= handle.endMesId
                ) {
                    handle.superseded = true;
                    if (!handle.ctrl.signal.aborted) {
                        handle.ctrl.abort(createSupersededEditAbortError());
                    }
                }
            }
        }
    }

    function hasAnySlotEditedInRangeSince(dbPath, branchId, startMesId, endMesId, snapshotSeq) {
        if (
            !Number.isInteger(startMesId)
            || !Number.isInteger(endMesId)
            || startMesId < 0
            || endMesId < startMesId
            || !Number.isInteger(snapshotSeq)
            || snapshotSeq < 0
        ) {
            return false;
        }
        const prefix = `${dbPath}::${branchId}::`;
        for (const [key, state] of turnSlotEditStates.entries()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            const sep = rest.indexOf('::');
            const slotMes = sep >= 0 ? Number(rest.slice(0, sep)) : NaN;
            if (!Number.isInteger(slotMes) || slotMes < startMesId || slotMes > endMesId) continue;
            if (state.latestEditSeq > snapshotSeq || state.committedSeq > snapshotSeq) {
                return true;
            }
        }
        return false;
    }

    function beginTurnSlotExtraction(
        dbPath,
        branchId,
        mesId,
        swipeId,
        { isEdit = false, reqSignal = null, batchStartMesId = null } = {},
    ) {
        const slotKey = turnSlotEditKey(dbPath, branchId, mesId, swipeId);
        const state = getOrCreateTurnSlotEditState(slotKey);
        const rangeStartMesId = (
            !isEdit
            && Number.isInteger(batchStartMesId)
            && batchStartMesId >= 0
            && batchStartMesId < mesId
        )
            ? batchStartMesId
            : mesId;
        let mySeq;
        if (isEdit) {
            mySeq = ++counters.turnSlotEditCounter;
            state.latestEditSeq = mySeq;
            abortSupersededTurnSlotControllers(state, mySeq);
            abortOverlappingBatchControllersOnEdit(dbPath, branchId, mesId, mySeq);
        } else {
            mySeq = Math.max(counters.turnSlotEditCounter, state.latestEditSeq, state.committedSeq);
        }

        const ctrl = new AbortController();
        const handle = {
            ctrl,
            seq: mySeq,
            isEdit: Boolean(isEdit),
            startMesId: rangeStartMesId,
            endMesId: mesId,
            superseded: false,
        };
        state.controllers.add(handle);

        const onReqAbort = () => {
            if (!ctrl.signal.aborted) {
                const abortErr = new Error('Episodic extraction aborted by client.');
                abortErr.name = 'AbortError';
                ctrl.abort(abortErr);
            }
        };
        if (reqSignal?.aborted) {
            onReqAbort();
        } else if (reqSignal && typeof reqSignal.addEventListener === 'function') {
            reqSignal.addEventListener('abort', onReqAbort, { once: true });
        }

        const isSuperseded = () => {
            if (handle.superseded) return true;
            const cur = turnSlotEditStates.get(slotKey);
            if (cur && (cur.latestEditSeq > mySeq || cur.committedSeq > mySeq)) {
                return true;
            }
            if (!isEdit && rangeStartMesId < mesId) {
                return hasAnySlotEditedInRangeSince(dbPath, branchId, rangeStartMesId, mesId, mySeq);
            }
            return false;
        };

        const markCommitted = () => {
            const cur = getOrCreateTurnSlotEditState(slotKey);
            if (isEdit && mySeq > cur.committedSeq) {
                cur.committedSeq = mySeq;
            }
            if (isEdit && mySeq > cur.latestEditSeq) {
                cur.latestEditSeq = mySeq;
            }
        };

        const unregister = () => {
            if (reqSignal && typeof reqSignal.removeEventListener === 'function') {
                reqSignal.removeEventListener('abort', onReqAbort);
            }
            const cur = turnSlotEditStates.get(slotKey);
            if (cur) {
                cur.controllers.delete(handle);
                evictIdleTurnSlotEditStatesIfNeeded();
            }
        };

        return { mySeq, handle, signal: ctrl.signal, isSuperseded, markCommitted, unregister };
    }

    function allocatePreparedTurnSlotEditSeq(dbPath, branchId, mesId, swipeId) {
        if (!Number.isInteger(mesId) || mesId < 0 || !Number.isInteger(swipeId) || swipeId < 0) {
            return ++counters.turnSlotEditCounter;
        }
        const slotKey = turnSlotEditKey(dbPath, branchId, mesId, swipeId);
        const state = getOrCreateTurnSlotEditState(slotKey);
        const seq = ++counters.turnSlotEditCounter;
        state.latestEditSeq = seq;
        abortSupersededTurnSlotControllers(state, seq);
        abortOverlappingBatchControllersOnEdit(dbPath, branchId, mesId, seq);
        return seq;
    }

    function isTurnSlotEditSeqSuperseded(dbPath, branchId, mesId, swipeId, expectedEditSeq) {
        if (!Number.isInteger(expectedEditSeq) || expectedEditSeq <= 0) return false;
        const curSlot = turnSlotEditStates.get(turnSlotEditKey(dbPath, branchId, mesId, swipeId));
        if (!curSlot) return false;
        return expectedEditSeq < curSlot.committedSeq || expectedEditSeq < curSlot.latestEditSeq;
    }

    function recordCommittedTurnSlotEdit(dbPath, branchId, mesId, swipeId, explicitEditSeq = null) {
        const slotKey = turnSlotEditKey(dbPath, branchId, mesId, swipeId);
        const state = getOrCreateTurnSlotEditState(slotKey);
        const hasExplicit = Number.isInteger(explicitEditSeq) && explicitEditSeq > 0;
        const seq = hasExplicit
            ? explicitEditSeq
            : ++counters.turnSlotEditCounter;
        if (seq < state.committedSeq || (hasExplicit && seq < state.latestEditSeq)) {
            return { superseded: true, committedSeq: state.committedSeq };
        }
        state.committedSeq = seq;
        if (seq > state.latestEditSeq) {
            state.latestEditSeq = seq;
        }
        abortSupersededTurnSlotControllers(state, seq);
        abortOverlappingBatchControllersOnEdit(dbPath, branchId, mesId, seq);
        return { superseded: false, committedSeq: seq };
    }

    function bumpBranchConsolidationEpoch(dbPath, branchId) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const next = (branchConsolidationEpochs.get(key) ?? 0) + 1;
        branchConsolidationEpochs.delete(key);
        branchConsolidationEpochs.set(key, next);
        while (branchConsolidationEpochs.size > MAX_BRANCH_PRUNE_EPOCH_ENTRIES) {
            const oldestKey = branchConsolidationEpochs.keys().next().value;
            if (oldestKey === undefined) break;
            branchConsolidationEpochs.delete(oldestKey);
        }
        abortInFlightConsolidations(dbPath, branchId);
        return next;
    }

    function bumpBranchPruneEpoch(dbPath, branchId, minInvalidatedMesId = 0) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const safeMinMesId = Number.isInteger(minInvalidatedMesId) && minInvalidatedMesId > 0
            ? minInvalidatedMesId
            : 0;
        const prev = branchPruneHistory.get(key);
        const nextEpoch = (prev?.currentEpoch ?? 0) + 1;
        const events = prev
            ? [...prev.events, { epoch: nextEpoch, minInvalidatedMesId: safeMinMesId }]
            : [{ epoch: nextEpoch, minInvalidatedMesId: safeMinMesId }];
        if (events.length > MAX_BRANCH_PRUNE_HISTORY_EVENTS) {
            events.splice(0, events.length - MAX_BRANCH_PRUNE_HISTORY_EVENTS);
        }
        // Delete + set refreshes insertion order for O(1) LRU capping (M13).
        branchPruneHistory.delete(key);
        branchPruneHistory.set(key, { currentEpoch: nextEpoch, events });
        while (branchPruneHistory.size > MAX_BRANCH_PRUNE_EPOCH_ENTRIES) {
            const oldestKey = branchPruneHistory.keys().next().value;
            if (oldestKey === undefined) break;
            branchPruneHistory.delete(oldestKey);
        }
        bumpBranchConsolidationEpoch(dbPath, branchId);
        return nextEpoch;
    }

    function haveEffectiveSwipesChanged(beforeSwipes, afterSwipes) {
        if (!(beforeSwipes instanceof Map) || !(afterSwipes instanceof Map)) return false;
        for (const [mesId, prevSwipe] of beforeSwipes.entries()) {
            if ((afterSwipes.get(mesId) ?? 0) !== (prevSwipe ?? 0)) return true;
        }
        for (const [mesId, nextSwipe] of afterSwipes.entries()) {
            if ((beforeSwipes.get(mesId) ?? 0) !== (nextSwipe ?? 0)) return true;
        }
        return false;
    }

    function ledgerHasPriorTurnSwipeState(ledger, branchId, mesId, swipeId) {
        if (!ledger || mesId < 0 || swipeId < 0) return false;
        const timeline = ledger.resolveTimeline(branchId);
        if (!timeline?.exists) return false;
        if (ledger.hasExtractionLog({ branchId, mesId, swipeId })) {
            return true;
        }
        const existingEdges = ledger.getActiveEdges({
            branchId,
            headMesId: mesId,
            activeSwipes: { [mesId]: swipeId },
            includeSuperseded: true,
            includeExpired: true,
        });
        if (Array.isArray(existingEdges) && existingEdges.some(
            e => Number(e?.sourceMesId ?? e?.source_mes_id ?? -1) === mesId
                && Number(e?.sourceSwipeId ?? e?.source_swipe_id ?? 0) === swipeId,
        )) {
            return true;
        }
        if (ledger.db && typeof ledger.db.prepare === 'function') {
            const segments = Array.isArray(timeline.segments) && timeline.segments.length > 0
                ? timeline.segments
                : [{ branchId, maxMesId: Number.MAX_SAFE_INTEGER }];
            const checkSql = ledger.db.prepare(`
                SELECT 1 AS hit FROM edge_supersessions
                 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                UNION ALL
                SELECT 1 AS hit FROM edge_thread_events
                 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                UNION ALL
                SELECT 1 AS hit FROM edge_epistemics
                 WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?
                LIMIT 1
            `);
            for (const seg of segments) {
                const segBranch = seg?.branchId;
                const segMax = Number.isFinite(Number(seg?.maxMesId)) ? Number(seg.maxMesId) : Number.MAX_SAFE_INTEGER;
                if (!segBranch || mesId > segMax) continue;
                if (checkSql.get(segBranch, mesId, swipeId, segBranch, mesId, swipeId, segBranch, mesId, swipeId)) {
                    return true;
                }
            }
        }
        return false;
    }

    function stripSecretConsolidationPlanFields(prepared) {
        if (!prepared || typeof prepared !== 'object') return prepared;
        const safePlans = Array.isArray(prepared.plans)
            ? prepared.plans.map(plan => {
                if (!plan || typeof plan !== 'object') return plan;
                const { secretOnlyPageKeys: _secretOnlyPageKeys, ...publicPlan } = plan;
                return publicPlan;
            })
            : [];
        const { secretOnlyPageKeys: _topSecretOnlyPageKeys, ...rest } = prepared;
        return { ...rest, plans: safePlans };
    }

    function assertZeroStage3ConsolidationDrift(stage1Prepared, stage3Prepared) {
        if (!stage1Prepared || !stage3Prepared) {
            throw createStalePrunedBranchError();
        }
        const plans1 = Array.isArray(stage1Prepared.plans) ? stage1Prepared.plans : [];
        const plans3 = Array.isArray(stage3Prepared.plans) ? stage3Prepared.plans : [];
        if (plans1.length !== plans3.length) {
            throw createStalePrunedBranchError();
        }
        const plan3ByRel = new Map();
        for (const p3 of plans3) {
            plan3ByRel.set(normalizeMetaRelPath(p3.relPath), p3);
        }
        const entriesMatch = (listA, listB) => {
            const a = Array.isArray(listA) ? listA : [];
            const b = Array.isArray(listB) ? listB : [];
            if (a.length !== b.length) return false;
            const bById = new Map(b.map(e => [String(e?.edgeId ?? ''), e]));
            if (bById.size !== b.length) return false;
            for (const ea of a) {
                const id = String(ea?.edgeId ?? '');
                const eb = bById.get(id);
                if (!eb || ea.visibility !== eb.visibility || ea.factText !== eb.factText) {
                    return false;
                }
            }
            return true;
        };
        for (const p1 of plans1) {
            const rel = normalizeMetaRelPath(p1.relPath);
            const p3 = plan3ByRel.get(rel);
            if (!p3) {
                throw createStalePrunedBranchError();
            }
            if (
                String(p1.fileSha256 ?? '').toLowerCase() !== String(p3.fileSha256 ?? '').toLowerCase()
                || p1.visibility !== p3.visibility
                || p1.protectionMode !== p3.protectionMode
                || Boolean(p1.needsLlm) !== Boolean(p3.needsLlm)
                || !entriesMatch(p1.historicalEntries, p3.historicalEntries)
                || !entriesMatch(p1.enduringEntries, p3.enduringEntries)
            ) {
                throw createStalePrunedBranchError();
            }
        }

        const contra1 = Array.isArray(stage1Prepared.contradictions) ? stage1Prepared.contradictions : [];
        const contra3 = Array.isArray(stage3Prepared.contradictions) ? stage3Prepared.contradictions : [];
        if (contra1.length !== contra3.length) {
            throw createStalePrunedBranchError();
        }
        const contra3ByOlder = new Map(contra3.map(c => [String(c?.olderEdgeId ?? ''), String(c?.newerEdgeId ?? '')]));
        if (contra3ByOlder.size !== contra3.length) {
            throw createStalePrunedBranchError();
        }
        for (const c1 of contra1) {
            const olderId = String(c1?.olderEdgeId ?? '');
            const newerId = String(c1?.newerEdgeId ?? '');
            if (contra3ByOlder.get(olderId) !== newerId) {
                throw createStalePrunedBranchError();
            }
        }

        const arch1 = Array.isArray(stage1Prepared.alreadyArchivedByRelPath) ? stage1Prepared.alreadyArchivedByRelPath : [];
        const arch3 = Array.isArray(stage3Prepared.alreadyArchivedByRelPath) ? stage3Prepared.alreadyArchivedByRelPath : [];
        if (arch1.length !== arch3.length) {
            throw createStalePrunedBranchError();
        }
        const arch3ByRel = new Map(
            arch3.map(item => [normalizeMetaRelPath(item?.relPath), new Set(item?.edgeIds || [])]),
        );
        for (const item1 of arch1) {
            const rel = normalizeMetaRelPath(item1?.relPath);
            const set3 = arch3ByRel.get(rel);
            const ids1 = Array.isArray(item1?.edgeIds) ? item1.edgeIds : [];
            if (!set3 || ids1.length !== set3.size || ids1.some(id => !set3.has(id))) {
                throw createStalePrunedBranchError();
            }
        }
    }

    function registerActiveConsolidationController(dbPath, branchId, reqSignal) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const ctrl = new AbortController();
        const handle = { ctrl, abortedByPrune: false };
        let bucket = activeConsolidationControllers.get(key);
        if (!bucket) {
            bucket = new Set();
            activeConsolidationControllers.set(key, bucket);
        }
        bucket.add(handle);

        const onReqAbort = () => {
            if (!ctrl.signal.aborted) {
                const abortErr = new Error('Memory consolidation aborted.');
                abortErr.name = 'AbortError';
                ctrl.abort(abortErr);
            }
        };
        if (reqSignal?.aborted) {
            onReqAbort();
        } else if (reqSignal && typeof reqSignal.addEventListener === 'function') {
            reqSignal.addEventListener('abort', onReqAbort, { once: true });
        }

        const unregister = () => {
            if (reqSignal && typeof reqSignal.removeEventListener === 'function') {
                reqSignal.removeEventListener('abort', onReqAbort);
            }
            const cur = activeConsolidationControllers.get(key);
            if (cur) {
                cur.delete(handle);
                if (cur.size === 0) {
                    activeConsolidationControllers.delete(key);
                }
            }
        };

        return { handle, signal: ctrl.signal, unregister };
    }

    function stripTurnReasoningForClearCheck(rawText) {
        let text = String(rawText ?? '');
        text = text.replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/g, '');
        text = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
        text = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '');
        return text.replace(/\r\n/g, '\n').trim();
    }

    function isSkippableTurnForClear(chatMessages, targetMesId = null, targetSwipeId = null) {
        if (!Array.isArray(chatMessages)) return false;
        const resolvedMesId = targetMesId !== null && targetMesId !== undefined
            ? targetMesId
            : chatMessages.length - 1;
        if (resolvedMesId < 0 || resolvedMesId >= chatMessages.length) {
            return true;
        }
        const targetMsg = chatMessages[resolvedMesId];
        if (!targetMsg || typeof targetMsg !== 'object' || targetMsg.is_system === true) {
            return true;
        }
        const msgActiveSwipeId = Number.isInteger(targetMsg.swipe_id) && targetMsg.swipe_id >= 0
            ? targetMsg.swipe_id
            : 0;
        const resolvedSwipeId = targetSwipeId !== null && targetSwipeId !== undefined
            ? targetSwipeId
            : msgActiveSwipeId;
        const requestsDifferentSwipe = targetSwipeId !== null && targetSwipeId !== undefined && resolvedSwipeId !== msgActiveSwipeId;
        const hasTargetSwipeEntry = Array.isArray(targetMsg.swipes)
            && typeof targetMsg.swipes[resolvedSwipeId] === 'string';
        if (requestsDifferentSwipe && !hasTargetSwipeEntry) {
            return true;
        }
        const rawTargetText = requestsDifferentSwipe
            ? targetMsg.swipes[resolvedSwipeId]
            : (typeof targetMsg.mes === 'string'
                ? targetMsg.mes
                : (hasTargetSwipeEntry ? targetMsg.swipes[resolvedSwipeId] : ''));
        const cleaned = stripTurnReasoningForClearCheck(rawTargetText);
        return !cleaned || !/[\p{L}\p{N}]/u.test(cleaned);
    }

    function extractSingleTargetMessageHash(messageHashes, targetMesId) {
        if (
            !Array.isArray(messageHashes)
            || !Number.isInteger(targetMesId)
            || targetMesId < 0
            || targetMesId >= messageHashes.length
        ) {
            return undefined;
        }
        const clean = String(messageHashes[targetMesId] ?? '').trim();
        return clean || undefined;
    }

    function seedMissingBranchMessagesOnly(ledger, branchId, messageHashes) {
        if (!Array.isArray(messageHashes) || messageHashes.length === 0) return;
        if (!ledger || typeof ledger.syncBranchState !== 'function') return;
        const timeline = typeof ledger.resolveTimeline === 'function'
            ? ledger.resolveTimeline(branchId)
            : null;
        if (!timeline || !timeline.exists || timeline.headMesId < 0) return;
        const current = typeof ledger._getEffectiveBranchMessagesMap === 'function'
            ? ledger._getEffectiveBranchMessagesMap(branchId)
            : new Map();
        const maxIdx = Math.min(messageHashes.length - 1, timeline.headMesId);
        if (maxIdx < 0) return;
        let hasMissing = false;
        const missingOnly = new Array(maxIdx + 1).fill('');
        for (let i = 0; i <= maxIdx; i++) {
            const incoming = String(messageHashes[i] ?? '').trim();
            if (!incoming) continue;
            const existing = String(current.get(i) ?? '').trim();
            if (!existing) {
                missingOnly[i] = incoming;
                hasMissing = true;
            }
        }
        if (!hasMissing) return;
        ledger.syncBranchState({
            branchId,
            messageHashes: missingOnly,
            pruneBeyondHead: false,
            swipeOnly: true,
        });
    }

    function syncTargetAndMissingBranchMessages(ledger, branchId, messageHashes, targetMesId) {
        if (!Array.isArray(messageHashes) || messageHashes.length === 0) return;
        if (!ledger || typeof ledger.syncBranchState !== 'function') return;
        const timeline = typeof ledger.resolveTimeline === 'function'
            ? ledger.resolveTimeline(branchId)
            : null;
        if (!timeline || !timeline.exists || timeline.headMesId < 0) return;
        const current = typeof ledger._getEffectiveBranchMessagesMap === 'function'
            ? ledger._getEffectiveBranchMessagesMap(branchId)
            : new Map();
        const maxIdx = Math.min(messageHashes.length - 1, timeline.headMesId);
        if (maxIdx < 0) return;
        let hasUpdate = false;
        const sparseUpdates = new Array(maxIdx + 1).fill('');
        for (let i = 0; i <= maxIdx; i++) {
            const incoming = String(messageHashes[i] ?? '').trim();
            if (!incoming) continue;
            const existing = String(current.get(i) ?? '').trim();
            if (i === targetMesId) {
                if (existing !== incoming) {
                    sparseUpdates[i] = incoming;
                    hasUpdate = true;
                }
            } else if (!existing) {
                sparseUpdates[i] = incoming;
                hasUpdate = true;
            }
        }
        if (!hasUpdate) return;
        ledger.syncBranchState({
            branchId,
            messageHashes: sparseUpdates,
            pruneBeyondHead: false,
            swipeOnly: true,
        });
    }

    function resolveReadOnlyParentFallback(ledger, resolved, parentBranchId) {
        if (parentBranchId && ledger.resolveTimeline(parentBranchId).exists) {
            return parentBranchId;
        }
        if (!resolved.mainChat || !ledger) return null;
        if (typeof ledger._findParentBranchByMainChat === 'function') {
            const parentRow = ledger._findParentBranchByMainChat(
                resolved.branchId,
                resolved.scopeKey || '',
                resolved.mainChat,
            );
            if (parentRow?.branch_id && parentRow.branch_id !== resolved.branchId) {
                return parentRow.branch_id;
            }
        } else if (ledger.db) {
            const branchCols = new Set(
                ledger.db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name),
            );
            const hasChatId = branchCols.has('chat_id');
            const hasScopeKey = branchCols.has('scope_key');
            const hasDetached = branchCols.has('lineage_detached');
            const matchClauses = hasChatId
                ? `(chat_id = ? OR main_chat = ? OR branch_id = ?)`
                : `(main_chat = ? OR branch_id = ?)`;
            const matchArgs = hasChatId
                ? [resolved.mainChat, resolved.mainChat, resolved.mainChat]
                : [resolved.mainChat, resolved.mainChat];
            const scopeKey = resolved.scopeKey || '';
            const scopeClause = hasScopeKey
                ? `AND (? = '' OR scope_key = '' OR scope_key = ?)`
                : '';
            const scopeArgs = hasScopeKey ? [scopeKey, scopeKey] : [];
            const detachedClause = hasDetached ? `AND lineage_detached = 0` : '';
            const rootRow = ledger.db.prepare(`
                SELECT branch_id FROM branches
                 WHERE ${matchClauses}
                   ${scopeClause}
                   AND parent_branch_id IS NULL
                   ${detachedClause}
                 ORDER BY created_at ASC
                 LIMIT 1
            `).get(...matchArgs, ...scopeArgs);
            if (rootRow?.branch_id && rootRow.branch_id !== resolved.branchId) {
                return rootRow.branch_id;
            }
        }
        return null;
    }

    function readPriorActiveEdgesReadOnly(ledger, resolved, {
        provisionalMesId,
        provisionalTick,
        parentBranchId = null,
        forkMesId = null,
        parsedActiveSwipes = null,
        messageHashes = null,
    } = {}) {
        const timeline = ledger.resolveTimeline(resolved.branchId);
        if (provisionalMesId <= 0) {
            return { timeline, activeEdges: [], fallbackParentId: null, inheritedCap: -1 };
        }
        if (timeline.exists) {
            const activeEdges = ledger.getActiveEdges({
                branchId: resolved.branchId,
                headMesId: provisionalMesId - 1,
                currentTick: provisionalTick,
                ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
            }) || [];
            return { timeline, activeEdges, fallbackParentId: null, inheritedCap: -1 };
        }
        const fallbackParentId = resolveReadOnlyParentFallback(ledger, resolved, parentBranchId);
        if (!fallbackParentId) {
            return { timeline, activeEdges: [], fallbackParentId: null, inheritedCap: -1 };
        }
        let effectiveFork = forkMesId;
        if (
            effectiveFork === null
            && Array.isArray(messageHashes)
            && typeof ledger._inferForkMesIdFromHashes === 'function'
        ) {
            effectiveFork = ledger._inferForkMesIdFromHashes(fallbackParentId, messageHashes);
        }
        const inheritedCap = effectiveFork !== null && effectiveFork >= 0
            ? Math.min(provisionalMesId - 1, effectiveFork)
            : provisionalMesId - 1;
        const activeEdges = inheritedCap >= 0
            ? (ledger.getActiveEdges({
                branchId: fallbackParentId,
                headMesId: inheritedCap,
                currentTick: provisionalTick,
                ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
            }) || [])
            : [];
        return { timeline, activeEdges, fallbackParentId, inheritedCap };
    }

    function ensureLedgerBranchMessagesSynced(ledger, branchId, messageHashes) {
        if (!Array.isArray(messageHashes) || messageHashes.length === 0) return;
        if (!ledger || typeof ledger.syncBranchState !== 'function') return;
        if (typeof ledger._getEffectiveBranchMessagesMap === 'function') {
            const timeline = typeof ledger.resolveTimeline === 'function'
                ? ledger.resolveTimeline(branchId)
                : null;
            const current = ledger._getEffectiveBranchMessagesMap(branchId);
            let matches = !timeline || !timeline.exists || timeline.headMesId >= messageHashes.length - 1;
            if (matches) {
                for (let i = 0; i < messageHashes.length; i++) {
                    const h = String(messageHashes[i] ?? '').trim();
                    if (!h) continue;
                    if (current.get(i) !== h) {
                        matches = false;
                        break;
                    }
                }
            }
            if (matches) return;
            const nextHead = timeline && timeline.exists
                ? Math.max(timeline.headMesId, messageHashes.length - 1)
                : messageHashes.length - 1;
            ledger.syncBranchState({
                branchId,
                headMesId: nextHead,
                messageHashes,
                pruneBeyondHead: false,
                swipeOnly: false,
            });
            return;
        }
        ledger.syncBranchState({
            branchId,
            messageHashes,
            pruneBeyondHead: false,
            swipeOnly: false,
        });
    }

    function buildCausalChainsMap(authorizedEdges, targetEdgeIds, { maxDepth = 6, escapeMacros = false } = {}) {
        const fmt = escapeMacros ? val => escapeStMacros(val ?? '') : val => String(val ?? '');
        const delegated = buildCausalChainsMapCore(authorizedEdges, targetEdgeIds, {
            maxDepth,
            escapeMacros,
        });
        if (delegated && typeof delegated === 'object' && Array.isArray(authorizedEdges) && authorizedEdges.length > 0) {
            const edgeById = new Map();
            for (const edge of authorizedEdges) {
                if (!edge || typeof edge !== 'object') continue;
                const id = String(edge.edgeId ?? edge.edge_id ?? '').trim();
                if (id) edgeById.set(id, edge);
            }
            for (const entry of Object.values(delegated)) {
                if (!entry || !Array.isArray(entry.chain)) continue;
                entry.chain = entry.chain.map(item => {
                    const src = edgeById.get(item?.edgeId);
                    if (!src) return item;
                    const fb = Boolean(src.isFalseBelief);
                    return {
                        ...item,
                        eventTimeLabel: fb ? '' : fmt(item.eventTimeLabel ?? src.eventTimeLabel ?? src.event_time_label ?? ''),
                        timeEpoch: (fb && src.visibility !== 'public') ? 0 : (item.timeEpoch ?? src.timeEpoch ?? src.time_epoch ?? 0),
                        storyDay: (fb && src.visibility !== 'public') ? 0 : (item.storyDay ?? src.storyDay ?? src.story_day ?? 0),
                        eventDay: fb ? null : (item.eventDay !== undefined ? item.eventDay : (src.eventDay ?? src.event_day ?? null)),
                    };
                });
            }
        }
        return delegated;
    }

    function buildEpistemicSafeCausalPool(queryResult) {
        const byId = new Map();
        const addSanitized = edge => {
            if (!edge || typeof edge !== 'object' || !edge.edgeId) return;
            if (byId.has(edge.edgeId)) return;
            // Never allow false_belief views of non-public edges into causal chain topology!
            if (edge.isFalseBelief && edge.visibility !== 'public') return;
            byId.set(edge.edgeId, edge);
        };
        for (const hit of (queryResult?.hits ?? [])) addSanitized(hit);
        for (const thread of (queryResult?.openThreads ?? [])) addSanitized(thread);
        return [...byId.values()];
    }

    function buildEmptyEpisodicQueryResult(branchId, { headMesId = -1, currentTick = 0 } = {}) {
        return {
            injectedPrompt: '',
            hits: [],
            openThreads: [],
            causalChains: {},
            tokenEstimate: 0,
            latencyMs: 0,
            gatedOut: true,
            telemetry: {
                branchId,
                headMesId: headMesId !== null && headMesId !== undefined ? headMesId : -1,
                currentTick: currentTick !== null && currentTick !== undefined ? currentTick : 0,
                narrativeClock: { timeEpoch: 0, storyDay: 0 },
                activeEdgeCount: 0,
                supersededCount: 0,
                openThreadCount: 0,
                falseBeliefCount: 0,
                filteredSecretCount: 0,
            },
        };
    }

    async function resolveLedgerPaths(req, rawCtx = {}, { createDir = true } = {}) {
        assertEpisodicRuntimeSupported();
        if (!rawCtx || typeof rawCtx !== 'object' || Array.isArray(rawCtx)) {
            const err = new Error('Episodic lineage context must be an object.');
            err.statusCode = 400;
            throw err;
        }
        const scopeKey = parseOptionalNullableString(rawCtx.scopeKey, 'scopeKey').trim();
        if (scopeKey && (/[\x00-\x1f\x7f]/.test(scopeKey) || scopeKey.length > 256)) {
            const err = new Error('Invalid scopeKey: control characters are not allowed and max length is 256.');
            err.statusCode = 400;
            throw err;
        }
        const mainChat = parseOptionalNullableString(rawCtx.mainChat, 'mainChat').trim();
        const chatId = parseOptionalNullableString(rawCtx.chatId, 'chatId').trim();
        const chatIntegrity = parseOptionalNullableString(rawCtx.chatIntegrity, 'chatIntegrity').trim();
        const chatName = parseOptionalNullableString(rawCtx.chatName, 'chatName').trim();
        const explicitBranchId = parseOptionalNullableString(rawCtx.branchId, 'branchId').trim();
        if (explicitBranchId && (/[\x00-\x1f\x7f]/.test(explicitBranchId) || explicitBranchId.length > 128)) {
            const err = new Error('Invalid branchId: control characters are not allowed and max length is 128.');
            err.statusCode = 400;
            throw err;
        }

        await ensureLegacyStorageMigrated(req, { indexes: false, episodic: true });
        const episodicRoot = getUserEpisodicRoot(req);
        if (createDir) {
            await mkdir(episodicRoot, { recursive: true });
        }
        const ledgerKey = deriveChatLedgerKey({ scopeKey, mainChat, chatId, chatIntegrity });
        const branchId = explicitBranchId || deriveBranchId({ chatIntegrity, chatId });
        const dbPath = await assertPathUnderRoot(episodicRoot, path.join(episodicRoot, `${ledgerKey}.sqlite`));
        return {
            ledgerKey,
            branchId,
            dbPath,
            scopeKey,
            mainChat,
            chatId,
            chatIntegrity,
            chatName,
        };
    }

    function isLedgerEntryInodeCurrent(entry, st) {
        return Boolean(
            entry
            && st
            && entry.dev === st.dev
            && entry.ino === st.ino,
        );
    }

    async function acquireLedger(req, rawCtx = {}, { createDir = true, requireExisting = false, readOnly = false } = {}) {
        const resolved = await resolveLedgerPaths(req, rawCtx, { createDir: createDir && !requireExisting && !readOnly });
        const cacheKey = resolved.dbPath;
        const initialStat = await statRegularFileOrNull(cacheKey);

        if (!ledgerOpenLocks.has(cacheKey) && openLedgers.has(cacheKey)) {
            const entry = openLedgers.get(cacheKey);
            if (isLedgerEntryInodeCurrent(entry, initialStat)) {
                return { ledger: entry.ledger, resolved, release: acquireLedgerEntryLease(entry) };
            }
        } else if ((requireExisting || readOnly) && !openLedgers.has(cacheKey) && !initialStat) {
            return { missing: true, resolved };
        }

        return withLedgerOpenLock(cacheKey, async () => {
            const pendingExisting = pendingLedgerOpens.get(cacheKey);
            if (pendingExisting) {
                await pendingExisting.catch(() => null);
            }

            let currentStat = await statRegularFileOrNull(cacheKey);
            const existing = openLedgers.get(cacheKey);
            if (existing) {
                if (isLedgerEntryInodeCurrent(existing, currentStat)) {
                    return { ledger: existing.ledger, resolved, release: acquireLedgerEntryLease(existing) };
                }
                openLedgers.delete(cacheKey);
                clearBranchPruneEpochsForDb(cacheKey);
                await drainAndCloseLedgerEntry(existing);
                currentStat = await statRegularFileOrNull(cacheKey);
            }

            if ((requireExisting || readOnly) && !currentStat) {
                return { missing: true, resolved };
            }

            if (readOnly) {
                const roLedger = new EpisodicLedger({ dbPath: resolved.dbPath, readOnly: true });
                try {
                    await roLedger.open({ readOnly: true });
                } catch (err) {
                    try {
                        roLedger.close();
                    } catch {
                        // Ignore close errors after failed read-only open.
                    }
                    if (err?.code === 'ENOENT') {
                        return { missing: true, resolved };
                    }
                    throw err;
                }
                let released = false;
                return {
                    ledger: roLedger,
                    resolved,
                    release: () => {
                        if (released) return;
                        released = true;
                        try {
                            roLedger.close();
                        } catch {
                            // Ignore close errors on ephemeral read-only handle.
                        }
                    },
                };
            }

            let pending = pendingLedgerOpens.get(cacheKey);
            if (!pending) {
                pending = (async () => {
                    if (createDir && !requireExisting) {
                        await mkdir(path.dirname(resolved.dbPath), { recursive: true });
                    }
                    const created = new EpisodicLedger({ dbPath: resolved.dbPath });
                    try {
                        await created.open();
                        const openedStat = await stat(resolved.dbPath);
                        const entry = {
                            ledger: created,
                            dbPath: resolved.dbPath,
                            ledgerKey: resolved.ledgerKey,
                            dev: openedStat.dev,
                            ino: openedStat.ino,
                            inFlight: 0,
                            lastUsedAt: ++counters.ledgerLruSeq,
                            drainWaiters: [],
                        };
                        openLedgers.set(cacheKey, entry);
                        evictIdleLedgersIfNeeded(cacheKey);
                        return entry;
                    } catch (err) {
                        try {
                            created.close();
                        } catch {
                            // Ignore close errors after failed open.
                        }
                        throw err;
                    }
                })().finally(() => {
                    if (pendingLedgerOpens.get(cacheKey) === pending) {
                        pendingLedgerOpens.delete(cacheKey);
                    }
                });
                pendingLedgerOpens.set(cacheKey, pending);
            }
            const entry = await pending;
            const release = acquireLedgerEntryLease(entry);
            evictIdleLedgersIfNeeded(cacheKey);
            return { ledger: entry.ledger, resolved, release };
        });
    }

    async function withLedger(req, rawCtx, fn) {
        const lease = await acquireLedger(req, rawCtx, { createDir: true, requireExisting: false });
        try {
            return await fn(lease);
        } finally {
            lease.release();
        }
    }

    async function withExistingLedger(req, rawCtx, fn, onMissing = () => null, { readOnly = false } = {}) {
        const resolved = await resolveLedgerPaths(req, rawCtx, { createDir: false });
        if (!openLedgers.has(resolved.dbPath) && !(await statRegularFileOrNull(resolved.dbPath))) {
            return onMissing(resolved);
        }
        const lease = await acquireLedger(req, rawCtx, { createDir: false, requireExisting: true, readOnly });
        if (lease.missing) {
            return onMissing(lease.resolved);
        }
        try {
            return await fn(lease);
        } finally {
            lease.release();
        }
    }

    function syncBranchStateFromBody(ledger, resolved, raw = {}, { allowPrune = false } = {}) {
        if (raw?.pruneBeyondHead !== undefined && typeof raw.pruneBeyondHead !== 'boolean') {
            const err = new Error('pruneBeyondHead must be a boolean when provided.');
            err.statusCode = 400;
            throw err;
        }
        if (raw?.swipeOnly !== undefined && typeof raw.swipeOnly !== 'boolean') {
            const err = new Error('swipeOnly must be a boolean when provided.');
            err.statusCode = 400;
            throw err;
        }
        const parentBranchIdRaw = raw?.parentBranchId;
        const parentBranchId = parentBranchIdRaw === undefined || parentBranchIdRaw === null || parentBranchIdRaw === ''
            ? null
            : parseOptionalNullableString(parentBranchIdRaw, 'parentBranchId').trim() || null;
        const forkMesId = parseOptionalIntArg(raw?.forkMesId, 'forkMesId', { min: -1 });
        const headMesId = parseOptionalIntArg(raw?.headMesId, 'headMesId', { min: -1 });
        const currentTick = parseOptionalIntArg(raw?.currentTick, 'currentTick', { min: 0 });
        const activeSwipes = parseOptionalActiveSwipes(raw?.activeSwipes, 'activeSwipes');
        const messageHashes = parseOptionalMessageHashes(raw?.messageHashes, 'messageHashes');
        const pruneBeyondHead = allowPrune && raw?.pruneBeyondHead === true;
        const swipeOnly = raw?.swipeOnly === true;

        try {
            const priorTimeline = ledger.resolveTimeline(resolved.branchId);
            const priorHashesMap = (pruneBeyondHead && priorTimeline?.exists && typeof ledger._getEffectiveBranchMessagesMap === 'function')
                ? new Map(ledger._getEffectiveBranchMessagesMap(resolved.branchId))
                : null;
            const result = ledger.syncBranchState({
                branchId: resolved.branchId,
                scopeKey: resolved.scopeKey,
                mainChat: resolved.mainChat,
                chatId: resolved.chatId,
                chatName: resolved.chatName,
                parentBranchId,
                forkMesId,
                headMesId,
                currentTick,
                activeSwipes,
                messageHashes,
                pruneBeyondHead,
                swipeOnly,
            });
            if (!pruneBeyondHead && messageHashes !== null) {
                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
            }
            if (pruneBeyondHead || result?.splicedRange !== null) {
                let minInvalidatedMesId = Number.isInteger(result?.headMesId)
                    ? Math.max(0, result.headMesId + 1)
                    : 0;
                if (result?.splicedRange && Number.isInteger(result.splicedRange.startMesId)) {
                    let spliceStart = Math.max(0, result.splicedRange.startMesId);
                    const delCount = Number.isInteger(result.splicedRange.deleteCount) && result.splicedRange.deleteCount > 0
                        ? result.splicedRange.deleteCount
                        : 1;
                    while (
                        spliceStart > 0
                        && priorHashesMap?.get(spliceStart - 1)
                        && priorHashesMap.get(spliceStart - 1) === priorHashesMap.get(spliceStart - 1 + delCount)
                    ) {
                        spliceStart -= 1;
                    }
                    minInvalidatedMesId = Math.min(minInvalidatedMesId, spliceStart);
                } else if (priorHashesMap && priorHashesMap.size > 0) {
                    while (
                        minInvalidatedMesId > 0
                        && priorHashesMap.get(minInvalidatedMesId - 1)
                        && priorHashesMap.get(minInvalidatedMesId - 1) === priorHashesMap.get(minInvalidatedMesId)
                    ) {
                        minInvalidatedMesId -= 1;
                    }
                }
                bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, minInvalidatedMesId);
            } else if (priorTimeline?.exists) {
                const afterTimeline = ledger.resolveTimeline(resolved.branchId);
                if (
                    haveEffectiveSwipesChanged(priorTimeline.effectiveSwipes, afterTimeline.effectiveSwipes)
                    || (headMesId !== null && afterTimeline.headMesId < priorTimeline.headMesId)
                ) {
                    bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                }
            }
            return result;
        } catch (err) {
            if (!Number.isInteger(err?.statusCode)) {
                err.statusCode = 400;
            }
            throw err;
        }
    }

    /**
     * Syncs branch lineage/swipes/head metadata BEFORE turn extraction or consolidation writes
     * without prematurely overwriting `branch_messages` on an already-existing branch before
     * `recordTurnDelta` runs Copy-on-Write (`_copyOnWriteForkedChildrenTx`) for forked children.
     * On a brand-new branch (`!branchExists`), `messageHashes` IS included so `_inferForkMesIdFromHashes`
     * can infer the exact fork point from parent `branch_messages`.
     */
    function syncPreWriteBranchMetadata(ledger, resolved, body = {}) {
        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
        if (branchExists) {
            if (
                body.headMesId !== undefined
                || body.activeSwipes !== undefined
                || body.parentBranchId !== undefined
                || body.forkMesId !== undefined
            ) {
                syncBranchStateFromBody(
                    ledger,
                    resolved,
                    { ...body, messageHashes: undefined },
                    { allowPrune: false },
                );
            }
            return;
        }
        if (
            body.headMesId !== undefined
            || body.activeSwipes !== undefined
            || body.parentBranchId !== undefined
            || body.forkMesId !== undefined
            || body.messageHashes !== undefined
            || Boolean(resolved.mainChat)
        ) {
            syncBranchStateFromBody(ledger, resolved, body, { allowPrune: false });
        }
    }

    /**
     * Verifies a client-supplied `prepared` consolidation payload against an authoritative
     * server-side `prepareMemoryConsolidation(...)` derivation before touching disk or SQLite.
     * Preserves HTTP `409` on concurrent disk edits while rejecting tampered plans, visibility
     * downgrades, muted-note targets, fabricated bullets, or forged contradictions with `400`/`403`.
     */
    async function verifyClientPreparedAgainstServer({
        clientPrepared,
        serverPrepared,
        vaultDir,
        branchId,
        serverDisabledRelPaths = [],
    }) {
        if (
            clientPrepared.branchId !== undefined
            && clientPrepared.branchId !== null
            && String(clientPrepared.branchId).trim() !== branchId
        ) {
            const err = new Error('prepared.branchId does not match request branchId.');
            err.statusCode = 400;
            throw err;
        }

        if (!Array.isArray(clientPrepared.plans)) {
            const err = new Error('prepared.plans must be an array.');
            err.statusCode = 400;
            throw err;
        }

        const serverDisabledSet = new Set(serverDisabledRelPaths.map(normalizeMetaRelPath));
        const serverPlanByRel = new Map();
        for (const sPlan of (serverPrepared.plans || [])) {
            serverPlanByRel.set(normalizeMetaRelPath(sPlan.relPath), sPlan);
        }
        const serverSkippedSecretRels = new Set(
            (serverPrepared.skippedSecretMismatch || []).map(m => normalizeMetaRelPath(m.targetRelPath)),
        );

        const seenClientRels = new Set();
        for (const cPlan of clientPrepared.plans) {
            if (!cPlan || typeof cPlan !== 'object' || Array.isArray(cPlan)) {
                const err = new Error('Invalid entry in prepared.plans.');
                err.statusCode = 400;
                throw err;
            }
            if (typeof cPlan.relPath !== 'string' || !cPlan.relPath.trim()) {
                const err = new Error('prepared.plans entry is missing relPath.');
                err.statusCode = 400;
                throw err;
            }
            if (typeof cPlan.fileSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(cPlan.fileSha256)) {
                const err = new Error(`Invalid or missing fileSha256 on prepared plan for '${cPlan.relPath}'.`);
                err.statusCode = 400;
                throw err;
            }

            const { cleanRel, targetAbs } = await validateNotePath(vaultDir, cPlan.relPath, { mustExist: false });
            const rel = normalizeMetaRelPath(cleanRel);
            if (seenClientRels.has(rel)) {
                const err = new Error(`Duplicate relPath '${rel}' in prepared.plans.`);
                err.statusCode = 400;
                throw err;
            }
            seenClientRels.add(rel);

            if (serverDisabledSet.has(rel)) {
                const err = new Error(`Refusing to consolidate muted vault note '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }

            const sPlan = serverPlanByRel.get(rel);
            const clientShaLower = cPlan.fileSha256.toLowerCase();

            if (!sPlan) {
                if (serverSkippedSecretRels.has(rel)) {
                    const err = new Error(`Secret visibility isolation blocked consolidation into '${rel}'.`);
                    err.statusCode = 403;
                    throw err;
                }
                let diskBuf = null;
                try {
                    diskBuf = await readFile(targetAbs);
                } catch (readErr) {
                    if (readErr?.code === 'ENOENT') {
                        const missingErr = new Error(`Planned vault note '${rel}' no longer exists on disk.`);
                        missingErr.statusCode = 409;
                        throw missingErr;
                    }
                    throw readErr;
                }
                const diskSha = createHash('sha256').update(diskBuf).digest('hex');
                if (diskSha !== clientShaLower) {
                    const conflictErr = new Error(
                        `Concurrent modification detected on '${rel}' (expected SHA-256 ${cPlan.fileSha256}, found ${diskSha}).`,
                    );
                    conflictErr.statusCode = 409;
                    throw conflictErr;
                }
                const tamperErr = new Error(`Prepared plan target '${rel}' does not match current authoritative consolidation plan.`);
                tamperErr.statusCode = 403;
                throw tamperErr;
            }

            if (sPlan.fileSha256.toLowerCase() !== clientShaLower) {
                const conflictErr = new Error(
                    `Concurrent modification detected on '${rel}' (expected SHA-256 ${cPlan.fileSha256}, found ${sPlan.fileSha256}).`,
                );
                conflictErr.statusCode = 409;
                throw conflictErr;
            }

            if (cPlan.visibility !== undefined && cPlan.visibility !== sPlan.visibility) {
                const err = new Error(`Tampered visibility in prepared plan for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
            if (cPlan.protectionMode !== undefined && cPlan.protectionMode !== sPlan.protectionMode) {
                const err = new Error(`Tampered protectionMode in prepared plan for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
            if (cPlan.needsLlm !== undefined && Boolean(cPlan.needsLlm) !== Boolean(sPlan.needsLlm)) {
                const err = new Error(`Tampered needsLlm flag in prepared plan for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }

            if (!Array.isArray(cPlan.historicalEntries)) {
                const err = new Error(`prepared.plans['${rel}'].historicalEntries must be an array.`);
                err.statusCode = 400;
                throw err;
            }
            const sHistById = new Map((sPlan.historicalEntries || []).map(e => [e.edgeId, e]));
            if (cPlan.historicalEntries.length !== sHistById.size) {
                const err = new Error(`Tampered historicalEntries count in prepared plan for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
            const seenHistIds = new Set();
            for (const ce of cPlan.historicalEntries) {
                const eid = String(ce?.edgeId ?? '').trim();
                const se = sHistById.get(eid);
                if (
                    !se
                    || seenHistIds.has(eid)
                    || (ce?.visibility !== undefined && ce.visibility !== se.visibility)
                    || (ce?.factText !== undefined && ce.factText !== se.factText)
                ) {
                    const err = new Error(`Tampered historical entry '${eid}' in prepared plan for '${rel}'.`);
                    err.statusCode = 403;
                    throw err;
                }
                seenHistIds.add(eid);
            }

            if (cPlan.enduringEntries !== undefined) {
                if (!Array.isArray(cPlan.enduringEntries)) {
                    const err = new Error(`prepared.plans['${rel}'].enduringEntries must be an array.`);
                    err.statusCode = 400;
                    throw err;
                }
                const sEndById = new Map((sPlan.enduringEntries || []).map(e => [e.edgeId, e]));
                if (cPlan.enduringEntries.length !== sEndById.size) {
                    const err = new Error(`Tampered enduringEntries count in prepared plan for '${rel}'.`);
                    err.statusCode = 403;
                    throw err;
                }
                const seenEndIds = new Set();
                for (const ce of cPlan.enduringEntries) {
                    const eid = String(ce?.edgeId ?? '').trim();
                    const se = sEndById.get(eid);
                    if (
                        !se
                        || seenEndIds.has(eid)
                        || (ce?.visibility !== undefined && ce.visibility !== se.visibility)
                        || (ce?.factText !== undefined && ce.factText !== se.factText)
                    ) {
                        const err = new Error(`Tampered enduring entry '${eid}' in prepared plan for '${rel}'.`);
                        err.statusCode = 403;
                        throw err;
                    }
                    seenEndIds.add(eid);
                }
            }
        }

        if (seenClientRels.size !== serverPlanByRel.size) {
            const staleErr = new Error('Prepared consolidation plan is stale relative to current vault/ledger state; re-run prepare.');
            staleErr.statusCode = 409;
            throw staleErr;
        }

        if (clientPrepared.contradictions !== undefined) {
            if (!Array.isArray(clientPrepared.contradictions)) {
                const err = new Error('prepared.contradictions must be an array when provided.');
                err.statusCode = 400;
                throw err;
            }
            const serverContraByOlder = new Map(
                (serverPrepared.contradictions || []).map(c => [c.olderEdgeId, c.newerEdgeId]),
            );
            const seenOlder = new Set();
            for (const cc of clientPrepared.contradictions) {
                const olderId = String(cc?.olderEdgeId ?? '').trim();
                const newerId = String(cc?.newerEdgeId ?? '').trim();
                if (!olderId || !newerId) {
                    const err = new Error('Invalid contradiction entry in prepared.contradictions.');
                    err.statusCode = 400;
                    throw err;
                }
                if (seenOlder.has(olderId)) {
                    const err = new Error(`Duplicate contradiction for '${olderId}' in prepared.contradictions.`);
                    err.statusCode = 400;
                    throw err;
                }
                seenOlder.add(olderId);
                if (serverContraByOlder.get(olderId) !== newerId) {
                    const err = new Error(`Unauthorized or forged contradiction (${olderId} -> ${newerId}) in prepared.contradictions.`);
                    err.statusCode = 403;
                    throw err;
                }
            }
        }

        if (clientPrepared.alreadyArchivedByRelPath !== undefined) {
            if (!Array.isArray(clientPrepared.alreadyArchivedByRelPath)) {
                const err = new Error('prepared.alreadyArchivedByRelPath must be an array when provided.');
                err.statusCode = 400;
                throw err;
            }
            const serverArchivedByRel = new Map(
                (serverPrepared.alreadyArchivedByRelPath || []).map(item => [
                    normalizeMetaRelPath(item.relPath),
                    new Set(item.edgeIds || []),
                ]),
            );
            for (const item of clientPrepared.alreadyArchivedByRelPath) {
                const rel = normalizeMetaRelPath(item?.relPath);
                const allowedIds = serverArchivedByRel.get(rel);
                if (!allowedIds || !Array.isArray(item?.edgeIds) || item.edgeIds.some(id => !allowedIds.has(id))) {
                    const err = new Error(`Unauthorized alreadyArchivedByRelPath entry for '${rel}'.`);
                    err.statusCode = 403;
                    throw err;
                }
            }
        }
    }

    const LEDGER_TRUTH_STATE_RANK = Object.freeze({
        direct_witness: 3,
        present_in_scene: 2,
        told_by: 1,
    });

    function compareEpistemicRowOrder(a, b, branchDepthById = null) {
        const rawMesA = a?.acquiredMesId ?? a?.acquired_mes_id;
        const rawMesB = b?.acquiredMesId ?? b?.acquired_mes_id;
        const mesA = Number.isFinite(Number(rawMesA)) ? Number(rawMesA) : 0;
        const mesB = Number.isFinite(Number(rawMesB)) ? Number(rawMesB) : 0;
        const rawTickA = a?.acquiredTick ?? a?.acquired_tick;
        const rawTickB = b?.acquiredTick ?? b?.acquired_tick;
        const tickA = rawTickA !== undefined && rawTickA !== null && Number.isFinite(Number(rawTickA))
            ? Number(rawTickA)
            : mesA;
        const tickB = rawTickB !== undefined && rawTickB !== null && Number.isFinite(Number(rawTickB))
            ? Number(rawTickB)
            : mesB;
        if (tickA !== tickB) return tickA - tickB;
        if (mesA !== mesB) return mesA - mesB;
        if (branchDepthById && typeof branchDepthById.get === 'function') {
            const branchA = a?.branchId ?? a?.branch_id ?? '';
            const branchB = b?.branchId ?? b?.branch_id ?? '';
            const depthA = branchDepthById.get(branchA) ?? 0;
            const depthB = branchDepthById.get(branchB) ?? 0;
            if (depthA !== depthB) return depthA - depthB;
        }
        const rawSwipeA = a?.acquiredSwipeId ?? a?.acquired_swipe_id;
        const rawSwipeB = b?.acquiredSwipeId ?? b?.acquired_swipe_id;
        const swipeA = Number.isFinite(Number(rawSwipeA)) ? Number(rawSwipeA) : 0;
        const swipeB = Number.isFinite(Number(rawSwipeB)) ? Number(rawSwipeB) : 0;
        return swipeA - swipeB;
    }

    /**
     * Resolves a holder's effective epistemic state chronologically (matching
     * `resolveHolderEffectiveEpistemic` in `core/episodic-ledger/epistemic.mjs`):
     * a `false_belief` holds unless superseded by a strictly later truth state (or an
     * equal-timestamp `direct_witness` row), breaking `(acquiredTick, acquiredMesId)`
     * ties by `branchDepthById` (deeper forked child branch wins).
     */
    function resolveEffectiveEpistemicState(rows, branchDepthById = null) {
        if (!Array.isArray(rows) || rows.length === 0) return '';
        let latestFb = null;
        let latestTruth = null;
        let latestTruthState = '';

        for (const row of rows) {
            const state = String(row?.epistemicState ?? row?.epistemic_state ?? '').trim().toLowerCase();
            if (state === 'false_belief') {
                if (!latestFb || compareEpistemicRowOrder(latestFb, row, branchDepthById) <= 0) {
                    latestFb = row;
                }
            } else if (TRUTH_EPISTEMIC_STATE_SET.has(state)) {
                if (!latestTruth) {
                    latestTruth = row;
                    latestTruthState = state;
                } else {
                    const cmp = compareEpistemicRowOrder(latestTruth, row, branchDepthById);
                    if (cmp < 0) {
                        latestTruth = row;
                        latestTruthState = state;
                    } else if (
                        cmp === 0
                        && (LEDGER_TRUTH_STATE_RANK[state] ?? 0) > (LEDGER_TRUTH_STATE_RANK[latestTruthState] ?? 0)
                    ) {
                        latestTruth = row;
                        latestTruthState = state;
                    }
                }
            }
        }

        if (!latestFb) return latestTruthState;
        if (!latestTruth) return 'false_belief';

        const cmp = compareEpistemicRowOrder(latestFb, latestTruth, branchDepthById);
        if (cmp < 0) return latestTruthState;
        if (cmp === 0 && latestTruthState === 'direct_witness') return latestTruthState;
        return 'false_belief';
    }

    function buildBranchDepthMap(branchDepthById, timelineSegments) {
        if (branchDepthById && typeof branchDepthById.get === 'function') {
            return branchDepthById;
        }
        if (!Array.isArray(timelineSegments) || timelineSegments.length === 0) {
            return null;
        }
        const map = new Map();
        for (let i = 0; i < timelineSegments.length; i++) {
            const seg = timelineSegments[i];
            if (seg && typeof seg.branchId === 'string' && seg.branchId) {
                map.set(seg.branchId, i);
            }
        }
        return map.size > 0 ? map : null;
    }

    /**
     * In vault-free Chat-Only mode (`knownEntities.length === 0`), derives an epistemic-safe
     * canonical entity glossary (`<= 48` names) from prior active edges so the extractor reuses
     * consistent `subject`/`object` names across turns without ever leaking unauthorized secrets.
     */
    function deriveEpistemicSafeLedgerEntities(
        priorActiveEdges = [],
        {
            characterMode = 'character',
            activeCharacter = '',
            presentCharacters = [],
            authorizedKnowerKeys = null,
            branchDepthById = null,
            timelineSegments = null,
        } = {},
    ) {
        if (!Array.isArray(priorActiveEdges) || priorActiveEdges.length === 0) return [];
        const resolvedBranchDepthById = buildBranchDepthMap(branchDepthById, timelineSegments);
        const safeMode = characterMode === 'world_narrator' ? 'world_narrator' : 'character';
        const seeds = safeMode === 'world_narrator'
            ? (Array.isArray(presentCharacters) ? presentCharacters : [])
            : (activeCharacter ? [activeCharacter] : []);
        const authorizedKeys = new Set(
            seeds.map(s => normalizeLookupKey(String(s ?? '').trim())).filter(Boolean),
        );
        if (
            authorizedKnowerKeys
            && typeof authorizedKnowerKeys !== 'string'
            && typeof authorizedKnowerKeys[Symbol.iterator] === 'function'
        ) {
            for (const rawKey of authorizedKnowerKeys) {
                const k = normalizeLookupKey(String(rawKey ?? '').trim());
                if (k) authorizedKeys.add(k);
            }
        }

        const countsByKey = new Map();
        const labelByKey = new Map();
        const recordCandidate = rawName => {
            const clean = String(rawName ?? '').trim();
            if (!clean || clean.length < 2 || clean.length > 72) return;
            const key = normalizeLookupKey(clean);
            if (!key) return;
            countsByKey.set(key, (countsByKey.get(key) ?? 0) + 1);
            if (!labelByKey.has(key)) {
                labelByKey.set(key, clean);
            }
        };

        for (const edge of priorActiveEdges) {
            if (!edge || typeof edge !== 'object') continue;
            const kind = String(edge.edgeKind ?? edge.edge_kind ?? '').trim().toLowerCase();
            if (kind === 'belief') continue;
            const vis = String(edge.visibility ?? 'public').trim().toLowerCase();
            const eps = Array.isArray(edge.epistemics) ? edge.epistemics : [];

            let hasEffectiveTruth = false;
            let hasEffectiveFalseBelief = false;
            if (authorizedKeys.size > 0 && eps.length > 0) {
                if (safeMode !== 'world_narrator') {
                    // Strict 1-on-1 `character` mode: all authorized keys belong to the single active character.
                    const charRows = [];
                    for (const ep of eps) {
                        const hKey = normalizeLookupKey(String(ep?.holderKey ?? ep?.holder_key ?? ep?.holderRaw ?? ep?.holder_raw ?? ''));
                        if (hKey && authorizedKeys.has(hKey)) {
                            charRows.push(ep);
                        }
                    }
                    const effState = resolveEffectiveEpistemicState(charRows, resolvedBranchDepthById);
                    if (TRUTH_EPISTEMIC_STATE_SET.has(effState)) {
                        hasEffectiveTruth = true;
                    } else if (effState === 'false_belief') {
                        hasEffectiveFalseBelief = true;
                    }
                } else {
                    const byHolder = new Map();
                    for (const ep of eps) {
                        const hKey = normalizeLookupKey(String(ep?.holderKey ?? ep?.holder_key ?? ep?.holderRaw ?? ep?.holder_raw ?? ''));
                        if (!hKey || !authorizedKeys.has(hKey)) continue;
                        let list = byHolder.get(hKey);
                        if (!list) {
                            list = [];
                            byHolder.set(hKey, list);
                        }
                        list.push(ep);
                    }
                    for (const holderRows of byHolder.values()) {
                        const effState = resolveEffectiveEpistemicState(holderRows, resolvedBranchDepthById);
                        if (TRUTH_EPISTEMIC_STATE_SET.has(effState)) {
                            hasEffectiveTruth = true;
                        } else if (effState === 'false_belief') {
                            hasEffectiveFalseBelief = true;
                        }
                    }
                }
            }

            if (vis === 'secret' || vis === 'scene_local') {
                if (authorizedKeys.size === 0 || !hasEffectiveTruth) continue;
            } else if (authorizedKeys.size > 0 && eps.length > 0) {
                if (hasEffectiveFalseBelief && !hasEffectiveTruth) {
                    continue;
                }
            }

            recordCandidate(edge.subjectRaw ?? edge.subject_raw ?? '');
            const objRaw = String(edge.objectRaw ?? edge.object_raw ?? '').trim();
            if (objRaw && !/^\d/.test(objRaw) && objRaw.split(/\s+/).length <= 5 && kind !== 'state') {
                recordCandidate(objRaw);
            }
        }

        return [...countsByKey.entries()]
            .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
            .slice(0, 48)
            .map(([k]) => labelByKey.get(k));
    }

    function mergeEpistemicSafeKnownEntities(vaultEntities = [], ledgerEntities = [], maxCount = 512) {
        const limit = Number.isFinite(Number(maxCount)) ? Math.max(0, Math.trunc(Number(maxCount))) : 512;
        if (limit === 0) return [];
        const lists = [vaultEntities, ledgerEntities].filter(Array.isArray);
        let hasStructured = false;
        for (const list of lists) {
            for (const item of list) {
                if (item && typeof item === 'object') {
                    hasStructured = true;
                    break;
                }
            }
            if (hasStructured) break;
        }

        const out = [];
        const seenCanonicalKeys = new Set();
        const seenAliasKeys = new Set();
        const structuredByNameKey = new Map();

        for (const list of lists) {
            for (const item of list) {
                if (item === null || item === undefined) continue;
                const isObj = typeof item === 'object';
                const cleanName = isObj ? String(item.name ?? '').trim() : String(item).trim();
                if (!cleanName) continue;
                const nameKey = normalizeLookupKey(cleanName);
                if (!nameKey) continue;

                const rawAliases = isObj && Array.isArray(item.aliases) ? item.aliases : [];

                if (hasStructured && structuredByNameKey.has(nameKey)) {
                    const existing = structuredByNameKey.get(nameKey);
                    for (const rawAlias of rawAliases) {
                        const cleanAlias = String(rawAlias ?? '').trim();
                        const aliasKey = normalizeLookupKey(cleanAlias);
                        if (!cleanAlias || !aliasKey || existing.aliasKeys.has(aliasKey)) continue;
                        existing.aliasKeys.add(aliasKey);
                        existing.record.aliases.push(cleanAlias);
                        seenAliasKeys.add(aliasKey);
                    }
                    continue;
                }

                if (seenCanonicalKeys.has(nameKey)) continue;
                if (!isObj && seenAliasKeys.has(nameKey)) continue;
                if (out.length >= limit) return out;

                seenCanonicalKeys.add(nameKey);
                if (hasStructured) {
                    const aliasKeys = new Set([nameKey]);
                    const aliases = [];
                    for (const rawAlias of rawAliases) {
                        const cleanAlias = String(rawAlias ?? '').trim();
                        const aliasKey = normalizeLookupKey(cleanAlias);
                        if (!cleanAlias || !aliasKey || aliasKeys.has(aliasKey)) continue;
                        aliasKeys.add(aliasKey);
                        aliases.push(cleanAlias);
                        seenAliasKeys.add(aliasKey);
                    }
                    const record = { name: cleanName, aliases };
                    structuredByNameKey.set(nameKey, { record, aliasKeys });
                    out.push(record);
                } else {
                    out.push(cleanName);
                }
            }
        }
        return out;
    }

    function buildBatchTargetTurnSlots({
        chatMessages = null,
        batchStartMesId = null,
        targetMesId = null,
        targetSwipeId = 0,
        parsedActiveSwipes = null,
        messageHashes = null,
    } = {}) {
        if (
            batchStartMesId === null
            || batchStartMesId === undefined
            || targetMesId === null
            || targetMesId === undefined
            || batchStartMesId >= targetMesId
        ) {
            return null;
        }
        const slots = [];
        const hasMessages = Array.isArray(chatMessages);
        for (let m = batchStartMesId; m <= targetMesId; m++) {
            if (hasMessages) {
                const msg = chatMessages[m];
                if (!msg || typeof msg !== 'object') continue;
                if (msg.is_system === true || msg.extra?.is_quiet) continue;
                if (msg.is_user === true && m !== targetMesId) continue;
            }
            const swipeFromMap = parsedActiveSwipes && Number.isInteger(parsedActiveSwipes[m]) && parsedActiveSwipes[m] >= 0
                ? parsedActiveSwipes[m]
                : null;
            const hasMsgSwipe = hasMessages && Number.isInteger(chatMessages[m]?.swipe_id) && chatMessages[m].swipe_id >= 0;
            const msgSwipe = hasMsgSwipe ? chatMessages[m].swipe_id : 0;
            const slotSwipe = m === targetMesId
                ? targetSwipeId
                : (hasMsgSwipe ? msgSwipe : (swipeFromMap !== null ? swipeFromMap : 0));
            const slotHash = extractSingleTargetMessageHash(messageHashes, m);
            slots.push({
                mesId: m,
                swipeId: slotSwipe,
                ...(slotHash ? { messageHash: slotHash } : {}),
            });
        }
        return slots.length > 1 ? slots : null;
    }

    function scheduleEdgeEmbeddingBackfill(req, rawCtx, embedder) {
        if (
            counters?.shuttingDown
            || !RUNTIME_CAPABILITIES.episodicLedger
            || !embedder
            || embedder.mode === 'lexical'
            || typeof embedder.embedBatch !== 'function'
        ) {
            return;
        }
        const modelId = String(embedder.id ?? '').trim();
        let dim = Number(embedder.dim ?? embedder.profile?.mrlDim ?? embedder.profile?.nativeDim ?? 0);
        if (!modelId || !Number.isFinite(dim) || dim < 0) return;
        dim = Math.trunc(dim);

        const rawCtxSnapshot = rawCtx && typeof rawCtx === 'object' && !Array.isArray(rawCtx)
            ? { ...rawCtx }
            : {};

        const job = { rerun: false, promise: null };
        const initKey = Symbol('edge-backfill-init');
        activeEdgeBackfills.set(initKey, job);

        const executePass = async dbPath => {
            // Step A: Short locked read-only fetch (zero handle held across async embedBatch).
            const pending = await withResourceLocks([`ledger:${dbPath}`], () => withExistingLedger(
                req,
                rawCtxSnapshot,
                ({ ledger }) => ledger.getUnembeddedEdges({ modelId, dim: dim > 0 ? dim : null, limit: 128 }),
                () => [],
                { readOnly: true },
            ));
            if (!Array.isArray(pending) || pending.length === 0 || counters?.shuttingDown) {
                return;
            }

            // Step B: Unlocked low-priority batch embed (`high` queries preempt in <5ms).
            const batchSize = 32;
            const toWrite = [];
            let resolvedDim = dim;
            for (let offset = 0; offset < pending.length; offset += batchSize) {
                if (counters?.shuttingDown) return;
                const batch = pending.slice(offset, offset + batchSize);
                const texts = batch.map(e => `${e.subject_raw ? `${e.subject_raw}: ` : ''}${e.fact_text}`);
                const titles = batch.map(e => e.subject_raw ?? '');
                const vecs = await embedder.embedBatch(texts, {
                    role: 'document',
                    priority: 'low',
                    titles,
                });
                for (let i = 0; i < batch.length; i++) {
                    const v = vecs?.[i];
                    if (!v || !v.length) continue;
                    if (resolvedDim <= 0) resolvedDim = v.length;
                    if (v.length !== resolvedDim) continue;
                    toWrite.push({ edgeId: batch[i].edge_id, modelId, dim: resolvedDim, vec: v });
                }
            }
            if (toWrite.length === 0 || counters?.shuttingDown) return;

            // Step C: Re-acquire existing ledger RW (never recreates deleted DB; checks EXISTS in SQL).
            await withResourceLocks([`ledger:${dbPath}`], () => withExistingLedger(
                req,
                rawCtxSnapshot,
                ({ ledger }) => ledger.upsertEdgeEmbeddings(toWrite),
                () => 0,
                { readOnly: false },
            ));
        };

        job.promise = (async () => {
            let dbPath = '';
            try {
                const resolvedPaths = await resolveLedgerPaths(req, rawCtxSnapshot, { createDir: false });
                dbPath = resolvedPaths?.dbPath || '';
                if (!dbPath || counters?.shuttingDown) return;

                const existingJob = activeEdgeBackfills.get(dbPath);
                if (existingJob) {
                    existingJob.rerun = true;
                    return;
                }
                activeEdgeBackfills.delete(initKey);
                activeEdgeBackfills.set(dbPath, job);

                do {
                    job.rerun = false;
                    await executePass(dbPath);
                } while (job.rerun && !counters?.shuttingDown);
            } catch {
                // Non-fatal background backfill; next extraction or query retries cleanly.
            } finally {
                if (activeEdgeBackfills.get(initKey) === job) {
                    activeEdgeBackfills.delete(initKey);
                }
                if (dbPath && activeEdgeBackfills.get(dbPath) === job) {
                    activeEdgeBackfills.delete(dbPath);
                }
            }
        })();
        return job.promise;
    }

    return {
        assertEpisodicRuntimeSupported,
        branchPruneEpochKey,
        getBranchPruneEpoch,
        getBranchConsolidationEpoch,
        isPruneEpochStaleForTarget,
        markBranchPreparedWithoutDb,
        invalidateMissingDbPreparedBranch,
        isMissingDbFinalizeStale,
        turnSlotEditKey,
        evictIdleTurnSlotEditStatesIfNeeded,
        getOrCreateTurnSlotEditState,
        createSupersededEditAbortError,
        abortSupersededTurnSlotControllers,
        abortOverlappingBatchControllersOnEdit,
        hasAnySlotEditedInRangeSince,
        beginTurnSlotExtraction,
        allocatePreparedTurnSlotEditSeq,
        isTurnSlotEditSeqSuperseded,
        recordCommittedTurnSlotEdit,
        abortInFlightConsolidations,
        clearBranchPruneEpochsForDb,
        bumpBranchConsolidationEpoch,
        bumpBranchPruneEpoch,
        haveEffectiveSwipesChanged,
        ledgerHasPriorTurnSwipeState,
        stripSecretConsolidationPlanFields,
        assertZeroStage3ConsolidationDrift,
        createStalePrunedBranchError,
        registerActiveConsolidationController,
        stripTurnReasoningForClearCheck,
        isSkippableTurnForClear,
        extractSingleTargetMessageHash,
        seedMissingBranchMessagesOnly,
        syncTargetAndMissingBranchMessages,
        resolveReadOnlyParentFallback,
        readPriorActiveEdgesReadOnly,
        ensureLedgerBranchMessagesSynced,
        buildCausalChainsMap,
        buildEpistemicSafeCausalPool,
        buildEmptyEpisodicQueryResult,
        resolveLedgerPaths,
        isLedgerEntryInodeCurrent,
        acquireLedger,
        withLedger,
        withExistingLedger,
        syncBranchStateFromBody,
        syncPreWriteBranchMetadata,
        verifyClientPreparedAgainstServer,
        deriveEpistemicSafeLedgerEntities,
        mergeEpistemicSafeKnownEntities,
        buildBatchTargetTurnSlots,
        scheduleEdgeEmbeddingBackfill,
    };
}

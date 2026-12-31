/**
 * RavenVault Episodic Ledger turn-delta recording, manual edge CRUD, supersessions, and thread events.
 */
import { randomUUID } from 'node:crypto';
import { normalizeLookupKey } from '../markdown-parser.mjs';
import {
    maxNarrativeClock,
    normalizeNarrativeClock,
    sanitizeEventDay,
    sanitizeEventTimeLabel,
} from '../temporal-anchor.mjs';
import {
    clamp,
    EDGE_KIND_SET,
    EPISTEMIC_STATE_SET,
    MAX_MANUAL_FACT_CHARS,
    MAX_MANUAL_KNOWN_BY,
    MAX_MANUAL_STORY_TIME_CHARS,
    MAX_MANUAL_SUBJECT_CHARS,
    normalizeEdgeOrigin,
    normalizePredicate,
    SUPERSESSION_REASON_SET,
    THREAD_STATUS_SET,
    toIntOrDefault,
    toIntOrNull,
    TRUTH_EPISTEMIC_STATES,
} from './constants.mjs';
import { hydrateEdgeRow, hydrateEpistemicRow, resolveHolderEffectiveEpistemic } from './epistemic.mjs';

/**
 * Atomically records a batch of edges, supersessions, epistemics, append-only thread events (C6),
 * and extraction_log entry. When `replaceExisting === true` or `contentSha256` changed from the
 * previously logged hash (own or inherited) for `(branchId, mesId, swipeId)`, atomically
 * CoW-protects forked children, materializes inherited ancestry when editing `<= fork_mes_id`,
 * and replaces prior rows (including `extraction_log`) before inserting (C5).
 */
export function recordTurnDeltaImpl({
    branchId,
    parentBranchId = null,
    forkMesId = null,
    mesId,
    swipeId = 0,
    tick = null,
    contentSha256 = '',
    timeEpoch = undefined,
    storyDay = undefined,
    time_epoch = undefined,
    story_day = undefined,
    narrativeClock = null,
    replaceExisting = false,
    replace = false,
    messageHash = null,
    messageHashes = null,
    edges = [],
    supersessions = null,
    supersedeEdges = null,
    epistemics = [],
    threadUpdates = null,
    resolveThreads = null,
    reopenThreads = null,
} = {}) {
    this._assertWritable('recordTurnDelta');
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        throw new Error('recordTurnDelta requires a non-empty branchId.');
    }
    const safeMesId = toIntOrNull(mesId);
    if (safeMesId === null || safeMesId < 0) {
        throw new Error('recordTurnDelta requires a non-negative integer mesId.');
    }
    const safeSwipeId = Math.max(0, toIntOrDefault(swipeId, 0));
    const cleanSha = String(contentSha256 ?? '').trim();
    const isReplaceExplicit = replaceExisting === true || replace === true;
    const hasHashesArray = Array.isArray(messageHashes) && messageHashes.length > 0;
    const cleanSingleHash = typeof messageHash === 'string' ? messageHash.trim() : '';
    const now = Date.now();

    if (!isReplaceExplicit && cleanSha && this.hasExtractionLog({
        branchId: cleanBranchId,
        mesId: safeMesId,
        swipeId: safeSwipeId,
        contentSha256: cleanSha,
    })) {
        if (hasHashesArray || cleanSingleHash) {
            let dupCowCount = 0;
            this._runInTransaction(() => {
                if (this._stmts.getBranch.get(cleanBranchId)) {
                    dupCowCount += this._syncBranchMessagesInputTx(cleanBranchId, {
                        messageHashes: hasHashesArray ? messageHashes : null,
                        mesId: safeMesId,
                        messageHash: cleanSingleHash || null,
                        now,
                    });
                }
            });
            if (dupCowCount > 0) {
                this._markMutated();
            }
        }
        return {
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            replacedPriorRows: false,
            skippedDuplicate: true,
        };
    }

    const effectiveSupersessions = Array.isArray(supersessions)
        ? supersessions
        : (Array.isArray(supersedeEdges) ? supersedeEdges : []);
    const effectiveThreadUpdates = Array.isArray(threadUpdates) ? [...threadUpdates] : [];
    if (Array.isArray(resolveThreads)) {
        for (const item of resolveThreads) {
            if (typeof item === 'string' && item.trim()) {
                effectiveThreadUpdates.push({ edgeId: item.trim(), status: 'resolved' });
            } else if (item && typeof item === 'object') {
                effectiveThreadUpdates.push({ status: 'resolved', ...item });
            }
        }
    }
    if (Array.isArray(reopenThreads)) {
        for (const item of reopenThreads) {
            if (typeof item === 'string' && item.trim()) {
                effectiveThreadUpdates.push({ edgeId: item.trim(), status: 'open' });
            } else if (item && typeof item === 'object') {
                effectiveThreadUpdates.push({ status: 'open', ...item });
            }
        }
    }

    // Compute minimum affected mesId (including explicit acquiredMesId on epistemics) for H5 CoW.
    let minAffectedMesId = safeMesId;
    if (Array.isArray(epistemics)) {
        for (const ep of epistemics) {
            if (!ep || typeof ep !== 'object') continue;
            const acq = toIntOrNull(ep.acquiredMesId ?? ep.acquired_mes_id);
            if (acq !== null && acq >= 0 && acq < minAffectedMesId) minAffectedMesId = acq;
        }
    }
    if (Array.isArray(edges)) {
        for (const rawEdge of edges) {
            if (!rawEdge || typeof rawEdge !== 'object' || !Array.isArray(rawEdge.epistemics)) continue;
            for (const ep of rawEdge.epistemics) {
                if (!ep || typeof ep !== 'object') continue;
                const acq = toIntOrNull(ep.acquiredMesId ?? ep.acquired_mes_id);
                if (acq !== null && acq >= 0 && acq < minAffectedMesId) minAffectedMesId = acq;
            }
        }
    }

    const edgeList = Array.isArray(edges) ? edges : [];
    const rawClockSource = (narrativeClock && typeof narrativeClock === 'object')
        ? narrativeClock
        : {
            timeEpoch: timeEpoch !== undefined ? timeEpoch : time_epoch,
            storyDay: storyDay !== undefined ? storyDay : story_day,
        };
    const batchClock = normalizeNarrativeClock(rawClockSource);
    const hasClockAdvance = batchClock.timeEpoch > 0 || batchClock.storyDay > 0;
    const hasValidEdgeInput = edgeList.some(rawEdge => {
        if (!rawEdge || typeof rawEdge !== 'object') return false;
        const sr = String(rawEdge.subjectRaw ?? rawEdge.subject_raw ?? rawEdge.subject ?? '').trim();
        const pred = normalizePredicate(rawEdge.predicate ?? 'relates_to');
        const or = String(rawEdge.objectRaw ?? rawEdge.object_raw ?? rawEdge.object ?? '').trim();
        const ft = String(rawEdge.factText ?? rawEdge.fact_text ?? '').trim()
            || [sr, pred, or].filter(Boolean).join(' ');
        return Boolean(ft);
    });
    const hasValidEpistemicInput = Array.isArray(epistemics)
        && epistemics.some(ep => ep && typeof ep === 'object');
    const isEmptyReplace = isReplaceExplicit
        && !hasValidEdgeInput
        && !hasValidEpistemicInput
        && effectiveSupersessions.length === 0
        && effectiveThreadUpdates.length === 0
        && !hasClockAdvance;

    // L3: When replacing with an empty delta, never create phantom branches or inflate head_mes_id!
    if (isEmptyReplace) {
        let replacedOnEmpty = false;
        let didMutateOnEmpty = false;
        this._runInTransaction(() => {
            let existingBranch = this._stmts.getBranch.get(cleanBranchId);
            if (!existingBranch) {
                return;
            }
            const hasOwnPrior = this._hasOwnRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId);
            const isInheritedTurn = Boolean(
                existingBranch.parent_branch_id !== null
                && (existingBranch.fork_mes_id === null || existingBranch.fork_mes_id === undefined || safeMesId <= existingBranch.fork_mes_id),
            );
            const hasInheritedPrior = !hasOwnPrior && isInheritedTurn
                && this._hasInheritedRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId);

            if (!hasOwnPrior && !hasInheritedPrior) {
                if (hasHashesArray || cleanSingleHash) {
                    this._syncBranchMessagesInputTx(cleanBranchId, {
                        messageHashes: hasHashesArray ? messageHashes : null,
                        mesId: safeMesId,
                        messageHash: cleanSingleHash || null,
                        forceCowAtMesId: true,
                        now,
                    });
                    didMutateOnEmpty = true;
                } else if (safeSwipeId === 0) {
                    const ownMsg = this._stmts.getBranchMessageAt.get(cleanBranchId, safeMesId);
                    if (ownMsg) {
                        this._copyOnWriteForkedChildrenTx(cleanBranchId, safeMesId);
                        this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
                        didMutateOnEmpty = true;
                    }
                }
                return;
            }

            this._copyOnWriteForkedChildrenTx(cleanBranchId, minAffectedMesId);
            existingBranch = this._stmts.getBranch.get(cleanBranchId);
            if (
                existingBranch?.parent_branch_id !== null
                && (existingBranch.fork_mes_id === null || existingBranch.fork_mes_id === undefined || safeMesId <= existingBranch.fork_mes_id)
            ) {
                this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
            }
            const d1 = this._stmts.deleteExtractedEpistemicsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d2 = this._stmts.deleteExtractedSupersessionsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d3 = this._stmts.deleteExtractedThreadEventsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d4 = this._stmts.deleteExtractedEdgesAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d5 = this._stmts.deleteExtractionLogAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            replacedOnEmpty = (d1 + d2 + d3 + d4 + d5) > 0;

            if (hasHashesArray || cleanSingleHash) {
                this._syncBranchMessagesInputTx(cleanBranchId, {
                    messageHashes: hasHashesArray ? messageHashes : null,
                    mesId: safeMesId,
                    messageHash: cleanSingleHash || null,
                    now,
                });
            } else if (safeSwipeId === 0) {
                this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
            }

            if (cleanSha) {
                this._stmts.upsertExtractionLog.run(
                    cleanBranchId,
                    safeMesId,
                    safeSwipeId,
                    cleanSha,
                    0,
                    0,
                    0,
                    0,
                    'ok',
                    now,
                );
            }
            this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
            didMutateOnEmpty = true;
        });

        if (didMutateOnEmpty) this._markMutated();
        return {
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            replacedPriorRows: replacedOnEmpty,
            skippedDuplicate: false,
        };
    }

    const insertedEdgeIds = [];
    const insertedSupersessionIds = [];
    const updatedThreadIds = [];
    let replacedPriorRows = false;

    this._runInTransaction(() => {
        let existingBranch = this._stmts.getBranch.get(cleanBranchId);
        const fallbackTick = existingBranch ? existingBranch.current_tick : Math.max(0, safeMesId);
        const baseTick = toIntOrNull(tick) !== null ? Math.max(0, toIntOrNull(tick)) : fallbackTick;

        if (!existingBranch) {
            let initParent = null;
            let initFork = null;
            const cleanParent = parentBranchId !== null && parentBranchId !== undefined && String(parentBranchId).trim() !== ''
                ? String(parentBranchId).trim()
                : null;
            if (cleanParent && cleanParent !== cleanBranchId && this._stmts.getBranch.get(cleanParent)) {
                initParent = cleanParent;
                const parsedFork = toIntOrNull(forkMesId);
                initFork = parsedFork !== null
                    ? parsedFork
                    : (hasHashesArray ? this._inferForkMesIdFromHashes(cleanParent, messageHashes) : null);
            }
            const initHead = hasHashesArray ? Math.max(safeMesId, messageHashes.length - 1) : safeMesId;
            this._stmts.insertBranch.run(
                cleanBranchId,
                '',
                '',
                initParent,
                initFork,
                initHead,
                baseTick,
                now,
                now,
                '',
                '',
                0,
            );
            existingBranch = this._stmts.getBranch.get(cleanBranchId);
        } else {
            // H5: Unconditionally CoW-protect any forked children whose fork_mes_id >= minAffectedMesId
            // BEFORE mutating parent state (both replace=true AND replace=false, e.g. new swipes on Turn <= fork_mes_id!).
            this._copyOnWriteForkedChildrenTx(cleanBranchId, minAffectedMesId);
            existingBranch = this._stmts.getBranch.get(cleanBranchId);
        }

        // C5: Atomically replace prior rows for (branchId, mesId, swipeId) on edit/continue/explicit replace,
        // including inherited turns (<= fork_mes_id) on forked child branches!
        const isInheritedTurn = Boolean(
            existingBranch
            && existingBranch.parent_branch_id !== null
            && (existingBranch.fork_mes_id === null || existingBranch.fork_mes_id === undefined || safeMesId <= existingBranch.fork_mes_id),
        );
        const effLog = this._getEffectiveExtractionLog(cleanBranchId, safeMesId, safeSwipeId);
        const shouldReplace = isReplaceExplicit
            || Boolean(cleanSha && effLog && effLog.row.content_sha256 && effLog.row.content_sha256 !== cleanSha)
            || Boolean(isInheritedTurn && cleanSha && this._hasInheritedRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId));

        let materializedEdgeIdMap = null;
        if (shouldReplace) {
            if (isInheritedTurn) {
                materializedEdgeIdMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
            }
            const d1 = this._stmts.deleteExtractedEpistemicsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d2 = this._stmts.deleteExtractedSupersessionsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d3 = this._stmts.deleteExtractedThreadEventsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d4 = this._stmts.deleteExtractedEdgesAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            const d5 = this._stmts.deleteExtractionLogAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
            replacedPriorRows = (d1 + d2 + d3 + d4 + d5) > 0;
            // H4: If swipe 0 is replaced without supplying an updated messageHash/messageHashes,
            // invalidate any stale Swipe-0 fingerprint at safeMesId so splice alignment never mis-anchors!
            if (safeSwipeId === 0 && !hasHashesArray && !cleanSingleHash) {
                this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
            }
        }
        const remapMatId = id => (materializedEdgeIdMap && id ? (materializedEdgeIdMap.get(id) ?? id) : id);

        const batchEdgeIds = new Set();
        let maxObservedTick = baseTick;
        let logClock = { timeEpoch: batchClock.timeEpoch, storyDay: batchClock.storyDay };
        const queuedEpistemics = [];

        const edgeList = Array.isArray(edges) ? edges : [];
        for (const rawEdge of edgeList) {
            if (!rawEdge || typeof rawEdge !== 'object') continue;
            const subjectRaw = String(rawEdge.subjectRaw ?? rawEdge.subject_raw ?? rawEdge.subject ?? '').trim();
            const predicate = normalizePredicate(rawEdge.predicate ?? 'relates_to');
            const objectRaw = String(rawEdge.objectRaw ?? rawEdge.object_raw ?? rawEdge.object ?? '').trim();
            const factText = String(rawEdge.factText ?? rawEdge.fact_text ?? '').trim()
                || [subjectRaw, predicate, objectRaw].filter(Boolean).join(' ');
            if (!factText) continue;

            const subjectKey = String(rawEdge.subjectKey ?? rawEdge.subject_key ?? '').trim()
                || normalizeLookupKey(subjectRaw || factText.slice(0, 48));
            const objectKey = String(rawEdge.objectKey ?? rawEdge.object_key ?? '').trim()
                || normalizeLookupKey(objectRaw);

            const edgeId = String(rawEdge.edgeId ?? rawEdge.edge_id ?? '').trim()
                || `edge_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

            const rawKind = String(rawEdge.edgeKind ?? rawEdge.edge_kind ?? 'state').trim().toLowerCase();
            const edgeKind = EDGE_KIND_SET.has(rawKind) ? rawKind : 'state';

            const rawThreadStatus = rawEdge.threadStatus ?? rawEdge.thread_status;
            const defaultThreadStatus = edgeKind === 'plot_thread' ? 'open' : 'none';
            const cleanThreadStatus = rawThreadStatus != null
                ? String(rawThreadStatus).trim().toLowerCase()
                : defaultThreadStatus;
            const threadStatus = THREAD_STATUS_SET.has(cleanThreadStatus)
                ? cleanThreadStatus
                : defaultThreadStatus;

            const validFromTick = Math.max(0, toIntOrDefault(
                rawEdge.validFromTick ?? rawEdge.valid_from_tick,
                baseTick,
            ));
            const validUntilTick = toIntOrNull(rawEdge.validUntilTick ?? rawEdge.valid_until_tick);
            if (validFromTick > maxObservedTick) maxObservedTick = validFromTick;

            const storyTimeLabel = String(rawEdge.storyTimeLabel ?? rawEdge.story_time_label ?? '').trim();
            const eventTimeLabel = sanitizeEventTimeLabel(
                rawEdge.eventTimeLabel !== undefined ? rawEdge.eventTimeLabel : rawEdge.event_time_label,
            );
            const rawEdgeHasClock = (
                rawEdge.timeEpoch !== undefined
                || rawEdge.time_epoch !== undefined
                || rawEdge.storyDay !== undefined
                || rawEdge.story_day !== undefined
            );
            const edgeClock = rawEdgeHasClock
                ? normalizeNarrativeClock(rawEdge)
                : batchClock;
            logClock = maxNarrativeClock(logClock, edgeClock);
            const eventDay = sanitizeEventDay(
                rawEdge.eventDay !== undefined ? rawEdge.eventDay : rawEdge.event_day,
            );
            const arcId = String(rawEdge.arcId ?? rawEdge.arc_id ?? '').trim();

            let causedByEdgeId = rawEdge.causedByEdgeId ?? rawEdge.caused_by_edge_id ?? null;
            if (causedByEdgeId !== null && causedByEdgeId !== undefined) {
                causedByEdgeId = remapMatId(String(causedByEdgeId).trim()) || null;
            }
            if (causedByEdgeId === edgeId) {
                causedByEdgeId = null;
            } else if (causedByEdgeId && !batchEdgeIds.has(causedByEdgeId) && !this._stmts.edgeExists.get(causedByEdgeId)) {
                causedByEdgeId = null;
            }

            const baseSalience = clamp(
                Number(rawEdge.baseSalience ?? rawEdge.base_salience ?? 0.5),
                0.05,
                1.0,
            );
            const decayRate = clamp(
                Number(rawEdge.decayRate ?? rawEdge.decay_rate ?? 0.012),
                0.0,
                1.0,
            );
            const lastRecalledTick = Math.max(0, toIntOrDefault(
                rawEdge.lastRecalledTick ?? rawEdge.last_recalled_tick,
                validFromTick,
            ));
            const recallCount = Math.max(0, toIntOrDefault(
                rawEdge.recallCount ?? rawEdge.recall_count,
                0,
            ));
            const rawVis = String(rawEdge.visibility ?? 'public').trim().toLowerCase();
            const visibility = rawVis === 'secret'
                ? 'secret'
                : ((rawVis === 'scene_local' || rawVis === 'scene-local') ? 'scene_local' : 'public');
            const rawLoc = rawEdge.sceneLocationKey ?? rawEdge.scene_location_key ?? rawEdge.sceneLocation ?? '';
            const sceneLocationKey = normalizeLookupKey(rawLoc);
            const confidence = clamp(Number(rawEdge.confidence ?? 0.85), 0.0, 1.0);

            this._stmts.insertEdge.run(
                edgeId,
                cleanBranchId,
                safeMesId,
                safeSwipeId,
                subjectKey,
                subjectRaw || subjectKey,
                predicate,
                objectKey,
                objectRaw,
                factText,
                edgeKind,
                validFromTick,
                validUntilTick,
                storyTimeLabel,
                eventTimeLabel,
                edgeClock.timeEpoch,
                edgeClock.storyDay,
                eventDay,
                arcId,
                causedByEdgeId,
                threadStatus,
                Number.isFinite(baseSalience) ? baseSalience : 0.5,
                Number.isFinite(decayRate) ? decayRate : 0.012,
                lastRecalledTick,
                recallCount,
                visibility,
                sceneLocationKey,
                Number.isFinite(confidence) ? confidence : 0.85,
                'extracted',
                0,
                now,
            );

            batchEdgeIds.add(edgeId);
            insertedEdgeIds.push(edgeId);

            if (Array.isArray(rawEdge.epistemics)) {
                for (const nestedEp of rawEdge.epistemics) {
                    if (nestedEp && typeof nestedEp === 'object') {
                        queuedEpistemics.push({ ...nestedEp, edgeId });
                    }
                }
            }
        }

        if (Array.isArray(epistemics)) {
            for (const ep of epistemics) {
                if (ep && typeof ep === 'object') queuedEpistemics.push(ep);
            }
        }

        for (const ep of queuedEpistemics) {
            const epEdgeId = remapMatId(String(ep.edgeId ?? ep.edge_id ?? '').trim());
            if (!epEdgeId) continue;
            if (!batchEdgeIds.has(epEdgeId) && !this._stmts.edgeExists.get(epEdgeId)) continue;

            const holderRaw = String(ep.holderRaw ?? ep.holder_raw ?? ep.holder ?? '').trim();
            const holderKey = String(ep.holderKey ?? ep.holder_key ?? '').trim()
                || normalizeLookupKey(holderRaw);
            if (!holderKey) continue;

            const rawState = String(ep.epistemicState ?? ep.epistemic_state ?? ep.state ?? '').trim().toLowerCase();
            if (!EPISTEMIC_STATE_SET.has(rawState)) continue;

            const believedFactText = String(
                ep.believedFactText ?? ep.believed_fact_text ?? ep.believedFact ?? ep.believed_fact ?? '',
            ).trim();
            if (rawState === 'false_belief' && !believedFactText) continue;

            const sourceEntityRaw = String(
                ep.sourceEntityRaw ?? ep.source_entity_raw ?? ep.sourceEntity ?? ep.source ?? '',
            ).trim();
            const sourceEntityKey = String(ep.sourceEntityKey ?? ep.source_entity_key ?? '').trim()
                || normalizeLookupKey(sourceEntityRaw);

            const acqMesId = Math.max(0, toIntOrDefault(ep.acquiredMesId ?? ep.acquired_mes_id, safeMesId));
            const acqSwipeId = Math.max(0, toIntOrDefault(ep.acquiredSwipeId ?? ep.acquired_swipe_id, safeSwipeId));
            const acqTick = Math.max(0, toIntOrDefault(ep.acquiredTick ?? ep.acquired_tick, baseTick));

            this._stmts.upsertEpistemic.run(
                epEdgeId,
                holderKey,
                holderRaw || holderKey,
                rawState,
                sourceEntityKey,
                sourceEntityRaw,
                believedFactText,
                acqMesId,
                acqSwipeId,
                acqTick,
                cleanBranchId,
            );
        }

        const supList = effectiveSupersessions;
        for (const sup of supList) {
            if (!sup || typeof sup !== 'object') continue;
            const targetId = remapMatId(String(
                sup.supersededEdgeId ?? sup.superseded_edge_id ?? sup.edgeId ?? sup.edge_id ?? '',
            ).trim());
            if (!targetId) continue;
            if (!batchEdgeIds.has(targetId) && !this._stmts.edgeExists.get(targetId)) continue;

            let byId = sup.supersedingEdgeId ?? sup.superseding_edge_id ?? null;
            if (byId !== null && byId !== undefined) {
                byId = remapMatId(String(byId).trim()) || null;
            }
            if (byId && !batchEdgeIds.has(byId) && !this._stmts.edgeExists.get(byId)) {
                byId = null;
            }

            const rawReason = String(sup.reason ?? 'superseded').trim().toLowerCase();
            const reason = SUPERSESSION_REASON_SET.has(rawReason) ? rawReason : 'superseded';
            const supTick = Math.max(0, toIntOrDefault(
                sup.supersededAtTick ?? sup.superseded_at_tick,
                baseTick,
            ));
            const supersessionId = String(sup.supersessionId ?? sup.supersession_id ?? '').trim()
                || `sup_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

            this._stmts.insertSupersession.run(
                supersessionId,
                targetId,
                byId,
                cleanBranchId,
                safeMesId,
                safeSwipeId,
                supTick,
                reason,
                now,
            );
            insertedSupersessionIds.push(supersessionId);
        }

        // C6: Record threadUpdates into append-only branch+swipe-scoped edge_thread_events (NEVER UPDATE edges!).
        const tuList = effectiveThreadUpdates;
        for (const tu of tuList) {
            if (!tu || typeof tu !== 'object') continue;
            const tEdgeId = remapMatId(String(tu.edgeId ?? tu.edge_id ?? '').trim());
            const rawStatus = String(tu.status ?? tu.threadStatus ?? tu.thread_status ?? '').trim().toLowerCase();
            if (!tEdgeId || !THREAD_STATUS_SET.has(rawStatus)) continue;
            if (!batchEdgeIds.has(tEdgeId) && !this._stmts.edgeExists.get(tEdgeId)) continue;

            let validCausedBy = null;
            const rawCause = tu.causedByEdgeId ?? tu.caused_by_edge_id;
            if (rawCause !== undefined && rawCause !== null && String(rawCause).trim() !== '') {
                const cleanCause = remapMatId(String(rawCause).trim());
                if (
                    cleanCause !== tEdgeId
                    && (batchEdgeIds.has(cleanCause) || this._stmts.edgeExists.get(cleanCause))
                ) {
                    validCausedBy = cleanCause;
                }
            }

            const eventId = String(tu.eventId ?? tu.event_id ?? '').trim()
                || `tev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

            this._stmts.insertThreadEvent.run(
                eventId,
                tEdgeId,
                cleanBranchId,
                safeMesId,
                safeSwipeId,
                rawStatus,
                validCausedBy,
                now,
            );
            updatedThreadIds.push(tEdgeId);
        }

        const targetHead = hasHashesArray ? Math.max(safeMesId, messageHashes.length - 1) : safeMesId;
        this._stmts.advanceBranchHeadAndTick.run(targetHead, maxObservedTick, now, cleanBranchId);

        // H4: Upsert branch_messages inside the same transaction (including on replace=true empty-turn clear!).
        if (hasHashesArray || cleanSingleHash) {
            this._syncBranchMessagesInputTx(cleanBranchId, {
                messageHashes: hasHashesArray ? messageHashes : null,
                mesId: safeMesId,
                messageHash: cleanSingleHash || null,
                now,
            });
        }

        if (cleanSha || logClock.timeEpoch > 0 || logClock.storyDay > 0) {
            this._stmts.upsertExtractionLog.run(
                cleanBranchId,
                safeMesId,
                safeSwipeId,
                cleanSha,
                insertedEdgeIds.length,
                insertedSupersessionIds.length,
                logClock.timeEpoch,
                logClock.storyDay,
                'ok',
                now,
            );
        }
    });

    this._markMutated();
    return {
        insertedEdgeIds,
        insertedSupersessionIds,
        updatedThreadIds,
        replacedPriorRows,
        skippedDuplicate: false,
    };
}

/**
 * Standalone supersession helper (used by Track D contradiction pruner & UI manual supersede).
 * Enforces H5 CoW isolation whenever superseding on a parent branch at `safeMesId <= child.fork_mes_id`
 * OR superseding an edge inherited by forked children (`oldEdge.source_mes_id <= child.fork_mes_id`).
 */
export function supersedeEdgeImpl({
    branchId,
    supersededEdgeId,
    supersedingEdgeId = null,
    sourceMesId,
    sourceSwipeId = 0,
    supersededAtTick = null,
    reason = 'superseded',
    requireBranchVisible = false,
} = {}) {
    this._assertWritable('supersedeEdge');
    const cleanBranchId = String(branchId ?? '').trim();
    const cleanTarget = String(supersededEdgeId ?? '').trim();
    const safeMesId = toIntOrNull(sourceMesId);
    if (!cleanBranchId) throw new Error('supersedeEdge requires a non-empty branchId.');
    if (!cleanTarget) throw new Error('supersedeEdge requires a non-empty supersededEdgeId.');
    if (safeMesId === null || safeMesId < 0) {
        throw new Error('supersedeEdge requires a non-negative integer sourceMesId.');
    }
    const targetMeta = this._stmts.getEdgeMetaById.get(cleanTarget);
    if (!targetMeta) {
        const err = new Error(`Edge '${cleanTarget}' does not exist.`);
        err.statusCode = 404;
        throw err;
    }

    let cleanBy = supersedingEdgeId !== null && supersedingEdgeId !== undefined
        ? String(supersedingEdgeId).trim() || null
        : null;
    if (cleanBy && !this._stmts.edgeExists.get(cleanBy)) {
        cleanBy = null;
    }

    const safeSwipeId = Math.max(0, toIntOrDefault(sourceSwipeId, 0));
    const rawReason = String(reason ?? 'superseded').trim().toLowerCase();
    const safeReason = SUPERSESSION_REASON_SET.has(rawReason) ? rawReason : 'superseded';
    const now = Date.now();
    const supersessionId = `sup_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let resolvedSupersessionId = supersessionId;
    let inserted = false;

    this._runInTransaction(() => {
        const branchRow = this._stmts.getBranch.get(cleanBranchId);
        if (!branchRow) {
            if (requireBranchVisible) {
                const err = new Error(`Branch '${cleanBranchId}' does not exist.`);
                err.statusCode = 404;
                throw err;
            }
        } else {
            // H3: Enforce branch-visibility so sibling branches or parents cannot supersede foreign edges.
            this._resolveBranchVisibleEdge(cleanBranchId, cleanTarget);
        }
        const existingSup = this._stmts.findMatchingSupersession.get(
            cleanBranchId,
            cleanTarget,
            cleanBy,
            safeMesId,
            safeSwipeId,
            safeReason,
        );
        if (existingSup?.supersession_id) {
            resolvedSupersessionId = existingSup.supersession_id;
            return;
        }
        if (!branchRow) {
            this._stmts.insertBranch.run(cleanBranchId, '', '', null, null, safeMesId, 0, now, now, '', '', 0);
        } else {
            // H5: CoW-protect forked children for BOTH `safeMesId <= child.fork_mes_id` AND
            // `safeMesId > child.fork_mes_id` targeting an inherited edge (`targetMeta.source_mes_id <= child.fork_mes_id`).
            const affectedMinMesId = Math.min(safeMesId, targetMeta.source_mes_id);
            this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId);
        }
        const supTick = Math.max(0, toIntOrDefault(
            supersededAtTick,
            branchRow?.current_tick ?? safeMesId,
        ));
        this._stmts.insertSupersession.run(
            supersessionId,
            cleanTarget,
            cleanBy,
            cleanBranchId,
            safeMesId,
            safeSwipeId,
            supTick,
            safeReason,
            now,
        );
        this._stmts.advanceBranchHeadAndTick.run(safeMesId, supTick, now, cleanBranchId);
        inserted = true;
    });

    if (inserted) {
        this._markMutated();
    }
    return { supersessionId: resolvedSupersessionId };
}

export function normalizeManualKnownByListImpl(rawList) {
    const out = new Map();
    if (!Array.isArray(rawList)) return out;
    for (let i = 0; i < rawList.length && out.size < MAX_MANUAL_KNOWN_BY; i++) {
        const raw = String(rawList[i] ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, MAX_MANUAL_SUBJECT_CHARS);
        if (!raw) continue;
        const key = normalizeLookupKey(raw);
        if (!key || out.has(key)) continue;
        out.set(key, raw);
    }
    return out;
}

export function resolveBranchVisibleEdgeImpl(branchId, edgeId) {
    const timeline = this.resolveTimeline(branchId);
    if (!timeline.exists) {
        const err = new Error(`Branch '${branchId}' does not exist.`);
        err.statusCode = 404;
        throw err;
    }
    const existing = this._stmts.getEdgeFullById.get(edgeId);
    if (!existing) {
        const err = new Error(`Edge '${edgeId}' does not exist.`);
        err.statusCode = 404;
        throw err;
    }
    const segByBranch = new Map(timeline.segments.map(s => [s.branchId, s]));
    const seg = segByBranch.get(existing.branch_id);
    const isPinnedRow = Boolean(existing.is_pinned);
    const visibleInSeg = Boolean(
        seg && (
            isPinnedRow
            || (existing.source_mes_id >= seg.minMesId && existing.source_mes_id <= seg.maxMesId)
        ),
    );
    if (!visibleInSeg) {
        const err = new Error(`Edge '${edgeId}' does not exist on branch '${branchId}'.`);
        err.statusCode = 404;
        throw err;
    }
    return { timeline, segByBranch, existing };
}

/**
 * Inserts a user-authored episodic memory (`origin = 'manual'`, `confidence = 1.0`) with
 * optional whole-chat pinning (`is_pinned = 1`, swipe-agnostic at `(0, 0)`) and H5 CoW isolation.
 */
export function addManualEdgeImpl({
    branchId,
    factText,
    edgeKind = 'state',
    threadStatus = undefined,
    visibility = 'public',
    knownBy = [],
    subjectRaw = '',
    storyTimeLabel = '',
    isPinned = false,
    sourceMesId = null,
    sourceSwipeId = null,
    currentTick = null,
} = {}) {
    this._assertWritable('addManualEdge');
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        const err = new Error('addManualEdge requires a non-empty branchId.');
        err.statusCode = 400;
        throw err;
    }
    const cleanFact = String(factText ?? '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .trim();
    if (!cleanFact) {
        const err = new Error('Memory text (factText) must be non-empty.');
        err.statusCode = 400;
        throw err;
    }
    if (cleanFact.length > MAX_MANUAL_FACT_CHARS) {
        const err = new Error(`Memory text exceeds maximum length (${MAX_MANUAL_FACT_CHARS} chars).`);
        err.statusCode = 400;
        throw err;
    }

    const rawKind = String(edgeKind ?? 'state').trim().toLowerCase();
    if (!EDGE_KIND_SET.has(rawKind)) {
        const err = new Error(`Invalid edgeKind '${edgeKind}'.`);
        err.statusCode = 400;
        throw err;
    }
    const safeKind = rawKind;
    const defaultThreadStatus = safeKind === 'plot_thread' ? 'open' : 'none';
    const rawThread = threadStatus !== undefined && threadStatus !== null
        ? String(threadStatus).trim().toLowerCase()
        : defaultThreadStatus;
    if (!THREAD_STATUS_SET.has(rawThread)) {
        const err = new Error(`Invalid threadStatus '${threadStatus}'.`);
        err.statusCode = 400;
        throw err;
    }
    const safeThreadStatus = rawThread;

    const rawVis = String(visibility ?? 'public').trim().toLowerCase();
    const normalizedVis = rawVis === 'scene-local' ? 'scene_local' : rawVis;
    if (normalizedVis !== 'public' && normalizedVis !== 'scene_local' && normalizedVis !== 'secret') {
        const err = new Error(`Invalid visibility '${visibility}'.`);
        err.statusCode = 400;
        throw err;
    }
    const safeVis = normalizedVis;

    const cleanSubjectRaw = String(subjectRaw ?? '')
        .replace(/[\x00-\x1F\x7F]/g, '')
        .trim()
        .slice(0, MAX_MANUAL_SUBJECT_CHARS);
    const subjectKey = cleanSubjectRaw ? normalizeLookupKey(cleanSubjectRaw) : '';
    const predicate = safeKind === 'plot_thread'
        ? 'plot_thread'
        : (safeKind === 'relationship' ? 'relates_to' : 'manual_note');
    const cleanStoryTime = String(storyTimeLabel ?? '')
        .replace(/[\x00-\x1F\x7F]/g, '')
        .trim()
        .slice(0, MAX_MANUAL_STORY_TIME_CHARS);
    const knownByMap = safeVis !== 'public' ? this._normalizeManualKnownByList(knownBy) : new Map();

    const explicitMes = toIntOrNull(sourceMesId);
    if (sourceMesId !== null && sourceMesId !== undefined && explicitMes === null) {
        const err = new Error('sourceMesId must be an integer when provided.');
        err.statusCode = 400;
        throw err;
    }
    const explicitSwipe = toIntOrNull(sourceSwipeId);
    const explicitTick = toIntOrNull(currentTick);

    const edgeId = `manual_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();
    let createdRow = null;
    let createdEpistemics = [];

    this._runInTransaction(() => {
        let branchRow = this._stmts.getBranch.get(cleanBranchId);
        const timeline = branchRow ? this.resolveTimeline(cleanBranchId) : null;
        const branchHead = branchRow ? branchRow.head_mes_id : -1;
        const requestedPinned = Boolean(isPinned);
        let effectivePinned = requestedPinned;

        if (!effectivePinned && explicitMes !== null && explicitMes < 0) {
            const err = new Error('Turn-anchored memories require a non-negative sourceMesId (or set isPinned: true).');
            err.statusCode = 400;
            throw err;
        }
        if (!effectivePinned && explicitMes === null && branchHead < 0) {
            // Empty chat with no turns yet: cleanly pin at (0, 0) so manual notes stay visible.
            effectivePinned = true;
        }

        const anchorMesId = effectivePinned
            ? 0
            : Math.max(0, explicitMes !== null ? explicitMes : branchHead);
        const anchorSwipeId = effectivePinned
            ? 0
            : Math.max(
                0,
                explicitSwipe !== null
                    ? explicitSwipe
                    : (timeline?.effectiveSwipes?.get(anchorMesId) ?? 0),
            );
        const anchorTick = effectivePinned
            ? 0
            : Math.max(
                0,
                explicitTick !== null
                    ? explicitTick
                    : Math.max(branchRow?.current_tick ?? 0, anchorMesId),
            );

        if (!branchRow) {
            const initHead = effectivePinned ? -1 : anchorMesId;
            const initTick = effectivePinned ? 0 : anchorTick;
            this._stmts.insertBranch.run(
                cleanBranchId, '', '', null, null, initHead, initTick, now, now, '', '', 0,
            );
        } else {
            this._copyOnWriteForkedChildrenTx(cleanBranchId, anchorMesId);
        }

        const baseSalience = safeKind === 'plot_thread' ? 0.78 : 0.72;
        this._stmts.insertEdge.run(
            edgeId,
            cleanBranchId,
            anchorMesId,
            anchorSwipeId,
            subjectKey,
            cleanSubjectRaw,
            predicate,
            '',
            '',
            cleanFact,
            safeKind,
            anchorTick,
            null,
            cleanStoryTime,
            '',
            0,
            0,
            null,
            '',
            null,
            safeThreadStatus,
            baseSalience,
            0.008,
            anchorTick,
            0,
            safeVis,
            '',
            1.0,
            'manual',
            effectivePinned ? 1 : 0,
            now,
        );

        for (const [holderKey, holderRaw] of knownByMap.entries()) {
            this._stmts.upsertEpistemic.run(
                edgeId,
                holderKey,
                holderRaw,
                'direct_witness',
                '',
                '',
                '',
                anchorMesId,
                anchorSwipeId,
                anchorTick,
                cleanBranchId,
            );
        }

        if (!effectivePinned) {
            this._stmts.advanceBranchHeadAndTick.run(anchorMesId, anchorTick, now, cleanBranchId);
        } else {
            this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
        }

        createdRow = this._stmts.getEdgeFullById.get(edgeId);
        createdEpistemics = this._stmts.getEpistemicsForEdgeOnBranch
            .all(edgeId, cleanBranchId)
            .map(hydrateEpistemicRow);
    });

    this._markMutated();
    return {
        edgeId,
        edge: createdRow ? hydrateEdgeRow(createdRow, createdEpistemics) : null,
    };
}

/**
 * Updates an episodic memory on `branchId` with full H5 CoW isolation, inherited-edge
 * materialization (returning any newly minted `cow_*` edgeId), thread-event shadow clearing,
 * and PK-safe epistemic reconciliation / anchor migration.
 */
export function updateEdgeImpl({
    branchId,
    edgeId,
    factText = undefined,
    edgeKind = undefined,
    threadStatus = undefined,
    visibility = undefined,
    knownBy = undefined,
    subjectRaw = undefined,
    storyTimeLabel = undefined,
    isPinned = undefined,
    currentMesId = null,
    currentSwipeId = null,
    currentTick = null,
} = {}) {
    this._assertWritable('updateEdge');
    const cleanBranchId = String(branchId ?? '').trim();
    const cleanEdgeId = String(edgeId ?? '').trim();
    if (!cleanBranchId) {
        const err = new Error('updateEdge requires a non-empty branchId.');
        err.statusCode = 400;
        throw err;
    }
    if (!cleanEdgeId) {
        const err = new Error('updateEdge requires a non-empty edgeId.');
        err.statusCode = 400;
        throw err;
    }

    let resolvedId = cleanEdgeId;
    let updatedRow = null;
    let updatedEpistemics = [];
    const now = Date.now();

    this._runInTransaction(() => {
        const { timeline, segByBranch, existing } = this._resolveBranchVisibleEdge(cleanBranchId, cleanEdgeId);

        // H4: Capture ONLY active-timeline epistemic rows BEFORE materialization so inactive-swipe
        // epistemics never leak onto or overwrite the active swipe during edits or anchor migration.
        const preActiveEpRows = this._loadActiveEpistemicsMapForEdgeIds(
            [cleanEdgeId],
            timeline,
            segByBranch,
        ).get(cleanEdgeId) || [];
        const preBranchDepth = new Map();
        for (let i = 0; i < timeline.segments.length; i++) {
            preBranchDepth.set(timeline.segments[i].branchId, i);
        }

        const nextFact = factText !== undefined
            ? String(factText ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim()
            : existing.fact_text;
        if (!nextFact) {
            const err = new Error('Memory text (factText) must be non-empty.');
            err.statusCode = 400;
            throw err;
        }
        if (nextFact.length > MAX_MANUAL_FACT_CHARS) {
            const err = new Error(`Memory text exceeds maximum length (${MAX_MANUAL_FACT_CHARS} chars).`);
            err.statusCode = 400;
            throw err;
        }

        const nextKind = edgeKind !== undefined
            ? (() => {
                const rk = String(edgeKind ?? '').trim().toLowerCase();
                if (!EDGE_KIND_SET.has(rk)) {
                    const err = new Error(`Invalid edgeKind '${edgeKind}'.`);
                    err.statusCode = 400;
                    throw err;
                }
                return rk;
            })()
            : existing.edge_kind;

        const nextThreadStatus = threadStatus !== undefined
            ? (() => {
                const rt = String(threadStatus ?? '').trim().toLowerCase();
                if (!THREAD_STATUS_SET.has(rt)) {
                    const err = new Error(`Invalid threadStatus '${threadStatus}'.`);
                    err.statusCode = 400;
                    throw err;
                }
                return rt;
            })()
            : existing.thread_status;

        const nextVis = visibility !== undefined
            ? (() => {
                const rv = String(visibility ?? '').trim().toLowerCase();
                if (rv !== 'public' && rv !== 'scene_local' && rv !== 'secret') {
                    const err = new Error(`Invalid visibility '${visibility}'.`);
                    err.statusCode = 400;
                    throw err;
                }
                return rv;
            })()
            : existing.visibility;

        const nextSubjectRaw = subjectRaw !== undefined
            ? String(subjectRaw ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, MAX_MANUAL_SUBJECT_CHARS)
            : existing.subject_raw;
        const nextSubjectKey = subjectRaw !== undefined
            ? (nextSubjectRaw ? normalizeLookupKey(nextSubjectRaw) : '')
            : existing.subject_key;

        const nextStoryTime = storyTimeLabel !== undefined
            ? String(storyTimeLabel ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, MAX_MANUAL_STORY_TIME_CHARS)
            : existing.story_time_label;

        const prevPinned = Boolean(existing.is_pinned);
        const nextPinned = isPinned !== undefined ? Boolean(isPinned) : prevPinned;
        let nextMesId = existing.source_mes_id;
        let nextSwipeId = existing.source_swipe_id;
        let nextValidFromTick = existing.valid_from_tick;

        if (nextPinned && !prevPinned) {
            nextMesId = 0;
            nextSwipeId = 0;
            nextValidFromTick = 0;
        } else if (!nextPinned && prevPinned) {
            const parsedMes = toIntOrNull(currentMesId);
            const fallbackMes = parsedMes !== null ? parsedMes : timeline.headMesId;
            if (fallbackMes < 0) {
                const err = new Error('Cannot unpin a memory on an empty chat with no turns yet.');
                err.statusCode = 400;
                throw err;
            }
            nextMesId = fallbackMes;
            const parsedSwipe = toIntOrNull(currentSwipeId);
            nextSwipeId = Math.max(
                0,
                parsedSwipe !== null ? parsedSwipe : (timeline.effectiveSwipes.get(nextMesId) ?? 0),
            );
            const parsedTick = toIntOrNull(currentTick);
            nextValidFromTick = Math.max(
                0,
                parsedTick !== null ? parsedTick : Math.max(timeline.currentTick, nextMesId),
            );
        }

        const anchorChanged = (
            nextMesId !== existing.source_mes_id
            || nextSwipeId !== existing.source_swipe_id
            || nextPinned !== prevPinned
        );
        const affectedMinMesId = Math.min(existing.source_mes_id, nextMesId);
        this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId);

        if (existing.branch_id !== cleanBranchId) {
            const idMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
            resolvedId = idMap.get(cleanEdgeId) ?? cleanEdgeId;
        }

        const existingOrigin = normalizeEdgeOrigin(existing.origin);
        const nextOrigin = existingOrigin === 'manual' ? 'manual' : 'edited';

        this._stmts.updateEdgeEditableById.run(
            nextSubjectKey,
            nextSubjectRaw,
            nextFact,
            nextKind,
            nextThreadStatus,
            nextVis,
            nextStoryTime,
            nextMesId,
            nextSwipeId,
            nextValidFromTick,
            nextOrigin,
            nextPinned ? 1 : 0,
            1.0,
            resolvedId,
            cleanBranchId,
        );

        // Invalidate stale vector when embedded text fields changed (`_markMutated()` runs post-tx).
        if (
            this._hasEdgeEmbeddingsTable
            && this._stmts.deleteEdgeEmbeddingById
            && (nextFact !== existing.fact_text || nextSubjectRaw !== existing.subject_raw)
        ) {
            this._stmts.deleteEdgeEmbeddingById.run(resolvedId);
        }

        // Clear branch-local thread events whenever threadStatus is explicitly updated so
        // stale extracted thread_updates never shadow the user's explicit edit.
        if (threadStatus !== undefined) {
            this._stmts.deleteThreadEventsForTargetOnBranch.run(resolvedId, cleanBranchId);
        }

        // H4: Reconcile ONLY active-timeline edge_epistemics (zero inactive-swipe leakage/promotion,
        // PK-safe anchor migration, and clean truth-witness removal when switching to public).
        const switchingToPublic = nextVis === 'public' && existing.visibility !== 'public';
        const reconcilingRestricted = knownBy !== undefined && nextVis !== 'public';
        if (anchorChanged || reconcilingRestricted || switchingToPublic) {
            const byHolder = new Map();
            for (let i = 0; i < preActiveEpRows.length; i++) {
                const h = preActiveEpRows[i];
                let list = byHolder.get(h.holderKey);
                if (!list) {
                    list = [];
                    byHolder.set(h.holderKey, list);
                }
                list.push(h);
            }
            const effectiveByHolder = new Map();
            for (const [hk, list] of byHolder.entries()) {
                const eff = resolveHolderEffectiveEpistemic(list, preBranchDepth);
                if (eff) effectiveByHolder.set(hk, eff);
            }

            const nextRows = [];
            if (reconcilingRestricted) {
                const desiredMap = this._normalizeManualKnownByList(knownBy);
                for (const [hk, eff] of effectiveByHolder.entries()) {
                    if (TRUTH_EPISTEMIC_STATES.has(eff.epistemicState)) {
                        if (desiredMap.has(hk)) {
                            nextRows.push({
                                holderKey: hk,
                                holderRaw: desiredMap.get(hk) || eff.holderRaw,
                                epistemicState: eff.epistemicState,
                                sourceEntityKey: eff.sourceEntityKey || '',
                                sourceEntityRaw: eff.sourceEntityRaw || '',
                                believedFactText: eff.believedFactText || '',
                                acquiredMesId: anchorChanged ? nextMesId : eff.acquiredMesId,
                                acquiredSwipeId: anchorChanged ? nextSwipeId : eff.acquiredSwipeId,
                                acquiredTick: anchorChanged ? nextValidFromTick : eff.acquiredTick,
                            });
                        }
                    } else if (eff.epistemicState === 'false_belief' && !desiredMap.has(hk)) {
                        nextRows.push({
                            holderKey: hk,
                            holderRaw: eff.holderRaw,
                            epistemicState: 'false_belief',
                            sourceEntityKey: eff.sourceEntityKey || '',
                            sourceEntityRaw: eff.sourceEntityRaw || '',
                            believedFactText: eff.believedFactText || '',
                            acquiredMesId: anchorChanged ? nextMesId : eff.acquiredMesId,
                            acquiredSwipeId: anchorChanged ? nextSwipeId : eff.acquiredSwipeId,
                            acquiredTick: anchorChanged ? nextValidFromTick : eff.acquiredTick,
                        });
                    }
                }
                const existingTruthKeys = new Set(
                    nextRows
                        .filter(r => TRUTH_EPISTEMIC_STATES.has(r.epistemicState))
                        .map(r => r.holderKey),
                );
                for (const [hk, hr] of desiredMap.entries()) {
                    if (existingTruthKeys.has(hk)) continue;
                    nextRows.push({
                        holderKey: hk,
                        holderRaw: hr,
                        epistemicState: 'direct_witness',
                        sourceEntityKey: '',
                        sourceEntityRaw: '',
                        believedFactText: '',
                        acquiredMesId: nextMesId,
                        acquiredSwipeId: nextSwipeId,
                        acquiredTick: nextValidFromTick,
                    });
                }
            } else if (switchingToPublic) {
                // Preserve any active false_belief provenance while removing stale truth-witness rows.
                for (const eff of effectiveByHolder.values()) {
                    if (eff.epistemicState !== 'false_belief') continue;
                    nextRows.push({
                        holderKey: eff.holderKey,
                        holderRaw: eff.holderRaw,
                        epistemicState: 'false_belief',
                        sourceEntityKey: eff.sourceEntityKey || '',
                        sourceEntityRaw: eff.sourceEntityRaw || '',
                        believedFactText: eff.believedFactText || '',
                        acquiredMesId: anchorChanged ? nextMesId : eff.acquiredMesId,
                        acquiredSwipeId: anchorChanged ? nextSwipeId : eff.acquiredSwipeId,
                        acquiredTick: anchorChanged ? nextValidFromTick : eff.acquiredTick,
                    });
                }
            } else if (anchorChanged) {
                for (const eff of effectiveByHolder.values()) {
                    nextRows.push({
                        holderKey: eff.holderKey,
                        holderRaw: eff.holderRaw,
                        epistemicState: eff.epistemicState,
                        sourceEntityKey: eff.sourceEntityKey || '',
                        sourceEntityRaw: eff.sourceEntityRaw || '',
                        believedFactText: eff.believedFactText || '',
                        acquiredMesId: nextMesId,
                        acquiredSwipeId: nextSwipeId,
                        acquiredTick: nextValidFromTick,
                    });
                }
            }

            if (anchorChanged) {
                // Edge anchor itself moved: replace all rows on this branch with active-timeline rows at new anchor.
                this._stmts.deleteEpistemicsForEdgeOnBranch.run(resolvedId, cleanBranchId);
            } else {
                // Anchor unchanged: remove only active-timeline rows so inactive-swipe rows stay untouched.
                for (let i = 0; i < preActiveEpRows.length; i++) {
                    const r = preActiveEpRows[i];
                    this._stmts.deleteEpistemicExact.run(
                        resolvedId,
                        cleanBranchId,
                        r.holderKey,
                        r.acquiredMesId,
                        r.acquiredSwipeId,
                    );
                }
            }
            for (let i = 0; i < nextRows.length; i++) {
                const r = nextRows[i];
                this._stmts.upsertEpistemic.run(
                    resolvedId,
                    r.holderKey,
                    r.holderRaw,
                    r.epistemicState,
                    r.sourceEntityKey || '',
                    r.sourceEntityRaw || '',
                    r.believedFactText || '',
                    r.acquiredMesId,
                    r.acquiredSwipeId,
                    r.acquiredTick,
                    cleanBranchId,
                );
            }
        }

        // H1: Advance branch head/tick whenever unpinned (or newly placed at a higher turn)
        // so unpinned memories never disappear past `branches.head_mes_id` or 404 on later edits.
        if (!nextPinned && nextMesId > timeline.headMesId) {
            this._stmts.advanceBranchHeadAndTick.run(nextMesId, nextValidFromTick, now, cleanBranchId);
        } else {
            this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
        }
        updatedRow = this._stmts.getEdgeFullById.get(resolvedId);
        const postTimeline = this.resolveTimeline(cleanBranchId);
        const postSegByBranch = new Map(postTimeline.segments.map(s => [s.branchId, s]));
        updatedEpistemics = this._loadActiveEpistemicsMapForEdgeIds(
            [resolvedId],
            postTimeline,
            postSegByBranch,
        ).get(resolvedId) || [];
    });

    this._markMutated();
    return {
        edgeId: resolvedId,
        edge: updatedRow ? hydrateEdgeRow(updatedRow, updatedEpistemics) : null,
    };
}

/**
 * Restores a superseded or expired edge on `branchId` (with H5 CoW isolation and inherited
 * materialization), returning the resolved `edgeId`.
 */
export function restoreSupersededEdgeImpl({ branchId, edgeId } = {}) {
    this._assertWritable('restoreSupersededEdge');
    const cleanBranchId = String(branchId ?? '').trim();
    const cleanEdgeId = String(edgeId ?? '').trim();
    if (!cleanBranchId) {
        const err = new Error('restoreSupersededEdge requires a non-empty branchId.');
        err.statusCode = 400;
        throw err;
    }
    if (!cleanEdgeId) {
        const err = new Error('restoreSupersededEdge requires a non-empty edgeId.');
        err.statusCode = 400;
        throw err;
    }

    let resolvedId = cleanEdgeId;
    let restoredSupersessions = 0;
    let clearedExpiry = false;
    let didMutate = false;
    const now = Date.now();

    this._runInTransaction(() => {
        const { timeline, existing } = this._resolveBranchVisibleEdge(cleanBranchId, cleanEdgeId);
        const targetingSups = [];
        let hasInheritedSup = false;
        for (let i = 0; i < timeline.segments.length; i++) {
            const seg = timeline.segments[i];
            if (seg.maxMesId < 0) continue;
            const sups = this._stmts.getSupersessionsInSegment.all(seg.branchId, seg.maxMesId);
            for (let j = 0; j < sups.length; j++) {
                if (sups[j].superseded_edge_id === cleanEdgeId) {
                    targetingSups.push(sups[j]);
                    if (sups[j].branch_id !== cleanBranchId) hasInheritedSup = true;
                }
            }
        }

        // M2: True no-op restore returns BEFORE CoW/materialization so inherited branches
        // aren't detached or mutated unnecessarily and caches stay strictly accurate.
        if (targetingSups.length === 0 && existing.valid_until_tick === null) {
            return;
        }

        let affectedMinMesId = existing.source_mes_id;
        for (let i = 0; i < targetingSups.length; i++) {
            if (targetingSups[i].source_mes_id < affectedMinMesId) {
                affectedMinMesId = targetingSups[i].source_mes_id;
            }
        }
        if (this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId) > 0) {
            didMutate = true;
        }

        if (existing.branch_id !== cleanBranchId || hasInheritedSup) {
            const idMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
            resolvedId = idMap.get(cleanEdgeId) ?? cleanEdgeId;
            didMutate = true;
        }

        restoredSupersessions = this._stmts.deleteSupersessionsForTargetOnBranch
            .run(resolvedId, cleanBranchId).changes;
        clearedExpiry = this._stmts.clearEdgeValidUntil
            .run(resolvedId, cleanBranchId).changes > 0;
        if (restoredSupersessions > 0 || clearedExpiry) {
            didMutate = true;
        }
        this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
    });

    if (didMutate) {
        this._markMutated();
    }
    return {
        edgeId: resolvedId,
        restoredSupersessions,
        clearedExpiry,
    };
}

/**
 * Permanently deletes an episodic memory on `branchId` (with H5 CoW isolation and inherited
 * materialization so parent and forked sibling branches remain completely untouched).
 */
export function deleteEdgeImpl({ branchId, edgeId } = {}) {
    this._assertWritable('deleteEdge');
    const cleanBranchId = String(branchId ?? '').trim();
    const cleanEdgeId = String(edgeId ?? '').trim();
    if (!cleanBranchId) {
        const err = new Error('deleteEdge requires a non-empty branchId.');
        err.statusCode = 400;
        throw err;
    }
    if (!cleanEdgeId) {
        const err = new Error('deleteEdge requires a non-empty edgeId.');
        err.statusCode = 400;
        throw err;
    }

    let resolvedId = cleanEdgeId;
    let deleted = false;
    const now = Date.now();

    this._runInTransaction(() => {
        const { existing } = this._resolveBranchVisibleEdge(cleanBranchId, cleanEdgeId);
        this._copyOnWriteForkedChildrenTx(cleanBranchId, existing.source_mes_id);

        if (existing.branch_id !== cleanBranchId) {
            const idMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
            resolvedId = idMap.get(cleanEdgeId) ?? cleanEdgeId;
        }

        deleted = this._stmts.deleteEdgeByIdOnBranch.run(resolvedId, cleanBranchId).changes > 0;
        this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
    });

    if (deleted) {
        this._markMutated();
    }
    return {
        edgeId: resolvedId,
        deleted,
    };
}

/**
 * Standalone append-only thread status event helper with H5 CoW isolation for forked children.
 */
export function recordThreadEventImpl({
    branchId,
    targetEdgeId = null,
    edgeId = null,
    sourceMesId = null,
    mesId = null,
    sourceSwipeId = 0,
    swipeId = undefined,
    threadStatus = null,
    status = null,
    causedByEdgeId = null,
    eventId = null,
} = {}) {
    this._assertWritable('recordThreadEvent');
    const cleanBranchId = String(branchId ?? '').trim();
    const cleanTarget = String(targetEdgeId ?? edgeId ?? '').trim();
    const safeMesId = toIntOrNull(sourceMesId ?? mesId);
    const rawStatus = String(threadStatus ?? status ?? '').trim().toLowerCase();
    if (!cleanBranchId) throw new Error('recordThreadEvent requires a non-empty branchId.');
    if (!cleanTarget) throw new Error('recordThreadEvent requires a non-empty targetEdgeId.');
    if (safeMesId === null || safeMesId < 0) {
        throw new Error('recordThreadEvent requires a non-negative integer sourceMesId.');
    }
    if (!THREAD_STATUS_SET.has(rawStatus)) {
        throw new Error(`Invalid threadStatus '${rawStatus}'.`);
    }
    const targetMeta = this._stmts.getEdgeMetaById.get(cleanTarget);
    if (!targetMeta) {
        throw new Error(`Edge '${cleanTarget}' does not exist.`);
    }

    let validCausedBy = null;
    if (causedByEdgeId !== null && causedByEdgeId !== undefined && String(causedByEdgeId).trim() !== '') {
        const cleanCause = String(causedByEdgeId).trim();
        if (cleanCause !== cleanTarget && this._stmts.edgeExists.get(cleanCause)) {
            validCausedBy = cleanCause;
        }
    }
    const safeSwipeId = Math.max(0, toIntOrDefault(swipeId !== undefined ? swipeId : sourceSwipeId, 0));
    const resolvedEventId = String(eventId ?? '').trim() || `tev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();

    this._runInTransaction(() => {
        const branchRow = this._stmts.getBranch.get(cleanBranchId);
        if (!branchRow) {
            this._stmts.insertBranch.run(cleanBranchId, '', '', null, null, safeMesId, safeMesId, now, now, '', '', 0);
        } else {
            const affectedMinMesId = Math.min(safeMesId, targetMeta.source_mes_id);
            this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId);
        }
        this._stmts.insertThreadEvent.run(
            resolvedEventId,
            cleanTarget,
            cleanBranchId,
            safeMesId,
            safeSwipeId,
            rawStatus,
            validCausedBy,
            now,
        );
        this._stmts.advanceBranchHeadAndTick.run(safeMesId, branchRow?.current_tick ?? safeMesId, now, cleanBranchId);
    });

    this._markMutated();
    return { eventId: resolvedEventId };
}

/**
 * Marks edges as consolidated into a Markdown vault page (Track D), CoW-isolating any
 * forked children/grandchildren and materializing inherited ancestor edges ONCE per call
 * so `materializedIdMap` maps every inherited edge cleanly without mutating parent rows (H1 + H5).
 */
export function markEdgesConsolidatedImpl({ branchId = null, edgeIds = [], consolidatedPageRel = '', consolidatedAt = Date.now() } = {}) {
    this._assertWritable('markEdgesConsolidated');
    const ids = Array.isArray(edgeIds)
        ? [...new Set(edgeIds.map(id => String(id ?? '').trim()).filter(Boolean))]
        : [];
    if (ids.length === 0) return { updatedCount: 0 };

    const cleanBranchId = branchId !== null && branchId !== undefined ? String(branchId).trim() : '';
    const cleanRel = String(consolidatedPageRel ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const ts = toIntOrDefault(consolidatedAt, Date.now());
    let updatedCount = 0;

    this._runInTransaction(() => {
        const metaById = new Map();
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            const meta = this._stmts.getEdgeMetaById.get(id);
            if (meta) metaById.set(id, meta);
        }

        if (cleanBranchId) {
            const branchRow = this._stmts.getBranch.get(cleanBranchId);
            if (!branchRow) return;

            const timeline = this.resolveTimeline(cleanBranchId);
            const segmentByBranchId = new Map();
            for (let i = 0; i < timeline.segments.length; i++) {
                const seg = timeline.segments[i];
                segmentByBranchId.set(seg.branchId, seg);
            }

            let minAffectedMesId = Infinity;
            let hasVisibleInheritedEdge = false;
            const preResolvedCowIds = new Map();

            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                const meta = metaById.get(id);
                if (!meta) continue;
                if (meta.branch_id === cleanBranchId) {
                    if (meta.source_mes_id < minAffectedMesId) minAffectedMesId = meta.source_mes_id;
                    continue;
                }
                const seg = segmentByBranchId.get(meta.branch_id);
                if (seg && meta.source_mes_id >= seg.minMesId && meta.source_mes_id <= seg.maxMesId) {
                    hasVisibleInheritedEdge = true;
                    if (meta.source_mes_id < minAffectedMesId) minAffectedMesId = meta.source_mes_id;
                    continue;
                }
                // Multi-batch consolidation seam: if cleanBranchId was already materialized in an earlier
                // batch of finalizeMemoryConsolidation, map the Stage-1 ancestor ID to cleanBranchId's CoW row.
                const existingCowId = this._findExistingCowEdgeOnBranch(cleanBranchId, id, meta);
                if (existingCowId) {
                    const cowMeta = this._stmts.getEdgeMetaById.get(existingCowId);
                    if (cowMeta && cowMeta.branch_id === cleanBranchId) {
                        preResolvedCowIds.set(id, existingCowId);
                        metaById.set(existingCowId, cowMeta);
                        if (cowMeta.source_mes_id < minAffectedMesId) minAffectedMesId = cowMeta.source_mes_id;
                    }
                }
            }

            if (Number.isFinite(minAffectedMesId)) {
                this._copyOnWriteForkedChildrenTx(cleanBranchId, minAffectedMesId);
            }

            const materializedIdMap = hasVisibleInheritedEdge
                ? this._materializeInheritedRowsOntoBranchTx(cleanBranchId)
                : null;

            const seenTargetIds = new Set();
            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                const targetId = materializedIdMap?.get(id)
                    ?? preResolvedCowIds.get(id)
                    ?? id;
                if (seenTargetIds.has(targetId)) continue;
                const targetMeta = (targetId === id ? metaById.get(id) : null)
                    ?? this._stmts.getEdgeMetaById.get(targetId);
                // Cross-branch pollution guard: never mutate another branch's row!
                if (!targetMeta || targetMeta.branch_id !== cleanBranchId) continue;
                seenTargetIds.add(targetId);
                const res = this._stmts.markConsolidated.run(ts, cleanRel, targetId);
                updatedCount += res.changes;
            }
            return;
        }

        // Legacy direct callers omitting branchId: pre-compute minMesId per owner branch and CoW forked children once.
        const minMesIdByOwnerBranch = new Map();
        for (let i = 0; i < ids.length; i++) {
            const meta = metaById.get(ids[i]);
            if (!meta) continue;
            const prevMin = minMesIdByOwnerBranch.get(meta.branch_id);
            if (prevMin === undefined || meta.source_mes_id < prevMin) {
                minMesIdByOwnerBranch.set(meta.branch_id, meta.source_mes_id);
            }
        }
        for (const [ownerBranchId, minMesId] of minMesIdByOwnerBranch.entries()) {
            this._copyOnWriteForkedChildrenTx(ownerBranchId, minMesId);
        }

        for (let i = 0; i < ids.length; i++) {
            const res = this._stmts.markConsolidated.run(ts, cleanRel, ids[i]);
            updatedCount += res.changes;
        }
    });

    if (updatedCount > 0) this._markMutated();
    return { updatedCount };
}

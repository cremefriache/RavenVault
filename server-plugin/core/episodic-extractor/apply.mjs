/**
 * RavenVault Episodic Extractor: Stage-2 validated reply finalizer and end-to-end turn-delta extraction runner.
 */
import { createHash } from 'node:crypto';
import { sanitizeInlineText } from '../doc-compiler.mjs';
import {
    assignBatchSlotClocks,
    DEFAULT_NARRATIVE_CLOCK,
    maxNarrativeClock,
    normalizeNarrativeClock,
} from '../temporal-anchor.mjs';
import {
    assertValidLedger,
    computeUnsplitBatchSha256,
    DEFAULT_EXTRACTION_WINDOW,
    deriveDeterministicEdgeId,
    getSourceMesId,
    isPlainObject,
    MAX_STORY_TIME_LABEL_CHARS,
    planAdaptiveExtractionBatches,
    prepareEpisodicExtraction,
    resolvePublicStoryTimeHint,
    resolveSlotSwipeId,
    sanitizePromptHandleMap,
    toFiniteNumber,
    toNonNegativeInt,
    toSafeNonNegativeInt,
    truncateSurrogateSafe,
} from './prompts.mjs';
import { parseAndValidateExtractionDelta } from './validator.mjs';

function ledgerBranchExists(ledger, branchId) {
    if (typeof ledger.hasBranch === 'function') {
        return Boolean(ledger.hasBranch(branchId));
    }
    if (ledger.branches instanceof Map) {
        return ledger.branches.has(branchId);
    }
    return true;
}

function hasPriorTurnRowsInLedger(ledger, branchId, mesId, swipeId) {
    if (mesId < 0 || swipeId < 0) return false;
    if (typeof ledger.hasTurnState === 'function') {
        return Boolean(ledger.hasTurnState({ branchId, mesId, swipeId }));
    }
    if (!ledgerBranchExists(ledger, branchId)) {
        return false;
    }
    if (ledger.hasExtractionLog({ branchId, mesId, swipeId })) {
        return true;
    }
    const existing = ledger.getActiveEdges({
        branchId,
        headMesId: mesId,
        activeSwipes: { [mesId]: swipeId },
        includeSuperseded: true,
        includeExpired: true,
    });
    if (Array.isArray(existing) && existing.some(
        edge => getSourceMesId(edge) === mesId
            && toSafeNonNegativeInt(edge?.sourceSwipeId ?? edge?.source_swipe_id, 0) === swipeId,
    )) {
        return true;
    }
    if (Array.isArray(ledger.supersessions) && ledger.supersessions.some(
        sup => sup?.branchId === branchId && sup?.sourceMesId === mesId && (sup?.sourceSwipeId ?? 0) === swipeId,
    )) {
        return true;
    }
    if (Array.isArray(ledger.epistemics) && ledger.epistemics.some(
        ep => ep?.branchId === branchId && ep?.acquiredMesId === mesId && (ep?.acquiredSwipeId ?? 0) === swipeId,
    )) {
        return true;
    }
    return false;
}

function clearPriorTurnRowsInLedger({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    mesId,
    swipeId,
    tick,
    contentSha256 = '',
    messageHash = undefined,
    messageHashes = undefined,
}) {
    if (!ledgerBranchExists(ledger, branchId)) {
        return false;
    }
    const hasPrior = hasPriorTurnRowsInLedger(ledger, branchId, mesId, swipeId);
    const hasHashesInput = messageHash !== undefined || messageHashes !== undefined;
    if (!hasPrior && !hasHashesInput) {
        return false;
    }
    const clearPayload = {
        branchId,
        mesId,
        swipeId,
        tick,
        contentSha256: hasPrior ? contentSha256 : '',
        edges: [],
        supersessions: [],
        supersedeEdges: [],
        epistemics: [],
        threadUpdates: [],
        resolveThreads: [],
        reopenThreads: [],
        replace: true,
        replaceExisting: true,
    };
    if (parentBranchId !== undefined) clearPayload.parentBranchId = parentBranchId;
    if (forkMesId !== undefined) clearPayload.forkMesId = forkMesId;
    if (messageHash !== undefined) clearPayload.messageHash = messageHash;
    if (messageHashes !== undefined) clearPayload.messageHashes = messageHashes;
    const writeRes = ledger.recordTurnDelta(clearPayload);
    return writeRes?.replacedPriorRows !== undefined
        ? Boolean(writeRes.replacedPriorRows)
        : hasPrior;
}

/**
 * Pure Stage 2 (used by Track E `/episodic/extract/finalize` after browser `ctx.generateRaw`,
 * and internally by `extractAndApplyTurnDelta`):
 * Validates `rawReply` with Poka-Yoke rules, assigns deterministic UUIDs for `temp_id` causal
 * and supersession links, and writes atomically via `ledger.recordTurnDelta`.
 */
export function applyValidatedExtractionReply({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    targetMesId,
    targetSwipeId = 0,
    batchStartMesId = null,
    batchTargetTurns = null,
    contentSha256 = '',
    currentTick = 0,
    rawReply,
    presentCharacters = [],
    storyTimeHint = '',
    currentClock = null,
    activeEdges = null,
    promptHandleMap = null,
    replace = false,
    replaceExisting = false,
    isEdit = false,
    clearTurn = false,
    activeSwipes = null,
    messageHash = undefined,
    messageHashes = undefined,
    wireFormat = 'auto',
    finishReason = '',
} = {}) {
    assertValidLedger(ledger);
    const cleanBranchId = sanitizeInlineText(branchId);
    if (!cleanBranchId) {
        const err = new Error('branchId is required for episodic extraction.');
        err.statusCode = 400;
        throw err;
    }

    const safeMesId = toNonNegativeInt(targetMesId, -1);
    if (safeMesId < 0) {
        const err = new Error('targetMesId must be a non-negative integer.');
        err.statusCode = 400;
        throw err;
    }

    const safeSwipeId = toSafeNonNegativeInt(targetSwipeId, 0);
    const safeTick = toSafeNonNegativeInt(currentTick, safeMesId);
    const cleanHash = sanitizeInlineText(contentSha256);
    const fallbackStoryTime = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);
    const isExplicitReplace = replace === true || replaceExisting === true;
    const shouldReplaceTurn = isExplicitReplace || isEdit === true;

    const priorEdgeCeilingMesId = (!shouldReplaceTurn && batchStartMesId !== null && batchStartMesId !== undefined)
        ? Math.max(0, Math.min(safeMesId, toNonNegativeInt(batchStartMesId, safeMesId)))
        : safeMesId;
    const resolvedBaseClock = currentClock !== null && currentClock !== undefined
        ? normalizeNarrativeClock(currentClock)
        : (priorEdgeCeilingMesId > 0 && typeof ledger.getNarrativeClock === 'function'
            ? normalizeNarrativeClock(ledger.getNarrativeClock({
                branchId: cleanBranchId,
                headMesId: priorEdgeCeilingMesId - 1,
                ...(activeSwipes ? { activeSwipes } : {}),
            }))
            : { ...DEFAULT_NARRATIVE_CLOCK });

    if (clearTurn === true) {
        const didClear = clearPriorTurnRowsInLedger({
            ledger,
            branchId: cleanBranchId,
            parentBranchId,
            forkMesId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            tick: safeTick,
            messageHash,
            messageHashes,
        });
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: didClear,
            skipReason: 'cleared_turn',
            reason: 'cleared_turn',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: fallbackStoryTime,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    // Idempotency guard via `extraction_log` (bypassed when caller explicitly requests `replace: true`).
    if (!isExplicitReplace && cleanHash && ledger.hasExtractionLog({
        branchId: cleanBranchId,
        mesId: safeMesId,
        swipeId: safeSwipeId,
        contentSha256: cleanHash,
    })) {
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: false,
            skipReason: 'already_extracted',
            reason: 'already_extracted',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: fallbackStoryTime,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const resolvedActiveEdges = Array.isArray(activeEdges)
        ? activeEdges
        : (priorEdgeCeilingMesId > 0
            ? (ledger.getActiveEdges({
                branchId: cleanBranchId,
                headMesId: priorEdgeCeilingMesId - 1,
                currentTick: safeTick,
                ...(activeSwipes ? { activeSwipes } : {}),
            }) || [])
            : []);

    const effectiveStoryTimeHint = resolvePublicStoryTimeHint(fallbackStoryTime, resolvedActiveEdges);

    const resolvedPromptHandleMap = (promptHandleMap instanceof Map || isPlainObject(promptHandleMap))
        ? sanitizePromptHandleMap(promptHandleMap)
        : promptHandleMap;

    const validated = parseAndValidateExtractionDelta(rawReply, {
        activeEdges: resolvedActiveEdges,
        presentCharacters,
        defaultTick: safeTick,
        targetMesId: safeMesId,
        batchStartMesId: !shouldReplaceTurn ? batchStartMesId : null,
        storyTimeHint: effectiveStoryTimeHint,
        currentClock: resolvedBaseClock,
        promptHandleMap: resolvedPromptHandleMap,
        wireFormat,
        finishReason,
    });

    if (!validated.ok) {
        return {
            ok: false,
            skipped: false,
            clearedPriorTurn: false,
            skipReason: null,
            reason: null,
            edgesInserted: 0,
            statusCode: validated.statusCode,
            error: validated.error,
            warnings: validated.warnings,
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: effectiveStoryTimeHint,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const { delta } = validated;
    const endClock = {
        timeEpoch: delta.timeEpoch,
        storyDay: delta.storyDay,
    };
    const hasClockAdvance = Boolean(delta.clockAdvanced);
    const hashSeed = cleanHash || createHash('sha256').update(String(rawReply), 'utf8').digest('hex');

    // Normalize multi-turn batch commit slots (`batchTargetTurns`) when committing >1 unedited turns in one call
    // so each extracted edge is attributed to its exact assistant `(mesId, swipeId)` for `<2ms` per-turn swipe/edit rollback.
    const normalizedBatchSlots = [];
    if (!shouldReplaceTurn && Array.isArray(batchTargetTurns) && batchTargetTurns.length > 1) {
        const seenSlotMes = new Set();
        for (const slot of batchTargetTurns) {
            if (!slot || typeof slot !== 'object') continue;
            const slotMes = toNonNegativeInt(slot.mesId, -1);
            if (slotMes < 0 || slotMes > safeMesId || seenSlotMes.has(slotMes)) continue;
            seenSlotMes.add(slotMes);
            normalizedBatchSlots.push({
                mesId: slotMes,
                swipeId: toSafeNonNegativeInt(slot.swipeId, 0),
                messageHash: typeof slot.messageHash === 'string' && slot.messageHash ? slot.messageHash : undefined,
            });
        }
        if (!seenSlotMes.has(safeMesId)) {
            normalizedBatchSlots.push({
                mesId: safeMesId,
                swipeId: safeSwipeId,
                messageHash: typeof messageHash === 'string' && messageHash ? messageHash : undefined,
            });
        }
        normalizedBatchSlots.sort((a, b) => a.mesId - b.mesId);
    }

    if (normalizedBatchSlots.length > 1) {
        const snapToSlotMesId = rawMes => {
            const target = Number.isInteger(rawMes) ? rawMes : safeMesId;
            for (let s = 0; s < normalizedBatchSlots.length; s++) {
                if (normalizedBatchSlots[s].mesId >= target) {
                    return normalizedBatchSlots[s].mesId;
                }
            }
            return safeMesId;
        };
        const slotByMesId = new Map(normalizedBatchSlots.map(s => [s.mesId, s]));
        const assignedMesByIdx = delta.edges.map(e => snapToSlotMesId(e.sourceMesId));

        // Topological & supersession monotonicity: advance any child/superseding edge's `assignedMesId`
        // to `>= parent/superseded.assignedMesId` so ascending `mesId` `recordTurnDelta` writes satisfy
        // all intra-batch `caused_by`, `supersede_edges`, and `thread_updates` targets cleanly.
        const tempIdToIdxLocal = new Map();
        for (let i = 0; i < delta.edges.length; i++) {
            if (delta.edges[i].tempId) tempIdToIdxLocal.set(delta.edges[i].tempId, i);
        }
        for (let pass = 0; pass < delta.edges.length; pass++) {
            let changed = false;
            for (let i = 0; i < delta.edges.length; i++) {
                const parentTemp = delta.edges[i].causedByTempId;
                if (parentTemp && tempIdToIdxLocal.has(parentTemp)) {
                    const pIdx = tempIdToIdxLocal.get(parentTemp);
                    if (assignedMesByIdx[i] < assignedMesByIdx[pIdx]) {
                        assignedMesByIdx[i] = assignedMesByIdx[pIdx];
                        changed = true;
                    }
                }
            }
            for (const sup of delta.supersessions) {
                if (
                    sup.supersededTempId
                    && sup.supersedingTempId
                    && tempIdToIdxLocal.has(sup.supersededTempId)
                    && tempIdToIdxLocal.has(sup.supersedingTempId)
                ) {
                    const oldIdx = tempIdToIdxLocal.get(sup.supersededTempId);
                    const newIdx = tempIdToIdxLocal.get(sup.supersedingTempId);
                    if (assignedMesByIdx[newIdx] < assignedMesByIdx[oldIdx]) {
                        assignedMesByIdx[newIdx] = assignedMesByIdx[oldIdx];
                        changed = true;
                    }
                }
            }
            if (!changed) break;
        }

        const tempIdToEdgeId = new Map();
        const edgeIdByIdx = [];
        for (let i = 0; i < delta.edges.length; i++) {
            const edge = delta.edges[i];
            const slotMes = assignedMesByIdx[i];
            const slot = slotByMesId.get(slotMes);
            const edgeId = deriveDeterministicEdgeId({
                branchId: cleanBranchId,
                mesId: slotMes,
                swipeId: slot.swipeId,
                contentSha256: hashSeed,
                index: i,
                tempId: edge.tempId || '',
            });
            edgeIdByIdx.push(edgeId);
            if (edge.tempId) tempIdToEdgeId.set(edge.tempId, edgeId);
        }

        const slotClockMap = assignBatchSlotClocks({
            baseClock: resolvedBaseClock,
            endClock,
            slotMesIds: normalizedBatchSlots.map(s => s.mesId),
            edgeMeta: delta.edges.map((edge, i) => ({
                sourceMesId: assignedMesByIdx[i],
                timeEpoch: edge.timeEpoch,
                eventDay: edge.eventDay,
            })),
        });

        const edgesByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        const epistemicsByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        const supersessionsByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        const threadUpdatesByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        for (let i = 0; i < delta.edges.length; i++) {
            const edge = delta.edges[i];
            const slotMes = assignedMesByIdx[i];
            const slot = slotByMesId.get(slotMes);
            const slotClock = slotClockMap.get(slotMes) ?? endClock;
            const edgeId = edgeIdByIdx[i];
            const resolvedCausedBy = edge.causedByEdgeId
                || (edge.causedByTempId ? (tempIdToEdgeId.get(edge.causedByTempId) ?? null) : null);
            const slotTick = slotMes === safeMesId ? safeTick : Math.min(safeTick, slotMes);

            // Align pre-transition edges to their slot's clock so rewinding to a pre-sleep
            // slot never leaks post-sleep `(timeEpoch, storyDay)` from `edges` into the clock.
            const isPreTransitionSlot = slotClock.timeEpoch < endClock.timeEpoch
                || (slotClock.timeEpoch === endClock.timeEpoch && slotClock.storyDay < endClock.storyDay);
            const edgeTimeEpoch = isPreTransitionSlot ? slotClock.timeEpoch : edge.timeEpoch;
            const edgeStoryDay = isPreTransitionSlot ? slotClock.storyDay : edge.storyDay;
            let edgeEventDay = edge.eventDay;
            let edgeStoryTimeLabel = edge.storyTimeLabel;
            if (isPreTransitionSlot) {
                if (slotClock.timeEpoch < endClock.timeEpoch || edge.eventDay === slotClock.storyDay) {
                    edgeEventDay = null;
                }
                if (edge._hasExplicitStoryTimeLabel !== true && edge.storyTimeLabel !== effectiveStoryTimeHint) {
                    edgeStoryTimeLabel = effectiveStoryTimeHint;
                }
            }

            edgesByMes.get(slotMes).push({
                edgeId,
                subjectKey: edge.subjectKey,
                subjectRaw: edge.subjectRaw,
                predicate: edge.predicate,
                objectKey: edge.objectKey,
                objectRaw: edge.objectRaw,
                factText: edge.factText,
                edgeKind: edge.edgeKind,
                validFromTick: edge.validFromTick === safeTick ? slotTick : Math.min(edge.validFromTick, slotTick),
                validUntilTick: edge.validUntilTick,
                storyTimeLabel: edgeStoryTimeLabel,
                eventTimeLabel: edge.eventTimeLabel,
                timeEpoch: edgeTimeEpoch,
                storyDay: edgeStoryDay,
                eventDay: edgeEventDay,
                arcId: edge.arcId,
                causedByEdgeId: resolvedCausedBy,
                threadStatus: edge.threadStatus,
                baseSalience: edge.baseSalience,
                decayRate: edge.decayRate,
                visibility: edge.visibility,
                sceneLocationKey: edge.sceneLocationKey,
                confidence: edge.confidence,
            });

            for (const ep of edge.epistemics) {
                epistemicsByMes.get(slotMes).push({
                    edgeId,
                    holderKey: ep.holderKey,
                    holderRaw: ep.holderRaw,
                    epistemicState: ep.epistemicState,
                    sourceEntityKey: ep.sourceEntityKey,
                    sourceEntityRaw: ep.sourceEntityRaw,
                    believedFactText: ep.believedFactText,
                    acquiredMesId: slotMes,
                    acquiredSwipeId: slot.swipeId,
                    acquiredTick: slotTick,
                });
            }
        }

        for (const sup of delta.supersessions) {
            const resolvedSupersededId = sup.supersededEdgeId
                || (sup.supersededTempId ? (tempIdToEdgeId.get(sup.supersededTempId) ?? null) : null);
            if (!resolvedSupersededId) continue;
            const resolvedSupersedingId = sup.supersedingEdgeId
                || (sup.supersedingTempId ? (tempIdToEdgeId.get(sup.supersedingTempId) ?? null) : null);
            let supSlotMes = sup.supersedingTempId && tempIdToIdxLocal.has(sup.supersedingTempId)
                ? assignedMesByIdx[tempIdToIdxLocal.get(sup.supersedingTempId)]
                : safeMesId;
            if (sup.supersededTempId && tempIdToIdxLocal.has(sup.supersededTempId)) {
                supSlotMes = Math.max(supSlotMes, assignedMesByIdx[tempIdToIdxLocal.get(sup.supersededTempId)]);
            }
            if (!supersessionsByMes.has(supSlotMes)) supSlotMes = safeMesId;
            const supSlotTick = supSlotMes === safeMesId ? sup.supersededAtTick : Math.min(sup.supersededAtTick, supSlotMes);
            supersessionsByMes.get(supSlotMes).push({
                supersededEdgeId: resolvedSupersededId,
                supersedingEdgeId: resolvedSupersedingId,
                reason: sup.reason,
                supersededAtTick: supSlotTick,
            });
        }

        for (const tu of delta.threadUpdates) {
            const resolvedThreadEdgeId = tu.edgeId
                || (tu.targetThreadTempId ? (tempIdToEdgeId.get(tu.targetThreadTempId) ?? null) : null);
            if (!resolvedThreadEdgeId) continue;
            const resolvedCausedBy = tu.causedByEdgeId
                || (tu.causedByTempId ? (tempIdToEdgeId.get(tu.causedByTempId) ?? null) : null);
            let tuSlotMes = tu.causedByTempId && tempIdToIdxLocal.has(tu.causedByTempId)
                ? assignedMesByIdx[tempIdToIdxLocal.get(tu.causedByTempId)]
                : safeMesId;
            if (tu.targetThreadTempId && tempIdToIdxLocal.has(tu.targetThreadTempId)) {
                tuSlotMes = Math.max(tuSlotMes, assignedMesByIdx[tempIdToIdxLocal.get(tu.targetThreadTempId)]);
            }
            if (!threadUpdatesByMes.has(tuSlotMes)) tuSlotMes = safeMesId;
            threadUpdatesByMes.get(tuSlotMes).push(
                resolvedCausedBy
                    ? { edgeId: resolvedThreadEdgeId, status: tu.status, causedByEdgeId: resolvedCausedBy }
                    : { edgeId: resolvedThreadEdgeId, status: tu.status },
            );
        }

        const finalSlotHash = cleanHash || hashSeed;
        if (
            typeof ledger.hasExtractionLog === 'function'
            && ledger.hasExtractionLog({
                branchId: cleanBranchId,
                mesId: safeMesId,
                swipeId: safeSwipeId,
                contentSha256: finalSlotHash,
            })
        ) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'already_extracted',
                reason: 'already_extracted',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: validated.warnings,
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: delta.storyTimeLabel,
                timeEpoch: resolvedBaseClock.timeEpoch,
                storyDay: resolvedBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }

        const runBatchSlots = () => {
            const allInsertedEdgeIds = [];
            const allInsertedSupIds = [];
            const allUpdatedThreadIds = [];
            for (let s = 0; s < normalizedBatchSlots.length; s++) {
                const slot = normalizedBatchSlots[s];
                const isFinalSlot = slot.mesId === safeMesId;
                const slotHash = isFinalSlot ? finalSlotHash : `batch_${hashSeed.slice(0, 48)}_m${slot.mesId}`;
                const slotClock = slotClockMap.get(slot.mesId) ?? endClock;
                const slotPayload = {
                    branchId: cleanBranchId,
                    mesId: slot.mesId,
                    swipeId: slot.swipeId,
                    tick: isFinalSlot ? safeTick : Math.min(safeTick, slot.mesId),
                    contentSha256: slotHash,
                    timeEpoch: slotClock.timeEpoch,
                    storyDay: slotClock.storyDay,
                    edges: edgesByMes.get(slot.mesId) || [],
                    supersessions: supersessionsByMes.get(slot.mesId) || [],
                    epistemics: epistemicsByMes.get(slot.mesId) || [],
                    threadUpdates: threadUpdatesByMes.get(slot.mesId) || [],
                };
                if (s === 0) {
                    if (parentBranchId !== undefined) slotPayload.parentBranchId = parentBranchId;
                    if (forkMesId !== undefined) slotPayload.forkMesId = forkMesId;
                }
                if (slot.messageHash !== undefined) {
                    slotPayload.messageHash = slot.messageHash;
                } else if (isFinalSlot && messageHashes !== undefined) {
                    slotPayload.messageHashes = messageHashes;
                }
                const wRes = ledger.recordTurnDelta(slotPayload);
                if (isFinalSlot && wRes?.skippedDuplicate) {
                    return { skippedDuplicate: true };
                }
                if (Array.isArray(wRes?.insertedEdgeIds)) {
                    allInsertedEdgeIds.push(...wRes.insertedEdgeIds);
                }
                if (Array.isArray(wRes?.insertedSupersessionIds)) {
                    allInsertedSupIds.push(...wRes.insertedSupersessionIds);
                }
                if (Array.isArray(wRes?.updatedThreadIds)) {
                    allUpdatedThreadIds.push(...wRes.updatedThreadIds);
                }
            }
            return {
                skippedDuplicate: false,
                allInsertedEdgeIds,
                allInsertedSupIds,
                allUpdatedThreadIds,
            };
        };

        const batchWriteRes = typeof ledger.runInTransaction === 'function'
            ? ledger.runInTransaction(runBatchSlots)
            : runBatchSlots();

        if (batchWriteRes.skippedDuplicate) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'already_extracted',
                reason: 'already_extracted',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: validated.warnings,
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: delta.storyTimeLabel,
                timeEpoch: resolvedBaseClock.timeEpoch,
                storyDay: resolvedBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }

        return {
            ok: true,
            skipped: false,
            clearedPriorTurn: false,
            skipReason: null,
            reason: null,
            edgesInserted: batchWriteRes.allInsertedEdgeIds.length,
            statusCode: 200,
            error: null,
            warnings: validated.warnings,
            insertedEdgeIds: batchWriteRes.allInsertedEdgeIds,
            insertedSupersessionIds: batchWriteRes.allInsertedSupIds,
            updatedThreadIds: batchWriteRes.allUpdatedThreadIds,
            storyTimeLabel: delta.storyTimeLabel,
            timeEpoch: endClock.timeEpoch,
            storyDay: endClock.storyDay,
            daysElapsed: delta.daysElapsed,
            timeSkipUnspecified: delta.timeSkipUnspecified,
            clockAdvanced: hasClockAdvance,
        };
    }

    // Assign deterministic UUIDs and resolve `temp_id` links before atomic ledger write.
    const tempIdToEdgeId = new Map();
    const edgeIdByIdx = [];
    for (let i = 0; i < delta.edges.length; i++) {
        const edge = delta.edges[i];
        const edgeId = deriveDeterministicEdgeId({
            branchId: cleanBranchId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            contentSha256: hashSeed,
            index: i,
            tempId: edge.tempId || '',
        });
        edgeIdByIdx.push(edgeId);
        if (edge.tempId) {
            tempIdToEdgeId.set(edge.tempId, edgeId);
        }
    }

    const ledgerEdges = [];
    const ledgerEpistemics = [];
    for (let i = 0; i < delta.edges.length; i++) {
        const edge = delta.edges[i];
        const edgeId = edgeIdByIdx[i];
        const resolvedCausedBy = edge.causedByEdgeId
            || (edge.causedByTempId ? (tempIdToEdgeId.get(edge.causedByTempId) ?? null) : null);

        ledgerEdges.push({
            edgeId,
            subjectKey: edge.subjectKey,
            subjectRaw: edge.subjectRaw,
            predicate: edge.predicate,
            objectKey: edge.objectKey,
            objectRaw: edge.objectRaw,
            factText: edge.factText,
            edgeKind: edge.edgeKind,
            validFromTick: edge.validFromTick,
            validUntilTick: edge.validUntilTick,
            storyTimeLabel: edge.storyTimeLabel,
            eventTimeLabel: edge.eventTimeLabel,
            timeEpoch: edge.timeEpoch,
            storyDay: edge.storyDay,
            eventDay: edge.eventDay,
            arcId: edge.arcId,
            causedByEdgeId: resolvedCausedBy,
            threadStatus: edge.threadStatus,
            baseSalience: edge.baseSalience,
            decayRate: edge.decayRate,
            visibility: edge.visibility,
            sceneLocationKey: edge.sceneLocationKey,
            confidence: edge.confidence,
        });

        for (const ep of edge.epistemics) {
            ledgerEpistemics.push({
                edgeId,
                holderKey: ep.holderKey,
                holderRaw: ep.holderRaw,
                epistemicState: ep.epistemicState,
                sourceEntityKey: ep.sourceEntityKey,
                sourceEntityRaw: ep.sourceEntityRaw,
                believedFactText: ep.believedFactText,
                acquiredMesId: safeMesId,
                acquiredSwipeId: safeSwipeId,
                acquiredTick: safeTick,
            });
        }
    }

    const ledgerSupersessions = delta.supersessions
        .map(sup => ({
            supersededEdgeId: sup.supersededEdgeId
                || (sup.supersededTempId ? (tempIdToEdgeId.get(sup.supersededTempId) ?? null) : null),
            supersedingEdgeId: sup.supersedingEdgeId
                || (sup.supersedingTempId ? (tempIdToEdgeId.get(sup.supersedingTempId) ?? null) : null),
            reason: sup.reason,
            supersededAtTick: sup.supersededAtTick,
        }))
        .filter(sup => Boolean(sup.supersededEdgeId));

    const ledgerThreadUpdates = delta.threadUpdates
        .map(tu => {
            const resolvedEdgeId = tu.edgeId
                || (tu.targetThreadTempId ? (tempIdToEdgeId.get(tu.targetThreadTempId) ?? null) : null);
            if (!resolvedEdgeId) return null;
            const resolvedCausedBy = tu.causedByEdgeId
                || (tu.causedByTempId ? (tempIdToEdgeId.get(tu.causedByTempId) ?? null) : null);
            return resolvedCausedBy
                ? { edgeId: resolvedEdgeId, status: tu.status, causedByEdgeId: resolvedCausedBy }
                : { edgeId: resolvedEdgeId, status: tu.status };
        })
        .filter(Boolean);

    const isEmptyValidatedDelta =
        ledgerEdges.length === 0
        && ledgerSupersessions.length === 0
        && ledgerEpistemics.length === 0
        && ledgerThreadUpdates.length === 0
        && !hasClockAdvance;

    if (shouldReplaceTurn && isEmptyValidatedDelta) {
        const didClear = clearPriorTurnRowsInLedger({
            ledger,
            branchId: cleanBranchId,
            parentBranchId,
            forkMesId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            tick: safeTick,
            contentSha256: cleanHash || hashSeed,
            messageHash,
            messageHashes,
        });
        return {
            ok: true,
            skipped: false,
            clearedPriorTurn: didClear,
            skipReason: null,
            reason: null,
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: validated.warnings,
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: delta.storyTimeLabel,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const recordPayload = {
        branchId: cleanBranchId,
        mesId: safeMesId,
        swipeId: safeSwipeId,
        tick: safeTick,
        contentSha256: cleanHash || hashSeed,
        timeEpoch: endClock.timeEpoch,
        storyDay: endClock.storyDay,
        edges: ledgerEdges,
        supersessions: ledgerSupersessions,
        epistemics: ledgerEpistemics,
        threadUpdates: ledgerThreadUpdates,
    };
    if (shouldReplaceTurn) {
        recordPayload.replace = true;
        recordPayload.replaceExisting = true;
    }
    if (parentBranchId !== undefined) recordPayload.parentBranchId = parentBranchId;
    if (forkMesId !== undefined) recordPayload.forkMesId = forkMesId;
    if (messageHash !== undefined) recordPayload.messageHash = messageHash;
    if (messageHashes !== undefined) recordPayload.messageHashes = messageHashes;

    const writeResult = ledger.recordTurnDelta(recordPayload);

    if (writeResult?.skippedDuplicate) {
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: false,
            skipReason: 'already_extracted',
            reason: 'already_extracted',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: validated.warnings,
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: delta.storyTimeLabel,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const finalInsertedEdgeIds = Array.isArray(writeResult?.insertedEdgeIds) ? writeResult.insertedEdgeIds : edgeIdByIdx;
    return {
        ok: true,
        skipped: false,
        clearedPriorTurn: false,
        skipReason: null,
        reason: null,
        edgesInserted: finalInsertedEdgeIds.length,
        statusCode: 200,
        error: null,
        warnings: validated.warnings,
        insertedEdgeIds: finalInsertedEdgeIds,
        insertedSupersessionIds: Array.isArray(writeResult?.insertedSupersessionIds) ? writeResult.insertedSupersessionIds : [],
        updatedThreadIds: Array.isArray(writeResult?.updatedThreadIds) ? writeResult.updatedThreadIds : [],
        storyTimeLabel: delta.storyTimeLabel,
        timeEpoch: endClock.timeEpoch,
        storyDay: endClock.storyDay,
        daysElapsed: delta.daysElapsed,
        timeSkipUnspecified: delta.timeSkipUnspecified,
        clockAdvanced: hasClockAdvance,
    };
}

function extractTransportReplyAndUsage(rawResponse) {
    if (typeof rawResponse === 'string') {
        return { rawReply: rawResponse, usage: null, finishReason: '' };
    }
    if (isPlainObject(rawResponse) && typeof rawResponse.content === 'string') {
        const rawUsage = isPlainObject(rawResponse.usage) ? rawResponse.usage : null;
        let usage = null;
        if (rawUsage) {
            const p = toFiniteNumber(rawUsage.promptTokens ?? rawUsage.prompt_tokens, NaN);
            const c = toFiniteNumber(rawUsage.completionTokens ?? rawUsage.completion_tokens, NaN);
            if (Number.isFinite(p) || Number.isFinite(c)) {
                usage = {
                    promptTokens: Number.isFinite(p) && p >= 0 ? Math.floor(p) : 0,
                    completionTokens: Number.isFinite(c) && c >= 0 ? Math.floor(c) : 0,
                };
            }
        }
        const rawFinish = rawResponse.finishReason ?? rawResponse.finish_reason;
        const finishReason = typeof rawFinish === 'string' ? rawFinish.trim() : '';
        return { rawReply: rawResponse.content, usage, finishReason };
    }
    return { rawReply: rawResponse, usage: null, finishReason: '' };
}

function mergeTransportUsage(acc, nextUsage) {
    if (!nextUsage) return acc;
    if (!acc) {
        return {
            promptTokens: nextUsage.promptTokens || 0,
            completionTokens: nextUsage.completionTokens || 0,
        };
    }
    return {
        promptTokens: acc.promptTokens + (nextUsage.promptTokens || 0),
        completionTokens: acc.completionTokens + (nextUsage.completionTokens || 0),
    };
}

function extractSlotMessageHash(mesId, targetMesId, messageHash, messageHashes) {
    if (Array.isArray(messageHashes) && Number.isInteger(mesId) && mesId >= 0 && mesId < messageHashes.length) {
        const clean = typeof messageHashes[mesId] === 'string' ? messageHashes[mesId].trim() : '';
        if (clean) return clean;
    }
    if (mesId === targetMesId && typeof messageHash === 'string' && messageHash.trim()) {
        return messageHash.trim();
    }
    return undefined;
}

function deriveBatchTargetSlotsForRange({
    messages = [],
    batchStartMesId = null,
    targetMesId,
    targetSwipeId = 0,
    activeSwipes = null,
    messageHash = undefined,
    messageHashes = undefined,
} = {}) {
    if (
        batchStartMesId === null
        || batchStartMesId === undefined
        || !Number.isInteger(batchStartMesId)
        || batchStartMesId >= targetMesId
    ) {
        const slotHash = extractSlotMessageHash(targetMesId, targetMesId, messageHash, messageHashes);
        return [{
            mesId: targetMesId,
            swipeId: targetSwipeId,
            ...(slotHash !== undefined ? { messageHash: slotHash } : {}),
        }];
    }
    const slots = [];
    for (let m = batchStartMesId; m <= targetMesId; m++) {
        const msg = messages[m];
        if (!msg || typeof msg !== 'object') continue;
        if (msg.is_system === true || Boolean(msg.extra?.is_quiet)) continue;
        if (msg.is_user === true && m !== targetMesId) continue;
        const slotSwipe = m === targetMesId
            ? targetSwipeId
            : resolveSlotSwipeId(msg, activeSwipes, m);
        const slotHash = extractSlotMessageHash(m, targetMesId, messageHash, messageHashes);
        slots.push({
            mesId: m,
            swipeId: slotSwipe,
            ...(slotHash !== undefined ? { messageHash: slotHash } : {}),
        });
    }
    if (slots.length === 0) {
        const slotHash = extractSlotMessageHash(targetMesId, targetMesId, messageHash, messageHashes);
        return [{
            mesId: targetMesId,
            swipeId: targetSwipeId,
            ...(slotHash !== undefined ? { messageHash: slotHash } : {}),
        }];
    }
    return slots;
}

function recordBanterSkipSlotsSafely({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    slots = [],
    targetMesId,
    contentSha256,
    tick,
}) {
    if (!Array.isArray(slots) || slots.length === 0) return;
    if (!ledgerBranchExists(ledger, branchId)) return;
    for (const slot of slots) {
        if (hasPriorTurnRowsInLedger(ledger, branchId, slot.mesId, slot.swipeId)) {
            // P0-5: Never wipe or overwrite a pre-populated slot during banter skip!
            continue;
        }
        const isFinal = slot.mesId === targetMesId;
        const slotHash = isFinal
            ? contentSha256
            : `banter_${String(contentSha256 || '').slice(0, 48)}_m${slot.mesId}`;
        const slotTick = isFinal ? tick : Math.min(tick, slot.mesId);
        const skipLogPayload = {
            branchId,
            mesId: slot.mesId,
            swipeId: slot.swipeId,
            tick: slotTick,
            contentSha256: slotHash,
            timeEpoch: 0,
            storyDay: 0,
            edges: [],
            supersessions: [],
            epistemics: [],
            threadUpdates: [],
        };
        if (parentBranchId !== undefined) skipLogPayload.parentBranchId = parentBranchId;
        if (forkMesId !== undefined) skipLogPayload.forkMesId = forkMesId;
        if (slot.messageHash !== undefined) skipLogPayload.messageHash = slot.messageHash;
        ledger.recordTurnDelta(skipLogPayload);
    }
}

/**
 * End-to-end post-turn orchestrator using a pluggable `llmTransport` and duck-typed `ledger`.
 * Checks empty/system skip & `extraction_log` idempotency BEFORE calling the LLM transport,
 * atomically clears prior `(branchId, mesId, swipeId)` rows when an edited/replaced turn becomes
 * empty, punctuation-only, thought-only, or `clearTurn === true` (H9), runs Poka-Yoke validation,
 * assigns deterministic UUIDs for `temp_id` links, and applies atomically via `ledger.recordTurnDelta`.
 * Supports density-adaptive chronological sub-batching (`adaptiveSubBatching: true`) on dense
 * multi-turn batches so sequential sub-batches chain `E#` handles, FTS5 prior facts, and clocks.
 */
export async function extractAndApplyTurnDelta({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    batchTargetTurns = null,
    windowSize = DEFAULT_EXTRACTION_WINDOW,
    activeCharacter = '',
    activeCharacterAliases = [],
    characterMode = 'character',
    presentCharacters = [],
    knownEntities = [],
    storyTimeHint = '',
    currentClock = null,
    currentTick = null,
    replace = false,
    replaceExisting = false,
    isEdit = false,
    clearTurn = false,
    enableChitchatPreSkip = true,
    adaptiveSubBatching = true,
    activeSwipes = null,
    messageHash = undefined,
    messageHashes = undefined,
    wireFormat = 'json',
    llmTransport,
    signal = undefined,
} = {}) {
    const resolvedWireFormat = String(wireFormat ?? '').trim().toLowerCase() === 'plist' ? 'plist' : 'json';
    const validatorWireFormat = resolvedWireFormat === 'plist' ? 'plist' : 'auto';
    assertValidLedger(ledger);
    const cleanBranchId = sanitizeInlineText(branchId);
    if (!cleanBranchId) {
        const err = new Error('branchId is required for episodic extraction.');
        err.statusCode = 400;
        throw err;
    }

    const fallbackStoryTime = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);
    const messages = Array.isArray(chatMessages) ? chatMessages : [];
    const provisionalMesId = (targetMesId === null || targetMesId === undefined)
        ? messages.length - 1
        : Math.floor(toFiniteNumber(targetMesId, -1));
    const provisionalTick = (currentTick !== null && currentTick !== undefined)
        ? toSafeNonNegativeInt(currentTick, Math.max(0, provisionalMesId))
        : Math.max(0, provisionalMesId);
    const isExplicitReplace = replace === true || replaceExisting === true;
    const shouldReplaceOnEmpty = isExplicitReplace || isEdit === true;
    const swipeQueryOpts = activeSwipes ? { activeSwipes } : {};

    if (clearTurn === true) {
        const clearBaseClock = currentClock !== null && currentClock !== undefined
            ? normalizeNarrativeClock(currentClock)
            : (provisionalMesId > 0 && typeof ledger.getNarrativeClock === 'function'
                ? normalizeNarrativeClock(ledger.getNarrativeClock({
                    branchId: cleanBranchId,
                    headMesId: provisionalMesId - 1,
                    ...swipeQueryOpts,
                }))
                : { ...DEFAULT_NARRATIVE_CLOCK });
        if (provisionalMesId < 0) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'missing_target_message',
                reason: 'missing_target_message',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: fallbackStoryTime,
                timeEpoch: clearBaseClock.timeEpoch,
                storyDay: clearBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }
        const hasExplicitSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
        const resolvedClearSwipeId = hasExplicitSwipe
            ? toSafeNonNegativeInt(targetSwipeId, -1)
            : resolveSlotSwipeId(messages[provisionalMesId], activeSwipes, provisionalMesId);
        if (resolvedClearSwipeId < 0) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'invalid_target_swipe_id',
                reason: 'invalid_target_swipe_id',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: fallbackStoryTime,
                timeEpoch: clearBaseClock.timeEpoch,
                storyDay: clearBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }
        const didClear = clearPriorTurnRowsInLedger({
            ledger,
            branchId: cleanBranchId,
            parentBranchId,
            forkMesId,
            mesId: provisionalMesId,
            swipeId: resolvedClearSwipeId,
            tick: provisionalTick,
            messageHash,
            messageHashes,
        });
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: didClear,
            skipReason: 'cleared_turn',
            reason: 'cleared_turn',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: fallbackStoryTime,
            timeEpoch: clearBaseClock.timeEpoch,
            storyDay: clearBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const rawNormalizedBatchStart = (
        !shouldReplaceOnEmpty
        && batchStartMesId !== null
        && batchStartMesId !== undefined
        && !(typeof batchStartMesId === 'string' && batchStartMesId.trim() === '')
    )
        ? Math.max(0, Math.min(provisionalMesId, toNonNegativeInt(batchStartMesId, provisionalMesId)))
        : null;
    const isMultiTurnInput = rawNormalizedBatchStart !== null && rawNormalizedBatchStart < provisionalMesId;

    const adaptivePlan = (
        adaptiveSubBatching !== false
        && !shouldReplaceOnEmpty
        && !isExplicitReplace
        && isMultiTurnInput
        && provisionalMesId >= 0
    )
        ? planAdaptiveExtractionBatches({
            chatMessages: messages,
            targetMesId: provisionalMesId,
            targetSwipeId,
            batchStartMesId: rawNormalizedBatchStart,
            knownEntities,
            activeCharacter,
            presentCharacters,
            activeSwipes,
            storyTimeHint: fallbackStoryTime,
            isEdit: shouldReplaceOnEmpty,
            replace: isExplicitReplace,
        })
        : null;

    if (adaptivePlan && adaptivePlan.shouldSplit && adaptivePlan.subBatches.length > 1) {
        const subBatches = adaptivePlan.subBatches;
        const K = subBatches.length;
        const initialPriorHead = adaptivePlan.effectiveBatchStart > 0 ? adaptivePlan.effectiveBatchStart - 1 : -1;

        let runningClock;
        if (currentClock !== null && currentClock !== undefined) {
            runningClock = normalizeNarrativeClock(currentClock);
        } else if (initialPriorHead >= 0 && typeof ledger.getNarrativeClock === 'function') {
            runningClock = normalizeNarrativeClock(ledger.getNarrativeClock({
                branchId: cleanBranchId,
                headMesId: initialPriorHead,
                ...swipeQueryOpts,
            }));
        } else {
            runningClock = { ...DEFAULT_NARRATIVE_CLOCK };
        }

        let runningStoryTimeHint = fallbackStoryTime;
        if (!runningStoryTimeHint && initialPriorHead >= 0 && typeof ledger.getLatestStoryTimeLabel === 'function') {
            runningStoryTimeHint = truncateSurrogateSafe(
                sanitizeInlineText(ledger.getLatestStoryTimeLabel({
                    branchId: cleanBranchId,
                    headMesId: initialPriorHead,
                    ...swipeQueryOpts,
                })),
                MAX_STORY_TIME_LABEL_CHARS,
            );
        }

        // P0-3: Legacy unsplit replay idempotency — if the full [batchStart..targetMesId] was
        // previously committed as a single unsplit batch, return already_extracted with 0 LLM calls.
        const hasExplicitFinalSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
        const resolvedFinalSwipeId = hasExplicitFinalSwipe
            ? toSafeNonNegativeInt(targetSwipeId, 0)
            : resolveSlotSwipeId(messages[provisionalMesId], activeSwipes, provisionalMesId);
        const unsplitInfo = computeUnsplitBatchSha256({
            chatMessages: messages,
            targetMesId: provisionalMesId,
            targetSwipeId: resolvedFinalSwipeId,
            batchStartMesId: rawNormalizedBatchStart,
            windowSize,
            activeCharacter,
            activeSwipes,
        });
        if (
            !isExplicitReplace
            && unsplitInfo.contentSha256
            && ledger.hasExtractionLog({
                branchId: cleanBranchId,
                mesId: provisionalMesId,
                swipeId: resolvedFinalSwipeId,
                contentSha256: unsplitInfo.contentSha256,
            })
        ) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'already_extracted',
                reason: 'already_extracted',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: runningStoryTimeHint,
                timeEpoch: runningClock.timeEpoch,
                storyDay: runningClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
                subBatchCount: K,
                subBatchesExecuted: 0,
                densityAssessment: adaptivePlan.densityAssessment,
            };
        }

        let subBatchesExecuted = 0;
        let banterSubBatches = 0;
        let alreadyExtractedSubBatches = 0;
        const otherSkipReasons = [];
        let totalEdgesInserted = 0;
        const allInsertedEdgeIds = [];
        const allInsertedSupIds = [];
        const allUpdatedThreadIds = [];
        const allWarnings = [];
        let aggDaysElapsed = 0;
        let aggTimeSkipUnspecified = false;
        let aggClockAdvanced = false;
        let aggUsage = null;
        let lastCommittedStoryTimeLabel = '';
        const deferredBanterBatches = [];

        const refreshRunningTemporalAt = headMes => {
            if (headMes < 0) return;
            if (typeof ledger.getNarrativeClock === 'function') {
                const freshClock = normalizeNarrativeClock(ledger.getNarrativeClock({
                    branchId: cleanBranchId,
                    headMesId: headMes,
                    ...swipeQueryOpts,
                }));
                runningClock = maxNarrativeClock(freshClock, runningClock);
            }
            if (typeof ledger.getLatestStoryTimeLabel === 'function') {
                const freshLabel = truncateSurrogateSafe(
                    sanitizeInlineText(ledger.getLatestStoryTimeLabel({
                        branchId: cleanBranchId,
                        headMesId: headMes,
                        ...swipeQueryOpts,
                    })),
                    MAX_STORY_TIME_LABEL_CHARS,
                );
                if (freshLabel) {
                    runningStoryTimeHint = freshLabel;
                }
            }
        };

        const flushDeferredBanterBatches = () => {
            if (deferredBanterBatches.length === 0) return;
            if (!ledgerBranchExists(ledger, cleanBranchId)) return;
            while (deferredBanterBatches.length > 0) {
                const item = deferredBanterBatches.shift();
                recordBanterSkipSlotsSafely({
                    ledger,
                    branchId: cleanBranchId,
                    parentBranchId,
                    forkMesId,
                    slots: item.slots,
                    targetMesId: item.targetMesId,
                    contentSha256: item.contentSha256,
                    tick: item.tick,
                });
            }
        };

        for (let k = 0; k < K; k++) {
            const sub = subBatches[k];
            const subStart = sub.batchStartMesId !== null ? sub.batchStartMesId : sub.targetMesId;
            const subEnd = sub.targetMesId;
            // P0-1: Monotonic per-sub-batch tick so sub-batch k+1 can supersede sub-batch k without M8b inversion.
            const subTick = (k === K - 1) ? provisionalTick : Math.min(provisionalTick, subEnd);
            // P0-2: Resolve exact intermediate slot swipe ID via activeSwipes / msg.swipe_id.
            const subSwipeId = (subEnd === provisionalMesId && hasExplicitFinalSwipe)
                ? resolvedFinalSwipeId
                : resolveSlotSwipeId(messages[subEnd], activeSwipes, subEnd);
            const subPriorHead = subStart > 0 ? subStart - 1 : -1;

            // P0-6: Refresh activeEdges, FTS5 prior facts, runningClock, and public storyTimeHint for k >= 1.
            if (k >= 1) {
                refreshRunningTemporalAt(subPriorHead);
            }
            const subActiveEdges = subPriorHead >= 0
                ? (ledger.getActiveEdges({
                    branchId: cleanBranchId,
                    headMesId: subPriorHead,
                    currentTick: subTick,
                    ...swipeQueryOpts,
                }) || [])
                : [];

            const subPrepared = prepareEpisodicExtraction({
                chatMessages: messages,
                targetMesId: subEnd,
                targetSwipeId: subSwipeId,
                batchStartMesId: sub.batchStartMesId,
                windowSize,
                activeCharacter,
                presentCharacters,
                knownEntities,
                activeEdges: subActiveEdges,
                storyTimeHint: runningStoryTimeHint,
                currentClock: runningClock,
                currentTick: subTick,
                isEdit: false,
                replace: false,
                enableChitchatPreSkip,
                activeSwipes,
                wireFormat: resolvedWireFormat,
                resolveRelatedPriorFacts: (
                    subPriorHead >= 0
                    && typeof ledger.queryRelatedActiveEdges === 'function'
                )
                    ? ({ queryText, excludeEdgeIds, limit }) => ledger.queryRelatedActiveEdges({
                        branchId: cleanBranchId,
                        headMesId: subPriorHead,
                        currentTick: subTick,
                        queryText,
                        excludeEdgeIds,
                        characterMode,
                        activeCharacter,
                        activeCharacterAliases,
                        presentCharacters,
                        limit,
                        ...swipeQueryOpts,
                    })
                    : null,
            });

            if (subPrepared.skippable) {
                if (subPrepared.skipReason === 'chitchat_banter') {
                    if (ledger.hasExtractionLog({
                        branchId: cleanBranchId,
                        mesId: subPrepared.targetMesId,
                        swipeId: subPrepared.targetSwipeId,
                        contentSha256: subPrepared.contentSha256,
                    })) {
                        alreadyExtractedSubBatches += 1;
                        refreshRunningTemporalAt(subEnd);
                        continue;
                    }
                    banterSubBatches += 1;
                    const banterSlots = deriveBatchTargetSlotsForRange({
                        messages,
                        batchStartMesId: subPrepared.batchStartMesId,
                        targetMesId: subPrepared.targetMesId,
                        targetSwipeId: subPrepared.targetSwipeId,
                        activeSwipes,
                        messageHash,
                        messageHashes,
                    });
                    if (ledgerBranchExists(ledger, cleanBranchId)) {
                        recordBanterSkipSlotsSafely({
                            ledger,
                            branchId: cleanBranchId,
                            parentBranchId,
                            forkMesId,
                            slots: banterSlots,
                            targetMesId: subPrepared.targetMesId,
                            contentSha256: subPrepared.contentSha256,
                            tick: subTick,
                        });
                    } else {
                        // P2-1: Defer missing-branch banter logging until a later sub-batch creates the branch.
                        deferredBanterBatches.push({
                            slots: banterSlots,
                            targetMesId: subPrepared.targetMesId,
                            contentSha256: subPrepared.contentSha256,
                            tick: subTick,
                        });
                    }
                    continue;
                }
                otherSkipReasons.push(subPrepared.skipReason);
                continue;
            }

            if (ledger.hasExtractionLog({
                branchId: cleanBranchId,
                mesId: subPrepared.targetMesId,
                swipeId: subPrepared.targetSwipeId,
                contentSha256: subPrepared.contentSha256,
            })) {
                alreadyExtractedSubBatches += 1;
                refreshRunningTemporalAt(subEnd);
                continue;
            }

            if (typeof llmTransport !== 'function') {
                const err = new Error('llmTransport function is required for extractAndApplyTurnDelta.');
                err.statusCode = 400;
                throw err;
            }

            const rawResponse = await llmTransport({
                systemPrompt: subPrepared.systemPrompt,
                userPrompt: subPrepared.userPrompt,
                maxTokens: subPrepared.recommendedMaxTokens,
                signal,
            });
            const { rawReply, usage: subUsage, finishReason: subFinishReason } = extractTransportReplyAndUsage(rawResponse);
            aggUsage = mergeTransportUsage(aggUsage, subUsage);

            const subSlots = deriveBatchTargetSlotsForRange({
                messages,
                batchStartMesId: subPrepared.batchStartMesId,
                targetMesId: subPrepared.targetMesId,
                targetSwipeId: subPrepared.targetSwipeId,
                activeSwipes,
                messageHash,
                messageHashes,
            });
            const subBatchTargetTurns = subSlots.length > 1 ? subSlots : null;
            const subSingleHash = extractSlotMessageHash(subEnd, provisionalMesId, messageHash, messageHashes);

            const subApplied = applyValidatedExtractionReply({
                ledger,
                branchId: cleanBranchId,
                parentBranchId,
                forkMesId,
                targetMesId: subPrepared.targetMesId,
                targetSwipeId: subPrepared.targetSwipeId,
                batchStartMesId: subPrepared.batchStartMesId,
                batchTargetTurns: subBatchTargetTurns,
                contentSha256: subPrepared.contentSha256,
                currentTick: subTick,
                rawReply,
                presentCharacters,
                storyTimeHint: subPrepared.storyTimeHint || runningStoryTimeHint,
                currentClock: runningClock,
                activeEdges: subActiveEdges,
                promptHandleMap: subPrepared.promptHandleMap,
                replace: false,
                replaceExisting: false,
                isEdit: false,
                activeSwipes,
                wireFormat: validatorWireFormat,
                finishReason: subFinishReason,
                ...(subSingleHash !== undefined ? { messageHash: subSingleHash } : {}),
                ...(k === K - 1 && messageHashes !== undefined ? { messageHashes } : {}),
            });

            if (!subApplied.ok) {
                return {
                    ...subApplied,
                    subBatchCount: K,
                    subBatchesExecuted,
                    densityAssessment: adaptivePlan.densityAssessment,
                    ...(aggUsage ? { usage: aggUsage } : {}),
                };
            }

            if (subApplied.skipped) {
                if (subApplied.skipReason === 'already_extracted') {
                    alreadyExtractedSubBatches += 1;
                    refreshRunningTemporalAt(subEnd);
                } else {
                    otherSkipReasons.push(subApplied.skipReason);
                }
                continue;
            }

            subBatchesExecuted += 1;
            flushDeferredBanterBatches();

            totalEdgesInserted += (subApplied.edgesInserted || 0);
            if (Array.isArray(subApplied.insertedEdgeIds)) allInsertedEdgeIds.push(...subApplied.insertedEdgeIds);
            if (Array.isArray(subApplied.insertedSupersessionIds)) allInsertedSupIds.push(...subApplied.insertedSupersessionIds);
            if (Array.isArray(subApplied.updatedThreadIds)) allUpdatedThreadIds.push(...subApplied.updatedThreadIds);
            if (Array.isArray(subApplied.warnings)) allWarnings.push(...subApplied.warnings);

            runningClock = maxNarrativeClock(
                { timeEpoch: subApplied.timeEpoch, storyDay: subApplied.storyDay },
                runningClock,
            );
            if (subApplied.storyTimeLabel) {
                lastCommittedStoryTimeLabel = subApplied.storyTimeLabel;
            }
            // P1-1: Match mergeDeltaObjects L3 temporal aggregation across sub-batches.
            if (subApplied.timeSkipUnspecified) {
                aggTimeSkipUnspecified = true;
                aggDaysElapsed = 0;
            } else if ((subApplied.daysElapsed || 0) > 0) {
                aggDaysElapsed += subApplied.daysElapsed;
                aggTimeSkipUnspecified = false;
            }
            if (subApplied.clockAdvanced) {
                aggClockAdvanced = true;
            }
        }

        // P2-4: Mixed-skip precedence.
        let finalSkipped = false;
        let finalSkipReason = null;
        if (subBatchesExecuted === 0) {
            finalSkipped = true;
            if (banterSubBatches === K) {
                finalSkipReason = 'chitchat_banter';
            } else if (alreadyExtractedSubBatches > 0 && (alreadyExtractedSubBatches + banterSubBatches === K)) {
                finalSkipReason = 'already_extracted';
            } else {
                finalSkipReason = otherSkipReasons[0] || 'already_extracted';
            }
        }

        return {
            ok: true,
            skipped: finalSkipped,
            clearedPriorTurn: false,
            skipReason: finalSkipReason,
            reason: finalSkipReason,
            edgesInserted: totalEdgesInserted,
            statusCode: 200,
            error: null,
            warnings: allWarnings,
            insertedEdgeIds: allInsertedEdgeIds,
            insertedSupersessionIds: allInsertedSupIds,
            updatedThreadIds: allUpdatedThreadIds,
            storyTimeLabel: lastCommittedStoryTimeLabel || runningStoryTimeHint,
            timeEpoch: runningClock.timeEpoch,
            storyDay: runningClock.storyDay,
            daysElapsed: finalSkipped ? 0 : aggDaysElapsed,
            timeSkipUnspecified: finalSkipped ? false : aggTimeSkipUnspecified,
            clockAdvanced: finalSkipped ? false : aggClockAdvanced,
            subBatchCount: K,
            subBatchesExecuted,
            densityAssessment: adaptivePlan.densityAssessment,
            ...(aggUsage ? { usage: aggUsage } : {}),
        };
    }

    const effectivePriorCeiling = (!shouldReplaceOnEmpty && batchStartMesId !== null && batchStartMesId !== undefined)
        ? Math.max(0, Math.min(provisionalMesId, toNonNegativeInt(batchStartMesId, provisionalMesId)))
        : provisionalMesId;
    const priorHeadMesId = effectivePriorCeiling > 0 ? effectivePriorCeiling - 1 : -1;
    const activeEdges = effectivePriorCeiling > 0
        ? (ledger.getActiveEdges({
            branchId: cleanBranchId,
            headMesId: priorHeadMesId,
            currentTick: provisionalTick,
            ...swipeQueryOpts,
        }) || [])
        : [];

    let effectiveStoryTimeHint = fallbackStoryTime;
    if (!effectiveStoryTimeHint && typeof ledger.getLatestStoryTimeLabel === 'function') {
        effectiveStoryTimeHint = truncateSurrogateSafe(
            sanitizeInlineText(ledger.getLatestStoryTimeLabel({
                branchId: cleanBranchId,
                headMesId: priorHeadMesId,
                ...swipeQueryOpts,
            })),
            MAX_STORY_TIME_LABEL_CHARS,
        );
    }

    let effectiveCurrentClock;
    if (currentClock !== null && currentClock !== undefined) {
        effectiveCurrentClock = normalizeNarrativeClock(currentClock);
    } else if (priorHeadMesId >= 0 && typeof ledger.getNarrativeClock === 'function') {
        effectiveCurrentClock = normalizeNarrativeClock(ledger.getNarrativeClock({
            branchId: cleanBranchId,
            headMesId: priorHeadMesId,
            ...swipeQueryOpts,
        }));
    } else {
        effectiveCurrentClock = { ...DEFAULT_NARRATIVE_CLOCK };
    }

    const prepared = prepareEpisodicExtraction({
        chatMessages: messages,
        targetMesId,
        targetSwipeId,
        batchStartMesId: !shouldReplaceOnEmpty ? batchStartMesId : null,
        windowSize,
        activeCharacter,
        presentCharacters,
        knownEntities,
        activeEdges,
        storyTimeHint: effectiveStoryTimeHint,
        currentClock: effectiveCurrentClock,
        currentTick,
        isEdit: shouldReplaceOnEmpty,
        replace: isExplicitReplace,
        enableChitchatPreSkip,
        activeSwipes,
        wireFormat: resolvedWireFormat,
        resolveRelatedPriorFacts: (
            effectivePriorCeiling > 0
            && priorHeadMesId >= 0
            && typeof ledger.queryRelatedActiveEdges === 'function'
        )
            ? ({ queryText, excludeEdgeIds, limit }) => ledger.queryRelatedActiveEdges({
                branchId: cleanBranchId,
                headMesId: priorHeadMesId,
                currentTick: provisionalTick,
                queryText,
                excludeEdgeIds,
                characterMode,
                activeCharacter,
                activeCharacterAliases,
                presentCharacters,
                limit,
                ...swipeQueryOpts,
            })
            : null,
    });

    const resolvedSkipStoryTime = prepared.storyTimeHint || effectiveStoryTimeHint;

    if (prepared.skippable) {
        if (prepared.skipReason === 'chitchat_banter') {
            if (!isExplicitReplace && ledger.hasExtractionLog({
                branchId: cleanBranchId,
                mesId: prepared.targetMesId,
                swipeId: prepared.targetSwipeId,
                contentSha256: prepared.contentSha256,
            })) {
                return {
                    ok: true,
                    skipped: true,
                    clearedPriorTurn: false,
                    skipReason: 'already_extracted',
                    reason: 'already_extracted',
                    edgesInserted: 0,
                    statusCode: 200,
                    error: null,
                    warnings: [],
                    insertedEdgeIds: [],
                    insertedSupersessionIds: [],
                    updatedThreadIds: [],
                    storyTimeLabel: resolvedSkipStoryTime,
                    timeEpoch: effectiveCurrentClock.timeEpoch,
                    storyDay: effectiveCurrentClock.storyDay,
                    daysElapsed: 0,
                    timeSkipUnspecified: false,
                    clockAdvanced: false,
                    subBatchCount: 1,
                    subBatchesExecuted: 0,
                    densityAssessment: prepared.densityAssessment ?? null,
                };
            }
            const branchExists = ledgerBranchExists(ledger, cleanBranchId);
            if (branchExists) {
                const banterSlots = deriveBatchTargetSlotsForRange({
                    messages,
                    batchStartMesId: prepared.batchStartMesId,
                    targetMesId: prepared.targetMesId,
                    targetSwipeId: prepared.targetSwipeId,
                    activeSwipes,
                    messageHash,
                    messageHashes,
                });
                recordBanterSkipSlotsSafely({
                    ledger,
                    branchId: cleanBranchId,
                    parentBranchId,
                    forkMesId,
                    slots: banterSlots,
                    targetMesId: prepared.targetMesId,
                    contentSha256: prepared.contentSha256,
                    tick: prepared.currentTick,
                });
            }
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'chitchat_banter',
                reason: 'chitchat_banter',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: resolvedSkipStoryTime,
                timeEpoch: effectiveCurrentClock.timeEpoch,
                storyDay: effectiveCurrentClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
                subBatchCount: 1,
                subBatchesExecuted: 0,
                densityAssessment: prepared.densityAssessment ?? null,
            };
        }

        const canClearTarget = prepared.targetMesId >= 0
            && prepared.targetSwipeId >= 0
            && prepared.skipReason !== 'missing_target_message'
            && prepared.skipReason !== 'invalid_target_swipe_id';
        let didClearPrior = false;
        if (canClearTarget && (
            shouldReplaceOnEmpty
            || hasPriorTurnRowsInLedger(ledger, cleanBranchId, prepared.targetMesId, prepared.targetSwipeId)
        )) {
            didClearPrior = clearPriorTurnRowsInLedger({
                ledger,
                branchId: cleanBranchId,
                parentBranchId,
                forkMesId,
                mesId: prepared.targetMesId,
                swipeId: prepared.targetSwipeId,
                tick: prepared.currentTick,
                messageHash,
                messageHashes,
            });
        }
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: didClearPrior,
            skipReason: prepared.skipReason,
            reason: prepared.skipReason,
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: resolvedSkipStoryTime,
            timeEpoch: effectiveCurrentClock.timeEpoch,
            storyDay: effectiveCurrentClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
            subBatchCount: 1,
            subBatchesExecuted: 0,
            densityAssessment: prepared.densityAssessment ?? null,
        };
    }

    if (!isExplicitReplace && ledger.hasExtractionLog({
        branchId: cleanBranchId,
        mesId: prepared.targetMesId,
        swipeId: prepared.targetSwipeId,
        contentSha256: prepared.contentSha256,
    })) {
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: false,
            skipReason: 'already_extracted',
            reason: 'already_extracted',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: resolvedSkipStoryTime,
            timeEpoch: effectiveCurrentClock.timeEpoch,
            storyDay: effectiveCurrentClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
            subBatchCount: 1,
            subBatchesExecuted: 0,
            densityAssessment: prepared.densityAssessment ?? null,
        };
    }

    if (typeof llmTransport !== 'function') {
        const err = new Error('llmTransport function is required for extractAndApplyTurnDelta.');
        err.statusCode = 400;
        throw err;
    }

    const rawResponse = await llmTransport({
        systemPrompt: prepared.systemPrompt,
        userPrompt: prepared.userPrompt,
        maxTokens: prepared.recommendedMaxTokens,
        signal,
    });
    const { rawReply, usage: singleUsage, finishReason: singleFinishReason } = extractTransportReplyAndUsage(rawResponse);

    let effectiveBatchTargetTurns = batchTargetTurns;
    if (
        !shouldReplaceOnEmpty
        && (effectiveBatchTargetTurns === null || effectiveBatchTargetTurns === undefined)
        && Number.isInteger(prepared.batchStartMesId)
        && prepared.batchStartMesId < prepared.targetMesId
    ) {
        const derivedSlots = deriveBatchTargetSlotsForRange({
            messages,
            batchStartMesId: prepared.batchStartMesId,
            targetMesId: prepared.targetMesId,
            targetSwipeId: prepared.targetSwipeId,
            activeSwipes,
            messageHash,
            messageHashes,
        });
        if (derivedSlots.length > 1) {
            effectiveBatchTargetTurns = derivedSlots;
        }
    }

    const applied = applyValidatedExtractionReply({
        ledger,
        branchId: cleanBranchId,
        parentBranchId,
        forkMesId,
        targetMesId: prepared.targetMesId,
        targetSwipeId: prepared.targetSwipeId,
        batchStartMesId: prepared.batchStartMesId,
        batchTargetTurns: effectiveBatchTargetTurns,
        contentSha256: prepared.contentSha256,
        currentTick: prepared.currentTick,
        rawReply,
        presentCharacters,
        storyTimeHint: resolvedSkipStoryTime,
        currentClock: effectiveCurrentClock,
        activeEdges,
        promptHandleMap: prepared.promptHandleMap,
        replace,
        replaceExisting,
        isEdit,
        activeSwipes,
        wireFormat: validatorWireFormat,
        finishReason: singleFinishReason,
        messageHash,
        messageHashes,
    });
    return {
        ...applied,
        subBatchCount: 1,
        subBatchesExecuted: applied.ok && !applied.skipped ? 1 : 0,
        densityAssessment: prepared.densityAssessment ?? null,
        ...(singleUsage ? { usage: singleUsage } : {}),
    };
}

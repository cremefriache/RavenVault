/**
 * RavenVault Server Plugin Routes: Episodic 3-stage and direct post-turn extraction routes.
 */
import {
    applyValidatedExtractionReply,
    computeUnsplitBatchSha256,
    createOpenAiExtractorTransport,
    parseAndValidateExtractionDelta,
    planAdaptiveExtractionBatches,
    prepareEpisodicExtraction,
    resolveSlotSwipeId,
    scoreTurnExtractionDensity,
} from '../core/episodic-extractor.mjs';
import { maxNarrativeClock } from '../core/temporal-anchor.mjs';
import {
    createRequestAbortController,
    MAX_EPISODIC_RAW_REPLY_CHARS,
    sanitizeCompilerUpstreamError,
    sendError,
} from '../context.mjs';
import {
    parseOptionalActiveSwipes,
    parseOptionalCharacterMode,
    parseOptionalIntArg,
    parseOptionalMessageHashes,
    parseOptionalNullableString,
    parseOptionalPositiveNumberArg,
    parseOptionalPromptHandleMap,
    parseOptionalStringArrayArg,
    parseOptionalWireFormat,
    statRegularFileOrNull,
    validateCompilerApiBaseUrl,
    validateEpisodicChatMessages,
} from '../lib/path-guard.mjs';

export function registerEpisodicExtractRoutes(router, ctx, services) {
    const {
        openLedgers,
        preparedMissingLedgerBranches,
        counters,
        withResourceLocks,
    } = ctx;
    const {
        collectEpistemicSafeKnownEntities,
        extractEmbedderPayload,
        getOrCreateSharedEmbedder,
    } = services.vault;
    const {
        branchPruneEpochKey,
        getBranchPruneEpoch,
        isPruneEpochStaleForTarget,
        markBranchPreparedWithoutDb,
        isMissingDbFinalizeStale,
        hasAnySlotEditedInRangeSince,
        beginTurnSlotExtraction,
        allocatePreparedTurnSlotEditSeq,
        isTurnSlotEditSeqSuperseded,
        recordCommittedTurnSlotEdit,
        abortInFlightConsolidations,
        bumpBranchConsolidationEpoch,
        bumpBranchPruneEpoch,
        ledgerHasPriorTurnSwipeState,
        isSkippableTurnForClear,
        extractSingleTargetMessageHash,
        seedMissingBranchMessagesOnly,
        syncTargetAndMissingBranchMessages,
        readPriorActiveEdgesReadOnly,
        ensureLedgerBranchMessagesSynced,
        resolveLedgerPaths,
        acquireLedger,
        withLedger,
        withExistingLedger,
        syncPreWriteBranchMetadata,
        deriveEpistemicSafeLedgerEntities,
        mergeEpistemicSafeKnownEntities,
        buildBatchTargetTurnSlots,
        scheduleEdgeEmbeddingBackfill,
    } = services.episodic;

    const hasIntermediateSwipeDrift = (chatMessages, activeSwipes, startMesId, endMesId) => {
        if (startMesId === null || startMesId === undefined || !activeSwipes || !Array.isArray(chatMessages)) {
            return false;
        }
        for (let m = startMesId; m < endMesId; m++) {
            const msg = chatMessages[m];
            if (!msg || typeof msg !== 'object' || msg.is_system === true || msg.is_user === true) continue;
            if (
                Number.isInteger(activeSwipes[m])
                && Number.isInteger(msg.swipe_id)
                && activeSwipes[m] !== msg.swipe_id
            ) {
                return true;
            }
        }
        return false;
    };

    const logBanterSlotsSafely = (ledger, resolved, {
        subBatchStartMesId = null,
        subTargetMesId,
        subTargetSwipeId = 0,
        subTick = 0,
        contentSha256 = '',
        parentBranchId = null,
        forkMesId = null,
        chatMessages = null,
        parsedActiveSwipes = null,
        messageHashes = null,
    }) => {
        if (subTargetMesId < 0 || subTargetSwipeId < 0) return;
        const multiSlots = (subBatchStartMesId !== null && subBatchStartMesId < subTargetMesId)
            ? buildBatchTargetTurnSlots({
                chatMessages,
                batchStartMesId: subBatchStartMesId,
                targetMesId: subTargetMesId,
                targetSwipeId: subTargetSwipeId,
                parsedActiveSwipes,
                messageHashes,
            })
            : null;
        const singleHash = extractSingleTargetMessageHash(messageHashes, subTargetMesId);
        const slots = Array.isArray(multiSlots) && multiSlots.length > 0
            ? multiSlots
            : [{
                mesId: subTargetMesId,
                swipeId: subTargetSwipeId,
                ...(singleHash ? { messageHash: singleHash } : {}),
            }];
        let wroteAny = false;
        for (const slot of slots) {
            if (!slot || slot.mesId < 0 || slot.swipeId < 0) continue;
            if (ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, slot.mesId, slot.swipeId)) {
                continue;
            }
            const isFinalSlot = slot.mesId === subTargetMesId;
            const slotSha = isFinalSlot
                ? contentSha256
                : (contentSha256 ? `batch_${contentSha256.slice(0, 48)}_m${slot.mesId}` : '');
            ledger.recordTurnDelta({
                branchId: resolved.branchId,
                parentBranchId,
                forkMesId,
                mesId: slot.mesId,
                swipeId: slot.swipeId,
                tick: isFinalSlot ? subTick : Math.min(subTick, slot.mesId),
                contentSha256: slotSha,
                timeEpoch: 0,
                storyDay: 0,
                edges: [],
                supersessions: [],
                epistemics: [],
                threadUpdates: [],
                ...(slot.messageHash ? { messageHash: slot.messageHash } : {}),
            });
            wroteAny = true;
        }
        if (wroteAny && messageHashes !== null) {
            seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
        }
    };

    const makeRelatedPriorFactsResolver = (
        ledger,
        {
            branchId,
            headMesId,
            currentTick,
            activeSwipes,
            characterMode,
            activeCharacter,
            activeCharacterAliases,
            presentCharacters,
            authorizedKnowerKeys,
        },
    ) => {
        if (typeof ledger.queryRelatedActiveEdges !== 'function' || headMesId < 0) return null;
        const mergedCharAliases = characterMode === 'character'
            ? (activeCharacter ? [...new Set([...activeCharacterAliases, ...authorizedKnowerKeys])] : [])
            : activeCharacterAliases;
        const mergedPresent = characterMode === 'world_narrator'
            ? (presentCharacters.length > 0 ? [...new Set([...presentCharacters, ...authorizedKnowerKeys])] : [])
            : presentCharacters;
        return ({ queryText, excludeEdgeIds, limit }) => ledger.queryRelatedActiveEdges({
            branchId,
            headMesId,
            currentTick,
            activeSwipes,
            queryText,
            excludeEdgeIds,
            characterMode,
            activeCharacter,
            activeCharacterAliases: mergedCharAliases,
            presentCharacters: mergedPresent,
            limit,
        });
    };

    router.post('/episodic/extract/prepare', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.isEdit !== undefined && typeof body.isEdit !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'isEdit must be a boolean when provided.' });
            }
            const isEdit = body.isEdit === true;
            validateEpisodicChatMessages(body.chatMessages);
            const targetMesId = parseOptionalIntArg(body.targetMesId, 'targetMesId', { min: 0 });
            const targetSwipeId = parseOptionalIntArg(body.targetSwipeId, 'targetSwipeId', { min: 0 });
            const rawBatchStartMesId = parseOptionalIntArg(body.batchStartMesId, 'batchStartMesId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const windowSize = body.windowSize !== undefined
                ? parseOptionalPositiveNumberArg(body.windowSize, 'windowSize', { defaultVal: 6, min: 2, max: 12 })
                : 6;
            const characterMode = parseOptionalCharacterMode(body.characterMode);
            const wireFormat = parseOptionalWireFormat(body.wireFormat);
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter').trim();
            const activeCharacterAliases = parseOptionalStringArrayArg(body.activeCharacterAliases, 'activeCharacterAliases');
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const storyTimeHint = parseOptionalNullableString(body.storyTimeHint, 'storyTimeHint').trim();
            const parsedActiveSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            const parentBranchId = body.parentBranchId === undefined || body.parentBranchId === null || body.parentBranchId === ''
                ? null
                : parseOptionalNullableString(body.parentBranchId, 'parentBranchId').trim() || null;
            const forkMesId = parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });

            const {
                entities: vaultKnownEntities,
                authorizedKnowerKeys,
            } = await collectEpistemicSafeKnownEntities(req, body, {
                structured: true,
                includeKnowerKeys: true,
            });
            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            const provisionalMesId = targetMesId !== null ? targetMesId : body.chatMessages.length - 1;
            const batchStartMesId = (!isEdit && rawBatchStartMesId !== null && rawBatchStartMesId < provisionalMesId)
                ? rawBatchStartMesId
                : null;
            const priorCeilingMesId = batchStartMesId !== null ? batchStartMesId : provisionalMesId;
            const provisionalTick = currentTick !== null ? currentTick : Math.max(0, provisionalMesId);

            const buildPreparePayload = (
                resolved,
                pruneEpoch,
                prepared,
                {
                    alreadyExtracted = false,
                    currentClock = null,
                    densityAssessment = null,
                    suggestedSubBatchEndMesId = null,
                } = {},
            ) => {
                const resolvedClock = prepared.currentClock ?? currentClock ?? { timeEpoch: 0, storyDay: 0 };
                const resolvedDensity = densityAssessment ?? prepared.densityAssessment ?? null;
                const allocatedEditSeq = isEdit
                    ? allocatePreparedTurnSlotEditSeq(
                        resolved.dbPath,
                        resolved.branchId,
                        prepared.targetMesId,
                        prepared.targetSwipeId,
                    )
                    : null;
                if (prepared.skippable) {
                    return {
                        ok: true,
                        skipped: true,
                        skipReason: prepared.skipReason,
                        branchId: resolved.branchId,
                        pruneEpoch,
                        ...(allocatedEditSeq !== null ? { editSeq: allocatedEditSeq } : {}),
                        targetMesId: prepared.targetMesId,
                        targetSwipeId: prepared.targetSwipeId,
                        currentTick: prepared.currentTick,
                        storyTimeHint: prepared.storyTimeHint ?? '',
                        narrativeClock: resolvedClock,
                        contentSha256: prepared.contentSha256,
                        wireFormat: prepared.wireFormat ?? wireFormat,
                        systemPrompt: prepared.systemPrompt,
                        userPrompt: prepared.userPrompt,
                        promptHandleMap: prepared.promptHandleMap ?? null,
                        densityAssessment: resolvedDensity,
                        suggestedSubBatchEndMesId: null,
                    };
                }
                if (alreadyExtracted) {
                    return {
                        ok: true,
                        skipped: true,
                        skipReason: 'already_extracted',
                        branchId: resolved.branchId,
                        pruneEpoch,
                        targetMesId: prepared.targetMesId,
                        targetSwipeId: prepared.targetSwipeId,
                        currentTick: prepared.currentTick,
                        storyTimeHint: prepared.storyTimeHint ?? '',
                        narrativeClock: resolvedClock,
                        contentSha256: prepared.contentSha256,
                        wireFormat: prepared.wireFormat ?? wireFormat,
                        systemPrompt: prepared.systemPrompt,
                        userPrompt: '',
                        promptHandleMap: null,
                        densityAssessment: resolvedDensity,
                        suggestedSubBatchEndMesId: null,
                    };
                }
                return {
                    ok: true,
                    skipped: false,
                    skipReason: null,
                    branchId: resolved.branchId,
                    pruneEpoch,
                    batchEditWatermark: counters.turnSlotEditCounter,
                    ...(allocatedEditSeq !== null ? { editSeq: allocatedEditSeq } : {}),
                    targetMesId: prepared.targetMesId,
                    targetSwipeId: prepared.targetSwipeId,
                    batchStartMesId: prepared.batchStartMesId ?? prepared.targetMesId,
                    recommendedMaxTokens: prepared.recommendedMaxTokens ?? 1400,
                    currentTick: prepared.currentTick,
                    storyTimeHint: prepared.storyTimeHint ?? '',
                    narrativeClock: resolvedClock,
                    contentSha256: prepared.contentSha256,
                    wireFormat: prepared.wireFormat ?? wireFormat,
                    systemPrompt: prepared.systemPrompt,
                    userPrompt: prepared.userPrompt,
                    promptHandleMap: prepared.promptHandleMap ?? null,
                    densityAssessment: resolvedDensity,
                    suggestedSubBatchEndMesId: suggestedSubBatchEndMesId ?? null,
                };
            };

            const prepareOnMissing = resolved => {
                const pruneEpoch = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                const plan = planAdaptiveExtractionBatches({
                    chatMessages: body.chatMessages,
                    targetMesId: provisionalMesId,
                    targetSwipeId: targetSwipeId ?? undefined,
                    batchStartMesId,
                    knownEntities: vaultKnownEntities,
                    activeCharacter,
                    presentCharacters,
                    activeSwipes: parsedActiveSwipes,
                    storyTimeHint,
                    isEdit,
                    replace: false,
                });
                const prepared = prepareEpisodicExtraction({
                    chatMessages: body.chatMessages,
                    targetMesId,
                    targetSwipeId: targetSwipeId ?? undefined,
                    batchStartMesId,
                    windowSize,
                    activeCharacter,
                    presentCharacters,
                    knownEntities: vaultKnownEntities,
                    activeEdges: [],
                    storyTimeHint,
                    currentClock: { timeEpoch: 0, storyDay: 0 },
                    currentTick,
                    isEdit,
                    enableChitchatPreSkip: false,
                    activeSwipes: parsedActiveSwipes,
                    wireFormat,
                });
                if (!prepared.skippable) {
                    markBranchPreparedWithoutDb(
                        resolved.dbPath,
                        resolved.branchId,
                        prepared.targetMesId,
                        prepared.targetSwipeId,
                    );
                }
                return buildPreparePayload(resolved, pruneEpoch, prepared, {
                    densityAssessment: plan.densityAssessment,
                    suggestedSubBatchEndMesId: plan.shouldSplit ? plan.suggestedSubBatchEndMesId : null,
                });
            };

            if (!openLedgers.has(previewResolved.dbPath) && !(await statRegularFileOrNull(previewResolved.dbPath))) {
                return res.json(prepareOnMissing(previewResolved));
            }

            const payload = await withResourceLocks([`ledger:${previewResolved.dbPath}`], () =>
                withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const pruneEpoch = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                        const { timeline, activeEdges, fallbackParentId, inheritedCap } = readPriorActiveEdgesReadOnly(
                            ledger,
                            resolved,
                            {
                                provisionalMesId: priorCeilingMesId,
                                provisionalTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            },
                        );

                        const effectiveAuthorizedKnowerKeys = characterMode === 'character'
                            ? (activeCharacter ? [...new Set([...activeCharacterAliases, ...authorizedKnowerKeys])] : [])
                            : authorizedKnowerKeys;
                        const priorTimelineSegments = timeline.exists
                            ? timeline.segments
                            : (fallbackParentId ? ledger.resolveTimeline(fallbackParentId)?.segments : null);
                        const effectiveKnownEntities = mergeEpistemicSafeKnownEntities(
                            vaultKnownEntities,
                            deriveEpistemicSafeLedgerEntities(activeEdges, {
                                characterMode,
                                activeCharacter,
                                presentCharacters,
                                authorizedKnowerKeys: effectiveAuthorizedKnowerKeys,
                                timelineSegments: priorTimelineSegments,
                            }),
                            512,
                        );
                        const priorTemporalBranchId = timeline.exists
                            ? resolved.branchId
                            : (fallbackParentId || resolved.branchId);
                        const priorTemporalHeadMesId = timeline.exists
                            ? (priorCeilingMesId - 1)
                            : Math.min(inheritedCap, priorCeilingMesId - 1);
                        const effectiveStoryTimeHint = storyTimeHint || (
                            priorCeilingMesId > 0 && priorTemporalHeadMesId >= 0
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: priorTemporalBranchId,
                                    headMesId: priorTemporalHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : ''
                        );
                        const currentClock = (priorCeilingMesId > 0 && priorTemporalHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: priorTemporalBranchId,
                                headMesId: priorTemporalHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };
                        const resolveRelatedPriorFacts = (priorCeilingMesId > 0 && priorTemporalHeadMesId >= 0)
                            ? makeRelatedPriorFactsResolver(ledger, {
                                branchId: priorTemporalBranchId,
                                headMesId: priorTemporalHeadMesId,
                                currentTick: provisionalTick,
                                activeSwipes: parsedActiveSwipes,
                                characterMode,
                                activeCharacter,
                                activeCharacterAliases,
                                presentCharacters,
                                authorizedKnowerKeys,
                            })
                            : null;

                        const plan = planAdaptiveExtractionBatches({
                            chatMessages: body.chatMessages,
                            targetMesId: provisionalMesId,
                            targetSwipeId: targetSwipeId ?? undefined,
                            batchStartMesId,
                            knownEntities: effectiveKnownEntities,
                            activeCharacter,
                            presentCharacters,
                            activeSwipes: parsedActiveSwipes,
                            storyTimeHint: effectiveStoryTimeHint,
                            isEdit,
                            replace: false,
                        });
                        const prepared = prepareEpisodicExtraction({
                            chatMessages: body.chatMessages,
                            targetMesId,
                            targetSwipeId: targetSwipeId ?? undefined,
                            batchStartMesId,
                            windowSize,
                            activeCharacter,
                            presentCharacters,
                            knownEntities: effectiveKnownEntities,
                            activeEdges,
                            storyTimeHint: effectiveStoryTimeHint,
                            currentClock,
                            currentTick,
                            isEdit,
                            enableChitchatPreSkip: false,
                            resolveRelatedPriorFacts,
                            activeSwipes: parsedActiveSwipes,
                            wireFormat,
                        });

                        if (prepared.skippable) {
                            return buildPreparePayload(resolved, pruneEpoch, prepared, {
                                currentClock,
                                densityAssessment: plan.densityAssessment,
                                suggestedSubBatchEndMesId: null,
                            });
                        }

                        const checkLogBranchId = timeline.exists
                            ? resolved.branchId
                            : (fallbackParentId && prepared.targetMesId <= inheritedCap ? fallbackParentId : null);
                        const alreadyExtracted = !isEdit
                            && checkLogBranchId !== null
                            && ledger.hasExtractionLog({
                                branchId: checkLogBranchId,
                                mesId: prepared.targetMesId,
                                swipeId: prepared.targetSwipeId,
                                contentSha256: prepared.contentSha256,
                            });

                        return buildPreparePayload(resolved, pruneEpoch, prepared, {
                            alreadyExtracted,
                            currentClock,
                            densityAssessment: plan.densityAssessment,
                            suggestedSubBatchEndMesId: plan.shouldSplit ? plan.suggestedSubBatchEndMesId : null,
                        });
                    },
                    prepareOnMissing,
                    { readOnly: true },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/extract/finalize', async (req, res) => {
        const { signal, cleanup } = createRequestAbortController(req, res);
        try {
            const body = req.body ?? {};
            if (body.clearTurn !== undefined && typeof body.clearTurn !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'clearTurn must be a boolean when provided.' });
            }
            if (body.isEdit !== undefined && typeof body.isEdit !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'isEdit must be a boolean when provided.' });
            }
            const clearTurn = body.clearTurn === true;
            const isEdit = body.isEdit === true;
            if (body.chatMessages !== undefined) {
                validateEpisodicChatMessages(body.chatMessages);
            }

            const targetMesId = parseOptionalIntArg(body.targetMesId, 'targetMesId', { min: 0 });
            if (targetMesId === null) {
                return res.status(400).json({ ok: false, error: 'targetMesId must be a non-negative integer.' });
            }
            const explicitSwipeId = parseOptionalIntArg(body.targetSwipeId, 'targetSwipeId', { min: 0 });
            const targetSwipeId = explicitSwipeId ?? 0;
            const rawFinalizeBatchStart = parseOptionalIntArg(body.batchStartMesId, 'batchStartMesId', { min: 0 });
            const batchStartMesId = (!isEdit && !clearTurn && rawFinalizeBatchStart !== null && rawFinalizeBatchStart < targetMesId)
                ? rawFinalizeBatchStart
                : null;
            const priorFinalizeCeilingMesId = batchStartMesId !== null ? batchStartMesId : targetMesId;
            const explicitHeadMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 }) ?? targetMesId;
            const expectedPruneEpoch = parseOptionalIntArg(body.pruneEpoch, 'pruneEpoch', { min: 0 });
            const expectedEditSeq = parseOptionalIntArg(body.editSeq, 'editSeq', { min: 1 });
            const expectedBatchEditWatermark = parseOptionalIntArg(body.batchEditWatermark, 'batchEditWatermark', { min: 0 });
            const contentSha256 = parseOptionalNullableString(body.contentSha256, 'contentSha256').trim();
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const storyTimeHint = parseOptionalNullableString(body.storyTimeHint, 'storyTimeHint').trim();
            const wireFormat = parseOptionalWireFormat(body.wireFormat);
            const finishReason = parseOptionalNullableString(body.finishReason, 'finishReason').trim();
            const parsedActiveSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const promptHandleMap = parseOptionalPromptHandleMap(body.promptHandleMap, 'promptHandleMap');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            const parentBranchId = body.parentBranchId === undefined || body.parentBranchId === null || body.parentBranchId === ''
                ? null
                : parseOptionalNullableString(body.parentBranchId, 'parentBranchId').trim() || null;
            const forkMesId = parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });

            const shouldClearTurn = clearTurn
                || (isEdit && Array.isArray(body.chatMessages) && isSkippableTurnForClear(body.chatMessages, targetMesId, explicitSwipeId));

            if (shouldClearTurn) {
                if (body.rawReply !== undefined && body.rawReply !== null) {
                    if (typeof body.rawReply !== 'string') {
                        return res.status(400).json({ ok: false, error: 'rawReply must be a string.' });
                    }
                    if (body.rawReply.length > MAX_EPISODIC_RAW_REPLY_CHARS) {
                        return res.status(413).json({
                            ok: false,
                            error: `rawReply exceeds maximum allowed length (${MAX_EPISODIC_RAW_REPLY_CHARS} characters).`,
                        });
                    }
                }
                const clearReason = clearTurn ? 'cleared_turn' : 'empty_or_skippable_edit';
                const clearPayload = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        return withResourceLocks([`ledger:${resolved.dbPath}`], () => {
                            if (signal.aborted) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'stale_aborted_turn',
                                    clearedPriorTurn: false,
                                    reason: 'stale_aborted_turn',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            if (
                                expectedEditSeq !== null
                                && isTurnSlotEditSeqSuperseded(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    targetMesId,
                                    targetSwipeId,
                                    expectedEditSeq,
                                )
                            ) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'superseded_by_newer_edit',
                                    clearedPriorTurn: false,
                                    reason: 'superseded_by_newer_edit',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            if (isPruneEpochStaleForTarget(resolved.dbPath, resolved.branchId, expectedPruneEpoch, targetMesId)) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'stale_aborted_turn',
                                    clearedPriorTurn: false,
                                    reason: 'stale_aborted_turn',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const slotCommit = recordCommittedTurnSlotEdit(
                                resolved.dbPath,
                                resolved.branchId,
                                targetMesId,
                                targetSwipeId,
                                expectedEditSeq,
                            );
                            if (slotCommit.superseded) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'superseded_by_newer_edit',
                                    clearedPriorTurn: false,
                                    reason: 'superseded_by_newer_edit',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const timeline = ledger.resolveTimeline(resolved.branchId);
                            if (!timeline.exists) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'no_existing_branch',
                                    clearedPriorTurn: false,
                                    reason: 'no_existing_branch',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const targetSingleHash = extractSingleTargetMessageHash(messageHashes, targetMesId);
                            if (!ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, targetMesId, targetSwipeId)) {
                                if (messageHashes !== null && timeline.headMesId >= 0) {
                                    syncTargetAndMissingBranchMessages(ledger, resolved.branchId, messageHashes, targetMesId);
                                }
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: clearReason,
                                    clearedPriorTurn: false,
                                    reason: clearReason,
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                            ledger.recordTurnDelta({
                                branchId: resolved.branchId,
                                parentBranchId,
                                forkMesId,
                                mesId: targetMesId,
                                swipeId: targetSwipeId,
                                tick: currentTick,
                                contentSha256: '',
                                replaceExisting: true,
                                replace: true,
                                edges: [],
                                supersessions: [],
                                supersedeEdges: [],
                                epistemics: [],
                                threadUpdates: [],
                                resolveThreads: [],
                                reopenThreads: [],
                                ...(targetSingleHash && targetMesId <= timeline.headMesId
                                    ? { messageHash: targetSingleHash }
                                    : {}),
                            });
                            if (messageHashes !== null) {
                                seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                            }
                            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, targetMesId);
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: clearReason,
                                clearedPriorTurn: true,
                                reason: clearReason,
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        });
                    },
                    resolved => {
                        if (signal.aborted) {
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: 'stale_aborted_turn',
                                clearedPriorTurn: false,
                                reason: 'stale_aborted_turn',
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        }
                        const slotCommit = recordCommittedTurnSlotEdit(
                            resolved.dbPath,
                            resolved.branchId,
                            targetMesId,
                            targetSwipeId,
                            expectedEditSeq,
                        );
                        if (slotCommit.superseded) {
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: 'superseded_by_newer_edit',
                                clearedPriorTurn: false,
                                reason: 'superseded_by_newer_edit',
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        }
                        return {
                            ok: true,
                            skipped: true,
                            skipReason: 'no_existing_ledger',
                            clearedPriorTurn: false,
                            reason: 'no_existing_ledger',
                            edgesInserted: 0,
                            warnings: [],
                            insertedEdgeIds: [],
                            insertedSupersessionIds: [],
                            updatedThreadIds: [],
                            storyTimeLabel: '',
                        };
                    },
                );
                if (res.writableEnded) return;
                return res.json(clearPayload);
            }

            if (typeof body.rawReply !== 'string') {
                return res.status(400).json({ ok: false, error: 'rawReply must be a string.' });
            }
            if (body.rawReply.length > MAX_EPISODIC_RAW_REPLY_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `rawReply exceeds maximum allowed length (${MAX_EPISODIC_RAW_REPLY_CHARS} characters).`,
                });
            }

            const buildStaleFinalizePayload = () => ({
                ok: true,
                skipped: true,
                skipReason: 'stale_aborted_turn',
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });
            const buildSupersededFinalizePayload = () => ({
                ok: true,
                skipped: true,
                skipReason: 'superseded_by_newer_edit',
                reason: 'superseded_by_newer_edit',
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });

            // L1/L2: Check abort / superseded editSeq / stale pruneEpoch / missing unlinked DB BEFORE acquireLedger so stale finalize never creates empty .sqlite files!
            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            const previewStat = await statRegularFileOrNull(previewResolved.dbPath);
            if (!previewStat && openLedgers.has(previewResolved.dbPath)) {
                await acquireLedger(req, body, { createDir: false, requireExisting: true });
            }
            if (signal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleFinalizePayload());
            }
            if (
                (isEdit
                    && expectedEditSeq !== null
                    && isTurnSlotEditSeqSuperseded(
                        previewResolved.dbPath,
                        previewResolved.branchId,
                        targetMesId,
                        targetSwipeId,
                        expectedEditSeq,
                    ))
                || (!isEdit
                    && batchStartMesId !== null
                    && expectedBatchEditWatermark !== null
                    && hasAnySlotEditedInRangeSince(
                        previewResolved.dbPath,
                        previewResolved.branchId,
                        batchStartMesId,
                        targetMesId,
                        expectedBatchEditWatermark,
                    ))
            ) {
                if (res.writableEnded) return;
                return res.json(buildSupersededFinalizePayload());
            }
            const missingDbStale = !previewStat
                && expectedPruneEpoch !== null
                && (
                    expectedPruneEpoch !== 0
                    || isMissingDbFinalizeStale(previewResolved.dbPath, previewResolved.branchId, targetMesId, targetSwipeId)
                );
            if (
                missingDbStale
                || isPruneEpochStaleForTarget(previewResolved.dbPath, previewResolved.branchId, expectedPruneEpoch, targetMesId)
            ) {
                if (res.writableEnded) return;
                return res.json(buildStaleFinalizePayload());
            }
            if (isEdit && previewStat) {
                abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            }

            const result = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                async () => {
                    if (signal.aborted) {
                        return buildStaleFinalizePayload();
                    }
                    if (
                        (isEdit
                            && expectedEditSeq !== null
                            && isTurnSlotEditSeqSuperseded(
                                previewResolved.dbPath,
                                previewResolved.branchId,
                                targetMesId,
                                targetSwipeId,
                                expectedEditSeq,
                            ))
                        || (!isEdit
                            && batchStartMesId !== null
                            && expectedBatchEditWatermark !== null
                            && hasAnySlotEditedInRangeSince(
                                previewResolved.dbPath,
                                previewResolved.branchId,
                                batchStartMesId,
                                targetMesId,
                                expectedBatchEditWatermark,
                            ))
                    ) {
                        return buildSupersededFinalizePayload();
                    }
                    const lockedStat = await statRegularFileOrNull(previewResolved.dbPath);
                    const lockedMissingDbStale = !lockedStat
                        && expectedPruneEpoch !== null
                        && (
                            expectedPruneEpoch !== 0
                            || isMissingDbFinalizeStale(previewResolved.dbPath, previewResolved.branchId, targetMesId, targetSwipeId)
                        );
                    if (
                        lockedMissingDbStale
                        || isPruneEpochStaleForTarget(previewResolved.dbPath, previewResolved.branchId, expectedPruneEpoch, targetMesId)
                    ) {
                        return buildStaleFinalizePayload();
                    }
                    if (!lockedStat) {
                        const preValidated = parseAndValidateExtractionDelta(body.rawReply, {
                            activeEdges: [],
                            presentCharacters,
                            defaultTick: currentTick,
                            targetMesId,
                            batchStartMesId,
                            storyTimeHint,
                            currentClock: { timeEpoch: 0, storyDay: 0 },
                            promptHandleMap,
                            wireFormat,
                            ...(finishReason ? { finishReason } : {}),
                        });
                        if (!preValidated.ok) {
                            return {
                                ok: false,
                                statusCode: preValidated.statusCode,
                                error: preValidated.error,
                                warnings: preValidated.warnings,
                            };
                        }
                    }
                    return withLedger(req, body, ({ ledger, resolved }) => {
                        preparedMissingLedgerBranches.delete(branchPruneEpochKey(resolved.dbPath, resolved.branchId));
                        if (signal.aborted) {
                            return buildStaleFinalizePayload();
                        }
                        if (
                            (isEdit
                                && expectedEditSeq !== null
                                && isTurnSlotEditSeqSuperseded(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    targetMesId,
                                    targetSwipeId,
                                    expectedEditSeq,
                                ))
                            || (!isEdit
                                && batchStartMesId !== null
                                && expectedBatchEditWatermark !== null
                                && hasAnySlotEditedInRangeSince(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    batchStartMesId,
                                    targetMesId,
                                    expectedBatchEditWatermark,
                                ))
                        ) {
                            return buildSupersededFinalizePayload();
                        }
                        if (lockedStat && isPruneEpochStaleForTarget(resolved.dbPath, resolved.branchId, expectedPruneEpoch, targetMesId)) {
                            return buildStaleFinalizePayload();
                        }
                        if (
                            !isEdit
                            && batchStartMesId !== null
                            && parsedActiveSwipes
                            && Array.isArray(body.chatMessages)
                        ) {
                            for (let m = batchStartMesId; m < targetMesId; m++) {
                                const msg = body.chatMessages[m];
                                if (!msg || typeof msg !== 'object' || msg.is_system === true || msg.is_user === true) continue;
                                if (
                                    Number.isInteger(parsedActiveSwipes[m])
                                    && Number.isInteger(msg.swipe_id)
                                    && parsedActiveSwipes[m] !== msg.swipe_id
                                ) {
                                    return buildStaleFinalizePayload();
                                }
                            }
                        }
                        const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                        const branchExisted = liveTimeline.exists;
                        if (!branchExisted) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const postSyncExists = branchExisted || ledger.resolveTimeline(resolved.branchId).exists;
                        const priorFinalizeCtx = (priorFinalizeCeilingMesId > 0 && !postSyncExists)
                            ? readPriorActiveEdgesReadOnly(ledger, resolved, {
                                provisionalMesId: priorFinalizeCeilingMesId,
                                provisionalTick: currentTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            })
                            : null;
                        const liveActiveEdges = priorFinalizeCeilingMesId > 0
                            ? (postSyncExists
                                ? (ledger.getActiveEdges({
                                    branchId: resolved.branchId,
                                    headMesId: priorFinalizeCeilingMesId - 1,
                                    currentTick,
                                    ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
                                }) || [])
                                : priorFinalizeCtx.activeEdges)
                            : [];
                        const finalizeClockBranchId = postSyncExists
                            ? resolved.branchId
                            : (priorFinalizeCtx?.fallbackParentId || resolved.branchId);
                        const finalizeClockHeadMesId = postSyncExists
                            ? (priorFinalizeCeilingMesId - 1)
                            : Math.min(priorFinalizeCtx?.inheritedCap ?? -1, priorFinalizeCeilingMesId - 1);
                        const effectiveStoryTimeHint = storyTimeHint || (
                            priorFinalizeCeilingMesId > 0 && finalizeClockHeadMesId >= 0
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: finalizeClockBranchId,
                                    headMesId: finalizeClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : ''
                        );
                        const currentClock = (priorFinalizeCeilingMesId > 0 && finalizeClockHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: finalizeClockBranchId,
                                headMesId: finalizeClockHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };
                        const targetSingleHash = extractSingleTargetMessageHash(messageHashes, targetMesId);
                        const batchTargetTurns = batchStartMesId !== null
                            ? buildBatchTargetTurnSlots({
                                chatMessages: body.chatMessages,
                                batchStartMesId,
                                targetMesId,
                                targetSwipeId,
                                parsedActiveSwipes,
                                messageHashes,
                            })
                            : null;
                        const applied = applyValidatedExtractionReply({
                            ledger,
                            branchId: resolved.branchId,
                            parentBranchId,
                            forkMesId,
                            targetMesId,
                            targetSwipeId,
                            batchStartMesId,
                            batchTargetTurns,
                            contentSha256,
                            currentTick,
                            currentClock,
                            rawReply: body.rawReply,
                            presentCharacters,
                            storyTimeHint: effectiveStoryTimeHint,
                            activeEdges: liveActiveEdges,
                            promptHandleMap,
                            activeSwipes: parsedActiveSwipes,
                            wireFormat,
                            ...(finishReason ? { finishReason } : {}),
                            ...(branchExisted
                                ? (targetSingleHash ? { messageHash: targetSingleHash } : {})
                                : { messageHashes }),
                            isEdit,
                            replace: isEdit,
                        });
                        if (applied?.ok) {
                            if (isEdit && !applied.skipped) {
                                recordCommittedTurnSlotEdit(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    targetMesId,
                                    targetSwipeId,
                                    expectedEditSeq,
                                );
                                bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            }
                            if (branchExisted) {
                                const currentEpochNow = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                                if (
                                    explicitHeadMesId !== null
                                    && expectedPruneEpoch !== null
                                    && expectedPruneEpoch === currentEpochNow
                                ) {
                                    const afterApplyTl = ledger.resolveTimeline(resolved.branchId);
                                    if (afterApplyTl.exists && explicitHeadMesId > afterApplyTl.headMesId) {
                                        ledger.rewindToMessage({
                                            branchId: resolved.branchId,
                                            headMesId: explicitHeadMesId,
                                            pruneBeyondHead: false,
                                        });
                                    }
                                }
                                if (messageHashes !== null) {
                                    seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                                }
                            } else if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                        }
                        return applied;
                    });
                },
            );

            if (res.writableEnded) return;
            if (!result.ok) {
                return res.status(result.statusCode || 502).json({
                    ok: false,
                    error: result.error || 'Extraction reply rejected.',
                    warnings: result.warnings ?? [],
                });
            }

            if (Array.isArray(result.insertedEdgeIds) && result.insertedEdgeIds.length > 0) {
                getOrCreateSharedEmbedder(req, extractEmbedderPayload(body), { localFilesOnly: true })
                    .then(embedder => scheduleEdgeEmbeddingBackfill(req, body, embedder))
                    .catch(() => {});
            }
            return res.json({
                ok: true,
                skipped: Boolean(result.skipped),
                skipReason: result.skipReason ?? null,
                warnings: result.warnings ?? [],
                insertedEdgeIds: result.insertedEdgeIds ?? [],
                insertedSupersessionIds: result.insertedSupersessionIds ?? [],
                updatedThreadIds: result.updatedThreadIds ?? [],
                storyTimeLabel: result.storyTimeLabel ?? '',
                narrativeClock: result.narrativeClock ?? {
                    timeEpoch: result.timeEpoch ?? 0,
                    storyDay: result.storyDay ?? 0,
                },
            });
        } catch (err) {
            if (res.writableEnded) return;
            return sendError(res, err);
        } finally {
            cleanup();
        }
    });

    router.post('/episodic/extract', async (req, res) => {
        const { signal: reqSignal, cleanup } = createRequestAbortController(req, res);
        let unregisterSlotExtraction = null;
        try {
            const body = req.body ?? {};
            if (body.clearTurn !== undefined && typeof body.clearTurn !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'clearTurn must be a boolean when provided.' });
            }
            if (body.isEdit !== undefined && typeof body.isEdit !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'isEdit must be a boolean when provided.' });
            }
            if (body.adaptiveSubBatching !== undefined && typeof body.adaptiveSubBatching !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'adaptiveSubBatching must be a boolean when provided.' });
            }
            const clearTurn = body.clearTurn === true;
            const isEdit = body.isEdit === true;
            const adaptiveSubBatching = body.adaptiveSubBatching !== false;

            if (!clearTurn || body.chatMessages !== undefined) {
                validateEpisodicChatMessages(body.chatMessages);
            }
            const rawApiKey = typeof body.apiKey === 'string' ? body.apiKey : 'not-needed';
            const model = parseOptionalNullableString(body.model, 'model').trim();
            const hasExplicitMaxTokens = body.maxTokens !== undefined;
            const maxTokens = hasExplicitMaxTokens
                ? parseOptionalPositiveNumberArg(body.maxTokens, 'maxTokens', { defaultVal: 900, min: 64, max: 8192 })
                : 900;
            const temperature = body.temperature !== undefined && Number.isFinite(Number(body.temperature))
                ? Number(body.temperature)
                : 0.1;

            const targetMesId = parseOptionalIntArg(body.targetMesId, 'targetMesId', { min: 0 });
            const targetSwipeId = parseOptionalIntArg(body.targetSwipeId, 'targetSwipeId', { min: 0 });
            const rawExtractBatchStart = parseOptionalIntArg(body.batchStartMesId, 'batchStartMesId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const windowSize = body.windowSize !== undefined
                ? parseOptionalPositiveNumberArg(body.windowSize, 'windowSize', { defaultVal: 6, min: 2, max: 12 })
                : 6;
            const characterMode = parseOptionalCharacterMode(body.characterMode);
            const wireFormat = parseOptionalWireFormat(body.wireFormat);
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter').trim();
            const activeCharacterAliases = parseOptionalStringArrayArg(body.activeCharacterAliases, 'activeCharacterAliases');
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const storyTimeHint = parseOptionalNullableString(body.storyTimeHint, 'storyTimeHint').trim();
            const parsedActiveSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            const parentBranchId = body.parentBranchId === undefined || body.parentBranchId === null || body.parentBranchId === ''
                ? null
                : parseOptionalNullableString(body.parentBranchId, 'parentBranchId').trim() || null;
            const forkMesId = parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });

            const resolvedClearMesId = targetMesId !== null
                ? targetMesId
                : (Array.isArray(body.chatMessages) ? body.chatMessages.length - 1 : null);
            const shouldClearTurn = clearTurn
                || (isEdit && isSkippableTurnForClear(body.chatMessages, resolvedClearMesId, targetSwipeId));

            const buildStaleAbortedExtractPayload = (forClear = false) => ({
                ok: true,
                skipped: true,
                skipReason: 'stale_aborted_turn',
                ...(forClear ? { clearedPriorTurn: false, reason: 'stale_aborted_turn', edgesInserted: 0 } : {}),
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });

            const buildSupersededEditPayload = () => ({
                ok: true,
                skipped: true,
                skipReason: 'superseded_by_newer_edit',
                reason: 'superseded_by_newer_edit',
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });

            // L5: Check reqSignal.aborted BEFORE touching any ledger, DNS lookup, or vault index!
            if (reqSignal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(shouldClearTurn));
            }

            if (shouldClearTurn) {
                if (resolvedClearMesId === null || resolvedClearMesId < 0) {
                    return res.status(400).json({
                        ok: false,
                        error: 'targetMesId must be a non-negative integer when clearing a turn.',
                    });
                }
                const clearMsg = Array.isArray(body.chatMessages) ? body.chatMessages[resolvedClearMesId] : null;
                const resolvedClearSwipeId = targetSwipeId !== null
                    ? targetSwipeId
                    : (Number.isInteger(clearMsg?.swipe_id) && clearMsg.swipe_id >= 0 ? clearMsg.swipe_id : 0);
                const resolvedClearTick = currentTick !== null ? currentTick : resolvedClearMesId;
                const clearReason = clearTurn ? 'cleared_turn' : 'empty_or_skippable_edit';

                const clearPayload = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        return withResourceLocks([`ledger:${resolved.dbPath}`], () => {
                            if (reqSignal.aborted) {
                                return buildStaleAbortedExtractPayload(true);
                            }
                            recordCommittedTurnSlotEdit(
                                resolved.dbPath,
                                resolved.branchId,
                                resolvedClearMesId,
                                resolvedClearSwipeId,
                            );
                            const timeline = ledger.resolveTimeline(resolved.branchId);
                            if (!timeline.exists) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'no_existing_branch',
                                    clearedPriorTurn: false,
                                    reason: 'no_existing_branch',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const targetSingleHash = extractSingleTargetMessageHash(messageHashes, resolvedClearMesId);
                            if (!ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, resolvedClearMesId, resolvedClearSwipeId)) {
                                if (messageHashes !== null && timeline.headMesId >= 0) {
                                    syncTargetAndMissingBranchMessages(ledger, resolved.branchId, messageHashes, resolvedClearMesId);
                                }
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: clearReason,
                                    clearedPriorTurn: false,
                                    reason: clearReason,
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                            ledger.recordTurnDelta({
                                branchId: resolved.branchId,
                                parentBranchId,
                                forkMesId,
                                mesId: resolvedClearMesId,
                                swipeId: resolvedClearSwipeId,
                                tick: resolvedClearTick,
                                contentSha256: '',
                                replaceExisting: true,
                                replace: true,
                                edges: [],
                                supersessions: [],
                                supersedeEdges: [],
                                epistemics: [],
                                threadUpdates: [],
                                resolveThreads: [],
                                reopenThreads: [],
                                ...(targetSingleHash && resolvedClearMesId <= timeline.headMesId
                                    ? { messageHash: targetSingleHash }
                                    : {}),
                            });
                            if (messageHashes !== null) {
                                seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                            }
                            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, resolvedClearMesId);
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: clearReason,
                                clearedPriorTurn: true,
                                reason: clearReason,
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        });
                    },
                    resolved => {
                        if (!reqSignal.aborted) {
                            recordCommittedTurnSlotEdit(
                                resolved.dbPath,
                                resolved.branchId,
                                resolvedClearMesId,
                                resolvedClearSwipeId,
                            );
                        }
                        return {
                            ok: true,
                            skipped: true,
                            skipReason: 'no_existing_ledger',
                            clearedPriorTurn: false,
                            reason: 'no_existing_ledger',
                            edgesInserted: 0,
                            warnings: [],
                            insertedEdgeIds: [],
                            insertedSupersessionIds: [],
                            updatedThreadIds: [],
                            storyTimeLabel: '',
                        };
                    },
                );
                if (res.writableEnded) return;
                return res.json(clearPayload);
            }

            // H9: Validate/resolve remote apiBaseUrl AFTER shouldClearTurn so offline turn-clears never fail on DNS lookup!
            const rawApiBaseUrl = String(body.apiBaseUrl || 'http://127.0.0.1:5011/v1');
            const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);
            if (reqSignal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }

            const provisionalMesId = targetMesId !== null ? targetMesId : body.chatMessages.length - 1;
            const batchStartMesId = (!isEdit && !shouldClearTurn && rawExtractBatchStart !== null && rawExtractBatchStart < provisionalMesId)
                ? rawExtractBatchStart
                : null;
            const priorExtractCeilingMesId = batchStartMesId !== null ? batchStartMesId : provisionalMesId;
            const provisionalTick = currentTick !== null ? currentTick : Math.max(0, provisionalMesId);
            const provisionalMsg = provisionalMesId >= 0 && provisionalMesId < body.chatMessages.length
                ? body.chatMessages[provisionalMesId]
                : null;
            const provisionalSwipeId = targetSwipeId !== null
                ? targetSwipeId
                : resolveSlotSwipeId(provisionalMsg, parsedActiveSwipes, provisionalMesId);

            // P0-2: Reject intermediate swipe drift matching /extract/finalize before starting extraction.
            if (!isEdit && hasIntermediateSwipeDrift(body.chatMessages, parsedActiveSwipes, batchStartMesId, provisionalMesId)) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }

            // L3: Register per-slot edit generation & immediately abort any older in-flight extraction on the same (dbPath, branchId, mesId, swipeId) when isEdit === true!
            const slotTracker = provisionalMesId >= 0 && provisionalSwipeId >= 0
                ? beginTurnSlotExtraction(
                    previewResolved.dbPath,
                    previewResolved.branchId,
                    provisionalMesId,
                    provisionalSwipeId,
                    { isEdit, reqSignal, batchStartMesId },
                )
                : null;
            const signal = slotTracker ? slotTracker.signal : reqSignal;
            unregisterSlotExtraction = slotTracker ? slotTracker.unregister : null;

            const {
                entities: vaultKnownEntities,
                authorizedKnowerKeys,
            } = await collectEpistemicSafeKnownEntities(req, body, {
                structured: true,
                includeKnowerKeys: true,
            });
            if (reqSignal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }
            if (slotTracker?.isSuperseded()) {
                if (res.writableEnded) return;
                return res.json(buildSupersededEditPayload());
            }

            const baseTransport = createOpenAiExtractorTransport({
                apiBaseUrl: validatedApiBaseUrl,
                apiKey: rawApiKey,
                model,
                maxTokens,
                temperature,
                includeMeta: true,
            });

            // L5 + Sprint 3 Density-Adaptive 3-stage pipeline:
            //   Preflight (locked read-only): snapshot requestPruneEpoch ONCE (P0-4), compute density plan,
            //     and check P0-3 legacy unsplit replay idempotency (with P2-2 child fallback branch).
            //   Per sub-batch k = 0..K-1:
            //     Stage 1 (locked prepare via withExistingLedger — 0 .sqlite created on missing DB!)
            //     Stage 2 (unlocked LLM HTTP transport — 0 locks held!)
            //     Stage 3 (locked drift/stat check + withLedger commit, chaining runningClock & storyTimeHint!)
            const ledgerLockKey = `ledger:${previewResolved.dbPath}`;
            const fallbackStoryTime = storyTimeHint.slice(0, 120);

            // P0-4: Single request-level prune epoch snapshot before entering the sub-batch loop.
            let requestPruneEpoch = getBranchPruneEpoch(previewResolved.dbPath, previewResolved.branchId);
            const isStalePruneOrClientAbortFor = targetMes =>
                reqSignal.aborted
                || isPruneEpochStaleForTarget(
                    previewResolved.dbPath,
                    previewResolved.branchId,
                    requestPruneEpoch,
                    targetMes,
                );

            const buildSubBatchPlan = (knownEntitiesForPlan, planStoryTimeHint = '') => {
                const rawPlan = (!isEdit && !shouldClearTurn && adaptiveSubBatching && batchStartMesId !== null)
                    ? planAdaptiveExtractionBatches({
                        chatMessages: body.chatMessages,
                        targetMesId: provisionalMesId,
                        targetSwipeId: targetSwipeId ?? undefined,
                        batchStartMesId,
                        knownEntities: knownEntitiesForPlan,
                        activeCharacter,
                        presentCharacters,
                        activeSwipes: parsedActiveSwipes,
                        storyTimeHint: planStoryTimeHint,
                        isEdit: false,
                        replace: false,
                    })
                    : null;
                const densityAssessment = rawPlan?.densityAssessment ?? scoreTurnExtractionDensity({
                    chatMessages: body.chatMessages,
                    targetMesId: provisionalMesId,
                    targetSwipeId: targetSwipeId ?? undefined,
                    batchStartMesId,
                    knownEntities: knownEntitiesForPlan,
                    activeCharacter,
                    presentCharacters,
                    activeSwipes: parsedActiveSwipes,
                    storyTimeHint: planStoryTimeHint,
                });
                const subBatches = (
                    rawPlan
                    && rawPlan.shouldSplit
                    && Array.isArray(rawPlan.subBatches)
                    && rawPlan.subBatches.length > 1
                )
                    ? rawPlan.subBatches
                    : [{
                        batchStartMesId,
                        targetMesId: provisionalMesId,
                        assistantCount: densityAssessment.targetAssistantCount ?? 1,
                        score: densityAssessment.score ?? 0,
                    }];
                return { densityAssessment, subBatches };
            };

            const preflight = await withResourceLocks([ledgerLockKey], () =>
                withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        if (isStalePruneOrClientAbortFor(provisionalMesId)) return { aborted: true };
                        if (slotTracker?.isSuperseded()) return { superseded: true };
                        const { timeline, activeEdges: priorActiveEdges, fallbackParentId, inheritedCap } = readPriorActiveEdgesReadOnly(
                            ledger,
                            resolved,
                            {
                                provisionalMesId: priorExtractCeilingMesId,
                                provisionalTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            },
                        );
                        const effectiveAuthorizedKnowerKeys = characterMode === 'character'
                            ? (activeCharacter ? [...new Set([...activeCharacterAliases, ...authorizedKnowerKeys])] : [])
                            : authorizedKnowerKeys;
                        const priorTimelineSegments = timeline.exists
                            ? timeline.segments
                            : (fallbackParentId ? ledger.resolveTimeline(fallbackParentId)?.segments : null);
                        const effectiveKnownEntities = mergeEpistemicSafeKnownEntities(
                            vaultKnownEntities,
                            deriveEpistemicSafeLedgerEntities(priorActiveEdges, {
                                characterMode,
                                activeCharacter,
                                presentCharacters,
                                authorizedKnowerKeys: effectiveAuthorizedKnowerKeys,
                                timelineSegments: priorTimelineSegments,
                            }),
                            512,
                        );
                        const clockBranchId = timeline.exists
                            ? resolved.branchId
                            : (fallbackParentId || resolved.branchId);
                        const clockHeadMesId = timeline.exists
                            ? (priorExtractCeilingMesId - 1)
                            : Math.min(inheritedCap, priorExtractCeilingMesId - 1);
                        const initialClock = (priorExtractCeilingMesId > 0 && clockHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: clockBranchId,
                                headMesId: clockHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };
                        const initialLedgerStoryTime = (priorExtractCeilingMesId > 0 && clockHeadMesId >= 0)
                            ? ledger.getLatestStoryTimeLabel({
                                branchId: clockBranchId,
                                headMesId: clockHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : '';
                        const planStoryTimeHint = storyTimeHint || initialLedgerStoryTime;
                        const { densityAssessment, subBatches } = buildSubBatchPlan(effectiveKnownEntities, planStoryTimeHint);

                        // P0-3 + P0-2 + P2-2: Legacy unsplit replay idempotency before running split sub-batches.
                        if (!isEdit && subBatches.length > 1) {
                            const checkLogBranchId = timeline.exists
                                ? resolved.branchId
                                : (fallbackParentId && provisionalMesId <= inheritedCap ? fallbackParentId : null);
                            if (checkLogBranchId !== null) {
                                const fullBatchInfo = computeUnsplitBatchSha256({
                                    chatMessages: body.chatMessages,
                                    targetMesId: provisionalMesId,
                                    targetSwipeId: provisionalSwipeId,
                                    batchStartMesId,
                                    windowSize,
                                    activeCharacter,
                                    activeSwipes: parsedActiveSwipes,
                                });
                                if (
                                    fullBatchInfo?.contentSha256
                                    && ledger.hasExtractionLog({
                                        branchId: checkLogBranchId,
                                        mesId: provisionalMesId,
                                        swipeId: provisionalSwipeId,
                                        contentSha256: fullBatchInfo.contentSha256,
                                    })
                                ) {
                                    const endHeadMesId = timeline.exists
                                        ? provisionalMesId
                                        : Math.min(inheritedCap, provisionalMesId);
                                    const replayedLegacyClock = endHeadMesId >= 0
                                        ? maxNarrativeClock(
                                            initialClock,
                                            ledger.getNarrativeClock({
                                                branchId: clockBranchId,
                                                headMesId: endHeadMesId,
                                                activeSwipes: parsedActiveSwipes,
                                            }),
                                        )
                                        : initialClock;
                                    const replayedLegacyLabel = endHeadMesId >= 0
                                        ? ledger.getLatestStoryTimeLabel({
                                            branchId: clockBranchId,
                                            headMesId: endHeadMesId,
                                            activeSwipes: parsedActiveSwipes,
                                        })
                                        : '';
                                    return {
                                        aborted: false,
                                        superseded: false,
                                        alreadyExtractedLegacy: true,
                                        densityAssessment,
                                        subBatches,
                                        initialClock: replayedLegacyClock,
                                        initialStoryTimeLabel: replayedLegacyLabel || storyTimeHint || initialLedgerStoryTime || fallbackStoryTime,
                                    };
                                }
                            }
                        }

                        return {
                            aborted: false,
                            superseded: false,
                            alreadyExtractedLegacy: false,
                            densityAssessment,
                            subBatches,
                            initialClock,
                            initialStoryTimeLabel: storyTimeHint || initialLedgerStoryTime || fallbackStoryTime,
                        };
                    },
                    () => {
                        if (isStalePruneOrClientAbortFor(provisionalMesId)) return { aborted: true };
                        if (slotTracker?.isSuperseded()) return { superseded: true };
                        const { densityAssessment, subBatches } = buildSubBatchPlan(vaultKnownEntities, storyTimeHint);
                        return {
                            aborted: false,
                            superseded: false,
                            alreadyExtractedLegacy: false,
                            densityAssessment,
                            subBatches,
                            initialClock: { timeEpoch: 0, storyDay: 0 },
                            initialStoryTimeLabel: fallbackStoryTime,
                        };
                    },
                    { readOnly: true },
                ),
            );

            if (preflight.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }
            if (preflight.superseded) {
                if (res.writableEnded) return;
                return res.json(buildSupersededEditPayload());
            }

            const { densityAssessment, subBatches } = preflight;
            if (preflight.alreadyExtractedLegacy) {
                if (res.writableEnded) return;
                return res.json({
                    ok: true,
                    skipped: true,
                    clearedPriorTurn: false,
                    skipReason: 'already_extracted',
                    reason: 'already_extracted',
                    edgesInserted: 0,
                    warnings: [],
                    insertedEdgeIds: [],
                    insertedSupersessionIds: [],
                    updatedThreadIds: [],
                    storyTimeLabel: preflight.initialStoryTimeLabel ?? '',
                    timeEpoch: preflight.initialClock.timeEpoch,
                    storyDay: preflight.initialClock.storyDay,
                    narrativeClock: preflight.initialClock,
                    daysElapsed: 0,
                    timeSkipUnspecified: false,
                    clockAdvanced: false,
                    subBatchCount: subBatches.length,
                    subBatchesExecuted: 0,
                    densityAssessment,
                });
            }

            let runningClock = {
                timeEpoch: preflight.initialClock?.timeEpoch ?? 0,
                storyDay: preflight.initialClock?.storyDay ?? 0,
            };
            // P0-1: runningStoryTimeHint is strictly PUBLIC-ONLY (seeded from public ledger / caller hint);
            // lastCommittedStoryTimeLabel is used ONLY for final response output and NEVER fed into later sub-batches!
            let runningStoryTimeHint = preflight.initialStoryTimeLabel || fallbackStoryTime;
            let lastCommittedStoryTimeLabel = runningStoryTimeHint;
            const deferredMissingBanterSubBatches = [];

            let subBatchesExecuted = 0;
            let aggEdgesInserted = 0;
            let aggClearedPriorTurn = false;
            let aggHasClearedFlag = false;
            let aggDaysElapsed = 0;
            let aggHasDaysElapsed = false;
            let aggTimeSkipUnspecified = false;
            let aggHasTimeSkipFlag = false;
            let aggClockAdvanced = false;
            let aggHasClockAdvancedFlag = false;
            const aggWarnings = [];
            const aggInsertedEdgeIds = [];
            const aggInsertedSupersessionIds = [];
            const aggUpdatedThreadIds = [];
            const subSkipReasons = [];
            let singleBatchRawResult = null;

            for (let k = 0; k < subBatches.length; k++) {
                const sub = subBatches[k];
                const subBatchStartMesId = sub.batchStartMesId ?? null;
                const subTargetMesId = sub.targetMesId;
                const subPriorCeilingMesId = (subBatchStartMesId !== null && subBatchStartMesId < subTargetMesId)
                    ? subBatchStartMesId
                    : subTargetMesId;
                // P0-1: Per-sub-batch tick (never assign final provisionalTick to earlier sub-batches).
                const subTick = (k === subBatches.length - 1)
                    ? provisionalTick
                    : Math.min(provisionalTick, subTargetMesId);
                // P0-2: Per-sub-batch resolved swipeId.
                const subTargetSwipeId = (subTargetMesId === provisionalMesId && targetSwipeId !== null)
                    ? targetSwipeId
                    : resolveSlotSwipeId(body.chatMessages[subTargetMesId], parsedActiveSwipes, subTargetMesId);

                if (isStalePruneOrClientAbortFor(subTargetMesId)) {
                    if (res.writableEnded) return;
                    return res.json(buildStaleAbortedExtractPayload(false));
                }
                if (slotTracker?.isSuperseded()) {
                    if (res.writableEnded) return;
                    return res.json(buildSupersededEditPayload());
                }

                const stage1 = await withResourceLocks([ledgerLockKey], () =>
                    withExistingLedger(
                        req,
                        body,
                        ({ ledger, resolved }) => {
                            if (isStalePruneOrClientAbortFor(subTargetMesId)) {
                                return { aborted: true };
                            }
                            if (slotTracker?.isSuperseded()) {
                                return { superseded: true };
                            }
                            const { timeline, activeEdges: priorActiveEdges, fallbackParentId, inheritedCap } = readPriorActiveEdgesReadOnly(
                                ledger,
                                resolved,
                                {
                                    provisionalMesId: subPriorCeilingMesId,
                                    provisionalTick: subTick,
                                    parentBranchId,
                                    forkMesId,
                                    parsedActiveSwipes,
                                    messageHashes,
                                },
                            );
                            if (isEdit && timeline.exists) {
                                abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                            }

                            const effectiveAuthorizedKnowerKeys = characterMode === 'character'
                                ? (activeCharacter ? [...new Set([...activeCharacterAliases, ...authorizedKnowerKeys])] : [])
                                : authorizedKnowerKeys;
                            const priorExtractTimelineSegments = timeline.exists
                                ? timeline.segments
                                : (fallbackParentId ? ledger.resolveTimeline(fallbackParentId)?.segments : null);
                            const effectiveKnownEntities = mergeEpistemicSafeKnownEntities(
                                vaultKnownEntities,
                                deriveEpistemicSafeLedgerEntities(priorActiveEdges, {
                                    characterMode,
                                    activeCharacter,
                                    presentCharacters,
                                    authorizedKnowerKeys: effectiveAuthorizedKnowerKeys,
                                    timelineSegments: priorExtractTimelineSegments,
                                }),
                                512,
                            );
                            const extractClockBranchId = timeline.exists
                                ? resolved.branchId
                                : (fallbackParentId || resolved.branchId);
                            const extractClockHeadMesId = timeline.exists
                                ? (subPriorCeilingMesId - 1)
                                : Math.min(inheritedCap, subPriorCeilingMesId - 1);
                            const ledgerLatestStoryTime = (subPriorCeilingMesId > 0 && extractClockHeadMesId >= 0)
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: extractClockBranchId,
                                    headMesId: extractClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : '';
                            // P0-6: For k >= 1, prefer fresh ledger storyTimeLabel before caller's initial hint.
                            const effectiveStoryTimeHint = k === 0
                                ? (storyTimeHint || ledgerLatestStoryTime)
                                : (ledgerLatestStoryTime || runningStoryTimeHint || storyTimeHint);
                            const ledgerClock = (subPriorCeilingMesId > 0 && extractClockHeadMesId >= 0)
                                ? ledger.getNarrativeClock({
                                    branchId: extractClockBranchId,
                                    headMesId: extractClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : { timeEpoch: 0, storyDay: 0 };
                            const currentClock = k === 0
                                ? ledgerClock
                                : maxNarrativeClock(ledgerClock, runningClock);
                            const resolveRelatedPriorFacts = (subPriorCeilingMesId > 0 && extractClockHeadMesId >= 0)
                                ? makeRelatedPriorFactsResolver(ledger, {
                                    branchId: extractClockBranchId,
                                    headMesId: extractClockHeadMesId,
                                    currentTick: subTick,
                                    activeSwipes: parsedActiveSwipes,
                                    characterMode,
                                    activeCharacter,
                                    activeCharacterAliases,
                                    presentCharacters,
                                    authorizedKnowerKeys,
                                })
                                : null;

                            const prepared = prepareEpisodicExtraction({
                                chatMessages: body.chatMessages,
                                targetMesId: subTargetMesId,
                                targetSwipeId: subTargetSwipeId,
                                batchStartMesId: subBatchStartMesId,
                                windowSize,
                                activeCharacter,
                                presentCharacters,
                                knownEntities: effectiveKnownEntities,
                                activeEdges: priorActiveEdges,
                                storyTimeHint: effectiveStoryTimeHint,
                                currentClock,
                                currentTick: subTick,
                                isEdit,
                                enableChitchatPreSkip: true,
                                resolveRelatedPriorFacts,
                                activeSwipes: parsedActiveSwipes,
                                wireFormat,
                            });

                            // P2-2: Unsynced child fork checkLogBranchId matches /extract/prepare.
                            const checkLogBranchId = timeline.exists
                                ? resolved.branchId
                                : (fallbackParentId && prepared.targetMesId <= inheritedCap ? fallbackParentId : null);

                            if (prepared.skippable) {
                                if (prepared.skipReason === 'chitchat_banter') {
                                    if (
                                        !isEdit
                                        && checkLogBranchId !== null
                                        && ledger.hasExtractionLog({
                                            branchId: checkLogBranchId,
                                            mesId: prepared.targetMesId,
                                            swipeId: prepared.targetSwipeId,
                                            contentSha256: prepared.contentSha256,
                                        })
                                    ) {
                                        return {
                                            aborted: false,
                                            done: true,
                                            result: {
                                                ok: true,
                                                skipped: true,
                                                clearedPriorTurn: false,
                                                skipReason: 'already_extracted',
                                                reason: 'already_extracted',
                                                edgesInserted: 0,
                                                warnings: [],
                                                insertedEdgeIds: [],
                                                insertedSupersessionIds: [],
                                                updatedThreadIds: [],
                                                storyTimeLabel: effectiveStoryTimeHint || fallbackStoryTime,
                                                timeEpoch: currentClock.timeEpoch,
                                                storyDay: currentClock.storyDay,
                                                narrativeClock: currentClock,
                                            },
                                        };
                                    }
                                    // P0-5 + P2-1: Never wipe prior turn rows; log per-slot only on existing branch, else defer.
                                    if (timeline.exists) {
                                        logBanterSlotsSafely(ledger, resolved, {
                                            subBatchStartMesId: prepared.batchStartMesId ?? subBatchStartMesId,
                                            subTargetMesId: prepared.targetMesId,
                                            subTargetSwipeId: prepared.targetSwipeId,
                                            subTick: prepared.currentTick,
                                            contentSha256: prepared.contentSha256,
                                            parentBranchId,
                                            forkMesId,
                                            chatMessages: body.chatMessages,
                                            parsedActiveSwipes,
                                            messageHashes,
                                        });
                                    } else {
                                        deferredMissingBanterSubBatches.push({
                                            subBatchStartMesId: prepared.batchStartMesId ?? subBatchStartMesId,
                                            subTargetMesId: prepared.targetMesId,
                                            subTargetSwipeId: prepared.targetSwipeId,
                                            subTick: prepared.currentTick,
                                            contentSha256: prepared.contentSha256,
                                        });
                                    }
                                    return {
                                        aborted: false,
                                        done: true,
                                        result: {
                                            ok: true,
                                            skipped: true,
                                            clearedPriorTurn: false,
                                            skipReason: 'chitchat_banter',
                                            reason: 'chitchat_banter',
                                            edgesInserted: 0,
                                            warnings: [],
                                            insertedEdgeIds: [],
                                            insertedSupersessionIds: [],
                                            updatedThreadIds: [],
                                            storyTimeLabel: effectiveStoryTimeHint || fallbackStoryTime,
                                            timeEpoch: currentClock.timeEpoch,
                                            storyDay: currentClock.storyDay,
                                            narrativeClock: currentClock,
                                            daysElapsed: 0,
                                            timeSkipUnspecified: false,
                                            clockAdvanced: false,
                                        },
                                    };
                                }

                                const canClearTarget = timeline.exists
                                    && prepared.targetMesId >= 0
                                    && prepared.targetSwipeId >= 0
                                    && prepared.skipReason !== 'missing_target_message'
                                    && prepared.skipReason !== 'invalid_target_swipe_id'
                                    && ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, prepared.targetMesId, prepared.targetSwipeId);
                                if (canClearTarget) {
                                    abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                                    recordCommittedTurnSlotEdit(
                                        resolved.dbPath,
                                        resolved.branchId,
                                        prepared.targetMesId,
                                        prepared.targetSwipeId,
                                    );
                                    const targetSingleHash = extractSingleTargetMessageHash(messageHashes, prepared.targetMesId);
                                    ledger.recordTurnDelta({
                                        branchId: resolved.branchId,
                                        parentBranchId,
                                        forkMesId,
                                        mesId: prepared.targetMesId,
                                        swipeId: prepared.targetSwipeId,
                                        tick: prepared.currentTick,
                                        contentSha256: '',
                                        replaceExisting: true,
                                        replace: true,
                                        edges: [],
                                        supersessions: [],
                                        supersedeEdges: [],
                                        epistemics: [],
                                        threadUpdates: [],
                                        resolveThreads: [],
                                        reopenThreads: [],
                                        ...(targetSingleHash && prepared.targetMesId <= timeline.headMesId
                                            ? { messageHash: targetSingleHash }
                                            : {}),
                                    });
                                    if (messageHashes !== null) {
                                        seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                                    }
                                    bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, prepared.targetMesId);
                                }
                                return {
                                    aborted: false,
                                    done: true,
                                    result: {
                                        ok: true,
                                        skipped: true,
                                        clearedPriorTurn: canClearTarget,
                                        skipReason: prepared.skipReason,
                                        reason: prepared.skipReason,
                                        edgesInserted: 0,
                                        warnings: [],
                                        insertedEdgeIds: [],
                                        insertedSupersessionIds: [],
                                        updatedThreadIds: [],
                                        storyTimeLabel: effectiveStoryTimeHint || fallbackStoryTime,
                                        timeEpoch: currentClock.timeEpoch,
                                        storyDay: currentClock.storyDay,
                                        narrativeClock: currentClock,
                                    },
                                };
                            }

                            if (
                                !isEdit
                                && checkLogBranchId !== null
                                && ledger.hasExtractionLog({
                                    branchId: checkLogBranchId,
                                    mesId: prepared.targetMesId,
                                    swipeId: prepared.targetSwipeId,
                                    contentSha256: prepared.contentSha256,
                                })
                            ) {
                                // P3-3: Refresh clock & public storyTimeLabel up to prepared.targetMesId on replay.
                                const replayEndHead = timeline.exists
                                    ? prepared.targetMesId
                                    : Math.min(inheritedCap, prepared.targetMesId);
                                const replayedClock = replayEndHead >= 0
                                    ? maxNarrativeClock(
                                        currentClock,
                                        ledger.getNarrativeClock({
                                            branchId: extractClockBranchId,
                                            headMesId: replayEndHead,
                                            activeSwipes: parsedActiveSwipes,
                                        }),
                                    )
                                    : currentClock;
                                const replayedPublicLabel = replayEndHead >= 0
                                    ? ledger.getLatestStoryTimeLabel({
                                        branchId: extractClockBranchId,
                                        headMesId: replayEndHead,
                                        activeSwipes: parsedActiveSwipes,
                                    })
                                    : '';
                                return {
                                    aborted: false,
                                    done: true,
                                    result: {
                                        ok: true,
                                        skipped: true,
                                        clearedPriorTurn: false,
                                        skipReason: 'already_extracted',
                                        reason: 'already_extracted',
                                        edgesInserted: 0,
                                        warnings: [],
                                        insertedEdgeIds: [],
                                        insertedSupersessionIds: [],
                                        updatedThreadIds: [],
                                        storyTimeLabel: replayedPublicLabel || effectiveStoryTimeHint || fallbackStoryTime,
                                        publicStoryTimeLabel: replayedPublicLabel,
                                        timeEpoch: replayedClock.timeEpoch,
                                        storyDay: replayedClock.storyDay,
                                        narrativeClock: replayedClock,
                                    },
                                };
                            }

                            return {
                                aborted: false,
                                done: false,
                                prepared,
                            };
                        },
                        () => {
                            if (isStalePruneOrClientAbortFor(subTargetMesId)) {
                                return { aborted: true };
                            }
                            if (slotTracker?.isSuperseded()) {
                                return { superseded: true };
                            }
                            const prepared = prepareEpisodicExtraction({
                                chatMessages: body.chatMessages,
                                targetMesId: subTargetMesId,
                                targetSwipeId: subTargetSwipeId,
                                batchStartMesId: subBatchStartMesId,
                                windowSize,
                                activeCharacter,
                                presentCharacters,
                                knownEntities: vaultKnownEntities,
                                activeEdges: [],
                                storyTimeHint: k === 0 ? storyTimeHint : (runningStoryTimeHint || storyTimeHint),
                                currentClock: runningClock,
                                currentTick: subTick,
                                isEdit,
                                enableChitchatPreSkip: true,
                                activeSwipes: parsedActiveSwipes,
                                wireFormat,
                            });
                            if (prepared.skippable) {
                                if (prepared.skipReason === 'chitchat_banter') {
                                    deferredMissingBanterSubBatches.push({
                                        subBatchStartMesId: prepared.batchStartMesId ?? subBatchStartMesId,
                                        subTargetMesId: prepared.targetMesId,
                                        subTargetSwipeId: prepared.targetSwipeId,
                                        subTick: prepared.currentTick,
                                        contentSha256: prepared.contentSha256,
                                    });
                                }
                                return {
                                    aborted: false,
                                    done: true,
                                    result: {
                                        ok: true,
                                        skipped: true,
                                        clearedPriorTurn: false,
                                        skipReason: prepared.skipReason,
                                        reason: prepared.skipReason,
                                        edgesInserted: 0,
                                        warnings: [],
                                        insertedEdgeIds: [],
                                        insertedSupersessionIds: [],
                                        updatedThreadIds: [],
                                        storyTimeLabel: runningStoryTimeHint || fallbackStoryTime,
                                        timeEpoch: runningClock.timeEpoch,
                                        storyDay: runningClock.storyDay,
                                        narrativeClock: { ...runningClock },
                                        ...(prepared.skipReason === 'chitchat_banter'
                                            ? { daysElapsed: 0, timeSkipUnspecified: false, clockAdvanced: false }
                                            : {}),
                                    },
                                };
                            }
                            return {
                                aborted: false,
                                done: false,
                                prepared,
                            };
                        },
                    ),
                );

                if (stage1.aborted) {
                    if (res.writableEnded) return;
                    return res.json(buildStaleAbortedExtractPayload(false));
                }
                if (stage1.superseded) {
                    if (res.writableEnded) return;
                    return res.json(buildSupersededEditPayload());
                }

                let subResult;
                if (stage1.done) {
                    subResult = stage1.result;
                } else {
                    const { prepared } = stage1;

                    if (isStalePruneOrClientAbortFor(prepared.targetMesId)) {
                        if (res.writableEnded) return;
                        return res.json(buildStaleAbortedExtractPayload(false));
                    }
                    if (slotTracker?.isSuperseded()) {
                        if (res.writableEnded) return;
                        return res.json(buildSupersededEditPayload());
                    }

                    // Stage 2: Unlocked external LLM transport call (0 locks held, 0 .sqlite files created on abort/failure).
                    let rawReply;
                    let finishReason = '';
                    try {
                        const transportResp = await baseTransport({
                            systemPrompt: prepared.systemPrompt,
                            userPrompt: prepared.userPrompt,
                            ...(!hasExplicitMaxTokens && prepared.recommendedMaxTokens
                                ? { maxTokens: prepared.recommendedMaxTokens }
                                : {}),
                            signal,
                        });
                        if (typeof transportResp === 'string') {
                            rawReply = transportResp;
                        } else {
                            rawReply = transportResp?.content;
                            finishReason = typeof transportResp?.finishReason === 'string'
                                ? transportResp.finishReason.trim()
                                : '';
                        }
                    } catch (extErr) {
                        if (
                            !reqSignal.aborted
                            && (slotTracker?.isSuperseded() || extErr?.code === 'RV_SUPERSEDED_BY_NEWER_EDIT')
                        ) {
                            if (res.writableEnded) return;
                            return res.json(buildSupersededEditPayload());
                        }
                        if (extErr?.code === 'RV_STALE_ABORTED_TURN' || signal.aborted || extErr?.name === 'AbortError') {
                            if (res.writableEnded) return;
                            return res.json(buildStaleAbortedExtractPayload(false));
                        }
                        if (
                            extErr?.statusCode === 400
                            || extErr?.code === 'INVALID_EXTRACTOR_URL'
                            || extErr?.statusCode === 502
                            || extErr?.statusCode === 504
                        ) {
                            throw sanitizeCompilerUpstreamError(extErr, rawApiKey);
                        }
                        throw extErr;
                    }

                    if (isStalePruneOrClientAbortFor(prepared.targetMesId)) {
                        if (res.writableEnded) return;
                        return res.json(buildStaleAbortedExtractPayload(false));
                    }
                    if (slotTracker?.isSuperseded()) {
                        if (res.writableEnded) return;
                        return res.json(buildSupersededEditPayload());
                    }

                    // Stage 3: Re-check request-level prune epoch & slot edit generation under ledger lock,
                    // acquireLedger (stat()-verifies (dev, ino)), and commit non-clobbering applyValidatedExtractionReply.
                    subResult = await withResourceLocks([ledgerLockKey], async () => {
                        if (isStalePruneOrClientAbortFor(prepared.targetMesId)) {
                            return { aborted: true };
                        }
                        if (slotTracker?.isSuperseded()) {
                            return { superseded: true };
                        }
                        if (!isEdit && hasIntermediateSwipeDrift(body.chatMessages, parsedActiveSwipes, subBatchStartMesId, prepared.targetMesId)) {
                            return { aborted: true };
                        }
                        const lockedStat = await statRegularFileOrNull(previewResolved.dbPath);
                        if (!lockedStat) {
                            const preValidated = parseAndValidateExtractionDelta(rawReply, {
                                activeEdges: [],
                                presentCharacters,
                                defaultTick: prepared.currentTick,
                                targetMesId: prepared.targetMesId,
                                batchStartMesId: prepared.batchStartMesId,
                                storyTimeHint: k === 0 ? storyTimeHint : (runningStoryTimeHint || storyTimeHint),
                                currentClock: runningClock,
                                promptHandleMap: prepared.promptHandleMap ?? null,
                                wireFormat,
                                ...(finishReason ? { finishReason } : {}),
                            });
                            if (!preValidated.ok) {
                                return {
                                    ok: false,
                                    statusCode: preValidated.statusCode,
                                    error: preValidated.error,
                                    warnings: preValidated.warnings,
                                };
                            }
                        }
                        return withLedger(req, body, ({ ledger, resolved }) => {
                            if (
                                reqSignal.aborted
                                || (lockedStat && isPruneEpochStaleForTarget(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    requestPruneEpoch,
                                    prepared.targetMesId,
                                ))
                            ) {
                                return { aborted: true };
                            }
                            if (!lockedStat) {
                                // DB was unlinked/recreated mid-LLM; align requestPruneEpoch to the fresh DB's epoch.
                                requestPruneEpoch = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                            }
                            if (slotTracker?.isSuperseded()) {
                                return { superseded: true };
                            }
                            const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                            const branchExisted = liveTimeline.exists;
                            if (!branchExisted) {
                                syncPreWriteBranchMetadata(ledger, resolved, body);
                            }
                            const postSyncExists = branchExisted || ledger.resolveTimeline(resolved.branchId).exists;
                            const effectivePriorMesId = (prepared.batchStartMesId !== undefined && prepared.batchStartMesId < prepared.targetMesId)
                                ? prepared.batchStartMesId
                                : prepared.targetMesId;
                            const priorExtractCtx = (effectivePriorMesId > 0 && !postSyncExists)
                                ? readPriorActiveEdgesReadOnly(ledger, resolved, {
                                    provisionalMesId: effectivePriorMesId,
                                    provisionalTick: prepared.currentTick,
                                    parentBranchId,
                                    forkMesId,
                                    parsedActiveSwipes,
                                    messageHashes,
                                })
                                : null;
                            const liveActiveEdges = effectivePriorMesId > 0
                                ? (postSyncExists
                                    ? (ledger.getActiveEdges({
                                        branchId: resolved.branchId,
                                        headMesId: effectivePriorMesId - 1,
                                        currentTick: prepared.currentTick,
                                        ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
                                    }) || [])
                                    : priorExtractCtx.activeEdges)
                                : [];
                            const applyClockBranchId = postSyncExists
                                ? resolved.branchId
                                : (priorExtractCtx?.fallbackParentId || resolved.branchId);
                            const applyClockHeadMesId = postSyncExists
                                ? (effectivePriorMesId - 1)
                                : Math.min(priorExtractCtx?.inheritedCap ?? -1, effectivePriorMesId - 1);
                            const ledgerApplyStoryTime = (effectivePriorMesId > 0 && applyClockHeadMesId >= 0)
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: applyClockBranchId,
                                    headMesId: applyClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : '';
                            const effectiveStoryTimeHint = k === 0
                                ? (storyTimeHint || ledgerApplyStoryTime || prepared.storyTimeHint || '')
                                : (ledgerApplyStoryTime || runningStoryTimeHint || prepared.storyTimeHint || storyTimeHint || '');
                            const ledgerApplyClock = (effectivePriorMesId > 0 && applyClockHeadMesId >= 0)
                                ? ledger.getNarrativeClock({
                                    branchId: applyClockBranchId,
                                    headMesId: applyClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : { timeEpoch: 0, storyDay: 0 };
                            const currentClock = k === 0
                                ? ledgerApplyClock
                                : maxNarrativeClock(ledgerApplyClock, runningClock);
                            const targetSingleHash = extractSingleTargetMessageHash(messageHashes, prepared.targetMesId);
                            const batchTargetTurns = (prepared.batchStartMesId !== undefined && prepared.batchStartMesId < prepared.targetMesId)
                                ? buildBatchTargetTurnSlots({
                                    chatMessages: body.chatMessages,
                                    batchStartMesId: prepared.batchStartMesId,
                                    targetMesId: prepared.targetMesId,
                                    targetSwipeId: prepared.targetSwipeId,
                                    parsedActiveSwipes,
                                    messageHashes,
                                })
                                : null;
                            const applied = applyValidatedExtractionReply({
                                ledger,
                                branchId: resolved.branchId,
                                parentBranchId,
                                forkMesId,
                                targetMesId: prepared.targetMesId,
                                targetSwipeId: prepared.targetSwipeId,
                                batchStartMesId: prepared.batchStartMesId,
                                batchTargetTurns,
                                contentSha256: prepared.contentSha256,
                                currentTick: prepared.currentTick,
                                currentClock,
                                rawReply,
                                presentCharacters,
                                storyTimeHint: effectiveStoryTimeHint,
                                activeEdges: liveActiveEdges,
                                promptHandleMap: prepared.promptHandleMap ?? null,
                                activeSwipes: parsedActiveSwipes,
                                wireFormat,
                                ...(finishReason ? { finishReason } : {}),
                                ...(branchExisted
                                    ? (targetSingleHash ? { messageHash: targetSingleHash } : {})
                                    : { messageHashes }),
                                isEdit,
                                replace: isEdit,
                            });
                            if (applied?.ok) {
                                // P2-1: Flush any earlier missing-DB banter sub-batches now that the branch exists.
                                if (deferredMissingBanterSubBatches.length > 0 && ledger.resolveTimeline(resolved.branchId).exists) {
                                    for (const deferred of deferredMissingBanterSubBatches) {
                                        logBanterSlotsSafely(ledger, resolved, {
                                            ...deferred,
                                            parentBranchId,
                                            forkMesId,
                                            chatMessages: body.chatMessages,
                                            parsedActiveSwipes,
                                            messageHashes,
                                        });
                                    }
                                    deferredMissingBanterSubBatches.length = 0;
                                }
                                if (isEdit && !applied.skipped) {
                                    slotTracker?.markCommitted();
                                    bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                                }
                                if (branchExisted) {
                                    if (messageHashes !== null) {
                                        seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                                    }
                                } else if (messageHashes !== null) {
                                    ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                                }
                                // P0-1: Read strictly public-only story_time_label for chaining into subsequent sub-batches.
                                const freshPublicStoryTime = ledger.getLatestStoryTimeLabel({
                                    branchId: resolved.branchId,
                                    headMesId: prepared.targetMesId,
                                    activeSwipes: parsedActiveSwipes,
                                });
                                return {
                                    ...applied,
                                    publicStoryTimeLabel: freshPublicStoryTime,
                                };
                            }
                            return applied;
                        });
                    });

                    if (subResult?.aborted) {
                        if (res.writableEnded) return;
                        return res.json(buildStaleAbortedExtractPayload(false));
                    }
                    if (subResult?.superseded) {
                        if (res.writableEnded) return;
                        return res.json(buildSupersededEditPayload());
                    }
                }

                if (!subResult?.ok) {
                    if (res.writableEnded) return;
                    return res.status(subResult?.statusCode || 502).json({
                        ok: false,
                        error: subResult?.error || 'Extraction reply rejected.',
                        warnings: subResult?.warnings ?? [],
                    });
                }

                if (subBatches.length === 1) {
                    singleBatchRawResult = subResult;
                }

                if (subResult.skipped) {
                    subSkipReasons.push(subResult.skipReason ?? 'skipped');
                } else {
                    subBatchesExecuted += 1;
                }
                if (subResult.clearedPriorTurn !== undefined) {
                    aggHasClearedFlag = true;
                    if (subResult.clearedPriorTurn) aggClearedPriorTurn = true;
                }
                if (Array.isArray(subResult.warnings) && subResult.warnings.length > 0) {
                    aggWarnings.push(...subResult.warnings);
                }
                if (Array.isArray(subResult.insertedEdgeIds) && subResult.insertedEdgeIds.length > 0) {
                    aggInsertedEdgeIds.push(...subResult.insertedEdgeIds);
                }
                if (Array.isArray(subResult.insertedSupersessionIds) && subResult.insertedSupersessionIds.length > 0) {
                    aggInsertedSupersessionIds.push(...subResult.insertedSupersessionIds);
                }
                if (Array.isArray(subResult.updatedThreadIds) && subResult.updatedThreadIds.length > 0) {
                    aggUpdatedThreadIds.push(...subResult.updatedThreadIds);
                }
                if (Number.isFinite(Number(subResult.edgesInserted))) {
                    aggEdgesInserted += Number(subResult.edgesInserted);
                } else if (Array.isArray(subResult.insertedEdgeIds)) {
                    aggEdgesInserted += subResult.insertedEdgeIds.length;
                }

                // P1-1: Temporal aggregation matching mergeDeltaObjects L3 (Invariant 3).
                if (subResult.timeSkipUnspecified !== undefined) {
                    aggHasTimeSkipFlag = true;
                }
                if (subResult.daysElapsed !== undefined) {
                    aggHasDaysElapsed = true;
                }
                if (subResult.clockAdvanced !== undefined) {
                    aggHasClockAdvancedFlag = true;
                }
                if (subResult.timeSkipUnspecified) {
                    aggTimeSkipUnspecified = true;
                    aggDaysElapsed = 0;
                } else if (Number.isFinite(Number(subResult.daysElapsed)) && Number(subResult.daysElapsed) > 0) {
                    aggDaysElapsed += Math.trunc(Number(subResult.daysElapsed));
                    aggTimeSkipUnspecified = false;
                }
                if (subResult.clockAdvanced) {
                    aggClockAdvanced = true;
                }

                const subClock = subResult.narrativeClock ?? {
                    timeEpoch: subResult.timeEpoch ?? 0,
                    storyDay: subResult.storyDay ?? 0,
                };
                runningClock = maxNarrativeClock(runningClock, subClock);
                // P0-1: Update runningStoryTimeHint SOLELY from public-only ledger reads (never raw subResult.storyTimeLabel!).
                if (typeof subResult.publicStoryTimeLabel === 'string' && subResult.publicStoryTimeLabel.trim()) {
                    runningStoryTimeHint = subResult.publicStoryTimeLabel.trim();
                }
                if (typeof subResult.storyTimeLabel === 'string' && subResult.storyTimeLabel.trim()) {
                    lastCommittedStoryTimeLabel = subResult.storyTimeLabel.trim();
                }
            }

            if (res.writableEnded) return;

            if (subBatches.length === 1 && singleBatchRawResult) {
                const resolvedClock = singleBatchRawResult.narrativeClock ?? {
                    timeEpoch: singleBatchRawResult.timeEpoch ?? 0,
                    storyDay: singleBatchRawResult.storyDay ?? 0,
                };
                if (Array.isArray(singleBatchRawResult.insertedEdgeIds) && singleBatchRawResult.insertedEdgeIds.length > 0) {
                    getOrCreateSharedEmbedder(req, extractEmbedderPayload(body), { localFilesOnly: true })
                        .then(embedder => scheduleEdgeEmbeddingBackfill(req, body, embedder))
                        .catch(() => {});
                }
                return res.json({
                    ok: true,
                    skipped: Boolean(singleBatchRawResult.skipped),
                    skipReason: singleBatchRawResult.skipReason ?? null,
                    ...(singleBatchRawResult.clearedPriorTurn !== undefined
                        ? { clearedPriorTurn: Boolean(singleBatchRawResult.clearedPriorTurn) }
                        : {}),
                    ...(singleBatchRawResult.reason !== undefined ? { reason: singleBatchRawResult.reason } : {}),
                    ...(singleBatchRawResult.edgesInserted !== undefined
                        ? { edgesInserted: singleBatchRawResult.edgesInserted }
                        : {}),
                    warnings: singleBatchRawResult.warnings ?? [],
                    insertedEdgeIds: singleBatchRawResult.insertedEdgeIds ?? [],
                    insertedSupersessionIds: singleBatchRawResult.insertedSupersessionIds ?? [],
                    updatedThreadIds: singleBatchRawResult.updatedThreadIds ?? [],
                    storyTimeLabel: singleBatchRawResult.storyTimeLabel ?? '',
                    timeEpoch: singleBatchRawResult.timeEpoch ?? resolvedClock.timeEpoch ?? 0,
                    storyDay: singleBatchRawResult.storyDay ?? resolvedClock.storyDay ?? 0,
                    narrativeClock: resolvedClock,
                    ...(singleBatchRawResult.daysElapsed !== undefined
                        ? { daysElapsed: singleBatchRawResult.daysElapsed }
                        : {}),
                    ...(singleBatchRawResult.timeSkipUnspecified !== undefined
                        ? { timeSkipUnspecified: Boolean(singleBatchRawResult.timeSkipUnspecified) }
                        : {}),
                    ...(singleBatchRawResult.clockAdvanced !== undefined
                        ? { clockAdvanced: Boolean(singleBatchRawResult.clockAdvanced) }
                        : {}),
                    subBatchCount: 1,
                    subBatchesExecuted,
                    densityAssessment,
                });
            }

            // P2-4: Mixed-skip precedence across multi-sub-batch requests.
            let finalSkipped = false;
            let finalSkipReason = null;
            if (subBatchesExecuted === 0) {
                finalSkipped = true;
                if (subSkipReasons.length > 0 && subSkipReasons.every(r => r === 'chitchat_banter')) {
                    finalSkipReason = 'chitchat_banter';
                } else {
                    const nonBanterSkips = subSkipReasons.filter(r => r !== 'chitchat_banter');
                    if (nonBanterSkips.length > 0 && nonBanterSkips.every(r => r === 'already_extracted')) {
                        finalSkipReason = 'already_extracted';
                    } else {
                        finalSkipReason = nonBanterSkips[0] ?? subSkipReasons[0] ?? 'skipped';
                    }
                }
            }

            if (aggInsertedEdgeIds.length > 0) {
                getOrCreateSharedEmbedder(req, extractEmbedderPayload(body), { localFilesOnly: true })
                    .then(embedder => scheduleEdgeEmbeddingBackfill(req, body, embedder))
                    .catch(() => {});
            }
            return res.json({
                ok: true,
                skipped: finalSkipped,
                skipReason: finalSkipReason,
                ...(aggHasClearedFlag ? { clearedPriorTurn: aggClearedPriorTurn } : {}),
                ...(finalSkipReason ? { reason: finalSkipReason } : {}),
                edgesInserted: aggEdgesInserted,
                warnings: aggWarnings,
                insertedEdgeIds: aggInsertedEdgeIds,
                insertedSupersessionIds: aggInsertedSupersessionIds,
                updatedThreadIds: aggUpdatedThreadIds,
                storyTimeLabel: lastCommittedStoryTimeLabel || runningStoryTimeHint || fallbackStoryTime,
                timeEpoch: runningClock.timeEpoch,
                storyDay: runningClock.storyDay,
                narrativeClock: runningClock,
                ...(aggHasDaysElapsed || !finalSkipped ? { daysElapsed: aggDaysElapsed } : {}),
                ...(aggHasTimeSkipFlag || !finalSkipped ? { timeSkipUnspecified: aggTimeSkipUnspecified } : {}),
                ...(aggHasClockAdvancedFlag || !finalSkipped ? { clockAdvanced: aggClockAdvanced } : {}),
                subBatchCount: subBatches.length,
                subBatchesExecuted,
                densityAssessment,
            });
        } catch (err) {
            if (res.writableEnded) return;
            return sendError(res, err);
        } finally {
            if (unregisterSlotExtraction) unregisterSlotExtraction();
            cleanup();
        }
    });

}

/**
 * RavenVault Server Plugin Routes: Episodic branch sync, swipe delete, query, inspect, and manual edge CRUD routes.
 */
import { summarizeStoryArcs } from '../core/episodic-extractor.mjs';
import { normalizeLookupKey } from '../core/markdown-parser.mjs';
import { sendError } from '../context.mjs';
import {
    parseOptionalActiveSwipes,
    parseOptionalCharacterMode,
    parseOptionalIntArg,
    parseOptionalMessageHashes,
    parseOptionalNullableString,
    parseOptionalPositiveNumberArg,
    parseOptionalStrictBoolean,
    parseOptionalStringArrayArg,
} from '../lib/path-guard.mjs';

export function registerEpisodicLedgerRoutes(router, ctx, services) {
    const {
        preparedMissingLedgerBranches,
        withResourceLocks,
    } = ctx;
    const {
        extractEmbedderPayload,
        getOrCreateSharedEmbedder,
        resolveIdentityKeysAcrossIndexes,
        withOptionalExistingVaultIndexes,
    } = services.vault;
    const {
        branchPruneEpochKey,
        invalidateMissingDbPreparedBranch,
        recordCommittedTurnSlotEdit,
        abortInFlightConsolidations,
        bumpBranchConsolidationEpoch,
        bumpBranchPruneEpoch,
        ensureLedgerBranchMessagesSynced,
        buildCausalChainsMap,
        buildEpistemicSafeCausalPool,
        buildEmptyEpisodicQueryResult,
        resolveLedgerPaths,
        withLedger,
        withExistingLedger,
        syncBranchStateFromBody,
        syncPreWriteBranchMetadata,
        scheduleEdgeEmbeddingBackfill,
    } = services.episodic;

    router.post('/episodic/sync-state', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.pruneBeyondHead !== undefined && typeof body.pruneBeyondHead !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'pruneBeyondHead must be a boolean when provided.' });
            }
            if (body.swipeOnly !== undefined && typeof body.swipeOnly !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'swipeOnly must be a boolean when provided.' });
            }
            const parsedSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            if (body.parentBranchId !== undefined && body.parentBranchId !== null) {
                parseOptionalNullableString(body.parentBranchId, 'parentBranchId');
            }
            parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });

            let singleSwipeMesId = null;
            let singleSwipeId = null;
            if (body.swipeOnly === true && (body.mesId !== undefined || body.swipeId !== undefined)) {
                singleSwipeMesId = parseOptionalIntArg(body.mesId, 'mesId', { min: 0 });
                singleSwipeId = parseOptionalIntArg(body.swipeId, 'swipeId', { min: 0 });
                if (singleSwipeMesId === null) {
                    return res.status(400).json({ ok: false, error: 'mesId must be a non-negative integer when swipeOnly is true.' });
                }
                if (singleSwipeId === null) {
                    return res.status(400).json({ ok: false, error: 'swipeId must be a non-negative integer when swipeOnly is true.' });
                }
            }

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            if (body.pruneBeyondHead === true) {
                // H7: Immediately abort any in-flight LLM consolidation BEFORE waiting on the ledger lock!
                abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            }

            const result = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withLedger(req, body, ({ ledger, resolved }) => {
                    if (body.swipeOnly === true && singleSwipeMesId !== null && singleSwipeId !== null) {
                        const priorTimeline = ledger.resolveTimeline(resolved.branchId);
                        if (priorTimeline.exists) {
                            try {
                                const priorSwipe = priorTimeline.effectiveSwipes.get(singleSwipeMesId) ?? 0;
                                const swRes = ledger.setActiveSwipe({
                                    branchId: resolved.branchId,
                                    mesId: singleSwipeMesId,
                                    swipeId: singleSwipeId,
                                    ...(messageHashes !== null ? { messageHashes } : {}),
                                });
                                if (messageHashes !== null) {
                                    ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                                }
                                if (priorSwipe !== singleSwipeId) {
                                    recordCommittedTurnSlotEdit(resolved.dbPath, resolved.branchId, singleSwipeMesId, priorSwipe);
                                    recordCommittedTurnSlotEdit(resolved.dbPath, resolved.branchId, singleSwipeMesId, singleSwipeId);
                                    bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                                }
                                return { ...swRes, syncMs: swRes.latencyMs };
                            } catch (err) {
                                if (!Number.isInteger(err?.statusCode)) err.statusCode = 400;
                                throw err;
                            }
                        }
                        // Brand-new / newly forked branch not yet in `branches`: run full lineage sync
                        // so `parent_branch_id`, `main_chat`, `chat_id`, `scope_key`, `head_mes_id`,
                        // and `branch_messages` are preserved instead of creating an orphan row!
                        const fallbackBody = {
                            ...body,
                            swipeOnly: false,
                            activeSwipes: { ...(parsedSwipes ?? {}), [String(singleSwipeMesId)]: singleSwipeId },
                            ...(messageHashes !== null ? { messageHashes } : {}),
                        };
                        const synced = syncBranchStateFromBody(ledger, resolved, fallbackBody, { allowPrune: false });
                        if (singleSwipeId !== 0) {
                            recordCommittedTurnSlotEdit(resolved.dbPath, resolved.branchId, singleSwipeMesId, singleSwipeId);
                            bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        }
                        return {
                            ...synced,
                            mesId: singleSwipeMesId,
                            swipeId: singleSwipeId,
                            latencyMs: synced.syncMs,
                        };
                    }

                    return syncBranchStateFromBody(ledger, resolved, body, { allowPrune: true });
                }),
            );
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/swipe-delete', async (req, res) => {
        try {
            const body = req.body ?? {};
            const mesId = parseOptionalIntArg(body.mesId, 'mesId', { min: 0 });
            if (mesId === null) {
                return res.status(400).json({ ok: false, error: 'mesId must be a non-negative integer.' });
            }
            const deletedSwipeId = parseOptionalIntArg(body.deletedSwipeId, 'deletedSwipeId', { min: 0 });
            if (deletedSwipeId === null) {
                return res.status(400).json({ ok: false, error: 'deletedSwipeId must be a non-negative integer.' });
            }
            const newActiveSwipeId = parseOptionalIntArg(body.newActiveSwipeId, 'newActiveSwipeId', { min: 0 });
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');

            const result = await withExistingLedger(
                req,
                body,
                async ({ ledger, resolved }) => {
                    abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                    return withResourceLocks([`ledger:${resolved.dbPath}`], () => {
                        try {
                            const hasLineageHint = Boolean(
                                resolved.mainChat
                                || (typeof body.parentBranchId === 'string' && body.parentBranchId.trim()),
                            );
                            if (!ledger.resolveTimeline(resolved.branchId).exists && hasLineageHint) {
                                syncBranchStateFromBody(ledger, resolved, body, { allowPrune: false });
                            }
                            const deleted = ledger.deleteSwipe({
                                branchId: resolved.branchId,
                                mesId,
                                deletedSwipeId,
                                newActiveSwipeId,
                                messageHashes,
                            });
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, mesId);
                            return deleted;
                        } catch (err) {
                            if (!Number.isInteger(err?.statusCode)) err.statusCode = 400;
                            throw err;
                        }
                    });
                },
                resolved => {
                    invalidateMissingDbPreparedBranch(resolved.dbPath, resolved.branchId, mesId);
                    return {
                        branchId: resolved.branchId,
                        mesId,
                        deletedSwipeId,
                        newActiveSwipeId: newActiveSwipeId ?? 0,
                        latencyMs: 0,
                    };
                },
            );
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });


    router.post('/episodic/query', async (req, res) => {
        try {
            const body = req.body ?? {};
            const characterMode = parseOptionalCharacterMode(body.characterMode);
            if (body.knowerContextText !== undefined && typeof body.knowerContextText !== 'string') {
                return res.status(400).json({ ok: false, error: 'knowerContextText must be a string when provided.' });
            }
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const queryText = parseOptionalNullableString(body.queryText, 'queryText');
            const latestTurnText = body.latestTurnText !== undefined
                ? parseOptionalNullableString(body.latestTurnText, 'latestTurnText')
                : undefined;
            const priorContextText = parseOptionalNullableString(body.priorContextText, 'priorContextText');
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter');
            const explicitAliases = parseOptionalStringArrayArg(body.activeCharacterAliases, 'activeCharacterAliases');
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const tokenBudget = body.tokenBudget !== undefined
                ? parseOptionalPositiveNumberArg(body.tokenBudget, 'tokenBudget', { defaultVal: 280, min: 40, max: 2500 })
                : 280;
            const defaultMaxEdges = Math.min(32, Math.max(8, Math.floor(tokenBudget / 45)));
            const maxEdges = body.maxEdges !== undefined
                ? parseOptionalPositiveNumberArg(body.maxEdges, 'maxEdges', { defaultVal: defaultMaxEdges, min: 1, max: 32 })
                : defaultMaxEdges;
            const minSalience = body.minSalience !== undefined && Number.isFinite(Number(body.minSalience))
                ? Number(body.minSalience)
                : 0.08;

            let resolvedAliases = explicitAliases;
            let resolvedPresentCharacters = presentCharacters;
            if (activeCharacter || presentCharacters.length > 0) {
                await withOptionalExistingVaultIndexes(req, body, leases => {
                    if (leases.length === 0) return;
                    const indexes = leases.map(l => l.idx);
                    if (activeCharacter) {
                        const expanded = resolveIdentityKeysAcrossIndexes(indexes, [activeCharacter]);
                        for (const alias of explicitAliases) {
                            const k = normalizeLookupKey(alias);
                            if (k) expanded.add(k);
                        }
                        resolvedAliases = [...expanded];
                    }
                    if (presentCharacters.length > 0) {
                        resolvedPresentCharacters = [...resolveIdentityKeysAcrossIndexes(indexes, presentCharacters)];
                    }
                });
            }

            const result = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => {
                    const queryRes = ledger.queryEpisodicMemory({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick,
                        activeSwipes,
                        queryText,
                        latestTurnText,
                        priorContextText,
                        activeCharacter,
                        activeCharacterAliases: resolvedAliases,
                        characterMode,
                        presentCharacters: resolvedPresentCharacters,
                        knowerContextText: typeof body.knowerContextText === 'string' ? body.knowerContextText : undefined,
                        tokenBudget,
                        maxEdges,
                        minSalience,
                        includeOpenThreads: body.includeOpenThreads !== false,
                        recordRecall: body.recordRecall === true,
                    });
                    const authorizedEdges = buildEpistemicSafeCausalPool(queryRes);
                    const causalChains = buildCausalChainsMap(
                        authorizedEdges,
                        (queryRes.hits ?? []).map(h => h.edgeId),
                        { maxDepth: 6, escapeMacros: true },
                    );
                    return { ...queryRes, causalChains };
                },
                resolved => buildEmptyEpisodicQueryResult(resolved.branchId, { headMesId, currentTick }),
                { readOnly: body.recordRecall !== true },
            );
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/resolve-turn', async (req, res) => {
        try {
            const body = req.body ?? {};
            const rawEdgeId = body.edgeId ?? body.edge_id;
            if (typeof rawEdgeId !== 'string' || !rawEdgeId.trim()) {
                return res.json({ ok: true, available: false });
            }
            const edgeId = rawEdgeId.trim();

            const characterMode = parseOptionalCharacterMode(body.characterMode);
            if (body.knowerContextText !== undefined && typeof body.knowerContextText !== 'string') {
                return res.status(400).json({ ok: false, error: 'knowerContextText must be a string when provided.' });
            }
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter');
            const explicitAliases = parseOptionalStringArrayArg(body.activeCharacterAliases, 'activeCharacterAliases');
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const knowerContextText = typeof body.knowerContextText === 'string' ? body.knowerContextText : '';

            let resolvedAliases = explicitAliases;
            let resolvedPresentCharacters = presentCharacters;
            if (activeCharacter || presentCharacters.length > 0) {
                await withOptionalExistingVaultIndexes(req, body, leases => {
                    if (leases.length === 0) return;
                    const indexes = leases.map(l => l.idx);
                    if (activeCharacter) {
                        const expanded = resolveIdentityKeysAcrossIndexes(indexes, [activeCharacter]);
                        for (const alias of explicitAliases) {
                            const k = normalizeLookupKey(alias);
                            if (k) expanded.add(k);
                        }
                        resolvedAliases = [...expanded];
                    }
                    if (presentCharacters.length > 0) {
                        resolvedPresentCharacters = [...resolveIdentityKeysAcrossIndexes(indexes, presentCharacters)];
                    }
                });
            }

            const resolvedTurn = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => ledger.resolveAuthorizedTurnForEdge(resolved.branchId, edgeId, {
                    headMesId,
                    currentTick,
                    activeSwipes,
                    characterMode,
                    activeCharacter,
                    activeCharacterAliases: resolvedAliases,
                    presentCharacters: resolvedPresentCharacters,
                    knowerContextText,
                }),
                () => ({ available: false }),
                { readOnly: true },
            );

            if (!resolvedTurn || resolvedTurn.available !== true) {
                return res.json({ ok: true, available: false });
            }
            return res.json({ ok: true, ...resolvedTurn });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/inspect', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.includeCausalChains !== undefined && typeof body.includeCausalChains !== 'boolean') {
                return res.status(400).json({
                    ok: false,
                    error: 'includeCausalChains must be a boolean when provided.',
                });
            }
            const includeCausalChains = body.includeCausalChains !== false;
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');

            const payload = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => {
                    const timeline = ledger.resolveTimeline(resolved.branchId, { headMesId, activeSwipes });
                    const effectiveTick = currentTick !== null ? currentTick : timeline.currentTick;
                    const extractionCoverage = ledger.getExtractedTurnCoverage(resolved.branchId, {
                        headMesId,
                        activeSwipes,
                    });
                    const stats = {
                        ...ledger.getStats(resolved.branchId, { headMesId, activeSwipes }),
                        ...extractionCoverage,
                    };
                    const narrativeClock = ledger.getNarrativeClock({
                        branchId: resolved.branchId,
                        headMesId,
                        activeSwipes,
                    });
                    const activeEdges = ledger.getActiveEdges({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick: effectiveTick,
                        activeSwipes,
                    });
                    const supersededEdges = ledger.getSupersededAndExpiredEdges({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick: effectiveTick,
                        activeSwipes,
                        onlyUnconsolidated: false,
                    });
                    const storyArcs = summarizeStoryArcs(activeEdges, { currentTick: effectiveTick });
                    const causalChains = includeCausalChains
                        ? buildCausalChainsMap(
                            activeEdges,
                            activeEdges.map(e => e.edgeId),
                            { maxDepth: 6 },
                        )
                        : {};

                    return {
                        ok: true,
                        branchId: resolved.branchId,
                        narrativeClock,
                        stats,
                        activeEdges,
                        supersededEdges,
                        storyArcs,
                        causalChains,
                    };
                },
                resolved => ({
                    ok: true,
                    branchId: resolved.branchId,
                    narrativeClock: { timeEpoch: 0, storyDay: 0 },
                    stats: {
                        dbPath: resolved.dbPath,
                        branchCount: 0,
                        totalEdges: 0,
                        activeEdges: 0,
                        supersededEdges: 0,
                        openThreads: 0,
                        consolidatedEdges: 0,
                        epistemicRows: 0,
                        narrativeClock: { timeEpoch: 0, storyDay: 0 },
                        extractedTurnCount: 0,
                        firstExtractedMesId: null,
                        lastExtractedMesId: null,
                        extractedMesIds: [],
                    },
                    activeEdges: [],
                    supersededEdges: [],
                    storyArcs: [],
                    causalChains: {},
                }),
                { readOnly: true },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    function parseOptionalKnownByArg(val, { allowOmitted = false } = {}) {
        if (val === undefined) {
            return allowOmitted ? undefined : [];
        }
        if (val === null) return [];
        const rawList = parseOptionalStringArrayArg(val, 'knownBy');
        if (rawList.length > 32) {
            const err = new Error('knownBy exceeds maximum count of 32 entries.');
            err.statusCode = 400;
            throw err;
        }
        return rawList.map(item => item.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 120)).filter(Boolean);
    }

    router.post('/episodic/edge/create', async (req, res) => {
        try {
            const body = req.body ?? {};
            const factText = parseOptionalNullableString(body.factText, 'factText').trim();
            if (!factText) {
                return res.status(400).json({ ok: false, error: 'factText must be a non-empty string.' });
            }
            const edgeKind = parseOptionalNullableString(body.edgeKind, 'edgeKind').trim() || 'state';
            const threadStatus = body.threadStatus !== undefined && body.threadStatus !== null
                ? parseOptionalNullableString(body.threadStatus, 'threadStatus').trim()
                : undefined;
            const visibility = parseOptionalNullableString(body.visibility, 'visibility').trim() || 'public';
            const knownBy = parseOptionalKnownByArg(body.knownBy, { allowOmitted: false });
            const subjectRaw = parseOptionalNullableString(body.subjectRaw, 'subjectRaw');
            const storyTimeLabel = parseOptionalNullableString(body.storyTimeLabel, 'storyTimeLabel');
            const isPinned = parseOptionalStrictBoolean(body.isPinned, 'isPinned', false);
            const explicitMesId = parseOptionalIntArg(body.sourceMesId, 'sourceMesId', { min: -1 });
            const explicitSwipeId = parseOptionalIntArg(body.sourceSwipeId, 'sourceSwipeId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            // Validate optional lineage fields before opening ledger
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withLedger(req, body, ({ ledger, resolved }) => {
                    syncPreWriteBranchMetadata(ledger, resolved, body);
                    preparedMissingLedgerBranches.delete(branchPruneEpochKey(resolved.dbPath, resolved.branchId));

                    const timeline = ledger.resolveTimeline(resolved.branchId);
                    const resolvedMesId = explicitMesId !== null
                        ? explicitMesId
                        : (timeline.exists ? timeline.headMesId : (parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 }) ?? -1));
                    const resolvedSwipeId = explicitSwipeId !== null
                        ? explicitSwipeId
                        : (resolvedMesId >= 0 ? (timeline.effectiveSwipes.get(resolvedMesId) ?? 0) : 0);

                    const { edgeId, edge } = ledger.addManualEdge({
                        branchId: resolved.branchId,
                        factText,
                        edgeKind,
                        threadStatus,
                        visibility,
                        knownBy,
                        subjectRaw,
                        storyTimeLabel,
                        isPinned,
                        sourceMesId: isPinned ? 0 : (resolvedMesId >= 0 ? resolvedMesId : null),
                        sourceSwipeId: isPinned ? 0 : resolvedSwipeId,
                        currentTick: currentTick !== null ? currentTick : (timeline.exists ? timeline.currentTick : null),
                    });
                    bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                    return {
                        ok: true,
                        branchId: resolved.branchId,
                        edgeId,
                        edge,
                    };
                }),
            );
            getOrCreateSharedEmbedder(req, extractEmbedderPayload(body), { localFilesOnly: true })
                .then(embedder => scheduleEdgeEmbeddingBackfill(req, body, embedder))
                .catch(() => {});
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/update', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            const factText = body.factText !== undefined
                ? parseOptionalNullableString(body.factText, 'factText')
                : undefined;
            const edgeKind = body.edgeKind !== undefined
                ? parseOptionalNullableString(body.edgeKind, 'edgeKind')
                : undefined;
            const threadStatus = body.threadStatus !== undefined
                ? parseOptionalNullableString(body.threadStatus, 'threadStatus')
                : undefined;
            const visibility = body.visibility !== undefined
                ? parseOptionalNullableString(body.visibility, 'visibility')
                : undefined;
            const knownBy = parseOptionalKnownByArg(body.knownBy, { allowOmitted: true });
            const subjectRaw = body.subjectRaw !== undefined
                ? parseOptionalNullableString(body.subjectRaw, 'subjectRaw')
                : undefined;
            const storyTimeLabel = body.storyTimeLabel !== undefined
                ? parseOptionalNullableString(body.storyTimeLabel, 'storyTimeLabel')
                : undefined;
            const isPinned = body.isPinned !== undefined
                ? parseOptionalStrictBoolean(body.isPinned, 'isPinned', false)
                : undefined;
            const currentMesId = parseOptionalIntArg(body.currentMesId, 'currentMesId', { min: -1 });
            const currentSwipeId = parseOptionalIntArg(body.currentSwipeId, 'currentSwipeId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const resUpdate = ledger.updateEdge({
                            branchId: resolved.branchId,
                            edgeId,
                            factText,
                            edgeKind,
                            threadStatus,
                            visibility,
                            knownBy,
                            subjectRaw,
                            storyTimeLabel,
                            isPinned,
                            currentMesId,
                            currentSwipeId,
                            currentTick,
                        });
                        bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        return {
                            ok: true,
                            branchId: resolved.branchId,
                            edgeId: resUpdate.edgeId,
                            edge: resUpdate.edge,
                        };
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            if (factText !== undefined || subjectRaw !== undefined) {
                getOrCreateSharedEmbedder(req, extractEmbedderPayload(body), { localFilesOnly: true })
                    .then(embedder => scheduleEdgeEmbeddingBackfill(req, body, embedder))
                    .catch(() => {});
            }
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/restore', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const resRestore = ledger.restoreSupersededEdge({
                            branchId: resolved.branchId,
                            edgeId,
                        });
                        bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        return {
                            ok: true,
                            branchId: resolved.branchId,
                            edgeId: resRestore.edgeId,
                            restoredSupersessions: resRestore.restoredSupersessions,
                            clearedExpiry: resRestore.clearedExpiry,
                        };
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/delete', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const resDel = ledger.deleteEdge({
                            branchId: resolved.branchId,
                            edgeId,
                        });
                        bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        return {
                            ok: true,
                            branchId: resolved.branchId,
                            edgeId: resDel.edgeId,
                            deleted: resDel.deleted,
                        };
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/supersede', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            const explicitMesId = parseOptionalIntArg(body.sourceMesId, 'sourceMesId', { min: 0 });
            const explicitSwipeId = parseOptionalIntArg(body.sourceSwipeId, 'sourceSwipeId', { min: 0 });
            const supersededAtTick = parseOptionalIntArg(body.supersededAtTick, 'supersededAtTick', { min: 0 });
            const reason = parseOptionalNullableString(body.reason, 'reason').trim() || 'manual';
            // H3: Validate optional lineage fields upfront before opening ledger
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const timeline = ledger.resolveTimeline(resolved.branchId);
                        const sourceMesId = explicitMesId !== null ? explicitMesId : Math.max(0, timeline.headMesId);
                        const sourceSwipeId = explicitSwipeId !== null
                            ? explicitSwipeId
                            : (timeline.effectiveSwipes.get(sourceMesId) ?? 0);

                        try {
                            const { supersessionId } = ledger.supersedeEdge({
                                branchId: resolved.branchId,
                                supersededEdgeId: edgeId,
                                sourceMesId,
                                sourceSwipeId,
                                supersededAtTick,
                                reason,
                                requireBranchVisible: true,
                            });
                            bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            return {
                                ok: true,
                                supersessionId,
                                branchId: resolved.branchId,
                                edgeId,
                            };
                        } catch (supErr) {
                            if (!Number.isInteger(supErr?.statusCode)) {
                                supErr.statusCode = /does not exist/i.test(String(supErr?.message || '')) ? 404 : 400;
                            }
                            throw supErr;
                        }
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

}

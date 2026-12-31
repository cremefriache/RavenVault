/**
 * RavenVault Server Plugin Routes: Memory Sleep 3-stage and direct consolidation routes.
 */
import { createOpenAiExtractorTransport } from '../core/episodic-extractor.mjs';
import {
    buildContradictionCheckPrompt,
    consolidateMemory,
    CONTRADICTION_CHECK_SYSTEM_PROMPT,
    countContradictionEligibleEdges,
    finalizeMemoryConsolidation,
    parseContradictionCheckReply,
    prepareMemoryConsolidation,
} from '../core/memory-consolidator.mjs';
import { createRequestAbortController, sanitizeCompilerUpstreamError, sendError } from '../context.mjs';
import {
    getVaultMetaPath,
    normalizeMetaRelPath,
    parseOptionalActiveSwipes,
    parseOptionalIntArg,
    parseOptionalLlmRepliesByRelPath,
    parseOptionalMessageHashes,
    parseOptionalNullableString,
    parseOptionalPositiveNumberArg,
    parseOptionalStrictBoolean,
    parseOptionalStringArrayArg,
    readVaultMeta,
    statRegularFileOrNull,
    validateCompilerApiBaseUrl,
} from '../lib/path-guard.mjs';

export function registerEpisodicConsolidateRoutes(router, ctx, services) {
    const {
        openLedgers,
        withResourceLocks,
    } = ctx;
    const {
        resolveMutationResyncEmbedder,
        resyncVaultAfterMutation,
        collectSiblingTierEntityKeys,
        preflightExistingVaultPaths,
    } = services.vault;
    const {
        getBranchConsolidationEpoch,
        haveEffectiveSwipesChanged,
        stripSecretConsolidationPlanFields,
        assertZeroStage3ConsolidationDrift,
        createStalePrunedBranchError,
        registerActiveConsolidationController,
        ensureLedgerBranchMessagesSynced,
        resolveLedgerPaths,
        withExistingLedger,
        syncPreWriteBranchMetadata,
        verifyClientPreparedAgainstServer,
    } = services.episodic;

    router.post('/episodic/consolidate/prepare', async (req, res) => {
        try {
            const body = req.body ?? {};
            const mode = body.mode !== undefined ? String(body.mode).trim().toLowerCase() : 'deterministic';
            if (mode !== 'deterministic' && mode !== 'llm') {
                return res.status(400).json({ ok: false, error: "mode must be 'deterministic' or 'llm'." });
            }
            const writeToVault = parseOptionalStrictBoolean(body.writeToVault, 'writeToVault', false);

            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');

            if (!writeToVault) {
                const prepared = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        const timeline = ledger.resolveTimeline(resolved.branchId);
                        const branchConsolidationEpoch = getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        const timelineSnapshot = {
                            exists: Boolean(timeline.exists),
                            headMesId: timeline.headMesId,
                            effectiveSwipes: Object.fromEntries(timeline.effectiveSwipes),
                        };
                        const prepOut = await prepareMemoryConsolidation({
                            ledger,
                            vaultDir: null,
                            branchId: resolved.branchId,
                            headMesId,
                            currentTick,
                            activeSwipes,
                            mode,
                            writeToVault: false,
                        });
                        return {
                            ...prepOut,
                            branchConsolidationEpoch,
                            timelineSnapshot,
                        };
                    },
                    resolved => ({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick,
                        mode,
                        writeToVault: false,
                        branchConsolidationEpoch: getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId),
                        timelineSnapshot: {
                            exists: false,
                            headMesId: -1,
                            effectiveSwipes: {},
                        },
                        allowAppendOnHumanAuthored: false,
                        contradictions: [],
                        contradictionCheck: null,
                        plans: [],
                        alreadyArchivedByRelPath: [],
                        skippedHumanAuthored: [],
                        skippedSecretMismatch: [],
                        unmatchedSubjects: [],
                    }),
                    { readOnly: true },
                );

                const safePrepared = stripSecretConsolidationPlanFields(prepared);
                return res.json({
                    ok: true,
                    ...safePrepared,
                    writeToVault: false,
                });
            }

            const resolvedVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
            if (!resolvedVault) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const maxPages = body.maxPages !== undefined
                ? parseOptionalPositiveNumberArg(body.maxPages, 'maxPages', { defaultVal: 20, min: 1, max: 100 })
                : 20;
            const metaPath = await getVaultMetaPath(req, resolvedVault.vaultId);
            const meta = await readVaultMeta(metaPath);
            const disabledRelPaths = [
                ...new Set([
                    ...meta.disabledRelPaths,
                    ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                    ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
                ]),
            ];

            const includeEnduringFacts = Boolean(body.includeEnduringFacts);
            const allowAppendOnHumanAuthored = body.allowAppendOnHumanAuthored !== false;
            const externalEntityKeys = await collectSiblingTierEntityKeys(req, body, resolvedVault);
            const prepared = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => prepareMemoryConsolidation({
                    ledger,
                    vaultDir: resolvedVault.vaultDir,
                    branchId: resolved.branchId,
                    headMesId,
                    currentTick,
                    activeSwipes,
                    mode,
                    writeToVault: true,
                    includeEnduringFacts,
                    allowAppendOnHumanAuthored,
                    disabledRelPaths,
                    externalEntityKeys,
                    maxPages,
                }),
                resolved => ({
                    branchId: resolved.branchId,
                    headMesId,
                    currentTick,
                    mode,
                    writeToVault: true,
                    allowAppendOnHumanAuthored,
                    contradictions: [],
                    contradictionCheck: null,
                    plans: [],
                    alreadyArchivedByRelPath: [],
                    skippedHumanAuthored: [],
                    skippedSecretMismatch: [],
                    unmatchedSubjects: [],
                }),
                { readOnly: true },
            );

            const safePrepared = stripSecretConsolidationPlanFields(prepared);
            return res.json({
                ok: true,
                ...safePrepared,
                writeToVault: true,
                includeEnduringFacts,
                maxPages,
                disabledRelPaths,
            });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/consolidate/finalize', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (!body.prepared || typeof body.prepared !== 'object' || Array.isArray(body.prepared)) {
                return res.status(400).json({ ok: false, error: 'prepared must be an object.' });
            }
            const writeToVault = parseOptionalStrictBoolean(body.writeToVault, 'writeToVault', false);
            const validatedLlmReplies = parseOptionalLlmRepliesByRelPath(body.llmRepliesByRelPath);
            const clientPrepared = body.prepared;
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            if (body.parentBranchId !== undefined && body.parentBranchId !== null) {
                parseOptionalNullableString(body.parentBranchId, 'parentBranchId');
            }
            parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            const effectiveHeadMesId = headMesId !== null
                ? headMesId
                : parseOptionalIntArg(clientPrepared.headMesId, 'prepared.headMesId', { min: -1 });
            const effectiveCurrentTick = currentTick !== null
                ? currentTick
                : parseOptionalIntArg(clientPrepared.currentTick, 'prepared.currentTick', { min: 0 });
            const rawMode = body.mode !== undefined
                ? String(body.mode).trim().toLowerCase()
                : (clientPrepared.mode !== undefined ? String(clientPrepared.mode).trim().toLowerCase() : 'deterministic');
            if (rawMode !== 'deterministic' && rawMode !== 'llm') {
                return res.status(400).json({ ok: false, error: "mode must be 'deterministic' or 'llm'." });
            }
            const dryRun = Boolean(body.dryRun);

            if (!writeToVault) {
                if (clientPrepared.plans !== undefined && !Array.isArray(clientPrepared.plans)) {
                    return res.status(400).json({ ok: false, error: 'prepared.plans must be an array.' });
                }
                if (Array.isArray(clientPrepared.plans) && clientPrepared.plans.length > 0) {
                    return res.status(400).json({
                        ok: false,
                        error: 'Vault page plans require writeToVault: true; ledger-only Memory Sleep never writes to Markdown vaults.',
                    });
                }
                let contradictionReply = '';
                if (body.contradictionReply !== undefined && body.contradictionReply !== null) {
                    if (typeof body.contradictionReply !== 'string') {
                        return res.status(400).json({ ok: false, error: 'contradictionReply must be a string.' });
                    }
                    if (body.contradictionReply.length > 100_000) {
                        return res.status(413).json({ ok: false, error: 'contradictionReply exceeds maximum allowed size.' });
                    }
                    contradictionReply = body.contradictionReply;
                }

                // H2: Validate optional prepare-stage epoch and timeline snapshot so 3-stage ST Active API
                // Memory Sleep rejects mid-flight swipes, rewinds, edits, or new turns with 409 STALE_PRUNED_BRANCH.
                let expectedPreparedEpoch = null;
                if (clientPrepared.branchConsolidationEpoch !== undefined && clientPrepared.branchConsolidationEpoch !== null) {
                    const parsedEpoch = Number(clientPrepared.branchConsolidationEpoch);
                    if (!Number.isInteger(parsedEpoch) || parsedEpoch < 0) {
                        return res.status(400).json({ ok: false, error: 'prepared.branchConsolidationEpoch must be a non-negative integer.' });
                    }
                    expectedPreparedEpoch = parsedEpoch;
                }
                let preparedTimelineSnapshot = null;
                if (clientPrepared.timelineSnapshot !== undefined && clientPrepared.timelineSnapshot !== null) {
                    if (typeof clientPrepared.timelineSnapshot !== 'object' || Array.isArray(clientPrepared.timelineSnapshot)) {
                        return res.status(400).json({ ok: false, error: 'prepared.timelineSnapshot must be an object.' });
                    }
                    const snapHead = Number(clientPrepared.timelineSnapshot.headMesId);
                    if (!Number.isInteger(snapHead) || snapHead < -1) {
                        return res.status(400).json({ ok: false, error: 'prepared.timelineSnapshot.headMesId must be an integer >= -1.' });
                    }
                    const rawSnapSwipes = clientPrepared.timelineSnapshot.effectiveSwipes;
                    const snapSwipesMap = new Map();
                    if (rawSnapSwipes !== undefined && rawSnapSwipes !== null) {
                        if (typeof rawSnapSwipes !== 'object' || Array.isArray(rawSnapSwipes)) {
                            return res.status(400).json({ ok: false, error: 'prepared.timelineSnapshot.effectiveSwipes must be an object.' });
                        }
                        for (const [k, v] of Object.entries(rawSnapSwipes)) {
                            const mesNum = Number(k);
                            const swipeNum = Number(v);
                            if (Number.isInteger(mesNum) && mesNum >= 0 && Number.isInteger(swipeNum) && swipeNum >= 0) {
                                snapSwipesMap.set(mesNum, swipeNum);
                            }
                        }
                    }
                    preparedTimelineSnapshot = {
                        exists: Boolean(clientPrepared.timelineSnapshot.exists),
                        headMesId: snapHead,
                        effectiveSwipes: snapSwipesMap,
                    };
                }

                const runLedgerOnlyFinalize = async ({ ledger, resolved }) => {
                    if (
                        clientPrepared.branchId !== undefined
                        && clientPrepared.branchId !== null
                        && String(clientPrepared.branchId).trim() !== resolved.branchId
                    ) {
                        const err = new Error('prepared.branchId does not match request branchId.');
                        err.statusCode = 400;
                        throw err;
                    }
                    if (
                        expectedPreparedEpoch !== null
                        && getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId) !== expectedPreparedEpoch
                    ) {
                        throw createStalePrunedBranchError();
                    }
                    const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                    if (preparedTimelineSnapshot) {
                        if (
                            Boolean(liveTimeline.exists) !== preparedTimelineSnapshot.exists
                            || liveTimeline.headMesId !== preparedTimelineSnapshot.headMesId
                            || haveEffectiveSwipesChanged(preparedTimelineSnapshot.effectiveSwipes, liveTimeline.effectiveSwipes)
                        ) {
                            throw createStalePrunedBranchError();
                        }
                    }
                    // H2: NEVER call syncPreWriteBranchMetadata on an already-existing branch during finalize,
                    // so stale prepare-time headMesId/activeSwipes can never roll back live branch state!
                    if (!dryRun && !liveTimeline.exists) {
                        syncPreWriteBranchMetadata(ledger, resolved, body);
                        if (body.messageHashes !== undefined) {
                            ensureLedgerBranchMessagesSynced(
                                ledger,
                                resolved.branchId,
                                parseOptionalMessageHashes(body.messageHashes, 'messageHashes'),
                            );
                        }
                    }
                    let extraContradictions = [];
                    const auditWarnings = [];
                    let llmAuditFailed = false;
                    if (rawMode === 'llm') {
                        const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};
                        const rawActive = await ledger.getActiveEdges({
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            ...swipeOpt,
                        });
                        if (contradictionReply.trim()) {
                            const checked = parseContradictionCheckReply(contradictionReply, rawActive);
                            extraContradictions = checked.pairs;
                            if (checked.warnings.length > 0) {
                                auditWarnings.push(...checked.warnings);
                            }
                            if (checked.parseFailed) {
                                llmAuditFailed = true;
                            }
                        } else if (
                            (clientPrepared.contradictionCheck && typeof clientPrepared.contradictionCheck === 'object')
                            || (body.contradictionReply !== undefined && countContradictionEligibleEdges(rawActive) >= 2)
                        ) {
                            llmAuditFailed = true;
                            auditWarnings.push('Empty contradiction check reply.');
                        }
                    }
                    const serverPrepared = await prepareMemoryConsolidation({
                        ledger,
                        vaultDir: null,
                        branchId: resolved.branchId,
                        headMesId: effectiveHeadMesId,
                        currentTick: effectiveCurrentTick,
                        activeSwipes,
                        mode: rawMode,
                        writeToVault: false,
                        extraContradictions,
                    });
                    const finalized = await finalizeMemoryConsolidation({
                        ledger,
                        vaultDir: null,
                        branchId: resolved.branchId,
                        headMesId: effectiveHeadMesId,
                        currentTick: effectiveCurrentTick,
                        activeSwipes,
                        prepared: serverPrepared,
                        writeToVault: false,
                        dryRun,
                    });
                    if (llmAuditFailed || auditWarnings.length > 0) {
                        return {
                            ...finalized,
                            llmAuditFailed,
                            warnings: auditWarnings,
                        };
                    }
                    return finalized;
                };

                const buildMissingLedgerResult = async (resolved) => {
                    if (
                        clientPrepared.branchId !== undefined
                        && clientPrepared.branchId !== null
                        && String(clientPrepared.branchId).trim() !== resolved.branchId
                    ) {
                        const err = new Error('prepared.branchId does not match request branchId.');
                        err.statusCode = 400;
                        throw err;
                    }
                    if (
                        (expectedPreparedEpoch !== null
                            && getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId) !== expectedPreparedEpoch)
                        || preparedTimelineSnapshot?.exists === true
                    ) {
                        throw createStalePrunedBranchError();
                    }
                    return {
                        ok: true,
                        dryRun,
                        writeToVault: false,
                        prunedContradictionCount: 0,
                        updatedFiles: [],
                        consolidatedEdgeCount: 0,
                        skippedHumanAuthored: [],
                        skippedSecretMismatch: [],
                    };
                };

                if (dryRun) {
                    const finalizeResult = await withExistingLedger(
                        req,
                        body,
                        runLedgerOnlyFinalize,
                        buildMissingLedgerResult,
                        { readOnly: true },
                    );
                    return res.json({ ok: true, ...finalizeResult });
                }

                const resolvedLedgerPreview = await resolveLedgerPaths(req, body, { createDir: false });
                const finalizeResult = await withResourceLocks(
                    [`ledger:${resolvedLedgerPreview.dbPath}`],
                    () => withExistingLedger(req, body, runLedgerOnlyFinalize, buildMissingLedgerResult),
                );
                return res.json({ ok: true, ...finalizeResult });
            }

            // Validate explicit embedder* fields BEFORE any disk or ledger mutation.
            const resyncEmb = await resolveMutationResyncEmbedder(req, body);

            const resolvedVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
            if (!resolvedVault) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const includeEnduringFacts = body.includeEnduringFacts !== undefined
                ? Boolean(body.includeEnduringFacts)
                : Boolean(clientPrepared.includeEnduringFacts);
            const allowAppendOnHumanAuthored = body.allowAppendOnHumanAuthored !== undefined
                ? Boolean(body.allowAppendOnHumanAuthored)
                : (clientPrepared.allowAppendOnHumanAuthored !== false);
            const maxPages = body.maxPages !== undefined
                ? parseOptionalPositiveNumberArg(body.maxPages, 'maxPages', { defaultVal: 20, min: 1, max: 100 })
                : (clientPrepared.maxPages !== undefined
                    ? parseOptionalPositiveNumberArg(clientPrepared.maxPages, 'prepared.maxPages', { defaultVal: 20, min: 1, max: 100 })
                    : 20);

            const metaPath = await getVaultMetaPath(req, resolvedVault.vaultId);
            const meta = await readVaultMeta(metaPath);
            // Union authoritative server meta.disabledRelPaths with any caller/prepared restrictions
            // (additional entries can only restrict targets, never bypass server-muted notes).
            const serverDisabledRelPaths = [
                ...new Set([
                    ...meta.disabledRelPaths,
                    ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                    ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
                    ...parseOptionalStringArrayArg(clientPrepared.disabledRelPaths, 'prepared.disabledRelPaths'),
                ]),
            ];

            const externalEntityKeys = await collectSiblingTierEntityKeys(req, body, resolvedVault);

            if (dryRun) {
                const finalizeResult = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        const serverPrepared = await prepareMemoryConsolidation({
                            ledger,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            activeSwipes,
                            mode: rawMode,
                            includeEnduringFacts,
                            allowAppendOnHumanAuthored,
                            disabledRelPaths: serverDisabledRelPaths,
                            externalEntityKeys,
                            maxPages,
                        });

                        await verifyClientPreparedAgainstServer({
                            clientPrepared,
                            serverPrepared,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            serverDisabledRelPaths,
                        });

                        return finalizeMemoryConsolidation({
                            ledger,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            activeSwipes,
                            prepared: serverPrepared,
                            llmRepliesByRelPath: validatedLlmReplies,
                            dryRun: true,
                        });
                    },
                    async resolved => {
                        const emptyServerPrepared = {
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            mode: rawMode,
                            allowAppendOnHumanAuthored,
                            contradictions: [],
                            plans: [],
                            alreadyArchivedByRelPath: [],
                            skippedHumanAuthored: [],
                            skippedSecretMismatch: [],
                            unmatchedSubjects: [],
                        };
                        await verifyClientPreparedAgainstServer({
                            clientPrepared,
                            serverPrepared: emptyServerPrepared,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            serverDisabledRelPaths,
                        });
                        return {
                            ok: true,
                            dryRun: true,
                            prunedContradictionCount: 0,
                            updatedFiles: [],
                            consolidatedEdgeCount: 0,
                            skippedHumanAuthored: [],
                            skippedSecretMismatch: [],
                        };
                    },
                    { readOnly: true },
                );
                return res.json({ ok: true, ...finalizeResult });
            }

            const resolvedLedgerPreview = await resolveLedgerPaths(req, body, { createDir: false });
            const finalizeResult = await withResourceLocks(
                [`vault:${resolvedVault.dbPath}`, `ledger:${resolvedLedgerPreview.dbPath}`],
                async () => {
                    const currentVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
                    if (!currentVault) {
                        const err = new Error('Vault not found.');
                        err.statusCode = 404;
                        throw err;
                    }
                    const latestMeta = await readVaultMeta(metaPath);
                    const lockedDisabledRelPaths = [
                        ...new Set([
                            ...latestMeta.disabledRelPaths,
                            ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                            ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
                            ...parseOptionalStringArrayArg(clientPrepared.disabledRelPaths, 'prepared.disabledRelPaths'),
                        ]),
                    ];

                    const resObj = await withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (body.messageHashes !== undefined) {
                                ensureLedgerBranchMessagesSynced(
                                    ledger,
                                    resolved.branchId,
                                    parseOptionalMessageHashes(body.messageHashes, 'messageHashes'),
                                );
                            }
                            // Re-derive authoritative server plan so untrusted client `body.prepared`
                            // cannot bypass secret isolation, muted notes, human_authored guards, or ledger integrity.
                            const serverPrepared = await prepareMemoryConsolidation({
                                ledger,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId: effectiveHeadMesId,
                                currentTick: effectiveCurrentTick,
                                activeSwipes,
                                mode: rawMode,
                                includeEnduringFacts,
                                allowAppendOnHumanAuthored,
                                disabledRelPaths: lockedDisabledRelPaths,
                                externalEntityKeys,
                                maxPages,
                            });

                            await verifyClientPreparedAgainstServer({
                                clientPrepared,
                                serverPrepared,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                serverDisabledRelPaths: lockedDisabledRelPaths,
                            });

                            return finalizeMemoryConsolidation({
                                ledger,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId: effectiveHeadMesId,
                                currentTick: effectiveCurrentTick,
                                activeSwipes,
                                prepared: serverPrepared,
                                llmRepliesByRelPath: validatedLlmReplies,
                                dryRun: false,
                            });
                        },
                        async resolved => {
                            const emptyServerPrepared = {
                                branchId: resolved.branchId,
                                headMesId: effectiveHeadMesId,
                                currentTick: effectiveCurrentTick,
                                mode: rawMode,
                                allowAppendOnHumanAuthored,
                                contradictions: [],
                                plans: [],
                                alreadyArchivedByRelPath: [],
                                skippedHumanAuthored: [],
                                skippedSecretMismatch: [],
                                unmatchedSubjects: [],
                            };
                            await verifyClientPreparedAgainstServer({
                                clientPrepared,
                                serverPrepared: emptyServerPrepared,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                serverDisabledRelPaths: lockedDisabledRelPaths,
                            });
                            return {
                                ok: true,
                                dryRun: false,
                                prunedContradictionCount: 0,
                                updatedFiles: [],
                                consolidatedEdgeCount: 0,
                                skippedHumanAuthored: [],
                                skippedSecretMismatch: [],
                            };
                        },
                    );

                    if (Array.isArray(resObj.updatedFiles) && resObj.updatedFiles.length > 0) {
                        await resyncVaultAfterMutation(req, currentVault, resyncEmb);
                    }
                    return resObj;
                },
            );

            return res.json({ ok: true, ...finalizeResult });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/consolidate', async (req, res) => {
        const { signal: reqSignal, cleanup } = createRequestAbortController(req, res);
        let unregisterConsolidation = null;
        let consHandle = null;
        const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey : 'not-needed';
        try {
            const body = req.body ?? {};
            const mode = body.mode !== undefined ? String(body.mode).trim().toLowerCase() : 'deterministic';
            if (mode !== 'deterministic' && mode !== 'llm') {
                return res.status(400).json({ ok: false, error: "mode must be 'deterministic' or 'llm'." });
            }
            const writeToVault = parseOptionalStrictBoolean(body.writeToVault, 'writeToVault', false);

            // Validate explicit embedder* fields BEFORE any disk or ledger mutation when vault writeback is enabled.
            const resyncEmb = writeToVault ? await resolveMutationResyncEmbedder(req, body) : null;

            let baseLlmTransport = null;
            if (mode === 'llm') {
                const rawApiBaseUrl = String(body.apiBaseUrl || 'http://127.0.0.1:5011/v1');
                const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);
                const model = parseOptionalNullableString(body.model, 'model').trim();
                baseLlmTransport = createOpenAiExtractorTransport({
                    apiBaseUrl: validatedApiBaseUrl,
                    apiKey: rawApiKey,
                    model,
                    maxTokens: 2048,
                    temperature: 0.1,
                });
            }

            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            if (body.parentBranchId !== undefined && body.parentBranchId !== null) {
                parseOptionalNullableString(body.parentBranchId, 'parentBranchId');
            }
            parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            const dryRun = Boolean(body.dryRun);

            const resolvedLedgerPreview = await resolveLedgerPaths(req, body, { createDir: false });
            const registered = registerActiveConsolidationController(
                resolvedLedgerPreview.dbPath,
                resolvedLedgerPreview.branchId,
                reqSignal,
            );
            consHandle = registered.handle;
            const consSignal = registered.signal;
            unregisterConsolidation = registered.unregister;

            const assertNotAbortedOrPruned = expectedEpoch => {
                if (reqSignal.aborted) {
                    const abortErr = new Error('Memory consolidation aborted.');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (
                    consHandle.abortedByPrune
                    || consSignal.aborted
                    || getBranchConsolidationEpoch(resolvedLedgerPreview.dbPath, resolvedLedgerPreview.branchId) !== expectedEpoch
                ) {
                    throw createStalePrunedBranchError();
                }
            };

            const buildGuardedLlmTransport = expectedEpoch => {
                if (!baseLlmTransport) return null;
                return async args => {
                    assertNotAbortedOrPruned(expectedEpoch);
                    const reply = await baseLlmTransport({ ...args, signal: consSignal });
                    assertNotAbortedOrPruned(expectedEpoch);
                    return reply;
                };
            };

            const buildNoOpConsolidationReport = () => ({
                ok: true,
                dryRun,
                writeToVault,
                prunedContradictionCount: 0,
                updatedFiles: [],
                consolidatedEdgeCount: 0,
                skippedHumanAuthored: [],
                skippedSecretMismatch: [],
            });

            // Default v2.0 Ledger-Only Memory Sleep (`writeToVault === false`):
            // Prunes deterministic & optional semantic contradictions strictly inside the per-chat
            // SQLite ledger with zero Markdown vault reads, locks, writes, or re-syncs.
            if (!writeToVault) {
                if (dryRun) {
                    const epochBefore = getBranchConsolidationEpoch(
                        resolvedLedgerPreview.dbPath,
                        resolvedLedgerPreview.branchId,
                    );
                    const llmTransport = buildGuardedLlmTransport(epochBefore);
                    const consolidateResult = await withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            const out = await consolidateMemory({
                                ledger,
                                vaultDir: null,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                activeSwipes,
                                mode,
                                llmTransport,
                                enableLlmContradictionCheck: mode === 'llm',
                                writeToVault: false,
                                dryRun: true,
                                signal: consSignal,
                            });
                            assertNotAbortedOrPruned(epochBefore);
                            return out;
                        },
                        buildNoOpConsolidationReport,
                        { readOnly: true },
                    );
                    if (res.writableEnded) return;
                    return res.json({ ok: true, ...consolidateResult });
                }

                if (mode === 'llm') {
                    // Stage 1: Short ledger lock to snapshot active edges + branch epoch before external LLM call.
                    const prepStep = await withResourceLocks(
                        [`ledger:${resolvedLedgerPreview.dbPath}`],
                        () => withExistingLedger(
                            req,
                            body,
                            async ({ ledger, resolved }) => {
                                if (reqSignal.aborted) {
                                    const abortErr = new Error('Memory consolidation aborted.');
                                    abortErr.name = 'AbortError';
                                    throw abortErr;
                                }
                                syncPreWriteBranchMetadata(ledger, resolved, body);
                                if (messageHashes !== null) {
                                    ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                                }
                                const stage1Timeline = ledger.resolveTimeline(resolved.branchId);
                                const epochSnapshot = getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                                assertNotAbortedOrPruned(epochSnapshot);
                                const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};
                                const rawActive = await ledger.getActiveEdges({
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...swipeOpt,
                                });
                                return {
                                    missing: false,
                                    epochBefore: epochSnapshot,
                                    stage1Exists: stage1Timeline.exists,
                                    stage1HeadMesId: stage1Timeline.headMesId,
                                    stage1EffectiveSwipes: new Map(stage1Timeline.effectiveSwipes),
                                    rawActive: Array.isArray(rawActive) ? rawActive : [],
                                };
                            },
                            () => ({
                                missing: true,
                                epochBefore: 0,
                                stage1Exists: false,
                                stage1HeadMesId: -1,
                                stage1EffectiveSwipes: new Map(),
                                rawActive: [],
                            }),
                        ),
                    );

                    if (prepStep.missing) {
                        if (res.writableEnded) return;
                        return res.json(buildNoOpConsolidationReport());
                    }

                    const {
                        epochBefore,
                        stage1Exists,
                        stage1HeadMesId,
                        stage1EffectiveSwipes,
                        rawActive,
                    } = prepStep;
                    const llmTransport = buildGuardedLlmTransport(epochBefore);

                    // Stage 2: Execute semantic contradiction audit OUTSIDE ledger lock!
                    let extraContradictions = [];
                    const auditWarnings = [];
                    let llmAuditFailed = false;
                    if (countContradictionEligibleEdges(rawActive) >= 2) {
                        assertNotAbortedOrPruned(epochBefore);
                        try {
                            const rawReply = await llmTransport({
                                systemPrompt: CONTRADICTION_CHECK_SYSTEM_PROMPT,
                                userPrompt: buildContradictionCheckPrompt(rawActive),
                                signal: consSignal,
                            });
                            if (typeof rawReply === 'string' && rawReply.trim()) {
                                const checked = parseContradictionCheckReply(rawReply, rawActive);
                                extraContradictions = checked.pairs;
                                if (checked.warnings.length > 0) {
                                    auditWarnings.push(...checked.warnings);
                                }
                                if (checked.parseFailed) {
                                    llmAuditFailed = true;
                                }
                            } else {
                                llmAuditFailed = true;
                                auditWarnings.push('Empty contradiction check reply.');
                            }
                        } catch (llmErr) {
                            if (
                                reqSignal.aborted
                                || consHandle.abortedByPrune
                                || consSignal.aborted
                                || llmErr?.code === 'STALE_PRUNED_BRANCH'
                                || llmErr?.name === 'AbortError'
                            ) {
                                throw llmErr;
                            }
                            if (llmErr?.statusCode === 400 || llmErr?.code === 'INVALID_EXTRACTOR_URL') {
                                throw sanitizeCompilerUpstreamError(llmErr, rawApiKey);
                            }
                            // Non-abort upstream errors fall back cleanly to deterministic contradiction pruning
                            // while surfacing a clear sanitized warning so callers never report silent false-success (H4).
                            const sanitized = sanitizeCompilerUpstreamError(llmErr, rawApiKey);
                            llmAuditFailed = true;
                            auditWarnings.push(
                                `AI contradiction audit failed (${sanitized?.message || 'LLM request failed'}); fell back to deterministic pruning.`,
                            );
                        }
                    }

                    assertNotAbortedOrPruned(epochBefore);

                    // Stage 3: Re-acquire ledger lock, verify branch epoch & timeline drift, and prune ledger only!
                    const consolidateResult = await withResourceLocks(
                        [`ledger:${resolvedLedgerPreview.dbPath}`],
                        () => withExistingLedger(
                            req,
                            body,
                            async ({ ledger, resolved }) => {
                                assertNotAbortedOrPruned(epochBefore);
                                const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                                if (
                                    Boolean(liveTimeline.exists) !== stage1Exists
                                    || liveTimeline.headMesId < stage1HeadMesId
                                    || haveEffectiveSwipesChanged(stage1EffectiveSwipes, liveTimeline.effectiveSwipes)
                                ) {
                                    throw createStalePrunedBranchError();
                                }
                                const serverPrepared = await prepareMemoryConsolidation({
                                    ledger,
                                    vaultDir: null,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    mode: 'llm',
                                    writeToVault: false,
                                    extraContradictions,
                                });
                                const finalized = await finalizeMemoryConsolidation({
                                    ledger,
                                    vaultDir: null,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    prepared: serverPrepared,
                                    writeToVault: false,
                                    dryRun: false,
                                });
                                if (llmAuditFailed || auditWarnings.length > 0) {
                                    return {
                                        ...finalized,
                                        llmAuditFailed,
                                        warnings: auditWarnings,
                                    };
                                }
                                return finalized;
                            },
                            () => {
                                throw createStalePrunedBranchError();
                            },
                        ),
                    );
                    if (res.writableEnded) return;
                    return res.json({ ok: true, ...consolidateResult });
                }

                // Deterministic ledger-only live consolidation (`mode === 'deterministic'`, `dryRun === false`):
                if (!openLedgers.has(resolvedLedgerPreview.dbPath) && !(await statRegularFileOrNull(resolvedLedgerPreview.dbPath))) {
                    if (res.writableEnded) return;
                    return res.json(buildNoOpConsolidationReport());
                }

                const epochBefore = getBranchConsolidationEpoch(
                    resolvedLedgerPreview.dbPath,
                    resolvedLedgerPreview.branchId,
                );
                const consolidateResult = await withResourceLocks(
                    [`ledger:${resolvedLedgerPreview.dbPath}`],
                    () => withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            assertNotAbortedOrPruned(epochBefore);
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            return consolidateMemory({
                                ledger,
                                vaultDir: null,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                activeSwipes,
                                mode: 'deterministic',
                                llmTransport: null,
                                writeToVault: false,
                                dryRun: false,
                                signal: consSignal,
                            });
                        },
                        buildNoOpConsolidationReport,
                    ),
                );
                if (res.writableEnded) return;
                return res.json({ ok: true, ...consolidateResult });
            }

            const resolvedVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
            if (!resolvedVault) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const maxPages = body.maxPages !== undefined
                ? parseOptionalPositiveNumberArg(body.maxPages, 'maxPages', { defaultVal: 20, min: 1, max: 100 })
                : 20;
            const includeEnduringFacts = Boolean(body.includeEnduringFacts);
            const allowAppendOnHumanAuthored = body.allowAppendOnHumanAuthored !== false;
            const extraBodyDisabledPaths = [
                ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
            ];
            const metaPath = await getVaultMetaPath(req, resolvedVault.vaultId);
            const meta = await readVaultMeta(metaPath);
            const disabledRelPaths = [
                ...new Set([
                    ...meta.disabledRelPaths,
                    ...extraBodyDisabledPaths,
                ]),
            ];

            const externalEntityKeys = await collectSiblingTierEntityKeys(req, body, resolvedVault);

            if (dryRun) {
                const epochBefore = getBranchConsolidationEpoch(
                    resolvedLedgerPreview.dbPath,
                    resolvedLedgerPreview.branchId,
                );
                const llmTransport = buildGuardedLlmTransport(epochBefore);
                const consolidateResult = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        const out = await consolidateMemory({
                            ledger,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            headMesId,
                            currentTick,
                            activeSwipes,
                            mode,
                            llmTransport,
                            includeEnduringFacts,
                            allowAppendOnHumanAuthored,
                            disabledRelPaths,
                            externalEntityKeys,
                            maxPages,
                            dryRun: true,
                            signal: consSignal,
                        });
                        assertNotAbortedOrPruned(epochBefore);
                        return out;
                    },
                    buildNoOpConsolidationReport,
                    { readOnly: true },
                );
                if (res.writableEnded) return;
                return res.json({ ok: true, ...consolidateResult });
            }

            if (mode === 'llm') {
                // H7 + L1: Stage 1 — Prepare under short ledger lock (using withExistingLedger so missing DB creates 0 .sqlite files),
                // then release locks BEFORE awaiting external LLM calls so /episodic/sync-state never stalls and can abort immediately!
                const prepStep = await withResourceLocks(
                    [`ledger:${resolvedLedgerPreview.dbPath}`],
                    () => withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            if (reqSignal.aborted) {
                                const abortErr = new Error('Memory consolidation aborted.');
                                abortErr.name = 'AbortError';
                                throw abortErr;
                            }
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            const stage1Timeline = ledger.resolveTimeline(resolved.branchId);
                            const epochSnapshot = getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            assertNotAbortedOrPruned(epochSnapshot);
                            const prepared = await prepareMemoryConsolidation({
                                ledger,
                                vaultDir: resolvedVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                mode: 'llm',
                                includeEnduringFacts,
                                allowAppendOnHumanAuthored,
                                disabledRelPaths,
                                externalEntityKeys,
                                maxPages,
                            });
                            return {
                                missing: false,
                                epochBefore: epochSnapshot,
                                stage1Exists: stage1Timeline.exists,
                                stage1HeadMesId: stage1Timeline.headMesId,
                                stage1EffectiveSwipes: new Map(stage1Timeline.effectiveSwipes),
                                prepared,
                            };
                        },
                        () => ({
                            missing: true,
                            epochBefore: 0,
                            stage1Exists: false,
                            stage1HeadMesId: -1,
                            stage1EffectiveSwipes: new Map(),
                            prepared: null,
                        }),
                    ),
                );

                if (prepStep.missing) {
                    if (res.writableEnded) return;
                    return res.json(buildNoOpConsolidationReport());
                }

                const {
                    epochBefore,
                    stage1Exists,
                    stage1HeadMesId,
                    stage1EffectiveSwipes,
                    prepared,
                } = prepStep;
                const llmTransport = buildGuardedLlmTransport(epochBefore);

                // Stage 2 — Execute external LLM synthesis calls OUTSIDE vault/ledger locks!
                const llmRepliesByRelPath = {};
                for (const plan of prepared.plans) {
                    if (!plan.needsLlm || !plan.systemPrompt || !plan.userPrompt) continue;
                    assertNotAbortedOrPruned(epochBefore);
                    try {
                        const reply = await llmTransport({
                            systemPrompt: plan.systemPrompt,
                            userPrompt: plan.userPrompt,
                            signal: consSignal,
                        });
                        if (typeof reply === 'string') {
                            llmRepliesByRelPath[plan.relPath] = reply;
                        }
                    } catch (llmErr) {
                        if (
                            reqSignal.aborted
                            || consHandle.abortedByPrune
                            || consSignal.aborted
                            || llmErr?.code === 'STALE_PRUNED_BRANCH'
                            || llmErr?.name === 'AbortError'
                        ) {
                            throw llmErr;
                        }
                        if (llmErr?.statusCode === 400 || llmErr?.code === 'INVALID_EXTRACTOR_URL') {
                            throw sanitizeCompilerUpstreamError(llmErr, rawApiKey);
                        }
                        // Non-abort upstream errors leave relPath absent so finalize falls back deterministically.
                    }
                }

                assertNotAbortedOrPruned(epochBefore);

                // Stage 3 — Acquire canonical vault + ledger locks, re-verify branchConsolidationEpoch & re-derive serverPrepared BEFORE Phase-1 writes!
                const consolidateResult = await withResourceLocks(
                    [`vault:${resolvedVault.dbPath}`, `ledger:${resolvedLedgerPreview.dbPath}`],
                    async () => {
                        assertNotAbortedOrPruned(epochBefore);
                        const currentVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
                        if (!currentVault) {
                            const err = new Error('Vault not found.');
                            err.statusCode = 404;
                            throw err;
                        }
                        const latestMeta = await readVaultMeta(metaPath);
                        const lockedDisabledRelPaths = [
                            ...new Set([
                                ...latestMeta.disabledRelPaths,
                                ...extraBodyDisabledPaths,
                            ]),
                        ];
                        const lockedDisabledSet = new Set(lockedDisabledRelPaths.map(normalizeMetaRelPath));
                        for (const plan of prepared.plans) {
                            const normRel = normalizeMetaRelPath(plan.relPath);
                            if (lockedDisabledSet.has(normRel)) {
                                const muteErr = new Error(
                                    `Planned vault note '${normRel}' was muted during consolidation; retry Memory Sleep.`,
                                );
                                muteErr.statusCode = 409;
                                throw muteErr;
                            }
                        }

                        const resObj = await withExistingLedger(
                            req,
                            body,
                            async ({ ledger, resolved }) => {
                                assertNotAbortedOrPruned(epochBefore);
                                const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                                if (
                                    Boolean(liveTimeline.exists) !== stage1Exists
                                    || liveTimeline.headMesId < stage1HeadMesId
                                    || haveEffectiveSwipesChanged(stage1EffectiveSwipes, liveTimeline.effectiveSwipes)
                                ) {
                                    throw createStalePrunedBranchError();
                                }
                                const serverPrepared = await prepareMemoryConsolidation({
                                    ledger,
                                    vaultDir: currentVault.vaultDir,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    mode: 'llm',
                                    includeEnduringFacts,
                                    allowAppendOnHumanAuthored,
                                    disabledRelPaths: lockedDisabledRelPaths,
                                    externalEntityKeys,
                                    maxPages,
                                });
                                assertZeroStage3ConsolidationDrift(prepared, serverPrepared);
                                return finalizeMemoryConsolidation({
                                    ledger,
                                    vaultDir: currentVault.vaultDir,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    prepared: serverPrepared,
                                    llmRepliesByRelPath,
                                    dryRun: false,
                                });
                            },
                            () => {
                                throw createStalePrunedBranchError();
                            },
                        );

                        if (Array.isArray(resObj.updatedFiles) && resObj.updatedFiles.length > 0) {
                            await resyncVaultAfterMutation(req, currentVault, resyncEmb);
                        }
                        return resObj;
                    },
                );

                if (res.writableEnded) return;
                return res.json({ ok: true, ...consolidateResult });
            }

            // Deterministic live consolidation (`mode === 'deterministic'`, `dryRun === false`):
            // L1: Fast non-creating check first; re-verified via withExistingLedger under lock!
            if (!openLedgers.has(resolvedLedgerPreview.dbPath) && !(await statRegularFileOrNull(resolvedLedgerPreview.dbPath))) {
                if (res.writableEnded) return;
                return res.json(buildNoOpConsolidationReport());
            }

            const epochBefore = getBranchConsolidationEpoch(
                resolvedLedgerPreview.dbPath,
                resolvedLedgerPreview.branchId,
            );
            const consolidateResult = await withResourceLocks(
                [`vault:${resolvedVault.dbPath}`, `ledger:${resolvedLedgerPreview.dbPath}`],
                async () => {
                    assertNotAbortedOrPruned(epochBefore);
                    const currentVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
                    if (!currentVault) {
                        const err = new Error('Vault not found.');
                        err.statusCode = 404;
                        throw err;
                    }
                    const latestMeta = await readVaultMeta(metaPath);
                    const lockedDisabledRelPaths = [
                        ...new Set([
                            ...latestMeta.disabledRelPaths,
                            ...extraBodyDisabledPaths,
                        ]),
                    ];

                    const resObj = await withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            assertNotAbortedOrPruned(epochBefore);
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            return consolidateMemory({
                                ledger,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                activeSwipes,
                                mode: 'deterministic',
                                llmTransport: null,
                                includeEnduringFacts,
                                allowAppendOnHumanAuthored,
                                disabledRelPaths: lockedDisabledRelPaths,
                                externalEntityKeys,
                                maxPages,
                                dryRun: false,
                                signal: consSignal,
                            });
                        },
                        buildNoOpConsolidationReport,
                    );

                    if (Array.isArray(resObj.updatedFiles) && resObj.updatedFiles.length > 0) {
                        await resyncVaultAfterMutation(req, currentVault, resyncEmb);
                    }
                    return resObj;
                },
            );

            if (res.writableEnded) return;
            return res.json({ ok: true, ...consolidateResult });
        } catch (err) {
            if (res.writableEnded) return;
            if (
                consHandle?.abortedByPrune
                || err?.code === 'STALE_PRUNED_BRANCH'
                || consHandle?.ctrl?.signal?.reason?.code === 'STALE_PRUNED_BRANCH'
            ) {
                return res.status(409).json({
                    ok: false,
                    code: 'STALE_PRUNED_BRANCH',
                    error: 'Branch history was pruned or modified during consolidation; retry Memory Sleep.',
                });
            }
            if (reqSignal.aborted || err?.name === 'AbortError') {
                return res.status(499).json({ ok: false, aborted: true, error: 'Memory consolidation aborted.' });
            }
            if (err?.statusCode === 502 || err?.statusCode === 504 || err?.statusCode === 400 || err?.code === 'INVALID_EXTRACTOR_URL') {
                return sendError(res, sanitizeCompilerUpstreamError(err, rawApiKey));
            }
            return sendError(res, err);
        } finally {
            if (unregisterConsolidation) unregisterConsolidation();
            cleanup();
        }
    });
}

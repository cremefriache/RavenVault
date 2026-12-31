/**
 * RavenVault Server Plugin Routes: Unified vault+episodic RAG query and read-only agentic multi-hop routes.
 */
import { isEphemeralDbDriver } from '../core/db-driver.mjs';
import { estimateTokens, normalizeLookupKey } from '../core/markdown-parser.mjs';
import { RUNTIME_CAPABILITIES } from '../core/runtime.mjs';
import {
    isDirectorEntityType,
    isDirectRecallOrQuestionTurn,
    isPhaticSmallTalkTurn,
    queryVaultNeighborsUnified,
    queryVaultsUnified,
    readVaultPageUnified,
    shouldDeferWorldDirectorForEpisodic,
} from '../core/vault-index.mjs';
import { sendError } from '../context.mjs';
import {
    getVaultMetaPath,
    parseAgentTiersInput,
    parseOptionalActiveSwipes,
    parseOptionalCharacterMode,
    parseOptionalIntArg,
    parseOptionalPositiveNumberArg,
    parseOptionalStringArg,
    parseOptionalStringArrayArg,
    parseOptionalStringListArg,
    readVaultMeta,
} from '../lib/path-guard.mjs';

export function registerQueryAgentRoutes(router, ctx, services) {
    const {
        normalizeEmbedderMode,
        extractEmbedderPayload,
        getOrCreateSharedEmbedder,
        resolveIdentityKeysAcrossIndexes,
        clampMergedPromptToTokenBudget,
        withVaultIndex,
        withResolvedTierIndexes,
    } = services.vault;
    const {
        buildEmptyEpisodicQueryResult,
        withExistingLedger,
    } = services.episodic;

    router.post('/query', async (req, res) => {
        try {
            if (req.body?.knowerContextText !== undefined && typeof req.body.knowerContextText !== 'string') {
                return res.status(400).json({ ok: false, error: 'knowerContextText must be a string when provided.' });
            }
            if (req.body?.includeConstant !== undefined && typeof req.body.includeConstant !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'includeConstant must be a boolean when provided.' });
            }
            if (req.body?.enableWorldDirector !== undefined && typeof req.body.enableWorldDirector !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'enableWorldDirector must be a boolean when provided.' });
            }
            if (req.body?.enableCompactLore !== undefined && typeof req.body.enableCompactLore !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'enableCompactLore must be a boolean when provided.' });
            }

            if (req.body?.episodic !== undefined && req.body.episodic !== null && (typeof req.body.episodic !== 'object' || Array.isArray(req.body.episodic))) {
                return res.status(400).json({ ok: false, error: 'episodic must be an object when provided.' });
            }

            const tags = parseOptionalStringListArg(req.body?.tags, 'tags');
            const excludeTags = parseOptionalStringListArg(req.body?.excludeTags, 'excludeTags');
            const entityTypes = parseOptionalStringListArg(req.body?.entityTypes, 'entityTypes');
            const enableWorldDirector = req.body?.enableWorldDirector === true;
            const enableCompactLore = req.body?.enableCompactLore === true;
            const callerExcludeDirectorPageIds = parseOptionalStringArrayArg(
                req.body?.excludeDirectorPageIds,
                'excludeDirectorPageIds',
            );

            const rawTokenBudget = Number(req.body?.tokenBudget);
            const safeTokenBudget = Number.isFinite(rawTokenBudget) && rawTokenBudget > 0
                ? Math.floor(rawTokenBudget)
                : 800;
            const hasExplicitMaxPrimary = req.body?.maxPrimarySections !== undefined
                && req.body?.maxPrimarySections !== null;
            const rawMaxPrimary = hasExplicitMaxPrimary ? Number(req.body.maxPrimarySections) : Number.NaN;
            const explicitMaxPrimary = Number.isFinite(rawMaxPrimary) && rawMaxPrimary > 0
                ? Math.floor(rawMaxPrimary)
                : undefined;

            const queryArgs = {
                queryText: req.body?.queryText ?? '',
                latestTurnText: req.body?.latestTurnText ?? '',
                priorContextText: req.body?.priorContextText ?? '',
                activeCharacter: req.body?.activeCharacter ?? '',
                characterMode: req.body?.characterMode ?? 'character',
                tokenBudget: safeTokenBudget,
                ...(explicitMaxPrimary !== undefined ? { maxPrimarySections: explicitMaxPrimary } : {}),
                expandHops: req.body?.expandHops === false || Number(req.body?.expandHops) === 0 ? 0 : 1,
                tags,
                excludeTags,
                entityTypes,
                enableWorldDirector,
                excludeDirectorPageIds: callerExcludeDirectorPageIds,
                enableCompactLore,
            };
            if (typeof req.body?.knowerContextText === 'string') {
                queryArgs.knowerContextText = req.body.knowerContextText;
            }
            if (typeof req.body?.includeConstant === 'boolean') {
                queryArgs.includeConstant = req.body.includeConstant;
            }

            const episodicCfg = (req.body?.episodic?.enabled === true && RUNTIME_CAPABILITIES.episodicLedger)
                ? req.body.episodic
                : null;

            const runUnifiedEpisodic = async (vaultIndexes, { hasStaticVaults = true } = {}) => {
                const effectiveHasStaticVaults = Boolean(hasStaticVaults)
                    && Array.isArray(vaultIndexes)
                    && vaultIndexes.length > 0;
                const totalBudget = queryArgs.tokenBudget;
                let episodicBudget;
                if (!effectiveHasStaticVaults) {
                    episodicBudget = totalBudget;
                } else {
                    const rawRatio = episodicCfg.budgetRatio !== undefined && episodicCfg.budgetRatio !== null
                        ? Number(episodicCfg.budgetRatio)
                        : 0.35;
                    const clampedRatio = Math.min(0.50, Math.max(0.15, Number.isFinite(rawRatio) ? rawRatio : 0.35));
                    const rawEpisodicBudget = Math.floor(totalBudget * clampedRatio);
                    // When static vaults are mounted, keep >= 42 tokens available for static lore + joiner
                    // so vault-index never trips its `< 40 -> 800` fallback and combined output stays <= totalBudget.
                    episodicBudget = Math.min(rawEpisodicBudget, Math.max(0, totalBudget - 42));
                }

                const explicitAliases = parseOptionalStringArrayArg(
                    episodicCfg.activeCharacterAliases,
                    'episodic.activeCharacterAliases',
                );
                const presentCharacters = parseOptionalStringArrayArg(
                    episodicCfg.presentCharacters !== undefined ? episodicCfg.presentCharacters : req.body?.presentCharacters,
                    'episodic.presentCharacters',
                );
                const effectiveLatestTurnText = (typeof req.body?.latestTurnText === 'string' && req.body.latestTurnText.trim())
                    ? req.body.latestTurnText
                    : String(queryArgs.queryText ?? '');
                let deferDirector = !enableWorldDirector
                    || !effectiveHasStaticVaults
                    || isDirectRecallOrQuestionTurn(effectiveLatestTurnText);

                let resolvedAliases = explicitAliases;
                let resolvedPresentCharacters = presentCharacters;
                if ((queryArgs.activeCharacter || presentCharacters.length > 0 || !deferDirector) && vaultIndexes.length > 0) {
                    await Promise.all(vaultIndexes.map(idx => idx.ensureFresh({ requireEmbeddings: false })));
                    if (queryArgs.activeCharacter) {
                        const expanded = resolveIdentityKeysAcrossIndexes(
                            vaultIndexes,
                            [queryArgs.activeCharacter],
                        );
                        for (const alias of explicitAliases) {
                            const k = normalizeLookupKey(alias);
                            if (k) expanded.add(k);
                        }
                        resolvedAliases = [...expanded];
                    }
                    if (presentCharacters.length > 0) {
                        const expandedPresent = resolveIdentityKeysAcrossIndexes(
                            vaultIndexes,
                            presentCharacters,
                        );
                        resolvedPresentCharacters = [...expandedPresent];
                    }
                }

                const epHeadMesId = parseOptionalIntArg(episodicCfg.headMesId, 'episodic.headMesId', { min: -1 });
                const epCurrentTick = parseOptionalIntArg(episodicCfg.currentTick, 'episodic.currentTick', { min: 0 });
                const epActiveSwipes = parseOptionalActiveSwipes(episodicCfg.activeSwipes, 'episodic.activeSwipes');
                const defaultEpMaxEdges = !effectiveHasStaticVaults
                    ? Math.min(32, Math.max(8, Math.floor(totalBudget / 45)))
                    : Math.min(20, Math.max(8, Math.floor(episodicBudget / 45)));
                const epMaxEdges = episodicCfg.maxEdges !== undefined
                    ? parseOptionalPositiveNumberArg(episodicCfg.maxEdges, 'episodic.maxEdges', { defaultVal: defaultEpMaxEdges, min: 1, max: 32 })
                    : defaultEpMaxEdges;
                const epMinSalience = episodicCfg.minSalience !== undefined && Number.isFinite(Number(episodicCfg.minSalience))
                    ? Number(episodicCfg.minSalience)
                    : 0.08;

                let ledgerExcludeDirectorKeys = [];
                let usedEpisodicTokens = 0;
                const effectiveKnowerContextText = typeof req.body?.knowerContextText === 'string'
                    ? req.body.knowerContextText
                    : undefined;

                // Shared query embedding fast-path: resolve embedder once and embed ONLY when the
                // existing ledger already has matching edge_embeddings rows (0 ms cold penalty!).
                let activeEmbedder = null;
                if (vaultIndexes.length > 0 && vaultIndexes[0]?.embedder && vaultIndexes[0].embedder.mode !== 'lexical') {
                    activeEmbedder = vaultIndexes[0].embedder;
                } else if (!effectiveHasStaticVaults) {
                    activeEmbedder = await getOrCreateSharedEmbedder(
                        req,
                        extractEmbedderPayload(req.body),
                        { localFilesOnly: true },
                    );
                }
                let epQueryVec = null;
                let epQueryEmbedderId = '';
                let epQueryCalibrateCosine = null;
                let epQueryTextEmbedded = '';
                if (
                    activeEmbedder
                    && activeEmbedder.mode !== 'lexical'
                    && typeof activeEmbedder.embedText === 'function'
                    && effectiveLatestTurnText.trim().length > 0
                ) {
                    const embId = String(activeEmbedder.id ?? '').trim();
                    const rawDim = Number(activeEmbedder.dim ?? activeEmbedder.profile?.mrlDim ?? activeEmbedder.profile?.nativeDim ?? 0);
                    const embDim = Number.isFinite(rawDim) && rawDim > 0 ? Math.trunc(rawDim) : 0;
                    if (embId) {
                        const hasVectors = await withExistingLedger(
                            req,
                            episodicCfg,
                            ({ ledger }) => ledger.hasMatchingEmbeddings(embId, embDim > 0 ? embDim : null),
                            () => false,
                            { readOnly: true },
                        );
                        if (hasVectors) {
                            const embedded = await activeEmbedder.embedText(effectiveLatestTurnText, {
                                role: 'query',
                                priority: 'high',
                            });
                            if (
                                embedded instanceof Float32Array
                                && embedded.length > 0
                                && (embDim <= 0 || embedded.length === embDim)
                            ) {
                                epQueryVec = embedded;
                                epQueryEmbedderId = embId;
                                epQueryTextEmbedded = effectiveLatestTurnText;
                                epQueryCalibrateCosine = typeof activeEmbedder.calibrateCosine === 'function'
                                    ? raw => activeEmbedder.calibrateCosine(raw)
                                    : null;
                            }
                        }
                    }
                }

                const episodicRes = await withExistingLedger(
                    req,
                    episodicCfg,
                    ({ ledger, resolved: resolvedLedger }) => {
                        const epRes = ledger.queryEpisodicMemory({
                            branchId: resolvedLedger.branchId,
                            headMesId: epHeadMesId,
                            currentTick: epCurrentTick,
                            activeSwipes: epActiveSwipes,
                            queryText: queryArgs.queryText,
                            latestTurnText: typeof req.body?.latestTurnText === 'string' ? req.body.latestTurnText : undefined,
                            priorContextText: queryArgs.priorContextText,
                            hasStaticVaults: effectiveHasStaticVaults,
                            activeCharacter: queryArgs.activeCharacter,
                            activeCharacterAliases: resolvedAliases,
                            characterMode: queryArgs.characterMode,
                            presentCharacters: resolvedPresentCharacters,
                            knowerContextText: effectiveKnowerContextText,
                            tokenBudget: episodicBudget,
                            maxEdges: epMaxEdges,
                            minSalience: epMinSalience,
                            includeOpenThreads: episodicCfg.includeOpenThreads !== false,
                            recordRecall: episodicCfg.recordRecall === true,
                            queryVec: epQueryVec,
                            queryEmbedderId: epQueryEmbedderId,
                            queryCalibrateCosine: epQueryCalibrateCosine,
                        });

                        usedEpisodicTokens = epRes.injectedPrompt
                            ? estimateTokens(epRes.injectedPrompt)
                            : 0;
                        if (!deferDirector) {
                            const renderedEpIds = new Set();
                            for (const h of (epRes.hits ?? [])) {
                                if (h?.edgeId) renderedEpIds.add(h.edgeId);
                            }
                            for (const t of (epRes.openThreads ?? [])) {
                                if (t?.edgeId) renderedEpIds.add(t.edgeId);
                            }
                            const episodicHitCount = renderedEpIds.size
                                || (Array.isArray(epRes.hits) ? epRes.hits.length : 0);
                            if (shouldDeferWorldDirectorForEpisodic({
                                usedEpisodicTokens,
                                episodicBudget,
                                episodicHitCount,
                            })) {
                                deferDirector = true;
                            }
                        }

                        if (!deferDirector) {
                            const directorTargets = [];
                            for (const idx of vaultIndexes) {
                                if (!idx?.db || idx._closed) continue;
                                const pageRows = idx.db.prepare(
                                    'SELECT page_id, rel_path, title, title_key, entity_type FROM pages WHERE rag_enabled = 1 AND is_constant = 0',
                                ).all();
                                const eligibleRows = pageRows.filter(row => isDirectorEntityType(row.entity_type));
                                if (eligibleRows.length === 0) continue;
                                const aliasesByPageId = new Map();
                                const aliasRows = idx.db.prepare('SELECT page_id, alias_raw FROM page_aliases').all();
                                for (const aRow of aliasRows) {
                                    let list = aliasesByPageId.get(aRow.page_id);
                                    if (!list) {
                                        list = [];
                                        aliasesByPageId.set(aRow.page_id, list);
                                    }
                                    if (aRow.alias_raw) list.push(aRow.alias_raw);
                                }
                                for (const row of eligibleRows) {
                                    directorTargets.push({
                                        pageId: row.page_id,
                                        relPath: row.rel_path,
                                        title: row.title,
                                        titleKey: row.title_key,
                                        aliases: aliasesByPageId.get(row.page_id) ?? [],
                                    });
                                }
                            }
                            ledgerExcludeDirectorKeys = ledger.collectDirectorExclusionKeys({
                                branchId: resolvedLedger.branchId,
                                headMesId: epHeadMesId,
                                currentTick: epCurrentTick,
                                activeSwipes: epActiveSwipes,
                                characterMode: queryArgs.characterMode,
                                activeCharacter: queryArgs.activeCharacter,
                                activeCharacterAliases: resolvedAliases,
                                presentCharacters: resolvedPresentCharacters,
                                latestTurnText: effectiveLatestTurnText,
                                knowerContextText: effectiveKnowerContextText,
                                entityAliasKeys: resolvedAliases,
                                directorTargets,
                            });
                        }

                        return epRes;
                    },
                    resolvedLedger => buildEmptyEpisodicQueryResult(resolvedLedger.branchId, {
                        headMesId: epHeadMesId,
                        currentTick: epCurrentTick,
                    }),
                    { readOnly: episodicCfg.recordRecall !== true },
                );

                const joinerReserve = usedEpisodicTokens > 0 ? 2 : 0;
                const effectiveLoreBudget = Math.max(40, totalBudget - usedEpisodicTokens - joinerReserve);
                const maybeBorrowEpisodic = async basePayload => {
                    if (
                        !effectiveHasStaticVaults
                        || episodicRes.gatedOut
                        || usedEpisodicTokens <= 0
                        || isPhaticSmallTalkTurn(effectiveLatestTurnText)
                    ) {
                        return episodicRes;
                    }
                    const staticPrompt = basePayload.injectedPrompt || '';
                    const hasPinned = Number(basePayload.pinnedCount ?? 0) > 0;
                    const staticDynamicPrompt = basePayload.dynamicPrompt !== undefined
                        ? (basePayload.dynamicPrompt || '')
                        : (hasPinned ? '' : staticPrompt);
                    const staticUsed = staticPrompt ? estimateTokens(staticPrompt) : 0;
                    const pinnedTok = Math.max(0, Number(basePayload.pinnedTokenEstimate ?? 0));
                    const staticDynUsed = hasPinned && basePayload.dynamicPrompt !== undefined
                        ? (staticDynamicPrompt ? estimateTokens(staticDynamicPrompt) : 0)
                        : Math.max(0, staticUsed - pinnedTok);
                    if (staticDynUsed === 0 && !isDirectRecallOrQuestionTurn(effectiveLatestTurnText)) {
                        return episodicRes;
                    }
                    const joinerReserveForBorrow = (staticDynUsed > 0 || (hasPinned && staticPrompt !== '')) ? 2 : 0;
                    const epBudgetBorrowed = Math.min(totalBudget, totalBudget - staticDynUsed - joinerReserveForBorrow);
                    if (epBudgetBorrowed < episodicBudget + 40) {
                        return episodicRes;
                    }
                    const borrowedMaxEdges = episodicCfg.maxEdges !== undefined
                        ? epMaxEdges
                        : Math.min(20, Math.max(8, Math.floor(epBudgetBorrowed / 45)));
                    const ep2 = await withExistingLedger(
                        req,
                        episodicCfg,
                        ({ ledger, resolved: resolvedLedger }) => ledger.queryEpisodicMemory({
                            branchId: resolvedLedger.branchId,
                            headMesId: epHeadMesId,
                            currentTick: epCurrentTick,
                            activeSwipes: epActiveSwipes,
                            queryText: queryArgs.queryText,
                            latestTurnText: typeof req.body?.latestTurnText === 'string' ? req.body.latestTurnText : undefined,
                            priorContextText: queryArgs.priorContextText,
                            hasStaticVaults: effectiveHasStaticVaults,
                            activeCharacter: queryArgs.activeCharacter,
                            activeCharacterAliases: resolvedAliases,
                            characterMode: queryArgs.characterMode,
                            presentCharacters: resolvedPresentCharacters,
                            knowerContextText: effectiveKnowerContextText,
                            tokenBudget: epBudgetBorrowed,
                            maxEdges: borrowedMaxEdges,
                            minSalience: epMinSalience,
                            includeOpenThreads: episodicCfg.includeOpenThreads !== false,
                            // Conservative & lock-light: Pass 1 already bumped recall_count when recordRecall is true.
                            recordRecall: false,
                            queryVec: epQueryVec,
                            queryEmbedderId: epQueryEmbedderId,
                            queryCalibrateCosine: epQueryCalibrateCosine,
                        }),
                        () => null,
                        { readOnly: true },
                    );
                    if (!ep2 || ep2.gatedOut) return episodicRes;
                    const ep2Tokens = ep2.injectedPrompt ? estimateTokens(ep2.injectedPrompt) : 0;
                    if (ep2Tokens > epBudgetBorrowed || ep2Tokens < usedEpisodicTokens) {
                        return episodicRes;
                    }
                    return ep2;
                };
                return {
                    episodicRes,
                    effectiveLoreBudget,
                    ledgerExcludeDirectorKeys,
                    effectiveWorldDirector: !deferDirector,
                    precomputedQueryVec: epQueryVec,
                    precomputedQueryEmbedderId: epQueryEmbedderId,
                    precomputedQueryText: epQueryTextEmbedded,
                    maybeBorrowEpisodic,
                };
            };

            const mergeEpisodicIntoQueryPayload = (basePayload, episodicRes) => {
                const staticPrompt = basePayload.injectedPrompt || '';
                const episodicPrompt = episodicRes.injectedPrompt || '';
                const hasPinned = Number(basePayload.pinnedCount ?? 0) > 0;
                const staticDynamicPrompt = basePayload.dynamicPrompt !== undefined
                    ? (basePayload.dynamicPrompt || '')
                    : (hasPinned ? '' : staticPrompt);
                const pinnedPrompt = hasPinned ? (basePayload.pinnedPrompt || '') : '';
                const mergedPrompt = hasPinned
                    ? [staticPrompt, episodicPrompt].filter(Boolean).join('\n\n')
                    : clampMergedPromptToTokenBudget(staticPrompt, episodicPrompt, queryArgs.tokenBudget);
                const mergedDynamicPrompt = hasPinned
                    ? clampMergedPromptToTokenBudget(staticDynamicPrompt, episodicPrompt, queryArgs.tokenBudget)
                    : mergedPrompt;
                const mergedTokenEstimate = mergedPrompt ? estimateTokens(mergedPrompt) : 0;
                const mergedGatedOut = Boolean(basePayload.gatedOut) && Boolean(episodicRes.gatedOut);
                return {
                    ...basePayload,
                    injectedPrompt: mergedPrompt,
                    pinnedPrompt,
                    dynamicPrompt: mergedDynamicPrompt,
                    tokenEstimate: mergedTokenEstimate,
                    gatedOut: mergedGatedOut,
                    episodicHits: episodicRes.hits,
                    episodicTokenEstimate: episodicRes.tokenEstimate,
                    episodicTelemetry: episodicRes.telemetry,
                };
            };

            if (req.body?.tiers === undefined) {
                const payload = await withVaultIndex(
                    req,
                    {
                        vaultId: req.body?.vaultId,
                        externalPath: req.body?.externalPath,
                        ...extractEmbedderPayload(req.body),
                        requireEmbeddings: !isEphemeralDbDriver,
                    },
                    async ({ idx, resolved }) => {
                        let effectiveBudget = queryArgs.tokenBudget;
                        let effectiveWorldDirector = queryArgs.enableWorldDirector;
                        let episodicRes = null;
                        let maybeBorrowEpisodic = null;
                        let combinedExcludeDirectorPageIds = callerExcludeDirectorPageIds;
                        let precomputedVecArgs = {};
                        if (episodicCfg) {
                            const epRun = await runUnifiedEpisodic([idx]);
                            episodicRes = epRun.episodicRes;
                            maybeBorrowEpisodic = epRun.maybeBorrowEpisodic;
                            effectiveBudget = epRun.effectiveLoreBudget;
                            effectiveWorldDirector = epRun.effectiveWorldDirector;
                            if (epRun.ledgerExcludeDirectorKeys.length > 0) {
                                combinedExcludeDirectorPageIds = [
                                    ...callerExcludeDirectorPageIds,
                                    ...epRun.ledgerExcludeDirectorKeys,
                                ];
                            }
                            if (epRun.precomputedQueryVec) {
                                precomputedVecArgs = {
                                    precomputedQueryVec: epRun.precomputedQueryVec,
                                    precomputedQueryEmbedderId: epRun.precomputedQueryEmbedderId,
                                    precomputedQueryText: epRun.precomputedQueryText,
                                };
                            }
                        }
                        const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                        const meta = await readVaultMeta(metaPath);
                        const result = await idx.queryVault({
                            ...queryArgs,
                            ...precomputedVecArgs,
                            enableWorldDirector: effectiveWorldDirector,
                            excludeDirectorPageIds: combinedExcludeDirectorPageIds,
                            requireEmbeddings: !isEphemeralDbDriver,
                            tokenBudget: effectiveBudget,
                            disabledRelPaths: meta.disabledRelPaths,
                            pinnedRelPaths: meta.pinnedRelPaths,
                            unpinnedRelPaths: meta.unpinnedRelPaths,
                        });
                        const relByPageId = new Map(
                            idx.db.prepare('SELECT page_id, rel_path FROM pages').all().map(r => [r.page_id, r.rel_path]),
                        );
                        const hits = Array.isArray(result.hits)
                            ? result.hits.map(hit => ({ ...hit, relPath: relByPageId.get(hit.pageId) ?? '' }))
                            : [];
                        const basePayload = {
                            ok: true,
                            vaultId: resolved.vaultId,
                            ...result,
                            directorHook: result?.directorHook ?? null,
                            hits,
                        };
                        const finalEpisodicRes = maybeBorrowEpisodic ? await maybeBorrowEpisodic(basePayload) : episodicRes;
                        return finalEpisodicRes ? mergeEpisodicIntoQueryPayload(basePayload, finalEpisodicRes) : basePayload;
                    },
                );
                return res.json(payload);
            }

            if (!Array.isArray(req.body.tiers)) {
                return res.status(400).json({ ok: false, error: 'tiers must be an array when provided.' });
            }

            if (req.body.tiers.length === 0) {
                const allowLocal = Boolean(RUNTIME_CAPABILITIES.localKestrel ?? RUNTIME_CAPABILITIES.localTransformers);
                let effectiveEmbedderMode = allowLocal ? 'kestrel' : 'lexical';
                try {
                    effectiveEmbedderMode = normalizeEmbedderMode(req.body?.embedderMode);
                } catch {
                    // Preserve empty-tier early-exit tolerance for unknown embedderMode strings.
                }
                const baseEmptyPayload = {
                    ok: true,
                    vaultIds: [],
                    tiers: [],
                    injectedPrompt: '',
                    pinnedPrompt: '',
                    dynamicPrompt: '',
                    hits: [],
                    neighborSummaries: [],
                    directorHook: null,
                    tokenEstimate: 0,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    latencyMs: 0,
                    gatedOut: true,
                    telemetry: {
                        topBm25: 0,
                        topCosine: 0,
                        gazetteerHits: 0,
                        effectiveEmbedderMode,
                        embedderFallbackReason: null,
                        pinnedCount: 0,
                        pinnedTokenEstimate: 0,
                        directorHook: null,
                        ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
                    },
                };
                if (episodicCfg) {
                    const { episodicRes } = await runUnifiedEpisodic([], { hasStaticVaults: false });
                    return res.json(mergeEpisodicIntoQueryPayload(baseEmptyPayload, episodicRes));
                }
                return res.json(baseEmptyPayload);
            }

            const payload = await withResolvedTierIndexes(
                req,
                req.body.tiers,
                async activeTiers => {
                    let effectiveBudget = queryArgs.tokenBudget;
                    let effectiveWorldDirector = queryArgs.enableWorldDirector;
                    let episodicRes = null;
                    let maybeBorrowEpisodic = null;
                    let combinedExcludeDirectorPageIds = callerExcludeDirectorPageIds;
                    let precomputedVecArgs = {};
                    if (episodicCfg) {
                        const epRun = await runUnifiedEpisodic(activeTiers.map(t => t.index), {
                            hasStaticVaults: activeTiers.length > 0,
                        });
                        episodicRes = epRun.episodicRes;
                        maybeBorrowEpisodic = epRun.maybeBorrowEpisodic;
                        effectiveBudget = epRun.effectiveLoreBudget;
                        effectiveWorldDirector = epRun.effectiveWorldDirector;
                        if (epRun.ledgerExcludeDirectorKeys.length > 0) {
                            combinedExcludeDirectorPageIds = [
                                ...callerExcludeDirectorPageIds,
                                ...epRun.ledgerExcludeDirectorKeys,
                            ];
                        }
                        if (epRun.precomputedQueryVec) {
                            precomputedVecArgs = {
                                precomputedQueryVec: epRun.precomputedQueryVec,
                                precomputedQueryEmbedderId: epRun.precomputedQueryEmbedderId,
                                precomputedQueryText: epRun.precomputedQueryText,
                            };
                        }
                    }
                    const result = await queryVaultsUnified({
                        tiers: activeTiers,
                        ...queryArgs,
                        ...precomputedVecArgs,
                        enableWorldDirector: effectiveWorldDirector,
                        excludeDirectorPageIds: combinedExcludeDirectorPageIds,
                        requireEmbeddings: !isEphemeralDbDriver,
                        tokenBudget: effectiveBudget,
                    });
                    const relByTierAndPage = new Map();
                    for (const tier of activeTiers) {
                        const rows = tier.index.db.prepare('SELECT page_id, rel_path FROM pages').all();
                        for (const row of rows) {
                            relByTierAndPage.set(`${tier.vaultId}::${row.page_id}`, row.rel_path);
                        }
                    }
                    const hits = Array.isArray(result.hits)
                        ? result.hits.map(hit => ({
                            ...hit,
                            relPath: relByTierAndPage.get(`${hit.vaultId}::${hit.pageId}`) ?? '',
                        }))
                        : [];
                    const basePayload = {
                        ok: true,
                        vaultIds: activeTiers.map(t => t.vaultId),
                        tiers: activeTiers.map(t => ({ tier: t.tier, vaultId: t.vaultId })),
                        ...result,
                        directorHook: result?.directorHook ?? null,
                        hits,
                    };
                    const finalEpisodicRes = maybeBorrowEpisodic ? await maybeBorrowEpisodic(basePayload) : episodicRes;
                    return finalEpisodicRes ? mergeEpisodicIntoQueryPayload(basePayload, finalEpisodicRes) : basePayload;
                },
                { requireEmbeddings: !isEphemeralDbDriver },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/agent/read-page', async (req, res) => {
        try {
            const rawTarget = req.body?.target;
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                return res.status(400).json({ ok: false, error: 'target must be a non-empty string.' });
            }
            const heading = parseOptionalStringArg(req.body?.heading, 'heading');
            const tokenBudget = parseOptionalPositiveNumberArg(req.body?.tokenBudget, 'tokenBudget', {
                defaultVal: 600,
                min: 80,
                max: 2500,
            });
            const activeCharacter = parseOptionalStringArg(req.body?.activeCharacter, 'activeCharacter');
            const characterMode = parseOptionalCharacterMode(req.body?.characterMode);
            const knowerContextText = parseOptionalStringArg(req.body?.knowerContextText, 'knowerContextText');
            const rawTiers = parseAgentTiersInput(req.body);

            if (rawTiers.length === 0) {
                return res.json({ ok: true, found: false });
            }

            const result = await withResolvedTierIndexes(req, rawTiers, activeTiers => readVaultPageUnified({
                tiers: activeTiers,
                target: rawTarget,
                heading,
                activeCharacter,
                characterMode,
                knowerContextText,
                tokenBudget,
            }), { requireEmbeddings: false });
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/agent/neighbors', async (req, res) => {
        try {
            const rawTarget = req.body?.target;
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                return res.status(400).json({ ok: false, error: 'target must be a non-empty string.' });
            }
            let direction = 'both';
            if (req.body?.direction !== undefined) {
                if (typeof req.body.direction !== 'string') {
                    return res.status(400).json({ ok: false, error: "direction must be 'both', 'outgoing', 'backlinks', or 'incoming'." });
                }
                const normDir = req.body.direction.trim().toLowerCase();
                if (normDir !== 'both' && normDir !== 'outgoing' && normDir !== 'backlinks' && normDir !== 'incoming') {
                    return res.status(400).json({ ok: false, error: `Invalid direction '${req.body.direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.` });
                }
                direction = normDir;
            }
            const relationType = parseOptionalStringArg(req.body?.relationType, 'relationType');
            const limit = parseOptionalPositiveNumberArg(req.body?.limit, 'limit', {
                defaultVal: 25,
                min: 1,
                max: 100,
            });
            const activeCharacter = parseOptionalStringArg(req.body?.activeCharacter, 'activeCharacter');
            const characterMode = parseOptionalCharacterMode(req.body?.characterMode);
            const knowerContextText = parseOptionalStringArg(req.body?.knowerContextText, 'knowerContextText');
            const rawTiers = parseAgentTiersInput(req.body);

            if (rawTiers.length === 0) {
                return res.json({ ok: true, found: false });
            }

            const result = await withResolvedTierIndexes(req, rawTiers, activeTiers => queryVaultNeighborsUnified({
                tiers: activeTiers,
                target: rawTarget,
                direction,
                relationType,
                activeCharacter,
                characterMode,
                knowerContextText,
                limit,
            }), { requireEmbeddings: false });
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

}

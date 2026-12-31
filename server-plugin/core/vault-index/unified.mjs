/**
 * RavenVault multi-tier unified vault query, page reader, and neighbor explorer.
 */
import path from 'node:path';
import { isEphemeralDbDriver } from '../db-driver.mjs';
import {
    COMPACT_MAX_BUDGET_TOKENS,
    COMPACT_MODE,
    hashCompactSourceBody,
} from '../lore-compactor.mjs';
import { estimateTokens, normalizeLookupKey, normalizePredicate } from '../markdown-parser.mjs';
import { hasCompactProjectionsTable } from './schema.mjs';
import {
    buildSafeFts5Query,
    CROSS_TURN_FOLLOWUP_RE,
    CROSS_TURN_NON_EN_FOLLOWUP_RE,
    escapeStMacros,
    EXPLICIT_ALIAS_RRF_FLOOR_RATIO,
    extractSearchTerms,
    MAX_PRIOR_CARRYOVER_PAGES,
    normalizeKnowerKey,
    normalizeRelPathSet,
    normExactTarget,
    normRelPathTarget,
    PASS_RRF_FLOOR_RATIO,
    PASS1_MAX_SKIPS,
    PASS1_MIN_REMAINING_TOKENS,
    PASS2_SNIPPET_MAX_TOKENS,
    PASS2_TAIL_NEIGHBOR_MIN_HIT_ORDER,
    PASS2_TAIL_NEIGHBOR_MIN_QUERY_SCORE,
    PRIOR_CARRYOVER_WEIGHT,
    PRIOR_CONTEXT_CARRYOVER_TAIL_CHARS,
    TIER_PRECEDENCE,
    WORLD_DIRECTOR_MAX_TOKENS,
    WORLD_DIRECTOR_MIN_HEADROOM_TOKENS,
} from './constants.mjs';
import {
    _buildFittedDirectorHookBlock,
    _buildUnambiguousAliasMap,
    _collectPageCanonicalTargetKeys,
    _collectUnambiguousKnowerTermsFromSnapshots,
    _createDirectorExclusionChecker,
    _isConstantHubNeighborEligible,
    analyzeQueryCasing,
    applyDialogueDenseCosineDamping,
    applyHierarchicalEntityLeadSmoothing,
    blendFullAndClauseCosine,
    buildUnspacedScriptCorpusStats,
    buildVaultSnapshot,
    clampPromptToBudget,
    collectGazetteerCandidates,
    collectMatchedGazetteerPageIds,
    collectMatchedContentTerms,
    computeHybridSectionRrfBaseScore,
    computeNeighborQueryScore,
    computeSmallVaultBm25Plus,
    computeSoftDfDamping,
    computeStructuralRrfMultiplier,
    computeTargetDegreeDampedPpr,
    countNonOverlappingContentSpans,
    countTermMatches,
    createEntityAnchorChecker,
    createFilteredDfCounter,
    embedQueryWithSubClauses,
    extractLongTurnQueryWindows,
    extractQuerySubClauses,
    filterActiveTerms,
    filterAllowedPagesFromSnapshot,
    filterScriptUbiquitousUnspacedTerms,
    findLastGazetteerMatchOffset,
    getHeadingDepthMultiplier,
    hasMatchedCodeIdentifierInSections,
    hasUnboundCrossTurnReference,
    isDialogueTranscriptSubSection,
    isDirectorEntityType,
    isDirectRecallOrQuestionTurn,
    isExcludedEmptyStub,
    isKnowerTermInLatest,
    isLowValueSubSectionStub,
    isPhaticSmallTalkTurn,
    isPureHiraganaContentTerms,
    matchesGazetteerTerm,
    orderPass3ByMarginalCoverage,
    passesHighBudgetUnanchoredTailGate,
    passesLatinBodyOnlyLexicalFloor,
    passesZeroNoiseGate,
    renderFormattedPrompt,
    resolveCanonicalIdentityFromSnapshot,
    resolveSectionEntityKey,
    satisfiesSelectiveSecondaryGate,
    selectPass1HitsWithMmr,
    shouldStopAtTailRrfCliff,
    shouldUseSubClauseEmbedding,
    trimNeighborSummarySnippet,
    trimSingleHitToBudget,
} from './formatting.mjs';

function _normalizeAndSortTiers(tiers = []) {
    const rawTiers = Array.isArray(tiers) ? tiers : [];
    const sortedInput = rawTiers
        .map((entry, origIdx) => ({ entry, origIdx }))
        .filter(({ entry }) => Boolean(entry && entry.index))
        .sort((a, b) => {
            const precDiff = (TIER_PRECEDENCE[b.entry.tier] ?? 0) - (TIER_PRECEDENCE[a.entry.tier] ?? 0);
            if (precDiff !== 0) return precDiff;
            return a.origIdx - b.origIdx;
        });

    const seenDbPaths = new Set();
    const dedupedTiers = [];
    for (const { entry } of sortedInput) {
        const rawEntryDb = String(entry.index.dbPath ?? '').trim();
        const dedupeKey = rawEntryDb === ':memory:' ? entry.index : path.resolve(rawEntryDb);
        if (seenDbPaths.has(dedupeKey)) continue;
        seenDbPaths.add(dedupeKey);
        dedupedTiers.push({
            tier: entry.tier,
            vaultId: String(entry.vaultId ?? ''),
            index: entry.index,
            disabledSet: normalizeRelPathSet(entry.disabledRelPaths ?? null),
            pinnedSet: normalizeRelPathSet(entry.pinnedRelPaths ?? null),
            unpinnedSet: normalizeRelPathSet(entry.unpinnedRelPaths ?? null),
        });
    }
    return dedupedTiers;
}

function _resolveIdentityAcrossTiers(tierStates, rawName) {
    const baseKey = normalizeKnowerKey(rawName) || normalizeLookupKey(rawName);
    const keys = new Set([baseKey].filter(Boolean));
    const matchedQPageIds = new Set();
    const matchedPages = [];
    const canonicalTitleKeys = new Set();
    if (!baseKey || tierStates.length === 0) {
        return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
    }

    // Pass 1: Strict 4-tier precedence resolution on each tier's immutable snapshot.
    const pass1Results = tierStates.map(ts =>
        resolveCanonicalIdentityFromSnapshot(ts.snap, rawName),
    );

    let minMatchedTier = null;
    let minAmbiguousTier = null;
    for (const r of pass1Results) {
        if (r.matchTier !== null && (minMatchedTier === null || r.matchTier < minMatchedTier)) {
            minMatchedTier = r.matchTier;
        }
        if (
            r.ambiguousMatch &&
            r.ambiguousMatchTier !== null &&
            (minAmbiguousTier === null || r.ambiguousMatchTier < minAmbiguousTier)
        ) {
            minAmbiguousTier = r.ambiguousMatchTier;
        }
    }

    // Fail closed if no tier matched OR any tier was ambiguous at an equal-or-higher precedence tier.
    if (minMatchedTier === null || (minAmbiguousTier !== null && minAmbiguousTier <= minMatchedTier)) {
        return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
    }

    // Verify cross-tier entity consistency among winning-tier (`minMatchedTier`) matches:
    // disagreeing non-empty `title_key`s ALWAYS represent distinct entities even if filename-derived
    // `page_id`s collide (e.g. `vane.md` titled "Captain Vane" vs `vane.md` titled "Dockhand Vane").
    const winningClusters = [];
    for (const r of pass1Results) {
        if (r.matchTier !== minMatchedTier || r.matchedPageIds.length !== 1) continue;
        const tk = r.matchedTitleKeys[0] || '';
        const pid = r.matchedPageIds[0] || '';
        const existingCluster = winningClusters.find(c => {
            if (tk && c.titleKeys.size > 0) {
                return c.titleKeys.has(tk);
            }
            return Boolean(pid && c.pageIds.has(pid));
        });
        if (existingCluster) {
            if (tk) existingCluster.titleKeys.add(tk);
            if (pid) existingCluster.pageIds.add(pid);
        } else {
            winningClusters.push({
                titleKeys: new Set(tk ? [tk] : []),
                pageIds: new Set(pid ? [pid] : []),
            });
        }
    }
    if (winningClusters.length > 1) {
        return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
    }
    const winCluster = winningClusters[0] ?? { titleKeys: new Set(), pageIds: new Set() };

    const crossTierBridges = [];
    const seenMatchedQIds = new Set();
    const recordMatch = (ts, res) => {
        for (const k of res.keys) {
            if (k) keys.add(k);
        }
        for (const tk of res.matchedTitleKeys) {
            if (tk) canonicalTitleKeys.add(tk);
        }
        for (const pid of res.matchedPageIds) {
            const qId = `${ts.tIdx}::${pid}`;
            matchedQPageIds.add(qId);
            if (!seenMatchedQIds.has(qId)) {
                seenMatchedQIds.add(qId);
                const pageObj = ts.allById.get(pid);
                if (pageObj) matchedPages.push(pageObj);
            }
        }
    };

    for (let i = 0; i < tierStates.length; i++) {
        const ts = tierStates[i];
        const res = pass1Results[i];
        if (res.matchTier === null || res.matchedPageIds.length !== 1) continue;
        const candTk = res.matchedTitleKeys[0] || '';
        const candPid = res.matchedPageIds[0] || '';
        if (res.matchTier > minMatchedTier) {
            // Only accept a lower-precedence tier match when it refers to the same canonical entity
            // without conflicting non-empty `title_key`.
            const sharesCanonical = (candTk && winCluster.titleKeys.size > 0)
                ? winCluster.titleKeys.has(candTk)
                : Boolean(candPid && winCluster.pageIds.has(candPid));
            if (!sharesCanonical) continue;
        }
        recordMatch(ts, res);
        for (const bridgeKey of res.canonicalBridgeKeys) {
            if (bridgeKey) {
                crossTierBridges.push({
                    sourceTierIdx: i,
                    sourceTitleKey: candTk,
                    bridgeKey,
                });
            }
        }
    }

    // Pass 2: Non-transitive canonical bridging strictly to OTHER tiers (`j !== sourceTierIdx`)
    // using Tiers 1-3 only (`allowAliasTier: false`) — never re-querying source tier, never 3rd hop!
    // Reject any bridged candidate whose non-empty `title_key` disagrees with `sourceTitleKey`
    // so colliding filename-derived `page_id`s (`vane.md` -> `'vane'`) never leak cross-tier secrets.
    if (tierStates.length > 1 && crossTierBridges.length > 0) {
        const seenBridge = new Set();
        for (const { sourceTierIdx, sourceTitleKey, bridgeKey } of crossTierBridges) {
            for (let j = 0; j < tierStates.length; j++) {
                if (j === sourceTierIdx) continue;
                const dedupe = `${j}::${sourceTitleKey}::${bridgeKey}`;
                if (seenBridge.has(dedupe)) continue;
                seenBridge.add(dedupe);
                const bridged = resolveCanonicalIdentityFromSnapshot(
                    tierStates[j].snap,
                    bridgeKey,
                    { allowAliasTier: false },
                );
                if (bridged.matchedPageIds.length === 1) {
                    const bridgedTitleKey = bridged.matchedTitleKeys[0] || '';
                    if (sourceTitleKey && bridgedTitleKey && sourceTitleKey !== bridgedTitleKey) {
                        continue;
                    }
                    recordMatch(tierStates[j], bridged);
                }
            }
        }
    }

    return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
}

function _filterTierIdentityKeysForConflicts(activeIdentityKeys, canonicalTitleKeys, tierSnap, allTierSnaps = null) {
    if (!canonicalTitleKeys || canonicalTitleKeys.size === 0 || !tierSnap) {
        return activeIdentityKeys;
    }
    const filtered = [];
    for (const k of activeIdentityKeys) {
        if (!k) continue;
        if (canonicalTitleKeys.has(k)) {
            filtered.push(k);
            continue;
        }
        const tierOwners = tierSnap.claimedKeyOwners.get(k);
        let matchedTierConflict = false;
        let matchedTierSameEntity = false;
        if (tierOwners) {
            for (let i = 0; i < tierOwners.length; i++) {
                const pTk = tierOwners[i].titleKey || '';
                if (pTk && !canonicalTitleKeys.has(pTk)) {
                    matchedTierConflict = true;
                    break;
                }
                matchedTierSameEntity = true;
            }
        }
        // Fail closed if ANY distinct entity in this tier claims `k` (via pageId, relPath/stem, titleKey, OR aliases).
        if (matchedTierConflict) {
            continue;
        }
        // Also fail closed when this tier has no same-entity page claiming `k` (e.g. a chat-tier secret vault
        // with no character card) while a distinct entity in another active tier claims `k`.
        if (!matchedTierSameEntity && Array.isArray(allTierSnaps) && allTierSnaps.length > 1) {
            let matchedCrossTierConflict = false;
            for (let s = 0; s < allTierSnaps.length && !matchedCrossTierConflict; s++) {
                const otherSnap = allTierSnaps[s];
                if (otherSnap === tierSnap) continue;
                const otherOwners = otherSnap.claimedKeyOwners.get(k);
                if (!otherOwners) continue;
                for (let i = 0; i < otherOwners.length; i++) {
                    const pTk = otherOwners[i].titleKey || '';
                    if (pTk && !canonicalTitleKeys.has(pTk)) {
                        matchedCrossTierConflict = true;
                        break;
                    }
                }
            }
            if (matchedCrossTierConflict) {
                continue;
            }
        }
        filtered.push(k);
    }
    return filtered;
}

async function _loadUnifiedTiersAndVisibility({
    dedupedTiers,
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = undefined,
    fallbackKnowerText = '',
    requireEmbeddings = true,
    tags = null,
    excludeTags = null,
    entityTypes = null,
}) {
    for (const tierEntry of dedupedTiers) {
        if (tierEntry.index._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        await tierEntry.index.open();
        await tierEntry.index.ensureFresh({ requireEmbeddings });
        if (tierEntry.index._closed || !tierEntry.index.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    // Capture immutable per-tier snapshots synchronously before any post-freshness `await`.
    const tierStates = dedupedTiers.map((tierEntry, tIdx) => {
        const snap = typeof tierEntry.index._getVaultSnapshot === 'function'
            ? tierEntry.index._getVaultSnapshot()
            : buildVaultSnapshot(tierEntry.index.db);
        return {
            tIdx,
            tierEntry,
            snap,
            allPages: snap.pages,
            allById: snap.byPageId,
            allowedPages: [],
            allowedPageIds: new Set(),
            allowedById: new Map(),
        };
    });

    const activeIdentityRes = _resolveIdentityAcrossTiers(tierStates, activeCharacter);
    const activeIdentityKeys = activeIdentityRes.keys;
    const activeCanonicalTitleKeys = activeIdentityRes.canonicalTitleKeys;
    const activeCharQPageIds = activeIdentityRes.matchedQPageIds;

    const allTierSnaps = tierStates.map(t => t.snap);

    const rawKnowerText = typeof knowerContextText === 'string'
        ? knowerContextText
        : String(fallbackKnowerText || '');
    const rawLatestNorm = rawKnowerText
        .normalize('NFC')
        .replace(/[’']/g, "'");

    const rawKnowerPresenceCache = characterMode === 'world_narrator' ? new Map() : null;
    const isRawKnowerPresentInLatest = rawKnower => {
        const keyStr = String(rawKnower ?? '');
        if (rawKnowerPresenceCache.has(keyStr)) {
            return rawKnowerPresenceCache.get(keyStr);
        }
        const k = normalizeLookupKey(rawKnower);
        if (!k) {
            rawKnowerPresenceCache.set(keyStr, false);
            return false;
        }
        const knowerTerms = [rawKnower];
        const res = _resolveIdentityAcrossTiers(tierStates, rawKnower);
        for (const qId of res.matchedQPageIds) {
            const sepIdx = qId.indexOf('::');
            const tIdx = Number(qId.slice(0, sepIdx));
            const pid = qId.slice(sepIdx + 2);
            const knowerPage = tierStates[tIdx]?.allById.get(pid);
            if (knowerPage) {
                knowerTerms.push(
                    ..._collectUnambiguousKnowerTermsFromSnapshots(knowerPage, tIdx, allTierSnaps),
                );
            }
        }
        const present = isKnowerTermInLatest(knowerTerms, rawLatestNorm);
        rawKnowerPresenceCache.set(keyStr, present);
        return present;
    };

    // Filter each tier in descending precedence order (`Chat > Character/Group > Global`)
    // over exact DB 4NF junction keys and enforce `title_key` override precedence across tiers
    // (with muted-override fallback).
    // Titles containing `#` use exact title shadowing so `"Chain-Locker #14"` never shadows `"Chain-Locker"`.
    const seenTitleKeys = new Set();
    const allAllowedPageRecs = [];

    for (const ts of tierStates) {
        const tierIdentityKeys = _filterTierIdentityKeysForConflicts(
            activeIdentityKeys,
            activeCanonicalTitleKeys,
            ts.snap,
            allTierSnaps,
        );
        const baseAllowedIds = filterAllowedPagesFromSnapshot(ts.snap, {
            characterMode,
            activeIdentityKeys: tierIdentityKeys,
            requiredTags: tags,
            excludedTags: excludeTags,
            entityTypes,
            disabledRelPaths: ts.tierEntry.disabledSet,
        });

        for (let i = 0; i < ts.allPages.length; i++) {
            const page = ts.allPages[i];
            const shadowKey = _shadowTitleKey(page);
            if (shadowKey && seenTitleKeys.has(shadowKey)) {
                continue;
            }
            let allowed = baseAllowedIds.has(page.pageId);
            if (allowed && page.visibility === 'secret' && characterMode === 'world_narrator') {
                allowed = page.knownBy.some(isRawKnowerPresentInLatest);
            }

            if (allowed) {
                const qPageId = `${ts.tIdx}::${page.pageId}`;
                const pageRec = {
                    qPageId,
                    tIdx: ts.tIdx,
                    tierEntry: ts.tierEntry,
                    page,
                };
                ts.allowedPages.push(pageRec);
                ts.allowedPageIds.add(page.pageId);
                ts.allowedById.set(page.pageId, pageRec);
                allAllowedPageRecs.push(pageRec);
            }
        }

        // Register surviving shadow keys AFTER filtering this tier so same-tier duplicate titles stay intact.
        for (const pageRec of ts.allowedPages) {
            const shadowKey = _shadowTitleKey(pageRec.page);
            if (shadowKey) {
                seenTitleKeys.add(shadowKey);
            }
        }
    }

    // Build cross-tier lookup map in descending tier precedence:
    // non-`#` titleKey/relPath and exact `#` titles first, then `#`-truncated fallback, then aliases & pageId.
    const unifiedByLookupKey = new Map();
    for (const ts of tierStates) {
        for (const pageRec of ts.allowedPages) {
            const { page } = pageRec;
            const titleHasHash = String(page.title ?? '').includes('#');
            if (!titleHasHash && page.titleKey && !unifiedByLookupKey.has(page.titleKey)) {
                unifiedByLookupKey.set(page.titleKey, pageRec);
            } else if (titleHasHash) {
                const exactTitleKey = normExactTarget(page.title);
                if (exactTitleKey && !unifiedByLookupKey.has(exactTitleKey)) {
                    unifiedByLookupKey.set(exactTitleKey, pageRec);
                }
            }
            const relKey = normalizeLookupKey(page.relPath);
            if (relKey && !String(page.relPath ?? '').includes('#') && !unifiedByLookupKey.has(relKey)) {
                unifiedByLookupKey.set(relKey, pageRec);
            }
        }
    }
    for (const ts of tierStates) {
        for (const pageRec of ts.allowedPages) {
            const { page } = pageRec;
            if (page.titleKey && !unifiedByLookupKey.has(page.titleKey)) {
                unifiedByLookupKey.set(page.titleKey, pageRec);
            }
            const relKey = normalizeLookupKey(page.relPath);
            if (relKey && !unifiedByLookupKey.has(relKey)) {
                unifiedByLookupKey.set(relKey, pageRec);
            }
        }
    }
    for (const ts of tierStates) {
        for (const pageRec of ts.allowedPages) {
            const { page } = pageRec;
            for (const alias of page.aliases) {
                const k = normalizeLookupKey(alias);
                if (k && !unifiedByLookupKey.has(k)) unifiedByLookupKey.set(k, pageRec);
            }
            const idKey = normalizeLookupKey(page.pageId);
            if (idKey && !unifiedByLookupKey.has(idKey)) unifiedByLookupKey.set(idKey, pageRec);
        }
    }

    return {
        tierStates,
        activeCharQPageIds,
        allAllowedPageRecs,
        unifiedByLookupKey,
    };
}

function _shadowTitleKey(page) {
    const title = String(page?.title ?? '');
    if (title.includes('#')) {
        return `exact:${normExactTarget(title)}`;
    }
    return page?.titleKey || normExactTarget(title);
}

function _lookupExactTargetInAllowed(allAllowedPageRecs, candidate, { allowTitleKeyFallback = true } = {}) {
    if (!candidate || allAllowedPageRecs.length === 0) return null;

    // 1. Exact `relPath` match (exact case, then case-insensitive; also `.md` suffix if omitted).
    const candRel = normRelPathTarget(candidate);
    if (candRel) {
        const candRelLower = candRel.toLowerCase();
        for (const rec of allAllowedPageRecs) {
            if (normRelPathTarget(rec.page.relPath) === candRel) return rec;
        }
        for (const rec of allAllowedPageRecs) {
            if (normRelPathTarget(rec.page.relPath).toLowerCase() === candRelLower) return rec;
        }
        if (!candRelLower.endsWith('.md')) {
            const candRelMd = `${candRel}.md`;
            const candRelMdLower = `${candRelLower}.md`;
            for (const rec of allAllowedPageRecs) {
                if (normRelPathTarget(rec.page.relPath) === candRelMd) return rec;
            }
            for (const rec of allAllowedPageRecs) {
                if (normRelPathTarget(rec.page.relPath).toLowerCase() === candRelMdLower) return rec;
            }
        }
    }

    // 2. Exact `pageId` match (exact case, then case-insensitive).
    const candIdLower = candidate.toLowerCase();
    for (const rec of allAllowedPageRecs) {
        if (rec.page.pageId === candidate) return rec;
    }
    for (const rec of allAllowedPageRecs) {
        if (rec.page.pageId.toLowerCase() === candIdLower) return rec;
    }

    // 3. Exact literal `title` match first; fallback to `titleKey === normalizeLookupKey(candidate)`
    //    only for non-`#` candidates against non-`#` titles (so `"Chain-Locker"` never matches `"Chain-Locker #14"`).
    const candExact = normExactTarget(candidate);
    for (const rec of allAllowedPageRecs) {
        if (normExactTarget(rec.page.title) === candExact) return rec;
    }
    if (!candidate.includes('#') && allowTitleKeyFallback) {
        const candLookup = normalizeLookupKey(candidate);
        if (candLookup) {
            for (const rec of allAllowedPageRecs) {
                if (!String(rec.page.title ?? '').includes('#') && rec.page.titleKey === candLookup) {
                    return rec;
                }
            }
        }
    }

    // 4. Exact literal `aliases` match.
    for (const rec of allAllowedPageRecs) {
        if (rec.page.aliases.some(a => normExactTarget(a) === candExact)) return rec;
    }

    // 5. Unambiguous normalized file-stem match.
    const candStem = normExactTarget(candidate.replace(/\.md$/i, ''));
    if (candStem) {
        const matches = allAllowedPageRecs.filter(
            rec => normExactTarget(path.posix.basename(rec.page.relPath, '.md')) === candStem,
        );
        if (matches.length === 1) return matches[0];
    }

    return null;
}

function _resolveAllowedTargetPage(allAllowedPageRecs, rawTarget) {
    const trimmed = String(rawTarget ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
    const pipeIdx = trimmed.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
    if (!withoutAlias) {
        return { pageRec: null, fragment: '' };
    }

    const directHit = _lookupExactTargetInAllowed(allAllowedPageRecs, withoutAlias, { allowTitleKeyFallback: true });
    if (directHit) {
        return { pageRec: directHit, fragment: '' };
    }

    if (withoutAlias.includes('#')) {
        for (const allowTitleKeyFallback of [false, true]) {
            let searchEnd = withoutAlias.length;
            while (searchEnd > 0) {
                const hashIdx = withoutAlias.lastIndexOf('#', searchEnd - 1);
                if (hashIdx < 0) break;
                const isNonDelimiterHash =
                    hashIdx === 0
                    || hashIdx === withoutAlias.length - 1
                    || withoutAlias[hashIdx + 1] === '#'
                    || /\s/.test(withoutAlias[hashIdx + 1])
                    || (/\s/.test(withoutAlias[hashIdx - 1]) && /^\d/.test(withoutAlias.slice(hashIdx + 1)));
                if (!isNonDelimiterHash) {
                    const baseTarget = withoutAlias.slice(0, hashIdx).trim();
                    const fragment = withoutAlias.slice(hashIdx + 1).trim();
                    if (baseTarget) {
                        const splitHit = _lookupExactTargetInAllowed(allAllowedPageRecs, baseTarget, { allowTitleKeyFallback });
                        if (splitHit) {
                            return { pageRec: splitHit, fragment };
                        }
                    }
                }
                searchEnd = hashIdx;
            }
        }
    }

    return { pageRec: null, fragment: '' };
}

function _truncateSectionBodyToBudget(rawBody, safeBudget) {
    const trimmed = String(rawBody ?? '').trim();
    if (estimateTokens(trimmed) <= safeBudget) return trimmed;
    const codePoints = Array.from(trimmed);
    let lo = 0;
    let hi = codePoints.length;
    let best = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = mid < codePoints.length
            ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
            : codePoints.join('');
        if (estimateTokens(candidate) <= safeBudget) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best || '...';
}

/**
 * Runs `<15ms` passive 4-Signal Hybrid Retrieval pooled across 1..N active vault tiers
 * (`Chat > Character/Group > Global`) inside ONE shared `tokenBudget` (`<= 800` default).
 */
export async function queryVaultsUnified({
    tiers = [],
    queryText = '',
    latestTurnText = '',
    priorContextText = '',
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = undefined,
    includeConstant = true,
    tokenBudget = 800,
    maxPrimarySections = undefined,
    expandHops = 1,
    rrfK = 60,
    tags = null,
    excludeTags = null,
    entityTypes = null,
    enableWorldDirector = false,
    excludeDirectorPageIds = [],
    enableCompactLore = false,
    requireEmbeddings = !isEphemeralDbDriver,
    precomputedQueryVec = null,
    precomputedQueryEmbedderId = '',
    precomputedQueryText = '',
} = {}) {
    const t0 = performance.now();

    const safeBudget = Number.isFinite(Number(tokenBudget)) && Number(tokenBudget) >= 40
        ? Math.floor(Number(tokenBudget))
        : 800;
    const defaultMaxPrimary = safeBudget > 800
        ? Math.min(18, 5 + Math.floor((safeBudget - 800) / 140))
        : 5;
    const hasExplicitMaxPrimary = Number.isFinite(Number(maxPrimarySections)) && Number(maxPrimarySections) >= 1;
    const safeMaxPrimary = hasExplicitMaxPrimary
        ? Math.floor(Number(maxPrimarySections))
        : defaultMaxPrimary;
    const safeExpandHops = Number.isFinite(Number(expandHops)) && Number(expandHops) > 0
        ? Math.floor(Number(expandHops))
        : 0;
    const safeRrfK = Number.isFinite(Number(rrfK)) && Number(rrfK) > 0
        ? Number(rrfK)
        : 60;
    const budgetScaledPrimary = safeMaxPrimary;
    const candidatePoolLimit = Math.max(40, budgetScaledPrimary * 4);
    const tierFtsSqlLimit = Math.max(160, candidatePoolLimit * 2);

    // 1. Validate, stably sort by descending tier precedence, and deduplicate by `index.dbPath`.
    const dedupedTiers = _normalizeAndSortTiers(tiers);

    const trimmedLatest = String(latestTurnText ?? '').normalize('NFC').trim();
    const rawLatest = trimmedLatest || String(queryText ?? '').normalize('NFC').trim();
    const rawPrior = trimmedLatest ? String(priorContextText ?? '').normalize('NFC').trim() : '';
    if (dedupedTiers.length === 0 || !rawLatest) {
        const firstEmbedder = dedupedTiers[0]?.index?.embedder ?? null;
        return {
            injectedPrompt: '',
            pinnedPrompt: '',
            dynamicPrompt: '',
            hits: [],
            neighborSummaries: [],
            tokenEstimate: 0,
            pinnedCount: 0,
            pinnedTokenEstimate: 0,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut: true,
            directorHook: null,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: firstEmbedder?.mode ?? 'lexical',
                embedderFallbackReason: firstEmbedder?.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                directorHook: null,
                ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
            },
        };
    }

    // 2. Open/sync tiers, resolve cross-tier activeCharacter + known_by, and apply tier precedence.
    const {
        tierStates,
        activeCharQPageIds,
        allAllowedPageRecs,
        unifiedByLookupKey,
    } = await _loadUnifiedTiersAndVisibility({
        dedupedTiers,
        activeCharacter,
        characterMode,
        knowerContextText,
        fallbackKnowerText: rawLatest,
        requireEmbeddings,
        tags,
        excludeTags,
        entityTypes,
    });

    if (allAllowedPageRecs.length === 0) {
        const firstEmbedder = dedupedTiers[0]?.index?.embedder ?? null;
        return {
            injectedPrompt: '',
            pinnedPrompt: '',
            dynamicPrompt: '',
            hits: [],
            neighborSummaries: [],
            tokenEstimate: 0,
            pinnedCount: 0,
            pinnedTokenEstimate: 0,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut: true,
            directorHook: null,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: firstEmbedder?.mode ?? 'lexical',
                embedderFallbackReason: firstEmbedder?.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                directorHook: null,
                ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
            },
        };
    }

    const anyTierHasUnspacedFts = tierStates.some(ts => Boolean(ts.tierEntry.index._hasUnspacedFts));
    const latestSearchTerms = extractSearchTerms(rawLatest, 160, {
        enableUnspacedSegmentation: anyTierHasUnspacedFts,
    });
    const rawLatestNormForAnchor = rawLatest.normalize('NFC').replace(/[’']/g, "'");
    const rawLatestAnchorCasing = analyzeQueryCasing(rawLatestNormForAnchor);
    let hasDirectLatestEntityAnchor = false;
    if (rawPrior && rawLatest.length <= 140) {
        for (let t = 0; t < tierStates.length && !hasDirectLatestEntityAnchor; t++) {
            const ts = tierStates[t];
            const anchorCands = collectGazetteerCandidates(ts.snap.gazetteerIndex, rawLatestNormForAnchor, {
                kind: 'page',
                allowShortHash: true,
                allowedPageIds: ts.allowedPageIds,
            });
            for (let i = 0; i < anchorCands.length; i++) {
                const entry = anchorCands[i];
                const page = entry.page;
                const qPageId = `${ts.tIdx}::${page.pageId}`;
                if (
                    ts.tierEntry.pinnedSet.has(page.relPath) ||
                    (page.isConstant && !ts.tierEntry.unpinnedSet.has(page.relPath)) ||
                    (characterMode === 'character' && activeCharQPageIds.has(qPageId)) ||
                    !satisfiesSelectiveSecondaryGate(page.selectiveLogic, page.secondaryKeys, rawLatestNormForAnchor)
                ) {
                    continue;
                }
                if (matchesGazetteerTerm(entry.term, rawLatestNormForAnchor, { queryCasing: rawLatestAnchorCasing })) {
                    hasDirectLatestEntityAnchor = true;
                    break;
                }
            }
        }
    }
    const latestContentSpanCount = countNonOverlappingContentSpans(latestSearchTerms);
    const isShortNonEnFollowup = rawLatest.length <= 72
        && latestContentSpanCount <= 7
        && CROSS_TURN_NON_EN_FOLLOWUP_RE.test(rawLatest);
    const needsPriorContext = Boolean(
        rawPrior &&
        rawLatest.length <= 140 &&
        !hasDirectLatestEntityAnchor &&
        !isPhaticSmallTalkTurn(rawLatest) &&
        latestSearchTerms.contentExpressions.length === latestSearchTerms.contentTerms.length &&
        (
            (latestContentSpanCount <= 3 && CROSS_TURN_FOLLOWUP_RE.test(rawLatest))
            || isShortNonEnFollowup
        ),
    );
    const cleanQuery = needsPriorContext
        ? `${rawPrior.slice(-280)}\n${rawLatest}`
        : rawLatest;

    // Load surviving sections from each tier's immutable snapshot keyed by `${tIdx}::${section_id}` and `${tIdx}::${page_id}`.
    const sectionsById = new Map();
    const sectionsByPage = new Map();
    const sectionsByTier = new Map();
    const sectionQualityById = new Map();

    for (const ts of tierStates) {
        const tierSecs = [];
        const snapSecs = ts.snap.sections;
        for (let i = 0; i < snapSecs.length; i++) {
            const sec = snapSecs[i];
            if (!ts.allowedPageIds.has(sec.page_id)) continue;
            const pageRec = ts.allowedById.get(sec.page_id);
            if (!pageRec) continue;
            const qPageId = pageRec.qPageId;
            const qSecId = `${ts.tIdx}::${sec.section_id}`;
            const secRec = {
                qSecId,
                qPageId,
                tIdx: ts.tIdx,
                tierEntry: ts.tierEntry,
                page: pageRec.page,
                sec,
            };
            sectionsById.set(qSecId, secRec);
            sectionQualityById.set(qSecId, ts.snap.sectionQualityById.get(sec.section_id));
            let list = sectionsByPage.get(qPageId);
            if (!list) {
                list = [];
                sectionsByPage.set(qPageId, list);
            }
            list.push(secRec);
            tierSecs.push(secRec);
        }
        sectionsByTier.set(ts.tIdx, tierSecs);
    }

    const totalAllowedPages = allAllowedPageRecs.length;
    const totalAllowedSections = sectionsById.size;

    const compactStats = enableCompactLore === true
        ? { appliedCount: 0, tokensSaved: 0 }
        : null;
    let compactBodyMap = null;
    const renderPrompt = (hitsList, neighborsList = [], directorBlock = '', statsOut = null) =>
        renderFormattedPrompt(
            hitsList,
            neighborsList,
            h => h.qPageId,
            directorBlock,
            compactBodyMap ? { compactBodyMap, getSectionKey: h => h.qSecId, compactStats: statsOut } : null,
        );

    const mapHit = h => ({
        sectionId: h.section.section_id,
        pageId: h.page.pageId,
        title: h.page.title,
        headingPath: h.section.heading_path,
        isConstant: Boolean(h.isConstant),
        rrfScore: Number(h.rrfScore.toFixed(5)),
        rAlias: h.rAlias,
        rFts: h.rFts,
        rDense: h.rDense,
        bm25: Number(h.bm25.toFixed(3)),
        cosine: Number(h.cosine.toFixed(4)),
        tier: h.tierEntry.tier,
        vaultId: h.tierEntry.vaultId,
    });

    // Collect active constant/pinned pages & all their sections in canonical document order (`section_ord ASC`),
    // unless `includeConstant === false` (agentic search mode).
    const constantQPageIds = new Set();
    let activeConstantPageRecs = [];
    const pinnedHits = [];
    let pinnedCount = 0;
    if (includeConstant !== false) {
        activeConstantPageRecs = allAllowedPageRecs
            .filter(rec => rec.tierEntry.pinnedSet.has(rec.page.relPath) || (rec.page.isConstant && !rec.tierEntry.unpinnedSet.has(rec.page.relPath)))
            .sort((a, b) => (a.tIdx - b.tIdx) || a.page.relPath.localeCompare(b.page.relPath));

        for (const pageRec of activeConstantPageRecs) {
            constantQPageIds.add(pageRec.qPageId);
            const pageSecs = (sectionsByPage.get(pageRec.qPageId) ?? [])
                .slice()
                .sort((a, b) => a.sec.section_ord - b.sec.section_ord);
            if (pageSecs.length === 0) continue;
            pinnedCount += 1;
            for (const secRec of pageSecs) {
                pinnedHits.push({
                    qSecId: secRec.qSecId,
                    qPageId: secRec.qPageId,
                    tIdx: secRec.tIdx,
                    tierEntry: secRec.tierEntry,
                    section: secRec.sec,
                    page: secRec.page,
                    isConstant: true,
                    rrfScore: 0,
                    rAlias: null,
                    rFts: null,
                    rDense: null,
                    bm25: 0,
                    cosine: 0,
                });
            }
        }
    }
    const pinnedPrompt = pinnedHits.length > 0
        ? renderPrompt(pinnedHits, [])
        : '';
    const pinnedTokenEstimate = pinnedPrompt
        ? estimateTokens(pinnedPrompt)
        : 0;

    // Load opt-in compact projections per tier DB ONLY when enabled and effective static lore budget <= 1300t.
    // Keyed strictly by cross-tier `qSecId` (`${tIdx}::${section_id}`) to prevent cross-vault collisions.
    if (enableCompactLore === true && safeBudget <= COMPACT_MAX_BUDGET_TOKENS) {
        const loaded = new Map();
        for (const ts of tierStates) {
            if (!hasCompactProjectionsTable(ts.tierEntry.index.db)) continue;
            const projRows = ts.tierEntry.index.db
                .prepare('SELECT section_id, source_sha256, compact_body FROM section_compact_projections WHERE mode = ?')
                .all(COMPACT_MODE);
            if (projRows.length === 0) continue;
            const projById = new Map(projRows.map(r => [r.section_id, r]));
            const tierSecs = sectionsByTier.get(ts.tIdx) ?? [];
            for (const secRec of tierSecs) {
                const pg = secRec.page;
                const isEffPinned = pg && (secRec.tierEntry.pinnedSet.has(pg.relPath) || (pg.isConstant && !secRec.tierEntry.unpinnedSet.has(pg.relPath)));
                if (constantQPageIds.has(secRec.qPageId) || isEffPinned) continue;
                const proj = projById.get(secRec.sec.section_id);
                if (!proj || !proj.compact_body) continue;
                if (proj.source_sha256 !== hashCompactSourceBody(secRec.sec.raw_body)) continue;
                loaded.set(secRec.qSecId, proj.compact_body);
            }
        }
        if (loaded.size > 0) compactBodyMap = loaded;
    }

    // Precompute selective compound trigger blocks, entity-anchor checker & allowed-graph in-degree
    const normalizedQuery = cleanQuery.normalize('NFC').replace(/[’']/g, "'");
    const selectiveBlockedQPageIds = new Set();
    for (const ts of tierStates) {
        for (let i = 0; i < ts.snap.selectivePages.length; i++) {
            const page = ts.snap.selectivePages[i];
            if (!ts.allowedPageIds.has(page.pageId)) continue;
            const qPageId = `${ts.tIdx}::${page.pageId}`;
            if (constantQPageIds.has(qPageId)) continue;
            if (!satisfiesSelectiveSecondaryGate(page.selectiveLogic, page.secondaryKeys, normalizedQuery)) {
                selectiveBlockedQPageIds.add(qPageId);
            }
        }
    }
    const queryCasing = analyzeQueryCasing(normalizedQuery);
    const matchedAnchorPageKeys = new Set();
    for (const ts of tierStates) {
        const tierMatched = collectMatchedGazetteerPageIds(ts.snap.gazetteerIndex, normalizedQuery, {
            allowShortHash: true,
            allowedPageIds: ts.allowedPageIds,
            queryCasing,
        });
        for (const pid of tierMatched) {
            matchedAnchorPageKeys.add(`${ts.tIdx}::${pid}`);
        }
    }
    const isEntityAnchoredForSection = createEntityAnchorChecker(normalizedQuery, {
        totalAllowedPages,
        totalAllowedSections,
        matchedAnchorPageKeys,
    });
    const inDegreeByPage = new Map();
    let maxInDegree = 0;
    if (totalAllowedPages > 6) {
        const seenInPairs = new Set();
        for (const ts of tierStates) {
            if (ts.allowedPages.length === 0) continue;
            const links = ts.snap.allLinks;
            for (let i = 0; i < links.length; i++) {
                const row = links[i];
                if (!row.to_target_key) continue;
                const srcPageRec = ts.allowedById.get(row.from_page_id);
                if (!srcPageRec || selectiveBlockedQPageIds.has(srcPageRec.qPageId)) continue;
                const targetPageRec = unifiedByLookupKey.get(row.to_target_key);
                if (!targetPageRec || targetPageRec.qPageId === srcPageRec.qPageId || selectiveBlockedQPageIds.has(targetPageRec.qPageId)) continue;
                const pairKey = `${srcPageRec.qPageId}\0${targetPageRec.qPageId}`;
                if (seenInPairs.has(pairKey)) continue;
                seenInPairs.add(pairKey);
                const next = (inDegreeByPage.get(targetPageRec.qPageId) ?? 0) + 1;
                inDegreeByPage.set(targetPageRec.qPageId, next);
                if (next > maxInDegree) maxInDegree = next;
            }
        }
    }

    // --- Signal B: Pooled SQLite FTS5 Sparse BM25 ---
    const rawTermBundleCache = new Map();
    const getRawTermBundle = useUnspaced => {
        const key = Boolean(useUnspaced);
        if (!rawTermBundleCache.has(key)) {
            rawTermBundleCache.set(key, extractSearchTerms(cleanQuery, 160, {
                enableUnspacedSegmentation: key,
            }));
        }
        return rawTermBundleCache.get(key);
    };

    const getSectionTokenEntry = (qSecId, _page, sec, useUnspaced) => {
        const sepIdx = qSecId.indexOf('::');
        const tIdx = Number(qSecId.slice(0, sepIdx));
        return tierStates[tIdx].snap.getSectionTokenEntry(sec.section_id, Boolean(useUnspaced));
    };

    let unifiedUnspacedCorpusStats = null;
    if (anyTierHasUnspacedFts && getRawTermBundle(true).unspacedTermMeta.size > 0) {
        const unspacedEntries = [];
        for (const ts of tierStates) {
            if (!ts.tierEntry.index._hasUnspacedFts) continue;
            for (const sr of (sectionsByTier.get(ts.tIdx) ?? [])) {
                unspacedEntries.push(getSectionTokenEntry(sr.qSecId, sr.page, sr.sec, true));
            }
        }
        unifiedUnspacedCorpusStats = buildUnspacedScriptCorpusStats(unspacedEntries);
    }

    const filteredTermBundleCache = new Map();
    const getTierTermBundle = useUnspaced => {
        const key = Boolean(useUnspaced);
        if (!filteredTermBundleCache.has(key)) {
            const raw = getRawTermBundle(key);
            const hasUnspaced = key && raw.unspacedTermMeta.size > 0;
            const filtered = hasUnspaced
                ? filterScriptUbiquitousUnspacedTerms({
                    contentTerms: raw.contentTerms,
                    contentExpressions: raw.contentExpressions,
                    unspacedTermMeta: raw.unspacedTermMeta,
                    corpusStats: unifiedUnspacedCorpusStats,
                })
                : null;
            const filteredContentExpressions = filtered ? filtered.contentExpressions : raw.contentExpressions;
            const filteredContentTerms = filtered ? filtered.contentTerms : raw.contentTerms;
            const droppedTerms = filtered && filtered.droppedTerms.size > 0 ? filtered.droppedTerms : null;
            const effectiveHasOnlyHiraganaContent = droppedTerms
                ? isPureHiraganaContentTerms(filteredContentTerms, filteredContentExpressions, raw.unspacedTermMeta)
                : raw.hasOnlyHiraganaContent;
            filteredTermBundleCache.set(key, {
                useUnspaced: key,
                ftsExpressions: raw.expressions,
                ftsIndividualTerms: raw.individualTerms,
                ftsQuery: raw.expressions.join(' OR '),
                contentExpressions: filteredContentExpressions,
                contentTerms: filteredContentTerms,
                droppedTerms,
                unspacedTermMeta: raw.unspacedTermMeta,
                hasOnlyHiraganaContent: effectiveHasOnlyHiraganaContent,
            });
        }
        return filteredTermBundleCache.get(key);
    };

    const primaryTermBundle = getTierTermBundle(anyTierHasUnspacedFts);
    const contentTerms = primaryTermBundle.contentTerms;
    const anyTierHasFtsQuery = tierStates.some(ts =>
        Boolean(getTierTermBundle(Boolean(ts.tierEntry.index._hasUnspacedFts)).ftsQuery),
    );

    const ftsRankBySection = new Map();
    const ftsScoreBySection = new Map();
    const contentBm25BySection = new Map();
    const contentMatchedTermsBySection = new Map();
    const matchedContentTermsListBySection = new Map();
    const contentMetaBySection = new Map();
    let topBm25 = 0;
    let topContentBm25 = 0;
    let topSectionContentMatchedTerms = 0;

    if (anyTierHasFtsQuery) {
        const pooledFts = [];
        const smallTierDataByIdx = new Map();
        const getSmallTierData = (tIdx, tierSections, tierBundle) => {
            if (smallTierDataByIdx.has(tIdx)) return smallTierDataByIdx.get(tIdx);
            const entryByQSecId = new Map();
            const corpusEntries = [];
            let totalBodyLen = 0;
            for (const sr of tierSections) {
                const entry = getSectionTokenEntry(sr.qSecId, sr.page, sr.sec, tierBundle.useUnspaced);
                entryByQSecId.set(sr.qSecId, entry);
                corpusEntries.push(entry);
                totalBodyLen += entry.bodyTokens.length;
            }
            const avgBodyLen = Math.max(1, totalBodyLen / Math.max(1, corpusEntries.length));
            const rawActive = filterActiveTerms(tierBundle.ftsIndividualTerms, { isSmallCorpus: true });
            const activeTerms = tierBundle.droppedTerms
                ? rawActive.filter(t => !tierBundle.droppedTerms.has(t))
                : rawActive;
            const data = { entryByQSecId, corpusEntries, avgBodyLen, activeTerms };
            smallTierDataByIdx.set(tIdx, data);
            return data;
        };

        for (const ts of tierStates) {
            const tierBundle = getTierTermBundle(Boolean(ts.tierEntry.index._hasUnspacedFts));
            if (!tierBundle.ftsQuery) continue;
            const tierSections = sectionsByTier.get(ts.tIdx) ?? [];
            const isSmallTier = tierSections.length > 0 && tierSections.length < 8;
            const ftsRows = ts.tierEntry.index.db.prepare(`
                -- Explicit 5-column weights (col 0 section_id is UNINDEXED); preserves effective historical ranking.
                SELECT section_id, (-bm25(sections_fts, 0.0, 5.0, 2.5, 1.0, 1.0)) AS score
                FROM sections_fts
                WHERE sections_fts MATCH ?
                ORDER BY score DESC
                LIMIT ?
            `).all(tierBundle.ftsQuery, tierFtsSqlLimit);
            for (const row of ftsRows) {
                const qSecId = `${ts.tIdx}::${row.section_id}`;
                const secRec = sectionsById.get(qSecId);
                if (!secRec || selectiveBlockedQPageIds.has(secRec.qPageId)) continue;
                const secQuality = sectionQualityById.get(qSecId);
                const pageSecCount = (sectionsByPage.get(secRec.qPageId) ?? []).length;
                if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
                let s = Number(row.score) || 0;
                if (isSmallTier) {
                    const data = getSmallTierData(ts.tIdx, tierSections, tierBundle);
                    const candidateEntry = data.entryByQSecId.get(qSecId);
                    s = computeSmallVaultBm25Plus({
                        activeTerms: data.activeTerms,
                        candidateEntry,
                        corpusEntries: data.corpusEntries,
                        avgBodyLen: data.avgBodyLen,
                        enableUnspacedSegmentation: tierBundle.useUnspaced,
                        unspacedTermMeta: tierBundle.unspacedTermMeta,
                        corpusStats: tierBundle.useUnspaced ? unifiedUnspacedCorpusStats : null,
                    });
                    if (s <= 0) continue;
                } else if (s < 0.5) {
                    continue;
                }
                pooledFts.push({ qSecId, rawSectionId: row.section_id, secRec, score: s, tIdx: ts.tIdx, isSmallTier, tierBundle });
            }
        }
        pooledFts.sort((a, b) => (b.score - a.score) || (a.tIdx - b.tIdx));
        const topPooledFts = pooledFts.slice(0, candidatePoolLimit);

        const contentScoresByTier = new Map();
        if (topPooledFts.length > 0) {
            const activeTierIndices = new Set(topPooledFts.map(item => item.tIdx));
            for (const tIdx of activeTierIndices) {
                const ts = tierStates[tIdx];
                const tierBundle = getTierTermBundle(Boolean(ts.tierEntry.index._hasUnspacedFts));
                if (
                    tierBundle.contentExpressions.length === 0
                    || tierBundle.contentExpressions.length >= tierBundle.ftsExpressions.length
                ) {
                    continue;
                }
                const contentFtsQuery = tierBundle.contentExpressions.join(' OR ');
                const tierSections = sectionsByTier.get(tIdx) ?? [];
                const isSmallTier = tierSections.length > 0 && tierSections.length < 8;
                const contentRows = ts.tierEntry.index.db.prepare(`
                    SELECT section_id, (-bm25(sections_fts, 0.0, 5.0, 2.5, 1.0, 1.0)) AS score
                    FROM sections_fts
                    WHERE sections_fts MATCH ?
                `).all(contentFtsQuery);
                const scoreMap = new Map();
                for (const r of contentRows) {
                    const cs = Number(r.score) || 0;
                    if (isSmallTier || cs >= 0.5) {
                        scoreMap.set(r.section_id, cs);
                    }
                }
                contentScoresByTier.set(tIdx, scoreMap);
            }
        }

        topPooledFts.forEach((item, idx) => {
            if (item.score > topBm25) topBm25 = item.score;
            ftsScoreBySection.set(item.qSecId, item.score);
            ftsRankBySection.set(item.qSecId, idx + 1);

            const { tierBundle } = item;
            let secContentBm25 = 0;
            if (tierBundle.contentExpressions.length === 0) {
                secContentBm25 = 0;
            } else if (tierBundle.contentExpressions.length === tierBundle.ftsExpressions.length) {
                secContentBm25 = item.score;
            } else if (item.isSmallTier) {
                const scoreMap = contentScoresByTier.get(item.tIdx);
                secContentBm25 = scoreMap?.has(item.rawSectionId) ? item.score : 0;
            } else {
                const scoreMap = contentScoresByTier.get(item.tIdx);
                secContentBm25 = scoreMap?.get(item.rawSectionId) ?? 0;
            }

            if (secContentBm25 > 0) {
                const { page, sec } = item.secRec;
                const tokenEntry = getSectionTokenEntry(item.qSecId, page, sec, tierBundle.useUnspaced);
                const { matchedTerms, matchedSpanCount } = collectMatchedContentTerms(tierBundle.contentTerms, page, sec, {
                    isSmallCorpus: true,
                    tokenEntry,
                    enableUnspacedSegmentation: tierBundle.useUnspaced,
                    unspacedTermMeta: tierBundle.unspacedTermMeta,
                });
                if (matchedSpanCount > 0) {
                    contentBm25BySection.set(item.qSecId, secContentBm25);
                    contentMatchedTermsBySection.set(item.qSecId, matchedSpanCount);
                    matchedContentTermsListBySection.set(item.qSecId, matchedTerms);
                    contentMetaBySection.set(item.qSecId, {
                        tIdx: item.tIdx,
                        rawSectionId: item.rawSectionId,
                        isSmallTier: item.isSmallTier,
                        tierBundle,
                        tokenEntry,
                    });
                    if (secContentBm25 > topContentBm25) topContentBm25 = secContentBm25;
                    if (matchedSpanCount > topSectionContentMatchedTerms) {
                        topSectionContentMatchedTerms = matchedSpanCount;
                    }
                }
            }
        });
    }

    // --- Signal C: Per-Embedder Cached Kestrel Local Dense Cosine ---
    const denseRankBySection = new Map();
    const denseScoreBySection = new Map();
    const rawDenseScoreBySection = new Map();
    let topCosine = 0;
    let anyQueryVec = false;
    const queryVecByEmbedderId = new Map();
    const clauseVecsByEmbedderId = new Map();

    const tierHasEmbeddedByIdx = new Map();
    let anyTierWillEmbed = false;
    let anyTierSupportsBatch = false;
    for (const ts of tierStates) {
        const tierSecs = sectionsByTier.get(ts.tIdx) ?? [];
        const hasEmb = ts.snap.embeddedCount > 0 && tierSecs.some(secRec => ts.snap.hasEmbedding(secRec.sec.section_id));
        tierHasEmbeddedByIdx.set(ts.tIdx, hasEmb);
        if (hasEmb && ts.tierEntry.index.embedder.mode !== 'lexical') {
            anyTierWillEmbed = true;
            if (typeof ts.tierEntry.index.embedder.embedBatch === 'function') {
                anyTierSupportsBatch = true;
            }
        }
    }

    const longTurnWindows = (anyTierWillEmbed && anyTierSupportsBatch)
        ? extractLongTurnQueryWindows(cleanQuery)
        : [];
    const useLongTurnWindows = longTurnWindows.length >= 2;
    let precomputedSubClauses = [];
    let allowSubClauses = false;
    if (anyTierWillEmbed && anyTierSupportsBatch && !useLongTurnWindows) {
        precomputedSubClauses = extractQuerySubClauses(cleanQuery, { rawLatest, needsPriorContext });
        if (precomputedSubClauses.length >= 2) {
            const corroboratedSections = [];
            for (const [qSecId, secContentBm25] of contentBm25BySection.entries()) {
                const secRec = sectionsById.get(qSecId);
                if (!secRec) continue;
                if (constantQPageIds.has(secRec.qPageId)) continue;
                if (characterMode === 'character' && activeCharQPageIds.has(secRec.qPageId)) continue;
                corroboratedSections.push({
                    page: secRec.page,
                    sec: secRec.sec,
                    contentBm25: secContentBm25,
                    matchedTerms: contentMatchedTermsBySection.get(qSecId) ?? 0,
                });
            }
            allowSubClauses = shouldUseSubClauseEmbedding({
                cleanQuery,
                rawLatest,
                needsPriorContext,
                precomputedSubClauses,
                corroboratedSections,
            });
        }
    }

    let anyEmbeddedSectionAcrossTiers = false;
    for (const ts of tierStates) {
        const embId = ts.tierEntry.index.embedder.id;
        const tierHasEmbedded = Boolean(tierHasEmbeddedByIdx.get(ts.tIdx));
        if (tierHasEmbedded) anyEmbeddedSectionAcrossTiers = true;
        if (!tierHasEmbedded || ts.tierEntry.index.embedder.mode === 'lexical') {
            if (!queryVecByEmbedderId.has(embId)) {
                queryVecByEmbedderId.set(embId, null);
                clauseVecsByEmbedderId.set(embId, []);
            }
            continue;
        }
        if (!queryVecByEmbedderId.get(embId)) {
            const canReusePrecomputed = Boolean(
                !useLongTurnWindows
                && !allowSubClauses
                && precomputedQueryVec instanceof Float32Array
                && precomputedQueryVec.length > 0
                && precomputedQueryEmbedderId
                && precomputedQueryEmbedderId === embId
                && precomputedQueryText === cleanQuery,
            );
            if (canReusePrecomputed) {
                queryVecByEmbedderId.set(embId, precomputedQueryVec);
                clauseVecsByEmbedderId.set(embId, []);
            } else {
                const { queryVec: qv, clauseVecs: cvs } = await embedQueryWithSubClauses(
                    ts.tierEntry.index.embedder,
                    cleanQuery,
                    { rawLatest, needsPriorContext, allowSubClauses, precomputedSubClauses, longTurnWindows },
                );
                queryVecByEmbedderId.set(embId, qv ?? null);
                clauseVecsByEmbedderId.set(embId, cvs ?? []);
            }
        }
    }
    for (const ts of tierStates) {
        if (ts.tierEntry.index._closed || !ts.tierEntry.index.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    const scoredDense = [];
    for (const ts of tierStates) {
        if (!tierHasEmbeddedByIdx.get(ts.tIdx)) continue;
        const tierEmbedder = ts.tierEntry.index.embedder;
        const queryVec = queryVecByEmbedderId.get(tierEmbedder.id);
        if (!queryVec) continue;
        const clauseVecs = clauseVecsByEmbedderId.get(tierEmbedder.id) ?? [];
        anyQueryVec = true;
        const hasCalibrator = typeof tierEmbedder.calibrateCosine === 'function';
        const tierSecs = sectionsByTier.get(ts.tIdx) ?? [];
        for (let i = 0; i < tierSecs.length; i++) {
            const secRec = tierSecs[i];
            if (!ts.allowedPageIds.has(secRec.sec.page_id) || selectiveBlockedQPageIds.has(secRec.qPageId)) continue;
            if (!ts.snap.hasEmbedding(secRec.sec.section_id)) continue;
            const secQuality = sectionQualityById.get(secRec.qSecId);
            const pageSecCount = (sectionsByPage.get(secRec.qPageId) ?? []).length;
            if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
            let fullCos = ts.snap.scoreSection(secRec.sec.section_id, queryVec);
            if (fullCos === null) continue;
            const needsDialogueDamping = Boolean(
                isDialogueTranscriptSubSection(secRec.sec, secQuality, { totalAllowedPages, totalAllowedSections }) &&
                !isEntityAnchoredForSection(secRec.qPageId, secRec.page, secRec.sec),
            );
            if (hasCalibrator) {
                fullCos = tierEmbedder.calibrateCosine(fullCos);
            }
            if (fullCos > 0 && needsDialogueDamping) {
                fullCos = applyDialogueDenseCosineDamping(fullCos, secQuality);
            }
            rawDenseScoreBySection.set(secRec.qSecId, fullCos);
            if (fullCos > topCosine) topCosine = fullCos;

            let rankCos = fullCos;
            if (clauseVecs.length > 0) {
                let bestClauseCos = -Infinity;
                for (let cIdx = 0; cIdx < clauseVecs.length; cIdx++) {
                    let cCos = ts.snap.scoreSection(secRec.sec.section_id, clauseVecs[cIdx]);
                    if (cCos === null) continue;
                    if (hasCalibrator) {
                        cCos = tierEmbedder.calibrateCosine(cCos);
                    }
                    if (cCos > 0 && needsDialogueDamping) {
                        cCos = applyDialogueDenseCosineDamping(cCos, secQuality);
                    }
                    if (cCos > bestClauseCos) bestClauseCos = cCos;
                }
                if (bestClauseCos > -Infinity) {
                    rankCos = blendFullAndClauseCosine(fullCos, bestClauseCos);
                }
            }
            if (rankCos >= 0.26) {
                scoredDense.push({ qSecId: secRec.qSecId, cos: rankCos, tIdx: ts.tIdx });
            }
        }
    }
    scoredDense.sort((a, b) => (b.cos - a.cos) || (a.tIdx - b.tIdx));
    scoredDense.slice(0, candidatePoolLimit).forEach((item, idx) => {
        denseScoreBySection.set(item.qSecId, item.cos);
        denseRankBySection.set(item.qSecId, idx + 1);
    });

    const isLexicalMode = !anyQueryVec;
    const fallbackReasons = [...new Set(
        tierStates.map(ts => ts.tierEntry.index.embedder.fallbackReason).filter(Boolean),
    )];
    const anyNonLexicalTier = tierStates.some(ts => ts.tierEntry.index.embedder.mode !== 'lexical');
    const firstVecTier = tierStates.find(ts => Boolean(queryVecByEmbedderId.get(ts.tierEntry.index.embedder.id)));
    const effectiveEmbedderMode = isLexicalMode
        ? 'lexical'
        : (firstVecTier?.tierEntry.index.embedder.mode ?? 'kestrel');
    const embedderFallbackReason = fallbackReasons.length > 0
        ? fallbackReasons.join('; ')
        : (isLexicalMode && anyNonLexicalTier
            ? (anyEmbeddedSectionAcrossTiers ? 'Embedding unavailable; fell back to lexical mode.' : 'Embeddings pending sync; using lexical search.')
            : null);

    // --- Signal A: Title, Alias & Meaningful Heading Gazetteer Match (Section-Aware) ---
    const usePageDfDamping = totalAllowedPages > 6;
    const useHeadingDfDamping = totalAllowedPages > 6 || totalAllowedSections >= 20;
    const getTermDf = createFilteredDfCounter(
        allAllowedPageRecs,
        rec => rec.qPageId,
        rec => rec.page,
        sectionsByPage,
        sr => sr.sec,
        {
            dfSources: tierStates.map(ts => ({ snap: ts.snap, allowedPageIds: ts.allowedPageIds })),
            totalAllowedPages,
            totalAllowedSections,
        },
    );
    const gazetteerMatchedPages = [];
    const pageGazTermsByQId = new Map();
    for (const ts of tierStates) {
        const tierCands = collectGazetteerCandidates(ts.snap.gazetteerIndex, normalizedQuery, {
            kind: 'page',
            allowShortHash: false,
            allowedPageIds: ts.allowedPageIds,
        });
        for (let i = 0; i < tierCands.length; i++) {
            const entry = tierCands[i];
            const qPageId = `${ts.tIdx}::${entry.pageId}`;
            if (selectiveBlockedQPageIds.has(qPageId)) continue;
            const pageRec = ts.allowedById.get(entry.pageId);
            if (!pageRec) continue;
            let bucket = pageGazTermsByQId.get(qPageId);
            if (!bucket) {
                bucket = { pageRec, terms: [] };
                pageGazTermsByQId.set(qPageId, bucket);
            }
            bucket.terms.push(entry.term);
        }
    }

    for (const { pageRec, terms } of pageGazTermsByQId.values()) {
        if (terms.length > 1) {
            terms.sort((a, b) => b.length - a.length);
        }
        let bestMatch = null;
        for (let i = 0; i < terms.length; i++) {
            const term = terms[i];
            if (!matchesGazetteerTerm(term, normalizedQuery, { queryCasing })) continue;
            const dfInfo = usePageDfDamping ? getTermDf(term) : { pageDf: 0, pageDfRatio: 0 };
            const damping = usePageDfDamping
                ? computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 })
                : 1.0;
            const cand = {
                matchLen: term.length,
                damping,
                dfRatio: dfInfo.pageDfRatio,
            };
            if (
                !bestMatch ||
                cand.damping > bestMatch.damping + 1e-6 ||
                (Math.abs(cand.damping - bestMatch.damping) <= 1e-6 && cand.dfRatio < bestMatch.dfRatio - 1e-6) ||
                (Math.abs(cand.damping - bestMatch.damping) <= 1e-6 && Math.abs(cand.dfRatio - bestMatch.dfRatio) <= 1e-6 && cand.matchLen > bestMatch.matchLen)
            ) {
                bestMatch = cand;
            }
            if (!usePageDfDamping) break;
        }
        if (bestMatch) {
            gazetteerMatchedPages.push({
                pageRec,
                matchLen: bestMatch.matchLen,
                damping: bestMatch.damping,
                dfRatio: bestMatch.dfRatio,
            });
        }
    }
    gazetteerMatchedPages.sort((a, b) =>
        (Math.abs(b.damping - a.damping) > 1e-6 ? b.damping - a.damping : 0) ||
        (Math.abs(a.dfRatio - b.dfRatio) > 1e-6 ? a.dfRatio - b.dfRatio : 0) ||
        (b.matchLen - a.matchLen) ||
        (a.pageRec.tIdx - b.pageRec.tIdx) ||
        a.pageRec.qPageId.localeCompare(b.pageRec.qPageId),
    );

    const aliasBoostBySection = new Map();
    const aliasRankBySection = new Map();
    const aliasDampingBySection = new Map();
    let pageRank = 1;
    for (const { pageRec, damping } of gazetteerMatchedPages) {
        const currentRank = pageRank++;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(pageRec.qPageId);
        const selfMult = (isSelfCard ? 0.45 : 1.0) * damping;

        const pageSecs = (sectionsByPage.get(pageRec.qPageId) ?? []).slice();
        const pageSecCount = pageSecs.length;
        pageSecs.sort((a, b) => {
            const navA = isLowValueSubSectionStub(a.sec, sectionQualityById.get(a.qSecId), pageSecCount) ? 1 : 0;
            const navB = isLowValueSubSectionStub(b.sec, sectionQualityById.get(b.qSecId), pageSecCount) ? 1 : 0;
            if (navA !== navB) return navA - navB;
            const scoreA = (ftsScoreBySection.get(a.qSecId) ?? 0) + (denseScoreBySection.get(a.qSecId) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.qSecId) ?? 0) + (denseScoreBySection.get(b.qSecId) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.sec.section_ord - b.sec.section_ord;
        });

        if (pageSecs[0]) {
            const sec0NavMult = isLowValueSubSectionStub(pageSecs[0].sec, sectionQualityById.get(pageSecs[0].qSecId), pageSecCount) ? 0.35 : 1.0;
            aliasRankBySection.set(pageSecs[0].qSecId, currentRank);
            aliasBoostBySection.set(pageSecs[0].qSecId, (1.45 * selfMult * sec0NavMult) / (safeRrfK + currentRank));
            if (!isSelfCard) {
                aliasDampingBySection.set(pageSecs[0].qSecId, damping);
            }
        }
        if (!isSelfCard && pageSecs[1] && !isLowValueSubSectionStub(pageSecs[1].sec, sectionQualityById.get(pageSecs[1].qSecId), pageSecCount) && (pageSecs[1].sec.token_estimate ?? 0) >= 22) {
            const sec2Id = pageSecs[1].qSecId;
            const suppressOverviewRedundantBoost = pageSecs[0].sec.section_ord > 0 && pageSecs[1].sec.section_ord === 0;
            const hasIndependentMatch =
                (ftsScoreBySection.get(sec2Id) ?? 0) >= 1.5 ||
                (denseScoreBySection.get(sec2Id) ?? 0) >= 0.30;
            if (!suppressOverviewRedundantBoost && hasIndependentMatch) {
                aliasRankBySection.set(sec2Id, currentRank + 1);
                aliasBoostBySection.set(sec2Id, (0.45 * selfMult) / (safeRrfK + currentRank + 1));
                aliasDampingBySection.set(sec2Id, damping);
            }
        }
    }

    // Map meaningful leaf section headings (for monolithic compendiums without pre-splitting).
    const headingGroupsMap = new Map();
    const matchedHeadingTermCache = new Map();
    for (const ts of tierStates) {
        const tierHeadingCands = collectGazetteerCandidates(ts.snap.gazetteerIndex, normalizedQuery, {
            kind: 'heading',
            allowShortHash: true,
            allowedPageIds: ts.allowedPageIds,
        });
        for (let i = 0; i < tierHeadingCands.length; i++) {
            const entry = tierHeadingCands[i];
            const qPageId = `${ts.tIdx}::${entry.pageId}`;
            if (selectiveBlockedQPageIds.has(qPageId)) continue;
            const leaf = entry.term;
            let isMatch = matchedHeadingTermCache.get(leaf);
            if (isMatch === undefined) {
                // Leaf sub-section headings (e.g. `Spells`, `Trial`) are topical labels, not proper-noun page titles.
                isMatch = matchesGazetteerTerm(leaf, normalizedQuery);
                matchedHeadingTermCache.set(leaf, isMatch);
            }
            if (!isMatch) continue;
            const qSecId = `${ts.tIdx}::${entry.sectionId}`;
            const secRec = sectionsById.get(qSecId);
            const pageRec = ts.allowedById.get(entry.pageId);
            if (!secRec || !pageRec) continue;
            const pageSecCount = (sectionsByPage.get(qPageId) ?? []).length;
            const secQuality = sectionQualityById.get(qSecId);
            if (isExcludedEmptyStub(secQuality, pageSecCount) || isLowValueSubSectionStub(secRec.sec, secQuality, pageSecCount)) {
                continue;
            }
            const depthMult = getHeadingDepthMultiplier(secRec.sec.heading_path, {
                totalAllowedPages,
                totalAllowedSections,
            });
            const depthBucket = depthMult < 0.5 ? 'deep' : (depthMult < 0.9 ? 'mid' : 'top');
            const groupKey = `${qPageId}\0${entry.leafLower}\0${depthBucket}`;
            let group = headingGroupsMap.get(groupKey);
            if (!group) {
                group = { pageRec, leaf, depthMult, isDeep: depthMult < 0.5, sections: [] };
                headingGroupsMap.set(groupKey, group);
            }
            group.sections.push(secRec);
        }
    }

    const gazetteerMatchedHeadingGroups = [];
    for (const group of headingGroupsMap.values()) {
        let maxFtsPlusDense = -Infinity;
        let firstOrd = Infinity;
        for (const secRec of group.sections) {
            const score = (ftsScoreBySection.get(secRec.qSecId) ?? 0) + (denseScoreBySection.get(secRec.qSecId) ?? 0) * 10;
            if (score > maxFtsPlusDense) maxFtsPlusDense = score;
            if (secRec.sec.section_ord < firstOrd) firstOrd = secRec.sec.section_ord;
        }
        let damping = 1.0;
        let dfRatio = 0;
        if (useHeadingDfDamping) {
            const dfInfo = getTermDf(group.leaf);
            if (totalAllowedPages > 6) {
                dfRatio = dfInfo.pageDfRatio;
                damping = computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 });
            } else {
                dfRatio = dfInfo.sectionDfRatio;
                damping = computeSoftDfDamping(dfInfo.sectionDf, totalAllowedSections, { knee: 0.08, floor: 0.30 });
            }
        }
        const effectiveWeight = damping * group.depthMult;
        gazetteerMatchedHeadingGroups.push({
            ...group,
            matchLen: group.leaf.length,
            maxFtsPlusDense,
            firstOrd,
            damping,
            dfRatio,
            effectiveWeight,
        });
    }
    gazetteerMatchedHeadingGroups.sort((a, b) =>
        (Math.abs(b.effectiveWeight - a.effectiveWeight) > 1e-6 ? b.effectiveWeight - a.effectiveWeight : 0) ||
        (Math.abs(a.dfRatio - b.dfRatio) > 1e-6 ? a.dfRatio - b.dfRatio : 0) ||
        (b.matchLen - a.matchLen) ||
        (b.maxFtsPlusDense - a.maxFtsPlusDense) ||
        (a.firstOrd - b.firstOrd) ||
        (a.pageRec.tIdx - b.pageRec.tIdx) ||
        a.pageRec.qPageId.localeCompare(b.pageRec.qPageId) ||
        a.leaf.localeCompare(b.leaf),
    );

    let nextRank = pageRank;
    for (const group of gazetteerMatchedHeadingGroups) {
        const groupRank = nextRank++;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(group.pageRec.qPageId);
        const selfMult = (isSelfCard ? 0.45 : 1.0) * group.effectiveWeight;

        const groupSecs = group.sections.slice().sort((a, b) => {
            const scoreA = (ftsScoreBySection.get(a.qSecId) ?? 0) + (denseScoreBySection.get(a.qSecId) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.qSecId) ?? 0) + (denseScoreBySection.get(b.qSecId) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.sec.section_ord - b.sec.section_ord;
        });

        groupSecs.forEach((secRec, idx) => {
            if (group.isDeep && idx > 0) {
                const hasIndependentMatch =
                    (ftsScoreBySection.get(secRec.qSecId) ?? 0) >= 1.5 ||
                    (denseScoreBySection.get(secRec.qSecId) ?? 0) >= 0.30;
                if (idx > 1 || !hasIndependentMatch) return;
            }
            const secRank = groupRank + idx;
            const secBoost = idx === 0
                ? (1.45 * selfMult) / (safeRrfK + groupRank)
                : (0.45 * selfMult) / (safeRrfK + groupRank + idx);
            if (!aliasBoostBySection.has(secRec.qSecId) || secBoost > aliasBoostBySection.get(secRec.qSecId)) {
                aliasBoostBySection.set(secRec.qSecId, secBoost);
                aliasRankBySection.set(secRec.qSecId, secRank);
                if (!isSelfCard && !group.isDeep) {
                    aliasDampingBySection.set(
                        secRec.qSecId,
                        Math.max(aliasDampingBySection.get(secRec.qSecId) ?? 0, group.damping),
                    );
                }
            }
        });
    }

    const totalGazetteerHits = gazetteerMatchedPages.length + gazetteerMatchedHeadingGroups.length;

    // Discount 3x metadata-triplicated `(title, aliases, heading_path)` FTS5 inflation on 1–2 term
    // non-Gazetteer hits across non-small tiers while preserving `1.0` `raw_body` weight.
    if (totalGazetteerHits === 0 && contentBm25BySection.size > 0) {
        const tiersNeedingDamped = new Set();
        for (const [qSecId, meta] of contentMetaBySection.entries()) {
            if (
                !meta.isSmallTier
                && meta.tierBundle.contentExpressions.length > 0
                && contentBm25BySection.has(qSecId)
                && (contentMatchedTermsBySection.get(qSecId) ?? 1) <= 2
            ) {
                tiersNeedingDamped.add(meta.tIdx);
            }
        }
        if (tiersNeedingDamped.size > 0) {
            const dampedByTier = new Map();
            for (const tIdx of tiersNeedingDamped) {
                const ts = tierStates[tIdx];
                const tierBundle = getTierTermBundle(Boolean(ts.tierEntry.index._hasUnspacedFts));
                const contentFtsQuery = tierBundle.contentExpressions.join(' OR ');
                if (!contentFtsQuery) continue;
                const dampedRows = ts.tierEntry.index.db.prepare(`
                    SELECT section_id, (-bm25(sections_fts, 0.0, 0.35, 0.35, 0.40, 1.0)) AS score
                    FROM sections_fts
                    WHERE sections_fts MATCH ?
                `).all(contentFtsQuery);
                const map = new Map();
                for (const r of dampedRows) {
                    const ds = Number(r.score) || 0;
                    if (ds >= 0.5) map.set(r.section_id, ds);
                }
                dampedByTier.set(tIdx, map);
            }
            for (const qSecId of [...contentBm25BySection.keys()]) {
                const meta = contentMetaBySection.get(qSecId);
                if (meta && !meta.isSmallTier && (contentMatchedTermsBySection.get(qSecId) ?? 1) <= 2) {
                    const damped = dampedByTier.get(meta.tIdx)?.get(meta.rawSectionId) ?? 0;
                    if (damped > 0) {
                        contentBm25BySection.set(qSecId, damped);
                    } else {
                        contentBm25BySection.delete(qSecId);
                        contentMatchedTermsBySection.delete(qSecId);
                    }
                }
            }
            topContentBm25 = 0;
            topSectionContentMatchedTerms = 0;
            for (const [qSecId, val] of contentBm25BySection.entries()) {
                if (val > topContentBm25) topContentBm25 = val;
                const mt = contentMatchedTermsBySection.get(qSecId) ?? 0;
                if (mt > topSectionContentMatchedTerms) topSectionContentMatchedTerms = mt;
            }
        }
    }

    // --- Zero-Noise Chitchat Gate ---
    if (totalGazetteerHits === 0 && contentBm25BySection.size > 0) {
        let removedLatinBodyOnly = false;
        for (const qSecId of [...contentBm25BySection.keys()]) {
            const hasDenseCorr = !isLexicalMode && (rawDenseScoreBySection.get(qSecId) ?? 0) >= 0.22;
            if (hasDenseCorr) continue;
            const meta = contentMetaBySection.get(qSecId);
            const matchedTerms = matchedContentTermsListBySection.get(qSecId) ?? [];
            const secEntry = meta?.tokenEntry ?? null;
            if (!passesLatinBodyOnlyLexicalFloor({
                matchedTerms,
                secEntry,
                unspacedTermMeta: meta?.tierBundle?.unspacedTermMeta ?? null,
            })) {
                contentBm25BySection.delete(qSecId);
                contentMatchedTermsBySection.delete(qSecId);
                removedLatinBodyOnly = true;
            }
        }
        if (removedLatinBodyOnly) {
            topContentBm25 = 0;
            topSectionContentMatchedTerms = 0;
            for (const [qSecId, val] of contentBm25BySection.entries()) {
                if (val > topContentBm25) topContentBm25 = val;
                const mt = contentMatchedTermsBySection.get(qSecId) ?? 0;
                if (mt > topSectionContentMatchedTerms) topSectionContentMatchedTerms = mt;
            }
        }
    }

    const isPhaticTurn = totalGazetteerHits === 0 && isPhaticSmallTalkTurn(rawLatest);
    const isPureHiraganaTurn = totalGazetteerHits === 0 && Boolean(primaryTermBundle.hasOnlyHiraganaContent);
    let hasCorroboratedSection = false;
    let hasCorroboratedPureHiraganaSection = false;
    if (!isLexicalMode) {
        for (const [secId, secContentBm25] of contentBm25BySection.entries()) {
            if (secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(secId) ?? 0) >= 0.22) {
                hasCorroboratedSection = true;
                if (!isPureHiraganaTurn) break;
                if ((contentMatchedTermsBySection.get(secId) ?? 0) >= 3) {
                    hasCorroboratedPureHiraganaSection = true;
                    break;
                }
            }
        }
    }
    const gateArgs = {
        isPhaticTurn,
        isPureHiraganaTurn,
        isLexicalMode,
        isSmallCorpus: totalAllowedSections > 0 && totalAllowedSections < 8,
        totalGazetteerHits,
        topCosine,
        topContentBm25,
        topSectionContentMatchedTerms,
        hasCorroboratedSection,
        hasCorroboratedPureHiraganaSection,
        contentTermCount: primaryTermBundle.contentTerms.length,
    };
    let hasStrongSignal = passesZeroNoiseGate(gateArgs);
    if (
        !hasStrongSignal
        && !isPhaticTurn
        && !isPureHiraganaTurn
        && totalGazetteerHits === 0
        && contentBm25BySection.size > 0
        && hasMatchedCodeIdentifierInSections(
            cleanQuery,
            contentBm25BySection.keys(),
            qSecId => sectionsById.get(qSecId)?.sec?.raw_body,
        )
    ) {
        hasStrongSignal = passesZeroNoiseGate({ ...gateArgs, hasMatchedCodeIdentifier: true });
    }

    if (!hasStrongSignal) {
        if (pinnedHits.length === 0) {
            return {
                injectedPrompt: '',
                pinnedPrompt: '',
                dynamicPrompt: '',
                hits: [],
                neighborSummaries: [],
                tokenEstimate: 0,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                gatedOut: true,
                directorHook: null,
                telemetry: {
                    topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                    topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                    gazetteerHits: 0,
                    effectiveEmbedderMode,
                    embedderFallbackReason,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    directorHook: null,
                    ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
                },
            };
        }
        return {
            injectedPrompt: pinnedPrompt,
            pinnedPrompt,
            dynamicPrompt: '',
            hits: pinnedHits.map(mapHit),
            neighborSummaries: [],
            tokenEstimate: pinnedTokenEstimate,
            pinnedCount,
            pinnedTokenEstimate,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut: false,
            directorHook: null,
            telemetry: {
                topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                gazetteerHits: 0,
                effectiveEmbedderMode,
                embedderFallbackReason,
                pinnedCount,
                pinnedTokenEstimate,
                directorHook: null,
                ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
            },
        };
    }

    // --- Signal D: Weighted Reciprocal Rank Fusion (RRF) + Subordinate Prior-Turn Carryover ---
    const getTierOutLinks = (tIdx, pageId) => tierStates[tIdx].snap.outLinksByPage.get(pageId) ?? [];

    const nonConstantSelfRecFilter = pageRec =>
        !constantQPageIds.has(pageRec.qPageId) &&
        !(characterMode === 'character' && activeCharQPageIds.has(pageRec.qPageId));
    const specificLatestGazetteerRecs = gazetteerMatchedPages.filter(
        m => m.damping >= 0.70 && nonConstantSelfRecFilter(m.pageRec),
    );
    const specificLatestCharCount = specificLatestGazetteerRecs.filter(
        m => String(m.pageRec.page.entityType ?? '').toLowerCase() === 'character',
    ).length;

    const carryoverBoostBySection = new Map();
    const carryoverDampingBySection = new Map();
    if (
        rawPrior &&
        !needsPriorContext &&
        hasUnboundCrossTurnReference(rawLatest, {
            specificLatestGazetteerCount: specificLatestGazetteerRecs.length,
            specificLatestCharCount,
        })
    ) {
        const priorTail = rawPrior
            .slice(-PRIOR_CONTEXT_CARRYOVER_TAIL_CHARS)
            .normalize('NFC')
            .replace(/[’']/g, "'");
        const priorTailCasing = analyzeQueryCasing(priorTail);
        const directGazQPageIds = new Set(gazetteerMatchedPages.map(m => m.pageRec.qPageId));
        const allowedRecByQId = new Map(allAllowedPageRecs.map(rec => [rec.qPageId, rec]));

        const latestPageBestPreScore = new Map();
        for (const qSecId of new Set([
            ...aliasBoostBySection.keys(),
            ...ftsRankBySection.keys(),
            ...denseRankBySection.keys(),
        ])) {
            const secRec = sectionsById.get(qSecId);
            if (!secRec) continue;
            const pageRec = allowedRecByQId.get(secRec.qPageId);
            if (!pageRec || !nonConstantSelfRecFilter(pageRec)) continue;
            const rFts = ftsRankBySection.get(qSecId);
            const rDense = denseRankBySection.get(qSecId);
            const pre =
                (aliasBoostBySection.get(qSecId) ?? 0) +
                (rFts ? 1.05 / (safeRrfK + rFts) : 0) +
                (rDense ? 1.10 / (safeRrfK + rDense) : 0);
            if (pre > (latestPageBestPreScore.get(secRec.qPageId) ?? 0)) {
                latestPageBestPreScore.set(secRec.qPageId, pre);
            }
        }
        const sortedLatestAnchors = [...latestPageBestPreScore.entries()]
            .sort((a, b) => b[1] - a[1]);
        const bestLatestPreScore = sortedLatestAnchors[0]?.[1] ?? 0;
        const alreadyStrongLatestQPageIds = new Set(
            sortedLatestAnchors
                .filter(([, score]) => bestLatestPreScore > 0 && score >= bestLatestPreScore * 0.78)
                .slice(0, 2)
                .map(([qid]) => qid),
        );
        const topLatestAnchorQPageIds = new Set(
            sortedLatestAnchors
                .slice(0, 3)
                .map(([qid]) => qid),
        );
        const aliasClaimCountForCarryover = topLatestAnchorQPageIds.size > 0
            ? _buildUnambiguousAliasMap(allAllowedPageRecs, rec => rec.page)
            : null;
        const anchorOutTargetKeys = new Set();
        const anchorCanonicalKeys = new Set();
        for (const anchorQId of topLatestAnchorQPageIds) {
            const anchorRec = allowedRecByQId.get(anchorQId);
            if (!anchorRec) continue;
            for (const k of _collectPageCanonicalTargetKeys(anchorRec.page, aliasClaimCountForCarryover)) {
                anchorCanonicalKeys.add(k);
            }
            for (const l of getTierOutLinks(anchorRec.tIdx, anchorRec.page.pageId)) {
                if (l.to_target_key) anchorOutTargetKeys.add(l.to_target_key);
            }
        }

        const priorCandidates = [];
        const priorTermsByQId = new Map();
        for (const ts of tierStates) {
            const tierPriorCands = collectGazetteerCandidates(ts.snap.gazetteerIndex, priorTail, {
                kind: 'page',
                allowShortHash: true,
                allowedPageIds: ts.allowedPageIds,
            });
            for (let i = 0; i < tierPriorCands.length; i++) {
                const entry = tierPriorCands[i];
                const qPageId = `${ts.tIdx}::${entry.pageId}`;
                const pageRec = ts.allowedById.get(entry.pageId);
                if (
                    !pageRec ||
                    directGazQPageIds.has(qPageId) ||
                    alreadyStrongLatestQPageIds.has(qPageId) ||
                    !nonConstantSelfRecFilter(pageRec)
                ) {
                    continue;
                }
                let bucket = priorTermsByQId.get(qPageId);
                if (!bucket) {
                    bucket = { pageRec, terms: [] };
                    priorTermsByQId.set(qPageId, bucket);
                }
                bucket.terms.push(entry.term);
            }
        }
        for (const { pageRec, terms } of priorTermsByQId.values()) {
            const { page } = pageRec;
            if (page.selectiveLogic && page.selectiveLogic !== 'none' && page.secondaryKeys?.length > 0) {
                if (
                    (page.selectiveLogic === 'not_any' || page.selectiveLogic === 'not_all')
                    && selectiveBlockedQPageIds.has(pageRec.qPageId)
                ) {
                    continue;
                }
                if (!satisfiesSelectiveSecondaryGate(page.selectiveLogic, page.secondaryKeys, `${priorTail}\n${normalizedQuery}`)) {
                    continue;
                }
            }
            let lastOffset = -1;
            let bestDamping = 0;
            for (let t = 0; t < terms.length; t++) {
                const term = terms[t];
                const endOff = findLastGazetteerMatchOffset(term, priorTail, { queryCasing: priorTailCasing });
                if (endOff < 0) continue;
                const dfInfo = usePageDfDamping ? getTermDf(term) : { pageDf: 0 };
                const damping = usePageDfDamping
                    ? computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 })
                    : 1.0;
                if (endOff > lastOffset || (endOff === lastOffset && damping > bestDamping)) {
                    lastOffset = endOff;
                    bestDamping = damping;
                }
            }
            if (lastOffset < 0 || bestDamping < 0.55) continue;

            const allPageSecs = sectionsByPage.get(pageRec.qPageId) ?? [];
            const pageSecCount = allPageSecs.length;
            const pageSecs = allPageSecs.filter(
                sr => !isExcludedEmptyStub(sectionQualityById.get(sr.qSecId), pageSecCount),
            );
            if (pageSecs.length === 0) continue;

            const wasBlockedOnLatest = selectiveBlockedQPageIds.has(pageRec.qPageId);
            const tierEmbedderForBlocked = wasBlockedOnLatest ? pageRec.tierEntry.index.embedder : null;
            const tierQv = tierEmbedderForBlocked
                ? queryVecByEmbedderId.get(tierEmbedderForBlocked.id)
                : null;
            const hasBlockedCalibrator = Boolean(tierQv && typeof tierEmbedderForBlocked?.calibrateCosine === 'function');
            const blockedCosBySec = wasBlockedOnLatest ? new Map() : null;
            const pageSnap = tierStates[pageRec.tIdx].snap;
            let bestDirectTier = 0;
            for (const sr of pageSecs) {
                let secCBm25 = contentBm25BySection.get(sr.qSecId) ?? 0;
                let secRawCos = rawDenseScoreBySection.get(sr.qSecId) ?? 0;
                if (wasBlockedOnLatest) {
                    if (tierQv && pageSnap.hasEmbedding(sr.sec.section_id)) {
                        let cos = pageSnap.scoreSection(sr.sec.section_id, tierQv);
                        if (cos !== null) {
                            if (hasBlockedCalibrator) {
                                cos = tierEmbedderForBlocked.calibrateCosine(cos);
                            }
                            const secQuality = sectionQualityById.get(sr.qSecId);
                            if (
                                cos > 0 &&
                                isDialogueTranscriptSubSection(sr.sec, secQuality, { totalAllowedPages, totalAllowedSections }) &&
                                !isEntityAnchoredForSection(pageRec.qPageId, page, sr.sec)
                            ) {
                                cos = applyDialogueDenseCosineDamping(cos, secQuality);
                            }
                            secRawCos = cos;
                            blockedCosBySec.set(sr.qSecId, cos);
                        }
                    }
                    const pageTierBundle = getTierTermBundle(Boolean(pageRec.tierEntry.index._hasUnspacedFts));
                    if (pageTierBundle.contentTerms.length > 0 && countTermMatches(pageTierBundle.contentTerms, page, sr.sec, {
                        isSmallCorpus: true,
                        tokenEntry: getSectionTokenEntry(sr.qSecId, page, sr.sec, pageTierBundle.useUnspaced),
                        enableUnspacedSegmentation: pageTierBundle.useUnspaced,
                        unspacedTermMeta: pageTierBundle.unspacedTermMeta,
                    }) >= 2) {
                        secCBm25 = Math.max(secCBm25, 4.5);
                    }
                }
                if (
                    bestDirectTier < 2 &&
                    ((!isLexicalMode && (secRawCos >= 0.34 || (secCBm25 >= 2.2 && secRawCos >= 0.28))) ||
                        (isLexicalMode && secCBm25 >= 4.5))
                ) {
                    bestDirectTier = 2;
                    if (!wasBlockedOnLatest) break;
                }
            }

            let isGraphConnected = false;
            if (topLatestAnchorQPageIds.size > 0) {
                const candKeys = _collectPageCanonicalTargetKeys(page, aliasClaimCountForCarryover);
                for (const k of candKeys) {
                    if (anchorOutTargetKeys.has(k)) {
                        isGraphConnected = true;
                        break;
                    }
                }
                if (!isGraphConnected) {
                    for (const outKey of anchorOutTargetKeys) {
                        if (unifiedByLookupKey.get(outKey)?.qPageId === pageRec.qPageId) {
                            isGraphConnected = true;
                            break;
                        }
                    }
                }
                if (!isGraphConnected) {
                    for (const l of getTierOutLinks(pageRec.tIdx, page.pageId)) {
                        const tk = l.to_target_key;
                        if (!tk) continue;
                        if (anchorCanonicalKeys.has(tk)) {
                            isGraphConnected = true;
                            break;
                        }
                        const resolved = unifiedByLookupKey.get(tk);
                        if (resolved && topLatestAnchorQPageIds.has(resolved.qPageId)) {
                            isGraphConnected = true;
                            break;
                        }
                    }
                }
            }

            const corroborationTier = bestDirectTier > 0
                ? (isGraphConnected ? 3 : 2)
                : (isGraphConnected ? 1 : 0);
            if (corroborationTier === 0) continue;

            const sortedPageSecs = pageSecs.slice().sort((a, b) => {
                const navA = isLowValueSubSectionStub(a.sec, sectionQualityById.get(a.qSecId), pageSecCount) ? 1 : 0;
                const navB = isLowValueSubSectionStub(b.sec, sectionQualityById.get(b.qSecId), pageSecCount) ? 1 : 0;
                if (navA !== navB) return navA - navB;
                const cosA = blockedCosBySec?.get(a.qSecId) ?? rawDenseScoreBySection.get(a.qSecId) ?? 0;
                const cosB = blockedCosBySec?.get(b.qSecId) ?? rawDenseScoreBySection.get(b.qSecId) ?? 0;
                const scoreA = (contentBm25BySection.get(a.qSecId) ?? 0) + cosA * 10;
                const scoreB = (contentBm25BySection.get(b.qSecId) ?? 0) + cosB * 10;
                if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
                return a.sec.section_ord - b.sec.section_ord;
            });

            priorCandidates.push({
                pageRec,
                bestSecRec: sortedPageSecs[0],
                pageSecCount,
                corroborationTier,
                wasBlockedOnLatest,
                lastOffset,
                damping: bestDamping,
            });
        }

        priorCandidates.sort((a, b) =>
            (b.corroborationTier - a.corroborationTier) ||
            (b.lastOffset - a.lastOffset) ||
            (b.damping - a.damping) ||
            (a.pageRec.tIdx - b.pageRec.tIdx) ||
            a.pageRec.qPageId.localeCompare(b.pageRec.qPageId),
        );

        priorCandidates.slice(0, MAX_PRIOR_CARRYOVER_PAGES).forEach((cand, idx) => {
            const priorRank = idx + 1;
            const sec0NavMult = isLowValueSubSectionStub(
                cand.bestSecRec.sec,
                sectionQualityById.get(cand.bestSecRec.qSecId),
                cand.pageSecCount,
            ) ? 0.35 : 1.0;
            const baseCarryWeight = (cand.wasBlockedOnLatest && cand.corroborationTier >= 2)
                ? (PRIOR_CARRYOVER_WEIGHT * 1.45 + 0.55)
                : (PRIOR_CARRYOVER_WEIGHT * 1.45);
            const boost = (baseCarryWeight * cand.damping * sec0NavMult) / (safeRrfK + priorRank);
            carryoverBoostBySection.set(cand.bestSecRec.qSecId, boost);
            carryoverDampingBySection.set(cand.bestSecRec.qSecId, cand.damping);
        });
    }

    const hasSpecificGazetteerHit =
        gazetteerMatchedPages.some(m => m.damping >= 0.70) ||
        gazetteerMatchedHeadingGroups.some(g => g.damping >= 0.70 && !g.isDeep);
    const isBroadQuery = !hasSpecificGazetteerHit && topContentBm25 < 12.0;

    const candidateIds = new Set([
        ...aliasBoostBySection.keys(),
        ...ftsRankBySection.keys(),
        ...denseRankBySection.keys(),
        ...carryoverBoostBySection.keys(),
    ]);

    const isLowConfidenceGate =
        !isLexicalMode &&
        totalGazetteerHits === 0 &&
        topCosine < 0.36;
    const isLexicalSafetyNetOnly = isLowConfidenceGate;

    const rawFused = [];
    let maxNonCarryoverDynamicRrf = 0;
    for (const qSecId of candidateIds) {
        const secRec = sectionsById.get(qSecId);
        if (!secRec) continue;
        const rAlias = aliasRankBySection.get(qSecId);
        const rFts = ftsRankBySection.get(qSecId);
        const rDense = denseRankBySection.get(qSecId);
        const carryoverBoost = carryoverBoostBySection.get(qSecId) ?? 0;

        const aliasComponent = aliasBoostBySection.get(qSecId) ?? 0;
        const bm25Val = ftsScoreBySection.get(qSecId) ?? 0;
        const cosVal = denseScoreBySection.get(qSecId) ?? 0;
        const baseRrfScore = computeHybridSectionRrfBaseScore({
            aliasBoost: aliasComponent,
            rAlias: rAlias ?? null,
            rFts,
            rDense,
            bm25Val,
            cosVal,
            rawDenseVal: rawDenseScoreBySection.get(qSecId) ?? 0,
            topBm25,
            topCosine,
            isLexicalMode,
            safeRrfK,
        });
        const isEntityAnchored = isEntityAnchoredForSection(secRec.qPageId, secRec.page, secRec.sec);
        const structMult = computeStructuralRrfMultiplier({
            sec: secRec.sec,
            quality: sectionQualityById.get(qSecId),
            pageSectionCount: (sectionsByPage.get(secRec.qPageId) ?? []).length,
            rAlias,
            bm25Val,
            cosVal,
            isEntityAnchored,
            isBroadQuery,
            inDegree: inDegreeByPage.get(secRec.qPageId) ?? 0,
            maxInDegree,
            totalAllowedPages,
            totalAllowedSections,
        });
        const nonCarryoverRrf = baseRrfScore * structMult;
        const nonAliasRrf = Math.max(0, (baseRrfScore - aliasComponent) * structMult);
        const secContentBm25ForCap = contentBm25BySection.get(qSecId) ?? 0;
        const passesSafetyNetForCap = !isLexicalSafetyNetOnly
            || secContentBm25ForCap >= 5.0
            || (secContentBm25ForCap >= 2.2 && (rawDenseScoreBySection.get(qSecId) ?? 0) >= 0.22);
        if (!constantQPageIds.has(secRec.qPageId) && passesSafetyNetForCap && nonCarryoverRrf > maxNonCarryoverDynamicRrf) {
            maxNonCarryoverDynamicRrf = nonCarryoverRrf;
        }
        const rrfScore = (baseRrfScore + carryoverBoost) * structMult;

        rawFused.push({
            qSecId,
            qPageId: secRec.qPageId,
            tIdx: secRec.tIdx,
            tierEntry: secRec.tierEntry,
            section: secRec.sec,
            page: secRec.page,
            entityKey: resolveSectionEntityKey(secRec.qPageId, secRec.sec, { totalAllowedPages, totalAllowedSections }),
            isEntityAnchored,
            rrfScore,
            nonCarryoverRrf,
            nonAliasRrf,
            hasCarryover: carryoverBoost > 0,
            carryoverDamping: carryoverDampingBySection.get(qSecId) ?? 0,
            rAlias: rAlias ?? null,
            aliasDamping: aliasDampingBySection.get(qSecId) ?? 0,
            rFts: rFts ?? null,
            rDense: rDense ?? null,
            bm25: bm25Val,
            cosine: cosVal,
        });
    }

    applyHierarchicalEntityLeadSmoothing(rawFused, {
        totalAllowedPages,
        totalAllowedSections,
        isLexicalMode,
        sectionQualityById,
        sectionsByPage,
        rawDenseScoreBySection,
        isConstantPage: item => constantQPageIds.has(item.qPageId),
        getPageKey: item => item.qPageId,
        getSecId: item => item.qSecId,
    });
    for (const item of rawFused) {
        const secContentBm25ForCap = contentBm25BySection.get(item.qSecId) ?? 0;
        const passesSafetyNetForCap = !isLexicalSafetyNetOnly
            || secContentBm25ForCap >= 5.0
            || (secContentBm25ForCap >= 2.2 && (rawDenseScoreBySection.get(item.qSecId) ?? 0) >= 0.22);
        if (!constantQPageIds.has(item.qPageId) && passesSafetyNetForCap && item.nonCarryoverRrf > maxNonCarryoverDynamicRrf) {
            maxNonCarryoverDynamicRrf = item.nonCarryoverRrf;
        }
    }

    const fused = rawFused.map(item => (
        item.hasCarryover && item.rAlias === null && maxNonCarryoverDynamicRrf > 0
            ? { ...item, rrfScore: Math.min(item.rrfScore, maxNonCarryoverDynamicRrf * 0.90) }
            : item
    ));

    fused.sort((a, b) => (b.rrfScore - a.rrfScore) || (a.tIdx - b.tIdx));

    // --- Pass 1: Primary Sections (Single Shared Token Budget w/ Bounded Skipping & RRF Floor) ---
    const hasDualSignalCandidate = fused.some(item => item.rFts !== null && item.rDense !== null);
    const wantWorldDirector =
        enableWorldDirector === true &&
        !isLowConfidenceGate &&
        !isDirectRecallOrQuestionTurn(rawLatest) &&
        !isPhaticTurn;
    const isExcludedDirectorPage = wantWorldDirector
        ? _createDirectorExclusionChecker(excludeDirectorPageIds, allAllowedPageRecs, rec => rec.page)
        : null;
    const eligibleDirectorRecs = wantWorldDirector
        ? allAllowedPageRecs.filter(rec =>
            isDirectorEntityType(rec.page.entityType) &&
            !constantQPageIds.has(rec.qPageId) &&
            !selectiveBlockedQPageIds.has(rec.qPageId) &&
            !isExcludedDirectorPage(rec.page),
        )
        : [];
    const directorTailReserve = (wantWorldDirector && eligibleDirectorRecs.length > 0 && safeBudget > 800)
        ? Math.min(WORLD_DIRECTOR_MAX_TOKENS, safeBudget - 800)
        : 0;
    const dynamicPass12Budget = safeBudget - directorTailReserve;

    const maxCarryoverSelections = safeBudget >= 1200 ? 3 : (safeBudget >= 600 ? 2 : 1);
    const lowConfBaseCap = (hasDualSignalCandidate || topContentBm25 >= 8.0) ? 2 : 1;
    const effectiveMaxPrimary = isLowConfidenceGate
        ? Math.min(safeMaxPrimary, carryoverBoostBySection.size > 0 ? Math.max(2, lowConfBaseCap) : lowConfBaseCap)
        : budgetScaledPrimary;
    const effectivePassRrfFloorRatio = isLexicalSafetyNetOnly ? 0.75 : PASS_RRF_FLOOR_RATIO;
    const hardPassRrfFloorRatio = (isLexicalSafetyNetOnly && carryoverBoostBySection.size === 0)
        ? effectivePassRrfFloorRatio
        : Math.min(effectivePassRrfFloorRatio, EXPLICIT_ALIAS_RRF_FLOOR_RATIO);
    const maxNeighborSummaries = safeBudget >= 1600 ? 4 : 3;
    const reservedHopBudget = (safeExpandHops > 0 && !isLexicalSafetyNetOnly)
        ? Math.min(safeBudget >= 1600 ? 120 : 90, Math.floor(dynamicPass12Budget * 0.20))
        : 0;
    const primaryCap = Math.max(0, dynamicPass12Budget - reservedHopBudget);
    const maxPass1Window = effectiveMaxPrimary <= 5 ? 14 : effectiveMaxPrimary * 3;

    const {
        selectedDynamicHits,
        selectedIndices,
        selectedEntityKeys,
        perPageSectionCount,
        selectedCarryoverCount: pass1CarryoverCount,
        pass1Tokens,
    } = selectPass1HitsWithMmr({
        fused,
        effectiveMaxPrimary,
        maxPass1Window,
        primaryCap,
        safeBudget,
        hardPassRrfFloorRatio,
        effectivePassRrfFloorRatio,
        maxCarryoverSelections,
        isLexicalSafetyNetOnly,
        contentTerms,
        getSectionVector: anyQueryVec
            ? (qSecId => {
                const rec = sectionsById.get(qSecId);
                if (!rec || !tierHasEmbeddedByIdx.get(rec.tIdx)) return null;
                const ts = tierStates[rec.tIdx];
                if (!queryVecByEmbedderId.get(ts.tierEntry.index.embedder.id)) return null;
                return ts.snap.getSectionVector(rec.sec.section_id);
            })
            : null,
        contentBm25BySection,
        contentMatchedTermsBySection,
        rawDenseScoreBySection,
        totalGazetteerHits,
        sectionsByPage,
        totalAllowedPages,
        totalAllowedSections,
        isConstantPage: item => constantQPageIds.has(item.qPageId),
        isSelfCard: item => Boolean(characterMode === 'character' && activeCharQPageIds.has(item.qPageId)),
        getPageKey: item => item.qPageId,
        getSecId: item => item.qSecId,
        isEntityAnchored: item => isEntityAnchoredForSection(item.qPageId, item.page, item.section),
        renderPrompt,
        trimFirstHit: (item, budget) => trimSingleHitToBudget(
            item,
            budget,
            h => h.qPageId,
            compactBodyMap ? { compactBodyMap, getSectionKey: h => h.qSecId } : null,
        ),
    });
    let selectedCarryoverCount = pass1CarryoverCount;

    const selectedDynamicPageIds = new Set(selectedDynamicHits.map(h => h.qPageId));
    let hasDynamicDirectorHit = selectedDynamicHits.some(h => isDirectorEntityType(h.page.entityType));
    const activePass2Ceiling = hasDynamicDirectorHit ? safeBudget : (safeBudget - directorTailReserve);

    // --- Pass 2: Cross-Tier 1-Hop [[wikilink]] Bidirectional Neighbor Expansion (Parent-Salience & Query-Relevance Ranked) ---
    const neighborSummaries = [];
    const remainingNeighborSummaries = [];
    const pass2BudgetCap = Math.min(activePass2Ceiling, pass1Tokens + reservedHopBudget);
    if (safeExpandHops > 0 && !isLexicalSafetyNetOnly && selectedDynamicPageIds.size > 0) {
        const neighborCandidates = [];
        const excludedNeighborPages = new Set([...constantQPageIds, ...selectedDynamicPageIds]);
        const neighborCandByQPageId = new Map();

        const upsertDynamicNeighbor = (targetPageRec, hit, hitIdx, relationType, direction, directionRank) => {
            if (!targetPageRec || excludedNeighborPages.has(targetPageRec.qPageId) || selectiveBlockedQPageIds.has(targetPageRec.qPageId)) {
                return;
            }
            const hitIsAnchored = Boolean(hit.rAlias !== null || hit.hasCarryover || hit.isEntityAnchored);
            const existing = neighborCandByQPageId.get(targetPageRec.qPageId);
            if (existing) {
                if (hitIsAnchored) existing.hasAnchoredParent = true;
                if (hitIdx < existing.hitOrder) {
                    existing.hitOrder = hitIdx;
                }
                if (directionRank < existing.directionRank) {
                    existing.direction = direction;
                    existing.scoreDirection = direction;
                    existing.directionRank = directionRank;
                    existing.viaTitle = hit.page.title;
                    existing.relationType = relationType;
                }
                return;
            }
            const cand = {
                pageRec: targetPageRec,
                viaTitle: hit.page.title,
                relationType,
                direction,
                scoreDirection: direction,
                directionRank,
                hitOrder: hitIdx,
                origOrder: neighborCandidates.length,
                hasAnchoredParent: hitIsAnchored,
                queryScore: 0,
            };
            neighborCandByQPageId.set(targetPageRec.qPageId, cand);
            neighborCandidates.push(cand);
        };

        // 1. Outgoing links from primary matched pages (highest tie-break priority).
        for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
            const hit = selectedDynamicHits[hitIdx];
            const outLinks = getTierOutLinks(hit.tIdx, hit.page.pageId);
            for (const l of outLinks) {
                const targetPageRec = unifiedByLookupKey.get(l.to_target_key);
                upsertDynamicNeighbor(targetPageRec, hit, hitIdx, l.relation_type, 'outgoing', 0);
            }
        }

        // 2. Incoming backlinks across all active tiers (secondary tie-break priority).
        for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
            const hit = selectedDynamicHits[hitIdx];
            const keysToCheck = [...new Set([
                hit.page.titleKey,
                hit.page.relLookupKey ?? normalizeLookupKey(hit.page.relPath),
                hit.page.pageId,
                hit.page.pageIdLookupKey ?? normalizeLookupKey(hit.page.pageId),
                ...(hit.page.aliasLookupKeys ?? hit.page.aliases.map(normalizeLookupKey)),
            ].filter(Boolean))];
            for (const tKey of keysToCheck) {
                for (let tIdx = 0; tIdx < tierStates.length; tIdx++) {
                    const ts = tierStates[tIdx];
                    const inLinks = ts.snap.inLinksByTarget.get(tKey) ?? [];
                    for (const l of inLinks) {
                        const sourcePageRec = ts.allowedById.get(l.from_page_id);
                        upsertDynamicNeighbor(sourcePageRec, hit, hitIdx, l.relation_type, 'incoming', 1);
                    }
                }
            }
        }

        // 3. Outgoing links from active constant hub pages across tiers (when dynamic gate already passed).
        for (let constIdx = 0; constIdx < activeConstantPageRecs.length; constIdx++) {
            const cRec = activeConstantPageRecs[constIdx];
            const outLinks = getTierOutLinks(cRec.tIdx, cRec.page.pageId);
            for (const l of outLinks) {
                const targetPageRec = unifiedByLookupKey.get(l.to_target_key);
                if (!targetPageRec || excludedNeighborPages.has(targetPageRec.qPageId) || neighborCandByQPageId.has(targetPageRec.qPageId) || selectiveBlockedQPageIds.has(targetPageRec.qPageId)) continue;
                const targetSecs = sectionsByPage.get(targetPageRec.qPageId) ?? [];
                if (!_isConstantHubNeighborEligible(
                    targetPageRec.page,
                    targetSecs,
                    sr => sr.qSecId,
                    { ftsScoreBySection, contentBm25BySection, rawDenseScoreBySection, aliasBoostBySection, wantWorldDirector },
                )) {
                    continue;
                }
                const cand = {
                    pageRec: targetPageRec,
                    viaTitle: cRec.page.title,
                    relationType: l.relation_type,
                    direction: 'outgoing',
                    scoreDirection: 'constant_outgoing',
                    directionRank: 2,
                    hitOrder: selectedDynamicHits.length + constIdx,
                    origOrder: neighborCandidates.length,
                    hasAnchoredParent: true,
                    queryScore: 0,
                };
                neighborCandByQPageId.set(targetPageRec.qPageId, cand);
                neighborCandidates.push(cand);
            }
        }

        const survivingNeighbors = [];
        for (const cand of neighborCandidates) {
            const pageSecs = sectionsByPage.get(cand.pageRec.qPageId) ?? [];
            const baseQueryScore = computeNeighborQueryScore(
                pageSecs,
                sr => sr.qSecId,
                {
                    rawDenseScoreBySection,
                    ftsScoreBySection,
                    aliasBoostBySection,
                    safeRrfK,
                    direction: cand.scoreDirection ?? cand.direction,
                    getSecObj: sr => sr.sec,
                    sectionQualityById,
                    isBroadQuery,
                    totalAllowedPages,
                    totalAllowedSections,
                    inDegree: inDegreeByPage.get(cand.pageRec.qPageId) ?? 0,
                    maxInDegree,
                },
            );
            if (
                cand.directionRank < 2
                && !cand.hasAnchoredParent
                && cand.hitOrder >= PASS2_TAIL_NEIGHBOR_MIN_HIT_ORDER
                && baseQueryScore < PASS2_TAIL_NEIGHBOR_MIN_QUERY_SCORE
            ) {
                continue;
            }
            cand.queryScore = baseQueryScore;
            survivingNeighbors.push(cand);
        }
        if (survivingNeighbors.length > 0) {
            const isPprConstantRec = rec =>
                constantQPageIds.has(rec.qPageId) ||
                (rec.page.isConstant && !rec.tierEntry.unpinnedSet.has(rec.page.relPath));
            const isPprBlockedRec = rec => selectiveBlockedQPageIds.has(rec.qPageId);
            let eligibleVertexCount = 0;
            for (let i = 0; i < allAllowedPageRecs.length && eligibleVertexCount < 3; i++) {
                const rec = allAllowedPageRecs[i];
                if (!isPprConstantRec(rec) && !isPprBlockedRec(rec)) {
                    eligibleVertexCount += 1;
                }
            }
            if (eligibleVertexCount >= 3) {
                const pprLinks = [];
                for (let t = 0; t < tierStates.length; t++) {
                    const ts = tierStates[t];
                    if (ts.allowedPages.length === 0) continue;
                    const links = ts.snap.allLinks;
                    for (let i = 0; i < links.length; i++) {
                        const row = links[i];
                        if (!row.to_target_key) continue;
                        const srcPageRec = ts.allowedById.get(row.from_page_id);
                        if (!srcPageRec || isPprBlockedRec(srcPageRec) || isPprConstantRec(srcPageRec)) continue;
                        const targetPageRec = unifiedByLookupKey.get(row.to_target_key);
                        if (!targetPageRec || targetPageRec.qPageId === srcPageRec.qPageId || isPprConstantRec(targetPageRec) || isPprBlockedRec(targetPageRec)) continue;
                        pprLinks.push({ fromKey: srcPageRec.qPageId, toTargetKey: row.to_target_key });
                    }
                }
                const pprResult = pprLinks.length > 0
                    ? computeTargetDegreeDampedPpr({
                        allowedEntries: allAllowedPageRecs,
                        byLookupKey: unifiedByLookupKey,
                        linkEdges: pprLinks,
                        fused,
                        getEntryKey: rec => rec.qPageId,
                        getEntryPage: rec => rec.page,
                        getFusedKey: item => item.qPageId,
                        isConstantEntry: isPprConstantRec,
                        isBlockedEntry: isPprBlockedRec,
                        isSelfCardKey: qId => activeCharQPageIds.has(qId),
                        characterMode,
                    })
                    : null;
                if (pprResult?.pprByPageId) {
                    for (let i = 0; i < survivingNeighbors.length; i++) {
                        const cand = survivingNeighbors[i];
                        const hm = pprResult.pprByPageId.get(cand.pageRec.qPageId);
                        if (!hm || !(hm.relPpr > 0)) continue;
                        const multiAnchorBonus = hm.seededNbrs >= 2 ? 0.25 * Math.min(2, hm.seededNbrs - 1) : 0;
                        cand.queryScore += 0.85 * hm.relPpr + multiAnchorBonus;
                    }
                }
            }
        }
        survivingNeighbors.sort((a, b) =>
            (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
            (a.directionRank - b.directionRank) ||
            (a.hitOrder - b.hitOrder) ||
            (a.origOrder - b.origOrder) ||
            (a.pageRec.tIdx - b.pageRec.tIdx),
        );

        for (const cand of survivingNeighbors) {
            const { page, tierEntry } = cand.pageRec;
            const secretTag = page.visibility === 'secret' && page.knownBy.length
                ? ` [Secret — Known only by: ${page.knownBy.join(', ')}]`
                : '';
            const snippet = trimNeighborSummarySnippet(page.leadSummary, PASS2_SNIPPET_MAX_TOKENS);
            const line = `- ${page.title} (${page.entityType}): ${snippet}${secretTag}`;
            const candidateSummary = {
                qPageId: cand.pageRec.qPageId,
                pageId: page.pageId,
                title: page.title,
                entityType: page.entityType,
                relationType: cand.relationType,
                direction: cand.direction,
                viaTitle: cand.viaTitle,
                line,
                tier: tierEntry.tier,
                vaultId: tierEntry.vaultId,
            };
            if (
                neighborSummaries.length < maxNeighborSummaries &&
                estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass2BudgetCap
            ) {
                neighborSummaries.push(candidateSummary);
            } else if (remainingNeighborSummaries.length < maxNeighborSummaries + 2) {
                remainingNeighborSummaries.push(candidateSummary);
            }
        }
    }

    // --- Pass 3: Reclaim unused `reservedHopBudget` for remaining primary candidates (marginal-coverage ordered) ---
    const pass3RrfFloor = selectedDynamicHits.length > 0
        ? selectedDynamicHits[0].rrfScore * effectivePassRrfFloorRatio
        : 0;
    const pass3HardRrfFloor = selectedDynamicHits.length > 0
        ? selectedDynamicHits[0].rrfScore * hardPassRrfFloorRatio
        : 0;
    const rawPass3Candidates = [];
    for (let i = 0; i < fused.length; i++) {
        if (selectedIndices.has(i)) continue;
        const item = fused[i];
        if (constantQPageIds.has(item.qPageId)) continue;
        const isPureCarryover = Boolean(item.hasCarryover && item.rAlias === null);
        if (isPureCarryover && selectedCarryoverCount >= maxCarryoverSelections) continue;
        if (isLexicalSafetyNetOnly) {
            const secContentBm25 = contentBm25BySection.get(item.qSecId) ?? 0;
            const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(item.qSecId) ?? 0) >= 0.22;
            const allowLowConfCarryover = isPureCarryover && selectedDynamicHits.length > 0 && selectedCarryoverCount < 1;
            if (secContentBm25 < 5.0 && !isCorroborated && !allowLowConfCarryover) continue;
        }
        if (selectedDynamicHits.length > 0) {
            if (item.rrfScore < pass3HardRrfFloor) break;
            const qualifiesExtendedFloor =
                (item.rAlias !== null && (item.aliasDamping ?? 0) >= 0.70) ||
                (isPureCarryover && (item.carryoverDamping ?? 0) >= 0.70);
            if (item.rrfScore < pass3RrfFloor && !qualifiesExtendedFloor) {
                continue;
            }
        }
        rawPass3Candidates.push({ idx: i, item });
    }
    const pass3Candidates = orderPass3ByMarginalCoverage(
        rawPass3Candidates,
        renderPrompt(selectedDynamicHits, neighborSummaries),
        contentTerms,
    );
    const pass3MidPageCap = safeBudget >= 1800 ? 5 : (safeBudget > 1200 ? 4 : 3);
    const pass3TopRrf = selectedDynamicHits[0]?.rrfScore ?? 0;
    for (const entry of pass3Candidates) {
        const { idx: i, item } = entry;
        if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
        const isPureCarryover = Boolean(item.hasCarryover && item.rAlias === null);
        if (isPureCarryover && selectedCarryoverCount >= maxCarryoverSelections) continue;
        if (isLexicalSafetyNetOnly && isPureCarryover && selectedCarryoverCount >= 1) continue;
        const isAnchoredPass3 = Boolean(
            (item.rAlias !== null && (item.aliasDamping ?? 0) >= 0.70) ||
            (item.hasCarryover && (item.carryoverDamping ?? 0) >= 0.70) ||
            isEntityAnchoredForSection(item.qPageId, item.page, item.section),
        );
        const pass3NovelGain = (entry.marginalScore ?? item.rrfScore) > item.rrfScore + 1e-9 ? 1 : 0;
        if (shouldStopAtTailRrfCliff({
            item,
            topRrf: pass3TopRrf,
            selectedCount: selectedDynamicHits.length,
            isAnchored: isAnchoredPass3,
            isDominantEntitySibling: selectedEntityKeys.has(item.entityKey),
            novelGain: pass3NovelGain,
        })) {
            continue;
        }
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(item.qPageId);
        const pageSectionCount = (sectionsByPage.get(item.qPageId) ?? []).length;
        const maxPerPage = isSelfCard
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : (safeBudget > 600 || pageSectionCount >= 4 ? Math.min(effectiveMaxPrimary, pass3MidPageCap) : 2);
        const pageCount = perPageSectionCount.get(item.qPageId) ?? 0;
        if (pageCount >= maxPerPage) continue;

        const itemIsDirectorType = isDirectorEntityType(item.page.entityType);
        const pass3Ceiling = hasDynamicDirectorHit
            ? safeBudget
            : (safeBudget - directorTailReserve);
        const candidateHits = [...selectedDynamicHits, item];
        const pass3CandidateTokens = estimateTokens(renderPrompt(candidateHits, neighborSummaries));
        if (pass3CandidateTokens <= pass3Ceiling) {
            if (!passesHighBudgetUnanchoredTailGate({
                item,
                topHit: selectedDynamicHits[0],
                safeBudget,
                selectedCount: selectedDynamicHits.length,
                candidateTokens: pass3CandidateTokens,
                selectedEntityKeys,
                effectivePassRrfFloorRatio,
                secContentBm25: contentBm25BySection.get(item.qSecId) ?? 0,
                secContentMatchedTerms: contentMatchedTermsBySection.get(item.qSecId) ?? 0,
                rawCosine: rawDenseScoreBySection.get(item.qSecId) ?? item.cosine ?? 0,
                totalGazetteerHits,
            })) {
                continue;
            }
            selectedDynamicHits.push(item);
            selectedIndices.add(i);
            selectedEntityKeys.add(item.entityKey);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
            if (isPureCarryover) selectedCarryoverCount += 1;
            if (itemIsDirectorType) {
                hasDynamicDirectorHit = true;
            }
        }
    }

    // --- Pass 3b: Fill leftover tail budget (after Pass 3 primary reclamation) with deferred relevant neighbors ---
    const finalDynamicPageIds = new Set(selectedDynamicHits.map(h => h.qPageId));
    const pass3bCeiling = hasDynamicDirectorHit ? safeBudget : (safeBudget - directorTailReserve);
    if (safeExpandHops > 0 && neighborSummaries.length < maxNeighborSummaries && remainingNeighborSummaries.length > 0) {
        for (const candidateSummary of remainingNeighborSummaries) {
            if (neighborSummaries.length >= maxNeighborSummaries) break;
            if (finalDynamicPageIds.has(candidateSummary.qPageId)) continue;
            if (estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass3bCeiling) {
                neighborSummaries.push(candidateSummary);
            }
        }
    }
    const neighborQPageIds = new Set(neighborSummaries.map(n => n.qPageId).filter(Boolean));
    for (const n of neighborSummaries) {
        delete n.qPageId;
    }

    const combinedHits = [...pinnedHits, ...selectedDynamicHits];
    const gatedOut = combinedHits.length === 0;

    // --- Opt-In World Director (`enableWorldDirector === true`) ---
    const dynamicBaseTokens = selectedDynamicHits.length > 0
        ? estimateTokens(renderPrompt(selectedDynamicHits, neighborSummaries))
        : 0;
    const hasDirectorHeadroom = (safeBudget - dynamicBaseTokens) >= WORLD_DIRECTOR_MIN_HEADROOM_TOKENS;
    let directorHook = null;
    let directorBlock = '';
    if (
        wantWorldDirector
        && hasDirectorHeadroom
        && selectedDynamicHits.length > 0
        && !hasDynamicDirectorHit
        && eligibleDirectorRecs.length > 0
    ) {
        const aliasClaimCount = _buildUnambiguousAliasMap(allAllowedPageRecs, rec => rec.page);
        const allowedRecByQId = new Map(allAllowedPageRecs.map(rec => [rec.qPageId, rec]));
        const anchorQPageIds = new Set([...constantQPageIds, ...finalDynamicPageIds]);
        const anchorOutTargetKeys = new Set();
        const anchorCanonicalKeys = new Set();
        for (const anchorQId of anchorQPageIds) {
            const anchorRec = allowedRecByQId.get(anchorQId);
            if (!anchorRec) continue;
            for (const k of _collectPageCanonicalTargetKeys(anchorRec.page, aliasClaimCount)) {
                anchorCanonicalKeys.add(k);
            }
            for (const l of getTierOutLinks(anchorRec.tIdx, anchorRec.page.pageId)) {
                if (l.to_target_key) anchorOutTargetKeys.add(l.to_target_key);
            }
        }

        const directorCandidates = [];
        for (const candRec of eligibleDirectorRecs) {
            if (finalDynamicPageIds.has(candRec.qPageId) || neighborQPageIds.has(candRec.qPageId)) continue;
            let isConnected = 0;
            if (anchorQPageIds.size > 0) {
                const candKeys = _collectPageCanonicalTargetKeys(candRec.page, aliasClaimCount);
                for (const k of candKeys) {
                    if (anchorOutTargetKeys.has(k)) {
                        isConnected = 1;
                        break;
                    }
                }
                if (!isConnected) {
                    for (const outKey of anchorOutTargetKeys) {
                        if (unifiedByLookupKey.get(outKey)?.qPageId === candRec.qPageId) {
                            isConnected = 1;
                            break;
                        }
                    }
                }
                if (!isConnected) {
                    for (const l of getTierOutLinks(candRec.tIdx, candRec.page.pageId)) {
                        const tk = l.to_target_key;
                        if (!tk) continue;
                        if (anchorCanonicalKeys.has(tk)) {
                            isConnected = 1;
                            break;
                        }
                        const resolved = unifiedByLookupKey.get(tk);
                        if (resolved && anchorQPageIds.has(resolved.qPageId)) {
                            isConnected = 1;
                            break;
                        }
                    }
                }
            }

            const pageSecs = sectionsByPage.get(candRec.qPageId) ?? [];
            const queryScore = computeNeighborQueryScore(
                pageSecs,
                sr => sr.qSecId,
                {
                    rawDenseScoreBySection,
                    ftsScoreBySection,
                    aliasBoostBySection,
                    safeRrfK,
                    direction: 'director',
                    getSecObj: sr => sr.sec,
                    sectionQualityById,
                    isBroadQuery,
                    totalAllowedPages,
                    totalAllowedSections,
                    inDegree: inDegreeByPage.get(candRec.qPageId) ?? 0,
                    maxInDegree,
                },
            );
            directorCandidates.push({
                pageRec: candRec,
                page: candRec.page,
                tIdx: candRec.tIdx,
                pageSecs,
                isConnected,
                queryScore,
            });
        }

        directorCandidates.sort((a, b) =>
            (b.isConnected - a.isConnected) ||
            (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
            (a.tIdx - b.tIdx) ||
            a.page.pageId.localeCompare(b.page.pageId),
        );

        for (const cand of directorCandidates) {
            const fitted = _buildFittedDirectorHookBlock({
                page: cand.page,
                pageSecs: cand.pageSecs,
                getSecObj: sr => sr.sec,
                selectedDynamicHits,
                neighborSummaries,
                renderPrompt,
                safeBudget,
            });
            if (fitted) {
                directorBlock = fitted;
                directorHook = {
                    pageId: cand.page.pageId,
                    title: cand.page.title,
                    entityType: cand.page.entityType,
                };
                break;
            }
        }
    }

    const hasDynamicContent = selectedDynamicHits.length > 0 || Boolean(directorBlock);
    const dynamicPrompt = hasDynamicContent
        ? clampPromptToBudget(renderPrompt(selectedDynamicHits, neighborSummaries, directorBlock, compactStats), safeBudget)
        : '';
    const injectedPrompt = pinnedHits.length > 0
        ? (hasDynamicContent ? renderPrompt(combinedHits, neighborSummaries, directorBlock, null) : pinnedPrompt)
        : dynamicPrompt;
    const finalTokens = estimateTokens(injectedPrompt);

    const telemetry = {
        topBm25: Math.max(0, Number(topBm25.toFixed(3))),
        topCosine: Math.max(0, Number(topCosine.toFixed(4))),
        gazetteerHits: gatedOut ? 0 : totalGazetteerHits,
        effectiveEmbedderMode,
        embedderFallbackReason,
        pinnedCount,
        pinnedTokenEstimate,
        directorHook,
    };
    if (enableCompactLore === true) {
        telemetry.compactLoreAppliedCount = compactStats?.appliedCount ?? 0;
        telemetry.compactTokensSaved = compactStats?.tokensSaved ?? 0;
    }

    return {
        injectedPrompt,
        pinnedPrompt,
        dynamicPrompt,
        tokenEstimate: finalTokens,
        pinnedCount,
        pinnedTokenEstimate,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        gatedOut,
        directorHook,
        hits: combinedHits.map(mapHit),
        neighborSummaries,
        telemetry,
    };
}

/**
 * Passive, read-only SQLite-backed page reader for opt-in multi-hop agent lookup (`vault_read_page`).
 * Enforces cross-tier precedence, `visibility: secret` / `known_by` epistemic gating,
 * zero existence leaks, `tokenBudget` accumulation, and `escapeStMacros()` on every returned string.
 */
export async function readVaultPageUnified({
    tiers = [],
    target = '',
    heading = '',
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = '',
    tokenBudget = 600,
} = {}) {
    const safeKnowerContext = typeof knowerContextText === 'string' ? knowerContextText : '';
    const parsedBudget = Number(tokenBudget);
    const safeBudget = (
        tokenBudget !== null
        && tokenBudget !== ''
        && typeof tokenBudget !== 'boolean'
        && Number.isFinite(parsedBudget)
    )
        ? Math.min(2500, Math.max(80, Math.floor(parsedBudget)))
        : 600;

    const dedupedTiers = _normalizeAndSortTiers(tiers);
    const trimmedTarget = String(target ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
    const pipeIdx = trimmedTarget.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? trimmedTarget.slice(0, pipeIdx) : trimmedTarget).trim();
    if (dedupedTiers.length === 0 || !withoutAlias) {
        return { found: false };
    }

    const { tierStates, allAllowedPageRecs } = await _loadUnifiedTiersAndVisibility({
        dedupedTiers,
        activeCharacter,
        characterMode,
        knowerContextText: safeKnowerContext,
        fallbackKnowerText: '',
        requireEmbeddings: false,
    });
    if (allAllowedPageRecs.length === 0) {
        return { found: false };
    }

    const { pageRec: matchedRec, fragment } = _resolveAllowedTargetPage(allAllowedPageRecs, target);
    if (!matchedRec) {
        return { found: false };
    }

    const { tierEntry, page } = matchedRec;
    const allPageSections = (tierStates[matchedRec.tIdx].snap.sectionsByPage.get(page.pageId) ?? [])
        .slice()
        .sort((a, b) => a.section_ord - b.section_ord);

    const availableHeadings = allPageSections.map(sec => escapeStMacros(sec.heading_path));
    const explicitHeading = String(heading ?? '').trim();
    const effectiveHeading = explicitHeading || fragment;

    let candidateSections = allPageSections;
    if (effectiveHeading) {
        const needle = effectiveHeading.normalize('NFC').replace(/[’']/g, "'").trim().toLowerCase();
        candidateSections = allPageSections.filter(sec => {
            const hp = String(sec.heading_path ?? '').normalize('NFC').replace(/[’']/g, "'");
            if (hp.toLowerCase().includes(needle)) return true;
            const leafRaw = String(hp.split(' > ').pop() ?? '').trim();
            const leafStripped = leafRaw.replace(/\s*\(Part\s+\d+\)\s*$/i, '').trim();
            return leafRaw.toLowerCase() === needle || leafStripped.toLowerCase() === needle;
        });
    }

    const selectedSections = [];
    let cumulativeTokens = 0;
    let truncated = false;

    for (const sec of candidateSections) {
        const secBody = String(sec.raw_body ?? '');
        const secTokens = estimateTokens(secBody);
        if (selectedSections.length === 0) {
            if (secTokens <= safeBudget) {
                selectedSections.push({
                    sectionId: sec.section_id,
                    sectionOrd: sec.section_ord,
                    headingPath: sec.heading_path,
                    content: secBody,
                    tokenEstimate: secTokens,
                });
                cumulativeTokens += secTokens;
            } else {
                const truncatedBody = _truncateSectionBodyToBudget(secBody, safeBudget);
                const truncTokens = estimateTokens(truncatedBody);
                selectedSections.push({
                    sectionId: sec.section_id,
                    sectionOrd: sec.section_ord,
                    headingPath: sec.heading_path,
                    content: truncatedBody,
                    tokenEstimate: truncTokens,
                });
                cumulativeTokens += truncTokens;
                truncated = true;
                break;
            }
        } else if (cumulativeTokens + secTokens <= safeBudget) {
            selectedSections.push({
                sectionId: sec.section_id,
                sectionOrd: sec.section_ord,
                headingPath: sec.heading_path,
                content: secBody,
                tokenEstimate: secTokens,
            });
            cumulativeTokens += secTokens;
        } else {
            truncated = true;
            break;
        }
    }

    return {
        found: true,
        tier: tierEntry.tier,
        vaultId: tierEntry.vaultId,
        pageId: escapeStMacros(page.pageId),
        relPath: escapeStMacros(page.relPath),
        title: escapeStMacros(page.title),
        entityType: escapeStMacros(page.entityType),
        aliases: page.aliases.map(escapeStMacros),
        tags: page.tags.map(escapeStMacros),
        visibility: page.visibility,
        knownBy: page.knownBy.map(escapeStMacros),
        leadSummary: escapeStMacros(page.leadSummary),
        totalSections: allPageSections.length,
        returnedSections: selectedSections.length,
        truncated,
        tokenEstimate: cumulativeTokens,
        availableHeadings,
        sections: selectedSections.map(s => ({
            sectionId: escapeStMacros(s.sectionId),
            sectionOrd: s.sectionOrd,
            headingPath: escapeStMacros(s.headingPath),
            content: escapeStMacros(s.content),
            tokenEstimate: s.tokenEstimate,
        })),
    };
}

/**
 * Passive, read-only SQLite-backed 1-hop graph neighbor reader (`vault_neighbors`).
 * Enforces cross-tier precedence, `visibility: secret` / `known_by` epistemic gating,
 * zero existence leaks on outgoing/backlink targets, and `escapeStMacros()` on every string.
 */
export async function queryVaultNeighborsUnified({
    tiers = [],
    target = '',
    direction = 'both',
    relationType = '',
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = '',
    limit = 25,
} = {}) {
    if (typeof direction !== 'string') {
        const err = new Error(`Invalid direction '${direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.`);
        err.statusCode = 400;
        throw err;
    }
    let normDirection = direction.trim().toLowerCase();
    if (normDirection === 'incoming') normDirection = 'backlinks';
    if (normDirection !== 'both' && normDirection !== 'outgoing' && normDirection !== 'backlinks') {
        const err = new Error(`Invalid direction '${direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.`);
        err.statusCode = 400;
        throw err;
    }

    const safeKnowerContext = typeof knowerContextText === 'string' ? knowerContextText : '';
    const rawRelFilter = String(relationType ?? '').trim();
    const normRelFilter = rawRelFilter
        ? (/[\p{L}\p{N}]/u.test(rawRelFilter) ? normalizePredicate(rawRelFilter) : '\0__INVALID_PREDICATE__')
        : '';
    const parsedLimit = Number(limit);
    const safeLimit = (
        limit !== null
        && limit !== ''
        && typeof limit !== 'boolean'
        && Number.isFinite(parsedLimit)
    )
        ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
        : 25;

    const dedupedTiers = _normalizeAndSortTiers(tiers);
    const trimmedTarget = String(target ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
    const pipeIdx = trimmedTarget.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? trimmedTarget.slice(0, pipeIdx) : trimmedTarget).trim();
    if (dedupedTiers.length === 0 || !withoutAlias) {
        return { found: false };
    }

    const {
        tierStates,
        allAllowedPageRecs,
        unifiedByLookupKey,
    } = await _loadUnifiedTiersAndVisibility({
        dedupedTiers,
        activeCharacter,
        characterMode,
        knowerContextText: safeKnowerContext,
        fallbackKnowerText: '',
        requireEmbeddings: false,
    });
    if (allAllowedPageRecs.length === 0) {
        return { found: false };
    }

    const { pageRec: matchedRec } = _resolveAllowedTargetPage(allAllowedPageRecs, target);
    if (!matchedRec) {
        return { found: false };
    }

    const { tierEntry: matchedTier, page: matchedPage } = matchedRec;
    const outgoingLinks = [];
    const backlinks = [];

    if (normDirection === 'both' || normDirection === 'outgoing') {
        const outRows = tierStates[matchedRec.tIdx].snap.outLinksByPage.get(matchedPage.pageId) ?? [];
        for (const row of outRows) {
            if (outgoingLinks.length >= safeLimit) break;
            const relTypeStr = String(row.relation_type ?? 'mentions');
            if (normRelFilter && relTypeStr.trim().toLowerCase() !== normRelFilter) {
                continue;
            }
            const targetRec = unifiedByLookupKey.get(row.to_target_key) ?? null;
            if (targetRec) {
                outgoingLinks.push({
                    targetRaw: escapeStMacros(row.to_target_raw),
                    relationType: escapeStMacros(relTypeStr),
                    resolved: true,
                    tier: targetRec.tierEntry.tier,
                    vaultId: targetRec.tierEntry.vaultId,
                    targetPageId: escapeStMacros(targetRec.page.pageId),
                    targetRelPath: escapeStMacros(targetRec.page.relPath),
                    targetTitle: escapeStMacros(targetRec.page.title),
                    targetEntityType: escapeStMacros(targetRec.page.entityType),
                    leadSummary: escapeStMacros(targetRec.page.leadSummary),
                });
            } else {
                outgoingLinks.push({
                    targetRaw: escapeStMacros(row.to_target_raw),
                    relationType: escapeStMacros(relTypeStr),
                    resolved: false,
                    tier: null,
                    vaultId: null,
                    targetPageId: null,
                    targetRelPath: null,
                    targetTitle: null,
                    targetEntityType: null,
                    leadSummary: null,
                });
            }
        }
    }

    if (normDirection === 'both' || normDirection === 'backlinks') {
        const keysToCheck = [...new Set([
            matchedPage.titleKey,
            normalizeLookupKey(matchedPage.relPath),
            matchedPage.pageId,
            normalizeLookupKey(matchedPage.pageId),
            ...matchedPage.aliases.map(normalizeLookupKey),
            normalizeLookupKey(path.posix.basename(matchedPage.relPath, '.md')),
        ].filter(Boolean))];

        if (keysToCheck.length > 0) {
            const seenBacklinks = new Set();

            for (const ts of tierStates) {
                if (backlinks.length >= safeLimit) break;
                for (let k = 0; k < keysToCheck.length && backlinks.length < safeLimit; k++) {
                    const inRows = ts.snap.inLinksByTarget.get(keysToCheck[k]) ?? [];
                    for (const row of inRows) {
                        if (backlinks.length >= safeLimit) break;
                        const sourceRec = ts.allowedById.get(row.from_page_id);
                        if (!sourceRec || sourceRec.qPageId === matchedRec.qPageId) continue;
                        const relTypeStr = String(row.relation_type ?? 'mentions');
                        if (normRelFilter && relTypeStr.trim().toLowerCase() !== normRelFilter) {
                            continue;
                        }
                        const dedupeKey = `${sourceRec.qPageId}::${relTypeStr}`;
                        if (seenBacklinks.has(dedupeKey)) continue;
                        seenBacklinks.add(dedupeKey);
                        backlinks.push({
                            tier: sourceRec.tierEntry.tier,
                            vaultId: sourceRec.tierEntry.vaultId,
                            pageId: escapeStMacros(sourceRec.page.pageId),
                            relPath: escapeStMacros(sourceRec.page.relPath),
                            title: escapeStMacros(sourceRec.page.title),
                            entityType: escapeStMacros(sourceRec.page.entityType),
                            relationType: escapeStMacros(relTypeStr),
                            leadSummary: escapeStMacros(sourceRec.page.leadSummary),
                        });
                    }
                }
            }
        }
    }

    return {
        found: true,
        tier: matchedTier.tier,
        vaultId: matchedTier.vaultId,
        pageId: escapeStMacros(matchedPage.pageId),
        relPath: escapeStMacros(matchedPage.relPath),
        title: escapeStMacros(matchedPage.title),
        entityType: escapeStMacros(matchedPage.entityType),
        leadSummary: escapeStMacros(matchedPage.leadSummary),
        outgoingLinks,
        backlinks,
    };
}

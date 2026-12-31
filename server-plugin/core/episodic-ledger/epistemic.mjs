/**
 * RavenVault Episodic Ledger epistemic visibility gate, false-belief isolation, search term & DF scoring.
 */
import { normalizeLookupKey } from '../markdown-parser.mjs';
import { DEFAULT_NARRATIVE_CLOCK, extractTemporalFtsPhrases, formatTemporalTag } from '../temporal-anchor.mjs';
import {
    CHITCHAT_TERMS,
    CJK_SCRIPT_RE,
    ENGLISH_STOPWORDS,
    escapeRegExp,
    fastNfc,
    formatStandardEdgeLine,
    formatTimePrefix,
    isUnresolvedThreadRow,
    NON_ASCII_RE,
    normalizeEdgeOrigin,
    padToBucket,
    TEMPORAL_FTS_HINT_RE,
    TRUTH_EPISTEMIC_STATES,
    TRUTH_STATE_RANK,
} from './constants.mjs';

/**
 * Inverse-document-frequency decay multiplier in [0.15, 1.0] for episodic entity bonuses.
 * Preserves full bonus (1.0) on small visible corpora (< 8 active edges) and rare entities
 * (df/total <= 0.15), and smoothly attenuates ubiquitous speaker keys down to 0.15
 * at df/total >= 0.55 so ubiquitous names cannot swamp exact lexical FTS5 hits.
 */
export function computeEntityIdfScale(df, total) {
    if (!Number.isFinite(total) || total < 8 || !Number.isFinite(df) || df <= 1) {
        return 1.0;
    }
    const ratio = df / total;
    if (ratio <= 0.15) return 1.0;
    return Math.max(0.15, 1.0 - ((ratio - 0.15) / 0.40) * 0.85);
}

/**
 * Builds an FTS5 phrase expression from a normalized entity key for exact visible-corpus
 * text-ubiquity checks (returns '' if the key contains no indexable FTS5 tokens).
 */
export function buildFtsPhraseFromEntityKey(entityKey) {
    if (!entityKey) return '';
    const isAscii = !NON_ASCII_RE.test(entityKey);
    const cleaned = isAscii
        ? (entityKey.includes("'") ? entityKey.replace(/([A-Za-z0-9]+)'s(?![A-Za-z0-9])/g, '$1') : entityKey)
        : entityKey.replace(/[’']/g, "'").replace(/([\p{L}\p{N}]+)'s(?![\p{L}\p{N}])/gu, '$1');
    const tokens = (isAscii ? cleaned.match(/[A-Za-z0-9]+/g) : cleaned.match(/[\p{L}\p{N}]+/gu)) ?? [];
    if (tokens.length === 0) return '';
    const phrase = tokens.map(t => t.toLowerCase()).join(' ');
    return `"${phrase.replace(/"/g, '""')}"`;
}

const VISIBLE_BM25_COL_WEIGHTS = Object.freeze([
    ['subject_raw', 2.5],
    ['predicate', 1.5],
    ['object_raw', 2.5],
    ['fact_text', 4.0],
    ['story_time_label', 1.5],
    ['event_time_label', 2.0],
    ['arc_id', 1.5],
]);

/**
 * Counts weighted column term frequency across the 7 indexed text columns of `edges_fts`,
 * aligned with `EDGES_FTS_BM25_WEIGHTS = '0.0, 2.5, 1.5, 2.5, 4.0, 1.5, 2.0, 1.5'`.
 */
export function countWeightedColumnTfForExpr(rawRow, cleanPhrase, phraseTokens, isCjkPhrase) {
    let weightedTf = 0;
    let fallbackStemTf = 0;
    const pLen = phraseTokens.length;

    for (let c = 0; c < VISIBLE_BM25_COL_WEIGHTS.length; c++) {
        const [colName, colWeight] = VISIBLE_BM25_COL_WEIGHTS[c];
        const rawText = rawRow[colName];
        if (!rawText) continue;

        if (isCjkPhrase) {
            const norm = fastNfc(rawText);
            let idx = 0;
            let count = 0;
            while (cleanPhrase && (idx = norm.indexOf(cleanPhrase, idx)) !== -1) {
                count += 1;
                idx += cleanPhrase.length;
            }
            if (count > 0) weightedTf += count * colWeight;
            continue;
        }

        const str = fastNfc(rawText);
        const isAscii = !NON_ASCII_RE.test(str);
        const tokens = (isAscii ? str.toLowerCase().match(/[a-z0-9]+/g) : str.toLowerCase().match(/[\p{L}\p{N}]+/gu)) ?? [];
        if (tokens.length === 0) continue;

        let exactHits = 0;
        let stemHits = 0;
        if (pLen === 1) {
            const target = phraseTokens[0];
            const stemLen = target.length >= 4 ? Math.min(target.length, Math.max(4, target.length - 3)) : 0;
            const targetStem = stemLen > 0 ? target.slice(0, stemLen) : '';
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                if (tok === target) {
                    exactHits += 1;
                } else if (
                    targetStem
                    && tok.length >= stemLen
                    && Math.abs(tok.length - target.length) <= 4
                    && tok.startsWith(targetStem)
                ) {
                    stemHits += 1;
                }
            }
        } else if (pLen > 1 && tokens.length >= pLen) {
            for (let i = 0; i <= tokens.length - pLen; i++) {
                let allExact = true;
                let allStem = true;
                for (let j = 0; j < pLen; j++) {
                    const tok = tokens[i + j];
                    const target = phraseTokens[j];
                    if (tok !== target) {
                        allExact = false;
                        const stemLen = target.length >= 4 ? Math.min(target.length, Math.max(4, target.length - 3)) : 0;
                        if (
                            !stemLen
                            || tok.length < stemLen
                            || Math.abs(tok.length - target.length) > 4
                            || !tok.startsWith(target.slice(0, stemLen))
                        ) {
                            allStem = false;
                            break;
                        }
                    }
                }
                if (allExact) exactHits += 1;
                else if (allStem) stemHits += 1;
            }
        }

        if (exactHits > 0) {
            weightedTf += exactHits * colWeight;
        } else if (stemHits > 0) {
            fallbackStemTf += stemHits * colWeight;
        }
    }

    if (weightedTf > 0) return weightedTf;
    if (fallbackStemTf > 0) return fallbackStemTf;
    // Irregular Porter stem already verified by FTS5 MATCH: never return 0.
    return 2.0;
}

const KNOWER_REGEX_CACHE = new Map();

const KNOWER_ASCII_REGEX_CACHE = new Map();

export function isKnowerTermInText(term, rawTextNorm) {
    const clean = fastNfc(term).trim().replace(/[’']/g, "'");
    if (!clean || !rawTextNorm) return false;
    const isAscii = !NON_ASCII_RE.test(clean) && !NON_ASCII_RE.test(rawTextNorm);
    if (!isAscii && CJK_SCRIPT_RE.test(clean)) {
        return clean.length >= 2 && rawTextNorm.includes(clean);
    }
    if (clean.length < 3) return false;
    const cacheKey = clean.toLowerCase();
    if (isAscii) {
        let re = KNOWER_ASCII_REGEX_CACHE.get(cacheKey);
        if (!re) {
            if (KNOWER_ASCII_REGEX_CACHE.size >= 512) KNOWER_ASCII_REGEX_CACHE.clear();
            re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?:'s)?(?![A-Za-z0-9])`, 'i');
            KNOWER_ASCII_REGEX_CACHE.set(cacheKey, re);
        }
        return re.test(rawTextNorm);
    }
    let re = KNOWER_REGEX_CACHE.get(cacheKey);
    if (!re) {
        if (KNOWER_REGEX_CACHE.size >= 512) KNOWER_REGEX_CACHE.clear();
        re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?:'s)?(?![\\p{L}\\p{N}])`, 'iu');
        KNOWER_REGEX_CACHE.set(cacheKey, re);
    }
    return re.test(rawTextNorm);
}

export function extractSearchTerms(queryText, maxTokens = 160) {
    const budget = Number.isFinite(maxTokens) ? Math.max(0, Math.trunc(maxTokens)) : 160;
    if (budget === 0) {
        return { expressions: [], individualTerms: [], contentExpressions: [], contentTerms: [], temporalPhrases: [] };
    }

    const rawStr = fastNfc(queryText);
    const isAscii = !NON_ASCII_RE.test(rawStr);
    const cleaned = isAscii
        ? (rawStr.includes("'")
            ? rawStr.replace(/([A-Za-z0-9]+)'s(?![A-Za-z0-9])/g, '$1')
            : rawStr)
        : rawStr
            .replace(/[’']/g, "'")
            .replace(/([\p{L}\p{N}]+)'s(?![\p{L}\p{N}])/gu, '$1');

    const expressions = [];
    const individualTerms = [];
    const contentExpressions = [];
    const contentTerms = [];
    const temporalPhrases = [];
    const seen = new Set();

    // 0. Structured temporal FTS5 phrases (preserves 'may', 'day', and single-digit days '1'..'9'
    //    on explicit Gregorian / Day N queries while returning [] on ordinary chitchat).
    //    Fast-path: every Gregorian/Day-N phrase requires an ASCII digit plus a date hint token.
    const extractedTemporal = (/\d/.test(rawStr) && TEMPORAL_FTS_HINT_RE.test(rawStr))
        ? extractTemporalFtsPhrases(rawStr)
        : [];
    for (let i = 0; i < extractedTemporal.length; i++) {
        if (expressions.length >= budget) break;
        const phrase = extractedTemporal[i];
        if (!phrase || seen.has(phrase)) continue;
        seen.add(phrase);
        temporalPhrases.push(phrase);
        const expr = `"${phrase.replace(/"/g, '""')}"`;
        expressions.push(expr);
        contentExpressions.push(expr);
    }

    // 1. Preserve hyphenated/slashed/underscore alphanumeric codes in last-occurrence order.
    const hasHyphenOrSlash = cleaned.includes('-') || cleaned.includes('/');
    const hasUnderscore = cleaned.includes('_');
    let codePhraseMap = null;
    if (hasHyphenOrSlash || hasUnderscore) {
        codePhraseMap = new Map();
        const recordCodePhrase = (p1, p2) => {
            const phrase = `${p1} ${p2}`;
            if (seen.has(phrase)) return;
            const isContent =
                (!ENGLISH_STOPWORDS.has(p1) && !CHITCHAT_TERMS.has(p1))
                || (!ENGLISH_STOPWORDS.has(p2) && !CHITCHAT_TERMS.has(p2));
            if (codePhraseMap.has(phrase)) codePhraseMap.delete(phrase);
            codePhraseMap.set(phrase, isContent);
        };
        if (hasHyphenOrSlash) {
            const codeRe = isAscii
                ? /(?<![A-Za-z0-9])([A-Za-z0-9]{1,16})[-/]([A-Za-z0-9]{1,16})(?![A-Za-z0-9])/g
                : /(?<![\p{L}\p{N}])([\p{L}\p{N}]{1,16})[-/]([\p{L}\p{N}]{1,16})(?![\p{L}\p{N}])/gu;
            for (const m of cleaned.matchAll(codeRe)) {
                const p1 = m[1].toLowerCase();
                const p2 = m[2].toLowerCase();
                if (/\d/.test(p1) || /\d/.test(p2) || (p1.length >= 2 && p2.length >= 1)) {
                    recordCodePhrase(p1, p2);
                }
            }
        }
        if (hasUnderscore) {
            const underRe = isAscii
                ? /(?<![A-Za-z0-9_])([A-Za-z0-9]{1,16})_([A-Za-z0-9]{1,16})(?![A-Za-z0-9_])/g
                : /(?<![\p{L}\p{N}_])([\p{L}\p{N}]{1,16})_([\p{L}\p{N}]{1,16})(?![\p{L}\p{N}_])/gu;
            for (const m of cleaned.matchAll(underRe)) {
                const p1 = m[1].toLowerCase();
                const p2 = m[2].toLowerCase();
                if (!/\d/.test(p1) && !/\d/.test(p2)) continue;
                recordCodePhrase(p1, p2);
            }
        }
    }

    // 2. Individual Unicode alphanumeric tokens (`[\p{L}\p{N}]+` never contains `"`).
    const rawMatches = (isAscii ? cleaned.match(/[A-Za-z0-9]+/g) : cleaned.match(/[\p{L}\p{N}]+/gu)) ?? [];
    const codeCount = codePhraseMap ? codePhraseMap.size : 0;

    // Fast path for short turns: zero extra set-deletion, closure, or array slicing.
    if (expressions.length + codeCount + rawMatches.length <= budget) {
        if (codePhraseMap) {
            for (const [phrase, isContent] of codePhraseMap.entries()) {
                seen.add(phrase);
                const expr = `"${phrase}"`;
                expressions.push(expr);
                if (isContent) contentExpressions.push(expr);
            }
        }
        for (let i = 0; i < rawMatches.length; i++) {
            const raw = rawMatches[i];
            const lower = raw.toLowerCase();
            const isCjk = isAscii ? false : CJK_SCRIPT_RE.test(raw);
            if (!isCjk && lower.length < 2) continue;
            if (!isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
            if (seen.has(lower)) continue;
            seen.add(lower);
            const expr = `"${lower}"`;
            individualTerms.push(lower);
            expressions.push(expr);
            if (!CHITCHAT_TERMS.has(lower)) {
                contentTerms.push(lower);
                contentExpressions.push(expr);
            }
        }
        return { expressions, individualTerms, contentExpressions, contentTerms, temporalPhrases };
    }

    const recentTokens = new Set();
    for (let i = 0; i < rawMatches.length; i++) {
        const raw = rawMatches[i];
        const lower = raw.toLowerCase();
        const isCjk = isAscii ? false : CJK_SCRIPT_RE.test(raw);
        if (!isCjk && lower.length < 2) continue;
        if (!isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
        if (seen.has(lower)) continue;
        if (recentTokens.has(lower)) recentTokens.delete(lower);
        recentTokens.add(lower);
    }

    const remAfterTemporal = Math.max(0, budget - expressions.length);
    if (codePhraseMap && codePhraseMap.size > 0) {
        const codeEntries = Array.from(codePhraseMap.entries());
        const keepCodeCount = Math.min(
            codeEntries.length,
            Math.max(Math.floor(remAfterTemporal * 0.4), remAfterTemporal - recentTokens.size),
        );
        const keptCodes = keepCodeCount > 0 ? codeEntries.slice(-keepCodeCount) : [];
        for (const [phrase, isContent] of keptCodes) {
            const expr = `"${phrase}"`;
            expressions.push(expr);
            if (isContent) contentExpressions.push(expr);
        }
    }

    const remForTokens = Math.max(0, budget - expressions.length);
    if (remForTokens > 0 && recentTokens.size > 0) {
        const allTokens = Array.from(recentTokens);
        const keptTokens = allTokens.length > remForTokens ? allTokens.slice(-remForTokens) : allTokens;
        for (let i = 0; i < keptTokens.length; i++) {
            const lower = keptTokens[i];
            const expr = `"${lower}"`;
            individualTerms.push(lower);
            expressions.push(expr);
            if (!CHITCHAT_TERMS.has(lower)) {
                contentTerms.push(lower);
                contentExpressions.push(expr);
            }
        }
    }

    return { expressions, individualTerms, contentExpressions, contentTerms, temporalPhrases };
}

function buildSafeFts5Query(termsObj) {
    const exprs = termsObj?.expressions ?? [];
    if (exprs.length === 0) return '';
    return exprs.join(' OR ');
}

export function hydrateEpistemicRow(r) {
    return {
        edgeId: r.edge_id,
        holderKey: r.holder_key,
        holderRaw: r.holder_raw,
        epistemicState: r.epistemic_state,
        sourceEntityKey: r.source_entity_key,
        sourceEntityRaw: r.source_entity_raw,
        believedFactText: r.believed_fact_text,
        acquiredMesId: r.acquired_mes_id,
        acquiredSwipeId: r.acquired_swipe_id,
        acquiredTick: r.acquired_tick,
        branchId: r.branch_id,
    };
}

export function hydrateEdgeRow(row, epistemics = []) {
    return {
        edgeId: row.edge_id,
        branchId: row.branch_id,
        sourceMesId: row.source_mes_id,
        sourceSwipeId: row.source_swipe_id,
        subjectKey: row.subject_key,
        subjectRaw: row.subject_raw,
        predicate: row.predicate,
        objectKey: row.object_key,
        objectRaw: row.object_raw,
        factText: row.fact_text,
        edgeKind: row.edge_kind,
        validFromTick: row.valid_from_tick,
        validUntilTick: row.valid_until_tick,
        storyTimeLabel: row.story_time_label,
        eventTimeLabel: row.event_time_label ?? '',
        timeEpoch: Number.isFinite(Number(row.time_epoch)) ? Number(row.time_epoch) : 0,
        storyDay: Number.isFinite(Number(row.story_day)) ? Number(row.story_day) : 0,
        eventDay: row.event_day !== null && row.event_day !== undefined ? Number(row.event_day) : null,
        arcId: row.arc_id,
        causedByEdgeId: row.caused_by_edge_id,
        threadStatus: row.thread_status,
        baseSalience: row.base_salience,
        decayRate: row.decay_rate,
        lastRecalledTick: row.last_recalled_tick,
        recallCount: row.recall_count,
        visibility: row.visibility,
        sceneLocationKey: row.scene_location_key,
        consolidatedAt: row.consolidated_at,
        consolidatedPageRel: row.consolidated_page_rel,
        confidence: row.confidence,
        origin: normalizeEdgeOrigin(row.origin),
        isPinned: Boolean(row.is_pinned),
        createdAt: row.created_at,
        epistemics,
    };
}

function compareEpistemicTimelineOrder(a, b, branchDepthById) {
    if (a.acquiredTick !== b.acquiredTick) return a.acquiredTick - b.acquiredTick;
    if (a.acquiredMesId !== b.acquiredMesId) return a.acquiredMesId - b.acquiredMesId;
    const depthA = branchDepthById.get(a.branchId) ?? 0;
    const depthB = branchDepthById.get(b.branchId) ?? 0;
    if (depthA !== depthB) return depthA - depthB;
    return 0;
}

/**
 * Resolves a holder's effective epistemic row from active-timeline rows for that holder.
 * A `false_belief` holds unless superseded by a strictly later `direct_witness` /
 * `present_in_scene` / `told_by` row (or an equal-timestamp `direct_witness` row).
 */
export function resolveHolderEffectiveEpistemic(rows, branchDepthById) {
    if (!rows || rows.length === 0) return null;
    if (rows.length === 1) return rows[0];

    let latestFb = null;
    let latestTruth = null;

    for (const row of rows) {
        if (row.epistemicState === 'false_belief') {
            if (!latestFb || compareEpistemicTimelineOrder(latestFb, row, branchDepthById) <= 0) {
                latestFb = row;
            }
        } else if (TRUTH_EPISTEMIC_STATES.has(row.epistemicState)) {
            if (!latestTruth) {
                latestTruth = row;
            } else {
                const cmp = compareEpistemicTimelineOrder(latestTruth, row, branchDepthById);
                if (cmp < 0) {
                    latestTruth = row;
                } else if (
                    cmp === 0
                    && (TRUTH_STATE_RANK[row.epistemicState] ?? 0) > (TRUTH_STATE_RANK[latestTruth.epistemicState] ?? 0)
                ) {
                    latestTruth = row;
                }
            }
        }
    }

    if (!latestFb) return latestTruth;
    if (!latestTruth) return latestFb;

    const cmp = compareEpistemicTimelineOrder(latestFb, latestTruth, branchDepthById);
    if (cmp < 0) {
        // Strictly later truth discovery overrides earlier false belief.
        return latestTruth;
    }
    if (cmp === 0 && latestTruth.epistemicState === 'direct_witness') {
        // Direct witness at the exact same turn/tick supersedes a false belief.
        return latestTruth;
    }
    return latestFb;
}

function buildEpistemicGroupsFromList(eps, branchDepthById) {
    const byHolder = new Map();
    const effectiveByHolder = new Map();
    const trueKnowers = [];
    const falseBelievers = [];

    if (!eps || eps.length === 0) {
        return { byHolder, effectiveByHolder, trueKnowers, falseBelievers };
    }

    for (let i = 0; i < eps.length; i++) {
        const ep = eps[i];
        if (!ep.holderKey) continue;
        let list = byHolder.get(ep.holderKey);
        if (!list) {
            list = [ep];
            byHolder.set(ep.holderKey, list);
        } else {
            list.push(ep);
        }
    }

    for (const [holderKey, list] of byHolder.entries()) {
        const eff = list.length === 1 ? list[0] : resolveHolderEffectiveEpistemic(list, branchDepthById);
        if (!eff) continue;
        effectiveByHolder.set(holderKey, eff);
        if (eff.epistemicState === 'false_belief') {
            falseBelievers.push(eff);
        } else if (TRUTH_EPISTEMIC_STATES.has(eff.epistemicState)) {
            trueKnowers.push(eff);
        }
    }

    return { byHolder, effectiveByHolder, trueKnowers, falseBelievers };
}

function createHolderPresenceChecker({
    presentKeys,
    knowerNorm = '',
    knowerMatchCache = null,
    holderAliasTermsLookup = null,
}) {
    const checkTermInKnower = term => {
        if (!knowerNorm || !term) return false;
        if (!knowerMatchCache) return isKnowerTermInText(term, knowerNorm);
        let hit = knowerMatchCache.get(term);
        if (hit === undefined) {
            hit = isKnowerTermInText(term, knowerNorm);
            knowerMatchCache.set(term, hit);
        }
        return hit;
    };
    return holder => {
        const raw = String(holder?.holderRaw ?? '');
        const key = String(holder?.holderKey ?? '');
        if (
            (key && presentKeys && presentKeys.has(key))
            || checkTermInKnower(raw)
            || (key && key !== raw.toLowerCase() && checkTermInKnower(key))
        ) {
            return true;
        }
        if (holderAliasTermsLookup) {
            const extraTerms = holderAliasTermsLookup(holder);
            for (let i = 0; i < extraTerms.length; i++) {
                const term = extraTerms[i];
                const termKey = normalizeLookupKey(term);
                if ((termKey && presentKeys && presentKeys.has(termKey)) || checkTermInKnower(term)) {
                    return true;
                }
            }
        }
        return false;
    };
}

/**
 * Checks whether any character present in the current `world_narrator` scene (via `presentKeys`,
 * strict word-boundary `knowerNorm` matching, or optional `holderAliasTermsLookup`) holds a
 * `false_belief` on an edge while zero present characters hold a truth epistemic state.
 */
export function hasPresentOnlyFalseBeliefInScene(
    eps,
    presentKeys,
    knowerNorm,
    branchDepthById,
    { knowerMatchCache = null, holderAliasTermsLookup = null } = {},
) {
    if (!eps || eps.length === 0) return false;
    const hasPresentKeys = Boolean(presentKeys && presentKeys.size > 0);
    if (!hasPresentKeys && !knowerNorm) return false;
    const groups = buildEpistemicGroupsFromList(eps, branchDepthById);
    if (groups.falseBelievers.length === 0) return false;
    const isHolderPresent = createHolderPresenceChecker({
        presentKeys,
        knowerNorm,
        knowerMatchCache,
        holderAliasTermsLookup,
    });
    if (!groups.falseBelievers.some(isHolderPresent)) return false;
    return !groups.trueKnowers.some(isHolderPresent);
}

export function evaluateEdgeEpistemicGate(row, eps, {
    characterMode,
    activeIdentityKeys,
    presentKeys,
    knowerNorm,
    knowerMatchCache = null,
    holderAliasTermsLookup = null,
    branchDepthById,
    currentClock = DEFAULT_NARRATIVE_CLOCK,
}) {
    const isOpen = isUnresolvedThreadRow(row);
    const visibility = row.visibility ?? 'public';
    const isRestricted = visibility !== 'public';
    const factText = row.factText ?? row.fact_text ?? '';

    // Strict 1-on-1 `character` mode (anti-spoofing: ONLY `activeIdentityKeys` are consulted).
    if (characterMode !== 'world_narrator') {
        let charEffective = null;
        if (eps && eps.length > 0 && activeIdentityKeys.size > 0) {
            let single = null;
            let multi = null;
            for (let i = 0; i < eps.length; i++) {
                const ep = eps[i];
                if (!activeIdentityKeys.has(ep.holderKey)) continue;
                if (!single) {
                    single = ep;
                } else if (!multi) {
                    multi = [single, ep];
                } else {
                    multi.push(ep);
                }
            }
            charEffective = multi
                ? resolveHolderEffectiveEpistemic(multi, branchDepthById)
                : single;
        }

        if (charEffective && charEffective.epistemicState === 'false_belief') {
            return {
                allowed: true,
                filteredSecret: false,
                hasFalseBelief: true,
                isFalseBeliefOnly: true,
                epistemicView: 'false_belief',
                primaryBelief: charEffective,
                formatLine: () => {
                    const temporalTag = formatTemporalTag(row, currentClock, {
                        redactEventTime: true,
                        redactRelativeAge: isRestricted,
                    });
                    const timePrefix = formatTimePrefix(temporalTag);
                    const src = charEffective.sourceEntityRaw ? ` — Told by ${charEffective.sourceEntityRaw}` : '';
                    return `- [${timePrefix}Character Belief (May Be False)${src}] ${charEffective.believedFactText}`;
                },
                sanitizedEpistemics: [charEffective],
            };
        }

        if (isRestricted) {
            if (!charEffective || !TRUTH_EPISTEMIC_STATES.has(charEffective.epistemicState)) {
                return { allowed: false, filteredSecret: true, hasFalseBelief: false };
            }
            return {
                allowed: true,
                filteredSecret: false,
                hasFalseBelief: false,
                isFalseBeliefOnly: false,
                epistemicView: 'truth',
                primaryBelief: null,
                formatLine: () => formatStandardEdgeLine(row, { isOpenThread: isOpen, currentClock }),
                sanitizedEpistemics: [charEffective],
            };
        }

        return {
            allowed: true,
            filteredSecret: false,
            hasFalseBelief: false,
            isFalseBeliefOnly: false,
            epistemicView: 'truth',
            primaryBelief: null,
            formatLine: () => formatStandardEdgeLine(row, { isOpenThread: isOpen, currentClock }),
            sanitizedEpistemics: eps,
        };
    }

    // Fast path for public edges in `world_narrator` mode when no false_belief row exists on this edge.
    if (!isRestricted) {
        let hasAnyFb = false;
        if (eps && eps.length > 0) {
            for (let i = 0; i < eps.length; i++) {
                if (eps[i].epistemicState === 'false_belief') {
                    hasAnyFb = true;
                    break;
                }
            }
        }
        if (!hasAnyFb) {
            return {
                allowed: true,
                filteredSecret: false,
                hasFalseBelief: false,
                isFalseBeliefOnly: false,
                epistemicView: 'truth',
                primaryBelief: null,
                formatLine: () => formatStandardEdgeLine(row, { isOpenThread: isOpen, currentClock }),
                sanitizedEpistemics: eps,
            };
        }
    }

    // `world_narrator` mode: room presence (`presentKeys`) + strict word-boundary matching on `knowerNorm`.
    const groups = buildEpistemicGroupsFromList(eps, branchDepthById);
    const isHolderPresent = createHolderPresenceChecker({
        presentKeys,
        knowerNorm,
        knowerMatchCache,
        holderAliasTermsLookup,
    });

    const presentFalseBelievers = groups.falseBelievers.length > 0
        ? groups.falseBelievers.filter(isHolderPresent)
        : [];

    if (isRestricted) {
        const presentTrueKnowers = groups.trueKnowers.length > 0
            ? groups.trueKnowers.filter(isHolderPresent)
            : [];
        if (presentTrueKnowers.length === 0 && presentFalseBelievers.length === 0) {
            return { allowed: false, filteredSecret: true, hasFalseBelief: false };
        }

        if (presentTrueKnowers.length === 0 && presentFalseBelievers.length > 0) {
            return {
                allowed: true,
                filteredSecret: false,
                hasFalseBelief: true,
                isFalseBeliefOnly: true,
                epistemicView: 'false_belief',
                primaryBelief: presentFalseBelievers[0],
                formatLine: () => {
                    const temporalTag = formatTemporalTag(row, currentClock, {
                        redactEventTime: true,
                        redactRelativeAge: true,
                    });
                    const timePrefix = formatTimePrefix(temporalTag);
                    const beliefParts = presentFalseBelievers.map(fb => {
                        const src = fb.sourceEntityRaw ? ` — Told by ${fb.sourceEntityRaw}` : '';
                        return `[${timePrefix}False Belief held by ${fb.holderRaw}${src}]: ${fb.believedFactText}`;
                    });
                    return `- ${beliefParts.join(' ; ')}`;
                },
                sanitizedEpistemics: presentFalseBelievers,
            };
        }

        return {
            allowed: true,
            filteredSecret: false,
            hasFalseBelief: groups.falseBelievers.length > 0,
            isFalseBeliefOnly: false,
            epistemicView: visibility === 'scene_local' ? 'scene_local_scoped' : 'secret_scoped',
            primaryBelief: null,
            formatLine: () => {
                const knownNames = groups.trueKnowers.map(h => h.holderRaw).join(', ');
                const unawarePart = groups.falseBelievers.length > 0
                    ? `; Unaware/False belief: ${groups.falseBelievers.map(h => h.holderRaw).join(', ')}`
                    : '';
                const scopeLabel = visibility === 'scene_local'
                    ? 'Scene-Local — Witnessed by:'
                    : 'Secret — Known ONLY by:';
                const scopeBadge = `${scopeLabel} ${knownNames}${unawarePart}`;
                const temporalTag = formatTemporalTag(row, currentClock);
                const timePart = temporalTag ? `${temporalTag} | ` : '';
                const openPart = isOpen ? 'Open Thread | ' : '';
                let renderedLine = `- [${timePart}${openPart}${scopeBadge}] ${factText}`;
                if (presentFalseBelievers.length > 0) {
                    const annotations = presentFalseBelievers.map(fb => {
                        const src = fb.sourceEntityRaw ? ` — Told by ${fb.sourceEntityRaw}` : '';
                        return `False Belief held by ${fb.holderRaw}${src}: ${fb.believedFactText}`;
                    });
                    renderedLine += ` (${annotations.join('; ')})`;
                }
                return renderedLine;
            },
            sanitizedEpistemics: eps,
        };
    }

    // Public edge with present false believer(s) in world_narrator mode.
    return {
        allowed: true,
        filteredSecret: false,
        hasFalseBelief: presentFalseBelievers.length > 0,
        isFalseBeliefOnly: false,
        epistemicView: presentFalseBelievers.length > 0 ? 'public_with_false_belief' : 'truth',
        primaryBelief: null,
        formatLine: () => {
            let renderedLine = formatStandardEdgeLine(row, { isOpenThread: isOpen, currentClock });
            if (presentFalseBelievers.length > 0) {
                const annotations = presentFalseBelievers.map(fb => {
                    const src = fb.sourceEntityRaw ? ` — Told by ${fb.sourceEntityRaw}` : '';
                    return `[False Belief held by ${fb.holderRaw}${src}: ${fb.believedFactText}]`;
                });
                renderedLine += ` ${annotations.join(' ')}`;
            }
            return renderedLine;
        },
        sanitizedEpistemics: eps,
    };
}

export function scoreTextOverlap(text, contentTerms) {
    if (!text || !contentTerms || contentTerms.length === 0) return 0;
    const norm = fastNfc(text).toLowerCase();
    let hits = 0;
    for (let i = 0; i < contentTerms.length; i++) {
        if (norm.includes(contentTerms[i])) hits += 1;
    }
    return hits / Math.max(1, Math.min(contentTerms.length, 6));
}

/**
 * Computes exact epistemic-safe unified corpus document frequencies `(visibleTotal, entityDf)`,
 * visible-edge rowid lookup overlay (`lookupVisibleEdgeIdByRowid`), and visible average doc length
 * (`visibleAvgDl`) across the visibility-authorized active timeline corpus (public + truth-state
 * authorized scene_local/secret edges, excluding superseded, expired, unauthorized restricted, and
 * false_belief-only edges).
 *
 * Key invariants:
 *   - [H1] Multi-branch SQL uses `UNION ALL` (never `OR` inside `EXISTS`), guaranteeing SQLite
 *     uses `sqlite_autoindex_edge_epistemics_1 (edge_id=?, holder_key=?, branch_id=?, acquired_mes_id<=?)`
 *     in O(N) time (<2ms on 1,000 forked `scene_local` edges).
 *   - [H1.B] L1 & L2 cache keys use segment expiration buckets (`expSig`) rather than raw
 *     `effectiveTick`, so normal per-turn `currentTick + 1` increments between batched extractions
 *     stay 100% cache-warm.
 *   - [H3] Unifies per-edge `entityDf` across `{subject_key, object_key}` (at most +1 per visible
 *     edge, zero self-loop double-count).
 *   - [M4] In `world_narrator` mode, augments `presentKeys` with any restricted truth holders
 *     matched by `knowerNorm` (keeping fast L1/L2 cache hits when no extra holders match).
 */
export function computeVisibleEntityDfImpl({
    timeline,
    summary,
    effectiveTick,
    safeMode,
    activeIdentityKeys,
    presentKeys,
    knowerNorm = '',
    knowerMatchCache = null,
    segmentByBranchId,
    branchDepthById,
}) {
    const validSegs = timeline.segments.filter(
        s => s.maxMesId >= 0 || (this._hasEdgePinnedCol && Boolean(this._stmts.hasPinnedEdgeOnBranch?.get(s.branchId))),
    );
    if (validSegs.length === 0) {
        return {
            visibleTotal: 0,
            entityDf: new Map(),
            lookupVisibleEdgeIdByRowid: () => undefined,
            visibleAvgDl: 10,
        };
    }

    const dataVer = summary.dataVer ?? (this._stmts.getDataVersion.get()?.data_version ?? 0);
    const expSig = summary.expSig ?? validSegs.map(s => (s.maxMesId < 0 ? 'pinned' : this._getSegmentExpiryBucket(dataVer, s, effectiveTick))).join(',');

    let authorizedHolders;
    if (safeMode === 'world_narrator') {
        let holderSet = null;
        if (knowerNorm) {
            const checkTerm = term => {
                if (!term) return false;
                if (!knowerMatchCache) return isKnowerTermInText(term, knowerNorm);
                let hit = knowerMatchCache.get(term);
                if (hit === undefined) {
                    hit = isKnowerTermInText(term, knowerNorm);
                    knowerMatchCache.set(term, hit);
                }
                return hit;
            };
            for (let s = 0; s < validSegs.length; s++) {
                const segItem = validSegs[s];
                const resHolders = segItem.maxMesId < 0
                    ? this._getSegmentRestrictedHolders(dataVer, { ...segItem, maxMesId: 0 })
                    : this._getSegmentRestrictedHolders(dataVer, segItem);
                for (let i = 0; i < resHolders.length; i++) {
                    const h = resHolders[i];
                    if (presentKeys.has(h.holder_key)) continue;
                    if (holderSet && holderSet.has(h.holder_key)) continue;
                    if (
                        checkTerm(h.holder_raw)
                        || (h.holder_key !== h.holder_raw.toLowerCase() && checkTerm(h.holder_key))
                    ) {
                        if (!holderSet) holderSet = new Set(presentKeys);
                        holderSet.add(h.holder_key);
                    }
                }
            }
        }
        authorizedHolders = Array.from(holderSet ?? presentKeys).sort();
    } else {
        authorizedHolders = Array.from(activeIdentityKeys).sort();
    }

    const holderSig = authorizedHolders.join('\u0000');
    const hasOverride = Boolean(timeline.hasSwipeOverride);

    const l1Key = hasOverride
        ? ''
        : `${dataVer}:${this._mutationSeq}:entityDf:${timeline.branchId}:${timeline.headMesId}:${expSig}:${safeMode}:${holderSig}`;
    if (!hasOverride) {
        const cached = this._telemetryCache.get(l1Key);
        if (cached) return cached;
    }

    const segSig = validSegs.map(s => `${s.branchId}@${s.maxMesId}`).join('|');
    const baseKey = `${dataVer}:${this._segmentMutationSeq}:entityDfBase:${segSig}:${expSig}:${safeMode}:${holderSig}`;
    let base = this._segmentMetaCache.get(baseKey);
    if (!base) {
        if (this._segmentMetaCache.size >= 64) {
            this._segmentMetaCache.clear();
        }
        const params = [];
        const hasHolders = authorizedHolders.length > 0;
        const useDirectHolderPh = hasHolders && authorizedHolders.length <= 8;
        const holderClause = !hasHolders
            ? ''
            : (authorizedHolders.length === 1
                ? `ee.holder_key = ?`
                : (useDirectHolderPh
                    ? `ee.holder_key IN (${authorizedHolders.map(() => '?').join(',')})`
                    : `ee.holder_key IN (SELECT value FROM json_each(?))`));
        const holdersJson = (hasHolders && !useDirectHolderPh) ? JSON.stringify(authorizedHolders) : null;
        const pushHolderParams = () => {
            if (useDirectHolderPh) {
                params.push(...authorizedHolders);
            } else if (holdersJson) {
                params.push(holdersJson);
            }
        };
        let sql;

        if (validSegs.length === 1) {
            const onlySeg = validSegs[0];
            const isPinnedOnly = onlySeg.maxMesId < 0;
            const segMesLimit = isPinnedOnly ? 0 : onlySeg.maxMesId;
            params.push(onlySeg.branchId, segMesLimit, effectiveTick);
            let visClause;
            if (!hasHolders) {
                visClause = `e.visibility = 'public'`;
            } else {
                visClause = `(e.visibility = 'public' OR EXISTS (`
                    + `SELECT 1 FROM edge_epistemics ee `
                    + `WHERE ee.edge_id = e.edge_id `
                    + `AND ${holderClause} `
                    + `AND ee.branch_id = ? AND ee.acquired_mes_id <= ? `
                    + `AND ee.acquired_swipe_id = 0 `
                    + `AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by')))`;
                pushHolderParams();
                params.push(onlySeg.branchId, segMesLimit);
            }
            sql = `
                SELECT e.rowid AS _rowid, e.edge_id, e.subject_key, e.object_key, e.visibility
                FROM edges e
                WHERE e.branch_id = ? AND e.source_mes_id <= ?
                  AND e.source_swipe_id = 0
                  ${isPinnedOnly ? 'AND e.is_pinned = 1' : ''}
                  AND (e.valid_until_tick IS NULL OR e.valid_until_tick > ?)
                  AND ${visClause}
            `;
        } else {
            // H1: Multi-branch UNION ALL for both `seg_edges` and `EXISTS` so SQLite uses
            // `sqlite_autoindex_edge_epistemics_1 (edge_id=?, holder_key=?, branch_id=?, acquired_mes_id<=?)`
            // instead of O(N^2) MULTI-INDEX OR over idx_epistemics_branch_mes.
            const segUnions = [];
            for (let i = 0; i < validSegs.length; i++) {
                const isPinnedOnly = validSegs[i].maxMesId < 0;
                const segMesLimit = isPinnedOnly ? 0 : validSegs[i].maxMesId;
                segUnions.push(
                    `SELECT e.rowid AS _rowid, e.edge_id, e.subject_key, e.object_key, e.visibility `
                    + `FROM edges e `
                    + `WHERE e.branch_id = ? AND e.source_mes_id <= ? AND e.source_swipe_id = 0 `
                    + `${isPinnedOnly ? 'AND e.is_pinned = 1 ' : ''}`
                    + `AND (e.valid_until_tick IS NULL OR e.valid_until_tick > ?)`,
                );
                params.push(validSegs[i].branchId, segMesLimit, effectiveTick);
            }
            let visClause;
            if (!hasHolders) {
                visClause = `s.visibility = 'public'`;
            } else {
                const eeUnions = [];
                for (let i = 0; i < validSegs.length; i++) {
                    const segMesLimit = validSegs[i].maxMesId < 0 ? 0 : validSegs[i].maxMesId;
                    eeUnions.push(
                        `SELECT 1 FROM edge_epistemics ee `
                        + `WHERE ee.edge_id = s.edge_id `
                        + `AND ${holderClause} `
                        + `AND ee.branch_id = ? AND ee.acquired_mes_id <= ? `
                        + `AND ee.acquired_swipe_id = 0 `
                        + `AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by')`,
                    );
                    pushHolderParams();
                    params.push(validSegs[i].branchId, segMesLimit);
                }
                visClause = `(s.visibility = 'public' OR EXISTS (${eeUnions.join(' UNION ALL ')}))`;
            }
            sql = `
                WITH seg_edges AS (${segUnions.join(' UNION ALL ')})
                SELECT s._rowid, s.edge_id, s.subject_key, s.object_key, s.visibility
                FROM seg_edges s
                WHERE ${visClause}
            `;
        }

        const rows = this._getCachedStmt(sql).all(...params);

        const entityDf = new Map();
        const includedMetaById = new Map();
        const rowidToEdgeId = new Map();
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const sk = r.subject_key || '';
            const ok = r.object_key || '';
            includedMetaById.set(r.edge_id, [sk, ok, r.visibility !== 'public', r._rowid]);
            rowidToEdgeId.set(r._rowid, r.edge_id);
            if (sk) entityDf.set(sk, (entityDf.get(sk) ?? 0) + 1);
            if (ok && ok !== sk) entityDf.set(ok, (entityDf.get(ok) ?? 0) + 1);
        }
        base = {
            total: rows.length,
            entityDf,
            includedMetaById,
            rowidToEdgeId,
            baseVdfByExpr: new Map(),
        };
        this._segmentMetaCache.set(baseKey, base);
    }

    const getOrComputeBaseVdf = (expr, sortedRowids) => {
        let bVdf = base.baseVdfByExpr.get(expr);
        if (bVdf !== undefined) return bVdf;
        bVdf = 0;
        const bMap = base.rowidToEdgeId;
        for (let j = 0; j < sortedRowids.length; j++) {
            if (bMap.has(sortedRowids[j])) bVdf += 1;
        }
        if (base.baseVdfByExpr.size >= 256) base.baseVdfByExpr.clear();
        base.baseVdfByExpr.set(expr, bVdf);
        return bVdf;
    };

    const hasRowidBinary = (sortedArr, target) => {
        let lo = 0;
        let hi = sortedArr.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            const v = sortedArr[mid];
            if (v === target) return true;
            if (v < target) lo = mid + 1;
            else hi = mid - 1;
        }
        return false;
    };

    const nonZeroSwipes = [];
    for (const [mesId, sw] of timeline.effectiveSwipes.entries()) {
        if (sw !== 0) nonZeroSwipes.push([mesId, sw]);
    }
    let authorizedFbEdgeIds = null;
    if (authorizedHolders.length > 0 && summary.activeFalseBeliefEdgeIds.size > 0) {
        const fbByHolder = summary.activeFalseBeliefByHolder;
        if (fbByHolder && fbByHolder.size > 0) {
            if (authorizedHolders.length === 1) {
                const entry = fbByHolder.get(authorizedHolders[0]);
                if (entry && entry.edgeIds.length > 0) {
                    authorizedFbEdgeIds = entry.edgeIds;
                }
            } else {
                let seenFb = null;
                for (let i = 0; i < authorizedHolders.length; i++) {
                    const entry = fbByHolder.get(authorizedHolders[i]);
                    if (!entry || entry.edgeIds.length === 0) continue;
                    if (!seenFb) seenFb = new Set();
                    for (let j = 0; j < entry.edgeIds.length; j++) {
                        seenFb.add(entry.edgeIds[j]);
                    }
                }
                if (seenFb && seenFb.size > 0) {
                    authorizedFbEdgeIds = Array.from(seenFb);
                }
            }
        } else {
            authorizedFbEdgeIds = Array.from(summary.activeFalseBeliefEdgeIds);
        }
    }
    const hasFalseBeliefCheck = Boolean(authorizedFbEdgeIds && authorizedFbEdgeIds.length > 0);

    let result;
    if (nonZeroSwipes.length === 0 && summary.supersededSet.size === 0 && !hasFalseBeliefCheck) {
        const baseRowidMap = base.rowidToEdgeId;
        result = {
            visibleTotal: base.total,
            entityDf: base.entityDf,
            lookupVisibleEdgeIdByRowid: rowid => baseRowidMap.get(rowid),
            countVisibleForSortedRowids: (expr, sortedRowids) =>
                (sortedRowids ? getOrComputeBaseVdf(expr, sortedRowids) : 0),
            entityTextDfCache: new Map(),
            ftsTermCache: new Map(),
        };
    } else {
        let visibleTotal = base.total;
        const baseDfMap = base.entityDf;
        const deltaDf = new Map();
        const getCurrentDf = key => {
            const ov = deltaDf.get(key);
            return ov !== undefined ? ov : (baseDfMap.get(key) ?? 0);
        };
        const entityDf = {
            get(key) {
                const v = getCurrentDf(key);
                return v > 0 ? v : undefined;
            },
            has(key) {
                return getCurrentDf(key) > 0;
            },
        };
        const removedIds = new Set();
        const removedRowids = new Set();
        const addedMetaById = new Map();
        const addedRowidToEdgeId = new Map();

        const decKey = key => {
            if (!key) return;
            const next = getCurrentDf(key) - 1;
            deltaDf.set(key, next > 0 ? next : 0);
        };
        const incKey = key => {
            if (!key) return;
            deltaDf.set(key, getCurrentDf(key) + 1);
        };
        const removeId = edgeId => {
            if (removedIds.has(edgeId)) return;
            const addedMeta = addedMetaById.get(edgeId);
            const baseMeta = base.includedMetaById.get(edgeId);
            const meta = addedMeta ?? baseMeta;
            if (!meta) return;
            if (addedMeta) {
                addedMetaById.delete(edgeId);
                addedRowidToEdgeId.delete(addedMeta[3]);
            }
            if (baseMeta) {
                removedRowids.add(baseMeta[3]);
            }
            removedIds.add(edgeId);
            visibleTotal = Math.max(0, visibleTotal - 1);
            decKey(meta[0]);
            if (meta[1] && meta[1] !== meta[0]) decKey(meta[1]);
        };
        const addRow = (edgeId, sk, ok, isRestricted, rowid) => {
            if (addedMetaById.has(edgeId)) return;
            const inBase = base.includedMetaById.has(edgeId);
            if (inBase && !removedIds.has(edgeId)) return;
            if (inBase) {
                removedIds.delete(edgeId);
                removedRowids.delete(rowid);
            } else {
                addedMetaById.set(edgeId, [sk, ok, isRestricted, rowid]);
                addedRowidToEdgeId.set(rowid, edgeId);
            }
            visibleTotal += 1;
            incKey(sk);
            if (ok && ok !== sk) incKey(ok);
        };

        // 1. Subtract active superseded edges.
        for (const supId of summary.supersededSet) {
            removeId(supId);
        }

        // 2. Apply sparse non-zero swipe deltas (created edges + epistemic changes).
        if (nonZeroSwipes.length > 0) {
            const recheckRestrictedRows = new Map();
            const recheckEpOnlyIds = new Set();
            for (let s = 0; s < validSegs.length; s++) {
                const seg = validSegs[s];
                for (let i = 0; i < nonZeroSwipes.length; i++) {
                    const [mesId, swipeId] = nonZeroSwipes[i];
                    if (mesId > seg.maxMesId) continue;

                    const dropRows = this._stmts.getEdgeIdsAtMesSwipe.all(seg.branchId, mesId, 0);
                    for (let j = 0; j < dropRows.length; j++) {
                        removeId(dropRows[j].edge_id);
                    }

                    const addRows = this._stmts.getEdgeEntityMetaAtMesSwipe.all(seg.branchId, mesId, swipeId);
                    for (let j = 0; j < addRows.length; j++) {
                        const r = addRows[j];
                        if (summary.supersededSet.has(r.edge_id)) continue;
                        if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
                        if (r.visibility === 'public') {
                            addRow(r.edge_id, r.subject_key || '', r.object_key || '', false, r._rowid);
                        } else if (authorizedHolders.length > 0) {
                            recheckRestrictedRows.set(r.edge_id, r);
                        }
                    }

                    if (authorizedHolders.length > 0) {
                        const epChanged = this._stmts.getEpistemicEdgeIdsAtMesSwipes.all(seg.branchId, mesId, swipeId);
                        for (let j = 0; j < epChanged.length; j++) {
                            const eid = epChanged[j].edge_id;
                            if (recheckRestrictedRows.has(eid) || removedIds.has(eid)) continue;
                            const baseMeta = base.includedMetaById.get(eid);
                            if (baseMeta && !baseMeta[2]) continue;
                            recheckEpOnlyIds.add(eid);
                        }
                    }
                }
            }

            if (recheckEpOnlyIds.size > 0) {
                const missingIds = Array.from(recheckEpOnlyIds);
                for (let offset = 0; offset < missingIds.length; offset += 400) {
                    const chunk = padToBucket(missingIds.slice(offset, offset + 400));
                    const ph = chunk.map(() => '?').join(',');
                    const rows = this._getCachedStmt(
                        `SELECT rowid AS _rowid, edge_id, branch_id, source_mes_id, source_swipe_id, subject_key, object_key, visibility, valid_until_tick`
                        + `${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'} `
                        + `FROM edges WHERE edge_id IN (${ph})`,
                    ).all(...chunk);
                    for (let j = 0; j < rows.length; j++) {
                        const r = rows[j];
                        if (r.visibility === 'public') continue;
                        if (summary.supersededSet.has(r.edge_id)) continue;
                        if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
                        if (!this._isRowOnTimeline(
                            r.branch_id,
                            r.source_mes_id,
                            r.source_swipe_id,
                            segmentByBranchId,
                            timeline.effectiveSwipes,
                            Boolean(r.is_pinned),
                            timeline.branchId,
                        )) {
                            continue;
                        }
                        recheckRestrictedRows.set(r.edge_id, r);
                    }
                }
            }

            if (recheckRestrictedRows.size > 0) {
                const ids = Array.from(recheckRestrictedRows.keys());
                const epMap = this._loadActiveEpistemicsMapForEdgeIds(
                    ids,
                    timeline,
                    segmentByBranchId,
                    authorizedHolders,
                    recheckRestrictedRows,
                );
                for (const [eid, r] of recheckRestrictedRows.entries()) {
                    const eps = epMap.get(eid) ?? [];
                    let isVisibleTruth = false;
                    if (safeMode !== 'world_narrator') {
                        const eff = resolveHolderEffectiveEpistemic(eps, branchDepthById);
                        isVisibleTruth = Boolean(eff && TRUTH_EPISTEMIC_STATES.has(eff.epistemicState));
                    } else {
                        const groups = buildEpistemicGroupsFromList(eps, branchDepthById);
                        isVisibleTruth = groups.trueKnowers.length > 0;
                    }
                    if (isVisibleTruth) {
                        addRow(eid, r.subject_key || '', r.object_key || '', true, r._rowid);
                    } else {
                        removeId(eid);
                    }
                }
            }
        }

        // 3. Exclude edges whose active effective epistemic state is false_belief-only
        //    so redacted subject_key/object_key values never contribute to entity DF.
        if (hasFalseBeliefCheck) {
            const fbIdsToCheck = [];
            for (let i = 0; i < authorizedFbEdgeIds.length; i++) {
                const eid = authorizedFbEdgeIds[i];
                const meta = (!removedIds.has(eid) && base.includedMetaById.get(eid))
                    || addedMetaById.get(eid);
                if (!meta) continue;
                // In world_narrator mode, only restricted edges can be false_belief-only.
                if (safeMode === 'world_narrator' && !meta[2]) continue;
                fbIdsToCheck.push(eid);
            }
            if (fbIdsToCheck.length > 0) {
                const fbEpMap = this._loadActiveEpistemicsMapForEdgeIds(
                    fbIdsToCheck,
                    timeline,
                    segmentByBranchId,
                    authorizedHolders,
                );
                for (let i = 0; i < fbIdsToCheck.length; i++) {
                    const eid = fbIdsToCheck[i];
                    const eps = fbEpMap.get(eid) ?? [];
                    if (safeMode !== 'world_narrator') {
                        const eff = resolveHolderEffectiveEpistemic(eps, branchDepthById);
                        if (eff && eff.epistemicState === 'false_belief') {
                            removeId(eid);
                        }
                    } else {
                        const groups = buildEpistemicGroupsFromList(eps, branchDepthById);
                        if (groups.trueKnowers.length === 0) {
                            removeId(eid);
                        }
                    }
                }
            }
        }

        const baseRowidMap = base.rowidToEdgeId;
        const hasRemoved = removedRowids.size > 0;
        const hasAdded = addedRowidToEdgeId.size > 0;
        const deltaCount = removedRowids.size + addedRowidToEdgeId.size;
        const lookupVisibleEdgeIdByRowid = rowid => {
            if (hasRemoved && removedRowids.has(rowid)) return undefined;
            if (hasAdded) {
                const added = addedRowidToEdgeId.get(rowid);
                if (added !== undefined) return added;
            }
            return baseRowidMap.get(rowid);
        };
        result = {
            visibleTotal,
            entityDf,
            lookupVisibleEdgeIdByRowid,
            countVisibleForSortedRowids: (expr, sortedRowids) => {
                if (!sortedRowids || sortedRowids.length === 0) return 0;
                if (sortedRowids.length <= deltaCount * 3) {
                    let vdf = 0;
                    for (let j = 0; j < sortedRowids.length; j++) {
                        if (lookupVisibleEdgeIdByRowid(sortedRowids[j]) !== undefined) vdf += 1;
                    }
                    return vdf;
                }
                let vdf = getOrComputeBaseVdf(expr, sortedRowids);
                if (hasRemoved) {
                    for (const remRowid of removedRowids) {
                        if (hasRowidBinary(sortedRowids, remRowid)) vdf -= 1;
                    }
                }
                if (hasAdded) {
                    for (const addRowid of addedRowidToEdgeId.keys()) {
                        if (hasRowidBinary(sortedRowids, addRowid)) vdf += 1;
                    }
                }
                return Math.max(0, vdf);
            },
            entityTextDfCache: new Map(),
            ftsTermCache: new Map(),
        };
    }

    if (!hasOverride) {
        if (this._telemetryCache.size >= 64) {
            this._telemetryCache.clear();
        }
        this._telemetryCache.set(l1Key, result);
    }
    return result;
}

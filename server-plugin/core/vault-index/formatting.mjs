/**
 * RavenVault prompt formatting, token-budget clamping, World Director hook guards, and structural scoring helpers.
 */
import {
    bufferToFloat32,
    cosineDotNormalized,
    decodeVectorBlobToInt8,
    dotFloat32Int8,
    inspectVectorBlobHeader,
} from '../embedder.mjs';
import {
    cleanMarkdownForSummary,
    estimateTokens,
    formatWikilinkDisplay,
    getFtsIndexableAliases,
    normalizeLookupKey,
    splitWikilinkTarget,
} from '../markdown-parser.mjs';
import {
    CONSTANT_HUB_NEIGHBOR_TYPES,
    CROSS_TURN_DEFINITE_ROLE_RE,
    CROSS_TURN_PLURAL_OR_DEMONSTRATIVE_RE,
    CROSS_TURN_SINGULAR_PRONOUN_RE,
    DIRECTOR_ADVERBIAL_WHEN_ASIDE_RE,
    DIRECTOR_CJK_RECALL_Q_RE,
    DIRECTOR_CLAUSE_SPLIT_RE,
    DIRECTOR_FORWARD_QUESTION_RE,
    DIRECTOR_INTERJECTION_PREFIX_RE,
    DIRECTOR_INTERROGATIVE_LEAD_RE,
    DIRECTOR_PAST_OR_RECALL_MARKER_RE,
    DIRECTOR_QUESTION_END_RE,
    DIRECTOR_RECALL_IMPERATIVE_RE,
    DIRECTOR_RECALL_PHRASE_RE,
    DIRECTOR_RELATIVE_ASIDE_RE,
    DIRECTOR_SENTENCE_MATCH_RE,
    DIRECTOR_STATUS_INTERROGATIVE_RE,
    DIRECTOR_TRAILING_PROPER_VOCATIVE_RE,
    DIRECTOR_TRAILING_Q_PUNCT_RE,
    DIRECTOR_TRAILING_TAG_RE,
    ENGLISH_STOPWORDS,
    escapeRegExp,
    escapeStMacros,
    extractSearchTerms,
    extractUnspacedFtsTokens,
    GAZETTEER_HOMONYM_MIN_CHARS,
    GAZETTEER_HOMONYM_MIN_WORDS,
    GENERIC_STRUCTURAL_HEADINGS,
    LONG_QUERY_WINDOW_MAX_CHARS,
    LONG_QUERY_WINDOW_MAX_EST_TOKENS,
    LONG_QUERY_WINDOW_MIN_CHARS,
    MAX_QUERY_SUBCLAUSES,
    MIN_DIRECTOR_SNIPPET_CHARS,
    MIN_DIRECTOR_SNIPPET_WORDS,
    NAVIGATION_LIST_HEADINGS,
    normalizeEntityTypeFilterList,
    normalizeIdentityKeyList,
    normalizeKnowerKey,
    normalizeRelPathSet,
    normalizeStemToken,
    normalizeTagFilterList,
    normExactTarget,
    normRelPathTarget,
    PASS1_BUDGET_SHARE_EXPONENT,
    PASS1_BUDGET_SHARE_KNEE,
    PASS1_CROWDING_REF_TOKENS,
    PASS1_MAX_SKIPS,
    PASS1_MIN_REMAINING_TOKENS,
    PASS1_MMR_CROSS_ENTITY_VEC_SIM_FLOOR,
    PASS1_MMR_LEX_COVER_FLOOR,
    PASS1_MMR_NOVELTY_WEIGHT,
    PASS1_MMR_REDUNDANCY_WEIGHT,
    PASS1_MMR_SAME_ENTITY_VEC_SIM_FLOOR,
    PASS1_TAIL_CLIFF_TOP_RATIO,
    PASS2_SNIPPET_MAX_TOKENS,
    PHATIC_LORE_VETO_RE,
    PHATIC_SMALL_TALK_CUE_RE,
    PHATIC_SMALL_TALK_MAX_CHARS,
    PHATIC_WEATHER_TAG_RE,
    QUERY_ANAPHORIC_SUBCLAUSE_RE,
    QUERY_COMPOUND_INTERROGATIVE_SPLIT_RE,
    QUERY_CONTRASTIVE_VETO_RE,
    QUERY_NEGATION_LEAD_RE,
    QUERY_SUBCLAUSE_MAX_CHARS,
    QUERY_SUBCLAUSE_MIN_CHARS,
    QUERY_SUBCLAUSE_MIN_CONTENT_TERMS,
    QUERY_SUBCLAUSE_MIN_SPAN_CHARS,
    QUERY_SUBCLAUSE_SKIP_MAX_CANDIDATE_SECTIONS,
    QUERY_SUBCLAUSE_SKIP_MIN_CLAUSE_TERMS,
    QUERY_SUBCLAUSE_SKIP_MIN_LEAD_BM25,
    QUERY_SUBCLAUSE_SKIP_MIN_SECTION_BM25,
    SHORT_HASH_ENTITY_RE,
    SMALL_VAULT_CHITCHAT_TERMS,
    tokenizeForMatch,
    UNSPACED_OR_CJK_SCRIPT_RE,
    UNSPACED_SCRIPT_RE,
    WORLD_DIRECTOR_ENTITY_TYPES,
    WORLD_DIRECTOR_MAX_TOKENS,
    ZERO_NOISE_BM25_BASE_FLOOR,
    ZERO_NOISE_BM25_BASE_TERM_COUNT,
    ZERO_NOISE_MIN_MATCHED_RATIO,
} from './constants.mjs';

const UNSPACED_LETTER_GLOBAL_RE = /(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}\p{Script=Tai_Le}\p{Script=New_Tai_Lue}\p{Script=Tai_Tham}\p{Script=Tai_Viet}])\p{L}/gu;
const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
const NON_ASCII_RE = /[^\x00-\x7F\u2000-\u206F]/;

export function _pageClaimsLookupKey(page, candKey) {
    if (!page || !candKey) return false;
    const idLower = String(page.pageId ?? '').toLowerCase();
    if (idLower === candKey) return true;
    if (normalizeLookupKey(page.pageId) === candKey) return true;
    if (normalizeKnowerKey(page.relPath) === candKey) return true;
    if (normalizeLookupKey(page.relPath) === candKey) return true;
    if ((page.titleKey || '') === candKey) return true;
    return Array.isArray(page.aliases) && page.aliases.some(a => normalizeLookupKey(a) === candKey);
}

function _isDistinctKnowerEntity(knowerPage, knowerTierIdx, otherPage, otherTierIdx) {
    if (!knowerPage || !otherPage) return false;
    const kTk = knowerPage.titleKey || '';
    const oTk = otherPage.titleKey || '';
    if (kTk && oTk) {
        if (kTk !== oTk) return true;
        // Same-tier duplicate title_key on different pageIds = two distinct entities.
        return knowerTierIdx === otherTierIdx && knowerPage.pageId !== otherPage.pageId;
    }
    return knowerTierIdx !== otherTierIdx || knowerPage.pageId !== otherPage.pageId;
}

export function _collectUnambiguousKnowerTermsForPage(knowerPage, knowerTierIdx, allPageEntries) {
    if (!knowerPage) return [];
    const terms = [];
    const titleKey = knowerPage.titleKey || normalizeLookupKey(knowerPage.title);
    const hasSameTierTitleDuplicate = Boolean(
        titleKey &&
        allPageEntries.some(({ tierIdx, page }) =>
            tierIdx === knowerTierIdx &&
            page.pageId !== knowerPage.pageId &&
            (page.titleKey || normalizeLookupKey(page.title)) === titleKey,
        ),
    );
    if (knowerPage.title && !hasSameTierTitleDuplicate) {
        terms.push(knowerPage.title);
    }

    const knowerStemKey = normalizeLookupKey(knowerPage.relPath);
    for (const alias of knowerPage.aliases ?? []) {
        const ak = normalizeLookupKey(alias);
        if (!ak) continue;
        const isAutoStem = ak === knowerStemKey;
        const claimedByDistinctEntity = allPageEntries.some(({ tierIdx, page: otherPage }) => {
            if (!_isDistinctKnowerEntity(knowerPage, knowerTierIdx, otherPage, tierIdx)) {
                return false;
            }
            if (_pageClaimsLookupKey(otherPage, ak)) {
                return true;
            }
            // Also guard auto-derived filename stems (e.g. `vane.md` -> `'vane'` on "Dockhand Vane")
            // from matching a distinct character's multi-word title ("Captain Vane") in world_narrator prose.
            if (isAutoStem && otherPage.entityType === 'character' && matchesGazetteerTerm(alias, otherPage.title)) {
                return true;
            }
            return false;
        });
        if (!claimedByDistinctEntity) {
            terms.push(alias);
        }
    }
    return terms;
}

export function buildPageLookupMaps(pages) {
    const byId = new Map();
    const byLookupKey = new Map();
    for (const page of pages) {
        byId.set(page.pageId, page);
    }
    // Prioritize titleKey and relPath stem before aliases/pageIds in lookup maps.
    for (const page of pages) {
        if (page.titleKey && !byLookupKey.has(page.titleKey)) {
            byLookupKey.set(page.titleKey, page);
        }
        const relKey = normalizeLookupKey(page.relPath);
        if (relKey && !byLookupKey.has(relKey)) {
            byLookupKey.set(relKey, page);
        }
    }
    for (const page of pages) {
        for (const alias of page.aliases) {
            const k = normalizeLookupKey(alias);
            if (k && !byLookupKey.has(k)) byLookupKey.set(k, page);
        }
        const idKey = normalizeLookupKey(page.pageId);
        if (idKey && !byLookupKey.has(idKey)) byLookupKey.set(idKey, page);
    }
    return { byId, byLookupKey };
}

export function isKnowerTermInLatest(knowerTerms, rawLatestNorm) {
    let rawLatestLower = null;
    return knowerTerms.some(term => {
        const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
        if (!clean) return false;
        if (UNSPACED_OR_CJK_SCRIPT_RE.test(clean)) {
            if (clean.length < 2) return false;
            if (rawLatestLower === null) rawLatestLower = String(rawLatestNorm ?? '').toLowerCase();
            return rawLatestLower.includes(clean.toLowerCase());
        }
        const isShortHashEntity = SHORT_HASH_ENTITY_RE.test(clean);
        if (clean.length < 3 && !isShortHashEntity) return false;
        let re = KNOWER_TERM_RE_CACHE.get(clean);
        if (re === undefined) {
            const leftGuard = isShortHashEntity ? '(?<![\\p{L}\\p{M}\\p{N}#])' : '(?<![\\p{L}\\p{M}\\p{N}])';
            const rightGuard = clean.endsWith('#') ? '(?![\\p{L}\\p{M}\\p{N}#])' : '(?![\\p{L}\\p{M}\\p{N}])';
            re = setBoundedCache(
                KNOWER_TERM_RE_CACHE,
                clean,
                new RegExp(`${leftGuard}${escapeRegExp(clean)}(?:'s)?${rightGuard}`, 'iu'),
            );
        }
        return re.test(rawLatestNorm);
    });
}

export function renderFormattedPrompt(
    hitsList,
    neighborsList = [],
    getGroupKey = h => h.page.pageId,
    directorBlock = '',
    compactOpts = null,
) {
    if (hitsList.length === 0 && !directorBlock) return '';
    const compactBodyMap = compactOpts?.compactBodyMap ?? null;
    const getSectionKey = compactOpts?.getSectionKey ?? (h => h.section.section_id);
    const compactStats = compactOpts?.compactStats ?? null;
    const groupedByPage = new Map();
    for (const hit of hitsList) {
        const key = getGroupKey(hit);
        if (!groupedByPage.has(key)) {
            groupedByPage.set(key, { page: hit.page, sections: [] });
        }
        const sec = hit.section;
        const secKey = compactBodyMap ? getSectionKey(hit) : null;
        if (compactBodyMap && !hit.isConstant && !sec?._compactApplied && compactBodyMap.has(secKey)) {
            const compactBody = compactBodyMap.get(secKey);
            if (compactStats) {
                compactStats.appliedCount += 1;
                const rawUnwrappedTokens = estimateTokens(
                    String(sec.raw_body ?? '').replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner)).trim(),
                );
                const compTokens = estimateTokens(compactBody);
                compactStats.tokensSaved += Math.max(0, rawUnwrappedTokens - compTokens);
            }
            groupedByPage.get(key).sections.push({
                ...sec,
                raw_body: compactBody,
                _compactApplied: true,
            });
        } else {
            if (compactStats && sec?._compactApplied && !hit.isConstant) {
                compactStats.appliedCount += 1;
                if (Number.isFinite(sec._compactTokensSaved) && sec._compactTokensSaved > 0) {
                    compactStats.tokensSaved += sec._compactTokensSaved;
                }
            }
            groupedByPage.get(key).sections.push(sec);
        }
    }

    const outLines = ['[World & Lore Reference — Grounded Canon]'];
    for (const { page, sections } of groupedByPage.values()) {
        const sortedSecs = [...sections].sort((a, b) => a.section_ord - b.section_ord);
        const aliasBadge = page.aliases.length ? ` (aka ${page.aliases.slice(0, 2).join(', ')})` : '';
        const secretBadge = page.visibility === 'secret' && page.knownBy.length
            ? ` [Secret — Known ONLY by: ${page.knownBy.join(', ')}]`
            : '';
        outLines.push(`### ${page.title}${aliasBadge} [${page.entityType}]${secretBadge}`);
        for (const sec of sortedSecs) {
            const subHeading = sec.heading_path.includes(' > ')
                ? sec.heading_path.split(' > ').slice(1).join(' > ')
                : '';
            const cleanBody = sec.raw_body
                .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
                .trim();
            if (subHeading && subHeading !== 'Overview') {
                outLines.push(`**${subHeading}:** ${cleanBody}`);
            } else {
                outLines.push(cleanBody);
            }
        }
    }

    if (neighborsList.length > 0) {
        outLines.push('### Connected Entities');
        for (const n of neighborsList) {
            outLines.push(n.line);
        }
    }

    if (directorBlock) {
        outLines.push(directorBlock);
    }

    return escapeStMacros(outLines.join('\n'));
}

export function trimSingleHitToBudget(item, safeBudget, getGroupKey = h => h.page.pageId, compactOpts = null) {
    const compactBodyMap = compactOpts?.compactBodyMap ?? null;
    const getSectionKey = compactOpts?.getSectionKey ?? (h => h.section.section_id);
    const secKey = compactBodyMap ? getSectionKey(item) : null;
    const usesCompact = Boolean(
        compactBodyMap
        && !item.isConstant
        && !item.section?._compactApplied
        && compactBodyMap.has(secKey),
    );
    const sourceRaw = usesCompact ? compactBodyMap.get(secKey) : item.section.raw_body;
    const codePoints = Array.from(
        sourceRaw
            .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
            .trim(),
    );
    let lo = 0;
    let hi = codePoints.length;
    let bestBody = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidateBody = mid < codePoints.length
            ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
            : codePoints.join('');
        const candidateItem = {
            ...item,
            section: { ...item.section, raw_body: candidateBody, _compactApplied: true },
        };
        // Pass `compactOpts = null` internally so trimmed candidates are never re-substituted with untrimmed compact text.
        if (estimateTokens(renderFormattedPrompt([candidateItem], [], getGroupKey, '', null)) <= safeBudget) {
            bestBody = candidateBody;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (usesCompact) {
        const rawUnwrappedTokens = estimateTokens(
            String(item.section.raw_body ?? '').replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner)).trim(),
        );
        const saved = Math.max(0, rawUnwrappedTokens - estimateTokens(bestBody));
        return {
            ...item,
            section: {
                ...item.section,
                raw_body: bestBody,
                _compactApplied: true,
                _compactTokensSaved: saved,
            },
        };
    }
    return {
        ...item,
        section: { ...item.section, raw_body: bestBody },
    };
}

export function clampPromptToBudget(injectedPrompt, safeBudget) {
    if (estimateTokens(injectedPrompt) <= safeBudget) return injectedPrompt;
    const codePoints = Array.from(injectedPrompt);
    let lo = 0;
    let hi = codePoints.length;
    let best = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const slice = codePoints.slice(0, mid).join('');
        if (estimateTokens(slice) <= safeBudget) {
            best = slice;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

function stripNonRestrictiveAsides(cleanedSentence) {
    const isGenuineAsideContinuation = (after) => (
        Boolean(after)
        && /\S[ \t]+\S/.test(after)
        && !DIRECTOR_TRAILING_TAG_RE.test(after)
        && !DIRECTOR_TRAILING_PROPER_VOCATIVE_RE.test(after)
    );
    const withoutRelative = cleanedSentence.replace(DIRECTOR_RELATIVE_ASIDE_RE, (match, offset, str) => {
        const before = str.slice(0, offset).replace(/^[\s"“'‘(*_]+/, '').trim();
        const after = str.slice(offset + match.length).trim();
        if (!before || DIRECTOR_INTERJECTION_PREFIX_RE.test(before)) return match;
        if (!isGenuineAsideContinuation(after)) return match;
        return ', ';
    });
    return withoutRelative.replace(DIRECTOR_ADVERBIAL_WHEN_ASIDE_RE, (match, offset, str) => {
        const after = str.slice(offset + match.length).trim();
        if (!isGenuineAsideContinuation(after)) return match;
        return ', ';
    });
}

/**
 * Deterministic, strictly linear-time (`O(N)`, bounded to last 2,000 chars, zero variable-length
 * lookbehinds) classifier for turns that ask for direct factual or retrospective recall (where
 * injecting an unsolicited `[Dormant World Hook]` complication distracts from answering the
 * question), while allowing forward-moving roleplay beats and open-ended scene invitations.
 */
export function isDirectRecallOrQuestionTurn(rawLatestText) {
    const raw = String(rawLatestText ?? '').normalize('NFC').replace(/[’']/g, "'").trim();
    if (!raw) return false;
    const text = raw.length > 2000 ? raw.slice(-2000) : raw;

    if (DIRECTOR_RECALL_PHRASE_RE.test(text) || DIRECTOR_RECALL_IMPERATIVE_RE.test(text)) {
        return true;
    }
    if (!text.includes('?') && !text.includes('？')) {
        return false;
    }

    const sentences = text.match(DIRECTOR_SENTENCE_MATCH_RE) ?? [];
    for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i].trim();
        if (!s || !DIRECTOR_QUESTION_END_RE.test(s)) continue;
        // Strip bounded non-restrictive relative/adverbial parenthetical asides before clause checks
        // while preserving `, ` boundaries and vocative/tag-framed recall questions.
        const cleaned = stripNonRestrictiveAsides(
            s.replace(DIRECTOR_TRAILING_Q_PUNCT_RE, '').trim(),
        ).trim();
        if (!cleaned) continue;
        const clauses = cleaned.split(DIRECTOR_CLAUSE_SPLIT_RE);
        for (let c = 0; c < clauses.length; c++) {
            const clause = clauses[c].trim();
            if (!clause) continue;
            if (DIRECTOR_FORWARD_QUESTION_RE.test(clause)) continue;
            if (DIRECTOR_STATUS_INTERROGATIVE_RE.test(clause)) return true;
            if (DIRECTOR_INTERROGATIVE_LEAD_RE.test(clause) && DIRECTOR_PAST_OR_RECALL_MARKER_RE.test(clause)) {
                return true;
            }
            if (DIRECTOR_CJK_RECALL_Q_RE.test(clause)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Deterministic, linear-time (`O(N)`, strictly bounded to `<= 260` chars without slicing)
 * classifier for phatic greetings, comfort small talk, and conversational weather banter
 * containing zero factual interrogatives or world-advancing RP action/commerce cues.
 */
export function isPhaticSmallTalkTurn(rawLatestText) {
    const raw = String(rawLatestText ?? '').normalize('NFC').replace(/[’']/g, "'").trim();
    if (!raw || raw.length > PHATIC_SMALL_TALK_MAX_CHARS) return false;
    if (!PHATIC_SMALL_TALK_CUE_RE.test(raw) && !PHATIC_WEATHER_TAG_RE.test(raw)) {
        return false;
    }
    if (PHATIC_LORE_VETO_RE.test(raw) || DIRECTOR_CJK_RECALL_Q_RE.test(raw)) {
        return false;
    }
    return true;
}

/**
 * Returns true when episodic memory already fills a high-density share of the turn's
 * episodic budget (`>= 3` rendered episodic items or `>= 75%` of `episodicBudget`),
 * so opt-in World Director defers cleanly instead of competing with active recall.
 */
export function shouldDeferWorldDirectorForEpisodic(opts = {}) {
    const {
        usedEpisodicTokens = 0,
        episodicBudget = 0,
        episodicHitCount = 0,
    } = (opts && typeof opts === 'object') ? opts : {};
    const used = Number.isFinite(Number(usedEpisodicTokens)) ? Math.max(0, Number(usedEpisodicTokens)) : 0;
    const budget = Number.isFinite(Number(episodicBudget)) ? Math.max(0, Number(episodicBudget)) : 0;
    const hits = Number.isFinite(Number(episodicHitCount)) ? Math.max(0, Math.floor(Number(episodicHitCount))) : 0;
    if (used <= 0 || budget <= 0) return false;
    const minFloor = Math.min(60, Math.floor(budget * 0.65));
    const tokenFloor = Math.min(160, Math.max(minFloor, Math.floor(budget * 0.60)));
    return used >= tokenFloor && (hits >= 3 || used >= Math.floor(budget * 0.75));
}

function _isConstantHubEligibleType(entityType) {
    return CONSTANT_HUB_NEIGHBOR_TYPES.has(String(entityType ?? '').trim().toLowerCase());
}

export function isDirectorEntityType(entityType) {
    return WORLD_DIRECTOR_ENTITY_TYPES.has(String(entityType ?? '').trim().toLowerCase());
}

export function _isConstantHubNeighborEligible(
    targetPage,
    pageSecs,
    getSecId,
    {
        ftsScoreBySection,
        contentBm25BySection = null,
        rawDenseScoreBySection,
        aliasBoostBySection,
        wantWorldDirector = false,
    },
) {
    if (wantWorldDirector && _isConstantHubEligibleType(targetPage?.entityType)) return true;
    const bm25Map = contentBm25BySection ?? ftsScoreBySection;
    for (const s of pageSecs) {
        const secId = getSecId(s);
        if ((aliasBoostBySection?.get(secId) ?? 0) > 0) return true;
        const contentBm25 = bm25Map?.get(secId) ?? 0;
        const denseCos = rawDenseScoreBySection?.get(secId) ?? 0;
        if (contentBm25 >= 2.8) return true;
        if (denseCos >= 0.38) return true;
        if (contentBm25 >= 1.5 && denseCos >= 0.28) return true;
    }
    return false;
}

function _stripTargetHeadingFragment(raw) {
    const trimmed = String(raw ?? '').normalize('NFC').trim();
    if (!trimmed) return '';
    let inner = trimmed;
    if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length >= 4) {
        const candidate = trimmed.slice(2, -2);
        if (!candidate.includes('[[') && !candidate.includes(']]')) {
            inner = candidate;
        }
    }
    return splitWikilinkTarget(inner).targetRaw;
}

function _normalizeDirectorExcludeKeys(rawList) {
    const keys = new Set();
    let iter = rawList;
    if (!iter || typeof iter === 'string' || typeof iter[Symbol.iterator] !== 'function') {
        if (typeof iter === 'string' && iter.trim()) {
            iter = [iter];
        } else {
            return keys;
        }
    }
    for (const item of iter) {
        if (item === null || item === undefined) continue;
        const clean = _stripTargetHeadingFragment(item);
        if (!clean) continue;
        keys.add(clean.toLowerCase());
        const relClean = normRelPathTarget(clean).toLowerCase();
        if (relClean) keys.add(relClean);
        const noMd = clean.replace(/\.md$/i, '').trim().toLowerCase();
        if (noMd) keys.add(noMd);
        const exact = normExactTarget(clean);
        if (exact) keys.add(exact);
        const lk = normalizeLookupKey(clean);
        if (lk) keys.add(lk);
        const kk = normalizeKnowerKey(clean);
        if (kk) keys.add(kk);
        if (/[-_]/.test(clean)) {
            const spaced = clean.replace(/[-_]+/g, ' ').trim();
            if (spaced) {
                keys.add(spaced.toLowerCase());
                const spacedLk = normalizeLookupKey(spaced);
                if (spacedLk) keys.add(spacedLk);
            }
        }
    }
    return keys;
}

export function _buildUnambiguousAliasMap(entries, getPageObj) {
    const claimCount = new Map();
    for (const entry of entries) {
        const page = getPageObj(entry);
        const seenOnPage = new Set();
        for (const alias of page.aliases ?? []) {
            const ak = normalizeLookupKey(alias);
            if (ak && !seenOnPage.has(ak)) {
                seenOnPage.add(ak);
                claimCount.set(ak, (claimCount.get(ak) ?? 0) + 1);
            }
        }
    }
    return claimCount;
}

export function _createDirectorExclusionChecker(excludeDirectorPageIds, entries, getPageObj) {
    const excludedKeys = _normalizeDirectorExcludeKeys(excludeDirectorPageIds);
    if (excludedKeys.size === 0) {
        return () => false;
    }
    const aliasClaimCount = _buildUnambiguousAliasMap(entries, getPageObj);
    const nonHashTitleKeys = new Set();
    const stemClaimCount = new Map();
    for (const entry of entries) {
        const p = getPageObj(entry);
        if (!p) continue;
        if (!String(p.title ?? '').includes('#') && p.titleKey) {
            nonHashTitleKeys.add(p.titleKey);
        }
        const stem = normalizeLookupKey(_stripTargetHeadingFragment(p.relPath));
        if (stem) {
            stemClaimCount.set(stem, (stemClaimCount.get(stem) ?? 0) + 1);
        }
    }
    return page => {
        if (!page) return true;
        const titleHasHash = String(page.title ?? '').includes('#');
        const cleanPid = _stripTargetHeadingFragment(page.pageId);
        const cleanRel = _stripTargetHeadingFragment(page.relPath);
        const pidLower = cleanPid.toLowerCase();
        if (pidLower && excludedKeys.has(pidLower) && (!titleHasHash || !nonHashTitleKeys.has(pidLower))) {
            return true;
        }
        const relLower = normRelPathTarget(cleanRel).toLowerCase();
        if (relLower && excludedKeys.has(relLower)) return true;
        const relKk = normalizeKnowerKey(cleanRel);
        if (relKk && excludedKeys.has(relKk) && (!titleHasHash || relKk.includes('/') || !nonHashTitleKeys.has(relKk))) {
            return true;
        }
        if (!titleHasHash) {
            const pidLk = normalizeLookupKey(cleanPid);
            if (pidLk && excludedKeys.has(pidLk) && (stemClaimCount.get(pidLk) ?? 0) <= 1) return true;
            const relLk = normalizeLookupKey(cleanRel);
            if (relLk && excludedKeys.has(relLk) && (stemClaimCount.get(relLk) ?? 0) <= 1) return true;
        }
        const exactTitle = normExactTarget(page.title);
        if (exactTitle && excludedKeys.has(exactTitle)) return true;
        if (!titleHasHash && page.titleKey && excludedKeys.has(page.titleKey)) {
            return true;
        }
        for (const alias of page.aliases ?? []) {
            const ak = normalizeLookupKey(alias);
            if (ak && excludedKeys.has(ak) && (aliasClaimCount.get(ak) ?? 0) <= 1) {
                return true;
            }
        }
        return false;
    };
}

export function _collectPageCanonicalTargetKeys(page, aliasClaimCount) {
    const out = new Set();
    if (!page) return out;
    if (page.titleKey) out.add(page.titleKey);
    const relLk = normalizeLookupKey(page.relPath);
    if (relLk) out.add(relLk);
    const pidLower = String(page.pageId ?? '').toLowerCase();
    if (pidLower) out.add(pidLower);
    const pidLk = normalizeLookupKey(page.pageId);
    if (pidLk) out.add(pidLk);
    for (const alias of page.aliases ?? []) {
        const ak = normalizeLookupKey(alias);
        if (ak && (!aliasClaimCount || (aliasClaimCount.get(ak) ?? 0) <= 1)) {
            out.add(ak);
        }
    }
    return out;
}

function _hasMeaningfulDirectorSnippet(snippetText) {
    const core = String(snippetText ?? '')
        .replace(/\.{3}$/, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (core.length < MIN_DIRECTOR_SNIPPET_CHARS) return false;
    if (UNSPACED_OR_CJK_SCRIPT_RE.test(core)) {
        return Array.from(core).length >= MIN_DIRECTOR_SNIPPET_CHARS;
    }
    return core.split(' ').filter(Boolean).length >= MIN_DIRECTOR_SNIPPET_WORDS;
}

export function _buildFittedDirectorHookBlock({
    page,
    pageSecs = [],
    getSecObj = s => s,
    selectedDynamicHits = [],
    neighborSummaries = [],
    renderPrompt,
    safeBudget,
}) {
    const secretTag = page.visibility === 'secret' && page.knownBy.length
        ? ` [Secret — Known only by: ${page.knownBy.join(', ')}]`
        : '';
    let rawSummary = String(page.leadSummary ?? '').replace(/\s+/g, ' ').trim();
    if (!rawSummary && pageSecs.length > 0) {
        const sortedSecs = [...pageSecs].sort((a, b) => (getSecObj(a).section_ord ?? 0) - (getSecObj(b).section_ord ?? 0));
        rawSummary = cleanMarkdownForSummary(String(getSecObj(sortedSecs[0])?.raw_body ?? ''))
            .replace(/\s+/g, ' ')
            .trim();
    }
    if (!_hasMeaningfulDirectorSnippet(rawSummary)) {
        return null;
    }

    const formatBlock = snippetText => [
        '[Dormant World Hook — Optional Scene Complication]',
        `- ${page.title} [${page.entityType}]: ${snippetText}${secretTag}`,
    ].join('\n');

    const fitsAllCaps = candidateBlock => {
        const escapedTokens = estimateTokens(escapeStMacros(candidateBlock));
        if (escapedTokens > WORLD_DIRECTOR_MAX_TOKENS) return false;
        if (selectedDynamicHits.length === 0) {
            return escapedTokens <= safeBudget;
        }
        return estimateTokens(renderPrompt(selectedDynamicHits, neighborSummaries, candidateBlock)) <= safeBudget;
    };

    const fullCandidate = formatBlock(rawSummary);
    if (fitsAllCaps(fullCandidate)) {
        return fullCandidate;
    }

    const words = rawSummary.split(' ').filter(Boolean);
    if (words.length >= MIN_DIRECTOR_SNIPPET_WORDS) {
        let lo = MIN_DIRECTOR_SNIPPET_WORDS;
        let hi = words.length - 1;
        let bestBlock = null;
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const core = words.slice(0, mid).join(' ').replace(/[,;:\-–—]+$/, '').trim();
            if (!_hasMeaningfulDirectorSnippet(core)) {
                lo = mid + 1;
                continue;
            }
            const snippet = `${core}...`;
            const candidateBlock = formatBlock(snippet);
            if (fitsAllCaps(candidateBlock)) {
                bestBlock = candidateBlock;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (bestBlock) return bestBlock;
    }

    if (UNSPACED_OR_CJK_SCRIPT_RE.test(rawSummary)) {
        const cps = Array.from(rawSummary);
        let lo = MIN_DIRECTOR_SNIPPET_CHARS;
        let hi = cps.length - 1;
        let bestCpBlock = null;
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const core = cps.slice(0, mid).join('').trimEnd();
            if (!_hasMeaningfulDirectorSnippet(core)) {
                lo = mid + 1;
                continue;
            }
            const snippet = `${core}...`;
            const candidateBlock = formatBlock(snippet);
            if (fitsAllCaps(candidateBlock)) {
                bestCpBlock = candidateBlock;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (bestCpBlock) return bestCpBlock;
    }

    return null;
}

function stripHeadingWikilinks(text) {
    return String(text ?? '')
        .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
        .replace(/\s*\(Part\s+\d+\)\s*$/i, '')
        .trim();
}

function isNavigationStubSection(sec) {
    const parts = String(sec?.heading_path ?? '')
        .split(' > ')
        .slice(1)
        .map(p => stripHeadingWikilinks(p).toLowerCase());
    return parts.some(p => NAVIGATION_LIST_HEADINGS.has(p));
}

/**
 * Classifies a section body's structural prose density and verbatim-dialogue ratio.
 * Used to suppress zero-prose markup stubs (e.g. broken wiki sub-headers / bare link bullets)
 * and debias conversational-register cosine inflation on unanchored NPC dialogue transcripts.
 */
export function analyzeSectionBody(rawBody) {
    const raw = String(rawBody ?? '');
    if (!raw.trim()) {
        return {
            proseWords: 0,
            cjkChars: 0,
            unspacedChars: 0,
            isEmptyMarkupStub: true,
            isBareListStub: true,
            dialogueQuoteRatio: 0,
        };
    }
    const unwrapped = raw.replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner));
    const withoutHeadings = unwrapped
        .replace(/^#{1,6}\s+.*$/gm, ' ')
        .replace(/={2,}[^=\n]+={2,}/g, ' ')
        .replace(/^\s*(?:[-*_]){3,}\s*$/gm, ' ');

    let unspacedChars = 0;
    let proseWords = 0;
    if (!NON_ASCII_RE.test(withoutHeadings)) {
        const asciiWords = withoutHeadings.match(/[A-Za-z0-9]{2,}/g) ?? [];
        proseWords = asciiWords.length;
    } else {
        const unspacedMatches = withoutHeadings.match(UNSPACED_LETTER_GLOBAL_RE) ?? [];
        unspacedChars = unspacedMatches.length;
        const latinWords = withoutHeadings
            .replace(UNSPACED_LETTER_GLOBAL_RE, ' ')
            .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]+/gu) ?? [];
        proseWords = latinWords.length;
    }
    const isEmptyMarkupStub = proseWords < 3 && unspacedChars < 4;

    const nonEmptyLines = withoutHeadings.split('\n').map(l => l.trim()).filter(Boolean);
    const hasKeyValue = nonEmptyLines.some(l => /^(?:[-*+]\s+)?(?:\*{1,2})?[\p{L}\p{N}][^:\n]{1,30}(?:\*{1,2})?:\s+\S/u.test(l));
    const hasSentencePunct = /[.!?。！？](?:\s|$|["'”’)])/.test(withoutHeadings);
    const allBulletItems = nonEmptyLines.length > 0 && nonEmptyLines.every(l => /^[-*+]\s+/.test(l));
    const isBareListStub = !isEmptyMarkupStub && allBulletItems && !hasKeyValue && !hasSentencePunct && proseWords < 12 && unspacedChars < 18;

    const rawNonWsLen = raw.replace(/\s+/g, '').length;
    let quotedNonWsLen = 0;
    for (const m of raw.matchAll(/["“][^"\n”]{12,}["”]/g)) {
        quotedNonWsLen += m[0].replace(/\s+/g, '').length;
    }
    const dialogueQuoteRatio = rawNonWsLen > 0 ? Math.min(1, quotedNonWsLen / rawNonWsLen) : 0;

    return { proseWords, cjkChars: unspacedChars, unspacedChars, isEmptyMarkupStub, isBareListStub, dialogueQuoteRatio };
}

export function isExcludedEmptyStub(quality, pageSectionCount) {
    if (!quality?.isEmptyMarkupStub) return false;
    return pageSectionCount > 1 || (quality.proseWords === 0 && quality.cjkChars === 0);
}

export function isLowValueSubSectionStub(sec, quality, pageSectionCount) {
    if (isNavigationStubSection(sec)) return true;
    if (pageSectionCount > 1 && (sec?.section_ord ?? 0) > 0 && (quality?.isEmptyMarkupStub || quality?.isBareListStub)) {
        return true;
    }
    return false;
}

function getSectionHeadingDepth(sec) {
    return String(sec?.heading_path ?? '').split(' > ').length;
}

function isDeepNestedSubSection(sec, { totalAllowedPages, totalAllowedSections }) {
    const depth = getSectionHeadingDepth(sec);
    if (totalAllowedPages > 6) return depth >= 3;
    if (totalAllowedSections >= 20) return depth >= 4;
    return false;
}

function isEntityLeadSection(sec, { totalAllowedPages, totalAllowedSections }) {
    if (totalAllowedPages > 6) return (sec?.section_ord ?? 0) === 0;
    if (totalAllowedSections >= 20) return getSectionHeadingDepth(sec) === 2;
    return false;
}

export function isDialogueTranscriptSubSection(sec, quality, { totalAllowedPages, totalAllowedSections }) {
    if (!quality || quality.dialogueQuoteRatio < 0.45) return false;
    if (totalAllowedPages > 6) return (sec?.section_ord ?? 0) > 0;
    if (totalAllowedSections >= 20) return getSectionHeadingDepth(sec) >= 3;
    return (sec?.section_ord ?? 0) > 0;
}

export function computeDialogueDenseCosineMultiplier(quality) {
    const excess = Math.min(1, Math.max(0, (quality.dialogueQuoteRatio - 0.35) / 0.50));
    return 1 - 0.30 * excess;
}

export function applyDialogueDenseCosineDamping(cos, quality) {
    if (!(cos > 0)) return cos;
    return cos * computeDialogueDenseCosineMultiplier(quality);
}

function computeDialogueRrfMultiplier(quality) {
    const excess = Math.min(1, Math.max(0, (quality.dialogueQuoteRatio - 0.35) / 0.50));
    return 1 - 0.48 * excess;
}

export function createEntityAnchorChecker(
    normalizedQuery,
    { totalAllowedPages, totalAllowedSections, matchedAnchorPageKeys = null },
) {
    const pageCache = new Map();
    const headingCache = new Map();
    const isMonolithicCompendium = totalAllowedPages <= 6 && totalAllowedSections >= 20;
    const queryCasing = analyzeQueryCasing(normalizedQuery);

    const isPageAnchored = (pageKey, page) => {
        if (pageCache.has(pageKey)) return pageCache.get(pageKey);
        if (
            !page?.isConstant
            && !satisfiesSelectiveSecondaryGate(page?.selectiveLogic, page?.secondaryKeys, normalizedQuery)
        ) {
            pageCache.set(pageKey, false);
            return false;
        }
        if (matchedAnchorPageKeys) {
            const hit = matchedAnchorPageKeys.has(pageKey);
            pageCache.set(pageKey, hit);
            return hit;
        }
        const candidates = [page.title, ...(page.aliases ?? [])]
            .map(s => String(s ?? '').normalize('NFC').trim().replace(/[’']/g, "'"))
            .filter(s => (UNSPACED_OR_CJK_SCRIPT_RE.test(s) ? s.length >= 2 : (s.length >= 3 || SHORT_HASH_ENTITY_RE.test(s))));
        const hit = candidates.some(term => matchesGazetteerTerm(term, normalizedQuery, { queryCasing }));
        pageCache.set(pageKey, hit);
        return hit;
    };

    return (pageKey, page, sec) => {
        if (
            !page?.isConstant
            && !satisfiesSelectiveSecondaryGate(page?.selectiveLogic, page?.secondaryKeys, normalizedQuery)
        ) {
            return false;
        }
        if (isMonolithicCompendium) {
            const parts = String(sec?.heading_path ?? '').split(' > ');
            if (parts.length >= 2) {
                const entityName = stripHeadingWikilinks(parts[1]).normalize('NFC').trim().replace(/[’']/g, "'");
                if (entityName && (UNSPACED_OR_CJK_SCRIPT_RE.test(entityName) ? entityName.length >= 2 : (entityName.length >= 3 || SHORT_HASH_ENTITY_RE.test(entityName)))) {
                    const key = entityName.toLowerCase();
                    if (!headingCache.has(key)) {
                        headingCache.set(key, matchesGazetteerTerm(entityName, normalizedQuery, { queryCasing }));
                    }
                    if (headingCache.get(key)) return true;
                }
            }
        }
        return isPageAnchored(pageKey, page);
    };
}

export function resolveSectionEntityKey(pageKey, sec, { totalAllowedPages, totalAllowedSections }) {
    if (totalAllowedPages <= 6 && totalAllowedSections >= 20) {
        const parts = String(sec?.heading_path ?? '').split(' > ');
        if (parts.length >= 2) {
            const entityName = stripHeadingWikilinks(parts[1])
                .normalize('NFC')
                .trim()
                .replace(/[’']/g, "'")
                .toLowerCase();
            if (entityName) return `${pageKey}\0${entityName}`;
        }
    }
    return String(pageKey ?? '');
}

/**
 * Enforces a tighter tail-relevance floor on brand-new unanchored entities when expanding
 * beyond the baseline `800`-token / `5`-section core (`safeBudget > 800` and either
 * `selectedCount >= 5` or `candidateTokens > 800`). Preserves strict recall monotonicity
 * (`Recall(>800) >= Recall(800)`), leaves explicitly named/carryover/already-selected
 * scene entities and strong semantic paraphrases (`rawCosine >= 0.45`) unpenalized,
 * and blocks 1-word ambient lexical collisions + setting-level cosine filler (`~0.28..0.33`).
 */
export function passesHighBudgetUnanchoredTailGate({
    item,
    topHit,
    safeBudget,
    selectedCount,
    candidateTokens = 0,
    selectedEntityKeys,
    effectivePassRrfFloorRatio,
    secContentBm25 = 0,
    secContentMatchedTerms = 0,
    rawCosine = 0,
    totalGazetteerHits = 0,
}) {
    if (!topHit) return true;
    if (
        item.rAlias !== null
        || item.hasCarryover
        || item.isEntityAnchored
        || selectedEntityKeys.has(item.entityKey)
    ) {
        return true;
    }
    if (rawCosine >= 0.45) {
        return true;
    }
    // Budget-independent guard against rank-only RRF inflation (`rFts=5, rDense=5 -> 0.033 > 0.40 * topRrf`)
    // when Gazetteer-anchored scene entities are already selected and an unanchored page has only 1 weak ambient match.
    if (
        totalGazetteerHits > 0
        && selectedCount >= 2
        && secContentMatchedTerms <= 1
        && secContentBm25 < 4.5
        && rawCosine < 0.35
    ) {
        return false;
    }
    if (safeBudget <= 800 || (selectedCount < 5 && candidateTokens <= 800)) return true;
    const tailProgress = Math.min(
        1,
        Math.max(0, (candidateTokens - 800) / 1700, (selectedCount - 4) / 7),
    );
    const nonAliasFloorRatio = Math.min(0.58, effectivePassRrfFloorRatio + 0.16 * tailProgress);
    const baseTopNonAlias = topHit.nonAliasRrf > 0 ? topHit.nonAliasRrf : topHit.rrfScore;
    const requiredRrf = Math.max(
        topHit.rrfScore * effectivePassRrfFloorRatio,
        baseTopNonAlias * nonAliasFloorRatio,
    );
    if (item.rrfScore + 1e-9 < requiredRrf) {
        return false;
    }
    const singleTermBm25Floor = totalGazetteerHits > 0 ? 8.5 : 5.0;
    return (
        (secContentMatchedTerms >= 2 && secContentBm25 >= 2.5)
        || secContentBm25 >= singleTermBm25Floor
        || rawCosine >= 0.42
        || (secContentBm25 >= 2.2 && rawCosine >= 0.34)
    );
}

export function computeStructuralRrfMultiplier({
    sec,
    quality,
    pageSectionCount,
    rAlias,
    bm25Val,
    cosVal,
    isEntityAnchored,
    isBroadQuery,
    inDegree,
    maxInDegree,
    totalAllowedPages,
    totalAllowedSections,
}) {
    let mult = 1.0;

    if (quality?.isEmptyMarkupStub) {
        mult *= 0.30;
    } else if (isNavigationStubSection(sec)) {
        mult *= 0.55;
    } else if (pageSectionCount > 1 && (sec?.section_ord ?? 0) > 0 && quality?.isBareListStub) {
        mult *= 0.40;
    }

    const isTranscript = isDialogueTranscriptSubSection(sec, quality, { totalAllowedPages, totalAllowedSections });
    if (isTranscript && !isEntityAnchored && !rAlias && bm25Val < 15.0) {
        mult *= computeDialogueRrfMultiplier(quality);
    }

    if (isBroadQuery) {
        const isDeep = isDeepNestedSubSection(sec, { totalAllowedPages, totalAllowedSections });
        const isLead = isEntityLeadSection(sec, { totalAllowedPages, totalAllowedSections });
        const isStub = isLowValueSubSectionStub(sec, quality, pageSectionCount);
        if (isDeep && !rAlias && bm25Val < 10.0 && cosVal < 0.55) {
            mult *= 0.74;
        } else if (isLead && !isStub) {
            mult *= 1.10;
        }
        if (totalAllowedPages > 6 && maxInDegree >= 3 && !isDeep && !isStub && inDegree > 0) {
            const logRatio = Math.min(1, Math.log1p(inDegree) / Math.log1p(maxInDegree));
            mult *= 1 + 0.32 * (logRatio * logRatio);
        }
    }

    return mult;
}

/**
 * Smooth soft-IDF damping factor based on matched-term corpus document frequency ratio.
 * Returns `1.0` at or below `knee`, decaying smoothly down to `floor` for ubiquitous hub terms.
 */
export function computeSoftDfDamping(df, totalDocs, { knee = 0.18, floor = 0.30 } = {}) {
    if (totalDocs <= 0 || df <= 2) return 1.0;
    const ratio = Math.min(1, df / totalDocs);
    if (ratio <= knee) return 1.0;
    const raw = Math.pow(Math.log(1 / ratio) / Math.log(1 / knee), 1.2);
    return Math.max(floor, Math.min(1.0, raw));
}

/**
 * Lazily computes matched-term page & section DF strictly over already-filtered
 * `allowedPages` and `allSections` (zero raw SQL, zero secret/disabled note leakage).
 * When `opts.dfSources` (snapshot DF indexes + per-source `allowedPageIds`) is supplied,
 * intersects snapshot inverted postings strictly with `allowedPageIds` for O(df) evaluation.
 */
export function createFilteredDfCounter(
    allowedPagesList,
    getPageKey,
    getPageObj,
    sectionsByPageMap,
    getSectionObj,
    opts = null,
) {
    const dfSources = Array.isArray(opts?.dfSources) && opts.dfSources.length > 0
        ? opts.dfSources
        : null;
    const cache = new Map();

    if (dfSources) {
        const totalAllowedPages = Number.isFinite(Number(opts.totalAllowedPages))
            ? Number(opts.totalAllowedPages)
            : (Array.isArray(allowedPagesList) && allowedPagesList.length > 0
                ? allowedPagesList.length
                : dfSources.reduce((sum, src) => sum + (src?.allowedPageIds?.size ?? 0), 0));
        const totalAllowedSections = Number.isFinite(Number(opts.totalAllowedSections))
            ? Number(opts.totalAllowedSections)
            : dfSources.reduce((sum, src) => {
                if (!src?.snap || !src.allowedPageIds) return sum;
                let tierCount = 0;
                for (const pid of src.allowedPageIds) {
                    tierCount += (src.snap.sectionsByPage.get(pid)?.length ?? 0);
                }
                return sum + tierCount;
            }, 0);
        let resolvedDfIndexes = null;
        let anySourceNonAscii = false;

        const ensureDfIndexes = () => {
            if (resolvedDfIndexes !== null) return;
            resolvedDfIndexes = [];
            for (let i = 0; i < dfSources.length; i++) {
                const src = dfSources[i];
                if (!src?.snap || !src.allowedPageIds || src.allowedPageIds.size === 0) continue;
                const dfIdx = src.snap.getDfIndex();
                if (dfIdx.corpusHasNonAscii) anySourceNonAscii = true;
                resolvedDfIndexes.push({ dfIdx, allowedPageIds: src.allowedPageIds });
            }
        };

        return term => {
            const raw = String(term ?? '');
            const termHasNonAsciiWord = NON_ASCII_RE.test(raw);
            const clean = termHasNonAsciiWord
                ? raw.normalize('NFC').trim().replace(/[’']/g, "'")
                : raw.trim().replace(/[’']/g, "'");
            const isUnspacedOrCjk = termHasNonAsciiWord && UNSPACED_OR_CJK_SCRIPT_RE.test(clean);
            const cleanLower = isUnspacedOrCjk ? clean.toLowerCase() : '';
            const cacheKey = isUnspacedOrCjk
                ? cleanLower
                : (clean.length === 3 ? `3:${clean}` : clean.toLowerCase());
            if (cache.has(cacheKey)) return cache.get(cacheKey);

            ensureDfIndexes();
            let pageDf = 0;
            let sectionDf = 0;
            if (isUnspacedOrCjk) {
                if (clean.length >= 2) {
                    const bigram = cleanLower.slice(0, 2);
                    for (let s = 0; s < resolvedDfIndexes.length; s++) {
                        const { dfIdx, allowedPageIds } = resolvedDfIndexes[s];
                        const unspaced = dfIdx.ensureUnspacedIndex();
                        const pList = unspaced.pageBigramPostings.get(bigram);
                        if (pList) {
                            for (let i = 0; i < pList.length; i++) {
                                const pIdx = pList[i];
                                if (allowedPageIds.has(dfIdx.pageIds[pIdx]) && unspaced.pageLower[pIdx].includes(cleanLower)) {
                                    pageDf += 1;
                                }
                            }
                        }
                        const sList = unspaced.secBigramPostings.get(bigram);
                        if (sList) {
                            for (let i = 0; i < sList.length; i++) {
                                const sIdx = sList[i];
                                if (allowedPageIds.has(dfIdx.secPageIds[sIdx]) && unspaced.secLower[sIdx].includes(cleanLower)) {
                                    sectionDf += 1;
                                }
                            }
                        }
                    }
                }
            } else {
                const re = buildGazetteerTermRegex(clean, {
                    asciiOnly: !termHasNonAsciiWord && !anySourceNonAscii,
                });
                if (re) {
                    const dfAnchor = extractDfAnchorGroups(clean);
                    for (let s = 0; s < resolvedDfIndexes.length; s++) {
                        const { dfIdx, allowedPageIds } = resolvedDfIndexes[s];
                        const counts = countDfInSnapshotIndex(dfIdx, allowedPageIds, dfAnchor, re);
                        pageDf += counts.pageDf;
                        sectionDf += counts.sectionDf;
                    }
                }
            }

            const res = {
                pageDf,
                sectionDf,
                pageDfRatio: totalAllowedPages > 0 ? pageDf / totalAllowedPages : 0,
                sectionDfRatio: totalAllowedSections > 0 ? sectionDf / totalAllowedSections : 0,
            };
            cache.set(cacheKey, res);
            return res;
        };
    }

    let pageTexts = null;
    let sectionTexts = null;
    let corpusHasNonAsciiWord = false;

    const ensureTexts = () => {
        if (pageTexts !== null) return;
        pageTexts = [];
        sectionTexts = [];
        for (const item of allowedPagesList) {
            const page = getPageObj(item);
            const pageKey = getPageKey(item);
            const secs = sectionsByPageMap.get(pageKey) ?? [];
            const parts = [page.title, ...(page.aliases ?? [])];
            for (const s of secs) {
                const sec = getSectionObj(s);
                const rawSec = `${sec.heading_path ?? ''}\n${sec.raw_body ?? ''}`;
                const secNorm = NON_ASCII_RE.test(rawSec)
                    ? rawSec.normalize('NFC').replace(/[’']/g, "'")
                    : rawSec.replace(/[’']/g, "'");
                if (!corpusHasNonAsciiWord && NON_ASCII_RE.test(secNorm)) {
                    corpusHasNonAsciiWord = true;
                }
                sectionTexts.push(secNorm);
                parts.push(secNorm);
            }
            const joined = parts.join('\n');
            const pageNorm = NON_ASCII_RE.test(joined)
                ? joined.normalize('NFC').replace(/[’']/g, "'")
                : joined.replace(/[’']/g, "'");
            if (!corpusHasNonAsciiWord && NON_ASCII_RE.test(pageNorm)) {
                corpusHasNonAsciiWord = true;
            }
            pageTexts.push(pageNorm);
        }
    };

    let pageTextsLower = null;
    let sectionTextsLower = null;
    const ensureLowerTexts = () => {
        ensureTexts();
        if (pageTextsLower !== null) return;
        pageTextsLower = pageTexts.map(t => t.toLowerCase());
        sectionTextsLower = sectionTexts.map(t => t.toLowerCase());
    };

    return term => {
        const raw = String(term ?? '');
        const termHasNonAsciiWord = NON_ASCII_RE.test(raw);
        const clean = termHasNonAsciiWord
            ? raw.normalize('NFC').trim().replace(/[’']/g, "'")
            : raw.trim().replace(/[’']/g, "'");
        const isUnspacedOrCjk = termHasNonAsciiWord && UNSPACED_OR_CJK_SCRIPT_RE.test(clean);
        const cleanLower = isUnspacedOrCjk ? clean.toLowerCase() : '';
        const cacheKey = isUnspacedOrCjk
            ? cleanLower
            : (clean.length === 3 ? `3:${clean}` : clean.toLowerCase());
        if (cache.has(cacheKey)) return cache.get(cacheKey);

        ensureTexts();
        let pageDf = 0;
        let sectionDf = 0;
        if (isUnspacedOrCjk) {
            if (clean.length >= 2) {
                ensureLowerTexts();
                for (let i = 0; i < pageTextsLower.length; i++) {
                    if (pageTextsLower[i].includes(cleanLower)) pageDf += 1;
                }
                for (let i = 0; i < sectionTextsLower.length; i++) {
                    if (sectionTextsLower[i].includes(cleanLower)) sectionDf += 1;
                }
            }
        } else {
            const re = buildGazetteerTermRegex(clean, {
                asciiOnly: !termHasNonAsciiWord && !corpusHasNonAsciiWord,
            });
            if (re) {
                for (let i = 0; i < pageTexts.length; i++) {
                    if (re.test(pageTexts[i])) pageDf += 1;
                }
                for (let i = 0; i < sectionTexts.length; i++) {
                    if (re.test(sectionTexts[i])) sectionDf += 1;
                }
            }
        }

        const res = {
            pageDf,
            sectionDf,
            pageDfRatio: pageTexts.length > 0 ? pageDf / pageTexts.length : 0,
            sectionDfRatio: sectionTexts.length > 0 ? sectionDf / sectionTexts.length : 0,
        };
        cache.set(cacheKey, res);
        return res;
    };
}

/**
 * Discounts deep sub-headings (e.g. walkthrough branches / repeated sub-lists)
 * relative to top-level page/compendium entity headings.
 */
export function getHeadingDepthMultiplier(headingPath, { totalAllowedPages, totalAllowedSections }) {
    const depth = String(headingPath ?? '').split(' > ').length;
    if (totalAllowedPages > 6) {
        if (depth >= 3) return 0.35;
        return 0.75;
    }
    if (totalAllowedSections >= 20) {
        if (depth >= 4) return 0.30;
        if (depth === 3) return 0.65;
        return 1.0;
    }
    return 1.0;
}

/**
 * Computes a candidate 1-hop neighbor page's best already-computed query-relevance score
 * across its allowed sections using raw dense cosine, FTS BM25, and damped Gazetteer boost.
 */
export function computeNeighborQueryScore(
    pageSecs,
    getSecId,
    {
        rawDenseScoreBySection,
        ftsScoreBySection,
        aliasBoostBySection,
        safeRrfK,
        direction = 'outgoing',
        getSecObj = s => s,
        sectionQualityById = null,
        isBroadQuery = false,
        totalAllowedPages = 0,
        totalAllowedSections = 0,
        inDegree = 0,
        maxInDegree = 0,
    },
) {
    let bestScore = 0;
    const pageSectionCount = pageSecs.length;
    for (const s of pageSecs) {
        const secId = getSecId(s);
        const secObj = getSecObj(s);
        const quality = sectionQualityById?.get(secId) ?? null;
        if (quality && isExcludedEmptyStub(quality, pageSectionCount)) continue;
        const rawDense = Math.max(0, rawDenseScoreBySection.get(secId) ?? 0);
        const fts = Math.max(0, ftsScoreBySection.get(secId) ?? 0);
        const aliasBoost = Math.max(0, aliasBoostBySection.get(secId) ?? 0);
        let secScore = (rawDense * 4.0) + Math.log1p(fts) + (aliasBoost * (safeRrfK + 1) * 1.5);
        if (quality && isLowValueSubSectionStub(secObj, quality, pageSectionCount)) {
            secScore *= 0.45;
        }
        if (quality && isDialogueTranscriptSubSection(secObj, quality, { totalAllowedPages, totalAllowedSections }) && aliasBoost <= 0 && fts < 15.0) {
            secScore *= 0.52;
        }
        if (isBroadQuery && isDeepNestedSubSection(secObj, { totalAllowedPages, totalAllowedSections }) && aliasBoost <= 0 && fts < 10.0) {
            secScore *= 0.72;
        }
        if (secScore > bestScore) bestScore = secScore;
    }
    const logHubRatio = (isBroadQuery && totalAllowedPages > 6 && maxInDegree >= 3 && inDegree > 0)
        ? Math.min(1, Math.log1p(inDegree) / Math.log1p(maxInDegree))
        : 0;
    const hubTieBreaker = 0.55 * (logHubRatio * logHubRatio);
    // Preserve explicit outgoing links over incidental incoming backlinks when query scores are nearly tied
    // (while still letting strongly matching incoming backlinks win).
    return bestScore + hubTieBreaker + (direction === 'outgoing' ? 0.35 : 0);
}

/**
 * Re-orders Pass 3 candidates (already filtered by `pass3RrfFloor`) with a gentle
 * submodular marginal-coverage bonus for query content terms not yet covered by
 * Pass 1 hits or Pass 2 neighbor summaries.
 */
export function orderPass3ByMarginalCoverage(pass3Candidates, alreadyRenderedText, contentTerms) {
    if (pass3Candidates.length <= 1 || !Array.isArray(contentTerms) || contentTerms.length === 0) {
        return pass3Candidates;
    }
    const coveredRaw = String(alreadyRenderedText ?? '').normalize('NFC').toLowerCase();
    const coveredStems = new Set(tokenizeForMatch(coveredRaw).map(normalizeStemToken));
    const coveredUnspaced = UNSPACED_SCRIPT_RE.test(coveredRaw)
        ? new Set(extractUnspacedFtsTokens(coveredRaw).map(t => t.token.toLowerCase()))
        : null;
    const uncoveredTerms = [];
    const seenUncovered = new Set();
    for (const term of contentTerms) {
        const isUnspaced = UNSPACED_SCRIPT_RE.test(term);
        const isCjk = UNSPACED_OR_CJK_SCRIPT_RE.test(term);
        const key = isCjk ? term : normalizeStemToken(term);
        if (!key || seenUncovered.has(key)) continue;
        const alreadyCovered = isUnspaced
            ? (Boolean(coveredUnspaced?.has(term)) || coveredRaw.includes(term))
            : (isCjk ? coveredRaw.includes(term) : coveredStems.has(key));
        if (!alreadyCovered) {
            seenUncovered.add(key);
            uncoveredTerms.push({ term, key, isCjk, isUnspaced });
        }
    }
    if (uncoveredTerms.length === 0) return pass3Candidates;

    return pass3Candidates
        .map(entry => {
            const { item } = entry;
            const text = `${item.page.title ?? ''} ${item.section.heading_path ?? ''} ${item.section.raw_body ?? ''}`
                .normalize('NFC')
                .toLowerCase();
            const stems = new Set(tokenizeForMatch(text).map(normalizeStemToken));
            const unspacedSet = UNSPACED_SCRIPT_RE.test(text)
                ? new Set(extractUnspacedFtsTokens(text).map(t => t.token.toLowerCase()))
                : null;
            let novelHits = 0;
            for (const u of uncoveredTerms) {
                if (u.isUnspaced
                    ? (Boolean(unspacedSet?.has(u.term)) || text.includes(u.term))
                    : (u.isCjk ? text.includes(u.term) : stems.has(u.key))) {
                    novelHits += 1;
                }
            }
            const marginalScore = item.rrfScore * (1 + Math.min(3, novelHits) * 0.22);
            return { ...entry, marginalScore };
        })
        .sort((a, b) =>
            (Math.abs(b.marginalScore - a.marginalScore) > 1e-6 ? b.marginalScore - a.marginalScore : 0) ||
            (a.idx - b.idx),
        );
}

/**
 * Render-time word/ellipsis cap for Pass 2 `### Connected Entities` neighbor snippets.
 * Leaves `pages.lead_summary` schema and `core/markdown-parser.mjs` untouched.
 */
export function trimNeighborSummarySnippet(summaryText, maxTokens = PASS2_SNIPPET_MAX_TOKENS) {
    const clean = String(summaryText ?? '').replace(/\s+/g, ' ').trim();
    if (!clean || estimateTokens(clean) <= maxTokens) return clean;
    const words = clean.split(' ');
    if (words.length > 1) {
        let lo = 1;
        let hi = words.length - 1;
        let best = '';
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const candidate = `${words.slice(0, mid).join(' ').replace(/[,;:\-–—]+$/, '')}...`;
            if (estimateTokens(candidate) <= maxTokens) {
                best = candidate;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (best) return best;
    }
    const codePoints = Array.from(clean);
    let lo = 1;
    let hi = codePoints.length;
    let best = '...';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = `${codePoints.slice(0, mid).join('').trimEnd()}...`;
        if (estimateTokens(candidate) <= maxTokens) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

function extractFieldUnspacedCounts(str, rawFieldTokens) {
    if (!str || !NON_ASCII_RE.test(str) || !UNSPACED_SCRIPT_RE.test(str)) {
        return { counts: null, mixedTokens: null, scripts: null, scriptTokens: null };
    }
    const counts = new Map();
    const mixedTokens = [];
    const scripts = new Set();
    const scriptTokens = new Map();
    const extracted = extractUnspacedFtsTokens(str);
    for (let i = 0; i < extracted.length; i++) {
        const item = extracted[i];
        const tok = item.token.toLowerCase();
        if (!tok) continue;
        counts.set(tok, (counts.get(tok) ?? 0) + 1);
        if (item.script === 'mixed_spaced' || item.script === 'han_num_bridge') {
            mixedTokens.push(tok);
        }
        if (item.script === 'han' || item.script === 'kata' || item.script === 'hira' || item.script === 'abugida') {
            scripts.add(item.script);
            let set = scriptTokens.get(item.script);
            if (!set) {
                set = new Set();
                scriptTokens.set(item.script, set);
            }
            set.add(tok);
        }
    }
    // Also retain raw unspaced runs present in the field so raw unspaced queries match 1-for-1.
    for (let i = 0; i < rawFieldTokens.length; i++) {
        const rawTok = rawFieldTokens[i];
        if (UNSPACED_SCRIPT_RE.test(rawTok) && !counts.has(rawTok)) {
            counts.set(rawTok, 1);
        }
    }
    return { counts, mixedTokens, scripts, scriptTokens };
}

export function buildSectionTokenEntry(page, sec, { enableUnspacedSegmentation = true } = {}) {
    const titleStr = String(page?.title ?? '');
    const aliasesStr = getFtsIndexableAliases(page).join(' ');
    const headingStr = String(sec.heading_path ?? '');
    const bodyStr = String(sec.raw_body ?? '');
    const rawTitleTokens = tokenizeForMatch(titleStr);
    const rawAliasTokens = tokenizeForMatch(aliasesStr);
    const rawHeadingTokens = tokenizeForMatch(headingStr);
    const rawBodyTokens = tokenizeForMatch(bodyStr);

    let titleUnspacedCounts = null;
    let aliasUnspacedCounts = null;
    let headingUnspacedCounts = null;
    let bodyUnspacedCounts = null;
    let allUnspacedTokenSet = null;
    let metadataUnspacedTokenSet = null;
    let unspacedScripts = null;
    let unspacedScriptTokens = null;

    if (enableUnspacedSegmentation) {
        const titleU = extractFieldUnspacedCounts(titleStr, rawTitleTokens);
        const aliasU = extractFieldUnspacedCounts(aliasesStr, rawAliasTokens);
        const headingU = extractFieldUnspacedCounts(headingStr, rawHeadingTokens);
        const bodyU = extractFieldUnspacedCounts(bodyStr, rawBodyTokens);

        titleUnspacedCounts = titleU.counts;
        aliasUnspacedCounts = aliasU.counts;
        headingUnspacedCounts = headingU.counts;
        bodyUnspacedCounts = bodyU.counts;

        if (titleU.mixedTokens?.length) rawTitleTokens.push(...titleU.mixedTokens);
        if (aliasU.mixedTokens?.length) rawAliasTokens.push(...aliasU.mixedTokens);
        if (headingU.mixedTokens?.length) rawHeadingTokens.push(...headingU.mixedTokens);
        if (bodyU.mixedTokens?.length) rawBodyTokens.push(...bodyU.mixedTokens);

        const fieldUList = [titleU, aliasU, headingU, bodyU];
        for (let f = 0; f < fieldUList.length; f++) {
            const fu = fieldUList[f];
            if (!fu.counts) continue;
            if (!allUnspacedTokenSet) allUnspacedTokenSet = new Set();
            for (const tok of fu.counts.keys()) {
                allUnspacedTokenSet.add(tok);
                if (f < 3) {
                    if (!metadataUnspacedTokenSet) metadataUnspacedTokenSet = new Set();
                    metadataUnspacedTokenSet.add(tok);
                }
            }
            if (fu.scripts) {
                if (!unspacedScripts) unspacedScripts = new Set();
                for (const sc of fu.scripts) unspacedScripts.add(sc);
            }
            if (fu.scriptTokens) {
                if (!unspacedScriptTokens) unspacedScriptTokens = new Map();
                for (const [sc, tokSet] of fu.scriptTokens.entries()) {
                    let dst = unspacedScriptTokens.get(sc);
                    if (!dst) {
                        dst = new Set();
                        unspacedScriptTokens.set(sc, dst);
                    }
                    for (const t of tokSet) dst.add(t);
                }
            }
        }
    }

    const titleTokens = rawTitleTokens.map(normalizeStemToken);
    const aliasTokens = rawAliasTokens.map(normalizeStemToken);
    const headingTokens = rawHeadingTokens.map(normalizeStemToken);
    const bodyTokens = rawBodyTokens.map(normalizeStemToken);
    const titleIsAscii = !NON_ASCII_RE.test(titleStr);
    const aliasesIsAscii = !NON_ASCII_RE.test(aliasesStr);
    const headingIsAscii = !NON_ASCII_RE.test(headingStr);
    const bodyIsAscii = !NON_ASCII_RE.test(bodyStr);
    const titleNorm = titleIsAscii ? titleStr.toLowerCase() : titleStr.normalize('NFC').toLowerCase();
    const aliasesNorm = aliasesIsAscii ? aliasesStr.toLowerCase() : aliasesStr.normalize('NFC').toLowerCase();
    const headingNorm = headingIsAscii ? headingStr.toLowerCase() : headingStr.normalize('NFC').toLowerCase();
    const bodyNorm = bodyIsAscii ? bodyStr.toLowerCase() : bodyStr.normalize('NFC').toLowerCase();
    return {
        page,
        sec,
        titleTokens,
        aliasTokens,
        headingTokens,
        bodyTokens,
        titleUnspacedCounts,
        aliasUnspacedCounts,
        headingUnspacedCounts,
        bodyUnspacedCounts,
        allUnspacedTokenSet,
        metadataUnspacedTokenSet,
        metadataStandaloneTerms: null,
        unspacedScripts,
        unspacedScriptTokens,
        titleNorm,
        aliasesNorm,
        headingNorm,
        bodyNorm,
        allRawTokenSet: new Set([...rawTitleTokens, ...rawAliasTokens, ...rawHeadingTokens, ...rawBodyTokens]),
        allStemSet: new Set([...titleTokens, ...aliasTokens, ...headingTokens, ...bodyTokens]),
        haystack: `${titleNorm} ${aliasesNorm} ${headingNorm} ${bodyNorm}`,
    };
}

function getMetadataStandaloneTerms(secEntry) {
    if (secEntry.metadataStandaloneTerms) return secEntry.metadataStandaloneTerms;
    const set = new Set();
    const rawTitleTokens = tokenizeForMatch(String(secEntry.page?.title ?? ''));
    if (rawTitleTokens.length === 1 && rawTitleTokens[0].length >= 3) {
        set.add(rawTitleTokens[0]);
        set.add(normalizeStemToken(rawTitleTokens[0]));
    }
    for (const aliasItem of getFtsIndexableAliases(secEntry.page)) {
        const aToks = tokenizeForMatch(aliasItem);
        if (aToks.length === 1 && aToks[0].length >= 3) {
            set.add(aToks[0]);
            set.add(normalizeStemToken(aToks[0]));
        }
    }
    const headingStr = String(secEntry.sec?.heading_path ?? '');
    const leafHeadingRaw = headingStr.includes(' > ') ? headingStr.split(' > ').pop() : headingStr;
    const leafHeadingToks = tokenizeForMatch(leafHeadingRaw ?? '');
    if (leafHeadingToks.length === 1 && leafHeadingToks[0].length >= 3) {
        set.add(leafHeadingToks[0]);
        set.add(normalizeStemToken(leafHeadingToks[0]));
    }
    secEntry.metadataStandaloneTerms = set;
    return set;
}

export function filterActiveTerms(terms, { isSmallCorpus = false } = {}) {
    return terms.filter(t => (
        (UNSPACED_OR_CJK_SCRIPT_RE.test(t) || t.length >= 2) &&
        !ENGLISH_STOPWORDS.has(t) &&
        (!isSmallCorpus || !SMALL_VAULT_CHITCHAT_TERMS.has(t))
    ));
}

function countNonOverlappingIntervals(intervals) {
    if (!intervals || intervals.length === 0) return 0;
    if (intervals.length === 1) return 1;
    const sorted = intervals.slice().sort((a, b) => (a.end - b.end) || (a.start - b.start));
    let count = 0;
    let lastEnd = -1;
    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i].start >= lastEnd) {
            count += 1;
            lastEnd = sorted[i].end;
        }
    }
    return count;
}

/**
 * Counts independent non-overlapping query content spans so overlapping unspaced n-grams
 * from one short phrase never inflate `needsPriorContext` or `contentMatchedTerms`.
 */
export function countNonOverlappingContentSpans(searchTerms) {
    const contentTerms = searchTerms?.contentTerms ?? [];
    if (contentTerms.length === 0) return 0;
    const metaMap = searchTerms?.unspacedTermMeta;
    if (!metaMap || metaMap.size === 0) return contentTerms.length;
    let spacedCount = 0;
    const intervals = [];
    for (let i = 0; i < contentTerms.length; i++) {
        const term = contentTerms[i];
        const meta = metaMap.get(term);
        if (meta && Array.isArray(meta.spans) && meta.spans.length > 0) {
            for (let s = 0; s < meta.spans.length; s++) {
                intervals.push(meta.spans[s]);
            }
        } else {
            spacedCount += 1;
        }
    }
    return spacedCount + countNonOverlappingIntervals(intervals);
}

/**
 * Aggregates per-script section counts, per-token same-script document frequencies, and
 * metadata (title/alias/heading) unspaced tokens across allowed section entries so corpus-intrinsic
 * suppression targets only body-only ubiquitous grammatical n-grams and never shared topic titles.
 */
export function buildUnspacedScriptCorpusStats(sectionEntries) {
    const scriptSectionCounts = new Map();
    const scriptTokenDf = new Map();
    const metadataUnspacedTokenSet = new Set();
    for (const entry of sectionEntries) {
        if (!entry) continue;
        if (entry.metadataUnspacedTokenSet) {
            for (const tok of entry.metadataUnspacedTokenSet) {
                metadataUnspacedTokenSet.add(tok);
            }
        }
        if (!entry.unspacedScripts) continue;
        for (const sc of entry.unspacedScripts) {
            scriptSectionCounts.set(sc, (scriptSectionCounts.get(sc) ?? 0) + 1);
        }
        if (entry.unspacedScriptTokens) {
            for (const [sc, tokSet] of entry.unspacedScriptTokens.entries()) {
                for (const tok of tokSet) {
                    const key = `${sc}\0${tok}`;
                    scriptTokenDf.set(key, (scriptTokenDf.get(key) ?? 0) + 1);
                }
            }
        }
    }
    return { scriptSectionCounts, scriptTokenDf, metadataUnspacedTokenSet };
}

/**
 * Returns true iff the surviving content terms consist strictly of Hiragana terms
 * (with >= 1 Hiragana term and zero non-Hiragana terms or content code phrases).
 */
export function isPureHiraganaContentTerms(contentTerms, contentExpressions, unspacedTermMeta) {
    if (!unspacedTermMeta || unspacedTermMeta.size === 0 || !Array.isArray(contentTerms) || contentTerms.length === 0) {
        return false;
    }
    if (Array.isArray(contentExpressions) && contentExpressions.length > contentTerms.length) {
        return false;
    }
    let hasHira = false;
    for (let i = 0; i < contentTerms.length; i++) {
        const meta = unspacedTermMeta.get(contentTerms[i]);
        if (meta && meta.script === 'hira') {
            hasHira = true;
        } else {
            return false;
        }
    }
    return hasHira;
}

/**
 * Filters body-only corpus-ubiquitous unspaced n-grams (appearing in >= 60% of same-script sections
 * when >= 4 same-script sections exist, or 100% when >= 3 same-script sections exist, while exempting
 * tokens present in any section's title/aliases/heading metadata) out of `contentTerms` &
 * `contentExpressions` BEFORE content-BM25 & damped FTS5 scoring.
 */
export function filterScriptUbiquitousUnspacedTerms({
    contentTerms = [],
    contentExpressions = [],
    unspacedTermMeta = null,
    corpusStats = null,
}) {
    if (!unspacedTermMeta || unspacedTermMeta.size === 0 || !corpusStats || contentTerms.length === 0) {
        return { contentTerms, contentExpressions, droppedTerms: new Set() };
    }
    const droppedTerms = new Set();
    const keptTerms = [];
    for (let i = 0; i < contentTerms.length; i++) {
        const term = contentTerms[i];
        const meta = unspacedTermMeta.get(term);
        if (meta && meta.isUnspacedNgram && !corpusStats.metadataUnspacedTokenSet?.has(term)) {
            const sameScriptSections = corpusStats.scriptSectionCounts.get(meta.script) ?? 0;
            const scriptDf = corpusStats.scriptTokenDf.get(`${meta.script}\0${term}`) ?? 0;
            if (
                (sameScriptSections >= 4 && scriptDf / sameScriptSections >= 0.60)
                || (sameScriptSections >= 3 && scriptDf === sameScriptSections)
            ) {
                droppedTerms.add(term);
                continue;
            }
        }
        keptTerms.push(term);
    }
    if (droppedTerms.size === 0) {
        return { contentTerms, contentExpressions, droppedTerms };
    }
    const droppedExprs = new Set([...droppedTerms].map(t => `"${t}"`));
    const keptExprs = contentExpressions.filter(e => !droppedExprs.has(e));
    return {
        contentTerms: keptTerms,
        contentExpressions: keptExprs,
        droppedTerms,
    };
}

/**
 * Evaluates matched content terms for a section and returns both the matched term list
 * and the non-overlapping matched span count (preventing overlapping unspaced n-grams
 * from a single accidental match from double-counting).
 */
export function collectMatchedContentTerms(
    terms,
    page,
    sec,
    {
        isSmallCorpus = false,
        tokenEntry = null,
        enableUnspacedSegmentation = true,
        unspacedTermMeta = null,
    } = {},
) {
    const activeTerms = filterActiveTerms(terms, { isSmallCorpus });
    if (activeTerms.length === 0) {
        return { matchedTerms: [], matchedSpanCount: 0, entry: tokenEntry };
    }
    const entry = tokenEntry ?? buildSectionTokenEntry(page, sec, { enableUnspacedSegmentation });
    const hasUnspacedMeta = Boolean(unspacedTermMeta && unspacedTermMeta.size > 0);
    const matchedTerms = [];

    // Fast-path for spaced-only queries: zero interval array allocations or sorting.
    if (!hasUnspacedMeta) {
        for (let i = 0; i < activeTerms.length; i++) {
            const term = activeTerms[i];
            let isMatch = false;
            if (!NON_ASCII_RE.test(term) && !term.includes(' ')) {
                const stem = normalizeStemToken(term);
                isMatch = entry.allStemSet.has(stem) || entry.allRawTokenSet.has(term);
            } else if (enableUnspacedSegmentation && UNSPACED_SCRIPT_RE.test(term)) {
                isMatch = Boolean(entry.allUnspacedTokenSet?.has(term));
            } else if (UNSPACED_OR_CJK_SCRIPT_RE.test(term) || /\s/.test(term)) {
                isMatch = entry.haystack.includes(term);
            } else {
                const stem = normalizeStemToken(term);
                isMatch = entry.allStemSet.has(stem) || entry.allRawTokenSet.has(term);
            }
            if (isMatch) matchedTerms.push(term);
        }
        return { matchedTerms, matchedSpanCount: matchedTerms.length, entry };
    }

    let spacedMatchedCount = 0;
    const matchedIntervals = [];

    for (let i = 0; i < activeTerms.length; i++) {
        const term = activeTerms[i];
        const meta = unspacedTermMeta.get(term) ?? null;
        let isMatch = false;
        if (enableUnspacedSegmentation && meta) {
            isMatch = Boolean(
                entry.allUnspacedTokenSet?.has(term)
                || entry.allRawTokenSet.has(term)
                || entry.allStemSet.has(normalizeStemToken(term)),
            );
        } else if (enableUnspacedSegmentation && UNSPACED_SCRIPT_RE.test(term)) {
            isMatch = Boolean(entry.allUnspacedTokenSet?.has(term));
        } else if (UNSPACED_OR_CJK_SCRIPT_RE.test(term) || /\s/.test(term)) {
            isMatch = entry.haystack.includes(term);
        } else {
            const stem = normalizeStemToken(term);
            isMatch = entry.allStemSet.has(stem) || entry.allRawTokenSet.has(term);
        }
        if (!isMatch) continue;
        matchedTerms.push(term);
        if (meta && Array.isArray(meta.spans) && meta.spans.length > 0) {
            for (let s = 0; s < meta.spans.length; s++) {
                matchedIntervals.push(meta.spans[s]);
            }
        } else {
            spacedMatchedCount += 1;
        }
    }

    const matchedSpanCount = spacedMatchedCount + countNonOverlappingIntervals(matchedIntervals);
    return { matchedTerms, matchedSpanCount, entry };
}

export function countTermMatches(terms, page, sec, options = {}) {
    return collectMatchedContentTerms(terms, page, sec, options).matchedSpanCount;
}

/**
 * Blocks uncorroborated body-only pure-Latin lexical gate openings driven solely by
 * short (`<= 3`-char) non-digit function words (e.g., Spanish `"la"`+`"que"` / `"de"`+`"una"`,
 * German `"der"`+`"ein"`), while exempting metadata matches, non-Latin scripts, `>= 4`-char
 * content words, and digit-containing codes (e.g., `"7b"`, `"v2"`, `"3e"`).
 */
export function passesLatinBodyOnlyLexicalFloor({ matchedTerms, secEntry, unspacedTermMeta = null }) {
    if (!Array.isArray(matchedTerms) || matchedTerms.length === 0 || !secEntry) return false;
    const standaloneSet = getMetadataStandaloneTerms(secEntry);
    for (let i = 0; i < matchedTerms.length; i++) {
        const term = matchedTerms[i];
        const stem = normalizeStemToken(term);
        if (standaloneSet.has(term) || standaloneSet.has(stem)) {
            return true;
        }
    }
    for (let i = 0; i < matchedTerms.length; i++) {
        const term = matchedTerms[i];
        if (
            !LATIN_SCRIPT_RE.test(term)
            || UNSPACED_OR_CJK_SCRIPT_RE.test(term)
            || unspacedTermMeta?.get(term)?.isUnspacedNgram
        ) {
            return true;
        }
    }
    return matchedTerms.some(term => term.length >= 4 || /\p{N}/u.test(term));
}

function countOccurrencesInField(tokens, normText, unspacedCounts, term, termStem, { isCjk, isUnspacedToken }) {
    if (isUnspacedToken) {
        return unspacedCounts?.get(term) ?? 0;
    }
    if (isCjk) {
        if (!normText || !term) return 0;
        let count = 0;
        let pos = 0;
        while (true) {
            const idx = normText.indexOf(term, pos);
            if (idx === -1) break;
            count += 1;
            pos = idx + term.length;
        }
        return count;
    }
    let count = 0;
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === termStem) count += 1;
    }
    return count;
}

export function computeSmallVaultBm25Plus({
    activeTerms,
    candidateEntry,
    corpusEntries,
    avgBodyLen,
    enableUnspacedSegmentation = true,
    unspacedTermMeta = null,
    corpusStats = null,
}) {
    const N = corpusEntries.length;
    if (N <= 0 || activeTerms.length === 0 || !candidateEntry) return 0;
    const k1 = 1.2;
    const b = 0.75;
    const delta = 0.8;
    const safeAvgBodyLen = Math.max(1, avgBodyLen);
    const bodyLen = candidateEntry.bodyTokens.length;
    let totalScore = 0;

    for (const term of activeTerms) {
        const meta = unspacedTermMeta?.get(term) ?? null;
        const isUnspacedToken = Boolean(
            enableUnspacedSegmentation && (
                (meta && meta.script !== 'mixed_spaced')
                || UNSPACED_SCRIPT_RE.test(term)
            ),
        );
        const isCjk = UNSPACED_OR_CJK_SCRIPT_RE.test(term);
        const termStem = (isCjk || isUnspacedToken) ? term : normalizeStemToken(term);
        const matchOpts = { isCjk, isUnspacedToken };

        let df = 0;
        for (const entry of corpusEntries) {
            const hit =
                countOccurrencesInField(entry.titleTokens, entry.titleNorm, entry.titleUnspacedCounts, term, termStem, matchOpts) > 0 ||
                countOccurrencesInField(entry.aliasTokens, entry.aliasesNorm, entry.aliasUnspacedCounts, term, termStem, matchOpts) > 0 ||
                countOccurrencesInField(entry.headingTokens, entry.headingNorm, entry.headingUnspacedCounts, term, termStem, matchOpts) > 0 ||
                countOccurrencesInField(entry.bodyTokens, entry.bodyNorm, entry.bodyUnspacedCounts, term, termStem, matchOpts) > 0;
            if (hit) df += 1;
        }
        if (df === 0) continue;

        const cTitle = countOccurrencesInField(candidateEntry.titleTokens, candidateEntry.titleNorm, candidateEntry.titleUnspacedCounts, term, termStem, matchOpts);
        const cAliases = countOccurrencesInField(candidateEntry.aliasTokens, candidateEntry.aliasesNorm, candidateEntry.aliasUnspacedCounts, term, termStem, matchOpts);
        const cHeading = countOccurrencesInField(candidateEntry.headingTokens, candidateEntry.headingNorm, candidateEntry.headingUnspacedCounts, term, termStem, matchOpts);
        const cBody = countOccurrencesInField(candidateEntry.bodyTokens, candidateEntry.bodyNorm, candidateEntry.bodyUnspacedCounts, term, termStem, matchOpts);

        const isUnspacedNgram = Boolean(meta?.isUnspacedNgram);
        if (
            isUnspacedNgram
            && corpusStats
            && meta?.script
            && cTitle === 0 && cAliases === 0 && cHeading === 0
            && !corpusStats.metadataUnspacedTokenSet?.has(term)
        ) {
            const sameScriptSections = corpusStats.scriptSectionCounts.get(meta.script) ?? 0;
            const scriptDf = corpusStats.scriptTokenDf.get(`${meta.script}\0${term}`) ?? 0;
            if (sameScriptSections >= 3 && scriptDf === sameScriptSections) {
                continue;
            }
        }

        const effN = (df < N || N === 1) ? Math.max(N, 24) : N;
        const idf = Math.max(1.4, 1.6 * Math.log(1 + (effN + 0.5) / (df + 0.5)));
        const bm25Body = cBody > 0
            ? (((k1 + 1) * cBody) / (k1 * (1 - b + b * (bodyLen / safeAvgBodyLen)) + cBody) + delta)
            : 0;
        const tfWeighted =
            6.0 * Math.min(2, cTitle) +
            5.0 * Math.min(2, cAliases) +
            2.5 * Math.min(2, cHeading) +
            1.0 * bm25Body;
        if (tfWeighted > 0) {
            const ngramScale = isUnspacedNgram
                ? ((meta?.script === 'abugida' || meta?.script === 'hira') ? 0.35 : 0.70)
                : 1.0;
            totalScore += idf * tfWeighted * ngramScale;
        }
    }
    return totalScore;
}

const GAZETTEER_ASCII_RE_CACHE = new Map();
const GAZETTEER_UNICODE_RE_CACHE = new Map();
const GAZETTEER_GLOBAL_RE_CACHE = new Map();
const SECONDARY_ASCII_RE_CACHE = new Map();
const SECONDARY_UNICODE_RE_CACHE = new Map();
const KNOWER_TERM_RE_CACHE = new Map();
const REGEX_CACHE_LIMIT = 8192;
const REGEX_CACHE_EVICT_COUNT = Math.floor(REGEX_CACHE_LIMIT / 4);

function setBoundedCache(map, key, val) {
    if (map.size >= REGEX_CACHE_LIMIT) {
        let removed = 0;
        for (const oldKey of map.keys()) {
            map.delete(oldKey);
            removed += 1;
            if (removed >= REGEX_CACHE_EVICT_COUNT) break;
        }
    }
    map.set(key, val);
    return val;
}

function getTrailingAsciiWordVariants(lastWord) {
    const variants = new Set([lastWord]);
    const lw = lastWord.toLowerCase();
    // Singular -> Plural
    if (/[^aeiou]y$/i.test(lastWord)) {
        variants.add(`${lastWord.slice(0, -1)}ies`);
    } else if (/(?:ch|sh|x|z|ss)$/i.test(lastWord)) {
        variants.add(`${lastWord}es`);
    } else if (!/s$/i.test(lastWord)) {
        variants.add(`${lastWord}s`);
    }
    // Plural -> Singular
    if (lw.length >= 5 && lw.endsWith('ies')) {
        variants.add(`${lastWord.slice(0, -3)}y`);
    } else if (lw.length >= 6 && /(?:ch|sh|x|z|ss)es$/i.test(lw)) {
        variants.add(lastWord.slice(0, -2));
    } else if (lw.length >= 5 && lw.endsWith('s') && !/(?:ss|is|us|ous)$/i.test(lw)) {
        variants.add(lastWord.slice(0, -1));
    }
    return [...variants].sort((a, b) => b.length - a.length);
}

function buildGazetteerTermRegex(term, { asciiOnly = false } = {}) {
    const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean || (NON_ASCII_RE.test(clean) && UNSPACED_OR_CJK_SCRIPT_RE.test(clean))) {
        return null;
    }
    const useAscii = Boolean(asciiOnly && !NON_ASCII_RE.test(clean));
    const cache = useAscii ? GAZETTEER_ASCII_RE_CACHE : GAZETTEER_UNICODE_RE_CACHE;
    const cached = cache.get(clean);
    if (cached !== undefined) return cached;

    let compiled = null;
    if (SHORT_HASH_ENTITY_RE.test(clean)) {
        compiled = useAscii
            ? new RegExp(`(?<![A-Za-z0-9#])${escapeRegExp(clean)}(?:'s|')?(?![A-Za-z0-9#])`, 'i')
            : new RegExp(`(?<![\\p{L}\\p{M}\\p{N}#])${escapeRegExp(clean)}(?:'s|')?(?![\\p{L}\\p{M}\\p{N}#])`, 'iu');
        return setBoundedCache(cache, clean, compiled);
    }
    if (clean.length < 3) {
        return setBoundedCache(cache, clean, null);
    }
    const leftGuard = useAscii ? '(?<![A-Za-z0-9])' : '(?<![\\p{L}\\p{M}\\p{N}])';
    const rightGuard = clean.endsWith('#')
        ? (useAscii ? '(?![A-Za-z0-9#])' : '(?![\\p{L}\\p{M}\\p{N}#])')
        : (useAscii ? '(?![A-Za-z0-9])' : '(?![\\p{L}\\p{M}\\p{N}])');
    if (clean.length === 3) {
        compiled = new RegExp(`${leftGuard}${escapeRegExp(clean)}(?:'s)?${rightGuard}`, useAscii ? '' : 'u');
        return setBoundedCache(cache, clean, compiled);
    }
    const splitWord = splitTrailingAsciiWord(clean, 4);
    if (splitWord) {
        const { prefix, lastWord } = splitWord;
        const sortedVariants = getTrailingAsciiWordVariants(lastWord);
        compiled = new RegExp(
            `${leftGuard}${escapeRegExp(prefix)}(?:${sortedVariants.map(escapeRegExp).join('|')})(?:'s|')?${rightGuard}`,
            useAscii ? 'i' : 'iu',
        );
        return setBoundedCache(cache, clean, compiled);
    }
    compiled = new RegExp(`${leftGuard}${escapeRegExp(clean)}(?:'s|')?${rightGuard}`, useAscii ? 'i' : 'iu');
    return setBoundedCache(cache, clean, compiled);
}

function splitTrailingAsciiWord(str, minLen = 3) {
    let i = str.length;
    while (i > 0) {
        const code = str.charCodeAt(i - 1);
        const isAlpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
        if (!isAlpha) break;
        i -= 1;
    }
    if (str.length - i < minLen) return null;
    return { prefix: str.slice(0, i), lastWord: str.slice(i) };
}

const UNICODE_SINGLE_WORD_LETTERS_RE = /^[\p{L}\p{M}]+$/u;
const UNICODE_LOWER_LETTER_RE = /\p{Ll}/u;
const UNICODE_UPPER_LETTER_RE = /\p{Lu}/u;

/**
 * Computes lightweight per-text casing profile used to damp common-word single-word Title-Case
 * entity homonyms (e.g., lowercase verb "felt" vs entity "Felt") on mixed-case prose turns while
 * preserving all-lowercase, ALL-CAPS, non-bicameral, and short direct queries.
 */
export function analyzeQueryCasing(normalizedText) {
    const str = String(normalizedText ?? '');
    const charCount = str.length;
    if (charCount < GAZETTEER_HOMONYM_MIN_CHARS) {
        return { enforceTitleCaseHomonymGuard: false, charCount, wordCount: 0, hasLower: false, hasUpper: false };
    }
    const isAscii = !NON_ASCII_RE.test(str);
    const hasLower = isAscii ? /[a-z]/.test(str) : UNICODE_LOWER_LETTER_RE.test(str);
    const hasUpper = isAscii ? /[A-Z]/.test(str) : UNICODE_UPPER_LETTER_RE.test(str);
    if (!hasLower || !hasUpper) {
        return { enforceTitleCaseHomonymGuard: false, charCount, wordCount: 0, hasLower, hasUpper };
    }
    const wordMatches = str.trim().split(/\s+/).filter(Boolean);
    const wordCount = wordMatches.length;
    return {
        enforceTitleCaseHomonymGuard: wordCount >= GAZETTEER_HOMONYM_MIN_WORDS,
        charCount,
        wordCount,
        hasLower,
        hasUpper,
    };
}

function isSingleWordBicameralTitleCase(cleanTerm) {
    if (!cleanTerm || cleanTerm.length < 4) return false;
    if (!UNICODE_SINGLE_WORD_LETTERS_RE.test(cleanTerm)) return false;
    const cps = Array.from(cleanTerm);
    const first = cps[0];
    if (!first || first.toUpperCase() === first.toLowerCase() || first !== first.toUpperCase()) {
        return false;
    }
    const rest = cps.slice(1).join('');
    return rest.toLowerCase() === rest && rest !== rest.toUpperCase();
}

function startsWithUppercaseLetter(str) {
    if (!str) return false;
    const cp = str.codePointAt(0);
    if (cp === undefined) return false;
    const ch = String.fromCodePoint(cp);
    return ch.toUpperCase() !== ch.toLowerCase() && ch === ch.toUpperCase();
}

function hasCapitalizedGazetteerMatch(baseRe, normalizedQuery) {
    const flags = baseRe.flags.includes('g') ? baseRe.flags : `${baseRe.flags}g`;
    const localRe = new RegExp(baseRe.source, flags);
    for (const m of normalizedQuery.matchAll(localRe)) {
        if (startsWithUppercaseLetter(m[0])) return true;
    }
    return false;
}

export function matchesGazetteerTerm(term, normalizedQuery, options = null) {
    const raw = String(term ?? '');
    if (!raw) return false;
    const termIsAscii = !NON_ASCII_RE.test(raw);
    const clean = termIsAscii ? raw.trim().replace(/[’']/g, "'") : raw.normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean) return false;
    if (!termIsAscii && UNSPACED_OR_CJK_SCRIPT_RE.test(clean)) {
        return clean.length >= 2 && normalizedQuery.toLowerCase().includes(clean.toLowerCase());
    }
    if (clean.length < 3 && !SHORT_HASH_ENTITY_RE.test(clean)) return false;
    const asciiOnly = termIsAscii && !NON_ASCII_RE.test(normalizedQuery);
    const re = buildGazetteerTermRegex(clean, { asciiOnly });
    if (!re) return false;
    const casing = options?.queryCasing;
    if (casing?.enforceTitleCaseHomonymGuard && isSingleWordBicameralTitleCase(clean)) {
        return hasCapitalizedGazetteerMatch(re, normalizedQuery);
    }
    return re.test(normalizedQuery);
}

/**
 * Case-insensitive (`iu`) whole-token / unspaced-substring matcher for SillyTavern `keysecondary` /
 * `secondary_keys` compound trigger terms (supporting 2+ char ASCII tokens like `"hp"`/`"mp"`,
 * 3-char words like `"war"`/`"orc"` with singular/plural variants, 1+ char unspaced/CJK, and `#`-codes).
 */
export function matchesSecondaryKeyTerm(term, normalizedText) {
    const raw = String(term ?? '');
    if (!raw || !normalizedText) return false;
    const termIsAscii = !NON_ASCII_RE.test(raw);
    const clean = termIsAscii ? raw.trim().replace(/[’']/g, "'") : raw.normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean) return false;
    if (!termIsAscii && UNSPACED_OR_CJK_SCRIPT_RE.test(clean)) {
        return normalizedText.toLowerCase().includes(clean.toLowerCase());
    }
    const useAscii = termIsAscii && !NON_ASCII_RE.test(normalizedText);
    const cache = useAscii ? SECONDARY_ASCII_RE_CACHE : SECONDARY_UNICODE_RE_CACHE;
    let re = cache.get(clean);
    if (re === undefined) {
        if (SHORT_HASH_ENTITY_RE.test(clean)) {
            re = useAscii
                ? new RegExp(`(?<![A-Za-z0-9#])${escapeRegExp(clean)}(?:'s|')?(?![A-Za-z0-9#])`, 'i')
                : new RegExp(`(?<![\\p{L}\\p{M}\\p{N}#])${escapeRegExp(clean)}(?:'s|')?(?![\\p{L}\\p{M}\\p{N}#])`, 'iu');
        } else if (clean.length < 2) {
            if (/^\p{N}$/u.test(clean)) {
                re = useAscii
                    ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?![A-Za-z0-9])`)
                    : new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{M}\\p{N}])`, 'u');
            } else {
                re = null;
            }
        } else {
            const leftGuard = clean.startsWith('#')
                ? (useAscii ? '(?<![A-Za-z0-9#])' : '(?<![\\p{L}\\p{M}\\p{N}#])')
                : (useAscii ? '(?<![A-Za-z0-9])' : '(?<![\\p{L}\\p{M}\\p{N}])');
            const rightGuard = clean.endsWith('#')
                ? (useAscii ? '(?![A-Za-z0-9#])' : '(?![\\p{L}\\p{M}\\p{N}#])')
                : (useAscii ? '(?![A-Za-z0-9])' : '(?![\\p{L}\\p{M}\\p{N}])');
            const splitSec = splitTrailingAsciiWord(clean, 3);
            if (splitSec) {
                const { prefix, lastWord } = splitSec;
                const variants = new Set([lastWord]);
                const lw = lastWord.toLowerCase();
                if (/[^aeiou]y$/i.test(lastWord)) {
                    variants.add(`${lastWord.slice(0, -1)}ies`);
                } else if (/(?:ch|sh|x|z|ss)$/i.test(lastWord)) {
                    variants.add(`${lastWord}es`);
                } else if (!/s$/i.test(lastWord)) {
                    variants.add(`${lastWord}s`);
                }
                if (lw.length >= 5 && lw.endsWith('ies')) {
                    variants.add(`${lastWord.slice(0, -3)}y`);
                } else if (lw.length >= 5 && /(?:ch|sh|x|z|ss)es$/i.test(lw)) {
                    variants.add(lastWord.slice(0, -2));
                } else if (lw.length >= 4 && lw.endsWith('s') && !/(?:ss|is|us|ous)$/i.test(lw)) {
                    variants.add(lastWord.slice(0, -1));
                }
                const sortedVariants = [...variants].sort((a, b) => b.length - a.length);
                re = new RegExp(
                    `${leftGuard}${escapeRegExp(prefix)}(?:${sortedVariants.map(escapeRegExp).join('|')})(?:'s|')?${rightGuard}`,
                    useAscii ? 'i' : 'iu',
                );
            } else {
                re = new RegExp(`${leftGuard}${escapeRegExp(clean)}(?:'s|')?${rightGuard}`, useAscii ? 'i' : 'iu');
            }
        }
        setBoundedCache(cache, clean, re);
    }
    return re ? re.test(normalizedText) : false;
}

/**
 * Evaluates SillyTavern `selective` + `keysecondary` compound trigger logic:
 *   - `'and_any'` (`0`): true iff at least one secondary key matches `normalizedText`
 *   - `'not_all'` (`1`): true iff NOT every secondary key matches `normalizedText`
 *   - `'not_any'` (`2`): true iff NO secondary key matches `normalizedText`
 *   - `'and_all'` (`3`): true iff EVERY secondary key matches `normalizedText`
 *   - `'none'` / empty `secondaryKeys`: always true
 */
export function satisfiesSelectiveSecondaryGate(selectiveLogic, secondaryKeys, normalizedText) {
    if (!selectiveLogic || selectiveLogic === 'none' || !Array.isArray(secondaryKeys) || secondaryKeys.length === 0) {
        return true;
    }
    const text = String(normalizedText ?? '').normalize('NFC').replace(/[’']/g, "'");
    if (selectiveLogic === 'and_any') {
        return secondaryKeys.some(k => matchesSecondaryKeyTerm(k, text));
    }
    if (selectiveLogic === 'and_all') {
        return secondaryKeys.every(k => matchesSecondaryKeyTerm(k, text));
    }
    if (selectiveLogic === 'not_any') {
        return !secondaryKeys.some(k => matchesSecondaryKeyTerm(k, text));
    }
    if (selectiveLogic === 'not_all') {
        return !secondaryKeys.every(k => matchesSecondaryKeyTerm(k, text));
    }
    return true;
}

/**
 * Returns the rightmost match end-offset of `term` inside `normalizedText` (`-1` when absent),
 * ordering prior-turn Gazetteer candidates by most recent mention in `priorContextText`.
 */
export function findLastGazetteerMatchOffset(term, normalizedText, options = null) {
    const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean || !normalizedText) return -1;
    if (UNSPACED_OR_CJK_SCRIPT_RE.test(clean)) {
        if (clean.length < 2) return -1;
        const cleanLower = clean.toLowerCase();
        const idx = normalizedText.toLowerCase().lastIndexOf(cleanLower);
        return idx >= 0 ? idx + cleanLower.length : -1;
    }
    if (clean.length < 3 && !SHORT_HASH_ENTITY_RE.test(clean)) return -1;
    const baseRe = buildGazetteerTermRegex(clean);
    if (!baseRe) return -1;
    const requireCapitalized = Boolean(
        options?.queryCasing?.enforceTitleCaseHomonymGuard
        && isSingleWordBicameralTitleCase(clean),
    );
    const globalKey = `${baseRe.flags}\0${baseRe.source}`;
    let globalRe = GAZETTEER_GLOBAL_RE_CACHE.get(globalKey);
    if (globalRe === undefined) {
        const globalFlags = baseRe.flags.includes('g') ? baseRe.flags : `${baseRe.flags}g`;
        globalRe = setBoundedCache(GAZETTEER_GLOBAL_RE_CACHE, globalKey, new RegExp(baseRe.source, globalFlags));
    }
    globalRe.lastIndex = 0;
    let lastEnd = -1;
    for (const m of normalizedText.matchAll(globalRe)) {
        if (requireCapitalized && !startsWithUppercaseLetter(m[0])) continue;
        lastEnd = (m.index ?? 0) + m[0].length;
    }
    return lastEnd;
}

/**
 * Checks whether `rawLatestText` carries an unbound cross-turn anaphoric or cast-role reference
 * (avoiding locally-bound singular pronouns when a `character` entity was already named in `rawLatestText`,
 * and suppressing carryover when 2+ specific entities are already named in `rawLatestText`).
 */
export function hasUnboundCrossTurnReference(
    rawLatestText,
    { specificLatestGazetteerCount = 0, specificLatestCharCount = 0 } = {},
) {
    if (specificLatestGazetteerCount >= 2) return false;
    const text = String(rawLatestText ?? '').normalize('NFC').replace(/[’']/g, "'").trim();
    if (!text) return false;
    if (CROSS_TURN_PLURAL_OR_DEMONSTRATIVE_RE.test(text)) {
        return true;
    }
    if (specificLatestCharCount === 0 && CROSS_TURN_SINGULAR_PRONOUN_RE.test(text)) {
        return true;
    }
    if (specificLatestGazetteerCount === 0 && CROSS_TURN_DEFINITE_ROLE_RE.test(text)) {
        return true;
    }
    return false;
}

export function extractMeaningfulLeafHeading(headingPath, pageTitle) {
    const parts = String(headingPath ?? '').split(' > ');
    // Never treat headings nested inside navigation/index lists (e.g. `Related Quests > Faction`) as entity headings.
    for (let i = 1; i < parts.length - 1; i++) {
        const ancestor = stripHeadingWikilinks(parts[i]).normalize('NFC').replace(/[’']/g, "'").toLowerCase();
        if (NAVIGATION_LIST_HEADINGS.has(ancestor)) return null;
    }
    const leaf = stripHeadingWikilinks(parts[parts.length - 1] ?? '')
        .normalize('NFC')
        .replace(/[’']/g, "'")
        .trim();
    if (!leaf) return null;
    const leafLower = leaf.toLowerCase();
    const titleLower = String(pageTitle ?? '').normalize('NFC').replace(/[’']/g, "'").trim().toLowerCase();
    if (leafLower === titleLower) return null;
    if (GENERIC_STRUCTURAL_HEADINGS.has(leafLower)) return null;
    if (UNSPACED_OR_CJK_SCRIPT_RE.test(leaf) ? leaf.length < 2 : (leaf.length < 3 && !SHORT_HASH_ENTITY_RE.test(leaf))) return null;
    return leaf;
}

/**
 * Conservatively decomposes compact/medium multi-clause or compound-interrogative queries
 * (`72..380` chars) into at most `2` substantive, non-negated sub-clauses for single-RPC
 * `embedBatch` MaxSim ranking, returning `[]` on single-sentence/participial queries,
 * phatic turns, `needsPriorContext` follow-ups, contrastive/negated comparisons, or 200+-word blocks.
 */
export function extractQuerySubClauses(cleanQuery, { rawLatest = cleanQuery, needsPriorContext = false } = {}) {
    if (needsPriorContext) return [];
    const text = String(cleanQuery ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
    if (text.length < QUERY_SUBCLAUSE_MIN_CHARS || text.length > QUERY_SUBCLAUSE_MAX_CHARS) {
        return [];
    }
    if (isPhaticSmallTalkTurn(rawLatest) || QUERY_CONTRASTIVE_VETO_RE.test(text)) {
        return [];
    }

    const coarseSegments = text
        .split(/(?:[.!?？！。]+\s+|;\s+|\s+[—–]\s+)/u)
        .map(s => s.trim())
        .filter(Boolean);

    const fineSegments = [];
    for (const seg of coarseSegments) {
        if (QUERY_COMPOUND_INTERROGATIVE_SPLIT_RE.test(seg)) {
            const parts = seg.split(QUERY_COMPOUND_INTERROGATIVE_SPLIT_RE).map(p => p.trim()).filter(Boolean);
            if (parts.length >= 2) {
                // Distribute any shared leading scene/topic prefix (`Prefix, Q1 and Q2` -> `Prefix, Q1` + `Prefix, Q2`)
                // when `Q1` begins after a comma before an interrogative word so `Q2` retains full topic grounding.
                const leadPrefixMatch = parts[0].match(/^(.{20,220}?),\s+(?=(?:what|who|whom|whose|where|when|why|how|which)\b)/i);
                const sharedPrefix = leadPrefixMatch ? leadPrefixMatch[1].trim() : '';
                const firstQuestionBody = sharedPrefix
                    ? parts[0].slice(leadPrefixMatch[0].length).trim()
                    : parts[0];
                // Do not split 3+-part serial question lists (`Q1, Q2, and Q3`) into an unbalanced `[Q1+Q2, Q3]` pair.
                if (parts.length === 2 && /,\s+(?:what|who|whom|whose|where|when|why|how|which)\b/i.test(firstQuestionBody)) {
                    fineSegments.push(seg);
                    continue;
                }
                fineSegments.push(parts[0]);
                for (let pIdx = 1; pIdx < parts.length; pIdx++) {
                    const tailPart = parts[pIdx];
                    if (sharedPrefix && !QUERY_ANAPHORIC_SUBCLAUSE_RE.test(tailPart)) {
                        fineSegments.push(`${sharedPrefix}, ${tailPart}`);
                    } else {
                        fineSegments.push(tailPart);
                    }
                }
                continue;
            }
        }
        fineSegments.push(seg);
    }

    if (fineSegments.length < 2) return [];

    const validSpans = [];
    for (let idx = 0; idx < fineSegments.length; idx++) {
        const seg = fineSegments[idx];
        const strippedLead = seg.replace(/^["“'‘(*_\s]+/, '').trim();
        if (strippedLead.length < QUERY_SUBCLAUSE_MIN_SPAN_CHARS) continue;
        if (QUERY_NEGATION_LEAD_RE.test(strippedLead)) return [];
        // Non-initial sub-clauses must be coreferentially self-contained (free of unbound 3rd-person anaphora).
        if (idx > 0 && QUERY_ANAPHORIC_SUBCLAUSE_RE.test(strippedLead)) return [];
        const subTerms = extractSearchTerms(strippedLead, 32);
        if (countNonOverlappingContentSpans(subTerms) < QUERY_SUBCLAUSE_MIN_CONTENT_TERMS) return [];
        validSpans.push(strippedLead);
    }

    if (validSpans.length < 2) return [];
    if (validSpans.length <= MAX_QUERY_SUBCLAUSES) {
        return validSpans;
    }
    const tailMerged = validSpans.slice(1).join(' ');
    if (QUERY_ANAPHORIC_SUBCLAUSE_RE.test(tailMerged)) return [];
    return [
        validSpans[0],
        tailMerged,
    ];
}

/**
 * Signal-B (FTS5)-only pre-dense gate deciding whether a multi-clause query genuinely needs
 * `embedBatch([cleanQuery, ...subClauses])` or can safely use a single `embedText(cleanQuery)` call.
 * Always keeps `embedBatch` on explicit multi-interrogatives or whenever any clause lacks
 * `>= QUERY_SUBCLAUSE_SKIP_MIN_CLAUSE_TERMS` lexical grounding across the top corroborated FTS5 sections.
 */
export function shouldUseSubClauseEmbedding({
    cleanQuery,
    rawLatest = cleanQuery,
    needsPriorContext = false,
    precomputedSubClauses = null,
    corroboratedSections = [],
} = {}) {
    const subClauses = Array.isArray(precomputedSubClauses)
        ? precomputedSubClauses
        : extractQuerySubClauses(cleanQuery, { rawLatest, needsPriorContext });
    if (subClauses.length < 2) return false;

    const queryStr = String(cleanQuery ?? '');
    if (
        QUERY_COMPOUND_INTERROGATIVE_SPLIT_RE.test(queryStr)
        || (queryStr.match(/[?？]+/gu) ?? []).length >= 2
    ) {
        return true;
    }

    if (!Array.isArray(corroboratedSections) || corroboratedSections.length === 0) {
        return true;
    }

    const qualifying = [];
    let hasStrongLead = false;
    for (const entry of corroboratedSections) {
        if (!entry || !entry.page || !entry.sec) continue;
        const bm25 = Number(entry.contentBm25) || 0;
        const matched = Number(entry.matchedTerms) || 0;
        if (bm25 < QUERY_SUBCLAUSE_SKIP_MIN_SECTION_BM25 || matched < QUERY_SUBCLAUSE_SKIP_MIN_CLAUSE_TERMS) {
            continue;
        }
        if (bm25 >= QUERY_SUBCLAUSE_SKIP_MIN_LEAD_BM25) {
            hasStrongLead = true;
        }
        qualifying.push(entry);
    }
    if (!hasStrongLead || qualifying.length === 0) {
        return true;
    }

    qualifying.sort((a, b) =>
        ((Number(b.contentBm25) || 0) - (Number(a.contentBm25) || 0))
        || ((a.sec.section_ord ?? 0) - (b.sec.section_ord ?? 0))
        || String(a.page.pageId ?? '').localeCompare(String(b.page.pageId ?? '')),
    );
    const capped = qualifying.slice(0, QUERY_SUBCLAUSE_SKIP_MAX_CANDIDATE_SECTIONS);
    const prepared = capped.map(entry => ({
        entry,
        tokenEntry: buildSectionTokenEntry(entry.page, entry.sec),
    }));

    for (let cIdx = 0; cIdx < subClauses.length; cIdx++) {
        const { contentTerms, unspacedTermMeta } = extractSearchTerms(subClauses[cIdx], 32);
        let clauseGrounded = false;
        for (let sIdx = 0; sIdx < prepared.length; sIdx++) {
            const { entry, tokenEntry } = prepared[sIdx];
            if (countTermMatches(contentTerms, entry.page, entry.sec, { isSmallCorpus: true, tokenEntry, unspacedTermMeta }) >= QUERY_SUBCLAUSE_SKIP_MIN_CLAUSE_TERMS) {
                clauseGrounded = true;
                break;
            }
        }
        if (!clauseGrounded) {
            return true;
        }
    }

    return false;
}

function takeCodePointBoundaryPrefix(str, maxChars, maxEstTokens) {
    const cps = Array.from(str);
    let end = Math.min(cps.length, maxChars);
    let slice = cps.slice(0, end).join('');
    while (end > 64 && estimateTokens(slice) > maxEstTokens) {
        end = Math.max(64, Math.floor(end * 0.8));
        slice = cps.slice(0, end).join('');
    }
    if (end < cps.length) {
        const minSentenceCut = Math.floor(slice.length * 0.70);
        let bestCut = -1;
        for (let i = slice.length - 1; i >= minSentenceCut; i--) {
            const ch = slice[i];
            if (ch === '\n' || ch === '.' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？') {
                bestCut = i + 1;
                break;
            }
        }
        if (bestCut < 0) {
            const minWsCut = Math.floor(slice.length * 0.75);
            for (let i = slice.length - 1; i >= minWsCut; i--) {
                if (/\s/.test(slice[i])) {
                    bestCut = i;
                    break;
                }
            }
        }
        if (bestCut > 0) slice = slice.slice(0, bestCut);
    }
    return slice.trim();
}

function takeCodePointBoundarySuffix(str, maxChars, maxEstTokens) {
    const cps = Array.from(str);
    let len = Math.min(cps.length, maxChars);
    let slice = cps.slice(cps.length - len).join('');
    while (len > 64 && estimateTokens(slice) > maxEstTokens) {
        len = Math.max(64, Math.floor(len * 0.8));
        slice = cps.slice(cps.length - len).join('');
    }
    if (len < cps.length) {
        const maxSentenceCut = Math.floor(slice.length * 0.30);
        let bestCut = -1;
        for (let i = 0; i <= maxSentenceCut; i++) {
            const ch = slice[i];
            if (ch === '\n' || ch === '.' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？') {
                bestCut = i + 1;
                break;
            }
        }
        if (bestCut < 0) {
            const maxWsCut = Math.floor(slice.length * 0.25);
            for (let i = 0; i <= maxWsCut; i++) {
                if (/\s/.test(slice[i])) {
                    bestCut = i + 1;
                    break;
                }
            }
        }
        if (bestCut > 0 && bestCut < slice.length) slice = slice.slice(bestCut);
    }
    return slice.trim();
}

/**
 * Splits a high-verbosity query (`> LONG_QUERY_WINDOW_MIN_CHARS`) into `[tailWindow, headWindow]`
 * on sentence/whitespace/code-point boundaries, bounding each window in both chars and
 * `estimateTokens` (safe for CJK and surrogate pairs) so total embedded tokens stay within
 * Kestrel `nCtx = 1024` without silent tail truncation.
 */
export function extractLongTurnQueryWindows(cleanQuery) {
    const text = String(cleanQuery ?? '').trim();
    if (text.length <= LONG_QUERY_WINDOW_MIN_CHARS) return [];
    const tailWindow = takeCodePointBoundarySuffix(text, LONG_QUERY_WINDOW_MAX_CHARS, LONG_QUERY_WINDOW_MAX_EST_TOKENS);
    const headWindow = takeCodePointBoundaryPrefix(text, LONG_QUERY_WINDOW_MAX_CHARS, LONG_QUERY_WINDOW_MAX_EST_TOKENS);
    if (!tailWindow || !headWindow || tailWindow === headWindow) return [];
    return [tailWindow, headWindow];
}

function l2NormalizeVector(vec) {
    if (!vec || typeof vec.length !== 'number' || vec.length === 0) return null;
    let sumSq = 0;
    for (let i = 0; i < vec.length; i++) {
        const v = Number(vec[i]);
        if (!Number.isFinite(v)) return null;
        sumSq += v * v;
    }
    if (sumSq <= 1e-12) return null;
    const inv = 1 / Math.sqrt(sumSq);
    const out = new Float32Array(vec.length);
    for (let i = 0; i < vec.length; i++) {
        out[i] = vec[i] * inv;
    }
    return out;
}

function meanNormalizeVectors(vecs) {
    const valid = [];
    for (let i = 0; i < vecs.length; i++) {
        const norm = l2NormalizeVector(vecs[i]);
        if (norm) valid.push(norm);
    }
    if (valid.length === 0) return { queryVec: null, clauseVecs: [] };
    if (valid.length === 1) return { queryVec: valid[0], clauseVecs: [] };
    const dims = valid[0].length;
    if (valid.some(v => v.length !== dims)) return { queryVec: valid[0], clauseVecs: [] };
    const sum = new Float32Array(dims);
    for (let j = 0; j < valid.length; j++) {
        const v = valid[j];
        for (let i = 0; i < dims; i++) sum[i] += v[i];
    }
    const meanNorm = l2NormalizeVector(sum);
    if (!meanNorm) return { queryVec: valid[0], clauseVecs: [] };
    return { queryVec: meanNorm, clauseVecs: valid };
}

const QUERY_CODE_TOKEN_RE = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*(?:_|[0-9]))[A-Za-z0-9][A-Za-z0-9_-]{2,63}(?![A-Za-z0-9_-])/g;
const ORDINAL_OR_UNIT_TOKEN_RE = /^(?:\d+(?:st|nd|rd|th|s|am|pm|px|em|rem|ms|mb|gb|kb|tb|kg|lb|lbs|cm|mm|km|hr|hrs|min|mins|sec|secs|fps|hz|khz|mhz|ghz))$/i;

/**
 * Checks lazily whether any exact code/identifier token (underscore- or digit-bearing ASCII
 * identifier such as `ERR_SQLITE_ERROR`, `XP-42`, `ZIRCON_SIGNAL_44`, excluding ordinals/units
 * and plain hyphenated prose) from `cleanQuery` appears whole-token inside an already-allowed
 * candidate section's `raw_body`.
 */
export function hasMatchedCodeIdentifierInSections(cleanQuery, sectionIds, getRawBody) {
    const queryStr = String(cleanQuery ?? '');
    if (!queryStr || (!queryStr.includes('_') && !/[0-9]/.test(queryStr))) return false;
    const seen = new Set();
    for (const m of queryStr.matchAll(QUERY_CODE_TOKEN_RE)) {
        const tok = m[0];
        if (ORDINAL_OR_UNIT_TOKEN_RE.test(tok)) continue;
        const lower = tok.toLowerCase();
        if (seen.has(lower)) seen.delete(lower);
        seen.add(lower);
    }
    if (seen.size === 0) return false;
    const tokens = Array.from(seen).slice(-128).reverse();
    const compiled = tokens.map(tok => ({
        lower: tok,
        re: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(tok)}(?![A-Za-z0-9_-])`, 'i'),
    }));
    for (const secId of sectionIds) {
        const rawBody = String(getRawBody(secId) ?? '');
        if (!rawBody) continue;
        const bodyLower = rawBody.toLowerCase();
        for (let i = 0; i < compiled.length; i++) {
            const entry = compiled[i];
            if (bodyLower.includes(entry.lower) && entry.re.test(rawBody)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Shared Zero-Noise Chitchat Gate keeping short/focused queries unchanged while scaling the
 * un-corroborated lexical-only fallback (`gazetteerHits === 0 && (isLexicalMode || topCosine < 0.10)`)
 * smoothly by `contentTermCount` past `ZERO_NOISE_BM25_BASE_TERM_COUNT` to suppress long-turn
 * birthday-paradox collisions on everyday prose (while capping BM25 floor on `isSmallCorpus` and
 * admitting exact matched code/identifier tokens via `hasMatchedCodeIdentifier`).
 */
export function passesZeroNoiseGate({
    isPhaticTurn = false,
    isPureHiraganaTurn = false,
    isLexicalMode = false,
    isSmallCorpus = false,
    totalGazetteerHits = 0,
    topCosine = 0,
    topContentBm25 = 0,
    topSectionContentMatchedTerms = 0,
    hasCorroboratedSection = false,
    hasCorroboratedPureHiraganaSection = false,
    hasMatchedCodeIdentifier = false,
    contentTermCount = 0,
} = {}) {
    if (isPhaticTurn) {
        return isLexicalMode
            ? (topSectionContentMatchedTerms >= 3 && topContentBm25 >= 12.0)
            : (topCosine >= 0.44 || (topSectionContentMatchedTerms >= 3 && topContentBm25 >= 12.0));
    }
    if (isPureHiraganaTurn) {
        return isLexicalMode
            ? (topSectionContentMatchedTerms >= 3 && topContentBm25 >= 6.0)
            : (
                topCosine >= 0.36 ||
                hasCorroboratedPureHiraganaSection ||
                (topSectionContentMatchedTerms >= 3 && topContentBm25 >= 6.0)
            );
    }
    const n = Math.max(0, Number(contentTermCount) || 0);
    const scaledBm25Floor = (n <= ZERO_NOISE_BM25_BASE_TERM_COUNT || isSmallCorpus)
        ? ZERO_NOISE_BM25_BASE_FLOOR
        : ZERO_NOISE_BM25_BASE_FLOOR * Math.sqrt(n / ZERO_NOISE_BM25_BASE_TERM_COUNT);
    const passesLexicalFallback = n <= ZERO_NOISE_BM25_BASE_TERM_COUNT
        ? (topContentBm25 >= ZERO_NOISE_BM25_BASE_FLOOR)
        : (
            Boolean(hasMatchedCodeIdentifier)
            || (
                topContentBm25 >= scaledBm25Floor
                && topSectionContentMatchedTerms >= Math.max(3, Math.ceil(n * ZERO_NOISE_MIN_MATCHED_RATIO))
            )
        );
    if (isLexicalMode) {
        return (
            totalGazetteerHits > 0 ||
            (n <= ZERO_NOISE_BM25_BASE_TERM_COUNT && topSectionContentMatchedTerms >= 2 && topContentBm25 >= 3.5) ||
            passesLexicalFallback
        );
    }
    return (
        totalGazetteerHits > 0 ||
        topCosine >= 0.36 ||
        hasCorroboratedSection ||
        (topContentBm25 >= 5.0 && topCosine >= 0.10) ||
        passesLexicalFallback
    );
}

/**
 * Embeds `cleanQuery` via `embedder.embedText` on single-clause queries (or mock embedders lacking
 * `embedBatch`, or when `allowSubClauses === false`), via a single
 * `embedder.embedBatch([tailWindow, headWindow], { role: 'query' })` call (L2-mean `queryVec` +
 * window `clauseVecs` for post-gate MaxSim) on long turns exceeding `LONG_QUERY_WINDOW_MIN_CHARS`,
 * and via `embedder.embedBatch([cleanQuery, ...subClauses], { role: 'query' })` when sub-clause
 * embedding is permitted and yields `>= 2` substantive non-contrastive sub-clauses.
 */
export async function embedQueryWithSubClauses(
    embedder,
    cleanQuery,
    {
        rawLatest = cleanQuery,
        needsPriorContext = false,
        allowSubClauses = true,
        precomputedSubClauses = null,
        longTurnWindows = null,
    } = {},
) {
    if (!embedder || embedder.mode === 'lexical') {
        return { queryVec: null, clauseVecs: [] };
    }
    if (typeof embedder.embedBatch === 'function') {
        const windows = Array.isArray(longTurnWindows)
            ? longTurnWindows
            : extractLongTurnQueryWindows(cleanQuery);
        if (windows.length >= 2) {
            const vecs = await embedder.embedBatch(windows, { role: 'query' });
            if (!Array.isArray(vecs)) return { queryVec: null, clauseVecs: [] };
            return meanNormalizeVectors(vecs);
        }
        if (allowSubClauses !== false) {
            const subClauses = Array.isArray(precomputedSubClauses)
                ? precomputedSubClauses
                : extractQuerySubClauses(cleanQuery, { rawLatest, needsPriorContext });
            if (subClauses.length >= 2) {
                const vecs = await embedder.embedBatch([cleanQuery, ...subClauses], { role: 'query' });
                if (!Array.isArray(vecs) || !vecs[0]) {
                    return { queryVec: null, clauseVecs: [] };
                }
                return {
                    queryVec: vecs[0],
                    clauseVecs: vecs.slice(1).filter(Boolean),
                };
            }
        }
    }
    const qv = await embedder.embedText(cleanQuery, { role: 'query' });
    return { queryVec: qv ?? null, clauseVecs: [] };
}

/**
 * Blends full-query cosine with multi-clause MaxSim strictly for post-gate dense ranking
 * (never used to open the Zero-Noise Chitchat Gate or `hasCorroboratedSection`).
 */
export function blendFullAndClauseCosine(fullCos, clauseMaxCos) {
    if (fullCos >= 0.30 && clauseMaxCos > fullCos && clauseMaxCos >= 0.42) {
        return fullCos + 0.22 * (clauseMaxCos - fullCos);
    }
    return fullCos;
}

export function computeHybridSectionRrfBaseScore({
    aliasBoost = 0,
    rAlias = null,
    rFts = null,
    rDense = null,
    bm25Val = 0,
    cosVal = 0,
    rawDenseVal = 0,
    topBm25 = 0,
    topCosine = 0,
    isLexicalMode = false,
    safeRrfK = 60,
}) {
    const effDense = Math.max(0, rawDenseVal, cosVal);
    const isSemanticallyUnbackedNoise =
        !isLexicalMode
        && rAlias === null
        && topCosine >= 0.50
        && effDense < 0.36
        && (topCosine - effDense) >= 0.20
        && bm25Val < 6.0;

    let score = aliasBoost;
    if (rFts) {
        let ftsContrib = 1.05 / (safeRrfK + rFts);
        if (bm25Val >= 4.5 && topBm25 > 0) {
            ftsContrib += 0.009 * Math.min(1, bm25Val / Math.max(6.0, topBm25));
        }
        if (isSemanticallyUnbackedNoise) {
            ftsContrib *= Math.max(0.25, 0.50 * (effDense / 0.36));
        } else if (!isLexicalMode && rAlias === null && topCosine >= 0.50 && bm25Val < 9.0 && effDense < 0.36) {
            ftsContrib *= Math.max(0.35, Math.min(1.0, effDense / 0.36));
        }
        score += ftsContrib;
    }
    if (rDense) {
        let denseContrib = 1.10 / (safeRrfK + rDense);
        if (cosVal >= 0.45) {
            denseContrib += 0.0065 * Math.min(1, (cosVal - 0.45) / 0.40);
        }
        if (isSemanticallyUnbackedNoise) {
            denseContrib *= Math.max(0.20, 0.45 * (effDense / 0.36));
        }
        score += denseContrib;
    }
    return score;
}

function _buildBodyContentStemSet(rawBody) {
    const raw = String(rawBody ?? '');
    const tokens = tokenizeForMatch(raw);
    const out = new Set();
    const hasNonAscii = NON_ASCII_RE.test(raw);
    if (hasNonAscii && UNSPACED_SCRIPT_RE.test(raw)) {
        for (const item of extractUnspacedFtsTokens(raw)) {
            if (item.token) out.add(item.token.toLowerCase());
        }
    }
    for (const tok of tokens) {
        if (hasNonAscii && UNSPACED_OR_CJK_SCRIPT_RE.test(tok)) {
            if (UNSPACED_SCRIPT_RE.test(tok)) continue;
            if (tok.length <= 2) {
                out.add(tok);
            } else {
                for (let k = 0; k < tok.length - 1; k++) {
                    out.add(tok.slice(k, k + 2));
                }
            }
            continue;
        }
        if (tok.length < 3 || ENGLISH_STOPWORDS.has(tok)) continue;
        const stem = normalizeStemToken(tok);
        if (stem) out.add(stem);
    }
    return out;
}

function _computePairwiseLexicalRedundancy(stemsCand, stemsSel, { coverFloor = PASS1_MMR_LEX_COVER_FLOOR, maxUncovered = 16 } = {}) {
    if (!stemsCand || !stemsSel || stemsCand.size < 5 || stemsSel.size === 0) return 0;
    let covered = 0;
    for (const s of stemsCand) {
        if (stemsSel.has(s)) covered += 1;
    }
    const uncovered = stemsCand.size - covered;
    if (uncovered >= maxUncovered) return 0;
    const coverRatio = covered / stemsCand.size;
    if (coverRatio <= coverFloor) return 0;
    return Math.max(0, Math.min(1, (coverRatio - coverFloor) / Math.max(0.15, 0.92 - coverFloor)));
}

/**
 * Hierarchical Document-to-Lead RRF Smoothing (Wilkinson 1994 / Ogilvie & Callan 2003):
 * When multiple non-lead child sections of the same logical entity achieve top primary ranks
 * (including a top-2 corpus hit), propagate bounded document-level relevance up to that entity's
 * compact lead/root overview section if it is already independently corroborated in `rawFused`.
 */
export function applyHierarchicalEntityLeadSmoothing(
    rawFused,
    {
        totalAllowedPages,
        totalAllowedSections,
        isLexicalMode = false,
        sectionQualityById,
        sectionsByPage,
        rawDenseScoreBySection,
        isConstantPage,
        getPageKey,
        getSecId,
    },
) {
    if (!Array.isArray(rawFused) || rawFused.length < 3) return;
    const byEntity = new Map();

    for (const item of rawFused) {
        if (isConstantPage(item)) continue;
        const pageKey = getPageKey(item);
        const entityKey = item.entityKey ?? resolveSectionEntityKey(pageKey, item.section, { totalAllowedPages, totalAllowedSections });
        let group = byEntity.get(entityKey);
        if (!group) {
            group = { leadItem: null, childItems: [] };
            byEntity.set(entityKey, group);
        }
        if (isEntityLeadSection(item.section, { totalAllowedPages, totalAllowedSections })) {
            if (!group.leadItem || (item.section.section_ord ?? 0) < (group.leadItem.section.section_ord ?? 0)) {
                group.leadItem = item;
            } else {
                group.childItems.push(item);
            }
        } else {
            group.childItems.push(item);
        }
    }

    for (const { leadItem, childItems } of byEntity.values()) {
        if (!leadItem || childItems.length < 2) continue;
        // Skip entities already anchored by Gazetteer title/alias/heading match (`rAlias !== null`),
        // where Signal A has already selected the explicitly named sub-section(s).
        if (leadItem.rAlias !== null || childItems.some(c => c.rAlias !== null)) continue;
        const leadTokens = Number(leadItem.section.token_estimate) || 0;
        if (leadTokens > 150) continue;
        const leadSecId = getSecId(leadItem);
        const leadPageKey = getPageKey(leadItem);
        const pageSecCount = (sectionsByPage.get(leadPageKey) ?? []).length;
        const leadQuality = sectionQualityById.get(leadSecId);
        if (isLowValueSubSectionStub(leadItem.section, leadQuality, pageSecCount)) continue;

        const leadRawDense = rawDenseScoreBySection.get(leadSecId) ?? 0;
        const leadCorroborated = isLexicalMode
            ? leadItem.bm25 >= 3.0
            : (leadRawDense >= 0.58 && (leadItem.bm25 >= 2.5 || leadRawDense >= 0.65));
        if (!leadCorroborated) continue;

        const strongChildren = childItems.filter(
            c => (c.rFts !== null && c.rFts <= 6) || (c.rDense !== null && c.rDense <= 6),
        );
        if (strongChildren.length < 2) continue;
        const hasTop2PrimaryChild = strongChildren.some(
            c => (c.rFts !== null && c.rFts <= 2) || (c.rDense !== null && c.rDense <= 2),
        );
        if (!hasTop2PrimaryChild) continue;

        const sortedChildRrfs = childItems
            .map(c => c.nonCarryoverRrf ?? c.rrfScore)
            .sort((a, b) => b - a);
        const childMeanTop2 = (sortedChildRrfs[0] + sortedChildRrfs[1]) / 2;
        const baseLeadRrf = leadItem.nonCarryoverRrf ?? leadItem.rrfScore;
        if (baseLeadRrf >= childMeanTop2 * 0.92) continue;

        const smoothedNonCarryover = (0.22 * baseLeadRrf) + (0.78 * childMeanTop2);
        if (smoothedNonCarryover > baseLeadRrf) {
            const delta = smoothedNonCarryover - baseLeadRrf;
            leadItem.nonCarryoverRrf = smoothedNonCarryover;
            leadItem.nonAliasRrf = Math.max(leadItem.nonAliasRrf ?? 0, smoothedNonCarryover);
            leadItem.rrfScore += delta;
        }
    }
}

/**
 * Checks whether an unanchored trailing candidate beyond the 5-section baseline core
 * (`selectedCount >= 5`, budget-independent monotonic condition) should stop at a sharp
 * relative RRF cliff when it adds zero novel query-term coverage.
 */
export function shouldStopAtTailRrfCliff({
    item,
    topRrf,
    selectedCount,
    isAnchored,
    isDominantEntitySibling = false,
    novelGain = 0,
}) {
    if (isAnchored || novelGain > 0 || topRrf <= 0 || selectedCount < 5 || isDominantEntitySibling) {
        return false;
    }
    return item.rrfScore < topRrf * PASS1_TAIL_CLIFF_TOP_RATIO;
}

/**
 * Iterative submodular Pass-1 primary section selector combining Maximal Marginal Relevance
 * (cached section-vector cosine + stemmed body-token overlap) with IDF-weighted novel query-facet
 * coverage and unanchored tail score-cliff stopping. Shared 1-for-1 across `queryVault` & `queryVaultsUnified`.
 */
export function selectPass1HitsWithMmr({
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
    secVecBySection = null,
    getSectionVector = null,
    contentBm25BySection,
    contentMatchedTermsBySection = null,
    rawDenseScoreBySection,
    totalGazetteerHits = 0,
    sectionsByPage,
    totalAllowedPages,
    totalAllowedSections,
    isConstantPage,
    isSelfCard,
    getPageKey,
    getSecId,
    isEntityAnchored,
    renderPrompt,
    trimFirstHit,
}) {
    const selectedDynamicHits = [];
    const selectedIndices = new Set();
    const selectedEntityKeys = new Set();
    const perPageSectionCount = new Map();
    const perEntitySelectedTokens = new Map();
    let selectedCarryoverCount = 0;
    let pass1Skips = 0;
    let pass1Tokens = 0;

    if (!Array.isArray(fused) || fused.length === 0 || effectiveMaxPrimary <= 0) {
        return {
            selectedDynamicHits,
            selectedIndices,
            selectedEntityKeys,
            perPageSectionCount,
            selectedCarryoverCount,
            pass1Tokens,
        };
    }

    const isEligibleBase = (item, currentSelectedLen, currentCarryoverCount) => {
        const pageKey = getPageKey(item);
        if (isConstantPage(item)) return false;
        const isPureCarryover = Boolean(item.hasCarryover && item.rAlias === null);
        if (isPureCarryover && currentCarryoverCount >= maxCarryoverSelections) return false;
        if (isLexicalSafetyNetOnly) {
            const secId = getSecId(item);
            const secContentBm25 = contentBm25BySection.get(secId) ?? 0;
            const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(secId) ?? 0) >= 0.22;
            const allowLowConfCarryover = isPureCarryover && currentSelectedLen > 0 && currentCarryoverCount < 1;
            if (secContentBm25 < 5.0 && !isCorroborated && !allowLowConfCarryover) return false;
        }
        const pageSectionCount = (sectionsByPage.get(pageKey) ?? []).length;
        const midPageCap = (safeBudget >= 1000 && pageSectionCount >= 5) ? 4 : 3;
        const maxPerPage = isSelfCard(item)
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : (safeBudget > 600 ? Math.min(effectiveMaxPrimary, midPageCap) : 2);
        const pageCount = perPageSectionCount.get(pageKey) ?? 0;
        return pageCount < maxPerPage;
    };

    // Slot 0: Always anchor Pass 1 on the top-RRF eligible dynamic hit.
    let firstIdx = -1;
    for (let i = 0; i < fused.length; i++) {
        if (isEligibleBase(fused[i], 0, 0)) {
            firstIdx = i;
            break;
        }
    }
    if (firstIdx < 0) {
        return {
            selectedDynamicHits,
            selectedIndices,
            selectedEntityKeys,
            perPageSectionCount,
            selectedCarryoverCount,
            pass1Tokens,
        };
    }

    const firstItem = fused[firstIdx];
    const firstPageKey = getPageKey(firstItem);
    const firstEntityKey = firstItem.entityKey ?? resolveSectionEntityKey(firstPageKey, firstItem.section, { totalAllowedPages, totalAllowedSections });
    const firstSingleTokens = estimateTokens(renderPrompt([firstItem], []));
    selectedDynamicHits.push(
        firstSingleTokens > safeBudget
            ? trimFirstHit(firstItem, safeBudget)
            : firstItem,
    );
    selectedIndices.add(firstIdx);
    selectedEntityKeys.add(firstEntityKey);
    perPageSectionCount.set(firstPageKey, 1);
    perEntitySelectedTokens.set(firstEntityKey, Math.max(30, Number(firstItem.section.token_estimate) || 80));
    if (firstItem.hasCarryover && firstItem.rAlias === null) {
        selectedCarryoverCount += 1;
    }
    pass1Tokens = estimateTokens(renderPrompt(selectedDynamicHits, []));

    if (selectedDynamicHits.length >= effectiveMaxPrimary || (primaryCap - pass1Tokens) < PASS1_MIN_REMAINING_TOKENS) {
        return {
            selectedDynamicHits,
            selectedIndices,
            selectedEntityKeys,
            perPageSectionCount,
            selectedCarryoverCount,
            pass1Tokens,
        };
    }

    const topRrf = selectedDynamicHits[0].rrfScore;
    const windowLimit = Math.min(fused.length, Math.max(24, maxPass1Window));

    // Build unique query content facets and lazily cache candidate stem/facet features inside window.
    const uniqueFacets = [];
    const seenFacetKeys = new Set();
    for (const term of (contentTerms ?? [])) {
        const isUnspaced = UNSPACED_SCRIPT_RE.test(term);
        const isCjk = UNSPACED_OR_CJK_SCRIPT_RE.test(term);
        const key = isCjk ? term : normalizeStemToken(term);
        if (!key || seenFacetKeys.has(key)) continue;
        seenFacetKeys.add(key);
        uniqueFacets.push({ term, key, isCjk, isUnspaced, df: 0, weight: 1 });
    }

    const resolveSecVec = typeof getSectionVector === 'function'
        ? secId => getSectionVector(secId)
        : secId => secVecBySection?.get(secId) ?? null;

    const candMetaByIdx = new Map();
    const getCandMeta = idx => {
        if (candMetaByIdx.has(idx)) return candMetaByIdx.get(idx);
        const item = fused[idx];
        const secId = getSecId(item);
        const pageKey = getPageKey(item);
        const bodyStems = _buildBodyContentStemSet(item.section.raw_body);
        const fullTextLower = `${item.page.title ?? ''} ${item.section.heading_path ?? ''} ${item.section.raw_body ?? ''}`
            .normalize('NFC')
            .toLowerCase();
        const fullStems = uniqueFacets.length > 0
            ? new Set(tokenizeForMatch(fullTextLower).map(normalizeStemToken))
            : null;
        const fullUnspaced = (uniqueFacets.length > 0 && UNSPACED_SCRIPT_RE.test(fullTextLower))
            ? new Set(extractUnspacedFtsTokens(fullTextLower).map(t => t.token.toLowerCase()))
            : null;
        const coveredFacets = new Set();
        for (const f of uniqueFacets) {
            if (f.isUnspaced
                ? (Boolean(fullUnspaced?.has(f.term)) || fullTextLower.includes(f.term))
                : (f.isCjk ? fullTextLower.includes(f.term) : fullStems.has(f.key))) {
                coveredFacets.add(f.key);
            }
        }
        const meta = {
            vec: resolveSecVec(secId),
            bodyStems,
            coveredFacets,
            entityKey: item.entityKey ?? resolveSectionEntityKey(pageKey, item.section, { totalAllowedPages, totalAllowedSections }),
            isAnchored: Boolean(
                (item.rAlias !== null && (item.aliasDamping ?? 0) >= 0.70) ||
                (item.hasCarryover && (item.carryoverDamping ?? 0) >= 0.70) ||
                item.isEntityAnchored ||
                isEntityAnchored(item),
            ),
        };
        candMetaByIdx.set(idx, meta);
        return meta;
    };

    const activeWindowIndices = [];
    const entityWindowCount = new Map();
    for (let i = 0; i < windowLimit; i++) {
        const item = fused[i];
        if (i !== firstIdx && item.rrfScore < topRrf * hardPassRrfFloorRatio) {
            break;
        }
        activeWindowIndices.push(i);
        const meta = getCandMeta(i);
        if (item.rrfScore >= topRrf * 0.62) {
            entityWindowCount.set(meta.entityKey, (entityWindowCount.get(meta.entityKey) ?? 0) + 1);
        }
        for (const f of uniqueFacets) {
            if (meta.coveredFacets.has(f.key)) f.df += 1;
        }
    }

    const poolN = Math.max(4, activeWindowIndices.length);
    const rareDfCap = Math.min(3, Math.max(2, Math.floor(poolN * 0.16)));
    let maxFacetWeight = 0;
    const facetWeightByKey = new Map();
    for (const f of uniqueFacets) {
        f.weight = (f.df >= 1 && f.df <= rareDfCap)
            ? Math.log1p((poolN - f.df) / (1 + f.df))
            : 0;
        facetWeightByKey.set(f.key, f.weight);
        if (f.weight > maxFacetWeight) maxFacetWeight = f.weight;
    }

    const firstMeta = getCandMeta(firstIdx);
    const coveredBySelected = new Set(firstMeta.coveredFacets);
    const selectedMetas = [firstMeta];
    const dominantEntityKeys = new Set();
    if (firstItem.rFts === 1 || firstItem.rDense === 1) {
        dominantEntityKeys.add(firstMeta.entityKey);
    }
    const skippedIndices = new Set();

    while (selectedDynamicHits.length < effectiveMaxPrimary) {
        if (primaryCap - pass1Tokens < PASS1_MIN_REMAINING_TOKENS) break;
        if (pass1Skips >= PASS1_MAX_SKIPS) break;

        const stepCandidates = [];
        for (const i of activeWindowIndices) {
            if (selectedIndices.has(i) || skippedIndices.has(i)) continue;
            const item = fused[i];
            if (item.rrfScore < topRrf * hardPassRrfFloorRatio) break;
            const isPureCarryover = Boolean(item.hasCarryover && item.rAlias === null);
            const qualifiesExtendedFloor =
                (item.rAlias !== null && (item.aliasDamping ?? 0) >= 0.70) ||
                (isPureCarryover && (item.carryoverDamping ?? 0) >= 0.70);
            if (item.rrfScore < topRrf * effectivePassRrfFloorRatio && !qualifiesExtendedFloor) {
                continue;
            }
            if (!isEligibleBase(item, selectedDynamicHits.length, selectedCarryoverCount)) {
                continue;
            }

            const meta = getCandMeta(i);
            let novelWeightedHits = 0;
            if (maxFacetWeight > 1e-9) {
                for (const fk of meta.coveredFacets) {
                    if (!coveredBySelected.has(fk)) {
                        novelWeightedHits += (facetWeightByKey.get(fk) ?? 0) / maxFacetWeight;
                    }
                }
            }
            const secTokens = Math.max(30, Number(item.section.token_estimate) || 80);
            const knapsackDensity = Math.min(1.0, 105 / secTokens);
            const novelGain = Math.min(1.0, (novelWeightedHits * knapsackDensity) / 1.5);
            const isDominantEntitySibling = dominantEntityKeys.has(meta.entityKey);

            if (shouldStopAtTailRrfCliff({
                item,
                topRrf,
                selectedCount: selectedDynamicHits.length,
                isAnchored: meta.isAnchored,
                isDominantEntitySibling,
                novelGain,
            })) {
                continue;
            }

            const isDistinctNamedEntity = Boolean(
                item.rAlias !== null
                && (item.aliasDamping ?? 0) >= 0.70
                && !selectedMetas.some(sm => sm.entityKey === meta.entityKey),
            );

            let maxRed = 0;
            if (!isDistinctNamedEntity) {
                const entitySiblingsInWindow = entityWindowCount.get(meta.entityKey) ?? 0;
                for (const selMeta of selectedMetas) {
                    const sameEntity = meta.entityKey === selMeta.entityKey;
                    // Only arbitrate intra-entity sibling redundancy when >= 3 sections of that entity
                    // compete in the active window (never demoting a 2-section entity's second section
                    // below unrelated entities), and exempt broader superset summaries (>= 22 uncovered stems).
                    if (sameEntity && entitySiblingsInWindow < 3) continue;
                    let uncoveredVsSel = meta.bodyStems.size;
                    if (meta.bodyStems.size > 0 && selMeta.bodyStems.size > 0) {
                        let shared = 0;
                        for (const s of meta.bodyStems) {
                            if (selMeta.bodyStems.has(s)) shared += 1;
                        }
                        uncoveredVsSel = meta.bodyStems.size - shared;
                    }
                    if (sameEntity && uncoveredVsSel >= 22) continue;

                    let vecRed = 0;
                    if (meta.vec && selMeta.vec) {
                        const rawSim = cosineDotNormalized(meta.vec, selMeta.vec);
                        const vecFloor = sameEntity
                            ? PASS1_MMR_SAME_ENTITY_VEC_SIM_FLOOR
                            : PASS1_MMR_CROSS_ENTITY_VEC_SIM_FLOOR;
                        vecRed = Math.max(
                            0,
                            Math.min(1, (rawSim - vecFloor) / Math.max(0.06, 0.96 - vecFloor)),
                        );
                    }
                    const lexRed = _computePairwiseLexicalRedundancy(meta.bodyStems, selMeta.bodyStems, {
                        coverFloor: sameEntity ? PASS1_MMR_LEX_COVER_FLOOR : 0.76,
                        maxUncovered: sameEntity ? 16 : 8,
                    });
                    const pairRed = Math.max(vecRed, 0.90 * lexRed);
                    if (pairRed > maxRed) maxRed = pairRed;
                }
            }

            const effectiveRed = maxRed * Math.max(0, 1 - 1.5 * novelGain);
            const baseMmrScore = item.rrfScore * (
                1
                - PASS1_MMR_REDUNDANCY_WEIGHT * effectiveRed
                + PASS1_MMR_NOVELTY_WEIGHT * novelGain
            );
            const priorEntityTokens = perEntitySelectedTokens.get(meta.entityKey) ?? 0;
            let crowdingCostFactor = 1.0;
            // Apply crowding only to repeat sections of an already-selected entity so the first
            // cohesive section of a detailed entity is never demoted below shorter stub entries.
            if (!isDistinctNamedEntity && selectedDynamicHits.length < 5 && priorEntityTokens > 0) {
                const effEntityFootprint = secTokens + priorEntityTokens * Math.max(0, 1 - 1.5 * novelGain);
                const budgetShare = Math.min(1.0, effEntityFootprint / PASS1_CROWDING_REF_TOKENS);
                if (budgetShare > PASS1_BUDGET_SHARE_KNEE) {
                    crowdingCostFactor = Math.pow(budgetShare / PASS1_BUDGET_SHARE_KNEE, PASS1_BUDGET_SHARE_EXPONENT);
                }
            }
            const mmrScore = baseMmrScore / crowdingCostFactor;
            stepCandidates.push({ i, item, meta, mmrScore });
        }

        if (stepCandidates.length === 0) break;
        stepCandidates.sort((a, b) =>
            (Math.abs(b.mmrScore - a.mmrScore) > 1e-8 ? b.mmrScore - a.mmrScore : 0) ||
            (a.i - b.i),
        );

        let addedInStep = false;
        for (const cand of stepCandidates) {
            const candidateHits = [...selectedDynamicHits, cand.item];
            const candidateTokens = estimateTokens(renderPrompt(candidateHits, []));
            if (candidateTokens <= primaryCap) {
                const secId = getSecId(cand.item);
                if (!passesHighBudgetUnanchoredTailGate({
                    item: cand.item.entityKey ? cand.item : { ...cand.item, entityKey: cand.meta.entityKey, isEntityAnchored: cand.meta.isAnchored },
                    topHit: selectedDynamicHits[0],
                    safeBudget,
                    selectedCount: selectedDynamicHits.length,
                    candidateTokens,
                    selectedEntityKeys,
                    effectivePassRrfFloorRatio,
                    secContentBm25: contentBm25BySection?.get(secId) ?? 0,
                    secContentMatchedTerms: contentMatchedTermsBySection?.get(secId) ?? 0,
                    rawCosine: rawDenseScoreBySection?.get(secId) ?? cand.item.cosine ?? 0,
                    totalGazetteerHits,
                })) {
                    skippedIndices.add(cand.i);
                    continue;
                }
                const pageKey = getPageKey(cand.item);
                selectedDynamicHits.push(cand.item);
                selectedIndices.add(cand.i);
                selectedEntityKeys.add(cand.meta.entityKey);
                selectedMetas.push(cand.meta);
                if (cand.item.rFts === 1 || cand.item.rDense === 1) {
                    dominantEntityKeys.add(cand.meta.entityKey);
                }
                perPageSectionCount.set(pageKey, (perPageSectionCount.get(pageKey) ?? 0) + 1);
                perEntitySelectedTokens.set(
                    cand.meta.entityKey,
                    (perEntitySelectedTokens.get(cand.meta.entityKey) ?? 0)
                        + Math.max(30, Number(cand.item.section.token_estimate) || 80),
                );
                if (cand.item.hasCarryover && cand.item.rAlias === null) {
                    selectedCarryoverCount += 1;
                }
                for (const fk of cand.meta.coveredFacets) {
                    coveredBySelected.add(fk);
                }
                pass1Tokens = candidateTokens;
                addedInStep = true;
                break;
            }
            skippedIndices.add(cand.i);
            pass1Skips += 1;
            if (pass1Skips >= PASS1_MAX_SKIPS) break;
        }

        if (!addedInStep) break;
    }

    return {
        selectedDynamicHits,
        selectedIndices,
        selectedEntityKeys,
        perPageSectionCount,
        selectedCarryoverCount,
        pass1Tokens,
    };
}


const EMPTY_ARRAY = Object.freeze([]);
const GAZETTEER_WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;
const GAZETTEER_HASH_SUFFIX_RE = /[\p{L}\p{M}\p{N}]+#/gu;
const GAZETTEER_HASH_PREFIX_RE = /#[\p{L}\p{M}\p{N}]+/gu;

function pushGrouped(map, key, value) {
    let arr = map.get(key);
    if (!arr) {
        arr = [];
        map.set(key, arr);
    }
    arr.push(value);
}

const BMP_SIMPLE_FOLD_MAP = Object.freeze({
    '\u00B5': '\u03BC', // µ -> μ
    '\u017F': 's',      // ſ -> s
    '\u0345': '\u03B9', // combining ypogegrammeni -> ι
    '\u03C2': '\u03C3', // ς -> σ
    '\u03D0': '\u03B2', // ϐ -> β
    '\u03D1': '\u03B8', // ϑ -> θ
    '\u03D5': '\u03C6', // ϕ -> φ
    '\u03D6': '\u03C0', // ϖ -> π
    '\u03F0': '\u03BA', // ϰ -> κ
    '\u03F1': '\u03C1', // ϱ -> ρ
    '\u03F5': '\u03B5', // ϵ -> ε
    '\u1C80': '\u0432', // ᲀ -> в
    '\u1C81': '\u0434', // ᲁ -> д
    '\u1C82': '\u043E', // ᲂ -> о
    '\u1C83': '\u0441', // ᲃ -> с
    '\u1C84': '\u0442', // ᲄ -> т
    '\u1C85': '\u0442', // ᲅ -> т
    '\u1C86': '\u044A', // ᲆ -> ъ
    '\u1C87': '\u0463', // ᲇ -> ѣ
    '\u1C88': '\uA64B', // ᲈ -> ꙋ
    '\u1E9B': '\u1E61', // ẛ -> ṡ
    '\u1FBE': '\u03B9', // ι -> ι
    '\u1FD3': '\u0390', // ΐ -> ΐ
    '\u1FE3': '\u03B0', // ΰ -> ΰ
    '\u212A': 'k',      // K -> k
    '\uFB05': '\uFB06', // ﬅ -> ﬆ
});
const BMP_SIMPLE_FOLD_RE = /[\u00B5\u017F\u0345\u03C2\u03D0\u03D1\u03D5\u03D6\u03F0\u03F1\u03F5\u1C80-\u1C88\u1E9B\u1FBE\u1FD3\u1FE3\u212A\uFB05]/g;

/**
 * Normalizes a Gazetteer/DF bucket token to lowercase and collapses all BMP Unicode simple
 * case-folding asymmetries so `/iu` regex matches always land in the same bucket.
 */
function normalizeGazetteerBucketToken(raw) {
    const lower = String(raw ?? '').toLowerCase();
    if (!NON_ASCII_RE.test(lower)) return lower;
    return lower.replace(BMP_SIMPLE_FOLD_RE, ch => BMP_SIMPLE_FOLD_MAP[ch] ?? ch);
}

function extractWordTokensWithOffsets(str) {
    const tokens = [];
    if (!NON_ASCII_RE.test(str)) {
        const re = /[A-Za-z0-9]+/g;
        let m;
        while ((m = re.exec(str)) !== null) {
            tokens.push({
                raw: m[0],
                norm: m[0].toLowerCase(),
                start: m.index,
                end: m.index + m[0].length,
            });
        }
        return tokens;
    }
    GAZETTEER_WORD_RE.lastIndex = 0;
    let m;
    while ((m = GAZETTEER_WORD_RE.exec(str)) !== null) {
        tokens.push({
            raw: m[0],
            norm: normalizeGazetteerBucketToken(m[0]),
            start: m.index,
            end: m.index + m[0].length,
        });
    }
    return tokens;
}

function extractHashPrefixTokensWithOffsets(str) {
    const tokens = [];
    if (!NON_ASCII_RE.test(str)) {
        const re = /#[A-Za-z0-9]+/g;
        let m;
        while ((m = re.exec(str)) !== null) {
            tokens.push({
                raw: m[0],
                norm: m[0].toLowerCase(),
                start: m.index,
                end: m.index + m[0].length,
            });
        }
        return tokens;
    }
    GAZETTEER_HASH_PREFIX_RE.lastIndex = 0;
    let m;
    while ((m = GAZETTEER_HASH_PREFIX_RE.exec(str)) !== null) {
        tokens.push({
            raw: m[0],
            norm: normalizeGazetteerBucketToken(m[0]),
            start: m.index,
            end: m.index + m[0].length,
        });
    }
    return tokens;
}

function extractHashSuffixTokens(str) {
    if (!NON_ASCII_RE.test(str)) {
        const matches = str.match(/[A-Za-z0-9]+#/g);
        return matches ? matches.map(s => s.toLowerCase()) : [];
    }
    const matches = str.match(GAZETTEER_HASH_SUFFIX_RE);
    return matches ? matches.map(normalizeGazetteerBucketToken) : [];
}

function expandTrailingVariantKeys(tokRaw, splitWord) {
    const tokPrefix = tokRaw.slice(0, tokRaw.length - splitWord.lastWord.length);
    const variants = getTrailingAsciiWordVariants(splitWord.lastWord);
    const keys = [];
    const seen = new Set();
    for (let i = 0; i < variants.length; i++) {
        const k = normalizeGazetteerBucketToken(`${tokPrefix}${variants[i]}`);
        if (k && !seen.has(k)) {
            seen.add(k);
            keys.push(k);
        }
    }
    return keys;
}

/**
 * Selects sound prefilter bucket key(s) for a normalized Gazetteer term `clean`.
 * When `splitTrailingAsciiWord(clean, 4)` applies and the chosen anchor is the trailing word
 * (e.g. `"City"`, `"Watch"`, `"Dragons"`, `"#City"`), emits ALL 2-3 singular/plural variants.
 */
function extractGazetteerAnchor(clean) {
    if (!clean) return null;
    if (NON_ASCII_RE.test(clean) && UNSPACED_OR_CJK_SCRIPT_RE.test(clean)) {
        if (clean.length < 2) return null;
        return { kind: 'unspaced', keys: [clean.toLowerCase().slice(0, 2)] };
    }
    if (SHORT_HASH_ENTITY_RE.test(clean)) {
        return { kind: 'hash', keys: [normalizeGazetteerBucketToken(clean)] };
    }
    if (clean.length < 3) return null;

    const splitWord = clean.length >= 4 ? splitTrailingAsciiWord(clean, 4) : null;

    if (clean.includes('#')) {
        const suffixHash = extractHashSuffixTokens(clean);
        if (suffixHash.length > 0) {
            let best = suffixHash[0];
            for (let i = 1; i < suffixHash.length; i++) {
                if (suffixHash[i].length > best.length) best = suffixHash[i];
            }
            return { kind: 'hash', keys: [best] };
        }
        const prefixHash = extractHashPrefixTokensWithOffsets(clean);
        if (prefixHash.length > 0) {
            let bestInv = null;
            for (let i = 0; i < prefixHash.length; i++) {
                const tok = prefixHash[i];
                const isTrailingAffected = Boolean(splitWord && tok.end === clean.length);
                if (!isTrailingAffected && (!bestInv || tok.norm.length > bestInv.norm.length)) {
                    bestInv = tok;
                }
            }
            if (bestInv) {
                return { kind: 'hash', keys: [bestInv.norm] };
            }
            const lastHash = prefixHash[prefixHash.length - 1];
            if (splitWord && lastHash.end === clean.length) {
                return { kind: 'hash', keys: expandTrailingVariantKeys(lastHash.raw, splitWord) };
            }
            return { kind: 'hash', keys: [lastHash.norm] };
        }
    }

    const tokens = extractWordTokensWithOffsets(clean);
    if (tokens.length === 0) {
        return { kind: 'fallback', keys: [] };
    }

    const lastIdx = tokens.length - 1;
    const lastTok = tokens[lastIdx];
    const trailingAffected = Boolean(splitWord && lastTok.end === clean.length);
    const lastTokKeys = trailingAffected
        ? expandTrailingVariantKeys(lastTok.raw, splitWord)
        : [lastTok.norm];

    const invariantEnd = trailingAffected ? lastIdx : tokens.length;
    let bestGoodInvariant = null;
    let bestAnyInvariant = null;
    for (let i = 0; i < invariantEnd; i++) {
        const tok = tokens[i];
        if (!bestAnyInvariant || tok.norm.length > bestAnyInvariant.norm.length) {
            bestAnyInvariant = tok;
        }
        if (
            tok.norm.length >= 3
            && !ENGLISH_STOPWORDS.has(tok.norm)
            && (!bestGoodInvariant || tok.norm.length > bestGoodInvariant.norm.length)
        ) {
            bestGoodInvariant = tok;
        }
    }

    if (bestGoodInvariant) {
        return { kind: 'token', keys: [bestGoodInvariant.norm] };
    }
    if (trailingAffected && lastTok.norm.length >= 3 && !ENGLISH_STOPWORDS.has(lastTok.norm)) {
        return { kind: 'token', keys: lastTokKeys };
    }
    if (bestAnyInvariant && (!trailingAffected || bestAnyInvariant.norm.length >= lastTok.norm.length)) {
        return { kind: 'token', keys: [bestAnyInvariant.norm] };
    }
    return { kind: 'token', keys: lastTokKeys };
}

/**
 * Extracts all sound posting-list anchor groups for DF counting:
 * every invariant token is a 1-key group and any trailing inflected word is a multi-key union group,
 * allowing DF evaluation to pick whichever group has the fewest candidate postings.
 */
function extractDfAnchorGroups(clean) {
    if (!clean) return { kind: 'none', groups: [] };
    if (SHORT_HASH_ENTITY_RE.test(clean)) {
        return { kind: 'hash', groups: [[normalizeGazetteerBucketToken(clean)]] };
    }
    if (clean.length < 3) return { kind: 'none', groups: [] };

    const splitWord = clean.length >= 4 ? splitTrailingAsciiWord(clean, 4) : null;

    if (clean.includes('#')) {
        const hashGroups = [];
        const suffixHash = extractHashSuffixTokens(clean);
        for (let i = 0; i < suffixHash.length; i++) {
            hashGroups.push([suffixHash[i]]);
        }
        const prefixHash = extractHashPrefixTokensWithOffsets(clean);
        for (let i = 0; i < prefixHash.length; i++) {
            const tok = prefixHash[i];
            if (splitWord && tok.end === clean.length) {
                hashGroups.push(expandTrailingVariantKeys(tok.raw, splitWord));
            } else {
                hashGroups.push([tok.norm]);
            }
        }
        if (hashGroups.length > 0) {
            return { kind: 'hash', groups: hashGroups };
        }
    }

    const tokens = extractWordTokensWithOffsets(clean);
    if (tokens.length === 0) {
        return { kind: 'fallback', groups: [] };
    }

    const groups = [];
    const lastIdx = tokens.length - 1;
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (i === lastIdx && splitWord && tok.end === clean.length) {
            groups.push(expandTrailingVariantKeys(tok.raw, splitWord));
        } else {
            groups.push([tok.norm]);
        }
    }
    return { kind: 'token', groups };
}

function countPostingsMatches(postingsMap, docPageIds, docNorms, allowedPageIds, groups, re) {
    let bestGroup = null;
    let bestCost = Infinity;
    for (let g = 0; g < groups.length; g++) {
        const keys = groups[g];
        let cost = 0;
        for (let k = 0; k < keys.length; k++) {
            const list = postingsMap.get(keys[k]);
            if (list) cost += list.length;
        }
        if (cost === 0) return 0;
        if (cost < bestCost) {
            bestCost = cost;
            bestGroup = keys;
        }
    }
    if (!bestGroup) return 0;

    if (bestGroup.length === 1) {
        const list = postingsMap.get(bestGroup[0]);
        let count = 0;
        for (let i = 0; i < list.length; i++) {
            const idx = list[i];
            if (allowedPageIds.has(docPageIds[idx]) && re.test(docNorms[idx])) {
                count += 1;
            }
        }
        return count;
    }

    let nonEmptyList = null;
    let nonEmptyCount = 0;
    for (let k = 0; k < bestGroup.length; k++) {
        const list = postingsMap.get(bestGroup[k]);
        if (list && list.length > 0) {
            nonEmptyList = list;
            nonEmptyCount += 1;
        }
    }
    if (nonEmptyCount === 0) return 0;
    if (nonEmptyCount === 1) {
        let count = 0;
        for (let i = 0; i < nonEmptyList.length; i++) {
            const idx = nonEmptyList[i];
            if (allowedPageIds.has(docPageIds[idx]) && re.test(docNorms[idx])) {
                count += 1;
            }
        }
        return count;
    }

    const seen = new Set();
    let count = 0;
    for (let k = 0; k < bestGroup.length; k++) {
        const list = postingsMap.get(bestGroup[k]);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            const idx = list[i];
            if (seen.has(idx)) continue;
            seen.add(idx);
            if (allowedPageIds.has(docPageIds[idx]) && re.test(docNorms[idx])) {
                count += 1;
            }
        }
    }
    return count;
}

function countDfInSnapshotIndex(dfIdx, allowedPageIds, dfAnchor, re) {
    if (dfAnchor.kind === 'none') {
        return { pageDf: 0, sectionDf: 0 };
    }
    if (dfAnchor.kind === 'fallback') {
        let pageDf = 0;
        for (let i = 0; i < dfIdx.pageNorms.length; i++) {
            if (allowedPageIds.has(dfIdx.pageIds[i]) && re.test(dfIdx.pageNorms[i])) {
                pageDf += 1;
            }
        }
        let sectionDf = 0;
        for (let i = 0; i < dfIdx.secNorms.length; i++) {
            if (allowedPageIds.has(dfIdx.secPageIds[i]) && re.test(dfIdx.secNorms[i])) {
                sectionDf += 1;
            }
        }
        return { pageDf, sectionDf };
    }
    const pageMap = dfAnchor.kind === 'hash' ? dfIdx.pageHashPostings : dfIdx.pageTokenPostings;
    const secMap = dfAnchor.kind === 'hash' ? dfIdx.secHashPostings : dfIdx.secTokenPostings;
    const pageDf = countPostingsMatches(pageMap, dfIdx.pageIds, dfIdx.pageNorms, allowedPageIds, dfAnchor.groups, re);
    const sectionDf = countPostingsMatches(secMap, dfIdx.secPageIds, dfIdx.secNorms, allowedPageIds, dfAnchor.groups, re);
    return { pageDf, sectionDf };
}

function indexDocTokensForDf(text, docIdx, hasNonAscii, tokenPostings, hashPostings) {
    const seenTok = new Set();
    if (!hasNonAscii) {
        const lower = text.toLowerCase();
        const words = lower.match(/[a-z0-9]+/g);
        if (words) {
            for (let i = 0; i < words.length; i++) {
                const w = words[i];
                if (!seenTok.has(w)) {
                    seenTok.add(w);
                    pushGrouped(tokenPostings, w, docIdx);
                }
            }
        }
        if (lower.includes('#')) {
            const seenHash = new Set();
            const suf = lower.match(/[a-z0-9]+#/g);
            if (suf) {
                for (let i = 0; i < suf.length; i++) {
                    const h = suf[i];
                    if (!seenHash.has(h)) {
                        seenHash.add(h);
                        pushGrouped(hashPostings, h, docIdx);
                    }
                }
            }
            const pre = lower.match(/#[a-z0-9]+/g);
            if (pre) {
                for (let i = 0; i < pre.length; i++) {
                    const h = pre[i];
                    if (!seenHash.has(h)) {
                        seenHash.add(h);
                        pushGrouped(hashPostings, h, docIdx);
                    }
                }
            }
        }
        return;
    }

    const words = text.match(GAZETTEER_WORD_RE);
    if (words) {
        for (let i = 0; i < words.length; i++) {
            const w = normalizeGazetteerBucketToken(words[i]);
            if (!seenTok.has(w)) {
                seenTok.add(w);
                pushGrouped(tokenPostings, w, docIdx);
            }
        }
    }
    if (text.includes('#')) {
        const seenHash = new Set();
        const suf = text.match(GAZETTEER_HASH_SUFFIX_RE);
        if (suf) {
            for (let i = 0; i < suf.length; i++) {
                const h = normalizeGazetteerBucketToken(suf[i]);
                if (!seenHash.has(h)) {
                    seenHash.add(h);
                    pushGrouped(hashPostings, h, docIdx);
                }
            }
        }
        const pre = text.match(GAZETTEER_HASH_PREFIX_RE);
        if (pre) {
            for (let i = 0; i < pre.length; i++) {
                const h = normalizeGazetteerBucketToken(pre[i]);
                if (!seenHash.has(h)) {
                    seenHash.add(h);
                    pushGrouped(hashPostings, h, docIdx);
                }
            }
        }
    }
}

function indexUnspacedBigrams(lowerText, docIdx, bigramPostings) {
    if (lowerText.length < 2) return;
    const seen = new Set();
    for (let i = 0; i < lowerText.length - 1; i++) {
        const bg = lowerText.slice(i, i + 2);
        if (!seen.has(bg)) {
            seen.add(bg);
            pushGrouped(bigramPostings, bg, docIdx);
        }
    }
}

/**
 * Collects candidate Gazetteer entries whose pre-indexed anchor token/hash/bigram appears
 * in `normalizedText`, filtering strictly by `allowedPageIds` (and optional `blockedPageIds`)
 * BEFORE any exact regex verification.
 */
export function collectGazetteerCandidates(
    gazetteerIndex,
    normalizedText,
    {
        kind = 'page', // 'page' | 'heading' | 'all'
        allowShortHash = true,
        allowedPageIds = null,
        blockedPageIds = null,
    } = {},
) {
    if (!gazetteerIndex || !normalizedText) return [];
    const results = [];
    const seen = new Set();
    const wantPage = kind === 'page' || kind === 'all';
    const wantHeading = kind === 'heading' || kind === 'all';

    const visitBucket = bucket => {
        if (!bucket) return;
        for (let i = 0; i < bucket.length; i++) {
            const entry = bucket[i];
            if (entry.kind === 'heading' ? !wantHeading : !wantPage) continue;
            if (!allowShortHash && entry.isShortHash) continue;
            if (allowedPageIds && !allowedPageIds.has(entry.pageId)) continue;
            if (blockedPageIds && blockedPageIds.has(entry.pageId)) continue;
            if (seen.has(entry)) continue;
            seen.add(entry);
            results.push(entry);
        }
    };

    const textHasNonAscii = NON_ASCII_RE.test(normalizedText);
    if (!textHasNonAscii) {
        const lower = normalizedText.toLowerCase();
        if (gazetteerIndex.tokenBuckets.size > 0) {
            const words = lower.match(/[a-z0-9]+/g);
            if (words) {
                const seenTok = new Set();
                for (let i = 0; i < words.length; i++) {
                    const tok = words[i];
                    if (seenTok.has(tok)) continue;
                    seenTok.add(tok);
                    visitBucket(gazetteerIndex.tokenBuckets.get(tok));
                }
            }
        }
        if (gazetteerIndex.hashBuckets.size > 0 && lower.includes('#')) {
            const seenHash = new Set();
            const suf = lower.match(/[a-z0-9]+#/g);
            if (suf) {
                for (let i = 0; i < suf.length; i++) {
                    const h = suf[i];
                    if (seenHash.has(h)) continue;
                    seenHash.add(h);
                    visitBucket(gazetteerIndex.hashBuckets.get(h));
                }
            }
            const pre = lower.match(/#[a-z0-9]+/g);
            if (pre) {
                for (let i = 0; i < pre.length; i++) {
                    const h = pre[i];
                    if (seenHash.has(h)) continue;
                    seenHash.add(h);
                    visitBucket(gazetteerIndex.hashBuckets.get(h));
                }
            }
        }
    } else {
        if (gazetteerIndex.tokenBuckets.size > 0) {
            const words = normalizedText.match(GAZETTEER_WORD_RE);
            if (words) {
                const seenTok = new Set();
                for (let i = 0; i < words.length; i++) {
                    const tok = normalizeGazetteerBucketToken(words[i]);
                    if (seenTok.has(tok)) continue;
                    seenTok.add(tok);
                    visitBucket(gazetteerIndex.tokenBuckets.get(tok));
                }
            }
        }
        if (gazetteerIndex.hashBuckets.size > 0 && normalizedText.includes('#')) {
            const seenHash = new Set();
            const suf = normalizedText.match(GAZETTEER_HASH_SUFFIX_RE);
            if (suf) {
                for (let i = 0; i < suf.length; i++) {
                    const h = normalizeGazetteerBucketToken(suf[i]);
                    if (seenHash.has(h)) continue;
                    seenHash.add(h);
                    visitBucket(gazetteerIndex.hashBuckets.get(h));
                }
            }
            const pre = normalizedText.match(GAZETTEER_HASH_PREFIX_RE);
            if (pre) {
                for (let i = 0; i < pre.length; i++) {
                    const h = normalizeGazetteerBucketToken(pre[i]);
                    if (seenHash.has(h)) continue;
                    seenHash.add(h);
                    visitBucket(gazetteerIndex.hashBuckets.get(h));
                }
            }
        }
        if (gazetteerIndex.unspacedBigramBuckets.size > 0 && UNSPACED_OR_CJK_SCRIPT_RE.test(normalizedText)) {
            const lower = normalizedText.toLowerCase();
            const seenBg = new Set();
            for (let i = 0; i < lower.length - 1; i++) {
                const bg = lower.slice(i, i + 2);
                if (seenBg.has(bg)) continue;
                seenBg.add(bg);
                visitBucket(gazetteerIndex.unspacedBigramBuckets.get(bg));
            }
        }
    }

    if (gazetteerIndex.fallbackEntries.length > 0) {
        visitBucket(gazetteerIndex.fallbackEntries);
    }

    return results;
}

/**
 * Returns the set of allowed `pageId`s whose title or alias matches `normalizedText`
 * (using the snapshot Gazetteer bucket prefilter + exact `matchesGazetteerTerm`).
 */
export function collectMatchedGazetteerPageIds(
    gazetteerIndex,
    normalizedText,
    {
        allowShortHash = true,
        allowedPageIds = null,
        blockedPageIds = null,
        queryCasing = null,
    } = {},
) {
    const matched = new Set();
    const resolvedCasing = queryCasing ?? analyzeQueryCasing(normalizedText);
    const candidates = collectGazetteerCandidates(gazetteerIndex, normalizedText, {
        kind: 'page',
        allowShortHash,
        allowedPageIds,
        blockedPageIds,
    });
    for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        if (matched.has(entry.pageId)) continue;
        if (matchesGazetteerTerm(entry.term, normalizedText, { queryCasing: resolvedCasing })) {
            matched.add(entry.pageId);
        }
    }
    return matched;
}

/**
 * Builds an immutable, purely read-only per-vault in-memory snapshot from `db`:
 *   - Hydrated pages + all 5 4NF junction tables (both exact DB `*_key` and `*_raw` columns)
 *   - Multi-value lookup maps (`byTitleKey`, `byAliasKey`, `claimedKeyOwners`, `characterTitleTokenIndex`)
 *   - Clean sections + contiguous Int8 embedding matrix (`matrixInt8` / `matrixScales` + `mixedDimVectors`)
 *   - Raw `page_links` + `outLinksByPage` / `inLinksByTarget` adjacency maps
 *   - Pre-indexed Gazetteer buckets (`tokenBuckets`, `hashBuckets`, `unspacedBigramBuckets`, `fallbackEntries`)
 *   - Lazy per-section unspaced token entries (`getSectionTokenEntry`) and lazy DF posting index (`getDfIndex`)
 */
export function buildVaultSnapshot(db) {
    const pageRows = db.prepare(`
        SELECT page_id, rel_path, title, title_key, entity_type, visibility, lead_summary, rag_enabled, is_constant
        FROM pages
        ORDER BY rel_path ASC
    `).all();

    const aliasesRawByPage = new Map();
    const aliasKeysByPage = new Map();
    const tagsRawByPage = new Map();
    const tagKeysByPage = new Map();
    const knownRawByPage = new Map();
    const knowerKeysByPage = new Map();
    const selectiveByPage = new Map();
    const secondaryRawByPage = new Map();

    for (const row of db.prepare('SELECT page_id, alias_key, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
        pushGrouped(aliasesRawByPage, row.page_id, row.alias_raw);
        if (row.alias_key) pushGrouped(aliasKeysByPage, row.page_id, row.alias_key);
    }
    for (const row of db.prepare('SELECT page_id, tag_key, tag_raw FROM page_tags ORDER BY rowid ASC').all()) {
        pushGrouped(tagsRawByPage, row.page_id, row.tag_raw);
        let set = tagKeysByPage.get(row.page_id);
        if (!set) {
            set = new Set();
            tagKeysByPage.set(row.page_id, set);
        }
        if (row.tag_key) set.add(row.tag_key);
    }
    for (const row of db.prepare('SELECT page_id, knower_key, knower_raw FROM page_known_by ORDER BY rowid ASC').all()) {
        pushGrouped(knownRawByPage, row.page_id, row.knower_raw);
        let set = knowerKeysByPage.get(row.page_id);
        if (!set) {
            set = new Set();
            knowerKeysByPage.set(row.page_id, set);
        }
        if (row.knower_key) set.add(row.knower_key);
    }
    for (const row of db.prepare('SELECT page_id, selective_logic FROM page_selective_rules').all()) {
        selectiveByPage.set(row.page_id, row.selective_logic);
    }
    for (const row of db.prepare('SELECT page_id, secondary_raw FROM page_secondary_keys ORDER BY rowid ASC').all()) {
        pushGrouped(secondaryRawByPage, row.page_id, row.secondary_raw);
    }

    const emptySet = new Set();
    const pages = [];
    const selectivePages = [];
    const byPageId = new Map();
    const byRelPath = new Map();
    const byRelPathLower = new Map();
    const byTitleKey = new Map();
    const byEffectiveTitleKey = new Map();
    const byAliasKey = new Map();
    const claimedKeyOwners = new Map();
    const characterPages = [];
    const characterTitleTokenIndex = new Map();
    const characterTitleHashIndex = new Map();
    const characterTitleBigramIndex = new Map();

    for (let i = 0; i < pageRows.length; i++) {
        const row = pageRows[i];
        const aliases = aliasesRawByPage.get(row.page_id) ?? [];
        const aliasKeys = aliasKeysByPage.get(row.page_id) ?? [];
        const tags = tagsRawByPage.get(row.page_id) ?? [];
        const knownBy = knownRawByPage.get(row.page_id) ?? [];
        const selectiveLogic = selectiveByPage.get(row.page_id) ?? 'none';
        const secondaryKeys = secondaryRawByPage.get(row.page_id) ?? [];
        const pageIdLower = String(row.page_id ?? '').toLowerCase();
        const pageIdLookupKey = normalizeLookupKey(row.page_id);
        const relPathLower = String(row.rel_path ?? '').toLowerCase();
        const relKnowerKey = normalizeKnowerKey(row.rel_path);
        const relLookupKey = normalizeLookupKey(row.rel_path);
        const aliasLookupKeys = [];
        const seenAliasLk = new Set();
        for (let a = 0; a < aliases.length; a++) {
            const ak = normalizeLookupKey(aliases[a]);
            if (ak && !seenAliasLk.has(ak)) {
                seenAliasLk.add(ak);
                aliasLookupKeys.push(ak);
            }
        }
        const ragEnabledRaw = Number(row.rag_enabled ?? 1);
        const page = {
            pageId: row.page_id,
            relPath: row.rel_path,
            title: row.title,
            titleKey: row.title_key,
            entityType: row.entity_type,
            aliases,
            tags,
            visibility: row.visibility,
            knownBy,
            selectiveLogic,
            secondaryKeys,
            leadSummary: row.lead_summary,
            ragEnabled: ragEnabledRaw !== 0,
            ragEnabledRaw,
            isConstant: Number(row.is_constant ?? 0) !== 0,
            aliasKeys,
            tagKeySet: tagKeysByPage.get(row.page_id) ?? emptySet,
            knowerKeySet: knowerKeysByPage.get(row.page_id) ?? emptySet,
            pageIdLower,
            pageIdLookupKey,
            relPathLower,
            relKnowerKey,
            relLookupKey,
            aliasLookupKeys,
        };
        pages.push(page);
        if (selectiveLogic !== 'none' && secondaryKeys.length > 0) {
            selectivePages.push(page);
        }

        byPageId.set(page.pageId, page);
        byRelPath.set(page.relPath, page);
        pushGrouped(byRelPathLower, relPathLower, page);
        if (page.titleKey) {
            pushGrouped(byTitleKey, page.titleKey, page);
        }
        const effTitleKey = page.titleKey || normalizeLookupKey(page.title);
        if (effTitleKey) {
            pushGrouped(byEffectiveTitleKey, effTitleKey, page);
        }

        const seenDbAliasKey = new Set();
        for (let a = 0; a < aliasKeys.length; a++) {
            const ak = aliasKeys[a];
            if (!ak || seenDbAliasKey.has(ak)) continue;
            seenDbAliasKey.add(ak);
            pushGrouped(byAliasKey, ak, page);
        }

        const seenClaim = new Set();
        const ownerRec = { pageId: page.pageId, titleKey: page.titleKey || '', page };
        const recordClaim = k => {
            if (!k || seenClaim.has(k)) return;
            seenClaim.add(k);
            pushGrouped(claimedKeyOwners, k, ownerRec);
        };
        recordClaim(pageIdLower);
        recordClaim(pageIdLookupKey);
        recordClaim(relKnowerKey);
        recordClaim(relLookupKey);
        recordClaim(page.titleKey);
        for (let a = 0; a < aliasLookupKeys.length; a++) {
            recordClaim(aliasLookupKeys[a]);
        }

        if (page.entityType === 'character') {
            characterPages.push(page);
            const titleClean = String(page.title ?? '').normalize('NFC').replace(/[’']/g, "'");
            if (titleClean) {
                const toks = extractWordTokensWithOffsets(titleClean);
                const seenCharTok = new Set();
                for (let t = 0; t < toks.length; t++) {
                    const norm = toks[t].norm;
                    if (!seenCharTok.has(norm)) {
                        seenCharTok.add(norm);
                        pushGrouped(characterTitleTokenIndex, norm, page);
                    }
                }
                if (titleClean.includes('#')) {
                    const seenCharHash = new Set();
                    const suf = extractHashSuffixTokens(titleClean);
                    for (let h = 0; h < suf.length; h++) {
                        if (!seenCharHash.has(suf[h])) {
                            seenCharHash.add(suf[h]);
                            pushGrouped(characterTitleHashIndex, suf[h], page);
                        }
                    }
                    const pre = extractHashPrefixTokensWithOffsets(titleClean);
                    for (let h = 0; h < pre.length; h++) {
                        if (!seenCharHash.has(pre[h].norm)) {
                            seenCharHash.add(pre[h].norm);
                            pushGrouped(characterTitleHashIndex, pre[h].norm, page);
                        }
                    }
                }
                if (NON_ASCII_RE.test(titleClean) && UNSPACED_OR_CJK_SCRIPT_RE.test(titleClean)) {
                    const lowerTitle = titleClean.toLowerCase();
                    const seenBg = new Set();
                    for (let c = 0; c < lowerTitle.length - 1; c++) {
                        const bg = lowerTitle.slice(c, c + 2);
                        if (!seenBg.has(bg)) {
                            seenBg.add(bg);
                            pushGrouped(characterTitleBigramIndex, bg, page);
                        }
                    }
                }
            }
        }
    }

    const { byLookupKey: allByLookupKey } = buildPageLookupMaps(pages);

    // Sections + contiguous Int8 embedding matrix (never retaining raw `embedding_f32` buffers on sections).
    const rawSecRows = db.prepare(`
        SELECT section_id, page_id, section_ord, heading_path, context_header, raw_body, token_estimate, embedding_f32
        FROM sections
    `).all();

    const sections = new Array(rawSecRows.length);
    const sectionsById = new Map();
    const sectionsByPage = new Map();
    const sectionQualityById = new Map();
    const leafHeadingBySection = new Map();
    const headers = new Array(rawSecRows.length);
    const dimCounts = new Map();

    for (let i = 0; i < rawSecRows.length; i++) {
        const row = rawSecRows[i];
        const sec = {
            section_id: row.section_id,
            page_id: row.page_id,
            section_ord: row.section_ord,
            heading_path: row.heading_path,
            context_header: row.context_header,
            raw_body: row.raw_body,
            token_estimate: row.token_estimate,
        };
        sections[i] = sec;
        sectionsById.set(sec.section_id, sec);
        pushGrouped(sectionsByPage, sec.page_id, sec);
        sectionQualityById.set(sec.section_id, analyzeSectionBody(sec.raw_body));
        const page = byPageId.get(sec.page_id);
        leafHeadingBySection.set(sec.section_id, extractMeaningfulLeafHeading(sec.heading_path, page?.title ?? ''));

        if (row.embedding_f32) {
            const hdr = inspectVectorBlobHeader(row.embedding_f32);
            if (hdr && hdr.dim > 0) {
                headers[i] = hdr;
                dimCounts.set(hdr.dim, (dimCounts.get(hdr.dim) ?? 0) + 1);
            } else {
                headers[i] = null;
            }
        } else {
            headers[i] = null;
        }
    }

    let matrixDim = 0;
    let matrixRowCount = 0;
    for (const [dim, count] of dimCounts.entries()) {
        if (count > matrixRowCount || (count === matrixRowCount && dim > matrixDim)) {
            matrixRowCount = count;
            matrixDim = dim;
        }
    }

    const matrixInt8 = (matrixRowCount > 0 && matrixDim > 0)
        ? new Int8Array(matrixRowCount * matrixDim)
        : null;
    const matrixScales = (matrixRowCount > 0 && matrixDim > 0)
        ? new Float32Array(matrixRowCount)
        : null;
    const sectionRowById = new Map();
    const mixedDimVectors = new Map();
    let nextRow = 0;

    for (let i = 0; i < rawSecRows.length; i++) {
        const hdr = headers[i];
        if (!hdr) continue;
        const blob = rawSecRows[i].embedding_f32;
        const secId = rawSecRows[i].section_id;
        if (hdr.dim === matrixDim && matrixInt8 && matrixScales) {
            const decoded = decodeVectorBlobToInt8(blob, matrixInt8, nextRow * matrixDim);
            if (decoded && decoded.dim === matrixDim) {
                matrixScales[nextRow] = decoded.scale;
                sectionRowById.set(secId, nextRow);
                nextRow += 1;
            }
        } else {
            const vec = bufferToFloat32(blob);
            if (vec && vec.length > 0) {
                mixedDimVectors.set(secId, vec);
            }
        }
    }
    const embeddedCount = sectionRowById.size + mixedDimVectors.size;

    // Raw `page_links` + adjacency maps.
    const allLinks = db.prepare(
        'SELECT from_page_id, to_target_key, to_target_raw, relation_type FROM page_links',
    ).all();
    const outLinksByPage = new Map();
    const inLinksByTarget = new Map();
    for (let i = 0; i < allLinks.length; i++) {
        const link = allLinks[i];
        pushGrouped(outLinksByPage, link.from_page_id, link);
        if (link.to_target_key) {
            pushGrouped(inLinksByTarget, link.to_target_key, link);
        }
    }

    // Pre-indexed Gazetteer buckets covering all page titles, aliases, and meaningful leaf headings.
    const tokenBuckets = new Map();
    const hashBuckets = new Map();
    const unspacedBigramBuckets = new Map();
    const fallbackEntries = [];

    const addGazetteerEntry = (rawTerm, meta) => {
        const raw = String(rawTerm ?? '');
        if (!raw) return;
        const clean = NON_ASCII_RE.test(raw)
            ? raw.normalize('NFC').trim().replace(/[’']/g, "'")
            : raw.trim().replace(/[’']/g, "'");
        if (!clean) return;
        const anchor = extractGazetteerAnchor(clean);
        if (!anchor) return;
        const entry = {
            ...meta,
            term: clean,
            isShortHash: SHORT_HASH_ENTITY_RE.test(clean),
            isCjk: anchor.kind === 'unspaced',
        };
        if (anchor.kind === 'unspaced') {
            pushGrouped(unspacedBigramBuckets, anchor.keys[0], entry);
        } else if (anchor.kind === 'hash') {
            for (let k = 0; k < anchor.keys.length; k++) {
                pushGrouped(hashBuckets, anchor.keys[k], entry);
            }
        } else if (anchor.kind === 'token') {
            for (let k = 0; k < anchor.keys.length; k++) {
                pushGrouped(tokenBuckets, anchor.keys[k], entry);
            }
        } else {
            fallbackEntries.push(entry);
        }
    };

    for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        addGazetteerEntry(page.title, { kind: 'title', pageId: page.pageId, page });
        for (let a = 0; a < page.aliases.length; a++) {
            addGazetteerEntry(page.aliases[a], { kind: 'alias', pageId: page.pageId, page });
        }
    }
    for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        const leaf = leafHeadingBySection.get(sec.section_id);
        if (!leaf) continue;
        const page = byPageId.get(sec.page_id);
        if (!page) continue;
        addGazetteerEntry(leaf, {
            kind: 'heading',
            pageId: sec.page_id,
            sectionId: sec.section_id,
            page,
            sec,
            leafLower: leaf.toLowerCase(),
        });
    }

    const gazetteerIndex = {
        tokenBuckets,
        hashBuckets,
        unspacedBigramBuckets,
        fallbackEntries,
    };

    // Lazy per-section token entries (`enableUnspacedFts` true vs false).
    let tokenEntriesUnspaced = null;
    let tokenEntriesSpaced = null;

    // Lazy DF index (built on first `getTermDf()` call).
    let dfIndex = null;

    const findCharacterTitleCandidates = alias => {
        if (characterPages.length === 0) return EMPTY_ARRAY;
        const raw = String(alias ?? '');
        if (!raw) return EMPTY_ARRAY;
        const clean = NON_ASCII_RE.test(raw)
            ? raw.normalize('NFC').trim().replace(/[’']/g, "'")
            : raw.trim().replace(/[’']/g, "'");
        const anchor = extractGazetteerAnchor(clean);
        if (!anchor) return EMPTY_ARRAY;
        if (anchor.kind === 'unspaced') {
            return characterTitleBigramIndex.get(anchor.keys[0]) ?? EMPTY_ARRAY;
        }
        if (anchor.kind === 'fallback') {
            return characterPages;
        }
        const map = anchor.kind === 'hash' ? characterTitleHashIndex : characterTitleTokenIndex;
        if (anchor.keys.length === 1) {
            return map.get(anchor.keys[0]) ?? EMPTY_ARRAY;
        }
        const out = [];
        const seen = new Set();
        for (let k = 0; k < anchor.keys.length; k++) {
            const list = map.get(anchor.keys[k]);
            if (!list) continue;
            for (let i = 0; i < list.length; i++) {
                const p = list[i];
                if (!seen.has(p)) {
                    seen.add(p);
                    out.push(p);
                }
            }
        }
        return out;
    };

    return {
        pages,
        selectivePages,
        byPageId,
        byRelPath,
        byRelPathLower,
        byTitleKey,
        byEffectiveTitleKey,
        byAliasKey,
        allByLookupKey,
        claimedKeyOwners,
        characterPages,
        characterTitleTokenIndex,
        characterTitleHashIndex,
        characterTitleBigramIndex,
        findCharacterTitleCandidates,
        sections,
        sectionsById,
        sectionsByPage,
        sectionQualityById,
        leafHeadingBySection,
        matrixDim,
        matrixRowCount: nextRow,
        embeddedCount,
        allLinks,
        outLinksByPage,
        inLinksByTarget,
        gazetteerIndex,

        hasEmbedding(secId) {
            return sectionRowById.has(secId) || mixedDimVectors.has(secId);
        },

        scoreSection(secId, queryF32) {
            if (!queryF32) return null;
            const rowIdx = sectionRowById.get(secId);
            if (rowIdx !== undefined) {
                if (queryF32.length !== matrixDim) return null;
                return dotFloat32Int8(queryF32, matrixInt8, rowIdx * matrixDim, matrixDim, matrixScales[rowIdx]);
            }
            const mixed = mixedDimVectors.get(secId);
            if (mixed) {
                if (queryF32.length !== mixed.length) return null;
                return cosineDotNormalized(queryF32, mixed);
            }
            return null;
        },

        getSectionVector(secId) {
            const rowIdx = sectionRowById.get(secId);
            if (rowIdx !== undefined) {
                const vec = new Float32Array(matrixDim);
                const offset = rowIdx * matrixDim;
                const scale = matrixScales[rowIdx];
                for (let i = 0; i < matrixDim; i++) {
                    vec[i] = matrixInt8[offset + i] * scale;
                }
                return vec;
            }
            return mixedDimVectors.get(secId) ?? null;
        },

        getSectionTokenEntry(secId, enableUnspacedFts = true) {
            const useUnspaced = Boolean(enableUnspacedFts);
            let cache = useUnspaced ? tokenEntriesUnspaced : tokenEntriesSpaced;
            if (!cache) {
                cache = new Map();
                if (useUnspaced) {
                    tokenEntriesUnspaced = cache;
                } else {
                    tokenEntriesSpaced = cache;
                }
            }
            let entry = cache.get(secId);
            if (!entry) {
                const sec = sectionsById.get(secId);
                if (!sec) return null;
                const page = byPageId.get(sec.page_id);
                entry = buildSectionTokenEntry(page, sec, {
                    enableUnspacedSegmentation: useUnspaced,
                });
                cache.set(secId, entry);
            }
            return entry;
        },

        getDfIndex() {
            if (dfIndex) return dfIndex;
            const pageIds = new Array(pages.length);
            const pageNorms = new Array(pages.length);
            const secPageIds = [];
            const secNorms = [];
            const pageTokenPostings = new Map();
            const pageHashPostings = new Map();
            const secTokenPostings = new Map();
            const secHashPostings = new Map();
            const nonAsciiPageIndices = [];
            const nonAsciiSecIndices = [];
            let corpusHasNonAscii = false;

            for (let pIdx = 0; pIdx < pages.length; pIdx++) {
                const page = pages[pIdx];
                pageIds[pIdx] = page.pageId;
                const secs = sectionsByPage.get(page.pageId) ?? EMPTY_ARRAY;
                const parts = [page.title, ...(page.aliases ?? [])];
                for (let s = 0; s < secs.length; s++) {
                    const sec = secs[s];
                    const rawSec = `${sec.heading_path ?? ''}\n${sec.raw_body ?? ''}`;
                    const secHasNonAscii = NON_ASCII_RE.test(rawSec);
                    const secNorm = secHasNonAscii
                        ? rawSec.normalize('NFC').replace(/[’']/g, "'")
                        : rawSec.replace(/[’']/g, "'");
                    const sIdx = secNorms.length;
                    secPageIds.push(page.pageId);
                    secNorms.push(secNorm);
                    if (secHasNonAscii) {
                        corpusHasNonAscii = true;
                        nonAsciiSecIndices.push(sIdx);
                    }
                    indexDocTokensForDf(secNorm, sIdx, secHasNonAscii, secTokenPostings, secHashPostings);
                    parts.push(secNorm);
                }
                const joined = parts.join('\n');
                const pageHasNonAscii = NON_ASCII_RE.test(joined);
                const pageNorm = pageHasNonAscii
                    ? joined.normalize('NFC').replace(/[’']/g, "'")
                    : joined.replace(/[’']/g, "'");
                pageNorms[pIdx] = pageNorm;
                if (pageHasNonAscii) {
                    corpusHasNonAscii = true;
                    nonAsciiPageIndices.push(pIdx);
                }
                indexDocTokensForDf(pageNorm, pIdx, pageHasNonAscii, pageTokenPostings, pageHashPostings);
            }

            let unspacedIdx = null;
            dfIndex = {
                pageIds,
                pageNorms,
                secPageIds,
                secNorms,
                pageTokenPostings,
                pageHashPostings,
                secTokenPostings,
                secHashPostings,
                nonAsciiPageIndices,
                nonAsciiSecIndices,
                corpusHasNonAscii,
                ensureUnspacedIndex() {
                    if (unspacedIdx) return unspacedIdx;
                    const pageLower = new Array(pageNorms.length);
                    const secLower = new Array(secNorms.length);
                    const pageBigramPostings = new Map();
                    const secBigramPostings = new Map();
                    for (let i = 0; i < nonAsciiPageIndices.length; i++) {
                        const pIdx = nonAsciiPageIndices[i];
                        const norm = pageNorms[pIdx];
                        if (!UNSPACED_OR_CJK_SCRIPT_RE.test(norm)) continue;
                        const lower = norm.toLowerCase();
                        pageLower[pIdx] = lower;
                        indexUnspacedBigrams(lower, pIdx, pageBigramPostings);
                    }
                    for (let i = 0; i < nonAsciiSecIndices.length; i++) {
                        const sIdx = nonAsciiSecIndices[i];
                        const norm = secNorms[sIdx];
                        if (!UNSPACED_OR_CJK_SCRIPT_RE.test(norm)) continue;
                        const lower = norm.toLowerCase();
                        secLower[sIdx] = lower;
                        indexUnspacedBigrams(lower, sIdx, secBigramPostings);
                    }
                    unspacedIdx = { pageLower, secLower, pageBigramPostings, secBigramPostings };
                    return unspacedIdx;
                },
            };
            return dfIndex;
        },
    };
}

/**
 * In-memory equivalent of `queryAllowedPageIdsSql()` over a hydrated vault snapshot.
 * Evaluates exact DB `rag_enabled`, `visibility`, `page_known_by.knower_key`,
 * `page_tags.tag_key`, `pages.entity_type`, and `pages.rel_path` predicates.
 */
export function filterAllowedPagesFromSnapshot(snap, {
    characterMode = 'character',
    activeIdentityKeys = [],
    requiredTags = [],
    excludedTags = [],
    entityTypes = [],
    disabledRelPaths = [],
} = {}) {
    const knowerKeys = characterMode !== 'world_narrator'
        ? normalizeIdentityKeyList(activeIdentityKeys)
        : null;
    const normRequiredTags = normalizeTagFilterList(requiredTags);
    const normExcludedTags = normalizeTagFilterList(excludedTags);
    const normEntityTypes = normalizeEntityTypeFilterList(entityTypes);
    const entityTypeSet = normEntityTypes.length > 0 ? new Set(normEntityTypes) : null;
    const disabledSet = normalizeRelPathSet(disabledRelPaths);

    const allowedIds = new Set();
    const pages = snap.pages;
    for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        if (page.ragEnabledRaw !== 1) continue;
        if (disabledSet.size > 0 && disabledSet.has(page.relPath)) continue;
        if (entityTypeSet && !entityTypeSet.has(page.entityType)) continue;
        if (characterMode !== 'world_narrator' && page.visibility === 'secret') {
            if (!knowerKeys || knowerKeys.length === 0) continue;
            let known = false;
            for (let k = 0; k < knowerKeys.length; k++) {
                if (page.knowerKeySet.has(knowerKeys[k])) {
                    known = true;
                    break;
                }
            }
            if (!known) continue;
        }
        if (normRequiredTags.length > 0) {
            let hasReq = false;
            for (let t = 0; t < normRequiredTags.length; t++) {
                if (page.tagKeySet.has(normRequiredTags[t])) {
                    hasReq = true;
                    break;
                }
            }
            if (!hasReq) continue;
        }
        if (normExcludedTags.length > 0) {
            let hasExcl = false;
            for (let t = 0; t < normExcludedTags.length; t++) {
                if (page.tagKeySet.has(normExcludedTags[t])) {
                    hasExcl = true;
                    break;
                }
            }
            if (hasExcl) continue;
        }
        allowedIds.add(page.pageId);
    }
    return allowedIds;
}

/**
 * O(1) snapshot-backed equivalent of `_resolveCanonicalIdentityInternal`, preserving all 4
 * precedence tiers, same-tier duplicate fail-closed semantics, and `isUnambiguouslyOwnedKey`.
 */
export function resolveCanonicalIdentityFromSnapshot(snap, rawName, { allowAliasTier = true } = {}) {
    const rawStr = String(rawName ?? '').trim();
    const key = normalizeLookupKey(rawStr);
    if (!key) {
        return {
            keys: new Set(),
            canonicalBridgeKeys: [],
            matchedPageIds: [],
            matchTier: null,
            matchedTitleKeys: [],
            ambiguousMatch: false,
            ambiguousMatchTier: null,
        };
    }

    let unwrappedRaw = rawStr;
    if (rawStr.startsWith('[[') && rawStr.endsWith(']]') && rawStr.length >= 4) {
        const inner = rawStr.slice(2, -2);
        if (!inner.includes('[[') && !inner.includes(']]')) {
            unwrappedRaw = splitWikilinkTarget(inner).targetRaw;
        }
    }
    const relCandidate = unwrappedRaw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const relMdCandidate = relCandidate && !relCandidate.toLowerCase().endsWith('.md')
        ? `${relCandidate}.md`
        : relCandidate;

    const keys = new Set([key]);
    const failClosed = (ambiguousMatchTier = null) => ({
        keys,
        canonicalBridgeKeys: [],
        matchedPageIds: [],
        matchTier: null,
        matchedTitleKeys: [],
        ambiguousMatch: ambiguousMatchTier !== null,
        ambiguousMatchTier,
    });

    let matchedPage = null;
    let matchTier = null;

    // Tier 1: exact page_id
    const p1Raw = snap.byPageId.get(rawStr);
    const p1Key = rawStr !== key ? snap.byPageId.get(key) : null;
    if (p1Raw || p1Key) {
        if (p1Raw && p1Key && p1Raw.pageId !== p1Key.pageId) {
            // exactRaw prefers `page_id === rawStr`
            matchedPage = p1Raw;
        } else {
            matchedPage = p1Raw ?? p1Key;
        }
        matchTier = 1;
    }

    // Tier 2: exact rel_path
    if (!matchedPage) {
        const p2Rel = relCandidate ? snap.byRelPath.get(relCandidate) : null;
        const p2Md = relMdCandidate && relMdCandidate !== relCandidate
            ? snap.byRelPath.get(relMdCandidate)
            : null;
        if (p2Rel || p2Md) {
            matchedPage = p2Rel ?? p2Md;
            matchTier = 2;
        }
    }

    // Tier 3: exact title_key (+ strict hyphenated-stem fallback)
    if (!matchedPage) {
        const t3 = snap.byTitleKey.get(key);
        if (t3 && t3.length > 0) {
            if (t3.length > 1) return failClosed(3);
            matchedPage = t3[0];
            matchTier = 3;
        } else if (key.includes('-')) {
            const stemCands = snap.byTitleKey.get(key.replace(/-/g, ' '));
            if (stemCands && stemCands.length > 0) {
                let found = null;
                for (let i = 0; i < stemCands.length; i++) {
                    const p = stemCands[i];
                    if (p.relLookupKey === key || p.pageIdLookupKey === key) {
                        if (found && found.pageId !== p.pageId) return failClosed(3);
                        found = p;
                    }
                }
                if (found) {
                    matchedPage = found;
                    matchTier = 3;
                }
            }
        }
    }

    // Tier 4: page_aliases.alias_key (ONLY when Tiers 1-3 matched 0 rows; fails closed when ambiguous!)
    if (!matchedPage && allowAliasTier) {
        const t4 = snap.byAliasKey.get(key);
        if (t4 && t4.length === 1) {
            matchedPage = t4[0];
            matchTier = 4;
        } else if (t4 && t4.length > 1) {
            return failClosed(4);
        }
    }

    if (!matchedPage) {
        return failClosed(null);
    }

    const pid = matchedPage.pageId;
    const matchedPageIds = [pid];
    const matchedTitleKeys = matchedPage.titleKey ? [matchedPage.titleKey] : [];
    keys.add(pid);
    keys.add(matchedPage.pageIdLower);

    const normRelNoExt = matchedPage.relKnowerKey;
    if (normRelNoExt) {
        keys.add(normRelNoExt);
    }

    const hasOtherPrimary = candKey => {
        const pById = snap.byPageId.get(candKey);
        if (pById && pById.pageId !== pid) return true;
        const byTk = snap.byTitleKey.get(candKey);
        if (byTk && byTk.some(p => p.pageId !== pid)) return true;
        const byRel1 = snap.byRelPathLower.get(candKey);
        if (byRel1 && byRel1.some(p => p.pageId !== pid)) return true;
        const byRel2 = snap.byRelPathLower.get(`${candKey}.md`);
        if (byRel2 && byRel2.some(p => p.pageId !== pid)) return true;
        return false;
    };

    const isUnambiguouslyOwnedKey = candKey => {
        if (!candKey) return false;
        if (hasOtherPrimary(candKey)) return false;
        const ownsPrimary =
            pid === candKey ||
            matchedPage.pageIdLower === candKey ||
            normRelNoExt === candKey ||
            matchedPage.titleKey === candKey;
        if (ownsPrimary) return true;
        const byAk = snap.byAliasKey.get(candKey);
        return !(byAk && byAk.some(p => p.pageId !== pid));
    };

    if (matchedPage.titleKey && isUnambiguouslyOwnedKey(matchedPage.titleKey)) {
        keys.add(matchedPage.titleKey);
        const slashIdx = normRelNoExt ? normRelNoExt.lastIndexOf('/') : -1;
        const relDir = slashIdx > 0 ? normRelNoExt.slice(0, slashIdx) : '.';
        if (relDir && relDir !== '.') {
            keys.add(`${relDir}/${matchedPage.titleKey}`);
        }
    }
    if (matchedPage.pageIdLookupKey && isUnambiguouslyOwnedKey(matchedPage.pageIdLookupKey)) {
        keys.add(matchedPage.pageIdLookupKey);
    }
    if (matchedPage.relLookupKey && isUnambiguouslyOwnedKey(matchedPage.relLookupKey)) {
        keys.add(matchedPage.relLookupKey);
    }
    for (let i = 0; i < matchedPage.aliasKeys.length; i++) {
        const ak = matchedPage.aliasKeys[i];
        if (ak && isUnambiguouslyOwnedKey(ak)) {
            keys.add(ak);
        }
    }

    const canonicalBridgeKeys = [];
    if (matchedPage.titleKey) canonicalBridgeKeys.push(matchedPage.titleKey);
    if (pid && !canonicalBridgeKeys.includes(pid)) {
        canonicalBridgeKeys.push(pid);
    }

    return {
        keys,
        canonicalBridgeKeys,
        matchedPageIds,
        matchTier,
        matchedTitleKeys,
        ambiguousMatch: false,
        ambiguousMatchTier: null,
    };
}

/**
 * O(1) snapshot-backed equivalent of `_collectUnambiguousKnowerTermsForPage` across 1..N tier snapshots,
 * respecting `_isDistinctKnowerEntity` same-tier vs cross-tier rules and the auto-stem character-title guard.
 */
export function _collectUnambiguousKnowerTermsFromSnapshots(knowerPage, knowerTierIdx, tierSnaps) {
    if (!knowerPage || !Array.isArray(tierSnaps) || tierSnaps.length === 0) return [];
    const terms = [];
    const titleKey = knowerPage.titleKey || normalizeLookupKey(knowerPage.title);
    const knowerSnap = tierSnaps[knowerTierIdx];
    const sameTierTitlePages = (titleKey && knowerSnap)
        ? knowerSnap.byEffectiveTitleKey.get(titleKey)
        : null;
    const hasSameTierTitleDuplicate = Boolean(
        sameTierTitlePages && sameTierTitlePages.some(p => p.pageId !== knowerPage.pageId),
    );
    if (knowerPage.title && !hasSameTierTitleDuplicate) {
        terms.push(knowerPage.title);
    }

    const knowerStemKey = knowerPage.relLookupKey ?? normalizeLookupKey(knowerPage.relPath);
    const aliases = knowerPage.aliases ?? EMPTY_ARRAY;
    for (let a = 0; a < aliases.length; a++) {
        const alias = aliases[a];
        const ak = normalizeLookupKey(alias);
        if (!ak) continue;
        const isAutoStem = ak === knowerStemKey;
        let claimedByDistinctEntity = false;

        for (let tIdx = 0; tIdx < tierSnaps.length && !claimedByDistinctEntity; tIdx++) {
            const owners = tierSnaps[tIdx].claimedKeyOwners.get(ak);
            if (!owners) continue;
            for (let o = 0; o < owners.length; o++) {
                if (_isDistinctKnowerEntity(knowerPage, knowerTierIdx, owners[o].page, tIdx)) {
                    claimedByDistinctEntity = true;
                    break;
                }
            }
        }

        if (!claimedByDistinctEntity && isAutoStem) {
            for (let tIdx = 0; tIdx < tierSnaps.length && !claimedByDistinctEntity; tIdx++) {
                const charCands = tierSnaps[tIdx].findCharacterTitleCandidates(alias);
                for (let c = 0; c < charCands.length; c++) {
                    const otherPage = charCands[c];
                    if (
                        _isDistinctKnowerEntity(knowerPage, knowerTierIdx, otherPage, tIdx)
                        && matchesGazetteerTerm(alias, otherPage.title)
                    ) {
                        claimedByDistinctEntity = true;
                        break;
                    }
                }
            }
        }

        if (!claimedByDistinctEntity) {
            terms.push(alias);
        }
    }
    return terms;
}

/**
 * HippoRAG 2-style Pass-2 1-hop scale-invariant target-degree-damped Personalized PageRank (PPR).
 * Key-agnostic pure-JS implementation (single-vault `pageId` or multi-vault composite `qPageId`)
 * using `Float64Array` CSR sparse storage and deterministic code-unit tie-breaking for bit-for-bit
 * Node and Nimo WASM parity.
 *
 * Returns `null` when `|V| < 3`, `totalEdges === 0`, or zero eligible seeds exist in `V`;
 * otherwise returns `{ pprByPageId, seedCount, vertexCount, edgeCount, maxNonSeedDiffused }`
 * with a sparse `Map<key, { relPpr, seededNbrs, diffused }>` emitting only entries where
 * `relPpr > 0 || seededNbrs > 0`.
 */
export function computeTargetDegreeDampedPpr({
    allowedEntries = [],
    byLookupKey = null,
    linkEdges = [],
    fused = [],
    getEntryKey = e => e?.pageId,
    getEntryPage = e => e,
    getFusedKey = h => h?.page?.pageId,
    isConstantEntry = e => Boolean(getEntryPage(e)?.isConstant),
    isBlockedEntry = () => false,
    isSelfCardKey = null,
    characterMode = 'character',
    outWeight = 1.0,
    inWeight = 0.6,
    damping = 0.50,
    iters = 10,
    maxSeeds = 8,
    minSeedRatio = 0.42,
    aliasSeedMult = 1.5,
    selfCardSeedMult = 0.45,
    minDiffusedFloor = 0.005,
    minDenomFloor = 0.015,
} = {}) {
    if (
        !Array.isArray(allowedEntries)
        || allowedEntries.length < 3
        || !byLookupKey
        || !Array.isArray(linkEdges)
        || linkEdges.length === 0
        || !Array.isArray(fused)
        || fused.length === 0
    ) {
        return null;
    }

    const safeMaxSeeds = Math.max(0, Math.floor(Number.isFinite(maxSeeds) ? maxSeeds : 8));
    if (safeMaxSeeds === 0) return null;
    const safeOutWeight = Number.isFinite(outWeight) && outWeight > 0 ? outWeight : 0;
    const safeInWeight = Number.isFinite(inWeight) && inWeight > 0 ? inWeight : 0;
    if (safeOutWeight === 0 && safeInWeight === 0) return null;
    const safeDamping = Number.isFinite(damping) ? Math.min(1, Math.max(0, damping)) : 0.50;
    const safeIters = Math.max(0, Math.floor(Number.isFinite(iters) ? iters : 10));

    // 1. Build eligible vertex set V (excluding constant hubs and selective/epistemic-blocked pages).
    const vertexKeys = [];
    const vertexIdxByKey = new Map();
    for (let i = 0; i < allowedEntries.length; i++) {
        const entry = allowedEntries[i];
        if (!entry) continue;
        if (isConstantEntry(entry) || isBlockedEntry(entry)) continue;
        const key = getEntryKey(entry);
        if (key === null || key === undefined || key === '') continue;
        if (vertexIdxByKey.has(key)) continue;
        vertexIdxByKey.set(key, vertexKeys.length);
        vertexKeys.push(key);
    }
    const n = vertexKeys.length;
    if (n < 3) return null;

    // 2. Filter `fused` strictly to V BEFORE computing `topSeedRrf`, sorting, and slicing top `maxSeeds`.
    const seedAgg = new Map();
    for (let i = 0; i < fused.length; i++) {
        const hit = fused[i];
        if (!hit) continue;
        const key = getFusedKey(hit);
        const u = vertexIdxByKey.get(key);
        if (u === undefined) continue;
        const rrf = Number(hit.rrfScore);
        if (!Number.isFinite(rrf) || !(rrf > 0)) continue;
        const hasAlias = hit.rAlias !== null && hit.rAlias !== undefined;
        const prev = seedAgg.get(key);
        if (!prev) {
            seedAgg.set(key, { key, idx: u, bestRrf: rrf, hasAlias });
        } else {
            if (rrf > prev.bestRrf) prev.bestRrf = rrf;
            if (hasAlias) prev.hasAlias = true;
        }
    }
    if (seedAgg.size === 0) return null;

    const sortedSeeds = [...seedAgg.values()].sort((a, b) => {
        if (b.bestRrf !== a.bestRrf) return b.bestRrf - a.bestRrf;
        const ka = String(a.key);
        const kb = String(b.key);
        if (ka < kb) return -1;
        if (ka > kb) return 1;
        return 0;
    });

    const topSeedRrf = sortedSeeds[0].bestRrf;
    if (!(topSeedRrf > 0)) return null;
    const denomSeedRrf = Math.max(1e-9, topSeedRrf);
    const seedFloor = minSeedRatio * topSeedRrf;
    const applySelfCardDiscount = characterMode === 'character' && typeof isSelfCardKey === 'function';

    const chosenSeeds = [];
    let wSum = 0;
    for (let i = 0; i < sortedSeeds.length && chosenSeeds.length < safeMaxSeeds; i++) {
        const s = sortedSeeds[i];
        if (s.bestRrf < seedFloor) break;
        const ratio = s.bestRrf / denomSeedRrf;
        let w = ratio * ratio;
        if (s.hasAlias) w *= aliasSeedMult;
        if (applySelfCardDiscount && isSelfCardKey(s.key)) w *= selfCardSeedMult;
        if (Number.isFinite(w) && w > 0) {
            chosenSeeds.push({ idx: s.idx, weight: w });
            wSum += w;
        }
    }
    if (chosenSeeds.length === 0 || !(wSum > 0)) return null;

    // 3. Build directed weighted adjacency strictly inside V (no self-loops, max weight per directed pair).
    const adj = new Map();
    const touched = new Uint8Array(n);
    const deg = new Float64Array(n);
    const addDirectedEdge = (srcIdx, dstIdx, weight) => {
        if (!(weight > 0) || srcIdx === dstIdx) return;
        let nbrs = adj.get(srcIdx);
        if (!nbrs) {
            nbrs = new Map();
            adj.set(srcIdx, nbrs);
        }
        const prev = nbrs.get(dstIdx);
        if (prev === undefined) {
            nbrs.set(dstIdx, weight);
            deg[srcIdx] += weight;
            touched[srcIdx] = 1;
            touched[dstIdx] = 1;
        } else if (weight > prev) {
            nbrs.set(dstIdx, weight);
            deg[srcIdx] += weight - prev;
        }
    };

    let hasAnyDirectedEdge = false;
    for (let i = 0; i < linkEdges.length; i++) {
        const edge = linkEdges[i];
        if (!edge) continue;
        const u = vertexIdxByKey.get(edge.fromKey);
        if (u === undefined) continue;
        const targetEntry = byLookupKey.get(edge.toTargetKey);
        if (!targetEntry) continue;
        const v = vertexIdxByKey.get(getEntryKey(targetEntry));
        if (v === undefined || v === u) continue;
        if (safeOutWeight > 0) {
            addDirectedEdge(u, v, safeOutWeight);
            hasAnyDirectedEdge = true;
        }
        if (safeInWeight > 0) {
            addDirectedEdge(v, u, safeInWeight);
            hasAnyDirectedEdge = true;
        }
    }
    if (!hasAnyDirectedEdge) return null;

    const p0 = new Float64Array(n);
    const seedIndices = new Int32Array(chosenSeeds.length);
    const seedIdxSet = new Uint8Array(n);
    for (let i = 0; i < chosenSeeds.length; i++) {
        const { idx, weight } = chosenSeeds[i];
        seedIndices[i] = idx;
        seedIdxSet[idx] = 1;
        p0[idx] = weight / wSum;
        touched[idx] = 1;
    }

    // 4. Build target-degree-damped CSR transition matrix over active vertices in canonical index order.
    const activeNodes = [];
    let maxEdgeSlots = 0;
    const invSqrtDeg = new Float64Array(n);
    for (let u = 0; u < n; u++) {
        if (!touched[u]) continue;
        activeNodes.push(u);
        if (deg[u] > 0) {
            invSqrtDeg[u] = 1 / Math.sqrt(deg[u]);
        }
        const nbrs = adj.get(u);
        if (nbrs) maxEdgeSlots += nbrs.size;
    }
    const activeCount = activeNodes.length;
    const rowPtr = new Int32Array(n + 1);
    const colIdx = new Int32Array(maxEdgeSlots);
    const prob = new Float64Array(maxEdgeSlots);

    let cursor = 0;
    let prevRowNode = -1;
    for (let ai = 0; ai < activeCount; ai++) {
        const u = activeNodes[ai];
        for (let k = prevRowNode + 1; k <= u; k++) {
            rowPtr[k] = cursor;
        }
        prevRowNode = u;

        const nbrs = adj.get(u);
        if (nbrs && nbrs.size > 0) {
            const dstList = [...nbrs.keys()];
            if (dstList.length > 1) {
                dstList.sort((a, b) => a - b);
            }
            let rawSum = 0;
            for (let j = 0; j < dstList.length; j++) {
                const v = dstList[j];
                rawSum += nbrs.get(v) * invSqrtDeg[v];
            }
            if (rawSum > 0) {
                const invRawSum = 1 / rawSum;
                for (let j = 0; j < dstList.length; j++) {
                    const v = dstList[j];
                    colIdx[cursor] = v;
                    prob[cursor] = nbrs.get(v) * invSqrtDeg[v] * invRawSum;
                    cursor += 1;
                }
            }
        }
    }
    for (let k = prevRowNode + 1; k <= n; k++) {
        rowPtr[k] = cursor;
    }
    const totalEdges = cursor;
    if (totalEdges === 0) return null;

    // 5. Count distinct adjacent seeds (`s !== u`, either direction) for each vertex in V.
    const seededNbrsCount = new Int32Array(n);
    for (let si = 0; si < seedIndices.length; si++) {
        const s = seedIndices[si];
        const start = rowPtr[s];
        const end = rowPtr[s + 1];
        for (let ei = start; ei < end; ei++) {
            seededNbrsCount[colIdx[ei]] += 1;
        }
    }

    // 6. Run damped power iteration folding dangling-node probability mass into teleportation.
    let p = new Float64Array(n);
    let nextP = new Float64Array(n);
    for (let si = 0; si < seedIndices.length; si++) {
        const s = seedIndices[si];
        p[s] = p0[s];
    }

    const oneMinusDamping = 1 - safeDamping;
    for (let it = 0; it < safeIters; it++) {
        for (let ai = 0; ai < activeCount; ai++) {
            nextP[activeNodes[ai]] = 0;
        }
        let dangling = 0;
        for (let ai = 0; ai < activeCount; ai++) {
            const u = activeNodes[ai];
            const pu = p[u];
            if (pu === 0) continue;
            const start = rowPtr[u];
            const end = rowPtr[u + 1];
            if (start === end) {
                dangling += pu;
                continue;
            }
            const scaled = safeDamping * pu;
            for (let ei = start; ei < end; ei++) {
                nextP[colIdx[ei]] += scaled * prob[ei];
            }
        }
        const teleScale = oneMinusDamping + safeDamping * dangling;
        for (let si = 0; si < seedIndices.length; si++) {
            const s = seedIndices[si];
            nextP[s] += teleScale * p0[s];
        }
        const tmp = p;
        p = nextP;
        nextP = tmp;
    }

    // 7. Subtract teleport baseline and locally normalize strictly against non-seed diffused mass.
    let maxNonSeedDiffused = 0;
    for (let ai = 0; ai < activeCount; ai++) {
        const u = activeNodes[ai];
        const d = p[u] - oneMinusDamping * p0[u];
        const diffused = d > 0 ? d : 0;
        nextP[u] = diffused;
        if (!seedIdxSet[u] && diffused > maxNonSeedDiffused) {
            maxNonSeedDiffused = diffused;
        }
    }

    const denom = Math.max(maxNonSeedDiffused, minDenomFloor);
    const pprByPageId = new Map();
    for (let ai = 0; ai < activeCount; ai++) {
        const u = activeNodes[ai];
        const diffused = nextP[u];
        const relPpr = diffused >= minDiffusedFloor
            ? Math.min(1, diffused / denom)
            : 0;
        const seededNbrs = seededNbrsCount[u];
        if (relPpr > 0 || seededNbrs > 0) {
            pprByPageId.set(vertexKeys[u], { relPpr, seededNbrs, diffused });
        }
    }

    return {
        pprByPageId,
        seedCount: seedIndices.length,
        vertexCount: n,
        edgeCount: totalEdges,
        maxNonSeedDiffused,
    };
}

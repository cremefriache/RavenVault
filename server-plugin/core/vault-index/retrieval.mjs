/**
 * RavenVault 4NF SQL identity/visibility queries and single-vault 4-signal hybrid retrieval.
 */
import path from 'node:path';
import { isEphemeralDbDriver } from '../db-driver.mjs';
import {
    COMPACT_MAX_BUDGET_TOKENS,
    COMPACT_MODE,
    hashCompactSourceBody,
} from '../lore-compactor.mjs';
import {
    estimateTokens,
    normalizeLookupKey,
    normalizePredicate,
    splitWikilinkTarget,
} from '../markdown-parser.mjs';
import { hasCompactProjectionsTable } from './schema.mjs';
import {
    buildSafeFts5Query,
    CROSS_TURN_FOLLOWUP_RE,
    CROSS_TURN_NON_EN_FOLLOWUP_RE,
    EXPLICIT_ALIAS_RRF_FLOOR_RATIO,
    extractSearchTerms,
    MAX_PRIOR_CARRYOVER_PAGES,
    normalizeEntityTypeFilterList,
    normalizeIdentityKeyList,
    normalizeKnowerKey,
    normalizeRelPathSet,
    normalizeTagFilterList,
    normalizeTagKey,
    PASS_RRF_FLOOR_RATIO,
    PASS1_MAX_SKIPS,
    PASS1_MIN_REMAINING_TOKENS,
    PASS2_SNIPPET_MAX_TOKENS,
    PASS2_TAIL_NEIGHBOR_MIN_HIT_ORDER,
    PASS2_TAIL_NEIGHBOR_MIN_QUERY_SCORE,
    PRIOR_CARRYOVER_WEIGHT,
    PRIOR_CONTEXT_CARRYOVER_TAIL_CHARS,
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
    buildPageLookupMaps,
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

export function hydratePagesWithJunctionsImpl(pageRows, { filterByPageIds = false } = {}) {
    if (!pageRows || pageRows.length === 0) return [];
    const aliasesByPage = new Map();
    const tagsByPage = new Map();
    const knownByPage = new Map();
    const selectiveByPage = new Map();
    const secondaryKeysByPage = new Map();

    const pushGrouped = (map, pageId, val) => {
        if (!map.has(pageId)) map.set(pageId, []);
        map.get(pageId).push(val);
    };

    if (!filterByPageIds) {
        for (const row of this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
            pushGrouped(aliasesByPage, row.page_id, row.alias_raw);
        }
        for (const row of this.db.prepare('SELECT page_id, tag_raw FROM page_tags ORDER BY rowid ASC').all()) {
            pushGrouped(tagsByPage, row.page_id, row.tag_raw);
        }
        for (const row of this.db.prepare('SELECT page_id, knower_raw FROM page_known_by ORDER BY rowid ASC').all()) {
            pushGrouped(knownByPage, row.page_id, row.knower_raw);
        }
        for (const row of this.db.prepare('SELECT page_id, selective_logic FROM page_selective_rules').all()) {
            selectiveByPage.set(row.page_id, row.selective_logic);
        }
        for (const row of this.db.prepare('SELECT page_id, secondary_raw FROM page_secondary_keys ORDER BY rowid ASC').all()) {
            pushGrouped(secondaryKeysByPage, row.page_id, row.secondary_raw);
        }
    } else {
        const ids = pageRows.map(r => r.page_id);
        const CHUNK = 400;
        for (let i = 0; i < ids.length; i += CHUNK) {
            const slice = ids.slice(i, i + CHUNK);
            const placeholders = slice.map(() => '?').join(', ');
            for (const row of this.db.prepare(`SELECT page_id, alias_raw FROM page_aliases WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                pushGrouped(aliasesByPage, row.page_id, row.alias_raw);
            }
            for (const row of this.db.prepare(`SELECT page_id, tag_raw FROM page_tags WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                pushGrouped(tagsByPage, row.page_id, row.tag_raw);
            }
            for (const row of this.db.prepare(`SELECT page_id, knower_raw FROM page_known_by WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                pushGrouped(knownByPage, row.page_id, row.knower_raw);
            }
            for (const row of this.db.prepare(`SELECT page_id, selective_logic FROM page_selective_rules WHERE page_id IN (${placeholders})`).all(...slice)) {
                selectiveByPage.set(row.page_id, row.selective_logic);
            }
            for (const row of this.db.prepare(`SELECT page_id, secondary_raw FROM page_secondary_keys WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                pushGrouped(secondaryKeysByPage, row.page_id, row.secondary_raw);
            }
        }
    }

    return pageRows.map(row => ({
        pageId: row.page_id,
        relPath: row.rel_path,
        title: row.title,
        titleKey: row.title_key,
        entityType: row.entity_type,
        aliases: aliasesByPage.get(row.page_id) ?? [],
        tags: tagsByPage.get(row.page_id) ?? [],
        visibility: row.visibility,
        knownBy: knownByPage.get(row.page_id) ?? [],
        selectiveLogic: selectiveByPage.get(row.page_id) ?? 'none',
        secondaryKeys: secondaryKeysByPage.get(row.page_id) ?? [],
        leadSummary: row.lead_summary,
        ragEnabled: Number(row.rag_enabled ?? 1) !== 0,
        isConstant: Number(row.is_constant ?? 0) !== 0,
    }));
}

export function hydratePagesByIdsImpl(pageIds) {
    if (!Array.isArray(pageIds) || pageIds.length === 0) return [];
    const uniqueIds = [...new Set(pageIds.filter(Boolean))];
    if (uniqueIds.length === 0) return [];
    const pageRows = [];
    const CHUNK = 400;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
        const slice = uniqueIds.slice(i, i + CHUNK);
        const placeholders = slice.map(() => '?').join(', ');
        const rows = this.db
            .prepare(`SELECT * FROM pages WHERE page_id IN (${placeholders})`)
            .all(...slice);
        pageRows.push(...rows);
    }
    pageRows.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
    return this._hydratePagesWithJunctions(pageRows, { filterByPageIds: true });
}

export function readAllPagesImpl() {
    this._assertOpen();
    const rows = this.db.prepare('SELECT * FROM pages ORDER BY rel_path ASC').all();
    return this._hydratePagesWithJunctions(rows, { filterByPageIds: false });
}

export function buildResolveIdentitySqlImpl(rawName) {
    const rawStr = String(rawName ?? '').trim();
    const key = normalizeLookupKey(rawStr);
    if (!key) return null;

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

    return {
        key,
        rawStr,
        relCandidate,
        tiers: [
            {
                tier: 1,
                sql: 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.page_id IN (?, ?)',
                params: [rawStr, key],
            },
            {
                tier: 2,
                sql: 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.rel_path IN (?, ?)',
                params: [relCandidate, relMdCandidate],
            },
            {
                tier: 3,
                sql: 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.title_key = ?',
                params: [key],
            },
            {
                tier: 4,
                sql: `
                    SELECT pages.page_id, pages.rel_path, pages.title_key
                    FROM page_aliases
                    CROSS JOIN pages ON pages.page_id = page_aliases.page_id
                    WHERE page_aliases.alias_key = ?
                `,
                params: [key],
            },
        ],
        stemSql: key.includes('-')
            ? 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.title_key = ?'
            : null,
        stemParams: key.includes('-') ? [key.replace(/-/g, ' ')] : [],
    };
}

export function resolveCanonicalIdentityInternalImpl(rawName, { allowAliasTier = true } = {}) {
    this._assertOpen();
    const built = this._buildResolveIdentitySql(rawName);
    if (!built) {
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
    const { key, rawStr, relCandidate, tiers, stemSql, stemParams } = built;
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

    const uniqueByPageId = rows => {
        const map = new Map();
        for (const row of rows) map.set(row.page_id, row);
        return map;
    };

    let matchedRow = null;
    let matchTier = null;

    // Tier 1: exact page_id
    const t1 = this.db.prepare(tiers[0].sql).all(...tiers[0].params);
    if (t1.length > 0) {
        const exactRaw = t1.length > 1 ? t1.filter(r => r.page_id === rawStr) : t1;
        const byId = uniqueByPageId(exactRaw.length > 0 ? exactRaw : t1);
        if (byId.size > 1) return failClosed(1);
        matchedRow = [...byId.values()][0];
        matchTier = 1;
    }

    // Tier 2: exact rel_path
    if (!matchedRow) {
        const t2 = this.db.prepare(tiers[1].sql).all(...tiers[1].params);
        if (t2.length > 0) {
            const exactRel = t2.length > 1 ? t2.filter(r => r.rel_path === relCandidate) : t2;
            const byId = uniqueByPageId(exactRel.length > 0 ? exactRel : t2);
            if (byId.size > 1) return failClosed(2);
            matchedRow = [...byId.values()][0];
            matchTier = 2;
        }
    }

    // Tier 3: exact title_key (+ strict hyphenated-stem fallback ONLY when title_key matched 0 rows;
    // fails closed when >1 distinct pages share the exact title_key or stem!)
    if (!matchedRow) {
        const t3 = this.db.prepare(tiers[2].sql).all(...tiers[2].params);
        if (t3.length > 0) {
            const byId = uniqueByPageId(t3);
            if (byId.size > 1) return failClosed(3);
            matchedRow = [...byId.values()][0];
            matchTier = 3;
        } else if (stemSql) {
            // Only allow hyphenated-stem -> spaced-title resolution when the page's actual file stem
            // or page_id matches `key`, preventing cross-character conflation (e.g. `Jean-Paul` vs `Jean Paul`).
            const stemMatches = this.db
                .prepare(stemSql)
                .all(...stemParams)
                .filter(row => normalizeLookupKey(row.rel_path) === key || normalizeLookupKey(row.page_id) === key);
            if (stemMatches.length > 0) {
                const byId = uniqueByPageId(stemMatches);
                if (byId.size > 1) return failClosed(3);
                matchedRow = [...byId.values()][0];
                matchTier = 3;
            }
        }
    }

    // Tier 4: page_aliases.alias_key (ONLY when Tiers 1-3 matched 0 rows; fails closed when ambiguous >1 page!)
    if (!matchedRow && allowAliasTier) {
        const t4Raw = this.db.prepare(tiers[3].sql).all(...tiers[3].params);
        const t4ById = uniqueByPageId(t4Raw);
        if (t4ById.size === 1) {
            matchedRow = [...t4ById.values()][0];
            matchTier = 4;
        } else if (t4ById.size > 1) {
            return failClosed(4);
        }
    }

    if (!matchedRow) {
        return failClosed(null);
    }

    const matchedPageIds = [matchedRow.page_id];
    const matchedTitleKeys = matchedRow.title_key ? [matchedRow.title_key] : [];
    const pid = matchedRow.page_id;
    keys.add(pid);
    keys.add(pid.toLowerCase());

    const normRelNoExt = normalizeKnowerKey(matchedRow.rel_path);
    if (normRelNoExt) {
        keys.add(normRelNoExt);
    }

    const otherPrimaryStmt = this.db.prepare(
        'SELECT 1 FROM pages WHERE page_id != ? AND (page_id = ? OR title_key = ? OR LOWER(rel_path) IN (?, ?)) LIMIT 1',
    );
    const otherAliasStmt = this.db.prepare(
        'SELECT 1 FROM page_aliases WHERE page_id != ? AND alias_key = ? LIMIT 1',
    );
    const isUnambiguouslyOwnedKey = candKey => {
        if (!candKey) return false;
        if (otherPrimaryStmt.get(pid, candKey, candKey, candKey, `${candKey}.md`)) {
            return false;
        }
        const ownsPrimary =
            pid === candKey ||
            pid.toLowerCase() === candKey ||
            normRelNoExt === candKey ||
            matchedRow.title_key === candKey;
        if (ownsPrimary) return true;
        return !otherAliasStmt.get(pid, candKey);
    };

    if (matchedRow.title_key && isUnambiguouslyOwnedKey(matchedRow.title_key)) {
        keys.add(matchedRow.title_key);
        const relDir = normRelNoExt ? path.posix.dirname(normRelNoExt) : '.';
        if (relDir && relDir !== '.') {
            keys.add(`${relDir}/${matchedRow.title_key}`);
        }
    }
    const idKey = normalizeLookupKey(pid);
    if (idKey && isUnambiguouslyOwnedKey(idKey)) keys.add(idKey);
    const relKey = normalizeLookupKey(matchedRow.rel_path);
    if (relKey && isUnambiguouslyOwnedKey(relKey)) keys.add(relKey);

    const siblingAliases = this.db
        .prepare('SELECT alias_key FROM page_aliases WHERE page_id = ?')
        .all(pid);
    for (const row of siblingAliases) {
        if (row.alias_key && isUnambiguouslyOwnedKey(row.alias_key)) {
            keys.add(row.alias_key);
        }
    }

    const canonicalBridgeKeys = [];
    if (matchedRow.title_key) canonicalBridgeKeys.push(matchedRow.title_key);
    if (matchedRow.page_id && !canonicalBridgeKeys.includes(matchedRow.page_id)) {
        canonicalBridgeKeys.push(matchedRow.page_id);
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
 * Strict 4-tier precedence identity resolution on a single ObsidianVaultIndex:
 *   Tier 1: `pages.page_id`
 *   Tier 2: `pages.rel_path`
 *   Tier 3: `pages.title_key` (+ strict hyphenated-stem fallback when `rel_path`/`page_id` matches `key`)
 *   Tier 4: `page_aliases.alias_key` ONLY when Tiers 1-3 matched 0 rows; fails closed when >1 distinct pages match.
 */
export function resolveCanonicalIdentitySqlImpl(rawName) {
    const { keys, canonicalBridgeKeys, matchedPageIds } = this._resolveCanonicalIdentityInternal(rawName);
    return { keys, canonicalBridgeKeys, matchedPageIds };
}

/**
 * Resolves a raw entity/character name against indexed `pages(page_id, title_key, rel_path)`
 * and `page_aliases(alias_key)`, returning all equivalent canonical identity keys.
 */
export function resolveIdentityKeysSqlImpl(rawName) {
    return this.resolveCanonicalIdentitySql(rawName).keys;
}

export function buildAllowedPageIdsSqlImpl({
    characterMode = 'character',
    activeIdentityKeys = [],
    requiredTags = [],
    excludedTags = [],
    entityTypes = [],
    disabledRelPaths = [],
} = {}) {
    const clauses = ['pages.rag_enabled = 1'];
    const params = [];

    if (characterMode !== 'world_narrator') {
        const knowerKeys = normalizeIdentityKeyList(activeIdentityKeys);
        if (knowerKeys.length > 0) {
            clauses.push(
                "(pages.visibility != 'secret' OR EXISTS (SELECT 1 FROM page_known_by WHERE page_known_by.page_id = pages.page_id AND page_known_by.knower_key IN (SELECT value FROM json_each(?))))",
            );
            params.push(JSON.stringify(knowerKeys));
        } else {
            clauses.push("pages.visibility != 'secret'");
        }
    }

    const normRequiredTags = normalizeTagFilterList(requiredTags);
    if (normRequiredTags.length > 0) {
        clauses.push(
            'EXISTS (SELECT 1 FROM page_tags WHERE page_tags.page_id = pages.page_id AND page_tags.tag_key IN (SELECT value FROM json_each(?)))',
        );
        params.push(JSON.stringify(normRequiredTags));
    }

    const normExcludedTags = normalizeTagFilterList(excludedTags);
    if (normExcludedTags.length > 0) {
        clauses.push(
            'NOT EXISTS (SELECT 1 FROM page_tags WHERE page_tags.page_id = pages.page_id AND page_tags.tag_key IN (SELECT value FROM json_each(?)))',
        );
        params.push(JSON.stringify(normExcludedTags));
    }

    const normEntityTypes = normalizeEntityTypeFilterList(entityTypes);
    if (normEntityTypes.length > 0) {
        clauses.push('pages.entity_type IN (SELECT value FROM json_each(?))');
        params.push(JSON.stringify(normEntityTypes));
    }

    const disabledList = [...normalizeRelPathSet(disabledRelPaths)];
    if (disabledList.length > 0) {
        clauses.push('pages.rel_path NOT IN (SELECT value FROM json_each(?))');
        params.push(JSON.stringify(disabledList));
    }

    const sql = `SELECT pages.page_id FROM pages WHERE ${clauses.join(' AND ')} ORDER BY pages.rel_path ASC`;
    return { sql, params };
}

/**
 * Single parameterized O(log N) SQL query returning allowed `page_id`s via indexed
 * `EXISTS(...)` / `NOT EXISTS(...)` predicates on 4NF junction tables.
 */
export function queryAllowedPageIdsSqlImpl({
    characterMode = 'character',
    activeIdentityKeys = [],
    requiredTags = [],
    excludedTags = [],
    entityTypes = [],
    disabledRelPaths = [],
} = {}) {
    this._assertOpen();
    const { sql, params } = this._buildAllowedPageIdsSql({
        characterMode,
        activeIdentityKeys,
        requiredTags,
        excludedTags,
        entityTypes,
        disabledRelPaths,
    });
    return this.db.prepare(sql).all(...params).map(r => r.page_id);
}

export function buildPagesByTagSqlImpl(tag, { includeDisabled = false, disabledRelPaths = null } = {}) {
    const tagKey = normalizeTagKey(tag);
    if (!tagKey) return null;
    const clauses = ['page_tags.tag_key = ?'];
    const params = [tagKey];
    if (!includeDisabled) {
        clauses.push('pages.rag_enabled = 1');
    }
    const disabledList = [...normalizeRelPathSet(disabledRelPaths)];
    if (disabledList.length > 0) {
        clauses.push('pages.rel_path NOT IN (SELECT value FROM json_each(?))');
        params.push(JSON.stringify(disabledList));
    }
    return {
        sql: `
            SELECT pages.page_id
            FROM page_tags
            CROSS JOIN pages ON pages.page_id = page_tags.page_id
            WHERE ${clauses.join(' AND ')}
            ORDER BY pages.rel_path ASC
        `,
        params,
    };
}

/**
 * Indexed O(log N) lookup of hydrated pages carrying a given `#tag`.
 */
export function queryPagesByTagImpl(tag, { includeDisabled = false, disabledRelPaths = null } = {}) {
    this._assertOpen();
    const built = this._buildPagesByTagSql(tag, { includeDisabled, disabledRelPaths });
    if (!built) return [];
    const rows = this.db.prepare(built.sql).all(...built.params);
    return this._hydratePagesByIds(rows.map(r => r.page_id));
}

export function buildPagesByAliasSqlImpl(alias) {
    const aliasKey = normalizeLookupKey(alias);
    if (!aliasKey) return null;
    return {
        sql: `
            SELECT pages.page_id
            FROM page_aliases
            CROSS JOIN pages ON pages.page_id = page_aliases.page_id
            WHERE page_aliases.alias_key = ?
            ORDER BY pages.rel_path ASC
        `,
        params: [aliasKey],
    };
}

/**
 * Indexed O(log N) lookup of hydrated pages matching an alias.
 */
export function queryPagesByAliasImpl(alias) {
    this._assertOpen();
    const built = this._buildPagesByAliasSql(alias);
    if (!built) return [];
    const rows = this.db.prepare(built.sql).all(...built.params);
    return this._hydratePagesByIds(rows.map(r => r.page_id));
}

export function buildPagesKnownBySqlImpl(knowerKeys) {
    const normKeys = normalizeIdentityKeyList(knowerKeys);
    if (normKeys.length === 0) return null;
    return {
        sql: `
            SELECT DISTINCT pages.page_id
            FROM page_known_by
            CROSS JOIN pages ON pages.page_id = page_known_by.page_id
            WHERE page_known_by.knower_key IN (SELECT value FROM json_each(?))
            ORDER BY pages.rel_path ASC
        `,
        params: [JSON.stringify(normKeys)],
    };
}

/**
 * Indexed O(log N) lookup of hydrated pages known by any of `knowerKeys`.
 */
export function queryPagesKnownByImpl(knowerKeys) {
    this._assertOpen();
    const built = this._buildPagesKnownBySql(knowerKeys);
    if (!built) return [];
    const rows = this.db.prepare(built.sql).all(...built.params);
    return this._hydratePagesByIds(rows.map(r => r.page_id));
}

export function buildTypedLinksSqlImpl({
    fromPageId = null,
    toTargetKey = null,
    relationType = null,
    sourceKind = null,
    limit = 100,
} = {}) {
    const clauses = [];
    const params = [];

    if (fromPageId !== null && fromPageId !== undefined && String(fromPageId).trim() !== '') {
        clauses.push('from_page_id = ?');
        params.push(String(fromPageId).trim());
    }
    if (toTargetKey !== null && toTargetKey !== undefined && String(toTargetKey).trim() !== '') {
        const normTarget = normalizeLookupKey(toTargetKey);
        if (!normTarget) return null;
        clauses.push('to_target_key = ?');
        params.push(normTarget);
    }
    if (relationType !== null && relationType !== undefined && String(relationType).trim() !== '') {
        const rawRel = String(relationType).trim();
        if (!/[\p{L}\p{N}]/u.test(rawRel)) return null;
        clauses.push('relation_type = ?');
        params.push(normalizePredicate(rawRel));
    }
    if (sourceKind !== null && sourceKind !== undefined && String(sourceKind).trim() !== '') {
        clauses.push('source_kind = ?');
        params.push(String(sourceKind).trim());
    }

    const parsedLimit = Number(limit);
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(1000, Math.floor(parsedLimit))
        : 100;
    params.push(safeLimit);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return {
        sql: `
            SELECT from_page_id, to_target_key, to_target_raw, relation_type, source_kind, section_ord
            FROM page_links
            ${whereSql}
            ORDER BY from_page_id ASC, COALESCE(section_ord, -1) ASC, relation_type ASC, to_target_key ASC
            LIMIT ?
        `,
        params,
    };
}

/**
 * Indexed lookup over typed links (`page_links`) filtering by source, target, predicate, and/or sourceKind.
 */
export function queryTypedLinksImpl({
    fromPageId = null,
    toTargetKey = null,
    relationType = null,
    sourceKind = null,
    limit = 100,
} = {}) {
    this._assertOpen();
    const built = this._buildTypedLinksSql({
        fromPageId,
        toTargetKey,
        relationType,
        sourceKind,
        limit,
    });
    if (!built) return [];
    const rows = this.db.prepare(built.sql).all(...built.params);

    return rows.map(row => ({
        fromPageId: row.from_page_id,
        toTargetKey: row.to_target_key,
        toTargetRaw: row.to_target_raw,
        relationType: row.relation_type,
        sourceKind: row.source_kind ?? 'wikilink',
        sectionOrd: row.section_ord === null || row.section_ord === undefined ? null : Number(row.section_ord),
    }));
}

/**
 * Batch-hydrates all pages + section token totals + 4NF aliases/tags/known_by in 4 O(N) queries
 * (zero N+1 queries, zero `*_json` columns).
 */
export function listPagesWithSummaryImpl() {
    this._assertOpen();
    const pageRows = this.db.prepare(`
        SELECT
            p.page_id,
            p.rel_path,
            p.title,
            p.title_key,
            p.entity_type,
            p.visibility,
            p.lead_summary,
            p.rag_enabled,
            p.is_constant,
            COALESCE(SUM(s.token_estimate), 0) AS token_estimate
        FROM pages p
        LEFT JOIN sections s ON s.page_id = p.page_id
        GROUP BY p.page_id
        ORDER BY p.rel_path ASC
    `).all();

    const aliasesByPage = new Map();
    const tagsByPage = new Map();
    const knownByPage = new Map();
    const selectiveByPage = new Map();
    const secondaryKeysByPage = new Map();

    const pushGrouped = (map, pageId, val) => {
        if (!map.has(pageId)) map.set(pageId, []);
        map.get(pageId).push(val);
    };

    for (const row of this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
        pushGrouped(aliasesByPage, row.page_id, row.alias_raw);
    }
    for (const row of this.db.prepare('SELECT page_id, tag_raw FROM page_tags ORDER BY rowid ASC').all()) {
        pushGrouped(tagsByPage, row.page_id, row.tag_raw);
    }
    for (const row of this.db.prepare('SELECT page_id, knower_raw FROM page_known_by ORDER BY rowid ASC').all()) {
        pushGrouped(knownByPage, row.page_id, row.knower_raw);
    }
    for (const row of this.db.prepare('SELECT page_id, selective_logic FROM page_selective_rules').all()) {
        selectiveByPage.set(row.page_id, row.selective_logic);
    }
    for (const row of this.db.prepare('SELECT page_id, secondary_raw FROM page_secondary_keys ORDER BY rowid ASC').all()) {
        pushGrouped(secondaryKeysByPage, row.page_id, row.secondary_raw);
    }

    return pageRows.map(row => ({
        page_id: row.page_id,
        rel_path: row.rel_path,
        title: row.title,
        title_key: row.title_key,
        entity_type: row.entity_type,
        visibility: row.visibility,
        lead_summary: row.lead_summary,
        rag_enabled: Number(row.rag_enabled ?? 1),
        is_constant: Number(row.is_constant ?? 0),
        token_estimate: Math.max(0, Number(row.token_estimate ?? 0) || 0),
        aliases: aliasesByPage.get(row.page_id) ?? [],
        tags: tagsByPage.get(row.page_id) ?? [],
        knownBy: knownByPage.get(row.page_id) ?? [],
        selectiveLogic: selectiveByPage.get(row.page_id) ?? 'none',
        secondaryKeys: secondaryKeysByPage.get(row.page_id) ?? [],
    }));
}

/**
 * Builds lookup maps for resolving titles, aliases, and page_ids -> canonical `page` objects,
 * and applies `rag_enabled`, `disabledRelPaths`, optional `tags`/`excludeTags`/`entityTypes`,
 * and static `visibility: secret` / `known_by` filters via indexed SQL `EXISTS(...)`.
 */
export function loadPagesAndVisibilityImpl({
    activeCharacter = '',
    characterMode = 'character',
    latestTurnText = '',
    queryText = '',
    knowerContextText = undefined,
    disabledRelPaths = null,
    tags = null,
    excludeTags = null,
    entityTypes = null,
    snapshot = null,
}) {
    const snap = snapshot ?? (typeof this._getVaultSnapshot === 'function'
        ? this._getVaultSnapshot()
        : buildVaultSnapshot(this.db));
    const allPages = snap.pages;

    // Resolve activeCharacter strictly via 4-tier precedence (fail-closed on ambiguous aliases).
    const activeIdentity = resolveCanonicalIdentityFromSnapshot(snap, activeCharacter);
    const activeIdentityKeys = activeIdentity.keys;
    const activeCharPageId = activeIdentity.matchedPageIds.length === 1
        ? activeIdentity.matchedPageIds[0]
        : null;

    // Pre-filter in-memory over exact DB 4NF junction keys (matching queryAllowedPageIdsSql 100%).
    const baseAllowedIds = filterAllowedPagesFromSnapshot(snap, {
        characterMode,
        activeIdentityKeys,
        requiredTags: tags,
        excludedTags: excludeTags,
        entityTypes,
        disabledRelPaths,
    });

    // In world_narrator mode, evaluate knower presence ONLY against `knowerContextText` (when
    // explicitly provided as a string, even '') or `latestTurnText` (never `priorContextText`).
    const rawKnowerText = typeof knowerContextText === 'string'
        ? knowerContextText
        : String(latestTurnText || queryText || '');
    const rawLatestNorm = rawKnowerText
        .normalize('NFC')
        .replace(/[’']/g, "'");

    const singleTierSnaps = characterMode === 'world_narrator' ? [snap] : null;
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
        const knowerIdRes = resolveCanonicalIdentityFromSnapshot(snap, rawKnower);
        if (knowerIdRes.matchedPageIds.length === 1) {
            const knowerPage = snap.byPageId.get(knowerIdRes.matchedPageIds[0]);
            if (knowerPage) {
                knowerTerms.push(
                    ..._collectUnambiguousKnowerTermsFromSnapshots(knowerPage, 0, singleTierSnaps),
                );
            }
        }
        const present = isKnowerTermInLatest(knowerTerms, rawLatestNorm);
        rawKnowerPresenceCache.set(keyStr, present);
        return present;
    };

    const allowedPageIds = new Set();
    const allowedPages = [];

    for (let i = 0; i < allPages.length; i++) {
        const page = allPages[i];
        if (!baseAllowedIds.has(page.pageId)) continue;
        let allowed = true;
        if (page.visibility === 'secret' && characterMode === 'world_narrator') {
            allowed = page.knownBy.some(isRawKnowerPresentInLatest);
        }
        if (allowed) {
            allowedPageIds.add(page.pageId);
            allowedPages.push(page);
        }
    }

    let allowedById;
    let allowedByLookupKey;
    if (allowedPages.length === allPages.length) {
        allowedById = snap.byPageId;
        allowedByLookupKey = snap.allByLookupKey;
    } else {
        allowedById = new Map();
        for (let i = 0; i < allowedPages.length; i++) {
            allowedById.set(allowedPages[i].pageId, allowedPages[i]);
        }
        allowedByLookupKey = buildPageLookupMaps(allowedPages).byLookupKey;
    }

    return {
        allowedPages,
        allowedPageIds,
        allowedById,
        allowedByLookupKey,
        activeCharPageId,
    };
}

/**
 * Runs `<15ms` passive 4-Signal Hybrid Retrieval over the vault.
 */
export async function queryVaultImpl({
    queryText,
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
    disabledRelPaths = null,
    pinnedRelPaths = null,
    unpinnedRelPaths = null,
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
}) {
    if (this._closed) {
        throw new Error('ObsidianVaultIndex is closed.');
    }
    await this.open();
    await this.ensureFresh({ requireEmbeddings });
    if (this._closed || !this.db) {
        throw new Error('ObsidianVaultIndex is closed.');
    }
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

    const trimmedLatest = String(latestTurnText ?? '').normalize('NFC').trim();
    const rawLatest = trimmedLatest || String(queryText ?? '').normalize('NFC').trim();
    const rawPrior = trimmedLatest ? String(priorContextText ?? '').normalize('NFC').trim() : '';
    if (!rawLatest) {
        return {
            injectedPrompt: '',
            pinnedPrompt: '',
            dynamicPrompt: '',
            hits: [],
            neighborSummaries: [],
            tokenEstimate: 0,
            pinnedCount: 0,
            pinnedTokenEstimate: 0,
            latencyMs: 0,
            gatedOut: true,
            directorHook: null,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: this.embedder.mode,
                embedderFallbackReason: this.embedder.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                directorHook: null,
                ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
            },
        };
    }

    // Capture immutable per-vault snapshot ONCE before any post-freshness `await` so mid-query
    // backfill/sync commits never tear a live query.
    const snap = typeof this._getVaultSnapshot === 'function'
        ? this._getVaultSnapshot()
        : buildVaultSnapshot(this.db);

    const {
        allowedPages,
        allowedPageIds,
        allowedById,
        allowedByLookupKey,
        activeCharPageId,
    } = this._loadPagesAndVisibility({
        activeCharacter,
        characterMode,
        latestTurnText: rawLatest,
        knowerContextText,
        disabledRelPaths,
        tags,
        excludeTags,
        entityTypes,
        snapshot: snap,
    });

    if (allowedPages.length === 0) {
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
                effectiveEmbedderMode: this.embedder.mode,
                embedderFallbackReason: this.embedder.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                directorHook: null,
                ...(enableCompactLore === true ? { compactLoreAppliedCount: 0, compactTokensSaved: 0 } : {}),
            },
        };
    }

    // Turn-1 Greeting Contamination Guard:
    // Keep `rawLatest` as the primary unpolluted query unless `rawLatest` is a short cross-turn
    // pronoun follow-up ("Tell me more about that", "Why did he threaten him?") lacking standalone
    // entity/code anchors and non-phatic.
    const enableUnspacedFts = Boolean(this._hasUnspacedFts);
    const latestSearchTerms = extractSearchTerms(rawLatest, 160, {
        enableUnspacedSegmentation: enableUnspacedFts,
    });
    const rawLatestNormForAnchor = rawLatest.normalize('NFC').replace(/[’']/g, "'");
    const rawLatestAnchorCasing = analyzeQueryCasing(rawLatestNormForAnchor);
    let hasDirectLatestEntityAnchor = false;
    if (rawPrior && rawLatest.length <= 140) {
        const anchorCands = collectGazetteerCandidates(snap.gazetteerIndex, rawLatestNormForAnchor, {
            kind: 'page',
            allowShortHash: true,
            allowedPageIds,
        });
        for (let i = 0; i < anchorCands.length; i++) {
            const entry = anchorCands[i];
            const page = entry.page;
            if (
                page.isConstant ||
                (characterMode === 'character' && activeCharPageId && page.pageId === activeCharPageId) ||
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

    let allSections;
    let sectionsById;
    let sectionsByPage;
    if (allowedPages.length === snap.pages.length) {
        allSections = snap.sections;
        sectionsById = snap.sectionsById;
        sectionsByPage = snap.sectionsByPage;
    } else {
        allSections = [];
        sectionsById = new Map();
        sectionsByPage = new Map();
        for (let i = 0; i < snap.sections.length; i++) {
            const sec = snap.sections[i];
            if (!allowedPageIds.has(sec.page_id)) continue;
            allSections.push(sec);
            sectionsById.set(sec.section_id, sec);
            let list = sectionsByPage.get(sec.page_id);
            if (!list) {
                list = [];
                sectionsByPage.set(sec.page_id, list);
            }
            list.push(sec);
        }
    }

    const totalAllowedPages = allowedPages.length;
    const totalAllowedSections = allSections.length;
    const isSmallCorpus = totalAllowedSections > 0 && totalAllowedSections < 8;

    const compactStats = enableCompactLore === true
        ? { appliedCount: 0, tokensSaved: 0 }
        : null;
    const renderPrompt = (hitsList, neighborsList = [], directorBlock = '', statsOut = null) =>
        renderFormattedPrompt(
            hitsList,
            neighborsList,
            h => h.page.pageId,
            directorBlock,
            compactBodyMap ? { compactBodyMap, getSectionKey: h => h.section.section_id, compactStats: statsOut } : null,
        );
    let compactBodyMap = null;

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
    });

    // Collect active constant/pinned pages & all their sections in canonical document order (`section_ord ASC`),
    // unless `includeConstant === false` (agentic search mode).
    const constantPageIds = new Set();
    const pinnedSet = normalizeRelPathSet(pinnedRelPaths);
    const unpinnedSet = normalizeRelPathSet(unpinnedRelPaths);
    let activeConstantPages = [];
    const pinnedHits = [];
    let pinnedCount = 0;
    if (includeConstant !== false) {
        activeConstantPages = allowedPages
            .filter(page => pinnedSet.has(page.relPath) || (page.isConstant && !unpinnedSet.has(page.relPath)))
            .sort((a, b) => a.relPath.localeCompare(b.relPath));

        for (const page of activeConstantPages) {
            constantPageIds.add(page.pageId);
            const pageSecs = (sectionsByPage.get(page.pageId) ?? [])
                .slice()
                .sort((a, b) => a.section_ord - b.section_ord);
            if (pageSecs.length === 0) continue;
            pinnedCount += 1;
            for (const sec of pageSecs) {
                pinnedHits.push({
                    section: sec,
                    page,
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

    // Load opt-in compact projections ONLY when enabled and effective static lore budget <= 1300t.
    // Default OFF (`enableCompactLore !== true`) executes ZERO SQL queries on `section_compact_projections`.
    if (enableCompactLore === true && safeBudget <= COMPACT_MAX_BUDGET_TOKENS && hasCompactProjectionsTable(this.db)) {
        const projRows = this.db
            .prepare('SELECT section_id, source_sha256, compact_body FROM section_compact_projections WHERE mode = ?')
            .all(COMPACT_MODE);
        if (projRows.length > 0) {
            const loaded = new Map();
            const projById = new Map(projRows.map(r => [r.section_id, r]));
            for (const sec of allSections) {
                const pg = allowedById.get(sec.page_id);
                const isEffPinned = pg && (pinnedSet.has(pg.relPath) || (pg.isConstant && !unpinnedSet.has(pg.relPath)));
                if (constantPageIds.has(sec.page_id) || isEffPinned) continue;
                const proj = projById.get(sec.section_id);
                if (!proj || !proj.compact_body) continue;
                if (proj.source_sha256 !== hashCompactSourceBody(sec.raw_body)) continue;
                loaded.set(sec.section_id, proj.compact_body);
            }
            if (loaded.size > 0) compactBodyMap = loaded;
        }
    }

    // Precompute selective compound trigger blocks, entity-anchor checker & allowed-graph in-degree
    const normalizedQuery = cleanQuery.normalize('NFC').replace(/[’']/g, "'");
    const queryCasing = analyzeQueryCasing(normalizedQuery);
    const selectiveBlockedPageIds = new Set();
    for (let i = 0; i < snap.selectivePages.length; i++) {
        const page = snap.selectivePages[i];
        if (!allowedPageIds.has(page.pageId) || constantPageIds.has(page.pageId)) continue;
        if (!satisfiesSelectiveSecondaryGate(page.selectiveLogic, page.secondaryKeys, normalizedQuery)) {
            selectiveBlockedPageIds.add(page.pageId);
        }
    }
    const sectionQualityById = snap.sectionQualityById;
    const matchedAnchorPageKeys = collectMatchedGazetteerPageIds(snap.gazetteerIndex, normalizedQuery, {
        allowShortHash: true,
        allowedPageIds,
        queryCasing,
    });
    const isEntityAnchoredForSection = createEntityAnchorChecker(normalizedQuery, {
        totalAllowedPages,
        totalAllowedSections,
        matchedAnchorPageKeys,
    });
    const inDegreeByPage = new Map();
    let maxInDegree = 0;
    if (totalAllowedPages > 6) {
        const seenInPairs = new Set();
        for (let i = 0; i < snap.allLinks.length; i++) {
            const row = snap.allLinks[i];
            if (!row.to_target_key || !allowedById.has(row.from_page_id) || selectiveBlockedPageIds.has(row.from_page_id)) continue;
            const targetPage = allowedByLookupKey.get(row.to_target_key);
            if (!targetPage || targetPage.pageId === row.from_page_id || selectiveBlockedPageIds.has(targetPage.pageId)) continue;
            const pairKey = `${row.from_page_id}\0${targetPage.pageId}`;
            if (seenInPairs.has(pairKey)) continue;
            seenInPairs.add(pairKey);
            const next = (inDegreeByPage.get(targetPage.pageId) ?? 0) + 1;
            inDegreeByPage.set(targetPage.pageId, next);
            if (next > maxInDegree) maxInDegree = next;
        }
    }

    // --- Signal B: SQLite FTS5 Sparse BM25 ---
    const rawSearchTerms = extractSearchTerms(cleanQuery, 160, {
        enableUnspacedSegmentation: enableUnspacedFts,
    });
    const {
        expressions: ftsExpressions,
        individualTerms: ftsIndividualTerms,
        unspacedTermMeta,
        hasOnlyHiraganaContent,
    } = rawSearchTerms;

    const getSectionTokenEntry = secId => snap.getSectionTokenEntry(secId, enableUnspacedFts);

    let unspacedCorpusStats = null;
    if (enableUnspacedFts && unspacedTermMeta.size > 0) {
        const allEntries = [];
        for (let i = 0; i < allSections.length; i++) {
            allEntries.push(getSectionTokenEntry(allSections[i].section_id));
        }
        unspacedCorpusStats = buildUnspacedScriptCorpusStats(allEntries);
    }

    let contentExpressions = rawSearchTerms.contentExpressions;
    let contentTerms = rawSearchTerms.contentTerms;
    let droppedUbiquitousUnspacedTerms = null;
    let effectiveHasOnlyHiraganaContent = Boolean(hasOnlyHiraganaContent);
    if (enableUnspacedFts && unspacedTermMeta.size > 0) {
        const filtered = filterScriptUbiquitousUnspacedTerms({
            contentTerms,
            contentExpressions,
            unspacedTermMeta,
            corpusStats: unspacedCorpusStats,
        });
        contentExpressions = filtered.contentExpressions;
        contentTerms = filtered.contentTerms;
        if (filtered.droppedTerms.size > 0) {
            droppedUbiquitousUnspacedTerms = filtered.droppedTerms;
            effectiveHasOnlyHiraganaContent = isPureHiraganaContentTerms(
                contentTerms,
                contentExpressions,
                unspacedTermMeta,
            );
        }
    }

    const ftsQuery = ftsExpressions.join(' OR ');
    const ftsRankBySection = new Map();
    const ftsScoreBySection = new Map();
    const contentBm25BySection = new Map();
    const contentMatchedTermsBySection = new Map();
    const matchedContentTermsListBySection = new Map();
    let topBm25 = 0;
    let topContentBm25 = 0;
    let topSectionContentMatchedTerms = 0;

    if (ftsQuery) {
        const ftsSqlLimit = Math.max(80, candidatePoolLimit * 2);
        const ftsRows = this.db.prepare(`
            -- Explicit 5-column weights (col 0 section_id is UNINDEXED); preserves effective historical ranking.
            SELECT section_id, (-bm25(sections_fts, 0.0, 5.0, 2.5, 1.0, 1.0)) AS score
            FROM sections_fts
            WHERE sections_fts MATCH ?
            ORDER BY score DESC
            LIMIT ?
        `).all(ftsQuery, ftsSqlLimit);

        let smallCorpusData = null;
        const ensureSmallCorpusData = () => {
            if (smallCorpusData) return smallCorpusData;
            const entryBySecId = new Map();
            const corpusEntries = [];
            let totalBodyLen = 0;
            for (const s of allSections) {
                const p = allowedById.get(s.page_id);
                const entry = getSectionTokenEntry(s.section_id, p, s);
                entryBySecId.set(s.section_id, entry);
                corpusEntries.push(entry);
                totalBodyLen += entry.bodyTokens.length;
            }
            const avgBodyLen = Math.max(1, totalBodyLen / Math.max(1, corpusEntries.length));
            const rawActive = filterActiveTerms(ftsIndividualTerms, { isSmallCorpus: true });
            const activeTerms = droppedUbiquitousUnspacedTerms
                ? rawActive.filter(t => !droppedUbiquitousUnspacedTerms.has(t))
                : rawActive;
            smallCorpusData = { entryBySecId, corpusEntries, avgBodyLen, activeTerms };
            return smallCorpusData;
        };

        const scoredFtsRows = [];
        for (const row of ftsRows) {
            const sec = sectionsById.get(row.section_id);
            if (!sec || selectiveBlockedPageIds.has(sec.page_id)) continue;
            const secQuality = sectionQualityById.get(row.section_id);
            const pageSecCount = (sectionsByPage.get(sec.page_id) ?? []).length;
            if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
            let s = Number(row.score) || 0;
            if (isSmallCorpus) {
                // On small corpora (`< 8` sections), evaluate positive-IDF BM25+ smoothing for ALL rows
                // so chitchat-only hits in `N = 3..7` are eliminated cleanly without a `0.5` score cliff.
                const data = ensureSmallCorpusData();
                const candidateEntry = data.entryBySecId.get(row.section_id);
                s = computeSmallVaultBm25Plus({
                    activeTerms: data.activeTerms,
                    candidateEntry,
                    corpusEntries: data.corpusEntries,
                    avgBodyLen: data.avgBodyLen,
                    enableUnspacedSegmentation: enableUnspacedFts,
                    unspacedTermMeta,
                    corpusStats: unspacedCorpusStats,
                });
                if (s <= 0) continue;
            } else if (s < 0.5) {
                // Discard SQLite FTS5 epsilon-IDF noise (`~1e-6` when term DF >= 50%) on normal/large corpora.
                continue;
            }
            scoredFtsRows.push({ sectionId: row.section_id, sec, score: s });
        }

        let contentScoreBySection = null;
        if (scoredFtsRows.length > 0 && contentExpressions.length > 0 && contentExpressions.length < ftsExpressions.length) {
            const contentFtsQuery = contentExpressions.join(' OR ');
            const contentRows = this.db.prepare(`
                SELECT section_id, (-bm25(sections_fts, 0.0, 5.0, 2.5, 1.0, 1.0)) AS score
                FROM sections_fts
                WHERE sections_fts MATCH ?
            `).all(contentFtsQuery);
            contentScoreBySection = new Map();
            for (const r of contentRows) {
                const cs = Number(r.score) || 0;
                if (isSmallCorpus || cs >= 0.5) {
                    contentScoreBySection.set(r.section_id, cs);
                }
            }
        }

        scoredFtsRows.sort((a, b) => (b.score - a.score) || (a.sec.section_ord - b.sec.section_ord));
        const topScoredFtsRows = scoredFtsRows.slice(0, candidatePoolLimit);
        let rank = 1;
        for (const item of topScoredFtsRows) {
            const { sectionId, sec, score: s } = item;
            if (s > topBm25) topBm25 = s;
            ftsScoreBySection.set(sectionId, s);
            ftsRankBySection.set(sectionId, rank++);

            let secContentBm25 = 0;
            if (contentExpressions.length === 0) {
                secContentBm25 = 0;
            } else if (contentExpressions.length === ftsExpressions.length) {
                secContentBm25 = s;
            } else if (isSmallCorpus) {
                secContentBm25 = contentScoreBySection?.has(sectionId) ? s : 0;
            } else {
                secContentBm25 = contentScoreBySection?.get(sectionId) ?? 0;
            }

            if (secContentBm25 > 0) {
                const page = allowedById.get(sec.page_id);
                const tokenEntry = getSectionTokenEntry(sectionId, page, sec);
                const { matchedTerms, matchedSpanCount } = collectMatchedContentTerms(contentTerms, page, sec, {
                    isSmallCorpus: true,
                    tokenEntry,
                    enableUnspacedSegmentation: enableUnspacedFts,
                    unspacedTermMeta,
                });
                if (matchedSpanCount > 0) {
                    contentBm25BySection.set(sectionId, secContentBm25);
                    contentMatchedTermsBySection.set(sectionId, matchedSpanCount);
                    matchedContentTermsListBySection.set(sectionId, matchedTerms);
                    if (secContentBm25 > topContentBm25) topContentBm25 = secContentBm25;
                    if (matchedSpanCount > topSectionContentMatchedTerms) {
                        topSectionContentMatchedTerms = matchedSpanCount;
                    }
                }
            }
        }
    }

    // --- Signal C: Kestrel Local Dense Cosine ---
    const denseRankBySection = new Map();
    const denseScoreBySection = new Map();
    const rawDenseScoreBySection = new Map();
    let topCosine = 0;
    const hasAnyEmbeddedSection = snap.embeddedCount > 0 && allSections.some(sec => snap.hasEmbedding(sec.section_id));
    let queryVec = null;
    let clauseVecs = [];
    if (this.embedder.mode !== 'lexical' && hasAnyEmbeddedSection) {
        const longTurnWindows = typeof this.embedder.embedBatch === 'function'
            ? extractLongTurnQueryWindows(cleanQuery)
            : [];
        const useLongTurnWindows = longTurnWindows.length >= 2;
        const precomputedSubClauses = (!useLongTurnWindows && typeof this.embedder.embedBatch === 'function')
            ? extractQuerySubClauses(cleanQuery, { rawLatest, needsPriorContext })
            : [];
        let allowSubClauses = false;
        if (precomputedSubClauses.length >= 2) {
            const corroboratedSections = [];
            for (const [secId, secContentBm25] of contentBm25BySection.entries()) {
                const sec = sectionsById.get(secId);
                if (!sec) continue;
                if (constantPageIds.has(sec.page_id)) continue;
                if (characterMode === 'character' && activeCharPageId && sec.page_id === activeCharPageId) continue;
                const page = allowedById.get(sec.page_id);
                if (!page) continue;
                corroboratedSections.push({
                    page,
                    sec,
                    contentBm25: secContentBm25,
                    matchedTerms: contentMatchedTermsBySection.get(secId) ?? 0,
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
        const canReusePrecomputed = Boolean(
            !useLongTurnWindows
            && !allowSubClauses
            && precomputedQueryVec instanceof Float32Array
            && precomputedQueryVec.length > 0
            && precomputedQueryEmbedderId
            && precomputedQueryEmbedderId === this.embedder.id
            && precomputedQueryText === cleanQuery,
        );
        if (canReusePrecomputed) {
            queryVec = precomputedQueryVec;
            clauseVecs = [];
        } else {
            const embeddedQuery = await embedQueryWithSubClauses(this.embedder, cleanQuery, {
                rawLatest,
                needsPriorContext,
                allowSubClauses,
                precomputedSubClauses,
                longTurnWindows,
            });
            queryVec = embeddedQuery.queryVec;
            clauseVecs = embeddedQuery.clauseVecs;
        }
    }
    if (this._closed || !this.db) {
        throw new Error('ObsidianVaultIndex is closed.');
    }

    const effectiveEmbedderMode = (this.embedder.mode !== 'lexical' && !queryVec)
        ? 'lexical'
        : this.embedder.mode;
    const embedderFallbackReason = (this.embedder.mode !== 'lexical' && !queryVec)
        ? (this.embedder.fallbackReason ?? (hasAnyEmbeddedSection ? 'Embedding unavailable; fell back to lexical mode.' : 'Embeddings pending sync; using lexical search.'))
        : (this.embedder.fallbackReason ?? null);

    if (queryVec) {
        const hasCalibrator = typeof this.embedder.calibrateCosine === 'function';
        const scoredDense = [];
        for (let i = 0; i < allSections.length; i++) {
            const sec = allSections[i];
            if (!allowedPageIds.has(sec.page_id) || selectiveBlockedPageIds.has(sec.page_id)) continue;
            if (!snap.hasEmbedding(sec.section_id)) continue;
            const secQuality = sectionQualityById.get(sec.section_id);
            const pageSecCount = (sectionsByPage.get(sec.page_id) ?? []).length;
            if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
            let fullCos = snap.scoreSection(sec.section_id, queryVec);
            if (fullCos === null) continue;
            const page = allowedById.get(sec.page_id);
            const needsDialogueDamping = Boolean(
                page &&
                isDialogueTranscriptSubSection(sec, secQuality, { totalAllowedPages, totalAllowedSections }) &&
                !isEntityAnchoredForSection(page.pageId, page, sec),
            );
            if (hasCalibrator) {
                fullCos = this.embedder.calibrateCosine(fullCos);
            }
            if (fullCos > 0 && needsDialogueDamping) {
                fullCos = applyDialogueDenseCosineDamping(fullCos, secQuality);
            }
            rawDenseScoreBySection.set(sec.section_id, fullCos);
            if (fullCos > topCosine) topCosine = fullCos;

            let rankCos = fullCos;
            if (clauseVecs.length > 0) {
                let bestClauseCos = -Infinity;
                for (let cIdx = 0; cIdx < clauseVecs.length; cIdx++) {
                    let cCos = snap.scoreSection(sec.section_id, clauseVecs[cIdx]);
                    if (cCos === null) continue;
                    if (hasCalibrator) {
                        cCos = this.embedder.calibrateCosine(cCos);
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
                scoredDense.push({ sectionId: sec.section_id, cos: rankCos });
            }
        }
        scoredDense.sort((a, b) => b.cos - a.cos);
        scoredDense.slice(0, candidatePoolLimit).forEach((item, idx) => {
            denseScoreBySection.set(item.sectionId, item.cos);
            denseRankBySection.set(item.sectionId, idx + 1);
        });
    }

    // --- Signal A: Title, Alias & Meaningful Heading Gazetteer Match (Section-Aware) ---
    const usePageDfDamping = totalAllowedPages > 6;
    const useHeadingDfDamping = totalAllowedPages > 6 || totalAllowedSections >= 20;
    const getTermDf = createFilteredDfCounter(
        allowedPages,
        p => p.pageId,
        p => p,
        sectionsByPage,
        s => s,
        {
            dfSources: [{ snap, allowedPageIds }],
            totalAllowedPages,
            totalAllowedSections,
        },
    );
    const gazetteerMatchedPages = [];
    const pageGazCands = collectGazetteerCandidates(snap.gazetteerIndex, normalizedQuery, {
        kind: 'page',
        allowShortHash: false,
        allowedPageIds,
        blockedPageIds: selectiveBlockedPageIds,
    });
    const pageGazTermsById = new Map();
    for (let i = 0; i < pageGazCands.length; i++) {
        const entry = pageGazCands[i];
        let list = pageGazTermsById.get(entry.pageId);
        if (!list) {
            list = { page: entry.page, terms: [] };
            pageGazTermsById.set(entry.pageId, list);
        }
        list.terms.push(entry.term);
    }

    for (const { page, terms } of pageGazTermsById.values()) {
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
                page,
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
        a.page.pageId.localeCompare(b.page.pageId),
    );

    // Map page-level Gazetteer matches onto the single best anchor section of that page
    // (suppressing redundant Overview secondary boost when a specific sub-section won rAlias,
    // and discounting `activeCharPageId` self-bios in 1-on-1 character mode).
    const aliasBoostBySection = new Map();
    const aliasRankBySection = new Map();
    const aliasDampingBySection = new Map();
    let pageRank = 1;
    for (const { page, damping } of gazetteerMatchedPages) {
        const currentRank = pageRank++;
        const isSelfCard = characterMode === 'character' && activeCharPageId && page.pageId === activeCharPageId;
        const selfMult = (isSelfCard ? 0.45 : 1.0) * damping;

        const pageSecs = (sectionsByPage.get(page.pageId) ?? []).slice();
        const pageSecCount = pageSecs.length;
        pageSecs.sort((a, b) => {
            const navA = isLowValueSubSectionStub(a, sectionQualityById.get(a.section_id), pageSecCount) ? 1 : 0;
            const navB = isLowValueSubSectionStub(b, sectionQualityById.get(b.section_id), pageSecCount) ? 1 : 0;
            if (navA !== navB) return navA - navB;
            const scoreA = (ftsScoreBySection.get(a.section_id) ?? 0) + (denseScoreBySection.get(a.section_id) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.section_id) ?? 0) + (denseScoreBySection.get(b.section_id) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.section_ord - b.section_ord;
        });

        if (pageSecs[0]) {
            const sec0NavMult = isLowValueSubSectionStub(pageSecs[0], sectionQualityById.get(pageSecs[0].section_id), pageSecCount) ? 0.35 : 1.0;
            aliasRankBySection.set(pageSecs[0].section_id, currentRank);
            aliasBoostBySection.set(pageSecs[0].section_id, (1.45 * selfMult * sec0NavMult) / (safeRrfK + currentRank));
            if (!isSelfCard) {
                aliasDampingBySection.set(pageSecs[0].section_id, damping);
            }
        }
        if (!isSelfCard && pageSecs[1] && !isLowValueSubSectionStub(pageSecs[1], sectionQualityById.get(pageSecs[1].section_id), pageSecCount) && (pageSecs[1].token_estimate ?? 0) >= 22) {
            const sec2Id = pageSecs[1].section_id;
            const suppressOverviewRedundantBoost = pageSecs[0].section_ord > 0 && pageSecs[1].section_ord === 0;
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
    const headingGazCands = collectGazetteerCandidates(snap.gazetteerIndex, normalizedQuery, {
        kind: 'heading',
        allowShortHash: true,
        allowedPageIds,
        blockedPageIds: selectiveBlockedPageIds,
    });
    const matchedHeadingTermCache = new Map();
    for (let i = 0; i < headingGazCands.length; i++) {
        const entry = headingGazCands[i];
        const { page, sec, term: leaf, leafLower } = entry;
        let isMatch = matchedHeadingTermCache.get(leaf);
        if (isMatch === undefined) {
            // Leaf sub-section headings (e.g. `Spells`, `Trial`) are topical labels, not proper-noun page titles.
            isMatch = matchesGazetteerTerm(leaf, normalizedQuery);
            matchedHeadingTermCache.set(leaf, isMatch);
        }
        if (!isMatch) continue;
        const pageSecCount = (sectionsByPage.get(page.pageId) ?? []).length;
        const secQuality = sectionQualityById.get(sec.section_id);
        if (isExcludedEmptyStub(secQuality, pageSecCount) || isLowValueSubSectionStub(sec, secQuality, pageSecCount)) {
            continue;
        }
        const depthMult = getHeadingDepthMultiplier(sec.heading_path, {
            totalAllowedPages,
            totalAllowedSections,
        });
        const depthBucket = depthMult < 0.5 ? 'deep' : (depthMult < 0.9 ? 'mid' : 'top');
        const groupKey = `${page.pageId}\0${leafLower}\0${depthBucket}`;
        let group = headingGroupsMap.get(groupKey);
        if (!group) {
            group = { page, leaf, depthMult, isDeep: depthMult < 0.5, sections: [] };
            headingGroupsMap.set(groupKey, group);
        }
        group.sections.push(sec);
    }

    const gazetteerMatchedHeadingGroups = [];
    for (const group of headingGroupsMap.values()) {
        let maxFtsPlusDense = -Infinity;
        let firstOrd = Infinity;
        for (const sec of group.sections) {
            const score = (ftsScoreBySection.get(sec.section_id) ?? 0) + (denseScoreBySection.get(sec.section_id) ?? 0) * 10;
            if (score > maxFtsPlusDense) maxFtsPlusDense = score;
            if (sec.section_ord < firstOrd) firstOrd = sec.section_ord;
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
        a.page.pageId.localeCompare(b.page.pageId) ||
        a.leaf.localeCompare(b.leaf),
    );

    let nextRank = pageRank;
    for (const group of gazetteerMatchedHeadingGroups) {
        const groupRank = nextRank++;
        const isSelfCard = characterMode === 'character' && activeCharPageId && group.page.pageId === activeCharPageId;
        const selfMult = (isSelfCard ? 0.45 : 1.0) * group.effectiveWeight;

        const groupSecs = group.sections.slice().sort((a, b) => {
            const scoreA = (ftsScoreBySection.get(a.section_id) ?? 0) + (denseScoreBySection.get(a.section_id) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.section_id) ?? 0) + (denseScoreBySection.get(b.section_id) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.section_ord - b.section_ord;
        });

        groupSecs.forEach((sec, idx) => {
            if (group.isDeep && idx > 0) {
                const hasIndependentMatch =
                    (ftsScoreBySection.get(sec.section_id) ?? 0) >= 1.5 ||
                    (denseScoreBySection.get(sec.section_id) ?? 0) >= 0.30;
                if (idx > 1 || !hasIndependentMatch) return;
            }
            const secRank = groupRank + idx;
            const secBoost = idx === 0
                ? (1.45 * selfMult) / (safeRrfK + groupRank)
                : (0.45 * selfMult) / (safeRrfK + groupRank + idx);
            if (!aliasBoostBySection.has(sec.section_id) || secBoost > aliasBoostBySection.get(sec.section_id)) {
                aliasBoostBySection.set(sec.section_id, secBoost);
                aliasRankBySection.set(sec.section_id, secRank);
                if (!isSelfCard && !group.isDeep) {
                    aliasDampingBySection.set(
                        sec.section_id,
                        Math.max(aliasDampingBySection.get(sec.section_id) ?? 0, group.damping),
                    );
                }
            }
        });
    }

    const totalGazetteerHits = gazetteerMatchedPages.length + gazetteerMatchedHeadingGroups.length;

    // Discount 3x metadata-triplicated `(title, aliases, heading_path)` FTS5 inflation on 1–2 term
    // hits when Gazetteer already proved no entity title/alias/heading matched (`totalGazetteerHits === 0`),
    // keeping `raw_body` weight at `1.0` and applying uniformly regardless of `contentExpressions` length.
    if (
        !isSmallCorpus
        && totalGazetteerHits === 0
        && contentExpressions.length > 0
        && contentBm25BySection.size > 0
    ) {
        let hasLowTermSection = false;
        for (const secId of contentBm25BySection.keys()) {
            if ((contentMatchedTermsBySection.get(secId) ?? 1) <= 2) {
                hasLowTermSection = true;
                break;
            }
        }
        if (hasLowTermSection) {
            const dampedContentRows = this.db.prepare(`
                SELECT section_id, (-bm25(sections_fts, 0.0, 0.35, 0.35, 0.40, 1.0)) AS score
                FROM sections_fts
                WHERE sections_fts MATCH ?
            `).all(contentExpressions.join(' OR '));
            const dampedMap = new Map();
            for (const r of dampedContentRows) {
                const ds = Number(r.score) || 0;
                if (ds >= 0.5) dampedMap.set(r.section_id, ds);
            }
            for (const secId of [...contentBm25BySection.keys()]) {
                if ((contentMatchedTermsBySection.get(secId) ?? 1) <= 2) {
                    const damped = dampedMap.get(secId) ?? 0;
                    if (damped > 0) {
                        contentBm25BySection.set(secId, damped);
                    } else {
                        contentBm25BySection.delete(secId);
                        contentMatchedTermsBySection.delete(secId);
                    }
                }
            }
            topContentBm25 = 0;
            topSectionContentMatchedTerms = 0;
            for (const [secId, val] of contentBm25BySection.entries()) {
                if (val > topContentBm25) topContentBm25 = val;
                const mt = contentMatchedTermsBySection.get(secId) ?? 0;
                if (mt > topSectionContentMatchedTerms) topSectionContentMatchedTerms = mt;
            }
        }
    }

    // --- Zero-Noise Chitchat Gate ---
    const isLexicalMode = this.embedder.mode === 'lexical' || !queryVec;
    if (totalGazetteerHits === 0 && contentBm25BySection.size > 0) {
        let removedLatinBodyOnly = false;
        for (const secId of [...contentBm25BySection.keys()]) {
            const hasDenseCorr = !isLexicalMode && (rawDenseScoreBySection.get(secId) ?? 0) >= 0.22;
            if (hasDenseCorr) continue;
            const matchedTerms = matchedContentTermsListBySection.get(secId) ?? [];
            const secEntry = getSectionTokenEntry(secId);
            if (!passesLatinBodyOnlyLexicalFloor({ matchedTerms, secEntry, unspacedTermMeta })) {
                contentBm25BySection.delete(secId);
                contentMatchedTermsBySection.delete(secId);
                removedLatinBodyOnly = true;
            }
        }
        if (removedLatinBodyOnly) {
            topContentBm25 = 0;
            topSectionContentMatchedTerms = 0;
            for (const [secId, val] of contentBm25BySection.entries()) {
                if (val > topContentBm25) topContentBm25 = val;
                const mt = contentMatchedTermsBySection.get(secId) ?? 0;
                if (mt > topSectionContentMatchedTerms) topSectionContentMatchedTerms = mt;
            }
        }
    }

    const isPhaticTurn = totalGazetteerHits === 0 && isPhaticSmallTalkTurn(rawLatest);
    const isPureHiraganaTurn = totalGazetteerHits === 0 && effectiveHasOnlyHiraganaContent;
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
        isSmallCorpus,
        totalGazetteerHits,
        topCosine,
        topContentBm25,
        topSectionContentMatchedTerms,
        hasCorroboratedSection,
        hasCorroboratedPureHiraganaSection,
        contentTermCount: contentTerms.length,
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
            secId => sectionsById.get(secId)?.raw_body,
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
    const getOutLinks = pageId => snap.outLinksByPage.get(pageId) ?? [];

    const nonConstantSelfFilter = page =>
        !constantPageIds.has(page.pageId) &&
        !(characterMode === 'character' && activeCharPageId && page.pageId === activeCharPageId);
    const specificLatestGazetteerPages = gazetteerMatchedPages.filter(
        m => m.damping >= 0.70 && nonConstantSelfFilter(m.page),
    );
    const specificLatestCharCount = specificLatestGazetteerPages.filter(
        m => String(m.page.entityType ?? '').toLowerCase() === 'character',
    ).length;

    // Post-gate subordinate prior-turn entity carryover (`0` extra ONNX calls, `0` secret leaks):
    // kept strictly separate from `aliasBoostBySection` / `aliasRankBySection` / `totalGazetteerHits`.
    const carryoverBoostBySection = new Map();
    const carryoverDampingBySection = new Map();
    if (
        rawPrior &&
        !needsPriorContext &&
        hasUnboundCrossTurnReference(rawLatest, {
            specificLatestGazetteerCount: specificLatestGazetteerPages.length,
            specificLatestCharCount,
        })
    ) {
        const priorTail = rawPrior
            .slice(-PRIOR_CONTEXT_CARRYOVER_TAIL_CHARS)
            .normalize('NFC')
            .replace(/[’']/g, "'");
        const priorTailCasing = analyzeQueryCasing(priorTail);
        const directGazPageIds = new Set(gazetteerMatchedPages.map(m => m.page.pageId));

        // Identify `rawLatest`'s top-3 non-constant, non-self primary anchor pages for 1-hop corroboration.
        const latestPageBestPreScore = new Map();
        for (const secId of new Set([
            ...aliasBoostBySection.keys(),
            ...ftsRankBySection.keys(),
            ...denseRankBySection.keys(),
        ])) {
            const sec = sectionsById.get(secId);
            if (!sec) continue;
            const page = allowedById.get(sec.page_id);
            if (!page || !nonConstantSelfFilter(page)) continue;
            const rFts = ftsRankBySection.get(secId);
            const rDense = denseRankBySection.get(secId);
            const pre =
                (aliasBoostBySection.get(secId) ?? 0) +
                (rFts ? 1.05 / (safeRrfK + rFts) : 0) +
                (rDense ? 1.10 / (safeRrfK + rDense) : 0);
            if (pre > (latestPageBestPreScore.get(page.pageId) ?? 0)) {
                latestPageBestPreScore.set(page.pageId, pre);
            }
        }
        const sortedLatestAnchors = [...latestPageBestPreScore.entries()]
            .sort((a, b) => b[1] - a[1]);
        const bestLatestPreScore = sortedLatestAnchors[0]?.[1] ?? 0;
        const alreadyStrongLatestPageIds = new Set(
            sortedLatestAnchors
                .filter(([, score]) => bestLatestPreScore > 0 && score >= bestLatestPreScore * 0.78)
                .slice(0, 2)
                .map(([pid]) => pid),
        );
        const topLatestAnchorPageIds = new Set(
            sortedLatestAnchors
                .slice(0, 3)
                .map(([pid]) => pid),
        );
        const aliasClaimCountForCarryover = topLatestAnchorPageIds.size > 0
            ? _buildUnambiguousAliasMap(allowedPages, p => p)
            : null;
        const anchorOutTargetKeys = new Set();
        const anchorCanonicalKeys = new Set();
        for (const anchorPid of topLatestAnchorPageIds) {
            const anchorPage = allowedById.get(anchorPid);
            if (!anchorPage) continue;
            for (const k of _collectPageCanonicalTargetKeys(anchorPage, aliasClaimCountForCarryover)) {
                anchorCanonicalKeys.add(k);
            }
            for (const l of getOutLinks(anchorPid)) {
                if (l.to_target_key) anchorOutTargetKeys.add(l.to_target_key);
            }
        }

        const priorCandidates = [];
        const priorGazCands = collectGazetteerCandidates(snap.gazetteerIndex, priorTail, {
            kind: 'page',
            allowShortHash: true,
            allowedPageIds,
        });
        const priorTermsByPageId = new Map();
        for (let i = 0; i < priorGazCands.length; i++) {
            const entry = priorGazCands[i];
            const page = entry.page;
            if (
                directGazPageIds.has(page.pageId) ||
                alreadyStrongLatestPageIds.has(page.pageId) ||
                !nonConstantSelfFilter(page)
            ) {
                continue;
            }
            let bucket = priorTermsByPageId.get(page.pageId);
            if (!bucket) {
                bucket = { page, terms: [] };
                priorTermsByPageId.set(page.pageId, bucket);
            }
            bucket.terms.push(entry.term);
        }
        for (const { page, terms } of priorTermsByPageId.values()) {
            if (page.selectiveLogic && page.selectiveLogic !== 'none' && page.secondaryKeys?.length > 0) {
                if (
                    (page.selectiveLogic === 'not_any' || page.selectiveLogic === 'not_all')
                    && selectiveBlockedPageIds.has(page.pageId)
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

            const pageSecs = (sectionsByPage.get(page.pageId) ?? []).filter(
                s => !isExcludedEmptyStub(sectionQualityById.get(s.section_id), (sectionsByPage.get(page.pageId) ?? []).length),
            );
            if (pageSecs.length === 0) continue;

            const wasBlockedOnLatest = selectiveBlockedPageIds.has(page.pageId);
            const hasBlockedCalibrator = Boolean(wasBlockedOnLatest && queryVec && typeof this.embedder.calibrateCosine === 'function');
            const blockedCosBySec = wasBlockedOnLatest ? new Map() : null;
            const totalPageSecCount = (sectionsByPage.get(page.pageId) ?? []).length;
            let bestDirectTier = 0;
            for (const s of pageSecs) {
                let secCBm25 = contentBm25BySection.get(s.section_id) ?? 0;
                let secRawCos = rawDenseScoreBySection.get(s.section_id) ?? 0;
                if (wasBlockedOnLatest) {
                    if (queryVec && snap.hasEmbedding(s.section_id)) {
                        let cos = snap.scoreSection(s.section_id, queryVec);
                        if (cos !== null) {
                            if (hasBlockedCalibrator) {
                                cos = this.embedder.calibrateCosine(cos);
                            }
                            const secQuality = sectionQualityById.get(s.section_id);
                            if (
                                cos > 0 &&
                                isDialogueTranscriptSubSection(s, secQuality, { totalAllowedPages, totalAllowedSections }) &&
                                !isEntityAnchoredForSection(page.pageId, page, s)
                            ) {
                                cos = applyDialogueDenseCosineDamping(cos, secQuality);
                            }
                            secRawCos = cos;
                            blockedCosBySec.set(s.section_id, cos);
                        }
                    }
                    if (contentTerms.length > 0 && countTermMatches(contentTerms, page, s, {
                        isSmallCorpus: true,
                        tokenEntry: getSectionTokenEntry(s.section_id),
                        enableUnspacedSegmentation: enableUnspacedFts,
                        unspacedTermMeta,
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
            if (topLatestAnchorPageIds.size > 0) {
                const candKeys = _collectPageCanonicalTargetKeys(page, aliasClaimCountForCarryover);
                for (const k of candKeys) {
                    if (anchorOutTargetKeys.has(k)) {
                        isGraphConnected = true;
                        break;
                    }
                }
                if (!isGraphConnected) {
                    for (const outKey of anchorOutTargetKeys) {
                        if (allowedByLookupKey.get(outKey)?.pageId === page.pageId) {
                            isGraphConnected = true;
                            break;
                        }
                    }
                }
                if (!isGraphConnected) {
                    for (const l of getOutLinks(page.pageId)) {
                        const tk = l.to_target_key;
                        if (!tk) continue;
                        if (anchorCanonicalKeys.has(tk)) {
                            isGraphConnected = true;
                            break;
                        }
                        const resolved = allowedByLookupKey.get(tk);
                        if (resolved && topLatestAnchorPageIds.has(resolved.pageId)) {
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

            const pageSecCount = totalPageSecCount;
            const sortedPageSecs = pageSecs.slice().sort((a, b) => {
                const navA = isLowValueSubSectionStub(a, sectionQualityById.get(a.section_id), pageSecCount) ? 1 : 0;
                const navB = isLowValueSubSectionStub(b, sectionQualityById.get(b.section_id), pageSecCount) ? 1 : 0;
                if (navA !== navB) return navA - navB;
                const cosA = blockedCosBySec?.get(a.section_id) ?? rawDenseScoreBySection.get(a.section_id) ?? 0;
                const cosB = blockedCosBySec?.get(b.section_id) ?? rawDenseScoreBySection.get(b.section_id) ?? 0;
                const scoreA = (contentBm25BySection.get(a.section_id) ?? 0) + cosA * 10;
                const scoreB = (contentBm25BySection.get(b.section_id) ?? 0) + cosB * 10;
                if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
                return a.section_ord - b.section_ord;
            });

            priorCandidates.push({
                page,
                bestSec: sortedPageSecs[0],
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
            a.page.pageId.localeCompare(b.page.pageId),
        );

        priorCandidates.slice(0, MAX_PRIOR_CARRYOVER_PAGES).forEach((cand, idx) => {
            const priorRank = idx + 1;
            const sec0NavMult = isLowValueSubSectionStub(
                cand.bestSec,
                sectionQualityById.get(cand.bestSec.section_id),
                cand.pageSecCount,
            ) ? 0.35 : 1.0;
            const baseCarryWeight = (cand.wasBlockedOnLatest && cand.corroborationTier >= 2)
                ? (PRIOR_CARRYOVER_WEIGHT * 1.45 + 0.55)
                : (PRIOR_CARRYOVER_WEIGHT * 1.45);
            const boost = (baseCarryWeight * cand.damping * sec0NavMult) / (safeRrfK + priorRank);
            carryoverBoostBySection.set(cand.bestSec.section_id, boost);
            carryoverDampingBySection.set(cand.bestSec.section_id, cand.damping);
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
    for (const sectionId of candidateIds) {
        const sec = sectionsById.get(sectionId);
        if (!sec) continue;
        const page = allowedById.get(sec.page_id);
        if (!page) continue;
        const rAlias = aliasRankBySection.get(sectionId);
        const rFts = ftsRankBySection.get(sectionId);
        const rDense = denseRankBySection.get(sectionId);
        const carryoverBoost = carryoverBoostBySection.get(sectionId) ?? 0;

        const aliasComponent = aliasBoostBySection.get(sectionId) ?? 0;
        const bm25Val = ftsScoreBySection.get(sectionId) ?? 0;
        const cosVal = denseScoreBySection.get(sectionId) ?? 0;
        const baseRrfScore = computeHybridSectionRrfBaseScore({
            aliasBoost: aliasComponent,
            rAlias: rAlias ?? null,
            rFts,
            rDense,
            bm25Val,
            cosVal,
            rawDenseVal: rawDenseScoreBySection.get(sectionId) ?? 0,
            topBm25,
            topCosine,
            isLexicalMode,
            safeRrfK,
        });
        const isEntityAnchored = isEntityAnchoredForSection(page.pageId, page, sec);
        const structMult = computeStructuralRrfMultiplier({
            sec,
            quality: sectionQualityById.get(sectionId),
            pageSectionCount: (sectionsByPage.get(page.pageId) ?? []).length,
            rAlias,
            bm25Val,
            cosVal,
            isEntityAnchored,
            isBroadQuery,
            inDegree: inDegreeByPage.get(page.pageId) ?? 0,
            maxInDegree,
            totalAllowedPages,
            totalAllowedSections,
        });
        const nonCarryoverRrf = baseRrfScore * structMult;
        const nonAliasRrf = Math.max(0, (baseRrfScore - aliasComponent) * structMult);
        const secContentBm25ForCap = contentBm25BySection.get(sectionId) ?? 0;
        const passesSafetyNetForCap = !isLexicalSafetyNetOnly
            || secContentBm25ForCap >= 5.0
            || (secContentBm25ForCap >= 2.2 && (rawDenseScoreBySection.get(sectionId) ?? 0) >= 0.22);
        if (!constantPageIds.has(page.pageId) && passesSafetyNetForCap && nonCarryoverRrf > maxNonCarryoverDynamicRrf) {
            maxNonCarryoverDynamicRrf = nonCarryoverRrf;
        }
        const rrfScore = (baseRrfScore + carryoverBoost) * structMult;

        rawFused.push({
            section: sec,
            page,
            entityKey: resolveSectionEntityKey(page.pageId, sec, { totalAllowedPages, totalAllowedSections }),
            isEntityAnchored,
            rrfScore,
            nonCarryoverRrf,
            nonAliasRrf,
            hasCarryover: carryoverBoost > 0,
            carryoverDamping: carryoverDampingBySection.get(sectionId) ?? 0,
            rAlias: rAlias ?? null,
            aliasDamping: aliasDampingBySection.get(sectionId) ?? 0,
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
        isConstantPage: item => constantPageIds.has(item.page.pageId),
        getPageKey: item => item.page.pageId,
        getSecId: item => item.section.section_id,
    });
    for (const item of rawFused) {
        const secContentBm25ForCap = contentBm25BySection.get(item.section.section_id) ?? 0;
        const passesSafetyNetForCap = !isLexicalSafetyNetOnly
            || secContentBm25ForCap >= 5.0
            || (secContentBm25ForCap >= 2.2 && (rawDenseScoreBySection.get(item.section.section_id) ?? 0) >= 0.22);
        if (!constantPageIds.has(item.page.pageId) && passesSafetyNetForCap && item.nonCarryoverRrf > maxNonCarryoverDynamicRrf) {
            maxNonCarryoverDynamicRrf = item.nonCarryoverRrf;
        }
    }

    const fused = rawFused.map(item => (
        item.hasCarryover && item.rAlias === null && maxNonCarryoverDynamicRrf > 0
            ? { ...item, rrfScore: Math.min(item.rrfScore, maxNonCarryoverDynamicRrf * 0.90) }
            : item
    ));

    fused.sort((a, b) => b.rrfScore - a.rrfScore);

    // --- Pass 1: Primary Sections (Exact Incremental Budget Check w/ Bounded Skipping & RRF Floor) ---
    const hasDualSignalCandidate = fused.some(item => item.rFts !== null && item.rDense !== null);
    const wantWorldDirector =
        enableWorldDirector === true &&
        !isLowConfidenceGate &&
        !isDirectRecallOrQuestionTurn(rawLatest) &&
        !isPhaticTurn;
    const isExcludedDirectorPage = wantWorldDirector
        ? _createDirectorExclusionChecker(excludeDirectorPageIds, allowedPages, p => p)
        : null;
    const eligibleDirectorPages = wantWorldDirector
        ? allowedPages.filter(p =>
            isDirectorEntityType(p.entityType) &&
            !constantPageIds.has(p.pageId) &&
            !selectiveBlockedPageIds.has(p.pageId) &&
            !isExcludedDirectorPage(p),
        )
        : [];
    const directorTailReserve = (wantWorldDirector && eligibleDirectorPages.length > 0 && safeBudget > 800)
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
        getSectionVector: queryVec ? (secId => snap.getSectionVector(secId)) : null,
        contentBm25BySection,
        contentMatchedTermsBySection,
        rawDenseScoreBySection,
        totalGazetteerHits,
        sectionsByPage,
        totalAllowedPages,
        totalAllowedSections,
        isConstantPage: item => constantPageIds.has(item.page.pageId),
        isSelfCard: item => Boolean(characterMode === 'character' && activeCharPageId && item.page.pageId === activeCharPageId),
        getPageKey: item => item.page.pageId,
        getSecId: item => item.section.section_id,
        isEntityAnchored: item => isEntityAnchoredForSection(item.page.pageId, item.page, item.section),
        renderPrompt,
        trimFirstHit: (item, budget) => trimSingleHitToBudget(
            item,
            budget,
            h => h.page.pageId,
            compactBodyMap ? { compactBodyMap, getSectionKey: h => h.section.section_id } : null,
        ),
    });
    let selectedCarryoverCount = pass1CarryoverCount;

    const selectedDynamicPageIds = new Set(selectedDynamicHits.map(h => h.page.pageId));
    let hasDynamicDirectorHit = selectedDynamicHits.some(h => isDirectorEntityType(h.page.entityType));
    const activePass2Ceiling = hasDynamicDirectorHit ? safeBudget : (safeBudget - directorTailReserve);

    // --- Pass 2: 1-Hop [[wikilink]] Bidirectional Neighbor Expansion (Parent-Salience & Query-Relevance Ranked) ---
    const neighborSummaries = [];
    const remainingNeighborSummaries = [];
    const pass2BudgetCap = Math.min(activePass2Ceiling, pass1Tokens + reservedHopBudget);
    if (safeExpandHops > 0 && !isLexicalSafetyNetOnly && selectedDynamicPageIds.size > 0) {
        const neighborCandidates = [];
        const excludedNeighborPages = new Set([...constantPageIds, ...selectedDynamicPageIds]);
        const neighborCandByPageId = new Map();
        const upsertDynamicNeighbor = (targetPage, hit, hitIdx, relationType, direction, directionRank) => {
            if (!targetPage || excludedNeighborPages.has(targetPage.pageId) || selectiveBlockedPageIds.has(targetPage.pageId)) {
                return;
            }
            const hitIsAnchored = Boolean(hit.rAlias !== null || hit.hasCarryover || hit.isEntityAnchored);
            const existing = neighborCandByPageId.get(targetPage.pageId);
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
                page: targetPage,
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
            neighborCandByPageId.set(targetPage.pageId, cand);
            neighborCandidates.push(cand);
        };

        // 1. Outgoing links from primary matched pages (highest tie-break priority).
        for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
            const hit = selectedDynamicHits[hitIdx];
            const outLinks = getOutLinks(hit.page.pageId);
            for (const l of outLinks) {
                const targetPage = allowedByLookupKey.get(l.to_target_key);
                upsertDynamicNeighbor(targetPage, hit, hitIdx, l.relation_type, 'outgoing', 0);
            }
        }

        // 2. Incoming backlinks from allowed pages (secondary tie-break priority).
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
                const inLinks = snap.inLinksByTarget.get(tKey) ?? [];
                for (const l of inLinks) {
                    const sourcePage = allowedById.get(l.from_page_id);
                    upsertDynamicNeighbor(sourcePage, hit, hitIdx, l.relation_type, 'incoming', 1);
                }
            }
        }

        // 3. Outgoing links from active constant hub pages (when dynamic gate already passed & target has query overlap or opt-in World Director rule/situation/law/lore type).
        for (let constIdx = 0; constIdx < activeConstantPages.length; constIdx++) {
            const cPage = activeConstantPages[constIdx];
            const outLinks = getOutLinks(cPage.pageId);
            for (const l of outLinks) {
                const targetPage = allowedByLookupKey.get(l.to_target_key);
                if (!targetPage || excludedNeighborPages.has(targetPage.pageId) || neighborCandByPageId.has(targetPage.pageId) || selectiveBlockedPageIds.has(targetPage.pageId)) continue;
                const targetSecs = sectionsByPage.get(targetPage.pageId) ?? [];
                if (!_isConstantHubNeighborEligible(
                    targetPage,
                    targetSecs,
                    s => s.section_id,
                    { ftsScoreBySection, contentBm25BySection, rawDenseScoreBySection, aliasBoostBySection, wantWorldDirector },
                )) {
                    continue;
                }
                const cand = {
                    page: targetPage,
                    viaTitle: cPage.title,
                    relationType: l.relation_type,
                    direction: 'outgoing',
                    scoreDirection: 'constant_outgoing',
                    directionRank: 2,
                    hitOrder: selectedDynamicHits.length + constIdx,
                    origOrder: neighborCandidates.length,
                    hasAnchoredParent: true,
                    queryScore: 0,
                };
                neighborCandByPageId.set(targetPage.pageId, cand);
                neighborCandidates.push(cand);
            }
        }

        const survivingNeighbors = [];
        for (const cand of neighborCandidates) {
            const pageSecs = sectionsByPage.get(cand.page.pageId) ?? [];
            const baseQueryScore = computeNeighborQueryScore(
                pageSecs,
                s => s.section_id,
                {
                    rawDenseScoreBySection,
                    ftsScoreBySection,
                    aliasBoostBySection,
                    safeRrfK,
                    direction: cand.scoreDirection ?? cand.direction,
                    getSecObj: s => s,
                    sectionQualityById,
                    isBroadQuery,
                    totalAllowedPages,
                    totalAllowedSections,
                    inDegree: inDegreeByPage.get(cand.page.pageId) ?? 0,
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
        if (survivingNeighbors.length > 0 && snap.allLinks.length > 0) {
            const isConstantForPpr = page =>
                constantPageIds.has(page.pageId) ||
                (Boolean(page.isConstant) && !unpinnedSet.has(page.relPath));
            const isBlockedForPpr = page => selectiveBlockedPageIds.has(page.pageId);
            let eligiblePprCount = 0;
            for (let i = 0; i < allowedPages.length; i++) {
                const page = allowedPages[i];
                if (!isConstantForPpr(page) && !isBlockedForPpr(page)) {
                    eligiblePprCount += 1;
                    if (eligiblePprCount >= 3) break;
                }
            }
            if (eligiblePprCount >= 3) {
                const pprLinks = [];
                for (let i = 0; i < snap.allLinks.length; i++) {
                    const row = snap.allLinks[i];
                    if (!row.to_target_key) continue;
                    const srcPage = allowedById.get(row.from_page_id);
                    if (!srcPage || isConstantForPpr(srcPage) || isBlockedForPpr(srcPage)) continue;
                    const targetPage = allowedByLookupKey.get(row.to_target_key);
                    if (!targetPage || targetPage.pageId === srcPage.pageId || isConstantForPpr(targetPage) || isBlockedForPpr(targetPage)) continue;
                    pprLinks.push({ fromKey: row.from_page_id, toTargetKey: row.to_target_key });
                }
                if (pprLinks.length > 0) {
                    const pprRes = computeTargetDegreeDampedPpr({
                        allowedEntries: allowedPages,
                        byLookupKey: allowedByLookupKey,
                        linkEdges: pprLinks,
                        fused,
                        getEntryKey: page => page.pageId,
                        getEntryPage: page => page,
                        getFusedKey: item => item.page.pageId,
                        isConstantEntry: isConstantForPpr,
                        isBlockedEntry: isBlockedForPpr,
                        isSelfCardKey: activeCharPageId ? key => key === activeCharPageId : null,
                        characterMode,
                    });
                    if (pprRes?.pprByPageId?.size > 0) {
                        for (const cand of survivingNeighbors) {
                            const hm = pprRes.pprByPageId.get(cand.page.pageId);
                            if (!hm || !(hm.relPpr > 0)) continue;
                            const multiAnchorBonus = hm.seededNbrs >= 2
                                ? 0.25 * Math.min(2, hm.seededNbrs - 1)
                                : 0;
                            cand.queryScore += 0.85 * hm.relPpr + multiAnchorBonus;
                        }
                    }
                }
            }
        }
        survivingNeighbors.sort((a, b) =>
            (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
            (a.directionRank - b.directionRank) ||
            (a.hitOrder - b.hitOrder) ||
            (a.origOrder - b.origOrder),
        );

        for (const cand of survivingNeighbors) {
            const secretTag = cand.page.visibility === 'secret' && cand.page.knownBy.length
                ? ` [Secret — Known only by: ${cand.page.knownBy.join(', ')}]`
                : '';
            const snippet = trimNeighborSummarySnippet(cand.page.leadSummary, PASS2_SNIPPET_MAX_TOKENS);
            const line = `- ${cand.page.title} (${cand.page.entityType}): ${snippet}${secretTag}`;
            const candidateSummary = {
                pageId: cand.page.pageId,
                title: cand.page.title,
                entityType: cand.page.entityType,
                relationType: cand.relationType,
                direction: cand.direction,
                viaTitle: cand.viaTitle,
                line,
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
        if (constantPageIds.has(item.page.pageId)) continue;
        const isPureCarryover = Boolean(item.hasCarryover && item.rAlias === null);
        if (isPureCarryover && selectedCarryoverCount >= maxCarryoverSelections) continue;
        if (isLexicalSafetyNetOnly) {
            const secContentBm25 = contentBm25BySection.get(item.section.section_id) ?? 0;
            const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(item.section.section_id) ?? 0) >= 0.22;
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
            isEntityAnchoredForSection(item.page.pageId, item.page, item.section),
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
        const isSelfCard = characterMode === 'character' && activeCharPageId && item.page.pageId === activeCharPageId;
        const pageSectionCount = (sectionsByPage.get(item.page.pageId) ?? []).length;
        const maxPerPage = isSelfCard
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : (safeBudget > 600 || pageSectionCount >= 4 ? Math.min(effectiveMaxPrimary, pass3MidPageCap) : 2);
        const pageCount = perPageSectionCount.get(item.page.pageId) ?? 0;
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
                secContentBm25: contentBm25BySection.get(item.section.section_id) ?? 0,
                secContentMatchedTerms: contentMatchedTermsBySection.get(item.section.section_id) ?? 0,
                rawCosine: rawDenseScoreBySection.get(item.section.section_id) ?? item.cosine ?? 0,
                totalGazetteerHits,
            })) {
                continue;
            }
            selectedDynamicHits.push(item);
            selectedIndices.add(i);
            selectedEntityKeys.add(item.entityKey);
            perPageSectionCount.set(item.page.pageId, pageCount + 1);
            if (isPureCarryover) selectedCarryoverCount += 1;
            if (itemIsDirectorType) {
                hasDynamicDirectorHit = true;
            }
        }
    }

    // --- Pass 3b: Fill leftover tail budget (after Pass 3 primary reclamation) with deferred relevant neighbors ---
    const finalDynamicPageIds = new Set(selectedDynamicHits.map(h => h.page.pageId));
    const pass3bCeiling = hasDynamicDirectorHit ? safeBudget : (safeBudget - directorTailReserve);
    if (safeExpandHops > 0 && neighborSummaries.length < maxNeighborSummaries && remainingNeighborSummaries.length > 0) {
        for (const candidateSummary of remainingNeighborSummaries) {
            if (neighborSummaries.length >= maxNeighborSummaries) break;
            if (finalDynamicPageIds.has(candidateSummary.pageId)) continue;
            if (estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass3bCeiling) {
                neighborSummaries.push(candidateSummary);
            }
        }
    }

    const combinedHits = [...pinnedHits, ...selectedDynamicHits];
    const gatedOut = combinedHits.length === 0;

    // --- Opt-In World Director (`enableWorldDirector === true`) ---
    const neighborPageIds = new Set(neighborSummaries.map(n => n.pageId));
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
        && eligibleDirectorPages.length > 0
    ) {
        const aliasClaimCount = _buildUnambiguousAliasMap(allowedPages, p => p);
        const anchorPageIds = new Set([...constantPageIds, ...finalDynamicPageIds]);
        const anchorOutTargetKeys = new Set();
        const anchorCanonicalKeys = new Set();
        for (const anchorPid of anchorPageIds) {
            const anchorPage = allowedById.get(anchorPid);
            if (!anchorPage) continue;
            for (const k of _collectPageCanonicalTargetKeys(anchorPage, aliasClaimCount)) {
                anchorCanonicalKeys.add(k);
            }
            for (const l of getOutLinks(anchorPid)) {
                if (l.to_target_key) anchorOutTargetKeys.add(l.to_target_key);
            }
        }

        const directorCandidates = [];
        for (const candPage of eligibleDirectorPages) {
            if (finalDynamicPageIds.has(candPage.pageId) || neighborPageIds.has(candPage.pageId)) continue;
            let isConnected = 0;
            if (anchorPageIds.size > 0) {
                const candKeys = _collectPageCanonicalTargetKeys(candPage, aliasClaimCount);
                for (const k of candKeys) {
                    if (anchorOutTargetKeys.has(k)) {
                        isConnected = 1;
                        break;
                    }
                }
                if (!isConnected) {
                    for (const outKey of anchorOutTargetKeys) {
                        if (allowedByLookupKey.get(outKey)?.pageId === candPage.pageId) {
                            isConnected = 1;
                            break;
                        }
                    }
                }
                if (!isConnected) {
                    for (const l of getOutLinks(candPage.pageId)) {
                        const tk = l.to_target_key;
                        if (!tk) continue;
                        if (anchorCanonicalKeys.has(tk)) {
                            isConnected = 1;
                            break;
                        }
                        const resolved = allowedByLookupKey.get(tk);
                        if (resolved && anchorPageIds.has(resolved.pageId)) {
                            isConnected = 1;
                            break;
                        }
                    }
                }
            }

            const pageSecs = sectionsByPage.get(candPage.pageId) ?? [];
            const queryScore = computeNeighborQueryScore(
                pageSecs,
                s => s.section_id,
                {
                    rawDenseScoreBySection,
                    ftsScoreBySection,
                    aliasBoostBySection,
                    safeRrfK,
                    direction: 'director',
                    getSecObj: s => s,
                    sectionQualityById,
                    isBroadQuery,
                    totalAllowedPages,
                    totalAllowedSections,
                    inDegree: inDegreeByPage.get(candPage.pageId) ?? 0,
                    maxInDegree,
                },
            );
            directorCandidates.push({
                page: candPage,
                pageSecs,
                isConnected,
                queryScore,
            });
        }

        directorCandidates.sort((a, b) =>
            (b.isConnected - a.isConnected) ||
            (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
            a.page.pageId.localeCompare(b.page.pageId),
        );

        for (const cand of directorCandidates) {
            const fitted = _buildFittedDirectorHookBlock({
                page: cand.page,
                pageSecs: cand.pageSecs,
                getSecObj: s => s,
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

/**
 * RavenVault Memory Consolidator: Poka-Yoke page synthesis, secret-key WeakMap guard, and vault page lookup.
 */
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeInlineText } from '../doc-compiler.mjs';
import { normalizeLookupKey, parseMarkdownNote } from '../markdown-parser.mjs';
import { formatHistoricalTimeSpan, reconcileHistoricalSectionInMarkdown } from './historical-section.mjs';
import {
    AUTHORIZED_EPISTEMIC_STATES,
    classifyFrontmatterLockValue,
    collectBodyTypedAndPlainLinks,
    collectMarkdownLinkTargets,
    collectObsidianEmbeds,
    computeDualMaskedProse,
    detectNewlyIntroducedUnsafeTokens,
    escapePromptTokens,
    extractInlineProtectedSections,
    extractRawFrontmatterPrefix,
    findManagedHistoricalBlockBounds,
    HISTORICAL_SECTION_HEADING,
    HUMAN_AUTHORED_MARKER_RE,
    inspectFrontmatterOnly,
    LEADING_FM_DELIM_RAW_RE,
    LEADING_FM_DELIM_RE,
    MANAGED_HISTORICAL_MARKER_RE,
    MAX_FM_STRIP_PASSES,
    MAX_LLM_REPLY_CHARS,
    MAX_NOTE_FILE_BYTES,
    measureProseLength,
    MIN_LLM_PROSE_RETENTION_RATIO,
    normalizeEdgeVisibility,
    normalizeRelVaultLinkKey,
    resolvePlanSourceDir,
    RV_EDGE_ANY_MARKER_RE,
    stripDelimitedBlocksLinear,
    stripManagedHistoricalSection,
    stripOuterMarkdownFence,
} from './markdown-safety.mjs';

export const CONSOLIDATE_PAGE_SYSTEM_PROMPT =
    'You carefully update an Obsidian Markdown wiki page using newly consolidated canon facts. ' +
    'Do NOT output YAML frontmatter (the caller preserves frontmatter verbatim). ' +
    'Start with `# <Title>`, preserve all distinct existing facts and sections, and NEVER alter, reword, or remove ' +
    'any section marked with `<!-- human_authored -->`. ' +
    'Do NOT edit or remove `## Historical & Superseded State` managed markers (the caller reconciles historical entries deterministically). ' +
    'Never invent unstated lore or condense away established details.';

export const MAX_CONSOLIDATE_PROMPT_ENDURING_ENTRIES = 40;

const MAX_CONSOLIDATE_PROMPT_HISTORICAL_ENTRIES = 40;

export const MAX_CONSOLIDATE_LLM_RAW_BODY_CHARS = 48_000;

function validateVaultRelPathStrict(relPath) {
    if (typeof relPath !== 'string') {
        const err = new Error('Target relPath must be a string.');
        err.statusCode = 400;
        throw err;
    }
    if (/[\x00-\x1f\x7f]/.test(relPath) || relPath.includes(':')) {
        const err = new Error(`Invalid vault target path '${relPath}'.`);
        err.statusCode = 400;
        throw err;
    }
    const normalized = relPath.replace(/\\/g, '/').trim();
    if (!normalized || normalized.startsWith('/') || normalized.endsWith('/')) {
        const err = new Error(`Path traversal or absolute path rejected: '${relPath}'.`);
        err.statusCode = 403;
        throw err;
    }
    const segments = normalized.split('/');
    for (const seg of segments) {
        if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
            const err = new Error(`Path traversal or hidden segment rejected: '${relPath}'.`);
            err.statusCode = 403;
            throw err;
        }
    }
    if (!normalized.toLowerCase().endsWith('.md')) {
        const err = new Error(`Consolidation target must be a .md file: '${relPath}'.`);
        err.statusCode = 400;
        throw err;
    }
    return { cleanRelPath: segments.join('/'), segments };
}

/**
 * Enforces segment-by-segment `lstat` (rejecting every symlink) + `realpath` + `path.relative`
 * containment strictly inside `vaultDir`.
 */
export async function resolveSafeVaultFilePath(vaultDir, relPath, { mustExist = true } = {}) {
    if (typeof vaultDir !== 'string' || !vaultDir.trim()) {
        const err = new Error('vaultDir must be a non-empty directory path.');
        err.statusCode = 400;
        throw err;
    }
    const { cleanRelPath, segments } = validateVaultRelPathStrict(relPath);

    const rootAbs = path.resolve(vaultDir);
    let rootStat;
    try {
        rootStat = await lstat(rootAbs);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            const missing = new Error(`Vault directory does not exist: ${vaultDir}`);
            missing.statusCode = 404;
            throw missing;
        }
        throw err;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        const err = new Error('Vault root directory cannot be a symbolic link or non-directory.');
        err.statusCode = 403;
        throw err;
    }

    const realRoot = await realpath(rootAbs);
    let currentAbs = realRoot;
    let targetStat = null;

    for (let i = 0; i < segments.length; i++) {
        currentAbs = path.join(currentAbs, segments[i]);
        let st;
        try {
            st = await lstat(currentAbs);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                if (mustExist) {
                    const notFound = new Error(`Target note not found: ${cleanRelPath}`);
                    notFound.statusCode = 404;
                    throw notFound;
                }
                break;
            }
            throw err;
        }
        if (st.isSymbolicLink()) {
            const err = new Error(`Symbolic links inside vault directories are forbidden: '${cleanRelPath}'.`);
            err.statusCode = 403;
            throw err;
        }
        const isLast = i === segments.length - 1;
        if (!isLast && !st.isDirectory()) {
            const err = new Error(`Parent segment is not a directory for '${cleanRelPath}'.`);
            err.statusCode = 400;
            throw err;
        }
        if (isLast) {
            if (!st.isFile()) {
                const err = new Error(`Target path must refer to a regular file: '${cleanRelPath}'.`);
                err.statusCode = 400;
                throw err;
            }
            if (st.size > MAX_NOTE_FILE_BYTES) {
                const err = new Error(`Target note '${cleanRelPath}' exceeds maximum allowed size (${MAX_NOTE_FILE_BYTES} bytes).`);
                err.statusCode = 413;
                throw err;
            }
            targetStat = st;
        }
    }

    const targetAbs = path.resolve(realRoot, ...segments);
    const relFromRoot = path.relative(realRoot, targetAbs);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
        const err = new Error(`Target path escapes vault directory: '${cleanRelPath}'.`);
        err.statusCode = 403;
        throw err;
    }

    if (targetStat) {
        const realTarget = await realpath(targetAbs);
        const realRel = path.relative(realRoot, realTarget);
        if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
            const err = new Error(`Resolved target path escapes vault directory: '${cleanRelPath}'.`);
            err.statusCode = 403;
            throw err;
        }
    }

    return {
        cleanRelPath,
        realRoot,
        targetAbs,
        stat: targetStat,
    };
}

export const PLAN_SECRET_KEYS_MAP = new WeakMap();

export function attachNonEnumerableSecretKeys(plan, secretKeysIterable) {
    if (!plan || typeof plan !== 'object') return [];
    const frozen = Object.freeze([...new Set(secretKeysIterable)]);
    PLAN_SECRET_KEYS_MAP.set(plan, frozen);
    Object.defineProperty(plan, 'secretOnlyPageKeys', {
        value: frozen,
        enumerable: false,
        configurable: true,
        writable: false,
    });
    return frozen;
}

export async function readSkippedVaultPages(vaultDir, existingPages = []) {
    const occupied = Array.isArray(existingPages?.occupiedRelPaths)
        ? existingPages.occupiedRelPaths
        : [];
    if (occupied.length === 0) return [];
    const includedSet = new Set(
        (Array.isArray(existingPages) ? existingPages : [])
            .map(p => (p && typeof p.relPath === 'string' ? p.relPath : ''))
            .filter(Boolean),
    );
    if (occupied.length <= includedSet.size) return [];

    const skippedPages = [];
    for (const relPath of occupied) {
        if (!relPath || includedSet.has(relPath)) continue;
        let content = '';
        try {
            const safe = await resolveSafeVaultFilePath(vaultDir, relPath, { mustExist: true });
            content = await readFile(safe.targetAbs, 'utf8');
        } catch {
            continue;
        }
        if (!content.trim()) continue;
        const parsed = parseMarkdownNote({ relPath, content });
        skippedPages.push({
            relPath,
            pageId: parsed.pageId,
            title: sanitizeInlineText(parsed.title) || relPath,
            aliases: Array.isArray(parsed.aliases)
                ? parsed.aliases.map(a => sanitizeInlineText(a)).filter(Boolean)
                : [],
            visibility: parsed.visibility === 'secret' ? 'secret' : 'public',
        });
    }
    return skippedPages;
}

export function buildVaultPageLookup(existingPages = [], skippedPages = [], externalEntityKeys = []) {
    const byKey = new Map(); // normalizedKey -> Array<{ page, rank }>
    const identityAliasMap = new Map(); // normalizedKey -> Set<normalizedKey>
    const keyOwners = new Map(); // normalizedKey -> Set<relPath>
    const pageIdentityEntries = [];
    const activePrimaryKeys = new Set();
    const blockedSubjectKeys = new Set();

    const pushCandidate = (key, page, rank) => {
        if (!key) return;
        if (!byKey.has(key)) byKey.set(key, []);
        const list = byKey.get(key);
        const existing = list.find(entry => entry.page.relPath === page.relPath);
        if (existing) {
            if (rank < existing.rank) existing.rank = rank;
            return;
        }
        list.push({ page, rank });
    };

    const registerKeyOwner = (key, relPath) => {
        if (!key) return;
        if (!keyOwners.has(key)) keyOwners.set(key, new Set());
        keyOwners.get(key).add(relPath);
    };

    const publicEntityKeys = new Set();
    const publicRelPathKeys = new Set();
    const secretCandidateKeys = new Set();
    const secretRelPathKeys = new Set();

    const recordSecretPageKeys = (page) => {
        if (!page || !page.relPath) return;
        const titleKey = normalizeLookupKey(page.title);
        const stemKey = normalizeLookupKey(path.posix.basename(page.relPath, '.md'));
        const idKey = normalizeLookupKey(page.pageId);
        const aliasKeys = (Array.isArray(page.aliases) ? page.aliases : [])
            .map(a => normalizeLookupKey(a))
            .filter(Boolean);
        for (const k of [titleKey, stemKey, idKey, ...aliasKeys]) {
            if (k) secretCandidateKeys.add(k);
        }
        const relKey = normalizeRelVaultLinkKey(page.relPath);
        if (relKey) {
            secretRelPathKeys.add(`@root/${relKey}`);
            secretRelPathKeys.add(`@root/${relKey}.md`);
            if (relKey.includes('/')) {
                secretRelPathKeys.add(relKey);
                secretRelPathKeys.add(`${relKey}.md`);
            }
        }
    };

    for (const page of existingPages) {
        if (!page || !page.relPath) continue;
        const titleKey = normalizeLookupKey(page.title);
        const stemKey = normalizeLookupKey(path.posix.basename(page.relPath, '.md'));
        const idKey = normalizeLookupKey(page.pageId);
        const aliasKeys = (Array.isArray(page.aliases) ? page.aliases : [])
            .map(a => normalizeLookupKey(a))
            .filter(Boolean);

        const allPageKeys = [titleKey, stemKey, idKey, ...aliasKeys].filter(Boolean);
        for (const pk of [titleKey, stemKey, idKey]) {
            if (pk) activePrimaryKeys.add(pk);
        }
        if (page.visibility === 'secret') {
            recordSecretPageKeys(page);
        } else {
            for (const k of allPageKeys) publicEntityKeys.add(k);
            const relKey = normalizeRelVaultLinkKey(page.relPath);
            if (relKey) {
                publicRelPathKeys.add(`@root/${relKey}`);
                publicRelPathKeys.add(`@root/${relKey}.md`);
                if (relKey.includes('/')) {
                    publicRelPathKeys.add(relKey);
                    publicRelPathKeys.add(`${relKey}.md`);
                }
            }
        }

        pushCandidate(titleKey, page, 0);
        for (const ak of aliasKeys) {
            pushCandidate(ak, page, 1);
        }
        pushCandidate(stemKey, page, 2);
        pushCandidate(idKey, page, 3);

        const identityKeys = new Set([titleKey, ...aliasKeys].filter(Boolean));
        for (const k of identityKeys) {
            registerKeyOwner(k, page.relPath);
        }
        pageIdentityEntries.push({ relPath: page.relPath, titleKey, identityKeys });
    }

    for (const skippedPage of (Array.isArray(skippedPages) ? skippedPages : [])) {
        if (!skippedPage) continue;
        if (skippedPage.visibility === 'secret') {
            recordSecretPageKeys(skippedPage);
        }
        const titleKey = normalizeLookupKey(skippedPage.title);
        const stemKey = skippedPage.relPath
            ? normalizeLookupKey(path.posix.basename(skippedPage.relPath, '.md'))
            : '';
        const idKey = normalizeLookupKey(skippedPage.pageId);
        const aliasKeys = (Array.isArray(skippedPage.aliases) ? skippedPage.aliases : [])
            .map(a => normalizeLookupKey(a))
            .filter(Boolean);
        const relKey = skippedPage.relPath ? normalizeRelVaultLinkKey(skippedPage.relPath) : '';
        for (const k of [titleKey, stemKey, idKey, ...aliasKeys, relKey]) {
            if (k && !activePrimaryKeys.has(k)) {
                blockedSubjectKeys.add(k);
            }
        }
    }

    if (externalEntityKeys && typeof externalEntityKeys !== 'string' && typeof externalEntityKeys[Symbol.iterator] === 'function') {
        for (const rawExt of externalEntityKeys) {
            if (typeof rawExt !== 'string' || !rawExt.trim()) continue;
            const lk = normalizeLookupKey(rawExt);
            if (lk && !activePrimaryKeys.has(lk)) {
                blockedSubjectKeys.add(lk);
            }
            if (rawExt.includes('/') || rawExt.includes('\\')) {
                const rk = normalizeRelVaultLinkKey(rawExt);
                if (rk && !activePrimaryKeys.has(rk)) {
                    blockedSubjectKeys.add(rk);
                }
            }
        }
    }

    const secretOnlyPageKeys = new Set();
    for (const k of secretCandidateKeys) {
        if (!publicEntityKeys.has(k)) {
            secretOnlyPageKeys.add(k);
        }
    }
    for (const rk of secretRelPathKeys) {
        if (!publicRelPathKeys.has(rk)) {
            secretOnlyPageKeys.add(rk);
        }
    }

    // Build strictly non-transitive, unambiguous per-page alias equivalence sets:
    // ONLY keys owned by a single distinct page may alias each other, preventing two distinct
    // characters sharing a surname/short alias (e.g. "Vane") from cross-authorizing secrets!
    for (const { titleKey, identityKeys } of pageIdentityEntries) {
        if (!titleKey || (keyOwners.get(titleKey)?.size ?? 0) !== 1) continue;
        const unambiguousKeys = [...identityKeys].filter(k => (keyOwners.get(k)?.size ?? 0) === 1);
        if (unambiguousKeys.length < 2) continue;
        const equivSet = new Set(unambiguousKeys);
        for (const k of unambiguousKeys) {
            identityAliasMap.set(k, equivSet);
        }
    }

    for (const list of byKey.values()) {
        list.sort((a, b) => a.rank - b.rank || a.page.relPath.localeCompare(b.page.relPath));
    }

    return { byKey, identityAliasMap, publicEntityKeys, secretOnlyPageKeys, blockedSubjectKeys };
}

function collectAuthorizedEdgeHolders(edge, identityAliasMap) {
    const holders = new Set();
    for (const ep of (Array.isArray(edge.epistemics) ? edge.epistemics : [])) {
        if (!AUTHORIZED_EPISTEMIC_STATES.has(ep.epistemicState)) continue;
        if (!ep.holderKey) continue;
        holders.add(ep.holderKey);
        const expanded = identityAliasMap.get(ep.holderKey);
        if (expanded) {
            for (const aliasKey of expanded) {
                holders.add(aliasKey);
            }
        }
    }
    return holders;
}

function isSecretPageAuthorizedForEdge(page, edge, identityAliasMap) {
    if (!page || page.visibility !== 'secret') {
        return { ok: false, reason: 'secret_edge_cannot_write_to_public_page' };
    }
    const pageKnownKeys = (Array.isArray(page.knownBy) ? page.knownBy : [])
        .map(k => normalizeLookupKey(k))
        .filter(Boolean);
    const authorizedHolders = collectAuthorizedEdgeHolders(edge, identityAliasMap);

    for (const knowerKey of pageKnownKeys) {
        if (!authorizedHolders.has(knowerKey)) {
            return { ok: false, reason: 'secret_page_known_by_exceeds_edge_holders' };
        }
    }
    return { ok: true, reason: null };
}

export function resolveTargetPageForEdge(edge, lookup) {
    const rawSubjKey = normalizeLookupKey(edge.subjectRaw);
    const subjKey = edge.subjectKey || rawSubjKey;
    if (
        (subjKey && lookup.blockedSubjectKeys?.has(subjKey))
        || (rawSubjKey && lookup.blockedSubjectKeys?.has(rawSubjKey))
    ) {
        return { matched: false, page: null, secretMismatch: null };
    }

    let candidates = (edge.subjectKey && lookup.byKey.get(edge.subjectKey))
        || (rawSubjKey && lookup.byKey.get(rawSubjKey))
        || [];
    let requireUnambiguous = false;

    if (candidates.length === 0) {
        const rawObjKey = normalizeLookupKey(edge.objectRaw);
        const objKey = edge.objectKey || rawObjKey;
        if (
            (objKey && lookup.blockedSubjectKeys?.has(objKey))
            || (rawObjKey && lookup.blockedSubjectKeys?.has(rawObjKey))
        ) {
            return { matched: false, page: null, secretMismatch: null };
        }
        candidates = (edge.objectKey && lookup.byKey.get(edge.objectKey))
            || (rawObjKey && lookup.byKey.get(rawObjKey))
            || [];
        requireUnambiguous = candidates.length > 0;
    }

    if (candidates.length === 0) {
        const locKey = normalizeLookupKey(edge.sceneLocationKey ?? '');
        if (locKey && !lookup.blockedSubjectKeys?.has(locKey)) {
            candidates = lookup.byKey.get(locKey) || [];
            requireUnambiguous = candidates.length > 0;
        }
    }

    if (candidates.length === 0) {
        return { matched: false, page: null, secretMismatch: null };
    }

    if (edge.visibility !== 'public') {
        const authorizedCandidates = [];
        let firstFailure = null;
        for (const cand of candidates) {
            const check = isSecretPageAuthorizedForEdge(cand.page, edge, lookup.identityAliasMap);
            if (check.ok) {
                authorizedCandidates.push(cand);
            } else if (!firstFailure) {
                firstFailure = {
                    edgeId: edge.edgeId,
                    targetRelPath: cand.page.relPath,
                    reason: check.reason,
                };
            }
        }
        if (authorizedCandidates.length === 0) {
            return { matched: true, page: null, secretMismatch: firstFailure };
        }
        if (requireUnambiguous) {
            const bestRank = authorizedCandidates[0].rank;
            const topRankHits = authorizedCandidates.filter(c => c.rank === bestRank);
            if (topRankHits.length > 1) {
                return { matched: false, page: null, secretMismatch: null };
            }
        }
        return { matched: true, page: authorizedCandidates[0].page, secretMismatch: null };
    }

    // Public edge: MUST match a public (`visibility !== 'secret'`) page; NEVER route public history into a secret note!
    const publicHits = candidates.filter(c => c.page.visibility !== 'secret');
    if (publicHits.length === 0) {
        return { matched: false, page: null, secretMismatch: null };
    }
    if (requireUnambiguous) {
        const bestRank = publicHits[0].rank;
        const topRankHits = publicHits.filter(c => c.rank === bestRank);
        if (topRankHits.length > 1) {
            return { matched: false, page: null, secretMismatch: null };
        }
    }
    return {
        matched: true,
        page: publicHits[0].page,
        secretMismatch: null,
    };
}

function escapeUntrustedEpisodicPromptField(text) {
    return escapePromptTokens(String(text ?? ''))
        .replace(/\[(?=\[)/g, '[\u200B')
        .replace(/\](?=\])/g, ']\u200B')
        .replace(/:(?=:)/g, ':\u200B');
}

export function buildPageConsolidationUserPrompt({
    relPath,
    title,
    visibility,
    rawBody,
    protectedSections,
    historicalEntries,
    enduringEntries,
}) {
    const safeTitle = escapePromptTokens(sanitizeInlineText(title));
    const safeRelPath = escapePromptTokens(sanitizeInlineText(relPath));
    const safeVisibility = escapePromptTokens(sanitizeInlineText(visibility));
    const lines = [
        `Target Wiki Page: ${safeTitle} [${safeRelPath}] (visibility: ${safeVisibility})`,
    ];
    if (protectedSections.length > 0) {
        lines.push(
            `Protected \`<!-- human_authored -->\` sections (MUST remain 100% byte-for-byte verbatim): ` +
            protectedSections.map(s => `"${escapePromptTokens(sanitizeInlineText(s.heading))}"`).join(', '),
        );
    }
    lines.push('', 'Existing Page Body:', rawBody.trim() || `# ${safeTitle}`);

    const cappedEnduring = (Array.isArray(enduringEntries) ? enduringEntries : [])
        .slice(0, MAX_CONSOLIDATE_PROMPT_ENDURING_ENTRIES);
    const cappedHistorical = (Array.isArray(historicalEntries) ? historicalEntries : [])
        .slice(0, MAX_CONSOLIDATE_PROMPT_HISTORICAL_ENTRIES);

    if (cappedEnduring.length > 0) {
        lines.push('', 'New Enduring Canon Facts to Integrate:');
        for (const e of cappedEnduring) {
            const tagParts = [];
            if (e.storyTimeLabel) {
                tagParts.push(escapeUntrustedEpisodicPromptField(e.storyTimeLabel));
            }
            if (
                e.eventTimeLabel
                && e.eventTimeLabel.toLowerCase() !== (e.storyTimeLabel || '').toLowerCase()
            ) {
                tagParts.push(`Event: ${escapeUntrustedEpisodicPromptField(e.eventTimeLabel)}`);
            }
            const timeLabel = tagParts.length > 0 ? `[${tagParts.join(' · ')}] ` : '';
            const rawFact = e.factText || [e.subjectRaw, e.predicate, e.objectRaw].filter(Boolean).join(' ');
            lines.push(`- ${timeLabel}${escapeUntrustedEpisodicPromptField(rawFact)}`);
        }
    }
    if (cappedHistorical.length > 0) {
        lines.push('', 'Recently Superseded / Historical Facts (for context — caller will append the managed Historical section automatically):');
        for (const h of cappedHistorical) {
            const safeSpan = escapeUntrustedEpisodicPromptField(formatHistoricalTimeSpan(h));
            const rawFact = h.factText || [h.subjectRaw, h.predicate, h.objectRaw].filter(Boolean).join(' ');
            const safeReason = escapeUntrustedEpisodicPromptField(h.reason || 'superseded');
            lines.push(`- [${safeSpan}] ${escapeUntrustedEpisodicPromptField(rawFact)} (${safeReason})`);
        }
    }
    lines.push('', 'Return ONLY the updated Markdown body starting with `# <Title>` (no YAML frontmatter).');
    return lines.join('\n');
}

function isTargetInSecretSet(targetKey, relTargetKeys, secretOnlySet) {
    if (targetKey && secretOnlySet.has(targetKey)) return true;
    const keys = Array.isArray(relTargetKeys) ? relTargetKeys : (relTargetKeys ? [relTargetKeys] : []);
    for (const relKey of keys) {
        if (relKey && (secretOnlySet.has(relKey) || secretOnlySet.has(`${relKey}.md`))) {
            return true;
        }
    }
    return false;
}

function isLookupKeyGrounded(targetKey, allowedWikilinkKeys, origProseNorm) {
    if (!targetKey) return true;
    if (allowedWikilinkKeys.has(targetKey)) return true;
    if (targetKey.length >= 3) {
        const escapedKey = targetKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const boundaryRe = new RegExp(`(?<![\\p{L}\\p{N}])${escapedKey}(?![\\p{L}\\p{N}])`, 'iu');
        if (boundaryRe.test(origProseNorm)) return true;
    }
    return false;
}

function detectForgedDataviewOrWikilinks(origProse, candProse, plan) {
    const planSourceDir = resolvePlanSourceDir(plan?.relPath);
    const origMasked = computeDualMaskedProse(origProse);
    const candMasked = computeDualMaskedProse(candProse);
    const origNonCodeText = origMasked.nonCodeText;
    const candNonCodeText = candMasked.nonCodeText;

    const origLinks = collectBodyTypedAndPlainLinks(
        origProse,
        origNonCodeText,
        planSourceDir,
        plan,
        origMasked.blockMaskedNul,
    );
    const candLinks = collectBodyTypedAndPlainLinks(
        candProse,
        candNonCodeText,
        planSourceDir,
        plan,
        candMasked.blockMaskedNul,
    );

    // Reject ANY newly introduced Dataview typed-link field (`[pred:: [[Target]]]`,
    // `(pred:: [[Target]])`, `pred:: [[Target]]`) absent from the original note (H3).
    for (const dvKey of candLinks.dataviewKeys) {
        if (!origLinks.dataviewKeys.has(dvKey)) {
            return 'llm_forged_dataview_link';
        }
    }

    // Validate newly introduced embeds, wikilinks, and Markdown links against secret-page isolation and grounding.
    const isPublicPlan = normalizeEdgeVisibility(plan?.visibility) === 'public';
    const rawSecretKeys = PLAN_SECRET_KEYS_MAP.get(plan)
        ?? (Array.isArray(plan?.secretOnlyPageKeys) ? plan.secretOnlyPageKeys : []);
    const secretOnlySet = new Set(rawSecretKeys);

    // M2: Scan non-code prose for Obsidian transclusion embeds `![[...]]`.
    // Reject ANY newly introduced `![[...]]` transclusion embed absent from `origProse`
    // (prioritizing `llm_embedded_secret_page` when targeting a secret vault note).
    const origEmbeds = collectObsidianEmbeds(origNonCodeText, planSourceDir);
    const candEmbeds = collectObsidianEmbeds(candNonCodeText, planSourceDir);
    for (const embed of candEmbeds.embeds) {
        if (origEmbeds.normSet.has(embed.normInner)) continue;
        if (isPublicPlan && isTargetInSecretSet(embed.targetKey, embed.relTargetKeys, secretOnlySet)) {
            return 'llm_embedded_secret_page';
        }
        return 'llm_forged_transclusion_embed';
    }

    const allowedWikilinkKeys = new Set(origLinks.wikilinkTargetKeys);

    const titleKey = normalizeLookupKey(plan?.title ?? '');
    if (titleKey) allowedWikilinkKeys.add(titleKey);
    if (Array.isArray(plan?.allowedPublicLinkKeys)) {
        for (const k of plan.allowedPublicLinkKeys) {
            if (k) allowedWikilinkKeys.add(k);
        }
    }
    const addCleanEndpoint = (rawStr, keyStr) => {
        const raw = String(rawStr ?? '');
        if (raw.includes('[[') || raw.includes(']]') || raw.includes('::')) return;
        const k = normalizeLookupKey(keyStr || raw);
        if (k && (!isPublicPlan || !secretOnlySet.has(k))) {
            allowedWikilinkKeys.add(k);
        }
    };
    for (const entry of [...(plan?.enduringEntries || []), ...(plan?.historicalEntries || [])]) {
        if (!entry) continue;
        addCleanEndpoint(entry.subjectRaw, entry.subjectKey);
        addCleanEndpoint(entry.objectRaw, entry.objectKey);
    }

    const origProseNorm = origNonCodeText
        .normalize('NFC')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();

    for (const item of candLinks.wikilinkItems) {
        const { targetKey, rawHasPath, relTargetKeys, relSig } = item;
        const existedInOrig = rawHasPath
            ? Boolean(relSig && origLinks.qualifiedRelTargetSigs.has(relSig))
            : origLinks.wikilinkTargetKeys.has(targetKey);
        if (existedInOrig) continue;
        if (isPublicPlan && isTargetInSecretSet(targetKey, relTargetKeys, secretOnlySet)) {
            return 'llm_linked_secret_page';
        }
        if (isLookupKeyGrounded(targetKey, allowedWikilinkKeys, origProseNorm)) continue;
        return 'llm_ungrounded_wikilink';
    }

    // Boyscout (M2): Also inspect standard Markdown links/images `[label](target.md)` / `![alt](target.md)`
    // and `obsidian://` deep links so `[x](secret-note.md)` cannot bypass secret isolation!
    const origMdLinks = collectMarkdownLinkTargets(origNonCodeText, planSourceDir);
    const candMdLinks = collectMarkdownLinkTargets(candNonCodeText, planSourceDir);
    for (const mdItem of candMdLinks.items) {
        if (origMdLinks.normHrefSet.has(mdItem.normHrefKey)) continue;
        if (isPublicPlan && isTargetInSecretSet(mdItem.lookupKey, mdItem.relTargetKeys, secretOnlySet)) {
            return 'llm_linked_secret_page';
        }
        if (mdItem.isObsidianUri) {
            return 'llm_forged_obsidian_uri';
        }
        if (mdItem.hasMdExt && !isLookupKeyGrounded(mdItem.lookupKey, allowedWikilinkKeys, origProseNorm)) {
            return 'llm_ungrounded_markdown_link';
        }
    }

    return null;
}

/**
 * Poka-Yoke gate validating an optional LLM page rewrite before committing to disk.
 * Falls back cleanly to deterministic `reconcileHistoricalSectionInMarkdown` if ANY guard trips:
 *  - Non-empty / bounded length
 *  - Valid YAML frontmatter (and no tampering with secret/lock metadata)
 *  - Every `<!-- human_authored -->` protected section preserved byte-for-byte verbatim
 *  - Total prose retention >= 80% of original body
 *  - Zero newly introduced ST macros, chat-template control tokens, or forged Dataview/wikilinks
 */
export function applyPokaYokePageSynthesis({
    existingContent,
    rawLlmReply,
    plan,
    protection,
    allowAppendOnHumanAuthored,
}) {
    const fallback = (fallbackReason) => {
        const reconciled = reconcileHistoricalSectionInMarkdown(
            existingContent,
            plan.historicalEntries,
            { allowAppendOnHumanAuthored },
        );
        return {
            content: reconciled.content,
            changed: reconciled.changed,
            addedEdgeIds: reconciled.addedEdgeIds,
            usedFallback: true,
            fallbackReason,
            protectionMode: reconciled.protectionMode,
        };
    };

    if (protection.mode === 'strict_lock' || protection.mode === 'append_only') {
        return fallback(`protection_mode_${protection.mode}`);
    }
    if (!protection.yamlValid) {
        return fallback('existing_yaml_invalid');
    }

    const rawReplyStr = String(rawLlmReply ?? '');
    if (!rawReplyStr.trim()) {
        return fallback('empty_llm_reply');
    }
    if (rawReplyStr.length > MAX_LLM_REPLY_CHARS) {
        return fallback('llm_reply_too_large');
    }

    // Strip thought blocks in O(L), normalize all CR/CRLF line endings, and safely unwrap only a true outer fence (M9).
    let candidate = stripDelimitedBlocksLinear(rawReplyStr, '<|channel>thought', '<channel|>')
        .replace(/\r\n?/g, '\n');
    candidate = stripDelimitedBlocksLinear(candidate, '<think>', '</think>', { caseInsensitive: true })
        .trim();
    candidate = stripOuterMarkdownFence(candidate);
    if (!candidate) {
        return fallback('empty_after_thought_strip');
    }

    const {
        prefix: origFmPrefix,
        bodyRaw: origBodyRaw,
        hasFrontmatter: origHasFrontmatter,
    } = extractRawFrontmatterPrefix(existingContent);
    const origBodyNorm = origBodyRaw.replace(/\r\n?/g, '\n');
    const {
        bodyWithoutHistory: origProseWithoutHistory,
        extractedManagedBlock: origManagedBlock,
    } = stripManagedHistoricalSection(origBodyNorm);
    if (origProseWithoutHistory.length > MAX_CONSOLIDATE_LLM_RAW_BODY_CHARS) {
        return fallback('page_body_exceeds_llm_cap');
    }

    // C2: Loop-strip up to 8 leading frontmatter blocks (catching trailing spaces/tabs on `---`,
    // leading `# yaml comment` lines, and bare `\r` via `\r\n?` normalization), validating YAML &
    // secret/lock preservation on every block, and rejecting stacked or unstripped leading `---`.
    let candidateNormalized = candidate.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const origInspected = inspectFrontmatterOnly(existingContent);
    let strippedFmCount = 0;
    let sawLockInjection = false;
    let sawSecurityTamper = false;
    while (strippedFmCount < MAX_FM_STRIP_PASSES && LEADING_FM_DELIM_RE.test(candidateNormalized)) {
        const llmInspected = inspectFrontmatterOnly(candidateNormalized);
        if (!llmInspected.hasFrontmatter) {
            // Leading `---` (e.g. `---   \n`, `---\t\n`, or `---\n# comment\n...`) that Obsidian/YAML
            // parses as frontmatter even when `inspectMarkdownNote` treats it as horizontal-rule-like.
            return fallback('llm_nested_frontmatter_rejected');
        }
        if (!llmInspected.yamlValid) {
            return fallback('llm_broken_yaml_frontmatter');
        }
        if (origInspected.properties.visibility === 'secret' && llmInspected.properties.visibility !== 'secret') {
            return fallback('llm_attempted_secret_downgrade');
        }
        if (
            llmInspected.properties.constant !== origInspected.properties.constant
            || llmInspected.properties.rag !== origInspected.properties.rag
            || llmInspected.properties.visibility !== origInspected.properties.visibility
        ) {
            sawSecurityTamper = true;
        }
        const llmExtraProps = llmInspected?.properties?.extraProperties ?? {};
        for (const [k, v] of Object.entries(llmExtraProps)) {
            const lowerK = k.trim().toLowerCase();
            if (
                (lowerK === 'human_authored' || lowerK === 'ravenvault_lock' || lowerK === 'lock')
                && classifyFrontmatterLockValue(v) !== 'none'
            ) {
                sawLockInjection = true;
            }
        }
        strippedFmCount += 1;
        candidateNormalized = llmInspected.body.replace(/^\uFEFF/, '').trim();
    }
    if (
        strippedFmCount > 1
        || LEADING_FM_DELIM_RE.test(candidateNormalized)
        || inspectFrontmatterOnly(candidateNormalized).hasFrontmatter
    ) {
        return fallback('llm_nested_frontmatter_rejected');
    }
    if (sawLockInjection) {
        return fallback('llm_attempted_lock_injection');
    }
    if (sawSecurityTamper) {
        return fallback('llm_attempted_frontmatter_tamper');
    }
    candidate = candidateNormalized;

    if (!candidate) {
        return fallback('empty_candidate_body');
    }

    const candidateBodyNorm = candidate.replace(/\r\n?/g, '\n').trim();
    // H5: Only strip an unmarked `## Historical & Superseded State` heading if the original note
    // owned a managed historical heading AND did NOT also contain a separate manual historical heading.
    const origProseHasManualHistoricalHeading =
        findManagedHistoricalBlockBounds(origProseWithoutHistory).headingOffset !== -1;
    const origManagedOwnsHeading = Boolean(origManagedBlock)
        && origManagedBlock.toLowerCase().startsWith(HISTORICAL_SECTION_HEADING.toLowerCase());
    const { bodyWithoutHistory: candidateProseOnly } = stripManagedHistoricalSection(candidateBodyNorm, {
        stripUnmarkedHeading: origManagedOwnsHeading && !origProseHasManualHistoricalHeading,
    });

    // H5: Reject any residual/dangling managed historical markers or forged `rv-edge:` markers in candidate prose.
    if (MANAGED_HISTORICAL_MARKER_RE.test(candidateProseOnly) || RV_EDGE_ANY_MARKER_RE.test(candidateProseOnly)) {
        return fallback('llm_injected_managed_historical_marker');
    }

    // Check 1 (H5): ALWAYS enforce `candProtected.length === protection.protectedSections.length`
    // (including when original count is 0, blocking LLM-injected `<!-- human_authored -->` markers!).
    const candProtected = extractInlineProtectedSections(candidateProseOnly);
    if (candProtected.length !== protection.protectedSections.length) {
        return fallback(
            `protected_section_count_mismatch:${candProtected.length}/${protection.protectedSections.length}`,
        );
    }
    if (protection.protectedSections.length === 0 && HUMAN_AUTHORED_MARKER_RE.test(candidateBodyNorm)) {
        return fallback('llm_injected_human_authored_marker');
    }
    if (protection.protectedSections.length > 0) {
        const candCounts = new Map();
        for (const cSec of candProtected) {
            candCounts.set(cSec.rawBlock, (candCounts.get(cSec.rawBlock) || 0) + 1);
        }
        for (const origSec of protection.protectedSections) {
            const remaining = candCounts.get(origSec.rawBlock) || 0;
            if (remaining <= 0) {
                return fallback(`protected_section_altered:${origSec.heading}`);
            }
            candCounts.set(origSec.rawBlock, remaining - 1);
        }
    }

    // Check 2: Total non-historical prose must not shrink below 80% of original (strict ceil)!
    const origProseLen = measureProseLength(origBodyNorm);
    const candProseLen = measureProseLength(candidateProseOnly);
    if (origProseLen >= 20 && candProseLen < Math.ceil(origProseLen * MIN_LLM_PROSE_RETENTION_RATIO)) {
        return fallback(`prose_shrinkage_below_80pct:${candProseLen}/${origProseLen}`);
    }

    const bodyWithoutH1 = candidateProseOnly.replace(/^#\s+[^\r\n]+(?:\r?\n)*/, '').trim();
    if (origProseLen >= 20 && bodyWithoutH1.length < 16) {
        return fallback('candidate_body_too_short');
    }

    // H5 / L6: Reject LLM output ending inside an unclosed fenced code block so re-attached
    // `origManagedBlock` or reconciled historical blocks can never be trapped inside a fence.
    if (findManagedHistoricalBlockBounds(candidateProseOnly).hasUnclosedFence) {
        return fallback('llm_unclosed_code_fence');
    }

    // H3: Reject LLM output that introduces raw ST macros (`{{...}}`, `<USER>`, `<BOT>`, `<CHAR>`, `<GROUP>`),
    // chat-template control tokens (`<|...|>`, `<end_of_turn>`, `<start_of_turn>`, `</s>`, `[INST]`, `[/INST]`),
    // or forged/ungrounded Dataview typed-link fields / secret wikilinks absent from the original note.
    const unsafeTokenReason = detectNewlyIntroducedUnsafeTokens(origProseWithoutHistory, candidateProseOnly);
    if (unsafeTokenReason) {
        return fallback(unsafeTokenReason);
    }
    const forgedLinkReason = detectForgedDataviewOrWikilinks(origProseWithoutHistory, candidateProseOnly, plan);
    if (forgedLinkReason) {
        return fallback(forgedLinkReason);
    }

    // Re-attach original YAML frontmatter verbatim + original managed historical block (if any),
    // then run deterministic managed-block reconciliation for new historical entries.
    const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';

    let assembledBody = candidateProseOnly;
    if (origManagedBlock) {
        assembledBody = `${assembledBody}\n\n${origManagedBlock}`;
    }
    const bodyWithEol = eol === '\r\n' ? assembledBody.replace(/\n/g, '\r\n') : assembledBody;

    let assembled;
    if (origHasFrontmatter && origFmPrefix) {
        const fmNeedsBlank = !origFmPrefix.endsWith(`${eol}${eol}`) && !origFmPrefix.endsWith('\n\n');
        const fmSep = origFmPrefix.endsWith('\n') ? (fmNeedsBlank ? eol : '') : `${eol}${eol}`;
        assembled = `${origFmPrefix}${fmSep}${bodyWithEol}${eol}`;
    } else {
        assembled = `${origFmPrefix}${bodyWithEol}${eol}`;
    }

    // C2: Validate final YAML frontmatter integrity AND zero-frontmatter invariant on plain notes.
    const finalYamlCheck = inspectFrontmatterOnly(assembled);
    if (!finalYamlCheck.yamlValid) {
        return fallback('assembled_yaml_invalid');
    }
    const assembledNoBom = assembled.replace(/^\uFEFF/, '');
    if (
        (!origHasFrontmatter || !origFmPrefix)
        && (finalYamlCheck.hasFrontmatter || LEADING_FM_DELIM_RAW_RE.test(assembledNoBom))
    ) {
        return fallback('unexpected_frontmatter_on_plain_note');
    }

    const reconciled = reconcileHistoricalSectionInMarkdown(
        assembled,
        plan.historicalEntries,
        { allowAppendOnHumanAuthored },
    );
    // C2: NEVER return `changed: true` when reconciliation reports `strict_lock` or `human_authored_append_disabled`.
    if (
        reconciled.skippedReason === 'strict_lock'
        || reconciled.skippedReason === 'human_authored_append_disabled'
    ) {
        return {
            content: existingContent,
            changed: false,
            addedEdgeIds: [],
            usedFallback: true,
            fallbackReason: reconciled.skippedReason,
            protectionMode: reconciled.protectionMode,
        };
    }

    const enduringIds = (Array.isArray(plan.enduringEntries) ? plan.enduringEntries : [])
        .map(e => String(e.edgeId ?? '').trim())
        .filter(Boolean);
    const combinedEdgeIds = [...new Set([...reconciled.addedEdgeIds, ...enduringIds])];

    return {
        content: reconciled.content,
        changed: reconciled.content !== existingContent,
        addedEdgeIds: combinedEdgeIds,
        usedFallback: false,
        fallbackReason: null,
        protectionMode: protection.mode,
    };
}

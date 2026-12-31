/**
 * RavenVault Memory Consolidator: 3-stage consolidation preparation, finalization, vault commit locking, and atomic disk rollback.
 */
import { randomUUID } from 'node:crypto';
import {
    lstat,
    open,
    readFile,
    realpath,
    rename,
    unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { readExistingVaultWikiContext, sanitizeInlineText } from '../doc-compiler.mjs';
import {
    buildContradictionCheckPrompt,
    CONTRADICTION_CHECK_SYSTEM_PROMPT,
    countContradictionEligibleEdges,
    detectDeterministicContradictions,
    parseContradictionCheckReply,
} from './contradictions.mjs';
import { collectExistingHistoricalEdgeIds, reconcileHistoricalSectionInMarkdown } from './historical-section.mjs';
import {
    canNewerVisibilitySupersedeOlder,
    extractRawFrontmatterPrefix,
    inspectFrontmatterOnly,
    inspectHumanAuthoredProtection,
    isHumanAuthoredEdge,
    isStrictlyNewerEdge,
    normalizeEdgeRecord,
    normalizeEdgeVisibility,
    sanitizeEdgeIdForMarker,
    sha256Buffer,
    stripManagedHistoricalSection,
    toFiniteNumber,
} from './markdown-safety.mjs';
import {
    applyPokaYokePageSynthesis,
    attachNonEnumerableSecretKeys,
    buildPageConsolidationUserPrompt,
    buildVaultPageLookup,
    CONSOLIDATE_PAGE_SYSTEM_PROMPT,
    MAX_CONSOLIDATE_LLM_RAW_BODY_CHARS,
    MAX_CONSOLIDATE_PROMPT_ENDURING_ENTRIES,
    PLAN_SECRET_KEYS_MAP,
    readSkippedVaultPages,
    resolveSafeVaultFilePath,
    resolveTargetPageForEdge,
} from './synthesis.mjs';

const vaultCommitLocks = new Map();

function throwIfAborted(signal) {
    if (signal?.aborted) {
        const abortErr = new Error('Memory consolidation aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
}

async function resolveVaultCommitLockKey(vaultDir) {
    if (typeof vaultDir !== 'string' || !vaultDir.trim()) {
        const err = new Error('vaultDir must be a non-empty directory path.');
        err.statusCode = 400;
        throw err;
    }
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
    return realpath(rootAbs);
}

async function withVaultCommitLock(lockKey, fn) {
    const prev = vaultCommitLocks.get(lockKey) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    vaultCommitLocks.set(lockKey, tail);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (vaultCommitLocks.get(lockKey) === tail) {
            vaultCommitLocks.delete(lockKey);
        }
    }
}

async function atomicWriteVerifiedTarget(targetAbs, content, { mode = null } = {}) {
    let resolvedMode = (typeof mode === 'number' && Number.isInteger(mode))
        ? (mode & 0o777)
        : null;
    if (resolvedMode === null) {
        try {
            const st = await lstat(targetAbs);
            if (!st.isSymbolicLink()) {
                resolvedMode = st.mode & 0o777;
            }
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
    }

    const tmpPath = path.join(path.dirname(targetAbs), `.rv-tmp-${process.pid}-${randomUUID()}`);
    // Create temp file with restrictive 0o600 when replacing an existing file (then fchmod to exact
    // st.mode & 0o777 before rename so 0o600 notes never loosen even transiently); default to 0o644
    // masked by umask only when creating a brand-new file.
    const initialOpenMode = resolvedMode !== null ? 0o600 : 0o644;
    let fh = null;
    try {
        fh = await open(tmpPath, 'wx', initialOpenMode);
        if (Buffer.isBuffer(content)) {
            await fh.writeFile(content);
        } else {
            await fh.writeFile(String(content), 'utf8');
        }
        if (resolvedMode !== null) {
            await fh.chmod(resolvedMode);
        }
        await fh.sync();
        await fh.close();
        fh = null;
        await rename(tmpPath, targetAbs);
    } finally {
        if (fh) {
            await fh.close().catch(() => {});
        }
        await unlink(tmpPath).catch(() => {});
    }
}

function lookupSwipeInTimeline(timeline, mesId) {
    if (!timeline || typeof timeline !== 'object') return null;
    const maps = [timeline.activeSwipes, timeline.effectiveSwipes, timeline.swipes];
    for (const source of maps) {
        if (!source) continue;
        if (source instanceof Map) {
            if (source.has(mesId)) return toFiniteNumber(source.get(mesId), 0);
            if (source.has(String(mesId))) return toFiniteNumber(source.get(String(mesId)), 0);
        } else if (typeof source === 'object') {
            if (Object.prototype.hasOwnProperty.call(source, mesId)) {
                return toFiniteNumber(source[mesId], 0);
            }
            if (Object.prototype.hasOwnProperty.call(source, String(mesId))) {
                return toFiniteNumber(source[String(mesId)], 0);
            }
        }
    }
    return null;
}

function assertDuckTypedLedger(ledger) {
    if (
        !ledger
        || typeof ledger !== 'object'
        || typeof ledger.getActiveEdges !== 'function'
        || typeof ledger.getSupersededAndExpiredEdges !== 'function'
    ) {
        const err = new Error('Memory consolidation requires a valid ledger conforming to the EpisodicLedger interface.');
        err.statusCode = 400;
        throw err;
    }
}

/**
 * Stage 1 (Prepare, §6.3): Runs deterministic contradiction detection, maps eligible
 * expired/superseded (and optional enduring) edges to existing vault `.md` pages,
 * snapshots per-file SHA-256 locks, enforces `human_authored` & epistemic guards,
 * and builds optional LLM synthesis prompts for non-locked pages.
 */
export async function prepareMemoryConsolidation({
    ledger,
    vaultDir = null,
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    mode = 'deterministic',
    writeToVault = true,
    includeEnduringFacts = false,
    allowAppendOnHumanAuthored = true,
    disabledRelPaths = [],
    externalEntityKeys = [],
    maxPages = 20,
    extraContradictions = [],
    signal = undefined,
} = {}) {
    throwIfAborted(signal);
    assertDuckTypedLedger(ledger);
    const effectiveWriteToVault = writeToVault !== false;
    if (effectiveWriteToVault && (typeof vaultDir !== 'string' || !vaultDir.trim())) {
        const err = new Error('prepareMemoryConsolidation requires vaultDir when writeToVault is enabled.');
        err.statusCode = 400;
        throw err;
    }
    if (typeof branchId !== 'string' || !branchId.trim()) {
        const err = new Error('prepareMemoryConsolidation requires branchId.');
        err.statusCode = 400;
        throw err;
    }

    const effectiveMode = mode === 'llm' ? 'llm' : 'deterministic';
    const safeMaxPages = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0
        ? Math.min(100, Math.max(1, Math.floor(Number(maxPages))))
        : 20;
    const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};

    if (effectiveWriteToVault) {
        // Validate vaultDir root immediately (rejects missing or symlinked vault roots).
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
    }

    const [rawActiveEdges, rawSupersededEdges, existingPages] = effectiveWriteToVault
        ? await Promise.all([
            ledger.getActiveEdges({ branchId, headMesId, currentTick, ...swipeOpt }),
            ledger.getSupersededAndExpiredEdges({
                branchId,
                headMesId,
                currentTick,
                onlyUnconsolidated: true,
                ...swipeOpt,
            }),
            readExistingVaultWikiContext(vaultDir, { disabledRelPaths }),
        ])
        : [
            await ledger.getActiveEdges({ branchId, headMesId, currentTick, ...swipeOpt }),
            [],
            [],
        ];

    const activeEdges = (Array.isArray(rawActiveEdges) ? rawActiveEdges : [])
        .map((e, idx) => normalizeEdgeRecord(e, idx))
        .filter(Boolean);
    const supersededEdges = (Array.isArray(rawSupersededEdges) ? rawSupersededEdges : [])
        .map((e, idx) => normalizeEdgeRecord(e, idx))
        .filter(Boolean);

    const activeById = new Map(activeEdges.map(e => [e.edgeId, e]));
    const allEdgesById = new Map(activeById);
    for (const se of supersededEdges) {
        if (!allEdgesById.has(se.edgeId)) allEdgesById.set(se.edgeId, se);
    }

    // 1. Deterministic contradiction detection (+ optional pre-validated extraContradictions with C3/H4 guards).
    const deterministicContradictions = detectDeterministicContradictions(activeEdges);
    const contradictionsByOlder = new Map(deterministicContradictions.map(c => [c.olderEdgeId, c]));
    const causesContradictionCycle = (olderId, newerId) => {
        let curr = newerId;
        const visited = new Set([olderId]);
        while (curr) {
            if (visited.has(curr)) return true;
            visited.add(curr);
            curr = contradictionsByOlder.get(curr)?.newerEdgeId || null;
        }
        return false;
    };
    for (const extra of (Array.isArray(extraContradictions) ? extraContradictions : [])) {
        const olderId = String(extra?.olderEdgeId ?? '').trim();
        const newerId = String(extra?.newerEdgeId ?? '').trim();
        if (!olderId || !newerId || olderId === newerId || contradictionsByOlder.has(olderId)) continue;
        const olderEdge = activeById.get(olderId);
        const newerEdge = activeById.get(newerId);
        if (!olderEdge || !newerEdge) continue;
        // H4: Belief edges never contradict objective state or each other.
        if (olderEdge.edgeKind === 'belief' || newerEdge.edgeKind === 'belief') continue;
        // Protect manual/user-edited memories from automated Memory Sleep pruning.
        if (isHumanAuthoredEdge(olderEdge)) continue;
        // C3 / M1: A more-restricted edge MUST NEVER contradict a broader-visibility edge.
        if (!canNewerVisibilitySupersedeOlder(olderEdge.visibility, newerEdge.visibility)) continue;
        if (isStrictlyNewerEdge(olderEdge, newerEdge)) continue;
        // H4: Reject cycles across merged deterministic + LLM contradictions so mutual annihilation is impossible.
        if (causesContradictionCycle(olderId, newerId)) continue;
        contradictionsByOlder.set(olderId, {
            olderEdgeId: olderId,
            newerEdgeId: newerId,
            subjectKey: olderEdge.subjectKey,
            predicate: newerEdge.predicate || olderEdge.predicate,
            reason: 'contradicted',
            detail: sanitizeInlineText(extra.detail || `Semantic contradiction with '${newerId}'.`),
        });
    }
    const contradictions = [...contradictionsByOlder.values()];

    // Track highest mesId and swipeId on the active timeline for clean ledger supersession anchoring.
    let maxObservedMesId = 0;
    const swipeByMesId = new Map();
    for (const e of [...activeEdges, ...supersededEdges]) {
        if (e.sourceMesId > maxObservedMesId) maxObservedMesId = e.sourceMesId;
        if (!swipeByMesId.has(e.sourceMesId)) {
            swipeByMesId.set(e.sourceMesId, e.sourceSwipeId);
        }
    }

    // 2–5. Optional Markdown vault archival & synthesis planning (skipped completely when writeToVault === false
    //      so per-chat Memory Sleep never reads, locks, or mutates any Markdown vault files).
    const skippedHumanAuthored = [];
    const alreadyArchivedByRelPath = [];
    const skippedSecretMismatch = [];
    const unmatchedSet = new Set();
    const plans = [];

    if (effectiveWriteToVault) {
        // 2. Gather unconsolidated historical edges (already-superseded/expired + newly contradicted).
        // C3: NEVER copy a more-restricted superseding edge's temporal metadata (`storyTimeLabel` or
        // `eventTimeLabel`) onto a less-restricted historical entry (`non-public -> public` OR `secret -> scene_local`).
        const canInheritSupersedingTemporalMeta = (olderVis, newerVis) => {
            if (!newerVis) return true;
            return canNewerVisibilitySupersedeOlder(olderVis, newerVis);
        };
        const historicalById = new Map();
        for (const se of supersededEdges) {
            if (se.consolidatedAt !== null) continue;
            if (se.edgeKind === 'belief') continue;
            const superseding = se.supersedingEdgeId ? allEdgesById.get(se.supersedingEdgeId) : null;
            const allowSupersedingMeta = superseding
                ? canInheritSupersedingTemporalMeta(se.visibility, superseding.visibility)
                : true;
            const safeSupersededTimeLabel = allowSupersedingMeta
                ? (superseding?.storyTimeLabel || '')
                : '';
            historicalById.set(se.edgeId, {
                ...se,
                reason: se.supersessionReason || (se.validUntilTick !== null ? 'expired' : 'superseded'),
                supersededTimeLabel: safeSupersededTimeLabel,
            });
        }
        for (const c of contradictions) {
            const older = activeById.get(c.olderEdgeId);
            const newer = activeById.get(c.newerEdgeId);
            if (!older || older.consolidatedAt !== null || historicalById.has(older.edgeId)) continue;
            const allowNewerMeta = newer
                ? canInheritSupersedingTemporalMeta(older.visibility, newer.visibility)
                : true;
            const safeSupersededTimeLabel = allowNewerMeta
                ? (newer?.storyTimeLabel || '')
                : '';
            historicalById.set(older.edgeId, {
                ...older,
                reason: 'contradicted',
                supersessionReason: 'contradicted',
                supersededAtTick: newer?.validFromTick ?? currentTick ?? older.validFromTick,
                supersedingEdgeId: c.newerEdgeId,
                supersededTimeLabel: safeSupersededTimeLabel,
            });
        }

        // 3. Gather optional enduring active facts (when includeEnduringFacts === true).
        const enduringEdges = [];
        if (includeEnduringFacts) {
            for (const edge of activeEdges) {
                if (edge.consolidatedAt !== null) continue;
                if (edge.edgeKind === 'belief') continue;
                if (contradictionsByOlder.has(edge.edgeId)) continue;
                if (historicalById.has(edge.edgeId)) continue;
                enduringEdges.push(edge);
            }
        }

        // 4. Match edges to vault pages with strict epistemic hygiene checks.
        const skippedVaultPages = await readSkippedVaultPages(vaultDir, existingPages);
        const lookup = buildVaultPageLookup(existingPages, skippedVaultPages, externalEntityKeys);
        const sharedSecretOnlyPageKeys = Object.freeze([...lookup.secretOnlyPageKeys]);
        const groupedByRelPath = new Map();

        const ensureBucket = (page) => {
        if (!groupedByRelPath.has(page.relPath)) {
            groupedByRelPath.set(page.relPath, {
                page,
                historicalEntries: [],
                enduringEntries: [],
            });
        }
        return groupedByRelPath.get(page.relPath);
    };

    for (const histEdge of historicalById.values()) {
        const resolution = resolveTargetPageForEdge(histEdge, lookup);
        if (!resolution.matched) {
            if (histEdge.subjectRaw || histEdge.subjectKey) {
                unmatchedSet.add(histEdge.subjectRaw || histEdge.subjectKey);
            }
            continue;
        }
        if (resolution.secretMismatch) {
            skippedSecretMismatch.push(resolution.secretMismatch);
            continue;
        }
        ensureBucket(resolution.page).historicalEntries.push({
            edgeId: histEdge.edgeId,
            subjectKey: histEdge.subjectKey,
            subjectRaw: histEdge.subjectRaw,
            predicate: histEdge.predicate,
            objectKey: histEdge.objectKey,
            objectRaw: histEdge.objectRaw,
            factText: histEdge.factText,
            validFromTick: histEdge.validFromTick,
            validUntilTick: histEdge.validUntilTick,
            supersededAtTick: histEdge.supersededAtTick,
            storyTimeLabel: histEdge.storyTimeLabel,
            eventTimeLabel: histEdge.eventTimeLabel,
            timeEpoch: histEdge.timeEpoch,
            storyDay: histEdge.storyDay,
            eventDay: histEdge.eventDay,
            supersededTimeLabel: histEdge.supersededTimeLabel,
            reason: histEdge.reason,
            visibility: histEdge.visibility,
        });
    }

    for (const endEdge of enduringEdges) {
        const resolution = resolveTargetPageForEdge(endEdge, lookup);
        if (!resolution.matched) {
            if (endEdge.subjectRaw || endEdge.subjectKey) {
                unmatchedSet.add(endEdge.subjectRaw || endEdge.subjectKey);
            }
            continue;
        }
        if (resolution.secretMismatch) {
            skippedSecretMismatch.push(resolution.secretMismatch);
            continue;
        }
        ensureBucket(resolution.page).enduringEntries.push({
            edgeId: endEdge.edgeId,
            subjectKey: endEdge.subjectKey,
            subjectRaw: endEdge.subjectRaw,
            predicate: endEdge.predicate,
            objectKey: endEdge.objectKey,
            objectRaw: endEdge.objectRaw,
            factText: endEdge.factText,
            validFromTick: endEdge.validFromTick,
            storyTimeLabel: endEdge.storyTimeLabel,
            eventTimeLabel: endEdge.eventTimeLabel,
            timeEpoch: endEdge.timeEpoch,
            storyDay: endEdge.storyDay,
            eventDay: endEdge.eventDay,
            edgeKind: endEdge.edgeKind,
            visibility: endEdge.visibility,
        });
    }

    // 5. Inspect target files on disk, snapshot SHA-256 locks, and apply human_authored rules.
    const sortedRelPaths = [...groupedByRelPath.keys()].sort().slice(0, safeMaxPages);

    for (const relPath of sortedRelPaths) {
        const bucket = groupedByRelPath.get(relPath);
        const safeTarget = await resolveSafeVaultFilePath(vaultDir, relPath, { mustExist: true });
        const rawBuf = await readFile(safeTarget.targetAbs);
        const fileSha256 = sha256Buffer(rawBuf);
        const rawContent = rawBuf.toString('utf8');
        const protection = inspectHumanAuthoredProtection(rawContent);

        if (protection.mode === 'strict_lock') {
            skippedHumanAuthored.push({
                relPath,
                reason: protection.reason || 'strict_lock',
            });
            continue;
        }

        if (protection.mode === 'append_only' && !allowAppendOnHumanAuthored) {
            skippedHumanAuthored.push({
                relPath,
                reason: 'human_authored_append_disabled',
            });
            continue;
        }

        const effectiveEnduring = protection.mode === 'append_only' ? [] : bucket.enduringEntries;
        if (protection.mode === 'append_only' && bucket.historicalEntries.length === 0) {
            if (bucket.enduringEntries.length > 0) {
                skippedHumanAuthored.push({
                    relPath,
                    reason: protection.reason || 'human_authored_append_only',
                });
            }
            continue;
        }

        // Partition historical entries into already-archived on disk (crash recovery) vs pending writes.
        const existingDiskEdgeIds = collectExistingHistoricalEdgeIds(rawContent);
        const alreadyArchivedIds = [];
        const pendingHistoricalEntries = [];
        for (const entry of bucket.historicalEntries) {
            const safeMarkerId = sanitizeEdgeIdForMarker(entry.edgeId);
            if (safeMarkerId && existingDiskEdgeIds.has(safeMarkerId)) {
                alreadyArchivedIds.push(entry.edgeId);
            } else {
                pendingHistoricalEntries.push(entry);
            }
        }
        if (alreadyArchivedIds.length > 0) {
            alreadyArchivedByRelPath.push({
                relPath,
                edgeIds: [...new Set(alreadyArchivedIds)],
            });
        }

        // Skip redundant LLM synthesis and no-op writes when no enduring facts AND no new historical bullets remain!
        const preview = reconcileHistoricalSectionInMarkdown(
            rawContent,
            pendingHistoricalEntries,
            { allowAppendOnHumanAuthored },
        );
        const hasPendingHistoricalChange = preview.changed;
        const { bodyRaw } = extractRawFrontmatterPrefix(rawContent);
        const { bodyWithoutHistory } = stripManagedHistoricalSection(bodyRaw.replace(/\r\n/g, '\n'));
        // M18: Oversized notes (> 48,000 chars body) fall back deterministically instead of blowing LLM context.
        const bodyExceedsLlmCap = bodyWithoutHistory.length > MAX_CONSOLIDATE_LLM_RAW_BODY_CHARS;
        const needsLlm = effectiveMode === 'llm'
            && protection.mode === 'none'
            && protection.yamlValid
            && !bodyExceedsLlmCap
            && (effectiveEnduring.length > 0 || hasPendingHistoricalChange);

        if (!needsLlm && !hasPendingHistoricalChange) {
            continue;
        }

        // M18: Cap enduring entries passed to LLM prompt (and marked consolidated on success) to <= 40.
        const planEnduringEntries = needsLlm
            ? effectiveEnduring.slice(0, MAX_CONSOLIDATE_PROMPT_ENDURING_ENTRIES)
            : effectiveEnduring;

        let systemPrompt = null;
        let userPrompt = null;
        if (needsLlm) {
            systemPrompt = CONSOLIDATE_PAGE_SYSTEM_PROMPT;
            userPrompt = buildPageConsolidationUserPrompt({
                relPath,
                title: bucket.page.title,
                visibility: bucket.page.visibility,
                rawBody: bodyWithoutHistory,
                protectedSections: protection.protectedSections,
                historicalEntries: pendingHistoricalEntries,
                enduringEntries: planEnduringEntries,
            });
        }

        const plan = {
            relPath,
            title: bucket.page.title,
            fileSha256,
            protectionMode: protection.mode,
            visibility: bucket.page.visibility,
            historicalEntries: pendingHistoricalEntries,
            enduringEntries: planEnduringEntries,
            allowedPublicLinkKeys: [...lookup.publicEntityKeys],
            needsLlm,
            systemPrompt,
            userPrompt,
        };
        attachNonEnumerableSecretKeys(plan, sharedSecretOnlyPageKeys);
        plans.push(plan);
    }
    }

    const contradictionEligibleCount = countContradictionEligibleEdges(activeEdges);
    const contradictionCheck = (!effectiveWriteToVault && effectiveMode === 'llm' && contradictionEligibleCount >= 2)
        ? {
            systemPrompt: CONTRADICTION_CHECK_SYSTEM_PROMPT,
            userPrompt: buildContradictionCheckPrompt(activeEdges),
        }
        : null;

    // L9: Use null-prototype dictionary so edge IDs like "constructor" or "__proto__" cannot collide.
    const contradictionMeta = Object.create(null);
    let resolvedTimelineCache = undefined;
    const getResolvedTimeline = async () => {
        if (resolvedTimelineCache !== undefined) return resolvedTimelineCache;
        if (typeof ledger.resolveTimeline === 'function') {
            resolvedTimelineCache = await ledger.resolveTimeline(branchId, { headMesId, ...swipeOpt });
        } else {
            resolvedTimelineCache = null;
        }
        return resolvedTimelineCache;
    };

    for (const c of contradictions) {
        const newer = activeById.get(c.newerEdgeId);
        const sameBranch = !newer?.branchId || newer.branchId === branchId;
        if (newer && sameBranch) {
            // Anchor causally to the surviving edge's exact (sourceMesId, sourceSwipeId, validFromTick)
            // so Track B swipe/rewind resurrection and active_swipes filtering stay 100% consistent!
            contradictionMeta[c.olderEdgeId] = {
                sourceMesId: newer.sourceMesId,
                sourceSwipeId: newer.sourceSwipeId,
                supersededAtTick: newer.validFromTick,
                anchoredToSurvivor: true,
            };
            continue;
        }

        // M12: Inherited parent-branch contradiction (`newer.branchId !== branchId`):
        // Anchor to the surviving edge's turn clamped by effectiveHead on the child branch so
        // unrelated child swipes or rewinds past `newer` never resurrect `older` (while rewinding
        // before `newer` or switching away from `newer`'s swipe still resurrects `older` cleanly!).
        const timeline = await getResolvedTimeline();
        let effectiveHead;
        if (headMesId !== null && headMesId !== undefined) {
            effectiveHead = Number(headMesId);
        } else if (timeline?.headMesId !== null && timeline?.headMesId !== undefined) {
            effectiveHead = Number(timeline.headMesId);
        } else {
            const ownSeg = Array.isArray(timeline?.segments)
                ? timeline.segments.find(s => s?.branchId === branchId)
                : null;
            effectiveHead = Number.isFinite(Number(ownSeg?.maxMesId))
                ? Number(ownSeg.maxMesId)
                : Math.max(newer?.sourceMesId ?? 0, maxObservedMesId);
        }

        if (newer) {
            const anchorMesId = Math.max(0, Math.min(newer.sourceMesId, effectiveHead));
            const timelineSwipe = lookupSwipeInTimeline(timeline, anchorMesId);
            const anchorSwipeId = timelineSwipe !== null
                ? timelineSwipe
                : (newer.sourceSwipeId ?? 0);

            contradictionMeta[c.olderEdgeId] = {
                sourceMesId: anchorMesId,
                sourceSwipeId: anchorSwipeId,
                supersededAtTick: newer.validFromTick,
                anchoredToSurvivor: true,
            };
        } else {
            const anchorMesId = Math.max(0, effectiveHead);
            const timelineSwipe = lookupSwipeInTimeline(timeline, anchorMesId);
            const anchorSwipeId = timelineSwipe !== null
                ? timelineSwipe
                : (swipeByMesId.has(anchorMesId) ? swipeByMesId.get(anchorMesId) : 0);

            contradictionMeta[c.olderEdgeId] = {
                sourceMesId: anchorMesId,
                sourceSwipeId: anchorSwipeId,
                supersededAtTick: currentTick !== null && currentTick !== undefined
                    ? Number(currentTick)
                    : 0,
                anchoredToSurvivor: false,
            };
        }
    }

    return {
        branchId,
        headMesId,
        currentTick,
        mode: effectiveMode,
        writeToVault: effectiveWriteToVault,
        allowAppendOnHumanAuthored: Boolean(allowAppendOnHumanAuthored),
        contradictions,
        contradictionCheck,
        plans,
        alreadyArchivedByRelPath,
        skippedHumanAuthored,
        skippedSecretMismatch,
        unmatchedSubjects: [...unmatchedSet].sort(),
        _contradictionMeta: contradictionMeta,
    };
}

/**
 * Stage 2 (Finalize, §6.3): Re-verifies every planned file's SHA-256 on disk
 * (throws `err.statusCode = 409` on any concurrent disk modification, leaving all
 * files and ledger untouched), applies Poka-Yoke validation on optional `llmRepliesByRelPath`,
 * writes `.md` files atomically with strict symlink/path containment, prunes contradictions
 * in `ledger`, and marks consolidated edges via `ledger.markEdgesConsolidated`.
 * Supports `dryRun: true` with zero disk or ledger mutations.
 */
export async function finalizeMemoryConsolidation({
    ledger,
    vaultDir = null,
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    prepared,
    llmRepliesByRelPath = {},
    writeToVault = undefined,
    dryRun = false,
    signal = undefined,
} = {}) {
    throwIfAborted(signal);
    if (!prepared || typeof prepared !== 'object') {
        const err = new Error('finalizeMemoryConsolidation requires a prepared consolidation plan.');
        err.statusCode = 400;
        throw err;
    }
    const effectiveWriteToVault = writeToVault !== undefined
        ? Boolean(writeToVault)
        : (prepared.writeToVault !== false);
    if (!dryRun) {
        if (
            !ledger
            || typeof ledger !== 'object'
            || typeof ledger.supersedeEdge !== 'function'
            || (effectiveWriteToVault && typeof ledger.markEdgesConsolidated !== 'function')
        ) {
            const err = new Error('finalizeMemoryConsolidation requires ledger.supersedeEdge and ledger.markEdgesConsolidated.');
            err.statusCode = 400;
            throw err;
        }
    }

    const effectiveBranchId = String(branchId ?? prepared.branchId ?? '').trim();
    if (!effectiveBranchId) {
        const err = new Error('finalizeMemoryConsolidation requires branchId.');
        err.statusCode = 400;
        throw err;
    }

    if (!dryRun && effectiveWriteToVault) {
        const lockKey = await resolveVaultCommitLockKey(vaultDir);
        return withVaultCommitLock(lockKey, () => _executeFinalizeMemoryConsolidation({
            ledger,
            vaultDir,
            effectiveBranchId,
            headMesId,
            currentTick,
            activeSwipes,
            prepared,
            llmRepliesByRelPath,
            writeToVault: true,
            dryRun: false,
            signal,
        }));
    }

    return _executeFinalizeMemoryConsolidation({
        ledger,
        vaultDir,
        effectiveBranchId,
        headMesId,
        currentTick,
        activeSwipes,
        prepared,
        llmRepliesByRelPath,
        writeToVault: effectiveWriteToVault,
        dryRun: Boolean(dryRun),
        signal,
    });
}

async function _executeFinalizeMemoryConsolidation({
    ledger,
    vaultDir = null,
    effectiveBranchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    prepared,
    llmRepliesByRelPath = {},
    writeToVault = true,
    dryRun = false,
    signal = undefined,
}) {
    throwIfAborted(signal);
    const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};
    const effectiveWriteToVault = writeToVault !== false;

    const allowAppendOnHumanAuthored = prepared.allowAppendOnHumanAuthored !== false;
    const plans = effectiveWriteToVault && Array.isArray(prepared.plans) ? prepared.plans : [];
    const contradictions = Array.isArray(prepared.contradictions) ? prepared.contradictions : [];
    const skippedHumanAuthored = Array.isArray(prepared.skippedHumanAuthored)
        ? [...prepared.skippedHumanAuthored]
        : [];
    const skippedSecretMismatch = Array.isArray(prepared.skippedSecretMismatch)
        ? [...prepared.skippedSecretMismatch]
        : [];
    const repliesMap = (llmRepliesByRelPath && typeof llmRepliesByRelPath === 'object')
        ? llmRepliesByRelPath
        : {};

    // Preflight Phase: validate path safety, SHA-256 optimistic lock, and next content for EVERY plan
    // before mutating ANY file on disk or ANY row in the ledger!
    const stagedWrites = [];
    let fallbackVaultLookup = null;

    const ensurePlanSecretGuardKeys = async (targetPlan) => {
        if (PLAN_SECRET_KEYS_MAP.has(targetPlan)) {
            return targetPlan;
        }
        if (!fallbackVaultLookup) {
            const pages = await readExistingVaultWikiContext(vaultDir);
            const skippedPages = await readSkippedVaultPages(vaultDir, pages);
            fallbackVaultLookup = buildVaultPageLookup(pages, skippedPages);
        }
        const mergedSecretKeys = new Set(fallbackVaultLookup.secretOnlyPageKeys);
        if (Array.isArray(targetPlan.secretOnlyPageKeys)) {
            for (const k of targetPlan.secretOnlyPageKeys) {
                if (typeof k === 'string' && k) mergedSecretKeys.add(k);
            }
        }
        const planForSynthesis = {
            ...targetPlan,
            allowedPublicLinkKeys: Array.isArray(targetPlan.allowedPublicLinkKeys)
                ? targetPlan.allowedPublicLinkKeys
                : [...fallbackVaultLookup.publicEntityKeys],
        };
        delete planForSynthesis.secretOnlyPageKeys;
        attachNonEnumerableSecretKeys(planForSynthesis, mergedSecretKeys);
        return planForSynthesis;
    };

    for (const plan of plans) {
        if (!plan || typeof plan !== 'object' || !plan.relPath) {
            const err = new Error('Invalid consolidation plan entry: missing relPath.');
            err.statusCode = 400;
            throw err;
        }

        const safeTarget = await resolveSafeVaultFilePath(vaultDir, plan.relPath, { mustExist: true });
        const diskBuf = await readFile(safeTarget.targetAbs);
        const currentSha256 = sha256Buffer(diskBuf);

        if (typeof plan.fileSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(plan.fileSha256)) {
            const badHashErr = new Error(
                `Invalid or missing fileSha256 optimistic lock on plan for '${safeTarget.cleanRelPath}'.`,
            );
            badHashErr.statusCode = 400;
            throw badHashErr;
        }
        if (currentSha256 !== plan.fileSha256.toLowerCase()) {
            const conflictErr = new Error(
                `Concurrent modification detected on '${safeTarget.cleanRelPath}' (expected SHA-256 ${plan.fileSha256}, found ${currentSha256}).`,
            );
            conflictErr.statusCode = 409;
            conflictErr.code = 'CONCURRENT_MODIFICATION';
            conflictErr.relPath = safeTarget.cleanRelPath;
            throw conflictErr;
        }

        const existingContent = diskBuf.toString('utf8');
        const protection = inspectHumanAuthoredProtection(existingContent);

        if (protection.mode === 'strict_lock') {
            skippedHumanAuthored.push({
                relPath: safeTarget.cleanRelPath,
                reason: protection.reason || 'strict_lock',
            });
            continue;
        }
        if (protection.mode === 'append_only' && !allowAppendOnHumanAuthored) {
            skippedHumanAuthored.push({
                relPath: safeTarget.cleanRelPath,
                reason: 'human_authored_append_disabled',
            });
            continue;
        }

        // Defense-in-depth epistemic check: verify on-disk visibility was not downgraded or forged in `prepared`.
        const diskInspected = inspectFrontmatterOnly(existingContent);
        const diskVis = diskInspected.properties.visibility;
        const isSecretLikeEntry = e => normalizeEdgeVisibility(e?.visibility) !== 'public';
        const hasSecretEntry = [...(plan.historicalEntries || []), ...(plan.enduringEntries || [])]
            .some(isSecretLikeEntry);
        if (hasSecretEntry && diskVis !== 'secret') {
            for (const entry of [...(plan.historicalEntries || []), ...(plan.enduringEntries || [])]) {
                if (isSecretLikeEntry(entry)) {
                    skippedSecretMismatch.push({
                        edgeId: entry.edgeId,
                        targetRelPath: safeTarget.cleanRelPath,
                        reason: 'secret_edge_cannot_write_to_public_page',
                    });
                }
            }
            continue;
        }

        let outcome;
        const rawReply = Object.prototype.hasOwnProperty.call(repliesMap, plan.relPath)
            ? repliesMap[plan.relPath]
            : repliesMap[safeTarget.cleanRelPath];

        if (plan.needsLlm && protection.mode === 'none' && typeof rawReply === 'string') {
            const guardedPlan = await ensurePlanSecretGuardKeys(plan);
            outcome = applyPokaYokePageSynthesis({
                existingContent,
                rawLlmReply: rawReply,
                plan: guardedPlan,
                protection,
                allowAppendOnHumanAuthored,
            });
        } else {
            const reconciled = reconcileHistoricalSectionInMarkdown(
                existingContent,
                plan.historicalEntries || [],
                { allowAppendOnHumanAuthored },
            );
            outcome = {
                content: reconciled.content,
                changed: reconciled.changed,
                addedEdgeIds: reconciled.addedEdgeIds,
                usedFallback: Boolean(plan.needsLlm),
                fallbackReason: plan.needsLlm ? 'missing_llm_reply' : null,
                protectionMode: reconciled.protectionMode,
            };
        }

        if (outcome.changed) {
            stagedWrites.push({
                relPath: safeTarget.cleanRelPath,
                targetAbs: safeTarget.targetAbs,
                expectedSha256: plan.fileSha256.toLowerCase(),
                content: outcome.content,
                addedEdgeIds: outcome.addedEdgeIds,
                usedFallback: outcome.usedFallback,
                protectionMode: outcome.protectionMode,
            });
        }
    }

    const alreadyArchivedByRelPath = effectiveWriteToVault && Array.isArray(prepared.alreadyArchivedByRelPath)
        ? prepared.alreadyArchivedByRelPath
        : [];
    const verifiedAlreadyArchived = [];
    for (const item of alreadyArchivedByRelPath) {
        if (!item || typeof item !== 'object' || !item.relPath || !Array.isArray(item.edgeIds) || item.edgeIds.length === 0) {
            continue;
        }
        const safeTarget = await resolveSafeVaultFilePath(vaultDir, item.relPath, { mustExist: true });
        const diskIds = collectExistingHistoricalEdgeIds(await readFile(safeTarget.targetAbs, 'utf8'));
        const confirmedIds = item.edgeIds.filter(id => diskIds.has(sanitizeEdgeIdForMarker(id)));
        if (confirmedIds.length > 0) {
            verifiedAlreadyArchived.push({
                relPath: safeTarget.cleanRelPath,
                edgeIds: [...new Set(confirmedIds)],
            });
        }
    }

    if (dryRun) {
        const previewConsolidatedCount = new Set([
            ...stagedWrites.flatMap(w => w.addedEdgeIds),
            ...verifiedAlreadyArchived.flatMap(a => a.edgeIds),
        ]).size;
        return {
            ok: true,
            dryRun: true,
            writeToVault: effectiveWriteToVault,
            prunedContradictionCount: contradictions.length,
            updatedFiles: stagedWrites.map(w => ({
                relPath: w.relPath,
                addedEdgeIds: w.addedEdgeIds,
                usedFallback: w.usedFallback,
                protectionMode: w.protectionMode,
            })),
            consolidatedEdgeCount: previewConsolidatedCount,
            skippedHumanAuthored,
            skippedSecretMismatch,
        };
    }

    // Pre-resolve contradiction supersession payloads BEFORE Phase 1 disk writes so Phase 2+3
    // can run inside a single synchronous `ledger.runInTransaction(...)` without interleaved awaits.
    const rawMeta = prepared._contradictionMeta;
    const contradictionMeta = (rawMeta && typeof rawMeta === 'object') ? rawMeta : Object.create(null);
    const timelineCacheByHead = new Map();
    const resolveSwipeForFinalizeMesId = async (mesId) => {
        if (typeof ledger.resolveTimeline !== 'function') return 0;
        if (!timelineCacheByHead.has(mesId)) {
            timelineCacheByHead.set(
                mesId,
                await ledger.resolveTimeline(effectiveBranchId, { headMesId: mesId, ...swipeOpt }),
            );
        }
        const tl = timelineCacheByHead.get(mesId);
        return lookupSwipeInTimeline(tl, mesId) ?? 0;
    };

    const resolvedSupersessions = [];
    for (const c of contradictions) {
        const meta = Object.prototype.hasOwnProperty.call(contradictionMeta, c.olderEdgeId)
            ? contradictionMeta[c.olderEdgeId]
            : undefined;
        let sourceMesId;
        let sourceSwipeId;
        let supersededAtTick;

        if (meta && meta.anchoredToSurvivor === true) {
            sourceMesId = Number(meta.sourceMesId);
            sourceSwipeId = Number(meta.sourceSwipeId ?? 0);
            supersededAtTick = Number(meta.supersededAtTick ?? 0);
        } else {
            sourceMesId = headMesId !== null && headMesId !== undefined
                ? Number(headMesId)
                : (meta && Number.isFinite(Number(meta.sourceMesId))
                    ? Number(meta.sourceMesId)
                    : (prepared.headMesId !== null && prepared.headMesId !== undefined
                        ? Number(prepared.headMesId)
                        : 0));

            if (
                meta
                && Number.isFinite(Number(meta.sourceMesId))
                && Number(meta.sourceMesId) === sourceMesId
                && Number.isFinite(Number(meta.sourceSwipeId))
            ) {
                sourceSwipeId = Number(meta.sourceSwipeId);
            } else {
                sourceSwipeId = await resolveSwipeForFinalizeMesId(sourceMesId);
            }

            supersededAtTick = currentTick !== null && currentTick !== undefined
                ? Number(currentTick)
                : (meta?.supersededAtTick ?? prepared.currentTick ?? 0);
        }

        resolvedSupersessions.push({
            branchId: effectiveBranchId,
            supersededEdgeId: c.olderEdgeId,
            supersedingEdgeId: c.newerEdgeId,
            sourceMesId,
            sourceSwipeId,
            supersededAtTick,
            reason: 'contradicted',
        });
    }

    // Guard right before entering Commit Phase 1 disk writes so an aborted consolidation (H7)
    // never writes a single byte to disk.
    throwIfAborted(signal);

    // M8 & H2: Capture `{ relPath, originalBuf, writtenSha256, mode }` backups for every mutated file
    // and roll back disk writes in reverse order ONLY when path containment still holds and current
    // disk SHA-256 still matches `writtenSha256` (never clobbering concurrent human edits!).
    const writtenBackups = [];
    const updatedFiles = [];
    let prunedContradictionCount = 0;
    const consolidatedEdgeIdSet = new Set();

    try {
        // Commit Phase 1: Re-verify containment + SHA-256 and write each file atomically (preserving mode).
        for (const op of stagedWrites) {
            throwIfAborted(signal);
            const reVerified = await resolveSafeVaultFilePath(vaultDir, op.relPath, { mustExist: true });
            const existingMode = reVerified.stat ? (reVerified.stat.mode & 0o777) : null;
            const latestBuf = await readFile(reVerified.targetAbs);
            const latestSha256 = sha256Buffer(latestBuf);
            if (latestSha256 !== op.expectedSha256) {
                const conflictErr = new Error(
                    `Concurrent modification detected on '${op.relPath}' immediately before write.`,
                );
                conflictErr.statusCode = 409;
                conflictErr.code = 'CONCURRENT_MODIFICATION';
                conflictErr.relPath = op.relPath;
                throw conflictErr;
            }
            const writeBuf = Buffer.isBuffer(op.content)
                ? op.content
                : Buffer.from(String(op.content), 'utf8');
            const writtenSha256 = sha256Buffer(writeBuf);
            await atomicWriteVerifiedTarget(reVerified.targetAbs, writeBuf, { mode: existingMode });
            writtenBackups.push({
                relPath: reVerified.cleanRelPath,
                originalBuf: latestBuf,
                writtenSha256,
                mode: existingMode,
            });
            updatedFiles.push({
                relPath: op.relPath,
                addedEdgeIds: op.addedEdgeIds,
                usedFallback: op.usedFallback,
                protectionMode: op.protectionMode,
            });
        }

        // Build Phase 3 consolidation batches deterministically before entering ledger transaction.
        const nowMs = Date.now();
        const plannedConsolidatedIds = new Set();
        const consolidationBatches = [];
        for (const fileInfo of updatedFiles) {
            if (fileInfo.addedEdgeIds.length === 0) continue;
            consolidationBatches.push({
                branchId: effectiveBranchId,
                edgeIds: fileInfo.addedEdgeIds,
                consolidatedPageRel: fileInfo.relPath,
                consolidatedAt: nowMs,
            });
            for (const id of fileInfo.addedEdgeIds) {
                plannedConsolidatedIds.add(id);
            }
        }
        for (const archived of verifiedAlreadyArchived) {
            const remainingIds = archived.edgeIds.filter(id => !plannedConsolidatedIds.has(id));
            if (remainingIds.length === 0) continue;
            consolidationBatches.push({
                branchId: effectiveBranchId,
                edgeIds: remainingIds,
                consolidatedPageRel: archived.relPath,
                consolidatedAt: nowMs,
            });
            for (const id of remainingIds) {
                plannedConsolidatedIds.add(id);
            }
        }

        // Commit Phases 2 + 3: Prune contradictions + mark consolidated edges inside a single
        // `ledger.runInTransaction(...)` when available (skip entirely on no-op finalize!).
        if (resolvedSupersessions.length > 0 || consolidationBatches.length > 0) {
            if (typeof ledger.runInTransaction === 'function') {
                const txResult = ledger.runInTransaction(() => {
                    const pendingPromises = [];
                    for (const sup of resolvedSupersessions) {
                        const r = ledger.supersedeEdge(sup);
                        if (r && typeof r.then === 'function') pendingPromises.push(r);
                        prunedContradictionCount += 1;
                    }
                    for (const batch of consolidationBatches) {
                        const r = ledger.markEdgesConsolidated(batch);
                        if (r && typeof r.then === 'function') pendingPromises.push(r);
                        for (const id of batch.edgeIds) {
                            consolidatedEdgeIdSet.add(id);
                        }
                    }
                    if (pendingPromises.length > 0) {
                        return Promise.all(pendingPromises);
                    }
                    return undefined;
                });
                if (txResult && typeof txResult.then === 'function') {
                    await txResult;
                }
            } else {
                for (const sup of resolvedSupersessions) {
                    await ledger.supersedeEdge(sup);
                    prunedContradictionCount += 1;
                }
                for (const batch of consolidationBatches) {
                    await ledger.markEdgesConsolidated(batch);
                    for (const id of batch.edgeIds) {
                        consolidatedEdgeIdSet.add(id);
                    }
                }
            }
        }
    } catch (commitErr) {
        // H2: Safe reverse-order rollback of Phase-1 mutations:
        //  1. Re-verify `resolveSafeVaultFilePath(vaultDir, backup.relPath, { mustExist: true })` (rejecting swapped symlinks).
        //  2. Reject hardlinked targets (`nlink > 1`).
        //  3. Restore `originalBuf` (or `unlink` if newly created) ONLY if current disk SHA-256 === `backup.writtenSha256`,
        //     leaving any concurrent human/Obsidian Sync edits 100% intact on disk!
        const rollbackRestored = [];
        const rollbackSkipped = [];
        for (let i = writtenBackups.length - 1; i >= 0; i -= 1) {
            const backup = writtenBackups[i];
            try {
                let rollbackTarget;
                try {
                    rollbackTarget = await resolveSafeVaultFilePath(vaultDir, backup.relPath, { mustExist: true });
                } catch (verifyErr) {
                    rollbackSkipped.push({
                        relPath: backup.relPath,
                        reason: verifyErr?.statusCode === 404 ? 'target_missing' : 'unsafe_path_or_symlink',
                    });
                    continue;
                }
                if (rollbackTarget.stat && rollbackTarget.stat.nlink > 1) {
                    rollbackSkipped.push({
                        relPath: backup.relPath,
                        reason: 'hardlink_detected',
                    });
                    continue;
                }
                const currentDiskBuf = await readFile(rollbackTarget.targetAbs);
                const currentDiskSha256 = sha256Buffer(currentDiskBuf);
                if (currentDiskSha256 !== backup.writtenSha256) {
                    rollbackSkipped.push({
                        relPath: backup.relPath,
                        reason: 'concurrent_human_edit_preserved',
                        expectedWrittenSha256: backup.writtenSha256,
                        actualDiskSha256: currentDiskSha256,
                    });
                    continue;
                }
                if (backup.originalBuf === null) {
                    await unlink(rollbackTarget.targetAbs);
                } else {
                    await atomicWriteVerifiedTarget(rollbackTarget.targetAbs, backup.originalBuf, {
                        mode: backup.mode,
                    });
                }
                rollbackRestored.push(backup.relPath);
            } catch {
                rollbackSkipped.push({
                    relPath: backup.relPath,
                    reason: 'rollback_io_error',
                });
            }
        }
        if (commitErr && typeof commitErr === 'object') {
            commitErr.rollbackRestored = rollbackRestored;
            commitErr.rollbackSkipped = rollbackSkipped;
            if (rollbackSkipped.length > 0) {
                commitErr.rollbackWarnings = rollbackSkipped.map(
                    s => `Skipped rollback of '${s.relPath}' (${s.reason}).`,
                );
            }
        }
        throw commitErr;
    }

    return {
        ok: true,
        dryRun: false,
        writeToVault: effectiveWriteToVault,
        prunedContradictionCount,
        updatedFiles,
        consolidatedEdgeCount: consolidatedEdgeIdSet.size,
        skippedHumanAuthored,
        skippedSecretMismatch,
    };
}

/**
 * End-to-end Memory Sleep runner (§6.3):
 *  - Offline deterministic (`0 LLM`) when `mode === 'deterministic'` OR `llmTransport == null`.
 *  - LLM-assisted with Poka-Yoke human-edit & prose-retention guards when `mode === 'llm'`
 *    and a pluggable `llmTransport({ systemPrompt, userPrompt, signal }) => string` is supplied.
 *  - When `writeToVault === false` (v2.0 default at the server boundary), operates strictly on the
 *    per-chat episodic ledger (deterministic + optional semantic LLM contradiction pruning) with
 *    zero Markdown vault reads, locks, or mutations.
 */
export async function consolidateMemory({
    ledger,
    vaultDir = null,
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    mode = 'deterministic',
    llmTransport = null,
    enableLlmContradictionCheck = false,
    writeToVault = true,
    includeEnduringFacts = false,
    allowAppendOnHumanAuthored = true,
    disabledRelPaths = [],
    externalEntityKeys = [],
    maxPages = 20,
    dryRun = false,
    signal = undefined,
} = {}) {
    const hasTransport = typeof llmTransport === 'function';
    const effectiveMode = mode === 'llm' && hasTransport ? 'llm' : 'deterministic';
    const effectiveWriteToVault = writeToVault !== false;
    const effectiveLlmContradictionCheck = Boolean(enableLlmContradictionCheck)
        || (!effectiveWriteToVault && effectiveMode === 'llm');
    const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};

    throwIfAborted(signal);

    let extraContradictions = [];
    const auditWarnings = [];
    let llmAuditFailed = false;
    if (effectiveMode === 'llm' && effectiveLlmContradictionCheck) {
        assertDuckTypedLedger(ledger);
        const rawActive = await ledger.getActiveEdges({ branchId, headMesId, currentTick, ...swipeOpt });
        if (countContradictionEligibleEdges(rawActive) >= 2) {
            throwIfAborted(signal);
            const userPrompt = buildContradictionCheckPrompt(rawActive);
            try {
                const rawReply = await llmTransport({
                    systemPrompt: CONTRADICTION_CHECK_SYSTEM_PROMPT,
                    userPrompt,
                    signal,
                });
                throwIfAborted(signal);
                const checked = parseContradictionCheckReply(rawReply, rawActive);
                extraContradictions = checked.pairs;
                if (checked.warnings.length > 0) {
                    auditWarnings.push(...checked.warnings);
                }
                if (checked.parseFailed) {
                    llmAuditFailed = true;
                }
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throwIfAborted(signal);
                    throw err;
                }
                // Non-abort LLM failure falls back cleanly to deterministic contradiction detection
                // while surfacing a clear warning so callers never display silent false-success (H4).
                llmAuditFailed = true;
                auditWarnings.push(
                    `AI contradiction audit failed (${sanitizeInlineText(err?.message || 'LLM request failed')}); fell back to deterministic pruning.`,
                );
            }
        }
    }

    throwIfAborted(signal);

    const prepared = await prepareMemoryConsolidation({
        ledger,
        vaultDir,
        branchId,
        headMesId,
        currentTick,
        ...swipeOpt,
        mode: effectiveMode,
        writeToVault: effectiveWriteToVault,
        includeEnduringFacts,
        allowAppendOnHumanAuthored,
        disabledRelPaths,
        externalEntityKeys,
        maxPages,
        extraContradictions,
        signal,
    });

    const llmRepliesByRelPath = {};
    if (effectiveWriteToVault && effectiveMode === 'llm') {
        for (const plan of prepared.plans) {
            if (!plan.needsLlm || !plan.systemPrompt || !plan.userPrompt) continue;
            throwIfAborted(signal);
            try {
                const reply = await llmTransport({
                    systemPrompt: plan.systemPrompt,
                    userPrompt: plan.userPrompt,
                    signal,
                });
                throwIfAborted(signal);
                if (typeof reply === 'string') {
                    llmRepliesByRelPath[plan.relPath] = reply;
                }
            } catch (err) {
                if (signal?.aborted || err?.name === 'AbortError') {
                    throwIfAborted(signal);
                    throw err;
                }
                // Non-abort transport errors leave relPath absent so finalize falls back cleanly.
            }
        }
    }

    // Re-check AbortSignal immediately after LLM synthesis before entering finalize/commit (H7).
    throwIfAborted(signal);

    const finalized = await finalizeMemoryConsolidation({
        ledger,
        vaultDir,
        branchId,
        headMesId,
        currentTick,
        ...swipeOpt,
        prepared,
        llmRepliesByRelPath,
        writeToVault: effectiveWriteToVault,
        dryRun,
        signal,
    });
    if (llmAuditFailed || auditWarnings.length > 0) {
        return {
            ...finalized,
            llmAuditFailed,
            warnings: auditWarnings,
        };
    }
    return finalized;
}

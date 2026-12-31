/**
 * RavenVault Episodic Ledger branch lineage, CoW fork isolation, splice alignment, and swipe rollback.
 */
import { performance } from 'node:perf_hooks';
import {
    MAX_ANCESTRY_DEPTH,
    normalizeChatLineageName,
    normalizeEdgeOrigin,
    readSwipeFromLookup,
    sha256Hex,
    stripStBranchSuffix,
    toIntOrDefault,
    toIntOrNull,
} from './constants.mjs';

/**
 * Detects whether `newHashes` (length < oldLen) represents a contiguous mid-chat splice
 * (`[startMesId, startMesId + deleteCount - 1]`) or a tail delete relative to `oldHashesMap`.
 * Detects sliding-window boundary ambiguity (`pMax + sMax > newLen`, e.g. repeated identical
 * hashes around the splice seam) and disambiguates via `oldActiveSwipes`/`newActiveSwipes`
 * when provided, or marks `{ ambiguous: true, candidateStartMesIds }` for safe handling (M3).
 */
export function detectContiguousSplice(oldHashesMap, newHashes, options = undefined) {
    if (!oldHashesMap || !Array.isArray(newHashes)) return null;
    let oldLen = 0;
    if (oldHashesMap instanceof Map) {
        if (oldHashesMap.size === 0) return null;
        let maxIdx = -1;
        for (const k of oldHashesMap.keys()) {
            if (Number.isInteger(k) && k > maxIdx) maxIdx = k;
        }
        oldLen = maxIdx + 1;
    } else if (Array.isArray(oldHashesMap)) {
        oldLen = oldHashesMap.length;
    } else {
        return null;
    }
    const newLen = newHashes.length;
    if (oldLen <= newLen) return null;
    const k = oldLen - newLen;
    const getOld = idx => {
        const raw = oldHashesMap instanceof Map ? oldHashesMap.get(idx) : oldHashesMap[idx];
        return raw === undefined || raw === null ? undefined : String(raw).trim();
    };

    let pMax = 0;
    while (pMax < newLen) {
        const oh = getOld(pMax);
        const nh = String(newHashes[pMax] ?? '').trim();
        if (!oh || !nh || oh !== nh) break;
        pMax += 1;
    }

    let sMax = 0;
    while (sMax < newLen) {
        const oh = getOld(oldLen - 1 - sMax);
        const nh = String(newHashes[newLen - 1 - sMax] ?? '').trim();
        if (!oh || !nh || oh !== nh) break;
        sMax += 1;
    }

    if (pMax + sMax < newLen) {
        return null;
    }

    // Exact, unambiguous single contiguous deletion.
    if (pMax + sMax === newLen) {
        if (sMax > 0) {
            return { type: 'mid_splice', startMesId: pMax, deleteCount: k };
        }
        return { type: 'tail_delete', startMesId: newLen, deleteCount: k };
    }

    // M3: Sliding-window duplicate-hash boundary ambiguity: every start in [minStart, maxStart]
    // yields the exact same `newHashes` array.
    const minStart = newLen - sMax;
    const maxStart = pMax;
    let candidates = [];
    for (let st = minStart; st <= maxStart; st++) {
        candidates.push(st);
    }

    const oldSwipes = options?.oldActiveSwipes ?? null;
    const newSwipes = options?.newActiveSwipes ?? null;
    if (oldSwipes && newSwipes) {
        let bestMismatches = Infinity;
        let bestCandidates = [];
        for (let c = 0; c < candidates.length; c++) {
            const cand = candidates[c];
            let mismatches = 0;
            for (let i = minStart; i < maxStart; i++) {
                const oldIdx = i < cand ? i : i + k;
                if (readSwipeFromLookup(oldSwipes, oldIdx) !== readSwipeFromLookup(newSwipes, i)) {
                    mismatches += 1;
                }
            }
            if (mismatches < bestMismatches) {
                bestMismatches = mismatches;
                bestCandidates = [cand];
            } else if (mismatches === bestMismatches) {
                bestCandidates.push(cand);
            }
        }
        if (bestCandidates.length === 1) {
            const resolved = bestCandidates[0];
            return {
                type: resolved < newLen ? 'mid_splice' : 'tail_delete',
                startMesId: resolved,
                deleteCount: k,
                ambiguous: false,
                disambiguatedBy: 'active_swipes',
                minStartMesId: minStart,
                maxStartMesId: maxStart,
                candidateStartMesIds: [resolved],
            };
        }
        candidates = bestCandidates;
    }

    const chosen = candidates[0];
    return {
        type: chosen < newLen ? 'mid_splice' : 'tail_delete',
        startMesId: chosen,
        deleteCount: k,
        ambiguous: true,
        minStartMesId: minStart,
        maxStartMesId: maxStart,
        candidateStartMesIds: candidates,
    };
}

/**
 * Deterministic Patience-anchor + bounded-LCS monotonic alignment over `(oldLen, oldHashesMap, newHashes)`
 * used when `detectContiguousSplice` returns `null` (e.g., stale/missing `branch_messages` after an earlier
 * edit, `deleteSwipe(0)`, un-synced `recordTurnDelta`, or non-contiguous multi-deletes — H4).
 */
function computeMonotonicMessageAlignment(oldLen, oldHashesMap, newHashes, {
    oldActiveSwipes = null,
    newActiveSwipes = null,
    staleCandidateOldSet = null,
} = {}) {
    const newLen = Array.isArray(newHashes) ? newHashes.length : 0;
    const oldToNew = new Map();
    const ambiguousSurvivingNewSet = new Set();
    if (oldLen <= 0 || newLen <= 0) {
        const deletedOldRanges = oldLen > 0 ? [{ startMesId: 0, deleteCount: oldLen }] : [];
        return { oldToNew, deletedOldRanges, ambiguousSurvivingNewSet };
    }

    const getOldHash = idx => {
        const raw = oldHashesMap instanceof Map ? oldHashesMap.get(idx) : oldHashesMap?.[idx];
        return raw ? String(raw).trim() : '';
    };
    const cleanNew = new Array(newLen);
    for (let j = 0; j < newLen; j++) {
        cleanNew[j] = String(newHashes[j] ?? '').trim();
    }

    // 1. Frequency count for Patience unique-anchor extraction.
    const oldFreq = new Map();
    const oldPosOfHash = new Map();
    for (let i = 0; i < oldLen; i++) {
        const h = getOldHash(i);
        if (!h) continue;
        oldFreq.set(h, (oldFreq.get(h) ?? 0) + 1);
        oldPosOfHash.set(h, i);
    }
    const newFreq = new Map();
    const newPosOfHash = new Map();
    for (let j = 0; j < newLen; j++) {
        const h = cleanNew[j];
        if (!h) continue;
        newFreq.set(h, (newFreq.get(h) ?? 0) + 1);
        newPosOfHash.set(h, j);
    }

    // Collect unique anchor pairs (oldIdx, newIdx) sorted by oldIdx ASC, then compute LIS on newIdx.
    const uniquePairs = [];
    for (let i = 0; i < oldLen; i++) {
        const h = getOldHash(i);
        if (!h) continue;
        if (oldFreq.get(h) === 1 && newFreq.get(h) === 1) {
            uniquePairs.push([i, newPosOfHash.get(h)]);
        }
    }

    const uniqueAnchors = [];
    if (uniquePairs.length > 0) {
        const tails = [];
        const tailPairIdx = [];
        const prevPairIdx = new Int32Array(uniquePairs.length).fill(-1);
        for (let idx = 0; idx < uniquePairs.length; idx++) {
            const newIdx = uniquePairs[idx][1];
            let lo = 0;
            let hi = tails.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (tails[mid] < newIdx) lo = mid + 1;
                else hi = mid;
            }
            tails[lo] = newIdx;
            tailPairIdx[lo] = idx;
            if (lo > 0) prevPairIdx[idx] = tailPairIdx[lo - 1];
        }
        let cur = tailPairIdx[tails.length - 1];
        while (cur !== -1 && cur !== undefined) {
            uniqueAnchors.push(uniquePairs[cur]);
            cur = prevPairIdx[cur];
        }
        uniqueAnchors.reverse();
    }

    // 2. Refine between unique anchors with exact LCS on non-unique matching hashes.
    const allAnchors = [];
    const sentinels = [[-1, -1], ...uniqueAnchors, [oldLen, newLen]];
    const hasSwipeHint = Boolean(oldActiveSwipes && newActiveSwipes);

    const alignHashSubsliceLcs = (oStart, oEnd, nStart, nEnd) => {
        let os = oStart;
        let ns = nStart;
        let oe = oEnd;
        let ne = nEnd;
        if (os >= oe || ns >= ne) return [];

        const gOld = oe - os;
        const gNew = ne - ns;
        if (gOld * gNew > 65536) {
            const prefix = [];
            while (os < oe && ns < ne) {
                const oh = getOldHash(os);
                const nh = cleanNew[ns];
                if (!oh || !nh || oh !== nh) break;
                prefix.push([os, ns]);
                os += 1;
                ns += 1;
            }
            const suffix = [];
            while (os < oe && ns < ne) {
                const oh = getOldHash(oe - 1);
                const nh = cleanNew[ne - 1];
                if (!oh || !nh || oh !== nh) break;
                suffix.push([oe - 1, ne - 1]);
                oe -= 1;
                ne -= 1;
            }
            suffix.reverse();
            if ((oe - os) * (ne - ns) > 65536 || os >= oe || ns >= ne) {
                return [...prefix, ...suffix];
            }
            return [...prefix, ...alignHashSubsliceLcs(os, oe, ns, ne), ...suffix];
        }

        const rows = oe - os;
        const cols = ne - ns;
        const stride = cols + 1;
        const dp = new Int32Array((rows + 1) * stride);
        for (let r = rows - 1; r >= 0; r--) {
            const oh = getOldHash(os + r);
            for (let c = cols - 1; c >= 0; c--) {
                const nh = cleanNew[ns + c];
                let best;
                if (oh && nh && oh === nh) {
                    const swipeBonus = hasSwipeHint
                        && readSwipeFromLookup(oldActiveSwipes, os + r) === readSwipeFromLookup(newActiveSwipes, ns + c)
                        ? 1
                        : 0;
                    const matchScore = 1024 + swipeBonus + dp[(r + 1) * stride + (c + 1)];
                    const skipOld = dp[(r + 1) * stride + c];
                    const skipNew = dp[r * stride + (c + 1)];
                    best = Math.max(matchScore, skipOld, skipNew);
                } else {
                    const skipOld = dp[(r + 1) * stride + c];
                    const skipNew = dp[r * stride + (c + 1)];
                    best = skipOld >= skipNew ? skipOld : skipNew;
                }
                dp[r * stride + c] = best;
            }
        }

        const matched = [];
        let r = 0;
        let c = 0;
        while (r < rows && c < cols) {
            const oh = getOldHash(os + r);
            const nh = cleanNew[ns + c];
            const curScore = dp[r * stride + c];
            if (oh && nh && oh === nh) {
                const swipeBonus = hasSwipeHint
                    && readSwipeFromLookup(oldActiveSwipes, os + r) === readSwipeFromLookup(newActiveSwipes, ns + c)
                    ? 1
                    : 0;
                const matchScore = 1024 + swipeBonus + dp[(r + 1) * stride + (c + 1)];
                if (curScore === matchScore) {
                    // Check if skipping old (r+1, c) also achieves identical score with same hash (duplicate ambiguity!).
                    if (dp[(r + 1) * stride + c] === curScore) {
                        ambiguousSurvivingNewSet.add(ns + c);
                    }
                    matched.push([os + r, ns + c]);
                    r += 1;
                    c += 1;
                    continue;
                }
            }
            if (dp[(r + 1) * stride + c] >= dp[r * stride + (c + 1)]) {
                r += 1;
            } else {
                c += 1;
            }
        }
        return matched;
    };

    for (let k = 0; k < sentinels.length - 1; k++) {
        const [po, pn] = sentinels[k];
        const [no, nn] = sentinels[k + 1];
        if (po >= 0 && pn >= 0) {
            allAnchors.push([po, pn]);
        }
        const subMatches = alignHashSubsliceLcs(po + 1, no, pn + 1, nn);
        for (let m = 0; m < subMatches.length; m++) {
            allAnchors.push(subMatches[m]);
        }
    }

    // 3. Record all hash-matched anchors and resolve unmatched gaps (mutated/missing hashes vs deleted turns).
    const fullChain = [[-1, -1], ...allAnchors, [oldLen, newLen]];
    for (let i = 0; i < allAnchors.length; i++) {
        oldToNew.set(allAnchors[i][0], allAnchors[i][1]);
    }

    for (let k = 0; k < fullChain.length - 1; k++) {
        const [po, pn] = fullChain[k];
        const [no, nn] = fullChain[k + 1];
        const oStart = po + 1;
        const oEnd = no;
        const nStart = pn + 1;
        const nEnd = nn;
        const gOld = oEnd - oStart;
        const gNew = nEnd - nStart;
        if (gOld <= 0 || gNew <= 0) continue;

        if (gOld === gNew) {
            for (let t = 0; t < gOld; t++) {
                oldToNew.set(oStart + t, nStart + t);
            }
            continue;
        }

        if (gOld < gNew) {
            for (let t = 0; t < gOld; t++) {
                oldToNew.set(oStart + t, nStart + t);
            }
            continue;
        }

        // gOld > gNew > 0: select `gNew` monotonic survivors out of `gOld` candidates maximizing
        // stale/unhashed/swipe-agreement score (tie-breaking toward earlier oldIdx so trailing excess tail-prunes).
        const scorePair = (oIdx, nIdx) => {
            let s = 0;
            const oh = getOldHash(oIdx);
            if (!oh) {
                s += 40;
            } else if (staleCandidateOldSet && staleCandidateOldSet.has(oIdx)) {
                s += 30;
            }
            if (hasSwipeHint) {
                const oSw = readSwipeFromLookup(oldActiveSwipes, oIdx);
                const nSw = readSwipeFromLookup(newActiveSwipes, nIdx);
                if (oSw === nSw) {
                    s += nSw > 0 ? 20 : 5;
                }
            }
            return s;
        };

        if (gOld * gNew <= 65536) {
            const stride = gNew + 1;
            const dp = new Int32Array((gOld + 1) * stride).fill(-1_000_000_000);
            for (let r = 0; r <= gOld; r++) dp[r * stride + gNew] = 0;

            for (let r = gOld - 1; r >= 0; r--) {
                const maxC = Math.min(gNew - 1, r);
                for (let c = maxC; c >= 0; c--) {
                    if (gOld - r < gNew - c) continue;
                    const take = scorePair(oStart + r, nStart + c) + dp[(r + 1) * stride + (c + 1)];
                    const skip = gOld - (r + 1) >= gNew - c ? dp[(r + 1) * stride + c] : -1_000_000_000;
                    dp[r * stride + c] = take >= skip ? take : skip;
                }
            }

            let r = 0;
            let c = 0;
            while (r < gOld && c < gNew) {
                const take = scorePair(oStart + r, nStart + c) + dp[(r + 1) * stride + (c + 1)];
                const skip = gOld - (r + 1) >= gNew - c ? dp[(r + 1) * stride + c] : -1_000_000_000;
                if (take >= skip) {
                    oldToNew.set(oStart + r, nStart + c);
                    r += 1;
                    c += 1;
                } else {
                    r += 1;
                }
            }
        } else {
            for (let t = 0; t < gNew; t++) {
                oldToNew.set(oStart + t, nStart + t);
            }
        }
    }

    // Build contiguous deletedOldRanges in ascending order.
    const deletedOldRanges = [];
    let delStart = -1;
    for (let o = 0; o < oldLen; o++) {
        if (!oldToNew.has(o)) {
            if (delStart === -1) delStart = o;
        } else if (delStart !== -1) {
            deletedOldRanges.push({ startMesId: delStart, deleteCount: o - delStart });
            delStart = -1;
        }
    }
    if (delStart !== -1) {
        deletedOldRanges.push({ startMesId: delStart, deleteCount: oldLen - delStart });
    }

    return { oldToNew, deletedOldRanges, ambiguousSurvivingNewSet };
}

export function mintCowIdImpl(prefix, seedKey, existsStmt) {
    let attempt = 0;
    while (true) {
        const hashSeed = attempt === 0 ? seedKey : `${seedKey}|${attempt}`;
        const candidate = `${prefix}_${sha256Hex(hashSeed).slice(0, 16)}`;
        if (!existsStmt.get(candidate)) return candidate;
        attempt += 1;
    }
}

export function getDescendantBranchIdsImpl(rootBranchId) {
    const out = [rootBranchId];
    const seen = new Set(out);
    for (let i = 0; i < out.length && out.length < MAX_ANCESTRY_DEPTH * 8; i++) {
        const children = this._stmts.getDirectChildren.all(out[i]);
        for (let j = 0; j < children.length; j++) {
            const cid = children[j].branch_id;
            if (!seen.has(cid)) {
                seen.add(cid);
                out.push(cid);
            }
        }
    }
    return out;
}

export function assertNoParentCycleImpl(branchId, candidateParentId) {
    if (!candidateParentId) return;
    if (candidateParentId === branchId) {
        throw new Error(`Branch '${branchId}' cannot be its own parent.`);
    }
    let curId = candidateParentId;
    const visited = new Set([branchId]);
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && curId; depth++) {
        if (visited.has(curId)) {
            throw new Error(
                `Parent branch cycle detected: setting '${branchId}'.parent_branch_id = '${candidateParentId}' creates a cycle.`,
            );
        }
        visited.add(curId);
        const row = this._stmts.getBranch.get(curId);
        if (!row) break;
        curId = row.parent_branch_id ?? null;
    }
}

export function wouldCreateParentCycleImpl(branchId, candidateParentId) {
    if (!candidateParentId) return false;
    if (candidateParentId === branchId) return true;
    let curId = candidateParentId;
    const visited = new Set([branchId]);
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && curId; depth++) {
        if (visited.has(curId)) return true;
        visited.add(curId);
        const row = this._stmts.getBranch.get(curId);
        if (!row) break;
        curId = row.parent_branch_id ?? null;
    }
    return false;
}

export function findParentBranchByMainChatImpl(excludeBranchId, scopeKey, mainChatName) {
    if (!mainChatName) return null;
    const lookupOnce = name => {
        const withExt = `${name}.jsonl`;
        const candidates = [
            this._stmts.findParentByChatId
                ? this._stmts.findParentByChatId.get(excludeBranchId, scopeKey, scopeKey, name, name, withExt)
                : null,
            this._stmts.findParentByChatName.get(excludeBranchId, scopeKey, scopeKey, name, name, withExt),
            this._stmts.findParentByMainChatRoot.get(excludeBranchId, scopeKey, scopeKey, name, name),
        ];
        for (let i = 0; i < candidates.length; i++) {
            const row = candidates[i];
            if (row && row.branch_id !== excludeBranchId && !this._wouldCreateParentCycle(excludeBranchId, row.branch_id)) {
                return row;
            }
        }
        return null;
    };
    const direct = lookupOnce(mainChatName);
    if (direct) return direct;
    // H8 fallback: if an intermediate Checkpoint/Branch was never opened/synced into `branches`,
    // walk back to the canonical root chat name so nested branches never orphan.
    const stripped = stripStBranchSuffix(mainChatName);
    if (stripped && stripped !== mainChatName) {
        return lookupOnce(stripped);
    }
    return null;
}

export function getEffectiveSwipeAtImpl(branchRow, mesId) {
    if (!branchRow) return 0;
    const own = this._stmts.getBranchSwipeAt.get(branchRow.branch_id, mesId);
    if (own) return own.active_swipe_id;
    if (!branchRow.parent_branch_id) return 0;
    const tl = this.resolveTimeline(branchRow.branch_id);
    return tl.effectiveSwipes.get(mesId) ?? 0;
}

export function getEffectiveBranchMessagesMetaMapImpl(branchId) {
    const timeline = this.resolveTimeline(branchId);
    const hashMap = new Map();
    const updatedAtMap = new Map();
    if (!timeline.exists) return { timeline, hashMap, updatedAtMap };
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (seg.maxMesId < 0) continue;
        const rows = this._stmts.getBranchMessagesUpTo.all(seg.branchId, seg.maxMesId);
        for (let j = 0; j < rows.length; j++) {
            hashMap.set(rows[j].mes_id, rows[j].message_hash);
            updatedAtMap.set(rows[j].mes_id, rows[j].updated_at);
        }
    }
    return { timeline, hashMap, updatedAtMap };
}

export function getEffectiveBranchMessagesMapImpl(branchId) {
    return this._getEffectiveBranchMessagesMetaMap(branchId).hashMap;
}

export function getStaleHashCandidateSetImpl(timeline, updatedAtMap) {
    const staleSet = new Set();
    if (!timeline?.exists) return staleSet;
    const latestMutationByMes = new Map();
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (seg.maxMesId < 0) continue;
        const logRows = this._stmts.getLatestExtractionLogTsUpTo.all(seg.branchId, seg.maxMesId);
        for (let j = 0; j < logRows.length; j++) {
            const m = logRows[j].mes_id;
            const ts = logRows[j].max_ts ?? 0;
            if (ts > (latestMutationByMes.get(m) ?? -1)) latestMutationByMes.set(m, ts);
        }
        const edgeRows = this._stmts.getLatestEdgeTsUpTo.all(seg.branchId, seg.maxMesId);
        for (let j = 0; j < edgeRows.length; j++) {
            const m = edgeRows[j].mes_id;
            const ts = edgeRows[j].max_ts ?? 0;
            if (ts > (latestMutationByMes.get(m) ?? -1)) latestMutationByMes.set(m, ts);
        }
    }
    for (const [mesId, mutTs] of latestMutationByMes.entries()) {
        const hashTs = updatedAtMap.get(mesId);
        if (hashTs === undefined || mutTs > hashTs) {
            staleSet.add(mesId);
        }
    }
    return staleSet;
}

export function hasTimelineStateAtMesImpl(timeline, mesId) {
    if (!timeline?.exists || mesId < 0) return false;
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (mesId > seg.maxMesId) continue;
        const row = this._stmts.hasAnyTurnStateAtMes.get(
            seg.branchId, mesId,
            seg.branchId, mesId,
            seg.branchId, mesId,
            seg.branchId, mesId,
            seg.branchId, mesId,
        );
        if (row?.has_state) return true;
    }
    return false;
}

export function collectTimelineStateMesSetImpl(timeline) {
    const stateMesSet = new Set();
    if (!timeline?.exists) return stateMesSet;
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (seg.maxMesId < 0) continue;
        const rows = this._stmts.getTurnStateMesIdsUpTo.all(
            seg.branchId, seg.maxMesId,
            seg.branchId, seg.maxMesId,
            seg.branchId, seg.maxMesId,
            seg.branchId, seg.maxMesId,
            seg.branchId, seg.maxMesId,
        );
        for (let j = 0; j < rows.length; j++) {
            const m = rows[j].mes_id;
            if (m >= seg.minMesId) stateMesSet.add(m);
        }
    }
    return stateMesSet;
}

export function recordCowLineageImpl(sourceBranchId, targetBranchId, oldEdgeId, newEdgeId) {
    let targetMap = this._cowLineageByBranch.get(targetBranchId);
    if (!targetMap) {
        targetMap = new Map();
        this._cowLineageByBranch.set(targetBranchId, targetMap);
    }
    targetMap.set(oldEdgeId, newEdgeId);
    const sourceMap = this._cowLineageByBranch.get(sourceBranchId);
    if (sourceMap) {
        for (const [ancEdgeId, mappedId] of sourceMap.entries()) {
            if (mappedId === oldEdgeId) {
                targetMap.set(ancEdgeId, newEdgeId);
            }
        }
    }
}

export function findExistingCowEdgeOnBranchImpl(targetBranchId, origEdgeId, origMeta = null) {
    const targetMap = this._cowLineageByBranch.get(targetBranchId);
    if (targetMap && targetMap.has(origEdgeId)) {
        const mapped = targetMap.get(origEdgeId);
        const mappedMeta = this._stmts.getEdgeMetaById.get(mapped);
        if (mappedMeta && mappedMeta.branch_id === targetBranchId) {
            return mapped;
        }
    }
    const meta = origMeta ?? this._stmts.getEdgeMetaById.get(origEdgeId);
    if (!meta || meta.branch_id === targetBranchId) return null;
    const seedKey = `${targetBranchId}|${meta.branch_id}|${origEdgeId}`;
    for (let attempt = 0; attempt < 4; attempt++) {
        const hashSeed = attempt === 0 ? seedKey : `${seedKey}|${attempt}`;
        const candidate = `cow_${sha256Hex(hashSeed).slice(0, 16)}`;
        const candMeta = this._stmts.getEdgeMetaById.get(candidate);
        if (!candMeta) break;
        if (
            candMeta.branch_id === targetBranchId
            && candMeta.source_mes_id === meta.source_mes_id
            && candMeta.source_swipe_id === meta.source_swipe_id
        ) {
            return candidate;
        }
    }
    return null;
}

export function collectEffectiveBranchMessagesMapUpToImpl(branchId, maxMesId) {
    const hashMap = new Map();
    if (maxMesId < 0) return hashMap;
    const branchRow = this._stmts.getBranch.get(branchId);
    if (!branchRow) return hashMap;
    if (!branchRow.parent_branch_id) {
        const rows = this._stmts.getBranchMessagesUpTo.all(branchId, maxMesId);
        for (let i = 0; i < rows.length; i++) {
            hashMap.set(rows[i].mes_id, rows[i].message_hash);
        }
        return hashMap;
    }
    const timeline = this.resolveTimeline(branchId, { headMesId: maxMesId });
    if (!timeline.exists) return hashMap;
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (seg.maxMesId < 0) continue;
        const rows = this._stmts.getBranchMessagesUpTo.all(seg.branchId, seg.maxMesId);
        for (let j = 0; j < rows.length; j++) {
            hashMap.set(rows[j].mes_id, rows[j].message_hash);
        }
    }
    return hashMap;
}

export function syncBranchMessagesInputTxImpl(branchId, {
    messageHashes = null,
    mesId = null,
    messageHash = null,
    maxMesId = null,
    pruneBeyond = false,
    forceCowAtMesId = false,
    now = Date.now(),
} = {}) {
    const doPrune = Boolean(pruneBeyond && maxMesId !== null && maxMesId >= -1);
    const arrayLimit = Array.isArray(messageHashes)
        ? (doPrune ? Math.max(0, Math.min(messageHashes.length, maxMesId + 1)) : messageHashes.length)
        : 0;
    const hasSingle = Boolean(
        mesId !== null
        && mesId >= 0
        && typeof messageHash === 'string'
        && messageHash.trim() !== ''
        && (!doPrune || mesId <= maxMesId),
    );
    const cleanSingle = hasSingle ? messageHash.trim() : '';

    if (arrayLimit === 0 && !hasSingle && !doPrune) {
        return 0;
    }

    // M3: Copy-on-Write protect any un-materialized forked children BEFORE mutating or pruning
    // effective `branch_messages` at `idx <= child.fork_mes_id`!
    let cowCount = 0;
    const children = this._stmts.getDirectChildren.all(branchId);
    if (children.length > 0) {
        let maxChildFork = -1;
        let hasNullForkChild = false;
        let maxNullChildHead = -1;
        for (let i = 0; i < children.length; i++) {
            const fk = children[i].fork_mes_id;
            if (fk === null || fk === undefined) {
                hasNullForkChild = true;
                const chHead = children[i].head_mes_id ?? -1;
                if (chHead > maxNullChildHead) maxNullChildHead = chHead;
            } else if (fk > maxChildFork) {
                maxChildFork = fk;
            }
        }
        if (hasNullForkChild) {
            const parentRow = this._stmts.getBranch.get(branchId);
            const maxStoredRow = this._stmts.getMaxBranchMessageMesId.get(branchId);
            const parentCap = Math.max(
                parentRow?.head_mes_id ?? -1,
                maxNullChildHead,
                maxStoredRow?.max_mes_id ?? -1,
                arrayLimit - 1,
                hasSingle ? mesId : -1,
            );
            if (parentCap > maxChildFork) maxChildFork = parentCap;
        }

        if (maxChildFork >= 0) {
            const currentHashes = this._collectEffectiveBranchMessagesMapUpTo(branchId, maxChildFork);
            let maxExistingIdx = -1;
            for (const k of currentHashes.keys()) {
                if (k > maxExistingIdx) maxExistingIdx = k;
            }
            if (maxExistingIdx <= maxChildFork) {
                const maxStoredRow = this._stmts.getMaxBranchMessageMesId.get(branchId);
                if ((maxStoredRow?.max_mes_id ?? -1) > maxExistingIdx) {
                    maxExistingIdx = maxStoredRow.max_mes_id;
                }
            }

            let minChangedMesId = Infinity;
            const checkWriteAt = (idx, newHash) => {
                if (!newHash || idx < 0 || idx > maxChildFork || idx >= minChangedMesId) return;
                const curHash = currentHashes.get(idx);
                if (curHash !== undefined) {
                    if (curHash !== newHash) {
                        minChangedMesId = idx;
                    }
                } else if (idx < maxExistingIdx || (forceCowAtMesId && mesId !== null && idx === mesId)) {
                    minChangedMesId = idx;
                }
            };

            const checkArrayCap = Math.min(arrayLimit, maxChildFork + 1);
            for (let i = 0; i < checkArrayCap; i++) {
                const h = (hasSingle && i === mesId)
                    ? cleanSingle
                    : String(messageHashes[i] ?? '').trim();
                checkWriteAt(i, h);
            }
            if (hasSingle && mesId >= arrayLimit && mesId <= maxChildFork) {
                checkWriteAt(mesId, cleanSingle);
            }
            if (doPrune && maxMesId < maxChildFork) {
                for (const existingIdx of currentHashes.keys()) {
                    if (existingIdx > maxMesId && existingIdx <= maxChildFork && existingIdx < minChangedMesId) {
                        minChangedMesId = existingIdx;
                    }
                }
            }

            if (Number.isFinite(minChangedMesId)) {
                cowCount = this._copyOnWriteForkedChildrenTx(branchId, minChangedMesId);
            }
        }
    }

    for (let i = 0; i < arrayLimit; i++) {
        const h = (hasSingle && i === mesId)
            ? cleanSingle
            : String(messageHashes[i] ?? '').trim();
        if (!h) continue;
        this._stmts.upsertBranchMessage.run(branchId, i, h, now);
    }
    if (doPrune) {
        this._stmts.pruneBranchMessagesBeyond.run(branchId, maxMesId);
    }
    if (hasSingle && mesId >= arrayLimit) {
        this._stmts.upsertBranchMessage.run(branchId, mesId, cleanSingle, now);
    }
    return cowCount;
}

export function inferForkMesIdFromHashesImpl(parentBranchId, messageHashes) {
    if (!parentBranchId || !Array.isArray(messageHashes) || messageHashes.length === 0) {
        return null;
    }
    const { timeline, hashMap: parentHashes, updatedAtMap } =
        this._getEffectiveBranchMessagesMetaMap(parentBranchId);
    if (parentHashes.size === 0) return null;

    let maxParentIdx = -1;
    for (const k of parentHashes.keys()) {
        if (Number.isInteger(k) && k > maxParentIdx) maxParentIdx = k;
    }
    if (timeline.exists && timeline.headMesId > maxParentIdx) {
        maxParentIdx = timeline.headMesId;
    }
    const limit = Math.min(messageHashes.length, maxParentIdx + 1);
    if (limit <= 0) return -1;

    const parentFreq = new Map();
    for (const h of parentHashes.values()) {
        if (h) parentFreq.set(h, (parentFreq.get(h) ?? 0) + 1);
    }
    const childClean = new Array(messageHashes.length);
    const childFreq = new Map();
    for (let i = 0; i < messageHashes.length; i++) {
        const ch = String(messageHashes[i] ?? '').trim();
        childClean[i] = ch;
        if (ch) childFreq.set(ch, (childFreq.get(ch) ?? 0) + 1);
    }
    const parentStaleSet = this._getStaleHashCandidateSet(timeline, updatedAtMap);

    const isSameIndexMatch = idx => {
        const ph = parentHashes.get(idx);
        const ch = childClean[idx];
        return Boolean(ph && ch && ph === ch);
    };
    const isUniqueSameIndexAnchor = idx => {
        if (!isSameIndexMatch(idx)) return false;
        const h = childClean[idx];
        return parentFreq.get(h) === 1 && childFreq.get(h) === 1;
    };

    let lastFork = -1;
    let mismatchRun = 0;
    for (let i = 0; i < limit; i++) {
        const ph = parentHashes.get(i);
        const ch = childClean[i];
        if (ph && ch && ph === ch) {
            lastFork = i;
            mismatchRun = 0;
            continue;
        }

        // H4: Bridge across missing/invalidated/stale parent hash slots when a later anchor matches,
        // or across isolated single/double mutated turns followed immediately by a unique same-index anchor.
        if (!ph || parentStaleSet.has(i)) {
            let hasLaterMatch = false;
            for (let j = i + 1; j < limit; j++) {
                if (isSameIndexMatch(j)) {
                    hasLaterMatch = true;
                    break;
                }
            }
            if (hasLaterMatch) continue;
            break;
        }

        mismatchRun += 1;
        if (mismatchRun <= 2) {
            let hasNearbyUniqueAnchor = false;
            const maxLook = Math.min(limit - 1, i + (3 - mismatchRun));
            for (let j = i + 1; j <= maxLook; j++) {
                if (isUniqueSameIndexAnchor(j)) {
                    hasNearbyUniqueAnchor = true;
                    break;
                }
            }
            if (hasNearbyUniqueAnchor) continue;
        }
        break;
    }

    return lastFork;
}

export function copySegmentRowsIntoBranchTxImpl({
    sourceBranchId,
    targetBranchId,
    maxMesId,
    edgeIdMap,
    copyEpistemics = true,
    copySwipesAndMeta = true,
}) {
    const pinnedOnly = maxMesId < 0;
    if (pinnedOnly && !this._hasEdgePinnedCol) return;

    // 1. Copy edges with deterministic cow_<sha16> IDs (preserve all columns including consolidated_at/page_rel).
    const srcEdges = pinnedOnly
        ? this._stmts.getPinnedEdgesOnBranch.all(sourceBranchId)
        : this._stmts.getEdgesInSegmentByRowid.all(sourceBranchId, maxMesId);
    const deferredCauses = [];
    for (let i = 0; i < srcEdges.length; i++) {
        const e = srcEdges[i];
        const newEdgeId = this._mintCowId(
            'cow',
            `${targetBranchId}|${sourceBranchId}|${e.edge_id}`,
            this._stmts.edgeExists,
        );
        edgeIdMap.set(e.edge_id, newEdgeId);
        this._recordCowLineage(sourceBranchId, targetBranchId, e.edge_id, newEdgeId);
        this._stmts.insertEdgeFull.run(
            newEdgeId,
            targetBranchId,
            e.source_mes_id,
            e.source_swipe_id,
            e.subject_key,
            e.subject_raw,
            e.predicate,
            e.object_key,
            e.object_raw,
            e.fact_text,
            e.edge_kind,
            e.valid_from_tick,
            e.valid_until_tick,
            e.story_time_label,
            e.event_time_label ?? '',
            e.time_epoch ?? 0,
            e.story_day ?? 0,
            e.event_day ?? null,
            e.arc_id,
            null, // resolved in pass 2 to handle any intra-batch ordering cleanly
            e.thread_status,
            e.base_salience,
            e.decay_rate,
            e.last_recalled_tick,
            e.recall_count,
            e.visibility,
            e.scene_location_key,
            e.consolidated_at,
            e.consolidated_page_rel,
            e.confidence,
            normalizeEdgeOrigin(e.origin),
            e.is_pinned ? 1 : 0,
            e.created_at,
        );
        if (e.caused_by_edge_id) {
            deferredCauses.push([newEdgeId, e.caused_by_edge_id]);
        }
    }
    if (this._hasEdgeEmbeddingsTable && this._stmts.copyEdgeEmbeddingToCow) {
        for (let i = 0; i < srcEdges.length; i++) {
            const oldId = srcEdges[i].edge_id;
            const newId = edgeIdMap.get(oldId);
            if (newId && newId !== oldId) {
                this._stmts.copyEdgeEmbeddingToCow.run(newId, oldId);
            }
        }
    }
    for (let i = 0; i < deferredCauses.length; i++) {
        const [newEdgeId, oldCauseId] = deferredCauses[i];
        const mappedCause = edgeIdMap.get(oldCauseId) ?? oldCauseId;
        if (mappedCause && mappedCause !== newEdgeId && this._stmts.edgeExists.get(mappedCause)) {
            this._stmts.setEdgeCausedBy.run(mappedCause, newEdgeId);
        }
    }

    if (pinnedOnly) {
        if (copyEpistemics) {
            this._copyEpistemicsIgnoreTx(sourceBranchId, targetBranchId, maxMesId, edgeIdMap);
        }
        return;
    }

    // 2. Copy supersessions.
    const srcSups = this._stmts.getSupersessionsInSegment.all(sourceBranchId, maxMesId);
    for (let i = 0; i < srcSups.length; i++) {
        const s = srcSups[i];
        const newTarget = edgeIdMap.get(s.superseded_edge_id) ?? s.superseded_edge_id;
        if (!this._stmts.edgeExists.get(newTarget)) continue;
        const rawBy = s.superseding_edge_id
            ? (edgeIdMap.get(s.superseding_edge_id) ?? s.superseding_edge_id)
            : null;
        const newBy = rawBy && this._stmts.edgeExists.get(rawBy) ? rawBy : null;
        const newSupId = this._mintCowId(
            'sup_cow',
            `${targetBranchId}|${sourceBranchId}|${s.supersession_id}`,
            this._stmts.supersessionExists,
        );
        this._stmts.insertSupersession.run(
            newSupId,
            newTarget,
            newBy,
            targetBranchId,
            s.source_mes_id,
            s.source_swipe_id,
            s.superseded_at_tick,
            s.reason,
            s.created_at,
        );
    }

    // 3. Copy epistemics when requested (single-parent CoW); multi-level materialization copies
    //    epistemics separately in nearest-parent -> root order so closer overrides always win!
    if (copyEpistemics) {
        this._copyEpistemicsIgnoreTx(sourceBranchId, targetBranchId, maxMesId, edgeIdMap);
    }

    // 4. Copy thread events.
    const srcEvents = this._stmts.getThreadEventsInSegment.all(sourceBranchId, maxMesId);
    for (let i = 0; i < srcEvents.length; i++) {
        const ev = srcEvents[i];
        const newTarget = edgeIdMap.get(ev.target_edge_id) ?? ev.target_edge_id;
        if (!this._stmts.edgeExists.get(newTarget)) continue;
        const rawCause = ev.caused_by_edge_id
            ? (edgeIdMap.get(ev.caused_by_edge_id) ?? ev.caused_by_edge_id)
            : null;
        const newCause = rawCause && rawCause !== newTarget && this._stmts.edgeExists.get(rawCause)
            ? rawCause
            : null;
        const newEventId = this._mintCowId(
            'tev_cow',
            `${targetBranchId}|${sourceBranchId}|${ev.event_id}`,
            this._stmts.threadEventExists,
        );
        this._stmts.insertThreadEvent.run(
            newEventId,
            newTarget,
            targetBranchId,
            ev.source_mes_id,
            ev.source_swipe_id,
            ev.thread_status,
            newCause,
            ev.created_at,
        );
    }

    if (copySwipesAndMeta) {
        this._copySwipesAndMetaIgnoreTx(sourceBranchId, targetBranchId, maxMesId);
    }
}

export function copyEpistemicsIgnoreTxImpl(sourceBranchId, targetBranchId, maxMesId, edgeIdMap) {
    const pinnedOnly = maxMesId < 0;
    if (pinnedOnly && !this._hasEdgePinnedCol) return;
    const srcEps = pinnedOnly
        ? this._stmts.getPinnedEpistemicsOnBranch.all(sourceBranchId)
        : this._stmts.getEpistemicsInSegment.all(sourceBranchId, maxMesId);
    for (let i = 0; i < srcEps.length; i++) {
        const ep = srcEps[i];
        const newEdgeId = edgeIdMap.get(ep.edge_id) ?? ep.edge_id;
        if (!this._stmts.edgeExists.get(newEdgeId)) continue;
        this._stmts.insertEpistemicIgnore.run(
            newEdgeId,
            ep.holder_key,
            ep.holder_raw,
            ep.epistemic_state,
            ep.source_entity_key,
            ep.source_entity_raw,
            ep.believed_fact_text,
            ep.acquired_mes_id,
            ep.acquired_swipe_id,
            ep.acquired_tick,
            targetBranchId,
        );
    }
}

export function copySwipesAndMetaIgnoreTxImpl(sourceBranchId, targetBranchId, maxMesId) {
    if (maxMesId < 0) return;
    const srcSwipes = this._stmts.getBranchSwipesUpTo.all(sourceBranchId, maxMesId);
    for (let i = 0; i < srcSwipes.length; i++) {
        const sw = srcSwipes[i];
        this._stmts.insertSwipeIgnore.run(targetBranchId, sw.mes_id, sw.active_swipe_id, Date.now());
    }
    const srcLogs = this._stmts.getExtractionLogUpTo.all(sourceBranchId, maxMesId);
    for (let i = 0; i < srcLogs.length; i++) {
        const lg = srcLogs[i];
        this._stmts.insertExtractionLogIgnore.run(
            targetBranchId,
            lg.mes_id,
            lg.swipe_id,
            lg.content_sha256,
            lg.extracted_edge_count,
            lg.superseded_count,
            lg.time_epoch ?? 0,
            lg.story_day ?? 0,
            lg.status,
            lg.created_at,
        );
    }
    const srcMsgs = this._stmts.getBranchMessagesUpTo.all(sourceBranchId, maxMesId);
    for (let i = 0; i < srcMsgs.length; i++) {
        const msg = srcMsgs[i];
        this._stmts.insertBranchMessageIgnore.run(
            targetBranchId,
            msg.mes_id,
            msg.message_hash,
            msg.updated_at,
        );
    }
}

export function remapReferencesInBranchesTxImpl(branchIds, edgeIdMap) {
    if (!edgeIdMap || edgeIdMap.size === 0 || !branchIds || branchIds.length === 0) return;
    for (const [oldId, newId] of edgeIdMap.entries()) {
        for (let i = 0; i < branchIds.length; i++) {
            const bid = branchIds[i];
            this._stmts.remapEdgeCausedByOnBranch.run(newId, bid, oldId);
            this._stmts.remapSupersededOnBranch.run(newId, bid, oldId);
            this._stmts.remapSupersedingOnBranch.run(newId, bid, oldId);
            this._stmts.remapThreadTargetOnBranch.run(newId, bid, oldId);
            this._stmts.remapThreadCauseOnBranch.run(newId, bid, oldId);
            this._stmts.remapEpistemicEdgeOnBranch.run(newId, bid, oldId);
        }
    }
}

/**
 * Copy-on-Write protects all direct children of `parentBranchId` whose `fork_mes_id`
 * overlaps `affectedMinMesId` before `parentBranchId` mutates, prunes, or splices turns.
 */
export function copyOnWriteForkedChildrenTxImpl(parentBranchId, affectedMinMesId) {
    const parent = this._stmts.getBranch.get(parentBranchId);
    if (!parent) return 0;
    const safeMin = Math.max(0, toIntOrDefault(affectedMinMesId, 0));
    const affectedChildren = this._stmts.getAffectedForkChildren.all(parentBranchId, safeMin, safeMin);
    if (affectedChildren.length === 0) return 0;

    const now = Date.now();
    for (let i = 0; i < affectedChildren.length; i++) {
        const child = affectedChildren[i];
        const copyCap = child.fork_mes_id !== null && child.fork_mes_id !== undefined
            ? child.fork_mes_id
            : Math.max(parent.head_mes_id, child.head_mes_id ?? -1);

        const descendants = this._getDescendantBranchIds(child.branch_id);
        const edgeIdMap = new Map();

        if (copyCap >= 0 || this._hasEdgePinnedCol) {
            this._copySegmentRowsIntoBranchTx({
                sourceBranchId: parent.branch_id,
                targetBranchId: child.branch_id,
                maxMesId: copyCap,
                edgeIdMap,
                copySwipesAndMeta: copyCap >= 0,
            });
            this._remapReferencesInBranchesTx(descendants, edgeIdMap);
        }

        const newParentId = parent.parent_branch_id ?? null;
        let newForkMesId = null;
        if (newParentId) {
            if (parent.fork_mes_id !== null && parent.fork_mes_id !== undefined
                && child.fork_mes_id !== null && child.fork_mes_id !== undefined) {
                newForkMesId = Math.min(parent.fork_mes_id, child.fork_mes_id);
            } else if (parent.fork_mes_id !== null && parent.fork_mes_id !== undefined) {
                newForkMesId = parent.fork_mes_id;
            } else {
                newForkMesId = child.fork_mes_id ?? null;
            }
        }
        const isDetached = newParentId === null ? 1 : (child.lineage_detached ?? 0);
        this._stmts.reparentBranch.run(newParentId, newForkMesId, isDetached, now, child.branch_id);
    }
    return affectedChildren.length;
}

/**
 * Materializes all inherited ancestor rows onto `branchId` (respecting `leaf.head_mes_id`
 * clamped by `fork_mes_id` and nearest-ancestor-first epistemic/swipe priority), marks
 * `lineage_detached = 1`, and returns the old->cow `edgeIdMap`.
 */
export function materializeInheritedRowsOntoBranchTxImpl(branchId) {
    const edgeIdMap = new Map();
    const leaf = this._stmts.getBranch.get(branchId);
    if (!leaf || !leaf.parent_branch_id) return edgeIdMap;

    // Walk upward from parent to root with monotonic head/fork caps (matching resolveTimeline!).
    const upwardAncestors = [];
    const visited = new Set([leaf.branch_id]);
    let curId = leaf.parent_branch_id;
    let runningCap = leaf.head_mes_id;
    if (leaf.fork_mes_id !== null && leaf.fork_mes_id !== undefined) {
        runningCap = Math.min(runningCap, leaf.fork_mes_id);
    }

    while (curId && upwardAncestors.length < MAX_ANCESTRY_DEPTH) {
        if (visited.has(curId)) break;
        visited.add(curId);
        const node = this._stmts.getBranch.get(curId);
        if (!node) break;
        upwardAncestors.push({ node, maxMesId: runningCap });
        if (node.fork_mes_id !== null && node.fork_mes_id !== undefined) {
            runningCap = Math.min(runningCap, node.fork_mes_id);
        }
        curId = node.parent_branch_id ?? null;
    }

    if (upwardAncestors.length === 0) {
        this._stmts.reparentBranch.run(null, null, 1, Date.now(), branchId);
        return edgeIdMap;
    }

    const descendants = this._getDescendantBranchIds(branchId);

    // Copy edges, supersessions & thread events in chronological root -> parent order to preserve rowid order.
    const rootToParent = [...upwardAncestors].reverse();
    for (let i = 0; i < rootToParent.length; i++) {
        const { node, maxMesId } = rootToParent[i];
        this._copySegmentRowsIntoBranchTx({
            sourceBranchId: node.branch_id,
            targetBranchId: branchId,
            maxMesId,
            edgeIdMap,
            copyEpistemics: false,
            copySwipesAndMeta: false,
        });
    }

    // Copy epistemics, swipes, extraction_log & branch_messages in nearest-parent -> root order
    // so closer ancestors override older ancestors (and leaf's own rows always win on remap!).
    for (let i = 0; i < upwardAncestors.length; i++) {
        const { node, maxMesId } = upwardAncestors[i];
        this._copyEpistemicsIgnoreTx(node.branch_id, branchId, maxMesId, edgeIdMap);
        this._copySwipesAndMetaIgnoreTx(node.branch_id, branchId, maxMesId);
    }

    this._remapReferencesInBranchesTx(descendants, edgeIdMap);
    this._stmts.reparentBranch.run(null, null, 1, Date.now(), branchId);
    return edgeIdMap;
}

export function getMaxValidFromTickForBranchImpl(branchRow, effectiveHead) {
    if (!branchRow || effectiveHead < 0) return 0;
    if (!branchRow.parent_branch_id) {
        return this._stmts.getMaxValidFromTickUpTo.get(branchRow.branch_id, effectiveHead)?.max_tick ?? 0;
    }
    const timeline = this.resolveTimeline(branchRow.branch_id, { headMesId: effectiveHead });
    if (!timeline.exists) return 0;
    let maxTick = 0;
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (seg.maxMesId < 0) continue;
        const t = this._stmts.getMaxValidFromTickUpTo.get(seg.branchId, seg.maxMesId)?.max_tick ?? 0;
        if (t > maxTick) maxTick = t;
    }
    return maxTick;
}

/**
 * Two-pass bijective negative-offset shift (`-(col + 1)` -> `(-col - 1) - delta`) across
 * all 7 mes-indexed tables so primary-key collisions are impossible.
 */
export function shiftBranchMesIdsDownTxImpl(branchId, fromMesId, delta) {
    if (delta <= 0) return;
    this._stmts.shiftEdgesMesPass1.run(branchId, fromMesId);
    this._stmts.shiftEdgesMesPass2.run(delta, branchId);
    this._stmts.shiftSupersessionsMesPass1.run(branchId, fromMesId);
    this._stmts.shiftSupersessionsMesPass2.run(delta, branchId);
    this._stmts.shiftEpistemicsMesPass1.run(branchId, fromMesId);
    this._stmts.shiftEpistemicsMesPass2.run(delta, branchId);
    this._stmts.shiftThreadEventsMesPass1.run(branchId, fromMesId);
    this._stmts.shiftThreadEventsMesPass2.run(delta, branchId);
    this._stmts.shiftSwipesMesPass1.run(branchId, fromMesId);
    this._stmts.shiftSwipesMesPass2.run(delta, branchId);
    this._stmts.shiftExtractionLogMesPass1.run(branchId, fromMesId);
    this._stmts.shiftExtractionLogMesPass2.run(delta, branchId);
    this._stmts.shiftBranchMessagesMesPass1.run(branchId, fromMesId);
    this._stmts.shiftBranchMessagesMesPass2.run(delta, branchId);
}

export function pruneBranchBeyondHeadTxImpl(branchId, safeHead) {
    this._stmts.pruneEpistemicsBeyond.run(branchId, safeHead);
    this._stmts.pruneSupersessionsBeyond.run(branchId, safeHead);
    this._stmts.pruneThreadEventsBeyond.run(branchId, safeHead);
    this._stmts.pruneEdgesBeyond.run(branchId, safeHead);
    this._stmts.pruneSwipesBeyond.run(branchId, safeHead);
    this._stmts.pruneExtractionLogBeyond.run(branchId, safeHead);
    this._stmts.pruneBranchMessagesBeyond.run(branchId, safeHead);
}

export function spliceBranchMessagesTxImpl(branchId, startMesId, deleteCount, explicitNewHead = null, now = Date.now()) {
    // Protect any forked children before mutating this branch.
    this._copyOnWriteForkedChildrenTx(branchId, startMesId);

    let branch = this._stmts.getBranch.get(branchId);
    if (!branch) return null;

    // If splicing into inherited ancestry (<= fork_mes_id), materialize parent rows first!
    if (branch.parent_branch_id !== null
        && (branch.fork_mes_id === null || branch.fork_mes_id === undefined || startMesId <= branch.fork_mes_id)) {
        this._materializeInheritedRowsOntoBranchTx(branchId);
        branch = this._stmts.getBranch.get(branchId);
    }

    const endMesId = startMesId + deleteCount - 1;
    this._stmts.deleteEpistemicsRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteSupersessionsRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteThreadEventsRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteEdgesRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteSwipesRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteExtractionLogRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteBranchMessagesRange.run(branchId, startMesId, endMesId);

    this._shiftBranchMesIdsDownTx(branchId, startMesId + deleteCount, deleteCount);

    let newHead;
    if (explicitNewHead !== null && explicitNewHead !== undefined) {
        newHead = Math.max(-1, explicitNewHead);
    } else if (branch.head_mes_id >= startMesId + deleteCount) {
        newHead = Math.max(-1, branch.head_mes_id - deleteCount);
    } else if (branch.head_mes_id >= startMesId) {
        newHead = Math.max(-1, startMesId - 1);
    } else {
        newHead = branch.head_mes_id;
    }

    let newFork = branch.fork_mes_id ?? null;
    if (branch.parent_branch_id !== null && newFork !== null && newHead < newFork) {
        newFork = newHead;
    }

    let newTick = branch.current_tick;
    if (newHead < branch.head_mes_id) {
        const maxRemainingTick = this._getMaxValidFromTickForBranch(branch, newHead);
        newTick = Math.min(branch.current_tick, Math.max(0, newHead, maxRemainingTick));
    }

    this._stmts.updateBranchHeadTickFork.run(newHead, newTick, newFork, now, branchId);
    return { headMesId: newHead, currentTick: newTick, forkMesId: newFork };
}

export function clearTurnExtractedRowsRangeTxImpl(branchId, startMesId, endMesId) {
    if (endMesId < startMesId || startMesId < 0) return;
    let branch = this._stmts.getBranch.get(branchId);
    if (!branch) return;
    this._copyOnWriteForkedChildrenTx(branchId, startMesId);
    branch = this._stmts.getBranch.get(branchId);
    if (branch.parent_branch_id !== null
        && (branch.fork_mes_id === null || branch.fork_mes_id === undefined || startMesId <= branch.fork_mes_id)) {
        this._materializeInheritedRowsOntoBranchTx(branchId);
    }
    this._stmts.deleteExtractedEpistemicsRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteExtractedSupersessionsRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteExtractedThreadEventsRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteExtractedEdgesRange.run(branchId, startMesId, endMesId);
    this._stmts.deleteExtractionLogRange.run(branchId, startMesId, endMesId);
}

/**
 * Applies a general monotonic `oldToNew` alignment plan across all 7 mes-indexed tables (H4),
 * handling arbitrary deleted mid-chat intervals, shifted survivors, and tail prunes atomically.
 */
export function applyMonotonicAlignmentTxImpl({
    branchId,
    oldLen,
    oldToNew,
    deletedOldRanges,
    ambiguousSurvivingNewSet = null,
    resolvedHead,
    explicitTick,
    now,
}) {
    let minChangedOld = null;
    let hasMidShift = false;
    const shiftedPairs = [];
    for (let o = 0; o < oldLen; o++) {
        if (!oldToNew.has(o)) {
            if (minChangedOld === null) minChangedOld = o;
        } else {
            const n = oldToNew.get(o);
            if (n !== o) {
                if (minChangedOld === null) minChangedOld = o;
                hasMidShift = true;
                shiftedPairs.push([o, n]);
            }
        }
    }

    let branch = this._stmts.getBranch.get(branchId);
    if (!branch) return null;

    if (minChangedOld === null && resolvedHead >= branch.head_mes_id) {
        return {
            splicedRange: null,
            didPruneOrSplice: false,
            headMesId: resolvedHead,
            currentTick: explicitTick !== null ? Math.max(0, explicitTick) : branch.current_tick,
            parentBranchId: branch.parent_branch_id ?? null,
            forkMesId: branch.fork_mes_id ?? null,
            lineageDetached: branch.lineage_detached ?? 0,
        };
    }

    const effectiveMinAffected = minChangedOld !== null
        ? Math.min(minChangedOld, resolvedHead + 1)
        : resolvedHead + 1;

    // Pure tail-prune fast path (preserves parent_branch_id + clamps fork_mes_id per H6 part b!).
    if (!hasMidShift) {
        this._copyOnWriteForkedChildrenTx(branchId, effectiveMinAffected);
        this._pruneBranchBeyondHeadTx(branchId, resolvedHead);
        branch = this._stmts.getBranch.get(branchId);
        let newFork = branch.fork_mes_id ?? null;
        if (branch.parent_branch_id !== null && newFork !== null && resolvedHead >= -1 && resolvedHead < newFork) {
            newFork = resolvedHead;
        }
        let newTick = explicitTick !== null ? Math.max(0, explicitTick) : branch.current_tick;
        if (explicitTick === null && resolvedHead < branch.head_mes_id) {
            const maxRemainingTick = this._getMaxValidFromTickForBranch(
                { ...branch, fork_mes_id: newFork },
                resolvedHead,
            );
            newTick = Math.min(branch.current_tick, Math.max(0, resolvedHead, maxRemainingTick));
        }
        this._stmts.updateBranchHeadTickFork.run(resolvedHead, newTick, newFork, now, branchId);
        return {
            splicedRange: null,
            didPruneOrSplice: true,
            headMesId: resolvedHead,
            currentTick: newTick,
            parentBranchId: branch.parent_branch_id ?? null,
            forkMesId: newFork,
            lineageDetached: branch.lineage_detached ?? 0,
        };
    }

    // Mid-chat deletion + shift path: CoW-protect forked children & materialize inherited turns if <= fork_mes_id.
    this._copyOnWriteForkedChildrenTx(branchId, effectiveMinAffected);
    branch = this._stmts.getBranch.get(branchId);
    if (branch.parent_branch_id !== null
        && (branch.fork_mes_id === null || branch.fork_mes_id === undefined || effectiveMinAffected <= branch.fork_mes_id)) {
        this._materializeInheritedRowsOntoBranchTx(branchId);
        branch = this._stmts.getBranch.get(branchId);
    }

    // 1. Delete all deleted old ranges across all 7 mes-indexed tables.
    for (let i = 0; i < deletedOldRanges.length; i++) {
        const start = deletedOldRanges[i].startMesId;
        const end = start + deletedOldRanges[i].deleteCount - 1;
        this._stmts.deleteEpistemicsRange.run(branchId, start, end);
        this._stmts.deleteSupersessionsRange.run(branchId, start, end);
        this._stmts.deleteThreadEventsRange.run(branchId, start, end);
        this._stmts.deleteEdgesRange.run(branchId, start, end);
        this._stmts.deleteSwipesRange.run(branchId, start, end);
        this._stmts.deleteExtractionLogRange.run(branchId, start, end);
        this._stmts.deleteBranchMessagesRange.run(branchId, start, end);
    }

    // 2. Two-pass bijective negative-encoding remap for all shifted survivors across all 7 tables.
    for (let i = 0; i < shiftedPairs.length; i++) {
        const [oldIdx, newIdx] = shiftedPairs[i];
        const negEnc = -(newIdx + 1);
        this._stmts.remapEdgesMesAtPass1.run(negEnc, branchId, oldIdx);
        this._stmts.remapSupersessionsMesAtPass1.run(negEnc, branchId, oldIdx);
        this._stmts.remapEpistemicsMesAtPass1.run(negEnc, branchId, oldIdx);
        this._stmts.remapThreadEventsMesAtPass1.run(negEnc, branchId, oldIdx);
        this._stmts.remapSwipesMesAtPass1.run(negEnc, branchId, oldIdx);
        this._stmts.remapExtractionLogMesAtPass1.run(negEnc, branchId, oldIdx);
        this._stmts.remapBranchMessagesMesAtPass1.run(negEnc, branchId, oldIdx);
    }
    this._stmts.remapEdgesMesDecodePass2.run(branchId);
    this._stmts.remapSupersessionsMesDecodePass2.run(branchId);
    this._stmts.remapEpistemicsMesDecodePass2.run(branchId);
    this._stmts.remapThreadEventsMesDecodePass2.run(branchId);
    this._stmts.remapSwipesMesDecodePass2.run(branchId);
    this._stmts.remapExtractionLogMesDecodePass2.run(branchId);
    this._stmts.remapBranchMessagesMesDecodePass2.run(branchId);

    // 3. Prune anything beyond resolvedHead (if explicitHead was smaller than oldLen / newHashes).
    this._pruneBranchBeyondHeadTx(branchId, resolvedHead);

    // 4. If LCS detected genuinely indistinguishable duplicate-hash survivors that carried extracted state,
    //    clear extracted state on those ambiguous slots so deleted facts cannot linger as ghost canon (M3).
    if (ambiguousSurvivingNewSet && ambiguousSurvivingNewSet.size > 0) {
        for (const ambNewIdx of ambiguousSurvivingNewSet) {
            if (ambNewIdx >= 0 && ambNewIdx <= resolvedHead) {
                this._clearTurnExtractedRowsRangeTx(branchId, ambNewIdx, ambNewIdx);
            }
        }
        branch = this._stmts.getBranch.get(branchId);
    }

    const safeHead = Math.max(-1, resolvedHead);
    let newFork = branch.fork_mes_id ?? null;
    if (branch.parent_branch_id !== null && newFork !== null && safeHead < newFork) {
        newFork = safeHead;
    }
    let newTick = explicitTick !== null ? Math.max(0, explicitTick) : branch.current_tick;
    if (explicitTick === null && safeHead < branch.head_mes_id) {
        const maxRemainingTick = this._getMaxValidFromTickForBranch(
            { ...branch, fork_mes_id: newFork },
            safeHead,
        );
        newTick = Math.min(branch.current_tick, Math.max(0, safeHead, maxRemainingTick));
    }
    this._stmts.updateBranchHeadTickFork.run(safeHead, newTick, newFork, now, branchId);

    // Report mid-chat splicedRange summary (excluding pure trailing tail-prune segment if separate).
    let maxSurvivorOld = -1;
    for (const o of oldToNew.keys()) {
        if (o > maxSurvivorOld) maxSurvivorOld = o;
    }
    const midRanges = deletedOldRanges.filter(r => r.startMesId < maxSurvivorOld);
    const primaryRanges = midRanges.length > 0 ? midRanges : deletedOldRanges;
    const splicedRange = primaryRanges.length === 1
        ? { startMesId: primaryRanges[0].startMesId, deleteCount: primaryRanges[0].deleteCount }
        : (primaryRanges.length > 1
            ? {
                startMesId: primaryRanges[0].startMesId,
                deleteCount: primaryRanges.reduce((acc, r) => acc + r.deleteCount, 0),
                ranges: primaryRanges,
            }
            : null);

    return {
        splicedRange,
        didPruneOrSplice: true,
        headMesId: safeHead,
        currentTick: newTick,
        parentBranchId: branch.parent_branch_id ?? null,
        forkMesId: newFork,
        lineageDetached: branch.lineage_detached ?? 0,
    };
}

/**
 * Upserts branch metadata and optionally syncs active swipes, message hashes & headMesId
 * in ONE transaction (<1ms). Automatically detects mid-chat splices via `messageHashes`,
 * CoW-protects forked children on tail delete/splice, clamps `fork_mes_id` & `current_tick`,
 * rejects ancestor cycles, and preserves `_segmentMetaCache` on swipe-only / non-structural syncs.
 */
export function syncBranchStateImpl({
    branchId,
    scopeKey = '',
    mainChat = '',
    chatId = '',
    chatName = '',
    parentBranchId = null,
    forkMesId = null,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    messageHashes = null,
    pruneBeyondHead = false,
    swipeOnly = false,
} = {}) {
    this._assertWritable('syncBranchState');
    const t0 = performance.now();
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        throw new Error('syncBranchState requires a non-empty branchId.');
    }

    const now = Date.now();
    const cleanScopeKey = String(scopeKey ?? '').normalize('NFC').trim();
    const cleanMainChat = normalizeChatLineageName(mainChat);
    const cleanChatId = normalizeChatLineageName(chatId);
    const cleanChatName = String(chatName ?? '').normalize('NFC').trim();
    const explicitParent = parentBranchId !== null && parentBranchId !== undefined && String(parentBranchId).trim() !== ''
        ? String(parentBranchId).trim()
        : null;
    const explicitFork = toIntOrNull(forkMesId);
    const explicitHead = toIntOrNull(headMesId);
    const explicitTick = toIntOrNull(currentTick);
    const hasHashes = Array.isArray(messageHashes);
    const isPrune = pruneBeyondHead === true;

    let result;
    let structuralChanged = true;

    this._runInTransaction(() => {
        const existing = this._stmts.getBranch.get(cleanBranchId);

        // Fast swipe-only path (L1 + H4 + H5): preserve _segmentMetaCache when no child CoW occurs,
        // CoW-protect forked children when a parent swipe actually changes, and sync branch_messages!
        if (swipeOnly === true && existing && !isPrune) {
            let syncedSwipes = 0;
            let cowCount = 0;
            if (activeSwipes) {
                const entries = activeSwipes instanceof Map
                    ? Array.from(activeSwipes.entries())
                    : Object.entries(activeSwipes);
                for (const [rawMesId, rawSwipeId] of entries) {
                    const mId = toIntOrNull(rawMesId);
                    const sId = toIntOrNull(rawSwipeId);
                    if (mId === null || mId < 0 || sId === null || sId < 0) continue;
                    const curSw = this._getEffectiveSwipeAt(existing, mId);
                    if (curSw !== sId) {
                        cowCount += this._copyOnWriteForkedChildrenTx(cleanBranchId, mId);
                    }
                    this._stmts.upsertSwipe.run(cleanBranchId, mId, sId, now);
                    syncedSwipes += 1;
                }
            }
            if (hasHashes && messageHashes.length > 0) {
                cowCount += this._syncBranchMessagesInputTx(cleanBranchId, {
                    messageHashes,
                    now,
                });
            }
            structuralChanged = cowCount > 0;
            result = {
                branchId: cleanBranchId,
                parentBranchId: existing.parent_branch_id ?? null,
                forkMesId: existing.fork_mes_id ?? null,
                headMesId: existing.head_mes_id,
                currentTick: existing.current_tick,
                syncedSwipes,
                splicedRange: null,
            };
            return;
        }

        let resolvedParent = existing?.parent_branch_id ?? null;
        let resolvedFork = existing?.fork_mes_id ?? null;
        let resolvedDetached = existing?.lineage_detached ?? 0;
        const resolvedScopeKey = cleanScopeKey || existing?.scope_key || '';
        const resolvedMainChat = cleanMainChat || existing?.main_chat || '';
        const resolvedChatId = cleanChatId || existing?.chat_id || '';
        const resolvedChatName = cleanChatName || existing?.chat_name || '';
        let resolvedHead = explicitHead !== null
            ? explicitHead
            : (existing ? existing.head_mes_id : (hasHashes ? messageHashes.length - 1 : -1));
        let resolvedTick = explicitTick !== null ? Math.max(0, explicitTick) : (existing?.current_tick ?? 0);

        const isAlreadyRootForMainChat = Boolean(
            existing
            && !existing.parent_branch_id
            && resolvedMainChat
            && (
                normalizeChatLineageName(existing.chat_id).toLowerCase() === resolvedMainChat.toLowerCase()
                || normalizeChatLineageName(existing.chat_name).toLowerCase() === resolvedMainChat.toLowerCase()
            ),
        );

        if (explicitParent !== null) {
            this._assertNoParentCycle(cleanBranchId, explicitParent);
            const parentRow = this._stmts.getBranch.get(explicitParent);
            if (!parentRow) {
                throw new Error(`Parent branch '${explicitParent}' does not exist.`);
            }
            resolvedParent = explicitParent;
            resolvedDetached = 0;
            if (explicitFork !== null) {
                resolvedFork = explicitFork;
            } else if (resolvedFork === null) {
                const hashFork = hasHashes
                    ? this._inferForkMesIdFromHashes(explicitParent, messageHashes)
                    : null;
                if (hashFork !== null) {
                    resolvedFork = hashFork;
                } else {
                    resolvedFork = parentRow.head_mes_id >= 0
                        ? (resolvedHead >= 0 ? Math.min(parentRow.head_mes_id, resolvedHead) : parentRow.head_mes_id)
                        : 0;
                }
            }
        } else if (!resolvedParent && resolvedMainChat && !resolvedDetached && !isAlreadyRootForMainChat) {
            const parentRow = this._findParentBranchByMainChat(cleanBranchId, resolvedScopeKey, resolvedMainChat);
            if (parentRow && parentRow.branch_id !== cleanBranchId) {
                resolvedParent = parentRow.branch_id;
                if (explicitFork !== null) {
                    resolvedFork = explicitFork;
                } else if (resolvedFork === null) {
                    const hashFork = hasHashes
                        ? this._inferForkMesIdFromHashes(parentRow.branch_id, messageHashes)
                        : null;
                    if (hashFork !== null) {
                        resolvedFork = hashFork;
                    } else {
                        resolvedFork = parentRow.head_mes_id >= 0
                            ? (resolvedHead >= 0 ? Math.min(parentRow.head_mes_id, resolvedHead) : parentRow.head_mes_id)
                            : 0;
                    }
                }
            }
        } else if (explicitFork !== null) {
            resolvedFork = explicitFork;
        }

        let splicedRange = null;
        let didPruneOrSplice = false;

        if (isPrune && existing && (explicitHead !== null || hasHashes)) {
            if (explicitHead === null && hasHashes) {
                resolvedHead = messageHashes.length - 1;
            }

            // C4 + H4 + M3: Resolve splices and non-contiguous/stale-hash deletes via messageHashes
            // before ever falling back to blind tail truncation!
            if (hasHashes) {
                const targetHashes = resolvedHead >= 0
                    ? messageHashes.slice(0, resolvedHead + 1)
                    : [];
                const { timeline: oldTimeline, hashMap: oldHashesMap, updatedAtMap } =
                    this._getEffectiveBranchMessagesMetaMap(cleanBranchId);

                if (oldHashesMap.size > 0 && targetHashes.length > 0) {
                    let maxStoredIdx = -1;
                    for (const k of oldHashesMap.keys()) {
                        if (Number.isInteger(k) && k > maxStoredIdx) maxStoredIdx = k;
                    }
                    const oldLen = Math.max(existing.head_mes_id + 1, maxStoredIdx + 1);
                    const oldView = new Array(Math.max(0, oldLen));
                    for (let i = 0; i < oldLen; i++) {
                        oldView[i] = oldHashesMap.get(i);
                    }

                    const splice = detectContiguousSplice(oldView, targetHashes, {
                        oldActiveSwipes: activeSwipes ? oldTimeline.effectiveSwipes : null,
                        newActiveSwipes: activeSwipes,
                    });

                    if (splice && splice.type === 'mid_splice') {
                        // M3 + M4: Check if unresolved duplicate-hash boundary slots carry extracted state in O(N).
                        const ambiguousClearSlots = [];
                        if (splice.ambiguous) {
                            const useBulkSet = (splice.maxStartMesId - splice.minStartMesId) > 4;
                            const stateMesSet = useBulkSet ? this._collectTimelineStateMesSet(oldTimeline) : null;
                            const stateCache = useBulkSet ? null : new Map();
                            const hasStateAt = m => {
                                if (stateMesSet) return stateMesSet.has(m);
                                let v = stateCache.get(m);
                                if (v === undefined) {
                                    v = this._hasTimelineStateAtMes(oldTimeline, m);
                                    stateCache.set(m, v);
                                }
                                return v;
                            };
                            for (let i = splice.minStartMesId; i < splice.maxStartMesId; i++) {
                                if (hasStateAt(i) || hasStateAt(i + splice.deleteCount)) {
                                    ambiguousClearSlots.push(i);
                                }
                            }
                        }

                        const spRes = this._spliceBranchMessagesTx(
                            cleanBranchId,
                            splice.startMesId,
                            splice.deleteCount,
                            resolvedHead,
                            now,
                        );
                        for (let i = 0; i < ambiguousClearSlots.length; i++) {
                            const slot = ambiguousClearSlots[i];
                            if (slot >= 0 && slot <= resolvedHead) {
                                this._clearTurnExtractedRowsRangeTx(cleanBranchId, slot, slot);
                            }
                        }
                        splicedRange = {
                            startMesId: splice.startMesId,
                            deleteCount: splice.deleteCount,
                        };
                        didPruneOrSplice = true;
                        const afterSplice = this._stmts.getBranch.get(cleanBranchId);
                        if (afterSplice) {
                            resolvedParent = afterSplice.parent_branch_id ?? null;
                            resolvedFork = afterSplice.fork_mes_id ?? null;
                            resolvedDetached = afterSplice.lineage_detached ?? resolvedDetached;
                            resolvedHead = spRes?.headMesId ?? afterSplice.head_mes_id;
                            if (explicitTick === null) {
                                resolvedTick = spRes?.currentTick ?? afterSplice.current_tick;
                            }
                        }
                    } else if (splice && splice.type === 'tail_delete') {
                        this._copyOnWriteForkedChildrenTx(cleanBranchId, resolvedHead + 1);
                        this._pruneBranchBeyondHeadTx(cleanBranchId, resolvedHead);
                        if (splice.ambiguous) {
                            const endSlot = Math.min(resolvedHead + 1, splice.maxStartMesId);
                            const useBulkSet = (endSlot - splice.minStartMesId) > 4;
                            const stateMesSet = useBulkSet ? this._collectTimelineStateMesSet(oldTimeline) : null;
                            const stateCache = useBulkSet ? null : new Map();
                            const hasStateAt = m => {
                                if (stateMesSet) return stateMesSet.has(m);
                                let v = stateCache.get(m);
                                if (v === undefined) {
                                    v = this._hasTimelineStateAtMes(oldTimeline, m);
                                    stateCache.set(m, v);
                                }
                                return v;
                            };
                            for (let i = splice.minStartMesId; i < endSlot; i++) {
                                if (hasStateAt(i) || hasStateAt(i + splice.deleteCount)) {
                                    this._clearTurnExtractedRowsRangeTx(cleanBranchId, i, i);
                                }
                            }
                        }
                        didPruneOrSplice = true;
                        const afterPrune = this._stmts.getBranch.get(cleanBranchId);
                        if (afterPrune) {
                            resolvedParent = afterPrune.parent_branch_id ?? null;
                            resolvedFork = afterPrune.fork_mes_id ?? null;
                            resolvedDetached = afterPrune.lineage_detached ?? resolvedDetached;
                        }
                        if (resolvedParent !== null && resolvedFork !== null && resolvedHead >= -1 && resolvedHead < resolvedFork) {
                            resolvedFork = resolvedHead;
                        }
                        if (explicitTick === null && resolvedHead < existing.head_mes_id) {
                            const maxRemainingTick = this._getMaxValidFromTickForBranch(
                                { ...existing, parent_branch_id: resolvedParent, fork_mes_id: resolvedFork },
                                resolvedHead,
                            );
                            resolvedTick = Math.min(existing.current_tick, Math.max(0, resolvedHead, maxRemainingTick));
                        }
                    } else if (oldLen > 0) {
                        // H4 fallback: LCS / Patience unique-anchor monotonic alignment (never blindly tail-prunes!).
                        const staleCandidateOldSet = this._getStaleHashCandidateSet(oldTimeline, updatedAtMap);
                        const plan = computeMonotonicMessageAlignment(oldLen, oldHashesMap, targetHashes, {
                            oldActiveSwipes: activeSwipes ? oldTimeline.effectiveSwipes : null,
                            newActiveSwipes: activeSwipes,
                            staleCandidateOldSet,
                        });
                        // M4: Filter ambiguousSurvivingNewSet in O(N) via pre-indexed oldPositionsByHash,
                        // memoized hashHasState, and bulk/cached timeline state lookup.
                        let filteredAmbiguous = null;
                        if (plan.ambiguousSurvivingNewSet.size > 0) {
                            filteredAmbiguous = new Set();
                            const oldPositionsByHash = new Map();
                            for (let o = 0; o < oldLen; o++) {
                                const oh = oldHashesMap.get(o);
                                if (!oh) continue;
                                let positions = oldPositionsByHash.get(oh);
                                if (!positions) {
                                    positions = [];
                                    oldPositionsByHash.set(oh, positions);
                                }
                                positions.push(o);
                            }
                            const useBulkSet = plan.ambiguousSurvivingNewSet.size > 4 || oldLen > 32;
                            const stateMesSet = useBulkSet ? this._collectTimelineStateMesSet(oldTimeline) : null;
                            const stateAtMesCache = useBulkSet ? null : new Map();
                            const hasStateAtOldMes = o => {
                                if (stateMesSet) return stateMesSet.has(o);
                                let v = stateAtMesCache.get(o);
                                if (v === undefined) {
                                    v = this._hasTimelineStateAtMes(oldTimeline, o);
                                    stateAtMesCache.set(o, v);
                                }
                                return v;
                            };
                            const hashHasState = new Map();
                            for (const nIdx of plan.ambiguousSurvivingNewSet) {
                                const nh = String(targetHashes[nIdx] ?? '').trim();
                                if (!nh) continue;
                                let hasState = hashHasState.get(nh);
                                if (hasState === undefined) {
                                    hasState = false;
                                    const positions = oldPositionsByHash.get(nh);
                                    if (positions) {
                                        for (let k = 0; k < positions.length; k++) {
                                            if (hasStateAtOldMes(positions[k])) {
                                                hasState = true;
                                                break;
                                            }
                                        }
                                    }
                                    hashHasState.set(nh, hasState);
                                }
                                if (hasState) {
                                    filteredAmbiguous.add(nIdx);
                                }
                            }
                        }
                        const aligned = this._applyMonotonicAlignmentTx({
                            branchId: cleanBranchId,
                            oldLen,
                            oldToNew: plan.oldToNew,
                            deletedOldRanges: plan.deletedOldRanges,
                            ambiguousSurvivingNewSet: filteredAmbiguous,
                            resolvedHead,
                            explicitTick,
                            now,
                        });
                        if (aligned) {
                            splicedRange = aligned.splicedRange;
                            didPruneOrSplice = aligned.didPruneOrSplice;
                            resolvedParent = aligned.parentBranchId;
                            resolvedFork = aligned.forkMesId;
                            resolvedDetached = aligned.lineageDetached;
                            resolvedHead = aligned.headMesId;
                            resolvedTick = aligned.currentTick;
                        }
                    }
                } else {
                    // Either brand-new unhashed branch or pruned to empty chat (resolvedHead === -1).
                    this._copyOnWriteForkedChildrenTx(cleanBranchId, resolvedHead + 1);
                    this._pruneBranchBeyondHeadTx(cleanBranchId, resolvedHead);
                    didPruneOrSplice = true;
                    if (resolvedParent !== null && resolvedFork !== null && resolvedHead >= -1 && resolvedHead < resolvedFork) {
                        resolvedFork = resolvedHead;
                    }
                    if (explicitTick === null && resolvedHead < existing.head_mes_id) {
                        const maxRemainingTick = this._getMaxValidFromTickForBranch(
                            { ...existing, parent_branch_id: resolvedParent, fork_mes_id: resolvedFork },
                            resolvedHead,
                        );
                        resolvedTick = Math.min(existing.current_tick, Math.max(0, resolvedHead, maxRemainingTick));
                    }
                }
            } else {
                // H6: CoW-protect forked children BEFORE pruning > resolvedHead (zero ghost retention!).
                this._copyOnWriteForkedChildrenTx(cleanBranchId, resolvedHead + 1);
                this._pruneBranchBeyondHeadTx(cleanBranchId, resolvedHead);
                didPruneOrSplice = true;

                // H6 part b: clamp child fork_mes_id when child deletes past fork_mes_id.
                if (resolvedParent !== null && resolvedFork !== null && resolvedHead >= -1 && resolvedHead < resolvedFork) {
                    resolvedFork = resolvedHead;
                }

                // H12: clamp current_tick down on destructive tail delete across full resolved timeline.
                if (explicitTick === null && resolvedHead < existing.head_mes_id) {
                    const maxRemainingTick = this._getMaxValidFromTickForBranch(
                        { ...existing, parent_branch_id: resolvedParent, fork_mes_id: resolvedFork },
                        resolvedHead,
                    );
                    resolvedTick = Math.min(existing.current_tick, Math.max(0, resolvedHead, maxRemainingTick));
                }
            }
        }

        let childCowCount = 0;
        let syncedSwipes = 0;

        if (!existing) {
            structuralChanged = true;
            this._stmts.insertBranch.run(
                cleanBranchId,
                resolvedMainChat,
                resolvedChatName,
                resolvedParent,
                resolvedFork,
                resolvedHead,
                resolvedTick,
                now,
                now,
                resolvedChatId,
                resolvedScopeKey,
                resolvedDetached,
            );
        }

        if (hasHashes) {
            childCowCount += this._syncBranchMessagesInputTx(cleanBranchId, {
                messageHashes,
                maxMesId: resolvedHead,
                pruneBeyond: isPrune && resolvedHead >= -1,
                now,
            });
        }

        if (activeSwipes) {
            const entries = activeSwipes instanceof Map
                ? Array.from(activeSwipes.entries())
                : Object.entries(activeSwipes);
            for (const [rawMesId, rawSwipeId] of entries) {
                const mId = toIntOrNull(rawMesId);
                const sId = toIntOrNull(rawSwipeId);
                if (mId === null || mId < 0 || sId === null || sId < 0) continue;
                if (isPrune && resolvedHead >= -1 && mId > resolvedHead) continue;
                if (existing) {
                    const curBranch = this._stmts.getBranch.get(cleanBranchId) ?? existing;
                    const curSw = this._getEffectiveSwipeAt(curBranch, mId);
                    if (curSw !== sId) {
                        childCowCount += this._copyOnWriteForkedChildrenTx(cleanBranchId, mId);
                    }
                }
                this._stmts.upsertSwipe.run(cleanBranchId, mId, sId, now);
                syncedSwipes += 1;
            }
        }

        if (existing) {
            const metaUnchanged =
                !didPruneOrSplice
                && resolvedMainChat === existing.main_chat
                && resolvedChatId === existing.chat_id
                && resolvedScopeKey === existing.scope_key
                && resolvedChatName === existing.chat_name
                && resolvedParent === (existing.parent_branch_id ?? null)
                && resolvedFork === (existing.fork_mes_id ?? null)
                && resolvedDetached === (existing.lineage_detached ?? 0)
                && resolvedHead === existing.head_mes_id
                && resolvedTick === existing.current_tick;

            structuralChanged = !metaUnchanged || childCowCount > 0;
            if (!metaUnchanged) {
                this._stmts.updateBranch.run(
                    resolvedMainChat,
                    resolvedChatName,
                    resolvedParent,
                    resolvedFork,
                    resolvedHead,
                    resolvedTick,
                    now,
                    resolvedChatId,
                    resolvedScopeKey,
                    resolvedDetached,
                    cleanBranchId,
                );
            }
        }

        result = {
            branchId: cleanBranchId,
            parentBranchId: resolvedParent,
            forkMesId: resolvedFork,
            headMesId: resolvedHead,
            currentTick: resolvedTick,
            syncedSwipes,
            splicedRange,
        };
    });

    this._markMutated({ swipeOnly: !structuralChanged });
    return {
        ...result,
        syncMs: performance.now() - t0,
    };
}

/**
 * Direct atomic mid-chat splice API (C4): CoW-protects forked children, materializes
 * inherited turns if splicing `<= fork_mes_id`, deletes `[startMesId, startMesId + deleteCount - 1]`,
 * and bijectively shifts all surviving `mes_id >= startMesId + deleteCount` down by `deleteCount`
 * across all 7 mes-indexed tables.
 */
export function spliceMessagesImpl({
    branchId,
    startMesId,
    deleteCount = 1,
    newHeadMesId = null,
    activeSwipes = null,
    messageHashes = null,
} = {}) {
    this._assertWritable('spliceMessages');
    const t0 = performance.now();
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        throw new Error('spliceMessages requires a non-empty branchId.');
    }
    const safeStart = toIntOrNull(startMesId);
    if (safeStart === null || safeStart < 0) {
        throw new Error('spliceMessages requires a non-negative integer startMesId.');
    }
    const safeDeleteCount = toIntOrNull(deleteCount);
    if (safeDeleteCount === null || safeDeleteCount < 1) {
        throw new Error('spliceMessages requires a positive integer deleteCount >= 1.');
    }
    const explicitNewHead = toIntOrNull(newHeadMesId);
    const now = Date.now();

    let finalHead = -1;
    let finalTick = 0;

    this._runInTransaction(() => {
        const existing = this._stmts.getBranch.get(cleanBranchId);
        if (!existing) {
            throw new Error(`Branch '${cleanBranchId}' does not exist.`);
        }
        const spRes = this._spliceBranchMessagesTx(
            cleanBranchId,
            safeStart,
            safeDeleteCount,
            explicitNewHead,
            now,
        );
        finalHead = spRes?.headMesId ?? existing.head_mes_id;
        finalTick = spRes?.currentTick ?? existing.current_tick;

        if (activeSwipes) {
            const curBranch = this._stmts.getBranch.get(cleanBranchId) ?? existing;
            const entries = activeSwipes instanceof Map
                ? Array.from(activeSwipes.entries())
                : Object.entries(activeSwipes);
            for (const [rawMesId, rawSwipeId] of entries) {
                const mId = toIntOrNull(rawMesId);
                const sId = toIntOrNull(rawSwipeId);
                if (mId === null || mId < 0 || sId === null || sId < 0) continue;
                if (finalHead >= -1 && mId > finalHead) continue;
                const curSw = this._getEffectiveSwipeAt(curBranch, mId);
                if (curSw !== sId) {
                    this._copyOnWriteForkedChildrenTx(cleanBranchId, mId);
                }
                this._stmts.upsertSwipe.run(cleanBranchId, mId, sId, now);
            }
        }

        if (Array.isArray(messageHashes)) {
            this._syncBranchMessagesInputTx(cleanBranchId, {
                messageHashes,
                maxMesId: finalHead,
                pruneBeyond: finalHead >= -1,
                now,
            });
        }
    });

    this._markMutated();
    return {
        branchId: cleanBranchId,
        startMesId: safeStart,
        deleteCount: safeDeleteCount,
        headMesId: finalHead,
        currentTick: finalTick,
        latencyMs: performance.now() - t0,
    };
}

/**
 * Atomic swipe deletion matching ST 1.20.1 `MESSAGE_SWIPE_DELETED` (C5):
 * CoW-protects forked children, materializes inherited turns if `mesId <= fork_mes_id`,
 * deletes `(branchId, mesId, deletedSwipeId)` across all 5 swipe-indexed tables,
 * bijectively shifts `swipe_id > deletedSwipeId` down by `-1`, and updates `active_swipes`.
 */
export function deleteSwipeImpl({
    branchId,
    mesId,
    deletedSwipeId,
    newActiveSwipeId = null,
    messageHash = null,
    messageHashes = null,
} = {}) {
    this._assertWritable('deleteSwipe');
    const t0 = performance.now();
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        throw new Error('deleteSwipe requires a non-empty branchId.');
    }
    const safeMesId = toIntOrNull(mesId);
    if (safeMesId === null || safeMesId < 0) {
        throw new Error('deleteSwipe requires a non-negative integer mesId.');
    }
    const safeDeletedSwipeId = toIntOrNull(deletedSwipeId);
    if (safeDeletedSwipeId === null || safeDeletedSwipeId < 0) {
        throw new Error('deleteSwipe requires a non-negative integer deletedSwipeId.');
    }
    const explicitNewActive = toIntOrNull(newActiveSwipeId);
    const hasHashesArray = Array.isArray(messageHashes) && messageHashes.length > 0;
    const cleanSingleHash = typeof messageHash === 'string' ? messageHash.trim() : '';
    const now = Date.now();

    let resolvedNewActive = explicitNewActive !== null ? Math.max(0, explicitNewActive) : 0;

    this._runInTransaction(() => {
        let branch = this._stmts.getBranch.get(cleanBranchId);
        if (!branch) {
            return;
        }

        // Protect forked children first, then materialize inherited parent swipes if needed.
        this._copyOnWriteForkedChildrenTx(cleanBranchId, safeMesId);
        branch = this._stmts.getBranch.get(cleanBranchId);
        if (branch.parent_branch_id !== null
            && (branch.fork_mes_id === null || branch.fork_mes_id === undefined || safeMesId <= branch.fork_mes_id)) {
            this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
        }

        if (explicitNewActive === null) {
            const curSwipeRow = this._stmts.getBranchSwipeAt.get(cleanBranchId, safeMesId);
            const curSw = curSwipeRow ? curSwipeRow.active_swipe_id : 0;
            if (curSw > safeDeletedSwipeId) {
                resolvedNewActive = curSw - 1;
            } else if (curSw === safeDeletedSwipeId) {
                resolvedNewActive = Math.max(0, curSw - 1);
            } else {
                resolvedNewActive = curSw;
            }
        }

        // Delete deleted swipe across all 5 swipe-indexed tables.
        this._stmts.deleteEpistemicsAtTurnSwipe.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.deleteSupersessionsAtTurnSwipe.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.deleteThreadEventsAtTurnSwipe.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.deleteEdgesAtTurnSwipe.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.deleteExtractionLogAtTurnSwipe.run(cleanBranchId, safeMesId, safeDeletedSwipeId);

        // Bijectively shift swipe_id > deletedSwipeId down by -1 across all 5 swipe-indexed tables.
        this._stmts.shiftEdgesSwipePass1.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.shiftEdgesSwipePass2.run(cleanBranchId, safeMesId);
        this._stmts.shiftSupersessionsSwipePass1.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.shiftSupersessionsSwipePass2.run(cleanBranchId, safeMesId);
        this._stmts.shiftEpistemicsSwipePass1.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.shiftEpistemicsSwipePass2.run(cleanBranchId, safeMesId);
        this._stmts.shiftThreadEventsSwipePass1.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.shiftThreadEventsSwipePass2.run(cleanBranchId, safeMesId);
        this._stmts.shiftExtractionLogSwipePass1.run(cleanBranchId, safeMesId, safeDeletedSwipeId);
        this._stmts.shiftExtractionLogSwipePass2.run(cleanBranchId, safeMesId);

        // H4: Keep branch_messages accurate when swipes[0] changes (deletedSwipeId === 0) or hashes are supplied.
        if (hasHashesArray || cleanSingleHash) {
            this._syncBranchMessagesInputTx(cleanBranchId, {
                messageHashes: hasHashesArray ? messageHashes : null,
                mesId: safeMesId,
                messageHash: cleanSingleHash || null,
                now,
            });
        } else if (safeDeletedSwipeId === 0) {
            this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
        }

        this._stmts.upsertSwipe.run(cleanBranchId, safeMesId, resolvedNewActive, now);
        this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
    });

    this._markMutated();
    return {
        branchId: cleanBranchId,
        mesId: safeMesId,
        deletedSwipeId: safeDeletedSwipeId,
        newActiveSwipeId: resolvedNewActive,
        latencyMs: performance.now() - t0,
    };
}

/**
 * Ultra-fast (<0.5ms) transactional swipe switch for a single message on a branch (L1 + L11 + H5).
 * CoW-protects forked children when changing a parent swipe `<= child.fork_mes_id`, and never
 * deletes edges from previous swipes so swiping back resurrects prior state instantaneously!
 */
export function setActiveSwipeImpl({
    branchId,
    mesId,
    swipeId,
    messageHash = null,
    messageHashes = null,
} = {}) {
    this._assertWritable('setActiveSwipe');
    const t0 = performance.now();
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        throw new Error('setActiveSwipe requires a non-empty branchId.');
    }
    const safeMesId = toIntOrNull(mesId);
    const safeSwipeId = toIntOrNull(swipeId);
    if (safeMesId === null || safeMesId < 0) {
        throw new Error('setActiveSwipe requires a non-negative integer mesId.');
    }
    if (safeSwipeId === null || safeSwipeId < 0) {
        throw new Error('setActiveSwipe requires a non-negative integer swipeId.');
    }
    const hasHashesArray = Array.isArray(messageHashes) && messageHashes.length > 0;
    const cleanSingleHash = typeof messageHash === 'string' ? messageHash.trim() : '';

    const now = Date.now();
    let existed = false;
    let cowCount = 0;
    this._runInTransaction(() => {
        const existing = this._stmts.getBranch.get(cleanBranchId);
        existed = Boolean(existing);
        if (!existing) {
            this._stmts.ensureBranchIgnore.run(cleanBranchId, safeMesId, 0, now, now);
        } else {
            const curSw = this._getEffectiveSwipeAt(existing, safeMesId);
            if (curSw !== safeSwipeId) {
                cowCount = this._copyOnWriteForkedChildrenTx(cleanBranchId, safeMesId);
            }
        }
        this._stmts.upsertSwipe.run(cleanBranchId, safeMesId, safeSwipeId, now);
        if (hasHashesArray || cleanSingleHash) {
            cowCount += this._syncBranchMessagesInputTx(cleanBranchId, {
                messageHashes: hasHashesArray ? messageHashes : null,
                mesId: safeMesId,
                messageHash: cleanSingleHash || null,
                now,
            });
        }
    });
    this._markMutated({ swipeOnly: existed && cowCount === 0 });

    return {
        branchId: cleanBranchId,
        mesId: safeMesId,
        swipeId: safeSwipeId,
        latencyMs: performance.now() - t0,
    };
}

/**
 * Ultra-fast (<0.5ms) rewind/truncation when messages >= newHeadMesId + 1 are deleted in ST.
 * Clamps `current_tick` (H12), clamps child `fork_mes_id` ONLY on destructive `pruneBeyondHead: true` (M2),
 * and CoW-protects forked children when `pruneBeyondHead: true` (H6).
 */
export function rewindToMessageImpl({ branchId, headMesId, currentTick = null, pruneBeyondHead = false } = {}) {
    this._assertWritable('rewindToMessage');
    const t0 = performance.now();
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) {
        throw new Error('rewindToMessage requires a non-empty branchId.');
    }
    const safeHead = toIntOrNull(headMesId);
    if (safeHead === null || safeHead < -1) {
        throw new Error('rewindToMessage requires an integer headMesId >= -1.');
    }
    const explicitTick = toIntOrNull(currentTick);
    const isPrune = pruneBeyondHead === true;

    const now = Date.now();
    let resolvedTick = explicitTick !== null ? Math.max(0, explicitTick) : Math.max(0, safeHead);

    let branchExisted = false;
    this._runInTransaction(() => {
        const existing = this._stmts.getBranch.get(cleanBranchId);
        if (!existing) {
            this._stmts.insertBranch.run(
                cleanBranchId,
                '',
                '',
                null,
                null,
                safeHead,
                resolvedTick,
                now,
                now,
                '',
                '',
                0,
            );
            return;
        }
        branchExisted = true;

        let branchRow = existing;
        let resolvedFork = branchRow.fork_mes_id ?? null;
        if (isPrune) {
            this._copyOnWriteForkedChildrenTx(cleanBranchId, safeHead + 1);
            this._pruneBranchBeyondHeadTx(cleanBranchId, safeHead);
            branchRow = this._stmts.getBranch.get(cleanBranchId);
            resolvedFork = branchRow.fork_mes_id ?? null;
            if (branchRow.parent_branch_id !== null && resolvedFork !== null && safeHead < resolvedFork) {
                resolvedFork = safeHead;
            }
        }

        if (explicitTick !== null) {
            resolvedTick = Math.max(0, explicitTick);
        } else if (safeHead < branchRow.head_mes_id) {
            const maxRemainingTick = this._getMaxValidFromTickForBranch(
                { ...branchRow, fork_mes_id: resolvedFork },
                safeHead,
            );
            resolvedTick = Math.min(branchRow.current_tick, Math.max(0, safeHead, maxRemainingTick));
        } else if (safeHead > branchRow.head_mes_id) {
            const maxTickUpTo = this._getMaxValidFromTickForBranch(
                { ...branchRow, fork_mes_id: resolvedFork },
                safeHead,
            );
            resolvedTick = Math.max(branchRow.current_tick, maxTickUpTo);
        } else {
            resolvedTick = branchRow.current_tick;
        }

        this._stmts.updateBranchHeadTickFork.run(safeHead, resolvedTick, resolvedFork, now, cleanBranchId);
    });
    this._markMutated({ swipeOnly: branchExisted && !isPrune });

    return {
        branchId: cleanBranchId,
        headMesId: safeHead,
        currentTick: resolvedTick,
        latencyMs: performance.now() - t0,
    };
}

/**
 * Walks branch ancestry up to 64 levels (cycle-guarded) and builds the active timeline segments:
 * [{ branchId, minMesId, maxMesId }] + effective swipe map `Map<mesId, swipeId>` (child overrides parent,
 * plus optional ephemeral read-only `activeSwipes` override with ZERO SQLite writes).
 */
export function resolveTimelineImpl(branchId, { headMesId = null, activeSwipes = null } = {}) {
    this._assertOpen();
    const cleanBranchId = String(branchId ?? '').trim();
    const leaf = cleanBranchId ? this._stmts.getBranch.get(cleanBranchId) : null;
    if (!leaf) {
        return {
            branchId: cleanBranchId,
            exists: false,
            headMesId: toIntOrDefault(headMesId, -1),
            currentTick: 0,
            ancestry: [],
            segments: [],
            effectiveSwipes: new Map(),
            hasSwipeOverride: false,
            swipeOverrideEntries: [],
            swipeOverrideKey: '',
            cycleDetected: false,
        };
    }

    const overrideHead = toIntOrNull(headMesId);
    const effectiveHead = overrideHead !== null ? overrideHead : leaf.head_mes_id;

    // Walk upward from leaf to root, guarding against cycles and depth > 64.
    const upward = [];
    const visited = new Set();
    let cur = leaf;
    let cycleDetected = false;

    while (cur && upward.length < MAX_ANCESTRY_DEPTH) {
        if (visited.has(cur.branch_id)) {
            cycleDetected = true;
            break;
        }
        visited.add(cur.branch_id);
        upward.push(cur);

        if (!cur.parent_branch_id) break;
        if (visited.has(cur.parent_branch_id)) {
            cycleDetected = true;
            break;
        }
        const parent = this._stmts.getBranch.get(cur.parent_branch_id);
        if (!parent) break;
        cur = parent;
    }
    if (upward.length >= MAX_ANCESTRY_DEPTH && cur?.parent_branch_id) {
        cycleDetected = true;
    }

    // Compute monotonically bounded maxMesId for each branch from leaf upward.
    const maxByBranch = new Map();
    let runningCap = effectiveHead;
    for (let i = 0; i < upward.length; i++) {
        const node = upward[i];
        maxByBranch.set(node.branch_id, runningCap);
        if (i + 1 < upward.length) {
            const forkAt = node.fork_mes_id !== null && node.fork_mes_id !== undefined
                ? node.fork_mes_id
                : runningCap;
            runningCap = Math.min(runningCap, forkAt);
        }
    }

    // Reverse to chronological root -> ... -> leaf order.
    const rootToLeaf = upward.reverse();
    const segments = [];
    const effectiveSwipes = new Map();

    for (const node of rootToLeaf) {
        const maxMesId = maxByBranch.get(node.branch_id);
        segments.push({
            branchId: node.branch_id,
            minMesId: 0,
            maxMesId,
            forkMesId: node.fork_mes_id ?? null,
        });
        if (maxMesId >= 0) {
            const swipeRows = this._stmts.getBranchSwipesUpTo.all(node.branch_id, maxMesId);
            for (let i = 0; i < swipeRows.length; i++) {
                const sw = swipeRows[i];
                effectiveSwipes.set(sw.mes_id, sw.active_swipe_id);
            }
        }
    }

    // M5: Merge ephemeral read-only activeSwipes override strictly in memory (0 SQLite writes!).
    let hasSwipeOverride = false;
    const swipeOverrideEntries = [];
    let swipeOverrideKey = '';
    if (activeSwipes !== null && activeSwipes !== undefined) {
        const entries = activeSwipes instanceof Map
            ? Array.from(activeSwipes.entries())
            : Object.entries(activeSwipes);
        const diffMap = new Map();
        for (let i = 0; i < entries.length; i++) {
            const mId = toIntOrNull(entries[i][0]);
            const sId = toIntOrNull(entries[i][1]);
            if (mId === null || mId < 0 || sId === null || sId < 0) continue;
            if (effectiveHead >= 0 && mId > effectiveHead) continue;
            const dbSwipe = effectiveSwipes.get(mId) ?? 0;
            effectiveSwipes.set(mId, sId);
            if (sId !== dbSwipe) {
                diffMap.set(mId, sId);
            }
        }
        if (diffMap.size > 0) {
            hasSwipeOverride = true;
            const sorted = Array.from(diffMap.entries()).sort((a, b) => a[0] - b[0]);
            for (let i = 0; i < sorted.length; i++) swipeOverrideEntries.push(sorted[i]);
            swipeOverrideKey = sorted.map(([m, s]) => `${m}:${s}`).join(',');
        }
    }

    return {
        branchId: cleanBranchId,
        exists: true,
        headMesId: effectiveHead,
        currentTick: leaf.current_tick,
        ancestry: rootToLeaf.map(n => n.branch_id),
        segments,
        effectiveSwipes,
        hasSwipeOverride,
        swipeOverrideEntries,
        swipeOverrideKey,
        cycleDetected,
    };
}

export function getEffectiveExtractionLogImpl(branchId, mesId, swipeId) {
    const own = this._stmts.getExtractionLog.get(branchId, mesId, swipeId);
    if (own) return { row: own, inherited: false, ownerBranchId: branchId };
    const branch = this._stmts.getBranch.get(branchId);
    if (!branch || !branch.parent_branch_id) return null;
    const timeline = this.resolveTimeline(branchId);
    if (!timeline.exists) return null;
    // Walk from nearest parent up to root so closer overrides win.
    for (let i = timeline.segments.length - 2; i >= 0; i--) {
        const seg = timeline.segments[i];
        if (mesId > seg.maxMesId) continue;
        const anc = this._stmts.getExtractionLog.get(seg.branchId, mesId, swipeId);
        if (anc) return { row: anc, inherited: true, ownerBranchId: seg.branchId };
    }
    return null;
}

export function hasOwnRowsAtTurnSwipeImpl(branchId, mesId, swipeId) {
    const row = this._stmts.hasAnyTurnStateAtMesSwipe.get(
        branchId, mesId, swipeId,
        branchId, mesId, swipeId,
        branchId, mesId, swipeId,
        branchId, mesId, swipeId,
        branchId, mesId, swipeId,
    );
    return Boolean(row?.has_state);
}

export function hasInheritedRowsAtTurnSwipeImpl(branchId, mesId, swipeId) {
    const timeline = this.resolveTimeline(branchId);
    if (!timeline.exists || timeline.segments.length <= 1) return false;
    for (let i = timeline.segments.length - 2; i >= 0; i--) {
        const seg = timeline.segments[i];
        if (mesId > seg.maxMesId) continue;
        if (this._hasOwnRowsAtTurnSwipe(seg.branchId, mesId, swipeId)) {
            return true;
        }
    }
    return false;
}

/**
 * Checks whether `branchId` already exists in `branches` (zero writes).
 */
export function hasBranchImpl(branchId) {
    this._assertOpen();
    const cleanBranchId = String(branchId ?? '').trim();
    if (!cleanBranchId) return false;
    return Boolean(this._stmts.getBranch.get(cleanBranchId));
}

/**
 * Checks whether `(branchId, mesId, swipeId)` has any existing owned or inherited rows
 * across `edges`, `edge_supersessions`, `edge_epistemics`, `edge_thread_events`, or `extraction_log`.
 */
export function hasTurnStateImpl({ branchId, mesId, swipeId = 0 } = {}) {
    this._assertOpen();
    const cleanBranchId = String(branchId ?? '').trim();
    const safeMesId = toIntOrNull(mesId);
    const safeSwipeId = Math.max(0, toIntOrDefault(swipeId, 0));
    if (!cleanBranchId || safeMesId === null || safeMesId < 0) return false;
    if (!this._stmts.getBranch.get(cleanBranchId)) return false;
    if (this._hasOwnRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId)) {
        return true;
    }
    return this._hasInheritedRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId);
}

/**
 * Checks if (branchId, mesId, swipeId, contentSha256) was already extracted
 * (including inherited ancestor extraction_log for turns <= fork_mes_id).
 */
export function hasExtractionLogImpl({ branchId, mesId, swipeId = 0, contentSha256 = null } = {}) {
    this._assertOpen();
    const cleanBranchId = String(branchId ?? '').trim();
    const safeMesId = toIntOrNull(mesId);
    const safeSwipeId = toIntOrDefault(swipeId, 0);
    if (!cleanBranchId || safeMesId === null) return false;

    const eff = this._getEffectiveExtractionLog(cleanBranchId, safeMesId, safeSwipeId);
    if (!eff || eff.row.status !== 'ok') return false;
    if (contentSha256 !== null && contentSha256 !== undefined && String(contentSha256).trim() !== '') {
        return eff.row.content_sha256 === String(contentSha256).trim();
    }
    return true;
}

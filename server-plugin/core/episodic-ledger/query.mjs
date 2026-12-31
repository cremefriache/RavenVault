/**
 * RavenVault Episodic Ledger query engine, timeline summaries, narrative clock, and director exclusions.
 */
import { performance } from 'node:perf_hooks';
import {
    decodeVectorBlobToInt8,
    dotFloat32Int8,
    inspectVectorBlobHeader,
} from '../embedder.mjs';
import { estimateTokens, normalizeLookupKey } from '../markdown-parser.mjs';
import { DEFAULT_NARRATIVE_CLOCK, maxNarrativeClock } from '../temporal-anchor.mjs';
import {
    CJK_SCRIPT_RE,
    clamp,
    clampTextToTokenBudget,
    computeDefaultSalience,
    CROSS_TURN_FOLLOWUP_RE,
    EPSILON_FTS_FLOOR,
    escapeStMacros,
    fastNfc,
    HOLDER_HONORIFIC_STOPWORDS,
    isUnresolvedThreadRow,
    MAX_EXTRACTED_MES_IDS,
    NON_ASCII_RE,
    normalizeEdgeOrigin,
    padToBucket,
    toIntOrDefault,
    toIntOrNull,
    TRUTH_EPISTEMIC_STATES,
} from './constants.mjs';
import {
    buildFtsPhraseFromEntityKey,
    computeEntityIdfScale,
    countWeightedColumnTfForExpr,
    evaluateEdgeEpistemicGate,
    extractSearchTerms,
    hasPresentOnlyFalseBeliefInScene,
    hydrateEdgeRow,
    hydrateEpistemicRow,
    isKnowerTermInText,
    resolveHolderEffectiveEpistemic,
    scoreTextOverlap,
} from './epistemic.mjs';

const EMPTY_KEY_SET = new Set();

const EPISODIC_DENSE_MIN_CAL = 0.26;
const EPISODIC_DENSE_BOOST_WEIGHT = 0.80;
const MAX_EDGE_EMB_CACHE_ENTRIES = 2;

function getCachedEdgeEmbeddingMatrix(ledger, dataVer, modelId, dim) {
    if (!ledger._hasEdgeEmbeddingsTable || !ledger._stmts.getEdgeEmbeddingsByModelDim) return null;
    const key = `${dataVer}:${ledger._segmentMutationSeq}:${modelId}:${dim}`;
    const cached = ledger._edgeEmbCache.get(key);
    if (cached !== undefined) return cached;
    if (ledger._edgeEmbCache.size >= MAX_EDGE_EMB_CACHE_ENTRIES) {
        ledger._edgeEmbCache.clear();
    }
    const rows = ledger._stmts.getEdgeEmbeddingsByModelDim.all(modelId, dim);
    if (!rows || rows.length === 0) {
        ledger._edgeEmbCache.set(key, null);
        return null;
    }
    const validRows = [];
    for (let i = 0; i < rows.length; i++) {
        const hdr = inspectVectorBlobHeader(rows[i].embedding_i8);
        if (!hdr || hdr.dim !== dim) continue;
        validRows.push(rows[i]);
    }
    if (validRows.length === 0) {
        ledger._edgeEmbCache.set(key, null);
        return null;
    }
    const count = validRows.length;
    const matrixInt8 = new Int8Array(count * dim);
    const scales = new Float32Array(count);
    const edgeIds = new Array(count);
    const branchIds = new Array(count);
    const mesIds = new Int32Array(count);
    const swipeIds = new Int32Array(count);
    const validUntils = new Array(count);
    const isPinnedFlags = new Uint8Array(count);
    let writeIdx = 0;
    for (let i = 0; i < count; i++) {
        const r = validRows[i];
        const dec = decodeVectorBlobToInt8(r.embedding_i8, matrixInt8, writeIdx * dim);
        if (!dec || dec.dim !== dim) continue;
        edgeIds[writeIdx] = r.edge_id;
        scales[writeIdx] = dec.scale;
        branchIds[writeIdx] = r.branch_id;
        mesIds[writeIdx] = r.source_mes_id;
        swipeIds[writeIdx] = r.source_swipe_id;
        validUntils[writeIdx] = r.valid_until_tick;
        isPinnedFlags[writeIdx] = r.is_pinned ? 1 : 0;
        writeIdx += 1;
    }
    const entry = writeIdx > 0
        ? {
            count: writeIdx,
            dim,
            matrixInt8,
            scales,
            edgeIds,
            branchIds,
            mesIds,
            swipeIds,
            validUntils,
            isPinnedFlags,
        }
        : null;
    ledger._edgeEmbCache.set(key, entry);
    return entry;
}

// Domain-general linguistic triggers for retrospective / mixed historical recall ONLY.
// Zero security or epistemic reliance (all access checks run independently).
// CJK alternations live outside ASCII `\b...\b` boundaries.
const RETROSPECTIVE_ENGLISH_RE = /\b(?:originally|initially|formerly|previously|starting\s+(?:balance|amount|deposit|value|state|status|position)|used\s+to|at\s+first|back\s+(?:when|in|during|at|on)|thinking\s+back|earlier|prior\s+(?:state|version|balance|value|status|owner|holder|role|story|event)|previous(?:ly)?\s+(?:balance|value|status|owner|holder|role|story|version|one|item)|very\s+first|first\s+(?:morning|day|time|established|founded|deposited|created|started|given|handed|got|carried|held|used|told|said|happened)|(?:complete|full)\s+(?:[\w'-]+\s+){0,4}history|chronological(?:\s+order)?|replaced\s+(?:my|the|our|his|her)|what\s+(?:was|were)\s+the\s+(?:old|original|initial|previous|former|prior|first)|predecessor|once\s+held)\b/i;
const RETROSPECTIVE_CJK_RE = /以前|之前|原本|原来|最初|曾经|原先|以前は|元々|かつて|예전|원래|처음|이전/;
const CURRENT_STATE_ENGLISH_RE = /\b(?:right\s+now|currently|presently|at\s+the\s+moment|as\s+of\s+today|current\s+(?:status|state|condition|balance|job|post|standing|role|location|owner|value)|is\s+(?:my|he|she|it|the\s+\w+)\s+still|still\s+(?:active|open|in\s+effect|holding|working|standing|missing|lost)|today\s*:|\btoday\b\s*—)/i;
const CURRENT_STATE_CJK_RE = /现在|如今|目前|当下|現在|현재|지금/;

function classifyHistoricalQueryIntent(queryText) {
    const q = String(queryText ?? '');
    if (!q) return 'none';
    const hasRetro = RETROSPECTIVE_ENGLISH_RE.test(q) || RETROSPECTIVE_CJK_RE.test(q);
    if (!hasRetro) return 'none';
    const hasCurrent = CURRENT_STATE_ENGLISH_RE.test(q) || CURRENT_STATE_CJK_RE.test(q);
    return hasCurrent ? 'mixed' : 'retrospective';
}

function hasWholeTokenQueryOverlap(text, terms) {
    if (!text || !Array.isArray(terms) || terms.length === 0) return false;
    const norm = fastNfc(text).toLowerCase();
    const isAscii = !NON_ASCII_RE.test(norm);
    const tokens = (isAscii ? norm.match(/[a-z0-9]+/g) : norm.match(/[\p{L}\p{N}]+/gu)) ?? [];
    const tokenSet = new Set(tokens);
    for (let i = 0; i < terms.length; i++) {
        const term = String(terms[i] ?? '').toLowerCase();
        if (!term) continue;
        if (CJK_SCRIPT_RE.test(term)) {
            if (term.length >= 2 && norm.includes(term)) return true;
        } else if (term.includes(' ')) {
            const parts = term.split(/\s+/).filter(Boolean);
            if (parts.length > 0 && parts.length <= tokens.length) {
                for (let j = 0; j <= tokens.length - parts.length; j++) {
                    let allMatch = true;
                    for (let k = 0; k < parts.length; k++) {
                        if (tokens[j + k] !== parts[k]) {
                            allMatch = false;
                            break;
                        }
                    }
                    if (allMatch) return true;
                }
            }
        } else if (tokenSet.has(term)) {
            return true;
        }
    }
    return false;
}

function formatHistoricalSupersededLine(row, sup, gate, {
    characterMode,
    presentKeys,
    knowerNorm,
    knowerMatchCache,
    branchDepthById,
}) {
    if (gate.isFalseBeliefOnly) {
        const pb = gate.primaryBelief;
        const believed = typeof pb?.believedFactText === 'string' ? pb.believedFactText.trim() : '';
        if (!believed) return '';
        // Omit supersession turn/reason on false_belief-only views so hidden truth timing/reason never leaks.
        const src = pb.sourceEntityRaw ? ` — Told by ${pb.sourceEntityRaw}` : '';
        const prefix = characterMode === 'world_narrator'
            ? `[HISTORICAL Belief held by ${pb.holderRaw}${src}]: `
            : `[HISTORICAL Belief${src}] `;
        return `- ${prefix}${believed}`;
    }

    const reason = String(sup?.reason ?? 'superseded').trim().toLowerCase() || 'superseded';
    const tags = [`HISTORICAL | ${reason} at m${sup.source_mes_id}, NOT current state | from m${row.source_mes_id}`];
    let trueKnowers = [];
    let falseBelievers = [];

    if (characterMode === 'world_narrator' && (row.visibility !== 'public' || gate.hasFalseBelief)) {
        // Resolve each holder's effective epistemic state (prevents duplicate holder entries
        // when a holder upgraded from false_belief to direct_witness/present_in_scene/told_by).
        const byHolder = new Map();
        const eps = gate.sanitizedEpistemics ?? [];
        for (let i = 0; i < eps.length; i++) {
            const ep = eps[i];
            if (!ep?.holderKey) continue;
            let list = byHolder.get(ep.holderKey);
            if (!list) {
                list = [ep];
                byHolder.set(ep.holderKey, list);
            } else {
                list.push(ep);
            }
        }
        for (const list of byHolder.values()) {
            const eff = list.length === 1 ? list[0] : resolveHolderEffectiveEpistemic(list, branchDepthById);
            if (!eff) continue;
            if (eff.epistemicState === 'false_belief') {
                falseBelievers.push(eff);
            } else if (TRUTH_EPISTEMIC_STATES.has(eff.epistemicState)) {
                trueKnowers.push(eff);
            }
        }
    }

    if (characterMode === 'world_narrator' && row.visibility !== 'public') {
        const knownNames = trueKnowers.map(h => h.holderRaw).join(', ');
        const unawarePart = falseBelievers.length > 0
            ? `; Unaware/False belief: ${falseBelievers.map(h => h.holderRaw).join(', ')}`
            : '';
        const scopeLabel = row.visibility === 'scene_local'
            ? 'Scene-Local — Witnessed by:'
            : 'Secret — Known ONLY by:';
        tags.push(`${scopeLabel} ${knownNames}${unawarePart}`);
    }

    let rendered = `- [${tags.join(' | ')}] ${row.fact_text}`;

    // Build present false_belief annotations directly from resolved holders (parity with
    // evaluateEdgeEpistemicGate, zero fragile `indexOf(row.fact_text)` slicing).
    if (characterMode === 'world_narrator' && gate.hasFalseBelief && falseBelievers.length > 0) {
        const checkTerm = term => {
            if (!knowerNorm || !term) return false;
            if (!knowerMatchCache) return isKnowerTermInText(term, knowerNorm);
            let hit = knowerMatchCache.get(term);
            if (hit === undefined) {
                hit = isKnowerTermInText(term, knowerNorm);
                knowerMatchCache.set(term, hit);
            }
            return hit;
        };
        const presentFb = falseBelievers.filter(fb =>
            (fb.holderKey && presentKeys && presentKeys.has(fb.holderKey))
            || checkTerm(fb.holderRaw)
            || (fb.holderKey && fb.holderKey !== fb.holderRaw.toLowerCase() && checkTerm(fb.holderKey)),
        );
        if (presentFb.length > 0) {
            if (row.visibility !== 'public') {
                const annotations = presentFb.map(fb => {
                    const src = fb.sourceEntityRaw ? ` — Told by ${fb.sourceEntityRaw}` : '';
                    return `False Belief held by ${fb.holderRaw}${src}: ${fb.believedFactText}`;
                });
                rendered += ` (${annotations.join('; ')})`;
            } else {
                const annotations = presentFb.map(fb => {
                    const src = fb.sourceEntityRaw ? ` — Told by ${fb.sourceEntityRaw}` : '';
                    return `[False Belief held by ${fb.holderRaw}${src}: ${fb.believedFactText}]`;
                });
                rendered += ` ${annotations.join(' ')}`;
            }
        }
    }
    return rendered;
}

function hasRowidInSortedArray(arr, targetRowid) {
    let lo = 0;
    let hi = arr.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = arr[mid];
        if (v === targetRowid) return true;
        if (v < targetRowid) lo = mid + 1;
        else hi = mid - 1;
    }
    return false;
}

function computeVisibleBm25ForRow(rawRow, matchedTermSpecs) {
    const charLen = (rawRow.subject_raw?.length ?? 0)
        + (rawRow.predicate?.length ?? 0)
        + (rawRow.object_raw?.length ?? 0)
        + (rawRow.fact_text?.length ?? 0)
        + (rawRow.story_time_label?.length ?? 0)
        + (rawRow.event_time_label?.length ?? 0)
        + (rawRow.arc_id?.length ?? 0);
    const dl = Math.max(1, charLen / 5.5);
    const normDenomBase = 1.2 * (1 - 0.75 + 0.75 * (dl / 14));
    let total = 0;
    for (let i = 0; i < matchedTermSpecs.length; i++) {
        const spec = matchedTermSpecs[i];
        const wTf = countWeightedColumnTfForExpr(
            rawRow,
            spec.cleanPhrase,
            spec.phraseTokens,
            spec.isCjkPhrase,
        );
        total += spec.visIdf * ((wTf * 2.2) / (wTf + normDenomBase));
    }
    return total;
}

function hasPresentOnlyFalseBelief(eps, presentKeys, branchDepthById) {
    if (!eps || eps.length === 0 || !presentKeys || presentKeys.size === 0) return false;
    const byPresentHolder = new Map();
    for (let i = 0; i < eps.length; i++) {
        const ep = eps[i];
        if (!ep.holderKey || !presentKeys.has(ep.holderKey)) continue;
        let list = byPresentHolder.get(ep.holderKey);
        if (!list) {
            list = [ep];
            byPresentHolder.set(ep.holderKey, list);
        } else {
            list.push(ep);
        }
    }
    if (byPresentHolder.size === 0) return false;
    let presentFalseBelievers = 0;
    let presentTrueKnowers = 0;
    for (const list of byPresentHolder.values()) {
        const eff = list.length === 1 ? list[0] : resolveHolderEffectiveEpistemic(list, branchDepthById);
        if (!eff) continue;
        if (eff.epistemicState === 'false_belief') {
            presentFalseBelievers += 1;
        } else if (TRUTH_EPISTEMIC_STATES.has(eff.epistemicState)) {
            presentTrueKnowers += 1;
        }
    }
    return presentFalseBelievers > 0 && presentTrueKnowers === 0;
}

export function hasPinnedTimelineEdgesImpl(timeline) {
    if (!this._hasEdgePinnedCol || !timeline?.exists || !Array.isArray(timeline.segments)) return false;
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (this._stmts.hasPinnedEdgeOnBranch?.get(seg.branchId)) return true;
    }
    return false;
}

export function isRowOnTimelineImpl(branchId, mesId, swipeId, segmentByBranchId, effectiveSwipes, isPinned = false) {
    const seg = segmentByBranchId.get(branchId);
    if (!seg) return false;
    if (isPinned) {
        return mesId === 0 && swipeId === 0;
    }
    if (mesId < seg.minMesId || mesId > seg.maxMesId) return false;
    const expectedSwipe = effectiveSwipes.get(mesId) ?? 0;
    return swipeId === expectedSwipe;
}

export function loadActiveEpistemicsMapForEdgeIdsImpl(
    edgeIds,
    timeline,
    segmentByBranchId,
    holderKeys = null,
    knownEdgeById = null,
) {
    const map = new Map();
    if (!edgeIds || edgeIds.length === 0 || timeline.segments.length === 0) return map;

    const filterHolders = Array.isArray(holderKeys) && holderKeys.length > 0 ? holderKeys : null;
    const holderPh = filterHolders ? filterHolders.map(() => '?').join(',') : '';
    const hasKnownEdgeMap = knownEdgeById instanceof Map;

    const chunkSize = 400;
    for (let offset = 0; offset < edgeIds.length; offset += chunkSize) {
        const chunk = padToBucket(edgeIds.slice(offset, offset + chunkSize));
        const placeholders = chunk.map(() => '?').join(',');
        const rows = (this._hasEdgePinnedCol && !hasKnownEdgeMap)
            ? (filterHolders
                ? this._getCachedStmt(
                    `SELECT ee.*, COALESCE(e.is_pinned, 0) AS _edge_is_pinned `
                    + `FROM edge_epistemics ee LEFT JOIN edges e ON e.edge_id = ee.edge_id `
                    + `WHERE ee.edge_id IN (${placeholders}) AND ee.holder_key IN (${holderPh})`,
                ).all(...chunk, ...filterHolders)
                : this._getCachedStmt(
                    `SELECT ee.*, COALESCE(e.is_pinned, 0) AS _edge_is_pinned `
                    + `FROM edge_epistemics ee LEFT JOIN edges e ON e.edge_id = ee.edge_id `
                    + `WHERE ee.edge_id IN (${placeholders})`,
                ).all(...chunk))
            : (filterHolders
                ? this._getCachedStmt(
                    `SELECT *, 0 AS _edge_is_pinned FROM edge_epistemics WHERE edge_id IN (${placeholders}) AND holder_key IN (${holderPh})`,
                ).all(...chunk, ...filterHolders)
                : this._getCachedStmt(
                    `SELECT *, 0 AS _edge_is_pinned FROM edge_epistemics WHERE edge_id IN (${placeholders})`,
                ).all(...chunk));
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const edgePinned = hasKnownEdgeMap
                ? Boolean(knownEdgeById.get(r.edge_id)?.is_pinned)
                : Boolean(r._edge_is_pinned);
            const isPinnedEp = edgePinned && r.acquired_mes_id === 0 && r.acquired_swipe_id === 0;
            if (!this._isRowOnTimeline(
                r.branch_id,
                r.acquired_mes_id,
                r.acquired_swipe_id,
                segmentByBranchId,
                timeline.effectiveSwipes,
                isPinnedEp,
                timeline.branchId,
            )) {
                continue;
            }
            let list = map.get(r.edge_id);
            if (!list) {
                list = [];
                map.set(r.edge_id, list);
            }
            list.push(hydrateEpistemicRow(r));
        }
    }
    return map;
}

export function collectTimelineEdgesAndSupersessionsImpl(timeline) {
    const segmentByBranchId = new Map();
    for (const seg of timeline.segments) {
        segmentByBranchId.set(seg.branchId, seg);
    }

    const timelineEdges = [];
    const timelineEdgeIdSet = new Set();
    const activeSupersessions = new Map();
    const activeEpistemics = new Map();
    const activeThreadEvents = [];

    for (let segIdx = 0; segIdx < timeline.segments.length; segIdx++) {
        const seg = timeline.segments[segIdx];
        if (seg.maxMesId < 0) {
            if (this._hasEdgePinnedCol) {
                const pinnedEdges = this._stmts.getPinnedEdgesOnBranch.all(seg.branchId);
                for (let i = 0; i < pinnedEdges.length; i++) {
                    const r = pinnedEdges[i];
                    timelineEdges.push(r);
                    timelineEdgeIdSet.add(r.edge_id);
                }
                const pinnedEps = this._stmts.getPinnedEpistemicsOnBranch.all(seg.branchId);
                for (let i = 0; i < pinnedEps.length; i++) {
                    const ep = pinnedEps[i];
                    let list = activeEpistemics.get(ep.edge_id);
                    if (!list) {
                        list = [];
                        activeEpistemics.set(ep.edge_id, list);
                    }
                    list.push(hydrateEpistemicRow(ep));
                }
            }
            continue;
        }

        const edgeRows = this._stmts.getEdgesInSegment.all(seg.branchId, seg.maxMesId);
        for (let i = 0; i < edgeRows.length; i++) {
            const r = edgeRows[i];
            const expectedSwipe = timeline.effectiveSwipes.get(r.source_mes_id) ?? 0;
            if (Boolean(r.is_pinned) || r.source_swipe_id === expectedSwipe) {
                timelineEdges.push(r);
                timelineEdgeIdSet.add(r.edge_id);
            }
        }

        const supRows = this._stmts.getSupersessionsInSegment.all(seg.branchId, seg.maxMesId);
        for (let i = 0; i < supRows.length; i++) {
            const s = supRows[i];
            const expectedSwipe = timeline.effectiveSwipes.get(s.source_mes_id) ?? 0;
            if (s.source_swipe_id !== expectedSwipe) continue;
            const prev = activeSupersessions.get(s.superseded_edge_id);
            if (
                !prev
                || s.superseded_at_tick > prev.superseded_at_tick
                || (s.superseded_at_tick === prev.superseded_at_tick && s.source_mes_id >= prev.source_mes_id)
            ) {
                activeSupersessions.set(s.superseded_edge_id, s);
            }
        }

        const epRows = this._stmts.getEpistemicsInSegment.all(seg.branchId, seg.maxMesId);
        for (let i = 0; i < epRows.length; i++) {
            const ep = epRows[i];
            const isPinnedEp = Boolean(ep._edge_is_pinned) && ep.acquired_mes_id === 0 && ep.acquired_swipe_id === 0;
            const expectedSwipe = timeline.effectiveSwipes.get(ep.acquired_mes_id) ?? 0;
            if (!isPinnedEp && ep.acquired_swipe_id !== expectedSwipe) continue;
            let list = activeEpistemics.get(ep.edge_id);
            if (!list) {
                list = [];
                activeEpistemics.set(ep.edge_id, list);
            }
            list.push(hydrateEpistemicRow(ep));
        }

        const tevRows = this._stmts.getThreadEventsInSegment.all(seg.branchId, seg.maxMesId);
        for (let i = 0; i < tevRows.length; i++) {
            const ev = tevRows[i];
            const expectedSwipe = timeline.effectiveSwipes.get(ev.source_mes_id) ?? 0;
            if (ev.source_swipe_id === expectedSwipe) {
                activeThreadEvents.push({ ev, lineageDepth: segIdx });
            }
        }
    }

    // C6 + L9: Fold append-only edge_thread_events in strict causal order
    // (source_mes_id ASC, lineageDepth ASC, created_at ASC, rowid ASC, event_id ASC)
    // so an earlier-turn child event never overrides a later-turn inherited parent event!
    if (activeThreadEvents.length > 0) {
        if (timeline.segments.length > 1 && activeThreadEvents.length > 1) {
            activeThreadEvents.sort((a, b) =>
                (a.ev.source_mes_id - b.ev.source_mes_id)
                || (a.lineageDepth - b.lineageDepth)
                || (a.ev.created_at - b.ev.created_at)
                || ((a.ev._rowid ?? 0) - (b.ev._rowid ?? 0))
                || String(a.ev.event_id).localeCompare(String(b.ev.event_id)),
            );
        }
        const effectiveThreadState = new Map();
        for (let i = 0; i < activeThreadEvents.length; i++) {
            const ev = activeThreadEvents[i].ev;
            let cur = effectiveThreadState.get(ev.target_edge_id);
            if (!cur) {
                cur = {
                    threadStatus: ev.thread_status,
                    causedByEdgeId: null,
                    hasCausedByOverride: false,
                };
                effectiveThreadState.set(ev.target_edge_id, cur);
            } else {
                cur.threadStatus = ev.thread_status;
            }
            if (ev.caused_by_edge_id && timelineEdgeIdSet.has(ev.caused_by_edge_id)) {
                cur.causedByEdgeId = ev.caused_by_edge_id;
                cur.hasCausedByOverride = true;
            }
        }
        for (let i = 0; i < timelineEdges.length; i++) {
            const r = timelineEdges[i];
            const ev = effectiveThreadState.get(r.edge_id);
            if (ev) {
                timelineEdges[i] = {
                    ...r,
                    thread_status: ev.threadStatus,
                    caused_by_edge_id: ev.hasCausedByOverride ? ev.causedByEdgeId : r.caused_by_edge_id,
                };
            }
        }
    }

    // M11: Deterministic rowid ASC tie-breaking before edge_id.
    timelineEdges.sort((a, b) =>
        (a.valid_from_tick - b.valid_from_tick)
        || (a.source_mes_id - b.source_mes_id)
        || (a.created_at - b.created_at)
        || ((a._rowid ?? 0) - (b._rowid ?? 0))
        || a.edge_id.localeCompare(b.edge_id),
    );

    return { segmentByBranchId, timelineEdges, activeSupersessions, activeEpistemics };
}

export function getFtsCountForExprImpl(dataVer, expr) {
    const mapKey = `${dataVer}:${this._segmentMutationSeq}:ftsCounts`;
    let countMap = this._segmentMetaCache.get(mapKey);
    if (!countMap) {
        if (this._segmentMetaCache.size >= 64) {
            this._segmentMetaCache.clear();
        }
        countMap = new Map();
        this._segmentMetaCache.set(mapKey, countMap);
    }
    let cnt = countMap.get(expr);
    if (cnt !== undefined) return cnt;
    try {
        cnt = this._stmts.ftsCountByTerm.get(expr)?.cnt ?? 0;
    } catch {
        cnt = -1;
    }
    if (countMap.size >= 256) countMap.clear();
    countMap.set(expr, cnt);
    return cnt;
}

export function getFtsRowidsForExprImpl(dataVer, expr) {
    const mapKey = `${dataVer}:${this._segmentMutationSeq}:ftsRowids`;
    let termMap = this._segmentMetaCache.get(mapKey);
    if (!termMap) {
        if (this._segmentMetaCache.size >= 64) {
            this._segmentMetaCache.clear();
        }
        termMap = new Map();
        this._segmentMetaCache.set(mapKey, termMap);
    }
    let arr = termMap.get(expr);
    if (arr !== undefined) return arr;
    try {
        const rows = this._stmts.ftsRowidsByTerm.all(expr);
        arr = new Float64Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
            arr[i] = rows[i].rowid;
        }
    } catch {
        arr = null;
    }
    if (termMap.size >= 256) termMap.clear();
    termMap.set(expr, arr);
    return arr;
}

export function getSegmentExpiryBucketImpl(dataVer, seg, effectiveTick) {
    const expKey = `${dataVer}:${this._segmentMutationSeq}:expTicks:${seg.branchId}:${seg.maxMesId}`;
    let ticks = this._segmentMetaCache.get(expKey);
    if (!ticks) {
        if (this._segmentMetaCache.size >= 64) {
            this._segmentMetaCache.clear();
        }
        const rows = this._stmts.getSegmentExpiryTicks.all(seg.branchId, seg.maxMesId);
        ticks = rows.length > 0 ? rows.map(r => r.valid_until_tick) : [];
        this._segmentMetaCache.set(expKey, ticks);
    }
    if (ticks.length === 0) return '0';
    let expiredCount = 0;
    for (let i = 0; i < ticks.length; i++) {
        if (ticks[i] <= effectiveTick) expiredCount += 1;
        else break;
    }
    return String(expiredCount);
}

export function getSegmentRestrictedHoldersImpl(dataVer, seg) {
    const key = `${dataVer}:${this._segmentMutationSeq}:resHolders:${seg.branchId}:${seg.maxMesId}`;
    let holders = this._segmentMetaCache.get(key);
    if (!holders) {
        if (this._segmentMetaCache.size >= 64) {
            this._segmentMetaCache.clear();
        }
        holders = this._stmts.getRestrictedTruthHoldersInSegment.all(seg.branchId, seg.maxMesId);
        this._segmentMetaCache.set(key, holders);
    }
    return holders;
}

export function getSegmentMetaImpl(dataVer, seg, effectiveTick, isSingleBranch, expBucket = null) {
    const bucket = expBucket ?? this._getSegmentExpiryBucket(dataVer, seg, effectiveTick);
    const segKey = `${dataVer}:${this._segmentMutationSeq}:segMeta:${seg.branchId}:${seg.maxMesId}:${bucket}`;
    let meta = this._segmentMetaCache.get(segKey);
    if (!meta) {
        if (this._segmentMetaCache.size >= 64) {
            this._segmentMetaCache.clear();
        }
        meta = {
            swipeZeroCount: this._stmts.countSwipeZeroInSegment.get(seg.branchId, seg.maxMesId)?.cnt ?? 0,
            singleBranchSupRows: null,
            multiBranchSupRows: null,
            expRows: bucket === '0'
                ? []
                : this._stmts.getExpiredInSegment.all(seg.branchId, effectiveTick, seg.maxMesId),
            consRows: this._stmts.getConsolidatedInSegment.all(seg.branchId, seg.maxMesId),
            openRows: this._stmts.getAllOpenThreadsMetaInSegment.all(seg.branchId, seg.maxMesId),
            threadEventsRows: this._stmts.getThreadEventsInSegment.all(seg.branchId, seg.maxMesId),
            fbRows: this._stmts.getFalseBeliefsInSegment.all(seg.branchId, seg.maxMesId),
            recentRows: this._stmts.getRecentEdgeIdsInSegment.all(seg.branchId, seg.maxMesId),
            salientRows: this._stmts.getHighSalienceEdgeIdsInSegment.all(seg.branchId, seg.maxMesId),
            clockEdgeRows: this._stmts.getClockRowsFromEdgesInSegment
                ? this._stmts.getClockRowsFromEdgesInSegment.all(seg.branchId, seg.maxMesId)
                : [],
            clockLogRows: this._stmts.getClockRowsFromLogInSegment
                ? this._stmts.getClockRowsFromLogInSegment.all(seg.branchId, seg.maxMesId)
                : [],
        };
        this._segmentMetaCache.set(segKey, meta);
    }
    if (isSingleBranch && meta.singleBranchSupRows === null) {
        meta.singleBranchSupRows = this._stmts.getSupersessionsSingleBranchExact.all(
            seg.branchId,
            seg.maxMesId,
            seg.branchId,
            seg.maxMesId,
        );
    } else if (!isSingleBranch && meta.multiBranchSupRows === null) {
        meta.multiBranchSupRows = this._stmts.getSupersessionsMetaInSegment.all(seg.branchId, seg.maxMesId);
    }
    return meta;
}

/**
 * Computes exact active/superseded/open-thread counts, effective timeline thread events,
 * active arc IDs, active false-belief holder index, and active recent/salient IDs using O(log N)
 * covering & partial indexes, memoized by `(data_version, mutationSeq, branchId, headMesId, expSig)`.
 */
export function computeTimelineSummaryImpl(timeline, effectiveTick) {
    const dataVer = this._stmts.getDataVersion.get()?.data_version ?? 0;
    const hasOverride = Boolean(timeline.hasSwipeOverride);
    const expBucketByBranch = new Map();
    const expSigParts = [];
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (seg.maxMesId < 0) continue;
        const b = this._getSegmentExpiryBucket(dataVer, seg, effectiveTick);
        expBucketByBranch.set(seg.branchId, b);
        expSigParts.push(b);
    }
    const expSig = expSigParts.join(',');
    const cacheKey = hasOverride
        ? ''
        : `${dataVer}:${this._mutationSeq}:${timeline.branchId}:${timeline.headMesId}:${expSig}`;
    if (!hasOverride) {
        const cached = this._telemetryCache.get(cacheKey);
        if (cached) return cached;
    }

    const branchCountKey = `${dataVer}:${this._segmentMutationSeq}:__branchCount`;
    let branchCount = this._segmentMetaCache.get(branchCountKey);
    if (branchCount === undefined) {
        branchCount = this._stmts.countBranches.get()?.cnt ?? 1;
        this._segmentMetaCache.set(branchCountKey, branchCount);
    }

    const totalEdgesKey = `${dataVer}:${this._segmentMutationSeq}:__totalEdges`;
    let totalGlobalEdges = this._segmentMetaCache.get(totalEdgesKey);
    if (totalGlobalEdges === undefined) {
        totalGlobalEdges = this._stmts.countTotalEdges.get()?.cnt ?? 0;
        this._segmentMetaCache.set(totalEdgesKey, totalGlobalEdges);
    }

    const isSingleBranch = timeline.segments.length === 1;
    const segByBranch = new Map(timeline.segments.map(s => [s.branchId, s]));
    const segMetaByBranch = new Map();
    const pinnedOnlyBranches = new Set();
    for (const seg of timeline.segments) {
        if (seg.maxMesId < 0) {
            if (this._hasEdgePinnedCol && this._stmts.hasPinnedEdgeOnBranch.get(seg.branchId)) {
                const pinnedRows = this._stmts.getPinnedEdgesOnBranch.all(seg.branchId);
                const pinnedEps = this._stmts.getPinnedEpistemicsOnBranch.all(seg.branchId);
                const pinnedById = new Map(pinnedRows.map(r => [r.edge_id, r]));
                const fbRows = [];
                for (let i = 0; i < pinnedEps.length; i++) {
                    const ep = pinnedEps[i];
                    if (ep.epistemic_state !== 'false_belief') continue;
                    const eRow = pinnedById.get(ep.edge_id);
                    if (!eRow) continue;
                    fbRows.push({
                        edge_id: ep.edge_id,
                        holder_key: ep.holder_key,
                        holder_raw: ep.holder_raw,
                        acquired_mes_id: ep.acquired_mes_id,
                        acquired_swipe_id: ep.acquired_swipe_id,
                        e_branch: eRow.branch_id,
                        e_mes: eRow.source_mes_id,
                        e_swipe: eRow.source_swipe_id,
                        e_until: eRow.valid_until_tick,
                        e_is_pinned: 1,
                    });
                }
                pinnedOnlyBranches.add(seg.branchId);
                segMetaByBranch.set(seg.branchId, {
                    swipeZeroCount: pinnedRows.length,
                    singleBranchSupRows: [],
                    multiBranchSupRows: [],
                    expRows: pinnedRows.filter(r => r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick),
                    consRows: pinnedRows.filter(r => r.consolidated_at !== null),
                    openRows: pinnedRows.filter(r =>
                        r.thread_status === 'open'
                        || r.thread_status === 'progressed'
                        || (r.edge_kind === 'plot_thread' && r.thread_status !== 'resolved' && r.thread_status !== 'abandoned')),
                    threadEventsRows: [],
                    fbRows,
                    recentRows: pinnedRows.slice(-64).reverse(),
                    salientRows: pinnedRows.filter(r => r.base_salience >= 0.7).slice(0, 48),
                    clockEdgeRows: [],
                    clockLogRows: [],
                });
            }
            continue;
        }
        segMetaByBranch.set(
            seg.branchId,
            this._getSegmentMeta(dataVer, seg, effectiveTick, isSingleBranch, expBucketByBranch.get(seg.branchId)),
        );
    }

    let totalTimelineEdges = 0;
    let supersededSet;
    let expiredNonSupCount = 0;
    let openThreadCount = 0;
    let consolidatedCount = 0;
    const activeArcIds = new Set();
    const publicOpenThreadIds = [];
    const secretOpenThreadIds = [];
    const activeFalseBeliefByHolder = new Map();
    const activeFalseBeliefEdgeIds = new Set();

    const nonZeroSwipes = [];
    for (const [m, sw] of timeline.effectiveSwipes.entries()) {
        if (sw !== 0) nonZeroSwipes.push([m, sw]);
    }

    // 1. Exact timeline edge count using cached swipe-0 baseline + sparse swipe deltas.
    for (const seg of timeline.segments) {
        const segMeta = segMetaByBranch.get(seg.branchId);
        if (!segMeta) continue;
        totalTimelineEdges += segMeta.swipeZeroCount;
        if (pinnedOnlyBranches.has(seg.branchId)) continue;
        for (let i = 0; i < nonZeroSwipes.length; i++) {
            const [mesId, swipeId] = nonZeroSwipes[i];
            if (mesId > seg.maxMesId) continue;
            const drop0 = this._stmts.countNonPinnedAtMesSwipe.get(seg.branchId, mesId, 0)?.cnt ?? 0;
            const addSw = this._stmts.countAtMesSwipe.get(seg.branchId, mesId, swipeId)?.cnt ?? 0;
            totalTimelineEdges += (addSw - drop0);
        }
    }

    // 2. Exact active superseded edge IDs on timeline (verifying BOTH supersession AND target edge!).
    if (isSingleBranch) {
        const seg = timeline.segments[0];
        supersededSet = new Set();
        if (seg.maxMesId >= 0) {
            const supRows = segMetaByBranch.get(seg.branchId).singleBranchSupRows;
            const swipes = timeline.effectiveSwipes;
            const hasSwipes = swipes.size > 0;
            for (let i = 0; i < supRows.length; i++) {
                const r = supRows[i];
                if (hasSwipes) {
                    if (r.s_swipe !== (swipes.get(r.s_mes) ?? 0)) continue;
                    if (!r.e_is_pinned && r.e_swipe !== (swipes.get(r.e_mes) ?? 0)) continue;
                } else if (r.s_swipe !== 0 || (!r.e_is_pinned && r.e_swipe !== 0)) {
                    continue;
                }
                supersededSet.add(r.edge_id);
            }
        }
    } else {
        const candidateSupIds = new Set();
        for (const seg of timeline.segments) {
            if (seg.maxMesId < 0) continue;
            const supRows = segMetaByBranch.get(seg.branchId).multiBranchSupRows;
            for (let i = 0; i < supRows.length; i++) {
                const s = supRows[i];
                if (s.source_swipe_id === (timeline.effectiveSwipes.get(s.source_mes_id) ?? 0)) {
                    candidateSupIds.add(s.superseded_edge_id);
                }
            }
        }
        supersededSet = new Set();
        if (candidateSupIds.size > 0) {
            const edgeRows = this._getCachedStmt(
                `SELECT edge_id, branch_id, source_mes_id, source_swipe_id`
                + `${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'} `
                + `FROM edges WHERE edge_id IN (SELECT value FROM json_each(?))`,
            ).all(JSON.stringify(Array.from(candidateSupIds)));
            for (let i = 0; i < edgeRows.length; i++) {
                const er = edgeRows[i];
                if (this._isRowOnTimeline(
                    er.branch_id,
                    er.source_mes_id,
                    er.source_swipe_id,
                    segByBranch,
                    timeline.effectiveSwipes,
                    Boolean(er.is_pinned),
                    timeline.branchId,
                )) {
                    supersededSet.add(er.edge_id);
                }
            }
        }
    }

    // 2b. C6 + L9: Fold active timeline edge_thread_events in strict causal order
    //     (source_mes_id ASC, lineageDepth ASC, created_at ASC, rowid ASC, event_id ASC).
    const activeThreadEvents = [];
    const candidateCauseIds = new Set();
    for (let segIdx = 0; segIdx < timeline.segments.length; segIdx++) {
        const seg = timeline.segments[segIdx];
        if (seg.maxMesId < 0) continue;
        const evRows = segMetaByBranch.get(seg.branchId).threadEventsRows;
        for (let i = 0; i < evRows.length; i++) {
            const ev = evRows[i];
            if (ev.source_swipe_id !== (timeline.effectiveSwipes.get(ev.source_mes_id) ?? 0)) continue;
            activeThreadEvents.push({ ev, lineageDepth: segIdx });
            if (ev.caused_by_edge_id) candidateCauseIds.add(ev.caused_by_edge_id);
        }
    }
    if (!isSingleBranch && activeThreadEvents.length > 1) {
        activeThreadEvents.sort((a, b) =>
            (a.ev.source_mes_id - b.ev.source_mes_id)
            || (a.lineageDepth - b.lineageDepth)
            || (a.ev.created_at - b.ev.created_at)
            || ((a.ev._rowid ?? 0) - (b.ev._rowid ?? 0))
            || String(a.ev.event_id).localeCompare(String(b.ev.event_id)),
        );
    }

    let validCauseIdSet = null;
    if (candidateCauseIds.size > 0) {
        validCauseIdSet = new Set();
        const causeRows = this._getCachedStmt(
            `SELECT edge_id, branch_id, source_mes_id, source_swipe_id`
            + `${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'} `
            + `FROM edges WHERE edge_id IN (SELECT value FROM json_each(?))`,
        ).all(JSON.stringify(Array.from(candidateCauseIds)));
        for (let i = 0; i < causeRows.length; i++) {
            const cr = causeRows[i];
            if (this._isRowOnTimeline(
                cr.branch_id,
                cr.source_mes_id,
                cr.source_swipe_id,
                segByBranch,
                timeline.effectiveSwipes,
                Boolean(cr.is_pinned),
                timeline.branchId,
            )) {
                validCauseIdSet.add(cr.edge_id);
            }
        }
    }

    const effectiveThreadStateByEdgeId = new Map();
    for (let i = 0; i < activeThreadEvents.length; i++) {
        const ev = activeThreadEvents[i].ev;
        let cur = effectiveThreadStateByEdgeId.get(ev.target_edge_id);
        if (!cur) {
            cur = {
                threadStatus: ev.thread_status,
                causedByEdgeId: null,
                hasCausedByOverride: false,
            };
            effectiveThreadStateByEdgeId.set(ev.target_edge_id, cur);
        } else {
            cur.threadStatus = ev.thread_status;
        }
        if (ev.caused_by_edge_id && validCauseIdSet && validCauseIdSet.has(ev.caused_by_edge_id)) {
            cur.causedByEdgeId = ev.caused_by_edge_id;
            cur.hasCausedByOverride = true;
        }
    }

    // 3. Exact expired, consolidated, open-thread counts, activeArcIds, & active false-belief index.
    const fbSeenPerHolder = new Map();
    const countedOpenIds = new Set();
    for (const seg of timeline.segments) {
        const segMeta = segMetaByBranch.get(seg.branchId);
        if (!segMeta) continue;

        const expRows = segMeta.expRows;
        for (let i = 0; i < expRows.length; i++) {
            const r = expRows[i];
            if (!r.is_pinned && r.source_swipe_id !== (timeline.effectiveSwipes.get(r.source_mes_id) ?? 0)) continue;
            if (!supersededSet.has(r.edge_id)) expiredNonSupCount += 1;
        }

        const consRows = segMeta.consRows;
        for (let i = 0; i < consRows.length; i++) {
            const r = consRows[i];
            if (Boolean(r.is_pinned) || r.source_swipe_id === (timeline.effectiveSwipes.get(r.source_mes_id) ?? 0)) {
                consolidatedCount += 1;
            }
        }

        const openRows = segMeta.openRows;
        for (let i = 0; i < openRows.length; i++) {
            const r = openRows[i];
            if (!r.is_pinned && r.source_swipe_id !== (timeline.effectiveSwipes.get(r.source_mes_id) ?? 0)) continue;
            if (supersededSet.has(r.edge_id)) continue;
            if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
            const evState = effectiveThreadStateByEdgeId.get(r.edge_id);
            const effStatus = evState ? evState.threadStatus : r.thread_status;
            if (!isUnresolvedThreadRow({ edge_kind: r.edge_kind, thread_status: effStatus })) continue;
            countedOpenIds.add(r.edge_id);
            openThreadCount += 1;
            if (r.visibility !== 'public') {
                secretOpenThreadIds.push(r.edge_id);
            } else {
                publicOpenThreadIds.push(r.edge_id);
            }
            if (r.arc_id) activeArcIds.add(r.arc_id);
        }

        // Active timeline false-belief index (partial index idx_epistemics_false_belief, newest first).
        const fbRows = segMeta.fbRows;
        for (let i = 0; i < fbRows.length; i++) {
            const r = fbRows[i];
            const isPinnedEp = Boolean(r.e_is_pinned) && r.acquired_mes_id === 0 && r.acquired_swipe_id === 0;
            if (!isPinnedEp && r.acquired_swipe_id !== (timeline.effectiveSwipes.get(r.acquired_mes_id) ?? 0)) continue;
            if (supersededSet.has(r.edge_id)) continue;
            if (r.e_until !== null && r.e_until <= effectiveTick) continue;
            if (!this._isRowOnTimeline(
                r.e_branch,
                r.e_mes,
                r.e_swipe,
                segByBranch,
                timeline.effectiveSwipes,
                Boolean(r.e_is_pinned),
                timeline.branchId,
            )) {
                continue;
            }
            let holderEntry = activeFalseBeliefByHolder.get(r.holder_key);
            let seenSet = fbSeenPerHolder.get(r.holder_key);
            if (!holderEntry) {
                holderEntry = { holderRaw: r.holder_raw, edgeIds: [] };
                activeFalseBeliefByHolder.set(r.holder_key, holderEntry);
                seenSet = new Set();
                fbSeenPerHolder.set(r.holder_key, seenSet);
            }
            if (!seenSet.has(r.edge_id)) {
                seenSet.add(r.edge_id);
                holderEntry.edgeIds.push(r.edge_id);
            }
            activeFalseBeliefEdgeIds.add(r.edge_id);
        }
    }

    // Check if any active thread event promoted a non-open edge to 'open' / 'progressed'.
    if (effectiveThreadStateByEdgeId.size > 0) {
        for (const [targetId, evState] of effectiveThreadStateByEdgeId.entries()) {
            if (countedOpenIds.has(targetId) || supersededSet.has(targetId)) continue;
            if (evState.threadStatus !== 'open' && evState.threadStatus !== 'progressed') continue;
            const metaRow = this._stmts.getEdgeMetaById.get(targetId);
            if (!metaRow) continue;
            if (!this._isRowOnTimeline(
                metaRow.branch_id,
                metaRow.source_mes_id,
                metaRow.source_swipe_id,
                segByBranch,
                timeline.effectiveSwipes,
                Boolean(metaRow.is_pinned),
                timeline.branchId,
            )) {
                continue;
            }
            if (metaRow.valid_until_tick !== null && metaRow.valid_until_tick <= effectiveTick) continue;
            countedOpenIds.add(targetId);
            openThreadCount += 1;
            if (metaRow.visibility !== 'public') {
                secretOpenThreadIds.push(targetId);
            } else {
                publicOpenThreadIds.push(targetId);
            }
            if (metaRow.arc_id) activeArcIds.add(metaRow.arc_id);
        }
    }

    // 4. Active recent & high-salience IDs separated by visibility so unauthorized secrets NEVER
    //    starve public recent/salient candidates (L11 & M15 & M7).
    const recentIds = [];
    const publicRecentIds = [];
    const restrictedRecentIds = [];
    const salientIds = [];
    const publicSalientIds = [];
    const restrictedSalientIds = [];
    let supJsonForFallback;
    const getSupJsonForFallback = () => {
        if (supJsonForFallback === undefined) {
            supJsonForFallback = supersededSet.size > 0
                ? JSON.stringify(Array.from(supersededSet))
                : null;
        }
        return supJsonForFallback;
    };

    for (const seg of timeline.segments) {
        const segMeta = segMetaByBranch.get(seg.branchId);
        if (!segMeta) continue;

        const recentRows = segMeta.recentRows;
        let segRecentCount = 0;
        let segPubRecentCount = 0;
        let segResRecentCount = 0;
        const segRecentSeen = new Set();
        const collectRecentRow = r => {
            if (segRecentSeen.has(r.edge_id) || supersededSet.has(r.edge_id)) return;
            if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) return;
            if (!r.is_pinned && r.source_swipe_id !== (timeline.effectiveSwipes.get(r.source_mes_id) ?? 0)) return;
            const isPub = r.visibility === 'public';
            if (isPub && segPubRecentCount < 10) {
                publicRecentIds.push(r.edge_id);
                segPubRecentCount += 1;
                segRecentSeen.add(r.edge_id);
                if (segRecentCount < 10) {
                    recentIds.push(r.edge_id);
                    segRecentCount += 1;
                }
            } else if (!isPub && segResRecentCount < 10) {
                restrictedRecentIds.push(r.edge_id);
                segResRecentCount += 1;
                segRecentSeen.add(r.edge_id);
                if (segRecentCount < 10) {
                    recentIds.push(r.edge_id);
                    segRecentCount += 1;
                }
            }
        };
        for (let i = 0; i < recentRows.length && (segPubRecentCount < 10 || segResRecentCount < 10); i++) {
            collectRecentRow(recentRows[i]);
        }
        // L11 & M7: backfill up to 10 recent public active edges whenever recentRows hit LIMIT 64
        // or unauthorized secrets saturated recentRows.
        if ((segRecentCount < 10 || (segPubRecentCount < 10 && segResRecentCount > 0)) && recentRows.length === 64 && !pinnedOnlyBranches.has(seg.branchId)) {
            const fallbackRows = (isSingleBranch && !hasOverride)
                ? this._stmts.getRecentActiveEdgeIdsFallback.all(seg.branchId, seg.maxMesId, effectiveTick)
                : this._stmts.getEdgesMetaInSegmentDesc.all(seg.branchId, seg.maxMesId);
            for (let i = 0; i < fallbackRows.length && segPubRecentCount < 10; i++) {
                collectRecentRow(fallbackRows[i]);
            }
            if ((segRecentCount < 10 || (segPubRecentCount < 10 && segResRecentCount > 0)) && isSingleBranch && !hasOverride) {
                const deepFallback = this._stmts.getEdgesMetaInSegmentDesc.all(seg.branchId, seg.maxMesId);
                for (let i = 0; i < deepFallback.length && segPubRecentCount < 10; i++) {
                    collectRecentRow(deepFallback[i]);
                }
            }
        }

        const salientRows = segMeta.salientRows;
        let segSalientCount = 0;
        let segPubSalientCount = 0;
        let segResSalientCount = 0;
        const segSalientSeen = new Set();
        const collectSalientRow = r => {
            if (segSalientSeen.has(r.edge_id) || supersededSet.has(r.edge_id)) return;
            if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) return;
            if (!r.is_pinned && r.source_swipe_id !== (timeline.effectiveSwipes.get(r.source_mes_id) ?? 0)) return;
            const isPub = r.visibility === 'public';
            if (isPub && segPubSalientCount < 8) {
                publicSalientIds.push(r.edge_id);
                segPubSalientCount += 1;
                segSalientSeen.add(r.edge_id);
                if (segSalientCount < 8) {
                    salientIds.push(r.edge_id);
                    segSalientCount += 1;
                }
            } else if (!isPub && segResSalientCount < 8) {
                restrictedSalientIds.push(r.edge_id);
                segResSalientCount += 1;
                segSalientSeen.add(r.edge_id);
                if (segSalientCount < 8) {
                    salientIds.push(r.edge_id);
                    segSalientCount += 1;
                }
            }
        };
        for (let i = 0; i < salientRows.length && (segPubSalientCount < 8 || segResSalientCount < 8); i++) {
            collectSalientRow(salientRows[i]);
        }
        // M15 & M7: Starvation-safe high-salience fallback when superseded/inactive/expired or restricted rows saturate top 48.
        if ((segSalientCount < 8 || (segPubSalientCount < 8 && segResSalientCount > 0)) && salientRows.length === 48 && !pinnedOnlyBranches.has(seg.branchId)) {
            const needPublicOnly = segSalientCount >= 8 && segPubSalientCount < 8;
            let fallbackSalientRows;
            if (isSingleBranch && !hasOverride) {
                const sqlParts = [
                    `SELECT e.edge_id, e.source_mes_id, e.source_swipe_id, e.valid_until_tick, e.visibility${this._hasEdgePinnedCol ? ', e.is_pinned' : ', 0 AS is_pinned'}`,
                    `FROM edges e`,
                    `LEFT JOIN active_swipes sw ON sw.branch_id = e.branch_id AND sw.mes_id = e.source_mes_id`,
                    `WHERE e.branch_id = ?`,
                    `  AND e.base_salience >= 0.7`,
                    `  AND e.source_mes_id <= ?`,
                    `  AND (${this._hasEdgePinnedCol ? 'e.is_pinned = 1 OR ' : ''}e.source_swipe_id = COALESCE(sw.active_swipe_id, 0))`,
                    `  AND (e.valid_until_tick IS NULL OR e.valid_until_tick > ?)`,
                ];
                if (needPublicOnly) sqlParts.push(`  AND e.visibility = 'public'`);
                const params = [seg.branchId, seg.maxMesId, effectiveTick];
                const supJson = getSupJsonForFallback();
                if (supJson) {
                    sqlParts.push(`  AND e.edge_id NOT IN (SELECT value FROM json_each(?))`);
                    params.push(supJson);
                }
                sqlParts.push(`ORDER BY e.base_salience DESC, e.source_mes_id DESC LIMIT 24`);
                fallbackSalientRows = this._getCachedStmt(sqlParts.join('\n')).all(...params);
            } else {
                const sqlParts = [
                    `SELECT e.edge_id, e.source_mes_id, e.source_swipe_id, e.valid_until_tick, e.visibility${this._hasEdgePinnedCol ? ', e.is_pinned' : ', 0 AS is_pinned'}`,
                    `FROM edges e`,
                    `WHERE e.branch_id = ?`,
                    `  AND e.base_salience >= 0.7`,
                    `  AND e.source_mes_id <= ?`,
                    `  AND (e.valid_until_tick IS NULL OR e.valid_until_tick > ?)`,
                ];
                if (needPublicOnly) sqlParts.push(`  AND e.visibility = 'public'`);
                const params = [seg.branchId, seg.maxMesId, effectiveTick];
                const supJson = getSupJsonForFallback();
                if (supJson) {
                    sqlParts.push(`  AND e.edge_id NOT IN (SELECT value FROM json_each(?))`);
                    params.push(supJson);
                }
                sqlParts.push(`ORDER BY e.base_salience DESC, e.source_mes_id DESC`);
                fallbackSalientRows = this._getCachedStmt(sqlParts.join('\n')).all(...params);
            }
            for (let i = 0; i < fallbackSalientRows.length && segPubSalientCount < 8; i++) {
                collectSalientRow(fallbackSalientRows[i]);
            }
        }
    }

    const supersededCount = supersededSet.size;
    const activeEdgeCount = Math.max(0, totalTimelineEdges - supersededCount - expiredNonSupCount);
    const currentClock = this._deriveActiveNarrativeClock(timeline, segMetaByBranch);

    const summary = {
        dataVer,
        expSig,
        branchCount,
        totalGlobalEdges,
        activeEdgeCount,
        supersededCount,
        openThreadCount,
        consolidatedCount,
        currentClock,
        activeArcIds,
        supersededSet,
        effectiveThreadStateByEdgeId,
        publicOpenThreadIds,
        secretOpenThreadIds,
        activeFalseBeliefByHolder,
        activeFalseBeliefEdgeIds,
        recentIds,
        publicRecentIds,
        restrictedRecentIds,
        salientIds,
        publicSalientIds,
        restrictedSalientIds,
    };
    if (!hasOverride) {
        if (this._telemetryCache.size >= 64) {
            this._telemetryCache.clear();
        }
        this._telemetryCache.set(cacheKey, summary);
    }
    return summary;
}

/**
 * Starvation-safe SQL-filtered FTS5 fallback invoked ONLY when the fast global FTS5
 * pass saturates its limit with rewound, superseded, sibling-branch, or unauthorized rows (M15).
 */
export function queryFilteredFtsFallbackImpl({
    ftsExpr,
    timeline,
    effectiveTick,
    supersededSet,
    safeMode,
    activeIdentityKeys,
    presentKeys,
    knowerNorm,
    excludeEdgeIds = null,
    limit = 64,
}) {
    const validSegs = timeline.segments.filter(
        s => s.maxMesId >= 0 || (this._hasEdgePinnedCol && Boolean(this._stmts.hasPinnedEdgeOnBranch?.get(s.branchId))),
    );
    if (validSegs.length === 0) return [];

    const hasOverride = Boolean(timeline.hasSwipeOverride && timeline.swipeOverrideEntries?.length > 0);
    const overrideMesJson = hasOverride
        ? JSON.stringify(timeline.swipeOverrideEntries.map(([m]) => m))
        : null;
    const overridePairsJson = hasOverride
        ? JSON.stringify(timeline.swipeOverrideEntries.map(([m, s]) => `${m}:${s}`))
        : null;
    const supJson = supersededSet.size > 0 ? JSON.stringify(Array.from(supersededSet)) : null;
    let excludeJson = null;
    if (excludeEdgeIds instanceof Set) {
        if (excludeEdgeIds.size > 0) excludeJson = JSON.stringify(Array.from(excludeEdgeIds));
    } else if (Array.isArray(excludeEdgeIds) && excludeEdgeIds.length > 0) {
        const cleanedExclude = [];
        const seenExclude = new Set();
        for (let i = 0; i < excludeEdgeIds.length; i++) {
            const rawId = excludeEdgeIds[i];
            if (typeof rawId !== 'string') continue;
            const trimmed = rawId.trim();
            if (!trimmed || seenExclude.has(trimmed)) continue;
            seenExclude.add(trimmed);
            cleanedExclude.push(trimmed);
        }
        if (cleanedExclude.length > 0) excludeJson = JSON.stringify(cleanedExclude);
    }
    const pinnedEdgeOr = this._hasEdgePinnedCol ? 'e.is_pinned = 1 OR ' : '';
    const pinnedEpOr = this._hasEdgePinnedCol
        ? '(e.is_pinned = 1 AND ee.acquired_mes_id = 0 AND ee.acquired_swipe_id = 0) OR '
        : '';

    const appendEdgeScope = (whereParts, params) => {
        if (validSegs.length === 1) {
            const onlySeg = validSegs[0];
            if (onlySeg.maxMesId < 0) {
                whereParts.push(`e.branch_id = ? AND e.is_pinned = 1`);
                params.push(onlySeg.branchId);
            } else if (!hasOverride) {
                whereParts.push(`e.branch_id = ? AND e.source_mes_id <= ? AND (${pinnedEdgeOr}e.source_swipe_id = COALESCE(sw.active_swipe_id, 0))`);
                params.push(onlySeg.branchId, onlySeg.maxMesId);
            } else {
                whereParts.push(
                    `e.branch_id = ? AND e.source_mes_id <= ? AND (${pinnedEdgeOr}(e.source_mes_id NOT IN (SELECT value FROM json_each(?)) AND e.source_swipe_id = COALESCE(sw.active_swipe_id, 0)) OR ((e.source_mes_id || ':' || e.source_swipe_id) IN (SELECT value FROM json_each(?))))`,
                );
                params.push(onlySeg.branchId, onlySeg.maxMesId, overrideMesJson, overridePairsJson);
            }
        } else {
            const segExpr = validSegs.map(s => (s.maxMesId < 0 ? `(e.branch_id = ? AND e.is_pinned = 1)` : `(e.branch_id = ? AND e.source_mes_id <= ?)`)).join(' OR ');
            whereParts.push(`(${segExpr})`);
            for (const s of validSegs) {
                if (s.maxMesId < 0) params.push(s.branchId);
                else params.push(s.branchId, s.maxMesId);
            }
        }
        whereParts.push(`(e.valid_until_tick IS NULL OR e.valid_until_tick > ?)`);
        params.push(effectiveTick);
        if (supJson) {
            whereParts.push(`e.edge_id NOT IN (SELECT value FROM json_each(?))`);
            params.push(supJson);
        }
        if (excludeJson) {
            whereParts.push(`e.edge_id NOT IN (SELECT value FROM json_each(?))`);
            params.push(excludeJson);
        }
    };

    const appendActiveEpistemicExists = (whereParts, params, holdersJson, secretOnly = false) => {
        const prefix = secretOnly ? '' : `e.visibility = 'public' OR `;
        if (validSegs.length === 1) {
            const onlySeg = validSegs[0];
            const segCap = onlySeg.maxMesId < 0 ? 0 : onlySeg.maxMesId;
            if (onlySeg.maxMesId < 0) {
                whereParts.push(
                    `(${prefix}EXISTS (SELECT 1 FROM edge_epistemics ee WHERE ee.edge_id = e.edge_id AND ee.holder_key IN (SELECT value FROM json_each(?)) AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by') AND ee.branch_id = ? AND ee.acquired_mes_id = 0 AND ee.acquired_swipe_id = 0))`,
                );
                params.push(holdersJson, onlySeg.branchId);
            } else if (!hasOverride) {
                whereParts.push(
                    `(${prefix}EXISTS (SELECT 1 FROM edge_epistemics ee WHERE ee.edge_id = e.edge_id AND ee.holder_key IN (SELECT value FROM json_each(?)) AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by') AND ee.branch_id = ? AND ee.acquired_mes_id <= ? AND (${pinnedEpOr}ee.acquired_swipe_id = COALESCE((SELECT sw2.active_swipe_id FROM active_swipes sw2 WHERE sw2.branch_id = ee.branch_id AND sw2.mes_id = ee.acquired_mes_id), 0))))`,
                );
                params.push(holdersJson, onlySeg.branchId, segCap);
            } else {
                whereParts.push(
                    `(${prefix}EXISTS (SELECT 1 FROM edge_epistemics ee WHERE ee.edge_id = e.edge_id AND ee.holder_key IN (SELECT value FROM json_each(?)) AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by') AND ee.branch_id = ? AND ee.acquired_mes_id <= ? AND (${pinnedEpOr}(ee.acquired_mes_id NOT IN (SELECT value FROM json_each(?)) AND ee.acquired_swipe_id = COALESCE((SELECT sw2.active_swipe_id FROM active_swipes sw2 WHERE sw2.branch_id = ee.branch_id AND sw2.mes_id = ee.acquired_mes_id), 0)) OR ((ee.acquired_mes_id || ':' || ee.acquired_swipe_id) IN (SELECT value FROM json_each(?))))))`,
                );
                params.push(holdersJson, onlySeg.branchId, segCap, overrideMesJson, overridePairsJson);
            }
        } else {
            const eeUnions = [];
            for (let i = 0; i < validSegs.length; i++) {
                const segCap = validSegs[i].maxMesId < 0 ? 0 : validSegs[i].maxMesId;
                eeUnions.push(
                    `SELECT 1 FROM edge_epistemics ee WHERE ee.edge_id = e.edge_id `
                    + `AND ee.holder_key IN (SELECT value FROM json_each(?)) `
                    + `AND ee.branch_id = ? AND ee.acquired_mes_id <= ? `
                    + `AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by')`,
                );
                params.push(holdersJson, validSegs[i].branchId, segCap);
            }
            whereParts.push(`(${prefix}EXISTS (${eeUnions.join(' UNION ALL ')}))`);
        }
    };

    let fromClause = `FROM edges_fts JOIN edges e ON e.edge_id = edges_fts.edge_id`;
    if (validSegs.length === 1) {
        fromClause += ` LEFT JOIN active_swipes sw ON sw.branch_id = e.branch_id AND sw.mes_id = e.source_mes_id`;
    }

    const params = [ftsExpr];
    const whereParts = [`edges_fts MATCH ?`];
    appendEdgeScope(whereParts, params);

    let alreadyPublicOnly = false;
    if (safeMode === 'character') {
        if (activeIdentityKeys.size > 0) {
            appendActiveEpistemicExists(whereParts, params, JSON.stringify(Array.from(activeIdentityKeys)));
        } else {
            whereParts.push(`e.visibility = 'public'`);
            alreadyPublicOnly = true;
        }
    } else {
        if (presentKeys.size === 0 && !knowerNorm) {
            whereParts.push(`e.visibility = 'public'`);
            alreadyPublicOnly = true;
        } else if (presentKeys.size > 0 && !knowerNorm) {
            appendActiveEpistemicExists(whereParts, params, JSON.stringify(Array.from(presentKeys)));
        }
    }

    const effectiveLimit = validSegs.length === 1 ? limit : Math.max(limit, 128);
    params.push(effectiveLimit);

    const sql = `
        SELECT e.edge_id, bm25(edges_fts, ${this._edgesFtsBm25Weights}) AS fts_rank
        ${fromClause}
        WHERE ${whereParts.join(' AND ')}
        ORDER BY fts_rank ASC
        LIMIT ?
    `;
    try {
        const rows = this._getCachedStmt(sql).all(...params);
        // M15: Whenever primary fallback saturates in EITHER mode (unless already public-only),
        // run complementary public-only query AND (in world_narrator with presentKeys + knowerNorm)
        // an authorized present-character secret complement so unauthorized secrets NEVER starve hits!
        if (!alreadyPublicOnly && rows.length >= effectiveLimit) {
            const seen = new Set(rows.map(r => r.edge_id));

            const pubParams = [ftsExpr];
            const pubWhere = [`edges_fts MATCH ?`];
            appendEdgeScope(pubWhere, pubParams);
            pubWhere.push(`e.visibility = 'public'`);
            pubParams.push(limit);
            const pubRows = this._getCachedStmt(`
                SELECT e.edge_id, bm25(edges_fts, ${this._edgesFtsBm25Weights}) AS fts_rank
                ${fromClause}
                WHERE ${pubWhere.join(' AND ')}
                ORDER BY fts_rank ASC
                LIMIT ?
            `).all(...pubParams);
            for (let i = 0; i < pubRows.length; i++) {
                if (!seen.has(pubRows[i].edge_id)) {
                    seen.add(pubRows[i].edge_id);
                    rows.push(pubRows[i]);
                }
            }

            if (safeMode === 'world_narrator' && knowerNorm && presentKeys.size > 0) {
                const presParams = [ftsExpr];
                const presWhere = [`edges_fts MATCH ?`];
                appendEdgeScope(presWhere, presParams);
                presWhere.push(`e.visibility IN ('secret', 'scene_local')`);
                appendActiveEpistemicExists(presWhere, presParams, JSON.stringify(Array.from(presentKeys)), true);
                presParams.push(limit);
                const presRows = this._getCachedStmt(`
                    SELECT e.edge_id, bm25(edges_fts, ${this._edgesFtsBm25Weights}) AS fts_rank
                    ${fromClause}
                    WHERE ${presWhere.join(' AND ')}
                    ORDER BY fts_rank ASC
                    LIMIT ?
                `).all(...presParams);
                for (let i = 0; i < presRows.length; i++) {
                    if (!seen.has(presRows[i].edge_id)) {
                        seen.add(presRows[i].edge_id);
                        rows.push(presRows[i]);
                    }
                }
            }
        }
        return rows;
    } catch {
        return [];
    }
}

/**
 * Returns ALL active (non-superseded, within headMesId & activeSwipes & valid_until_tick) edges
 * on the resolved branch timeline, hydrated with their active `epistemics: EpistemicRow[]`
 * and effective `edge_thread_events` state.
 */
export function getActiveEdgesImpl({
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    includeSuperseded = false,
    includeExpired = false,
    arcId = null,
    subjectKey = null,
    threadStatuses = null,
    onlyUnconsolidated = false,
} = {}) {
    this._assertOpen();
    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || (timeline.headMesId < 0 && !this._hasPinnedTimelineEdges(timeline))) return [];

    const effectiveTick = toIntOrNull(currentTick) !== null
        ? Math.max(0, toIntOrNull(currentTick))
        : timeline.currentTick;
    const cleanArcId = arcId !== null && arcId !== undefined && String(arcId).trim() !== ''
        ? String(arcId).trim()
        : null;
    const cleanSubjectKey = subjectKey !== null && subjectKey !== undefined && String(subjectKey).trim() !== ''
        ? normalizeLookupKey(subjectKey)
        : null;
    const statusSet = Array.isArray(threadStatuses) && threadStatuses.length > 0
        ? new Set(threadStatuses.map(s => String(s).trim().toLowerCase()))
        : null;

    const { timelineEdges, activeSupersessions, activeEpistemics } =
        this._collectTimelineEdgesAndSupersessions(timeline);

    const out = [];
    for (let i = 0; i < timelineEdges.length; i++) {
        const row = timelineEdges[i];
        if (!includeSuperseded && activeSupersessions.has(row.edge_id)) continue;
        if (!includeExpired && row.valid_until_tick !== null && row.valid_until_tick <= effectiveTick) {
            continue;
        }
        if (onlyUnconsolidated && row.consolidated_at !== null) continue;
        if (cleanArcId !== null && row.arc_id !== cleanArcId) continue;
        if (cleanSubjectKey !== null && row.subject_key !== cleanSubjectKey) continue;
        if (statusSet !== null && !statusSet.has(row.thread_status)) continue;

        out.push(hydrateEdgeRow(row, activeEpistemics.get(row.edge_id) ?? []));
    }
    return out;
}

/**
 * Returns expired or superseded edges eligible for Memory Sleep archival into Markdown (Track D).
 */
export function getSupersededAndExpiredEdgesImpl({
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    onlyUnconsolidated = true,
} = {}) {
    this._assertOpen();
    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || (timeline.headMesId < 0 && !this._hasPinnedTimelineEdges(timeline))) return [];

    const effectiveTick = toIntOrNull(currentTick) !== null
        ? Math.max(0, toIntOrNull(currentTick))
        : timeline.currentTick;

    const { timelineEdges, activeSupersessions, activeEpistemics } =
        this._collectTimelineEdgesAndSupersessions(timeline);

    const out = [];
    for (let i = 0; i < timelineEdges.length; i++) {
        const row = timelineEdges[i];
        if (onlyUnconsolidated && row.consolidated_at !== null) continue;

        const sup = activeSupersessions.get(row.edge_id) ?? null;
        const isExpired = row.valid_until_tick !== null && row.valid_until_tick <= effectiveTick;
        if (!sup && !isExpired) continue;

        const hydrated = hydrateEdgeRow(row, activeEpistemics.get(row.edge_id) ?? []);
        out.push({
            ...hydrated,
            supersessionReason: sup ? sup.reason : 'expired',
            supersededAtTick: sup ? sup.superseded_at_tick : row.valid_until_tick,
            supersedingEdgeId: sup ? (sup.superseding_edge_id ?? null) : null,
        });
    }
    return out;
}

/**
 * Derives the active branch narrative clock `{ timeEpoch, storyDay }` using strict
 * lexicographic tuple max over active-timeline `extraction_log` (`status = 'ok'`,
 * nearest-leaf segment wins per `(mes_id, swipe_id)`) AND active-swipe `edges`
 * (never reads `event_day`, never reads inactive swipes or turns beyond `headMesId`).
 */
export function deriveActiveNarrativeClockImpl(timeline, segMetaByBranch = null) {
    if (!timeline || !timeline.exists || timeline.headMesId < 0) {
        return { timeEpoch: 0, storyDay: 0 };
    }
    if (!this._hasEdgeTemporalCols && !this._hasLogClockCols) {
        return { timeEpoch: 0, storyDay: 0 };
    }
    let best = DEFAULT_NARRATIVE_CLOCK;
    const segments = timeline.segments;
    const swipes = timeline.effectiveSwipes;
    const isMultiSegment = segments.length > 1;

    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
        const seg = segments[segIdx];
        if (seg.maxMesId < 0) continue;
        const segMeta = segMetaByBranch ? segMetaByBranch.get(seg.branchId) : null;

        const logRows = segMeta
            ? segMeta.clockLogRows
            : (this._stmts.getClockRowsFromLogInSegment
                ? this._stmts.getClockRowsFromLogInSegment.all(seg.branchId, seg.maxMesId)
                : []);
        for (let i = 0; i < logRows.length; i++) {
            const r = logRows[i];
            if (r.swipe_id !== (swipes.get(r.mes_id) ?? 0)) continue;
            if (isMultiSegment && segIdx < segments.length - 1) {
                // Nearest-leaf segment wins if a closer descendant has an own extraction_log row for this slot.
                let shadowed = false;
                for (let dIdx = segIdx + 1; dIdx < segments.length; dIdx++) {
                    const desc = segments[dIdx];
                    if (r.mes_id > desc.maxMesId) continue;
                    if (this._stmts.getExtractionLog.get(desc.branchId, r.mes_id, r.swipe_id)) {
                        shadowed = true;
                        break;
                    }
                }
                if (shadowed) continue;
            }
            best = maxNarrativeClock(best, r);
        }

        const edgeRows = segMeta
            ? segMeta.clockEdgeRows
            : (this._stmts.getClockRowsFromEdgesInSegment
                ? this._stmts.getClockRowsFromEdgesInSegment.all(seg.branchId, seg.maxMesId)
                : []);
        for (let i = 0; i < edgeRows.length; i++) {
            const r = edgeRows[i];
            if (r.swipe_id !== (swipes.get(r.mes_id) ?? 0)) continue;
            best = maxNarrativeClock(best, r);
        }
    }
    return { timeEpoch: best.timeEpoch, storyDay: best.storyDay };
}

/**
 * Read-only active narrative clock `{ timeEpoch, storyDay }` along the resolved
 * branch/swipe timeline up to `headMesId` (including quiet 0-edge sleep turns on
 * `extraction_log`). Returns `{ timeEpoch: 0, storyDay: 0 }` on missing branches
 * or legacy `readOnly` DBs lacking temporal columns.
 */
export function getNarrativeClockImpl({ branchId, headMesId = null, activeSwipes = null } = {}) {
    this._assertOpen();
    if (!this._hasEdgeTemporalCols && !this._hasLogClockCols) {
        return { timeEpoch: 0, storyDay: 0 };
    }
    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || timeline.headMesId < 0) {
        return { timeEpoch: 0, storyDay: 0 };
    }
    return this._deriveActiveNarrativeClock(timeline);
}

/**
 * Read-only carry-forward lookup for the latest non-empty `story_time_label` strictly from
 * active, non-retracted `visibility === 'public'` edges `<= headMesId` along the resolved timeline.
 * Never leaks timestamps from `secret` or `scene_local` scenes, and strictly ignores `event_time_label`.
 */
export function getLatestStoryTimeLabelImpl({ branchId, headMesId = null, activeSwipes = null } = {}) {
    this._assertOpen();
    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || timeline.headMesId < 0) return '';

    const { timelineEdges, activeSupersessions } =
        this._collectTimelineEdgesAndSupersessions(timeline);
    for (let i = timelineEdges.length - 1; i >= 0; i--) {
        const row = timelineEdges[i];
        if (activeSupersessions.has(row.edge_id)) continue;
        if (row.visibility !== 'public') continue;
        const label = String(row.story_time_label ?? '').trim();
        if (label) return label;
    }
    return '';
}

/**
 * Collects epistemic-safe World Director rotation exclusion keys (`subjectRaw`, `subjectKey`,
 * `objectRaw`, `objectKey`, `arcId`, `sceneLocationKey`, `consolidatedPageRel`, plus matched
 * `directorTargets` titles/IDs) from active and genuinely superseded/consolidated/expired truth
 * edges on the resolved branch timeline.
 *
 * Enforces:
 *   (a) strict 1-on-1 `character` anti-spoofing (`activeIdentityKeys` only; `presentCharacters` ignored),
 *   (b) `false_belief` override masking (`isFalseBeliefOnly` / `epistemicView === 'false_belief'` never leak ground truth),
 *   (c) `world_narrator` secret-knower presence/mention gating against `presentCharacters` & `latestTurnText`, and
 *   (d) exclusion of manually retracted (`reason === 'manual'` or unreplaced naked supersessions) and
 *       unreplaced `reason === 'contradicted'` edges so retracted mistakes never poison rotation.
 */
export function collectDirectorExclusionKeysImpl({
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    characterMode = 'character',
    activeCharacter = '',
    activeCharacterAliases = [],
    presentCharacters = [],
    latestTurnText = '',
    knowerContextText = undefined,
    entityAliasKeys = null,
    directorTargets = [],
} = {}) {
    this._assertOpen();
    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || (timeline.headMesId < 0 && !this._hasPinnedTimelineEdges(timeline))) return [];

    const effectiveTick = toIntOrNull(currentTick) !== null
        ? Math.max(0, toIntOrNull(currentTick))
        : timeline.currentTick;
    const safeMode = characterMode === 'world_narrator' ? 'world_narrator' : 'character';

    const branchDepthById = new Map();
    for (let i = 0; i < timeline.segments.length; i++) {
        branchDepthById.set(timeline.segments[i].branchId, i);
    }

    const isAliasLookupMap = entityAliasKeys instanceof Map
        || (
            entityAliasKeys !== null
            && typeof entityAliasKeys === 'object'
            && !Array.isArray(entityAliasKeys)
            && !(entityAliasKeys instanceof Set)
            && typeof entityAliasKeys[Symbol.iterator] !== 'function'
        );
    const isDirectAliasList = !isAliasLookupMap
        && entityAliasKeys !== null
        && entityAliasKeys !== undefined
        && typeof entityAliasKeys !== 'string'
        && typeof entityAliasKeys[Symbol.iterator] === 'function';

    const getMappedAliases = rawName => {
        if (!isAliasLookupMap || !rawName) return [];
        const out = [];
        const clean = String(rawName).trim();
        const norm = normalizeLookupKey(clean);
        const candidates = [];
        if (entityAliasKeys instanceof Map) {
            if (clean && entityAliasKeys.has(clean)) candidates.push(entityAliasKeys.get(clean));
            if (norm && norm !== clean && entityAliasKeys.has(norm)) candidates.push(entityAliasKeys.get(norm));
        } else {
            if (clean && Object.prototype.hasOwnProperty.call(entityAliasKeys, clean)) {
                candidates.push(entityAliasKeys[clean]);
            }
            if (norm && norm !== clean && Object.prototype.hasOwnProperty.call(entityAliasKeys, norm)) {
                candidates.push(entityAliasKeys[norm]);
            }
        }
        for (const bucket of candidates) {
            if (!bucket) continue;
            if (typeof bucket === 'string') {
                if (bucket.trim()) out.push(bucket.trim());
            } else if (typeof bucket[Symbol.iterator] === 'function') {
                for (const item of bucket) {
                    if (typeof item === 'string' && item.trim()) out.push(item.trim());
                }
            }
        }
        return out;
    };

    const activeIdentityKeys = new Set();
    const normChar = normalizeLookupKey(activeCharacter);
    if (normChar) activeIdentityKeys.add(normChar);
    if (Array.isArray(activeCharacterAliases)) {
        for (let i = 0; i < activeCharacterAliases.length; i++) {
            const k = normalizeLookupKey(activeCharacterAliases[i]);
            if (k) activeIdentityKeys.add(k);
        }
    }
    if (isDirectAliasList) {
        for (const alias of entityAliasKeys) {
            const k = normalizeLookupKey(alias);
            if (k) activeIdentityKeys.add(k);
        }
    } else if (isAliasLookupMap && activeCharacter) {
        for (const alias of getMappedAliases(activeCharacter)) {
            const k = normalizeLookupKey(alias);
            if (k) activeIdentityKeys.add(k);
        }
    }

    const presentKeys = new Set();
    if (safeMode === 'world_narrator' && Array.isArray(presentCharacters)) {
        for (let i = 0; i < presentCharacters.length; i++) {
            const rawP = presentCharacters[i];
            const k = normalizeLookupKey(rawP);
            if (k) presentKeys.add(k);
            if (isAliasLookupMap) {
                for (const alias of getMappedAliases(rawP)) {
                    const ak = normalizeLookupKey(alias);
                    if (ak) presentKeys.add(ak);
                }
            }
        }
    }

    const knowerRaw = knowerContextText !== undefined
        ? String(knowerContextText ?? '')
        : String(latestTurnText ?? '');
    const knowerNorm = fastNfc(knowerRaw).replace(/[’']/g, "'");
    const knowerMatchCache = new Map();
    const holderAliasTermsLookup = (safeMode === 'world_narrator' && isAliasLookupMap)
        ? holder => {
            const terms = [];
            if (holder?.holderRaw) terms.push(...getMappedAliases(holder.holderRaw));
            if (holder?.holderKey && holder.holderKey !== holder.holderRaw) {
                terms.push(...getMappedAliases(holder.holderKey));
            }
            return terms;
        }
        : null;

    const { timelineEdges, activeSupersessions, activeEpistemics } =
        this._collectTimelineEdgesAndSupersessions(timeline);
    if (timelineEdges.length === 0) return [];

    const timelineRowById = new Map();
    for (let i = 0; i < timelineEdges.length; i++) {
        timelineRowById.set(timelineEdges[i].edge_id, timelineEdges[i]);
    }

    // Determine whether a superseding_edge_id resolves to a live, non-retracted timeline edge.
    const retractMemo = new Map();
    const isEdgeRetractedOrInvalidated = (edgeId, depth = 0) => {
        if (!edgeId || depth > 16) return true;
        if (retractMemo.has(edgeId)) return retractMemo.get(edgeId);
        const row = timelineRowById.get(edgeId);
        if (!row) {
            retractMemo.set(edgeId, true);
            return true;
        }
        const sup = activeSupersessions.get(edgeId) ?? null;
        if (!sup) {
            retractMemo.set(edgeId, false);
            return false;
        }
        const reason = String(sup.reason ?? '').trim().toLowerCase();
        if (reason === 'manual') {
            retractMemo.set(edgeId, true);
            return true;
        }
        // Temporarily mark true to break any pathological cycle cleanly.
        retractMemo.set(edgeId, true);
        const repId = sup.superseding_edge_id ? String(sup.superseding_edge_id).trim() : '';
        const hasValidReplacement = Boolean(repId) && !isEdgeRetractedOrInvalidated(repId, depth + 1);
        if (reason === 'contradicted') {
            const retracted = !hasValidReplacement && row.consolidated_at === null;
            retractMemo.set(edgeId, retracted);
            return retracted;
        }
        if (reason === 'resolved' || reason === 'consolidated' || row.consolidated_at !== null) {
            retractMemo.set(edgeId, false);
            return false;
        }
        // Naked unreplaced supersession without natural tick expiry or consolidation is a retraction.
        const retracted = !hasValidReplacement && row.valid_until_tick === null;
        retractMemo.set(edgeId, retracted);
        return retracted;
    };

    const targetList = Array.isArray(directorTargets)
        ? directorTargets.filter(t => t && typeof t === 'object')
        : [];
    const aliasClaimCount = new Map();
    const preparedTargets = [];
    if (targetList.length > 0) {
        for (let i = 0; i < targetList.length; i++) {
            const t = targetList[i];
            const aliases = Array.isArray(t.aliases) ? t.aliases : [];
            const perTargetSeen = new Set();
            for (let j = 0; j < aliases.length; j++) {
                const normA = normalizeLookupKey(aliases[j]);
                if (!normA || perTargetSeen.has(normA)) continue;
                perTargetSeen.add(normA);
                aliasClaimCount.set(normA, (aliasClaimCount.get(normA) ?? 0) + 1);
            }
        }
        for (let i = 0; i < targetList.length; i++) {
            const t = targetList[i];
            const title = String(t.title ?? '').trim();
            const titleKey = String(t.titleKey ?? '').trim() || normalizeLookupKey(title);
            const pageId = String(t.pageId ?? '').trim();
            const relPath = String(t.relPath ?? '').trim();
            const unambiguousAliases = [];
            const aliases = Array.isArray(t.aliases) ? t.aliases : [];
            const seen = new Set();
            for (let j = 0; j < aliases.length; j++) {
                const rawA = String(aliases[j] ?? '').trim();
                const normA = normalizeLookupKey(rawA);
                if (!rawA || !normA || seen.has(normA)) continue;
                seen.add(normA);
                if ((aliasClaimCount.get(normA) ?? 0) <= 1) {
                    unambiguousAliases.push({ raw: rawA, norm: normA });
                }
            }
            const matchTerms = [];
            if (title) matchTerms.push({ raw: title, norm: titleKey || normalizeLookupKey(title) });
            for (let j = 0; j < unambiguousAliases.length; j++) {
                matchTerms.push(unambiguousAliases[j]);
            }
            if (matchTerms.length > 0) {
                preparedTargets.push({ pageId, relPath, title, titleKey, matchTerms });
            }
        }
    }

    const excludeSet = new Set();
    for (let i = 0; i < timelineEdges.length; i++) {
        const row = timelineEdges[i];
        if (isEdgeRetractedOrInvalidated(row.edge_id)) continue;

        const eps = activeEpistemics.get(row.edge_id) ?? [];
        const gate = evaluateEdgeEpistemicGate(row, eps, {
            characterMode: safeMode,
            activeIdentityKeys,
            presentKeys,
            knowerNorm,
            knowerMatchCache,
            holderAliasTermsLookup,
            branchDepthById,
        });
        if (!gate.allowed || gate.isFalseBeliefOnly || gate.epistemicView === 'false_belief') {
            continue;
        }

        const candidates = [
            row.subject_raw,
            row.subject_key,
            row.object_raw,
            row.object_key,
            row.arc_id,
            row.scene_location_key,
            row.consolidated_page_rel,
        ];
        for (let c = 0; c < candidates.length; c++) {
            const val = candidates[c];
            if (typeof val === 'string') {
                const trimmed = val.trim();
                if (trimmed) excludeSet.add(trimmed);
            }
        }

        if (preparedTargets.length > 0) {
            const arcSpaced = row.arc_id ? String(row.arc_id).replace(/[-_]+/g, ' ').trim() : '';
            const arcNorm = arcSpaced ? normalizeLookupKey(arcSpaced) : '';
            const searchable = fastNfc(
                [row.fact_text, row.subject_raw, row.object_raw, row.arc_id, arcSpaced]
                    .filter(Boolean)
                    .join(' | '),
            ).replace(/[’']/g, "'");
            for (let tIdx = 0; tIdx < preparedTargets.length; tIdx++) {
                const target = preparedTargets[tIdx];
                let matched = false;
                for (let mIdx = 0; mIdx < target.matchTerms.length; mIdx++) {
                    const term = target.matchTerms[mIdx];
                    if ((arcNorm && term.norm && arcNorm === term.norm) || isKnowerTermInText(term.raw, searchable)) {
                        matched = true;
                        break;
                    }
                }
                if (matched) {
                    if (target.title) excludeSet.add(target.title);
                    if (target.pageId) excludeSet.add(target.pageId);
                    if (target.relPath) excludeSet.add(target.relPath);
                }
            }
        }
    }

    return Array.from(excludeSet);
}

/**
 * Retrieves & formats epistemic-gated, salience-ranked episodic memory within `tokenBudget` (<2ms).
 * Mirrors v1 `visibility: secret` / `known_by` and anti-spoofing guarantees!
 */
export function queryEpisodicMemoryImpl({
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    queryText = '',
    latestTurnText = undefined,
    priorContextText = '',
    hasStaticVaults = false,
    activeCharacter = '',
    activeCharacterAliases = [],
    characterMode = 'character',
    presentCharacters = [],
    knowerContextText = undefined,
    tokenBudget = 280,
    maxEdges = undefined,
    minSalience = 0.08,
    includeOpenThreads = true,
    includeOpenThreadsOnChitchat = false,
    salienceScorer = null,
    recordRecall = false,
    queryVec = null,
    queryEmbedderId = '',
    queryCalibrateCosine = null,
    denseMinCal = EPISODIC_DENSE_MIN_CAL,
    allowUncalibratedDense = false,
} = {}) {
    this._assertOpen();
    const t0 = performance.now();

    const safeBudget = Math.max(0, toIntOrDefault(tokenBudget, 280));
    const defaultMaxEdges = Math.min(32, Math.max(8, Math.floor(safeBudget / 45)));
    const safeMaxEdges = maxEdges === undefined || maxEdges === null
        ? defaultMaxEdges
        : Math.max(1, toIntOrDefault(maxEdges, defaultMaxEdges));
    const safeMinSalience = Number.isFinite(Number(minSalience)) ? Number(minSalience) : 0.08;
    const safeMode = characterMode === 'world_narrator' ? 'world_narrator' : 'character';

    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    const effectiveTick = toIntOrNull(currentTick) !== null
        ? Math.max(0, toIntOrNull(currentTick))
        : timeline.currentTick;

    if (!timeline.exists || (timeline.headMesId < 0 && !this._hasPinnedTimelineEdges(timeline)) || safeBudget <= 0) {
        return {
            injectedPrompt: '',
            hits: [],
            openThreads: [],
            tokenEstimate: 0,
            latencyMs: performance.now() - t0,
            gatedOut: true,
            telemetry: {
                branchId: String(branchId ?? '').trim(),
                headMesId: timeline.headMesId,
                currentTick: effectiveTick,
                narrativeClock: { timeEpoch: 0, storyDay: 0 },
                activeEdgeCount: 0,
                supersededCount: 0,
                openThreadCount: 0,
                falseBeliefCount: 0,
                filteredSecretCount: 0,
            },
        };
    }

    const summary = this._computeTimelineSummary(timeline, effectiveTick);
    const currentClock = summary.currentClock ?? DEFAULT_NARRATIVE_CLOCK;

    const explicitLatestText = typeof latestTurnText === 'string' ? latestTurnText.trim() : '';
    const explicitPriorText = (explicitLatestText && typeof priorContextText === 'string')
        ? priorContextText.trim()
        : '';
    const fallbackPriorText = (
        explicitLatestText
        && !explicitPriorText
        && typeof queryText === 'string'
        && queryText.trim() !== explicitLatestText
    ) ? queryText.trim() : '';
    const effectiveLatest = explicitLatestText || String(queryText ?? '').trim();
    const latestTerms = extractSearchTerms(effectiveLatest);

    const hasMeaningfulTerms = t => t.contentTerms.length > 0 || t.contentExpressions.length > 0;

    // Turn-1 Greeting-Contamination Guard: evaluate signals and chitchat on `latestTurnText` alone
    // when provided, blending `priorContextText` ONLY for short cross-turn pronoun follow-ups.
    let cleanQuery;
    let isChitchat = false;
    if (explicitLatestText.length > 0) {
        const isCrossTurnFollowup =
            explicitLatestText.length <= 110
            && latestTerms.expressions.length <= 2
            && CROSS_TURN_FOLLOWUP_RE.test(explicitLatestText);
        const priorCandidate = explicitPriorText || fallbackPriorText;
        const priorTerms = priorCandidate ? extractSearchTerms(priorCandidate) : latestTerms;
        if (!hasMeaningfulTerms(latestTerms)) {
            isChitchat = !(isCrossTurnFollowup && hasMeaningfulTerms(priorTerms));
        }
        cleanQuery = (isCrossTurnFollowup && priorCandidate)
            ? (explicitPriorText ? `${explicitPriorText.slice(-260)}\n${explicitLatestText}` : fallbackPriorText)
            : explicitLatestText;
    } else {
        cleanQuery = String(queryText ?? '').trim();
        if (cleanQuery.length > 0) {
            const legacyTerms = extractSearchTerms(cleanQuery);
            isChitchat = !hasMeaningfulTerms(legacyTerms);
        }
    }

    const effectiveQuery = cleanQuery;
    const queryTerms = effectiveQuery === effectiveLatest
        ? latestTerms
        : extractSearchTerms(effectiveQuery);

    if (isChitchat && !includeOpenThreadsOnChitchat) {
        return {
            injectedPrompt: '',
            hits: [],
            openThreads: [],
            tokenEstimate: 0,
            latencyMs: performance.now() - t0,
            gatedOut: true,
            telemetry: {
                branchId: timeline.branchId,
                headMesId: timeline.headMesId,
                currentTick: effectiveTick,
                narrativeClock: { timeEpoch: currentClock.timeEpoch, storyDay: currentClock.storyDay },
                activeEdgeCount: summary.activeEdgeCount,
                supersededCount: summary.supersededCount,
                openThreadCount: summary.openThreadCount,
                falseBeliefCount: 0,
                filteredSecretCount: 0,
            },
        };
    }

    const segmentByBranchId = new Map();
    const branchDepthById = new Map();
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        segmentByBranchId.set(seg.branchId, seg);
        branchDepthById.set(seg.branchId, i);
    }

    // Build identity and room-presence sets using canonical normalizeLookupKey parity.
    const activeIdentityKeys = new Set();
    const normChar = normalizeLookupKey(activeCharacter);
    if (normChar) activeIdentityKeys.add(normChar);
    if (Array.isArray(activeCharacterAliases)) {
        for (let i = 0; i < activeCharacterAliases.length; i++) {
            const k = normalizeLookupKey(activeCharacterAliases[i]);
            if (k) activeIdentityKeys.add(k);
        }
    }

    const presentKeys = new Set();
    if (Array.isArray(presentCharacters)) {
        for (let i = 0; i < presentCharacters.length; i++) {
            const k = normalizeLookupKey(presentCharacters[i]);
            if (k) presentKeys.add(k);
        }
    }

    // Strict word-boundary knower context defaults to latestTurnText (NEVER priorContextText).
    // When both knowerContextText and latestTurnText are omitted (e.g., direct CLI queryText),
    // falls back to queryText; explicit '' on either disables text-based knower matching.
    const knowerRaw = knowerContextText !== undefined
        ? String(knowerContextText ?? '')
        : (latestTurnText !== undefined ? String(latestTurnText ?? '') : String(queryText ?? ''));
    const knowerNorm = fastNfc(knowerRaw).replace(/[’']/g, "'");

    // --- Fast Covering-Index Candidate Generation (<0.5ms even on >=1,000 edges) ---
    const candidateIdSet = new Set();
    const ftsScoreById = new Map();
    const supersededSet = summary.supersededSet;
    const customScorer = typeof salienceScorer === 'function' ? salienceScorer : null;
    const knowerMatchCache = new Map();

    const entityDf = (!customScorer && !isChitchat)
        ? this._computeVisibleEntityDf({
            timeline,
            summary,
            effectiveTick,
            safeMode,
            activeIdentityKeys,
            presentKeys,
            knowerNorm,
            knowerMatchCache,
            segmentByBranchId,
            branchDepthById,
        })
        : null;
    const visibleCorpusTotal = entityDf ? entityDf.visibleTotal : summary.activeEdgeCount;
    const isSmallVisibleCorpus = visibleCorpusTotal < 8;

    const addMetaCandidate = (edgeId, mesId, swipeId, isPinned = false) => {
        if (candidateIdSet.has(edgeId) || supersededSet.has(edgeId)) return;
        if (!isPinned && swipeId !== (timeline.effectiveSwipes.get(mesId) ?? 0)) return;
        candidateIdSet.add(edgeId);
    };

    // 1. Open threads separated by visibility so unauthorized secrets NEVER starve public open threads!
    const threadPoolCap = Math.max(16, safeMaxEdges * 2);
    const pubThreadCap = Math.min(summary.publicOpenThreadIds.length, threadPoolCap);
    for (let i = 0; i < pubThreadCap; i++) {
        candidateIdSet.add(summary.publicOpenThreadIds[i]);
    }
    const secThreadCap = Math.min(summary.secretOpenThreadIds.length, threadPoolCap);
    for (let i = 0; i < secThreadCap; i++) {
        candidateIdSet.add(summary.secretOpenThreadIds[i]);
    }

    let ftsExpr = '';
    let ftsSaturated = false;
    let ftsTailBm25 = 0;
    let pass1SkippedOrFilteredFtsCount = 0;
    const pass1FtsRawIdSet = new Set();
    const vdfByExpr = new Map();
    const poisonedRareSpecs = [];
    const epsilonFtsRowidArrays = [];
    let anyVisibleFtsHit = false;
    const totalGlobalEdges = summary.totalGlobalEdges ?? visibleCorpusTotal;
    const hasNonVisibleGlobalRows = Boolean(entityDf && totalGlobalEdges > visibleCorpusTotal);
    let activeSpeakerTermSet = null;

    if (!isChitchat) {
        // 2. Hybrid FTS5 candidate generation & global-IDF poisoning guard [H2]:
        //    - When `!hasNonVisibleGlobalRows` (all edges_fts rows are visible), global SQLite
        //      bm25() IS exact over the visible corpus (0 extra queries).
        //    - When `hasNonVisibleGlobalRows` (secrets, inactive swipes, sibling branches,
        //      rewound turns, or superseded rows exist), check cached O(1) `COUNT(*)` per term:
        //      * `globalDf < visibleCorpusTotal / 2` (and N >= 8): mathematically impossible to
        //        be visibly ubiquitous OR globally epsilon-clamped -> stays on fast SQLite Pass 1!
        //      * `globalDf >= visibleCorpusTotal / 2` (or N < 8): intersect cached rowids with
        //        `entityDf.lookupVisibleEdgeIdByRowid` to get exact visible `vdf`:
        //        - visibly ubiquitous (`vdf >= N_vis / 2` on N >= 8): stripped from SQLite FTS so
        //          unrelated secrets can never dilute it into a false-positive hit!
        //        - poisoned rare visible term (`vdf < N_vis / 2` or N < 8, while `globalDf >= N_glob / 2`):
        //          rescored directly via visible-corpus 7-col BM25 and injected into candidates
        //          with 0% chance of Pass-1/Pass-2 starvation or unauthorized-secret side-channel!
        const ftsTermExprs = queryTerms.contentExpressions.length > 0
            ? queryTerms.contentExpressions
            : queryTerms.expressions;
        let sqliteFtsExpr = '';

        // Build active 1-on-1 speaker FTS term set (for [H3] >=30% active-speaker attenuation on N >= 8).
        // Includes honorific tokens (e.g. "captain" in "Captain Vane") because the >=30% visible-DF
        // floor already protects rare tokens while preventing honorifics from leaking through FTS5.
        if (!customScorer && !isSmallVisibleCorpus && safeMode === 'character' && activeIdentityKeys.size > 0) {
            activeSpeakerTermSet = new Set();
            for (const key of activeIdentityKeys) {
                const phrase = buildFtsPhraseFromEntityKey(key);
                if (phrase) {
                    const clean = phrase.slice(1, -1);
                    activeSpeakerTermSet.add(phrase);
                    const parts = clean.split(' ');
                    for (let p = 0; p < parts.length; p++) {
                        const part = parts[p];
                        if (part.length >= 3 || (part.length >= 2 && CJK_SCRIPT_RE.test(part))) {
                            activeSpeakerTermSet.add(`"${part}"`);
                        }
                    }
                }
            }
        }
        const hasActiveSpeakerQueryTerm = Boolean(
            activeSpeakerTermSet
            && activeSpeakerTermSet.size > 0
            && ftsTermExprs.some(e => activeSpeakerTermSet.has(e)),
        );

        if (ftsTermExprs.length > 0 && !customScorer && (hasNonVisibleGlobalRows || hasActiveSpeakerQueryTerm)) {
            if (visibleCorpusTotal > 0) {
                const cleanSqliteExprs = [];
                const approxRankByEdgeId = new Map();
                const termCache = entityDf.ftsTermCache;
                const ftsDataVer = summary.dataVer ?? 0;
                const halfVisible = visibleCorpusTotal / 2;
                const speakerUbiquityFloor = visibleCorpusTotal * 0.30;

                for (let t = 0; t < ftsTermExprs.length; t++) {
                    const expr = ftsTermExprs[t];
                    const isActiveSpeakerExpr = Boolean(activeSpeakerTermSet && activeSpeakerTermSet.has(expr));
                    const globalDf = this._getFtsCountForExpr(ftsDataVer, expr);
                    if (globalDf <= 0) {
                        vdfByExpr.set(expr, 0);
                        continue;
                    }
                    const checkThreshold = isActiveSpeakerExpr ? speakerUbiquityFloor : halfVisible;
                    if (!isSmallVisibleCorpus && globalDf < checkThreshold) {
                        cleanSqliteExprs.push(expr);
                        continue;
                    }

                    // Potentially globally poisoned OR visibly ubiquitous (or >=30% active 1-on-1 speaker):
                    // compute exact visible vdf (cached on L1 entityDf) with zero array/Set allocation
                    // for ubiquitous terms.
                    let cachedTerm = termCache?.get(expr);
                    if (!cachedTerm) {
                        const rowids = this._getFtsRowidsForExpr(ftsDataVer, expr);
                        if (rowids === null) continue;
                        const vdf = entityDf.countVisibleForSortedRowids
                            ? entityDf.countVisibleForSortedRowids(expr, rowids)
                            : (() => {
                                let c = 0;
                                for (let j = 0; j < rowids.length; j++) {
                                    if (entityDf.lookupVisibleEdgeIdByRowid(rowids[j]) !== undefined) c += 1;
                                }
                                return c;
                            })();
                        const rawVisIdf = vdf > 0
                            ? Math.log((visibleCorpusTotal - vdf + 0.5) / (vdf + 0.5))
                            : 0;
                        const visIdf = rawVisIdf > 0 ? rawVisIdf : 1e-6;
                        const rawGlobalIdf = Math.log((totalGlobalEdges - globalDf + 0.5) / (globalDf + 0.5));
                        const isVisiblyUbiquitous = !isSmallVisibleCorpus && vdf >= checkThreshold;
                        const isPoisonedRare = vdf > 0 && !isVisiblyUbiquitous && (rawGlobalIdf < 0.05 || isSmallVisibleCorpus);
                        let termSpec = null;
                        let sampleEdgeIds = null;
                        if (isPoisonedRare) {
                            const cleanPhrase = expr.startsWith('"') && expr.endsWith('"')
                                ? expr.slice(1, -1).replace(/""/g, '"')
                                : expr;
                            const isCjkPhrase = CJK_SCRIPT_RE.test(cleanPhrase);
                            const phraseTokens = cleanPhrase.split(' ').filter(Boolean);
                            termSpec = { cleanPhrase, phraseTokens, isCjkPhrase, visIdf };
                            // Cap per-term candidate injection to 64 newest visible edges so semi-common
                            // globally-clamped terms (~47% df) never allocate/sort 500+ Map entries, while
                            // scoring ALL hydrated candidates via O(log N) binary search on `rowids`.
                            const sampleCap = 64;
                            sampleEdgeIds = [];
                            if (vdf <= sampleCap) {
                                for (let j = 0; j < rowids.length; j++) {
                                    const eid = entityDf.lookupVisibleEdgeIdByRowid(rowids[j]);
                                    if (eid !== undefined) sampleEdgeIds.push(eid);
                                }
                            } else {
                                for (let j = rowids.length - 1; j >= 0 && sampleEdgeIds.length < sampleCap; j--) {
                                    const eid = entityDf.lookupVisibleEdgeIdByRowid(rowids[j]);
                                    if (eid !== undefined) sampleEdgeIds.push(eid);
                                }
                            }
                        }
                        cachedTerm = {
                            vdf,
                            visIdf,
                            isVisiblyUbiquitous,
                            isPoisonedRare,
                            termSpec,
                            sampleEdgeIds,
                            rowids: (isVisiblyUbiquitous || isPoisonedRare) ? rowids : null,
                        };
                        if (termCache) {
                            if (termCache.size >= 128) termCache.clear();
                            termCache.set(expr, cachedTerm);
                        }
                    }

                    const { vdf, visIdf, isVisiblyUbiquitous, isPoisonedRare, termSpec, sampleEdgeIds, rowids } = cachedTerm;
                    vdfByExpr.set(expr, vdf);
                    if (vdf === 0) continue;
                    anyVisibleFtsHit = true;

                    if (isVisiblyUbiquitous) {
                        // Do NOT pass to SQLite FTS (prevents Direction-2 secret dilution!).
                        if (rowids) epsilonFtsRowidArrays.push(rowids);
                    } else if (isPoisonedRare && rowids && termSpec) {
                        poisonedRareSpecs.push({ rowids, termSpec });
                        if (sampleEdgeIds) {
                            for (let j = 0; j < sampleEdgeIds.length; j++) {
                                const eid = sampleEdgeIds[j];
                                approxRankByEdgeId.set(eid, (approxRankByEdgeId.get(eid) ?? 0) + visIdf);
                            }
                        }
                    } else {
                        // Real visible term not globally clamped to epsilon -> fast SQLite Pass 1!
                        cleanSqliteExprs.push(expr);
                    }
                }

                const ftsCap = Math.max(16, safeMaxEdges * 2);
                if (approxRankByEdgeId.size <= ftsCap) {
                    for (const eid of approxRankByEdgeId.keys()) {
                        candidateIdSet.add(eid);
                    }
                } else {
                    const ranked = Array.from(approxRankByEdgeId.entries())
                        .sort((a, b) => b[1] - a[1]);
                    for (let i = 0; i < ftsCap; i++) {
                        candidateIdSet.add(ranked[i][0]);
                    }
                }

                sqliteFtsExpr = cleanSqliteExprs.length > 0 ? cleanSqliteExprs.join(' OR ') : '';
            }
        } else if (ftsTermExprs.length > 0) {
            sqliteFtsExpr = ftsTermExprs.join(' OR ');
        }

        ftsExpr = sqliteFtsExpr;
        if (ftsExpr) {
            try {
                const ftsLimit = summary.branchCount <= 1
                    ? Math.max(16, safeMaxEdges * 2)
                    : Math.max(24, safeMaxEdges * 3);
                const ftsRows = this._stmts.ftsIdsRankedFast.all(ftsExpr, ftsLimit);
                ftsSaturated = ftsRows.length >= ftsLimit;
                if (ftsRows.length > 0) {
                    ftsTailBm25 = Math.max(0, -(Number(ftsRows[ftsRows.length - 1].fts_rank) || 0));
                }
                for (let i = 0; i < ftsRows.length; i++) {
                    const r = ftsRows[i];
                    if (supersededSet.has(r.edge_id)) {
                        pass1SkippedOrFilteredFtsCount += 1;
                        continue;
                    }
                    const bm25Pos = Math.max(0, -(Number(r.fts_rank) || 0));
                    ftsScoreById.set(r.edge_id, bm25Pos);
                    pass1FtsRawIdSet.add(r.edge_id);
                    candidateIdSet.add(r.edge_id);
                }
            } catch {
                // Safe fallback if exotic syntax trips FTS5.
            }
        }

        // 3. Recent + high-salience edge IDs separated by visibility (pre-resolved & cached in summary —
        //    0 extra SQL on warm calls, and unauthorized secrets NEVER starve public recent/salient hits!).
        const pubRecent = summary.publicRecentIds ?? summary.recentIds;
        for (let i = 0; i < pubRecent.length; i++) {
            candidateIdSet.add(pubRecent[i]);
        }
        const pubSalient = summary.publicSalientIds ?? summary.salientIds;
        for (let i = 0; i < pubSalient.length; i++) {
            candidateIdSet.add(pubSalient[i]);
        }
        const canSeeRestricted = (safeMode === 'character' && activeIdentityKeys.size > 0)
            || (safeMode === 'world_narrator' && (presentKeys.size > 0 || Boolean(knowerNorm)));
        if (canSeeRestricted) {
            const resRecent = summary.restrictedRecentIds ?? [];
            const resRecCap = Math.min(resRecent.length, 4);
            for (let i = 0; i < resRecCap; i++) {
                candidateIdSet.add(resRecent[i]);
            }
            const resSalient = summary.restrictedSalientIds ?? [];
            const resSalCap = Math.min(resSalient.length, 3);
            for (let i = 0; i < resSalCap; i++) {
                candidateIdSet.add(resSalient[i]);
            }
        }

        // 4. Active-timeline false-belief lookup (pre-indexed, non-superseded & ordered newest-first in summary;
        // works in BOTH character mode AND world_narrator mode including text-mentioned knowers!).
        if (safeMode === 'character') {
            for (const key of activeIdentityKeys) {
                const entry = summary.activeFalseBeliefByHolder.get(key);
                if (!entry) continue;
                const cap = Math.min(entry.edgeIds.length, 10);
                for (let i = 0; i < cap; i++) candidateIdSet.add(entry.edgeIds[i]);
            }
        } else {
            for (const [holderKey, entry] of summary.activeFalseBeliefByHolder.entries()) {
                const isPresent = presentKeys.has(holderKey)
                    || isKnowerTermInText(entry.holderRaw, knowerNorm)
                    || (holderKey !== entry.holderRaw.toLowerCase() && isKnowerTermInText(holderKey, knowerNorm));
                if (!isPresent) continue;
                const cap = Math.min(entry.edgeIds.length, 10);
                for (let i = 0; i < cap; i++) candidateIdSet.add(entry.edgeIds[i]);
            }
        }

        if (!ftsExpr) {
            const anchorKeys = new Set([...activeIdentityKeys, ...presentKeys]);
            if (anchorKeys.size > 0) {
                const keyList = Array.from(anchorKeys).slice(0, 16);
                const keyPlaceholders = keyList.map(() => '?').join(',');
                const dwRows = this._getCachedStmt(`
                    SELECT DISTINCT edge_id
                    FROM edge_epistemics
                    WHERE holder_key IN (${keyPlaceholders})
                      AND epistemic_state IN ('direct_witness', 'told_by')
                    LIMIT 24
                `).all(...keyList);
                for (let i = 0; i < dwRows.length; i++) {
                    if (!supersededSet.has(dwRows[i].edge_id)) candidateIdSet.add(dwRows[i].edge_id);
                }
            }
        }

        // 5. Explicit custom `salienceScorer`: evaluate ALL active timeline edges with zero count cap.
        if (customScorer) {
            for (const seg of timeline.segments) {
                if (seg.maxMesId < 0) {
                    if (this._hasEdgePinnedCol) {
                        const pinnedMeta = this._stmts.getPinnedEdgesOnBranch.all(seg.branchId);
                        for (let i = 0; i < pinnedMeta.length; i++) {
                            const r = pinnedMeta[i];
                            if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
                            addMetaCandidate(r.edge_id, r.source_mes_id, r.source_swipe_id, true);
                        }
                    }
                    continue;
                }
                const allMeta = this._stmts.getEdgesMetaInSegment.all(seg.branchId, seg.maxMesId);
                for (let i = 0; i < allMeta.length; i++) {
                    const r = allMeta[i];
                    if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
                    addMetaCandidate(r.edge_id, r.source_mes_id, r.source_swipe_id, Boolean(r.is_pinned));
                }
            }
        }
    }

    const effectiveThreadStateByEdgeId = summary.effectiveThreadStateByEdgeId;
    const hydrateCandidateIds = idsList => {
        const outMap = new Map();
        if (!idsList || idsList.length === 0) return outMap;
        for (let offset = 0; offset < idsList.length; offset += 400) {
            const chunk = padToBucket(idsList.slice(offset, offset + 400));
            const ph = chunk.map(() => '?').join(',');
            const rows = this._getCachedStmt(
                `SELECT rowid AS _rowid, * FROM edges WHERE edge_id IN (${ph})`,
            ).all(...chunk);
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i];
                if (supersededSet.has(r.edge_id)) continue;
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
                if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
                const ev = effectiveThreadStateByEdgeId.size > 0
                    ? effectiveThreadStateByEdgeId.get(r.edge_id)
                    : undefined;
                if (ev) {
                    outMap.set(r.edge_id, {
                        ...r,
                        thread_status: ev.threadStatus,
                        caused_by_edge_id: ev.hasCausedByOverride ? ev.causedByEdgeId : r.caused_by_edge_id,
                    });
                } else {
                    outMap.set(r.edge_id, r);
                }
            }
        }
        return outMap;
    };

    const activeIdentityKeyArray = safeMode === 'character' && activeIdentityKeys.size > 0
        ? Array.from(activeIdentityKeys)
        : null;
    const deferredCharPublicBatchIds = new Set();
    const loadEpistemicsForBatch = batchById => {
        if (batchById.size === 0) return new Map();
        if (safeMode === 'character') {
            if (!activeIdentityKeyArray) return new Map();
            if (!customScorer) {
                let hasRestrictedOrFb = false;
                for (const [id, row] of batchById.entries()) {
                    if (row.visibility !== 'public' || summary.activeFalseBeliefEdgeIds.has(id)) {
                        hasRestrictedOrFb = true;
                        break;
                    }
                }
                if (!hasRestrictedOrFb) {
                    // Zero restricted/false-belief rows in this batch: skip 48-ID SQL query now and
                    // hydrate epistemics only for the <=6 final packed hits at the end (1 SQL call max).
                    for (const id of batchById.keys()) deferredCharPublicBatchIds.add(id);
                    return new Map();
                }
            }
            // Batch already requires an edge_epistemics query: fetch all batch IDs in one single SQL round-trip.
            return this._loadActiveEpistemicsMapForEdgeIds(
                Array.from(batchById.keys()),
                timeline,
                segmentByBranchId,
                activeIdentityKeyArray,
                batchById,
            );
        }
        // In world_narrator mode, ONLY non-public edges or edges carrying an active false_belief
        // can be gated/annotated by edge_epistemics (skips fetching bystander rows on public edges!).
        const relevantIds = [];
        for (const [id, row] of batchById.entries()) {
            if (row.visibility !== 'public' || summary.activeFalseBeliefEdgeIds.has(id)) {
                relevantIds.push(id);
            }
        }
        if (relevantIds.length === 0) return new Map();
        return this._loadActiveEpistemicsMapForEdgeIds(
            relevantIds,
            timeline,
            segmentByBranchId,
            null,
            batchById,
        );
    };

    // Lazily precompute unambiguous holder token counts only when an `isFbOnly` candidate needs token fallback.
    let holderTokenCounts = null;
    const getHolderTokenCounts = () => {
        if (holderTokenCounts) return holderTokenCounts;
        holderTokenCounts = new Map();
        const seenHolderOwnerGroups = new Set();
        const registerHolderTokens = (rawName, canonicalKey = '') => {
            const clean = String(rawName ?? '').trim();
            if (!clean) return;
            const ownerKey = canonicalKey || normalizeLookupKey(clean);
            if (!ownerKey) return;
            const ownerGroup = (safeMode === 'character' && activeIdentityKeys.has(ownerKey))
                ? '__active_char__'
                : ownerKey;
            if (seenHolderOwnerGroups.has(ownerGroup)) return;
            seenHolderOwnerGroups.add(ownerGroup);
            const tokens = fastNfc(clean).match(/[\p{L}\p{N}]+/gu) ?? [];
            const perHolderSeen = new Set();
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i].toLowerCase();
                if (tok.length < 3 || HOLDER_HONORIFIC_STOPWORDS.has(tok)) continue;
                if (perHolderSeen.has(tok)) continue;
                perHolderSeen.add(tok);
                holderTokenCounts.set(tok, (holderTokenCounts.get(tok) ?? 0) + 1);
            }
        };
        for (const [hKey, entry] of summary.activeFalseBeliefByHolder.entries()) {
            registerHolderTokens(entry.holderRaw || hKey, hKey);
        }
        if (activeCharacter) registerHolderTokens(activeCharacter, normChar);
        if (Array.isArray(presentCharacters)) {
            for (let i = 0; i < presentCharacters.length; i++) {
                registerHolderTokens(presentCharacters[i]);
            }
        }
        return holderTokenCounts;
    };

    let falseBeliefCount = 0;
    let filteredSecretCount = 0;
    let visibleFtsCount = 0;
    const evaluatedIds = new Set();
    const scoredCandidates = [];
    const allowedOpenThreads = [];
    const contentTerms = queryTerms.contentTerms;
    const cleanQueryNorm = fastNfc(effectiveQuery).replace(/[’']/g, "'");
    const queryBoundaryNorm = cleanQueryNorm.replace(/\s+/g, ' ').trim();
    const queryBoundaryLower = queryBoundaryNorm.toLowerCase();
    const queryEntityMatchCache = new Map();
    const entityTextDfCache = entityDf?.entityTextDfCache ?? new Map();

    // [M6.2] Unicode word-boundary matching (with CJK >= 2 support) so 3-char keys
    // ("ore", "inn", "ash", "key") never false-match inside "more", "dinner", "crash", "monkey".
    // O(1) substring pre-filter avoids compiling Unicode RegExps for non-matching unique object_keys.
    const isEntityKeyInQuery = key => {
        if (!key || !queryBoundaryNorm) return false;
        if (!queryBoundaryLower.includes(key)) return false;
        let hit = queryEntityMatchCache.get(key);
        if (hit === undefined) {
            hit = isKnowerTermInText(key, queryBoundaryNorm);
            queryEntityMatchCache.set(key, hit);
        }
        return hit;
    };

    // [H3] Visible-corpus full-text DF lookup for matched entity keys (reuses vdfByExpr &
    // L1-cached entityTextDfCache when already scanned, otherwise 1 fast posting-list intersection).
    const getVisibleEntityTextDf = (entityKey, structDf) => {
        if (!entityDf || visibleCorpusTotal < 8 || !entityKey) return 0;
        // Already at minimum IDF scale (0.15) from structured DF alone: skip extra FTS lookup.
        if (structDf / visibleCorpusTotal >= 0.55) return structDf;
        let cached = entityTextDfCache.get(entityKey);
        if (cached !== undefined) return cached;
        const phraseExpr = buildFtsPhraseFromEntityKey(entityKey);
        if (!phraseExpr) {
            entityTextDfCache.set(entityKey, 0);
            return 0;
        }
        let vdf = vdfByExpr.get(phraseExpr);
        if (vdf === undefined) {
            // Upper-bound short-circuit: phrase DF cannot exceed the DF of any constituent word.
            const cleanPhrase = phraseExpr.slice(1, -1);
            if (cleanPhrase.includes(' ')) {
                const words = cleanPhrase.split(' ');
                for (let w = 0; w < words.length; w++) {
                    const wVdf = vdfByExpr.get(`"${words[w]}"`);
                    if (wVdf !== undefined && wVdf <= structDf) {
                        return wVdf;
                    }
                }
            }
            const ftsDataVer = summary.dataVer ?? 0;
            const globalPhraseDf = this._getFtsCountForExpr(ftsDataVer, phraseExpr);
            if (globalPhraseDf <= 0) {
                vdf = 0;
            } else if (!hasNonVisibleGlobalRows) {
                vdf = globalPhraseDf;
            } else if (globalPhraseDf <= structDf || (globalPhraseDf / visibleCorpusTotal) <= 0.15) {
                // Upper-bound short-circuit: visible text DF cannot exceed global phrase DF
                // (and <=15% ratio always maps to full IDF scale 1.0).
                vdf = globalPhraseDf;
            } else {
                vdf = 0;
                const rowids = this._getFtsRowidsForExpr(ftsDataVer, phraseExpr);
                if (rowids) {
                    if (entityDf.countVisibleForSortedRowids) {
                        vdf = entityDf.countVisibleForSortedRowids(phraseExpr, rowids);
                    } else {
                        for (let i = 0; i < rowids.length; i++) {
                            if (entityDf.lookupVisibleEdgeIdByRowid(rowids[i]) !== undefined) {
                                vdf += 1;
                            }
                        }
                    }
                }
            }
            vdfByExpr.set(phraseExpr, vdf);
        }
        if (entityTextDfCache.size >= 128) entityTextDfCache.clear();
        entityTextDfCache.set(entityKey, vdf);
        return vdf;
    };

    const computeEffectiveEntityScale = entityKey => {
        if (!entityDf) return { scale: 1.0, effectiveRatio: 0 };
        const structDf = entityDf.entityDf.get(entityKey) ?? 1;
        const textDf = getVisibleEntityTextDf(entityKey, structDf);
        const effDf = Math.max(structDf, textDf);
        const scale = computeEntityIdfScale(effDf, entityDf.visibleTotal);
        const effectiveRatio = entityDf.visibleTotal > 0 ? effDf / entityDf.visibleTotal : 0;
        return { scale, effectiveRatio };
    };

    const evaluateBatch = (batchById, epByEdge, hasFtsHits) => {
        for (const [id, rawRow] of batchById.entries()) {
            if (evaluatedIds.has(id)) continue;
            evaluatedIds.add(id);

            const eps = epByEdge.get(id) ?? [];
            const gate = evaluateEdgeEpistemicGate(rawRow, eps, {
                characterMode: safeMode,
                activeIdentityKeys,
                presentKeys,
                knowerNorm,
                knowerMatchCache,
                branchDepthById,
                currentClock,
            });

            if (!gate.allowed) {
                if (gate.filteredSecret) filteredSecretCount += 1;
                if (pass1FtsRawIdSet.has(id)) pass1SkippedOrFilteredFtsCount += 1;
                continue;
            }
            if (gate.hasFalseBelief) falseBeliefCount += 1;

            const isOpen = isUnresolvedThreadRow(rawRow);
            const isFbOnly = Boolean(gate.isFalseBeliefOnly);
            const visibleFactText = isFbOnly
                ? gate.primaryBelief.believedFactText
                : rawRow.fact_text;

            // Compute lexical & entity scores BEFORE minSalience (safely: for false_belief-only views,
            // NEVER read rawRow.subject_raw, rawRow.object_raw, rawRow.fact_text, or rawRow.arc_id!).
            let ftsScore = 0;
            let lexicalSignal = 0;
            let nonFtsLexicalSignal = 0;
            let entityBonus = 0;
            let hasStrongEntityMatch = false;
            let hasMultiTermEpsilonConsensus = false;
            const overlapTerms = contentTerms.length > 0
                ? contentTerms
                : (queryTerms.temporalPhrases ?? []);
            if (!isChitchat) {
                if (isFbOnly) {
                    const pb = gate.primaryBelief;
                    const overlap = scoreTextOverlap(`${pb.holderRaw} ${pb.believedFactText}`, overlapTerms);
                    lexicalSignal = overlap;
                    ftsScore = overlap * 3.0;
                    let holderMatched = false;
                    if (pb.holderKey && isEntityKeyInQuery(pb.holderKey)) {
                        holderMatched = true;
                    }
                    if (!holderMatched && safeMode === 'character' && cleanQueryNorm) {
                        for (const aliasKey of activeIdentityKeys) {
                            if (aliasKey.length >= 3 && !HOLDER_HONORIFIC_STOPWORDS.has(aliasKey) && isKnowerTermInText(aliasKey, cleanQueryNorm)) {
                                holderMatched = true;
                                break;
                            }
                        }
                    }
                    if (!holderMatched && cleanQueryNorm && pb.holderRaw) {
                        const hCounts = getHolderTokenCounts();
                        const hTokens = fastNfc(pb.holderRaw).match(/[\p{L}\p{N}]+/gu) ?? [];
                        for (let t = 0; t < hTokens.length; t++) {
                            const rawTok = hTokens[t];
                            const tokLower = rawTok.toLowerCase();
                            if (tokLower.length < 3 || HOLDER_HONORIFIC_STOPWORDS.has(tokLower)) continue;
                            if ((hCounts.get(tokLower) ?? 0) > 1) continue;
                            if (isKnowerTermInText(rawTok, cleanQueryNorm)) {
                                holderMatched = true;
                                break;
                            }
                        }
                    }
                    if (holderMatched) {
                        entityBonus += 0.20;
                        hasStrongEntityMatch = true;
                    }
                } else {
                    ftsScore = ftsScoreById.get(id) ?? 0;
                    if (poisonedRareSpecs.length > 0 && rawRow._rowid !== undefined) {
                        let matchedSpecs = null;
                        for (let pIdx = 0; pIdx < poisonedRareSpecs.length; pIdx++) {
                            const entry = poisonedRareSpecs[pIdx];
                            if (hasRowidInSortedArray(entry.rowids, rawRow._rowid)) {
                                if (!matchedSpecs) matchedSpecs = [entry.termSpec];
                                else matchedSpecs.push(entry.termSpec);
                            }
                        }
                        if (matchedSpecs) {
                            ftsScore += computeVisibleBm25ForRow(rawRow, matchedSpecs);
                        }
                    }
                    if (ftsScore === 0 && epsilonFtsRowidArrays.length > 0 && rawRow._rowid !== undefined) {
                        for (let eIdx = 0; eIdx < epsilonFtsRowidArrays.length; eIdx++) {
                            if (hasRowidInSortedArray(epsilonFtsRowidArrays[eIdx], rawRow._rowid)) {
                                ftsScore = 2e-6;
                                break;
                            }
                        }
                    }

                    // Chat-Only homogeneous-corpus consensus guard (`hasStaticVaults !== true` ONLY):
                    // if an edge matched FTS5 but was epsilon-clamped solely because every visible
                    // edge shares the same domain vocabulary, preserve it as a genuine lexical match
                    // using strict whole-token matching (CJK >= 2 via substring) while excluding
                    // active 1-on-1 speaker tokens and NEVER bypassing Full-Stack static reclamation.
                    if (hasStaticVaults !== true && ftsScore > 0 && ftsScore < EPSILON_FTS_FLOOR && contentTerms.length >= 3) {
                        const hay = fastNfc(`${rawRow.subject_raw} ${rawRow.object_raw} ${rawRow.fact_text}`).toLowerCase();
                        const isAsciiHay = !NON_ASCII_RE.test(hay);
                        const hayTokenSet = new Set(
                            (isAsciiHay ? hay.match(/[a-z0-9]+/g) : hay.match(/[\p{L}\p{N}]+/gu)) ?? [],
                        );
                        let eligibleContentCount = 0;
                        let matchedContentCount = 0;
                        for (let t = 0; t < contentTerms.length; t++) {
                            const term = contentTerms[t];
                            if (activeSpeakerTermSet && activeSpeakerTermSet.has(`"${term}"`)) continue;
                            eligibleContentCount += 1;
                            if (CJK_SCRIPT_RE.test(term)) {
                                if (term.length >= 2 && hay.includes(term)) matchedContentCount += 1;
                            } else if (hayTokenSet.has(term)) {
                                matchedContentCount += 1;
                            }
                        }
                        if (
                            eligibleContentCount >= 3
                            && matchedContentCount >= 3
                            && (matchedContentCount / eligibleContentCount) >= 0.60
                        ) {
                            hasMultiTermEpsilonConsensus = true;
                        }
                    }

                    if (isSmallVisibleCorpus ? ftsScore > 0 : (ftsScore >= EPSILON_FTS_FLOOR || hasMultiTermEpsilonConsensus)) {
                        visibleFtsCount += 1;
                    }

                    if (ftsScore > 0) {
                        lexicalSignal = customScorer
                            ? Math.min(1.0, Math.log1p(ftsScore) / 3.0)
                            : Math.min(1.0, Math.log1p(ftsScore) / 3.5);
                    } else if (!hasFtsHits && overlapTerms.length > 0) {
                        const overlap = scoreTextOverlap(
                            `${rawRow.subject_raw} ${rawRow.object_raw} ${rawRow.fact_text} ${rawRow.story_time_label ?? ''} ${rawRow.event_time_label ?? ''}`,
                            overlapTerms,
                        );
                        lexicalSignal = overlap * 0.6;
                        nonFtsLexicalSignal = lexicalSignal;
                    }
                    if (queryBoundaryNorm) {
                        const subjectMatched = Boolean(
                            rawRow.subject_key && isEntityKeyInQuery(rawRow.subject_key),
                        );
                        const objectMatched = Boolean(
                            rawRow.object_key && isEntityKeyInQuery(rawRow.object_key),
                        );
                        const subInfo = subjectMatched
                            ? computeEffectiveEntityScale(rawRow.subject_key)
                            : { scale: 1.0, effectiveRatio: 0 };
                        const objInfo = objectMatched
                            ? (rawRow.object_key === rawRow.subject_key
                                ? subInfo
                                : computeEffectiveEntityScale(rawRow.object_key))
                            : { scale: 1.0, effectiveRatio: 0 };
                        if (subjectMatched) {
                            entityBonus += 0.25 * subInfo.scale;
                        }
                        if (objectMatched) {
                            entityBonus += 0.15 * objInfo.scale;
                        }
                        const isStrongEntityKey = (matched, key, info) => {
                            if (!matched || info.scale < 0.5) return false;
                            if (
                                !isSmallVisibleCorpus
                                && safeMode === 'character'
                                && activeIdentityKeys.has(key)
                                && info.effectiveRatio >= 0.30
                            ) {
                                return false;
                            }
                            return true;
                        };
                        hasStrongEntityMatch =
                            isStrongEntityKey(subjectMatched, rawRow.subject_key, subInfo)
                            || isStrongEntityKey(objectMatched, rawRow.object_key, objInfo);
                    }
                }
            }

            const rawSalience = customScorer
                ? Number(customScorer(hydrateEdgeRow(rawRow, eps), {
                    currentTick: effectiveTick,
                    activeArcIds: summary.activeArcIds,
                    queryText: effectiveQuery,
                    latestTurnText: effectiveLatest,
                }))
                : computeDefaultSalience(rawRow, {
                    currentTick: effectiveTick,
                    activeArcIds: summary.activeArcIds,
                });
            const salience = Number.isFinite(rawSalience) ? clamp(rawSalience, 0, 1) : 0;
            const denseRank = (!isFbOnly && !isChitchat) ? (denseRankById.get(id) ?? 0) : 0;
            const denseCal = (!isFbOnly && !isChitchat && denseRank > 0) ? (denseCalById.get(id) ?? 0) : 0;
            const hasDenseHit = denseRank > 0 && denseCal >= safeDenseMinCal;
            const denseBoost = hasDenseHit
                ? (EPISODIC_DENSE_BOOST_WEIGHT * clamp(denseCal, 0, 1) * (1 / (1 + 0.20 * (denseRank - 1))))
                : 0;

            // P0-2: Decouple minSalience pruning from real lexical or calibrated dense hits when no customScorer is supplied.
            // Guard against epsilon-IDF (~2e-6) noise on corpora with >= 8 visible edges.
            const ftsBypassesMinSalience = isSmallVisibleCorpus
                ? ftsScore > 0
                : (ftsScore >= EPSILON_FTS_FLOOR || hasMultiTermEpsilonConsensus);
            if (salience < safeMinSalience && (customScorer || isChitchat || (!ftsBypassesMinSalience && !hasDenseHit))) continue;

            if (isOpen && includeOpenThreads) {
                allowedOpenThreads.push({
                    edgeId: rawRow.edge_id,
                    sourceMesId: rawRow.source_mes_id,
                    validFromTick: rawRow.valid_from_tick,
                    rawRow,
                    gate,
                    isFbOnly,
                    visibleFactText,
                    salience,
                    ftsScore,
                    denseCal,
                    hasDenseHit,
                    entityBonus,
                    hasStrongEntityMatch,
                    hasMultiTermEpsilonConsensus,
                    _formatLine: gate.formatLine,
                });
            }

            if (isChitchat) continue;

            const combinedScore = customScorer
                ? ((lexicalSignal * 0.65) + (salience * 0.55) + entityBonus + (isOpen ? 0.12 : 0))
                : ((lexicalSignal * 1.50) + (salience * 0.30) + entityBonus + denseBoost + (isOpen ? 0.06 : 0));

            scoredCandidates.push({
                rawRow,
                gate,
                isFbOnly,
                isOpen,
                visibleFactText,
                salience,
                ftsScore,
                denseCal,
                hasDenseHit,
                nonFtsLexicalSignal,
                entityBonus,
                hasStrongEntityMatch,
                hasMultiTermEpsilonConsensus,
                score: combinedScore,
                sourceMesId: rawRow.source_mes_id,
                edgeId: rawRow.edge_id,
            });
        }
    };

    const batchHasFtsHits = anyVisibleFtsHit || ftsScoreById.size > 0;

    // --- Optional Hybrid Kestrel Int8 Dense Retrieval (strictly post-isChitchat & post-epistemic-gate) ---
    const denseRankById = new Map();
    const denseCalById = new Map();
    const cleanQueryEmbedderId = String(queryEmbedderId ?? '').trim();
    const hasQueryVec = (queryVec instanceof Float32Array) && queryVec.length > 0;
    const hasDenseCalibrator = typeof queryCalibrateCosine === 'function';
    const safeDenseMinCal = Number.isFinite(Number(denseMinCal))
        ? Number(denseMinCal)
        : EPISODIC_DENSE_MIN_CAL;
    const canUseDense = Boolean(
        !customScorer
        && !isChitchat
        && (contentTerms.length > 0 || queryTerms.contentExpressions.length > 0)
        && this._hasEdgeEmbeddingsTable
        && this._stmts.getEdgeEmbeddingsByModelDim
        && hasQueryVec
        && cleanQueryEmbedderId
        && (hasDenseCalibrator || allowUncalibratedDense === true),
    );
    if (canUseDense) {
        const embMatrix = getCachedEdgeEmbeddingMatrix(
            this,
            summary.dataVer ?? 0,
            cleanQueryEmbedderId,
            queryVec.length,
        );
        if (embMatrix && embMatrix.count > 0) {
            const eligibleDenseIds = [];
            const matrixIdxByEdgeId = new Map();
            for (let i = 0; i < embMatrix.count; i++) {
                const eid = embMatrix.edgeIds[i];
                if (supersededSet.has(eid)) continue;
                const until = embMatrix.validUntils[i];
                if (until !== null && until <= effectiveTick) continue;
                if (!this._isRowOnTimeline(
                    embMatrix.branchIds[i],
                    embMatrix.mesIds[i],
                    embMatrix.swipeIds[i],
                    segmentByBranchId,
                    timeline.effectiveSwipes,
                    Boolean(embMatrix.isPinnedFlags[i]),
                    timeline.branchId,
                )) {
                    continue;
                }
                eligibleDenseIds.push(eid);
                matrixIdxByEdgeId.set(eid, i);
            }
            if (eligibleDenseIds.length > 0) {
                const denseBatch = hydrateCandidateIds(eligibleDenseIds);
                if (denseBatch.size > 0) {
                    const denseEpMap = loadEpistemicsForBatch(denseBatch);
                    const denseScored = [];
                    for (const [eid, rawRow] of denseBatch.entries()) {
                        const eps = denseEpMap.get(eid) ?? [];
                        const gate = evaluateEdgeEpistemicGate(rawRow, eps, {
                            characterMode: safeMode,
                            activeIdentityKeys,
                            presentKeys,
                            knowerNorm,
                            knowerMatchCache,
                            branchDepthById,
                            currentClock,
                        });
                        // Fail-closed: NEVER compute dot-product on unauthorized or false_belief-only rows!
                        if (!gate.allowed || gate.isFalseBeliefOnly) continue;
                        const mIdx = matrixIdxByEdgeId.get(eid);
                        if (mIdx === undefined) continue;
                        const rawDot = dotFloat32Int8(
                            queryVec,
                            embMatrix.matrixInt8,
                            mIdx * embMatrix.dim,
                            embMatrix.dim,
                            embMatrix.scales[mIdx],
                        );
                        const cal = hasDenseCalibrator ? Number(queryCalibrateCosine(rawDot)) : rawDot;
                        if (!Number.isFinite(cal) || cal < safeDenseMinCal) continue;
                        denseScored.push({ eid, cal });
                    }
                    if (denseScored.length > 0) {
                        denseScored.sort((a, b) =>
                            (Math.abs(b.cal - a.cal) > 1e-9 ? b.cal - a.cal : 0)
                            || a.eid.localeCompare(b.eid),
                        );
                        const denseLimit = Math.max(24, safeMaxEdges * 3);
                        const take = Math.min(denseScored.length, denseLimit);
                        for (let i = 0; i < take; i++) {
                            const { eid, cal } = denseScored[i];
                            denseRankById.set(eid, i + 1);
                            denseCalById.set(eid, cal);
                            candidateIdSet.add(eid);
                        }
                    }
                }
            }
        }
    }

    if (candidateIdSet.size > 0) {
        const batch1 = hydrateCandidateIds(Array.from(candidateIdSet));
        if (pass1FtsRawIdSet.size > 0) {
            for (const rawId of pass1FtsRawIdSet) {
                if (!batch1.has(rawId)) pass1SkippedOrFilteredFtsCount += 1;
            }
        }
        if (batch1.size > 0) {
            const ep1 = loadEpistemicsForBatch(batch1);
            evaluateBatch(batch1, ep1, batchHasFtsHits);
        }
    }

    // Starvation-safe FTS5 Pass 2: never skip Pass 2 when Pass 1 was filled with
    // off-timeline/superseded/unauthorized rows (`pass1SkippedOrFilteredFtsCount > 0`)!
    const ftsTailHasRealHits = isSmallVisibleCorpus
        || ftsTailBm25 >= EPSILON_FTS_FLOOR
        || pass1SkippedOrFilteredFtsCount > 0;
    if (!isChitchat && ftsExpr && ftsSaturated && ftsTailHasRealHits && visibleFtsCount < safeMaxEdges && !customScorer) {
        const fallbackFtsRows = this._queryFilteredFtsFallback({
            ftsExpr,
            timeline,
            effectiveTick,
            supersededSet,
            safeMode,
            activeIdentityKeys,
            presentKeys,
            knowerNorm,
            limit: Math.max(48, safeMaxEdges * 4),
        });
        const extraIds = [];
        for (let i = 0; i < fallbackFtsRows.length; i++) {
            const r = fallbackFtsRows[i];
            if (supersededSet.has(r.edge_id)) continue;
            const bm25Pos = Math.max(0, -(Number(r.fts_rank) || 0));
            if (!ftsScoreById.has(r.edge_id)) ftsScoreById.set(r.edge_id, bm25Pos);
            if (!evaluatedIds.has(r.edge_id)) extraIds.push(r.edge_id);
        }
        if (extraIds.length > 0) {
            const batch2 = hydrateCandidateIds(extraIds);
            if (batch2.size > 0) {
                const ep2 = loadEpistemicsForBatch(batch2);
                evaluateBatch(batch2, ep2, ftsScoreById.size > 0);
            }
        }
    }

    // P0-1 Zero-lexical & epsilon-IDF filler gate (ONLY when !customScorer && !isChitchat && query has content terms/expressions).
    // [M6.1] Compute topFtsScore strictly from real FTS hits (`!c.isFbOnly`) so synthetic
    // `isFbOnly` overlap (`overlap * 3.0`) cannot flip `useStrictFtsFloor` on tiny corpora (`N < 8`).
    let topFtsScore = 0;
    for (let i = 0; i < scoredCandidates.length; i++) {
        if (!scoredCandidates[i].isFbOnly && scoredCandidates[i].ftsScore > topFtsScore) {
            topFtsScore = scoredCandidates[i].ftsScore;
        }
    }
    const useStrictFtsFloor = topFtsScore >= 1.5 || visibleCorpusTotal >= 8;
    const hasRealFtsHit = item => (
        useStrictFtsFloor
            ? (item.ftsScore >= EPSILON_FTS_FLOOR || Boolean(item.hasMultiTermEpsilonConsensus))
            : item.ftsScore > 0
    );
    const isDirectMatch = item => hasRealFtsHit(item) || Boolean(item.hasStrongEntityMatch) || Boolean(item.hasDenseHit);
    // [M6.3] Align padding-gate query signal with `isDirectMatch` (+ real non-FTS overlap) so
    // epsilon-IDF (~2e-6) and decayed ubiquitous entityBonus (0.0375) never bypass the padding gate.
    const hasQuerySignal = item =>
        isDirectMatch(item)
        || (!item.isFbOnly && (item.nonFtsLexicalSignal ?? 0) >= 0.08);

    let activeCandidates = scoredCandidates;
    let filterExtraThreadsByLexical = false;
    let applyRelevanceTierSort = false;
    if (!customScorer && !isChitchat && (contentTerms.length > 0 || queryTerms.contentExpressions.length > 0)) {
        if (hasStaticVaults === true) {
            activeCandidates = scoredCandidates.filter(isDirectMatch);
            if (!includeOpenThreadsOnChitchat) {
                filterExtraThreadsByLexical = true;
            }
            applyRelevanceTierSort = true;
        } else if (scoredCandidates.some(isDirectMatch)) {
            // Chat-Only (`hasStaticVaults === false`): preserve recent/salient timeline continuity
            // strictly AFTER real lexical matches (Tier 2) and strong entity matches (Tier 1)
            // so lexical/entity hits are never evicted while unused slots still provide scene continuity.
            applyRelevanceTierSort = true;
        }
    }

    const hasPotentialThreads = filterExtraThreadsByLexical
        ? allowedOpenThreads.some(isDirectMatch)
        : allowedOpenThreads.length > 0;

    // Intentionally keep L2789 active-hit gate intact: phrasing-disjoint pure-retrospective turns
    // with zero active candidates/threads (e.g., on hasStaticVaults=true) remain gated out rather
    // than bypassing the active Zero-Noise Gate.
    if (activeCandidates.length === 0 && !hasPotentialThreads) {
        return {
            injectedPrompt: '',
            hits: [],
            openThreads: [],
            tokenEstimate: 0,
            latencyMs: performance.now() - t0,
            gatedOut: true,
            telemetry: {
                branchId: timeline.branchId,
                headMesId: timeline.headMesId,
                currentTick: effectiveTick,
                narrativeClock: { timeEpoch: currentClock.timeEpoch, storyDay: currentClock.storyDay },
                activeEdgeCount: summary.activeEdgeCount,
                supersededCount: summary.supersededCount,
                openThreadCount: summary.openThreadCount,
                falseBeliefCount,
                filteredSecretCount,
            },
        };
    }

    const useUnifiedHybridTier = denseRankById.size > 0;
    activeCandidates.sort((a, b) => {
        if (applyRelevanceTierSort) {
            const aTier = useUnifiedHybridTier
                ? (isDirectMatch(a) ? 1 : 0)
                : (hasRealFtsHit(a) ? 2 : ((a.hasStrongEntityMatch || a.hasDenseHit) ? 1 : 0));
            const bTier = useUnifiedHybridTier
                ? (isDirectMatch(b) ? 1 : 0)
                : (hasRealFtsHit(b) ? 2 : ((b.hasStrongEntityMatch || b.hasDenseHit) ? 1 : 0));
            if (bTier !== aTier) return bTier - aTier;
        }
        return (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : 0)
            || (b.salience - a.salience)
            || (b.sourceMesId - a.sourceMesId)
            || a.edgeId.localeCompare(b.edgeId);
    });

    allowedOpenThreads.sort((a, b) =>
        (b.salience - a.salience)
        || (b.validFromTick - a.validFromTick)
        || a.edgeId.localeCompare(b.edgeId),
    );

    const buildHitPayload = (cand, renderedLine) => {
        const r = cand.rawRow;
        const fb = cand.isFbOnly;
        return {
            edgeId: r.edge_id,
            branchId: r.branch_id,
            sourceMesId: r.source_mes_id,
            sourceSwipeId: r.source_swipe_id,
            subjectKey: fb ? cand.gate.primaryBelief.holderKey : r.subject_key,
            subjectRaw: fb ? cand.gate.primaryBelief.holderRaw : r.subject_raw,
            predicate: fb ? 'believes' : r.predicate,
            objectKey: fb ? '' : r.object_key,
            objectRaw: fb ? '' : r.object_raw,
            factText: cand.visibleFactText,
            edgeKind: r.edge_kind,
            validFromTick: r.valid_from_tick,
            validUntilTick: r.valid_until_tick,
            storyTimeLabel: r.story_time_label,
            eventTimeLabel: fb ? '' : (r.event_time_label ?? ''),
            timeEpoch: (fb && r.visibility !== 'public') ? 0 : (Number.isFinite(Number(r.time_epoch)) ? Number(r.time_epoch) : 0),
            storyDay: (fb && r.visibility !== 'public') ? 0 : (Number.isFinite(Number(r.story_day)) ? Number(r.story_day) : 0),
            eventDay: fb ? null : (r.event_day !== null && r.event_day !== undefined ? Number(r.event_day) : null),
            arcId: (fb && r.visibility !== 'public') ? '' : r.arc_id,
            causedByEdgeId: r.caused_by_edge_id,
            threadStatus: r.thread_status,
            visibility: r.visibility,
            sceneLocationKey: fb ? '' : r.scene_location_key,
            origin: normalizeEdgeOrigin(r.origin),
            isPinned: Boolean(r.is_pinned),
            baseSalience: r.base_salience,
            recallCount: r.recall_count,
            lastRecalledTick: r.last_recalled_tick,
            salience: cand.salience,
            ftsScore: cand.ftsScore,
            entityBonus: cand.entityBonus,
            score: cand.score,
            epistemicView: cand.gate.epistemicView,
            isFalseBelief: fb,
            believedFactText: fb ? cand.gate.primaryBelief.believedFactText : '',
            renderedLine,
            epistemics: cand.gate.sanitizedEpistemics,
        };
    };

    // Option B: BM25-ratio-guarded retrospective/mixed historical fallback over active-timeline
    // `edge_supersessions` (zero schema changes, zero `bumpRecall`, strictly fail-closed epistemics).
    const historicalIntent = (!customScorer && !isChitchat && summary.supersededCount > 0 && (contentTerms.length > 0 || queryTerms.contentExpressions.length > 0))
        ? classifyHistoricalQueryIntent(effectiveLatest)
        : 'none';
    const selectedHistEntries = [];
    const histHeader = '### Historical / Superseded Context (NOT current state)';
    let histReserveTokens = 0;
    const histMaxItems = 2;
    const histMaxBudget = Math.floor(safeBudget * 0.35);

    if (historicalIntent !== 'none' && histMaxBudget >= 24) {
        // 1. Resolve winning active-timeline supersession per superseded_edge_id across ALL valid segments,
        //    filtering `reason === 'manual'` ONLY AFTER choosing the winner so an earlier non-manual
        //    supersession never resurrects behind a later manual retraction.
        const winningSupByOldId = new Map();
        for (let segIdx = 0; segIdx < timeline.segments.length; segIdx++) {
            const seg = timeline.segments[segIdx];
            if (seg.maxMesId < 0) continue;
            const supRows = this._stmts.getSupersessionsInSegment.all(seg.branchId, seg.maxMesId);
            for (let i = 0; i < supRows.length; i++) {
                const s = supRows[i];
                const expectedSwipe = timeline.effectiveSwipes.get(s.source_mes_id) ?? 0;
                if (s.source_swipe_id !== expectedSwipe) continue;
                const prev = winningSupByOldId.get(s.superseded_edge_id);
                if (
                    !prev
                    || s.superseded_at_tick > prev.s.superseded_at_tick
                    || (s.superseded_at_tick === prev.s.superseded_at_tick && s.source_mes_id > prev.s.source_mes_id)
                    || (s.superseded_at_tick === prev.s.superseded_at_tick && s.source_mes_id === prev.s.source_mes_id && segIdx >= prev.segIdx)
                ) {
                    winningSupByOldId.set(s.superseded_edge_id, { s, segIdx });
                }
            }
        }

        const eligibleSupByOldId = new Map();
        const predsByNewId = new Map();
        for (const [oldId, entry] of winningSupByOldId.entries()) {
            const reason = String(entry.s.reason ?? 'superseded').trim().toLowerCase();
            if (reason === 'manual') continue;
            eligibleSupByOldId.set(oldId, entry.s);
            const newId = entry.s.superseding_edge_id;
            if (newId) {
                let list = predsByNewId.get(newId);
                if (!list) {
                    list = [];
                    predsByNewId.set(newId, list);
                }
                list.push(oldId);
            }
        }

        if (eligibleSupByOldId.size > 0) {
            const eligibleSupIds = Array.from(eligibleSupByOldId.keys());
            const supIdsJson = JSON.stringify(eligibleSupIds);
            const sqlFtsScoreById = new Map();
            const histRowById = new Map();

            // [H2]-safe, starvation-free FTS5 constrained directly to eligible superseded edge_ids.
            if (ftsExpr) {
                try {
                    const histFtsRows = this._getCachedStmt(
                        `SELECT e.rowid AS _rowid, e.*, bm25(edges_fts, ${this._edgesFtsBm25Weights}) AS fts_rank `
                        + `FROM edges_fts JOIN edges e ON e.edge_id = edges_fts.edge_id `
                        + `WHERE edges_fts MATCH ? AND e.edge_id IN (SELECT value FROM json_each(?)) `
                        + `ORDER BY fts_rank ASC LIMIT 64`,
                    ).all(ftsExpr, supIdsJson);
                    for (let i = 0; i < histFtsRows.length; i++) {
                        const r = histFtsRows[i];
                        histRowById.set(r.edge_id, r);
                        sqlFtsScoreById.set(r.edge_id, Math.max(0, -(Number(r.fts_rank) || 0)));
                    }
                } catch {
                    // Safe fallback if exotic syntax trips FTS5.
                }
            }

            // Whenever poisoned rare terms exist (even when `ftsExpr` is non-empty!), hydrate any
            // remaining eligible superseded rows (intentionally capped at <= 256 for bounded query
            // latency; very long chats past 256 superseded edges gracefully skip extra hydration).
            if (poisonedRareSpecs.length > 0 && eligibleSupIds.length <= 256) {
                const missingIds = eligibleSupIds.filter(id => !histRowById.has(id));
                if (missingIds.length > 0) {
                    const missingRows = this._getCachedStmt(
                        `SELECT rowid AS _rowid, * FROM edges WHERE edge_id IN (SELECT value FROM json_each(?))`,
                    ).all(JSON.stringify(missingIds));
                    for (let i = 0; i < missingRows.length; i++) {
                        const r = missingRows[i];
                        histRowById.set(r.edge_id, r);
                    }
                }
            }

            // Also include any active-timeline superseded false_belief rows for authorized holders
            // (so false_belief holders can recall believedFactText without relying on hidden ground-truth FTS5).
            // Intentionally bounded by the same <= 256 eligible-superseded latency cap.
            const candidateFbHolderKeys = safeMode === 'character'
                ? Array.from(activeIdentityKeys)
                : null;
            if (eligibleSupIds.length <= 256) {
                const fbSupRows = candidateFbHolderKeys && candidateFbHolderKeys.length > 0
                    ? this._getCachedStmt(
                        `SELECT DISTINCT e.rowid AS _rowid, e.* FROM edge_epistemics ee `
                        + `JOIN edges e ON e.edge_id = ee.edge_id `
                        + `WHERE ee.epistemic_state = 'false_belief' `
                        + `AND ee.holder_key IN (SELECT value FROM json_each(?)) `
                        + `AND e.edge_id IN (SELECT value FROM json_each(?))`,
                    ).all(JSON.stringify(candidateFbHolderKeys), supIdsJson)
                    : (safeMode === 'world_narrator'
                        ? this._getCachedStmt(
                            `SELECT DISTINCT e.rowid AS _rowid, e.* FROM edge_epistemics ee `
                            + `JOIN edges e ON e.edge_id = ee.edge_id `
                            + `WHERE ee.epistemic_state = 'false_belief' `
                            + `AND e.edge_id IN (SELECT value FROM json_each(?))`,
                        ).all(supIdsJson)
                        : []);
                for (let i = 0; i < fbSupRows.length; i++) {
                    const r = fbSupRows[i];
                    if (!histRowById.has(r.edge_id)) histRowById.set(r.edge_id, r);
                }
            }

            const onTimelineHistRowById = new Map();
            for (const [eid, row] of histRowById.entries()) {
                if (!this._isRowOnTimeline(
                    row.branch_id,
                    row.source_mes_id,
                    row.source_swipe_id,
                    segmentByBranchId,
                    timeline.effectiveSwipes,
                    Boolean(row.is_pinned),
                    timeline.branchId,
                )) {
                    continue;
                }
                onTimelineHistRowById.set(eid, row);
            }

            if (onTimelineHistRowById.size > 0) {
                // Unconditional epistemic load for ALL historical candidates (including `public` rows!),
                // because `summary.activeFalseBeliefEdgeIds` excludes superseded edges.
                const histEpByEdge = this._loadActiveEpistemicsMapForEdgeIds(
                    Array.from(onTimelineHistRowById.keys()),
                    timeline,
                    segmentByBranchId,
                    activeIdentityKeyArray,
                    onTimelineHistRowById,
                );

                // Compute topActiveFts strictly from non-false_belief direct active hits.
                let topActiveFts = 0;
                const activeAnchorCandidates = [];
                for (let i = 0; i < activeCandidates.length; i++) {
                    const c = activeCandidates[i];
                    if (c.isFbOnly) continue;
                    if (c.ftsScore > topActiveFts) topActiveFts = c.ftsScore;
                    if ((hasRealFtsHit(c) || Boolean(c.hasStrongEntityMatch)) && activeAnchorCandidates.length < safeMaxEdges) {
                        activeAnchorCandidates.push(c);
                    }
                }
                const minHistFts = topActiveFts > 0
                    ? Math.max(isSmallVisibleCorpus ? 0 : EPSILON_FTS_FLOOR, topActiveFts * 0.75)
                    : (isSmallVisibleCorpus ? 0 : EPSILON_FTS_FLOOR);

                // Structural anchor sets for `mixed` intent (blocks unanchored generic-noun/ubiquitous-subject hits).
                // Built strictly from non-false_belief direct active hits so hidden lineage never leaks.
                let activeAncestorIds = null;
                let activeStrongEntities = null;
                let activeArcIds = null;
                if (historicalIntent === 'mixed') {
                    activeAncestorIds = new Set();
                    activeStrongEntities = new Set();
                    activeArcIds = new Set();
                    const queue = [];
                    const visited = new Set();
                    const isStrongAnchorKey = key => {
                        if (!key) return false;
                        const info = computeEffectiveEntityScale(key);
                        if (info.scale < 0.5) return false;
                        if (
                            !isSmallVisibleCorpus
                            && safeMode === 'character'
                            && activeIdentityKeys.has(key)
                            && info.effectiveRatio >= 0.30
                        ) {
                            return false;
                        }
                        return true;
                    };
                    for (let i = 0; i < activeAnchorCandidates.length; i++) {
                        const c = activeAnchorCandidates[i];
                        const r = c.rawRow;
                        if (isStrongAnchorKey(r.subject_key)) {
                            activeStrongEntities.add(r.subject_key);
                        }
                        if (isStrongAnchorKey(r.object_key)) {
                            activeStrongEntities.add(r.object_key);
                        }
                        if (r.arc_id) activeArcIds.add(r.arc_id);
                        if (!visited.has(c.edgeId)) {
                            visited.add(c.edgeId);
                            queue.push({ id: c.edgeId, depth: 0 });
                        }
                    }
                    while (queue.length > 0) {
                        const cur = queue.shift();
                        if (cur.depth >= 4) continue;
                        const preds = predsByNewId.get(cur.id);
                        if (!preds) continue;
                        for (let i = 0; i < preds.length; i++) {
                            const pid = preds[i];
                            if (visited.has(pid)) continue;
                            visited.add(pid);
                            activeAncestorIds.add(pid);
                            queue.push({ id: pid, depth: cur.depth + 1 });
                        }
                    }
                }

                const fbOverlapTerms = contentTerms.length > 0
                    ? contentTerms
                    : (queryTerms.temporalPhrases ?? []);
                const scoredHist = [];

                for (const [eid, oldRow] of onTimelineHistRowById.entries()) {
                    const sup = eligibleSupByOldId.get(eid);
                    if (!sup) continue;

                    const eps = histEpByEdge.get(eid) ?? [];
                    const gate = evaluateEdgeEpistemicGate(oldRow, eps, {
                        characterMode: safeMode,
                        activeIdentityKeys,
                        presentKeys,
                        knowerNorm,
                        knowerMatchCache,
                        branchDepthById,
                        currentClock,
                    });
                    if (!gate.allowed) continue;

                    let score = 0;
                    if (gate.isFalseBeliefOnly) {
                        const pb = gate.primaryBelief;
                        const believed = typeof pb?.believedFactText === 'string' ? pb.believedFactText.trim() : '';
                        if (!believed) continue;
                        // Whole-token (CJK >= 2 substring) overlap check on holder + believedFactText ONLY
                        // so ground-truth `edges_fts` hits never create an existence oracle!
                        if (!hasWholeTokenQueryOverlap(`${pb.holderRaw} ${believed}`, fbOverlapTerms)) continue;
                        // Also do not anchor `mixed` historical false_belief rows off hidden truth lineages.
                        if (historicalIntent === 'mixed') continue;
                        score = Math.max(minHistFts, 0.5);
                    } else {
                        let ftsScore = sqlFtsScoreById.get(eid) ?? 0;
                        if (poisonedRareSpecs.length > 0 && oldRow._rowid !== undefined) {
                            let matchedSpecs = null;
                            for (let pIdx = 0; pIdx < poisonedRareSpecs.length; pIdx++) {
                                const entry = poisonedRareSpecs[pIdx];
                                if (hasRowidInSortedArray(entry.rowids, oldRow._rowid)) {
                                    if (!matchedSpecs) matchedSpecs = [entry.termSpec];
                                    else matchedSpecs.push(entry.termSpec);
                                }
                            }
                            if (matchedSpecs) {
                                ftsScore += computeVisibleBm25ForRow(oldRow, matchedSpecs);
                            }
                        }
                        if (ftsScore <= 0) continue;
                        const isChainAncestor = historicalIntent === 'mixed' && activeAncestorIds.has(eid);
                        const effMinHistFts = isChainAncestor && topActiveFts > 0
                            ? Math.max(isSmallVisibleCorpus ? 0 : EPSILON_FTS_FLOOR, topActiveFts * 0.50)
                            : minHistFts;
                        if (isSmallVisibleCorpus ? ftsScore <= 0 : ftsScore < effMinHistFts) continue;

                        if (historicalIntent === 'mixed') {
                            const anchored = activeAncestorIds.has(eid)
                                || (oldRow.subject_key && activeStrongEntities.has(oldRow.subject_key))
                                || (oldRow.object_key && activeStrongEntities.has(oldRow.object_key))
                                || (oldRow.arc_id && activeArcIds.has(oldRow.arc_id));
                            if (!anchored) continue;
                        }
                        score = ftsScore;
                    }

                    const rawLine = formatHistoricalSupersededLine(oldRow, sup, gate, {
                        characterMode: safeMode,
                        presentKeys,
                        knowerNorm,
                        knowerMatchCache,
                        branchDepthById,
                    });
                    if (!rawLine) continue;
                    const escapedLine = escapeStMacros(rawLine);
                    scoredHist.push({
                        edgeId: eid,
                        validFromTick: oldRow.valid_from_tick,
                        sourceMesId: oldRow.source_mes_id,
                        score,
                        escapedLine,
                    });
                }

                scoredHist.sort((a, b) =>
                    (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : 0)
                    || (a.sourceMesId - b.sourceMesId)
                    || a.edgeId.localeCompare(b.edgeId),
                );
                const chosen = scoredHist.slice(0, histMaxItems);
                if (chosen.length > 0) {
                    let estHistCost = estimateTokens(histHeader) + 2;
                    for (let i = 0; i < chosen.length; i++) {
                        const lineCost = estimateTokens(chosen[i].escapedLine) + 1;
                        if (estHistCost + lineCost <= histMaxBudget) {
                            selectedHistEntries.push(chosen[i]);
                            estHistCost += lineCost;
                        }
                    }
                    if (selectedHistEntries.length > 0) {
                        histReserveTokens = estHistCost;
                    }
                }
            }
        }
    }
    const activeBudget = Math.max(0, safeBudget - histReserveTokens);

    // Greedy budget packing by relevance (`res.hits` stays relevance-ordered),
    // followed by chronological sorting of ONLY the rendered prompt lines (P1-3).
    const headerLine = '[Recent Scene & Episodic Memory — Active Timeline]';
    const packedLines = [headerLine];
    let approxTokens = estimateTokens(headerLine);
    const selectedHits = [];
    const selectedEntries = [];
    const includedEdgeIds = new Set();

    const UNPADDED_CORE_EDGE_SLOTS = 5;
    const MAX_UNMATCHED_PRIMARY_THREADS = 1;
    let unmatchedPrimaryThreadCount = 0;
    for (let i = 0; i < activeCandidates.length && selectedHits.length < safeMaxEdges; i++) {
        const cand = activeCandidates[i];
        const candIsOpenThread = Boolean(cand.isOpen);
        const candHasSignal = hasQuerySignal(cand);
        if (!customScorer && !candHasSignal) {
            if (selectedHits.length >= UNPADDED_CORE_EDGE_SLOTS) {
                continue;
            }
            // Prevent unmatching open plot threads (which already render under `### Open Plot Threads`)
            // from consuming all core fallback slots on cue-poor prompts and starving `state`/`relationship`/`event` facts.
            if (includeOpenThreads && candIsOpenThread && unmatchedPrimaryThreadCount >= MAX_UNMATCHED_PRIMARY_THREADS) {
                continue;
            }
        }
        const escapedLine = escapeStMacros(cand.gate.formatLine());
        const lineTokens = estimateTokens(escapedLine);
        let fits = (approxTokens + lineTokens + 1) <= activeBudget;
        if (!fits) {
            const exactPrompt = `${packedLines.join('\n')}\n${escapedLine}`;
            const exactTokens = estimateTokens(exactPrompt);
            fits = exactTokens <= activeBudget;
            if (fits) approxTokens = exactTokens;
        } else {
            approxTokens += lineTokens;
        }
        if (fits) {
            if (!candHasSignal && candIsOpenThread) {
                unmatchedPrimaryThreadCount += 1;
            }
            packedLines.push(escapedLine);
            selectedHits.push(buildHitPayload(cand, escapedLine));
            selectedEntries.push({
                validFromTick: cand.rawRow.valid_from_tick,
                sourceMesId: cand.sourceMesId,
                edgeId: cand.edgeId,
                escapedLine,
            });
            includedEdgeIds.add(cand.edgeId);
        } else if (selectedHits.length === 0) {
            // Trim single top hit so tiny budgets still return bounded context cleanly.
            const headerTokens = estimateTokens(`${headerLine}\n`);
            const remaining = Math.max(0, activeBudget - headerTokens);
            if (remaining > 4) {
                const trimmed = clampTextToTokenBudget(escapedLine, remaining);
                if (trimmed && estimateTokens(`${headerLine}\n${trimmed}`) <= activeBudget) {
                    packedLines.push(trimmed);
                    approxTokens = estimateTokens(`${headerLine}\n${trimmed}`);
                    selectedHits.push(buildHitPayload(cand, trimmed));
                    selectedEntries.push({
                        validFromTick: cand.rawRow.valid_from_tick,
                        sourceMesId: cand.sourceMesId,
                        edgeId: cand.edgeId,
                        escapedLine: trimmed,
                    });
                    includedEdgeIds.add(cand.edgeId);
                }
            }
            break;
        }
    }

    // Append top-salience unresolved plot threads if budget permits (requiring `salience >= 0.45` past top 3 to avoid low-salience thread noise).
    const maxSupplementalOpenThreads = safeBudget >= 500 ? 6 : 4;
    const extraThreads = includeOpenThreads
        ? allowedOpenThreads
            .filter(t =>
                !includedEdgeIds.has(t.edgeId)
                && (!filterExtraThreadsByLexical || isDirectMatch(t)),
            )
            .filter((t, idx) => idx < 3 || t.salience >= 0.45)
            .slice(0, maxSupplementalOpenThreads)
        : [];
    const renderedOpenThreads = allowedOpenThreads.filter(t => includedEdgeIds.has(t.edgeId));
    const selectedExtraThreads = [];

    if (extraThreads.length > 0 && approxTokens + 8 <= activeBudget) {
        const threadHeader = '### Open Plot Threads';
        const threadHeaderTokens = estimateTokens(threadHeader);
        let addedHeader = false;
        for (let i = 0; i < extraThreads.length; i++) {
            const thread = extraThreads[i];
            const escapedLine = escapeStMacros(thread._formatLine());
            const extraCost = estimateTokens(escapedLine) + (addedHeader ? 0 : threadHeaderTokens);
            let fits = (approxTokens + extraCost + 1) <= activeBudget;
            if (!fits) {
                const probePrompt = addedHeader
                    ? `${packedLines.join('\n')}\n${escapedLine}`
                    : `${packedLines.join('\n')}\n${threadHeader}\n${escapedLine}`;
                const exactTokens = estimateTokens(probePrompt);
                fits = exactTokens <= activeBudget;
                if (fits) approxTokens = exactTokens;
            } else {
                approxTokens += extraCost;
            }
            if (fits) {
                if (!addedHeader) {
                    packedLines.push(threadHeader);
                    addedHeader = true;
                }
                packedLines.push(escapedLine);
                includedEdgeIds.add(thread.edgeId);
                renderedOpenThreads.push(thread);
                selectedExtraThreads.push({
                    validFromTick: thread.validFromTick,
                    sourceMesId: thread.sourceMesId,
                    edgeId: thread.edgeId,
                    escapedLine,
                });
            } else {
                break;
            }
        }
    }

    const compareChrono = (a, b) =>
        (a.validFromTick - b.validFromTick)
        || (a.sourceMesId - b.sourceMesId)
        || a.edgeId.localeCompare(b.edgeId);
    const renderEntries = [...selectedEntries].sort(compareChrono);
    const renderExtraThreads = [...selectedExtraThreads].sort(compareChrono);
    const renderHistEntries = [...selectedHistEntries].sort(compareChrono);

    const renderedHistLines = [];
    let injectedPrompt = '';
    if (includedEdgeIds.size > 0) {
        const renderLines = [headerLine];
        for (let i = 0; i < renderEntries.length; i++) {
            renderLines.push(renderEntries[i].escapedLine);
        }
        if (renderExtraThreads.length > 0) {
            renderLines.push('### Open Plot Threads');
            for (let i = 0; i < renderExtraThreads.length; i++) {
                renderLines.push(renderExtraThreads[i].escapedLine);
            }
        }
        let basePrompt = renderLines.join('\n');
        if (renderHistEntries.length > 0) {
            let addedHistHdr = false;
            for (let i = 0; i < renderHistEntries.length; i++) {
                const hLine = renderHistEntries[i].escapedLine;
                const candPrompt = addedHistHdr
                    ? `${basePrompt}\n${hLine}`
                    : `${basePrompt}\n${histHeader}\n${hLine}`;
                if (estimateTokens(candPrompt) <= safeBudget) {
                    basePrompt = candPrompt;
                    addedHistHdr = true;
                    renderedHistLines.push(hLine);
                }
            }
        }
        injectedPrompt = basePrompt;
        if (estimateTokens(injectedPrompt) > safeBudget) {
            injectedPrompt = clampTextToTokenBudget(injectedPrompt, safeBudget);
        }
    } else if (renderHistEntries.length > 0) {
        let basePrompt = histHeader;
        for (let i = 0; i < renderHistEntries.length; i++) {
            const hLine = renderHistEntries[i].escapedLine;
            const candPrompt = `${basePrompt}\n${hLine}`;
            if (estimateTokens(candPrompt) <= safeBudget) {
                basePrompt = candPrompt;
                renderedHistLines.push(hLine);
            }
        }
        if (renderedHistLines.length > 0) {
            injectedPrompt = basePrompt;
        }
    }

    const tokenEstimate = estimateTokens(injectedPrompt);
    const gatedOut = (includedEdgeIds.size === 0 && renderedHistLines.length === 0) || tokenEstimate === 0;

    if (recordRecall && !this.readOnly && includedEdgeIds.size > 0) {
        this._runInTransaction(() => {
            for (const id of includedEdgeIds) {
                this._stmts.bumpRecall.run(effectiveTick, id);
            }
        });
        this._markMutated();
    }

    // Backfill `epistemics` on the small selected public subset ONLY for batches that deferred their SQL query above.
    let deferredCharPublicEpMap = null;
    if (deferredCharPublicBatchIds.size > 0 && includedEdgeIds.size > 0) {
        const deferredIds = [];
        const deferredRowById = new Map();
        for (let i = 0; i < selectedHits.length; i++) {
            const eid = selectedHits[i].edgeId;
            if (deferredCharPublicBatchIds.has(eid) && !deferredRowById.has(eid)) {
                deferredIds.push(eid);
                deferredRowById.set(eid, { is_pinned: selectedHits[i].isPinned ? 1 : 0 });
            }
        }
        for (let i = 0; i < renderedOpenThreads.length; i++) {
            const r = renderedOpenThreads[i].rawRow;
            if (deferredCharPublicBatchIds.has(r.edge_id) && !deferredRowById.has(r.edge_id)) {
                deferredIds.push(r.edge_id);
                deferredRowById.set(r.edge_id, r);
            }
        }
        if (deferredIds.length > 0) {
            deferredCharPublicEpMap = this._loadActiveEpistemicsMapForEdgeIds(
                deferredIds,
                timeline,
                segmentByBranchId,
                activeIdentityKeyArray,
                deferredRowById,
            );
            for (let i = 0; i < selectedHits.length; i++) {
                const hit = selectedHits[i];
                if (deferredCharPublicBatchIds.has(hit.edgeId)) {
                    hit.epistemics = deferredCharPublicEpMap.get(hit.edgeId) ?? [];
                }
            }
        }
    }

    const hydrateRenderedOpenThread = t => {
        const eps = (deferredCharPublicEpMap && deferredCharPublicBatchIds.has(t.rawRow.edge_id))
            ? (deferredCharPublicEpMap.get(t.rawRow.edge_id) ?? [])
            : t.gate.sanitizedEpistemics;
        const h = hydrateEdgeRow(t.rawRow, eps);
        if (t.isFbOnly) {
            h.subjectRaw = t.gate.primaryBelief.holderRaw;
            h.subjectKey = t.gate.primaryBelief.holderKey;
            h.predicate = 'believes';
            h.objectRaw = '';
            h.objectKey = '';
            h.factText = t.visibleFactText;
            h.sceneLocationKey = '';
            h.consolidatedPageRel = '';
            h.eventTimeLabel = '';
            h.eventDay = null;
            if (t.rawRow.visibility !== 'public') {
                h.arcId = '';
                h.timeEpoch = 0;
                h.storyDay = 0;
            }
        }
        return {
            ...h,
            epistemicView: t.gate.epistemicView,
            isFalseBelief: t.isFbOnly,
            believedFactText: t.isFbOnly ? t.gate.primaryBelief.believedFactText : '',
            renderedLine: escapeStMacros(t._formatLine()),
            salience: t.salience,
            ftsScore: t.ftsScore,
            entityBonus: t.entityBonus,
            hasStrongEntityMatch: t.hasStrongEntityMatch,
            hasMultiTermEpsilonConsensus: t.hasMultiTermEpsilonConsensus,
        };
    };

    return {
        injectedPrompt,
        hits: selectedHits,
        openThreads: renderedOpenThreads.map(hydrateRenderedOpenThread),
        tokenEstimate,
        latencyMs: performance.now() - t0,
        gatedOut,
        telemetry: {
            branchId: timeline.branchId,
            headMesId: timeline.headMesId,
            currentTick: effectiveTick,
            narrativeClock: { timeEpoch: currentClock.timeEpoch, storyDay: currentClock.storyDay },
            activeEdgeCount: summary.activeEdgeCount,
            supersededCount: summary.supersededCount,
            openThreadCount: summary.openThreadCount,
            falseBeliefCount,
            filteredSecretCount,
        },
    };
}

/**
 * Strictly read-only FTS5 lookup returning epistemic-safe prior active edges lexically
 * related to `queryText` for long-horizon online supersession during episodic extraction.
 *
 * Guarantees:
 *   - Zero mutations (never calls `bumpRecall`, never updates `recall_count`/`last_recalled_tick`,
 *     never creates `.sqlite` files; safe under `{ readOnly: true }`, `?immutable=1`, and Nimo WASM `:memory:`).
 *   - Enforces `[H2]` visible-corpus IDF pruning & poisoned-rare rescue against `visibleCorpusTotal`.
 *   - Enforces strict epistemic & `false_belief` isolation (`knowerNorm: ''` always; drops unauthorized
 *     `secret`/`scene_local` edges, drops all `false_belief`-only views, and in `world_narrator` mode
 *     drops `public` edges where present characters hold only `false_belief` and zero truth state).
 *   - Starvation-safe 2-pass FTS5 with SQL `excludeEdgeIds` filtering so recent/open-thread edges
 *     already in the extraction prompt never crowd out older active facts.
 */
export function queryRelatedActiveEdgesImpl({
    branchId,
    headMesId = null,
    currentTick = null,
    activeSwipes = null,
    queryText = '',
    excludeEdgeIds = null,
    characterMode = 'character',
    activeCharacter = '',
    activeCharacterAliases = [],
    presentCharacters = [],
    limit = 8,
    maxQueryTerms = 24,
} = {}) {
    this._assertOpen();

    const rawLimit = toIntOrDefault(limit, 8);
    if (rawLimit <= 0) return [];
    const clampedLimit = clamp(rawLimit, 1, 32);
    const clampedMaxTerms = clamp(toIntOrDefault(maxQueryTerms, 24), 1, 64);

    const cleanQueryText = String(queryText ?? '').trim();
    if (!cleanQueryText) return [];

    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || (timeline.headMesId < 0 && !this._hasPinnedTimelineEdges(timeline))) {
        return [];
    }

    const effectiveTick = toIntOrNull(currentTick) !== null
        ? Math.max(0, toIntOrNull(currentTick))
        : timeline.currentTick;

    const queryTerms = extractSearchTerms(cleanQueryText, 160);
    const candidateExprs = queryTerms.contentExpressions.length > 0
        ? queryTerms.contentExpressions
        : queryTerms.expressions;
    if (candidateExprs.length === 0) return [];

    const safeMode = characterMode === 'world_narrator' ? 'world_narrator' : 'character';

    const activeIdentityKeys = new Set();
    if (safeMode !== 'world_narrator') {
        const normChar = normalizeLookupKey(activeCharacter);
        if (normChar) activeIdentityKeys.add(normChar);
        if (Array.isArray(activeCharacterAliases)) {
            for (let i = 0; i < activeCharacterAliases.length; i++) {
                const k = normalizeLookupKey(activeCharacterAliases[i]);
                if (k) activeIdentityKeys.add(k);
            }
        }
    }

    const presentKeys = new Set();
    if (safeMode === 'world_narrator' && Array.isArray(presentCharacters)) {
        for (let i = 0; i < presentCharacters.length; i++) {
            const k = normalizeLookupKey(presentCharacters[i]);
            if (k) presentKeys.add(k);
        }
    }

    const excludeSet = new Set();
    if (excludeEdgeIds instanceof Set || Array.isArray(excludeEdgeIds)) {
        for (const rawId of excludeEdgeIds) {
            if (typeof rawId !== 'string') continue;
            const trimmed = rawId.trim();
            if (trimmed) excludeSet.add(trimmed);
        }
    }

    const segmentByBranchId = new Map();
    const branchDepthById = new Map();
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        segmentByBranchId.set(seg.branchId, seg);
        branchDepthById.set(seg.branchId, i);
    }

    const summary = this._computeTimelineSummary(timeline, effectiveTick);
    const supersededSet = summary.supersededSet;
    const effectiveThreadStateByEdgeId = summary.effectiveThreadStateByEdgeId;

    const visibleEntityDf = this._computeVisibleEntityDf({
        timeline,
        summary,
        effectiveTick,
        safeMode,
        activeIdentityKeys,
        presentKeys,
        knowerNorm: '',
        knowerMatchCache: null,
        segmentByBranchId,
        branchDepthById,
    });
    const visibleCorpusTotal = visibleEntityDf ? visibleEntityDf.visibleTotal : 0;
    if (visibleCorpusTotal <= 0) return [];

    const isSmallVisibleCorpus = visibleCorpusTotal < 8;
    const totalGlobalEdges = summary.totalGlobalEdges ?? visibleCorpusTotal;
    const hasNonVisibleGlobalRows = totalGlobalEdges > visibleCorpusTotal;
    const ftsDataVer = summary.dataVer ?? 0;
    const halfVisible = visibleCorpusTotal / 2;
    if (!visibleEntityDf.relatedFtsTermCache) {
        visibleEntityDf.relatedFtsTermCache = new Map();
    }
    const termCache = visibleEntityDf.relatedFtsTermCache;

    const buildTermSpec = (expr, vdf) => {
        const cleanPhrase = expr.startsWith('"') && expr.endsWith('"')
            ? expr.slice(1, -1).replace(/""/g, '"')
            : expr;
        const isCjkPhrase = CJK_SCRIPT_RE.test(cleanPhrase);
        const phraseTokens = cleanPhrase.split(' ').filter(Boolean);
        const rawVisIdf = vdf > 0
            ? Math.log((visibleCorpusTotal - vdf + 0.5) / (vdf + 0.5))
            : 0;
        const visIdf = rawVisIdf > 0
            ? rawVisIdf
            : (isSmallVisibleCorpus
                ? Math.log(1 + (visibleCorpusTotal - vdf + 0.5) / (vdf + 0.5))
                : 1e-6);
        return { cleanPhrase, phraseTokens, isCjkPhrase, visIdf };
    };

    const survivingTerms = [];
    for (let i = 0; i < candidateExprs.length; i++) {
        const expr = candidateExprs[i];
        const globalDf = this._getFtsCountForExpr(ftsDataVer, expr);
        if (globalDf <= 0) continue;

        let vdf = 0;
        let isPoisonedRare = false;
        let rowids = null;
        let termSpec = null;

        if (!hasNonVisibleGlobalRows) {
            vdf = globalDf;
            if (!isSmallVisibleCorpus && vdf >= halfVisible) continue;
        } else {
            const rawGlobalIdf = Math.log((totalGlobalEdges - globalDf + 0.5) / (globalDf + 0.5));
            const isGloballyUnderScored = rawGlobalIdf < 0.05;
            if (!isSmallVisibleCorpus && globalDf < halfVisible && !isGloballyUnderScored) {
                // Mathematically impossible to be visibly ubiquitous (vdf <= globalDf < N_vis/2)
                // or globally under-scored (rawGlobalIdf >= 0.05).
                vdf = globalDf;
            } else {
                let cachedTerm = termCache.get(expr);
                if (!cachedTerm) {
                    const fetchedRowids = this._getFtsRowidsForExpr(ftsDataVer, expr);
                    if (fetchedRowids === null) continue;
                    const computedVdf = visibleEntityDf.countVisibleForSortedRowids
                        ? visibleEntityDf.countVisibleForSortedRowids(expr, fetchedRowids)
                        : (() => {
                            let c = 0;
                            for (let j = 0; j < fetchedRowids.length; j++) {
                                if (visibleEntityDf.lookupVisibleEdgeIdByRowid(fetchedRowids[j]) !== undefined) c += 1;
                            }
                            return c;
                        })();
                    const isVisiblyUbiquitous = !isSmallVisibleCorpus && computedVdf >= halfVisible;
                    const cachedPoisonedRare = computedVdf > 0
                        && !isVisiblyUbiquitous
                        && (isGloballyUnderScored || isSmallVisibleCorpus);
                    const cachedSpec = cachedPoisonedRare ? buildTermSpec(expr, computedVdf) : null;
                    cachedTerm = {
                        vdf: computedVdf,
                        isVisiblyUbiquitous,
                        isPoisonedRare: cachedPoisonedRare,
                        termSpec: cachedSpec,
                        rowids: cachedPoisonedRare ? fetchedRowids : null,
                    };
                    if (termCache.size >= 128) termCache.clear();
                    termCache.set(expr, cachedTerm);
                }

                vdf = cachedTerm.vdf;
                if (vdf <= 0) continue;
                if (!isSmallVisibleCorpus && vdf >= halfVisible) continue;

                if (isGloballyUnderScored || isSmallVisibleCorpus) {
                    isPoisonedRare = true;
                    rowids = cachedTerm.rowids ?? this._getFtsRowidsForExpr(ftsDataVer, expr);
                    if (!rowids) continue;
                    termSpec = cachedTerm.termSpec ?? buildTermSpec(expr, vdf);
                }
            }
        }

        survivingTerms.push({ expr, vdf, isPoisonedRare, rowids, termSpec });
    }

    if (survivingTerms.length === 0) return [];

    survivingTerms.sort((a, b) => (a.vdf - b.vdf) || a.expr.localeCompare(b.expr));
    const cappedTerms = survivingTerms.length > clampedMaxTerms
        ? survivingTerms.slice(0, clampedMaxTerms)
        : survivingTerms;

    const sqliteExprs = [];
    const poisonedRareEntries = [];
    for (let i = 0; i < cappedTerms.length; i++) {
        const term = cappedTerms[i];
        if (term.isPoisonedRare && term.rowids && term.termSpec) {
            poisonedRareEntries.push(term);
        } else {
            sqliteExprs.push(term.expr);
        }
    }

    const candidateIdSet = new Set();
    const ftsScoreById = new Map();

    // Inject non-excluded visible candidates for any globally poisoned rare visible terms.
    if (poisonedRareEntries.length > 0) {
        const approxRankByEdgeId = new Map();
        const perTermCap = Math.max(64, clampedLimit * 4);
        for (let i = 0; i < poisonedRareEntries.length; i++) {
            const entry = poisonedRareEntries[i];
            const rids = entry.rowids;
            const visIdf = entry.termSpec.visIdf;
            let collected = 0;
            for (let j = rids.length - 1; j >= 0 && collected < perTermCap; j--) {
                const eid = visibleEntityDf.lookupVisibleEdgeIdByRowid(rids[j]);
                if (eid === undefined || supersededSet.has(eid) || excludeSet.has(eid)) continue;
                approxRankByEdgeId.set(eid, (approxRankByEdgeId.get(eid) ?? 0) + visIdf);
                collected += 1;
            }
        }
        const poisonedPoolCap = Math.max(32, clampedLimit * 4);
        if (approxRankByEdgeId.size <= poisonedPoolCap) {
            for (const eid of approxRankByEdgeId.keys()) {
                candidateIdSet.add(eid);
            }
        } else {
            const ranked = Array.from(approxRankByEdgeId.entries())
                .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
            for (let i = 0; i < poisonedPoolCap; i++) {
                candidateIdSet.add(ranked[i][0]);
            }
        }
    }

    const ftsExpr = sqliteExprs.length > 0 ? sqliteExprs.join(' OR ') : '';
    const pass1Limit = Math.min(256, Math.max(32, (clampedLimit + excludeSet.size) * 2));
    let pass1RowCount = 0;
    if (ftsExpr) {
        try {
            const ftsRows = this._stmts.ftsIdsRankedFast.all(ftsExpr, pass1Limit);
            pass1RowCount = ftsRows.length;
            for (let i = 0; i < ftsRows.length; i++) {
                const r = ftsRows[i];
                if (supersededSet.has(r.edge_id) || excludeSet.has(r.edge_id)) continue;
                const bm25Pos = Math.max(0, -(Number(r.fts_rank) || 0));
                ftsScoreById.set(r.edge_id, bm25Pos);
                candidateIdSet.add(r.edge_id);
            }
        } catch {
            // Safe fallback if exotic syntax trips FTS5.
            pass1RowCount = 0;
        }
    }

    const hydrateRelatedBatch = idsList => {
        const outMap = new Map();
        if (!idsList || idsList.length === 0) return outMap;
        for (let offset = 0; offset < idsList.length; offset += 400) {
            const chunk = padToBucket(idsList.slice(offset, offset + 400));
            const ph = chunk.map(() => '?').join(',');
            const rows = this._getCachedStmt(
                `SELECT rowid AS _rowid, * FROM edges WHERE edge_id IN (${ph})`,
            ).all(...chunk);
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i];
                if (supersededSet.has(r.edge_id) || excludeSet.has(r.edge_id)) continue;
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
                if (r.valid_until_tick !== null && r.valid_until_tick <= effectiveTick) continue;
                const ev = effectiveThreadStateByEdgeId.size > 0
                    ? effectiveThreadStateByEdgeId.get(r.edge_id)
                    : undefined;
                if (ev) {
                    outMap.set(r.edge_id, {
                        ...r,
                        thread_status: ev.threadStatus,
                        caused_by_edge_id: ev.hasCausedByOverride ? ev.causedByEdgeId : r.caused_by_edge_id,
                    });
                } else {
                    outMap.set(r.edge_id, r);
                }
            }
        }
        return outMap;
    };

    const evaluatedIds = new Set();
    const accepted = [];

    const evaluateRelatedBatch = batchById => {
        if (batchById.size === 0) return;
        const epByEdge = this._loadActiveEpistemicsMapForEdgeIds(
            Array.from(batchById.keys()),
            timeline,
            segmentByBranchId,
            null,
            batchById,
        );
        for (const [id, rawRow] of batchById.entries()) {
            if (evaluatedIds.has(id)) continue;
            evaluatedIds.add(id);

            const eps = epByEdge.get(id) ?? [];
            const gate = evaluateEdgeEpistemicGate(rawRow, eps, {
                characterMode: safeMode,
                activeIdentityKeys: safeMode === 'world_narrator' ? EMPTY_KEY_SET : activeIdentityKeys,
                presentKeys: safeMode === 'world_narrator' ? presentKeys : EMPTY_KEY_SET,
                knowerNorm: '',
                knowerMatchCache: null,
                branchDepthById,
            });
            if (!gate.allowed || gate.isFalseBeliefOnly || gate.epistemicView === 'false_belief') {
                continue;
            }
            if (
                safeMode === 'world_narrator'
                && rawRow.visibility === 'public'
                && hasPresentOnlyFalseBelief(eps, presentKeys, branchDepthById)
            ) {
                continue;
            }

            let ftsScore = ftsScoreById.get(id) ?? 0;
            let matchedPoisoned = false;
            if (poisonedRareEntries.length > 0 && rawRow._rowid !== undefined) {
                let matchedSpecs = null;
                for (let pIdx = 0; pIdx < poisonedRareEntries.length; pIdx++) {
                    const entry = poisonedRareEntries[pIdx];
                    if (hasRowidInSortedArray(entry.rowids, rawRow._rowid)) {
                        if (!matchedSpecs) matchedSpecs = [entry.termSpec];
                        else matchedSpecs.push(entry.termSpec);
                    }
                }
                if (matchedSpecs) {
                    matchedPoisoned = true;
                    ftsScore += computeVisibleBm25ForRow(rawRow, matchedSpecs);
                }
            }

            if (ftsScore <= 0) continue;
            if (!isSmallVisibleCorpus && !matchedPoisoned && ftsScore < EPSILON_FTS_FLOOR) continue;

            accepted.push({
                rawRow,
                eps: gate.sanitizedEpistemics ?? eps,
                ftsScore,
            });
        }
    };

    if (candidateIdSet.size > 0) {
        evaluateRelatedBatch(hydrateRelatedBatch(Array.from(candidateIdSet)));
    }

    // Pass 2 starvation-safe fallback when Pass 1 saturated its limit.
    if (ftsExpr && pass1RowCount >= pass1Limit && accepted.length < clampedLimit) {
        const fallbackRows = this._queryFilteredFtsFallback({
            ftsExpr,
            timeline,
            effectiveTick,
            supersededSet,
            safeMode,
            activeIdentityKeys,
            presentKeys,
            knowerNorm: '',
            excludeEdgeIds: excludeSet,
            limit: Math.max(48, clampedLimit * 4),
        });
        const extraIds = [];
        for (let i = 0; i < fallbackRows.length; i++) {
            const r = fallbackRows[i];
            if (supersededSet.has(r.edge_id) || excludeSet.has(r.edge_id) || evaluatedIds.has(r.edge_id)) continue;
            const bm25Pos = Math.max(0, -(Number(r.fts_rank) || 0));
            if (!ftsScoreById.has(r.edge_id)) ftsScoreById.set(r.edge_id, bm25Pos);
            extraIds.push(r.edge_id);
        }
        if (extraIds.length > 0) {
            evaluateRelatedBatch(hydrateRelatedBatch(extraIds));
        }
    }

    if (accepted.length === 0) return [];

    accepted.sort((a, b) =>
        (Math.abs(b.ftsScore - a.ftsScore) > 1e-9 ? b.ftsScore - a.ftsScore : 0)
        || (b.rawRow.valid_from_tick - a.rawRow.valid_from_tick)
        || (b.rawRow.source_mes_id - a.rawRow.source_mes_id)
        || a.rawRow.edge_id.localeCompare(b.rawRow.edge_id),
    );

    return accepted
        .slice(0, clampedLimit)
        .map(item => hydrateEdgeRow(item.rawRow, item.eps));
}

export function computeExtractedTurnCoverageImpl(timeline, { maxIds = MAX_EXTRACTED_MES_IDS } = {}) {
    if (!timeline?.exists || timeline.headMesId < 0 || !Array.isArray(timeline.segments)) {
        return {
            extractedTurnCount: 0,
            firstExtractedMesId: null,
            lastExtractedMesId: null,
            extractedMesIds: [],
        };
    }

    const safeMaxIds = Math.max(0, toIntOrDefault(maxIds, MAX_EXTRACTED_MES_IDS));

    // Walk segments in chronological root -> ... -> leaf order so a closer branch's
    // extraction_log entry at (mes_id, activeSwipe) overrides any ancestor entry.
    const effectiveStatusByMes = new Map();
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        if (!seg?.branchId || seg.maxMesId < 0) continue;
        const minMes = Number.isInteger(seg.minMesId) ? seg.minMesId : 0;
        const rows = this._stmts.getExtractionLogStatusUpTo.all(seg.branchId, seg.maxMesId);
        for (let j = 0; j < rows.length; j++) {
            const row = rows[j];
            const m = Number(row?.mes_id);
            const sw = Number(row?.swipe_id ?? 0);
            if (!Number.isInteger(m) || m < minMes || m > seg.maxMesId) continue;
            const activeSwipe = timeline.effectiveSwipes instanceof Map
                ? (timeline.effectiveSwipes.get(m) ?? 0)
                : 0;
            if (sw !== activeSwipe) continue;
            effectiveStatusByMes.set(m, row.status ?? 'ok');
        }
    }

    const allIds = [];
    for (const [m, status] of effectiveStatusByMes.entries()) {
        if (status === 'ok') {
            allIds.push(m);
        }
    }
    if (allIds.length === 0) {
        return {
            extractedTurnCount: 0,
            firstExtractedMesId: null,
            lastExtractedMesId: null,
            extractedMesIds: [],
        };
    }

    allIds.sort((a, b) => a - b);
    const extractedTurnCount = allIds.length;
    const firstExtractedMesId = allIds[0];
    const lastExtractedMesId = allIds[extractedTurnCount - 1];
    const extractedMesIds = extractedTurnCount > safeMaxIds
        ? allIds.slice(extractedTurnCount - safeMaxIds)
        : allIds;

    return {
        extractedTurnCount,
        firstExtractedMesId,
        lastExtractedMesId,
        extractedMesIds,
    };
}

/**
 * Read-only summary of extracted turn coverage on `branchId`'s active timeline
 * (respecting branch ancestry up to `fork_mes_id`, `headMesId` cap, active swipes,
 * and optional ephemeral `headMesId` / `activeSwipes` overrides with zero SQLite writes).
 */
export function getExtractedTurnCoverageImpl(
    branchId,
    { headMesId = null, activeSwipes = null, maxIds = MAX_EXTRACTED_MES_IDS } = {},
) {
    this._assertOpen();
    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    return this._computeExtractedTurnCoverage(timeline, { maxIds });
}

/**
 * Returns ledger-wide or branch-timeline statistics (accepts optional ephemeral `headMesId` / `activeSwipes` overrides).
 */
export function getStatsImpl(branchId = null, { headMesId = null, activeSwipes = null } = {}) {
    this._assertOpen();
    const branchCount = this._stmts.countBranches.get()?.cnt ?? 0;
    const totalEdges = this._stmts.countTotalEdges.get()?.cnt ?? 0;

    if (branchId !== null && branchId !== undefined && String(branchId).trim() !== '') {
        const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
        if (!timeline.exists || (timeline.headMesId < 0 && !this._hasPinnedTimelineEdges(timeline))) {
            return {
                dbPath: this.dbPath,
                branchCount,
                totalEdges,
                activeEdges: 0,
                supersededEdges: 0,
                openThreads: 0,
                consolidatedEdges: 0,
                epistemicRows: 0,
                narrativeClock: { timeEpoch: 0, storyDay: 0 },
            };
        }

        const summary = this._computeTimelineSummary(timeline, timeline.currentTick);
        const clock = summary.currentClock ?? DEFAULT_NARRATIVE_CLOCK;
        let epistemicRows = 0;
        for (const seg of timeline.segments) {
            if (seg.maxMesId < 0) {
                if (this._hasEdgePinnedCol) {
                    epistemicRows += this._stmts.getPinnedEpistemicsOnBranch.all(seg.branchId).length;
                }
                continue;
            }
            const eps = this._stmts.getEpistemicsInSegment.all(seg.branchId, seg.maxMesId);
            for (let i = 0; i < eps.length; i++) {
                const isPinnedEp = Boolean(eps[i]._edge_is_pinned) && eps[i].acquired_mes_id === 0 && eps[i].acquired_swipe_id === 0;
                const expectedSwipe = timeline.effectiveSwipes.get(eps[i].acquired_mes_id) ?? 0;
                if (isPinnedEp || eps[i].acquired_swipe_id === expectedSwipe) epistemicRows += 1;
            }
        }

        return {
            dbPath: this.dbPath,
            branchCount,
            totalEdges,
            activeEdges: summary.activeEdgeCount,
            supersededEdges: summary.supersededCount,
            openThreads: summary.openThreadCount,
            consolidatedEdges: summary.consolidatedCount,
            epistemicRows,
            narrativeClock: { timeEpoch: clock.timeEpoch, storyDay: clock.storyDay },
        };
    }

    const supersededEdges = this._stmts.countDistinctSupersededEdges.get()?.cnt ?? 0;
    const activeEdges = Math.max(0, totalEdges - supersededEdges);
    const openThreads = this._stmts.countGlobalOpenThreads.get()?.cnt ?? 0;
    const consolidatedEdges = this._stmts.countConsolidatedEdges.get()?.cnt ?? 0;
    const epistemicRows = this._stmts.countEpistemicRows.get()?.cnt ?? 0;

    return {
        dbPath: this.dbPath,
        branchCount,
        totalEdges,
        activeEdges,
        supersededEdges,
        openThreads,
        consolidatedEdges,
        epistemicRows,
    };
}

const VALID_TURN_SHA256_RE = /^[0-9a-f]{64}$/i;

/**
 * Strictly read-only, fail-closed turn dereference authorization for an extracted episodic edge.
 *
 * Verifies:
 *   1. `edgeId` is a non-empty string referencing an active, non-pinned, `origin === 'extracted'`
 *      edge on the resolved `(branchId, headMesId, activeSwipes, currentTick)` timeline.
 *   2. An airtight 4-table whole-slot epistemic sweep across `edges`, `edge_epistemics`,
 *      `edge_supersessions`, and `edge_thread_events` at `(targetMesId, targetSwipeId)` —
 *      and at `(targetMesId - 1, prevSwipeId)` when `targetMesId > 0` — denies the entire turn
 *      if ANY touched edge (including superseded, expired, manual, or edited rows) is unauthorized
 *      or false-belief-only for the caller's epistemic scope.
 *   3. Exact integrity anchors (`expectedMessageHash` from `branch_messages`, plus 64-hex `ok`
 *      `expectedContentSha256` from `extraction_log` whenever `swipe_id > 0`).
 *
 * Always returns `{ available: false }` (with zero distinguishing reason code) on any denial or error.
 */
export function resolveAuthorizedTurnForEdgeImpl(branchId, edgeId, opts = {}) {
    this._assertOpen();
    if (typeof branchId !== 'string' || !branchId.trim()) {
        return { available: false };
    }
    if (typeof edgeId !== 'string' || !edgeId.trim()) {
        return { available: false };
    }
    const trimmedEdgeId = edgeId.trim();

    const {
        headMesId = null,
        currentTick = null,
        activeSwipes = null,
        characterMode = 'character',
        activeCharacter = '',
        activeCharacterAliases = [],
        presentCharacters = [],
        knowerContextText = '',
    } = (opts && typeof opts === 'object') ? opts : {};

    const timeline = this.resolveTimeline(branchId, { headMesId, activeSwipes });
    if (!timeline.exists || timeline.headMesId < 0) {
        return { available: false };
    }

    const parsedTick = toIntOrNull(currentTick);
    const effectiveTick = parsedTick !== null ? Math.max(0, parsedTick) : timeline.currentTick;

    const targetEdge = this._stmts.getEdgeFullById.get(trimmedEdgeId);
    if (!targetEdge) {
        return { available: false };
    }
    if (Boolean(targetEdge.is_pinned)) {
        return { available: false };
    }
    if (normalizeEdgeOrigin(targetEdge.origin) !== 'extracted') {
        return { available: false };
    }

    const targetMesId = targetEdge.source_mes_id;
    const targetSwipeId = targetEdge.source_swipe_id;
    if (!Number.isInteger(targetMesId) || targetMesId < 0 || !Number.isInteger(targetSwipeId) || targetSwipeId < 0) {
        return { available: false };
    }

    const segmentByBranchId = new Map();
    const branchDepthById = new Map();
    for (let i = 0; i < timeline.segments.length; i++) {
        const seg = timeline.segments[i];
        segmentByBranchId.set(seg.branchId, seg);
        branchDepthById.set(seg.branchId, i);
    }

    if (!this._isRowOnTimeline(
        targetEdge.branch_id,
        targetMesId,
        targetSwipeId,
        segmentByBranchId,
        timeline.effectiveSwipes,
        false,
    )) {
        return { available: false };
    }

    const summary = this._computeTimelineSummary(timeline, effectiveTick);
    if (summary.supersededSet.has(targetEdge.edge_id)) {
        return { available: false };
    }
    if (
        targetEdge.valid_until_tick !== null
        && targetEdge.valid_until_tick !== undefined
        && targetEdge.valid_until_tick <= effectiveTick
    ) {
        return { available: false };
    }

    const safeMode = characterMode === 'world_narrator' ? 'world_narrator' : 'character';

    const activeIdentityKeys = new Set();
    if (safeMode !== 'world_narrator') {
        const normChar = normalizeLookupKey(activeCharacter);
        if (normChar) activeIdentityKeys.add(normChar);
        if (Array.isArray(activeCharacterAliases)) {
            for (let i = 0; i < activeCharacterAliases.length; i++) {
                const k = normalizeLookupKey(activeCharacterAliases[i]);
                if (k) activeIdentityKeys.add(k);
            }
        }
    }

    const presentKeys = new Set();
    if (safeMode === 'world_narrator' && Array.isArray(presentCharacters)) {
        for (let i = 0; i < presentCharacters.length; i++) {
            const k = normalizeLookupKey(presentCharacters[i]);
            if (k) presentKeys.add(k);
        }
    }

    const knowerRaw = typeof knowerContextText === 'string' ? knowerContextText : '';
    const knowerNorm = fastNfc(knowerRaw).replace(/[’']/g, "'");
    const knowerMatchCache = new Map();

    const stmtSlotEdges = this._getCachedStmt(
        `SELECT edge_id FROM edges `
        + `WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`
        + `${this._hasEdgePinnedCol ? ' AND is_pinned = 0' : ''}`,
    );
    const stmtSlotEpistemics = this._hasEdgePinnedCol
        ? this._getCachedStmt(
            `SELECT ee.edge_id FROM edge_epistemics ee `
            + `LEFT JOIN edges e ON e.edge_id = ee.edge_id `
            + `WHERE ee.branch_id = ? AND ee.acquired_mes_id = ? AND ee.acquired_swipe_id = ? `
            + `AND NOT (ee.acquired_mes_id = 0 AND ee.acquired_swipe_id = 0 AND COALESCE(e.is_pinned, 0) = 1)`,
        )
        : this._getCachedStmt(
            `SELECT edge_id FROM edge_epistemics `
            + `WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?`,
        );
    const stmtSlotSupersessions = this._getCachedStmt(
        `SELECT superseded_edge_id, superseding_edge_id FROM edge_supersessions `
        + `WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`,
    );
    const stmtSlotThreadEvents = this._getCachedStmt(
        `SELECT target_edge_id, caused_by_edge_id FROM edge_thread_events `
        + `WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`,
    );

    const isSlotEpistemicallyAllowed = (slotMesId, slotSwipeId) => {
        const touchedIds = new Set();
        for (let i = 0; i < timeline.segments.length; i++) {
            const seg = timeline.segments[i];
            if (slotMesId < seg.minMesId || slotMesId > seg.maxMesId) continue;

            const eRows = stmtSlotEdges.all(seg.branchId, slotMesId, slotSwipeId);
            for (let j = 0; j < eRows.length; j++) {
                if (eRows[j].edge_id) touchedIds.add(eRows[j].edge_id);
            }

            const epRows = stmtSlotEpistemics.all(seg.branchId, slotMesId, slotSwipeId);
            for (let j = 0; j < epRows.length; j++) {
                if (epRows[j].edge_id) touchedIds.add(epRows[j].edge_id);
            }

            const supRows = stmtSlotSupersessions.all(seg.branchId, slotMesId, slotSwipeId);
            for (let j = 0; j < supRows.length; j++) {
                if (supRows[j].superseded_edge_id) touchedIds.add(supRows[j].superseded_edge_id);
                if (supRows[j].superseding_edge_id) touchedIds.add(supRows[j].superseding_edge_id);
            }

            const tevRows = stmtSlotThreadEvents.all(seg.branchId, slotMesId, slotSwipeId);
            for (let j = 0; j < tevRows.length; j++) {
                if (tevRows[j].target_edge_id) touchedIds.add(tevRows[j].target_edge_id);
                if (tevRows[j].caused_by_edge_id) touchedIds.add(tevRows[j].caused_by_edge_id);
            }
        }

        if (touchedIds.size === 0) return true;

        const hydratedById = new Map();
        const edgeIdList = Array.from(touchedIds);
        for (let i = 0; i < edgeIdList.length; i++) {
            const eid = edgeIdList[i];
            const row = eid === targetEdge.edge_id
                ? targetEdge
                : this._stmts.getEdgeFullById.get(eid);
            if (!row) {
                return false;
            }
            hydratedById.set(eid, row);
        }

        const epByEdge = this._loadActiveEpistemicsMapForEdgeIds(
            edgeIdList,
            timeline,
            segmentByBranchId,
            null,
            hydratedById,
        );

        for (let i = 0; i < edgeIdList.length; i++) {
            const eid = edgeIdList[i];
            const row = hydratedById.get(eid);
            const eps = epByEdge.get(eid) ?? [];
            const gate = evaluateEdgeEpistemicGate(row, eps, {
                characterMode: safeMode,
                activeIdentityKeys,
                presentKeys,
                knowerNorm,
                knowerMatchCache,
                branchDepthById,
            });
            if (!gate.allowed || gate.isFalseBeliefOnly || gate.epistemicView === 'false_belief') {
                return false;
            }
            if (
                safeMode === 'world_narrator'
                && row.visibility === 'public'
                && hasPresentOnlyFalseBeliefInScene(eps, presentKeys, knowerNorm, branchDepthById, { knowerMatchCache })
            ) {
                return false;
            }
        }

        return true;
    };

    if (!isSlotEpistemicallyAllowed(targetMesId, targetSwipeId)) {
        return { available: false };
    }

    const lookupSlotIntegrity = (slotMesId, slotSwipeId) => {
        let expectedMessageHash = '';
        for (let i = timeline.segments.length - 1; i >= 0; i--) {
            const seg = timeline.segments[i];
            if (slotMesId < seg.minMesId || slotMesId > seg.maxMesId) continue;
            const msgRow = this._stmts.getBranchMessageAt.get(seg.branchId, slotMesId);
            const hash = typeof msgRow?.message_hash === 'string' ? msgRow.message_hash.trim() : '';
            if (hash) {
                expectedMessageHash = hash;
                break;
            }
        }
        if (!expectedMessageHash) {
            return null;
        }

        if (slotSwipeId > 0) {
            let logRow = null;
            for (let i = timeline.segments.length - 1; i >= 0; i--) {
                const seg = timeline.segments[i];
                if (slotMesId < seg.minMesId || slotMesId > seg.maxMesId) continue;
                const candidate = this._stmts.getExtractionLog.get(seg.branchId, slotMesId, slotSwipeId);
                if (candidate) {
                    logRow = candidate;
                    break;
                }
            }
            const rawSha = String(logRow?.content_sha256 ?? '').trim();
            if (!logRow || logRow.status !== 'ok' || !VALID_TURN_SHA256_RE.test(rawSha)) {
                return null;
            }
            return {
                expectedMessageHash,
                expectedContentSha256: rawSha.toLowerCase(),
            };
        }

        return {
            expectedMessageHash,
            expectedContentSha256: null,
        };
    };

    const targetInt = lookupSlotIntegrity(targetMesId, targetSwipeId);
    if (!targetInt) {
        return { available: false };
    }

    let precedingUser = null;
    if (targetMesId > 0) {
        const prevMesId = targetMesId - 1;
        const prevSwipeId = timeline.effectiveSwipes.get(prevMesId) ?? 0;
        if (!isSlotEpistemicallyAllowed(prevMesId, prevSwipeId)) {
            return { available: false };
        }
        const prevInt = lookupSlotIntegrity(prevMesId, prevSwipeId);
        if (prevInt) {
            precedingUser = {
                mesId: prevMesId,
                swipeId: prevSwipeId,
                expectedMessageHash: prevInt.expectedMessageHash,
                expectedContentSha256: prevInt.expectedContentSha256,
            };
        }
    }

    return {
        available: true,
        branchId: timeline.branchId,
        edgeId: targetEdge.edge_id,
        sourceMesId: targetMesId,
        sourceSwipeId: targetSwipeId,
        expectedMessageHash: targetInt.expectedMessageHash,
        expectedContentSha256: targetInt.expectedContentSha256,
        precedingUser,
    };
}

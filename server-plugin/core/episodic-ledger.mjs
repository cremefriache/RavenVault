/**
 * Branch-Temporal Quad/Edge Ledger & Dynamic Epistemic / Room-Presence / False-Belief Store
 * (`v2` RavenVault Episodic Memory).
 *
 * Strictly isolated from Markdown vaults: stored per chat lineage at
 * `<userRoot>/ravenvault-episodic/chat_<sha24>.sqlite` so `.sqlite-wal`/`.sqlite-shm`
 * binaries never pollute Obsidian Sync or Git.
 *
 * Key invariants:
 *   - Event-sourced, branch+swipe-scoped `edge_supersessions` so swiping away or rewinding
 *     `head_mes_id` instantaneously resurrects previously superseded edges in `<2ms` (0 LLM).
 *   - Forked child branches inherit parent edges, supersessions, epistemics & active swipes
 *     `<= fork_mes_id` with child overrides and zero cross-branch bleed.
 *   - Dynamic epistemic & false-belief gating (`direct_witness`, `present_in_scene`,
 *     `told_by`, `false_belief`) with strict anti-spoofing in `character` mode and
 *     authoritative room-presence + word-boundary scoping in `world_narrator` mode.
 *   - Zero static bare npm imports (`node:*` and `./markdown-parser.mjs` only).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openDatabase } from './db-driver.mjs';
import {
    estimateTokens,
    normalizeLookupKey,
} from './markdown-parser.mjs';
import {
    DEFAULT_NARRATIVE_CLOCK,
    extractTemporalFtsPhrases,
    formatTemporalTag,
    maxNarrativeClock,
    normalizeNarrativeClock,
    sanitizeEventDay,
    sanitizeEventTimeLabel,
} from './temporal-anchor.mjs';

export const LEDGER_SCHEMA_VERSION = '3';

export const VISIBILITIES = Object.freeze([
    'public',
    'scene_local',
    'secret',
]);

export const EPISTEMIC_STATES = Object.freeze([
    'direct_witness',
    'present_in_scene',
    'told_by',
    'false_belief',
]);

export const EDGE_KINDS = Object.freeze([
    'state',
    'event',
    'plot_thread',
    'relationship',
    'belief',
]);

export const THREAD_STATUSES = Object.freeze([
    'none',
    'open',
    'progressed',
    'resolved',
    'abandoned',
]);

export const SUPERSESSION_REASONS = Object.freeze([
    'superseded',
    'contradicted',
    'resolved',
    'consolidated',
    'manual',
]);

export const EDGE_ORIGINS = Object.freeze([
    'extracted',
    'manual',
    'edited',
]);

const EPISTEMIC_STATE_SET = new Set(EPISTEMIC_STATES);
const EDGE_KIND_SET = new Set(EDGE_KINDS);
const THREAD_STATUS_SET = new Set(THREAD_STATUSES);
const SUPERSESSION_REASON_SET = new Set(SUPERSESSION_REASONS);
const EDGE_ORIGIN_SET = new Set(EDGE_ORIGINS);
const MAX_MANUAL_FACT_CHARS = 400;
const MAX_MANUAL_SUBJECT_CHARS = 120;
const MAX_MANUAL_STORY_TIME_CHARS = 80;
const MAX_MANUAL_KNOWN_BY = 32;

function normalizeEdgeOrigin(raw) {
    const clean = String(raw ?? '').trim().toLowerCase();
    return EDGE_ORIGIN_SET.has(clean) ? clean : 'extracted';
}
const TRUTH_EPISTEMIC_STATES = new Set(['direct_witness', 'present_in_scene', 'told_by']);
const TRUTH_STATE_RANK = Object.freeze({
    direct_witness: 3,
    present_in_scene: 2,
    told_by: 1,
});

const MAX_ANCESTRY_DEPTH = 64;
export const MAX_EXTRACTED_MES_IDS = 10000;
const EDGES_FTS_BM25_WEIGHTS_V2 = '0.0, 2.5, 1.5, 2.5, 4.0, 1.5, 1.5';
const EDGES_FTS_BM25_WEIGHTS_V3 = '0.0, 2.5, 1.5, 2.5, 4.0, 1.5, 2.0, 1.5';
const EDGES_FTS_BM25_WEIGHTS = EDGES_FTS_BM25_WEIGHTS_V3;
const EPSILON_FTS_FLOOR = 0.01;
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SAFE_BRANCH_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TEMPORAL_FTS_HINT_RE = /\d{4}-\d{2}-\d{2}|\b(?:day\s*#?\d|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b)/i;
const FAST_CLEAN_LABEL_RE = /^[^\x00-\x1F\x7F]{0,80}$/;
const CROSS_TURN_FOLLOWUP_RE = /\b(?:tell me more|more about|what about|how about|(?:about|into|inside|under|from|with|runs|commands|owns|holds|guards|leads|open|unlock|break)\s+(?:it|that|them|him|her|there|those|these)|who\s+(?:is|are|was|were|runs|commands|leads)\s+(?:it|that|them|him|her|they|he|she))\b/i;

const ENGLISH_STOPWORDS = new Set([
    'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and',
    'any', 'are', 'around', 'as', 'ask', 'asks', 'at', 'away', 'back', 'be', 'because', 'been',
    'before', 'behind', 'being', 'below', 'between', 'both', 'but', 'by', 'call', 'came', 'can',
    'come', 'could', 'day', 'did', 'do', 'does', 'doing', 'done', 'down', 'during', 'each', 'even',
    'ever', 'every', 'few', 'find', 'first', 'for', 'from', 'get', 'gets', 'give', 'go', 'goes',
    'going', 'good', 'got', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers',
    'him', 'his', 'hold', 'holding', 'how', 'i', 'if', 'in', 'inside', 'into', 'is', 'it', 'its',
    'just', 'keep', 'keeps', 'know', 'last', 'let', 'like', 'look', 'looking', 'made', 'make',
    'many', 'may', 'me', 'might', 'more', 'most', 'much', 'must', 'my', 'near', 'need',
    'never', 'new', 'next', 'night', 'no', 'not', 'now', 'of', 'off', 'old', 'on', 'once', 'one',
    'only', 'open', 'or', 'other', 'our', 'out', 'over', 'own', 'push', 'put', 'right', 'said',
    'same', 'saw', 'say', 'says', 'see', 'seen', 'she', 'should', 'since', 'so', 'some',
    'still', 'such', 'take', 'tell', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
    'these', 'they', 'thing', 'think', 'this', 'those', 'through', 'time', 'to', 'today', 'told',
    'too', 'toward', 'try', 'tries', 'two', 'under', 'until', 'up', 'upon', 'us', 'use',
    'very', 'want', 'was', 'way', 'we', 'well', 'went', 'were', 'what', 'when', 'where', 'which',
    'while', 'who', 'whom', 'why', 'will', 'with', 'without', 'would', 'you', 'your',
]);

const CHITCHAT_TERMS = new Set([
    'afternoon', 'alright', 'appreciate', 'appreciated', 'appreciates', 'appreciating',
    'breakfast', 'bye', 'coffee', 'dinner', 'doing', 'earlier', 'evening', 'feel', 'feeling',
    'fine', 'glad', 'goodbye', 'goodnight', 'great', 'happy', 'headache', 'hello', 'help',
    'helped', 'helping', 'helps', 'hey', 'hi', 'hope', 'hoped', 'hoping', 'how', 'hungry',
    'lately', 'lunch', 'maybe', 'morning', 'neck', 'nice', 'night', 'ok', 'okay', 'outside', 'please',
    'rain', 'raining', 'really', 'recently', 'sleep', 'slept', 'soon', 'sorry', 'thank',
    'thanks', 'tired', 'today', 'tomorrow', 'tonight', 'weather', 'welcome', 'wonderful',
    'worried', 'worry', 'worries', 'worrying', 'yesterday',
]);

const HOLDER_HONORIFIC_STOPWORDS = new Set([
    'admiral', 'archon', 'aunt', 'baron', 'baroness', 'brother', 'captain', 'chancellor',
    'chief', 'colonel', 'commander', 'constable', 'corporal', 'count', 'countess',
    'dockmaster', 'doctor', 'dr', 'duke', 'duchess', 'elder', 'emperor', 'empress',
    'envoy', 'factor', 'father', 'general', 'guard', 'inspector', 'king', 'lady',
    'lieutenant', 'lord', 'magister', 'major', 'master', 'miss', 'mother', 'mr', 'mrs',
    'ms', 'priest', 'prince', 'princess', 'private', 'prof', 'professor', 'queen',
    'scribe', 'sergeant', 'sir', 'sister', 'steward', 'uncle', 'warden',
]);

function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
}

function sha256Hex(text) {
    return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeChatLineageName(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/\.jsonl$/i, '')
        .replace(/\s+/g, ' ');
}

function normalizePredicate(raw) {
    const clean = String(raw ?? '')
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_')
        .replace(/[^\p{L}\p{N}_]/gu, '')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
    return clean || 'relates_to';
}

function toIntOrNull(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

function toIntOrDefault(val, fallback = 0) {
    const parsed = toIntOrNull(val);
    return parsed === null ? fallback : parsed;
}

/**
 * Escapes SillyTavern macros, legacy angle-bracket macros, and LLM special/control tokens
 * so retrieved episodic facts and beliefs remain strictly passive data inside prompts.
 * Exact parity with `core/vault-index.mjs`.
 */
export function escapeStMacros(text) {
    if (!text) return '';
    const s = String(text);
    if (!s.includes('{') && !s.includes('<')) return s;
    return s
        .replace(/\{(?=\{)/g, '{\u200B')
        .replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '<\u200B$1>')
        .replace(/<\|/g, '<\u200B|')
        .replace(/<(?=(?:end_of_turn|start_of_turn)\b)/gi, '<\u200B')
        .replace(/<(?=(?:channel|turn)\|>)/gi, '<\u200B');
}

const ST_LINEAGE_SUFFIX_RE =
    /\s*-\s*(?:Branch|Checkpoint)\s+#\d+(?:\s*(?:-\s*)?(?:\(\d{4}-\d{1,2}-\d{1,2}[^)]*\)|@?\d{4}-\d{1,2}-\d{1,2}(?:[@\sT_]+\d{1,2}[:h]\s*\d{1,2}m?(?:[:\s]*\d{1,2}s?(?:\s*\d+ms)?)?(?:\s*(?:am|pm|Z))?)?))?$/i;
const ST_LINEAGE_PREFIX_RE = /^(?:Branch|Checkpoint)\s+#\d+\s*-\s*/i;
const ST_LINEAGE_BARE_TOKEN_RE = /^(?:Branch|Checkpoint)\s+#\d+$/i;

export function stripStBranchSuffix(raw) {
    let s = normalizeChatLineageName(raw);
    if (!s) return '';
    // Drain leading legacy Branch/Checkpoint prefixes FIRST so nested prefix chains before a
    // timestamp-named root chat (e.g. `Checkpoint #3 - Branch #1 - 2026-12-25@08h50m00s`)
    // never get misparsed as a trailing timestamped suffix!
    while (ST_LINEAGE_PREFIX_RE.test(s)) {
        const next = s.replace(ST_LINEAGE_PREFIX_RE, '').trim();
        if (!next || next === s || ST_LINEAGE_BARE_TOKEN_RE.test(next)) break;
        s = next;
    }
    let prev;
    do {
        prev = s;
        s = s.replace(ST_LINEAGE_SUFFIX_RE, '').trim();
        while (ST_LINEAGE_PREFIX_RE.test(s)) {
            const next = s.replace(ST_LINEAGE_PREFIX_RE, '').trim();
            if (!next || next === s || ST_LINEAGE_BARE_TOKEN_RE.test(next)) break;
            s = next;
        }
    } while (s !== prev && s.length > 0);
    return s || normalizeChatLineageName(raw);
}

/**
 * Derives a path-safe per-chat SQLite filename stem (`chat_<24 hex>`).
 * Chats sharing `mainChat` (ST bookmarks/branches/checkpoints, nested Checkpoint #1 -> Branch #2 -> Root,
 * or a root chat whose `chatId` equals the branch's `mainChat`) share one ledger file;
 * optional `scopeKey` (e.g. `char:vane.png` or `group:<id>`) isolates unrelated characters/groups
 * that happen to share a chat name.
 */
export function deriveChatLedgerKey({
    scopeKey = '',
    mainChat = '',
    chatId = '',
    chatIntegrity = '',
} = {}) {
    const cleanScopeKey = String(scopeKey ?? '').normalize('NFC').trim();
    const cleanMain = normalizeChatLineageName(mainChat);
    const cleanChatId = normalizeChatLineageName(chatId);
    const cleanIntegrity = String(chatIntegrity ?? '').normalize('NFC').trim();

    let baseSeed;
    if (cleanMain) {
        baseSeed = stripStBranchSuffix(cleanMain);
    } else if (cleanChatId) {
        baseSeed = stripStBranchSuffix(cleanChatId);
    } else if (cleanIntegrity) {
        baseSeed = `integrity:${cleanIntegrity}`;
    } else {
        baseSeed = 'default:root';
    }

    const seed = cleanScopeKey ? `${cleanScopeKey}|${baseSeed}` : baseSeed;
    return `chat_${sha256Hex(seed).slice(0, 24)}`;
}

function readSwipeFromLookup(source, mesId) {
    if (!source) return 0;
    let raw;
    if (source instanceof Map) {
        raw = source.get(mesId);
    } else if (Array.isArray(source)) {
        raw = source[mesId];
    } else if (typeof source === 'object') {
        raw = source[mesId] ?? source[String(mesId)];
    }
    const parsed = toIntOrNull(raw);
    return parsed !== null && parsed >= 0 ? parsed : 0;
}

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

/**
 * Derives a canonical branch_id from ST `chat_metadata.integrity` (UUIDv4), with deterministic fallback.
 */
export function deriveBranchId({ chatIntegrity = '', chatId = '' } = {}) {
    const cleanIntegrity = String(chatIntegrity ?? '').normalize('NFC').trim();
    if (cleanIntegrity) {
        if (SAFE_BRANCH_ID_RE.test(cleanIntegrity)) {
            return cleanIntegrity;
        }
        return `branch_${sha256Hex(`integrity:${cleanIntegrity}`).slice(0, 24)}`;
    }
    const cleanChatId = normalizeChatLineageName(chatId);
    if (cleanChatId) {
        return `branch_${sha256Hex(`chat:${cleanChatId}`).slice(0, 24)}`;
    }
    return 'branch_default';
}

/**
 * Pure deterministic salience scorer in [0, 1] implementing §5.3 of the RavenVault v2 spec.
 * Fades routine minor events cleanly below 0.05 over 500+ turns while keeping
 * unresolved plot threads & active story arcs retrievable (>= 0.45 floor).
 */
export function computeDefaultSalience(edge, { currentTick = 0, activeArcIds = null } = {}) {
    const validFrom = Number.isFinite(edge?.validFromTick)
        ? edge.validFromTick
        : (Number.isFinite(edge?.valid_from_tick) ? edge.valid_from_tick : 0);
    const lastRecalled = Number.isFinite(edge?.lastRecalledTick)
        ? edge.lastRecalledTick
        : (Number.isFinite(edge?.last_recalled_tick) ? edge.last_recalled_tick : 0);
    const age = Math.max(0, currentTick - validFrom) * 0.5;
    const recencyAge = Math.max(0, currentTick - Math.max(validFrom, lastRecalled)) * 0.5;

    const rawBase = Number.isFinite(edge?.baseSalience)
        ? edge.baseSalience
        : (Number.isFinite(edge?.base_salience) ? edge.base_salience : 0.5);
    const base = clamp(rawBase, 0.05, 1.0);

    const rawRecall = Number.isFinite(edge?.recallCount)
        ? edge.recallCount
        : (Number.isFinite(edge?.recall_count) ? edge.recall_count : 0);
    const recallCount = Math.max(0, rawRecall);

    const edgeKind = edge?.edgeKind ?? edge?.edge_kind ?? 'state';
    const threadStatus = edge?.threadStatus ?? edge?.thread_status ?? 'none';
    const rawDecay = Number.isFinite(edge?.decayRate)
        ? edge.decayRate
        : (Number.isFinite(edge?.decay_rate) ? edge.decay_rate : undefined);
    const arcId = edge?.arcId ?? edge?.arc_id ?? '';

    const isOpenThread =
        threadStatus === 'open'
        || threadStatus === 'progressed'
        || (edgeKind === 'plot_thread' && threadStatus !== 'resolved' && threadStatus !== 'abandoned');

    let lambda;
    let floor;
    if (isOpenThread) {
        lambda = 0.0015;
        floor = Math.max(0.45, base * 0.65);
    } else if (threadStatus === 'resolved' || threadStatus === 'abandoned') {
        lambda = 0.015;
        floor = 0.0;
    } else if (edgeKind === 'state' || edgeKind === 'relationship') {
        lambda = 0.006;
        floor = 0.12;
    } else {
        lambda = Math.max(0.014, rawDecay ?? 0.018);
        floor = 0.0;
    }

    const effectiveLambda = lambda / (1 + 0.35 * Math.log1p(recallCount));
    const recencyBoost = recallCount > 0
        ? 0.12 * Math.exp(-0.04 * recencyAge) * Math.min(1, recallCount / 3)
        : 0;
    const arcBonus = (arcId && activeArcIds && activeArcIds.has(arcId)) ? 0.10 : 0;

    return clamp(Math.max(floor, base * Math.exp(-effectiveLambda * age) + recencyBoost + arcBonus), 0, 1);
}

/**
 * Inverse-document-frequency decay multiplier in [0.15, 1.0] for episodic entity bonuses.
 * Preserves full bonus (1.0) on small visible corpora (< 8 active edges) and rare entities
 * (df/total <= 0.15), and smoothly attenuates ubiquitous speaker keys down to 0.15
 * at df/total >= 0.55 so ubiquitous names cannot swamp exact lexical FTS5 hits.
 */
function computeEntityIdfScale(df, total) {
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
function buildFtsPhraseFromEntityKey(entityKey) {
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
function countWeightedColumnTfForExpr(rawRow, cleanPhrase, phraseTokens, isCjkPhrase) {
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

function isUnresolvedThreadRow(row) {
    const threadStatus = row.threadStatus ?? row.thread_status ?? 'none';
    const edgeKind = row.edgeKind ?? row.edge_kind ?? 'state';
    return (
        threadStatus === 'open'
        || threadStatus === 'progressed'
        || (edgeKind === 'plot_thread' && threadStatus !== 'resolved' && threadStatus !== 'abandoned')
    );
}

const KNOWER_REGEX_CACHE = new Map();
const KNOWER_ASCII_REGEX_CACHE = new Map();

function isKnowerTermInText(term, rawTextNorm) {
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

function extractSearchTerms(queryText, maxTokens = 64) {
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
        if (expressions.length >= maxTokens) break;
        const phrase = extractedTemporal[i];
        if (!phrase || seen.has(phrase)) continue;
        seen.add(phrase);
        temporalPhrases.push(phrase);
        const expr = `"${phrase.replace(/"/g, '""')}"`;
        expressions.push(expr);
        contentExpressions.push(expr);
    }

    // 1. Preserve hyphenated/slashed alphanumeric codes (e.g. "Form-7B" -> `"form 7b"`).
    if (cleaned.includes('-') || cleaned.includes('/')) {
        const codeRe = isAscii
            ? /(?<![A-Za-z0-9])([A-Za-z0-9]{1,16})[-/]([A-Za-z0-9]{1,16})(?![A-Za-z0-9])/g
            : /(?<![\p{L}\p{N}])([\p{L}\p{N}]{1,16})[-/]([\p{L}\p{N}]{1,16})(?![\p{L}\p{N}])/gu;
        for (const m of cleaned.matchAll(codeRe)) {
            const p1 = m[1].toLowerCase();
            const p2 = m[2].toLowerCase();
            if (/\d/.test(p1) || /\d/.test(p2) || (p1.length >= 2 && p2.length >= 1)) {
                const phrase = `${p1} ${p2}`;
                if (!seen.has(phrase)) {
                    seen.add(phrase);
                    const expr = `"${phrase.replace(/"/g, '""')}"`;
                    expressions.push(expr);
                    if (
                        (!ENGLISH_STOPWORDS.has(p1) && !CHITCHAT_TERMS.has(p1))
                        || (!ENGLISH_STOPWORDS.has(p2) && !CHITCHAT_TERMS.has(p2))
                    ) {
                        contentExpressions.push(expr);
                    }
                    if (expressions.length >= maxTokens) break;
                }
            }
        }
    }

    // 2. Individual Unicode alphanumeric tokens.
    const rawMatches = (isAscii ? cleaned.match(/[A-Za-z0-9]+/g) : cleaned.match(/[\p{L}\p{N}]+/gu)) ?? [];
    for (const raw of rawMatches) {
        if (expressions.length >= maxTokens) break;
        const lower = raw.toLowerCase();
        const isCjk = isAscii ? false : CJK_SCRIPT_RE.test(raw);
        if (!isCjk && lower.length < 2) continue;
        const hasDigit = /\d/.test(raw);
        if (!hasDigit && !isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
        if (seen.has(lower)) continue;
        seen.add(lower);
        const expr = `"${lower.replace(/"/g, '""')}"`;
        individualTerms.push(lower);
        expressions.push(expr);
        if (!CHITCHAT_TERMS.has(lower)) {
            contentTerms.push(lower);
            contentExpressions.push(expr);
        }
    }

    return { expressions, individualTerms, contentExpressions, contentTerms, temporalPhrases };
}

function buildSafeFts5Query(termsObj) {
    const exprs = termsObj?.expressions ?? [];
    if (exprs.length === 0) return '';
    return exprs.join(' OR ');
}

function hydrateEpistemicRow(r) {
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

function hydrateEdgeRow(row, epistemics = []) {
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

function clampTextToTokenBudget(text, maxTokens) {
    if (maxTokens <= 0) return '';
    if (estimateTokens(text) <= maxTokens) return text;
    const codePoints = Array.from(text);
    let lo = 0;
    let hi = codePoints.length;
    let best = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = mid < codePoints.length
            ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
            : codePoints.join('');
        if (estimateTokens(candidate) <= maxTokens) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (best) return best;
    // Fallback without ellipsis for extreme tiny budgets.
    lo = 0;
    hi = codePoints.length;
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = codePoints.slice(0, mid).join('');
        if (estimateTokens(candidate) <= maxTokens) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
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
function resolveHolderEffectiveEpistemic(rows, branchDepthById) {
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

function formatTimePrefix(temporalTag) {
    const clean = String(temporalTag ?? '').trim();
    return clean ? `${clean} | ` : '';
}

function formatStandardEdgeLine(row, { isOpenThread = false, extraBadge = '', currentClock = DEFAULT_NARRATIVE_CLOCK } = {}) {
    const rawStoryLabel = row.storyTimeLabel ?? row.story_time_label ?? '';
    const rawEventLabel = row.eventTimeLabel ?? row.event_time_label ?? '';
    const rawEventDay = row.eventDay !== undefined ? row.eventDay : row.event_day;
    let temporalTag;
    if (
        (currentClock?.timeEpoch ?? 0) === 0
        && (currentClock?.storyDay ?? 0) === 0
        && !rawEventLabel
        && (rawEventDay === null || rawEventDay === undefined)
        && typeof rawStoryLabel === 'string'
        && !NON_ASCII_RE.test(rawStoryLabel)
        && FAST_CLEAN_LABEL_RE.test(rawStoryLabel)
    ) {
        temporalTag = rawStoryLabel.trim().replace(/\s+/g, ' ');
    } else {
        temporalTag = formatTemporalTag(row, currentClock);
    }
    const threadStatus = row.threadStatus ?? row.thread_status ?? 'none';
    const factText = row.factText ?? row.fact_text ?? '';
    const tags = [];
    if (temporalTag) tags.push(temporalTag);
    if (isOpenThread) {
        tags.push(threadStatus === 'progressed' ? 'Open Thread · Progressed' : 'Open Thread');
    }
    if (extraBadge) tags.push(extraBadge);
    const prefix = tags.length > 0 ? `[${tags.join(' | ')}] ` : '';
    return `- ${prefix}${factText}`;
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

function evaluateEdgeEpistemicGate(row, eps, {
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
    const isHolderPresent = holder => {
        if (
            presentKeys.has(holder.holderKey)
            || checkTermInKnower(holder.holderRaw)
            || (holder.holderKey !== holder.holderRaw.toLowerCase() && checkTermInKnower(holder.holderKey))
        ) {
            return true;
        }
        if (holderAliasTermsLookup) {
            const extraTerms = holderAliasTermsLookup(holder);
            for (let i = 0; i < extraTerms.length; i++) {
                const term = extraTerms[i];
                const termKey = normalizeLookupKey(term);
                if ((termKey && presentKeys.has(termKey)) || checkTermInKnower(term)) {
                    return true;
                }
            }
        }
        return false;
    };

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

const NON_ASCII_RE = /[^\x00-\x7F]/;

function fastNfc(str) {
    const s = String(str ?? '');
    return NON_ASCII_RE.test(s) ? s.normalize('NFC') : s;
}

function padToBucket(items) {
    const len = items.length;
    if (len === 0) return [];
    let bucket;
    if (len <= 8) bucket = 8;
    else if (len <= 16) bucket = 16;
    else if (len <= 24) bucket = 24;
    else if (len <= 32) bucket = 32;
    else if (len <= 48) bucket = 48;
    else if (len <= 64) bucket = 64;
    else if (len <= 96) bucket = 96;
    else if (len <= 128) bucket = 128;
    else if (len <= 256) bucket = 256;
    else bucket = 400;
    if (len === bucket) return items;
    const out = new Array(bucket);
    const padVal = items[len - 1];
    for (let i = 0; i < len; i++) out[i] = items[i];
    for (let i = len; i < bucket; i++) out[i] = padVal;
    return out;
}

function scoreTextOverlap(text, contentTerms) {
    if (!text || !contentTerms || contentTerms.length === 0) return 0;
    const norm = fastNfc(text).toLowerCase();
    let hits = 0;
    for (let i = 0; i < contentTerms.length; i++) {
        if (norm.includes(contentTerms[i])) hits += 1;
    }
    return hits / Math.max(1, Math.min(contentTerms.length, 6));
}

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branches (
    branch_id TEXT PRIMARY KEY,
    main_chat TEXT NOT NULL DEFAULT '',
    chat_name TEXT NOT NULL DEFAULT '',
    parent_branch_id TEXT REFERENCES branches(branch_id) ON DELETE SET NULL,
    fork_mes_id INTEGER,
    head_mes_id INTEGER NOT NULL DEFAULT -1,
    current_tick INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    chat_id TEXT NOT NULL DEFAULT '',
    scope_key TEXT NOT NULL DEFAULT '',
    lineage_detached INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS active_swipes (
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    mes_id INTEGER NOT NULL,
    active_swipe_id INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (branch_id, mes_id)
);

CREATE TABLE IF NOT EXISTS branch_messages (
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    mes_id INTEGER NOT NULL,
    message_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (branch_id, mes_id)
);

CREATE TABLE IF NOT EXISTS edges (
    edge_id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    source_mes_id INTEGER NOT NULL,
    source_swipe_id INTEGER NOT NULL DEFAULT 0,
    subject_key TEXT NOT NULL,
    subject_raw TEXT NOT NULL,
    predicate TEXT NOT NULL,
    object_key TEXT NOT NULL,
    object_raw TEXT NOT NULL,
    fact_text TEXT NOT NULL,
    edge_kind TEXT NOT NULL DEFAULT 'state' CHECK (
        edge_kind IN ('state', 'event', 'plot_thread', 'relationship', 'belief')
    ),
    valid_from_tick INTEGER NOT NULL DEFAULT 0,
    valid_until_tick INTEGER,
    story_time_label TEXT NOT NULL DEFAULT '',
    event_time_label TEXT NOT NULL DEFAULT '',
    time_epoch INTEGER NOT NULL DEFAULT 0,
    story_day INTEGER NOT NULL DEFAULT 0,
    event_day INTEGER,
    arc_id TEXT NOT NULL DEFAULT '',
    caused_by_edge_id TEXT REFERENCES edges(edge_id) ON DELETE SET NULL,
    thread_status TEXT NOT NULL DEFAULT 'none' CHECK (
        thread_status IN ('none', 'open', 'progressed', 'resolved', 'abandoned')
    ),
    base_salience REAL NOT NULL DEFAULT 0.5,
    decay_rate REAL NOT NULL DEFAULT 0.012,
    last_recalled_tick INTEGER NOT NULL DEFAULT 0,
    recall_count INTEGER NOT NULL DEFAULT 0,
    visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'scene_local', 'secret')),
    scene_location_key TEXT NOT NULL DEFAULT '',
    consolidated_at INTEGER,
    consolidated_page_rel TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 0.85,
    origin TEXT NOT NULL DEFAULT 'extracted' CHECK (origin IN ('extracted', 'manual', 'edited')),
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS edge_supersessions (
    supersession_id TEXT PRIMARY KEY,
    superseded_edge_id TEXT NOT NULL REFERENCES edges(edge_id) ON DELETE CASCADE,
    superseding_edge_id TEXT REFERENCES edges(edge_id) ON DELETE SET NULL,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    source_mes_id INTEGER NOT NULL,
    source_swipe_id INTEGER NOT NULL DEFAULT 0,
    superseded_at_tick INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT 'superseded' CHECK (
        reason IN ('superseded', 'contradicted', 'resolved', 'consolidated', 'manual')
    ),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS edge_epistemics (
    edge_id TEXT NOT NULL REFERENCES edges(edge_id) ON DELETE CASCADE,
    holder_key TEXT NOT NULL,
    holder_raw TEXT NOT NULL,
    epistemic_state TEXT NOT NULL CHECK (
        epistemic_state IN ('direct_witness', 'present_in_scene', 'told_by', 'false_belief')
    ),
    source_entity_key TEXT NOT NULL DEFAULT '',
    source_entity_raw TEXT NOT NULL DEFAULT '',
    believed_fact_text TEXT NOT NULL DEFAULT '',
    acquired_mes_id INTEGER NOT NULL,
    acquired_swipe_id INTEGER NOT NULL DEFAULT 0,
    acquired_tick INTEGER NOT NULL DEFAULT 0,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    PRIMARY KEY (edge_id, holder_key, branch_id, acquired_mes_id, acquired_swipe_id)
);

CREATE TABLE IF NOT EXISTS edge_thread_events (
    event_id TEXT PRIMARY KEY,
    target_edge_id TEXT NOT NULL REFERENCES edges(edge_id) ON DELETE CASCADE,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    source_mes_id INTEGER NOT NULL,
    source_swipe_id INTEGER NOT NULL DEFAULT 0,
    thread_status TEXT NOT NULL CHECK (
        thread_status IN ('none', 'open', 'progressed', 'resolved', 'abandoned')
    ),
    caused_by_edge_id TEXT REFERENCES edges(edge_id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS edges_fts USING fts5(
    edge_id UNINDEXED,
    subject_raw,
    predicate,
    object_raw,
    fact_text,
    story_time_label,
    event_time_label,
    arc_id,
    tokenize = 'porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_edges_ai AFTER INSERT ON edges BEGIN
    INSERT INTO edges_fts(rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id)
    VALUES (NEW.rowid, NEW.edge_id, NEW.subject_raw, NEW.predicate, NEW.object_raw, NEW.fact_text, NEW.story_time_label, NEW.event_time_label, NEW.arc_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_edges_ad AFTER DELETE ON edges BEGIN
    DELETE FROM edges_fts WHERE rowid = OLD.rowid;
END;

CREATE TRIGGER IF NOT EXISTS trg_edges_au AFTER UPDATE OF subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id ON edges BEGIN
    DELETE FROM edges_fts WHERE rowid = OLD.rowid;
    INSERT INTO edges_fts(rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id)
    VALUES (NEW.rowid, NEW.edge_id, NEW.subject_raw, NEW.predicate, NEW.object_raw, NEW.fact_text, NEW.story_time_label, NEW.event_time_label, NEW.arc_id);
END;

CREATE TABLE IF NOT EXISTS extraction_log (
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    mes_id INTEGER NOT NULL,
    swipe_id INTEGER NOT NULL DEFAULT 0,
    content_sha256 TEXT NOT NULL,
    extracted_edge_count INTEGER NOT NULL DEFAULT 0,
    superseded_count INTEGER NOT NULL DEFAULT 0,
    time_epoch INTEGER NOT NULL DEFAULT 0,
    story_day INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'skipped', 'error')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (branch_id, mes_id, swipe_id)
);

CREATE INDEX IF NOT EXISTS idx_branches_parent ON branches(parent_branch_id);
CREATE INDEX IF NOT EXISTS idx_branches_main_chat ON branches(main_chat);
CREATE INDEX IF NOT EXISTS idx_branches_chat_id ON branches(chat_id);
CREATE INDEX IF NOT EXISTS idx_edges_branch_mes_swipe ON edges(branch_id, source_mes_id, source_swipe_id);
CREATE INDEX IF NOT EXISTS idx_edges_branch_mes_tick ON edges(branch_id, source_mes_id, valid_from_tick);
CREATE INDEX IF NOT EXISTS idx_edges_branch_clock ON edges(branch_id, source_mes_id)
    WHERE time_epoch > 0 OR story_day > 0;
CREATE INDEX IF NOT EXISTS idx_extraction_log_clock ON extraction_log(branch_id, mes_id)
    WHERE status = 'ok' AND (time_epoch > 0 OR story_day > 0);
CREATE INDEX IF NOT EXISTS idx_edges_branch_open_threads ON edges(branch_id, source_mes_id)
    WHERE thread_status IN ('open', 'progressed')
       OR (edge_kind = 'plot_thread' AND thread_status NOT IN ('resolved', 'abandoned'));
CREATE INDEX IF NOT EXISTS idx_edges_branch_salience ON edges(branch_id, base_salience DESC, source_mes_id DESC);
CREATE INDEX IF NOT EXISTS idx_edges_branch_valid_until ON edges(branch_id, valid_until_tick, source_mes_id) WHERE valid_until_tick IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_edges_branch_consolidated ON edges(branch_id, source_mes_id) WHERE consolidated_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_edges_subject_pred ON edges(subject_key, predicate);
CREATE INDEX IF NOT EXISTS idx_edges_object_pred ON edges(object_key, predicate);
CREATE INDEX IF NOT EXISTS idx_edges_arc_status ON edges(arc_id, thread_status);
CREATE INDEX IF NOT EXISTS idx_edges_valid_ticks ON edges(valid_from_tick, valid_until_tick);
CREATE INDEX IF NOT EXISTS idx_edges_visibility ON edges(visibility);
CREATE INDEX IF NOT EXISTS idx_edges_caused_by ON edges(caused_by_edge_id);
CREATE INDEX IF NOT EXISTS idx_edges_consolidated ON edges(consolidated_at);
CREATE INDEX IF NOT EXISTS idx_supersessions_target ON edge_supersessions(superseded_edge_id, branch_id, source_mes_id);
CREATE INDEX IF NOT EXISTS idx_supersessions_superseding ON edge_supersessions(superseding_edge_id) WHERE superseding_edge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_supersessions_branch_mes ON edge_supersessions(branch_id, source_mes_id, source_swipe_id);
CREATE INDEX IF NOT EXISTS idx_epistemics_holder ON edge_epistemics(holder_key, epistemic_state);
CREATE INDEX IF NOT EXISTS idx_epistemics_false_belief ON edge_epistemics(branch_id, acquired_mes_id DESC)
    WHERE epistemic_state = 'false_belief';
CREATE INDEX IF NOT EXISTS idx_epistemics_edge ON edge_epistemics(edge_id);
CREATE INDEX IF NOT EXISTS idx_epistemics_branch_mes ON edge_epistemics(branch_id, acquired_mes_id, acquired_swipe_id);
CREATE INDEX IF NOT EXISTS idx_thread_events_target ON edge_thread_events(target_edge_id, branch_id, source_mes_id);
CREATE INDEX IF NOT EXISTS idx_thread_events_caused_by ON edge_thread_events(caused_by_edge_id) WHERE caused_by_edge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_thread_events_branch_mes ON edge_thread_events(branch_id, source_mes_id, source_swipe_id);
`;

const REQUIRED_LEDGER_TABLES_V2 = Object.freeze([
    'meta',
    'branches',
    'active_swipes',
    'branch_messages',
    'edges',
    'edge_supersessions',
    'edge_epistemics',
    'edge_thread_events',
    'edges_fts',
    'extraction_log',
]);

function isReadOnlyCantOpenError(err) {
    const code = Number(err?.errcode);
    if (code === 8 || code === 14) return true; // SQLITE_READONLY (8), SQLITE_CANTOPEN (14)
    const msg = String(err?.message ?? '');
    return /readonly|cantopen|unable to open|permission denied|SQLITE_READONLY|SQLITE_CANTOPEN/i.test(msg);
}

export class EpisodicLedger {
    /**
     * @param {object} opts
     * @param {string} opts.dbPath Path to the per-chat SQLite ledger (must be outside Markdown vaults)
     * @param {boolean} [opts.readOnly=false] Open without mkdir, WAL, DDL, or writes
     */
    constructor({ dbPath, readOnly = false } = {}) {
        if (!dbPath || typeof dbPath !== 'string' || !dbPath.trim()) {
            throw new Error('EpisodicLedger requires a valid dbPath.');
        }
        const rawDb = dbPath.trim();
        this.dbPath = rawDb === ':memory:' ? ':memory:' : path.resolve(rawDb);
        this.readOnly = Boolean(readOnly);
        this.isImmutableReadOnly = false;
        this.db = null;
        this._stmts = null;
        this._dynStmtCache = new Map();
        this._inTx = false;
        this._mutationSeq = 0;
        this._segmentMutationSeq = 0;
        this._telemetryCache = new Map();
        this._segmentMetaCache = new Map();
        this._cowLineageByBranch = new Map();
        this._hasEdgeTemporalCols = true;
        this._hasEdgeOriginCol = true;
        this._hasEdgePinnedCol = true;
        this._hasLogClockCols = true;
        this._hasFtsEventTimeCol = true;
        this._edgesFtsBm25Weights = EDGES_FTS_BM25_WEIGHTS_V3;
    }

    _detectSchemaCapabilities(db) {
        const edgeCols = new Set(db.prepare(`PRAGMA table_info(edges)`).all().map(r => r.name));
        const logCols = new Set(db.prepare(`PRAGMA table_info(extraction_log)`).all().map(r => r.name));
        const ftsCols = new Set(db.prepare(`PRAGMA table_info(edges_fts)`).all().map(r => r.name));
        this._hasEdgeTemporalCols = (
            edgeCols.has('event_time_label')
            && edgeCols.has('time_epoch')
            && edgeCols.has('story_day')
            && edgeCols.has('event_day')
        );
        this._hasEdgeOriginCol = edgeCols.has('origin');
        this._hasEdgePinnedCol = edgeCols.has('is_pinned');
        this._hasLogClockCols = logCols.has('time_epoch') && logCols.has('story_day');
        this._hasFtsEventTimeCol = ftsCols.has('event_time_label');
        this._edgesFtsBm25Weights = this._hasFtsEventTimeCol
            ? EDGES_FTS_BM25_WEIGHTS_V3
            : EDGES_FTS_BM25_WEIGHTS_V2;
    }

    async open({ readOnly = this.readOnly } = {}) {
        const effectiveReadOnly = Boolean(readOnly);
        if (this.db) {
            if (this.readOnly && !effectiveReadOnly) {
                throw new Error('EpisodicLedger is already open in readOnly mode; close() before reopening read-write.');
            }
            return this;
        }
        this.readOnly = effectiveReadOnly;
        this.isImmutableReadOnly = false;

        if (effectiveReadOnly) {
            if (!existsSync(this.dbPath)) {
                const err = new Error(`EpisodicLedger file does not exist: ${this.dbPath}`);
                err.code = 'ENOENT';
                throw err;
            }
            let db = null;
            try {
                db = await openDatabase(this.dbPath, { readOnly: true });
                db.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get();
            } catch (err) {
                if (db) {
                    try { db.close(); } catch { /* ignore */ }
                    db = null;
                }
                if (!isReadOnlyCantOpenError(err)) {
                    throw err;
                }
                const normalizedUriPath = this.dbPath.replace(/\\/g, '/');
                const uriPath = /^[A-Za-z]:\//.test(normalizedUriPath)
                    ? `/${normalizedUriPath}`
                    : normalizedUriPath;
                const encodedPath = encodeURI(uriPath)
                    .replace(/#/g, '%23')
                    .replace(/\?/g, '%3F');
                const immutableUri = `file:${encodedPath}?mode=ro&immutable=1`;
                db = await openDatabase(immutableUri, { readOnly: true });
                try {
                    db.prepare(`SELECT 1 FROM sqlite_master LIMIT 1`).get();
                    this.isImmutableReadOnly = true;
                } catch (immErr) {
                    try { db.close(); } catch { /* ignore */ }
                    throw immErr;
                }
            }

            try {
                const tables = new Set(
                    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name),
                );
                for (const req of REQUIRED_LEDGER_TABLES_V2) {
                    if (!tables.has(req)) {
                        throw new Error(
                            `Invalid or incompatible EpisodicLedger schema in readOnly mode: missing required table '${req}'.`,
                        );
                    }
                }
                const verRow = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get();
                if (verRow?.value !== LEDGER_SCHEMA_VERSION && verRow?.value !== '2') {
                    throw new Error(
                        `Incompatible EpisodicLedger schema_version '${verRow?.value ?? 'missing'}' in readOnly mode (expected '${LEDGER_SCHEMA_VERSION}' or '2').`,
                    );
                }
                const branchCols = new Set(db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name));
                if (!branchCols.has('chat_id') || !branchCols.has('scope_key') || !branchCols.has('lineage_detached')) {
                    throw new Error(
                        'Incompatible EpisodicLedger schema in readOnly mode: branches table missing chat_id/scope_key/lineage_detached columns.',
                    );
                }
            } catch (valErr) {
                try { db.close(); } catch { /* ignore */ }
                throw valErr;
            }

            this.db = db;
            this._detectSchemaCapabilities(db);
            this._prepareStatements();
            this._dynStmtCache.clear();
            this._mutationSeq = 0;
            this._segmentMutationSeq = 0;
            this._telemetryCache.clear();
            this._segmentMetaCache.clear();
            return this;
        }

        if (this.dbPath !== ':memory:') {
            await mkdir(path.dirname(this.dbPath), { recursive: true });
        }
        this.db = await openDatabase(this.dbPath);
        try {
            // Validate existing non-empty DB schema BEFORE PRAGMA journal_mode = WAL so
            // incompatible foreign DBs (e.g. Vault Index in 'delete' journal_mode) stay byte-untouched!
            this._validateSchemaBeforePragmas();
            this.db.exec(`
                PRAGMA synchronous = NORMAL;
                PRAGMA journal_mode = WAL;
                PRAGMA foreign_keys = ON;
                PRAGMA busy_timeout = 5000;
            `);
            this._initSchema();
            this._detectSchemaCapabilities(this.db);
            this._prepareStatements();
        } catch (err) {
            try { this.db.close(); } catch { /* ignore */ }
            this.db = null;
            this._stmts = null;
            throw err;
        }
        this._dynStmtCache.clear();
        this._mutationSeq = 0;
        this._segmentMutationSeq = 0;
        this._telemetryCache.clear();
        this._segmentMetaCache.clear();
        this._cowLineageByBranch.clear();
        return this;
    }

    close() {
        if (!this.db) return;
        try {
            this.db.close();
        } finally {
            this.db = null;
            this._stmts = null;
            this._dynStmtCache.clear();
            this._inTx = false;
            this.isImmutableReadOnly = false;
            this._telemetryCache.clear();
            this._segmentMetaCache.clear();
            this._cowLineageByBranch.clear();
        }
    }

    _getCachedStmt(sql) {
        let stmt = this._dynStmtCache.get(sql);
        if (!stmt) {
            if (this._dynStmtCache.size >= 64) {
                this._dynStmtCache.clear();
            }
            stmt = this.db.prepare(sql);
            this._dynStmtCache.set(sql, stmt);
        }
        return stmt;
    }

    _assertOpen() {
        if (!this.db || !this._stmts) {
            throw new Error('EpisodicLedger is not open. Call await ledger.open() first.');
        }
    }

    _assertWritable(methodName = 'mutation') {
        this._assertOpen();
        if (this.readOnly) {
            throw new Error(`EpisodicLedger is open in readOnly mode; '${methodName}' is not permitted.`);
        }
    }

    _markMutated({ swipeOnly = false } = {}) {
        this._mutationSeq += 1;
        this._telemetryCache.clear();
        if (!swipeOnly) {
            this._segmentMutationSeq += 1;
            this._segmentMetaCache.clear();
        }
    }

    runInTransaction(fn) {
        this._assertWritable('runInTransaction');
        if (typeof fn !== 'function') {
            throw new Error('runInTransaction requires a callback function.');
        }
        return this._runInTransaction(fn);
    }

    _runInTransaction(fn) {
        if (this._inTx) return fn();
        this._inTx = true;
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const res = fn();
            this.db.exec('COMMIT');
            return res;
        } catch (err) {
            try {
                this.db.exec('ROLLBACK');
            } catch {
                // Ignore rollback error if already rolled back.
            }
            throw err;
        } finally {
            this._inTx = false;
        }
    }

    _validateSchemaBeforePragmas() {
        const existingTables = new Set(
            this.db
                .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
                .all()
                .map(r => r.name),
        );
        if (existingTables.size === 0) return;

        if (!existingTables.has('meta')) {
            throw new Error(
                'Refusing to open or overwrite unrecognized SQLite database (missing meta table).',
            );
        }

        const verRow = this.db
            .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
            .get();
        const ver = verRow?.value;

        if (ver === LEDGER_SCHEMA_VERSION || ver === '2' || ver === '1') {
            if (!existingTables.has('branches') || !existingTables.has('edges')) {
                throw new Error(
                    `Refusing to open incompatible SQLite database: schema_version='${ver}' is missing required ledger tables (branches, edges).`,
                );
            }
            return;
        }

        throw new Error(
            `Refusing to open or overwrite SQLite database with incompatible schema_version '${ver ?? 'missing'}' (expected '${LEDGER_SCHEMA_VERSION}' or migratable '1'/'2').`,
        );
    }

    _initSchema() {
        const existingTables = new Set(
            this.db
                .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
                .all()
                .map(r => r.name),
        );

        // Brand-new empty SQLite database: initialize v2 schema cleanly.
        if (existingTables.size === 0) {
            this._runInTransaction(() => {
                this.db.exec(SCHEMA_DDL);
                this.db
                    .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`)
                    .run(LEDGER_SCHEMA_VERSION);
            });
            return;
        }

        // Non-empty database: inspect meta.schema_version WITHOUT dropping foreign tables!
        if (!existingTables.has('meta')) {
            throw new Error(
                'Refusing to open or overwrite unrecognized SQLite database (missing meta table).',
            );
        }

        const verRow = this.db
            .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
            .get();
        const ver = verRow?.value;

        if (ver === LEDGER_SCHEMA_VERSION) {
            if (!existingTables.has('branches') || !existingTables.has('edges')) {
                throw new Error(
                    `Refusing to open incompatible SQLite database: schema_version='${ver}' is missing required ledger tables (branches, edges).`,
                );
            }
            const edgesDdl = this.db
                .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'edges'`)
                .get()?.sql ?? '';
            const edgeCols = new Set(
                this.db.prepare(`PRAGMA table_info(edges)`).all().map(r => r.name),
            );
            const hasAllEdgeTemporalCols = (
                edgeCols.has('event_time_label')
                && edgeCols.has('time_epoch')
                && edgeCols.has('story_day')
                && edgeCols.has('event_day')
            );
            const hasLogClockCols = existingTables.has('extraction_log') && (() => {
                const logCols = new Set(
                    this.db.prepare(`PRAGMA table_info(extraction_log)`).all().map(r => r.name),
                );
                return logCols.has('time_epoch') && logCols.has('story_day');
            })();
            const hasFtsEventTimeCol = existingTables.has('edges_fts') && (() => {
                const ftsCols = new Set(
                    this.db.prepare(`PRAGMA table_info(edges_fts)`).all().map(r => r.name),
                );
                return ftsCols.has('event_time_label');
            })();
            const trgAiSql = this.db
                .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_edges_ai'`)
                .get()?.sql ?? '';
            const trgAuSql = this.db
                .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_edges_au'`)
                .get()?.sql ?? '';
            if (
                edgesDdl.includes("'scene_local'")
                && hasAllEdgeTemporalCols
                && hasLogClockCols
                && hasFtsEventTimeCol
                && trgAiSql.includes('event_time_label')
                && trgAuSql.includes('event_time_label')
            ) {
                // Ensure all v3 columns/objects/indexes exist on partially initialized v3 DBs.
                this._runInTransaction(() => {
                    const branchCols = new Set(
                        this.db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name),
                    );
                    if (!branchCols.has('chat_id')) {
                        this.db.exec(`ALTER TABLE branches ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''`);
                    }
                    if (!branchCols.has('scope_key')) {
                        this.db.exec(`ALTER TABLE branches ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''`);
                    }
                    if (!branchCols.has('lineage_detached')) {
                        this.db.exec(`ALTER TABLE branches ADD COLUMN lineage_detached INTEGER NOT NULL DEFAULT 0`);
                    }
                    if (!edgeCols.has('origin')) {
                        this.db.exec(`ALTER TABLE edges ADD COLUMN origin TEXT NOT NULL DEFAULT 'extracted' CHECK (origin IN ('extracted', 'manual', 'edited'))`);
                    }
                    if (!edgeCols.has('is_pinned')) {
                        this.db.exec(`ALTER TABLE edges ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1))`);
                    }
                    this.db.exec(SCHEMA_DDL);
                });
                return;
            }
        }

        if (ver === '1' || ver === '2' || ver === LEDGER_SCHEMA_VERSION) {
            if (!existingTables.has('branches') || !existingTables.has('edges')) {
                throw new Error(
                    `Refusing to migrate incompatible SQLite database: schema_version='${ver}' is missing required ledger tables (branches, edges).`,
                );
            }
            // Lossless v1/v2/pre-spike-v3 -> v3 migration:
            // Set PRAGMA foreign_keys = OFF outside the transaction so DROP TABLE edges never cascades,
            // and never use ALTER TABLE edges RENAME (which rewrites child FKs in SQLite 3.50.4).
            this.db.exec('PRAGMA foreign_keys = OFF;');
            try {
                this._runInTransaction(() => {
                    const branchCols = new Set(
                        this.db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name),
                    );
                    if (!branchCols.has('chat_id')) {
                        this.db.exec(`ALTER TABLE branches ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''`);
                    }
                    if (!branchCols.has('scope_key')) {
                        this.db.exec(`ALTER TABLE branches ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''`);
                    }
                    if (!branchCols.has('lineage_detached')) {
                        this.db.exec(`ALTER TABLE branches ADD COLUMN lineage_detached INTEGER NOT NULL DEFAULT 0`);
                    }

                    // Upgrade existing extraction_log BEFORE SCHEMA_DDL so partial clock indexes succeed.
                    if (existingTables.has('extraction_log')) {
                        const logCols = new Set(
                            this.db.prepare(`PRAGMA table_info(extraction_log)`).all().map(r => r.name),
                        );
                        if (!logCols.has('time_epoch')) {
                            this.db.exec(`ALTER TABLE extraction_log ADD COLUMN time_epoch INTEGER NOT NULL DEFAULT 0`);
                        }
                        if (!logCols.has('story_day')) {
                            this.db.exec(`ALTER TABLE extraction_log ADD COLUMN story_day INTEGER NOT NULL DEFAULT 0`);
                        }
                    }

                    const edgeCols = new Set(
                        this.db.prepare(`PRAGMA table_info(edges)`).all().map(r => r.name),
                    );
                    const eventTimeExpr = edgeCols.has('event_time_label')
                        ? `COALESCE(event_time_label, '')`
                        : `''`;
                    const timeEpochExpr = edgeCols.has('time_epoch')
                        ? `COALESCE(time_epoch, 0)`
                        : `0`;
                    const storyDayExpr = edgeCols.has('story_day')
                        ? `COALESCE(story_day, 0)`
                        : `0`;
                    const eventDayExpr = edgeCols.has('event_day')
                        ? `event_day`
                        : `NULL`;
                    const originExpr = edgeCols.has('origin')
                        ? `CASE WHEN origin IN ('extracted', 'manual', 'edited') THEN origin ELSE 'extracted' END`
                        : `'extracted'`;
                    const pinnedExpr = edgeCols.has('is_pinned')
                        ? `CASE WHEN is_pinned IN (0, 1) THEN is_pinned ELSE 0 END`
                        : `0`;

                    // Stage edges into a TEMP table preserving original rowid and any existing temporal/authorship columns.
                    this.db.exec(`
                        DROP TABLE IF EXISTS temp.edges_migration_tmp;
                        CREATE TEMP TABLE edges_migration_tmp AS
                        SELECT rowid AS _orig_rowid,
                               edge_id, branch_id, source_mes_id, source_swipe_id,
                               subject_key, subject_raw, predicate, object_key, object_raw,
                               fact_text, edge_kind, valid_from_tick, valid_until_tick,
                               story_time_label,
                               ${eventTimeExpr} AS event_time_label,
                               ${timeEpochExpr} AS time_epoch,
                               ${storyDayExpr} AS story_day,
                               ${eventDayExpr} AS event_day,
                               arc_id, caused_by_edge_id, thread_status,
                               base_salience, decay_rate, last_recalled_tick, recall_count,
                               visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                               confidence,
                               ${originExpr} AS origin,
                               ${pinnedExpr} AS is_pinned,
                               created_at
                        FROM edges;
                    `);

                    // Drop triggers, FTS5 table, and old edges table.
                    this.db.exec(`
                        DROP TRIGGER IF EXISTS trg_edges_ai;
                        DROP TRIGGER IF EXISTS trg_edges_ad;
                        DROP TRIGGER IF EXISTS trg_edges_au;
                        DROP TABLE IF EXISTS edges_fts;
                        DROP TABLE IF EXISTS edges;
                    `);

                    // Recreate v3 schema (3-way visibility CHECK, temporal/authorship columns, 8-col edges_fts, triggers, indexes).
                    this.db.exec(SCHEMA_DDL);

                    // Restore edges preserving exact original rowids.
                    this.db.exec(`
                        INSERT INTO edges(
                            rowid, edge_id, branch_id, source_mes_id, source_swipe_id,
                            subject_key, subject_raw, predicate, object_key, object_raw,
                            fact_text, edge_kind, valid_from_tick, valid_until_tick,
                            story_time_label, event_time_label, time_epoch, story_day, event_day,
                            arc_id, caused_by_edge_id, thread_status,
                            base_salience, decay_rate, last_recalled_tick, recall_count,
                            visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                            confidence, origin, is_pinned, created_at
                        )
                        SELECT _orig_rowid,
                               edge_id, branch_id, source_mes_id, source_swipe_id,
                               subject_key, subject_raw, predicate, object_key, object_raw,
                               fact_text, edge_kind, valid_from_tick, valid_until_tick,
                               story_time_label, event_time_label, time_epoch, story_day, event_day,
                               arc_id, caused_by_edge_id, thread_status,
                               base_salience, decay_rate, last_recalled_tick, recall_count,
                               CASE WHEN visibility IN ('public', 'scene_local', 'secret') THEN visibility ELSE 'secret' END,
                               scene_location_key, consolidated_at, consolidated_page_rel,
                               confidence, origin, is_pinned, created_at
                        FROM edges_migration_tmp;
                        DROP TABLE temp.edges_migration_tmp;
                    `);

                    // Clear any rows added by trg_edges_ai during restore and backfill rowid-aligned 8-col edges_fts.
                    this.db.exec(`
                        DELETE FROM edges_fts;
                        INSERT INTO edges_fts(rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id)
                        SELECT rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id
                        FROM edges;
                    `);

                    this.db
                        .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`)
                        .run(LEDGER_SCHEMA_VERSION);
                });
            } finally {
                this.db.exec('PRAGMA foreign_keys = ON;');
            }
            const fkViolations = this.db.prepare('PRAGMA foreign_key_check').all();
            if (fkViolations.length > 0) {
                throw new Error(
                    `EpisodicLedger migration failed foreign key integrity check (${fkViolations.length} violation(s)).`,
                );
            }
            return;
        }

        // Fail closed on unrecognized/foreign schemas (e.g., Vault Index schema_version='5' or future ledger versions).
        throw new Error(
            `Refusing to open or overwrite SQLite database with incompatible schema_version '${ver ?? 'missing'}' (expected '${LEDGER_SCHEMA_VERSION}' or migratable '1'/'2').`,
        );
    }

    _prepareStatements() {
        const db = this.db;
        const readStmts = {
            getDataVersion: db.prepare(`PRAGMA data_version`),
            getBranch: db.prepare(`SELECT * FROM branches WHERE branch_id = ?`),
            getDirectChildren: db.prepare(`SELECT branch_id, fork_mes_id, head_mes_id FROM branches WHERE parent_branch_id = ?`),
            getAffectedForkChildren: db.prepare(`
                SELECT * FROM branches
                WHERE parent_branch_id = ?
                  AND (fork_mes_id IS NULL OR fork_mes_id >= ? OR (? = 0 AND fork_mes_id = -1))
            `),
            findParentByChatId: db.prepare(`
                SELECT * FROM branches
                WHERE branch_id != ?
                  AND (? = '' OR scope_key = '' OR scope_key = ?)
                  AND chat_id != ''
                  AND (chat_id = ? OR LOWER(chat_id) = LOWER(?) OR LOWER(chat_id) = LOWER(?))
                ORDER BY created_at ASC
                LIMIT 1
            `),
            findParentByChatName: db.prepare(`
                SELECT * FROM branches
                WHERE branch_id != ?
                  AND (? = '' OR scope_key = '' OR scope_key = ?)
                  AND chat_name != ''
                  AND (chat_name = ? OR LOWER(chat_name) = LOWER(?) OR LOWER(chat_name) = LOWER(?))
                ORDER BY (CASE WHEN parent_branch_id IS NULL THEN 0 ELSE 1 END) ASC, created_at ASC
                LIMIT 1
            `),
            findParentByMainChatRoot: db.prepare(`
                SELECT * FROM branches
                WHERE branch_id != ?
                  AND (? = '' OR scope_key = '' OR scope_key = ?)
                  AND parent_branch_id IS NULL
                  AND lineage_detached = 0
                  AND main_chat != ''
                  AND (main_chat = ? OR LOWER(main_chat) = LOWER(?))
                ORDER BY created_at ASC
                LIMIT 1
            `),
            getBranchSwipesUpTo: db.prepare(`
                SELECT mes_id, active_swipe_id
                FROM active_swipes
                WHERE branch_id = ? AND mes_id <= ?
            `),
            getBranchSwipeAt: db.prepare(`
                SELECT active_swipe_id
                FROM active_swipes
                WHERE branch_id = ? AND mes_id = ?
            `),
            getBranchMessagesUpTo: db.prepare(`
                SELECT mes_id, message_hash, updated_at
                FROM branch_messages
                WHERE branch_id = ? AND mes_id <= ?
                ORDER BY mes_id ASC
            `),
            getBranchMessageAt: db.prepare(`
                SELECT message_hash
                FROM branch_messages
                WHERE branch_id = ? AND mes_id = ?
            `),
            getAllBranchMessages: db.prepare(`
                SELECT mes_id, message_hash, updated_at
                FROM branch_messages
                WHERE branch_id = ?
                ORDER BY mes_id ASC
            `),
            getMaxBranchMessageMesId: db.prepare(`
                SELECT MAX(mes_id) AS max_mes_id
                FROM branch_messages
                WHERE branch_id = ?
            `),
            getExtractionLog: db.prepare(`
                SELECT content_sha256, status
                FROM extraction_log
                WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?
            `),
            getExtractionLogUpTo: db.prepare(`
                SELECT * FROM extraction_log
                WHERE branch_id = ? AND mes_id <= ?
                ORDER BY mes_id ASC, swipe_id ASC
            `),
            getExtractionLogStatusUpTo: db.prepare(`
                SELECT mes_id, swipe_id, status
                FROM extraction_log
                WHERE branch_id = ? AND mes_id <= ?
                ORDER BY mes_id ASC, swipe_id ASC
            `),
            edgeExists: db.prepare(`SELECT 1 AS ok FROM edges WHERE edge_id = ?`),
            supersessionExists: db.prepare(`SELECT 1 AS ok FROM edge_supersessions WHERE supersession_id = ?`),
            threadEventExists: db.prepare(`SELECT 1 AS ok FROM edge_thread_events WHERE event_id = ?`),
            getEdgeFullById: db.prepare(`SELECT rowid AS _rowid, * FROM edges WHERE edge_id = ?`),
            getEdgeMetaById: db.prepare(`
                SELECT edge_id, branch_id, source_mes_id, source_swipe_id, valid_until_tick, arc_id, visibility, thread_status, edge_kind
                       ${this._hasEdgeOriginCol ? ', origin' : ", 'extracted' AS origin"}
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE edge_id = ?
            `),
            hasPinnedEdgeOnBranch: this._hasEdgePinnedCol
                ? db.prepare(`SELECT 1 AS ok FROM edges WHERE branch_id = ? AND is_pinned = 1 LIMIT 1`)
                : null,
            getPinnedEdgesOnBranch: this._hasEdgePinnedCol
                ? db.prepare(`
                    SELECT rowid AS _rowid, * FROM edges
                    WHERE branch_id = ? AND is_pinned = 1
                    ORDER BY created_at ASC, rowid ASC
                `)
                : null,
            getPinnedEpistemicsOnBranch: this._hasEdgePinnedCol
                ? db.prepare(`
                    SELECT ee.*, 1 AS _edge_is_pinned
                    FROM edge_epistemics ee
                    JOIN edges e ON e.edge_id = ee.edge_id
                    WHERE ee.branch_id = ? AND e.is_pinned = 1
                      AND ee.acquired_mes_id = 0 AND ee.acquired_swipe_id = 0
                    ORDER BY ee.rowid ASC
                `)
                : null,
            getMaxValidFromTickUpTo: db.prepare(`
                SELECT MAX(valid_from_tick) AS max_tick
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
            `),
            // Timeline scan & candidate queries (M11: deterministic rowid ASC tie-breaker)
            getEdgesInSegment: db.prepare(`
                SELECT rowid AS _rowid, * FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY valid_from_tick ASC, source_mes_id ASC, created_at ASC, rowid ASC
            `),
            getEdgesInSegmentByRowid: db.prepare(`
                SELECT * FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY rowid ASC
            `),
            getEdgesMetaInSegment: db.prepare(`
                SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, thread_status, edge_kind, arc_id, consolidated_at
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY source_mes_id ASC, source_swipe_id ASC, rowid ASC
            `),
            getEdgesMetaInSegmentDesc: db.prepare(`
                SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, visibility
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY source_mes_id DESC, source_swipe_id ASC, rowid DESC
            `),
            getSupersessionsInSegment: db.prepare(`
                SELECT * FROM edge_supersessions
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY rowid ASC
            `),
            getSupersessionsMetaInSegment: db.prepare(`
                SELECT superseded_edge_id, source_mes_id, source_swipe_id
                FROM edge_supersessions
                WHERE branch_id = ? AND source_mes_id <= ?
            `),
            getEpistemicsInSegment: this._hasEdgePinnedCol
                ? db.prepare(`
                    SELECT ee.*, COALESCE(e.is_pinned, 0) AS _edge_is_pinned
                    FROM edge_epistemics ee
                    LEFT JOIN edges e ON e.edge_id = ee.edge_id
                    WHERE ee.branch_id = ? AND ee.acquired_mes_id <= ?
                    ORDER BY ee.rowid ASC
                `)
                : db.prepare(`
                    SELECT *, 0 AS _edge_is_pinned FROM edge_epistemics
                    WHERE branch_id = ? AND acquired_mes_id <= ?
                    ORDER BY rowid ASC
                `),
            getThreadEventsInSegment: db.prepare(`
                SELECT rowid AS _rowid, event_id, target_edge_id, branch_id,
                       source_mes_id, source_swipe_id, thread_status, caused_by_edge_id, created_at
                FROM edge_thread_events
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY source_mes_id ASC, created_at ASC, rowid ASC
            `),
            getRecentEdgeIdsInSegment: db.prepare(`
                SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, visibility
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
                ORDER BY source_mes_id DESC, source_swipe_id ASC
                LIMIT 64
            `),
            getRecentActiveEdgeIdsFallback: db.prepare(`
                SELECT e.edge_id, e.source_mes_id, e.source_swipe_id, e.valid_until_tick, e.visibility
                       ${this._hasEdgePinnedCol ? ', e.is_pinned' : ', 0 AS is_pinned'}
                FROM edges e
                LEFT JOIN active_swipes sw
                  ON sw.branch_id = e.branch_id AND sw.mes_id = e.source_mes_id
                WHERE e.branch_id = ?
                  AND e.source_mes_id <= ?
                  AND (${this._hasEdgePinnedCol ? 'e.is_pinned = 1 OR ' : ''}e.source_swipe_id = COALESCE(sw.active_swipe_id, 0))
                  AND (e.valid_until_tick IS NULL OR e.valid_until_tick > ?)
                ORDER BY e.source_mes_id DESC
                LIMIT 64
            `),
            getHighSalienceEdgeIdsInSegment: db.prepare(`
                SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, visibility
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ?
                  AND base_salience >= 0.7
                  AND source_mes_id <= ?
                ORDER BY base_salience DESC, source_mes_id DESC
                LIMIT 48
            `),
            ftsIdsRankedFast: db.prepare(`
                SELECT edge_id, bm25(edges_fts, ${this._edgesFtsBm25Weights}) AS fts_rank
                FROM edges_fts
                WHERE edges_fts MATCH ?
                ORDER BY fts_rank ASC
                LIMIT ?
            `),
            getClockRowsFromEdgesInSegment: this._hasEdgeTemporalCols
                ? db.prepare(`
                    SELECT source_mes_id AS mes_id, source_swipe_id AS swipe_id, time_epoch, story_day
                    FROM edges
                    WHERE branch_id = ?
                      AND source_mes_id <= ?
                      AND (time_epoch > 0 OR story_day > 0)
                `)
                : null,
            getClockRowsFromLogInSegment: this._hasLogClockCols
                ? db.prepare(`
                    SELECT mes_id, swipe_id, time_epoch, story_day
                    FROM extraction_log
                    WHERE branch_id = ?
                      AND mes_id <= ?
                      AND status = 'ok'
                      AND (time_epoch > 0 OR story_day > 0)
                `)
                : null,
            ftsRowidsByTerm: db.prepare(`
                SELECT rowid
                FROM edges_fts
                WHERE edges_fts MATCH ?
                ORDER BY rowid ASC
            `),
            ftsCountByTerm: db.prepare(`
                SELECT COUNT(*) AS cnt
                FROM edges_fts
                WHERE edges_fts MATCH ?
            `),
            getSegmentExpiryTicks: db.prepare(`
                SELECT DISTINCT valid_until_tick
                FROM edges
                WHERE branch_id = ?
                  AND valid_until_tick IS NOT NULL
                  AND source_mes_id <= ?
                ORDER BY valid_until_tick ASC
            `),
            getRestrictedTruthHoldersInSegment: db.prepare(`
                SELECT DISTINCT ee.holder_key, ee.holder_raw
                FROM edge_epistemics ee
                JOIN edges e ON e.edge_id = ee.edge_id
                WHERE ee.branch_id = ?
                  AND ee.acquired_mes_id <= ?
                  AND ee.epistemic_state IN ('direct_witness', 'present_in_scene', 'told_by')
                  AND e.visibility != 'public'
            `),
            getEdgeIdsAtMesSwipe: db.prepare(`
                SELECT edge_id
                FROM edges
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                  ${this._hasEdgePinnedCol ? 'AND is_pinned = 0' : ''}
            `),
            getEdgeEntityMetaAtMesSwipe: db.prepare(`
                SELECT rowid AS _rowid, edge_id, subject_key, object_key, visibility, valid_until_tick
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
            `),
            getEpistemicEdgeIdsAtMesSwipes: db.prepare(`
                SELECT DISTINCT edge_id
                FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id IN (0, ?)
            `),
            countSwipeZeroInSegment: db.prepare(`
                SELECT COUNT(*) AS cnt
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ? AND source_swipe_id = 0
            `),
            countAtMesSwipe: db.prepare(`
                SELECT COUNT(*) AS cnt
                FROM edges
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
            `),
            countNonPinnedAtMesSwipe: db.prepare(`
                SELECT COUNT(*) AS cnt
                FROM edges
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                  ${this._hasEdgePinnedCol ? 'AND is_pinned = 0' : ''}
            `),
            hasAnyTurnStateAtMes: db.prepare(`
                SELECT (
                    EXISTS (SELECT 1 FROM edges WHERE branch_id = ? AND source_mes_id = ?)
                    OR EXISTS (SELECT 1 FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ?)
                    OR EXISTS (SELECT 1 FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id = ?)
                    OR EXISTS (SELECT 1 FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ?)
                    OR EXISTS (SELECT 1 FROM extraction_log WHERE branch_id = ? AND mes_id = ?)
                ) AS has_state
            `),
            hasAnyTurnStateAtMesSwipe: this._hasEdgeOriginCol
                ? db.prepare(`
                    SELECT (
                        EXISTS (SELECT 1 FROM edges WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND origin = 'extracted')
                        OR EXISTS (SELECT 1 FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND reason != 'manual')
                        OR EXISTS (SELECT 1 FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ? AND EXISTS (SELECT 1 FROM edges e WHERE e.edge_id = edge_epistemics.edge_id AND e.origin = 'extracted'))
                        OR EXISTS (SELECT 1 FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND EXISTS (SELECT 1 FROM edges e WHERE e.edge_id = edge_thread_events.target_edge_id AND e.origin = 'extracted'))
                        OR EXISTS (SELECT 1 FROM extraction_log WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?)
                    ) AS has_state
                `)
                : db.prepare(`
                    SELECT (
                        EXISTS (SELECT 1 FROM edges WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?)
                        OR EXISTS (SELECT 1 FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?)
                        OR EXISTS (SELECT 1 FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?)
                        OR EXISTS (SELECT 1 FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?)
                        OR EXISTS (SELECT 1 FROM extraction_log WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?)
                    ) AS has_state
                `),
            getTurnStateMesIdsUpTo: db.prepare(`
                SELECT source_mes_id AS mes_id FROM edges WHERE branch_id = ? AND source_mes_id <= ?
                UNION
                SELECT source_mes_id AS mes_id FROM edge_supersessions WHERE branch_id = ? AND source_mes_id <= ?
                UNION
                SELECT acquired_mes_id AS mes_id FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id <= ?
                UNION
                SELECT source_mes_id AS mes_id FROM edge_thread_events WHERE branch_id = ? AND source_mes_id <= ?
                UNION
                SELECT mes_id FROM extraction_log WHERE branch_id = ? AND mes_id <= ?
            `),
            getLatestExtractionLogTsUpTo: db.prepare(`
                SELECT mes_id, MAX(created_at) AS max_ts
                FROM extraction_log
                WHERE branch_id = ? AND mes_id <= ?
                GROUP BY mes_id
            `),
            getLatestEdgeTsUpTo: this._hasEdgeOriginCol
                ? db.prepare(`
                    SELECT source_mes_id AS mes_id, MAX(created_at) AS max_ts
                    FROM edges
                    WHERE branch_id = ? AND source_mes_id <= ? AND origin = 'extracted'
                    GROUP BY source_mes_id
                `)
                : db.prepare(`
                    SELECT source_mes_id AS mes_id, MAX(created_at) AS max_ts
                    FROM edges
                    WHERE branch_id = ? AND source_mes_id <= ?
                    GROUP BY source_mes_id
                `),
            isEdgeSupersededOnBranch: db.prepare(`
                SELECT 1 AS ok
                FROM edge_supersessions
                WHERE branch_id = ? AND superseded_edge_id = ?
                LIMIT 1
            `),
            getSupersessionsSingleBranchExact: db.prepare(`
                SELECT s.superseded_edge_id AS edge_id,
                       s.source_mes_id AS s_mes,
                       s.source_swipe_id AS s_swipe,
                       e.source_mes_id AS e_mes,
                       e.source_swipe_id AS e_swipe
                       ${this._hasEdgePinnedCol ? ', e.is_pinned AS e_is_pinned' : ', 0 AS e_is_pinned'}
                FROM edge_supersessions s
                JOIN edges e ON e.edge_id = s.superseded_edge_id
                WHERE s.branch_id = ?
                  AND s.source_mes_id <= ?
                  AND e.branch_id = ?
                  AND e.source_mes_id <= ?
            `),
            getFalseBeliefsInSegment: db.prepare(`
                SELECT ee.edge_id, ee.holder_key, ee.holder_raw,
                       ee.acquired_mes_id, ee.acquired_swipe_id,
                       e.branch_id AS e_branch, e.source_mes_id AS e_mes,
                       e.source_swipe_id AS e_swipe, e.valid_until_tick AS e_until
                       ${this._hasEdgePinnedCol ? ', e.is_pinned AS e_is_pinned' : ', 0 AS e_is_pinned'}
                FROM edge_epistemics ee
                JOIN edges e ON e.edge_id = ee.edge_id
                WHERE ee.branch_id = ?
                  AND ee.epistemic_state = 'false_belief'
                  AND ee.acquired_mes_id <= ?
                ORDER BY ee.acquired_mes_id DESC
            `),
            getExpiredInSegment: db.prepare(`
                SELECT edge_id, source_mes_id, source_swipe_id
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ?
                  AND valid_until_tick IS NOT NULL
                  AND valid_until_tick <= ?
                  AND source_mes_id <= ?
            `),
            getConsolidatedInSegment: db.prepare(`
                SELECT source_mes_id, source_swipe_id
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ?
                  AND consolidated_at IS NOT NULL
                  AND source_mes_id <= ?
            `),
            getAllOpenThreadsMetaInSegment: db.prepare(`
                SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, arc_id, visibility, thread_status, edge_kind
                       ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
                FROM edges
                WHERE branch_id = ?
                  AND source_mes_id <= ?
                  AND (thread_status IN ('open', 'progressed')
                       OR (edge_kind = 'plot_thread' AND thread_status NOT IN ('resolved', 'abandoned')))
                ORDER BY source_mes_id DESC
            `),
            // Global stats queries
            countBranches: db.prepare(`SELECT COUNT(*) AS cnt FROM branches`),
            countTotalEdges: db.prepare(`SELECT COUNT(*) AS cnt FROM edges`),
            countConsolidatedEdges: db.prepare(`SELECT COUNT(*) AS cnt FROM edges WHERE consolidated_at IS NOT NULL`),
            countEpistemicRows: db.prepare(`SELECT COUNT(*) AS cnt FROM edge_epistemics`),
            countDistinctSupersededEdges: db.prepare(`SELECT COUNT(DISTINCT superseded_edge_id) AS cnt FROM edge_supersessions`),
            countGlobalOpenThreads: db.prepare(`
                SELECT COUNT(*) AS cnt FROM edges e
                WHERE (
                    COALESCE(
                        (SELECT ev.thread_status FROM edge_thread_events ev
                         WHERE ev.target_edge_id = e.edge_id AND ev.branch_id = e.branch_id
                         ORDER BY ev.source_mes_id DESC, ev.created_at DESC, ev.rowid DESC
                         LIMIT 1),
                        e.thread_status
                    ) IN ('open', 'progressed')
                    OR (e.edge_kind = 'plot_thread' AND COALESCE(
                        (SELECT ev.thread_status FROM edge_thread_events ev
                         WHERE ev.target_edge_id = e.edge_id AND ev.branch_id = e.branch_id
                         ORDER BY ev.source_mes_id DESC, ev.created_at DESC, ev.rowid DESC
                         LIMIT 1),
                        e.thread_status
                    ) NOT IN ('resolved', 'abandoned'))
                )
                  AND NOT EXISTS (SELECT 1 FROM edge_supersessions s WHERE s.superseded_edge_id = e.edge_id)
            `),
        };

        if (this.readOnly) {
            this._stmts = readStmts;
            return;
        }

        const writeStmts = {
            insertBranch: db.prepare(`
                INSERT INTO branches(
                    branch_id, main_chat, chat_name, parent_branch_id,
                    fork_mes_id, head_mes_id, current_tick, created_at, updated_at,
                    chat_id, scope_key, lineage_detached
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `),
            updateBranch: db.prepare(`
                UPDATE branches
                SET main_chat = ?,
                    chat_name = ?,
                    parent_branch_id = ?,
                    fork_mes_id = ?,
                    head_mes_id = ?,
                    current_tick = ?,
                    updated_at = ?,
                    chat_id = ?,
                    scope_key = ?,
                    lineage_detached = ?
                WHERE branch_id = ?
            `),
            reparentBranch: db.prepare(`
                UPDATE branches
                SET parent_branch_id = ?,
                    fork_mes_id = ?,
                    lineage_detached = ?,
                    updated_at = ?
                WHERE branch_id = ?
            `),
            ensureBranchIgnore: db.prepare(`
                INSERT OR IGNORE INTO branches(
                    branch_id, main_chat, chat_name, parent_branch_id,
                    fork_mes_id, head_mes_id, current_tick, created_at, updated_at,
                    chat_id, scope_key, lineage_detached
                ) VALUES (?, '', '', NULL, NULL, ?, ?, ?, ?, '', '', 0)
            `),
            advanceBranchHeadAndTick: db.prepare(`
                UPDATE branches
                SET head_mes_id = MAX(head_mes_id, ?),
                    current_tick = MAX(current_tick, ?),
                    updated_at = ?
                WHERE branch_id = ?
            `),
            touchBranchUpdatedAt: db.prepare(`UPDATE branches SET updated_at = ? WHERE branch_id = ?`),
            updateBranchHeadTickFork: db.prepare(`
                UPDATE branches
                SET head_mes_id = ?,
                    current_tick = ?,
                    fork_mes_id = ?,
                    updated_at = ?
                WHERE branch_id = ?
            `),
            upsertSwipe: db.prepare(`
                INSERT INTO active_swipes(branch_id, mes_id, active_swipe_id, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(branch_id, mes_id) DO UPDATE SET
                    active_swipe_id = excluded.active_swipe_id,
                    updated_at = excluded.updated_at
            `),
            insertSwipeIgnore: db.prepare(`
                INSERT OR IGNORE INTO active_swipes(branch_id, mes_id, active_swipe_id, updated_at)
                VALUES (?, ?, ?, ?)
            `),
            upsertBranchMessage: db.prepare(`
                INSERT INTO branch_messages(branch_id, mes_id, message_hash, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(branch_id, mes_id) DO UPDATE SET
                    message_hash = excluded.message_hash,
                    updated_at = excluded.updated_at
                WHERE branch_messages.message_hash != excluded.message_hash
            `),
            deleteBranchMessageAt: db.prepare(`
                DELETE FROM branch_messages WHERE branch_id = ? AND mes_id = ?
            `),
            insertBranchMessageIgnore: db.prepare(`
                INSERT OR IGNORE INTO branch_messages(branch_id, mes_id, message_hash, updated_at)
                VALUES (?, ?, ?, ?)
            `),
            upsertExtractionLog: db.prepare(`
                INSERT INTO extraction_log(
                    branch_id, mes_id, swipe_id, content_sha256,
                    extracted_edge_count, superseded_count, time_epoch, story_day, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(branch_id, mes_id, swipe_id) DO UPDATE SET
                    content_sha256 = excluded.content_sha256,
                    extracted_edge_count = excluded.extracted_edge_count,
                    superseded_count = excluded.superseded_count,
                    time_epoch = excluded.time_epoch,
                    story_day = excluded.story_day,
                    status = excluded.status,
                    created_at = excluded.created_at
            `),
            insertExtractionLogIgnore: db.prepare(`
                INSERT OR IGNORE INTO extraction_log(
                    branch_id, mes_id, swipe_id, content_sha256,
                    extracted_edge_count, superseded_count, time_epoch, story_day, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `),
            insertEdge: db.prepare(`
                INSERT INTO edges(
                    edge_id, branch_id, source_mes_id, source_swipe_id,
                    subject_key, subject_raw, predicate, object_key, object_raw,
                    fact_text, edge_kind, valid_from_tick, valid_until_tick,
                    story_time_label, event_time_label, time_epoch, story_day, event_day,
                    arc_id, caused_by_edge_id, thread_status,
                    base_salience, decay_rate, last_recalled_tick, recall_count,
                    visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                    confidence, origin, is_pinned, created_at
                ) VALUES (
                    ?, ?, ?, ?,
                    ?, ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?, ?,
                    ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, NULL, '',
                    ?, ?, ?, ?
                )
            `),
            insertEdgeFull: db.prepare(`
                INSERT INTO edges(
                    edge_id, branch_id, source_mes_id, source_swipe_id,
                    subject_key, subject_raw, predicate, object_key, object_raw,
                    fact_text, edge_kind, valid_from_tick, valid_until_tick,
                    story_time_label, event_time_label, time_epoch, story_day, event_day,
                    arc_id, caused_by_edge_id, thread_status,
                    base_salience, decay_rate, last_recalled_tick, recall_count,
                    visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                    confidence, origin, is_pinned, created_at
                ) VALUES (
                    ?, ?, ?, ?,
                    ?, ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?, ?,
                    ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?, ?
                )
            `),
            updateEdgeEditableById: db.prepare(`
                UPDATE edges
                SET subject_key = ?,
                    subject_raw = ?,
                    fact_text = ?,
                    edge_kind = ?,
                    thread_status = ?,
                    visibility = ?,
                    story_time_label = ?,
                    source_mes_id = ?,
                    source_swipe_id = ?,
                    valid_from_tick = ?,
                    origin = ?,
                    is_pinned = ?,
                    confidence = ?
                WHERE edge_id = ? AND branch_id = ?
            `),
            deleteEdgeByIdOnBranch: db.prepare(`DELETE FROM edges WHERE edge_id = ? AND branch_id = ?`),
            deleteThreadEventsForTargetOnBranch: db.prepare(`
                DELETE FROM edge_thread_events WHERE target_edge_id = ? AND branch_id = ?
            `),
            getEpistemicsForEdgeOnBranch: db.prepare(`
                SELECT * FROM edge_epistemics WHERE edge_id = ? AND branch_id = ? ORDER BY acquired_mes_id ASC, rowid ASC
            `),
            deleteEpistemicsForEdgeOnBranch: db.prepare(`
                DELETE FROM edge_epistemics WHERE edge_id = ? AND branch_id = ?
            `),
            deleteEpistemicExact: db.prepare(`
                DELETE FROM edge_epistemics
                WHERE edge_id = ? AND branch_id = ? AND holder_key = ?
                  AND acquired_mes_id = ? AND acquired_swipe_id = ?
            `),
            deleteSupersessionsForTargetOnBranch: db.prepare(`
                DELETE FROM edge_supersessions WHERE superseded_edge_id = ? AND branch_id = ?
            `),
            clearEdgeValidUntil: db.prepare(`
                UPDATE edges SET valid_until_tick = NULL WHERE edge_id = ? AND branch_id = ? AND valid_until_tick IS NOT NULL
            `),
            setEdgeCausedBy: db.prepare(`UPDATE edges SET caused_by_edge_id = ? WHERE edge_id = ?`),
            findMatchingSupersession: db.prepare(`
                SELECT supersession_id
                FROM edge_supersessions
                WHERE branch_id = ?
                  AND superseded_edge_id = ?
                  AND superseding_edge_id IS ?
                  AND source_mes_id = ?
                  AND source_swipe_id = ?
                  AND reason = ?
                LIMIT 1
            `),
            insertSupersession: db.prepare(`
                INSERT INTO edge_supersessions(
                    supersession_id, superseded_edge_id, superseding_edge_id,
                    branch_id, source_mes_id, source_swipe_id,
                    superseded_at_tick, reason, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `),
            upsertEpistemic: db.prepare(`
                INSERT INTO edge_epistemics(
                    edge_id, holder_key, holder_raw, epistemic_state,
                    source_entity_key, source_entity_raw, believed_fact_text,
                    acquired_mes_id, acquired_swipe_id, acquired_tick, branch_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(edge_id, holder_key, branch_id, acquired_mes_id, acquired_swipe_id) DO UPDATE SET
                    holder_raw = excluded.holder_raw,
                    epistemic_state = excluded.epistemic_state,
                    source_entity_key = excluded.source_entity_key,
                    source_entity_raw = excluded.source_entity_raw,
                    believed_fact_text = excluded.believed_fact_text,
                    acquired_tick = excluded.acquired_tick
            `),
            insertEpistemicIgnore: db.prepare(`
                INSERT OR IGNORE INTO edge_epistemics(
                    edge_id, holder_key, holder_raw, epistemic_state,
                    source_entity_key, source_entity_raw, believed_fact_text,
                    acquired_mes_id, acquired_swipe_id, acquired_tick, branch_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `),
            insertThreadEvent: db.prepare(`
                INSERT INTO edge_thread_events(
                    event_id, target_edge_id, branch_id,
                    source_mes_id, source_swipe_id,
                    thread_status, caused_by_edge_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `),
            markConsolidated: db.prepare(`
                UPDATE edges
                SET consolidated_at = ?, consolidated_page_rel = ?
                WHERE edge_id = ?
            `),
            bumpRecall: db.prepare(`
                UPDATE edges
                SET recall_count = recall_count + 1,
                    last_recalled_tick = MAX(last_recalled_tick, ?)
                WHERE edge_id = ?
            `),
            // Prune helpers (all 7 mes-indexed tables; exempt is_pinned=1 edges and their (0,0) epistemics)
            pruneEpistemicsBeyond: db.prepare(`
                DELETE FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id > ?
                  AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
            `),
            pruneSupersessionsBeyond: db.prepare(`DELETE FROM edge_supersessions WHERE branch_id = ? AND source_mes_id > ?`),
            pruneThreadEventsBeyond: db.prepare(`DELETE FROM edge_thread_events WHERE branch_id = ? AND source_mes_id > ?`),
            pruneEdgesBeyond: db.prepare(`DELETE FROM edges WHERE branch_id = ? AND source_mes_id > ? AND is_pinned = 0`),
            pruneSwipesBeyond: db.prepare(`DELETE FROM active_swipes WHERE branch_id = ? AND mes_id > ?`),
            pruneExtractionLogBeyond: db.prepare(`DELETE FROM extraction_log WHERE branch_id = ? AND mes_id > ?`),
            pruneBranchMessagesBeyond: db.prepare(`DELETE FROM branch_messages WHERE branch_id = ? AND mes_id > ?`),
            // Range delete helpers for mid-chat splice (all 7 mes-indexed tables; exempt is_pinned=1 edges & (0,0) epistemics)
            deleteEpistemicsRange: db.prepare(`
                DELETE FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id BETWEEN ? AND ?
                  AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
            `),
            deleteSupersessionsRange: db.prepare(`DELETE FROM edge_supersessions WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?`),
            deleteThreadEventsRange: db.prepare(`DELETE FROM edge_thread_events WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?`),
            deleteEdgesRange: db.prepare(`DELETE FROM edges WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ? AND is_pinned = 0`),
            deleteSwipesRange: db.prepare(`DELETE FROM active_swipes WHERE branch_id = ? AND mes_id BETWEEN ? AND ?`),
            deleteExtractionLogRange: db.prepare(`DELETE FROM extraction_log WHERE branch_id = ? AND mes_id BETWEEN ? AND ?`),
            deleteBranchMessagesRange: db.prepare(`DELETE FROM branch_messages WHERE branch_id = ? AND mes_id BETWEEN ? AND ?`),
            // Extracted-only range cleanup (ambiguous duplicate-hash slots; preserves manual/edited edges, epistemics & manual supersessions)
            deleteExtractedEpistemicsRange: db.prepare(`
                DELETE FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id BETWEEN ? AND ?
                  AND edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
            `),
            deleteExtractedSupersessionsRange: db.prepare(`
                DELETE FROM edge_supersessions
                WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?
                  AND reason != 'manual'
            `),
            deleteExtractedThreadEventsRange: db.prepare(`
                DELETE FROM edge_thread_events
                WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?
                  AND target_edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
            `),
            deleteExtractedEdgesRange: db.prepare(`
                DELETE FROM edges
                WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?
                  AND origin = 'extracted'
            `),
            // Turn+swipe delete helpers (deleteSwipe — exempt is_pinned=1 edges & (0,0) epistemics)
            deleteEpistemicsAtTurnSwipe: db.prepare(`
                DELETE FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?
                  AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
            `),
            deleteSupersessionsAtTurnSwipe: db.prepare(`DELETE FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`),
            deleteThreadEventsAtTurnSwipe: db.prepare(`DELETE FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`),
            deleteEdgesAtTurnSwipe: db.prepare(`DELETE FROM edges WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND is_pinned = 0`),
            deleteExtractionLogAtTurnSwipe: db.prepare(`DELETE FROM extraction_log WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?`),
            // Extracted-only turn+swipe delete helpers (C5 atomic replacement on MESSAGE_EDITED/re-extract; preserves manual/edited edges & manual supersessions)
            deleteExtractedEpistemicsAtTurnSwipe: db.prepare(`
                DELETE FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?
                  AND edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
            `),
            deleteExtractedSupersessionsAtTurnSwipe: db.prepare(`
                DELETE FROM edge_supersessions
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                  AND reason != 'manual'
            `),
            deleteExtractedThreadEventsAtTurnSwipe: db.prepare(`
                DELETE FROM edge_thread_events
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                  AND target_edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
            `),
            deleteExtractedEdgesAtTurnSwipe: db.prepare(`
                DELETE FROM edges
                WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
                  AND origin = 'extracted'
            `),
            // Two-pass bijective mes_id down-shift helpers (all 7 mes-indexed tables; exempt is_pinned=1 & (0,0) epistemics)
            shiftEdgesMesPass1: db.prepare(`UPDATE edges SET source_mes_id = -(source_mes_id + 1) WHERE branch_id = ? AND source_mes_id >= ? AND is_pinned = 0`),
            shiftEdgesMesPass2: db.prepare(`UPDATE edges SET source_mes_id = (-source_mes_id - 1) - ? WHERE branch_id = ? AND source_mes_id < 0`),
            shiftSupersessionsMesPass1: db.prepare(`UPDATE edge_supersessions SET source_mes_id = -(source_mes_id + 1) WHERE branch_id = ? AND source_mes_id >= ?`),
            shiftSupersessionsMesPass2: db.prepare(`UPDATE edge_supersessions SET source_mes_id = (-source_mes_id - 1) - ? WHERE branch_id = ? AND source_mes_id < 0`),
            shiftEpistemicsMesPass1: db.prepare(`
                UPDATE edge_epistemics SET acquired_mes_id = -(acquired_mes_id + 1)
                WHERE branch_id = ? AND acquired_mes_id >= ?
                  AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
            `),
            shiftEpistemicsMesPass2: db.prepare(`UPDATE edge_epistemics SET acquired_mes_id = (-acquired_mes_id - 1) - ? WHERE branch_id = ? AND acquired_mes_id < 0`),
            shiftThreadEventsMesPass1: db.prepare(`UPDATE edge_thread_events SET source_mes_id = -(source_mes_id + 1) WHERE branch_id = ? AND source_mes_id >= ?`),
            shiftThreadEventsMesPass2: db.prepare(`UPDATE edge_thread_events SET source_mes_id = (-source_mes_id - 1) - ? WHERE branch_id = ? AND source_mes_id < 0`),
            shiftSwipesMesPass1: db.prepare(`UPDATE active_swipes SET mes_id = -(mes_id + 1) WHERE branch_id = ? AND mes_id >= ?`),
            shiftSwipesMesPass2: db.prepare(`UPDATE active_swipes SET mes_id = (-mes_id - 1) - ? WHERE branch_id = ? AND mes_id < 0`),
            shiftExtractionLogMesPass1: db.prepare(`UPDATE extraction_log SET mes_id = -(mes_id + 1) WHERE branch_id = ? AND mes_id >= ?`),
            shiftExtractionLogMesPass2: db.prepare(`UPDATE extraction_log SET mes_id = (-mes_id - 1) - ? WHERE branch_id = ? AND mes_id < 0`),
            shiftBranchMessagesMesPass1: db.prepare(`UPDATE branch_messages SET mes_id = -(mes_id + 1) WHERE branch_id = ? AND mes_id >= ?`),
            shiftBranchMessagesMesPass2: db.prepare(`UPDATE branch_messages SET mes_id = (-mes_id - 1) - ? WHERE branch_id = ? AND mes_id < 0`),
            // Arbitrary monotonic two-pass mes_id remapping helpers (H4 LCS/anchor alignment; exempt is_pinned=1 & (0,0) epistemics)
            remapEdgesMesAtPass1: db.prepare(`UPDATE edges SET source_mes_id = ? WHERE branch_id = ? AND source_mes_id = ? AND is_pinned = 0`),
            remapEdgesMesDecodePass2: db.prepare(`UPDATE edges SET source_mes_id = (-source_mes_id - 1) WHERE branch_id = ? AND source_mes_id < 0`),
            remapSupersessionsMesAtPass1: db.prepare(`UPDATE edge_supersessions SET source_mes_id = ? WHERE branch_id = ? AND source_mes_id = ?`),
            remapSupersessionsMesDecodePass2: db.prepare(`UPDATE edge_supersessions SET source_mes_id = (-source_mes_id - 1) WHERE branch_id = ? AND source_mes_id < 0`),
            remapEpistemicsMesAtPass1: db.prepare(`
                UPDATE edge_epistemics SET acquired_mes_id = ?
                WHERE branch_id = ? AND acquired_mes_id = ?
                  AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
            `),
            remapEpistemicsMesDecodePass2: db.prepare(`UPDATE edge_epistemics SET acquired_mes_id = (-acquired_mes_id - 1) WHERE branch_id = ? AND acquired_mes_id < 0`),
            remapThreadEventsMesAtPass1: db.prepare(`UPDATE edge_thread_events SET source_mes_id = ? WHERE branch_id = ? AND source_mes_id = ?`),
            remapThreadEventsMesDecodePass2: db.prepare(`UPDATE edge_thread_events SET source_mes_id = (-source_mes_id - 1) WHERE branch_id = ? AND source_mes_id < 0`),
            remapSwipesMesAtPass1: db.prepare(`UPDATE active_swipes SET mes_id = ? WHERE branch_id = ? AND mes_id = ?`),
            remapSwipesMesDecodePass2: db.prepare(`UPDATE active_swipes SET mes_id = (-mes_id - 1) WHERE branch_id = ? AND mes_id < 0`),
            remapExtractionLogMesAtPass1: db.prepare(`UPDATE extraction_log SET mes_id = ? WHERE branch_id = ? AND mes_id = ?`),
            remapExtractionLogMesDecodePass2: db.prepare(`UPDATE extraction_log SET mes_id = (-mes_id - 1) WHERE branch_id = ? AND mes_id < 0`),
            remapBranchMessagesMesAtPass1: db.prepare(`UPDATE branch_messages SET mes_id = ? WHERE branch_id = ? AND mes_id = ?`),
            remapBranchMessagesMesDecodePass2: db.prepare(`UPDATE branch_messages SET mes_id = (-mes_id - 1) WHERE branch_id = ? AND mes_id < 0`),
            // Two-pass bijective swipe_id down-shift helpers (all 5 swipe-indexed tables; exempt is_pinned=1 & (0,0) epistemics)
            shiftEdgesSwipePass1: db.prepare(`UPDATE edges SET source_swipe_id = -(source_swipe_id + 1) WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id > ? AND is_pinned = 0`),
            shiftEdgesSwipePass2: db.prepare(`UPDATE edges SET source_swipe_id = (-source_swipe_id - 1) - 1 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id < 0`),
            shiftSupersessionsSwipePass1: db.prepare(`UPDATE edge_supersessions SET source_swipe_id = -(source_swipe_id + 1) WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id > ?`),
            shiftSupersessionsSwipePass2: db.prepare(`UPDATE edge_supersessions SET source_swipe_id = (-source_swipe_id - 1) - 1 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id < 0`),
            shiftEpistemicsSwipePass1: db.prepare(`
                UPDATE edge_epistemics SET acquired_swipe_id = -(acquired_swipe_id + 1)
                WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id > ?
                  AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
            `),
            shiftEpistemicsSwipePass2: db.prepare(`UPDATE edge_epistemics SET acquired_swipe_id = (-acquired_swipe_id - 1) - 1 WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id < 0`),
            shiftThreadEventsSwipePass1: db.prepare(`UPDATE edge_thread_events SET source_swipe_id = -(source_swipe_id + 1) WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id > ?`),
            shiftThreadEventsSwipePass2: db.prepare(`UPDATE edge_thread_events SET source_swipe_id = (-source_swipe_id - 1) - 1 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id < 0`),
            shiftExtractionLogSwipePass1: db.prepare(`UPDATE extraction_log SET swipe_id = -(swipe_id + 1) WHERE branch_id = ? AND mes_id = ? AND swipe_id > ?`),
            shiftExtractionLogSwipePass2: db.prepare(`UPDATE extraction_log SET swipe_id = (-swipe_id - 1) - 1 WHERE branch_id = ? AND mes_id = ? AND swipe_id < 0`),
            // CoW reference remapping helpers (per branch)
            remapEdgeCausedByOnBranch: db.prepare(`UPDATE edges SET caused_by_edge_id = ? WHERE branch_id = ? AND caused_by_edge_id = ?`),
            remapSupersededOnBranch: db.prepare(`UPDATE edge_supersessions SET superseded_edge_id = ? WHERE branch_id = ? AND superseded_edge_id = ?`),
            remapSupersedingOnBranch: db.prepare(`UPDATE edge_supersessions SET superseding_edge_id = ? WHERE branch_id = ? AND superseding_edge_id = ?`),
            remapThreadTargetOnBranch: db.prepare(`UPDATE edge_thread_events SET target_edge_id = ? WHERE branch_id = ? AND target_edge_id = ?`),
            remapThreadCauseOnBranch: db.prepare(`UPDATE edge_thread_events SET caused_by_edge_id = ? WHERE branch_id = ? AND caused_by_edge_id = ?`),
            remapEpistemicEdgeOnBranch: db.prepare(`UPDATE OR REPLACE edge_epistemics SET edge_id = ? WHERE branch_id = ? AND edge_id = ?`),
        };

        this._stmts = { ...readStmts, ...writeStmts };
    }

    _mintCowId(prefix, seedKey, existsStmt) {
        let attempt = 0;
        while (true) {
            const hashSeed = attempt === 0 ? seedKey : `${seedKey}|${attempt}`;
            const candidate = `${prefix}_${sha256Hex(hashSeed).slice(0, 16)}`;
            if (!existsStmt.get(candidate)) return candidate;
            attempt += 1;
        }
    }

    _getDescendantBranchIds(rootBranchId) {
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

    _assertNoParentCycle(branchId, candidateParentId) {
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

    _wouldCreateParentCycle(branchId, candidateParentId) {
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

    _findParentBranchByMainChat(excludeBranchId, scopeKey, mainChatName) {
        if (!mainChatName) return null;
        const lookupOnce = name => {
            const withExt = `${name}.jsonl`;
            const candidates = [
                this._stmts.findParentByChatId.get(excludeBranchId, scopeKey, scopeKey, name, name, withExt),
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

    _getEffectiveSwipeAt(branchRow, mesId) {
        if (!branchRow) return 0;
        const own = this._stmts.getBranchSwipeAt.get(branchRow.branch_id, mesId);
        if (own) return own.active_swipe_id;
        if (!branchRow.parent_branch_id) return 0;
        const tl = this.resolveTimeline(branchRow.branch_id);
        return tl.effectiveSwipes.get(mesId) ?? 0;
    }

    _getEffectiveBranchMessagesMetaMap(branchId) {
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

    _getEffectiveBranchMessagesMap(branchId) {
        return this._getEffectiveBranchMessagesMetaMap(branchId).hashMap;
    }

    _getStaleHashCandidateSet(timeline, updatedAtMap) {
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

    _hasTimelineStateAtMes(timeline, mesId) {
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

    _collectTimelineStateMesSet(timeline) {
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

    _recordCowLineage(sourceBranchId, targetBranchId, oldEdgeId, newEdgeId) {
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

    _findExistingCowEdgeOnBranch(targetBranchId, origEdgeId, origMeta = null) {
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

    _collectEffectiveBranchMessagesMapUpTo(branchId, maxMesId) {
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

    _syncBranchMessagesInputTx(branchId, {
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

    _inferForkMesIdFromHashes(parentBranchId, messageHashes) {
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

    _copySegmentRowsIntoBranchTx({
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

    _copyEpistemicsIgnoreTx(sourceBranchId, targetBranchId, maxMesId, edgeIdMap) {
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

    _copySwipesAndMetaIgnoreTx(sourceBranchId, targetBranchId, maxMesId) {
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

    _remapReferencesInBranchesTx(branchIds, edgeIdMap) {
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
    _copyOnWriteForkedChildrenTx(parentBranchId, affectedMinMesId) {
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
    _materializeInheritedRowsOntoBranchTx(branchId) {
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

    _getMaxValidFromTickForBranch(branchRow, effectiveHead) {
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
    _shiftBranchMesIdsDownTx(branchId, fromMesId, delta) {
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

    _pruneBranchBeyondHeadTx(branchId, safeHead) {
        this._stmts.pruneEpistemicsBeyond.run(branchId, safeHead);
        this._stmts.pruneSupersessionsBeyond.run(branchId, safeHead);
        this._stmts.pruneThreadEventsBeyond.run(branchId, safeHead);
        this._stmts.pruneEdgesBeyond.run(branchId, safeHead);
        this._stmts.pruneSwipesBeyond.run(branchId, safeHead);
        this._stmts.pruneExtractionLogBeyond.run(branchId, safeHead);
        this._stmts.pruneBranchMessagesBeyond.run(branchId, safeHead);
    }

    _spliceBranchMessagesTx(branchId, startMesId, deleteCount, explicitNewHead = null, now = Date.now()) {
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

    _clearTurnExtractedRowsRangeTx(branchId, startMesId, endMesId) {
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
    _applyMonotonicAlignmentTx({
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
    syncBranchState({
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
    spliceMessages({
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
    deleteSwipe({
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
    setActiveSwipe({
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
    rewindToMessage({ branchId, headMesId, currentTick = null, pruneBeyondHead = false } = {}) {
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
    resolveTimeline(branchId, { headMesId = null, activeSwipes = null } = {}) {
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

    _getEffectiveExtractionLog(branchId, mesId, swipeId) {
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

    _hasOwnRowsAtTurnSwipe(branchId, mesId, swipeId) {
        const row = this._stmts.hasAnyTurnStateAtMesSwipe.get(
            branchId, mesId, swipeId,
            branchId, mesId, swipeId,
            branchId, mesId, swipeId,
            branchId, mesId, swipeId,
            branchId, mesId, swipeId,
        );
        return Boolean(row?.has_state);
    }

    _hasInheritedRowsAtTurnSwipe(branchId, mesId, swipeId) {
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
    hasBranch(branchId) {
        this._assertOpen();
        const cleanBranchId = String(branchId ?? '').trim();
        if (!cleanBranchId) return false;
        return Boolean(this._stmts.getBranch.get(cleanBranchId));
    }

    /**
     * Checks whether `(branchId, mesId, swipeId)` has any existing owned or inherited rows
     * across `edges`, `edge_supersessions`, `edge_epistemics`, `edge_thread_events`, or `extraction_log`.
     */
    hasTurnState({ branchId, mesId, swipeId = 0 } = {}) {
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
    hasExtractionLog({ branchId, mesId, swipeId = 0, contentSha256 = null } = {}) {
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

    /**
     * Atomically records a batch of edges, supersessions, epistemics, append-only thread events (C6),
     * and extraction_log entry. When `replaceExisting === true` or `contentSha256` changed from the
     * previously logged hash (own or inherited) for `(branchId, mesId, swipeId)`, atomically
     * CoW-protects forked children, materializes inherited ancestry when editing `<= fork_mes_id`,
     * and replaces prior rows (including `extraction_log`) before inserting (C5).
     */
    recordTurnDelta({
        branchId,
        parentBranchId = null,
        forkMesId = null,
        mesId,
        swipeId = 0,
        tick = null,
        contentSha256 = '',
        timeEpoch = undefined,
        storyDay = undefined,
        time_epoch = undefined,
        story_day = undefined,
        narrativeClock = null,
        replaceExisting = false,
        replace = false,
        messageHash = null,
        messageHashes = null,
        edges = [],
        supersessions = null,
        supersedeEdges = null,
        epistemics = [],
        threadUpdates = null,
        resolveThreads = null,
        reopenThreads = null,
    } = {}) {
        this._assertWritable('recordTurnDelta');
        const cleanBranchId = String(branchId ?? '').trim();
        if (!cleanBranchId) {
            throw new Error('recordTurnDelta requires a non-empty branchId.');
        }
        const safeMesId = toIntOrNull(mesId);
        if (safeMesId === null || safeMesId < 0) {
            throw new Error('recordTurnDelta requires a non-negative integer mesId.');
        }
        const safeSwipeId = Math.max(0, toIntOrDefault(swipeId, 0));
        const cleanSha = String(contentSha256 ?? '').trim();
        const isReplaceExplicit = replaceExisting === true || replace === true;
        const hasHashesArray = Array.isArray(messageHashes) && messageHashes.length > 0;
        const cleanSingleHash = typeof messageHash === 'string' ? messageHash.trim() : '';
        const now = Date.now();

        if (!isReplaceExplicit && cleanSha && this.hasExtractionLog({
            branchId: cleanBranchId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            contentSha256: cleanSha,
        })) {
            if (hasHashesArray || cleanSingleHash) {
                let dupCowCount = 0;
                this._runInTransaction(() => {
                    if (this._stmts.getBranch.get(cleanBranchId)) {
                        dupCowCount += this._syncBranchMessagesInputTx(cleanBranchId, {
                            messageHashes: hasHashesArray ? messageHashes : null,
                            mesId: safeMesId,
                            messageHash: cleanSingleHash || null,
                            now,
                        });
                    }
                });
                if (dupCowCount > 0) {
                    this._markMutated();
                }
            }
            return {
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                replacedPriorRows: false,
                skippedDuplicate: true,
            };
        }

        const effectiveSupersessions = Array.isArray(supersessions)
            ? supersessions
            : (Array.isArray(supersedeEdges) ? supersedeEdges : []);
        const effectiveThreadUpdates = Array.isArray(threadUpdates) ? [...threadUpdates] : [];
        if (Array.isArray(resolveThreads)) {
            for (const item of resolveThreads) {
                if (typeof item === 'string' && item.trim()) {
                    effectiveThreadUpdates.push({ edgeId: item.trim(), status: 'resolved' });
                } else if (item && typeof item === 'object') {
                    effectiveThreadUpdates.push({ status: 'resolved', ...item });
                }
            }
        }
        if (Array.isArray(reopenThreads)) {
            for (const item of reopenThreads) {
                if (typeof item === 'string' && item.trim()) {
                    effectiveThreadUpdates.push({ edgeId: item.trim(), status: 'open' });
                } else if (item && typeof item === 'object') {
                    effectiveThreadUpdates.push({ status: 'open', ...item });
                }
            }
        }

        // Compute minimum affected mesId (including explicit acquiredMesId on epistemics) for H5 CoW.
        let minAffectedMesId = safeMesId;
        if (Array.isArray(epistemics)) {
            for (const ep of epistemics) {
                if (!ep || typeof ep !== 'object') continue;
                const acq = toIntOrNull(ep.acquiredMesId ?? ep.acquired_mes_id);
                if (acq !== null && acq >= 0 && acq < minAffectedMesId) minAffectedMesId = acq;
            }
        }
        if (Array.isArray(edges)) {
            for (const rawEdge of edges) {
                if (!rawEdge || typeof rawEdge !== 'object' || !Array.isArray(rawEdge.epistemics)) continue;
                for (const ep of rawEdge.epistemics) {
                    if (!ep || typeof ep !== 'object') continue;
                    const acq = toIntOrNull(ep.acquiredMesId ?? ep.acquired_mes_id);
                    if (acq !== null && acq >= 0 && acq < minAffectedMesId) minAffectedMesId = acq;
                }
            }
        }

        const edgeList = Array.isArray(edges) ? edges : [];
        const rawClockSource = (narrativeClock && typeof narrativeClock === 'object')
            ? narrativeClock
            : {
                timeEpoch: timeEpoch !== undefined ? timeEpoch : time_epoch,
                storyDay: storyDay !== undefined ? storyDay : story_day,
            };
        const batchClock = normalizeNarrativeClock(rawClockSource);
        const hasClockAdvance = batchClock.timeEpoch > 0 || batchClock.storyDay > 0;
        const hasValidEdgeInput = edgeList.some(rawEdge => {
            if (!rawEdge || typeof rawEdge !== 'object') return false;
            const sr = String(rawEdge.subjectRaw ?? rawEdge.subject_raw ?? rawEdge.subject ?? '').trim();
            const pred = normalizePredicate(rawEdge.predicate ?? 'relates_to');
            const or = String(rawEdge.objectRaw ?? rawEdge.object_raw ?? rawEdge.object ?? '').trim();
            const ft = String(rawEdge.factText ?? rawEdge.fact_text ?? '').trim()
                || [sr, pred, or].filter(Boolean).join(' ');
            return Boolean(ft);
        });
        const hasValidEpistemicInput = Array.isArray(epistemics)
            && epistemics.some(ep => ep && typeof ep === 'object');
        const isEmptyReplace = isReplaceExplicit
            && !hasValidEdgeInput
            && !hasValidEpistemicInput
            && effectiveSupersessions.length === 0
            && effectiveThreadUpdates.length === 0
            && !hasClockAdvance;

        // L3: When replacing with an empty delta, never create phantom branches or inflate head_mes_id!
        if (isEmptyReplace) {
            let replacedOnEmpty = false;
            let didMutateOnEmpty = false;
            this._runInTransaction(() => {
                let existingBranch = this._stmts.getBranch.get(cleanBranchId);
                if (!existingBranch) {
                    return;
                }
                const hasOwnPrior = this._hasOwnRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId);
                const isInheritedTurn = Boolean(
                    existingBranch.parent_branch_id !== null
                    && (existingBranch.fork_mes_id === null || existingBranch.fork_mes_id === undefined || safeMesId <= existingBranch.fork_mes_id),
                );
                const hasInheritedPrior = !hasOwnPrior && isInheritedTurn
                    && this._hasInheritedRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId);

                if (!hasOwnPrior && !hasInheritedPrior) {
                    if (hasHashesArray || cleanSingleHash) {
                        this._syncBranchMessagesInputTx(cleanBranchId, {
                            messageHashes: hasHashesArray ? messageHashes : null,
                            mesId: safeMesId,
                            messageHash: cleanSingleHash || null,
                            forceCowAtMesId: true,
                            now,
                        });
                        didMutateOnEmpty = true;
                    } else if (safeSwipeId === 0) {
                        const ownMsg = this._stmts.getBranchMessageAt.get(cleanBranchId, safeMesId);
                        if (ownMsg) {
                            this._copyOnWriteForkedChildrenTx(cleanBranchId, safeMesId);
                            this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
                            didMutateOnEmpty = true;
                        }
                    }
                    return;
                }

                this._copyOnWriteForkedChildrenTx(cleanBranchId, minAffectedMesId);
                existingBranch = this._stmts.getBranch.get(cleanBranchId);
                if (
                    existingBranch?.parent_branch_id !== null
                    && (existingBranch.fork_mes_id === null || existingBranch.fork_mes_id === undefined || safeMesId <= existingBranch.fork_mes_id)
                ) {
                    this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
                }
                const d1 = this._stmts.deleteExtractedEpistemicsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d2 = this._stmts.deleteExtractedSupersessionsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d3 = this._stmts.deleteExtractedThreadEventsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d4 = this._stmts.deleteExtractedEdgesAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d5 = this._stmts.deleteExtractionLogAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                replacedOnEmpty = (d1 + d2 + d3 + d4 + d5) > 0;

                if (hasHashesArray || cleanSingleHash) {
                    this._syncBranchMessagesInputTx(cleanBranchId, {
                        messageHashes: hasHashesArray ? messageHashes : null,
                        mesId: safeMesId,
                        messageHash: cleanSingleHash || null,
                        now,
                    });
                } else if (safeSwipeId === 0) {
                    this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
                }

                if (cleanSha) {
                    this._stmts.upsertExtractionLog.run(
                        cleanBranchId,
                        safeMesId,
                        safeSwipeId,
                        cleanSha,
                        0,
                        0,
                        0,
                        0,
                        'ok',
                        now,
                    );
                }
                this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
                didMutateOnEmpty = true;
            });

            if (didMutateOnEmpty) this._markMutated();
            return {
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                replacedPriorRows: replacedOnEmpty,
                skippedDuplicate: false,
            };
        }

        const insertedEdgeIds = [];
        const insertedSupersessionIds = [];
        const updatedThreadIds = [];
        let replacedPriorRows = false;

        this._runInTransaction(() => {
            let existingBranch = this._stmts.getBranch.get(cleanBranchId);
            const fallbackTick = existingBranch ? existingBranch.current_tick : Math.max(0, safeMesId);
            const baseTick = toIntOrNull(tick) !== null ? Math.max(0, toIntOrNull(tick)) : fallbackTick;

            if (!existingBranch) {
                let initParent = null;
                let initFork = null;
                const cleanParent = parentBranchId !== null && parentBranchId !== undefined && String(parentBranchId).trim() !== ''
                    ? String(parentBranchId).trim()
                    : null;
                if (cleanParent && cleanParent !== cleanBranchId && this._stmts.getBranch.get(cleanParent)) {
                    initParent = cleanParent;
                    const parsedFork = toIntOrNull(forkMesId);
                    initFork = parsedFork !== null
                        ? parsedFork
                        : (hasHashesArray ? this._inferForkMesIdFromHashes(cleanParent, messageHashes) : null);
                }
                const initHead = hasHashesArray ? Math.max(safeMesId, messageHashes.length - 1) : safeMesId;
                this._stmts.insertBranch.run(
                    cleanBranchId,
                    '',
                    '',
                    initParent,
                    initFork,
                    initHead,
                    baseTick,
                    now,
                    now,
                    '',
                    '',
                    0,
                );
                existingBranch = this._stmts.getBranch.get(cleanBranchId);
            } else {
                // H5: Unconditionally CoW-protect any forked children whose fork_mes_id >= minAffectedMesId
                // BEFORE mutating parent state (both replace=true AND replace=false, e.g. new swipes on Turn <= fork_mes_id!).
                this._copyOnWriteForkedChildrenTx(cleanBranchId, minAffectedMesId);
                existingBranch = this._stmts.getBranch.get(cleanBranchId);
            }

            // C5: Atomically replace prior rows for (branchId, mesId, swipeId) on edit/continue/explicit replace,
            // including inherited turns (<= fork_mes_id) on forked child branches!
            const isInheritedTurn = Boolean(
                existingBranch
                && existingBranch.parent_branch_id !== null
                && (existingBranch.fork_mes_id === null || existingBranch.fork_mes_id === undefined || safeMesId <= existingBranch.fork_mes_id),
            );
            const effLog = this._getEffectiveExtractionLog(cleanBranchId, safeMesId, safeSwipeId);
            const shouldReplace = isReplaceExplicit
                || Boolean(cleanSha && effLog && effLog.row.content_sha256 && effLog.row.content_sha256 !== cleanSha)
                || Boolean(isInheritedTurn && cleanSha && this._hasInheritedRowsAtTurnSwipe(cleanBranchId, safeMesId, safeSwipeId));

            let materializedEdgeIdMap = null;
            if (shouldReplace) {
                if (isInheritedTurn) {
                    materializedEdgeIdMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
                }
                const d1 = this._stmts.deleteExtractedEpistemicsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d2 = this._stmts.deleteExtractedSupersessionsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d3 = this._stmts.deleteExtractedThreadEventsAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d4 = this._stmts.deleteExtractedEdgesAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                const d5 = this._stmts.deleteExtractionLogAtTurnSwipe.run(cleanBranchId, safeMesId, safeSwipeId).changes;
                replacedPriorRows = (d1 + d2 + d3 + d4 + d5) > 0;
                // H4: If swipe 0 is replaced without supplying an updated messageHash/messageHashes,
                // invalidate any stale Swipe-0 fingerprint at safeMesId so splice alignment never mis-anchors!
                if (safeSwipeId === 0 && !hasHashesArray && !cleanSingleHash) {
                    this._stmts.deleteBranchMessageAt.run(cleanBranchId, safeMesId);
                }
            }
            const remapMatId = id => (materializedEdgeIdMap && id ? (materializedEdgeIdMap.get(id) ?? id) : id);

            const batchEdgeIds = new Set();
            let maxObservedTick = baseTick;
            let logClock = { timeEpoch: batchClock.timeEpoch, storyDay: batchClock.storyDay };
            const queuedEpistemics = [];

            const edgeList = Array.isArray(edges) ? edges : [];
            for (const rawEdge of edgeList) {
                if (!rawEdge || typeof rawEdge !== 'object') continue;
                const subjectRaw = String(rawEdge.subjectRaw ?? rawEdge.subject_raw ?? rawEdge.subject ?? '').trim();
                const predicate = normalizePredicate(rawEdge.predicate ?? 'relates_to');
                const objectRaw = String(rawEdge.objectRaw ?? rawEdge.object_raw ?? rawEdge.object ?? '').trim();
                const factText = String(rawEdge.factText ?? rawEdge.fact_text ?? '').trim()
                    || [subjectRaw, predicate, objectRaw].filter(Boolean).join(' ');
                if (!factText) continue;

                const subjectKey = String(rawEdge.subjectKey ?? rawEdge.subject_key ?? '').trim()
                    || normalizeLookupKey(subjectRaw || factText.slice(0, 48));
                const objectKey = String(rawEdge.objectKey ?? rawEdge.object_key ?? '').trim()
                    || normalizeLookupKey(objectRaw);

                const edgeId = String(rawEdge.edgeId ?? rawEdge.edge_id ?? '').trim()
                    || `edge_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

                const rawKind = String(rawEdge.edgeKind ?? rawEdge.edge_kind ?? 'state').trim().toLowerCase();
                const edgeKind = EDGE_KIND_SET.has(rawKind) ? rawKind : 'state';

                const rawThreadStatus = rawEdge.threadStatus ?? rawEdge.thread_status;
                const defaultThreadStatus = edgeKind === 'plot_thread' ? 'open' : 'none';
                const cleanThreadStatus = rawThreadStatus != null
                    ? String(rawThreadStatus).trim().toLowerCase()
                    : defaultThreadStatus;
                const threadStatus = THREAD_STATUS_SET.has(cleanThreadStatus)
                    ? cleanThreadStatus
                    : defaultThreadStatus;

                const validFromTick = Math.max(0, toIntOrDefault(
                    rawEdge.validFromTick ?? rawEdge.valid_from_tick,
                    baseTick,
                ));
                const validUntilTick = toIntOrNull(rawEdge.validUntilTick ?? rawEdge.valid_until_tick);
                if (validFromTick > maxObservedTick) maxObservedTick = validFromTick;

                const storyTimeLabel = String(rawEdge.storyTimeLabel ?? rawEdge.story_time_label ?? '').trim();
                const eventTimeLabel = sanitizeEventTimeLabel(
                    rawEdge.eventTimeLabel !== undefined ? rawEdge.eventTimeLabel : rawEdge.event_time_label,
                );
                const rawEdgeHasClock = (
                    rawEdge.timeEpoch !== undefined
                    || rawEdge.time_epoch !== undefined
                    || rawEdge.storyDay !== undefined
                    || rawEdge.story_day !== undefined
                );
                const edgeClock = rawEdgeHasClock
                    ? normalizeNarrativeClock(rawEdge)
                    : batchClock;
                logClock = maxNarrativeClock(logClock, edgeClock);
                const eventDay = sanitizeEventDay(
                    rawEdge.eventDay !== undefined ? rawEdge.eventDay : rawEdge.event_day,
                );
                const arcId = String(rawEdge.arcId ?? rawEdge.arc_id ?? '').trim();

                let causedByEdgeId = rawEdge.causedByEdgeId ?? rawEdge.caused_by_edge_id ?? null;
                if (causedByEdgeId !== null && causedByEdgeId !== undefined) {
                    causedByEdgeId = remapMatId(String(causedByEdgeId).trim()) || null;
                }
                if (causedByEdgeId === edgeId) {
                    causedByEdgeId = null;
                } else if (causedByEdgeId && !batchEdgeIds.has(causedByEdgeId) && !this._stmts.edgeExists.get(causedByEdgeId)) {
                    causedByEdgeId = null;
                }

                const baseSalience = clamp(
                    Number(rawEdge.baseSalience ?? rawEdge.base_salience ?? 0.5),
                    0.05,
                    1.0,
                );
                const decayRate = clamp(
                    Number(rawEdge.decayRate ?? rawEdge.decay_rate ?? 0.012),
                    0.0,
                    1.0,
                );
                const lastRecalledTick = Math.max(0, toIntOrDefault(
                    rawEdge.lastRecalledTick ?? rawEdge.last_recalled_tick,
                    validFromTick,
                ));
                const recallCount = Math.max(0, toIntOrDefault(
                    rawEdge.recallCount ?? rawEdge.recall_count,
                    0,
                ));
                const rawVis = String(rawEdge.visibility ?? 'public').trim().toLowerCase();
                const visibility = rawVis === 'secret'
                    ? 'secret'
                    : ((rawVis === 'scene_local' || rawVis === 'scene-local') ? 'scene_local' : 'public');
                const rawLoc = rawEdge.sceneLocationKey ?? rawEdge.scene_location_key ?? rawEdge.sceneLocation ?? '';
                const sceneLocationKey = normalizeLookupKey(rawLoc);
                const confidence = clamp(Number(rawEdge.confidence ?? 0.85), 0.0, 1.0);

                this._stmts.insertEdge.run(
                    edgeId,
                    cleanBranchId,
                    safeMesId,
                    safeSwipeId,
                    subjectKey,
                    subjectRaw || subjectKey,
                    predicate,
                    objectKey,
                    objectRaw,
                    factText,
                    edgeKind,
                    validFromTick,
                    validUntilTick,
                    storyTimeLabel,
                    eventTimeLabel,
                    edgeClock.timeEpoch,
                    edgeClock.storyDay,
                    eventDay,
                    arcId,
                    causedByEdgeId,
                    threadStatus,
                    Number.isFinite(baseSalience) ? baseSalience : 0.5,
                    Number.isFinite(decayRate) ? decayRate : 0.012,
                    lastRecalledTick,
                    recallCount,
                    visibility,
                    sceneLocationKey,
                    Number.isFinite(confidence) ? confidence : 0.85,
                    'extracted',
                    0,
                    now,
                );

                batchEdgeIds.add(edgeId);
                insertedEdgeIds.push(edgeId);

                if (Array.isArray(rawEdge.epistemics)) {
                    for (const nestedEp of rawEdge.epistemics) {
                        if (nestedEp && typeof nestedEp === 'object') {
                            queuedEpistemics.push({ ...nestedEp, edgeId });
                        }
                    }
                }
            }

            if (Array.isArray(epistemics)) {
                for (const ep of epistemics) {
                    if (ep && typeof ep === 'object') queuedEpistemics.push(ep);
                }
            }

            for (const ep of queuedEpistemics) {
                const epEdgeId = remapMatId(String(ep.edgeId ?? ep.edge_id ?? '').trim());
                if (!epEdgeId) continue;
                if (!batchEdgeIds.has(epEdgeId) && !this._stmts.edgeExists.get(epEdgeId)) continue;

                const holderRaw = String(ep.holderRaw ?? ep.holder_raw ?? ep.holder ?? '').trim();
                const holderKey = String(ep.holderKey ?? ep.holder_key ?? '').trim()
                    || normalizeLookupKey(holderRaw);
                if (!holderKey) continue;

                const rawState = String(ep.epistemicState ?? ep.epistemic_state ?? ep.state ?? '').trim().toLowerCase();
                if (!EPISTEMIC_STATE_SET.has(rawState)) continue;

                const believedFactText = String(
                    ep.believedFactText ?? ep.believed_fact_text ?? ep.believedFact ?? ep.believed_fact ?? '',
                ).trim();
                if (rawState === 'false_belief' && !believedFactText) continue;

                const sourceEntityRaw = String(
                    ep.sourceEntityRaw ?? ep.source_entity_raw ?? ep.sourceEntity ?? ep.source ?? '',
                ).trim();
                const sourceEntityKey = String(ep.sourceEntityKey ?? ep.source_entity_key ?? '').trim()
                    || normalizeLookupKey(sourceEntityRaw);

                const acqMesId = Math.max(0, toIntOrDefault(ep.acquiredMesId ?? ep.acquired_mes_id, safeMesId));
                const acqSwipeId = Math.max(0, toIntOrDefault(ep.acquiredSwipeId ?? ep.acquired_swipe_id, safeSwipeId));
                const acqTick = Math.max(0, toIntOrDefault(ep.acquiredTick ?? ep.acquired_tick, baseTick));

                this._stmts.upsertEpistemic.run(
                    epEdgeId,
                    holderKey,
                    holderRaw || holderKey,
                    rawState,
                    sourceEntityKey,
                    sourceEntityRaw,
                    believedFactText,
                    acqMesId,
                    acqSwipeId,
                    acqTick,
                    cleanBranchId,
                );
            }

            const supList = effectiveSupersessions;
            for (const sup of supList) {
                if (!sup || typeof sup !== 'object') continue;
                const targetId = remapMatId(String(
                    sup.supersededEdgeId ?? sup.superseded_edge_id ?? sup.edgeId ?? sup.edge_id ?? '',
                ).trim());
                if (!targetId) continue;
                if (!batchEdgeIds.has(targetId) && !this._stmts.edgeExists.get(targetId)) continue;

                let byId = sup.supersedingEdgeId ?? sup.superseding_edge_id ?? null;
                if (byId !== null && byId !== undefined) {
                    byId = remapMatId(String(byId).trim()) || null;
                }
                if (byId && !batchEdgeIds.has(byId) && !this._stmts.edgeExists.get(byId)) {
                    byId = null;
                }

                const rawReason = String(sup.reason ?? 'superseded').trim().toLowerCase();
                const reason = SUPERSESSION_REASON_SET.has(rawReason) ? rawReason : 'superseded';
                const supTick = Math.max(0, toIntOrDefault(
                    sup.supersededAtTick ?? sup.superseded_at_tick,
                    baseTick,
                ));
                const supersessionId = String(sup.supersessionId ?? sup.supersession_id ?? '').trim()
                    || `sup_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

                this._stmts.insertSupersession.run(
                    supersessionId,
                    targetId,
                    byId,
                    cleanBranchId,
                    safeMesId,
                    safeSwipeId,
                    supTick,
                    reason,
                    now,
                );
                insertedSupersessionIds.push(supersessionId);
            }

            // C6: Record threadUpdates into append-only branch+swipe-scoped edge_thread_events (NEVER UPDATE edges!).
            const tuList = effectiveThreadUpdates;
            for (const tu of tuList) {
                if (!tu || typeof tu !== 'object') continue;
                const tEdgeId = remapMatId(String(tu.edgeId ?? tu.edge_id ?? '').trim());
                const rawStatus = String(tu.status ?? tu.threadStatus ?? tu.thread_status ?? '').trim().toLowerCase();
                if (!tEdgeId || !THREAD_STATUS_SET.has(rawStatus)) continue;
                if (!batchEdgeIds.has(tEdgeId) && !this._stmts.edgeExists.get(tEdgeId)) continue;

                let validCausedBy = null;
                const rawCause = tu.causedByEdgeId ?? tu.caused_by_edge_id;
                if (rawCause !== undefined && rawCause !== null && String(rawCause).trim() !== '') {
                    const cleanCause = remapMatId(String(rawCause).trim());
                    if (
                        cleanCause !== tEdgeId
                        && (batchEdgeIds.has(cleanCause) || this._stmts.edgeExists.get(cleanCause))
                    ) {
                        validCausedBy = cleanCause;
                    }
                }

                const eventId = String(tu.eventId ?? tu.event_id ?? '').trim()
                    || `tev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

                this._stmts.insertThreadEvent.run(
                    eventId,
                    tEdgeId,
                    cleanBranchId,
                    safeMesId,
                    safeSwipeId,
                    rawStatus,
                    validCausedBy,
                    now,
                );
                updatedThreadIds.push(tEdgeId);
            }

            const targetHead = hasHashesArray ? Math.max(safeMesId, messageHashes.length - 1) : safeMesId;
            this._stmts.advanceBranchHeadAndTick.run(targetHead, maxObservedTick, now, cleanBranchId);

            // H4: Upsert branch_messages inside the same transaction (including on replace=true empty-turn clear!).
            if (hasHashesArray || cleanSingleHash) {
                this._syncBranchMessagesInputTx(cleanBranchId, {
                    messageHashes: hasHashesArray ? messageHashes : null,
                    mesId: safeMesId,
                    messageHash: cleanSingleHash || null,
                    now,
                });
            }

            if (cleanSha || logClock.timeEpoch > 0 || logClock.storyDay > 0) {
                this._stmts.upsertExtractionLog.run(
                    cleanBranchId,
                    safeMesId,
                    safeSwipeId,
                    cleanSha,
                    insertedEdgeIds.length,
                    insertedSupersessionIds.length,
                    logClock.timeEpoch,
                    logClock.storyDay,
                    'ok',
                    now,
                );
            }
        });

        this._markMutated();
        return {
            insertedEdgeIds,
            insertedSupersessionIds,
            updatedThreadIds,
            replacedPriorRows,
            skippedDuplicate: false,
        };
    }

    /**
     * Standalone supersession helper (used by Track D contradiction pruner & UI manual supersede).
     * Enforces H5 CoW isolation whenever superseding on a parent branch at `safeMesId <= child.fork_mes_id`
     * OR superseding an edge inherited by forked children (`oldEdge.source_mes_id <= child.fork_mes_id`).
     */
    supersedeEdge({
        branchId,
        supersededEdgeId,
        supersedingEdgeId = null,
        sourceMesId,
        sourceSwipeId = 0,
        supersededAtTick = null,
        reason = 'superseded',
        requireBranchVisible = false,
    } = {}) {
        this._assertWritable('supersedeEdge');
        const cleanBranchId = String(branchId ?? '').trim();
        const cleanTarget = String(supersededEdgeId ?? '').trim();
        const safeMesId = toIntOrNull(sourceMesId);
        if (!cleanBranchId) throw new Error('supersedeEdge requires a non-empty branchId.');
        if (!cleanTarget) throw new Error('supersedeEdge requires a non-empty supersededEdgeId.');
        if (safeMesId === null || safeMesId < 0) {
            throw new Error('supersedeEdge requires a non-negative integer sourceMesId.');
        }
        const targetMeta = this._stmts.getEdgeMetaById.get(cleanTarget);
        if (!targetMeta) {
            const err = new Error(`Edge '${cleanTarget}' does not exist.`);
            err.statusCode = 404;
            throw err;
        }

        let cleanBy = supersedingEdgeId !== null && supersedingEdgeId !== undefined
            ? String(supersedingEdgeId).trim() || null
            : null;
        if (cleanBy && !this._stmts.edgeExists.get(cleanBy)) {
            cleanBy = null;
        }

        const safeSwipeId = Math.max(0, toIntOrDefault(sourceSwipeId, 0));
        const rawReason = String(reason ?? 'superseded').trim().toLowerCase();
        const safeReason = SUPERSESSION_REASON_SET.has(rawReason) ? rawReason : 'superseded';
        const now = Date.now();
        const supersessionId = `sup_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        let resolvedSupersessionId = supersessionId;
        let inserted = false;

        this._runInTransaction(() => {
            const branchRow = this._stmts.getBranch.get(cleanBranchId);
            if (!branchRow) {
                if (requireBranchVisible) {
                    const err = new Error(`Branch '${cleanBranchId}' does not exist.`);
                    err.statusCode = 404;
                    throw err;
                }
            } else {
                // H3: Enforce branch-visibility so sibling branches or parents cannot supersede foreign edges.
                this._resolveBranchVisibleEdge(cleanBranchId, cleanTarget);
            }
            const existingSup = this._stmts.findMatchingSupersession.get(
                cleanBranchId,
                cleanTarget,
                cleanBy,
                safeMesId,
                safeSwipeId,
                safeReason,
            );
            if (existingSup?.supersession_id) {
                resolvedSupersessionId = existingSup.supersession_id;
                return;
            }
            if (!branchRow) {
                this._stmts.insertBranch.run(cleanBranchId, '', '', null, null, safeMesId, 0, now, now, '', '', 0);
            } else {
                // H5: CoW-protect forked children for BOTH `safeMesId <= child.fork_mes_id` AND
                // `safeMesId > child.fork_mes_id` targeting an inherited edge (`targetMeta.source_mes_id <= child.fork_mes_id`).
                const affectedMinMesId = Math.min(safeMesId, targetMeta.source_mes_id);
                this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId);
            }
            const supTick = Math.max(0, toIntOrDefault(
                supersededAtTick,
                branchRow?.current_tick ?? safeMesId,
            ));
            this._stmts.insertSupersession.run(
                supersessionId,
                cleanTarget,
                cleanBy,
                cleanBranchId,
                safeMesId,
                safeSwipeId,
                supTick,
                safeReason,
                now,
            );
            this._stmts.advanceBranchHeadAndTick.run(safeMesId, supTick, now, cleanBranchId);
            inserted = true;
        });

        if (inserted) {
            this._markMutated();
        }
        return { supersessionId: resolvedSupersessionId };
    }

    _normalizeManualKnownByList(rawList) {
        const out = new Map();
        if (!Array.isArray(rawList)) return out;
        for (let i = 0; i < rawList.length && out.size < MAX_MANUAL_KNOWN_BY; i++) {
            const raw = String(rawList[i] ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, MAX_MANUAL_SUBJECT_CHARS);
            if (!raw) continue;
            const key = normalizeLookupKey(raw);
            if (!key || out.has(key)) continue;
            out.set(key, raw);
        }
        return out;
    }

    _resolveBranchVisibleEdge(branchId, edgeId) {
        const timeline = this.resolveTimeline(branchId);
        if (!timeline.exists) {
            const err = new Error(`Branch '${branchId}' does not exist.`);
            err.statusCode = 404;
            throw err;
        }
        const existing = this._stmts.getEdgeFullById.get(edgeId);
        if (!existing) {
            const err = new Error(`Edge '${edgeId}' does not exist.`);
            err.statusCode = 404;
            throw err;
        }
        const segByBranch = new Map(timeline.segments.map(s => [s.branchId, s]));
        const seg = segByBranch.get(existing.branch_id);
        const isPinnedRow = Boolean(existing.is_pinned);
        const visibleInSeg = Boolean(
            seg && (
                isPinnedRow
                || (existing.source_mes_id >= seg.minMesId && existing.source_mes_id <= seg.maxMesId)
            ),
        );
        if (!visibleInSeg) {
            const err = new Error(`Edge '${edgeId}' does not exist on branch '${branchId}'.`);
            err.statusCode = 404;
            throw err;
        }
        return { timeline, segByBranch, existing };
    }

    /**
     * Inserts a user-authored episodic memory (`origin = 'manual'`, `confidence = 1.0`) with
     * optional whole-chat pinning (`is_pinned = 1`, swipe-agnostic at `(0, 0)`) and H5 CoW isolation.
     */
    addManualEdge({
        branchId,
        factText,
        edgeKind = 'state',
        threadStatus = undefined,
        visibility = 'public',
        knownBy = [],
        subjectRaw = '',
        storyTimeLabel = '',
        isPinned = false,
        sourceMesId = null,
        sourceSwipeId = null,
        currentTick = null,
    } = {}) {
        this._assertWritable('addManualEdge');
        const cleanBranchId = String(branchId ?? '').trim();
        if (!cleanBranchId) {
            const err = new Error('addManualEdge requires a non-empty branchId.');
            err.statusCode = 400;
            throw err;
        }
        const cleanFact = String(factText ?? '')
            .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
            .trim();
        if (!cleanFact) {
            const err = new Error('Memory text (factText) must be non-empty.');
            err.statusCode = 400;
            throw err;
        }
        if (cleanFact.length > MAX_MANUAL_FACT_CHARS) {
            const err = new Error(`Memory text exceeds maximum length (${MAX_MANUAL_FACT_CHARS} chars).`);
            err.statusCode = 400;
            throw err;
        }

        const rawKind = String(edgeKind ?? 'state').trim().toLowerCase();
        if (!EDGE_KIND_SET.has(rawKind)) {
            const err = new Error(`Invalid edgeKind '${edgeKind}'.`);
            err.statusCode = 400;
            throw err;
        }
        const safeKind = rawKind;
        const defaultThreadStatus = safeKind === 'plot_thread' ? 'open' : 'none';
        const rawThread = threadStatus !== undefined && threadStatus !== null
            ? String(threadStatus).trim().toLowerCase()
            : defaultThreadStatus;
        if (!THREAD_STATUS_SET.has(rawThread)) {
            const err = new Error(`Invalid threadStatus '${threadStatus}'.`);
            err.statusCode = 400;
            throw err;
        }
        const safeThreadStatus = rawThread;

        const rawVis = String(visibility ?? 'public').trim().toLowerCase();
        const normalizedVis = rawVis === 'scene-local' ? 'scene_local' : rawVis;
        if (normalizedVis !== 'public' && normalizedVis !== 'scene_local' && normalizedVis !== 'secret') {
            const err = new Error(`Invalid visibility '${visibility}'.`);
            err.statusCode = 400;
            throw err;
        }
        const safeVis = normalizedVis;

        const cleanSubjectRaw = String(subjectRaw ?? '')
            .replace(/[\x00-\x1F\x7F]/g, '')
            .trim()
            .slice(0, MAX_MANUAL_SUBJECT_CHARS);
        const subjectKey = cleanSubjectRaw ? normalizeLookupKey(cleanSubjectRaw) : '';
        const predicate = safeKind === 'plot_thread'
            ? 'plot_thread'
            : (safeKind === 'relationship' ? 'relates_to' : 'manual_note');
        const cleanStoryTime = String(storyTimeLabel ?? '')
            .replace(/[\x00-\x1F\x7F]/g, '')
            .trim()
            .slice(0, MAX_MANUAL_STORY_TIME_CHARS);
        const knownByMap = safeVis !== 'public' ? this._normalizeManualKnownByList(knownBy) : new Map();

        const explicitMes = toIntOrNull(sourceMesId);
        if (sourceMesId !== null && sourceMesId !== undefined && explicitMes === null) {
            const err = new Error('sourceMesId must be an integer when provided.');
            err.statusCode = 400;
            throw err;
        }
        const explicitSwipe = toIntOrNull(sourceSwipeId);
        const explicitTick = toIntOrNull(currentTick);

        const edgeId = `manual_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const now = Date.now();
        let createdRow = null;
        let createdEpistemics = [];

        this._runInTransaction(() => {
            let branchRow = this._stmts.getBranch.get(cleanBranchId);
            const timeline = branchRow ? this.resolveTimeline(cleanBranchId) : null;
            const branchHead = branchRow ? branchRow.head_mes_id : -1;
            const requestedPinned = Boolean(isPinned);
            let effectivePinned = requestedPinned;

            if (!effectivePinned && explicitMes !== null && explicitMes < 0) {
                const err = new Error('Turn-anchored memories require a non-negative sourceMesId (or set isPinned: true).');
                err.statusCode = 400;
                throw err;
            }
            if (!effectivePinned && explicitMes === null && branchHead < 0) {
                // Empty chat with no turns yet: cleanly pin at (0, 0) so manual notes stay visible.
                effectivePinned = true;
            }

            const anchorMesId = effectivePinned
                ? 0
                : Math.max(0, explicitMes !== null ? explicitMes : branchHead);
            const anchorSwipeId = effectivePinned
                ? 0
                : Math.max(
                    0,
                    explicitSwipe !== null
                        ? explicitSwipe
                        : (timeline?.effectiveSwipes?.get(anchorMesId) ?? 0),
                );
            const anchorTick = effectivePinned
                ? 0
                : Math.max(
                    0,
                    explicitTick !== null
                        ? explicitTick
                        : Math.max(branchRow?.current_tick ?? 0, anchorMesId),
                );

            if (!branchRow) {
                const initHead = effectivePinned ? -1 : anchorMesId;
                const initTick = effectivePinned ? 0 : anchorTick;
                this._stmts.insertBranch.run(
                    cleanBranchId, '', '', null, null, initHead, initTick, now, now, '', '', 0,
                );
            } else {
                this._copyOnWriteForkedChildrenTx(cleanBranchId, anchorMesId);
            }

            const baseSalience = safeKind === 'plot_thread' ? 0.78 : 0.72;
            this._stmts.insertEdge.run(
                edgeId,
                cleanBranchId,
                anchorMesId,
                anchorSwipeId,
                subjectKey,
                cleanSubjectRaw,
                predicate,
                '',
                '',
                cleanFact,
                safeKind,
                anchorTick,
                null,
                cleanStoryTime,
                '',
                0,
                0,
                null,
                '',
                null,
                safeThreadStatus,
                baseSalience,
                0.008,
                anchorTick,
                0,
                safeVis,
                '',
                1.0,
                'manual',
                effectivePinned ? 1 : 0,
                now,
            );

            for (const [holderKey, holderRaw] of knownByMap.entries()) {
                this._stmts.upsertEpistemic.run(
                    edgeId,
                    holderKey,
                    holderRaw,
                    'direct_witness',
                    '',
                    '',
                    '',
                    anchorMesId,
                    anchorSwipeId,
                    anchorTick,
                    cleanBranchId,
                );
            }

            if (!effectivePinned) {
                this._stmts.advanceBranchHeadAndTick.run(anchorMesId, anchorTick, now, cleanBranchId);
            } else {
                this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
            }

            createdRow = this._stmts.getEdgeFullById.get(edgeId);
            createdEpistemics = this._stmts.getEpistemicsForEdgeOnBranch
                .all(edgeId, cleanBranchId)
                .map(hydrateEpistemicRow);
        });

        this._markMutated();
        return {
            edgeId,
            edge: createdRow ? hydrateEdgeRow(createdRow, createdEpistemics) : null,
        };
    }

    /**
     * Updates an episodic memory on `branchId` with full H5 CoW isolation, inherited-edge
     * materialization (returning any newly minted `cow_*` edgeId), thread-event shadow clearing,
     * and PK-safe epistemic reconciliation / anchor migration.
     */
    updateEdge({
        branchId,
        edgeId,
        factText = undefined,
        edgeKind = undefined,
        threadStatus = undefined,
        visibility = undefined,
        knownBy = undefined,
        subjectRaw = undefined,
        storyTimeLabel = undefined,
        isPinned = undefined,
        currentMesId = null,
        currentSwipeId = null,
        currentTick = null,
    } = {}) {
        this._assertWritable('updateEdge');
        const cleanBranchId = String(branchId ?? '').trim();
        const cleanEdgeId = String(edgeId ?? '').trim();
        if (!cleanBranchId) {
            const err = new Error('updateEdge requires a non-empty branchId.');
            err.statusCode = 400;
            throw err;
        }
        if (!cleanEdgeId) {
            const err = new Error('updateEdge requires a non-empty edgeId.');
            err.statusCode = 400;
            throw err;
        }

        let resolvedId = cleanEdgeId;
        let updatedRow = null;
        let updatedEpistemics = [];
        const now = Date.now();

        this._runInTransaction(() => {
            const { timeline, segByBranch, existing } = this._resolveBranchVisibleEdge(cleanBranchId, cleanEdgeId);

            // H4: Capture ONLY active-timeline epistemic rows BEFORE materialization so inactive-swipe
            // epistemics never leak onto or overwrite the active swipe during edits or anchor migration.
            const preActiveEpRows = this._loadActiveEpistemicsMapForEdgeIds(
                [cleanEdgeId],
                timeline,
                segByBranch,
            ).get(cleanEdgeId) || [];
            const preBranchDepth = new Map();
            for (let i = 0; i < timeline.segments.length; i++) {
                preBranchDepth.set(timeline.segments[i].branchId, i);
            }

            const nextFact = factText !== undefined
                ? String(factText ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim()
                : existing.fact_text;
            if (!nextFact) {
                const err = new Error('Memory text (factText) must be non-empty.');
                err.statusCode = 400;
                throw err;
            }
            if (nextFact.length > MAX_MANUAL_FACT_CHARS) {
                const err = new Error(`Memory text exceeds maximum length (${MAX_MANUAL_FACT_CHARS} chars).`);
                err.statusCode = 400;
                throw err;
            }

            const nextKind = edgeKind !== undefined
                ? (() => {
                    const rk = String(edgeKind ?? '').trim().toLowerCase();
                    if (!EDGE_KIND_SET.has(rk)) {
                        const err = new Error(`Invalid edgeKind '${edgeKind}'.`);
                        err.statusCode = 400;
                        throw err;
                    }
                    return rk;
                })()
                : existing.edge_kind;

            const nextThreadStatus = threadStatus !== undefined
                ? (() => {
                    const rt = String(threadStatus ?? '').trim().toLowerCase();
                    if (!THREAD_STATUS_SET.has(rt)) {
                        const err = new Error(`Invalid threadStatus '${threadStatus}'.`);
                        err.statusCode = 400;
                        throw err;
                    }
                    return rt;
                })()
                : existing.thread_status;

            const nextVis = visibility !== undefined
                ? (() => {
                    const rv = String(visibility ?? '').trim().toLowerCase();
                    if (rv !== 'public' && rv !== 'scene_local' && rv !== 'secret') {
                        const err = new Error(`Invalid visibility '${visibility}'.`);
                        err.statusCode = 400;
                        throw err;
                    }
                    return rv;
                })()
                : existing.visibility;

            const nextSubjectRaw = subjectRaw !== undefined
                ? String(subjectRaw ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, MAX_MANUAL_SUBJECT_CHARS)
                : existing.subject_raw;
            const nextSubjectKey = subjectRaw !== undefined
                ? (nextSubjectRaw ? normalizeLookupKey(nextSubjectRaw) : '')
                : existing.subject_key;

            const nextStoryTime = storyTimeLabel !== undefined
                ? String(storyTimeLabel ?? '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, MAX_MANUAL_STORY_TIME_CHARS)
                : existing.story_time_label;

            const prevPinned = Boolean(existing.is_pinned);
            const nextPinned = isPinned !== undefined ? Boolean(isPinned) : prevPinned;
            let nextMesId = existing.source_mes_id;
            let nextSwipeId = existing.source_swipe_id;
            let nextValidFromTick = existing.valid_from_tick;

            if (nextPinned && !prevPinned) {
                nextMesId = 0;
                nextSwipeId = 0;
                nextValidFromTick = 0;
            } else if (!nextPinned && prevPinned) {
                const parsedMes = toIntOrNull(currentMesId);
                const fallbackMes = parsedMes !== null ? parsedMes : timeline.headMesId;
                if (fallbackMes < 0) {
                    const err = new Error('Cannot unpin a memory on an empty chat with no turns yet.');
                    err.statusCode = 400;
                    throw err;
                }
                nextMesId = fallbackMes;
                const parsedSwipe = toIntOrNull(currentSwipeId);
                nextSwipeId = Math.max(
                    0,
                    parsedSwipe !== null ? parsedSwipe : (timeline.effectiveSwipes.get(nextMesId) ?? 0),
                );
                const parsedTick = toIntOrNull(currentTick);
                nextValidFromTick = Math.max(
                    0,
                    parsedTick !== null ? parsedTick : Math.max(timeline.currentTick, nextMesId),
                );
            }

            const anchorChanged = (
                nextMesId !== existing.source_mes_id
                || nextSwipeId !== existing.source_swipe_id
                || nextPinned !== prevPinned
            );
            const affectedMinMesId = Math.min(existing.source_mes_id, nextMesId);
            this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId);

            if (existing.branch_id !== cleanBranchId) {
                const idMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
                resolvedId = idMap.get(cleanEdgeId) ?? cleanEdgeId;
            }

            const existingOrigin = normalizeEdgeOrigin(existing.origin);
            const nextOrigin = existingOrigin === 'manual' ? 'manual' : 'edited';

            this._stmts.updateEdgeEditableById.run(
                nextSubjectKey,
                nextSubjectRaw,
                nextFact,
                nextKind,
                nextThreadStatus,
                nextVis,
                nextStoryTime,
                nextMesId,
                nextSwipeId,
                nextValidFromTick,
                nextOrigin,
                nextPinned ? 1 : 0,
                1.0,
                resolvedId,
                cleanBranchId,
            );

            // Clear branch-local thread events whenever threadStatus is explicitly updated so
            // stale extracted thread_updates never shadow the user's explicit edit.
            if (threadStatus !== undefined) {
                this._stmts.deleteThreadEventsForTargetOnBranch.run(resolvedId, cleanBranchId);
            }

            // H4: Reconcile ONLY active-timeline edge_epistemics (zero inactive-swipe leakage/promotion,
            // PK-safe anchor migration, and clean truth-witness removal when switching to public).
            const switchingToPublic = nextVis === 'public' && existing.visibility !== 'public';
            const reconcilingRestricted = knownBy !== undefined && nextVis !== 'public';
            if (anchorChanged || reconcilingRestricted || switchingToPublic) {
                const byHolder = new Map();
                for (let i = 0; i < preActiveEpRows.length; i++) {
                    const h = preActiveEpRows[i];
                    let list = byHolder.get(h.holderKey);
                    if (!list) {
                        list = [];
                        byHolder.set(h.holderKey, list);
                    }
                    list.push(h);
                }
                const effectiveByHolder = new Map();
                for (const [hk, list] of byHolder.entries()) {
                    const eff = resolveHolderEffectiveEpistemic(list, preBranchDepth);
                    if (eff) effectiveByHolder.set(hk, eff);
                }

                const nextRows = [];
                if (reconcilingRestricted) {
                    const desiredMap = this._normalizeManualKnownByList(knownBy);
                    for (const [hk, eff] of effectiveByHolder.entries()) {
                        if (TRUTH_EPISTEMIC_STATES.has(eff.epistemicState)) {
                            if (desiredMap.has(hk)) {
                                nextRows.push({
                                    holderKey: hk,
                                    holderRaw: desiredMap.get(hk) || eff.holderRaw,
                                    epistemicState: eff.epistemicState,
                                    sourceEntityKey: eff.sourceEntityKey || '',
                                    sourceEntityRaw: eff.sourceEntityRaw || '',
                                    believedFactText: eff.believedFactText || '',
                                    acquiredMesId: anchorChanged ? nextMesId : eff.acquiredMesId,
                                    acquiredSwipeId: anchorChanged ? nextSwipeId : eff.acquiredSwipeId,
                                    acquiredTick: anchorChanged ? nextValidFromTick : eff.acquiredTick,
                                });
                            }
                        } else if (eff.epistemicState === 'false_belief' && !desiredMap.has(hk)) {
                            nextRows.push({
                                holderKey: hk,
                                holderRaw: eff.holderRaw,
                                epistemicState: 'false_belief',
                                sourceEntityKey: eff.sourceEntityKey || '',
                                sourceEntityRaw: eff.sourceEntityRaw || '',
                                believedFactText: eff.believedFactText || '',
                                acquiredMesId: anchorChanged ? nextMesId : eff.acquiredMesId,
                                acquiredSwipeId: anchorChanged ? nextSwipeId : eff.acquiredSwipeId,
                                acquiredTick: anchorChanged ? nextValidFromTick : eff.acquiredTick,
                            });
                        }
                    }
                    const existingTruthKeys = new Set(
                        nextRows
                            .filter(r => TRUTH_EPISTEMIC_STATES.has(r.epistemicState))
                            .map(r => r.holderKey),
                    );
                    for (const [hk, hr] of desiredMap.entries()) {
                        if (existingTruthKeys.has(hk)) continue;
                        nextRows.push({
                            holderKey: hk,
                            holderRaw: hr,
                            epistemicState: 'direct_witness',
                            sourceEntityKey: '',
                            sourceEntityRaw: '',
                            believedFactText: '',
                            acquiredMesId: nextMesId,
                            acquiredSwipeId: nextSwipeId,
                            acquiredTick: nextValidFromTick,
                        });
                    }
                } else if (switchingToPublic) {
                    // Preserve any active false_belief provenance while removing stale truth-witness rows.
                    for (const eff of effectiveByHolder.values()) {
                        if (eff.epistemicState !== 'false_belief') continue;
                        nextRows.push({
                            holderKey: eff.holderKey,
                            holderRaw: eff.holderRaw,
                            epistemicState: 'false_belief',
                            sourceEntityKey: eff.sourceEntityKey || '',
                            sourceEntityRaw: eff.sourceEntityRaw || '',
                            believedFactText: eff.believedFactText || '',
                            acquiredMesId: anchorChanged ? nextMesId : eff.acquiredMesId,
                            acquiredSwipeId: anchorChanged ? nextSwipeId : eff.acquiredSwipeId,
                            acquiredTick: anchorChanged ? nextValidFromTick : eff.acquiredTick,
                        });
                    }
                } else if (anchorChanged) {
                    for (const eff of effectiveByHolder.values()) {
                        nextRows.push({
                            holderKey: eff.holderKey,
                            holderRaw: eff.holderRaw,
                            epistemicState: eff.epistemicState,
                            sourceEntityKey: eff.sourceEntityKey || '',
                            sourceEntityRaw: eff.sourceEntityRaw || '',
                            believedFactText: eff.believedFactText || '',
                            acquiredMesId: nextMesId,
                            acquiredSwipeId: nextSwipeId,
                            acquiredTick: nextValidFromTick,
                        });
                    }
                }

                if (anchorChanged) {
                    // Edge anchor itself moved: replace all rows on this branch with active-timeline rows at new anchor.
                    this._stmts.deleteEpistemicsForEdgeOnBranch.run(resolvedId, cleanBranchId);
                } else {
                    // Anchor unchanged: remove only active-timeline rows so inactive-swipe rows stay untouched.
                    for (let i = 0; i < preActiveEpRows.length; i++) {
                        const r = preActiveEpRows[i];
                        this._stmts.deleteEpistemicExact.run(
                            resolvedId,
                            cleanBranchId,
                            r.holderKey,
                            r.acquiredMesId,
                            r.acquiredSwipeId,
                        );
                    }
                }
                for (let i = 0; i < nextRows.length; i++) {
                    const r = nextRows[i];
                    this._stmts.upsertEpistemic.run(
                        resolvedId,
                        r.holderKey,
                        r.holderRaw,
                        r.epistemicState,
                        r.sourceEntityKey || '',
                        r.sourceEntityRaw || '',
                        r.believedFactText || '',
                        r.acquiredMesId,
                        r.acquiredSwipeId,
                        r.acquiredTick,
                        cleanBranchId,
                    );
                }
            }

            // H1: Advance branch head/tick whenever unpinned (or newly placed at a higher turn)
            // so unpinned memories never disappear past `branches.head_mes_id` or 404 on later edits.
            if (!nextPinned && nextMesId > timeline.headMesId) {
                this._stmts.advanceBranchHeadAndTick.run(nextMesId, nextValidFromTick, now, cleanBranchId);
            } else {
                this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
            }
            updatedRow = this._stmts.getEdgeFullById.get(resolvedId);
            const postTimeline = this.resolveTimeline(cleanBranchId);
            const postSegByBranch = new Map(postTimeline.segments.map(s => [s.branchId, s]));
            updatedEpistemics = this._loadActiveEpistemicsMapForEdgeIds(
                [resolvedId],
                postTimeline,
                postSegByBranch,
            ).get(resolvedId) || [];
        });

        this._markMutated();
        return {
            edgeId: resolvedId,
            edge: updatedRow ? hydrateEdgeRow(updatedRow, updatedEpistemics) : null,
        };
    }

    /**
     * Restores a superseded or expired edge on `branchId` (with H5 CoW isolation and inherited
     * materialization), returning the resolved `edgeId`.
     */
    restoreSupersededEdge({ branchId, edgeId } = {}) {
        this._assertWritable('restoreSupersededEdge');
        const cleanBranchId = String(branchId ?? '').trim();
        const cleanEdgeId = String(edgeId ?? '').trim();
        if (!cleanBranchId) {
            const err = new Error('restoreSupersededEdge requires a non-empty branchId.');
            err.statusCode = 400;
            throw err;
        }
        if (!cleanEdgeId) {
            const err = new Error('restoreSupersededEdge requires a non-empty edgeId.');
            err.statusCode = 400;
            throw err;
        }

        let resolvedId = cleanEdgeId;
        let restoredSupersessions = 0;
        let clearedExpiry = false;
        let didMutate = false;
        const now = Date.now();

        this._runInTransaction(() => {
            const { timeline, existing } = this._resolveBranchVisibleEdge(cleanBranchId, cleanEdgeId);
            const targetingSups = [];
            let hasInheritedSup = false;
            for (let i = 0; i < timeline.segments.length; i++) {
                const seg = timeline.segments[i];
                if (seg.maxMesId < 0) continue;
                const sups = this._stmts.getSupersessionsInSegment.all(seg.branchId, seg.maxMesId);
                for (let j = 0; j < sups.length; j++) {
                    if (sups[j].superseded_edge_id === cleanEdgeId) {
                        targetingSups.push(sups[j]);
                        if (sups[j].branch_id !== cleanBranchId) hasInheritedSup = true;
                    }
                }
            }

            // M2: True no-op restore returns BEFORE CoW/materialization so inherited branches
            // aren't detached or mutated unnecessarily and caches stay strictly accurate.
            if (targetingSups.length === 0 && existing.valid_until_tick === null) {
                return;
            }

            let affectedMinMesId = existing.source_mes_id;
            for (let i = 0; i < targetingSups.length; i++) {
                if (targetingSups[i].source_mes_id < affectedMinMesId) {
                    affectedMinMesId = targetingSups[i].source_mes_id;
                }
            }
            if (this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId) > 0) {
                didMutate = true;
            }

            if (existing.branch_id !== cleanBranchId || hasInheritedSup) {
                const idMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
                resolvedId = idMap.get(cleanEdgeId) ?? cleanEdgeId;
                didMutate = true;
            }

            restoredSupersessions = this._stmts.deleteSupersessionsForTargetOnBranch
                .run(resolvedId, cleanBranchId).changes;
            clearedExpiry = this._stmts.clearEdgeValidUntil
                .run(resolvedId, cleanBranchId).changes > 0;
            if (restoredSupersessions > 0 || clearedExpiry) {
                didMutate = true;
            }
            this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
        });

        if (didMutate) {
            this._markMutated();
        }
        return {
            edgeId: resolvedId,
            restoredSupersessions,
            clearedExpiry,
        };
    }

    /**
     * Permanently deletes an episodic memory on `branchId` (with H5 CoW isolation and inherited
     * materialization so parent and forked sibling branches remain completely untouched).
     */
    deleteEdge({ branchId, edgeId } = {}) {
        this._assertWritable('deleteEdge');
        const cleanBranchId = String(branchId ?? '').trim();
        const cleanEdgeId = String(edgeId ?? '').trim();
        if (!cleanBranchId) {
            const err = new Error('deleteEdge requires a non-empty branchId.');
            err.statusCode = 400;
            throw err;
        }
        if (!cleanEdgeId) {
            const err = new Error('deleteEdge requires a non-empty edgeId.');
            err.statusCode = 400;
            throw err;
        }

        let resolvedId = cleanEdgeId;
        let deleted = false;
        const now = Date.now();

        this._runInTransaction(() => {
            const { existing } = this._resolveBranchVisibleEdge(cleanBranchId, cleanEdgeId);
            this._copyOnWriteForkedChildrenTx(cleanBranchId, existing.source_mes_id);

            if (existing.branch_id !== cleanBranchId) {
                const idMap = this._materializeInheritedRowsOntoBranchTx(cleanBranchId);
                resolvedId = idMap.get(cleanEdgeId) ?? cleanEdgeId;
            }

            deleted = this._stmts.deleteEdgeByIdOnBranch.run(resolvedId, cleanBranchId).changes > 0;
            this._stmts.touchBranchUpdatedAt.run(now, cleanBranchId);
        });

        if (deleted) {
            this._markMutated();
        }
        return {
            edgeId: resolvedId,
            deleted,
        };
    }

    /**
     * Standalone append-only thread status event helper with H5 CoW isolation for forked children.
     */
    recordThreadEvent({
        branchId,
        targetEdgeId = null,
        edgeId = null,
        sourceMesId = null,
        mesId = null,
        sourceSwipeId = 0,
        swipeId = undefined,
        threadStatus = null,
        status = null,
        causedByEdgeId = null,
        eventId = null,
    } = {}) {
        this._assertWritable('recordThreadEvent');
        const cleanBranchId = String(branchId ?? '').trim();
        const cleanTarget = String(targetEdgeId ?? edgeId ?? '').trim();
        const safeMesId = toIntOrNull(sourceMesId ?? mesId);
        const rawStatus = String(threadStatus ?? status ?? '').trim().toLowerCase();
        if (!cleanBranchId) throw new Error('recordThreadEvent requires a non-empty branchId.');
        if (!cleanTarget) throw new Error('recordThreadEvent requires a non-empty targetEdgeId.');
        if (safeMesId === null || safeMesId < 0) {
            throw new Error('recordThreadEvent requires a non-negative integer sourceMesId.');
        }
        if (!THREAD_STATUS_SET.has(rawStatus)) {
            throw new Error(`Invalid threadStatus '${rawStatus}'.`);
        }
        const targetMeta = this._stmts.getEdgeMetaById.get(cleanTarget);
        if (!targetMeta) {
            throw new Error(`Edge '${cleanTarget}' does not exist.`);
        }

        let validCausedBy = null;
        if (causedByEdgeId !== null && causedByEdgeId !== undefined && String(causedByEdgeId).trim() !== '') {
            const cleanCause = String(causedByEdgeId).trim();
            if (cleanCause !== cleanTarget && this._stmts.edgeExists.get(cleanCause)) {
                validCausedBy = cleanCause;
            }
        }
        const safeSwipeId = Math.max(0, toIntOrDefault(swipeId !== undefined ? swipeId : sourceSwipeId, 0));
        const resolvedEventId = String(eventId ?? '').trim() || `tev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const now = Date.now();

        this._runInTransaction(() => {
            const branchRow = this._stmts.getBranch.get(cleanBranchId);
            if (!branchRow) {
                this._stmts.insertBranch.run(cleanBranchId, '', '', null, null, safeMesId, safeMesId, now, now, '', '', 0);
            } else {
                const affectedMinMesId = Math.min(safeMesId, targetMeta.source_mes_id);
                this._copyOnWriteForkedChildrenTx(cleanBranchId, affectedMinMesId);
            }
            this._stmts.insertThreadEvent.run(
                resolvedEventId,
                cleanTarget,
                cleanBranchId,
                safeMesId,
                safeSwipeId,
                rawStatus,
                validCausedBy,
                now,
            );
            this._stmts.advanceBranchHeadAndTick.run(safeMesId, branchRow?.current_tick ?? safeMesId, now, cleanBranchId);
        });

        this._markMutated();
        return { eventId: resolvedEventId };
    }

    /**
     * Marks edges as consolidated into a Markdown vault page (Track D), CoW-isolating any
     * forked children/grandchildren and materializing inherited ancestor edges ONCE per call
     * so `materializedIdMap` maps every inherited edge cleanly without mutating parent rows (H1 + H5).
     */
    markEdgesConsolidated({ branchId = null, edgeIds = [], consolidatedPageRel = '', consolidatedAt = Date.now() } = {}) {
        this._assertWritable('markEdgesConsolidated');
        const ids = Array.isArray(edgeIds)
            ? [...new Set(edgeIds.map(id => String(id ?? '').trim()).filter(Boolean))]
            : [];
        if (ids.length === 0) return { updatedCount: 0 };

        const cleanBranchId = branchId !== null && branchId !== undefined ? String(branchId).trim() : '';
        const cleanRel = String(consolidatedPageRel ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
        const ts = toIntOrDefault(consolidatedAt, Date.now());
        let updatedCount = 0;

        this._runInTransaction(() => {
            const metaById = new Map();
            for (let i = 0; i < ids.length; i++) {
                const id = ids[i];
                const meta = this._stmts.getEdgeMetaById.get(id);
                if (meta) metaById.set(id, meta);
            }

            if (cleanBranchId) {
                const branchRow = this._stmts.getBranch.get(cleanBranchId);
                if (!branchRow) return;

                const timeline = this.resolveTimeline(cleanBranchId);
                const segmentByBranchId = new Map();
                for (let i = 0; i < timeline.segments.length; i++) {
                    const seg = timeline.segments[i];
                    segmentByBranchId.set(seg.branchId, seg);
                }

                let minAffectedMesId = Infinity;
                let hasVisibleInheritedEdge = false;
                const preResolvedCowIds = new Map();

                for (let i = 0; i < ids.length; i++) {
                    const id = ids[i];
                    const meta = metaById.get(id);
                    if (!meta) continue;
                    if (meta.branch_id === cleanBranchId) {
                        if (meta.source_mes_id < minAffectedMesId) minAffectedMesId = meta.source_mes_id;
                        continue;
                    }
                    const seg = segmentByBranchId.get(meta.branch_id);
                    if (seg && meta.source_mes_id >= seg.minMesId && meta.source_mes_id <= seg.maxMesId) {
                        hasVisibleInheritedEdge = true;
                        if (meta.source_mes_id < minAffectedMesId) minAffectedMesId = meta.source_mes_id;
                        continue;
                    }
                    // Multi-batch consolidation seam: if cleanBranchId was already materialized in an earlier
                    // batch of finalizeMemoryConsolidation, map the Stage-1 ancestor ID to cleanBranchId's CoW row.
                    const existingCowId = this._findExistingCowEdgeOnBranch(cleanBranchId, id, meta);
                    if (existingCowId) {
                        const cowMeta = this._stmts.getEdgeMetaById.get(existingCowId);
                        if (cowMeta && cowMeta.branch_id === cleanBranchId) {
                            preResolvedCowIds.set(id, existingCowId);
                            metaById.set(existingCowId, cowMeta);
                            if (cowMeta.source_mes_id < minAffectedMesId) minAffectedMesId = cowMeta.source_mes_id;
                        }
                    }
                }

                if (Number.isFinite(minAffectedMesId)) {
                    this._copyOnWriteForkedChildrenTx(cleanBranchId, minAffectedMesId);
                }

                const materializedIdMap = hasVisibleInheritedEdge
                    ? this._materializeInheritedRowsOntoBranchTx(cleanBranchId)
                    : null;

                const seenTargetIds = new Set();
                for (let i = 0; i < ids.length; i++) {
                    const id = ids[i];
                    const targetId = materializedIdMap?.get(id)
                        ?? preResolvedCowIds.get(id)
                        ?? id;
                    if (seenTargetIds.has(targetId)) continue;
                    const targetMeta = (targetId === id ? metaById.get(id) : null)
                        ?? this._stmts.getEdgeMetaById.get(targetId);
                    // Cross-branch pollution guard: never mutate another branch's row!
                    if (!targetMeta || targetMeta.branch_id !== cleanBranchId) continue;
                    seenTargetIds.add(targetId);
                    const res = this._stmts.markConsolidated.run(ts, cleanRel, targetId);
                    updatedCount += res.changes;
                }
                return;
            }

            // Legacy direct callers omitting branchId: pre-compute minMesId per owner branch and CoW forked children once.
            const minMesIdByOwnerBranch = new Map();
            for (let i = 0; i < ids.length; i++) {
                const meta = metaById.get(ids[i]);
                if (!meta) continue;
                const prevMin = minMesIdByOwnerBranch.get(meta.branch_id);
                if (prevMin === undefined || meta.source_mes_id < prevMin) {
                    minMesIdByOwnerBranch.set(meta.branch_id, meta.source_mes_id);
                }
            }
            for (const [ownerBranchId, minMesId] of minMesIdByOwnerBranch.entries()) {
                this._copyOnWriteForkedChildrenTx(ownerBranchId, minMesId);
            }

            for (let i = 0; i < ids.length; i++) {
                const res = this._stmts.markConsolidated.run(ts, cleanRel, ids[i]);
                updatedCount += res.changes;
            }
        });

        if (updatedCount > 0) this._markMutated();
        return { updatedCount };
    }

    _hasPinnedTimelineEdges(timeline) {
        if (!this._hasEdgePinnedCol || !timeline?.exists || !Array.isArray(timeline.segments)) return false;
        for (let i = 0; i < timeline.segments.length; i++) {
            const seg = timeline.segments[i];
            if (this._stmts.hasPinnedEdgeOnBranch?.get(seg.branchId)) return true;
        }
        return false;
    }

    _isRowOnTimeline(branchId, mesId, swipeId, segmentByBranchId, effectiveSwipes, isPinned = false) {
        const seg = segmentByBranchId.get(branchId);
        if (!seg) return false;
        if (isPinned) {
            return mesId === 0 && swipeId === 0;
        }
        if (mesId < seg.minMesId || mesId > seg.maxMesId) return false;
        const expectedSwipe = effectiveSwipes.get(mesId) ?? 0;
        return swipeId === expectedSwipe;
    }

    _loadActiveEpistemicsMapForEdgeIds(edgeIds, timeline, segmentByBranchId, holderKeys = null) {
        const map = new Map();
        if (!edgeIds || edgeIds.length === 0 || timeline.segments.length === 0) return map;

        const filterHolders = Array.isArray(holderKeys) && holderKeys.length > 0 ? holderKeys : null;
        const holderPh = filterHolders ? filterHolders.map(() => '?').join(',') : '';

        const chunkSize = 400;
        for (let offset = 0; offset < edgeIds.length; offset += chunkSize) {
            const chunk = padToBucket(edgeIds.slice(offset, offset + chunkSize));
            const placeholders = chunk.map(() => '?').join(',');
            const rows = this._hasEdgePinnedCol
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
                const isPinnedEp = Boolean(r._edge_is_pinned) && r.acquired_mes_id === 0 && r.acquired_swipe_id === 0;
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

    _collectTimelineEdgesAndSupersessions(timeline) {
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

    _getFtsCountForExpr(dataVer, expr) {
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

    _getFtsRowidsForExpr(dataVer, expr) {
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

    _getSegmentExpiryBucket(dataVer, seg, effectiveTick) {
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

    _getSegmentRestrictedHolders(dataVer, seg) {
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

    _getSegmentMeta(dataVer, seg, effectiveTick, isSingleBranch, expBucket = null) {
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
    _computeTimelineSummary(timeline, effectiveTick) {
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
        const supArrayForFallback = supersededSet.size > 0 ? Array.from(supersededSet) : null;
        const supJsonForFallback = supArrayForFallback ? JSON.stringify(supArrayForFallback) : null;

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
                    if (supJsonForFallback) {
                        sqlParts.push(`  AND e.edge_id NOT IN (SELECT value FROM json_each(?))`);
                        params.push(supJsonForFallback);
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
                    if (supJsonForFallback) {
                        sqlParts.push(`  AND e.edge_id NOT IN (SELECT value FROM json_each(?))`);
                        params.push(supJsonForFallback);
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
    _computeVisibleEntityDf({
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
            const holdersJson = authorizedHolders.length > 0 ? JSON.stringify(authorizedHolders) : null;
            let sql;

            if (validSegs.length === 1) {
                const onlySeg = validSegs[0];
                const isPinnedOnly = onlySeg.maxMesId < 0;
                const segMesLimit = isPinnedOnly ? 0 : onlySeg.maxMesId;
                params.push(onlySeg.branchId, segMesLimit, effectiveTick);
                let visClause;
                if (!holdersJson) {
                    visClause = `e.visibility = 'public'`;
                } else {
                    visClause = `(e.visibility = 'public' OR EXISTS (`
                        + `SELECT 1 FROM edge_epistemics ee `
                        + `WHERE ee.edge_id = e.edge_id `
                        + `AND ee.holder_key IN (SELECT value FROM json_each(?)) `
                        + `AND ee.branch_id = ? AND ee.acquired_mes_id <= ? `
                        + `AND ee.acquired_swipe_id = 0 `
                        + `AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by')))`;
                    params.push(holdersJson, onlySeg.branchId, segMesLimit);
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
                if (!holdersJson) {
                    visClause = `s.visibility = 'public'`;
                } else {
                    const eeUnions = [];
                    for (let i = 0; i < validSegs.length; i++) {
                        const segMesLimit = validSegs[i].maxMesId < 0 ? 0 : validSegs[i].maxMesId;
                        eeUnions.push(
                            `SELECT 1 FROM edge_epistemics ee `
                            + `WHERE ee.edge_id = s.edge_id `
                            + `AND ee.holder_key IN (SELECT value FROM json_each(?)) `
                            + `AND ee.branch_id = ? AND ee.acquired_mes_id <= ? `
                            + `AND ee.acquired_swipe_id = 0 `
                            + `AND ee.epistemic_state IN ('direct_witness','present_in_scene','told_by')`,
                        );
                        params.push(holdersJson, validSegs[i].branchId, segMesLimit);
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
            };
            this._segmentMetaCache.set(baseKey, base);
        }

        const nonZeroSwipes = [];
        for (const [mesId, sw] of timeline.effectiveSwipes.entries()) {
            if (sw !== 0) nonZeroSwipes.push([mesId, sw]);
        }
        const hasFalseBeliefCheck = authorizedHolders.length > 0 && summary.activeFalseBeliefEdgeIds.size > 0;

        let result;
        if (nonZeroSwipes.length === 0 && summary.supersededSet.size === 0 && !hasFalseBeliefCheck) {
            const baseRowidMap = base.rowidToEdgeId;
            result = {
                visibleTotal: base.total,
                entityDf: base.entityDf,
                lookupVisibleEdgeIdByRowid: rowid => baseRowidMap.get(rowid),
                entityTextDfCache: new Map(),
                ftsTermCache: new Map(),
            };
        } else {
            let visibleTotal = base.total;
            const entityDf = new Map(base.entityDf);
            const removedIds = new Set();
            const removedRowids = new Set();
            const addedMetaById = new Map();
            const addedRowidToEdgeId = new Map();

            const decKey = key => {
                if (!key) return;
                const next = (entityDf.get(key) ?? 1) - 1;
                if (next <= 0) entityDf.delete(key);
                else entityDf.set(key, next);
            };
            const incKey = key => {
                if (!key) return;
                entityDf.set(key, (entityDf.get(key) ?? 0) + 1);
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
                if (base.includedMetaById.has(edgeId) && !removedIds.has(edgeId)) return;
                removedIds.delete(edgeId);
                removedRowids.delete(rowid);
                addedMetaById.set(edgeId, [sk, ok, isRestricted, rowid]);
                addedRowidToEdgeId.set(rowid, edgeId);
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
                                if (!recheckRestrictedRows.has(eid)) {
                                    recheckEpOnlyIds.add(eid);
                                }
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
                for (const eid of summary.activeFalseBeliefEdgeIds) {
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
            result = {
                visibleTotal,
                entityDf,
                lookupVisibleEdgeIdByRowid: rowid => {
                    if (hasRemoved && removedRowids.has(rowid)) return undefined;
                    if (hasAdded) {
                        const added = addedRowidToEdgeId.get(rowid);
                        if (added !== undefined) return added;
                    }
                    return baseRowidMap.get(rowid);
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

    /**
     * Starvation-safe SQL-filtered FTS5 fallback invoked ONLY when the fast global FTS5
     * pass saturates its limit with rewound, superseded, sibling-branch, or unauthorized rows (M15).
     */
    _queryFilteredFtsFallback({
        ftsExpr,
        timeline,
        effectiveTick,
        supersededSet,
        safeMode,
        activeIdentityKeys,
        presentKeys,
        knowerNorm,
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
    getActiveEdges({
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
    getSupersededAndExpiredEdges({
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
    _deriveActiveNarrativeClock(timeline, segMetaByBranch = null) {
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
    getNarrativeClock({ branchId, headMesId = null, activeSwipes = null } = {}) {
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
    getLatestStoryTimeLabel({ branchId, headMesId = null, activeSwipes = null } = {}) {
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
    collectDirectorExclusionKeys({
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
    queryEpisodicMemory({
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
        maxEdges = 8,
        minSalience = 0.08,
        includeOpenThreads = true,
        includeOpenThreadsOnChitchat = false,
        salienceScorer = null,
        recordRecall = false,
    } = {}) {
        this._assertOpen();
        const t0 = performance.now();

        const safeBudget = Math.max(0, toIntOrDefault(tokenBudget, 280));
        const safeMaxEdges = Math.max(1, toIntOrDefault(maxEdges, 8));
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
                            let vdf = 0;
                            for (let j = 0; j < rowids.length; j++) {
                                if (entityDf.lookupVisibleEdgeIdByRowid(rowids[j]) !== undefined) {
                                    vdf += 1;
                                }
                            }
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

        const loadEpistemicsForBatch = batchById => {
            const idsList = Array.from(batchById.keys());
            if (idsList.length === 0) return new Map();
            if (safeMode === 'character') {
                return activeIdentityKeys.size > 0
                    ? this._loadActiveEpistemicsMapForEdgeIds(
                        idsList,
                        timeline,
                        segmentByBranchId,
                        Array.from(activeIdentityKeys),
                    )
                    : new Map();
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
            );
        };

        // Precompute unambiguous holder token counts across known holders & scene characters for isFbOnly matching.
        const holderTokenCounts = new Map();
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
                        for (let i = 0; i < rowids.length; i++) {
                            if (entityDf.lookupVisibleEdgeIdByRowid(rowids[i]) !== undefined) {
                                vdf += 1;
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

        const hasRowidInSortedArray = (arr, targetRowid) => {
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
        };

        const computeVisibleBm25ForRow = (rawRow, matchedTermSpecs) => {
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
                            const hTokens = fastNfc(pb.holderRaw).match(/[\p{L}\p{N}]+/gu) ?? [];
                            for (let t = 0; t < hTokens.length; t++) {
                                const rawTok = hTokens[t];
                                const tokLower = rawTok.toLowerCase();
                                if (tokLower.length < 3 || HOLDER_HONORIFIC_STOPWORDS.has(tokLower)) continue;
                                if ((holderTokenCounts.get(tokLower) ?? 0) > 1) continue;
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
                // P0-2: Decouple minSalience pruning from real lexical hits when no customScorer is supplied.
                // Guard against epsilon-IDF (~2e-6) noise on corpora with >= 8 visible edges.
                const ftsBypassesMinSalience = isSmallVisibleCorpus
                    ? ftsScore > 0
                    : (ftsScore >= EPSILON_FTS_FLOOR || hasMultiTermEpsilonConsensus);
                if (salience < safeMinSalience && (customScorer || isChitchat || !ftsBypassesMinSalience)) continue;

                if (isOpen && includeOpenThreads) {
                    const h = hydrateEdgeRow(rawRow, gate.sanitizedEpistemics);
                    if (isFbOnly) {
                        h.subjectRaw = gate.primaryBelief.holderRaw;
                        h.subjectKey = gate.primaryBelief.holderKey;
                        h.predicate = 'believes';
                        h.objectRaw = '';
                        h.objectKey = '';
                        h.factText = visibleFactText;
                        h.sceneLocationKey = '';
                        h.consolidatedPageRel = '';
                        h.eventTimeLabel = '';
                        h.eventDay = null;
                        if (rawRow.visibility !== 'public') {
                            h.arcId = '';
                            h.timeEpoch = 0;
                            h.storyDay = 0;
                        }
                    }
                    allowedOpenThreads.push({
                        ...h,
                        isFalseBelief: isFbOnly,
                        believedFactText: isFbOnly ? gate.primaryBelief.believedFactText : '',
                        salience,
                        ftsScore,
                        entityBonus,
                        hasStrongEntityMatch,
                        hasMultiTermEpsilonConsensus,
                        _formatLine: gate.formatLine,
                    });
                }

                if (isChitchat) continue;

                const combinedScore = customScorer
                    ? ((lexicalSignal * 0.65) + (salience * 0.55) + entityBonus + (isOpen ? 0.12 : 0))
                    : ((lexicalSignal * 1.50) + (salience * 0.30) + entityBonus + (isOpen ? 0.06 : 0));

                scoredCandidates.push({
                    rawRow,
                    gate,
                    isFbOnly,
                    isOpen,
                    visibleFactText,
                    salience,
                    ftsScore,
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
        const isDirectMatch = item => hasRealFtsHit(item) || Boolean(item.hasStrongEntityMatch);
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

        activeCandidates.sort((a, b) => {
            if (applyRelevanceTierSort) {
                const aTier = hasRealFtsHit(a) ? 2 : (a.hasStrongEntityMatch ? 1 : 0);
                const bTier = hasRealFtsHit(b) ? 2 : (b.hasStrongEntityMatch ? 1 : 0);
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
            let fits = (approxTokens + lineTokens + 1) <= safeBudget;
            if (!fits) {
                const exactPrompt = `${packedLines.join('\n')}\n${escapedLine}`;
                const exactTokens = estimateTokens(exactPrompt);
                fits = exactTokens <= safeBudget;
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
                const remaining = Math.max(0, safeBudget - headerTokens);
                if (remaining > 4) {
                    const trimmed = clampTextToTokenBudget(escapedLine, remaining);
                    if (trimmed && estimateTokens(`${headerLine}\n${trimmed}`) <= safeBudget) {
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

        if (extraThreads.length > 0 && approxTokens + 8 <= safeBudget) {
            const threadHeader = '### Open Plot Threads';
            const threadHeaderTokens = estimateTokens(threadHeader);
            let addedHeader = false;
            for (let i = 0; i < extraThreads.length; i++) {
                const thread = extraThreads[i];
                const escapedLine = escapeStMacros(thread._formatLine());
                const extraCost = estimateTokens(escapedLine) + (addedHeader ? 0 : threadHeaderTokens);
                let fits = (approxTokens + extraCost + 1) <= safeBudget;
                if (!fits) {
                    const probePrompt = addedHeader
                        ? `${packedLines.join('\n')}\n${escapedLine}`
                        : `${packedLines.join('\n')}\n${threadHeader}\n${escapedLine}`;
                    const exactTokens = estimateTokens(probePrompt);
                    fits = exactTokens <= safeBudget;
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
            injectedPrompt = renderLines.join('\n');
            if (estimateTokens(injectedPrompt) > safeBudget) {
                injectedPrompt = clampTextToTokenBudget(injectedPrompt, safeBudget);
            }
        }

        const tokenEstimate = estimateTokens(injectedPrompt);
        const gatedOut = includedEdgeIds.size === 0 || tokenEstimate === 0;

        if (recordRecall && !this.readOnly && includedEdgeIds.size > 0) {
            this._runInTransaction(() => {
                for (const id of includedEdgeIds) {
                    this._stmts.bumpRecall.run(effectiveTick, id);
                }
            });
            this._markMutated();
        }

        return {
            injectedPrompt,
            hits: selectedHits,
            openThreads: renderedOpenThreads.map(({ _formatLine: _fl, ...rest }) => rest),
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

    _computeExtractedTurnCoverage(timeline, { maxIds = MAX_EXTRACTED_MES_IDS } = {}) {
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
    getExtractedTurnCoverage(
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
    getStats(branchId = null, { headMesId = null, activeSwipes = null } = {}) {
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
}

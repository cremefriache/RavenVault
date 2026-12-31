/**
 * RavenVault Episodic Ledger constants, normalization, identity/branch derivation, and ST macro escaping.
 */
import { createHash } from 'node:crypto';
import { estimateTokens } from '../markdown-parser.mjs';
import { DEFAULT_NARRATIVE_CLOCK, formatTemporalTag } from '../temporal-anchor.mjs';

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

export const EPISTEMIC_STATE_SET = new Set(EPISTEMIC_STATES);

export const EDGE_KIND_SET = new Set(EDGE_KINDS);

export const THREAD_STATUS_SET = new Set(THREAD_STATUSES);

export const SUPERSESSION_REASON_SET = new Set(SUPERSESSION_REASONS);

const EDGE_ORIGIN_SET = new Set(EDGE_ORIGINS);

export const MAX_MANUAL_FACT_CHARS = 400;

export const MAX_MANUAL_SUBJECT_CHARS = 120;

export const MAX_MANUAL_STORY_TIME_CHARS = 80;

export const MAX_MANUAL_KNOWN_BY = 32;

export function normalizeEdgeOrigin(raw) {
    const clean = String(raw ?? '').trim().toLowerCase();
    return EDGE_ORIGIN_SET.has(clean) ? clean : 'extracted';
}

export const TRUTH_EPISTEMIC_STATES = new Set(['direct_witness', 'present_in_scene', 'told_by']);

export const TRUTH_STATE_RANK = Object.freeze({
    direct_witness: 3,
    present_in_scene: 2,
    told_by: 1,
});

export const MAX_ANCESTRY_DEPTH = 64;

export const MAX_EXTRACTED_MES_IDS = 10000;

export const OPAQUE_UNAVAILABLE_TURN_MESSAGE =
    'Requested episodic turn is unavailable in the current chat context.';

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;

const FNV1A_64_PRIME = 0x100000001b3n;

const FNV1A_64_MASK = 0xffffffffffffffffn;

/**
 * 64-bit FNV-1a over UTF-16 code units (low byte first, high byte if > 0xff),
 * bit-identical to `ui-extension/ui/text-utils.js` `fnv1a64Hex()`.
 */
export function fnv1a64Hex(str) {
    const input = String(str ?? '');
    let hash = FNV1A_64_OFFSET;
    for (let i = 0; i < input.length; i += 1) {
        const code = input.charCodeAt(i);
        hash ^= BigInt(code & 0xff);
        hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
        if (code > 0xff) {
            hash ^= BigInt((code >>> 8) & 0xff);
            hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
        }
    }
    return hash.toString(16).padStart(16, '0');
}

/**
 * Computes the canonical FNV-1a 64-bit message fingerprint for `branch_messages.message_hash`,
 * bit-identical to `ui-extension/ui/text-utils.js` `computeMessageFingerprint()`.
 */
export function computeMessageFingerprint(msg) {
    if (!msg || typeof msg !== 'object') {
        return fnv1a64Hex('0|||');
    }
    const isUser = msg.is_user ? '1' : '0';
    const name = String(msg.name ?? '');
    const sendDate = String(msg.send_date ?? '');
    const baseText = (Array.isArray(msg.swipes) && typeof msg.swipes[0] === 'string')
        ? msg.swipes[0]
        : String(msg.mes ?? '');
    return fnv1a64Hex(`${isUser}|${name}|${sendDate}|${baseText}`);
}

/**
 * Computes the exact SHA-256 content hash recorded in `extraction_log.content_sha256`
 * for single-turn extractions, bit-identical to `core/episodic-extractor/prompts.mjs`.
 */
export function computeTurnContentSha256({
    targetMesId,
    targetSwipeId = 0,
    speaker = '',
    isUser = false,
    text = '',
} = {}) {
    const payload = JSON.stringify({
        targetMesId,
        targetSwipeId,
        speaker,
        isUser,
        text,
    });
    return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Strips model reasoning/thought blocks (with backreference tag matching to prevent cross-tag leaks),
 * Gemma channel thought blocks, orphan closing reasoning tags, and ASCII control characters.
 */
export function stripReasoningBlocks(text) {
    let cleaned = String(text ?? '');
    cleaned = cleaned.replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/gi, '');
    cleaned = cleaned.replace(/<(think|thought|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
    cleaned = cleaned.replace(/<\/(?:think|thought|thinking|reasoning)\s*>/gi, '');
    cleaned = cleaned.replace(/<channel\|>/gi, '');
    cleaned = cleaned.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '');
    return cleaned.replace(/\r\n/g, '\n').trim();
}

/**
 * Escapes SillyTavern macros, legacy angle-bracket macros, and LLM chat-template control tokens
 * (superset of `escapeStMacros`, matching `core/episodic-extractor/prompts.mjs` `escapePromptTokens`).
 */
export function escapePromptTokens(text) {
    if (!text) return '';
    return String(text)
        .replace(/\{(?=\{)/g, '{\u200B')
        .replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '<\u200B$1>')
        .replace(/<\|/g, '<\u200B|')
        .replace(/<(?=(?:end_of_turn|start_of_turn)\b)/gi, '<\u200B')
        .replace(/<(?=(?:channel|turn)\|>)/gi, '<\u200B')
        .replace(/<(\/?s)>/gi, '<\u200B$1>')
        .replace(/\[(\/?INST)\]/gi, '[\u200B$1]')
        .replace(/<(?=<\/?SYS>>)/gi, '<\u200B');
}

export const EDGES_FTS_BM25_WEIGHTS_V2 = '0.0, 2.5, 1.5, 2.5, 4.0, 1.5, 1.5';

export const EDGES_FTS_BM25_WEIGHTS_V3 = '0.0, 2.5, 1.5, 2.5, 4.0, 1.5, 2.0, 1.5';

const EDGES_FTS_BM25_WEIGHTS = EDGES_FTS_BM25_WEIGHTS_V3;

export const EPSILON_FTS_FLOOR = 0.01;

export const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const SAFE_BRANCH_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const TEMPORAL_FTS_HINT_RE = /\d{4}-\d{2}-\d{2}|\b(?:day\s*#?\d|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b)/i;

const FAST_CLEAN_LABEL_RE = /^[^\x00-\x1F\x7F]{0,80}$/;

export const CROSS_TURN_FOLLOWUP_RE = /\b(?:tell me more|more about|what about|how about|(?:about|into|inside|under|from|with|runs|commands|owns|holds|guards|leads|open|unlock|break)\s+(?:it|that|them|him|her|there|those|these)|who\s+(?:is|are|was|were|runs|commands|leads)\s+(?:it|that|them|him|her|they|he|she))\b/i;

export const ENGLISH_STOPWORDS = new Set([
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

export const CHITCHAT_TERMS = new Set([
    'afternoon', 'alright', 'appreciate', 'appreciated', 'appreciates', 'appreciating',
    'breakfast', 'bye', 'coffee', 'dinner', 'doing', 'earlier', 'evening', 'feel', 'feeling',
    'fine', 'glad', 'goodbye', 'goodnight', 'great', 'happy', 'headache', 'hello', 'help',
    'helped', 'helping', 'helps', 'hey', 'hi', 'hope', 'hoped', 'hoping', 'how', 'hungry',
    'lately', 'lunch', 'maybe', 'morning', 'neck', 'nice', 'night', 'ok', 'okay', 'outside', 'please',
    'rain', 'raining', 'really', 'recently', 'sleep', 'slept', 'soon', 'sorry', 'thank',
    'thanks', 'tired', 'today', 'tomorrow', 'tonight', 'weather', 'welcome', 'wonderful',
    'worried', 'worry', 'worries', 'worrying', 'yesterday',
]);

export const HOLDER_HONORIFIC_STOPWORDS = new Set([
    'admiral', 'archon', 'aunt', 'baron', 'baroness', 'brother', 'captain', 'chancellor',
    'chief', 'colonel', 'commander', 'constable', 'corporal', 'count', 'countess',
    'dockmaster', 'doctor', 'dr', 'duke', 'duchess', 'elder', 'emperor', 'empress',
    'envoy', 'factor', 'father', 'general', 'guard', 'inspector', 'king', 'lady',
    'lieutenant', 'lord', 'magister', 'major', 'master', 'miss', 'mother', 'mr', 'mrs',
    'ms', 'priest', 'prince', 'princess', 'private', 'prof', 'professor', 'queen',
    'scribe', 'sergeant', 'sir', 'sister', 'steward', 'uncle', 'warden',
]);

export function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
}

export function sha256Hex(text) {
    return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeChatLineageName(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/\.jsonl$/i, '')
        .replace(/\s+/g, ' ');
}

export function normalizePredicate(raw) {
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

export function toIntOrNull(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

export function toIntOrDefault(val, fallback = 0) {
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

export function readSwipeFromLookup(source, mesId) {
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

export function isUnresolvedThreadRow(row) {
    const threadStatus = row.threadStatus ?? row.thread_status ?? 'none';
    const edgeKind = row.edgeKind ?? row.edge_kind ?? 'state';
    return (
        threadStatus === 'open'
        || threadStatus === 'progressed'
        || (edgeKind === 'plot_thread' && threadStatus !== 'resolved' && threadStatus !== 'abandoned')
    );
}

export function clampTextToTokenBudget(text, maxTokens) {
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

export function formatTimePrefix(temporalTag) {
    const clean = String(temporalTag ?? '').trim();
    return clean ? `${clean} | ` : '';
}

export function formatStandardEdgeLine(row, { isOpenThread = false, extraBadge = '', currentClock = DEFAULT_NARRATIVE_CLOCK } = {}) {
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

export const NON_ASCII_RE = /[^\x00-\x7F]/;

export function fastNfc(str) {
    const s = String(str ?? '');
    return NON_ASCII_RE.test(s) ? s.normalize('NFC') : s;
}

export function padToBucket(items) {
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

export function isReadOnlyCantOpenError(err) {
    const code = Number(err?.errcode);
    if (code === 8 || code === 14) return true; // SQLITE_READONLY (8), SQLITE_CANTOPEN (14)
    const msg = String(err?.message ?? '');
    return /readonly|cantopen|unable to open|permission denied|SQLITE_READONLY|SQLITE_CANTOPEN/i.test(msg);
}

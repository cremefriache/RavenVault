/**
 * Post-Turn Async Episodic Extractor, Causal Chains & Salience Decay (`v2` RavenVault).
 *
 * Implements Track C of the RavenVault `v2` dual-store hybrid memory architecture:
 *   1. 6-Turn Window Delta Extraction & Pluggable OpenAI-Compatible Transport
 *      (`prepareEpisodicExtraction`, `createOpenAiExtractorTransport`) with
 *      `reasoning_effort: "minimal"`, strict `redirect: 'error'`, timeout/abort handling,
 *      and Bearer API key redaction.
 *   2. Strict Poka-Yoke JSON Schema Validator (`parseAndValidateExtractionDelta`) enforcing
 *      100KB size ceiling, `<think>` / `<|channel>thought` & fence tolerance, per-turn caps,
 *      enum allowlists, functional-graph causal DAG acyclicity, active-edge existence checks,
 *      and epistemic room-presence / `false_belief` anti-spoofing.
 *   3. Deterministic Salience Decay Math (`computeEffectiveSalience`), Bidirectional Causal
 *      Chain Traversal (`buildCausalChain`, `buildCausalChainsMap`), Story-Arc Progression (`summarizeStoryArcs`),
 *      and Two-Stage / End-to-End Ledger Application (`applyValidatedExtractionReply`,
 *      `extractAndApplyTurnDelta`) via duck-typed dependency injection (zero static coupling
 *      to `core/episodic-ledger.mjs` and zero static bare npm imports).
 */
import { createHash } from 'node:crypto';
import { estimateTokens, normalizeLookupKey } from './markdown-parser.mjs';
import { sanitizeInlineText } from './doc-compiler.mjs';
import {
    advanceNarrativeClock,
    assignBatchSlotClocks,
    DEFAULT_NARRATIVE_CLOCK,
    normalizeNarrativeClock,
    resolveEdgeTemporalFields,
    sanitizeEventDay,
    sanitizeEventTimeLabel,
} from './temporal-anchor.mjs';

export const DEFAULT_EXTRACTION_WINDOW = 6;
const MIN_EXTRACTION_WINDOW = 2;
const MAX_EXTRACTION_WINDOW = 12;

export const MAX_EDGES_PER_TURN = 10;
export const MAX_SUPERSESSIONS_PER_TURN = 8;
export const MAX_THREAD_UPDATES_PER_TURN = 8;
const MAX_MULTI_TURN_WINDOW_CAP = 26;
export const MAX_EXTRACTION_REPLY_CHARS = 100_000;
export const MAX_TRANSPORT_RESPONSE_BYTES = 512 * 1024;
export const MAX_TRANSPORT_ERROR_BYTES = 16 * 1024;

const EDGE_KINDS = Object.freeze(['state', 'event', 'plot_thread', 'relationship', 'belief']);
const THREAD_STATUSES = Object.freeze(['none', 'open', 'progressed', 'resolved', 'abandoned']);
const EPISTEMIC_STATES = Object.freeze(['direct_witness', 'present_in_scene', 'told_by', 'false_belief']);
const SUPERSESSION_REASONS = Object.freeze(['superseded', 'contradicted', 'resolved', 'consolidated', 'manual']);
export const VISIBILITIES = Object.freeze(['public', 'scene_local', 'secret']);

const EDGE_KIND_SET = new Set(EDGE_KINDS);
const THREAD_STATUS_SET = new Set(THREAD_STATUSES);
const UPDATABLE_THREAD_STATUS_SET = new Set(['open', 'progressed', 'resolved', 'abandoned']);
const EPISTEMIC_STATE_SET = new Set(EPISTEMIC_STATES);
const SUPERSESSION_REASON_SET = new Set(SUPERSESSION_REASONS);

const EPISTEMIC_PRECEDENCE = Object.freeze({
    present_in_scene: 1,
    told_by: 2,
    direct_witness: 3,
    false_belief: 4,
});

const MAX_FACT_TEXT_CHARS = 280;
const MAX_BELIEVED_FACT_CHARS = 280;
const MAX_STORY_TIME_LABEL_CHARS = 80;
const MAX_ARC_ID_CHARS = 64;
const MAX_ENTITY_LABEL_CHARS = 120;
const MAX_PREDICATE_CHARS = 48;
const MAX_TEMP_ID_CHARS = 64;
const MAX_EPISTEMICS_PER_EDGE = 24;
const MAX_CONTEXT_TURN_CHARS = 3_500;
const MAX_TARGET_TURN_CHARS = 8_000;
const MAX_PROMPT_KNOWN_ENTITIES = 80;
const MAX_PROMPT_OPEN_THREADS = 24;
const MAX_PROMPT_ACTIVE_FACTS = 30;

const ROOT_ONLY_DELTA_KEYS = new Set([
    'days_elapsed',
    'daysElapsed',
    'time_skip_unspecified',
    'timeSkipUnspecified',
    'present_characters',
    'presentCharacters',
    'new_edges',
    'edges',
    'supersede_edges',
    'supersessions',
    'thread_updates',
    'threadUpdates',
]);

const EDGE_SHARED_DELTA_KEYS = new Set([
    'story_time_label',
    'storyTimeLabel',
    'scene_location',
    'sceneLocation',
]);

const EDGE_ONLY_KEYS = new Set([
    'subject',
    'subject_raw',
    'subjectRaw',
    'fact_text',
    'factText',
    'predicate',
    'edge_kind',
    'edgeKind',
    'temp_id',
    'tempId',
    'epistemics',
]);

const RECOGNIZED_DELTA_KEYS = new Set([
    ...ROOT_ONLY_DELTA_KEYS,
    ...EDGE_SHARED_DELTA_KEYS,
]);

export const EPISODIC_EXTRACT_SYSTEM_PROMPT =
    'You extract structured episodic memory deltas from the TARGET TURN message(s) of a roleplay dialogue window. ' +
    'Use earlier non-target turns ONLY for context; do not re-extract facts already listed in Active Facts unless they changed. ' +
    'Output ONLY a single valid JSON object (keep any internal reasoning very brief, <= 150 words, so the complete JSON fits cleanly) with keys: ' +
    '{"story_time_label": string, "days_elapsed": number, "time_skip_unspecified": boolean, "scene_location": string, "present_characters": string[], ' +
    '"new_edges": [{"temp_id": string, "source_mes_id": number, "subject": string, "predicate": string, "object": string, ' +
    '"fact_text": string, "edge_kind": "state"|"event"|"plot_thread"|"relationship"|"belief", ' +
    '"thread_status": "none"|"open"|"progressed"|"resolved"|"abandoned", "arc_id": string, ' +
    '"caused_by": string, "base_salience": number (0.05-1.0), "visibility": "public"|"scene_local"|"secret", ' +
    '"day_offset": number, "event_time_ref": string, ' +
    '"epistemics": [{"holder": string, "epistemic_state": "direct_witness"|"present_in_scene"|"told_by"|"false_belief", ' +
    '"source_entity": string, "believed_fact": string}]}], ' +
    '"supersede_edges": [{"edge_id": string, "superseded_by": string, "reason": "superseded"|"contradicted"|"resolved"}], ' +
    '"thread_updates": [{"edge_id": string, "thread_status": "open"|"progressed"|"resolved"|"abandoned", "caused_by": string}]}. ' +
    'Rules: ' +
    '1) Keep fact_text and believed_fact <= 280 chars and story_time_label <= 80 chars; reuse exact canonical names from Known World Entities (or public Recent Active Facts) whenever referring to the same person, place, group, or item; for newly stated proper nouns, places, titles, quantities, and concrete reasons in the TARGET TURN (strictly within Rule 2 enduring-fact and Rule 5 visibility bounds), keep exact wording concise and verbatim rather than paraphrasing into generic labels; and set source_mes_id to the TARGET TURN index where each fact occurred. ' +
    '2) For pure greetings, banter, or atmospheric prose with no enduring facts or state changes, return empty arrays inside the JSON object (e.g. {"new_edges":[],"supersede_edges":[],"thread_updates":[]}); ' +
    'DO extract concrete, enduring personal/biographical facts (background, relationships, lasting preferences, notable possessions, plans), discoveries, and world/plot state changes—never fleeting gestures, temporary props, or scenic filler. ' +
    '3) Set edge_kind to "plot_thread" and thread_status to "open" or "progressed" ONLY for unresolved quests, mysteries, promises, vows, hazards, or active future goals/plans; set thread_status to "none" (with edge_kind "state", "event", "relationship", or "belief") for static biographical facts, enduring traits/preferences, completed past events, ordinary states, relationships, and beliefs. When an entity\'s ongoing state, role, condition, location, possession, or quantity changes, emit edge_kind "state" and supersede the outdated edge via supersede_edges. ' +
    '4) Only reference edge_ids (using either short handle like "E1" or full id) explicitly listed in Active Open Plot Threads or Recent Active Facts, or earlier temp_ids (like "new_1") in new_edges; NEVER place Turn numbers (e.g., "Turn 5") into caused_by or edge_id; mark completed plot threads "resolved" via thread_updates; never invent IDs or causal cycles. ' +
    '5) Visibility rules: use "public" for colony-wide/world-wide announcements, public statuses, or events openly known beyond the immediate room; use "scene_local" for private 1-on-1 conversations, closed-door negotiations, whispered/out-of-earshot exchanges, or room-local discoveries witnessed only by present characters (NOT known to absent POV characters); use "secret" for covert plots, concealed motives, or hidden facts known ONLY to explicitly listed epistemics holders (never auto-broadcast even to present_characters), and list ONLY characters who actually witnessed, were told, or hold a false_belief (with non-empty believed_fact); NEVER copy entity names from non-public Active Facts or Threads onto visibility "public" edges unless that exact name appears in the TARGET TURN text or Known World Entities. ' +
    '6) Never invent unstated lore; when the player character causes a change to a world entity, NPC, location, faction, or artifact, prefer choosing the affected world entity as "subject" (rather than the player persona) unless the fact is strictly about the player themselves, and always populate "scene_location" with the canonical location name where the scene takes place. ' +
    '7) Temporal rules: "story_time_label" is ALWAYS the CURRENT scene time (never overwrite it with a past event date). "days_elapsed" is an integer DELTA (default 0) counting ONLY sleep/rest cycles (including nocturnal dawn sleep) or explicit "N days later" skips that actually happen in the TARGET TURN(S) narration; keep days_elapsed 0 for same-day shifts (morning->dusk->midnight, staying awake past midnight), dreams/flashbacks/prophecies, or dialogue merely mentioning yesterday/last week/future plans—NEVER echo the current Day number into days_elapsed. Set "time_skip_unspecified": true (with days_elapsed: 0) ONLY for uncounted narrative jumps ("some weeks later", "that winter", "after a long voyage"). Per-edge "day_offset" (default 0) is a signed day offset from the turn\'s END day ONLY when an edge happened earlier (-1 for yesterday or pre-sleep in a sleep turn) or is a future deadline (+N); NEVER copy days_elapsed into day_offset for events happening ON the newly reached day—use 0 or omit day_offset for post-skip current-day facts, and omit for distant multi-year memories. Per-edge "event_time_ref" (default "") is ONLY a stated date ("14 Sun\'s Dusk, 3E 427", "May 7, 2023", "Day 12") or compact relative token using digits ("yesterday", "tomorrow", "-3d", "+2d", "last_week", "last_month", "last_year", "last_friday", "last_weekend"—not spelled-out words like "three days ago"); never invent Gregorian dates in fantasy or undated worlds.';

function computeBatchExtractionCaps({ targetMesId = NaN, batchStartMesId = NaN } = {}) {
    const hasMulti = Number.isFinite(targetMesId)
        && Number.isFinite(batchStartMesId)
        && batchStartMesId >= 0
        && batchStartMesId < targetMesId;
    if (!hasMulti) {
        return {
            isMultiTurnBatch: false,
            maxEdges: MAX_EDGES_PER_TURN,
            maxSupersessions: MAX_SUPERSESSIONS_PER_TURN,
            maxThreadUpdates: MAX_THREAD_UPDATES_PER_TURN,
            recommendedMaxTokens: 1400,
        };
    }
    const spanMessages = Math.max(1, targetMesId - batchStartMesId + 1);
    const approxTurnPairs = Math.max(2, Math.ceil(spanMessages / 2));
    return {
        isMultiTurnBatch: true,
        maxEdges: Math.min(18, MAX_EDGES_PER_TURN + Math.min(8, (approxTurnPairs - 1) * 2)),
        maxSupersessions: Math.min(16, MAX_SUPERSESSIONS_PER_TURN + Math.min(8, (approxTurnPairs - 1) * 2)),
        maxThreadUpdates: Math.min(16, MAX_THREAD_UPDATES_PER_TURN + Math.min(8, (approxTurnPairs - 1) * 2)),
        recommendedMaxTokens: Math.min(3600, 1400 + approxTurnPairs * 450),
    };
}

function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

function toFiniteNumber(value, fallback) {
    if (
        value === null
        || value === undefined
        || typeof value === 'boolean'
        || typeof value === 'object'
        || typeof value === 'symbol'
    ) {
        return fallback;
    }
    if (typeof value === 'string' && value.trim() === '') return fallback;
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function toNonNegativeInt(value, fallback) {
    const num = toFiniteNumber(value, NaN);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.floor(num);
}

function toSafeNonNegativeInt(value, fallback) {
    const parsed = toNonNegativeInt(value, fallback);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, Number.MAX_SAFE_INTEGER);
}

/**
 * Escapes SillyTavern macros, legacy angle-bracket macros, and LLM chat-template
 * control tokens so untrusted chat/entity strings remain passive data in prompts.
 * Exact parity with `core/vault-index.mjs` `escapeStMacros()`.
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

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeStringOnly(value) {
    return typeof value === 'string' ? sanitizeInlineText(value) : '';
}

const FAST_DIRTY_ID_RE = /[\x00-\x1F\x7F\s]/;

function sanitizeFastId(value) {
    if (typeof value !== 'string' || !value) return '';
    return FAST_DIRTY_ID_RE.test(value) ? sanitizeInlineText(value) : value;
}

function hasSubstantiveTurnText(cleanedText) {
    return Boolean(cleanedText) && /[\p{L}\p{N}]/u.test(cleanedText);
}

function truncateSurrogateSafe(text, maxChars) {
    const str = String(text ?? '');
    if (str.length <= maxChars) return str;
    let end = maxChars;
    const prev = str.charCodeAt(end - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) {
        end -= 1;
    }
    return str.slice(0, Math.max(0, end));
}

function stripReasoningBlocks(rawText) {
    let text = String(rawText ?? '');
    text = text.replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/g, '');
    text = text.replace(/<(?:think|thought|thinking|reasoning)>[\s\S]*?(?:<\/(?:think|thought|thinking|reasoning)>|$)/gi, '');
    text = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '');
    return text.replace(/\r\n/g, '\n').trim();
}

function normalizePredicate(rawPredicate) {
    const cleaned = String(rawPredicate ?? '')
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_')
        .replace(/[^\p{L}\p{N}_]+/gu, '')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, MAX_PREDICATE_CHARS);
    return cleaned;
}

function normalizeArcId(rawArcId) {
    const cleaned = String(rawArcId ?? '')
        .normalize('NFC')
        .trim()
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
        .replace(/[^a-z0-9-]+/g, '')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, MAX_ARC_ID_CHARS);
    return cleaned;
}

function dedupeSanitizedNames(names, maxCount = 32) {
    const seen = new Set();
    const out = [];
    for (const raw of (Array.isArray(names) ? names : [])) {
        if (typeof raw !== 'string') continue;
        const clean = truncateSurrogateSafe(sanitizeInlineText(raw), MAX_ENTITY_LABEL_CHARS);
        if (!clean) continue;
        const key = normalizeLookupKey(clean);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
        if (out.length >= maxCount) break;
    }
    return out;
}

function getEdgeId(edge) {
    return sanitizeFastId(edge?.edgeId ?? edge?.edge_id);
}

function getEdgeKind(edge) {
    const raw = edge?.edgeKind ?? edge?.edge_kind;
    if (raw === undefined) return 'event';
    if (typeof raw !== 'string') return 'event';
    return raw.trim().toLowerCase() || 'event';
}

function getThreadStatus(edge) {
    const raw = edge?.threadStatus ?? edge?.thread_status;
    if (raw === undefined) return 'none';
    if (typeof raw !== 'string') return 'none';
    return raw.trim().toLowerCase() || 'none';
}

function getCausedByEdgeId(edge) {
    const id = sanitizeFastId(edge?.causedByEdgeId ?? edge?.caused_by_edge_id);
    return id || null;
}

function hasExplicitValidFromTick(edge) {
    const raw = edge?.validFromTick ?? edge?.valid_from_tick;
    return raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '');
}

function hasExplicitSourceMesId(edge) {
    const raw = edge?.sourceMesId ?? edge?.source_mes_id;
    return raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '');
}

function getValidFromTick(edge) {
    return toFiniteNumber(edge?.validFromTick ?? edge?.valid_from_tick, 0);
}

function getSourceMesId(edge) {
    return toFiniteNumber(edge?.sourceMesId ?? edge?.source_mes_id, 0);
}

function getArcId(edge) {
    const raw = edge?.arcId ?? edge?.arc_id;
    return typeof raw === 'string' ? normalizeArcId(raw) : '';
}

function getSubjectRaw(edge) {
    return sanitizeStringOnly(edge?.subjectRaw ?? edge?.subject_raw ?? edge?.subject);
}

function getObjectRaw(edge) {
    return sanitizeStringOnly(edge?.objectRaw ?? edge?.object_raw ?? edge?.object);
}

function getFactText(edge) {
    return sanitizeStringOnly(edge?.factText ?? edge?.fact_text);
}

function getVisibility(edge) {
    if (!edge || typeof edge !== 'object') return 'secret';
    if (edge.visibility === undefined) return 'public';
    if (typeof edge.visibility !== 'string') return 'secret';
    const vis = sanitizeInlineText(edge.visibility).toLowerCase();
    if (!vis || vis === 'public') return 'public';
    if (vis === 'scene_local' || vis === 'scene-local') return 'scene_local';
    return 'secret';
}

function isHumanAuthoredEdge(edge) {
    const raw = sanitizeInlineText(edge?.origin ?? '').toLowerCase();
    return raw === 'manual' || raw === 'edited';
}

function resolvePublicStoryTimeHint(storyTimeHint, activeEdges = []) {
    const cleanExplicit = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);
    if (cleanExplicit) return cleanExplicit;
    if (!Array.isArray(activeEdges) || activeEdges.length === 0) return '';
    const publicWithTime = activeEdges.filter(edge => {
        if (!edge || typeof edge !== 'object') return false;
        if (getVisibility(edge) !== 'public') return false;
        const label = truncateSurrogateSafe(
            sanitizeInlineText(edge.storyTimeLabel ?? edge.story_time_label),
            MAX_STORY_TIME_LABEL_CHARS,
        );
        return Boolean(label);
    });
    if (publicWithTime.length === 0) return '';
    publicWithTime.sort((a, b) => compareEdgesChronologically(b, a));
    return truncateSurrogateSafe(
        sanitizeInlineText(publicWithTime[0].storyTimeLabel ?? publicWithTime[0].story_time_label),
        MAX_STORY_TIME_LABEL_CHARS,
    );
}

function isUnresolvedThreadEdge(edge) {
    const status = getThreadStatus(edge);
    const kind = getEdgeKind(edge);
    return (
        status === 'open'
        || status === 'progressed'
        || (kind === 'plot_thread' && status !== 'resolved' && status !== 'abandoned')
    );
}

function compareEdgesChronologically(a, b) {
    const tickDiff = getValidFromTick(a) - getValidFromTick(b);
    if (tickDiff !== 0) return tickDiff;
    const mesDiff = getSourceMesId(a) - getSourceMesId(b);
    if (mesDiff !== 0) return mesDiff;
    return getEdgeId(a).localeCompare(getEdgeId(b));
}

const SHORT_HANDLE_BARE_RE = /^(E[1-9]\d*)$/i;
const SHORT_HANDLE_BRACKET_RE = /^\[\s*(E[1-9]\d*)(?:\s*\|\s*id=([^\]]*))?\s*\]$/i;

/**
 * Sanitizes an arbitrary input into a clean plain-object `promptHandleMap`
 * (`{ E1: "<non-empty-id>", ... }`) suitable for JSON HTTP round-tripping.
 */
function sanitizePromptHandleMap(rawMap) {
    const out = {};
    if (!rawMap) return out;
    const entries = rawMap instanceof Map
        ? [...rawMap.entries()]
        : (isPlainObject(rawMap) ? Object.entries(rawMap) : []);
    for (const [rawHandle, rawTargetId] of entries) {
        if (typeof rawHandle !== 'string' || typeof rawTargetId !== 'string') continue;
        const match = SHORT_HANDLE_BARE_RE.exec(rawHandle.trim());
        if (!match) continue;
        const cleanTargetId = sanitizeFastId(rawTargetId.trim());
        if (!cleanTargetId) continue;
        out[match[1].toUpperCase()] = cleanTargetId;
    }
    return out;
}

function selectAndAssignPromptEdgeHandles(activeEdges = [], resolvedTick = 0) {
    const safeActiveEdges = Array.isArray(activeEdges) ? activeEdges.filter(e => e && getEdgeId(e)) : [];
    const activeArcIds = new Set();
    for (const edge of safeActiveEdges) {
        if (isUnresolvedThreadEdge(edge)) {
            const arc = getArcId(edge);
            if (arc) activeArcIds.add(arc);
        }
    }

    const openThreads = safeActiveEdges
        .filter(isUnresolvedThreadEdge)
        .map(edge => ({
            edge,
            salience: computeEffectiveSalience(edge, { currentTick: resolvedTick, activeArcIds }),
        }))
        .sort((a, b) => (b.salience - a.salience) || compareEdgesChronologically(b.edge, a.edge))
        .slice(0, MAX_PROMPT_OPEN_THREADS)
        .map(entry => entry.edge);

    const openThreadIdSet = new Set(openThreads.map(getEdgeId));
    const recentFacts = safeActiveEdges
        .filter(e => !openThreadIdSet.has(getEdgeId(e)))
        .map(edge => ({
            edge,
            salience: computeEffectiveSalience(edge, { currentTick: resolvedTick, activeArcIds }),
        }))
        .sort((a, b) => (b.salience - a.salience) || compareEdgesChronologically(b.edge, a.edge))
        .slice(0, MAX_PROMPT_ACTIVE_FACTS)
        .map(entry => entry.edge);

    const handleRecord = Object.create(null);
    const handleByEdgeId = new Map();
    let nextHandleNum = 1;
    for (const edge of [...openThreads, ...recentFacts]) {
        const id = getEdgeId(edge);
        if (!id || handleByEdgeId.has(id)) continue;
        const handle = `E${nextHandleNum++}`;
        handleRecord[handle] = id;
        handleByEdgeId.set(id, handle);
    }

    return {
        openThreads,
        recentFacts,
        promptHandleMap: { ...handleRecord },
        handleByEdgeId,
    };
}

function resolvePromptHandleRef(rawRef, handleToEdgeId) {
    if (typeof rawRef !== 'string' || !rawRef || !handleToEdgeId || handleToEdgeId.size === 0) {
        return null;
    }
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    const bareMatch = SHORT_HANDLE_BARE_RE.exec(trimmed);
    if (bareMatch) {
        const upper = bareMatch[1].toUpperCase();
        return handleToEdgeId.get(upper) ?? null;
    }
    const bracketMatch = SHORT_HANDLE_BRACKET_RE.exec(trimmed);
    if (bracketMatch) {
        const upper = bracketMatch[1].toUpperCase();
        const mappedId = handleToEdgeId.get(upper) ?? null;
        if (!mappedId) return null;
        if (bracketMatch[2] !== undefined) {
            const explicitId = sanitizeFastId(bracketMatch[2].trim());
            if (!explicitId || explicitId !== mappedId) return null;
        }
        return mappedId;
    }
    return null;
}

function deriveDeterministicEdgeId({ branchId, mesId, swipeId, contentSha256, index, tempId = '' }) {
    const seed = `rv-edge-v2|${branchId}|${mesId}|${swipeId}|${contentSha256}|${index}|${tempId}`;
    const bytes = createHash('sha256').update(seed, 'utf8').digest().subarray(0, 16);
    // Format as RFC 4122 deterministic v5-style UUID
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const SENSITIVE_QUERY_PARAM_RE = /(?:api[-_]?key|key|token|auth|secret|password|passwd|pwd|sig|signature|credential|bearer|session)/i;

function redactApiKey(rawMessage, rawApiKey = '', extraSecrets = []) {
    let msg = sanitizeInlineText(rawMessage);
    const secrets = [];
    if (typeof rawApiKey === 'string' && rawApiKey) {
        secrets.push(rawApiKey);
    }
    if (Array.isArray(extraSecrets)) {
        for (const s of extraSecrets) {
            if (typeof s === 'string' && s) {
                secrets.push(s);
            }
        }
    }
    // Sort longer secrets first so full query strings / tokens redact cleanly before substrings.
    secrets.sort((a, b) => b.length - a.length);
    for (const secret of secrets) {
        const trimmed = secret.trim();
        if (secret && secret !== 'not-needed') {
            msg = msg.split(secret).join('[REDACTED]');
        }
        if (trimmed && trimmed !== 'not-needed') {
            if (trimmed !== secret) {
                msg = msg.split(trimmed).join('[REDACTED]');
            }
            if (trimmed.length >= 3) {
                const encoded = encodeURIComponent(trimmed);
                if (encoded && encoded !== trimmed) {
                    msg = msg.split(encoded).join('[REDACTED]');
                }
            }
        }
    }
    msg = msg
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1?[REDACTED]')
        .replace(
            /([?&][A-Za-z0-9_.-]*?(?:api[-_]?key|key|token|auth|secret|password|passwd|pwd|sig|signature|credential|bearer|session)[A-Za-z0-9_.-]*=)[^&\s"'<>#]+/gi,
            '$1[REDACTED]',
        )
        .replace(
            /\b((?:api[-_]?key|apikey|access[-_]?token|auth[-_]?token|client[-_]?secret|secret[-_]?key)\s*[:=]\s*)[^\s,"'&<>]+/gi,
            '$1[REDACTED]',
        )
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/Basic\s+\S+/gi, 'Basic [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
        .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
    return msg.slice(0, 240);
}

async function readResponseTextCapped(resp, maxBytes, {
    signal = undefined,
    timeoutSignal = undefined,
    abortBody = null,
    truncateOnOverflow = false,
} = {}) {
    const contentLengthHeader = resp.headers?.get?.('content-length');
    if (!truncateOnOverflow && contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            if (typeof abortBody === 'function') abortBody();
            try {
                await resp.body?.cancel?.();
            } catch {
                // Ignore cancel errors on oversized response.
            }
            const err = new Error(`Episodic extractor LLM response exceeded maximum size (${maxBytes} bytes).`);
            err.statusCode = 413;
            err.code = 'RESPONSE_TOO_LARGE';
            throw err;
        }
    }

    if (!resp.body || typeof resp.body.getReader !== 'function') {
        const text = await resp.text();
        const byteLen = Buffer.byteLength(text, 'utf8');
        if (byteLen > maxBytes) {
            if (truncateOnOverflow) {
                return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
            }
            const err = new Error(`Episodic extractor LLM response exceeded maximum size (${maxBytes} bytes).`);
            err.statusCode = 413;
            err.code = 'RESPONSE_TOO_LARGE';
            throw err;
        }
        return text;
    }

    const reader = resp.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
        while (true) {
            if (signal?.aborted) {
                const abortErr = new Error('Episodic extractor request aborted by caller.');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            if (timeoutSignal?.aborted) {
                const timeoutErr = new Error('Episodic extractor request timed out while reading response.');
                timeoutErr.statusCode = 504;
                throw timeoutErr;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            const buf = value instanceof Uint8Array ? value : Buffer.from(value);
            if (totalBytes + buf.byteLength > maxBytes) {
                const remaining = Math.max(0, maxBytes - totalBytes);
                if (truncateOnOverflow && remaining > 0) {
                    chunks.push(buf.subarray(0, remaining));
                    totalBytes += remaining;
                }
                if (typeof abortBody === 'function') abortBody();
                try {
                    await reader.cancel();
                } catch {
                    // Ignore cancel errors after abort.
                }
                if (truncateOnOverflow) {
                    break;
                }
                const err = new Error(`Episodic extractor LLM response exceeded maximum size (${maxBytes} bytes).`);
                err.statusCode = 413;
                err.code = 'RESPONSE_TOO_LARGE';
                throw err;
            }
            chunks.push(buf);
            totalBytes += buf.byteLength;
        }
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // Lock may already be released.
        }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function findBalancedJsonSpanLocal(text, startIdx, scanBudget = null) {
    const stack = [];
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < text.length; i++) {
        if (scanBudget !== null) {
            if (scanBudget.remaining <= 0) return -1;
            scanBudget.remaining -= 1;
        }
        const ch = text[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{' || ch === '[') {
            stack.push(ch === '{' ? '}' : ']');
        } else if (ch === '}' || ch === ']') {
            if (stack.length === 0 || stack[stack.length - 1] !== ch) {
                return -1;
            }
            stack.pop();
            if (stack.length === 0) {
                return i;
            }
        }
    }
    return -1;
}

const DANGEROUS_SCHEMA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeSchemaKeyName(key) {
    return String(key ?? '')
        .trim()
        .replace(/\s*_\s*/g, '_')
        .replace(/\s+/g, '_')
        .replace(/_+/g, '_');
}

function normalizeSchemaObjectKeys(obj) {
    if (!isPlainObject(obj)) return obj;
    const keys = Object.keys(obj);
    if (!keys.some(k => /[\s]|__/.test(k))) return obj;
    const out = {};
    for (const k of keys) {
        if (DANGEROUS_SCHEMA_KEYS.has(k)) continue;
        out[k] = obj[k];
    }
    for (const k of keys) {
        if (DANGEROUS_SCHEMA_KEYS.has(k) || !/[\s]|__/.test(k)) continue;
        const compact = normalizeSchemaKeyName(k);
        if (compact && !DANGEROUS_SCHEMA_KEYS.has(compact) && !Object.prototype.hasOwnProperty.call(out, compact)) {
            out[compact] = obj[k];
        }
    }
    return out;
}

function normalizeEnumToken(raw) {
    return sanitizeInlineText(raw)
        .toLowerCase()
        .replace(/\s*[_-]\s*/g, '_')
        .replace(/\s+/g, '_');
}

function normalizeFactDedupKey(text) {
    return sanitizeInlineText(text)
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/[.!]+$/g, '')
        .trim();
}

/**
 * Conservatively repairs unambiguous LLM JSON syntax glitches:
 *   1) Invalid non-JSON Markdown escapes inside strings (e.g. `\_` in `"new\_6"`, `\*`, `\'`)
 *   2) Trailing commas before `}` or `]` (outside strings)
 *   3) Duplicate colons (`"k": : "v"`, outside strings)
 *   4) 1–2 stray unquoted identifier tokens immediately between `:` and `"`, `{`, or `[`
 *      (e.g. `"fact_text": a "Adventurer told..."`, `"temp_id": a"new_4"`, outside strings)
 * Never fabricates missing closing braces/quotes or alters valid JSON escape sequences.
 */
function repairMinorJsonSyntaxGlitches(text) {
    const src = String(text ?? '');
    if (!src) return { text: src, repaired: false };

    let out = '';
    let inString = false;
    let escaped = false;
    let repaired = false;
    const len = src.length;

    const isWs = c => c === ' ' || c === '\t' || c === '\r' || c === '\n';
    const isIdentStart = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
    const isIdentPart = c => isIdentStart(c) || (c >= '0' && c <= '9') || c === '-';
    const isValidJsonEscape = c => c === '"' || c === '\\' || c === '/' || c === 'b'
        || c === 'f' || c === 'n' || c === 'r' || c === 't' || c === 'u';

    for (let i = 0; i < len; i++) {
        const ch = src[i];
        if (inString) {
            if (escaped) {
                out += ch;
                escaped = false;
            } else if (ch === '\\') {
                if (i + 1 < len && !isValidJsonEscape(src[i + 1])) {
                    // Drop stray Markdown backslash escape (e.g. `\_` -> `_`) while keeping valid JSON escapes intact.
                    repaired = true;
                    continue;
                }
                out += ch;
                escaped = true;
            } else {
                out += ch;
                if (ch === '"') {
                    inString = false;
                }
            }
            continue;
        }

        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }

        if (ch === ',') {
            let j = i + 1;
            while (j < len && isWs(src[j])) j++;
            if (j < len && (src[j] === '}' || src[j] === ']')) {
                repaired = true;
                continue;
            }
            out += ch;
            continue;
        }

        if (ch === ':') {
            out += ':';
            let j = i + 1;
            while (j < len && isWs(src[j])) j++;

            let skippedDupColon = false;
            if (j < len && src[j] === ':') {
                while (j < len && (src[j] === ':' || isWs(src[j]))) j++;
                repaired = true;
                skippedDupColon = true;
            }

            let k = j;
            let tokenCount = 0;
            while (k < len && tokenCount < 2 && isIdentStart(src[k])) {
                const tokStart = k;
                while (k < len && isIdentPart(src[k]) && (k - tokStart) < 32) k++;
                if (k < len && isIdentPart(src[k])) {
                    tokenCount = 0;
                    break;
                }
                const tok = src.slice(tokStart, k);
                // Never strip valid JSON literals (`true`, `false`, `null`) as stray unquoted prefixes.
                if (tok === 'true' || tok === 'false' || tok === 'null') {
                    tokenCount = 0;
                    break;
                }
                tokenCount += 1;
                while (k < len && isWs(src[k])) k++;
                if (k < len && (src[k] === '"' || src[k] === '{' || src[k] === '[')) {
                    repaired = true;
                    out += ' ';
                    i = k - 1;
                    tokenCount = -1;
                    break;
                }
            }
            if (tokenCount === -1) {
                continue;
            }
            if (skippedDupColon) {
                out += ' ';
                i = j - 1;
            }
            continue;
        }

        out += ch;
    }

    return { text: out, repaired };
}

function parseJsonWithConservativeRepair(candidate) {
    try {
        return { ok: true, value: JSON.parse(candidate), repaired: false };
    } catch {
        const { text: fixed, repaired } = repairMinorJsonSyntaxGlitches(candidate);
        if (!repaired) {
            return { ok: false };
        }
        try {
            return { ok: true, value: JSON.parse(fixed), repaired: true };
        } catch {
            return { ok: false };
        }
    }
}

function hasRecognizedDeltaKey(obj) {
    if (!isPlainObject(obj)) return false;
    let hasSharedKey = false;
    let hasEdgeOnlyKey = false;
    for (const k of Object.keys(obj)) {
        const norm = normalizeSchemaKeyName(k);
        if (ROOT_ONLY_DELTA_KEYS.has(k) || ROOT_ONLY_DELTA_KEYS.has(norm)) {
            return true;
        }
        if (EDGE_SHARED_DELTA_KEYS.has(k) || EDGE_SHARED_DELTA_KEYS.has(norm)) {
            hasSharedKey = true;
        }
        if (EDGE_ONLY_KEYS.has(k) || EDGE_ONLY_KEYS.has(norm)) {
            hasEdgeOnlyKey = true;
        }
    }
    // Never promote an inner edge object (`{subject, fact_text, scene_location}`) as a root delta.
    return hasSharedKey && !hasEdgeOnlyKey;
}

function allocateBoundedUniqueTempId(rawTemp, itemIdx, seenTempIds) {
    let suffix = `_d${itemIdx + 1}`;
    let counter = 2;
    let candidate = `${truncateSurrogateSafe(rawTemp, Math.max(1, MAX_TEMP_ID_CHARS - suffix.length))}${suffix}`;
    while (seenTempIds.has(candidate)) {
        suffix = `_d${itemIdx + 1}_${counter++}`;
        candidate = `${truncateSurrogateSafe(rawTemp, Math.max(1, MAX_TEMP_ID_CHARS - suffix.length))}${suffix}`;
    }
    return candidate;
}

function mergeDeltaObjects(deltaList) {
    const merged = {
        story_time_label: '',
        days_elapsed: 0,
        time_skip_unspecified: false,
        scene_location: '',
        present_characters: [],
        new_edges: [],
        supersede_edges: [],
        thread_updates: [],
    };
    const seenTempIds = new Set();
    const remapTrimmedRef = (ref, map) => {
        if (typeof ref !== 'string') return ref;
        const clean = sanitizeStringOnly(ref);
        return (clean && map.has(clean)) ? map.get(clean) : ref;
    };

    for (let itemIdx = 0; itemIdx < deltaList.length; itemIdx++) {
        const rawItem = deltaList[itemIdx];
        if (!isPlainObject(rawItem)) continue;
        const item = normalizeSchemaObjectKeys(rawItem);
        const stl = sanitizeStringOnly(item.story_time_label ?? item.storyTimeLabel);
        if (stl) merged.story_time_label = stl;
        const loc = sanitizeStringOnly(item.scene_location ?? item.sceneLocation);
        if (loc) merged.scene_location = loc;
        const rawDays = item.days_elapsed ?? item.daysElapsed;
        const numDays = toFiniteNumber(rawDays, 0);
        const itemUnspecified = item.time_skip_unspecified === true || item.timeSkipUnspecified === true;
        if (itemUnspecified) {
            merged.time_skip_unspecified = true;
            merged.days_elapsed = 0;
        } else if (numDays > 0) {
            // Later counted day advance supersedes an earlier unspecified skip flag so
            // sanitizeClockTransition does not discard the counted advance (L3).
            merged.time_skip_unspecified = false;
            merged.days_elapsed += Math.floor(numDays);
        }
        const present = Array.isArray(item.present_characters)
            ? item.present_characters
            : (Array.isArray(item.presentCharacters) ? item.presentCharacters : []);
        if (present.length > 0) merged.present_characters.push(...present);

        // Two-pass temp_id remapping per delta item (H2):
        // Pass 1 allocates bounded <=64-char unique IDs for colliding temp_ids so forward
        // `caused_by`, `edge_id`, and all `supersede_edges`/`thread_updates` aliases remap accurately.
        const localTempRemap = new Map();
        const edges = Array.isArray(item.new_edges)
            ? item.new_edges
            : (Array.isArray(item.edges) ? item.edges : []);
        const preparedEdges = [];
        for (const rawEdge of edges) {
            if (!isPlainObject(rawEdge)) {
                preparedEdges.push(rawEdge);
                continue;
            }
            const cloned = { ...normalizeSchemaObjectKeys(rawEdge) };
            if (stl && !sanitizeStringOnly(cloned.story_time_label ?? cloned.storyTimeLabel)) {
                cloned.story_time_label = stl;
            }
            if (loc && !sanitizeStringOnly(cloned.scene_location ?? cloned.sceneLocation)) {
                cloned.scene_location = loc;
            }
            const rawTemp = truncateSurrogateSafe(
                sanitizeStringOnly(cloned.temp_id ?? cloned.tempId),
                MAX_TEMP_ID_CHARS,
            );
            if (rawTemp) {
                if (seenTempIds.has(rawTemp)) {
                    const uniqueTemp = allocateBoundedUniqueTempId(rawTemp, itemIdx, seenTempIds);
                    localTempRemap.set(rawTemp, uniqueTemp);
                    const untruncatedTemp = sanitizeStringOnly(cloned.temp_id ?? cloned.tempId);
                    if (untruncatedTemp && untruncatedTemp !== rawTemp) {
                        localTempRemap.set(untruncatedTemp, uniqueTemp);
                    }
                    seenTempIds.add(uniqueTemp);
                    cloned.temp_id = uniqueTemp;
                    delete cloned.tempId;
                } else {
                    seenTempIds.add(rawTemp);
                }
            }
            preparedEdges.push(cloned);
        }

        // Pass 2 rewrites trimmed references across new_edges, supersede_edges, and thread_updates.
        for (const edge of preparedEdges) {
            if (isPlainObject(edge) && localTempRemap.size > 0) {
                if (typeof edge.caused_by === 'string') edge.caused_by = remapTrimmedRef(edge.caused_by, localTempRemap);
                if (typeof edge.causedBy === 'string') edge.causedBy = remapTrimmedRef(edge.causedBy, localTempRemap);
                if (typeof edge.caused_by_edge_id === 'string') edge.caused_by_edge_id = remapTrimmedRef(edge.caused_by_edge_id, localTempRemap);
                if (typeof edge.causedByEdgeId === 'string') edge.causedByEdgeId = remapTrimmedRef(edge.causedByEdgeId, localTempRemap);
            }
            merged.new_edges.push(edge);
        }

        const sup = Array.isArray(item.supersede_edges)
            ? item.supersede_edges
            : (Array.isArray(item.supersessions) ? item.supersessions : []);
        for (const rawSup of sup) {
            if (typeof rawSup === 'string') {
                merged.supersede_edges.push(localTempRemap.size > 0 ? remapTrimmedRef(rawSup, localTempRemap) : rawSup);
                continue;
            }
            if (!isPlainObject(rawSup)) {
                merged.supersede_edges.push(rawSup);
                continue;
            }
            const cloned = { ...normalizeSchemaObjectKeys(rawSup) };
            if (localTempRemap.size > 0) {
                if (typeof cloned.edge_id === 'string') cloned.edge_id = remapTrimmedRef(cloned.edge_id, localTempRemap);
                if (typeof cloned.edgeId === 'string') cloned.edgeId = remapTrimmedRef(cloned.edgeId, localTempRemap);
                if (typeof cloned.superseded_edge_id === 'string') cloned.superseded_edge_id = remapTrimmedRef(cloned.superseded_edge_id, localTempRemap);
                if (typeof cloned.supersededEdgeId === 'string') cloned.supersededEdgeId = remapTrimmedRef(cloned.supersededEdgeId, localTempRemap);
                if (typeof cloned.superseded_by === 'string') cloned.superseded_by = remapTrimmedRef(cloned.superseded_by, localTempRemap);
                if (typeof cloned.supersededBy === 'string') cloned.supersededBy = remapTrimmedRef(cloned.supersededBy, localTempRemap);
                if (typeof cloned.superseding_edge_id === 'string') cloned.superseding_edge_id = remapTrimmedRef(cloned.superseding_edge_id, localTempRemap);
                if (typeof cloned.supersedingEdgeId === 'string') cloned.supersedingEdgeId = remapTrimmedRef(cloned.supersedingEdgeId, localTempRemap);
            }
            merged.supersede_edges.push(cloned);
        }

        const threads = Array.isArray(item.thread_updates)
            ? item.thread_updates
            : (Array.isArray(item.threadUpdates) ? item.threadUpdates : []);
        for (const rawThread of threads) {
            if (!isPlainObject(rawThread)) {
                merged.thread_updates.push(rawThread);
                continue;
            }
            const cloned = { ...normalizeSchemaObjectKeys(rawThread) };
            if (localTempRemap.size > 0) {
                if (typeof cloned.edge_id === 'string') cloned.edge_id = remapTrimmedRef(cloned.edge_id, localTempRemap);
                if (typeof cloned.edgeId === 'string') cloned.edgeId = remapTrimmedRef(cloned.edgeId, localTempRemap);
                if (typeof cloned.caused_by === 'string') cloned.caused_by = remapTrimmedRef(cloned.caused_by, localTempRemap);
                if (typeof cloned.causedBy === 'string') cloned.causedBy = remapTrimmedRef(cloned.causedBy, localTempRemap);
                if (typeof cloned.caused_by_edge_id === 'string') cloned.caused_by_edge_id = remapTrimmedRef(cloned.caused_by_edge_id, localTempRemap);
                if (typeof cloned.causedByEdgeId === 'string') cloned.causedByEdgeId = remapTrimmedRef(cloned.causedByEdgeId, localTempRemap);
            }
            merged.thread_updates.push(cloned);
        }
    }
    return merged;
}

/**
 * Coerces a JSON array of per-turn delta objects (commonly emitted by LLMs on multi-turn
 * backfill batches) into a single canonical delta object, while strictly rejecting bare
 * edge arrays (`[{"subject": "...", "fact_text": "..."}]`) or non-object arrays.
 */
function coerceDeltaObjectArray(arr) {
    if (!Array.isArray(arr) || arr.length === 0) return null;
    let recognizedCount = 0;
    for (const elem of arr) {
        if (!isPlainObject(elem)) return null;
        const keys = Object.keys(elem);
        if (keys.length === 0) continue;
        if (!hasRecognizedDeltaKey(elem)) {
            return null;
        }
        recognizedCount += 1;
    }
    if (recognizedCount === 0) return null;
    return arr.length === 1 ? normalizeSchemaObjectKeys(arr[0]) : mergeDeltaObjects(arr);
}

function describeNonObjectJsonRootError(val) {
    if (val === null) return 'Extraction reply JSON root must be a JSON object (got null).';
    if (Array.isArray(val)) {
        if (val.length === 0) {
            return 'Extraction reply JSON root must be a JSON object (got empty array).';
        }
        const first = val[0];
        if (isPlainObject(first)) {
            const keys = Object.keys(first)
                .map(k => sanitizeInlineText(k).slice(0, 32))
                .filter(Boolean)
                .slice(0, 5);
            const keyHint = keys.length > 0 ? ` with keys: ${keys.join(', ')}` : '';
            return `Extraction reply JSON root must be a JSON object (got array of ${val.length} item${val.length === 1 ? '' : 's'}${keyHint}).`;
        }
        return `Extraction reply JSON root must be a JSON object (got array of ${val.length} ${typeof first} item${val.length === 1 ? '' : 's'}).`;
    }
    return `Extraction reply JSON root must be a JSON object (got ${typeof val}).`;
}

function coerceParsedDeltaValue(value) {
    if (isPlainObject(value)) {
        return { ok: true, value, warnings: [] };
    }
    if (typeof value === 'string') {
        const innerTrimmed = value.trim();
        if (innerTrimmed.startsWith('{') || innerTrimmed.startsWith('[')) {
            try {
                const inner = JSON.parse(innerTrimmed);
                if (isPlainObject(inner) && (Object.keys(inner).length === 0 || hasRecognizedDeltaKey(inner))) {
                    return {
                        ok: true,
                        value: inner,
                        warnings: ['Unwrapped double-encoded JSON string extraction reply.'],
                    };
                }
                const mergedInner = coerceDeltaObjectArray(inner);
                if (mergedInner) {
                    return {
                        ok: true,
                        value: mergedInner,
                        warnings: ['Unwrapped double-encoded JSON array of delta objects into a single extraction delta object.'],
                    };
                }
            } catch {
                // Fall through to non-object rejection.
            }
        }
        return { ok: false, nonObjectValue: value };
    }
    if (Array.isArray(value)) {
        if (value.length === 0) {
            return {
                ok: true,
                value: { new_edges: [], supersede_edges: [], thread_updates: [] },
                warnings: ['Coerced empty root JSON array [] into an empty extraction delta object.'],
            };
        }
        const merged = coerceDeltaObjectArray(value);
        if (merged) {
            return {
                ok: true,
                value: merged,
                warnings: [
                    value.length === 1
                        ? 'Unwrapped single-element JSON array containing a delta object.'
                        : `Merged array of ${value.length} delta objects into a single extraction delta object.`,
                ],
            };
        }
        return { ok: false, nonObjectValue: value };
    }
    return { ok: false, nonObjectValue: value };
}

function tryExtractDeltaObjectFromSegment(segment) {
    const trimmed = String(segment ?? '').trim();
    if (!trimmed) return { ok: false, malformed: true };

    // 1. Fast path: whole segment is valid JSON (or conservatively repairable JSON root).
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const wholeAttempt = parseJsonWithConservativeRepair(trimmed);
        if (wholeAttempt.ok) {
            const coerced = coerceParsedDeltaValue(wholeAttempt.value);
            if (coerced.ok && wholeAttempt.repaired) {
                return {
                    ...coerced,
                    warnings: [
                        'Repaired minor JSON syntax glitch in extraction reply.',
                        ...(Array.isArray(coerced.warnings) ? coerced.warnings : []),
                    ],
                };
            }
            return coerced;
        }
    } else {
        try {
            const whole = JSON.parse(trimmed);
            return coerceParsedDeltaValue(whole);
        } catch {
            // Fall through to balanced span scan for prose-wrapped replies.
        }
    }

    // 2. Prose-wrapped reply: scan top-level balanced JSON spans, skipping over valid
    // non-delta arrays (e.g. `[1]` citations or `[{"subject":"Vane"}]` bare lists) AND
    // malformed outer JSON objects (`{"new_edges": ...`) without ever descending inside
    // them to scavenge child objects like `{"holder": ...}` into a fake empty-delta 200.
    const recognizedObjects = [];
    const seenRecognizedSerialized = new Set();
    const repairWarnings = [];
    let fallbackEmptyObject = null;
    let firstNonObject = undefined;
    let sawNonObject = false;
    let sawMalformedJsonObject = false;
    let sawTruncatedJsonObject = false;
    let sawCandidate = false;
    let steps = 0;
    const scanBudget = { remaining: Math.max(4096, trimmed.length * 2) };

    for (let i = 0; i < trimmed.length && steps < 4096 && scanBudget.remaining > 0; i++) {
        const ch = trimmed[i];
        if (ch !== '{' && ch !== '[') continue;
        sawCandidate = true;
        steps += 1;
        const end = findBalancedJsonSpanLocal(trimmed, i, scanBudget);
        if (end <= i) {
            if (
                (ch === '{' && /^\{\s*"[^"\r\n]+"\s*:/.test(trimmed.slice(i, i + 160)))
                || (ch === '[' && /^\[\s*\{\s*"[^"\r\n]+"\s*:/.test(trimmed.slice(i, i + 160)))
            ) {
                // Unclosed outer JSON object/delta array (H1): abort scanning immediately so we never descend
                // into a truncated root object and promote an inner child edge as a complete delta.
                sawMalformedJsonObject = true;
                sawTruncatedJsonObject = true;
                break;
            }
            continue;
        }

        const candidate = trimmed.slice(i, end + 1);
        const attempt = parseJsonWithConservativeRepair(candidate);
        if (!attempt.ok) {
            if (
                (ch === '{' && /^\{\s*"[^"\r\n]+"\s*:/.test(candidate))
                || (ch === '[' && /^\[\s*\{\s*"[^"\r\n]+"\s*:/.test(candidate))
            ) {
                // Broken outer JSON object/delta array: skip past its balanced span so inner child objects
                // (`{"holder": ...}`, `{"subject": ...}`) can never be misread as an empty root delta.
                sawMalformedJsonObject = true;
                i = end;
            }
            continue;
        }

        const parsedCandidate = attempt.value;
        if (isPlainObject(parsedCandidate)) {
            if (hasRecognizedDeltaKey(parsedCandidate)) {
                const normCandidate = normalizeSchemaObjectKeys(parsedCandidate);
                const sig = JSON.stringify(normCandidate);
                if (!seenRecognizedSerialized.has(sig)) {
                    seenRecognizedSerialized.add(sig);
                    recognizedObjects.push(normCandidate);
                }
                if (attempt.repaired && repairWarnings.length === 0) {
                    repairWarnings.push('Repaired minor JSON syntax glitch in extraction reply.');
                }
            } else if (Object.keys(parsedCandidate).length === 0 && !fallbackEmptyObject) {
                fallbackEmptyObject = parsedCandidate;
            }
            i = end;
            continue;
        }

        if (Array.isArray(parsedCandidate)) {
            const merged = coerceDeltaObjectArray(parsedCandidate);
            if (merged) {
                const sig = JSON.stringify(merged);
                if (!seenRecognizedSerialized.has(sig)) {
                    seenRecognizedSerialized.add(sig);
                    recognizedObjects.push(merged);
                }
                if (attempt.repaired && repairWarnings.length === 0) {
                    repairWarnings.push('Repaired minor JSON syntax glitch in extraction reply.');
                }
            } else if (!sawNonObject) {
                sawNonObject = true;
                firstNonObject = parsedCandidate;
            }
            // Skip past valid JSON arrays so we never pluck bare edge objects out of `[{"subject":"Vane"}]`.
            i = end;
            continue;
        }

        if (!sawNonObject) {
            sawNonObject = true;
            firstNonObject = parsedCandidate;
        }
        i = end;
    }

    // Fail closed whenever any root JSON object was truncated or malformed (H1), so partial
    // multi-block NDJSON replies never silently drop trailing turns and commit incomplete batches.
    if (sawMalformedJsonObject) {
        return {
            ok: false,
            malformed: true,
            malformedObject: true,
            sawCandidate: true,
            truncatedJson: sawTruncatedJsonObject,
        };
    }
    if (recognizedObjects.length === 1) {
        return { ok: true, value: recognizedObjects[0], warnings: repairWarnings };
    }
    if (recognizedObjects.length > 1) {
        return {
            ok: true,
            value: mergeDeltaObjects(recognizedObjects),
            warnings: [
                ...repairWarnings,
                `Merged ${recognizedObjects.length} top-level JSON delta objects from extraction reply.`,
            ],
        };
    }
    if (fallbackEmptyObject) {
        return { ok: true, value: fallbackEmptyObject, warnings: repairWarnings };
    }
    if (sawNonObject) {
        if (Array.isArray(firstNonObject) && firstNonObject.length === 0) {
            return {
                ok: true,
                value: { new_edges: [], supersede_edges: [], thread_updates: [] },
                warnings: ['Coerced empty JSON array [] into an empty extraction delta object.'],
            };
        }
        return { ok: false, nonObjectValue: firstNonObject };
    }
    return { ok: false, malformed: true, malformedObject: false, sawCandidate };
}

function hasUnclosedReasoningTagOutsideJson(text) {
    const src = String(text ?? '');
    if (!/<(?:\|channel>thought\b|(?:think|thought|thinking|reasoning)>)/i.test(src)) {
        return false;
    }
    let inString = false;
    let escaped = false;
    let depth = 0;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"' && depth > 0) {
            inString = true;
            continue;
        }
        if (ch === '{' || ch === '[') {
            depth += 1;
            continue;
        }
        if (ch === '}' || ch === ']') {
            if (depth > 0) depth -= 1;
            continue;
        }
        if (ch === '<' && depth === 0) {
            const slice = src.slice(i, i + 20);
            if (/^<(?:\|channel>thought\b|(?:think|thought|thinking|reasoning)>)/i.test(slice)) {
                return true;
            }
        }
    }
    return false;
}

function stripPairedThoughtBlocksForExtraction(rawText) {
    let text = String(rawText ?? '');
    text = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '');
    text = text.replace(/<(?:think|thought|thinking|reasoning)>[\s\S]*?<\/(?:think|thought|thinking|reasoning)>/gi, '');
    return text.trim();
}

function assertValidLedger(ledger) {
    if (
        !ledger
        || typeof ledger !== 'object'
        || typeof ledger.getActiveEdges !== 'function'
        || typeof ledger.hasExtractionLog !== 'function'
        || typeof ledger.recordTurnDelta !== 'function'
    ) {
        const err = new Error('A valid EpisodicLedger implementation (getActiveEdges, hasExtractionLog, recordTurnDelta) is required.');
        err.statusCode = 400;
        throw err;
    }
}

/**
 * Pure Stage 1: Builds the 6-turn extraction window, idempotency hash, and epistemic-safe prompts.
 * Strips reasoning blocks (`<think>`, `<|channel>thought`) and NEVER mutates `chatMessages`.
 */
export function prepareEpisodicExtraction({
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    windowSize = DEFAULT_EXTRACTION_WINDOW,
    activeCharacter = '',
    presentCharacters = [],
    knownEntities = [],
    activeEdges = [],
    storyTimeHint = '',
    currentClock = null,
    currentTick = null,
    clearTurn = false,
} = {}) {
    const messages = Array.isArray(chatMessages) ? chatMessages : [];
    const clampedWindow = clamp(
        Math.floor(toFiniteNumber(windowSize, DEFAULT_EXTRACTION_WINDOW)),
        MIN_EXTRACTION_WINDOW,
        MAX_EXTRACTION_WINDOW,
    );

    const rawTargetMesId = (targetMesId === null || targetMesId === undefined)
        ? messages.length - 1
        : Math.floor(toFiniteNumber(targetMesId, -1));

    const targetMsg = (rawTargetMesId >= 0 && rawTargetMesId < messages.length)
        ? messages[rawTargetMesId]
        : null;

    const hasExplicitTargetSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
    const parsedExplicitSwipe = hasExplicitTargetSwipe ? toSafeNonNegativeInt(targetSwipeId, -1) : null;
    const resolvedTargetSwipeId = hasExplicitTargetSwipe
        ? (parsedExplicitSwipe >= 0 ? parsedExplicitSwipe : -1)
        : toSafeNonNegativeInt(targetMsg?.swipe_id, 0);

    const resolvedTick = (currentTick !== null && currentTick !== undefined)
        ? toSafeNonNegativeInt(currentTick, Math.max(0, rawTargetMesId))
        : Math.max(0, rawTargetMesId);

    const cleanActiveChar = truncateSurrogateSafe(sanitizeInlineText(activeCharacter), MAX_ENTITY_LABEL_CHARS);
    const cleanPresent = dedupeSanitizedNames(presentCharacters, 32);
    const cleanKnownEntities = dedupeSanitizedNames(knownEntities, MAX_PROMPT_KNOWN_ENTITIES);
    const cleanStoryTimeHint = resolvePublicStoryTimeHint(storyTimeHint, activeEdges);
    const normalizedClock = normalizeNarrativeClock(currentClock);

    const buildSkippedResult = skipReason => {
        const hashPayload = JSON.stringify({
            targetMesId: rawTargetMesId,
            targetSwipeId: resolvedTargetSwipeId,
            skippable: true,
            skipReason,
            rawText: typeof targetMsg?.mes === 'string' ? targetMsg.mes : '',
        });
        const contentSha256 = createHash('sha256').update(hashPayload, 'utf8').digest('hex');
        return {
            targetMesId: rawTargetMesId,
            targetSwipeId: resolvedTargetSwipeId,
            batchStartMesId: rawTargetMesId,
            currentTick: resolvedTick,
            storyTimeHint: cleanStoryTimeHint,
            currentClock: normalizedClock,
            contentSha256,
            windowMessages: [],
            promptHandleMap: {},
            systemPrompt: EPISODIC_EXTRACT_SYSTEM_PROMPT,
            userPrompt: '',
            skippable: true,
            skipReason,
        };
    };

    if (!targetMsg || typeof targetMsg !== 'object') {
        return buildSkippedResult('missing_target_message');
    }

    if (hasExplicitTargetSwipe && parsedExplicitSwipe < 0) {
        return buildSkippedResult('invalid_target_swipe_id');
    }

    if (clearTurn === true) {
        return buildSkippedResult('cleared_turn');
    }

    if (targetMsg.is_system === true) {
        return buildSkippedResult('system_message');
    }

    const msgActiveSwipeId = toSafeNonNegativeInt(targetMsg.swipe_id, 0);
    const requestsDifferentSwipe = hasExplicitTargetSwipe && resolvedTargetSwipeId !== msgActiveSwipeId;
    const hasTargetSwipeEntry = Array.isArray(targetMsg.swipes)
        && typeof targetMsg.swipes[resolvedTargetSwipeId] === 'string';
    if (requestsDifferentSwipe && !hasTargetSwipeEntry) {
        return buildSkippedResult('invalid_target_swipe_id');
    }

    const rawTargetText = requestsDifferentSwipe
        ? targetMsg.swipes[resolvedTargetSwipeId]
        : (typeof targetMsg.mes === 'string'
            ? targetMsg.mes
            : (hasTargetSwipeEntry ? targetMsg.swipes[resolvedTargetSwipeId] : ''));
    const cleanedTargetText = stripReasoningBlocks(rawTargetText);
    if (!hasSubstantiveTurnText(cleanedTargetText)) {
        return buildSkippedResult('empty_message');
    }

    const hasBatchStart = !clearTurn
        && batchStartMesId !== null
        && batchStartMesId !== undefined
        && !(typeof batchStartMesId === 'string' && batchStartMesId.trim() === '');
    const parsedBatchStart = hasBatchStart
        ? Math.max(0, Math.floor(toFiniteNumber(batchStartMesId, rawTargetMesId)))
        : rawTargetMesId;
    let effectiveBatchStart = parsedBatchStart < rawTargetMesId ? parsedBatchStart : rawTargetMesId;
    let isMultiTurnBatch = effectiveBatchStart < rawTargetMesId;
    const effectiveWindowCap = isMultiTurnBatch
        ? Math.min(MAX_MULTI_TURN_WINDOW_CAP, Math.max(clampedWindow, (rawTargetMesId - effectiveBatchStart + 1) + 2))
        : clampedWindow;

    const collectedReversed = [];
    for (let i = rawTargetMesId; i >= 0 && collectedReversed.length < effectiveWindowCap; i--) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;
        if (msg.is_system === true) continue;

        const isTargetSlot = i >= effectiveBatchStart && i <= rawTargetMesId;
        const msgTextRaw = i === rawTargetMesId
            ? rawTargetText
            : (typeof msg.mes === 'string' ? msg.mes : '');
        const cleaned = i === rawTargetMesId
            ? cleanedTargetText
            : stripReasoningBlocks(msgTextRaw);
        if (!cleaned) continue;

        const isUser = Boolean(msg.is_user);
        const speaker = truncateSurrogateSafe(
            sanitizeInlineText(msg.name) || (isUser ? 'User' : (cleanActiveChar || 'Character')),
            MAX_ENTITY_LABEL_CHARS,
        );
        const maxLen = isTargetSlot ? MAX_TARGET_TURN_CHARS : MAX_CONTEXT_TURN_CHARS;
        collectedReversed.push({
            mesId: i,
            speaker,
            isUser,
            isTargetSlot,
            text: truncateSurrogateSafe(cleaned, maxLen),
        });
    }

    const windowMessages = collectedReversed.reverse();
    // Never mark an earlier turn slot as part of `[batchStartMesId..targetMesId]` if `effectiveWindowCap` clipped it out of `windowMessages`.
    if (isMultiTurnBatch && windowMessages.length > 0 && effectiveBatchStart < windowMessages[0].mesId) {
        effectiveBatchStart = Math.min(rawTargetMesId, windowMessages[0].mesId);
        isMultiTurnBatch = effectiveBatchStart < rawTargetMesId;
        for (const wm of windowMessages) {
            wm.isTargetSlot = wm.mesId >= effectiveBatchStart && wm.mesId <= rawTargetMesId;
        }
    }
    const batchCaps = computeBatchExtractionCaps({
        targetMesId: rawTargetMesId,
        batchStartMesId: effectiveBatchStart,
    });
    const targetEntry = windowMessages[windowMessages.length - 1];
    // Hash strictly target-turn identity & content so editing earlier context turns never invalidates later turns (C5).
    const hashPayload = isMultiTurnBatch
        ? JSON.stringify({
            batchStartMesId: effectiveBatchStart,
            targetMesId: rawTargetMesId,
            targetSwipeId: resolvedTargetSwipeId,
            targets: windowMessages
                .filter(m => m.isTargetSlot)
                .map(m => ({ mesId: m.mesId, speaker: m.speaker, isUser: m.isUser, text: m.text })),
        })
        : JSON.stringify({
            targetMesId: rawTargetMesId,
            targetSwipeId: resolvedTargetSwipeId,
            speaker: targetEntry.speaker,
            isUser: targetEntry.isUser,
            text: targetEntry.text,
        });
    const contentSha256 = createHash('sha256').update(hashPayload, 'utf8').digest('hex');

    const {
        openThreads,
        recentFacts,
        promptHandleMap,
        handleByEdgeId,
    } = selectAndAssignPromptEdgeHandles(activeEdges, resolvedTick);

    const targetHeaderDesc = isMultiTurnBatch
        ? `Target Turns: Turn ${effectiveBatchStart}..Turn ${rawTargetMesId} (swipe ${resolvedTargetSwipeId}, tick ${resolvedTick})`
        : `Target Turn: Turn ${rawTargetMesId} (swipe ${resolvedTargetSwipeId}, tick ${resolvedTick})`;
    const lines = [targetHeaderDesc];
    if (cleanActiveChar) lines.push(`Active Character: ${escapePromptTokens(cleanActiveChar)}`);
    if (cleanPresent.length > 0) lines.push(`Present Characters in Scene: ${cleanPresent.map(escapePromptTokens).join(', ')}`);
    if (cleanStoryTimeHint) lines.push(`Current Story Time Hint: ${escapePromptTokens(cleanStoryTimeHint)}`);
    lines.push(
        `Current Narrative Clock (baseline before target turn; emit days_elapsed delta, not absolute day): Epoch ${normalizedClock.timeEpoch}, Day ${normalizedClock.storyDay}`,
    );

    if (cleanKnownEntities.length > 0) {
        lines.push('', `Known World Entities (epistemic-safe): ${cleanKnownEntities.map(escapePromptTokens).join(', ')}`);
    }

    if (openThreads.length > 0) {
        lines.push('', 'Active Open Plot Threads (for thread_updates, supersede_edges, or caused_by):');
        for (const t of openThreads) {
            const arc = getArcId(t) || 'general';
            const edgeId = getEdgeId(t);
            const handle = handleByEdgeId.get(edgeId);
            const idPrefix = handle || `id=${escapePromptTokens(edgeId)}`;
            const humanTag = isHumanAuthoredEdge(t) ? ' [HUMAN-AUTHORED — DO NOT SUPERSEDE]' : '';
            lines.push(
                `- [${idPrefix}] (arc=${arc} | status=${escapePromptTokens(getThreadStatus(t))} | tick=${getValidFromTick(t)})${humanTag} ` +
                `${escapePromptTokens(getSubjectRaw(t))} ${normalizePredicate(t.predicate) || 'relates_to'} ${escapePromptTokens(getObjectRaw(t))}: ${escapePromptTokens(getFactText(t))}`,
            );
        }
    }

    if (recentFacts.length > 0) {
        lines.push('', 'Recent Active Facts (for supersede_edges or caused_by):');
        for (const f of recentFacts) {
            const edgeId = getEdgeId(f);
            const handle = handleByEdgeId.get(edgeId);
            const idPrefix = handle || `id=${escapePromptTokens(edgeId)}`;
            const humanTag = isHumanAuthoredEdge(f) ? ' [HUMAN-AUTHORED — DO NOT SUPERSEDE]' : '';
            lines.push(
                `- [${idPrefix}] (${escapePromptTokens(getEdgeKind(f))} | ${getVisibility(f)} | tick=${getValidFromTick(f)})${humanTag} ` +
                `${escapePromptTokens(getSubjectRaw(f))} ${normalizePredicate(f.predicate) || 'relates_to'} ${escapePromptTokens(getObjectRaw(f))}: ${escapePromptTokens(getFactText(f))}`,
            );
        }
    }

    const targetRangeLabel = isMultiTurnBatch
        ? `TARGET TURNS ${effectiveBatchStart}..${rawTargetMesId}`
        : `TARGET TURN ${rawTargetMesId}`;
    lines.push(
        '',
        isMultiTurnBatch
            ? `Dialogue Window (${windowMessages.length} turns; combine all new facts, supersessions, and thread updates across ${targetRangeLabel} into ONE single JSON object):`
            : `Dialogue Window (${windowMessages.length} turns; extract ONLY new deltas from ${targetRangeLabel}):`,
    );
    for (const msg of windowMessages) {
        const tag = msg.isTargetSlot ? ' — TARGET TURN' : '';
        const roleTag = msg.isUser ? 'User' : 'Character';
        lines.push(`[Turn ${msg.mesId}${tag}] ${escapePromptTokens(msg.speaker)} (${roleTag}): ${escapePromptTokens(msg.text)}`);
    }

    lines.push(
        '',
        `Output ONLY one single valid JSON delta object (never a JSON array) for ${targetRangeLabel} ` +
        `(at most ${batchCaps.maxEdges} new_edges, ${batchCaps.maxSupersessions} supersede_edges, and ${batchCaps.maxThreadUpdates} thread_updates).`,
    );

    const userPrompt = lines.join('\n');
    return {
        targetMesId: rawTargetMesId,
        targetSwipeId: resolvedTargetSwipeId,
        batchStartMesId: effectiveBatchStart,
        recommendedMaxTokens: batchCaps.recommendedMaxTokens,
        currentTick: resolvedTick,
        storyTimeHint: cleanStoryTimeHint,
        currentClock: normalizedClock,
        contentSha256,
        windowMessages,
        promptHandleMap,
        systemPrompt: EPISODIC_EXTRACT_SYSTEM_PROMPT,
        userPrompt,
        promptTokenEstimate: estimateTokens(EPISODIC_EXTRACT_SYSTEM_PROMPT) + estimateTokens(userPrompt),
        skippable: false,
        skipReason: null,
    };
}

/**
 * Creates a pluggable OpenAI-compatible `/v1/chat/completions` transport with
 * `reasoning_effort: "minimal"`, `redirect: 'error'`, timeout/abort support,
 * and Bearer API key redaction in all error paths.
 */
export function createOpenAiExtractorTransport({
    apiBaseUrl = 'http://127.0.0.1:5011/v1',
    apiKey = 'not-needed',
    model = '',
    maxTokens = 900,
    temperature = 0.1,
    requestTimeoutMs = 30_000,
} = {}) {
    const safeMaxTokens = clamp(Math.floor(toFiniteNumber(maxTokens, 900)), 64, 8_192);
    const safeTemperature = clamp(toFiniteNumber(temperature, 0.1), 0, 2);
    const safeTimeoutMs = clamp(Math.floor(toFiniteNumber(requestTimeoutMs, 30_000)), 100, 300_000);
    const safeModel = sanitizeInlineText(model);
    const rawKey = typeof apiKey === 'string' ? apiKey : '';

    return async function episodicOpenAiTransport({
        systemPrompt = '',
        userPrompt = '',
        maxTokens: callMaxTokens = undefined,
        signal = undefined,
    } = {}) {
        const effectiveMaxTokens = callMaxTokens !== undefined
            ? clamp(Math.floor(toFiniteNumber(callMaxTokens, safeMaxTokens)), 64, 8_192)
            : safeMaxTokens;
        let parsedUrl;
        try {
            parsedUrl = new URL(String(apiBaseUrl || 'http://127.0.0.1:5011/v1').trim());
        } catch {
            const err = new Error('Invalid extractor apiBaseUrl.');
            err.statusCode = 400;
            err.code = 'INVALID_EXTRACTOR_URL';
            throw err;
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            const err = new Error('Extractor apiBaseUrl must use http: or https:.');
            err.statusCode = 400;
            err.code = 'INVALID_EXTRACTOR_URL';
            throw err;
        }
        if (parsedUrl.username || parsedUrl.password) {
            const err = new Error('Extractor apiBaseUrl must not contain embedded userinfo credentials.');
            err.statusCode = 400;
            err.code = 'INVALID_EXTRACTOR_URL';
            throw err;
        }

        const extraSecrets = [];
        if (parsedUrl.search && parsedUrl.search.length > 1) {
            extraSecrets.push(parsedUrl.search);
            extraSecrets.push(parsedUrl.search.slice(1));
            for (const [paramKey, paramVal] of parsedUrl.searchParams.entries()) {
                const trimmedVal = String(paramVal ?? '').trim();
                if (!trimmedVal) continue;
                const isSensitiveKey = SENSITIVE_QUERY_PARAM_RE.test(paramKey);
                const isNonDateLongSecret = trimmedVal.length >= 8
                    && !/^\d{4}-\d{2}-\d{2}(?:-[A-Za-z0-9]+)?$/.test(trimmedVal);
                if (isSensitiveKey || isNonDateLongSecret) {
                    extraSecrets.push(trimmedVal);
                }
            }
        }

        const endpointUrl = new URL(parsedUrl.toString());
        endpointUrl.hash = '';
        endpointUrl.pathname = `${endpointUrl.pathname.replace(/\/+$/, '')}/chat/completions`;
        if (endpointUrl.search && endpointUrl.search.length > 1) {
            extraSecrets.push(endpointUrl.toString());
        }

        const headers = { 'Content-Type': 'application/json' };
        if (rawKey) {
            headers.Authorization = `Bearer ${rawKey}`;
        }

        const payload = {
            messages: [
                { role: 'system', content: String(systemPrompt ?? '') },
                { role: 'user', content: String(userPrompt ?? '') },
            ],
            temperature: safeTemperature,
            max_tokens: effectiveMaxTokens,
            reasoning_effort: 'minimal',
        };
        if (safeModel) {
            payload.model = safeModel;
        }

        const createCallerAbortError = () => {
            const reason = signal?.reason;
            if (reason instanceof Error && reason.name === 'AbortError') {
                return reason;
            }
            const abortErr = new Error('Episodic extractor request aborted by caller.');
            abortErr.name = 'AbortError';
            return abortErr;
        };

        if (signal?.aborted) {
            throw createCallerAbortError();
        }

        const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
        const bodyAbortCtrl = new AbortController();
        const combinedSignals = [timeoutSignal, bodyAbortCtrl.signal];
        if (signal) combinedSignals.push(signal);
        const combinedSignal = AbortSignal.any(combinedSignals);

        let resp;
        try {
            resp = await fetch(endpointUrl.toString(), {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                redirect: 'error',
                signal: combinedSignal,
            });
        } catch (err) {
            if (signal?.aborted) {
                throw createCallerAbortError();
            }
            const causeMsg = err?.cause?.message ? ` (${err.cause.message})` : '';
            const detail = redactApiKey(`${err?.message || err}${causeMsg}`, rawKey, extraSecrets);
            const wrapped = new Error(`Episodic extractor request failed: ${detail}`);
            wrapped.statusCode = timeoutSignal.aborted ? 504 : 502;
            throw wrapped;
        }

        if (!resp.ok) {
            let rawBody = '';
            try {
                rawBody = await readResponseTextCapped(resp, MAX_TRANSPORT_ERROR_BYTES, {
                    signal,
                    timeoutSignal,
                    abortBody: () => bodyAbortCtrl.abort(),
                    truncateOnOverflow: true,
                });
            } catch (err) {
                if (signal?.aborted) {
                    throw createCallerAbortError();
                }
                if (timeoutSignal.aborted || err?.statusCode === 504) {
                    const timeoutErr = new Error('Episodic extractor request timed out while reading error response.');
                    timeoutErr.statusCode = 504;
                    throw timeoutErr;
                }
                rawBody = '';
            }
            const errText = redactApiKey(rawBody, rawKey, extraSecrets);
            const err = new Error(`Episodic extractor LLM HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
            err.statusCode = 502;
            throw err;
        }

        let rawJsonText;
        try {
            rawJsonText = await readResponseTextCapped(resp, MAX_TRANSPORT_RESPONSE_BYTES, {
                signal,
                timeoutSignal,
                abortBody: () => bodyAbortCtrl.abort(),
                truncateOnOverflow: false,
            });
        } catch (err) {
            if (err?.code === 'RESPONSE_TOO_LARGE' || err?.statusCode === 413) {
                throw err;
            }
            if (signal?.aborted) {
                throw createCallerAbortError();
            }
            if (timeoutSignal.aborted || err?.statusCode === 504) {
                const timeoutErr = new Error('Episodic extractor request timed out while reading JSON response.');
                timeoutErr.statusCode = 504;
                throw timeoutErr;
            }
            const detail = redactApiKey(err?.message || String(err), rawKey, extraSecrets);
            const readErr = new Error(`Episodic extractor failed to read LLM response: ${detail}`);
            readErr.statusCode = 502;
            throw readErr;
        }

        let json;
        try {
            json = JSON.parse(rawJsonText);
        } catch {
            const parseErr = new Error('Episodic extractor LLM returned invalid JSON response.');
            parseErr.statusCode = 502;
            throw parseErr;
        }

        const content = json?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
            const err = new Error('Episodic extractor LLM returned an empty completion.');
            err.statusCode = 502;
            throw err;
        }
        return content;
    };
}

/**
 * Parses and strictly validates an LLM extraction reply against the `v2` delta schema.
 * Tolerates `<think>` / `<|channel>thought` blocks and markdown JSON fences, but rejects
 * oversized (>100KB -> 413) or malformed / non-object output (`{ ok: false, error, statusCode: 502 }`).
 * Never throws uncaught exceptions or admits junk into the ledger.
 */
export function parseAndValidateExtractionDelta(rawReply, {
    activeEdges = [],
    presentCharacters = [],
    defaultTick = 0,
    targetMesId = null,
    batchStartMesId = null,
    storyTimeHint = '',
    currentClock = DEFAULT_NARRATIVE_CLOCK,
    promptHandleMap = null,
} = {}) {
    if (typeof rawReply !== 'string') {
        return {
            ok: false,
            error: 'Extraction reply must be a string.',
            statusCode: 502,
            warnings: [],
            delta: null,
        };
    }

    if (rawReply.length > MAX_EXTRACTION_REPLY_CHARS) {
        return {
            ok: false,
            error: `Extraction reply exceeds maximum allowed length (${MAX_EXTRACTION_REPLY_CHARS} characters).`,
            statusCode: 413,
            warnings: [],
            delta: null,
        };
    }

    let effectiveText = stripPairedThoughtBlocksForExtraction(rawReply);
    if (!effectiveText) {
        return {
            ok: false,
            error: 'Empty JSON extraction reply.',
            statusCode: 502,
            warnings: [],
            delta: null,
        };
    }

    // Some local-LLM chat templates prefill `<think>` / `<|channel>thought` in the generation
    // prompt so the completion begins with reasoning prose and only emits a closing tag.
    // Strip everything up to and including any leading orphan closing reasoning tag and NEVER
    // fall back into the pre-closing-tag reasoning text (H3), while never destroying valid
    // fenced or unfenced JSON whose string values happen to contain literal `</think>` / `<channel|>` (M4).
    const orphanClosingRe = /(?:<\/(?:think|thought|thinking|reasoning)>|<channel\|>)/i;
    const isOrphanClosingInsideLeadingJson = (src, tagIdx) => {
        const prefix = src.slice(0, tagIdx);
        // Only treat markdown fences as enclosing `tagIdx` when an UNCLOSED fence spans across it
        // (odd count of triple-backtick delimiters). Closed draft fences inside a prefilled reasoning
        // block must NOT block stripping of the pre-`</think>` thought text (H3).
        const fenceCount = (prefix.match(/```/g) || []).length;
        if (fenceCount % 2 === 1) return true;
        // If an unfenced valid JSON object/array started before the tag and spans past it, the tag is inside JSON data.
        const scanBudget = { remaining: MAX_EXTRACTION_REPLY_CHARS * 2 };
        let pos = 0;
        while (pos < tagIdx && scanBudget.remaining > 0) {
            const openIdx = src.indexOf('{', pos);
            const arrIdx = src.indexOf('[', pos);
            const nextOpen = (openIdx === -1)
                ? arrIdx
                : (arrIdx === -1 ? openIdx : Math.min(openIdx, arrIdx));
            if (nextOpen === -1 || nextOpen >= tagIdx) break;
            const endIdx = findBalancedJsonSpanLocal(src, nextOpen, scanBudget);
            if (endIdx > tagIdx) {
                const parsedCheck = parseJsonWithConservativeRepair(src.slice(nextOpen, endIdx + 1));
                if (parsedCheck.ok) return true;
            }
            pos = endIdx > nextOpen ? endIdx + 1 : nextOpen + 1;
        }
        return false;
    };
    while (!/^\s*(?:[\{\[]|```)/.test(effectiveText)) {
        const closeMatch = orphanClosingRe.exec(effectiveText);
        if (!closeMatch) break;
        if (isOrphanClosingInsideLeadingJson(effectiveText, closeMatch.index)) break;
        effectiveText = effectiveText.slice(closeMatch.index + closeMatch[0].length).trim();
    }
    if (!effectiveText) {
        return {
            ok: false,
            error: 'Empty JSON extraction reply.',
            statusCode: 502,
            warnings: [],
            delta: null,
        };
    }

    // If the model opened a reasoning block (`<|channel>thought`, `<think>`, `<thought>`, etc.)
    // anywhere outside JSON and hit `max_tokens` before closing it, NEVER pluck draft JSON
    // snippets out of the unfinished thought block — fail cleanly with HTTP 502 (H3).
    if (hasUnclosedReasoningTagOutsideJson(effectiveText)) {
        return {
            ok: false,
            error: 'Extraction reply was truncated inside a reasoning block before outputting JSON (increase response length or lower reasoning effort).',
            statusCode: 502,
            warnings: [],
            delta: null,
        };
    }

    const fenceRe = /```(json|markdown|md|yaml)?(?=[ \t\r\n{\[])(?:[ \t]*\r?\n|[ \t]*(?=[{\[]))([\s\S]*?)```/gi;
    const tryFenceGroup = (fences, { failClosedOnMalformed = false } = {}) => {
        const recognized = [];
        const seenRecognizedSerialized = new Set();
        const groupWarnings = [];
        let fallbackObj = null;
        let fallbackWarnings = [];
        let firstNonObject = undefined;
        let sawNonObject = false;
        let sawCandidate = false;
        let sawTruncated = false;
        let sawMalformed = false;
        for (const body of fences) {
            const attempt = tryExtractDeltaObjectFromSegment(body);
            if (attempt.ok && isPlainObject(attempt.value)) {
                const w = Array.isArray(attempt.warnings) ? attempt.warnings : [];
                if (hasRecognizedDeltaKey(attempt.value)) {
                    const normVal = normalizeSchemaObjectKeys(attempt.value);
                    const sig = JSON.stringify(normVal);
                    if (!seenRecognizedSerialized.has(sig)) {
                        seenRecognizedSerialized.add(sig);
                        recognized.push(normVal);
                        groupWarnings.push(...w);
                    }
                } else if (!fallbackObj) {
                    fallbackObj = attempt.value;
                    fallbackWarnings = w;
                }
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(attempt, 'nonObjectValue') && !sawNonObject) {
                sawNonObject = true;
                firstNonObject = attempt.nonObjectValue;
            }
            if (attempt.sawCandidate) {
                sawCandidate = true;
                sawMalformed = true;
            }
            if (attempt.truncatedJson) {
                sawTruncated = true;
                sawMalformed = true;
            }
        }
        if (failClosedOnMalformed && sawMalformed) {
            return { ok: false, malformed: true, sawCandidate: true, truncatedJson: sawTruncated };
        }
        if (failClosedOnMalformed && sawNonObject) {
            return { ok: false, nonObjectValue: firstNonObject, sawCandidate, truncatedJson: sawTruncated };
        }
        if (recognized.length === 1) {
            return { ok: true, value: recognized[0], warnings: groupWarnings };
        }
        if (recognized.length > 1) {
            return {
                ok: true,
                value: mergeDeltaObjects(recognized),
                warnings: [
                    ...groupWarnings,
                    `Merged ${recognized.length} fenced JSON delta objects from extraction reply.`,
                ],
            };
        }
        if (fallbackObj) {
            return { ok: true, value: fallbackObj, warnings: fallbackWarnings };
        }
        if (sawNonObject) {
            return { ok: false, nonObjectValue: firstNonObject, sawCandidate, truncatedJson: sawTruncated };
        }
        return { ok: false, malformed: true, sawCandidate, truncatedJson: sawTruncated };
    };

    const extractDeltaFromSource = src => {
        const jsonFences = [];
        const otherFences = [];
        const seenFenceBodies = new Set();
        let lastFenceEnd = 0;
        for (const match of src.matchAll(fenceRe)) {
            const matchEnd = (match.index ?? 0) + match[0].length;
            if (matchEnd > lastFenceEnd) lastFenceEnd = matchEnd;
            const lang = String(match[1] ?? '').toLowerCase();
            const body = String(match[2] ?? '').trim();
            if (!body || seenFenceBodies.has(body)) continue;
            seenFenceBodies.add(body);
            if (lang === 'json') {
                jsonFences.push(body);
            } else {
                otherFences.push(body);
            }
        }

        // H4: If an earlier fence closed cleanly but `max_tokens` truncated a trailing unclosed
        // fence (e.g. ```` ```json\n{"new_edges":[... ````) or trailing unfenced JSON object,
        // fail closed so backfill never silently drops trailing turns and commits a partial batch.
        // Harmless trailing prose with brackets (e.g. `[Note: Turn 4 had no changes.]`) must NOT
        // trigger a false-positive 502, while valid trailing unfenced delta objects are merged cleanly.
        let trailingMergedAttempt = null;
        if (lastFenceEnd > 0) {
            const trailingAfterFences = src.slice(lastFenceEnd);
            if (/```(?:json|markdown|md|yaml)?[\s\S]*[\{\[]/i.test(trailingAfterFences)) {
                return { ok: false, malformed: true, sawCandidate: true, truncatedJson: true };
            }
            if (/[\{\[]/.test(trailingAfterFences)) {
                const trailingAttempt = tryExtractDeltaObjectFromSegment(trailingAfterFences);
                if (trailingAttempt.truncatedJson || trailingAttempt.malformedObject) {
                    return {
                        ok: false,
                        malformed: true,
                        sawCandidate: true,
                        truncatedJson: Boolean(trailingAttempt.truncatedJson),
                    };
                }
                if (trailingAttempt.ok && isPlainObject(trailingAttempt.value) && hasRecognizedDeltaKey(trailingAttempt.value)) {
                    trailingMergedAttempt = trailingAttempt;
                }
            }
        }

        const mergeWithTrailingDelta = res => {
            if (!trailingMergedAttempt || !res?.ok || !isPlainObject(res.value)) return res;
            const baseNorm = normalizeSchemaObjectKeys(res.value);
            const trailingNorm = normalizeSchemaObjectKeys(trailingMergedAttempt.value);
            if (JSON.stringify(baseNorm) === JSON.stringify(trailingNorm)) return res;
            return {
                ok: true,
                value: mergeDeltaObjects([baseNorm, trailingNorm]),
                warnings: [
                    ...(Array.isArray(res.warnings) ? res.warnings : []),
                    ...(Array.isArray(trailingMergedAttempt.warnings) ? trailingMergedAttempt.warnings : []),
                    'Merged trailing unfenced JSON delta object with fenced extraction reply.',
                ],
            };
        };

        let firstNonObject = undefined;
        let sawNonObject = false;
        let sawCandidate = false;
        let sawTruncated = false;
        const recordFailure = attempt => {
            if (Object.prototype.hasOwnProperty.call(attempt, 'nonObjectValue') && !sawNonObject) {
                sawNonObject = true;
                firstNonObject = attempt.nonObjectValue;
            }
            if (attempt.sawCandidate) {
                sawCandidate = true;
            }
            if (attempt.truncatedJson) {
                sawTruncated = true;
            }
        };
        if (jsonFences.length > 0) {
            const res = tryFenceGroup(jsonFences, { failClosedOnMalformed: true });
            if (res.ok) return mergeWithTrailingDelta(res);
            recordFailure(res);
            if (res.malformed && res.sawCandidate) {
                return res;
            }
            if (Object.prototype.hasOwnProperty.call(res, 'nonObjectValue')) {
                return res;
            }
        }
        if (otherFences.length > 0) {
            const res = tryFenceGroup(otherFences, { failClosedOnMalformed: true });
            if (res.ok) return mergeWithTrailingDelta(res);
            recordFailure(res);
            if (res.malformed && res.sawCandidate) {
                return res;
            }
            if (Object.prototype.hasOwnProperty.call(res, 'nonObjectValue')) {
                return res;
            }
        }
        const directRes = tryExtractDeltaObjectFromSegment(src);
        if (directRes.ok) return directRes;
        recordFailure(directRes);
        if (sawNonObject) {
            return { ok: false, nonObjectValue: firstNonObject, sawCandidate, truncatedJson: sawTruncated };
        }
        return { ok: false, malformed: true, sawCandidate, truncatedJson: sawTruncated };
    };

    const attempt = extractDeltaFromSource(effectiveText);
    let parsed = (attempt.ok && isPlainObject(attempt.value)) ? attempt.value : null;
    const parseWarnings = (attempt.ok && Array.isArray(attempt.warnings)) ? [...attempt.warnings] : [];
    const firstNonObjectSeen = Object.prototype.hasOwnProperty.call(attempt, 'nonObjectValue');
    const firstNonObjectValue = firstNonObjectSeen ? attempt.nonObjectValue : undefined;
    const sawMalformedCandidate = Boolean(attempt.sawCandidate);
    const sawTruncatedCandidate = Boolean(attempt.truncatedJson);

    if (!isPlainObject(parsed)) {
        if (firstNonObjectSeen) {
            return {
                ok: false,
                error: describeNonObjectJsonRootError(firstNonObjectValue),
                statusCode: 502,
                warnings: [],
                delta: null,
            };
        }
        return {
            ok: false,
            error: sawTruncatedCandidate
                ? 'Malformed JSON in extraction reply (truncated or unclosed JSON object).'
                : (sawMalformedCandidate
                    ? 'Malformed JSON in extraction reply (invalid JSON syntax).'
                    : 'No JSON found in extraction reply.'),
            statusCode: 502,
            warnings: [],
            delta: null,
        };
    }

    parsed = normalizeSchemaObjectKeys(parsed);
    const warnings = [...parseWarnings];
    const safeDefaultTick = toSafeNonNegativeInt(defaultTick, 0);
    const hasExplicitTargetMes = targetMesId !== null && targetMesId !== undefined
        && !(typeof targetMesId === 'string' && targetMesId.trim() === '');
    const safeTargetMesId = hasExplicitTargetMes ? toNonNegativeInt(targetMesId, NaN) : NaN;
    const hasExplicitBatchStart = Number.isFinite(safeTargetMesId)
        && batchStartMesId !== null
        && batchStartMesId !== undefined
        && !(typeof batchStartMesId === 'string' && batchStartMesId.trim() === '');
    const safeBatchStartMesId = hasExplicitBatchStart
        ? Math.min(safeTargetMesId, Math.max(0, toNonNegativeInt(batchStartMesId, safeTargetMesId)))
        : safeTargetMesId;
    const batchCaps = computeBatchExtractionCaps({
        targetMesId: safeTargetMesId,
        batchStartMesId: safeBatchStartMesId,
    });
    const isMultiTurnBatch = batchCaps.isMultiTurnBatch;
    const effectiveMaxEdgesCap = batchCaps.maxEdges;
    const effectiveMaxSupersessionsCap = batchCaps.maxSupersessions;
    const effectiveMaxThreadUpdatesCap = batchCaps.maxThreadUpdates;
    const parsedKeys = Object.keys(parsed);
    if (parsedKeys.length > 0 && !parsedKeys.some(k => RECOGNIZED_DELTA_KEYS.has(k))) {
        warnings.push('Extraction JSON object contained no recognized delta schema keys; treating as empty delta.');
    }

    const fallbackTimeHint = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);
    const rawStoryTimeInput = parsed.story_time_label ?? parsed.storyTimeLabel;
    const storyTimeLabel = truncateSurrogateSafe(
        sanitizeStringOnly(rawStoryTimeInput) || fallbackTimeHint,
        MAX_STORY_TIME_LABEL_CHARS,
    );
    const baseClock = normalizeNarrativeClock(currentClock);
    const clockTransition = advanceNarrativeClock(baseClock, parsed);
    if (clockTransition.warnings.length > 0) {
        warnings.push(...clockTransition.warnings);
    }
    const endClock = {
        timeEpoch: clockTransition.timeEpoch,
        storyDay: clockTransition.storyDay,
    };
    const rawSceneLocationInput = parsed.scene_location ?? parsed.sceneLocation;
    const sceneLocation = truncateSurrogateSafe(
        sanitizeStringOnly(rawSceneLocationInput),
        MAX_ENTITY_LABEL_CHARS,
    );
    const sceneLocationKey = sceneLocation ? normalizeLookupKey(sceneLocation) : '';

    // Authoritative room-presence ceiling (never let untrusted LLM output spoof absent characters into `present_in_scene`).
    const authoritativePresent = dedupeSanitizedNames(presentCharacters, 32);
    const authoritativePresentKeySet = new Set(
        authoritativePresent.map(name => normalizeLookupKey(name)).filter(Boolean),
    );
    const llmPresent = dedupeSanitizedNames(parsed.present_characters ?? parsed.presentCharacters ?? [], 32);
    const deltaPresentCharacters = authoritativePresent.length > 0 ? authoritativePresent : llmPresent;

    // Index existing active edges for supersession, thread-update, and causal DAG validation.
    const activeEdgeMap = new Map();
    for (const edge of (Array.isArray(activeEdges) ? activeEdges : [])) {
        if (!edge || typeof edge !== 'object') continue;
        const id = getEdgeId(edge);
        if (!id) continue;
        activeEdgeMap.set(id, edge);
    }

    // Build deterministic short-handle lookup (`E1..En` -> active edge UUID), verifying every
    // mapped ID actually exists in `activeEdgeMap` so caller-supplied maps can never forge IDs.
    // When an explicit `promptHandleMap` object/Map is supplied (e.g. from Stage-1 `/prepare`),
    // honor it directly without recomputing from potentially drifted salience.
    const handleToEdgeId = new Map();
    let sanitizedMapObj;
    if (promptHandleMap === null || promptHandleMap === undefined) {
        sanitizedMapObj = selectAndAssignPromptEdgeHandles(activeEdges, safeDefaultTick).promptHandleMap;
    } else if (promptHandleMap instanceof Map || isPlainObject(promptHandleMap)) {
        sanitizedMapObj = sanitizePromptHandleMap(promptHandleMap);
    } else {
        warnings.push('Ignored invalid non-object promptHandleMap.');
        sanitizedMapObj = {};
    }
    for (const [handleKey, cleanTargetId] of Object.entries(sanitizedMapObj)) {
        if (activeEdgeMap.has(cleanTargetId)) {
            handleToEdgeId.set(handleKey, cleanTargetId);
        }
    }

    const collidesWithPromptHandle = candidateTempId => Boolean(
        candidateTempId
        && (
            handleToEdgeId.has(candidateTempId.toUpperCase())
            || resolvePromptHandleRef(candidateTempId, handleToEdgeId) !== null
        ),
    );

    const resolveActiveEdgeId = rawRef => {
        if (typeof rawRef !== 'string' || !rawRef) return null;
        if (activeEdgeMap.has(rawRef)) return rawRef;
        return resolvePromptHandleRef(rawRef, handleToEdgeId);
    };

    // 1. Validate `new_edges` (capped at MAX_EDGES_PER_TURN).
    const rawNewEdgesInput = parsed.new_edges !== undefined ? parsed.new_edges : parsed.edges;
    let rawNewEdges = [];
    if (Array.isArray(rawNewEdgesInput)) {
        rawNewEdges = rawNewEdgesInput;
    } else if (rawNewEdgesInput !== undefined && rawNewEdgesInput !== null) {
        warnings.push('Field "new_edges" was not an array; ignored.');
    }

    // Track non-public & belief temp_ids from ALL raw entries (including any truncated past MAX_EDGES_PER_TURN
    // or dropped for missing fields) so supersede_edges cannot silently drop `superseded_by` to null
    // and supersede a public edge on behalf of a secret/scene_local edge (C3) or objective canon on behalf of a belief (M8).
    const rawSecretTempIds = new Set();
    const rawStrictSecretTempIds = new Set();
    const rawBeliefTempIds = new Set();
    for (const rawEntryRaw of rawNewEdges) {
        if (!isPlainObject(rawEntryRaw)) continue;
        const rawEntry = normalizeSchemaObjectKeys(rawEntryRaw);
        const rawEntryTempId = truncateSurrogateSafe(
            sanitizeStringOnly(rawEntry.temp_id ?? rawEntry.tempId),
            MAX_TEMP_ID_CHARS,
        );
        if (!rawEntryTempId || activeEdgeMap.has(rawEntryTempId) || collidesWithPromptHandle(rawEntryTempId)) continue;
        if (rawEntry.visibility !== undefined) {
            if (typeof rawEntry.visibility !== 'string') {
                rawSecretTempIds.add(rawEntryTempId);
                rawStrictSecretTempIds.add(rawEntryTempId);
            } else {
                const rawEntryVis = normalizeEnumToken(rawEntry.visibility);
                if (rawEntryVis === 'scene_local') {
                    rawSecretTempIds.add(rawEntryTempId);
                } else if (rawEntryVis !== '' && rawEntryVis !== 'public') {
                    rawSecretTempIds.add(rawEntryTempId);
                    rawStrictSecretTempIds.add(rawEntryTempId);
                }
            }
        }
        const rawEntryKindVal = rawEntry.edge_kind ?? rawEntry.edgeKind;
        if (typeof rawEntryKindVal === 'string' && normalizeEnumToken(rawEntryKindVal) === 'belief') {
            rawBeliefTempIds.add(rawEntryTempId);
        }
    }

    // Identify active edges explicitly targeted by `supersede_edges` (within the effective cap, L3)
    // in this turn so we never wrongly skip a refreshed replacement edge as a duplicate.
    const rawSupPreInput = parsed.supersede_edges !== undefined ? parsed.supersede_edges : parsed.supersessions;
    const rawSupersededActiveIds = new Set();
    if (Array.isArray(rawSupPreInput)) {
        for (const rawSupEntry of rawSupPreInput.slice(0, effectiveMaxSupersessionsCap)) {
            const supRef = typeof rawSupEntry === 'string'
                ? sanitizeStringOnly(rawSupEntry)
                : (isPlainObject(rawSupEntry)
                    ? (() => {
                        const normSup = normalizeSchemaObjectKeys(rawSupEntry);
                        return sanitizeStringOnly(
                            normSup.edge_id ?? normSup.edgeId ?? normSup.superseded_edge_id ?? normSup.supersededEdgeId,
                        );
                    })()
                    : '');
            const resolvedSupTarget = resolveActiveEdgeId(supRef);
            if (resolvedSupTarget && !isHumanAuthoredEdge(activeEdgeMap.get(resolvedSupTarget))) {
                rawSupersededActiveIds.add(resolvedSupTarget);
            }
        }
    }

    const buildEdgeDedupKey = ({ subjectKey: sk, visibility: vis, threadStatus: ts, edgeKind: ek, factText: ft }) => {
        const factNorm = normalizeFactDedupKey(ft);
        if (!sk || !factNorm) return '';
        const beliefBucket = ek === 'belief' ? 'belief' : 'canon';
        return `${sk}|${vis || 'public'}|${ts || 'none'}|${beliefBucket}|${factNorm}`;
    };

    const activeDedupIndex = new Map();
    for (const [existingId, existingEdge] of activeEdgeMap.entries()) {
        if (rawSupersededActiveIds.has(existingId)) continue;
        const exSubjKey = normalizeLookupKey(getSubjectRaw(existingEdge));
        const exFact = getFactText(existingEdge);
        const exVis = getVisibility(existingEdge);
        const exKind = getEdgeKind(existingEdge);
        const exThreadStatus = getThreadStatus(existingEdge);
        const exKey = buildEdgeDedupKey({
            subjectKey: exSubjKey,
            visibility: exVis,
            threadStatus: exThreadStatus,
            edgeKind: exKind,
            factText: exFact,
        });
        if (exKey) {
            if (!activeDedupIndex.has(exKey)) {
                activeDedupIndex.set(exKey, []);
            }
            activeDedupIndex.get(exKey).push(existingEdge);
        }
    }

    const eventHasDifferentTemporalOccurrence = (newEdge, existingEdge) => {
        if (newEdge.edgeKind !== 'event') return false;
        const exEpoch = toFiniteNumber(existingEdge?.timeEpoch ?? existingEdge?.time_epoch, NaN);
        const exDay = toFiniteNumber(existingEdge?.storyDay ?? existingEdge?.story_day, NaN);
        const exEventDay = toFiniteNumber(existingEdge?.eventDay ?? existingEdge?.event_day, NaN);
        const exEventLabel = normalizeFactDedupKey(existingEdge?.eventTimeLabel ?? existingEdge?.event_time_label ?? '');
        const newEventLabel = normalizeFactDedupKey(newEdge.eventTimeLabel ?? '');
        if (Number.isFinite(exEpoch) && exEpoch !== newEdge.timeEpoch) return true;
        if (Number.isFinite(exDay) && exDay !== newEdge.storyDay) return true;
        if ((Number.isFinite(exEventDay) || newEdge.eventDay !== null) && exEventDay !== newEdge.eventDay) {
            return true;
        }
        if ((exEventLabel || newEventLabel) && exEventLabel !== newEventLabel) return true;
        return false;
    };

    const edgeAddsNewEpistemicInfo = (newEdge, existingEdge) => {
        const newEps = Array.isArray(newEdge?.epistemics) ? newEdge.epistemics : [];
        if (newEps.length === 0) return false;
        const hasHydratedExisting = Array.isArray(existingEdge?.epistemics);
        const existingMap = new Map();
        if (hasHydratedExisting) {
            for (const ep of existingEdge.epistemics) {
                if (!ep || typeof ep !== 'object') continue;
                const hk = normalizeLookupKey(ep.holderKey ?? ep.holder_key ?? ep.holderRaw ?? ep.holder_raw ?? ep.holder ?? '');
                const st = normalizeEnumToken(ep.epistemicState ?? ep.epistemic_state ?? '');
                const bf = normalizeFactDedupKey(ep.believedFactText ?? ep.believed_fact_text ?? ep.believedFact ?? ep.believed_fact ?? '');
                if (!hk || !st) continue;
                const prev = existingMap.get(hk);
                if (!prev || (EPISTEMIC_PRECEDENCE[st] || 0) >= (EPISTEMIC_PRECEDENCE[prev.state] || 0)) {
                    existingMap.set(hk, { state: st, believedFactKey: bf });
                }
            }
        }
        if (newEdge.visibility === 'public') {
            return newEps.some(ep => {
                if (ep.epistemicState !== 'false_belief') return false;
                if (!hasHydratedExisting) return true;
                const prev = existingMap.get(ep.holderKey);
                return !prev
                    || prev.state !== 'false_belief'
                    || prev.believedFactKey !== normalizeFactDedupKey(ep.believedFactText);
            });
        }
        // Fail safe on unhydrated non-public activeEdges (M1): never assume identical scene_local/secret witnesses.
        if (!hasHydratedExisting) {
            return true;
        }
        for (const ep of newEps) {
            const prev = existingMap.get(ep.holderKey);
            if (!prev) return true;
            if ((EPISTEMIC_PRECEDENCE[ep.epistemicState] || 0) > (EPISTEMIC_PRECEDENCE[prev.state] || 0)) {
                return true;
            }
            if (
                ep.epistemicState === 'false_belief'
                && prev.believedFactKey !== normalizeFactDedupKey(ep.believedFactText)
            ) {
                return true;
            }
        }
        return false;
    };

    if (rawNewEdges.length > effectiveMaxEdgesCap) {
        warnings.push(`Truncated new_edges from ${rawNewEdges.length} to maximum cap ${effectiveMaxEdgesCap}.`);
        rawNewEdges = rawNewEdges.slice(0, effectiveMaxEdgesCap);
    }

    const validatedEdges = [];
    const tempIdToIdx = new Map();
    const batchDedupIndex = new Map();
    const dedupedTempIdToCanonicalTempId = new Map();
    const dedupedTempIdToActiveId = new Map();

    for (let idx = 0; idx < rawNewEdges.length; idx++) {
        const rawItem = rawNewEdges[idx];
        if (!isPlainObject(rawItem)) {
            warnings.push(`Dropped new_edges[${idx}]: entry must be an object.`);
            continue;
        }
        const item = normalizeSchemaObjectKeys(rawItem);

        const subjectRaw = truncateSurrogateSafe(
            sanitizeStringOnly(item.subject ?? item.subject_raw ?? item.subjectRaw),
            MAX_ENTITY_LABEL_CHARS,
        );
        const subjectKey = normalizeLookupKey(subjectRaw);
        const factText = truncateSurrogateSafe(
            sanitizeStringOnly(item.fact_text ?? item.factText),
            MAX_FACT_TEXT_CHARS,
        );

        if (!subjectRaw || !subjectKey || !factText) {
            warnings.push(`Dropped new_edges[${idx}]: missing required subject or fact_text.`);
            continue;
        }

        const rawPredicate = item.predicate;
        let predicate = typeof rawPredicate === 'string' ? normalizePredicate(rawPredicate) : '';
        if (!predicate) {
            if (rawPredicate !== undefined && rawPredicate !== null && String(rawPredicate).trim() !== '') {
                warnings.push(`Normalized invalid predicate on new_edges[${idx}] to "relates_to".`);
            }
            predicate = 'relates_to';
        }

        const objectRaw = truncateSurrogateSafe(
            sanitizeStringOnly(item.object ?? item.object_raw ?? item.objectRaw),
            MAX_ENTITY_LABEL_CHARS,
        );
        const objectKey = objectRaw ? normalizeLookupKey(objectRaw) : '';

        // Allowlist: edge_kind
        const rawKindVal = item.edge_kind !== undefined ? item.edge_kind : item.edgeKind;
        let edgeKind = 'event';
        if (rawKindVal === undefined || rawKindVal === null) {
            edgeKind = 'event';
        } else if (typeof rawKindVal !== 'string') {
            warnings.push(`Clamped non-string edge_kind on new_edges[${idx}] to "event".`);
            edgeKind = 'event';
        } else {
            const rawKind = normalizeEnumToken(rawKindVal);
            if (!rawKind) {
                edgeKind = 'event';
            } else if (EDGE_KIND_SET.has(rawKind)) {
                edgeKind = rawKind;
            } else {
                warnings.push(`Clamped invalid edge_kind "${rawKind}" on new_edges[${idx}] to "event".`);
                edgeKind = 'event';
            }
        }

        // Allowlist: thread_status
        const rawThreadStatusVal = item.thread_status !== undefined ? item.thread_status : item.threadStatus;
        const defaultThreadStatus = edgeKind === 'plot_thread' ? 'open' : 'none';
        let threadStatus = defaultThreadStatus;
        if (rawThreadStatusVal === undefined || rawThreadStatusVal === null) {
            threadStatus = defaultThreadStatus;
        } else if (typeof rawThreadStatusVal !== 'string') {
            warnings.push(`Clamped non-string thread_status on new_edges[${idx}] to "${defaultThreadStatus}".`);
            threadStatus = defaultThreadStatus;
        } else {
            const rawThreadStatus = normalizeEnumToken(rawThreadStatusVal);
            if (!rawThreadStatus) {
                threadStatus = defaultThreadStatus;
            } else if (THREAD_STATUS_SET.has(rawThreadStatus)) {
                threadStatus = rawThreadStatus;
            } else {
                warnings.push(`Clamped invalid thread_status "${rawThreadStatus}" on new_edges[${idx}] to "${defaultThreadStatus}".`);
                threadStatus = defaultThreadStatus;
            }
        }

        // Enforce (edge_kind, thread_status) invariant [M5]:
        // - Non-`plot_thread` edges (`state`, `event`, `relationship`, `belief`) must stay `"none"` so static
        //   facts/events cannot hijack permanent open-thread salience (`floor = 0.45`) or drop state/relationship floors.
        // - Explicit `thread_status: "none"` on `edge_kind: "plot_thread"` normalizes to `"open"` (matching `defaultThreadStatus`).
        if (edgeKind !== 'plot_thread' && threadStatus !== 'none') {
            warnings.push(
                `Clamped thread_status "${threadStatus}" on non-plot_thread (${edgeKind}) new_edges[${idx}] to "none".`,
            );
            threadStatus = 'none';
        } else if (edgeKind === 'plot_thread' && threadStatus === 'none') {
            warnings.push(
                `Normalized thread_status "none" on plot_thread new_edges[${idx}] to "open".`,
            );
            threadStatus = 'open';
        }

        // Allowlist: visibility (L13 + M10 strictly fail-closed: non-string values like [], {}, null,
        // booleans, numbers, and any unrecognized string ALWAYS clamp to 'secret'!).
        let visibility = 'public';
        if (item.visibility === undefined) {
            visibility = 'public';
        } else if (typeof item.visibility !== 'string') {
            const visType = item.visibility === null
                ? 'null'
                : (Array.isArray(item.visibility) ? 'array' : typeof item.visibility);
            warnings.push(`Clamped non-string visibility (${visType}) on new_edges[${idx}] to "secret".`);
            visibility = 'secret';
        } else {
            const rawVis = normalizeEnumToken(item.visibility);
            if (!rawVis || rawVis === 'public') {
                visibility = 'public';
            } else if (rawVis === 'scene_local') {
                visibility = 'scene_local';
            } else if (rawVis === 'secret') {
                visibility = 'secret';
            } else if (rawVis === 'private' || rawVis === 'hidden' || rawVis === 'confidential') {
                warnings.push(`Normalized visibility "${rawVis}" on new_edges[${idx}] to "secret".`);
                visibility = 'secret';
            } else {
                warnings.push(`Clamped unrecognized visibility "${rawVis}" on new_edges[${idx}] to "secret".`);
                visibility = 'secret';
            }
        }

        const rawArcVal = item.arc_id ?? item.arcId;
        const arcId = typeof rawArcVal === 'string' ? normalizeArcId(rawArcVal) : '';
        const rawEdgeTimeLabel = sanitizeStringOnly(item.story_time_label ?? item.storyTimeLabel);
        const edgeTimeLabel = truncateSurrogateSafe(
            rawEdgeTimeLabel || storyTimeLabel,
            MAX_STORY_TIME_LABEL_CHARS,
        );
        const rawDayOffset = item.day_offset !== undefined ? item.day_offset : item.dayOffset;
        const rawEventTimeRef = item.event_time_ref !== undefined
            ? item.event_time_ref
            : (item.eventTimeRef !== undefined
                ? item.eventTimeRef
                : (item.event_time_label !== undefined ? item.event_time_label : item.eventTimeLabel));
        if (rawEventTimeRef !== undefined && rawEventTimeRef !== null && typeof rawEventTimeRef !== 'string') {
            warnings.push(`Ignored non-string event_time_ref on new_edges[${idx}].`);
        }
        const edgeTemporal = resolveEdgeTemporalFields({
            endClock,
            storyTimeLabel: edgeTimeLabel,
            dayOffset: rawDayOffset,
            eventTimeRef: typeof rawEventTimeRef === 'string' ? rawEventTimeRef : '',
        });
        if (edgeTemporal.warnings.length > 0) {
            for (const tw of edgeTemporal.warnings) {
                warnings.push(`new_edges[${idx}]: ${tw}`);
            }
        }
        const edgeLocationRaw = truncateSurrogateSafe(
            sanitizeStringOnly(item.scene_location ?? item.sceneLocation),
            MAX_ENTITY_LABEL_CHARS,
        );
        const edgeLocationKey = edgeLocationRaw ? normalizeLookupKey(edgeLocationRaw) : sceneLocationKey;

        // Clamp untrusted LLM valid_from_tick to [0, safeDefaultTick] (within MAX_SAFE_INTEGER) so
        // prompt-injected future ticks can never poison branch clocks or expire active edges (H3).
        const rawValidFrom = item.valid_from_tick ?? item.validFromTick;
        let validFromTick = safeDefaultTick;
        if (rawValidFrom !== undefined && rawValidFrom !== null && rawValidFrom !== '') {
            const parsedFromNum = toFiniteNumber(rawValidFrom, NaN);
            if (!Number.isFinite(parsedFromNum)) {
                warnings.push(`Clamped invalid valid_from_tick on new_edges[${idx}] to ${safeDefaultTick}.`);
                validFromTick = safeDefaultTick;
            } else if (parsedFromNum < 0) {
                warnings.push(`Clamped out-of-range valid_from_tick (${parsedFromNum}) on new_edges[${idx}] to 0.`);
                validFromTick = 0;
            } else {
                const flooredFrom = Math.floor(parsedFromNum);
                if (flooredFrom > safeDefaultTick || flooredFrom > Number.MAX_SAFE_INTEGER) {
                    warnings.push(`Clamped out-of-range valid_from_tick (${parsedFromNum}) on new_edges[${idx}] to ${safeDefaultTick}.`);
                    validFromTick = safeDefaultTick;
                } else {
                    validFromTick = flooredFrom;
                }
            }
        }

        const rawValidUntil = item.valid_until_tick ?? item.validUntilTick;
        let validUntilTick = null;
        if (rawValidUntil !== undefined && rawValidUntil !== null && rawValidUntil !== '') {
            const parsedUntilNum = toFiniteNumber(rawValidUntil, NaN);
            const parsedUntil = Number.isFinite(parsedUntilNum) ? Math.floor(parsedUntilNum) : -1;
            if (parsedUntil > validFromTick && parsedUntil <= Number.MAX_SAFE_INTEGER) {
                validUntilTick = parsedUntil;
            } else {
                warnings.push(`Cleared invalid valid_until_tick on new_edges[${idx}].`);
            }
        }

        const baseSalience = clamp(
            toFiniteNumber(item.base_salience ?? item.baseSalience, edgeKind === 'plot_thread' ? 0.7 : 0.5),
            0.05,
            1.0,
        );
        const defaultDecay = (edgeKind === 'event' || edgeKind === 'belief') ? 0.018 : 0.012;
        const decayRate = clamp(
            toFiniteNumber(item.decay_rate ?? item.decayRate, defaultDecay),
            0.0005,
            0.25,
        );
        const confidence = clamp(toFiniteNumber(item.confidence, 0.85), 0.1, 1.0);

        let tempId = truncateSurrogateSafe(
            sanitizeStringOnly(item.temp_id ?? item.tempId),
            MAX_TEMP_ID_CHARS,
        ) || null;
        const matchesExistingOrHandle = Boolean(
            tempId && (activeEdgeMap.has(tempId) || collidesWithPromptHandle(tempId)),
        );
        if (tempId && (
            tempIdToIdx.has(tempId)
            || dedupedTempIdToCanonicalTempId.has(tempId)
            || dedupedTempIdToActiveId.has(tempId)
            || matchesExistingOrHandle
        )) {
            warnings.push(
                matchesExistingOrHandle
                    ? `Colliding temp_id "${tempId}" on new_edges[${idx}] matches an existing active edge_id; cleared alias.`
                    : `Duplicate temp_id "${tempId}" on new_edges[${idx}]; cleared duplicate alias.`,
            );
            tempId = null;
        }

        const rawCausedByVal = item.caused_by ?? item.causedBy ?? item.caused_by_edge_id ?? item.causedByEdgeId;
        if (rawCausedByVal !== undefined && rawCausedByVal !== null && typeof rawCausedByVal !== 'string') {
            warnings.push(`Stripped non-string caused_by reference on edge "${subjectRaw}".`);
        }
        const rawCausedBy = truncateSurrogateSafe(
            sanitizeStringOnly(rawCausedByVal),
            MAX_ENTITY_LABEL_CHARS,
        ) || null;

        // Validate explicit epistemics + anti-spoofing rules.
        const epistemicByHolder = new Map();
        const rawEpistemics = Array.isArray(item.epistemics) ? item.epistemics : [];
        if (rawEpistemics.length > MAX_EPISTEMICS_PER_EDGE) {
            warnings.push(`Truncated epistemics on new_edges[${idx}] to ${MAX_EPISTEMICS_PER_EDGE}.`);
        }
        for (const rawEp of rawEpistemics.slice(0, MAX_EPISTEMICS_PER_EDGE)) {
            if (!isPlainObject(rawEp)) {
                warnings.push(`Dropped non-object epistemic entry on new_edges[${idx}].`);
                continue;
            }
            const ep = normalizeSchemaObjectKeys(rawEp);
            const holderRaw = truncateSurrogateSafe(
                sanitizeStringOnly(ep.holder ?? ep.holder_raw ?? ep.holderRaw),
                MAX_ENTITY_LABEL_CHARS,
            );
            const holderKey = normalizeLookupKey(holderRaw);
            if (!holderRaw || !holderKey) {
                warnings.push(`Dropped epistemic entry with empty holder on new_edges[${idx}].`);
                continue;
            }

            const epState = normalizeEnumToken(sanitizeStringOnly(ep.epistemic_state ?? ep.epistemicState));
            if (!EPISTEMIC_STATE_SET.has(epState)) {
                warnings.push(`Dropped epistemic entry for "${holderRaw}" with invalid epistemic_state "${epState}".`);
                continue;
            }

            if (
                epState === 'present_in_scene'
                && authoritativePresentKeySet.size > 0
                && !authoritativePresentKeySet.has(holderKey)
            ) {
                warnings.push(`Dropped spoofed present_in_scene epistemic for "${holderRaw}" on new_edges[${idx}]: not in authoritative presentCharacters.`);
                continue;
            }

            const sourceEntityRaw = truncateSurrogateSafe(
                sanitizeStringOnly(ep.source_entity ?? ep.sourceEntity ?? ep.source_entity_raw ?? ep.sourceEntityRaw),
                MAX_ENTITY_LABEL_CHARS,
            );
            const sourceEntityKey = sourceEntityRaw ? normalizeLookupKey(sourceEntityRaw) : '';
            const believedFactRaw = truncateSurrogateSafe(
                sanitizeStringOnly(ep.believed_fact ?? ep.believedFact ?? ep.believed_fact_text ?? ep.believedFactText),
                MAX_BELIEVED_FACT_CHARS,
            );

            if (epState === 'false_belief' && !believedFactRaw) {
                warnings.push(`Dropped false_belief epistemic for "${holderRaw}" on new_edges[${idx}]: missing non-empty believed_fact.`);
                continue;
            }

            const entry = {
                holderKey,
                holderRaw,
                epistemicState: epState,
                sourceEntityKey,
                sourceEntityRaw,
                believedFactText: epState === 'false_belief' ? believedFactRaw : '',
            };

            const existing = epistemicByHolder.get(holderKey);
            if (!existing || EPISTEMIC_PRECEDENCE[epState] > EPISTEMIC_PRECEDENCE[existing.epistemicState]) {
                epistemicByHolder.set(holderKey, entry);
            }
        }

        // Epistemic anti-spoofing: auto-attach `present_in_scene` for authoritative `presentCharacters`
        // on `visibility === 'public'` or `visibility === 'scene_local'` edges.
        // NEVER auto-broadcast `visibility === 'secret'` edges!
        if ((visibility === 'public' || visibility === 'scene_local') && authoritativePresent.length > 0) {
            for (const charName of authoritativePresent) {
                const holderKey = normalizeLookupKey(charName);
                if (!holderKey || epistemicByHolder.has(holderKey)) continue;
                epistemicByHolder.set(holderKey, {
                    holderKey,
                    holderRaw: charName,
                    epistemicState: 'present_in_scene',
                    sourceEntityKey: '',
                    sourceEntityRaw: '',
                    believedFactText: '',
                });
            }
        }

        let edgeSourceMesId = Number.isFinite(safeTargetMesId) ? safeTargetMesId : null;
        if (isMultiTurnBatch) {
            const rawSourceMes = item.source_mes_id ?? item.sourceMesId;
            if (rawSourceMes !== undefined && rawSourceMes !== null && rawSourceMes !== '') {
                const parsedSourceMes = toFiniteNumber(rawSourceMes, NaN);
                if (Number.isFinite(parsedSourceMes)) {
                    edgeSourceMesId = clamp(Math.floor(parsedSourceMes), safeBatchStartMesId, safeTargetMesId);
                }
            }
        }

        const dedupKey = buildEdgeDedupKey({
            subjectKey,
            visibility,
            threadStatus,
            edgeKind,
            factText,
        });
        const builtEpistemics = [...epistemicByHolder.values()];

        // Intra-batch deduplication: collapse identical facts emitted twice in the same reply/batch,
        // upgrading durability (`event` -> `state`/`relationship`) and guarding against backward
        // temporal epistemic bleed across distinct `sourceMesId` slots (M1, L2).
        if (dedupKey && batchDedupIndex.has(dedupKey)) {
            const keptIndices = batchDedupIndex.get(dedupKey);
            let matchedKeptIdx = -1;
            for (const candidateIdx of keptIndices) {
                const candidateEdge = validatedEdges[candidateIdx];
                const differentTurnWithNewEpistemics = candidateEdge.sourceMesId !== edgeSourceMesId
                    && edgeAddsNewEpistemicInfo({ visibility, epistemics: builtEpistemics }, candidateEdge);
                const differentEventOccurrence = eventHasDifferentTemporalOccurrence(
                    {
                        edgeKind,
                        timeEpoch: edgeTemporal.timeEpoch,
                        storyDay: edgeTemporal.storyDay,
                        eventDay: edgeTemporal.eventDay,
                        eventTimeLabel: edgeTemporal.eventTimeLabel,
                    },
                    candidateEdge,
                );
                if (!differentTurnWithNewEpistemics && !differentEventOccurrence) {
                    matchedKeptIdx = candidateIdx;
                    break;
                }
            }
            if (matchedKeptIdx !== -1) {
                const keptEdge = validatedEdges[matchedKeptIdx];
                if (keptEdge.edgeKind === 'event' && (edgeKind === 'state' || edgeKind === 'relationship')) {
                    keptEdge.edgeKind = edgeKind;
                    keptEdge.decayRate = Math.min(keptEdge.decayRate, decayRate);
                }
                const mergedEpByHolder = new Map(keptEdge.epistemics.map(e => [e.holderKey, e]));
                for (const ep of builtEpistemics) {
                    const prev = mergedEpByHolder.get(ep.holderKey);
                    if (!prev || EPISTEMIC_PRECEDENCE[ep.epistemicState] > EPISTEMIC_PRECEDENCE[prev.epistemicState]) {
                        mergedEpByHolder.set(ep.holderKey, ep);
                    }
                }
                keptEdge.epistemics = [...mergedEpByHolder.values()];
                if (tempId) {
                    if (keptEdge.tempId) {
                        dedupedTempIdToCanonicalTempId.set(tempId, keptEdge.tempId);
                    } else {
                        keptEdge.tempId = tempId;
                        tempIdToIdx.set(tempId, matchedKeptIdx);
                    }
                }
                warnings.push(`Deduplicated duplicate new_edges[${idx}] for "${subjectRaw}".`);
                continue;
            }
        }

        // Cross-batch deduplication: skip re-extracted facts that already exist identically in activeEdges
        // (unless explicitly superseded this turn, a distinct temporal occurrence of an `event`,
        // or adding new epistemic information — M1).
        if (dedupKey && activeDedupIndex.has(dedupKey)) {
            const matchingActives = activeDedupIndex.get(dedupKey);
            const duplicateActive = matchingActives.find(existingActive =>
                !eventHasDifferentTemporalOccurrence(
                    {
                        edgeKind,
                        timeEpoch: edgeTemporal.timeEpoch,
                        storyDay: edgeTemporal.storyDay,
                        eventDay: edgeTemporal.eventDay,
                        eventTimeLabel: edgeTemporal.eventTimeLabel,
                    },
                    existingActive,
                )
                && !edgeAddsNewEpistemicInfo({ visibility, epistemics: builtEpistemics }, existingActive),
            );
            if (duplicateActive) {
                if (tempId) {
                    dedupedTempIdToActiveId.set(tempId, getEdgeId(duplicateActive));
                }
                warnings.push(`Skipped duplicate new_edges[${idx}] already active in ledger ("${subjectRaw}").`);
                continue;
            }
        }

        const edgeIdx = validatedEdges.length;
        if (tempId) {
            tempIdToIdx.set(tempId, edgeIdx);
        }
        if (dedupKey) {
            if (!batchDedupIndex.has(dedupKey)) {
                batchDedupIndex.set(dedupKey, []);
            }
            batchDedupIndex.get(dedupKey).push(edgeIdx);
        }

        const validatedEdgeEntry = {
            tempId,
            sourceMesId: edgeSourceMesId,
            subjectKey,
            subjectRaw,
            predicate,
            objectKey,
            objectRaw,
            factText,
            edgeKind,
            validFromTick,
            validUntilTick,
            storyTimeLabel: edgeTimeLabel,
            eventTimeLabel: edgeTemporal.eventTimeLabel,
            timeEpoch: edgeTemporal.timeEpoch,
            storyDay: edgeTemporal.storyDay,
            eventDay: edgeTemporal.eventDay,
            arcId,
            causedByEdgeId: null,
            causedByTempId: null,
            _rawCausedBy: rawCausedBy,
            threadStatus,
            baseSalience,
            decayRate,
            visibility,
            sceneLocationKey: edgeLocationKey,
            confidence,
            epistemics: builtEpistemics,
        };
        if (rawEdgeTimeLabel) {
            Object.defineProperty(validatedEdgeEntry, '_hasExplicitStoryTimeLabel', {
                value: true,
                enumerable: false,
            });
        }
        validatedEdges.push(validatedEdgeEntry);
    }

    const resolveDedupedRef = rawRef => {
        if (typeof rawRef !== 'string' || !rawRef) return rawRef;
        if (dedupedTempIdToCanonicalTempId.has(rawRef)) {
            return dedupedTempIdToCanonicalTempId.get(rawRef);
        }
        if (dedupedTempIdToActiveId.has(rawRef)) {
            return dedupedTempIdToActiveId.get(rawRef);
        }
        return rawRef;
    };

    // 2. Causal DAG Acyclicity Guard on `validatedEdges` (functional graph: out-degree <= 1).
    // Resolve raw `caused_by` references against activeEdges & batch temp_ids first.
    const parentNodeOf = new Map(); // nodeKey -> parentNodeKey | null
    for (const [existingId, existingEdge] of activeEdgeMap.entries()) {
        const parentId = getCausedByEdgeId(existingEdge);
        parentNodeOf.set(`existing:${existingId}`, parentId && activeEdgeMap.has(parentId) ? `existing:${parentId}` : null);
    }

    for (let i = 0; i < validatedEdges.length; i++) {
        const edge = validatedEdges[i];
        const rawRef = resolveDedupedRef(edge._rawCausedBy);
        const nodeKey = `new:${i}`;
        if (!rawRef) {
            parentNodeOf.set(nodeKey, null);
            continue;
        }
        if (edge.tempId && rawRef === edge.tempId) {
            warnings.push(`Stripped self-referencing causal cycle on temp_id "${edge.tempId}".`);
            parentNodeOf.set(nodeKey, null);
            continue;
        }
        if (tempIdToIdx.has(rawRef)) {
            const targetIdx = tempIdToIdx.get(rawRef);
            edge.causedByTempId = rawRef;
            parentNodeOf.set(nodeKey, `new:${targetIdx}`);
        } else {
            const resolvedActiveCauseId = resolveActiveEdgeId(rawRef);
            if (resolvedActiveCauseId) {
                edge.causedByEdgeId = resolvedActiveCauseId;
                parentNodeOf.set(nodeKey, `existing:${resolvedActiveCauseId}`);
            } else {
                warnings.push(`Stripped unknown caused_by reference "${rawRef}" on edge "${edge.subjectRaw}".`);
                parentNodeOf.set(nodeKey, null);
            }
        }
    }

    // Detect & strip every causal link participating in any cycle (`u -> ... -> u`).
    const cyclicNewIndices = new Set();
    for (let i = 0; i < validatedEdges.length; i++) {
        const startNode = `new:${i}`;
        let curr = parentNodeOf.get(startNode);
        const seen = new Set();
        while (curr) {
            if (curr === startNode) {
                cyclicNewIndices.add(i);
                break;
            }
            if (seen.has(curr)) {
                break;
            }
            seen.add(curr);
            curr = parentNodeOf.get(curr) ?? null;
        }
    }

    for (const cyclicIdx of cyclicNewIndices) {
        const edge = validatedEdges[cyclicIdx];
        const refLabel = edge.causedByTempId || edge.causedByEdgeId || edge._rawCausedBy || 'unknown';
        const selfLabel = edge.tempId || `new_edges[${cyclicIdx}]`;
        warnings.push(`Stripped multi-node causal cycle involving "${selfLabel}" -> "${refLabel}".`);
        edge.causedByTempId = null;
        edge.causedByEdgeId = null;
        parentNodeOf.set(`new:${cyclicIdx}`, null);
    }

    // Stable topological ordering so any `temp_id` parent always precedes its `temp_id` child
    // (preserving original order for already-ordered batches and preventing SQLite FK errors).
    const orderedEdges = [];
    const emitted = new Set();
    const visiting = new Set();
    const visitForTopo = idx => {
        if (emitted.has(idx) || visiting.has(idx)) return;
        visiting.add(idx);
        const edge = validatedEdges[idx];
        if (edge.causedByTempId && tempIdToIdx.has(edge.causedByTempId)) {
            visitForTopo(tempIdToIdx.get(edge.causedByTempId));
        }
        visiting.delete(idx);
        if (emitted.has(idx)) return;
        emitted.add(idx);
        const { _rawCausedBy: _omit, ...cleanEdge } = edge;
        if (edge._hasExplicitStoryTimeLabel === true) {
            Object.defineProperty(cleanEdge, '_hasExplicitStoryTimeLabel', {
                value: true,
                enumerable: false,
            });
        }
        orderedEdges.push(cleanEdge);
    };
    for (let i = 0; i < validatedEdges.length; i++) {
        visitForTopo(i);
    }

    const validTempIdSet = new Set(orderedEdges.map(e => e.tempId).filter(Boolean));
    const orderedEdgeByTempId = new Map();
    for (const edge of orderedEdges) {
        if (edge.tempId) {
            orderedEdgeByTempId.set(edge.tempId, edge);
        }
    }

    // 3. Validate `supersede_edges` (capped at MAX_SUPERSESSIONS_PER_TURN, existence,
    //    secret->public isolation (C3), and mutual/cyclic supersession rejection (H4)).
    const rawSupInput = parsed.supersede_edges !== undefined ? parsed.supersede_edges : parsed.supersessions;
    let rawSupersessions = [];
    if (Array.isArray(rawSupInput)) {
        rawSupersessions = rawSupInput;
    } else if (rawSupInput !== undefined && rawSupInput !== null) {
        warnings.push('Field "supersede_edges" was not an array; ignored.');
    }

    if (rawSupersessions.length > effectiveMaxSupersessionsCap) {
        warnings.push(`Truncated supersede_edges from ${rawSupersessions.length} to maximum cap ${effectiveMaxSupersessionsCap}.`);
        rawSupersessions = rawSupersessions.slice(0, effectiveMaxSupersessionsCap);
    }

    const validatedSupersessions = [];
    const seenSupersededIds = new Set();
    const supersededByMap = new Map(); // targetNodeKey -> supersedingNodeKey (for cycle detection)
    for (let idx = 0; idx < rawSupersessions.length; idx++) {
        const rawItem = rawSupersessions[idx];
        const item = typeof rawItem === 'string'
            ? { edge_id: rawItem, reason: 'superseded' }
            : (isPlainObject(rawItem) ? normalizeSchemaObjectKeys(rawItem) : rawItem);
        if (!isPlainObject(item)) {
            warnings.push(`Dropped supersede_edges[${idx}]: entry must be an object or edge_id string.`);
            continue;
        }

        const rawEdgeIdRef = resolveDedupedRef(sanitizeStringOnly(
            item.edge_id ?? item.edgeId ?? item.superseded_edge_id ?? item.supersededEdgeId,
        ));
        const isIntraBatchTarget = Boolean(rawEdgeIdRef && orderedEdgeByTempId.has(rawEdgeIdRef));
        const edgeId = isIntraBatchTarget ? null : resolveActiveEdgeId(rawEdgeIdRef);
        const supersededTempId = isIntraBatchTarget ? rawEdgeIdRef : null;
        if (!isIntraBatchTarget && (!edgeId || !activeEdgeMap.has(edgeId))) {
            warnings.push(`Dropped hallucinated supersede_edges target "${rawEdgeIdRef || '(empty)'}": not found in activeEdges.`);
            continue;
        }
        const targetNodeKey = isIntraBatchTarget ? `temp:${supersededTempId}` : `active:${edgeId}`;
        const targetDisplayRef = supersededTempId || edgeId;
        if (seenSupersededIds.has(targetNodeKey)) {
            continue;
        }

        const rawSupByVal = item.superseded_by ?? item.supersededBy ?? item.superseding_edge_id ?? item.supersedingEdgeId;
        const rawSupBy = resolveDedupedRef(sanitizeStringOnly(rawSupByVal));
        if (rawSupByVal !== undefined && rawSupByVal !== null && typeof rawSupByVal !== 'string') {
            warnings.push(`Cleared non-string superseded_by reference for edge "${targetDisplayRef}".`);
        }
        const targetEdge = isIntraBatchTarget ? orderedEdgeByTempId.get(supersededTempId) : activeEdgeMap.get(edgeId);
        if (!isIntraBatchTarget && isHumanAuthoredEdge(targetEdge)) {
            warnings.push(
                `Dropped supersede_edges[${idx}] for human-authored edge "${targetDisplayRef}": manual or user-edited memories cannot be superseded automatically.`,
            );
            continue;
        }
        const targetVis = getVisibility(targetEdge);
        const targetKind = getEdgeKind(targetEdge);
        let supersedingEdgeId = null;
        let supersedingTempId = null;
        if (rawSupBy) {
            const isBatchTempSupBy = orderedEdgeByTempId.has(rawSupBy);
            const resolvedSupByActiveId = !isBatchTempSupBy ? resolveActiveEdgeId(rawSupBy) : null;
            if (
                (isBatchTempSupBy && isIntraBatchTarget && rawSupBy === supersededTempId)
                || (!isBatchTempSupBy && !isIntraBatchTarget && (rawSupBy === edgeId || resolvedSupByActiveId === edgeId))
            ) {
                warnings.push(`Dropped self-superseding cycle on supersede_edges[${idx}] for edge "${targetDisplayRef}".`);
                continue;
            }
            if (isBatchTempSupBy) {
                supersedingTempId = rawSupBy;
            } else if (resolvedSupByActiveId) {
                supersedingEdgeId = resolvedSupByActiveId;
            } else if (
                targetVis === 'public'
                && (
                    rawSecretTempIds.has(rawSupBy)
                    || rawSecretTempIds.has(truncateSurrogateSafe(rawSupBy, MAX_TEMP_ID_CHARS))
                )
            ) {
                warnings.push(
                    `Dropped supersede_edges[${idx}] for public edge "${targetDisplayRef}": dropped/truncated non-public edge "${rawSupBy}" cannot supersede a public edge.`,
                );
                continue;
            } else if (
                targetVis === 'scene_local'
                && (
                    rawStrictSecretTempIds.has(rawSupBy)
                    || rawStrictSecretTempIds.has(truncateSurrogateSafe(rawSupBy, MAX_TEMP_ID_CHARS))
                )
            ) {
                warnings.push(
                    `Dropped supersede_edges[${idx}] for scene_local edge "${targetDisplayRef}": dropped/truncated secret edge "${rawSupBy}" cannot supersede a scene_local edge.`,
                );
                continue;
            } else if (
                targetKind !== 'belief'
                && (
                    rawBeliefTempIds.has(rawSupBy)
                    || rawBeliefTempIds.has(truncateSurrogateSafe(rawSupBy, MAX_TEMP_ID_CHARS))
                )
            ) {
                warnings.push(
                    `Dropped supersede_edges[${idx}] for ${targetKind} edge "${targetDisplayRef}": dropped/truncated belief edge "${rawSupBy}" cannot supersede non-belief canon.`,
                );
                continue;
            } else {
                warnings.push(`Cleared unknown superseded_by reference "${rawSupBy}" for edge "${targetDisplayRef}".`);
            }
        }

        const supersedingEdge = supersedingTempId
            ? orderedEdgeByTempId.get(supersedingTempId)
            : (supersedingEdgeId ? activeEdgeMap.get(supersedingEdgeId) : null);

        // M8a: A subjective `belief` edge may ONLY supersede another `belief` edge (never objective canon).
        if (supersedingEdge) {
            const supersedingKind = getEdgeKind(supersedingEdge);
            if (supersedingKind === 'belief' && targetKind !== 'belief') {
                warnings.push(
                    `Dropped supersede_edges[${idx}] for ${targetKind} edge "${targetDisplayRef}": belief edge "${supersedingTempId || supersedingEdgeId}" cannot supersede non-belief canon.`,
                );
                continue;
            }
        }

        // C3: Non-public (`secret` or `scene_local`) edges may NEVER supersede a `public` edge,
        // and `secret` edges may NEVER supersede a `scene_local` edge (prevents epistemic leaks).
        const supersedingVis = supersedingEdge ? getVisibility(supersedingEdge) : null;
        if (targetVis === 'public' && supersedingVis && supersedingVis !== 'public') {
            warnings.push(
                `Dropped supersede_edges[${idx}] for public edge "${targetDisplayRef}": ${supersedingVis} edge "${supersedingTempId || supersedingEdgeId}" cannot supersede a public edge.`,
            );
            continue;
        }
        if (targetVis === 'scene_local' && supersedingVis === 'secret') {
            warnings.push(
                `Dropped supersede_edges[${idx}] for scene_local edge "${targetDisplayRef}": secret edge "${supersedingTempId || supersedingEdgeId}" cannot supersede a scene_local edge.`,
            );
            continue;
        }

        // M8b: Monotonic temporal direction — reject supersession when superseding edge (or current turn)
        // is strictly older than the superseded active edge (`newTick < oldTick`, or `newMesId < oldMesId`).
        const oldTick = hasExplicitValidFromTick(targetEdge) ? getValidFromTick(targetEdge) : NaN;
        const oldMesId = hasExplicitSourceMesId(targetEdge) ? getSourceMesId(targetEdge) : NaN;
        if (supersedingEdge) {
            const newTick = hasExplicitValidFromTick(supersedingEdge) ? getValidFromTick(supersedingEdge) : NaN;
            const newMesId = hasExplicitSourceMesId(supersedingEdge)
                ? getSourceMesId(supersedingEdge)
                : safeTargetMesId;
            const hasBothTicks = Number.isFinite(newTick) && Number.isFinite(oldTick);
            const hasBothMesIds = Number.isFinite(newMesId) && Number.isFinite(oldMesId);
            const isInvertedTick = hasBothTicks && newTick < oldTick;
            const isInvertedMes = hasBothMesIds && (!hasBothTicks || newTick === oldTick) && newMesId < oldMesId;
            if (isInvertedTick || isInvertedMes) {
                warnings.push(
                    `Dropped inverted temporal supersede_edges[${idx}] ("${targetDisplayRef}" [tick=${Number.isFinite(oldTick) ? oldTick : '?'}, mes=${Number.isFinite(oldMesId) ? oldMesId : '?'}] ` +
                    `cannot be superseded by older "${supersedingTempId || supersedingEdgeId}" [tick=${Number.isFinite(newTick) ? newTick : '?'}, mes=${Number.isFinite(newMesId) ? newMesId : '?'}]).`,
                );
                continue;
            }
        } else {
            const isInvertedDefaultTick = Number.isFinite(oldTick) && safeDefaultTick < oldTick;
            const isInvertedDefaultMes = Number.isFinite(safeTargetMesId) && Number.isFinite(oldMesId)
                && (!Number.isFinite(oldTick) || safeDefaultTick === oldTick)
                && safeTargetMesId < oldMesId;
            if (isInvertedDefaultTick || isInvertedDefaultMes) {
                warnings.push(
                    `Dropped inverted temporal supersede_edges[${idx}] for newer edge "${targetDisplayRef}" at tick=${safeDefaultTick}.`,
                );
                continue;
            }
        }

        // H4: Reject mutual or multi-hop supersession cycles (`e1 <-> e2`, `e1 -> e2 -> e3 -> e1`), including intra-batch temp_ids.
        const supersedingNodeKey = supersedingTempId
            ? `temp:${supersedingTempId}`
            : (supersedingEdgeId ? `active:${supersedingEdgeId}` : null);
        if (supersedingNodeKey) {
            let curr = supersedingNodeKey;
            let createsCycle = false;
            const visited = new Set();
            while (curr) {
                if (curr === targetNodeKey) {
                    createsCycle = true;
                    break;
                }
                if (visited.has(curr)) break;
                visited.add(curr);
                curr = supersededByMap.get(curr) ?? null;
            }
            if (createsCycle) {
                warnings.push(
                    `Dropped cyclic supersede_edges[${idx}] ("${targetDisplayRef}" -> "${supersedingTempId || supersedingEdgeId}") to prevent mutual annihilation.`,
                );
                continue;
            }
        }

        const rawReasonVal = item.reason;
        let reason = 'superseded';
        if (rawReasonVal === undefined || rawReasonVal === null) {
            reason = 'superseded';
        } else if (typeof rawReasonVal !== 'string') {
            warnings.push(`Clamped non-string supersession reason on "${targetDisplayRef}" to "superseded".`);
            reason = 'superseded';
        } else {
            const rawReason = normalizeEnumToken(rawReasonVal);
            if (!rawReason) {
                reason = 'superseded';
            } else if (SUPERSESSION_REASON_SET.has(rawReason)) {
                reason = rawReason;
            } else {
                warnings.push(`Clamped invalid supersession reason "${rawReason}" on "${targetDisplayRef}" to "superseded".`);
                reason = 'superseded';
            }
        }

        seenSupersededIds.add(targetNodeKey);
        if (supersedingNodeKey) {
            supersededByMap.set(targetNodeKey, supersedingNodeKey);
        }

        validatedSupersessions.push({
            supersededEdgeId: edgeId,
            ...(supersededTempId ? { supersededTempId } : {}),
            supersedingEdgeId,
            supersedingTempId,
            reason,
            supersededAtTick: safeDefaultTick,
        });
    }

    // 4. Validate `thread_updates` (capped at effectiveMaxThreadUpdatesCap, existence & cycle checked).
    const rawThreadInput = parsed.thread_updates !== undefined ? parsed.thread_updates : parsed.threadUpdates;
    let rawThreadUpdates = [];
    if (Array.isArray(rawThreadInput)) {
        rawThreadUpdates = rawThreadInput;
    } else if (rawThreadInput !== undefined && rawThreadInput !== null) {
        warnings.push('Field "thread_updates" was not an array; ignored.');
    }

    if (rawThreadUpdates.length > effectiveMaxThreadUpdatesCap) {
        warnings.push(`Truncated thread_updates from ${rawThreadUpdates.length} to maximum cap ${effectiveMaxThreadUpdatesCap}.`);
        rawThreadUpdates = rawThreadUpdates.slice(0, effectiveMaxThreadUpdatesCap);
    }

    const validatedThreadUpdates = [];
    const seenThreadUpdateIds = new Set();
    for (let idx = 0; idx < rawThreadUpdates.length; idx++) {
        const rawItem = rawThreadUpdates[idx];
        if (!isPlainObject(rawItem)) {
            warnings.push(`Dropped thread_updates[${idx}]: entry must be an object.`);
            continue;
        }
        const item = normalizeSchemaObjectKeys(rawItem);

        const rawThreadEdgeRef = resolveDedupedRef(sanitizeStringOnly(item.edge_id ?? item.edgeId));
        const isIntraBatchThread = Boolean(rawThreadEdgeRef && orderedEdgeByTempId.has(rawThreadEdgeRef));
        const edgeId = isIntraBatchThread ? null : resolveActiveEdgeId(rawThreadEdgeRef);
        const targetThreadTempId = isIntraBatchThread ? rawThreadEdgeRef : null;
        if (!isIntraBatchThread && (!edgeId || !activeEdgeMap.has(edgeId))) {
            warnings.push(`Dropped hallucinated thread_updates target "${rawThreadEdgeRef || '(empty)'}": not found in activeEdges.`);
            continue;
        }
        if (isIntraBatchThread) {
            const intraTarget = orderedEdgeByTempId.get(targetThreadTempId);
            if (intraTarget && intraTarget.edgeKind !== 'plot_thread') {
                warnings.push(
                    `Dropped thread_updates[${idx}] for non-plot_thread (${intraTarget.edgeKind}) temp_id "${targetThreadTempId}".`,
                );
                continue;
            }
        } else {
            const activeTarget = activeEdgeMap.get(edgeId);
            const rawActiveKindVal = activeTarget?.edgeKind ?? activeTarget?.edge_kind;
            const explicitActiveKind = typeof rawActiveKindVal === 'string'
                ? normalizeEnumToken(rawActiveKindVal)
                : '';
            if (explicitActiveKind && explicitActiveKind !== 'plot_thread' && !isUnresolvedThreadEdge(activeTarget)) {
                warnings.push(
                    `Dropped thread_updates[${idx}] for non-plot_thread (${explicitActiveKind}) active edge "${edgeId}".`,
                );
                continue;
            }
        }
        const threadDedupeKey = isIntraBatchThread ? `temp:${targetThreadTempId}` : `active:${edgeId}`;
        const threadDisplayRef = targetThreadTempId || edgeId;
        if (seenThreadUpdateIds.has(threadDedupeKey)) {
            continue;
        }

        const status = normalizeEnumToken(sanitizeStringOnly(item.thread_status ?? item.threadStatus ?? item.status));
        if (!UPDATABLE_THREAD_STATUS_SET.has(status)) {
            warnings.push(`Dropped thread_updates[${idx}] for "${threadDisplayRef}": invalid thread_status "${status}".`);
            continue;
        }
        seenThreadUpdateIds.add(threadDedupeKey);

        const rawCausedByVal = item.caused_by ?? item.causedBy ?? item.caused_by_edge_id ?? item.causedByEdgeId;
        if (rawCausedByVal !== undefined && rawCausedByVal !== null && typeof rawCausedByVal !== 'string') {
            warnings.push(`Cleared non-string caused_by reference in thread_updates for "${threadDisplayRef}".`);
        }
        const rawCausedBy = resolveDedupedRef(sanitizeStringOnly(rawCausedByVal));
        let causedByEdgeId = null;
        let causedByTempId = null;
        if (rawCausedBy) {
            const isBatchTempCause = validTempIdSet.has(rawCausedBy);
            const resolvedCauseActiveId = !isBatchTempCause ? resolveActiveEdgeId(rawCausedBy) : null;
            const targetCausalKey = isIntraBatchThread
                ? `new:${tempIdToIdx.get(targetThreadTempId)}`
                : `existing:${edgeId}`;
            if (
                (isBatchTempCause && isIntraBatchThread && rawCausedBy === targetThreadTempId)
                || (!isBatchTempCause && !isIntraBatchThread && (rawCausedBy === edgeId || resolvedCauseActiveId === edgeId))
            ) {
                warnings.push(`Stripped self-referencing causal cycle in thread_updates for "${threadDisplayRef}".`);
            } else if (isBatchTempCause) {
                // Ensure the referenced batch edge does not already descend from target thread edge
                const batchIdx = tempIdToIdx.get(rawCausedBy);
                let curr = `new:${batchIdx}`;
                let wouldCycle = false;
                const seen = new Set();
                while (curr) {
                    if (curr === targetCausalKey) {
                        wouldCycle = true;
                        break;
                    }
                    if (seen.has(curr)) break;
                    seen.add(curr);
                    curr = parentNodeOf.get(curr) ?? null;
                }
                if (wouldCycle) {
                    warnings.push(`Stripped causal cycle in thread_updates for "${threadDisplayRef}" -> "${rawCausedBy}".`);
                } else {
                    causedByTempId = rawCausedBy;
                    parentNodeOf.set(targetCausalKey, `new:${batchIdx}`);
                }
            } else if (resolvedCauseActiveId) {
                let curr = `existing:${resolvedCauseActiveId}`;
                let wouldCycle = false;
                const seen = new Set();
                while (curr) {
                    if (curr === targetCausalKey) {
                        wouldCycle = true;
                        break;
                    }
                    if (seen.has(curr)) break;
                    seen.add(curr);
                    curr = parentNodeOf.get(curr) ?? null;
                }
                if (wouldCycle) {
                    warnings.push(`Stripped causal cycle in thread_updates for "${threadDisplayRef}" -> "${resolvedCauseActiveId}".`);
                } else {
                    causedByEdgeId = resolvedCauseActiveId;
                    parentNodeOf.set(targetCausalKey, `existing:${resolvedCauseActiveId}`);
                }
            } else {
                warnings.push(`Cleared unknown caused_by reference "${rawCausedBy}" in thread_updates for "${threadDisplayRef}".`);
            }
        }

        validatedThreadUpdates.push({
            edgeId,
            ...(targetThreadTempId ? { targetThreadTempId } : {}),
            status,
            threadStatus: status,
            causedByEdgeId,
            causedByTempId,
        });
    }

    return {
        ok: true,
        error: null,
        statusCode: 200,
        warnings,
        delta: {
            storyTimeLabel,
            daysElapsed: clockTransition.daysElapsed,
            timeSkipUnspecified: clockTransition.epochBumped,
            timeEpoch: endClock.timeEpoch,
            storyDay: endClock.storyDay,
            clockAdvanced: clockTransition.advanced,
            sceneLocation,
            presentCharacters: deltaPresentCharacters,
            edges: orderedEdges,
            supersessions: validatedSupersessions,
            threadUpdates: validatedThreadUpdates,
        },
    };
}

/**
 * Pure deterministic salience scorer in `[0, 1]`.
 *
 * Exact §5.3 mathematical model:
 *   - Routine minor events decay below `0.05` over 500+ turns.
 *   - Unresolved `open` / `progressed` plot threads retain a hard floor `>= 0.45` indefinitely.
 *   - Resolved / abandoned threads decay cleanly below `0.05`.
 *   - Enduring `state` / `relationship` edges decay slowly with a `0.12` floor.
 *   - Spaced-repetition `recallCount` slows decay and applies a recency reinforcement boost.
 *   - Active story-arc anchor bonus (`+0.10`) boosts edges belonging to unresolved arcs.
 */
export function computeEffectiveSalience(edge, {
    currentTick = 0,
    activeArcIds = null,
} = {}) {
    if (!edge || typeof edge !== 'object') return 0;

    const safeCurrentTick = toFiniteNumber(currentTick, 0);
    const validFromTick = toFiniteNumber(edge.validFromTick ?? edge.valid_from_tick, 0);
    const lastRecalledTick = toFiniteNumber(edge.lastRecalledTick ?? edge.last_recalled_tick, 0);

    const age = Math.max(0, safeCurrentTick - validFromTick) * 0.5;
    const recencyAge = Math.max(0, safeCurrentTick - Math.max(validFromTick, lastRecalledTick)) * 0.5;
    const base = clamp(toFiniteNumber(edge.baseSalience ?? edge.base_salience, 0.5), 0.05, 1.0);
    const recallCount = Math.max(0, toFiniteNumber(edge.recallCount ?? edge.recall_count, 0));

    const threadStatus = getThreadStatus(edge);
    const edgeKind = getEdgeKind(edge);
    const isOpenThread = (
        threadStatus === 'open'
        || threadStatus === 'progressed'
        || (edgeKind === 'plot_thread' && threadStatus !== 'resolved' && threadStatus !== 'abandoned')
    );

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
        const rawDecay = edge.decayRate ?? edge.decay_rate;
        const parsedDecay = toFiniteNumber(rawDecay, 0.018);
        lambda = Math.max(0.014, parsedDecay >= 0 ? parsedDecay : 0.018);
        floor = 0.0;
    }

    const effectiveLambda = lambda / (1 + 0.35 * Math.log1p(recallCount));
    const recencyBoost = recallCount > 0
        ? 0.12 * Math.exp(-0.04 * recencyAge) * Math.min(1, recallCount / 3)
        : 0;

    const arcId = getArcId(edge);
    let hasActiveArc = false;
    if (arcId && activeArcIds) {
        if (activeArcIds instanceof Set) {
            hasActiveArc = activeArcIds.has(arcId);
        } else if (Array.isArray(activeArcIds)) {
            hasActiveArc = activeArcIds.includes(arcId);
        }
    }
    const arcBonus = hasActiveArc ? 0.10 : 0;

    const rawScore = Math.max(
        floor,
        base * Math.exp(-effectiveLambda * age) + recencyBoost + arcBonus,
    );
    return clamp(rawScore, 0, 1);
}

function compareIndexedCausalNodes(a, b) {
    const tickDiff = a.tick - b.tick;
    if (tickDiff !== 0) return tickDiff;
    const mesDiff = a.mesId - b.mesId;
    if (mesDiff !== 0) return mesDiff;
    if (a.id === b.id) return 0;
    return a.id.localeCompare(b.id);
}

function buildCausalGraphIndex(edges, {
    escapeMacros = false,
    includeSecretFalseBeliefs = false,
    epistemicFilter = null,
    projectEdges = false,
} = {}) {
    const list = Array.isArray(edges) ? edges : [];
    const nodesById = new Map();
    const fmt = escapeMacros ? val => escapePromptTokens(val ?? '') : val => String(val ?? '');

    for (const edge of list) {
        if (!edge || typeof edge !== 'object') continue;
        if (!includeSecretFalseBeliefs && edge.isFalseBelief && getVisibility(edge) !== 'public') {
            continue;
        }
        if (typeof epistemicFilter === 'function' && !epistemicFilter(edge)) {
            continue;
        }
        const id = getEdgeId(edge);
        if (!id) continue;
        const tick = getValidFromTick(edge);
        const mesId = getSourceMesId(edge);
        let projected = null;
        if (projectEdges) {
            const isFb = Boolean(edge.isFalseBelief ?? edge.is_false_belief);
            const maskClock = isFb && getVisibility(edge) !== 'public';
            const rawEventTime = isFb
                ? ''
                : (edge.eventTimeLabel !== undefined ? edge.eventTimeLabel : edge.event_time_label);
            const cleanEventTime = typeof rawEventTime === 'string' && rawEventTime
                ? sanitizeEventTimeLabel(rawEventTime)
                : '';
            const rawEventDay = isFb
                ? null
                : (edge.eventDay !== undefined ? edge.eventDay : edge.event_day);
            const cleanEventDay = rawEventDay !== undefined && rawEventDay !== null && rawEventDay !== ''
                ? sanitizeEventDay(rawEventDay)
                : null;
            const rawEpoch = maskClock ? 0 : (edge.timeEpoch !== undefined ? edge.timeEpoch : edge.time_epoch);
            const rawDay = maskClock ? 0 : (edge.storyDay !== undefined ? edge.storyDay : edge.story_day);
            const clock = (rawEpoch || rawDay)
                ? normalizeNarrativeClock({ timeEpoch: rawEpoch, storyDay: rawDay })
                : DEFAULT_NARRATIVE_CLOCK;
            projected = {
                edgeId: id,
                factText: fmt(edge.factText ?? edge.fact_text ?? ''),
                subjectRaw: fmt(edge.subjectRaw ?? edge.subject_raw ?? edge.subject ?? ''),
                predicate: fmt(edge.predicate ?? ''),
                objectRaw: fmt(edge.objectRaw ?? edge.object_raw ?? edge.object ?? ''),
                validFromTick: tick,
                storyTimeLabel: fmt(edge.storyTimeLabel ?? edge.story_time_label ?? ''),
                eventTimeLabel: cleanEventTime ? fmt(cleanEventTime) : '',
                timeEpoch: clock.timeEpoch,
                storyDay: clock.storyDay,
                eventDay: cleanEventDay,
                threadStatus: edge.threadStatus ?? edge.thread_status ?? 'none',
            };
        }
        nodesById.set(id, {
            id,
            edge,
            projected,
            rawParentId: getCausedByEdgeId(edge),
            parentNode: null,
            children: [],
            tick,
            mesId,
        });
    }

    for (const node of nodesById.values()) {
        if (!node.rawParentId) continue;
        const parentNode = nodesById.get(node.rawParentId) ?? null;
        if (!parentNode) continue;
        node.parentNode = parentNode;
        parentNode.children.push(node);
    }

    for (const node of nodesById.values()) {
        if (node.children.length > 1) {
            node.children.sort(compareIndexedCausalNodes);
        }
    }

    return nodesById;
}

function traverseIndexedCausalChain(nodesById, cleanAnchorId, safeMaxDepth, {
    useProjected = false,
    ancestorMemo = null,
} = {}) {
    const anchorNode = nodesById.get(cleanAnchorId);
    if (!anchorNode) {
        return {
            anchorEdgeId: cleanAnchorId,
            chain: [],
            depth: 0,
            hasCycleWarning: false,
        };
    }

    const pickItem = node => (useProjected ? node.projected : node.edge);

    if (safeMaxDepth === 0 || (!anchorNode.parentNode && anchorNode.children.length === 0 && anchorNode.rawParentId !== cleanAnchorId)) {
        return {
            anchorEdgeId: cleanAnchorId,
            chain: [pickItem(anchorNode)],
            depth: 1,
            hasCycleWarning: false,
        };
    }

    let hasCycleWarning = false;
    const visited = new Set([cleanAnchorId]);

    // Walk backward toward root causes (reusing cycle-free rooted-tree ancestor paths in O(1)).
    let ancestorNodes;
    const ancestorsReversed = [];
    let current = anchorNode;
    let terminatedInRootedTree = false;
    let hitMemoSuffix = null;
    for (let step = 0; step < safeMaxDepth; step++) {
        const rawParentId = current.rawParentId;
        if (!rawParentId) {
            terminatedInRootedTree = true;
            break;
        }
        if (visited.has(rawParentId)) {
            hasCycleWarning = true;
            break;
        }
        const parentNode = current.parentNode;
        if (!parentNode) {
            terminatedInRootedTree = true;
            break;
        }
        const cachedParentAncestors = ancestorMemo ? ancestorMemo.get(parentNode.id) : undefined;
        if (cachedParentAncestors !== undefined) {
            visited.add(parentNode.id);
            ancestorsReversed.push(parentNode);
            const remainingBudget = safeMaxDepth - (step + 1);
            if (remainingBudget > 0 && cachedParentAncestors.length > 0) {
                hitMemoSuffix = cachedParentAncestors.length > remainingBudget
                    ? cachedParentAncestors.slice(cachedParentAncestors.length - remainingBudget)
                    : cachedParentAncestors;
                for (let k = 0; k < hitMemoSuffix.length; k++) {
                    visited.add(hitMemoSuffix[k].id);
                }
            }
            terminatedInRootedTree = true;
            break;
        }
        visited.add(parentNode.id);
        ancestorsReversed.push(parentNode);
        current = parentNode;
        if (step + 1 === safeMaxDepth && (!current.rawParentId || !current.parentNode)) {
            terminatedInRootedTree = true;
        }
    }
    const immediateAncestors = ancestorsReversed.reverse();
    ancestorNodes = hitMemoSuffix
        ? [...hitMemoSuffix, ...immediateAncestors]
        : immediateAncestors;
    if (ancestorMemo && !hasCycleWarning && terminatedInRootedTree) {
        ancestorMemo.set(cleanAnchorId, ancestorNodes);
    }

    // Walk forward toward downstream consequences (BFS up to `safeMaxDepth` hops from anchor).
    const descendants = [];
    let maxForwardDepth = 0;
    if (anchorNode.children.length > 0) {
        const queue = [{ node: anchorNode, hop: 0 }];
        let qIdx = 0;
        let needsHopSort = false;
        while (qIdx < queue.length) {
            const { node, hop } = queue[qIdx++];
            if (hop >= safeMaxDepth) continue;
            const children = node.children;
            if (children.length > 1 && hop + 1 < safeMaxDepth) {
                needsHopSort = true;
            }
            for (let c = 0; c < children.length; c++) {
                const childNode = children[c];
                if (visited.has(childNode.id)) {
                    hasCycleWarning = true;
                    continue;
                }
                visited.add(childNode.id);
                const nextHop = hop + 1;
                if (nextHop > maxForwardDepth) {
                    maxForwardDepth = nextHop;
                }
                descendants.push({ node: childNode, hop: nextHop });
                if (nextHop < safeMaxDepth && childNode.children.length > 0) {
                    queue.push({ node: childNode, hop: nextHop });
                }
            }
        }
        if (needsHopSort && descendants.length > 1) {
            descendants.sort((a, b) => (a.hop - b.hop) || compareIndexedCausalNodes(a.node, b.node));
        }
    }

    const chain = new Array(ancestorNodes.length + 1 + descendants.length);
    let outIdx = 0;
    for (let i = 0; i < ancestorNodes.length; i++) {
        chain[outIdx++] = pickItem(ancestorNodes[i]);
    }
    chain[outIdx++] = pickItem(anchorNode);
    for (let i = 0; i < descendants.length; i++) {
        chain[outIdx++] = pickItem(descendants[i].node);
    }

    return {
        anchorEdgeId: cleanAnchorId,
        chain,
        depth: 1 + ancestorNodes.length + maxForwardDepth,
        hasCycleWarning,
    };
}

/**
 * Walks `causedByEdgeId` backward (ancestors) and forward (descendants) with cycle detection.
 * Returns chronological chain ordered `root-cause -> ... -> anchor -> ... -> outcomes`.
 */
export function buildCausalChain(edges, anchorEdgeId, { maxDepth = 6 } = {}) {
    const cleanAnchorId = sanitizeInlineText(anchorEdgeId);
    const safeMaxDepth = clamp(Math.floor(toFiniteNumber(maxDepth, 6)), 0, 64);
    const nodesById = buildCausalGraphIndex(edges, { includeSecretFalseBeliefs: true, projectEdges: false });
    return traverseIndexedCausalChain(nodesById, cleanAnchorId, safeMaxDepth, { useProjected: false });
}

/**
 * Batch `O(N · maxDepth)` causal chain builder (M12).
 * Indexes `byId` and sorted `children` ONCE across `edges` instead of rebuilding the graph
 * per anchor edge (`<5ms` at 600–2,000 edges vs `116ms–1.3s` for `O(N²)` per-edge rebuilds).
 *
 * Supports both `(edges, targetEdgeIds, opts)` and `(edges, opts)` signatures.
 */
export function buildCausalChainsMap(edges, targetEdgeIdsOrOpts = undefined, maybeOpts = undefined) {
    const out = {};
    if (!Array.isArray(edges) || edges.length === 0) return out;

    let explicitTargetIds = null;
    let opts = {};
    if (Array.isArray(targetEdgeIdsOrOpts) || targetEdgeIdsOrOpts instanceof Set) {
        explicitTargetIds = targetEdgeIdsOrOpts;
        opts = isPlainObject(maybeOpts) ? maybeOpts : {};
    } else if (isPlainObject(targetEdgeIdsOrOpts)) {
        opts = targetEdgeIdsOrOpts;
        if (Array.isArray(opts.targetEdgeIds) || opts.targetEdgeIds instanceof Set) {
            explicitTargetIds = opts.targetEdgeIds;
        }
    } else if (isPlainObject(maybeOpts)) {
        opts = maybeOpts;
        if (Array.isArray(opts.targetEdgeIds) || opts.targetEdgeIds instanceof Set) {
            explicitTargetIds = opts.targetEdgeIds;
        }
    }

    const safeMaxDepth = clamp(Math.floor(toFiniteNumber(opts.maxDepth, 6)), 0, 64);
    const escapeMacros = opts.escapeMacros === true;
    const includeSingletons = opts.includeSingletons === true;
    const rawEdges = opts.rawEdges === true;
    const includeSecretFalseBeliefs = opts.includeSecretFalseBeliefs === true;
    const epistemicFilter = typeof opts.epistemicFilter === 'function' ? opts.epistemicFilter : null;

    const nodesById = buildCausalGraphIndex(edges, {
        escapeMacros,
        includeSecretFalseBeliefs,
        epistemicFilter,
        projectEdges: !rawEdges,
    });
    if (nodesById.size === 0) return out;

    const ancestorMemo = new Map();
    const isAllIndexedKeys = explicitTargetIds === null;
    const targetIterable = isAllIndexedKeys ? nodesById.keys() : explicitTargetIds;
    const seen = isAllIndexedKeys ? null : new Set();

    for (const rawId of targetIterable) {
        let id;
        if (isAllIndexedKeys) {
            id = rawId;
        } else {
            if (typeof rawId !== 'string') continue;
            id = sanitizeFastId(rawId);
            if (!id || seen.has(id)) continue;
            seen.add(id);
        }

        const anchorNode = nodesById.get(id);
        if (!anchorNode) continue;

        // Fast O(1) singleton skip when node has no in-graph parent, no children, and no self-loop.
        if (
            !includeSingletons
            && (safeMaxDepth === 0 || (!anchorNode.parentNode && anchorNode.children.length === 0 && anchorNode.rawParentId !== id))
        ) {
            continue;
        }

        const built = traverseIndexedCausalChain(nodesById, id, safeMaxDepth, {
            useProjected: !rawEdges,
            ancestorMemo,
        });
        if (!includeSingletons && built.chain.length <= 1) continue;

        Object.defineProperty(out, id, {
            value: {
                anchorEdgeId: built.anchorEdgeId,
                depth: built.depth,
                hasCycleWarning: Boolean(built.hasCycleWarning),
                chain: built.chain,
            },
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }

    return out;
}

/**
 * Groups active edges by `arcId` and computes progression telemetry + causal depth + salience.
 */
export function summarizeStoryArcs(edges, { currentTick = 0 } = {}) {
    const safeCurrentTick = toFiniteNumber(currentTick, 0);
    const list = Array.isArray(edges) ? edges.filter(e => e && typeof e === 'object') : [];

    const byArc = new Map();
    const activeArcIds = new Set();

    for (const edge of list) {
        const arcId = getArcId(edge);
        if (!arcId) continue;
        if (!byArc.has(arcId)) {
            byArc.set(arcId, []);
        }
        byArc.get(arcId).push(edge);
        if (isUnresolvedThreadEdge(edge)) {
            activeArcIds.add(arcId);
        }
    }

    // Iterative O(V) functional-graph walk: zero recursion overflow on 15,000+ chains
    // and exact cycle lengths (1 on self-loops, 2 on 2-node cycles) (M17).
    const computeArcChainDepth = arcEdges => {
        const edgeById = new Map();
        for (const e of arcEdges) {
            const id = getEdgeId(e);
            if (id) edgeById.set(id, e);
        }
        if (edgeById.size === 0) {
            return arcEdges.length > 0 ? 1 : 0;
        }

        const depth = new Map();
        let maxDepth = 0;

        for (const startId of edgeById.keys()) {
            if (depth.has(startId)) continue;

            const path = [];
            const pathIndex = new Map();
            let curr = startId;

            while (curr && !depth.has(curr) && !pathIndex.has(curr)) {
                pathIndex.set(curr, path.length);
                path.push(curr);
                const edge = edgeById.get(curr);
                const parentId = edge ? getCausedByEdgeId(edge) : null;
                curr = (parentId && edgeById.has(parentId)) ? parentId : null;
            }

            let tailDepth = 0;
            let prefixEnd = path.length;

            if (curr && depth.has(curr)) {
                tailDepth = depth.get(curr);
            } else if (curr && pathIndex.has(curr)) {
                const cycleStart = pathIndex.get(curr);
                const cycleLen = path.length - cycleStart;
                for (let i = cycleStart; i < path.length; i++) {
                    depth.set(path[i], cycleLen);
                    if (cycleLen > maxDepth) maxDepth = cycleLen;
                }
                tailDepth = cycleLen;
                prefixEnd = cycleStart;
            }

            let d = tailDepth;
            for (let i = prefixEnd - 1; i >= 0; i--) {
                d += 1;
                depth.set(path[i], d);
                if (d > maxDepth) maxDepth = d;
            }
        }

        return maxDepth || (arcEdges.length > 0 ? 1 : 0);
    };

    const summaries = [];
    for (const [arcId, arcEdges] of byArc.entries()) {
        const sortedEdges = [...arcEdges].sort(compareEdgesChronologically);
        let openCount = 0;
        let progressedCount = 0;
        let resolvedCount = 0;
        let maxSalience = 0;
        let latestTick = 0;

        for (const edge of sortedEdges) {
            const status = getThreadStatus(edge);
            const kind = getEdgeKind(edge);
            if (status === 'open' || (kind === 'plot_thread' && status === 'none')) {
                openCount += 1;
            } else if (status === 'progressed') {
                progressedCount += 1;
            } else if (status === 'resolved') {
                resolvedCount += 1;
            }

            const sal = computeEffectiveSalience(edge, { currentTick: safeCurrentTick, activeArcIds });
            if (sal > maxSalience) maxSalience = sal;
            const tick = getValidFromTick(edge);
            if (tick > latestTick) latestTick = tick;
        }

        const isUnresolved = (openCount + progressedCount) > 0;
        summaries.push({
            arcId,
            totalEdges: sortedEdges.length,
            openCount,
            progressedCount,
            resolvedCount,
            isUnresolved,
            maxSalience,
            latestTick,
            chainDepth: computeArcChainDepth(sortedEdges),
            edges: sortedEdges,
        });
    }

    summaries.sort((a, b) => {
        if (a.isUnresolved !== b.isUnresolved) return a.isUnresolved ? -1 : 1;
        if (b.maxSalience !== a.maxSalience) return b.maxSalience - a.maxSalience;
        if (b.latestTick !== a.latestTick) return b.latestTick - a.latestTick;
        return a.arcId.localeCompare(b.arcId);
    });

    return summaries;
}

function ledgerBranchExists(ledger, branchId) {
    if (typeof ledger.hasBranch === 'function') {
        return Boolean(ledger.hasBranch(branchId));
    }
    if (ledger.branches instanceof Map) {
        return ledger.branches.has(branchId);
    }
    return true;
}

function hasPriorTurnRowsInLedger(ledger, branchId, mesId, swipeId) {
    if (mesId < 0 || swipeId < 0) return false;
    if (typeof ledger.hasTurnState === 'function') {
        return Boolean(ledger.hasTurnState({ branchId, mesId, swipeId }));
    }
    if (!ledgerBranchExists(ledger, branchId)) {
        return false;
    }
    if (ledger.hasExtractionLog({ branchId, mesId, swipeId })) {
        return true;
    }
    const existing = ledger.getActiveEdges({
        branchId,
        headMesId: mesId,
        activeSwipes: { [mesId]: swipeId },
        includeSuperseded: true,
        includeExpired: true,
    });
    if (Array.isArray(existing) && existing.some(
        edge => getSourceMesId(edge) === mesId
            && toSafeNonNegativeInt(edge?.sourceSwipeId ?? edge?.source_swipe_id, 0) === swipeId,
    )) {
        return true;
    }
    if (Array.isArray(ledger.supersessions) && ledger.supersessions.some(
        sup => sup?.branchId === branchId && sup?.sourceMesId === mesId && (sup?.sourceSwipeId ?? 0) === swipeId,
    )) {
        return true;
    }
    if (Array.isArray(ledger.epistemics) && ledger.epistemics.some(
        ep => ep?.branchId === branchId && ep?.acquiredMesId === mesId && (ep?.acquiredSwipeId ?? 0) === swipeId,
    )) {
        return true;
    }
    return false;
}

function clearPriorTurnRowsInLedger({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    mesId,
    swipeId,
    tick,
    contentSha256 = '',
    messageHash = undefined,
    messageHashes = undefined,
}) {
    if (!ledgerBranchExists(ledger, branchId)) {
        return false;
    }
    const hasPrior = hasPriorTurnRowsInLedger(ledger, branchId, mesId, swipeId);
    const hasHashesInput = messageHash !== undefined || messageHashes !== undefined;
    if (!hasPrior && !hasHashesInput) {
        return false;
    }
    const clearPayload = {
        branchId,
        mesId,
        swipeId,
        tick,
        contentSha256: hasPrior ? contentSha256 : '',
        edges: [],
        supersessions: [],
        supersedeEdges: [],
        epistemics: [],
        threadUpdates: [],
        resolveThreads: [],
        reopenThreads: [],
        replace: true,
        replaceExisting: true,
    };
    if (parentBranchId !== undefined) clearPayload.parentBranchId = parentBranchId;
    if (forkMesId !== undefined) clearPayload.forkMesId = forkMesId;
    if (messageHash !== undefined) clearPayload.messageHash = messageHash;
    if (messageHashes !== undefined) clearPayload.messageHashes = messageHashes;
    const writeRes = ledger.recordTurnDelta(clearPayload);
    return writeRes?.replacedPriorRows !== undefined
        ? Boolean(writeRes.replacedPriorRows)
        : hasPrior;
}

/**
 * Pure Stage 2 (used by Track E `/episodic/extract/finalize` after browser `ctx.generateRaw`,
 * and internally by `extractAndApplyTurnDelta`):
 * Validates `rawReply` with Poka-Yoke rules, assigns deterministic UUIDs for `temp_id` causal
 * and supersession links, and writes atomically via `ledger.recordTurnDelta`.
 */
export function applyValidatedExtractionReply({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    targetMesId,
    targetSwipeId = 0,
    batchStartMesId = null,
    batchTargetTurns = null,
    contentSha256 = '',
    currentTick = 0,
    rawReply,
    presentCharacters = [],
    storyTimeHint = '',
    currentClock = null,
    activeEdges = null,
    promptHandleMap = null,
    replace = false,
    replaceExisting = false,
    isEdit = false,
    clearTurn = false,
    messageHash = undefined,
    messageHashes = undefined,
} = {}) {
    assertValidLedger(ledger);
    const cleanBranchId = sanitizeInlineText(branchId);
    if (!cleanBranchId) {
        const err = new Error('branchId is required for episodic extraction.');
        err.statusCode = 400;
        throw err;
    }

    const safeMesId = toNonNegativeInt(targetMesId, -1);
    if (safeMesId < 0) {
        const err = new Error('targetMesId must be a non-negative integer.');
        err.statusCode = 400;
        throw err;
    }

    const safeSwipeId = toSafeNonNegativeInt(targetSwipeId, 0);
    const safeTick = toSafeNonNegativeInt(currentTick, safeMesId);
    const cleanHash = sanitizeInlineText(contentSha256);
    const fallbackStoryTime = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);
    const isExplicitReplace = replace === true || replaceExisting === true;
    const shouldReplaceTurn = isExplicitReplace || isEdit === true;

    const priorEdgeCeilingMesId = (!shouldReplaceTurn && batchStartMesId !== null && batchStartMesId !== undefined)
        ? Math.max(0, Math.min(safeMesId, toNonNegativeInt(batchStartMesId, safeMesId)))
        : safeMesId;
    const resolvedBaseClock = currentClock !== null && currentClock !== undefined
        ? normalizeNarrativeClock(currentClock)
        : (priorEdgeCeilingMesId > 0 && typeof ledger.getNarrativeClock === 'function'
            ? normalizeNarrativeClock(ledger.getNarrativeClock({
                branchId: cleanBranchId,
                headMesId: priorEdgeCeilingMesId - 1,
            }))
            : { ...DEFAULT_NARRATIVE_CLOCK });

    if (clearTurn === true) {
        const didClear = clearPriorTurnRowsInLedger({
            ledger,
            branchId: cleanBranchId,
            parentBranchId,
            forkMesId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            tick: safeTick,
            messageHash,
            messageHashes,
        });
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: didClear,
            skipReason: 'cleared_turn',
            reason: 'cleared_turn',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: fallbackStoryTime,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    // Idempotency guard via `extraction_log` (bypassed when caller explicitly requests `replace: true`).
    if (!isExplicitReplace && cleanHash && ledger.hasExtractionLog({
        branchId: cleanBranchId,
        mesId: safeMesId,
        swipeId: safeSwipeId,
        contentSha256: cleanHash,
    })) {
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: false,
            skipReason: 'already_extracted',
            reason: 'already_extracted',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: fallbackStoryTime,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const resolvedActiveEdges = Array.isArray(activeEdges)
        ? activeEdges
        : (priorEdgeCeilingMesId > 0
            ? (ledger.getActiveEdges({
                branchId: cleanBranchId,
                headMesId: priorEdgeCeilingMesId - 1,
                currentTick: safeTick,
            }) || [])
            : []);

    const effectiveStoryTimeHint = resolvePublicStoryTimeHint(fallbackStoryTime, resolvedActiveEdges);

    const resolvedPromptHandleMap = (promptHandleMap instanceof Map || isPlainObject(promptHandleMap))
        ? sanitizePromptHandleMap(promptHandleMap)
        : promptHandleMap;

    const validated = parseAndValidateExtractionDelta(rawReply, {
        activeEdges: resolvedActiveEdges,
        presentCharacters,
        defaultTick: safeTick,
        targetMesId: safeMesId,
        batchStartMesId: !shouldReplaceTurn ? batchStartMesId : null,
        storyTimeHint: effectiveStoryTimeHint,
        currentClock: resolvedBaseClock,
        promptHandleMap: resolvedPromptHandleMap,
    });

    if (!validated.ok) {
        return {
            ok: false,
            skipped: false,
            clearedPriorTurn: false,
            skipReason: null,
            reason: null,
            edgesInserted: 0,
            statusCode: validated.statusCode,
            error: validated.error,
            warnings: validated.warnings,
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: effectiveStoryTimeHint,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const { delta } = validated;
    const endClock = {
        timeEpoch: delta.timeEpoch,
        storyDay: delta.storyDay,
    };
    const hasClockAdvance = Boolean(delta.clockAdvanced);
    const hashSeed = cleanHash || createHash('sha256').update(String(rawReply), 'utf8').digest('hex');

    // Normalize multi-turn batch commit slots (`batchTargetTurns`) when committing >1 unedited turns in one call
    // so each extracted edge is attributed to its exact assistant `(mesId, swipeId)` for `<2ms` per-turn swipe/edit rollback.
    const normalizedBatchSlots = [];
    if (!shouldReplaceTurn && Array.isArray(batchTargetTurns) && batchTargetTurns.length > 1) {
        const seenSlotMes = new Set();
        for (const slot of batchTargetTurns) {
            if (!slot || typeof slot !== 'object') continue;
            const slotMes = toNonNegativeInt(slot.mesId, -1);
            if (slotMes < 0 || slotMes > safeMesId || seenSlotMes.has(slotMes)) continue;
            seenSlotMes.add(slotMes);
            normalizedBatchSlots.push({
                mesId: slotMes,
                swipeId: toSafeNonNegativeInt(slot.swipeId, 0),
                messageHash: typeof slot.messageHash === 'string' && slot.messageHash ? slot.messageHash : undefined,
            });
        }
        if (!seenSlotMes.has(safeMesId)) {
            normalizedBatchSlots.push({
                mesId: safeMesId,
                swipeId: safeSwipeId,
                messageHash: typeof messageHash === 'string' && messageHash ? messageHash : undefined,
            });
        }
        normalizedBatchSlots.sort((a, b) => a.mesId - b.mesId);
    }

    if (normalizedBatchSlots.length > 1) {
        const snapToSlotMesId = rawMes => {
            const target = Number.isInteger(rawMes) ? rawMes : safeMesId;
            for (let s = 0; s < normalizedBatchSlots.length; s++) {
                if (normalizedBatchSlots[s].mesId >= target) {
                    return normalizedBatchSlots[s].mesId;
                }
            }
            return safeMesId;
        };
        const slotByMesId = new Map(normalizedBatchSlots.map(s => [s.mesId, s]));
        const assignedMesByIdx = delta.edges.map(e => snapToSlotMesId(e.sourceMesId));

        // Topological & supersession monotonicity: advance any child/superseding edge's `assignedMesId`
        // to `>= parent/superseded.assignedMesId` so ascending `mesId` `recordTurnDelta` writes satisfy
        // all intra-batch `caused_by`, `supersede_edges`, and `thread_updates` targets cleanly.
        const tempIdToIdxLocal = new Map();
        for (let i = 0; i < delta.edges.length; i++) {
            if (delta.edges[i].tempId) tempIdToIdxLocal.set(delta.edges[i].tempId, i);
        }
        for (let pass = 0; pass < delta.edges.length; pass++) {
            let changed = false;
            for (let i = 0; i < delta.edges.length; i++) {
                const parentTemp = delta.edges[i].causedByTempId;
                if (parentTemp && tempIdToIdxLocal.has(parentTemp)) {
                    const pIdx = tempIdToIdxLocal.get(parentTemp);
                    if (assignedMesByIdx[i] < assignedMesByIdx[pIdx]) {
                        assignedMesByIdx[i] = assignedMesByIdx[pIdx];
                        changed = true;
                    }
                }
            }
            for (const sup of delta.supersessions) {
                if (
                    sup.supersededTempId
                    && sup.supersedingTempId
                    && tempIdToIdxLocal.has(sup.supersededTempId)
                    && tempIdToIdxLocal.has(sup.supersedingTempId)
                ) {
                    const oldIdx = tempIdToIdxLocal.get(sup.supersededTempId);
                    const newIdx = tempIdToIdxLocal.get(sup.supersedingTempId);
                    if (assignedMesByIdx[newIdx] < assignedMesByIdx[oldIdx]) {
                        assignedMesByIdx[newIdx] = assignedMesByIdx[oldIdx];
                        changed = true;
                    }
                }
            }
            if (!changed) break;
        }

        const tempIdToEdgeId = new Map();
        const edgeIdByIdx = [];
        for (let i = 0; i < delta.edges.length; i++) {
            const edge = delta.edges[i];
            const slotMes = assignedMesByIdx[i];
            const slot = slotByMesId.get(slotMes);
            const edgeId = deriveDeterministicEdgeId({
                branchId: cleanBranchId,
                mesId: slotMes,
                swipeId: slot.swipeId,
                contentSha256: hashSeed,
                index: i,
                tempId: edge.tempId || '',
            });
            edgeIdByIdx.push(edgeId);
            if (edge.tempId) tempIdToEdgeId.set(edge.tempId, edgeId);
        }

        const slotClockMap = assignBatchSlotClocks({
            baseClock: resolvedBaseClock,
            endClock,
            slotMesIds: normalizedBatchSlots.map(s => s.mesId),
            edgeMeta: delta.edges.map((edge, i) => ({
                sourceMesId: assignedMesByIdx[i],
                timeEpoch: edge.timeEpoch,
                eventDay: edge.eventDay,
            })),
        });

        const edgesByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        const epistemicsByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        const supersessionsByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        const threadUpdatesByMes = new Map(normalizedBatchSlots.map(s => [s.mesId, []]));
        for (let i = 0; i < delta.edges.length; i++) {
            const edge = delta.edges[i];
            const slotMes = assignedMesByIdx[i];
            const slot = slotByMesId.get(slotMes);
            const slotClock = slotClockMap.get(slotMes) ?? endClock;
            const edgeId = edgeIdByIdx[i];
            const resolvedCausedBy = edge.causedByEdgeId
                || (edge.causedByTempId ? (tempIdToEdgeId.get(edge.causedByTempId) ?? null) : null);
            const slotTick = slotMes === safeMesId ? safeTick : Math.min(safeTick, slotMes);

            // Align pre-transition edges to their slot's clock so rewinding to a pre-sleep
            // slot never leaks post-sleep `(timeEpoch, storyDay)` from `edges` into the clock.
            const isPreTransitionSlot = slotClock.timeEpoch < endClock.timeEpoch
                || (slotClock.timeEpoch === endClock.timeEpoch && slotClock.storyDay < endClock.storyDay);
            const edgeTimeEpoch = isPreTransitionSlot ? slotClock.timeEpoch : edge.timeEpoch;
            const edgeStoryDay = isPreTransitionSlot ? slotClock.storyDay : edge.storyDay;
            let edgeEventDay = edge.eventDay;
            let edgeStoryTimeLabel = edge.storyTimeLabel;
            if (isPreTransitionSlot) {
                if (slotClock.timeEpoch < endClock.timeEpoch || edge.eventDay === slotClock.storyDay) {
                    edgeEventDay = null;
                }
                if (edge._hasExplicitStoryTimeLabel !== true && edge.storyTimeLabel !== effectiveStoryTimeHint) {
                    edgeStoryTimeLabel = effectiveStoryTimeHint;
                }
            }

            edgesByMes.get(slotMes).push({
                edgeId,
                subjectKey: edge.subjectKey,
                subjectRaw: edge.subjectRaw,
                predicate: edge.predicate,
                objectKey: edge.objectKey,
                objectRaw: edge.objectRaw,
                factText: edge.factText,
                edgeKind: edge.edgeKind,
                validFromTick: edge.validFromTick === safeTick ? slotTick : Math.min(edge.validFromTick, slotTick),
                validUntilTick: edge.validUntilTick,
                storyTimeLabel: edgeStoryTimeLabel,
                eventTimeLabel: edge.eventTimeLabel,
                timeEpoch: edgeTimeEpoch,
                storyDay: edgeStoryDay,
                eventDay: edgeEventDay,
                arcId: edge.arcId,
                causedByEdgeId: resolvedCausedBy,
                threadStatus: edge.threadStatus,
                baseSalience: edge.baseSalience,
                decayRate: edge.decayRate,
                visibility: edge.visibility,
                sceneLocationKey: edge.sceneLocationKey,
                confidence: edge.confidence,
            });

            for (const ep of edge.epistemics) {
                epistemicsByMes.get(slotMes).push({
                    edgeId,
                    holderKey: ep.holderKey,
                    holderRaw: ep.holderRaw,
                    epistemicState: ep.epistemicState,
                    sourceEntityKey: ep.sourceEntityKey,
                    sourceEntityRaw: ep.sourceEntityRaw,
                    believedFactText: ep.believedFactText,
                    acquiredMesId: slotMes,
                    acquiredSwipeId: slot.swipeId,
                    acquiredTick: slotTick,
                });
            }
        }

        for (const sup of delta.supersessions) {
            const resolvedSupersededId = sup.supersededEdgeId
                || (sup.supersededTempId ? (tempIdToEdgeId.get(sup.supersededTempId) ?? null) : null);
            if (!resolvedSupersededId) continue;
            const resolvedSupersedingId = sup.supersedingEdgeId
                || (sup.supersedingTempId ? (tempIdToEdgeId.get(sup.supersedingTempId) ?? null) : null);
            let supSlotMes = sup.supersedingTempId && tempIdToIdxLocal.has(sup.supersedingTempId)
                ? assignedMesByIdx[tempIdToIdxLocal.get(sup.supersedingTempId)]
                : safeMesId;
            if (sup.supersededTempId && tempIdToIdxLocal.has(sup.supersededTempId)) {
                supSlotMes = Math.max(supSlotMes, assignedMesByIdx[tempIdToIdxLocal.get(sup.supersededTempId)]);
            }
            if (!supersessionsByMes.has(supSlotMes)) supSlotMes = safeMesId;
            const supSlotTick = supSlotMes === safeMesId ? sup.supersededAtTick : Math.min(sup.supersededAtTick, supSlotMes);
            supersessionsByMes.get(supSlotMes).push({
                supersededEdgeId: resolvedSupersededId,
                supersedingEdgeId: resolvedSupersedingId,
                reason: sup.reason,
                supersededAtTick: supSlotTick,
            });
        }

        for (const tu of delta.threadUpdates) {
            const resolvedThreadEdgeId = tu.edgeId
                || (tu.targetThreadTempId ? (tempIdToEdgeId.get(tu.targetThreadTempId) ?? null) : null);
            if (!resolvedThreadEdgeId) continue;
            const resolvedCausedBy = tu.causedByEdgeId
                || (tu.causedByTempId ? (tempIdToEdgeId.get(tu.causedByTempId) ?? null) : null);
            let tuSlotMes = tu.causedByTempId && tempIdToIdxLocal.has(tu.causedByTempId)
                ? assignedMesByIdx[tempIdToIdxLocal.get(tu.causedByTempId)]
                : safeMesId;
            if (tu.targetThreadTempId && tempIdToIdxLocal.has(tu.targetThreadTempId)) {
                tuSlotMes = Math.max(tuSlotMes, assignedMesByIdx[tempIdToIdxLocal.get(tu.targetThreadTempId)]);
            }
            if (!threadUpdatesByMes.has(tuSlotMes)) tuSlotMes = safeMesId;
            threadUpdatesByMes.get(tuSlotMes).push(
                resolvedCausedBy
                    ? { edgeId: resolvedThreadEdgeId, status: tu.status, causedByEdgeId: resolvedCausedBy }
                    : { edgeId: resolvedThreadEdgeId, status: tu.status },
            );
        }

        const finalSlotHash = cleanHash || hashSeed;
        if (
            typeof ledger.hasExtractionLog === 'function'
            && ledger.hasExtractionLog({
                branchId: cleanBranchId,
                mesId: safeMesId,
                swipeId: safeSwipeId,
                contentSha256: finalSlotHash,
            })
        ) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'already_extracted',
                reason: 'already_extracted',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: validated.warnings,
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: delta.storyTimeLabel,
                timeEpoch: resolvedBaseClock.timeEpoch,
                storyDay: resolvedBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }

        const runBatchSlots = () => {
            const allInsertedEdgeIds = [];
            const allInsertedSupIds = [];
            const allUpdatedThreadIds = [];
            for (let s = 0; s < normalizedBatchSlots.length; s++) {
                const slot = normalizedBatchSlots[s];
                const isFinalSlot = slot.mesId === safeMesId;
                const slotHash = isFinalSlot ? finalSlotHash : `batch_${hashSeed.slice(0, 48)}_m${slot.mesId}`;
                const slotClock = slotClockMap.get(slot.mesId) ?? endClock;
                const slotPayload = {
                    branchId: cleanBranchId,
                    mesId: slot.mesId,
                    swipeId: slot.swipeId,
                    tick: isFinalSlot ? safeTick : Math.min(safeTick, slot.mesId),
                    contentSha256: slotHash,
                    timeEpoch: slotClock.timeEpoch,
                    storyDay: slotClock.storyDay,
                    edges: edgesByMes.get(slot.mesId) || [],
                    supersessions: supersessionsByMes.get(slot.mesId) || [],
                    epistemics: epistemicsByMes.get(slot.mesId) || [],
                    threadUpdates: threadUpdatesByMes.get(slot.mesId) || [],
                };
                if (s === 0) {
                    if (parentBranchId !== undefined) slotPayload.parentBranchId = parentBranchId;
                    if (forkMesId !== undefined) slotPayload.forkMesId = forkMesId;
                }
                if (slot.messageHash !== undefined) {
                    slotPayload.messageHash = slot.messageHash;
                } else if (isFinalSlot && messageHashes !== undefined) {
                    slotPayload.messageHashes = messageHashes;
                }
                const wRes = ledger.recordTurnDelta(slotPayload);
                if (isFinalSlot && wRes?.skippedDuplicate) {
                    return { skippedDuplicate: true };
                }
                if (Array.isArray(wRes?.insertedEdgeIds)) {
                    allInsertedEdgeIds.push(...wRes.insertedEdgeIds);
                }
                if (Array.isArray(wRes?.insertedSupersessionIds)) {
                    allInsertedSupIds.push(...wRes.insertedSupersessionIds);
                }
                if (Array.isArray(wRes?.updatedThreadIds)) {
                    allUpdatedThreadIds.push(...wRes.updatedThreadIds);
                }
            }
            return {
                skippedDuplicate: false,
                allInsertedEdgeIds,
                allInsertedSupIds,
                allUpdatedThreadIds,
            };
        };

        const batchWriteRes = typeof ledger.runInTransaction === 'function'
            ? ledger.runInTransaction(runBatchSlots)
            : runBatchSlots();

        if (batchWriteRes.skippedDuplicate) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'already_extracted',
                reason: 'already_extracted',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: validated.warnings,
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: delta.storyTimeLabel,
                timeEpoch: resolvedBaseClock.timeEpoch,
                storyDay: resolvedBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }

        return {
            ok: true,
            skipped: false,
            clearedPriorTurn: false,
            skipReason: null,
            reason: null,
            edgesInserted: batchWriteRes.allInsertedEdgeIds.length,
            statusCode: 200,
            error: null,
            warnings: validated.warnings,
            insertedEdgeIds: batchWriteRes.allInsertedEdgeIds,
            insertedSupersessionIds: batchWriteRes.allInsertedSupIds,
            updatedThreadIds: batchWriteRes.allUpdatedThreadIds,
            storyTimeLabel: delta.storyTimeLabel,
            timeEpoch: endClock.timeEpoch,
            storyDay: endClock.storyDay,
            daysElapsed: delta.daysElapsed,
            timeSkipUnspecified: delta.timeSkipUnspecified,
            clockAdvanced: hasClockAdvance,
        };
    }

    // Assign deterministic UUIDs and resolve `temp_id` links before atomic ledger write.
    const tempIdToEdgeId = new Map();
    const edgeIdByIdx = [];
    for (let i = 0; i < delta.edges.length; i++) {
        const edge = delta.edges[i];
        const edgeId = deriveDeterministicEdgeId({
            branchId: cleanBranchId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            contentSha256: hashSeed,
            index: i,
            tempId: edge.tempId || '',
        });
        edgeIdByIdx.push(edgeId);
        if (edge.tempId) {
            tempIdToEdgeId.set(edge.tempId, edgeId);
        }
    }

    const ledgerEdges = [];
    const ledgerEpistemics = [];
    for (let i = 0; i < delta.edges.length; i++) {
        const edge = delta.edges[i];
        const edgeId = edgeIdByIdx[i];
        const resolvedCausedBy = edge.causedByEdgeId
            || (edge.causedByTempId ? (tempIdToEdgeId.get(edge.causedByTempId) ?? null) : null);

        ledgerEdges.push({
            edgeId,
            subjectKey: edge.subjectKey,
            subjectRaw: edge.subjectRaw,
            predicate: edge.predicate,
            objectKey: edge.objectKey,
            objectRaw: edge.objectRaw,
            factText: edge.factText,
            edgeKind: edge.edgeKind,
            validFromTick: edge.validFromTick,
            validUntilTick: edge.validUntilTick,
            storyTimeLabel: edge.storyTimeLabel,
            eventTimeLabel: edge.eventTimeLabel,
            timeEpoch: edge.timeEpoch,
            storyDay: edge.storyDay,
            eventDay: edge.eventDay,
            arcId: edge.arcId,
            causedByEdgeId: resolvedCausedBy,
            threadStatus: edge.threadStatus,
            baseSalience: edge.baseSalience,
            decayRate: edge.decayRate,
            visibility: edge.visibility,
            sceneLocationKey: edge.sceneLocationKey,
            confidence: edge.confidence,
        });

        for (const ep of edge.epistemics) {
            ledgerEpistemics.push({
                edgeId,
                holderKey: ep.holderKey,
                holderRaw: ep.holderRaw,
                epistemicState: ep.epistemicState,
                sourceEntityKey: ep.sourceEntityKey,
                sourceEntityRaw: ep.sourceEntityRaw,
                believedFactText: ep.believedFactText,
                acquiredMesId: safeMesId,
                acquiredSwipeId: safeSwipeId,
                acquiredTick: safeTick,
            });
        }
    }

    const ledgerSupersessions = delta.supersessions
        .map(sup => ({
            supersededEdgeId: sup.supersededEdgeId
                || (sup.supersededTempId ? (tempIdToEdgeId.get(sup.supersededTempId) ?? null) : null),
            supersedingEdgeId: sup.supersedingEdgeId
                || (sup.supersedingTempId ? (tempIdToEdgeId.get(sup.supersedingTempId) ?? null) : null),
            reason: sup.reason,
            supersededAtTick: sup.supersededAtTick,
        }))
        .filter(sup => Boolean(sup.supersededEdgeId));

    const ledgerThreadUpdates = delta.threadUpdates
        .map(tu => {
            const resolvedEdgeId = tu.edgeId
                || (tu.targetThreadTempId ? (tempIdToEdgeId.get(tu.targetThreadTempId) ?? null) : null);
            if (!resolvedEdgeId) return null;
            const resolvedCausedBy = tu.causedByEdgeId
                || (tu.causedByTempId ? (tempIdToEdgeId.get(tu.causedByTempId) ?? null) : null);
            return resolvedCausedBy
                ? { edgeId: resolvedEdgeId, status: tu.status, causedByEdgeId: resolvedCausedBy }
                : { edgeId: resolvedEdgeId, status: tu.status };
        })
        .filter(Boolean);

    const isEmptyValidatedDelta =
        ledgerEdges.length === 0
        && ledgerSupersessions.length === 0
        && ledgerEpistemics.length === 0
        && ledgerThreadUpdates.length === 0
        && !hasClockAdvance;

    if (shouldReplaceTurn && isEmptyValidatedDelta) {
        const didClear = clearPriorTurnRowsInLedger({
            ledger,
            branchId: cleanBranchId,
            parentBranchId,
            forkMesId,
            mesId: safeMesId,
            swipeId: safeSwipeId,
            tick: safeTick,
            contentSha256: cleanHash || hashSeed,
            messageHash,
            messageHashes,
        });
        return {
            ok: true,
            skipped: false,
            clearedPriorTurn: didClear,
            skipReason: null,
            reason: null,
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: validated.warnings,
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: delta.storyTimeLabel,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const recordPayload = {
        branchId: cleanBranchId,
        mesId: safeMesId,
        swipeId: safeSwipeId,
        tick: safeTick,
        contentSha256: cleanHash || hashSeed,
        timeEpoch: endClock.timeEpoch,
        storyDay: endClock.storyDay,
        edges: ledgerEdges,
        supersessions: ledgerSupersessions,
        epistemics: ledgerEpistemics,
        threadUpdates: ledgerThreadUpdates,
    };
    if (shouldReplaceTurn) {
        recordPayload.replace = true;
        recordPayload.replaceExisting = true;
    }
    if (parentBranchId !== undefined) recordPayload.parentBranchId = parentBranchId;
    if (forkMesId !== undefined) recordPayload.forkMesId = forkMesId;
    if (messageHash !== undefined) recordPayload.messageHash = messageHash;
    if (messageHashes !== undefined) recordPayload.messageHashes = messageHashes;

    const writeResult = ledger.recordTurnDelta(recordPayload);

    if (writeResult?.skippedDuplicate) {
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: false,
            skipReason: 'already_extracted',
            reason: 'already_extracted',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: validated.warnings,
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: delta.storyTimeLabel,
            timeEpoch: resolvedBaseClock.timeEpoch,
            storyDay: resolvedBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const finalInsertedEdgeIds = Array.isArray(writeResult?.insertedEdgeIds) ? writeResult.insertedEdgeIds : edgeIdByIdx;
    return {
        ok: true,
        skipped: false,
        clearedPriorTurn: false,
        skipReason: null,
        reason: null,
        edgesInserted: finalInsertedEdgeIds.length,
        statusCode: 200,
        error: null,
        warnings: validated.warnings,
        insertedEdgeIds: finalInsertedEdgeIds,
        insertedSupersessionIds: Array.isArray(writeResult?.insertedSupersessionIds) ? writeResult.insertedSupersessionIds : [],
        updatedThreadIds: Array.isArray(writeResult?.updatedThreadIds) ? writeResult.updatedThreadIds : [],
        storyTimeLabel: delta.storyTimeLabel,
        timeEpoch: endClock.timeEpoch,
        storyDay: endClock.storyDay,
        daysElapsed: delta.daysElapsed,
        timeSkipUnspecified: delta.timeSkipUnspecified,
        clockAdvanced: hasClockAdvance,
    };
}

/**
 * End-to-end post-turn orchestrator using a pluggable `llmTransport` and duck-typed `ledger`.
 * Checks empty/system skip & `extraction_log` idempotency BEFORE calling the LLM transport,
 * atomically clears prior `(branchId, mesId, swipeId)` rows when an edited/replaced turn becomes
 * empty, punctuation-only, thought-only, or `clearTurn === true` (H9), runs Poka-Yoke validation,
 * assigns deterministic UUIDs for `temp_id` links, and applies atomically via `ledger.recordTurnDelta`.
 */
export async function extractAndApplyTurnDelta({
    ledger,
    branchId,
    parentBranchId = undefined,
    forkMesId = undefined,
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    batchTargetTurns = null,
    windowSize = DEFAULT_EXTRACTION_WINDOW,
    activeCharacter = '',
    presentCharacters = [],
    knownEntities = [],
    storyTimeHint = '',
    currentClock = null,
    currentTick = null,
    replace = false,
    replaceExisting = false,
    isEdit = false,
    clearTurn = false,
    messageHash = undefined,
    messageHashes = undefined,
    llmTransport,
    signal = undefined,
} = {}) {
    assertValidLedger(ledger);
    const cleanBranchId = sanitizeInlineText(branchId);
    if (!cleanBranchId) {
        const err = new Error('branchId is required for episodic extraction.');
        err.statusCode = 400;
        throw err;
    }

    const fallbackStoryTime = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);
    const messages = Array.isArray(chatMessages) ? chatMessages : [];
    const provisionalMesId = (targetMesId === null || targetMesId === undefined)
        ? messages.length - 1
        : Math.floor(toFiniteNumber(targetMesId, -1));
    const provisionalTick = (currentTick !== null && currentTick !== undefined)
        ? toSafeNonNegativeInt(currentTick, Math.max(0, provisionalMesId))
        : Math.max(0, provisionalMesId);
    const isExplicitReplace = replace === true || replaceExisting === true;
    const shouldReplaceOnEmpty = isExplicitReplace || isEdit === true;

    if (clearTurn === true) {
        const clearBaseClock = currentClock !== null && currentClock !== undefined
            ? normalizeNarrativeClock(currentClock)
            : (provisionalMesId > 0 && typeof ledger.getNarrativeClock === 'function'
                ? normalizeNarrativeClock(ledger.getNarrativeClock({
                    branchId: cleanBranchId,
                    headMesId: provisionalMesId - 1,
                }))
                : { ...DEFAULT_NARRATIVE_CLOCK });
        if (provisionalMesId < 0) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'missing_target_message',
                reason: 'missing_target_message',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: fallbackStoryTime,
                timeEpoch: clearBaseClock.timeEpoch,
                storyDay: clearBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }
        const hasExplicitSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
        const resolvedClearSwipeId = hasExplicitSwipe
            ? toSafeNonNegativeInt(targetSwipeId, -1)
            : toSafeNonNegativeInt(messages[provisionalMesId]?.swipe_id, 0);
        if (resolvedClearSwipeId < 0) {
            return {
                ok: true,
                skipped: true,
                clearedPriorTurn: false,
                skipReason: 'invalid_target_swipe_id',
                reason: 'invalid_target_swipe_id',
                edgesInserted: 0,
                statusCode: 200,
                error: null,
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: fallbackStoryTime,
                timeEpoch: clearBaseClock.timeEpoch,
                storyDay: clearBaseClock.storyDay,
                daysElapsed: 0,
                timeSkipUnspecified: false,
                clockAdvanced: false,
            };
        }
        const didClear = clearPriorTurnRowsInLedger({
            ledger,
            branchId: cleanBranchId,
            parentBranchId,
            forkMesId,
            mesId: provisionalMesId,
            swipeId: resolvedClearSwipeId,
            tick: provisionalTick,
            messageHash,
            messageHashes,
        });
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: didClear,
            skipReason: 'cleared_turn',
            reason: 'cleared_turn',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: fallbackStoryTime,
            timeEpoch: clearBaseClock.timeEpoch,
            storyDay: clearBaseClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    const effectivePriorCeiling = (!shouldReplaceOnEmpty && batchStartMesId !== null && batchStartMesId !== undefined)
        ? Math.max(0, Math.min(provisionalMesId, toNonNegativeInt(batchStartMesId, provisionalMesId)))
        : provisionalMesId;
    const priorHeadMesId = effectivePriorCeiling > 0 ? effectivePriorCeiling - 1 : -1;
    const activeEdges = effectivePriorCeiling > 0
        ? (ledger.getActiveEdges({
            branchId: cleanBranchId,
            headMesId: priorHeadMesId,
            currentTick: provisionalTick,
        }) || [])
        : [];

    let effectiveStoryTimeHint = fallbackStoryTime;
    if (!effectiveStoryTimeHint && typeof ledger.getLatestStoryTimeLabel === 'function') {
        effectiveStoryTimeHint = truncateSurrogateSafe(
            sanitizeInlineText(ledger.getLatestStoryTimeLabel({
                branchId: cleanBranchId,
                headMesId: priorHeadMesId,
            })),
            MAX_STORY_TIME_LABEL_CHARS,
        );
    }

    let effectiveCurrentClock;
    if (currentClock !== null && currentClock !== undefined) {
        effectiveCurrentClock = normalizeNarrativeClock(currentClock);
    } else if (priorHeadMesId >= 0 && typeof ledger.getNarrativeClock === 'function') {
        effectiveCurrentClock = normalizeNarrativeClock(ledger.getNarrativeClock({
            branchId: cleanBranchId,
            headMesId: priorHeadMesId,
        }));
    } else {
        effectiveCurrentClock = { ...DEFAULT_NARRATIVE_CLOCK };
    }

    const prepared = prepareEpisodicExtraction({
        chatMessages: messages,
        targetMesId,
        targetSwipeId,
        batchStartMesId: !shouldReplaceOnEmpty ? batchStartMesId : null,
        windowSize,
        activeCharacter,
        presentCharacters,
        knownEntities,
        activeEdges,
        storyTimeHint: effectiveStoryTimeHint,
        currentClock: effectiveCurrentClock,
        currentTick,
    });

    const resolvedSkipStoryTime = prepared.storyTimeHint || effectiveStoryTimeHint;

    if (prepared.skippable) {
        const canClearTarget = prepared.targetMesId >= 0
            && prepared.targetSwipeId >= 0
            && prepared.skipReason !== 'missing_target_message'
            && prepared.skipReason !== 'invalid_target_swipe_id';
        let didClearPrior = false;
        if (canClearTarget && (
            shouldReplaceOnEmpty
            || hasPriorTurnRowsInLedger(ledger, cleanBranchId, prepared.targetMesId, prepared.targetSwipeId)
        )) {
            didClearPrior = clearPriorTurnRowsInLedger({
                ledger,
                branchId: cleanBranchId,
                parentBranchId,
                forkMesId,
                mesId: prepared.targetMesId,
                swipeId: prepared.targetSwipeId,
                tick: prepared.currentTick,
                messageHash,
                messageHashes,
            });
        }
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: didClearPrior,
            skipReason: prepared.skipReason,
            reason: prepared.skipReason,
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: resolvedSkipStoryTime,
            timeEpoch: effectiveCurrentClock.timeEpoch,
            storyDay: effectiveCurrentClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    if (!isExplicitReplace && ledger.hasExtractionLog({
        branchId: cleanBranchId,
        mesId: prepared.targetMesId,
        swipeId: prepared.targetSwipeId,
        contentSha256: prepared.contentSha256,
    })) {
        return {
            ok: true,
            skipped: true,
            clearedPriorTurn: false,
            skipReason: 'already_extracted',
            reason: 'already_extracted',
            edgesInserted: 0,
            statusCode: 200,
            error: null,
            warnings: [],
            insertedEdgeIds: [],
            insertedSupersessionIds: [],
            updatedThreadIds: [],
            storyTimeLabel: resolvedSkipStoryTime,
            timeEpoch: effectiveCurrentClock.timeEpoch,
            storyDay: effectiveCurrentClock.storyDay,
            daysElapsed: 0,
            timeSkipUnspecified: false,
            clockAdvanced: false,
        };
    }

    if (typeof llmTransport !== 'function') {
        const err = new Error('llmTransport function is required for extractAndApplyTurnDelta.');
        err.statusCode = 400;
        throw err;
    }

    const rawReply = await llmTransport({
        systemPrompt: prepared.systemPrompt,
        userPrompt: prepared.userPrompt,
        maxTokens: prepared.recommendedMaxTokens,
        signal,
    });

    let effectiveBatchTargetTurns = batchTargetTurns;
    if (
        !shouldReplaceOnEmpty
        && (effectiveBatchTargetTurns === null || effectiveBatchTargetTurns === undefined)
        && Number.isInteger(prepared.batchStartMesId)
        && prepared.batchStartMesId < prepared.targetMesId
    ) {
        const derivedSlots = [];
        for (let m = prepared.batchStartMesId; m <= prepared.targetMesId; m++) {
            const msg = messages[m];
            if (!msg || typeof msg !== 'object') continue;
            if (msg.is_system === true || msg.extra?.is_quiet) continue;
            if (msg.is_user === true && m !== prepared.targetMesId) continue;
            const slotSwipe = m === prepared.targetMesId
                ? prepared.targetSwipeId
                : toSafeNonNegativeInt(msg.swipe_id, 0);
            const slotHash = Array.isArray(messageHashes) && typeof messageHashes[m] === 'string' && messageHashes[m].trim()
                ? messageHashes[m].trim()
                : undefined;
            derivedSlots.push({
                mesId: m,
                swipeId: slotSwipe,
                ...(slotHash ? { messageHash: slotHash } : {}),
            });
        }
        if (derivedSlots.length > 1) {
            effectiveBatchTargetTurns = derivedSlots;
        }
    }

    return applyValidatedExtractionReply({
        ledger,
        branchId: cleanBranchId,
        parentBranchId,
        forkMesId,
        targetMesId: prepared.targetMesId,
        targetSwipeId: prepared.targetSwipeId,
        batchStartMesId: prepared.batchStartMesId,
        batchTargetTurns: effectiveBatchTargetTurns,
        contentSha256: prepared.contentSha256,
        currentTick: prepared.currentTick,
        rawReply,
        presentCharacters,
        storyTimeHint: resolvedSkipStoryTime,
        currentClock: effectiveCurrentClock,
        activeEdges,
        promptHandleMap: prepared.promptHandleMap,
        replace,
        replaceExisting,
        isEdit,
        messageHash,
        messageHashes,
    });
}

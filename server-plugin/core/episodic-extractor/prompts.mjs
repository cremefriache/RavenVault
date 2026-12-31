/**
 * RavenVault Episodic Extractor: Constants, system prompt, prompt-token escaping, and 6-turn extraction preparation.
 */
import { createHash } from 'node:crypto';
import { sanitizeInlineText } from '../doc-compiler.mjs';
import { estimateTokens, normalizeLookupKey, UNSPACED_OR_CJK_SCRIPT_RE } from '../markdown-parser.mjs';
import { extractTemporalFtsPhrases, normalizeNarrativeClock } from '../temporal-anchor.mjs';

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

export const EDGE_KIND_SET = new Set(EDGE_KINDS);

export const THREAD_STATUS_SET = new Set(THREAD_STATUSES);

export const UPDATABLE_THREAD_STATUS_SET = new Set(['open', 'progressed', 'resolved', 'abandoned']);

export const EPISTEMIC_STATE_SET = new Set(EPISTEMIC_STATES);

export const SUPERSESSION_REASON_SET = new Set(SUPERSESSION_REASONS);

export const EPISTEMIC_PRECEDENCE = Object.freeze({
    present_in_scene: 1,
    told_by: 2,
    direct_witness: 3,
    false_belief: 4,
});

export const MAX_FACT_TEXT_CHARS = 280;

export const MAX_BELIEVED_FACT_CHARS = 280;

export const MAX_STORY_TIME_LABEL_CHARS = 80;

const MAX_ARC_ID_CHARS = 64;

export const MAX_ENTITY_LABEL_CHARS = 120;

const MAX_PREDICATE_CHARS = 48;

export const MAX_TEMP_ID_CHARS = 64;

export const MAX_EPISTEMICS_PER_EDGE = 24;

const MAX_CONTEXT_TURN_CHARS = 1_500;

const MAX_TARGET_TURN_CHARS = 8_000;

const MAX_PROMPT_KNOWN_ENTITIES_CANDIDATES = 512;

export const ENTITY_FILTER_PASSTHROUGH_FLOOR = 20;

export const MAX_PROMPT_KNOWN_ENTITIES_SLIM = 24;

const MAX_PROMPT_OPEN_THREADS = 16;

const MAX_PROMPT_ACTIVE_FACTS = 16;

export const MAX_PROMPT_SUPPLEMENTAL_FACTS = 8;

export const ROOT_ONLY_DELTA_KEYS = new Set([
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

export const EDGE_SHARED_DELTA_KEYS = new Set([
    'story_time_label',
    'storyTimeLabel',
    'scene_location',
    'sceneLocation',
]);

export const EDGE_ONLY_KEYS = new Set([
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

export const RECOGNIZED_DELTA_KEYS = new Set([
    ...ROOT_ONLY_DELTA_KEYS,
    ...EDGE_SHARED_DELTA_KEYS,
]);

export const ADAPTIVE_SPLIT_SCORE_THRESHOLD = 18;

export const MAX_ADAPTIVE_SUB_BATCHES = 4;

export const EPISODIC_EXTRACT_SYSTEM_PROMPT =
    'Extract episodic deltas from TARGET TURN(s) only; use prior turns solely as context; skip unchanged Active Facts. ' +
    'Output ONLY one valid JSON object (single-line minified, no fences/indent; omit ? keys when empty/0/false; <=150w/250w reasoning): ' +
    '{"story_time_label": string, "days_elapsed": number?, "time_skip_unspecified": boolean?, "scene_location": string, "present_characters": string[], ' +
    '"new_edges": [{"temp_id": string?, "source_mes_id": number?, "subject": string, "predicate": string, "object": string, ' +
    '"fact_text": string, "edge_kind": "state"|"event"|"plot_thread"|"relationship"|"belief", ' +
    '"thread_status": "none"|"open"|"progressed"|"resolved"|"abandoned"?, "arc_id": string?, ' +
    '"caused_by": string?, "base_salience": number (0.05-1.0), "visibility": "public"|"scene_local"|"secret", ' +
    '"day_offset": number?, "event_time_ref": string?, ' +
    '"epistemics": [{"holder": string, "epistemic_state": "direct_witness"|"present_in_scene"|"told_by"|"false_belief", ' +
    '"source_entity": string?, "believed_fact": string?}]}], ' +
    '"supersede_edges": [{"edge_id": string, "superseded_by": string, "reason": "superseded"|"contradicted"|"resolved"}]?, ' +
    '"thread_updates": [{"edge_id": string, "thread_status": "open"|"progressed"|"resolved"|"abandoned", "caused_by": string?}]?}. ' +
    'Rules: ' +
    '1) fact_text/believed_fact <= 280 chars, story_time_label <= 80 chars; reuse exact canonical names from Known World Entities (or public Recent Active Facts / Related Prior Active Facts); for newly stated proper nouns, places, titles, quantities, and concrete reasons in the TARGET TURN (within Rule 2 enduring-fact and Rule 5 visibility bounds), keep exact wording concise and verbatim; source_mes_id=target index (batches only); omit unused temp_id. ' +
    '2) For pure greetings, banter, or atmospheric prose with no enduring facts/changes, return {}; ' +
    'DO extract concrete, enduring personal/biographical facts (background, relationships, preferences, possessions/equipment swaps, custody/locations/routes, debts/contracts/oaths, faction/role shifts, plans), discoveries, and world/plot changes—never fleeting gestures, temporary props, or scenic filler; scan multi-turn batches chronologically for secondary state changes & transitions; never collapse into 1–2 headlines. ' +
    '3) Set edge_kind to "plot_thread" and thread_status to "open" or "progressed" ONLY for unresolved quests, mysteries, promises, vows, hazards, or active future goals/plans; set thread_status to "none" (with edge_kind "state", "event", "relationship", or "belief") for static biographical facts, enduring traits/preferences, completed past events, ordinary states, relationships, and beliefs (omit "none" in JSON). Emit supersede_edges ONLY when the new edge replaces the exact same entity and same attribute, state, role, location, possession, or belief slot (emit edge_kind "state" for ongoing state changes)—never supersede unrelated items from the same speaker, distinct events, or additive detail refinements that leave the prior fact true. ' +
    '4) Reference ONLY edge_ids (short handle "E1" or full id) listed in Active Open Plot Threads, Recent Active Facts, or Related Prior Active Facts, or earlier temp_ids ("new_1") in new_edges; NEVER place Turn numbers in caused_by/edge_id; mark completed threads "resolved" via thread_updates; never invent IDs or causal cycles. ' +
    '5) Visibility: "public" for open facts; "scene_local" for private/room-local facts (absent chars excluded); "secret" for covert/hidden facts known ONLY to nested epistemics holders (never auto-broadcast to present_characters)—list actual witnesses/recipients or false_belief (believed_fact ONLY for false_belief; required then; positive mistaken beliefs only—NEVER emit "unaware" edges or believed_fact naming a secret, omit unaware chars); NEVER copy non-public Active/Prior Fact or Thread entity names onto "public" edges unless in TARGET TURN text or Known World Entities. ' +
    '6) Never invent unstated lore; when the player character changes a world entity, prefer that entity as "subject" (not the player persona) unless strictly about the player; populate "scene_location" with the canonical location name. ' +
    '7) Temporal rules: "story_time_label" is CURRENT scene time (never a past event date). "days_elapsed" is an integer DELTA (default 0) counting ONLY sleep/rest cycles or explicit "N days later" skips in TARGET TURN(S); keep 0 for same-day shifts, dreams/flashbacks, or dialogue mentioning past/future—NEVER echo the current Day number into days_elapsed. Set "time_skip_unspecified": true (days_elapsed: 0) ONLY for uncounted jumps ("some weeks later"). Per-edge "day_offset" (default 0) is a signed offset from the turn\'s END day ONLY for earlier (-1) or future deadline (+N) events; NEVER copy days_elapsed into day_offset for current-day post-skip events, and omit for multi-year memories. Per-edge "event_time_ref" (default "") is ONLY a stated date ("May 7, 2023", "Day 12") or compact digit relative token ("yesterday", "tomorrow", "-3d", "+2d", "last_week", "last_month", "last_year", "last_friday", "last_weekend"); never invent Gregorian dates in fantasy or undated worlds.';

/**
 * Compact bracket-free 1-line-per-record PList extraction DSL (`M:`/`E:`/`BF:`/`S:`/`U:`).
 * Keeps telegraphic `fact_text` strictly LAST after `| f:` and `believed_fact` strictly LAST
 * after the first `|` on `BF:` so delimiter collisions (`|`, `"`, `:`, `=`, CJK, emoji)
 * never corrupt structured fields. Opt-in via `prepareEpisodicExtraction({ wireFormat: 'plist' })`.
 */
export const EPISODIC_EXTRACT_PLIST_SYSTEM_PROMPT = [
    'Extract episodic deltas from TARGET TURN(s) only; prior turns are context; skip unchanged Active Facts.',
    'Output ONLY bracket-free 1-line PList records (no JSON/fences/prose), or NONE for pure banter/filler.',
    'Format (escape | as \\| e.g. A\\|B and \\ as \\\\ ONLY before `| f:` or `|` in BF:; NEVER escape inside `| f:` or BF: text):',
    'M: story_time_label | scene_location | pc1, pc2 | de=N? | tsu=1? (never `| f:` on M:). Always emit M: first.',
    'E: vis | kind | sal | subject | predicate | object | opt-kv... | f: telegraphic fact',
    'BF: holder | believed_fact verbatim (only for fb, right after its E:; put holder:fb in E:\'s ep=)',
    'S: edge_id | superseded_by? | reason? (superseded|contradicted|resolved; match vis, no prose)',
    'U: edge_id | thread_status | caused_by? (plot_thread handles only; never self-cite)',
    'Codes:',
    '- vis: pub|local|sec (public|scene_local|secret). kind: state|event|plot|rel|belief. sal: 0.05-1.0.',
    '- opt-kv (ALL go BEFORE `| f:`, never after; each `| k=v`, omit empty/default): id=new_1 | m=N (batches) | st=open|prog|res|abnd | arc=slug | cb=E#|new_1 | do=±N (integer days only) | tr=date/token | loc=place | ep=A:dw;B:tb@Src;C:fb',
    '- ep= (EVERY holder MUST carry :dw, :ps, :tb@Src, or :fb—NEVER bare names): dw=direct_witness, ps=present_in_scene, tb=told_by(@src), fb=false_belief.',
    '- S reason: superseded(default)|contradicted|resolved. U status: open|prog|res|abnd.',
    'Rules:',
    '1) Telegraphic fact_text (last after `| f:`, <=280 chars; verbatim, NO escaping `|` inside): cut filler/articles only; preserve EXACT numbers, quantities, units, negations (not/never/no/without/cannot), dates, deadlines, proper nouns/titles, and causal/reason clauses. Reuse canonical names from Known World Entities or public Active/Prior Facts; omit unused id=.',
    '2) NONE for pure greetings/banter/scenic filler. DO extract enduring personal/bio facts (background, relationships, preferences, gear/possession swaps, custody/locations/routes, debts/contracts/oaths, faction/role shifts, plans), discoveries, and world/plot changes—not fleeting gestures or temp props. Scan multi-turn batches chronologically for secondary state changes; never collapse to 1-2 headlines.',
    '3) kind=plot + st=open|prog ONLY for unresolved quests, mysteries, promises, vows, hazards, or active goals/plans; omit st= for static facts, traits, completed events, states, relationships, beliefs. Emit S: ONLY on replaced state/location/owner/role/attribute/belief slots (same entity+slot, kind=state for ongoing changes, and matching vis: sec/local cannot supersede pub, sec cannot supersede local)—never supersede unrelated items, distinct events, or additive details.',
    '4) Reference ONLY edge_ids (E1 or full id) in Active Open Plot Threads or Recent/Related Prior Facts, or earlier id=new_1; NEVER put Turn numbers in cb=/S:/U:; use U: ONLY on plot_thread handles from Active Open Plot Threads (use S: for replaced state/location/owner/event facts; never self-cite edge_id as cb=); never invent IDs or cycles.',
    '5) Visibility: pub=open/world facts; local=private/room-local (absent chars excluded); sec=covert/hidden facts known ONLY to ep= holders (never auto-broadcast to present_characters). EVERY ep= holder needs :dw/:ps/:tb@Src/:fb. BF: X requires X:fb in that E:\'s ep=. BF: is ONLY a positive mistaken belief—NEVER emit "unaware" edges or BF: naming a secret (omit unaware chars). NEVER copy non-public Active/Prior Fact or Thread entity names onto pub edges unless in TARGET TURN text or Known World Entities.',
    '6) Never invent unstated lore. When player changes a world entity, prefer that entity as subject unless strictly about player. Set M: scene_location to canonical name.',
    '7) Temporal: M: story_time_label is CURRENT scene time (<=80 chars, never past date). de=N (default 0) is integer DELTA counting ONLY sleep/rest cycles or "N days later" skips in TARGET TURN(S); 0 for same-day shifts, dreams/flashbacks, or past/future talk—never echo current Day. tsu=1 (omit de=) ONLY for uncounted jumps ("some weeks later"). do=±N (default 0) is signed integer-day offset from turn END day ONLY for earlier (-1)/deadline (+N) events; never copy de= for post-skip events or use hours. tr= ONLY stated date ("May 7, 2023", "Day 12") or compact relative token ("yesterday", "tomorrow", "-3d", "+2d", "last_week", "last_month", "last_year", "last_friday", "last_weekend"); never invent Gregorian dates.',
    'Example:',
    'M: Day 3, Dusk | North Pier | Mira, Bram | de=1',
    'E: pub | state | 0.65 | Iron Gate | status | locked | id=new_1 | ep=Bram:dw | f: Mira locked Iron Gate w/ brass key before dusk',
    'E: sec | event | 0.6 | Brass Key | hidden | | ep=Mira:dw;Corv:fb | f: Mira hid brass key at North Pier',
    'BF: Corv | Believes brass key fell in harbor tide',
    'S: E2 | new_1 | superseded',
    'U: E1 | res | new_1',
].join('\n');

export function normalizeExtractionWireFormat(wireFormat) {
    return String(wireFormat ?? '').trim().toLowerCase() === 'plist' ? 'plist' : 'json';
}

export function computeBatchExtractionCaps({ targetMesId = NaN, batchStartMesId = NaN, densityLevel = null } = {}) {
    const hasMulti = Number.isFinite(targetMesId)
        && Number.isFinite(batchStartMesId)
        && batchStartMesId >= 0
        && (targetMesId - batchStartMesId) >= 2;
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
    const denseTokenBonus = (densityLevel === 'high' || densityLevel === 'very_high') ? 400 : 0;
    return {
        isMultiTurnBatch: true,
        maxEdges: Math.min(24, MAX_EDGES_PER_TURN + Math.min(14, (approxTurnPairs - 1) * 3)),
        maxSupersessions: Math.min(20, MAX_SUPERSESSIONS_PER_TURN + Math.min(12, (approxTurnPairs - 1) * 2)),
        maxThreadUpdates: Math.min(18, MAX_THREAD_UPDATES_PER_TURN + Math.min(10, (approxTurnPairs - 1) * 2)),
        recommendedMaxTokens: Math.min(4096, 1400 + approxTurnPairs * 500 + denseTokenBonus),
    };
}

export function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

export function toFiniteNumber(value, fallback) {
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

export function toNonNegativeInt(value, fallback) {
    const num = toFiniteNumber(value, NaN);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.floor(num);
}

export function toSafeNonNegativeInt(value, fallback) {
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

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizeStringOnly(value) {
    return typeof value === 'string' ? sanitizeInlineText(value) : '';
}

const FAST_DIRTY_ID_RE = /[\x00-\x1F\x7F\s]/;

export function sanitizeFastId(value) {
    if (typeof value !== 'string' || !value) return '';
    return FAST_DIRTY_ID_RE.test(value) ? sanitizeInlineText(value) : value;
}

function hasSubstantiveTurnText(cleanedText) {
    return Boolean(cleanedText) && /[\p{L}\p{N}]/u.test(cleanedText);
}

export function truncateSurrogateSafe(text, maxChars) {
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

export function normalizePredicate(rawPredicate) {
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

export function normalizeArcId(rawArcId) {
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

export function dedupeSanitizedNames(names, maxCount = 32) {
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

export function getEdgeId(edge) {
    return sanitizeFastId(edge?.edgeId ?? edge?.edge_id);
}

export function getEdgeKind(edge) {
    const raw = edge?.edgeKind ?? edge?.edge_kind;
    if (raw === undefined) return 'event';
    if (typeof raw !== 'string') return 'event';
    return raw.trim().toLowerCase() || 'event';
}

export function getThreadStatus(edge) {
    const raw = edge?.threadStatus ?? edge?.thread_status;
    if (raw === undefined) return 'none';
    if (typeof raw !== 'string') return 'none';
    return raw.trim().toLowerCase() || 'none';
}

export function getCausedByEdgeId(edge) {
    const id = sanitizeFastId(edge?.causedByEdgeId ?? edge?.caused_by_edge_id);
    return id || null;
}

export function hasExplicitValidFromTick(edge) {
    const raw = edge?.validFromTick ?? edge?.valid_from_tick;
    return raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '');
}

export function hasExplicitSourceMesId(edge) {
    const raw = edge?.sourceMesId ?? edge?.source_mes_id;
    return raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '');
}

export function getValidFromTick(edge) {
    return toFiniteNumber(edge?.validFromTick ?? edge?.valid_from_tick, 0);
}

export function getSourceMesId(edge) {
    return toFiniteNumber(edge?.sourceMesId ?? edge?.source_mes_id, 0);
}

export function getArcId(edge) {
    const raw = edge?.arcId ?? edge?.arc_id;
    return typeof raw === 'string' ? normalizeArcId(raw) : '';
}

export function getSubjectRaw(edge) {
    return sanitizeStringOnly(edge?.subjectRaw ?? edge?.subject_raw ?? edge?.subject);
}

function getObjectRaw(edge) {
    return sanitizeStringOnly(edge?.objectRaw ?? edge?.object_raw ?? edge?.object);
}

export function getFactText(edge) {
    return sanitizeStringOnly(edge?.factText ?? edge?.fact_text);
}

export function getVisibility(edge) {
    if (!edge || typeof edge !== 'object') return 'secret';
    if (edge.visibility === undefined) return 'public';
    if (typeof edge.visibility !== 'string') return 'secret';
    const vis = sanitizeInlineText(edge.visibility).toLowerCase();
    if (!vis || vis === 'public') return 'public';
    if (vis === 'scene_local' || vis === 'scene-local') return 'scene_local';
    return 'secret';
}

export function isHumanAuthoredEdge(edge) {
    const raw = sanitizeInlineText(edge?.origin ?? '').toLowerCase();
    return raw === 'manual' || raw === 'edited';
}

export function resolvePublicStoryTimeHint(storyTimeHint, activeEdges = []) {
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

export function isUnresolvedThreadEdge(edge) {
    const status = getThreadStatus(edge);
    const kind = getEdgeKind(edge);
    return (
        status === 'open'
        || status === 'progressed'
        || (kind === 'plot_thread' && status !== 'resolved' && status !== 'abandoned')
    );
}

export function compareEdgesChronologically(a, b) {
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
export function sanitizePromptHandleMap(rawMap) {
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

const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u;
const UNICODE_LETTER_RE = /\p{L}/gu;
const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;
const UPPERCASE_LETTER_START_RE = /^\p{Lu}/u;

const PROMPT_TOKEN_STOPWORDS = new Set([
    'a', 'about', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and', 'any', 'are',
    'as', 'at', 'back', 'be', 'because', 'been', 'before', 'being', 'between', 'both', 'but',
    'by', 'came', 'can', 'come', 'could', 'did', 'do', 'does', 'doing', 'done', 'down', 'during',
    'each', 'even', 'ever', 'every', 'for', 'from', 'get', 'gets', 'give', 'go', 'goes', 'going',
    'good', 'got', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'him', 'his',
    'how', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'keep', 'know', 'last', 'let', 'like',
    'look', 'made', 'make', 'many', 'may', 'me', 'might', 'more', 'most', 'much', 'must', 'my',
    'need', 'never', 'new', 'next', 'no', 'not', 'now', 'of', 'off', 'old', 'on', 'once', 'one',
    'only', 'or', 'other', 'our', 'out', 'over', 'own', 'put', 'right', 'said', 'same', 'saw',
    'say', 'see', 'she', 'should', 'since', 'so', 'some', 'still', 'such', 'take', 'tell', 'than',
    'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'thing', 'think', 'this',
    'those', 'through', 'time', 'to', 'too', 'under', 'until', 'up', 'upon', 'us', 'use', 'very',
    'want', 'was', 'way', 'we', 'well', 'went', 'were', 'what', 'when', 'where', 'which', 'while',
    'who', 'whom', 'why', 'will', 'with', 'without', 'would', 'you', 'your',
]);

function sliceTailSurrogateSafe(text, maxChars) {
    const str = String(text ?? '');
    if (str.length <= maxChars) return str;
    let start = str.length - maxChars;
    const ch = str.charCodeAt(start);
    if (ch >= 0xDC00 && ch <= 0xDFFF) {
        start += 1;
    }
    return str.slice(Math.max(0, start));
}

function normalizeMatchText(text) {
    return String(text ?? '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

function matchesBoundaryForm(normalizedText, formKey) {
    if (!normalizedText || !formKey || formKey.length < 2) return false;
    if (UNSPACED_OR_CJK_SCRIPT_RE.test(formKey)) {
        return normalizedText.includes(formKey);
    }
    let idx = normalizedText.indexOf(formKey);
    while (idx !== -1) {
        const before = idx === 0 ? '' : normalizedText[idx - 1];
        const afterIdx = idx + formKey.length;
        const after = afterIdx >= normalizedText.length ? '' : normalizedText[afterIdx];
        if ((!before || !ALNUM_CHAR_RE.test(before)) && (!after || !ALNUM_CHAR_RE.test(after))) {
            return true;
        }
        idx = normalizedText.indexOf(formKey, idx + 1);
    }
    return false;
}

function extractSignificantTokens(text, minLen = 4) {
    const tokens = new Set();
    const norm = normalizeMatchText(text);
    if (!norm) return tokens;
    for (const part of norm.split(/[^\p{L}\p{N}]+/u)) {
        if (!part || part.length < minLen || PROMPT_TOKEN_STOPWORDS.has(part)) continue;
        tokens.add(part);
    }
    return tokens;
}

function normalizeKnownEntityCandidates(rawKnownEntities, maxCount = MAX_PROMPT_KNOWN_ENTITIES_CANDIDATES) {
    const byKey = new Map();
    const out = [];
    for (const entry of (Array.isArray(rawKnownEntities) ? rawKnownEntities : [])) {
        let rawName = '';
        let rawAliases = [];
        if (typeof entry === 'string') {
            rawName = entry;
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            rawName = typeof entry.name === 'string'
                ? entry.name
                : (typeof entry.canonical === 'string' ? entry.canonical : (typeof entry.title === 'string' ? entry.title : ''));
            if (Array.isArray(entry.aliases)) {
                rawAliases = entry.aliases;
            }
        } else {
            continue;
        }
        const cleanName = truncateSurrogateSafe(sanitizeInlineText(rawName), MAX_ENTITY_LABEL_CHARS);
        if (!cleanName) continue;
        const nameKey = normalizeLookupKey(cleanName);
        if (!nameKey) continue;

        let record = byKey.get(nameKey);
        if (!record) {
            if (out.length >= maxCount) continue;
            record = {
                name: cleanName,
                nameKey,
                aliasKeys: new Set(),
                forms: [nameKey],
            };
            byKey.set(nameKey, record);
            out.push(record);
        }

        for (const rawAlias of rawAliases) {
            if (typeof rawAlias !== 'string') continue;
            const cleanAlias = truncateSurrogateSafe(sanitizeInlineText(rawAlias), MAX_ENTITY_LABEL_CHARS);
            if (!cleanAlias) continue;
            const aliasKey = normalizeLookupKey(cleanAlias);
            if (!aliasKey || aliasKey === nameKey || record.aliasKeys.has(aliasKey)) continue;
            record.aliasKeys.add(aliasKey);
            record.forms.push(aliasKey);
        }
    }
    return out;
}

function selectPromptKnownEntities({
    candidates = [],
    activeCharacter = '',
    presentCharacters = [],
    windowMessages = [],
    openThreads = [],
    recentFacts = [],
    relatedPriorFacts = [],
} = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) return [];
    if (candidates.length <= ENTITY_FILTER_PASSTHROUGH_FLOOR) {
        return candidates.map(c => c.name);
    }

    const sceneAnchorKeys = new Set();
    const activeKey = normalizeLookupKey(activeCharacter);
    if (activeKey) sceneAnchorKeys.add(activeKey);
    for (const p of (Array.isArray(presentCharacters) ? presentCharacters : [])) {
        const pk = normalizeLookupKey(p);
        if (pk) sceneAnchorKeys.add(pk);
    }

    // Epistemic-safe edge anchor keys: uniformly publicOnly = true across all 3 surfaced buckets
    // (openThreads, recentFacts, relatedPriorFacts) so non-public edges never create a Rule-5
    // selection side-channel on unmentioned vault entities.
    const surfacedEdgeAnchorKeys = new Set();
    const collectEdgeAnchors = (edges, publicOnly) => {
        for (const edge of (Array.isArray(edges) ? edges : [])) {
            if (!edge || typeof edge !== 'object') continue;
            if (publicOnly && getVisibility(edge) !== 'public') continue;
            const sk = normalizeLookupKey(getSubjectRaw(edge));
            if (sk) surfacedEdgeAnchorKeys.add(sk);
            const ok = normalizeLookupKey(getObjectRaw(edge));
            if (ok) surfacedEdgeAnchorKeys.add(ok);
        }
    };
    collectEdgeAnchors(openThreads, true);
    collectEdgeAnchors(recentFacts, true);
    collectEdgeAnchors(relatedPriorFacts, true);

    const targetParts = [];
    const contextParts = [];
    for (const msg of (Array.isArray(windowMessages) ? windowMessages : [])) {
        if (!msg || typeof msg !== 'object') continue;
        const snippet = `${msg.speaker || ''} ${msg.text || ''}`;
        if (msg.isTargetSlot) {
            targetParts.push(snippet);
        } else {
            contextParts.push(snippet);
        }
    }
    const normTargetText = normalizeMatchText(targetParts.join(' '));
    const normContextText = normalizeMatchText(contextParts.join(' '));
    const targetTokens = extractSignificantTokens(normTargetText, 4);
    const contextTokens = extractSignificantTokens(normContextText, 4);

    const tier1a = [];
    const tier1b = [];
    const tier2 = [];
    const tier3 = [];

    for (const cand of candidates) {
        const matchesSceneAnchor = cand.forms.some(f => sceneAnchorKeys.has(f));
        const matchesTargetForm = matchesSceneAnchor
            || cand.forms.some(f => matchesBoundaryForm(normTargetText, f));
        if (matchesTargetForm) {
            tier1a.push(cand.name);
            continue;
        }
        if (cand.forms.some(f => surfacedEdgeAnchorKeys.has(f))) {
            tier1b.push(cand.name);
            continue;
        }
        let matchesContextForm = false;
        let matchesTargetToken = false;
        let matchesContextToken = false;
        for (const form of cand.forms) {
            if (!matchesContextForm && matchesBoundaryForm(normContextText, form)) {
                matchesContextForm = true;
                break;
            }
            for (const tok of extractSignificantTokens(form, 4)) {
                if (targetTokens.has(tok)) {
                    matchesTargetToken = true;
                    break;
                }
                if (contextTokens.has(tok)) {
                    matchesContextToken = true;
                }
            }
            if (matchesTargetToken) break;
        }
        if (matchesContextForm || matchesTargetToken) {
            tier2.push(cand.name);
        } else if (matchesContextToken) {
            tier3.push(cand.name);
        }
    }

    return [...tier1a, ...tier1b, ...tier2, ...tier3].slice(0, MAX_PROMPT_KNOWN_ENTITIES_SLIM);
}

/**
 * Builds FTS5 lookup text for Workstream 2 supplemental prior-fact retrieval.
 * Concatenates `[speaker, text]` across all target turns; for short single-turn targets
 * (`< 8` non-stopword alphanumeric tokens), prepends the surrogate-safe tail (`.slice(-600)`)
 * of the immediately preceding non-system turn in `windowMessages`.
 */
export function buildExtractionFtsQueryText({ windowMessages = [], isMultiTurnBatch = false } = {}) {
    const msgs = Array.isArray(windowMessages) ? windowMessages : [];
    const targetMsgs = msgs.filter(m => m && m.isTargetSlot);
    if (targetMsgs.length === 0) return '';

    const targetText = targetMsgs
        .map(m => `${m.speaker ? `${m.speaker}: ` : ''}${m.text || ''}`)
        .join('\n')
        .trim();

    if (!isMultiTurnBatch) {
        const contentTokens = extractSignificantTokens(targetText, 2);
        if (contentTokens.size < 8) {
            const firstTargetIdx = msgs.indexOf(targetMsgs[0]);
            if (firstTargetIdx > 0) {
                const prev = msgs[firstTargetIdx - 1];
                if (prev && typeof prev.text === 'string' && prev.text.trim()) {
                    const tail = sliceTailSurrogateSafe(prev.text, 600).trim();
                    if (tail) {
                        const prevLine = `${prev.speaker ? `${prev.speaker}: ` : ''}${tail}`;
                        return `${prevLine}\n${targetText}`.trim();
                    }
                }
            }
        }
    }

    return targetText;
}

const CHITCHAT_MAX_CHARS = 180;
const CHITCHAT_MAX_WORDS = 32;
const CHITCHAT_MAX_SENTENCES = 3;

const ALLOWED_PHATIC_GESTURE_RE = /\*(?:smiles?|grins?|nods?|waves?|chuckles?|laughs?|giggles?|sighs?|winks?|shrugs?|beams?)(?:\s+(?:warmly|softly|gently|lightly|back|briefly|politely))?\*/gi;

const AFFIRMATIVE_OR_COMMITMENT_CUE_RE = /\b(?:yes|yeah|yep|yup|no|nope|nah|sure|okay|ok|alright|all\s+right|all\s+good|fine|deal|agreed|absolutely|definitely|of\s+course|certainly|never|sounds?\s+(?:good|great|nice|lovely|wonderful|fair)|count\s+me\s+in|i'?m\s+in|got\s+it|gotcha|understood|fair\s+enough|makes\s+sense|right|indeed|true|same\s+here|likewise|nods?)\b/i;

const STANDALONE_APPROVAL_CLAUSE_RE = /^(?:good|great|cool|awesome|nice)$/i;

const CHITCHAT_TEMPORAL_VETO_RE = /\b(?:sleep|slept|sleeping|nap|napped|napping|bed|bedtime|doze|dozed|slumber|dream|dreamed|dreamt|yawn|yawned|yawning|rest|rested|resting|wake|woke|woken|awoke|dawn|sunrise|sunset|dusk|midnight|tonight|goodnight|good\s+night|sweet\s+dreams|tomorrow|yesterday|next\s+(?:day|morning|week|month|year|time)|last\s+(?:night|week|month|year|time|day)|(?:previous|following|another|all|each|every|that|one|same|whole|entire)\s+day|day\s+(?:later|ago|before|after|passed|elapsed)|earlier|later|ago|hours?|days|weeks?|months?|years?|overnight|passed|elapsed|until\s+morning|camp(?:ed|ing)?\s+for\s+the\s+night)\b/i;

const CHITCHAT_MORNING_RE = /\b(?:good\s+)?morning\b/i;
const CHITCHAT_PRIOR_NIGHT_RE = /\b(?:night|goodnight|good\s+night|nighttime|nightfall|overnight|evening|dusk|twilight|midnight|sunset|bed|bedtime|sleep(?:ing)?|slept|asleep|slumber|dream(?:s|ing|ed|t)?|doz(?:e|ed|ing)|rest(?:ed|ing)?|nap(?:ped|ping)?|turn(?:ed|ing)?\s+in)\b/i;

const CHITCHAT_QUANTITY_WORD_RE = /\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|dozen|half|quarter|couple|pair|several|once|twice|first|second|third|fourth|fifth)\b/i;

const CHITCHAT_FIRST_PERSON_BIO_VETO_RE = /\b(?:my\s+(?!friend\b|goodness\b|god\b|bad\b|pleasure\b)|our\s+|i\s+(?:am\s+(?!doing\s+(?:good|great|well|fine|ok|okay|alright)\b|good\b|great\b|fine\b|well\b|ok\b|okay\b|alright\b|glad\b|happy\b|sorry\b)|was|were|have|had|live|lived|moved|grew|work|worked|study|studied|graduated|majored|born|prefer|love|loved|hate|hated|dislike|enjoy|enjoyed|like|want|wanted|need|needed|own|owned|bought|buy|sold|sell|got|get|gave|give|took|take|lost|found|stole|stolen|broke|broken|fixed|built|made|signed|swore|promised|vowed|agreed|refused|decided|plan|planned|planning|quit|joined|married|divorced|adopted|hired|fired|discovered|learned|heard|saw|witnessed|told|confessed|owe|owed|paid|pay|carry|wear|use|play|read|cook|bake|run|paint|travel|speak|come\s+from|head(?:ed|ing)?|leav(?:e|ing)|left|arrived)|i'(?:m\s+(?!doing\s+(?:good|great|well|fine|ok|okay|alright)\b|good\b|great\b|fine\b|well\b|ok\b|okay\b|alright\b|glad\b|happy\b|sorry\b)|ve\b|ll\b|d\b))\b/i;

const CHITCHAT_FACT_DOMAIN_VETO_RE = /\b(?:name|hometown|address|job|career|profession|degree|college|university|school|company|family|mother|mom|father|dad|sister|brother|wife|husband|partner|boyfriend|girlfriend|spouse|child|children|kid|kids|son|daughter|boss|coworker|pet|dog|cat|allergic|allergy|vegetarian|vegan|birthday|secret|hidden|locked|unlocked|destroyed|burned|poisoned|cursed|injured|wounded|sick|ill|died|killed|dead|pregnant|arrested|escaped|quest|mission|contract|debt|gold|silver|coin|money|dollar|dollars|price|cost|key|map|letter|ledger|book|sword|weapon|ring|amulet|potion|ship|horse|car|house|apartment|room|office|trust|betray|betrayed|enemy|ally|allied|engaged|married|divorced|hate|hated|love|loved|prefer|favorite|favourite|moved|quit|promised|vowed|swore)\b/i;

const PHATIC_QUESTION_CLAUSE_RE = /^(?:how\s+are\s+you(?:\s+(?:doing|holding\s+up|feeling))?|how(?:'s|\s+is)\s+it\s+going|how\s+have\s+you\s+been|how(?:'s|\s+is)\s+(?:everything|your\s+day(?:\s+going)?)|what(?:'s|\s+is)\s+up|you\s+(?:good|alright|okay|ok)|everything\s+(?:good|alright|okay|ok)|how\s+about\s+you|and\s+you)$/i;

const PHATIC_VOCATIVE_LEAD_RE = /^(?:oh\s+|well\s+|hey\s+)?(?:hi|hey|hello|howdy|yo|greetings|welcome|good\s+(?:morning|afternoon|evening)|morning|afternoon|evening|bye|goodbye|bye[\s-]+bye|farewell|see\s+ya|take\s+care|thanks(?:\s+(?:so\s+much|a\s+lot|again))?|thank\s+you(?:\s+(?:so\s+much|very\s+much|kindly))?)$/i;

const PHATIC_ALLOWED_CLAUSES = [
    /^(?:oh\s+|well\s+|hey\s+)?(?:hi|hey|hello|howdy|yo|greetings|welcome(?:\s+back)?|(?:good\s+)?(?:morning|afternoon|evening))(?:\s+(?:there|everyone|everybody|all|friend|friends|folks|buddy|pal))?$/i,
    /^(?:bye|goodbye|bye[\s-]+bye|farewell|see\s+ya|take\s+care|have\s+a\s+(?:good|great|nice|lovely|wonderful)\s+(?:one|day|afternoon|evening))(?:\s+(?:everyone|everybody|friend|friends|pal))?$/i,
    PHATIC_QUESTION_CLAUSE_RE,
    /^(?:(?:i(?:'m|\s+am)\s+)?(?:doing\s+)?(?:pretty\s+|really\s+|very\s+)?(?:good|great|fine|well|alright|all\s+right|okay|ok)(?:\s+enough)?|glad\s+to\s+hear\s+(?:that|it)|(?:it(?:'s|\s+is)\s+)?(?:so\s+|very\s+|really\s+)?(?:nice|good|great|lovely|wonderful)\s+to\s+(?:see|meet)\s+you(?:\s+too)?|(?:likewise|same\s+here|right\s+back\s+at\s+you)|all\s+good|no\s+worries|no\s+problem|not\s+a\s+problem|don'?t\s+mention\s+it|you(?:'re|\s+are)\s+(?:very\s+)?welcome|my\s+pleasure|anytime|excuse\s+me|pardon\s+me|(?:i(?:'m|\s+am)\s+)?(?:so\s+)?sorry(?:\s+about\s+that)?|my\s+bad|thank\s+you(?:\s+(?:so\s+much|very\s+much|kindly))?|thanks(?:\s+(?:so\s+much|a\s+lot|a\s+ton|a\s+bunch|again))?|much\s+appreciated|appreciate\s+it|sounds\s+(?:good|great|nice|lovely|wonderful)|fair\s+enough|makes\s+sense|got\s+it|gotcha|understood|right|indeed|true|yeah|yes|yep|sure|okay|ok|alright|all\s+right)$/i,
    /^(?:ha(?:ha)+|he(?:he)+|hi(?:hi)+|ho(?:ho)+|lol|lmao|rofl|heh|hmm+|hm+|uh|um|oh|ah+|ooh+|whew|phew|brr+|ugh|whoa|wow|yay|neat|cool|nice|lovely|wonderful|awesome|great|well|so)$/i,
    /^(?:(?:what\s+a\s+|such\s+|it(?:'s|\s+is)\s+(?:a\s+|so\s+|really\s+|pretty\s+|quite\s+)?)?(?:nice|lovely|beautiful|great|fine|pleasant|sunny|warm|cool|chilly|cold|crisp|breezy|windy|rainy|foggy|gloomy|dreary|overcast)\s+(?:weather|day|afternoon|evening|breeze|rain|wind)(?:\s+(?:out\s+there|outside|out))?)$/i,
];

function hasNonLatinLetter(text) {
    UNICODE_LETTER_RE.lastIndex = 0;
    let m;
    while ((m = UNICODE_LETTER_RE.exec(text)) !== null) {
        if (!LATIN_SCRIPT_RE.test(m[0])) return true;
    }
    return false;
}

function buildVocativeAddresseeKeys(activeCharacter, presentCharacters) {
    const keys = new Set();
    const addName = raw => {
        const clean = sanitizeInlineText(raw);
        if (!clean) return;
        const fullKey = normalizeLookupKey(clean);
        if (fullKey) keys.add(fullKey);
        const parts = clean.split(/\s+/).filter(Boolean);
        for (const p of parts) {
            const pk = normalizeLookupKey(p);
            if (pk && pk.length >= 2) keys.add(pk);
        }
    };
    addName(activeCharacter);
    for (const p of (Array.isArray(presentCharacters) ? presentCharacters : [])) {
        addName(p);
    }
    return keys;
}

function buildVocativeExactKeys(activeCharacter, presentCharacters) {
    const keys = new Set();
    const addName = raw => {
        const clean = sanitizeInlineText(raw);
        const fullKey = normalizeLookupKey(clean);
        if (fullKey) keys.add(fullKey);
    };
    addName(activeCharacter);
    for (const p of (Array.isArray(presentCharacters) ? presentCharacters : [])) {
        addName(p);
    }
    return keys;
}

function stripTrailingVocativeFromGreetingPhrase(clause, vocativeExactKeys, vocativeTokenKeys) {
    const trimmed = clause.trim();
    if (!trimmed) return { text: '', hadVocative: false };
    // Case A: "<greeting> <Addressee>" without comma (e.g. "Hey Captain Vane", "Good morning Mira")
    const words = trimmed.split(/\s+/);
    for (let splitAt = words.length - 1; splitAt >= 1; splitAt--) {
        const head = words.slice(0, splitAt).join(' ');
        const tail = words.slice(splitAt).join(' ');
        if (!PHATIC_VOCATIVE_LEAD_RE.test(head)) continue;
        const tailKey = normalizeLookupKey(tail);
        if (tailKey && (vocativeExactKeys.has(tailKey) || (words.length - splitAt === 1 && vocativeTokenKeys.has(tailKey)))) {
            return { text: head, hadVocative: true };
        }
    }
    return { text: trimmed, hadVocative: false };
}

function isPureChitchatSingleMessage(rawText, {
    priorTurnText = '',
    storyTimeHint = '',
    knownCandidates = [],
    activeCharacter = '',
    presentCharacters = [],
    checkPrior = true,
} = {}) {
    const text = String(rawText ?? '').normalize('NFC').trim();
    if (!text) return false;
    if (hasNonLatinLetter(text)) return false;
    if (text.length > CHITCHAT_MAX_CHARS) return false;

    const words = text.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) || [];
    if (words.length === 0 || words.length > CHITCHAT_MAX_WORDS) return false;

    const rawSentences = text.split(/[.!?\n]+/).map(s => s.trim()).filter(Boolean);
    if (rawSentences.length === 0 || rawSentences.length > CHITCHAT_MAX_SENTENCES) return false;

    // Cross-turn proposal / declarative confirmation guard (P1-1):
    // Fail open whenever `cleanPrior` is non-empty and target contains an affirmative,
    // acknowledgment, or `*nods*` cue UNLESS `cleanPrior` itself is strictly pure chitchat.
    const cleanPrior = String(priorTurnText ?? '').trim();
    if (
        checkPrior
        && cleanPrior
        && (
            AFFIRMATIVE_OR_COMMITMENT_CUE_RE.test(text)
            || /\*nods?(?:\s+[a-z]+)?\*/i.test(text)
            || text.split(/[.!?;,—–\n]+/).some(c => STANDALONE_APPROVAL_CLAUSE_RE.test(c.trim()))
        )
    ) {
        const priorIsPureBanter = isPureChitchatSingleMessage(cleanPrior, {
            priorTurnText: '',
            storyTimeHint,
            knownCandidates,
            activeCharacter,
            presentCharacters,
            checkPrior: false,
        });
        if (!priorIsPureBanter) {
            return false;
        }
    }

    // Closed positive gesture stripping: ONLY benign phatic gestures are stripped; all other `*...*` stay inline.
    let hadAllowedGesture = false;
    const stripped = text.replace(ALLOWED_PHATIC_GESTURE_RE, () => {
        hadAllowedGesture = true;
        return ' ';
    }).replace(/\s+/g, ' ').trim();

    // Any remaining '*' indicates non-allowlisted action narration -> force extraction.
    if (stripped.includes('*')) return false;

    // Pure gesture-only message (e.g. "*smiles warmly*"): safe only because cross-turn guard already ran above.
    if (!stripped) {
        return hadAllowedGesture;
    }

    // Negative-list vetoes on `stripped`:
    if (extractTemporalFtsPhrases(stripped).length > 0) return false;
    if (CHITCHAT_TEMPORAL_VETO_RE.test(stripped)) return false;
    if (
        CHITCHAT_MORNING_RE.test(stripped)
        && (CHITCHAT_PRIOR_NIGHT_RE.test(cleanPrior) || CHITCHAT_PRIOR_NIGHT_RE.test(String(storyTimeHint ?? '')))
    ) {
        return false;
    }
    if (/\d/.test(stripped) || CHITCHAT_QUANTITY_WORD_RE.test(stripped)) return false;
    if (CHITCHAT_FIRST_PERSON_BIO_VETO_RE.test(stripped) || CHITCHAT_FACT_DOMAIN_VETO_RE.test(stripped)) {
        return false;
    }

    const vocativeExactKeys = buildVocativeExactKeys(activeCharacter, presentCharacters);
    const vocativeTokenKeys = buildVocativeAddresseeKeys(activeCharacter, presentCharacters);

    // Sentence-level mid-sentence Unicode uppercase `\p{Lu}` proper-noun veto (evaluated BEFORE comma splitting).
    const sentencesWithPunct = stripped.match(/[^.!?\n]+[.!?]*/g) || [stripped];
    for (const rawSent of sentencesWithPunct) {
        const sent = rawSent.trim();
        if (!sent) continue;
        // Question veto: any `?` sentence must reduce purely to phatic question + optional phatic greeting/vocative.
        const isQuestion = sent.includes('?');
        const sentBody = sent.replace(/[.!?]+$/g, '').trim();
        if (!sentBody) continue;

        const sentWords = [...sentBody.matchAll(/[\p{L}][\p{L}'’-]*/gu)];
        // Collect character ranges of exact vocative addressee spans that follow a greeting/farewell/thanks lead.
        const allowedVocativeCharRanges = [];
        const commaParts = sentBody.split(/[,;—–]+/);
        let scanOffset = 0;
        for (let pIdx = 0; pIdx < commaParts.length; pIdx++) {
            const rawPart = commaParts[pIdx];
            const partStart = sentBody.indexOf(rawPart, scanOffset);
            scanOffset = partStart + rawPart.length;
            const trimmedPart = rawPart.trim();
            if (!trimmedPart) continue;
            const trimLeadingOffset = partStart + rawPart.indexOf(trimmedPart);
            const partKey = normalizeLookupKey(trimmedPart);
            const prevTrimmed = pIdx > 0 ? commaParts[pIdx - 1].trim() : '';
            const nextTrimmed = pIdx + 1 < commaParts.length ? commaParts[pIdx + 1].trim() : '';
            const isVocativeCommaClause = (
                (vocativeExactKeys.has(partKey) || vocativeTokenKeys.has(partKey))
                && (PHATIC_VOCATIVE_LEAD_RE.test(prevTrimmed) || PHATIC_VOCATIVE_LEAD_RE.test(nextTrimmed))
            );
            if (isVocativeCommaClause) {
                allowedVocativeCharRanges.push([trimLeadingOffset, trimLeadingOffset + trimmedPart.length]);
                continue;
            }
            const strippedVoc = stripTrailingVocativeFromGreetingPhrase(trimmedPart, vocativeExactKeys, vocativeTokenKeys);
            if (strippedVoc.hadVocative) {
                const tailStart = trimLeadingOffset + strippedVoc.text.length;
                allowedVocativeCharRanges.push([tailStart, trimLeadingOffset + trimmedPart.length]);
            }
        }
        const inAllowedVocative = (startIdx, endIdx) => allowedVocativeCharRanges.some(
            ([a, b]) => startIdx >= a && endIdx <= b,
        );

        for (let wIdx = 1; wIdx < sentWords.length; wIdx++) {
            const m = sentWords[wIdx];
            const word = m[0];
            if (!UPPERCASE_LETTER_START_RE.test(word)) continue;
            if (/^(?:I|I['’](?:m|ve|ll|d)|OK|Ok|O)$/.test(word)) continue;
            if (inAllowedVocative(m.index, m.index + word.length)) continue;
            return false;
        }

        if (isQuestion) {
            const qClauses = sentBody.split(/[,;—–]+/).map(c => c.trim()).filter(Boolean);
            let sawPhaticQ = false;
            for (let cIdx = 0; cIdx < qClauses.length; cIdx++) {
                const c = qClauses[cIdx];
                if (PHATIC_QUESTION_CLAUSE_RE.test(c)) {
                    sawPhaticQ = true;
                    continue;
                }
                const cKey = normalizeLookupKey(c);
                const prevC = cIdx > 0 ? qClauses[cIdx - 1] : '';
                if (
                    (vocativeExactKeys.has(cKey) || vocativeTokenKeys.has(cKey))
                    && (PHATIC_VOCATIVE_LEAD_RE.test(prevC) || PHATIC_QUESTION_CLAUSE_RE.test(prevC))
                ) {
                    continue;
                }
                const strippedC = stripTrailingVocativeFromGreetingPhrase(c, vocativeExactKeys, vocativeTokenKeys).text;
                if (PHATIC_ALLOWED_CLAUSES.some(re => re.test(strippedC))) continue;
                return false;
            }
            if (!sawPhaticQ) return false;
        }
    }

    // Known entity veto: any hit against `knownCandidates` forces extraction UNLESS it is strictly
    // an active/present vocative addressee in a greeting/farewell/thanks clause.
    const normStripped = normalizeMatchText(stripped);
    for (const cand of (Array.isArray(knownCandidates) ? knownCandidates : [])) {
        for (const form of cand.forms) {
            if (!matchesBoundaryForm(normStripped, form)) continue;
            if (vocativeExactKeys.has(form) || vocativeTokenKeys.has(form)) continue;
            return false;
        }
    }

    // Closed Positive Phatic Qualification: split on clause delimiters; EVERY clause must match.
    const clauses = stripped.split(/[.!?;,—–\n]+/).map(c => c.trim()).filter(Boolean);
    if (clauses.length === 0) return false;
    for (let i = 0; i < clauses.length; i++) {
        const clause = clauses[i];
        const strippedVoc = stripTrailingVocativeFromGreetingPhrase(clause, vocativeExactKeys, vocativeTokenKeys);
        if (PHATIC_ALLOWED_CLAUSES.some(re => re.test(strippedVoc.text))) {
            continue;
        }
        const clauseKey = normalizeLookupKey(clause);
        const prevClause = i > 0 ? clauses[i - 1] : '';
        const nextClause = i + 1 < clauses.length ? clauses[i + 1] : '';
        const isAdjVocative = (vocativeExactKeys.has(clauseKey) || vocativeTokenKeys.has(clauseKey))
            && (
                PHATIC_VOCATIVE_LEAD_RE.test(prevClause)
                || PHATIC_VOCATIVE_LEAD_RE.test(nextClause)
                || PHATIC_QUESTION_CLAUSE_RE.test(prevClause)
            );
        if (isAdjVocative) continue;
        return false;
    }

    return true;
}

function formatCompactEdgeText(edge) {
    const rawSubj = getSubjectRaw(edge);
    const rawObj = getObjectRaw(edge);
    const rawFact = getFactText(edge);
    const escapedSubj = escapePromptTokens(rawSubj);
    const escapedObj = escapePromptTokens(rawObj);
    const escapedFact = escapePromptTokens(rawFact);
    if (!escapedFact) {
        if (escapedSubj && escapedObj) return `${escapedSubj} → ${escapedObj}`;
        return escapedSubj || escapedObj;
    }
    const normSubj = normalizeMatchText(rawSubj);
    const normObj = normalizeMatchText(rawObj);
    const normFact = normalizeMatchText(rawFact);
    const startsWithSubj = Boolean(normSubj)
        && normFact.startsWith(normSubj)
        && (normFact.length === normSubj.length || !ALNUM_CHAR_RE.test(normFact[normSubj.length]));
    const factHasObj = Boolean(normObj) && (
        normObj.length >= 2
            ? matchesBoundaryForm(normFact, normObj)
            : normFact.includes(normObj)
    );
    const keepSubj = Boolean(escapedSubj) && !startsWithSubj;
    const keepObj = Boolean(escapedObj) && !factHasObj && normObj !== normSubj;

    if (keepSubj && keepObj) return `${escapedSubj} → ${escapedObj}: ${escapedFact}`;
    if (keepSubj) return `${escapedSubj}: ${escapedFact}`;
    if (keepObj) return `${escapedFact} [${escapedObj}]`;
    return escapedFact;
}

export function selectAndAssignPromptEdgeHandles(activeEdges = [], resolvedTick = 0, supplementalFacts = []) {
    const safeActiveEdges = Array.isArray(activeEdges) ? activeEdges.filter(e => e && getEdgeId(e)) : [];
    const activeEdgeIdSet = new Set(safeActiveEdges.map(getEdgeId));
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

    const recentFactIdSet = new Set(recentFacts.map(getEdgeId));
    const relatedPriorFacts = [];
    const seenSupIds = new Set();
    for (const sup of (Array.isArray(supplementalFacts) ? supplementalFacts : [])) {
        if (!sup || typeof sup !== 'object') continue;
        const id = getEdgeId(sup);
        if (!id || !activeEdgeIdSet.has(id) || openThreadIdSet.has(id) || recentFactIdSet.has(id) || seenSupIds.has(id)) {
            continue;
        }
        seenSupIds.add(id);
        relatedPriorFacts.push(sup);
        if (relatedPriorFacts.length >= MAX_PROMPT_SUPPLEMENTAL_FACTS) break;
    }

    const handleRecord = Object.create(null);
    const handleByEdgeId = new Map();
    let nextHandleNum = 1;
    for (const edge of [...openThreads, ...recentFacts, ...relatedPriorFacts]) {
        const id = getEdgeId(edge);
        if (!id || handleByEdgeId.has(id)) continue;
        const handle = `E${nextHandleNum++}`;
        handleRecord[handle] = id;
        handleByEdgeId.set(id, handle);
    }

    return {
        openThreads,
        recentFacts,
        relatedPriorFacts,
        promptHandleMap: { ...handleRecord },
        handleByEdgeId,
    };
}

export function resolvePromptHandleRef(rawRef, handleToEdgeId) {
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

export function deriveDeterministicEdgeId({ branchId, mesId, swipeId, contentSha256, index, tempId = '' }) {
    const seed = `rv-edge-v2|${branchId}|${mesId}|${swipeId}|${contentSha256}|${index}|${tempId}`;
    const bytes = createHash('sha256').update(seed, 'utf8').digest().subarray(0, 16);
    // Format as RFC 4122 deterministic v5-style UUID
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function assertValidLedger(ledger) {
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

function readActiveSwipeOverride(activeSwipes, mesId) {
    if (!activeSwipes || !Number.isInteger(mesId) || mesId < 0) return null;
    let raw;
    if (activeSwipes instanceof Map) {
        if (!activeSwipes.has(mesId)) return null;
        raw = activeSwipes.get(mesId);
    } else if (typeof activeSwipes === 'object' && !Array.isArray(activeSwipes)) {
        const key = String(mesId);
        if (!Object.prototype.hasOwnProperty.call(activeSwipes, key)) return null;
        raw = activeSwipes[key];
    } else {
        return null;
    }
    const parsed = toFiniteNumber(raw, NaN);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return Math.min(Math.floor(parsed), Number.MAX_SAFE_INTEGER);
}

/**
 * Resolves the active swipe ID for a message slot, preferring an explicit non-negative
 * integer override in `activeSwipes` over `msg.swipe_id`, defaulting to `0`.
 */
export function resolveSlotSwipeId(msg, activeSwipes = null, mesId = -1) {
    const override = readActiveSwipeOverride(activeSwipes, mesId);
    if (override !== null) return override;
    return toSafeNonNegativeInt(msg?.swipe_id, 0);
}

const DENSITY_CLAUSE_SPLIT_RE = /[.!?。！？；\n]+/u;
const DENSITY_MID_SENTENCE_PROPER_RE = /(?<=[\p{Ll},;:(—–-]\s+)(\p{Lu}[\p{Ll}\p{M}]{2,}(?:\s+\p{Lu}[\p{Ll}\p{M}]{2,})*)/gu;
const DENSITY_SERIAL_CODE_RE = /#\p{Nd}+\b|\b[A-Z]{2,}-?\p{Nd}+\b/gu;
const DENSITY_QUANTITY_OR_CURRENCY_RE = /\p{Sc}\s*\p{Nd}+(?:[.,]\p{Nd}+)?|\p{Nd}+(?:[.,:/-]\p{Nd}+)?/gu;
const DENSITY_TRANSITION_CUE_RE = /\b(?:swapped?|traded?|exchanged?|handed|gave|given|took|taken|received?|issued?|paid|owed?|owes|borrowed?|lent|bought|sold|locked|unlocked|sealed|unsealed|stashed|stored|hid|hidden|moved|relocated|transferred?|diverted?|assigned?|promoted?|suspended?|fired|hired|arrested|escaped|departed?|arrived?|boarded|sailed|traveled|rerouted?|halted|collapsed?|cracked|broken|repaired?|forged|signed|swore|vowed|promised|agreed|refused|betrayed|confessed|whispered|secretly|discovered?|found|stole|stolen|burned|destroyed|injured|wounded|killed|died|poisoned|cursed|next\s+(?:morning|day|week)|days?\s+later|weeks?\s+later|hours?\s+later|overnight|at\s+(?:dawn|dusk|midnight|noon))\b/gi;
const UNSPACED_CHAR_GLOBAL_RE = new RegExp(UNSPACED_OR_CJK_SCRIPT_RE.source, 'gu');

function findPriorNonSystemMsg(messages, beforeMesId) {
    if (!Array.isArray(messages) || !Number.isInteger(beforeMesId) || beforeMesId <= 0) {
        return null;
    }
    for (let i = beforeMesId - 1; i >= 0; i--) {
        const prev = messages[i];
        if (!prev || typeof prev !== 'object') continue;
        if (prev.is_system === true || Boolean(prev.extra?.is_quiet)) continue;
        const cleaned = stripReasoningBlocks(typeof prev.mes === 'string' ? prev.mes : '');
        if (!hasSubstantiveTurnText(cleaned)) continue;
        return {
            mesId: i,
            isUser: Boolean(prev.is_user),
            text: truncateSurrogateSafe(cleaned, MAX_CONTEXT_TURN_CHARS),
        };
    }
    return null;
}

function resolveBatchTargetEntries({
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    activeSwipes = null,
} = {}) {
    const messages = Array.isArray(chatMessages) ? chatMessages : [];
    const rawTargetMesId = (targetMesId === null || targetMesId === undefined)
        ? messages.length - 1
        : Math.floor(toFiniteNumber(targetMesId, -1));
    if (rawTargetMesId < 0 || rawTargetMesId >= messages.length) {
        return {
            rawTargetMesId,
            effectiveBatchStart: rawTargetMesId,
            isMultiTurnBatch: false,
            entries: [],
        };
    }

    const hasBatchStart = batchStartMesId !== null
        && batchStartMesId !== undefined
        && !(typeof batchStartMesId === 'string' && batchStartMesId.trim() === '');
    const parsedBatchStart = hasBatchStart
        ? Math.max(0, Math.floor(toFiniteNumber(batchStartMesId, rawTargetMesId)))
        : rawTargetMesId;
    const requestedStart = parsedBatchStart < rawTargetMesId ? parsedBatchStart : rawTargetMesId;

    const hasExplicitTargetSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
    const parsedExplicitSwipe = hasExplicitTargetSwipe ? toSafeNonNegativeInt(targetSwipeId, -1) : null;

    // P2-2: Walk backward from rawTargetMesId down to requestedStart counting up to
    // MAX_MULTI_TURN_WINDOW_CAP (26) substantive non-system/non-quiet turns (matching prepareEpisodicExtraction).
    const entriesReversed = [];
    for (let m = rawTargetMesId; m >= requestedStart && entriesReversed.length < MAX_MULTI_TURN_WINDOW_CAP; m--) {
        const msg = messages[m];
        if (!msg || typeof msg !== 'object') continue;
        if (msg.is_system === true || Boolean(msg.extra?.is_quiet)) continue;

        let rawText = typeof msg.mes === 'string' ? msg.mes : '';
        if (m === rawTargetMesId) {
            if (hasExplicitTargetSwipe && parsedExplicitSwipe < 0) continue;
            const msgActiveSwipe = toSafeNonNegativeInt(msg.swipe_id, 0);
            const effSwipe = hasExplicitTargetSwipe
                ? parsedExplicitSwipe
                : resolveSlotSwipeId(msg, activeSwipes, m);
            if (effSwipe !== msgActiveSwipe) {
                if (!Array.isArray(msg.swipes) || typeof msg.swipes[effSwipe] !== 'string') {
                    continue;
                }
                rawText = msg.swipes[effSwipe];
            } else if (!rawText && Array.isArray(msg.swipes) && typeof msg.swipes[effSwipe] === 'string') {
                rawText = msg.swipes[effSwipe];
            }
        }

        const cleaned = stripReasoningBlocks(rawText);
        if (!hasSubstantiveTurnText(cleaned)) continue;

        entriesReversed.push({
            mesId: m,
            isUser: Boolean(msg.is_user),
            text: truncateSurrogateSafe(cleaned, MAX_TARGET_TURN_CHARS),
            swipeId: m === rawTargetMesId && hasExplicitTargetSwipe && parsedExplicitSwipe >= 0
                ? parsedExplicitSwipe
                : resolveSlotSwipeId(msg, activeSwipes, m),
        });
    }

    const entries = entriesReversed.reverse();
    const effectiveBatchStart = entries.length > 0
        ? Math.min(rawTargetMesId, entries[0].mesId)
        : rawTargetMesId;

    return {
        rawTargetMesId,
        effectiveBatchStart,
        isMultiTurnBatch: effectiveBatchStart < rawTargetMesId,
        entries,
    };
}

/**
 * Computes a deterministic, strictly domain-general extraction density score for
 * target message(s) in `[effectiveBatchStart..targetMesId]`.
 * Uses structural/Unicode features (non-Latin 2.5x length parity, clause breaks,
 * distinct known-entity/proper-noun/serial-code breadth, Unicode digits/currency,
 * and domain-general state-transition cues) with zero dataset-specific hacks.
 */
export function scoreTurnExtractionDensity({
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    knownEntities = [],
    activeCharacter = '',
    presentCharacters = [],
    activeSwipes = null,
    storyTimeHint = '',
} = {}) {
    const { entries } = resolveBatchTargetEntries({
        chatMessages,
        targetMesId,
        targetSwipeId,
        batchStartMesId,
        activeSwipes,
    });

    if (entries.length === 0) {
        return {
            score: 0,
            avgScorePerAssistantTurn: 0,
            level: 'low',
            targetAssistantCount: 0,
            targetMessageCount: 0,
            totalTargetChars: 0,
            distinctEntityCount: 0,
            quantityCueCount: 0,
            transitionCueCount: 0,
            allTargetBanter: false,
            perMessageScores: [],
        };
    }

    const cleanActiveChar = truncateSurrogateSafe(sanitizeInlineText(activeCharacter), MAX_ENTITY_LABEL_CHARS);
    const cleanPresent = dedupeSanitizedNames(presentCharacters, 32);
    const knownCandidates = normalizeKnownEntityCandidates(knownEntities, MAX_PROMPT_KNOWN_ENTITIES_CANDIDATES);
    const cleanTimeHint = truncateSurrogateSafe(sanitizeInlineText(storyTimeHint), MAX_STORY_TIME_LABEL_CHARS);

    const messages = Array.isArray(chatMessages) ? chatMessages : [];
    const findPriorText = mesId => {
        for (let i = mesId - 1; i >= 0; i--) {
            const prev = messages[i];
            if (!prev || typeof prev !== 'object') continue;
            if (prev.is_system === true || Boolean(prev.extra?.is_quiet)) continue;
            const cleaned = stripReasoningBlocks(typeof prev.mes === 'string' ? prev.mes : '');
            if (cleaned) return cleaned;
        }
        return '';
    };

    const distinctEntityKeys = new Set();
    let totalScore = 0;
    let totalTargetChars = 0;
    let targetAssistantCount = 0;
    let quantityCueCount = 0;
    let transitionCueCount = 0;
    let allTargetBanter = true;
    const perMessageScores = [];

    for (let idx = 0; idx < entries.length; idx++) {
        const entry = entries[idx];
        const text = entry.text;
        totalTargetChars += text.length;
        if (!entry.isUser) {
            targetAssistantCount += 1;
        }

        const priorTurnText = idx > 0 ? entries[idx - 1].text : findPriorText(entry.mesId);
        const isBanter = isPureChitchatSingleMessage(text, {
            priorTurnText,
            storyTimeHint: cleanTimeHint,
            knownCandidates,
            activeCharacter: cleanActiveChar,
            presentCharacters: cleanPresent,
        });
        if (!isBanter) {
            allTargetBanter = false;
        }

        if (isBanter) {
            perMessageScores.push({
                mesId: entry.mesId,
                isUser: entry.isUser,
                score: 0,
                isBanter: true,
                chars: text.length,
            });
            continue;
        }

        const unspacedMatches = text.match(UNSPACED_CHAR_GLOBAL_RE);
        const unspacedCount = unspacedMatches ? unspacedMatches.length : 0;
        const effectiveChars = (text.length - unspacedCount) + Math.round(unspacedCount * 2.5);
        const lengthPoints = Math.min(4.0, effectiveChars / 180);

        const clauses = text
            .split(DENSITY_CLAUSE_SPLIT_RE)
            .map(s => s.trim())
            .filter(s => s.length >= 3);
        const clausePoints = Math.min(2.5, Math.max(0, clauses.length - 1) * 0.5);

        const normText = normalizeMatchText(text);
        const msgKnownKeys = new Set();
        for (const cand of knownCandidates) {
            if (cand.forms.some(form => matchesBoundaryForm(normText, form))) {
                msgKnownKeys.add(cand.nameKey);
                distinctEntityKeys.add(cand.nameKey);
            }
        }

        const msgProperKeys = new Set();
        DENSITY_MID_SENTENCE_PROPER_RE.lastIndex = 0;
        let properMatch;
        while ((properMatch = DENSITY_MID_SENTENCE_PROPER_RE.exec(text)) !== null) {
            const pk = normalizeLookupKey(properMatch[1]);
            if (pk && !msgKnownKeys.has(pk) && !PROMPT_TOKEN_STOPWORDS.has(pk)) {
                msgProperKeys.add(pk);
                distinctEntityKeys.add(pk);
            }
        }

        const msgCodes = new Set();
        DENSITY_SERIAL_CODE_RE.lastIndex = 0;
        let codeMatch;
        while ((codeMatch = DENSITY_SERIAL_CODE_RE.exec(text)) !== null) {
            msgCodes.add(codeMatch[0].toUpperCase());
        }
        const entityPoints = Math.min(
            4.5,
            msgKnownKeys.size * 0.9 + msgProperKeys.size * 0.65 + msgCodes.size * 1.1,
        );

        const msgQuantities = new Set();
        DENSITY_QUANTITY_OR_CURRENCY_RE.lastIndex = 0;
        let qtyMatch;
        while ((qtyMatch = DENSITY_QUANTITY_OR_CURRENCY_RE.exec(text)) !== null) {
            msgQuantities.add(qtyMatch[0]);
        }
        quantityCueCount += msgQuantities.size;
        const qtyPoints = Math.min(2.5, msgQuantities.size * 0.75);

        const msgTransitions = new Set();
        DENSITY_TRANSITION_CUE_RE.lastIndex = 0;
        let transMatch;
        while ((transMatch = DENSITY_TRANSITION_CUE_RE.exec(text)) !== null) {
            msgTransitions.add(transMatch[0].toLowerCase().replace(/\s+/g, ' '));
        }
        transitionCueCount += msgTransitions.size;
        const transitionPoints = Math.min(3.5, msgTransitions.size * 0.7);

        const msgScore = Number((lengthPoints + clausePoints + entityPoints + qtyPoints + transitionPoints).toFixed(2));
        totalScore += msgScore;
        perMessageScores.push({
            mesId: entry.mesId,
            isUser: entry.isUser,
            score: msgScore,
            isBanter: false,
            chars: text.length,
        });
    }

    const roundedScore = Number(totalScore.toFixed(2));
    const denom = Math.max(1, targetAssistantCount || entries.length);
    const avgScorePerAssistantTurn = Number((roundedScore / denom).toFixed(2));

    let level = 'moderate';
    if (allTargetBanter || roundedScore < 8 || avgScorePerAssistantTurn < 3.0) {
        level = 'low';
    } else if ((avgScorePerAssistantTurn >= 8.0 && roundedScore >= 20) || roundedScore >= 36) {
        level = 'very_high';
    } else if ((avgScorePerAssistantTurn >= 5.0 && roundedScore >= ADAPTIVE_SPLIT_SCORE_THRESHOLD) || roundedScore >= 24) {
        level = 'high';
    }

    return {
        score: roundedScore,
        avgScorePerAssistantTurn,
        level,
        targetAssistantCount,
        targetMessageCount: entries.length,
        totalTargetChars,
        distinctEntityCount: distinctEntityKeys.size,
        quantityCueCount,
        transitionCueCount,
        allTargetBanter,
        perMessageScores,
    };
}

function computeBalancedAssistantPartition(assistantCount, level, maxSubBatches) {
    const safeMax = Math.max(1, Math.min(MAX_ADAPTIVE_SUB_BATCHES, Math.floor(toFiniteNumber(maxSubBatches, MAX_ADAPTIVE_SUB_BATCHES))));
    if (safeMax <= 1 || assistantCount <= 3) return [assistantCount];
    if (assistantCount === 4) {
        return [2, 2];
    }
    if (assistantCount === 5) {
        return [3, 2];
    }
    if (assistantCount === 6) {
        return (level === 'very_high' && safeMax >= 3) ? [2, 2, 2] : [3, 3];
    }
    if (assistantCount === 7) {
        return safeMax >= 3 ? [3, 2, 2] : [4, 3];
    }
    if (assistantCount === 8) {
        if (level === 'very_high' && safeMax >= 4) return [2, 2, 2, 2];
        if (safeMax >= 3) return [3, 3, 2];
        return [4, 4];
    }
    const targetGroups = Math.min(safeMax, Math.max(2, Math.ceil(assistantCount / 3)));
    const base = Math.floor(assistantCount / targetGroups);
    const rem = assistantCount % targetGroups;
    const sizes = [];
    for (let i = 0; i < targetGroups; i++) {
        sizes.push(base + (i < rem ? 1 : 0));
    }
    return sizes;
}

/**
 * Plans deterministic chronological sub-batches for a multi-turn extraction window.
 * Never splits single turns, edits, replacements, quiet/low-density batches, or `<= 3` assistant turns
 * (6-message live chat batches stay unsplit for optimal token economy and supersession recall).
 * Splits dense multi-event catch-up/backfill batches (`>= 4` assistant turns, `high` / `very_high`)
 * into balanced `2..3`-assistant-turn sub-batches along substantive non-quiet assistant-turn boundaries.
 */
export function planAdaptiveExtractionBatches({
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    knownEntities = [],
    activeCharacter = '',
    presentCharacters = [],
    activeSwipes = null,
    storyTimeHint = '',
    isEdit = false,
    replace = false,
    maxSubBatches = MAX_ADAPTIVE_SUB_BATCHES,
} = {}) {
    const resolved = resolveBatchTargetEntries({
        chatMessages,
        targetMesId,
        targetSwipeId,
        batchStartMesId,
        activeSwipes,
    });
    const densityAssessment = scoreTurnExtractionDensity({
        chatMessages,
        targetMesId,
        targetSwipeId,
        batchStartMesId,
        knownEntities,
        activeCharacter,
        presentCharacters,
        activeSwipes,
        storyTimeHint,
    });

    const rawTargetMesId = resolved.rawTargetMesId;
    const effectiveBatchStart = resolved.effectiveBatchStart;
    const isMultiTurnBatch = resolved.isMultiTurnBatch;

    const buildUnsplitPlan = () => {
        const singleRangeStart = isMultiTurnBatch ? effectiveBatchStart : null;
        return {
            shouldSplit: false,
            densityAssessment,
            effectiveBatchStart,
            suggestedSubBatchEndMesId: null,
            subBatches: rawTargetMesId >= 0
                ? [{
                    batchStartMesId: singleRangeStart,
                    targetMesId: rawTargetMesId,
                    assistantCount: densityAssessment.targetAssistantCount,
                    score: densityAssessment.score,
                }]
                : [],
        };
    };

    if (
        !isMultiTurnBatch
        || isEdit === true
        || replace === true
        || rawTargetMesId < 0
        || densityAssessment.level === 'low'
        || densityAssessment.score <= ADAPTIVE_SPLIT_SCORE_THRESHOLD
        || densityAssessment.targetAssistantCount <= 3
    ) {
        return buildUnsplitPlan();
    }

    // P1-2: Fail closed to unsplit when rawTargetMesId itself is invalid/non-substantive/system
    // or carries an out-of-bounds swipe override, so prepareEpisodicExtraction handles the whole
    // request uniformly with 0 LLM calls and 0 partial sub-batch commits.
    const rawMessages = Array.isArray(chatMessages) ? chatMessages : [];
    const trailingTargetMsg = (rawTargetMesId >= 0 && rawTargetMesId < rawMessages.length)
        ? rawMessages[rawTargetMesId]
        : null;
    if (!trailingTargetMsg || typeof trailingTargetMsg !== 'object' || trailingTargetMsg.is_system === true) {
        return buildUnsplitPlan();
    }
    const hasExplicitTailSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
    const parsedTailSwipe = hasExplicitTailSwipe ? toSafeNonNegativeInt(targetSwipeId, -1) : null;
    if (hasExplicitTailSwipe && parsedTailSwipe < 0) {
        return buildUnsplitPlan();
    }
    const resolvedTailSwipe = hasExplicitTailSwipe
        ? parsedTailSwipe
        : resolveSlotSwipeId(trailingTargetMsg, activeSwipes, rawTargetMesId);
    const tailMsgActiveSwipe = toSafeNonNegativeInt(trailingTargetMsg.swipe_id, 0);
    const tailRequestsDifferentSwipe = resolvedTailSwipe !== tailMsgActiveSwipe;
    const hasTailSwipeEntry = Array.isArray(trailingTargetMsg.swipes)
        && typeof trailingTargetMsg.swipes[resolvedTailSwipe] === 'string';
    if (tailRequestsDifferentSwipe && !hasTailSwipeEntry) {
        return buildUnsplitPlan();
    }
    const rawTailText = tailRequestsDifferentSwipe
        ? trailingTargetMsg.swipes[resolvedTailSwipe]
        : (typeof trailingTargetMsg.mes === 'string'
            ? trailingTargetMsg.mes
            : (hasTailSwipeEntry ? trailingTargetMsg.swipes[resolvedTailSwipe] : ''));
    if (!hasSubstantiveTurnText(stripReasoningBlocks(rawTailText))) {
        return buildUnsplitPlan();
    }

    const assistantEntries = resolved.entries.filter(e => !e.isUser);
    const assistantCount = assistantEntries.length;
    if (assistantCount <= 3) {
        return buildUnsplitPlan();
    }

    const canSplit = assistantCount >= 4
        && (densityAssessment.level === 'high' || densityAssessment.level === 'very_high');
    if (!canSplit) {
        return buildUnsplitPlan();
    }

    const partitionSizes = computeBalancedAssistantPartition(assistantCount, densityAssessment.level, maxSubBatches);
    if (partitionSizes.length <= 1) {
        return buildUnsplitPlan();
    }

    const scoreByMesId = new Map(densityAssessment.perMessageScores.map(item => [item.mesId, item.score]));
    const subBatches = [];
    let asstCursor = 0;
    let nextStartMesId = effectiveBatchStart;

    for (let g = 0; g < partitionSizes.length; g++) {
        const size = partitionSizes[g];
        const isLast = g === partitionSizes.length - 1;
        const groupAsstEndIdx = Math.min(assistantEntries.length - 1, asstCursor + size - 1);
        const subEndMesId = isLast ? rawTargetMesId : assistantEntries[groupAsstEndIdx].mesId;
        const subStartMesId = Math.min(nextStartMesId, subEndMesId);

        let subScore = 0;
        let subAsstCount = 0;
        for (const entry of resolved.entries) {
            if (entry.mesId < subStartMesId || entry.mesId > subEndMesId) continue;
            subScore += scoreByMesId.get(entry.mesId) ?? 0;
            if (!entry.isUser) subAsstCount += 1;
        }

        subBatches.push({
            batchStartMesId: subStartMesId < subEndMesId ? subStartMesId : null,
            targetMesId: subEndMesId,
            assistantCount: subAsstCount,
            score: Number(subScore.toFixed(2)),
        });

        asstCursor += size;
        nextStartMesId = subEndMesId + 1;
    }

    if (subBatches.length <= 1) {
        return buildUnsplitPlan();
    }

    return {
        shouldSplit: true,
        densityAssessment,
        effectiveBatchStart,
        suggestedSubBatchEndMesId: subBatches[0].targetMesId,
        subBatches,
    };
}

/**
 * Computes the exact C5 target-turn SHA-256 hash over an unsplit `[effectiveBatchStart..targetMesId]`
 * span (matching `prepareEpisodicExtraction` verbatim) for legacy replay idempotency (P0-3).
 */
export function computeUnsplitBatchSha256({
    chatMessages = [],
    targetMesId = null,
    targetSwipeId = undefined,
    batchStartMesId = null,
    windowSize = DEFAULT_EXTRACTION_WINDOW,
    activeCharacter = '',
    activeSwipes = null,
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
    if (!targetMsg || typeof targetMsg !== 'object' || targetMsg.is_system === true) {
        return { contentSha256: '', effectiveBatchStart: rawTargetMesId };
    }

    const hasExplicitTargetSwipe = targetSwipeId !== undefined && targetSwipeId !== null;
    const parsedExplicitSwipe = hasExplicitTargetSwipe ? toSafeNonNegativeInt(targetSwipeId, -1) : null;
    const resolvedTargetSwipeId = hasExplicitTargetSwipe
        ? (parsedExplicitSwipe >= 0 ? parsedExplicitSwipe : -1)
        : resolveSlotSwipeId(targetMsg, activeSwipes, rawTargetMesId);
    if (resolvedTargetSwipeId < 0) {
        return { contentSha256: '', effectiveBatchStart: rawTargetMesId };
    }

    const msgActiveSwipeId = toSafeNonNegativeInt(targetMsg.swipe_id, 0);
    const requestsDifferentSwipe = resolvedTargetSwipeId !== msgActiveSwipeId;
    const hasTargetSwipeEntry = Array.isArray(targetMsg.swipes)
        && typeof targetMsg.swipes[resolvedTargetSwipeId] === 'string';
    if (requestsDifferentSwipe && !hasTargetSwipeEntry) {
        return { contentSha256: '', effectiveBatchStart: rawTargetMesId };
    }

    const rawTargetText = requestsDifferentSwipe
        ? targetMsg.swipes[resolvedTargetSwipeId]
        : (typeof targetMsg.mes === 'string'
            ? targetMsg.mes
            : (hasTargetSwipeEntry ? targetMsg.swipes[resolvedTargetSwipeId] : ''));
    const cleanedTargetText = stripReasoningBlocks(rawTargetText);
    if (!hasSubstantiveTurnText(cleanedTargetText)) {
        return { contentSha256: '', effectiveBatchStart: rawTargetMesId };
    }

    const cleanActiveChar = truncateSurrogateSafe(sanitizeInlineText(activeCharacter), MAX_ENTITY_LABEL_CHARS);
    const hasBatchStart = batchStartMesId !== null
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
        if (msg.is_system === true || (i !== rawTargetMesId && Boolean(msg.extra?.is_quiet))) continue;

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
    if (windowMessages.length === 0) {
        return { contentSha256: '', effectiveBatchStart: rawTargetMesId };
    }
    if (isMultiTurnBatch && effectiveBatchStart < windowMessages[0].mesId) {
        effectiveBatchStart = Math.min(rawTargetMesId, windowMessages[0].mesId);
        isMultiTurnBatch = effectiveBatchStart < rawTargetMesId;
        for (const wm of windowMessages) {
            wm.isTargetSlot = wm.mesId >= effectiveBatchStart && wm.mesId <= rawTargetMesId;
        }
    }
    const targetEntry = windowMessages[windowMessages.length - 1];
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
    return {
        contentSha256: createHash('sha256').update(hashPayload, 'utf8').digest('hex'),
        effectiveBatchStart,
    };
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
    isEdit = false,
    replace = false,
    enableChitchatPreSkip = true,
    activeSwipes = null,
    supplementalFacts = [],
    resolveRelatedPriorFacts = null,
    wireFormat = 'json',
} = {}) {
    const resolvedWireFormat = normalizeExtractionWireFormat(wireFormat);
    const activeSystemPrompt = resolvedWireFormat === 'plist'
        ? EPISODIC_EXTRACT_PLIST_SYSTEM_PROMPT
        : EPISODIC_EXTRACT_SYSTEM_PROMPT;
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
        : resolveSlotSwipeId(targetMsg, activeSwipes, rawTargetMesId);

    const resolvedTick = (currentTick !== null && currentTick !== undefined)
        ? toSafeNonNegativeInt(currentTick, Math.max(0, rawTargetMesId))
        : Math.max(0, rawTargetMesId);

    const cleanActiveChar = truncateSurrogateSafe(sanitizeInlineText(activeCharacter), MAX_ENTITY_LABEL_CHARS);
    const cleanPresent = dedupeSanitizedNames(presentCharacters, 32);
    const knownEntityCandidates = normalizeKnownEntityCandidates(knownEntities, MAX_PROMPT_KNOWN_ENTITIES_CANDIDATES);
    const cleanStoryTimeHint = resolvePublicStoryTimeHint(storyTimeHint, activeEdges);
    const normalizedClock = normalizeNarrativeClock(currentClock);
    const defaultSkipCaps = computeBatchExtractionCaps({
        targetMesId: rawTargetMesId,
        batchStartMesId: NaN,
    });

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
            recommendedMaxTokens: defaultSkipCaps.recommendedMaxTokens,
            currentTick: resolvedTick,
            storyTimeHint: cleanStoryTimeHint,
            currentClock: normalizedClock,
            contentSha256,
            windowMessages: [],
            promptHandleMap: {},
            wireFormat: resolvedWireFormat,
            systemPrompt: activeSystemPrompt,
            userPrompt: '',
            promptTokenEstimate: 0,
            densityAssessment: null,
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
    const requestsDifferentSwipe = resolvedTargetSwipeId !== msgActiveSwipeId;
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
        if (msg.is_system === true || (i !== rawTargetMesId && Boolean(msg.extra?.is_quiet))) continue;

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
    const densityAssessment = scoreTurnExtractionDensity({
        chatMessages: messages,
        targetMesId: rawTargetMesId,
        targetSwipeId: hasExplicitTargetSwipe ? resolvedTargetSwipeId : undefined,
        batchStartMesId: isMultiTurnBatch ? effectiveBatchStart : null,
        knownEntities,
        activeCharacter: cleanActiveChar,
        presentCharacters: cleanPresent,
        activeSwipes,
        storyTimeHint: cleanStoryTimeHint,
    });
    const batchCaps = computeBatchExtractionCaps({
        targetMesId: rawTargetMesId,
        batchStartMesId: effectiveBatchStart,
        densityLevel: densityAssessment.level,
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

    // Strictly fail-open deterministic chitchat/banter pre-skip (non-edit, non-replace, swipe-0 only).
    if (
        enableChitchatPreSkip !== false
        && isEdit !== true
        && replace !== true
        && resolvedTargetSwipeId === 0
        && toSafeNonNegativeInt(targetMsg?.swipe_id, 0) === 0
        && (readActiveSwipeOverride(activeSwipes, rawTargetMesId) ?? 0) === 0
    ) {
        const checkCtxBase = {
            storyTimeHint: cleanStoryTimeHint,
            knownCandidates: knownEntityCandidates,
            activeCharacter: cleanActiveChar,
            presentCharacters: cleanPresent,
        };
        let allBanter = false;
        if (!isMultiTurnBatch) {
            const prevEntry = windowMessages.length >= 2 ? windowMessages[windowMessages.length - 2] : null;
            const prevPrevEntry = windowMessages.length >= 3 ? windowMessages[windowMessages.length - 3] : null;
            // Paired User-Turn Guard (P0-1): when extracting an assistant reply, the immediately preceding
            // user turn MUST ALSO pass the identical strict pure-banter check so user-stated facts are never skipped!
            const pairedUserOk = (targetEntry.isUser || !prevEntry || !prevEntry.isUser)
                ? true
                : isPureChitchatSingleMessage(prevEntry.text, {
                    ...checkCtxBase,
                    priorTurnText: prevPrevEntry?.text ?? '',
                });
            allBanter = pairedUserOk && isPureChitchatSingleMessage(targetEntry.text, {
                ...checkCtxBase,
                priorTurnText: prevEntry?.text ?? '',
            });
        } else {
            // Multi-Turn All-Banter Pre-Skip (P0-5 + P1-2):
            // 1. ALL included target slots in [effectiveBatchStart..rawTargetMesId] must have swipeId === 0 (both msg.swipe_id and activeSwipes[m]).
            // 2. Resolve the real preceding non-system/non-quiet message (even when >=26-turn window clipped it out!) for BOTH user and assistant first targets.
            // 3. If effectiveBatchStart starts on an assistant turn preceded by a non-system user turn, that paired user turn must also pass.
            // 4. EVERY substantive target message must pass with its real preceding turn text as priorTurnText.
            const targetIndices = [];
            for (let idx = 0; idx < windowMessages.length; idx++) {
                if (windowMessages[idx].isTargetSlot) targetIndices.push(idx);
            }
            let allSwipesZero = targetIndices.length > 0;
            for (const idx of targetIndices) {
                const slotMesId = windowMessages[idx].mesId;
                const slotMsg = messages[slotMesId];
                if (!slotMsg || typeof slotMsg !== 'object') continue;
                const msgSw = toSafeNonNegativeInt(slotMsg.swipe_id, 0);
                const mapSw = readActiveSwipeOverride(activeSwipes, slotMesId);
                if (msgSw !== 0 || (mapSw !== null && mapSw !== 0)) {
                    allSwipesZero = false;
                    break;
                }
            }
            if (allSwipesZero) {
                let ok = true;
                const firstTargetIdx = targetIndices[0];
                const firstTarget = windowMessages[firstTargetIdx];
                const priorBeforeFirst = firstTargetIdx > 0
                    ? windowMessages[firstTargetIdx - 1]
                    : findPriorNonSystemMsg(messages, firstTarget.mesId);
                const priorBeforeFirstPrevText = firstTargetIdx >= 2
                    ? (windowMessages[firstTargetIdx - 2]?.text ?? '')
                    : (priorBeforeFirst
                        ? (findPriorNonSystemMsg(messages, priorBeforeFirst.mesId)?.text ?? '')
                        : '');

                if (!firstTarget.isUser && priorBeforeFirst && priorBeforeFirst.isUser) {
                    ok = isPureChitchatSingleMessage(priorBeforeFirst.text, {
                        ...checkCtxBase,
                        priorTurnText: priorBeforeFirstPrevText,
                    });
                }
                if (ok) {
                    for (const idx of targetIndices) {
                        const curEntry = windowMessages[idx];
                        const prevText = idx === firstTargetIdx
                            ? (priorBeforeFirst?.text ?? '')
                            : (windowMessages[idx - 1]?.text ?? '');
                        if (!isPureChitchatSingleMessage(curEntry.text, {
                            ...checkCtxBase,
                            priorTurnText: prevText,
                        })) {
                            ok = false;
                            break;
                        }
                    }
                }
                allBanter = ok;
            }
        }
        if (allBanter) {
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
                promptHandleMap: {},
                wireFormat: resolvedWireFormat,
                systemPrompt: activeSystemPrompt,
                userPrompt: '',
                promptTokenEstimate: 0,
                densityAssessment,
                skippable: true,
                skipReason: 'chitchat_banter',
            };
        }
    }

    const safeActiveEdges = Array.isArray(activeEdges) ? activeEdges.filter(e => e && getEdgeId(e)) : [];
    const baseSelection = selectAndAssignPromptEdgeHandles(safeActiveEdges, resolvedTick);
    let effectiveSupplemental = Array.isArray(supplementalFacts) && supplementalFacts.length > 0
        ? supplementalFacts
        : [];
    if (
        effectiveSupplemental.length === 0
        && typeof resolveRelatedPriorFacts === 'function'
        && safeActiveEdges.length > baseSelection.openThreads.length + baseSelection.recentFacts.length
    ) {
        const ftsQueryText = buildExtractionFtsQueryText({ windowMessages, isMultiTurnBatch });
        if (ftsQueryText) {
            const excludeEdgeIds = new Set([
                ...baseSelection.openThreads.map(getEdgeId),
                ...baseSelection.recentFacts.map(getEdgeId),
            ]);
            try {
                const resolvedSup = resolveRelatedPriorFacts({
                    queryText: ftsQueryText,
                    excludeEdgeIds,
                    limit: MAX_PROMPT_SUPPLEMENTAL_FACTS,
                });
                if (Array.isArray(resolvedSup) && resolvedSup.length > 0) {
                    effectiveSupplemental = resolvedSup;
                }
            } catch {
                effectiveSupplemental = [];
            }
        }
    }

    const {
        openThreads,
        recentFacts,
        relatedPriorFacts,
        promptHandleMap,
        handleByEdgeId,
    } = effectiveSupplemental.length > 0
        ? selectAndAssignPromptEdgeHandles(safeActiveEdges, resolvedTick, effectiveSupplemental)
        : baseSelection;

    const cleanKnownEntities = selectPromptKnownEntities({
        candidates: knownEntityCandidates,
        activeCharacter: cleanActiveChar,
        presentCharacters: cleanPresent,
        windowMessages,
        openThreads,
        recentFacts,
        relatedPriorFacts,
    });

    const targetHeaderDesc = isMultiTurnBatch
        ? `Target Turns: Turn ${effectiveBatchStart}..Turn ${rawTargetMesId} (swipe ${resolvedTargetSwipeId}, tick ${resolvedTick})`
        : `Target Turn: Turn ${rawTargetMesId} (swipe ${resolvedTargetSwipeId}, tick ${resolvedTick})`;
    const lines = [targetHeaderDesc];
    if (cleanActiveChar) lines.push(`Active Character: ${escapePromptTokens(cleanActiveChar)}`);
    if (cleanPresent.length > 0) lines.push(`Present Characters in Scene: ${cleanPresent.map(escapePromptTokens).join(', ')}`);
    if (cleanStoryTimeHint) lines.push(`Current Story Time Hint: ${escapePromptTokens(cleanStoryTimeHint)}`);
    lines.push(
        resolvedWireFormat === 'plist'
            ? `Current Narrative Clock (baseline before target turn; emit de=N delta, not absolute day): Epoch ${normalizedClock.timeEpoch}, Day ${normalizedClock.storyDay}`
            : `Current Narrative Clock (baseline before target turn; emit days_elapsed delta, not absolute day): Epoch ${normalizedClock.timeEpoch}, Day ${normalizedClock.storyDay}`,
    );

    if (cleanKnownEntities.length > 0) {
        lines.push('', `Known World Entities (epistemic-safe): ${cleanKnownEntities.map(escapePromptTokens).join(', ')}`);
    }

    if (openThreads.length > 0) {
        lines.push(
            '',
            resolvedWireFormat === 'plist'
                ? 'Active Open Plot Threads (for U:, S:, or cb=):'
                : 'Active Open Plot Threads (for thread_updates, supersede_edges, or caused_by):',
        );
        for (const t of openThreads) {
            const arc = getArcId(t);
            const edgeId = getEdgeId(t);
            const handle = handleByEdgeId.get(edgeId);
            const idPrefix = handle || `id=${escapePromptTokens(edgeId)}`;
            const humanTag = isHumanAuthoredEdge(t) ? ' [HUMAN-AUTHORED — DO NOT SUPERSEDE]' : '';
            const metaParts = [escapePromptTokens(getThreadStatus(t))];
            if (arc && arc !== 'general') metaParts.push(`arc=${escapePromptTokens(arc)}`);
            const vis = getVisibility(t);
            if (vis !== 'public') metaParts.push(vis);
            lines.push(
                `- [${idPrefix}] (${metaParts.join(' | ')})${humanTag} ${formatCompactEdgeText(t)}`,
            );
        }
    }

    if (recentFacts.length > 0) {
        lines.push(
            '',
            resolvedWireFormat === 'plist'
                ? 'Recent Active Facts (for S: or cb=):'
                : 'Recent Active Facts (for supersede_edges or caused_by):',
        );
        for (const f of recentFacts) {
            const edgeId = getEdgeId(f);
            const handle = handleByEdgeId.get(edgeId);
            const idPrefix = handle || `id=${escapePromptTokens(edgeId)}`;
            const humanTag = isHumanAuthoredEdge(f) ? ' [HUMAN-AUTHORED — DO NOT SUPERSEDE]' : '';
            const metaParts = [escapePromptTokens(getEdgeKind(f))];
            const vis = getVisibility(f);
            if (vis !== 'public') metaParts.push(vis);
            lines.push(
                `- [${idPrefix}] (${metaParts.join(' | ')})${humanTag} ${formatCompactEdgeText(f)}`,
            );
        }
    }

    if (relatedPriorFacts.length > 0) {
        lines.push(
            '',
            resolvedWireFormat === 'plist'
                ? 'Related Prior Active Facts (FTS-matched older facts for S: or cb=):'
                : 'Related Prior Active Facts (FTS-matched older facts for supersede_edges or caused_by):',
        );
        for (const f of relatedPriorFacts) {
            const edgeId = getEdgeId(f);
            const handle = handleByEdgeId.get(edgeId);
            const idPrefix = handle || `id=${escapePromptTokens(edgeId)}`;
            const humanTag = isHumanAuthoredEdge(f) ? ' [HUMAN-AUTHORED — DO NOT SUPERSEDE]' : '';
            const metaParts = [escapePromptTokens(getEdgeKind(f))];
            const vis = getVisibility(f);
            if (vis !== 'public') metaParts.push(vis);
            lines.push(
                `- [${idPrefix}] (${metaParts.join(' | ')})${humanTag} ${formatCompactEdgeText(f)}`,
            );
        }
    }

    const targetRangeLabel = isMultiTurnBatch
        ? `TARGET TURNS ${effectiveBatchStart}..${rawTargetMesId}`
        : `TARGET TURN ${rawTargetMesId}`;
    if (batchCaps.isMultiTurnBatch) {
        const isHighDensity = densityAssessment.level === 'high' || densityAssessment.level === 'very_high';
        const srcFieldHint = resolvedWireFormat === 'plist' ? 'm=N' : 'source_mes_id';
        lines.push(
            '',
            isHighDensity
                ? `Multi-Turn Completeness Checklist (HIGH-DENSITY BATCH): Scan EVERY [Turn N — TARGET TURN] chronologically from earliest to latest. Do NOT collapse multiple turns into 1–2 headline summaries—capture every durable secondary state change (equipment/item swaps, custody/container moves, routes/locations, debts/contracts/oaths/receipts, faction/role updates, and intermediate state transitions) with accurate per-turn ${srcFieldHint}.`
                : `Multi-Turn Completeness Checklist: Scan EVERY [Turn N — TARGET TURN] chronologically and capture both primary events and durable secondary concrete state changes (equipment/items, locations/routes, debts/contracts, roles, and intermediate transitions) with accurate ${srcFieldHint}.`,
        );
    }
    lines.push(
        '',
        isMultiTurnBatch
            ? (resolvedWireFormat === 'plist'
                ? `Dialogue Window (${windowMessages.length} turns; combine all new facts, supersessions, and thread updates across ${targetRangeLabel} into ONE PList block):`
                : `Dialogue Window (${windowMessages.length} turns; combine all new facts, supersessions, and thread updates across ${targetRangeLabel} into ONE single JSON object):`)
            : `Dialogue Window (${windowMessages.length} turns; extract ONLY new deltas from ${targetRangeLabel}):`,
    );
    for (const msg of windowMessages) {
        const tag = msg.isTargetSlot ? ' — TARGET TURN' : '';
        const roleTag = msg.isUser ? 'User' : 'Character';
        lines.push(`[Turn ${msg.mesId}${tag}] ${escapePromptTokens(msg.speaker)} (${roleTag}): ${escapePromptTokens(msg.text)}`);
    }

    lines.push(
        '',
        resolvedWireFormat === 'plist'
            ? `Output ONLY PList lines (always M: first, then E:/BF:/S:/U:) or NONE for ${targetRangeLabel} ` +
              `(<= ${batchCaps.maxEdges} E:, ${batchCaps.maxSupersessions} S:, ${batchCaps.maxThreadUpdates} U:). ` +
              'No fences/prose/JSON; no `| f:` on M:; escape | as \\| before `| f:` only (never inside `| f:`); ALL opt-kv (st=, id=, ep=) BEFORE `| f:`; telegraphic fact_text last (keep numbers/units/negations/dates/names/reasons); every ep= holder needs :dw/:ps/:tb/:fb; BF: X needs X:fb and ONLY positive false beliefs (never "unaware" of secrets).'
            : `Output ONLY one single valid JSON delta object (never a JSON array) for ${targetRangeLabel} ` +
              `(at most ${batchCaps.maxEdges} new_edges, ${batchCaps.maxSupersessions} supersede_edges, and ${batchCaps.maxThreadUpdates} thread_updates) — ` +
              'single-line minified JSON (no fences/indent); omit `?` defaults (incl. believed_fact unless false_belief); keep epistemics nested.',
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
        wireFormat: resolvedWireFormat,
        systemPrompt: activeSystemPrompt,
        userPrompt,
        promptTokenEstimate: estimateTokens(activeSystemPrompt) + estimateTokens(userPrompt),
        densityAssessment,
        skippable: false,
        skipReason: null,
    };
}

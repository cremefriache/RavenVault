/**
 * Periodic "Memory Sleep / Consolidation" & Contradiction Pruning (`v2` RavenVault).
 *
 * Bridges the per-chat branch-temporal episodic ledger (injected via duck-typed Track B
 * `EpisodicLedger` interface) back into human-editable Obsidian Markdown vault notes:
 *   1. Deterministic + optional Poka-Yoke LLM contradiction detection & ledger pruning.
 *   2. Multi-layer `human_authored` protection (`strict_lock`, `append_only`, and inline
 *      `<!-- human_authored -->` verbatim Poka-Yoke gates with automatic fallback).
 *   3. Idempotent `## Historical & Superseded State` managed block reconciliation with
 *      per-edge `<!-- rv-edge:<edgeId> -->` markers (zero duplicate lines, zero diff on re-run).
 *   4. Epistemic secret isolation (secret edges NEVER leak into public `.md` notes or
 *      secret notes whose `known_by` exceeds authorized edge holders).
 *   5. Segment-by-segment symlink/path containment, SHA-256 optimistic concurrency (`409`),
 *      atomic temp-file + rename writes, and zero-mutation `dryRun: true`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
    extractFirstJsonValue,
    readExistingVaultWikiContext,
    sanitizeInlineText,
} from './doc-compiler.mjs';
import {
    extractTypedLinksFromBody,
    inspectMarkdownNote,
    normalizeLookupKey,
    parseMarkdownNote,
    splitWikilinkTarget,
} from './markdown-parser.mjs';
import {
    normalizeNarrativeClock,
    sanitizeEventDay,
    sanitizeEventTimeLabel,
} from './temporal-anchor.mjs';

export const EXCLUSIVE_PREDICATES = Object.freeze(new Set([
    'located_in',
    'alive_status',
    'current_allegiance',
    'current_mood',
    'married_to',
    'imprisoned_in',
]));

export const FUNCTIONAL_STATE_PREDICATES = Object.freeze(new Set([
    'status',
    'state',
    'phase',
    'colony_phase',
    'settlement_phase',
    'stage',
    'construction_status',
    'current_status',
    'current_state',
    'current_phase',
    'current_stage',
    'current_location',
    'location',
    'current_role',
    'weather',
    'leadership',
    'leader',
    'ruler',
]));

export const HISTORICAL_SECTION_HEADING = '## Historical & Superseded State';
export const HISTORICAL_START_MARKER = '<!-- ravenvault:historical:start -->';
export const HISTORICAL_END_MARKER = '<!-- ravenvault:historical:end -->';
export const MAX_HISTORICAL_BULLETS_PER_NOTE = 40;

export const CONTRADICTION_CHECK_SYSTEM_PROMPT =
    'You audit active episodic roleplay facts for strict factual contradictions. ' +
    'Output ONLY a valid JSON array of objects with keys: ' +
    '{"olderEdgeId": string, "newerEdgeId": string, "detail": string}. ' +
    'Include a pair ONLY when newerEdgeId strictly contradicts or replaces olderEdgeId for the same entity, ' +
    'both IDs appear verbatim in the provided Active Edges list, they are distinct, and olderEdgeId is not newer than newerEdgeId. ' +
    'If no contradictions exist, output []. Never invent edge IDs or prose outside JSON.';

export const CONSOLIDATE_PAGE_SYSTEM_PROMPT =
    'You carefully update an Obsidian Markdown wiki page using newly consolidated canon facts. ' +
    'Do NOT output YAML frontmatter (the caller preserves frontmatter verbatim). ' +
    'Start with `# <Title>`, preserve all distinct existing facts and sections, and NEVER alter, reword, or remove ' +
    'any section marked with `<!-- human_authored -->`. ' +
    'Do NOT edit or remove `## Historical & Superseded State` managed markers (the caller reconciles historical entries deterministically). ' +
    'Never invent unstated lore or condense away established details.';

const AUTHORIZED_EPISTEMIC_STATES = new Set([
    'direct_witness',
    'present_in_scene',
    'told_by',
]);

const MAX_LLM_REPLY_CHARS = 100_000;
const MAX_NOTE_FILE_BYTES = 2_000_000;
const MAX_CONTRADICTION_PAIRS = 50;
const MAX_CONTRADICTION_PROMPT_EDGES = 60;
const MAX_CONTRADICTION_PROMPT_CHARS = 24_000;
const MAX_CONSOLIDATE_PROMPT_ENDURING_ENTRIES = 40;
const MAX_CONSOLIDATE_PROMPT_HISTORICAL_ENTRIES = 40;
const MAX_CONSOLIDATE_LLM_RAW_BODY_CHARS = 48_000;
const MAX_FM_STRIP_PASSES = 8;
const MIN_LLM_PROSE_RETENTION_RATIO = 0.80;

const HUMAN_AUTHORED_MARKER_RE = /<!--\s*human_authored\s*-->/i;
const MANAGED_HISTORICAL_MARKER_RE = /<!--\s*ravenvault:historical:(?:start|end)\s*-->/i;
const RV_EDGE_ANY_MARKER_RE = /<!--\s*rv-edge:/i;
const RV_EDGE_MARKER_RE = /<!--\s*rv-edge:([^\s>]+)\s*-->/g;
const RV_COMPACTED_HEADER_RE = /^<!--\s*rv-compacted:(\d+)\s*-->$/i;
const LEADING_FM_DELIM_RE = /^---[ \t]*(?:\n|$)/;
const LEADING_FM_DELIM_RAW_RE = /^---[ \t]*(?:\r?\n|\r|$)/;

// Opposite-polarity relational predicates evaluated on matching (subjectKey, objectKey).
const RELATIONAL_OPPOSITE_GROUPS = [
    {
        concept: 'allegiance',
        positive: new Set(['allied_with', 'ally_of', 'friendly_with', 'peace_with', 'pact_with']),
        negative: new Set(['hostile_to', 'enemy_of', 'at_war_with', 'rival_of', 'feuding_with']),
    },
    {
        concept: 'trust',
        positive: new Set(['trusts', 'loyal_to', 'confides_in']),
        negative: new Set(['distrusts', 'betrayed', 'betrayed_by', 'disloyal_to']),
    },
    {
        concept: 'affection',
        positive: new Set(['loves', 'adores', 'devoted_to']),
        negative: new Set(['hates', 'despises', 'loathes']),
    },
    {
        concept: 'protection',
        positive: new Set(['protects', 'guards', 'defends', 'shelters']),
        negative: new Set(['hunts', 'targets', 'assassinates', 'pursues_to_kill']),
    },
    {
        concept: 'support',
        positive: new Set(['supports', 'backs', 'sponsors']),
        negative: new Set(['opposes', 'sabotages', 'undermines']),
    },
    {
        concept: 'membership',
        positive: new Set(['member_of', 'serves', 'belongs_to']),
        negative: new Set(['expelled_from', 'exiled_from', 'banished_from', 'defected_from']),
    },
    {
        concept: 'possession',
        positive: new Set(['owns', 'possesses', 'holds', 'carries']),
        negative: new Set(['lost', 'forfeited', 'surrendered']),
    },
    {
        concept: 'awareness',
        positive: new Set(['knows', 'aware_of', 'learned']),
        negative: new Set(['unaware_of', 'ignorant_of']),
    },
];

// Opposite-polarity unary/state predicates evaluated on matching subjectKey (regardless of objectKey).
const UNARY_OPPOSITE_GROUPS = [
    {
        concept: 'life',
        positivePredicates: new Set(['alive', 'living', 'resurrected']),
        negativePredicates: new Set(['dead', 'deceased', 'killed', 'slain']),
        statePredicates: new Set(['alive_status', 'status', 'state', 'condition', 'life_status']),
        positiveObjects: new Set(['alive', 'living', 'resurrected']),
        negativeObjects: new Set(['dead', 'deceased', 'killed', 'slain']),
    },
    {
        concept: 'liberty',
        positivePredicates: new Set(['free', 'freed', 'escaped', 'at_large', 'released']),
        negativePredicates: new Set(['imprisoned', 'imprisoned_in', 'captured', 'incarcerated', 'jailed', 'detained']),
        statePredicates: new Set(['liberty_status', 'status', 'state', 'condition', 'captivity_status']),
        positiveObjects: new Set(['free', 'freed', 'escaped', 'at large', 'released']),
        negativeObjects: new Set(['imprisoned', 'captured', 'incarcerated', 'jailed', 'detained']),
    },
    {
        concept: 'consciousness',
        positivePredicates: new Set(['conscious', 'awake']),
        negativePredicates: new Set(['unconscious', 'comatose', 'knocked_out']),
        statePredicates: new Set(['status', 'state', 'condition']),
        positiveObjects: new Set(['conscious', 'awake']),
        negativeObjects: new Set(['unconscious', 'comatose', 'knocked out']),
    },
    {
        concept: 'integrity',
        positivePredicates: new Set(['intact', 'unbroken', 'restored']),
        negativePredicates: new Set(['destroyed', 'shattered', 'ruined', 'demolished']),
        statePredicates: new Set(['status', 'state', 'condition']),
        positiveObjects: new Set(['intact', 'unbroken', 'restored']),
        negativeObjects: new Set(['destroyed', 'shattered', 'ruined', 'demolished']),
    },
    {
        concept: 'access',
        positivePredicates: new Set(['open', 'unsealed', 'unlocked']),
        negativePredicates: new Set(['sealed', 'locked', 'collapsed']),
        statePredicates: new Set(['status', 'state', 'condition']),
        positiveObjects: new Set(['open', 'unsealed', 'unlocked']),
        negativeObjects: new Set(['sealed', 'locked', 'collapsed']),
    },
];

// Opposite-polarity object values for generic non-exclusive predicates sharing (subjectKey, predicate).
const OBJECT_OPPOSITE_PAIRS = [
    ['alive', 'dead'],
    ['living', 'deceased'],
    ['alive', 'deceased'],
    ['free', 'imprisoned'],
    ['free', 'captured'],
    ['allied', 'hostile'],
    ['friendly', 'hostile'],
    ['trusted', 'distrusted'],
    ['loyal', 'disloyal'],
    ['intact', 'destroyed'],
    ['open', 'sealed'],
    ['open', 'closed'],
    ['conscious', 'unconscious'],
    ['awake', 'asleep'],
    ['active', 'inactive'],
    ['present', 'absent'],
];

function toFiniteNumber(value, fallback = 0) {
    if (value === null || value === undefined || value === '') return fallback;
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function sha256Buffer(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

function normalizePredicateName(raw) {
    return String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_')
        .replace(/[^a-z0-9_]+/g, '')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
}

function sanitizeEdgeIdForMarker(rawEdgeId) {
    const clean = String(rawEdgeId ?? '')
        .replace(/[\x00-\x1f\x7f\s<>]+/g, '')
        .replace(/--+/g, '-')
        .trim();
    return clean;
}

function escapeHtmlCommentTokens(text) {
    return String(text ?? '')
        .replace(/<!--/g, '&lt;!--')
        .replace(/-->/g, '--&gt;');
}

/**
 * Escapes SillyTavern curly/angle-bracket macros and LLM chat-template control tokens
 * so untrusted episodic strings remain strictly passive data inside prompts and prose.
 */
export function escapePromptTokens(text) {
    if (!text) return '';
    return String(text)
        .replace(/\{(?=\{)/g, '{\u200B')
        .replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '<\u200B$1>')
        .replace(/<\|/g, '<\u200B|')
        .replace(/<｜/g, '<\u200B｜')
        .replace(/\|>/g, '|\u200B>')
        .replace(/｜>/g, '｜\u200B>')
        .replace(/<(?=(?:end_of_turn|start_of_turn|bos|eos)\b)/gi, '<\u200B')
        .replace(/<(\/?s)>/gi, '<\u200B$1>')
        .replace(/\[(\/?INST)\]/gi, '[\u200B$1]')
        .replace(/<<(\/?SYS)>>/gi, '<\u200B<$1>>')
        .replace(/<(\/?think)\b/gi, '<\u200B$1');
}

/**
 * Escapes HTML comments, SillyTavern macros, LLM chat-template control tokens,
 * Obsidian `[[wikilinks]]`, and Dataview `::` inline fields so archived historical
 * bullets remain strictly passive prose inside vault notes and prompts.
 */
function escapeHistoricalMarkdownText(text) {
    return escapePromptTokens(escapeHtmlCommentTokens(String(text ?? '')))
        .replace(/\[(?=\[)/g, '[\u200B')
        .replace(/\](?=\])/g, ']\u200B')
        .replace(/:(?=:)/g, ':\u200B');
}

function normalizeEdgeVisibility(rawVis) {
    if (rawVis === undefined) return 'public';
    if (typeof rawVis !== 'string') return 'secret';
    const lower = rawVis.trim().toLowerCase();
    if (lower === 'public') return 'public';
    if (lower === 'scene_local') return 'scene_local';
    return 'secret';
}

function visibilityRestrictiveness(rawVis) {
    const norm = normalizeEdgeVisibility(rawVis);
    if (norm === 'public') return 0;
    if (norm === 'scene_local') return 1;
    return 2;
}

function canNewerVisibilitySupersedeOlder(olderVis, newerVis) {
    // C3 / M1: A more-restricted edge (`secret` -> `scene_local`, or `secret`/`scene_local` -> `public`)
    // MUST NEVER contradict or erase a broader-visibility edge known to other characters.
    return visibilityRestrictiveness(newerVis) <= visibilityRestrictiveness(olderVis);
}

function normalizeEpistemicRow(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const holderRaw = sanitizeInlineText(raw.holderRaw ?? raw.holder_raw ?? raw.holder ?? '');
    const holderKey = normalizeLookupKey(raw.holderKey ?? raw.holder_key ?? holderRaw);
    if (!holderKey) return null;
    const epistemicState = String(raw.epistemicState ?? raw.epistemic_state ?? '').trim().toLowerCase();
    return {
        holderKey,
        holderRaw: holderRaw || holderKey,
        epistemicState,
        sourceEntityKey: normalizeLookupKey(raw.sourceEntityKey ?? raw.source_entity_key ?? raw.sourceEntityRaw ?? raw.source_entity_raw ?? ''),
        sourceEntityRaw: sanitizeInlineText(raw.sourceEntityRaw ?? raw.source_entity_raw ?? ''),
        believedFactText: sanitizeInlineText(raw.believedFactText ?? raw.believed_fact_text ?? ''),
    };
}

function normalizeEdgeOrigin(raw) {
    const clean = String(raw ?? '').trim().toLowerCase();
    return (clean === 'manual' || clean === 'edited') ? clean : 'extracted';
}

function isHumanAuthoredEdge(edge) {
    const origin = normalizeEdgeOrigin(edge?.origin);
    return origin === 'manual' || origin === 'edited';
}

function normalizeEdgeRecord(raw, inputOrder = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const edgeId = String(raw.edgeId ?? raw.edge_id ?? raw.id ?? '').trim();
    if (!edgeId) return null;

    const subjectRaw = sanitizeInlineText(raw.subjectRaw ?? raw.subject_raw ?? raw.subject ?? '');
    const subjectKey = normalizeLookupKey(raw.subjectKey ?? raw.subject_key ?? subjectRaw);
    const predicate = normalizePredicateName(raw.predicate ?? '');
    const objectRaw = sanitizeInlineText(raw.objectRaw ?? raw.object_raw ?? raw.object ?? '');
    const objectKey = normalizeLookupKey(raw.objectKey ?? raw.object_key ?? objectRaw);
    const factText = sanitizeInlineText(raw.factText ?? raw.fact_text ?? '');
    const edgeKind = String(raw.edgeKind ?? raw.edge_kind ?? 'state').trim().toLowerCase() || 'state';
    const validFromTick = toFiniteNumber(raw.validFromTick ?? raw.valid_from_tick, 0);
    const rawValidUntil = raw.validUntilTick ?? raw.valid_until_tick;
    const validUntilTick = rawValidUntil === null || rawValidUntil === undefined ? null : toFiniteNumber(rawValidUntil, null);
    const sourceMesId = toFiniteNumber(raw.sourceMesId ?? raw.source_mes_id, 0);
    const sourceSwipeId = toFiniteNumber(raw.sourceSwipeId ?? raw.source_swipe_id, 0);
    const storyTimeLabel = sanitizeInlineText(raw.storyTimeLabel ?? raw.story_time_label ?? '');
    const eventTimeLabel = sanitizeEventTimeLabel(
        raw.eventTimeLabel !== undefined ? raw.eventTimeLabel : raw.event_time_label,
    );
    const { timeEpoch, storyDay } = normalizeNarrativeClock(raw);
    const eventDay = sanitizeEventDay(
        raw.eventDay !== undefined ? raw.eventDay : raw.event_day,
    );
    const arcId = sanitizeInlineText(raw.arcId ?? raw.arc_id ?? '');
    const threadStatus = String(raw.threadStatus ?? raw.thread_status ?? 'none').trim().toLowerCase() || 'none';
    const visibility = normalizeEdgeVisibility(raw.visibility);
    const sceneLocationKey = normalizeLookupKey(raw.sceneLocationKey ?? raw.scene_location_key ?? '');
    const rawConsolidatedAt = raw.consolidatedAt ?? raw.consolidated_at;
    const consolidatedAt = rawConsolidatedAt === null || rawConsolidatedAt === undefined ? null : toFiniteNumber(rawConsolidatedAt, null);
    const consolidatedPageRel = String(raw.consolidatedPageRel ?? raw.consolidated_page_rel ?? '').trim();
    const createdAt = toFiniteNumber(raw.createdAt ?? raw.created_at, 0);
    const origin = normalizeEdgeOrigin(raw.origin);
    const isPinned = Boolean(raw.isPinned ?? raw.is_pinned);
    const supersessionReason = String(raw.supersessionReason ?? raw.supersession_reason ?? raw.reason ?? '').trim().toLowerCase();
    const rawSupersededAtTick = raw.supersededAtTick ?? raw.superseded_at_tick;
    const supersededAtTick = rawSupersededAtTick === null || rawSupersededAtTick === undefined
        ? null
        : toFiniteNumber(rawSupersededAtTick, null);
    const supersedingEdgeId = String(raw.supersedingEdgeId ?? raw.superseding_edge_id ?? '').trim() || null;

    const epistemics = Array.isArray(raw.epistemics)
        ? raw.epistemics.map(normalizeEpistemicRow).filter(Boolean)
        : [];

    const resolvedInputOrder = Number.isFinite(raw._inputOrder)
        ? raw._inputOrder
        : (Number.isFinite(inputOrder) ? inputOrder : 0);

    return {
        edgeId,
        branchId: String(raw.branchId ?? raw.branch_id ?? '').trim(),
        sourceMesId,
        sourceSwipeId,
        subjectKey,
        subjectRaw: subjectRaw || subjectKey,
        predicate,
        objectKey,
        objectRaw: objectRaw || objectKey,
        factText,
        edgeKind,
        validFromTick,
        validUntilTick,
        storyTimeLabel,
        eventTimeLabel,
        timeEpoch,
        storyDay,
        eventDay,
        arcId,
        threadStatus,
        visibility,
        sceneLocationKey,
        consolidatedAt,
        consolidatedPageRel,
        createdAt,
        origin,
        isPinned,
        supersessionReason,
        supersededAtTick,
        supersedingEdgeId,
        epistemics,
        _inputOrder: resolvedInputOrder,
    };
}

function compareEdgeRecency(a, b) {
    if (a.validFromTick !== b.validFromTick) return a.validFromTick - b.validFromTick;
    if (a.sourceMesId !== b.sourceMesId) return a.sourceMesId - b.sourceMesId;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    const orderA = Number.isFinite(a._inputOrder) ? a._inputOrder : 0;
    const orderB = Number.isFinite(b._inputOrder) ? b._inputOrder : 0;
    if (orderA !== orderB) return orderA - orderB;
    if (a.edgeId < b.edgeId) return -1;
    if (a.edgeId > b.edgeId) return 1;
    return 0;
}

function isStrictlyNewerEdge(candidateNewer, candidateOlder) {
    if (candidateNewer.validFromTick !== candidateOlder.validFromTick) {
        return candidateNewer.validFromTick > candidateOlder.validFromTick;
    }
    return candidateNewer.sourceMesId > candidateOlder.sourceMesId;
}

function classifyUnaryPolarity(edge) {
    const matches = [];
    for (const group of UNARY_OPPOSITE_GROUPS) {
        if (group.positivePredicates.has(edge.predicate)) {
            matches.push({ concept: group.concept, sign: 1, label: edge.predicate });
        } else if (group.negativePredicates.has(edge.predicate)) {
            matches.push({ concept: group.concept, sign: -1, label: edge.predicate });
        } else if (group.statePredicates.has(edge.predicate) && edge.objectKey) {
            if (group.positiveObjects.has(edge.objectKey)) {
                matches.push({ concept: group.concept, sign: 1, label: `${edge.predicate}:${edge.objectKey}` });
            } else if (group.negativeObjects.has(edge.objectKey)) {
                matches.push({ concept: group.concept, sign: -1, label: `${edge.predicate}:${edge.objectKey}` });
            }
        }
    }
    return matches;
}

function classifyRelationalPolarity(edge) {
    const matches = [];
    for (const group of RELATIONAL_OPPOSITE_GROUPS) {
        if (group.positive.has(edge.predicate)) {
            matches.push({ concept: group.concept, sign: 1 });
        } else if (group.negative.has(edge.predicate)) {
            matches.push({ concept: group.concept, sign: -1 });
        }
    }
    return matches;
}

function areOppositeObjectValues(objKeyA, objKeyB) {
    if (!objKeyA || !objKeyB || objKeyA === objKeyB) return false;
    for (const [left, right] of OBJECT_OPPOSITE_PAIRS) {
        if ((objKeyA === left && objKeyB === right) || (objKeyA === right && objKeyB === left)) {
            return true;
        }
    }
    return false;
}

/**
 * Phase 1 (Deterministic, 0 LLM): Finds conflicting active edges sharing
 * `(subjectKey, exclusivePredicate)` with distinct `objectKey`, plus explicit
 * opposite-polarity pairs (e.g. `alive` vs `dead`, `allied_with` vs `hostile_to`,
 * `trusts` vs `distrusts`, `free` vs `imprisoned`).
 * Always chooses the newer (`validFromTick` / `sourceMesId`) edge as survivor.
 */
export function detectDeterministicContradictions(activeEdges = [], {
    exclusivePredicates = EXCLUSIVE_PREDICATES,
    functionalStatePredicates = FUNCTIONAL_STATE_PREDICATES,
} = {}) {
    if (!Array.isArray(activeEdges) || activeEdges.length < 2) {
        return [];
    }

    const exclusiveSet = new Set();
    if (exclusivePredicates && typeof exclusivePredicates[Symbol.iterator] === 'function') {
        for (const pred of exclusivePredicates) {
            const norm = normalizePredicateName(pred);
            if (norm) exclusiveSet.add(norm);
        }
    }

    const functionalStateSet = new Set();
    if (functionalStatePredicates && typeof functionalStatePredicates[Symbol.iterator] === 'function') {
        for (const pred of functionalStatePredicates) {
            const norm = normalizePredicateName(pred);
            if (norm) functionalStateSet.add(norm);
        }
    }

    const normalized = [];
    const seenIds = new Set();
    for (let i = 0; i < activeEdges.length; i++) {
        const edge = normalizeEdgeRecord(activeEdges[i], i);
        if (!edge || !edge.subjectKey || seenIds.has(edge.edgeId)) continue;
        // Skip subjective belief edges so a character's false belief never prunes objective state.
        if (edge.edgeKind === 'belief') continue;
        seenIds.add(edge.edgeId);
        normalized.push(edge);
    }

    if (normalized.length < 2) return [];

    // Map olderEdgeId -> contradiction record (keep conflict against newest surviving edge).
    const contradictionsByOlderId = new Map();
    const recordContradiction = (older, newer, predicateLabel, detail) => {
        if (!older || !newer || older.edgeId === newer.edgeId) return;
        // Protect human-authored/edited memories from automatic deterministic pruning.
        if (isHumanAuthoredEdge(older)) return;
        // C3 / M1: A more-restricted edge (`secret` -> `scene_local` or `secret`/`scene_local` -> `public`)
        // MUST NEVER deterministically contradict a broader-visibility edge.
        if (!canNewerVisibilitySupersedeOlder(older.visibility, newer.visibility)) return;
        const existing = contradictionsByOlderId.get(older.edgeId);
        if (existing) {
            // Keep the contradiction against the most recent survivor.
            if (compareEdgeRecency(newer, existing._newerEdge) <= 0) return;
        }
        contradictionsByOlderId.set(older.edgeId, {
            olderEdgeId: older.edgeId,
            newerEdgeId: newer.edgeId,
            subjectKey: older.subjectKey,
            predicate: predicateLabel || newer.predicate || older.predicate,
            reason: 'contradicted',
            detail,
            _olderEdge: older,
            _newerEdge: newer,
        });
    };

    const findLastEligibleSurvivorIndex = (items, getEdge, olderVis) => {
        for (let idx = items.length - 1; idx >= 0; idx -= 1) {
            if (canNewerVisibilitySupersedeOlder(olderVis, getEdge(items[idx]).visibility)) return idx;
        }
        return -1;
    };

    // 1. Exclusive predicate conflicts on (subjectKey, predicate) with distinct objectKey.
    const bySubjectPredicate = new Map();
    for (const edge of normalized) {
        if (!edge.predicate) continue;
        const key = `${edge.subjectKey}::${edge.predicate}`;
        if (!bySubjectPredicate.has(key)) bySubjectPredicate.set(key, []);
        bySubjectPredicate.get(key).push(edge);
    }

    for (const group of bySubjectPredicate.values()) {
        if (group.length < 2) continue;
        const sorted = [...group].sort(compareEdgeRecency);
        const predicateName = sorted[0].predicate;
        const isExclusive = exclusiveSet.has(predicateName);
        const isFunctionalState = !isExclusive && functionalStateSet.has(predicateName);

        if (isFunctionalState) {
            const stateGroup = sorted.filter(e => e.edgeKind === 'state' && Boolean(e.objectKey));
            if (stateGroup.length >= 2) {
                for (let i = 0; i < stateGroup.length; i++) {
                    const candidate = stateGroup[i];
                    const survivorIdx = findLastEligibleSurvivorIndex(stateGroup, e => e, candidate.visibility);
                    if (survivorIdx <= i) continue;
                    const survivor = stateGroup[survivorIdx];
                    if (candidate.objectKey !== survivor.objectKey) {
                        recordContradiction(
                            candidate,
                            survivor,
                            survivor.predicate,
                            `Functional state predicate '${survivor.predicate}' for '${survivor.subjectRaw}' changed from '${candidate.objectRaw}' to '${survivor.objectRaw}'.`,
                        );
                    }
                }
            }
        }

        for (let i = 0; i < sorted.length; i++) {
            const candidate = sorted[i];
            // Evaluate each visibility tier strictly against equal-or-broader survivors so
            // `secret` never contradicts or masks `scene_local`, and non-public never contradicts or masks `public`.
            const survivorIdx = findLastEligibleSurvivorIndex(sorted, e => e, candidate.visibility);
            if (survivorIdx <= i) continue;
            const survivor = sorted[survivorIdx];
            if (isExclusive) {
                if (candidate.objectKey && survivor.objectKey && candidate.objectKey !== survivor.objectKey) {
                    recordContradiction(
                        candidate,
                        survivor,
                        survivor.predicate,
                        `Exclusive predicate '${survivor.predicate}' for '${survivor.subjectRaw}' changed from '${candidate.objectRaw}' to '${survivor.objectRaw}'.`,
                    );
                }
            } else if (areOppositeObjectValues(candidate.objectKey, survivor.objectKey)) {
                recordContradiction(
                    candidate,
                    survivor,
                    survivor.predicate,
                    `Opposite '${survivor.predicate}' values for '${survivor.subjectRaw}': '${candidate.objectRaw}' contradicted by '${survivor.objectRaw}'.`,
                );
            }
        }
    }

    // 2. Unary opposite-polarity concepts per subjectKey (e.g., alive vs dead, free vs imprisoned).
    const bySubjectUnaryConcept = new Map();
    for (const edge of normalized) {
        const classifications = classifyUnaryPolarity(edge);
        for (const cls of classifications) {
            const key = `${edge.subjectKey}::${cls.concept}`;
            if (!bySubjectUnaryConcept.has(key)) bySubjectUnaryConcept.set(key, []);
            bySubjectUnaryConcept.get(key).push({ edge, cls });
        }
    }

    for (const entries of bySubjectUnaryConcept.values()) {
        if (entries.length < 2) continue;
        const sorted = [...entries].sort((a, b) => compareEdgeRecency(a.edge, b.edge));
        for (let i = 0; i < sorted.length; i++) {
            const candEntry = sorted[i];
            const survivorIdx = findLastEligibleSurvivorIndex(sorted, item => item.edge, candEntry.edge.visibility);
            if (survivorIdx <= i) continue;
            const survivorEntry = sorted[survivorIdx];
            if (candEntry.cls.sign !== survivorEntry.cls.sign) {
                recordContradiction(
                    candEntry.edge,
                    survivorEntry.edge,
                    survivorEntry.edge.predicate || survivorEntry.cls.concept,
                    `Opposite polarity (${survivorEntry.cls.concept}) for '${survivorEntry.edge.subjectRaw}': '${candEntry.cls.label}' contradicted by '${survivorEntry.cls.label}'.`,
                );
            }
        }
    }

    // 3. Relational opposite-polarity pairs per (subjectKey, objectKey) (e.g., allied_with vs hostile_to, trusts vs distrusts).
    const bySubjectObjectRelConcept = new Map();
    for (const edge of normalized) {
        const classifications = classifyRelationalPolarity(edge);
        if (classifications.length === 0) continue;
        for (const cls of classifications) {
            const key = `${edge.subjectKey}::${edge.objectKey}::${cls.concept}`;
            if (!bySubjectObjectRelConcept.has(key)) bySubjectObjectRelConcept.set(key, []);
            bySubjectObjectRelConcept.get(key).push({ edge, cls });
        }
    }

    for (const entries of bySubjectObjectRelConcept.values()) {
        if (entries.length < 2) continue;
        const sorted = [...entries].sort((a, b) => compareEdgeRecency(a.edge, b.edge));
        for (let i = 0; i < sorted.length; i++) {
            const candEntry = sorted[i];
            const survivorIdx = findLastEligibleSurvivorIndex(sorted, item => item.edge, candEntry.edge.visibility);
            if (survivorIdx <= i) continue;
            const survivorEntry = sorted[survivorIdx];
            if (candEntry.cls.sign !== survivorEntry.cls.sign) {
                const targetSuffix = survivorEntry.edge.objectRaw ? ` toward '${survivorEntry.edge.objectRaw}'` : '';
                recordContradiction(
                    candEntry.edge,
                    survivorEntry.edge,
                    survivorEntry.edge.predicate,
                    `Opposite polarity (${survivorEntry.cls.concept}) for '${survivorEntry.edge.subjectRaw}'${targetSuffix}: '${candEntry.edge.predicate}' contradicted by '${survivorEntry.edge.predicate}'.`,
                );
            }
        }
    }

    return [...contradictionsByOlderId.values()]
        .sort((a, b) => compareEdgeRecency(a._olderEdge, b._olderEdge))
        .map(({ _olderEdge, _newerEdge, ...clean }) => clean);
}

/**
 * Counts active edges eligible for semantic contradiction auditing (excluding subjective `belief` edges).
 */
export function countContradictionEligibleEdges(activeEdges = []) {
    if (!Array.isArray(activeEdges)) return 0;
    let count = 0;
    for (let i = 0; i < activeEdges.length; i++) {
        const edge = normalizeEdgeRecord(activeEdges[i], i);
        if (!edge || edge.edgeKind === 'belief') continue;
        count += 1;
    }
    return count;
}

/**
 * Builds the user prompt for optional LLM semantic contradiction detection.
 * Bounded to `MAX_CONTRADICTION_PROMPT_EDGES` (60) edges and `MAX_CONTRADICTION_PROMPT_CHARS` (24,000) chars.
 */
export function buildContradictionCheckPrompt(activeEdges = []) {
    const eligible = [];
    if (Array.isArray(activeEdges)) {
        for (let i = 0; i < activeEdges.length; i++) {
            const edge = normalizeEdgeRecord(activeEdges[i], i);
            if (!edge || edge.edgeKind === 'belief') continue;
            eligible.push(edge);
        }
    }
    const selected = eligible.length > MAX_CONTRADICTION_PROMPT_EDGES
        ? [...eligible].sort(compareEdgeRecency).slice(-MAX_CONTRADICTION_PROMPT_EDGES)
        : eligible;

    const header = 'Active Edges:\n';
    const footer = '\n\nReturn JSON array of strict contradictions.';
    const maxBodyChars = MAX_CONTRADICTION_PROMPT_CHARS - header.length - footer.length;

    const lines = [];
    let usedChars = 0;
    for (let i = 0; i < selected.length; i++) {
        const edge = selected[i];
        const safeEdgeId = escapePromptTokens(sanitizeInlineText(edge.edgeId));
        const timePart = edge.storyTimeLabel ? `${escapePromptTokens(edge.storyTimeLabel)}, ` : '';
        const eventPart = (
            edge.eventTimeLabel
            && edge.eventTimeLabel.toLowerCase() !== (edge.storyTimeLabel || '').toLowerCase()
        )
            ? `event=${escapePromptTokens(edge.eventTimeLabel)}, `
            : '';
        const rawClippedFact = edge.factText.length > 320
            ? `${edge.factText.slice(0, 317)}...`
            : edge.factText;
        const clippedFact = escapePromptTokens(rawClippedFact);
        const safeSubject = escapePromptTokens(edge.subjectRaw.slice(0, 80));
        const safePredicate = escapePromptTokens(edge.predicate.slice(0, 64));
        const safeObject = escapePromptTokens(edge.objectRaw.slice(0, 80));
        const humanTag = isHumanAuthoredEdge(edge) ? ' [HUMAN-AUTHORED — DO NOT SUPERSEDE]' : '';
        const line =
            `- edgeId="${safeEdgeId}" [${timePart}${eventPart}tick=${edge.validFromTick}, mes=${edge.sourceMesId}]${humanTag} ` +
            `(${safeSubject} | ${safePredicate} | ${safeObject}): ${clippedFact}`;
        const addLen = (lines.length > 0 ? 1 : 0) + line.length;
        if (usedChars + addLen > maxBodyChars) break;
        lines.push(line);
        usedChars += addLen;
    }
    return `${header}${lines.join('\n')}${footer}`;
}

function findBalancedJsonSpanForContradiction(str, startIdx) {
    const openCh = str[startIdx];
    const closeCh = openCh === '[' ? ']' : (openCh === '{' ? '}' : '');
    if (!closeCh) return -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < str.length; i++) {
        const ch = str[i];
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
        } else if (ch === openCh) {
            depth += 1;
        } else if (ch === closeCh) {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function stripReasoningBlocksFromContradictionReply(rawStr) {
    let text = String(rawStr ?? '').trim();
    // Strip paired thinking/reasoning blocks (`<|channel>thought...<channel|>`, `<think>...</think>`, etc.).
    text = text
        .replace(/<\|channel>thought\b[\s\S]*?<channel\|>/gi, '')
        .replace(/<(think|thought|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '')
        .trim();

    // Strip leading orphan closing tags emitted by prefilled thinking templates (Gemma 4, Qwen3, DeepSeek R1),
    // unless the closing tag sits inside an unclosed markdown fence or balanced leading JSON payload.
    const orphanCloseRe = /(?:<\/(?:think|thought|thinking|reasoning)>|<channel\|>)/i;
    while (!/^\s*(?:[\{\[]|```)/.test(text)) {
        const m = orphanCloseRe.exec(text);
        if (!m) break;
        const prefix = text.slice(0, m.index);
        if (((prefix.match(/```/g) || []).length % 2) === 1) break;
        text = text.slice(m.index + m[0].length).trim();
    }

    // Detect unclosed reasoning tag outside JSON so truncated thinking outputs fail explicitly.
    const hasUnclosedThought = /<(?:\|channel>thought\b|(?:think|thought|thinking|reasoning)>)/i.test(text)
        && !/^\s*(?:[\{\[]|```)/.test(text);
    return { text, truncatedInThought: hasUnclosedThought };
}

function unwrapContradictionCandidateList(parsed) {
    if (Array.isArray(parsed)) {
        // Ignore prose numeric/string citation arrays like `[1]` or `["Note"]` when scanning prose;
        // accept `[]` or arrays containing at least one plain object entry.
        if (parsed.length === 0) return parsed;
        if (parsed.some(item => item && typeof item === 'object' && !Array.isArray(item))) {
            return parsed;
        }
        return null;
    }
    if (parsed && typeof parsed === 'object') {
        for (const key of ['contradictions', 'pairs', 'conflicts', 'results', 'items']) {
            if (Array.isArray(parsed[key])) {
                return parsed[key];
            }
        }
    }
    return null;
}

function extractContradictionCandidateList(rawStr) {
    const { text, truncatedInThought } = stripReasoningBlocksFromContradictionReply(rawStr);
    if (truncatedInThought) {
        return {
            ok: false,
            error: 'Contradiction check reply was truncated inside a reasoning block before outputting JSON.',
        };
    }
    if (!text) {
        return { ok: false, error: 'Empty contradiction check reply.' };
    }

    const trySegment = segment => {
        const trimmed = String(segment ?? '').trim();
        if (!trimmed) return { found: false };
        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                const list = unwrapContradictionCandidateList(parsed);
                if (list) return { found: true, list };
                if (Array.isArray(parsed)) return { found: true, list: parsed, nonObjectOnlyArray: true };
                return { found: false, sawUnrecognizedObject: true };
            } catch {
                // Fall through to balanced span scanning.
            }
        }
        let fallbackNonObjectArray = null;
        let sawUnrecognizedObject = false;
        let sawJsonSyntaxError = false;
        for (let i = 0; i < trimmed.length; i++) {
            const ch = trimmed[i];
            if (ch !== '[' && ch !== '{') continue;
            const end = findBalancedJsonSpanForContradiction(trimmed, i);
            if (end <= i) {
                if (ch === '{' || /^\[\s*\{/.test(trimmed.slice(i, i + 40))) {
                    sawJsonSyntaxError = true;
                }
                continue;
            }
            const slice = trimmed.slice(i, end + 1);
            try {
                const parsed = JSON.parse(slice);
                const list = unwrapContradictionCandidateList(parsed);
                if (list) {
                    return { found: true, list };
                }
                if (Array.isArray(parsed) && fallbackNonObjectArray === null) {
                    fallbackNonObjectArray = parsed;
                } else if (parsed && typeof parsed === 'object') {
                    sawUnrecognizedObject = true;
                }
                i = end;
            } catch {
                if (ch === '{' || /^\[\s*\{/.test(slice)) {
                    sawJsonSyntaxError = true;
                }
            }
        }
        if (fallbackNonObjectArray !== null && !sawJsonSyntaxError) {
            return { found: true, list: fallbackNonObjectArray, nonObjectOnlyArray: true };
        }
        if (sawUnrecognizedObject) {
            return { found: false, sawUnrecognizedObject: true };
        }
        return { found: false };
    };

    // Prefer fenced JSON/code blocks first when present.
    const fenceRe = /```(?:json|markdown|md|yaml)?[ \t]*\r?\n?([\s\S]*?)```/gi;
    for (const m of text.matchAll(fenceRe)) {
        const res = trySegment(m[1]);
        if (res.found && !res.nonObjectOnlyArray) {
            return { ok: true, list: res.list };
        }
    }

    const direct = trySegment(text);
    if (direct.found) {
        return { ok: true, list: direct.list };
    }
    if (direct.sawUnrecognizedObject) {
        return { ok: false, error: 'Contradiction check JSON was not an array or recognized wrapper object.' };
    }
    try {
        const legacyParsed = extractFirstJsonValue(text);
        const list = unwrapContradictionCandidateList(legacyParsed);
        if (list) return { ok: true, list };
        return { ok: false, error: 'Contradiction check JSON was not an array or recognized wrapper object.' };
    } catch (err) {
        return { ok: false, error: `Failed to parse contradiction check JSON: ${sanitizeInlineText(err?.message || err)}` };
    }
}

/**
 * Optional Phase 2 (LLM Semantic Contradiction Check) — strictly Poka-Yoke validated against `activeEdges`.
 * Validates both `olderEdgeId` and `newerEdgeId` exist, are distinct, do not violate temporal order
 * (`older` is not strictly newer than `newer`), and form no cycles. Invalid pairs are dropped with warnings.
 */
export function parseContradictionCheckReply(rawReply, activeEdges = []) {
    const warnings = [];
    const pairs = [];

    const rawStr = String(rawReply ?? '');
    if (!rawStr.trim()) {
        warnings.push('Empty contradiction check reply.');
        return { pairs, warnings, parseFailed: true };
    }
    if (rawStr.length > MAX_LLM_REPLY_CHARS) {
        warnings.push(`Contradiction check reply exceeded maximum length (${MAX_LLM_REPLY_CHARS} chars).`);
        return { pairs, warnings, parseFailed: true };
    }

    const extracted = extractContradictionCandidateList(rawStr);
    if (!extracted.ok) {
        warnings.push(extracted.error || 'Failed to parse contradiction check JSON.');
        return { pairs, warnings, parseFailed: true };
    }
    const candidateList = extracted.list;

    const edgeById = new Map();
    if (Array.isArray(activeEdges)) {
        for (let i = 0; i < activeEdges.length; i++) {
            const norm = normalizeEdgeRecord(activeEdges[i]);
            if (norm) edgeById.set(norm.edgeId, norm);
        }
    }

    if (candidateList.length > MAX_CONTRADICTION_PAIRS) {
        warnings.push(`Truncated contradiction check output to ${MAX_CONTRADICTION_PAIRS} pairs.`);
    }

    const supersededBy = new Map(); // olderEdgeId -> newerEdgeId (for dedupe + cycle detection)
    const causesCycle = (olderId, newerId) => {
        let curr = newerId;
        const visited = new Set([olderId]);
        while (curr) {
            if (visited.has(curr)) return true;
            visited.add(curr);
            curr = supersededBy.get(curr) || null;
        }
        return false;
    };

    const bounded = candidateList.slice(0, MAX_CONTRADICTION_PAIRS);
    for (let idx = 0; idx < bounded.length; idx++) {
        const item = bounded[idx];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            warnings.push(`Dropped non-object contradiction entry at index ${idx}.`);
            continue;
        }
        const olderEdgeId = String(item.olderEdgeId ?? item.older_edge_id ?? '').trim();
        const newerEdgeId = String(item.newerEdgeId ?? item.newer_edge_id ?? '').trim();
        if (!olderEdgeId || !newerEdgeId) {
            warnings.push(`Dropped contradiction entry at index ${idx}: missing olderEdgeId or newerEdgeId.`);
            continue;
        }
        if (olderEdgeId === newerEdgeId) {
            warnings.push(`Dropped self-contradiction entry '${olderEdgeId}'.`);
            continue;
        }

        const olderEdge = edgeById.get(olderEdgeId);
        const newerEdge = edgeById.get(newerEdgeId);
        if (!olderEdge || !newerEdge) {
            warnings.push(`Dropped hallucinated edge ID pair (${olderEdgeId} -> ${newerEdgeId}): not found in activeEdges.`);
            continue;
        }
        if (olderEdge.edgeKind === 'belief' || newerEdge.edgeKind === 'belief') {
            warnings.push(`Dropped belief-edge contradiction pair (${olderEdgeId} -> ${newerEdgeId}).`);
            continue;
        }
        if (isHumanAuthoredEdge(olderEdge)) {
            warnings.push(`Dropped contradiction pair (${olderEdgeId} -> ${newerEdgeId}): human-authored/edited edge cannot be superseded automatically.`);
            continue;
        }
        if (!canNewerVisibilitySupersedeOlder(olderEdge.visibility, newerEdge.visibility)) {
            warnings.push(
                `Dropped ${newerEdge.visibility}-to-${olderEdge.visibility} contradiction pair (${olderEdgeId} -> ${newerEdgeId}): more-restricted edge cannot contradict broader-visibility edge.`,
            );
            continue;
        }
        if (isStrictlyNewerEdge(olderEdge, newerEdge)) {
            warnings.push(
                `Dropped inverted temporal contradiction (${olderEdgeId} [tick=${olderEdge.validFromTick}, mes=${olderEdge.sourceMesId}] ` +
                `is newer than ${newerEdgeId} [tick=${newerEdge.validFromTick}, mes=${newerEdge.sourceMesId}]).`,
            );
            continue;
        }
        if (supersededBy.has(olderEdgeId)) {
            warnings.push(`Dropped duplicate contradiction for olderEdgeId '${olderEdgeId}'.`);
            continue;
        }
        if (causesCycle(olderEdgeId, newerEdgeId)) {
            warnings.push(`Dropped cyclic contradiction pair (${olderEdgeId} -> ${newerEdgeId}).`);
            continue;
        }

        supersededBy.set(olderEdgeId, newerEdgeId);
        const detail = sanitizeInlineText(item.detail ?? item.reason ?? item.explanation ?? '').slice(0, 240)
            || `Semantic contradiction: '${olderEdgeId}' superseded by '${newerEdgeId}'.`;
        pairs.push({ olderEdgeId, newerEdgeId, detail });
    }

    return { pairs, warnings, parseFailed: false };
}

function expandCommonMarkTabs(line) {
    if (!line.includes('\t')) return line;
    const parts = [];
    let col = 0;
    let chunkStart = 0;
    for (let i = 0; i < line.length; i++) {
        if (line.charCodeAt(i) === 9 /* '\t' */) {
            if (i > chunkStart) {
                parts.push(line.slice(chunkStart, i));
            }
            const spaces = 4 - (col % 4);
            parts.push(spaces === 4 ? '    ' : spaces === 3 ? '   ' : spaces === 2 ? '  ' : ' ');
            col += spaces;
            chunkStart = i + 1;
        } else {
            col += 1;
        }
    }
    if (chunkStart < line.length) {
        parts.push(line.slice(chunkStart));
    }
    return parts.join('');
}

function parseFenceOpenAt(expandedText, startPos = 0) {
    const len = expandedText.length;
    let p = startPos;
    let spaces = 0;
    while (spaces < 3 && p < len && expandedText.charCodeAt(p) === 32) {
        spaces += 1;
        p += 1;
    }
    if (p >= len) return null;
    const chCode = expandedText.charCodeAt(p);
    if (chCode !== 96 /* '`' */ && chCode !== 126 /* '~' */) return null;
    let fenceEnd = p + 1;
    while (fenceEnd < len && expandedText.charCodeAt(fenceEnd) === chCode) {
        fenceEnd += 1;
    }
    const runLen = fenceEnd - p;
    if (runLen < 3) return null;
    if (chCode === 96 && expandedText.indexOf('`', fenceEnd) !== -1) {
        return null;
    }
    return { ch: chCode === 96 ? '`' : '~', len: runLen };
}

function isFenceCloseAt(expandedText, startPos, openCh, openLen) {
    const len = expandedText.length;
    let p = startPos;
    let spaces = 0;
    while (spaces < 3 && p < len && expandedText.charCodeAt(p) === 32) {
        spaces += 1;
        p += 1;
    }
    if (p >= len || expandedText[p] !== openCh) return false;
    let fenceEnd = p + 1;
    while (fenceEnd < len && expandedText[fenceEnd] === openCh) {
        fenceEnd += 1;
    }
    if (fenceEnd - p < openLen) return false;
    while (fenceEnd < len) {
        if (expandedText.charCodeAt(fenceEnd) !== 32) return false;
        fenceEnd += 1;
    }
    return true;
}

function parseFenceOpenLine(line) {
    return parseFenceOpenAt(expandCommonMarkTabs(line), 0);
}

function isFenceCloseLine(line, openCh, openLen) {
    return isFenceCloseAt(expandCommonMarkTabs(line), 0, openCh, openLen);
}

/**
 * Finds the character spans of `<!-- ravenvault:historical:start -->` and
 * `<!-- ravenvault:historical:end -->` outside fenced code blocks, and tracks
 * any unclosed fenced code block at EOF so appended managed blocks stay outside fences.
 */
function findManagedHistoricalBlockBounds(rawContent) {
    const raw = String(rawContent ?? '');
    const lines = raw.split('\n');
    let offset = 0;
    let inFence = false;
    let fenceCh = '';
    let fenceLen = 0;

    let startLineIdx = -1;
    let startOffset = -1;
    let startMarkerEndOffset = -1;
    let endLineIdx = -1;
    let endOffset = -1;
    let endLineEndOffset = -1;
    let headingLineIdx = -1;
    let headingOffset = -1;
    let hasHeadingAfterManualHistorical = false;

    for (let i = 0; i < lines.length; i++) {
        const lineWithCr = lines[i];
        const lineClean = lineWithCr.endsWith('\r') ? lineWithCr.slice(0, -1) : lineWithCr;
        const lineStart = offset;
        const lineEnd = offset + lineWithCr.length;
        offset = lineEnd + 1; // account for '\n'

        if (!inFence) {
            const open = parseFenceOpenLine(lineClean);
            if (open) {
                inFence = true;
                fenceCh = open.ch;
                fenceLen = open.len;
                continue;
            }
        } else {
            if (isFenceCloseLine(lineClean, fenceCh, fenceLen)) {
                inFence = false;
                fenceCh = '';
                fenceLen = 0;
            }
            continue;
        }

        const trimmed = lineClean.trim();
        if (startOffset === -1) {
            if (trimmed.toLowerCase() === HISTORICAL_SECTION_HEADING.toLowerCase()) {
                headingLineIdx = i;
                headingOffset = lineStart;
                hasHeadingAfterManualHistorical = false;
            } else if (headingOffset !== -1 && /^#{1,2}\s+/.test(lineClean)) {
                hasHeadingAfterManualHistorical = true;
            }
        }
        if (startOffset === -1 && trimmed === HISTORICAL_START_MARKER) {
            startLineIdx = i;
            startOffset = lineStart;
            startMarkerEndOffset = lineEnd;
        } else if (startOffset !== -1 && endOffset === -1 && trimmed === HISTORICAL_END_MARKER) {
            endLineIdx = i;
            endOffset = lineStart;
            endLineEndOffset = Math.min(raw.length, lineEnd + (i < lines.length - 1 ? 1 : 0));
            break;
        }
    }

    const hasManagedBlock = startOffset !== -1 && endOffset > startOffset;
    let headingBelongsToManagedBlock = false;
    if (hasManagedBlock && headingLineIdx !== -1 && headingLineIdx < startLineIdx) {
        headingBelongsToManagedBlock = true;
        for (let i = headingLineIdx + 1; i < startLineIdx; i++) {
            if (lines[i].replace(/\r$/, '').trim() !== '') {
                headingBelongsToManagedBlock = false;
                break;
            }
        }
    }

    return {
        hasManagedBlock,
        headingLineIdx,
        headingOffset,
        headingBelongsToManagedBlock,
        hasHeadingAfterManualHistorical,
        startLineIdx,
        startOffset,
        startMarkerEndOffset,
        endLineIdx,
        endOffset,
        endLineEndOffset,
        hasUnclosedFence: !hasManagedBlock && inFence,
        unclosedFenceChar: !hasManagedBlock && inFence ? fenceCh : '',
        unclosedFenceLen: !hasManagedBlock && inFence ? fenceLen : 0,
    };
}

function inspectFrontmatterOnly(rawContent) {
    return inspectMarkdownNote({
        content: rawContent,
        maxSectionTokens: 1_000_000,
    });
}

/**
 * Extracts raw YAML frontmatter prefix verbatim (preserving exact bytes, comments, and line endings).
 */
function extractRawFrontmatterPrefix(rawContent) {
    const raw = String(rawContent ?? '');
    const bomPrefix = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
    const withoutBom = bomPrefix ? raw.slice(1) : raw;
    const inspected = inspectFrontmatterOnly(raw);
    if (!inspected.hasFrontmatter || !inspected.yamlValid) {
        return { prefix: bomPrefix, bodyRaw: withoutBom, hasFrontmatter: false };
    }
    const fmMatch = withoutBom.match(/^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/);
    if (!fmMatch) {
        return { prefix: bomPrefix, bodyRaw: withoutBom, hasFrontmatter: false };
    }
    return {
        prefix: bomPrefix + fmMatch[0],
        bodyRaw: withoutBom.slice(fmMatch[0].length),
        hasFrontmatter: true,
    };
}

/**
 * Scans Markdown body (normalized to `\n`) outside fenced code blocks and managed historical markers
 * for inline `<!-- human_authored -->` section blocks.
 */
function extractInlineProtectedSections(bodyNormalized) {
    const lines = String(bodyNormalized ?? '').split('\n');
    const protectedSections = [];

    // Locate managed historical range so markers inside managed history are ignored.
    const histBounds = findManagedHistoricalBlockBounds(bodyNormalized);

    let inFence = false;
    let fenceCh = '';
    let fenceLen = 0;

    // Pre-scan lines for fence state and heading metadata.
    const lineMeta = lines.map((line, idx) => {
        const insideManagedHistory = histBounds.hasManagedBlock
            && idx >= histBounds.startLineIdx
            && idx <= histBounds.endLineIdx;
        if (!inFence) {
            const open = parseFenceOpenLine(line);
            if (open) {
                inFence = true;
                fenceCh = open.ch;
                fenceLen = open.len;
                return { inFence: true, headingLevel: 0, headingText: '', hasMarker: false, isStandaloneMarker: false, insideManagedHistory };
            }
        } else {
            const closing = isFenceCloseLine(line, fenceCh, fenceLen);
            if (closing) {
                inFence = false;
                fenceCh = '';
                fenceLen = 0;
            }
            return { inFence: true, headingLevel: 0, headingText: '', hasMarker: false, isStandaloneMarker: false, insideManagedHistory };
        }

        const hMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
        const hasMarker = !insideManagedHistory && HUMAN_AUTHORED_MARKER_RE.test(line);
        const isStandaloneMarker = hasMarker && line.replace(HUMAN_AUTHORED_MARKER_RE, '').trim() === '';
        return {
            inFence: false,
            headingLevel: hMatch ? hMatch[1].length : 0,
            headingText: hMatch ? hMatch[2].replace(HUMAN_AUTHORED_MARKER_RE, '').replace(/\s+#+\s*$/, '').trim() : '',
            hasMarker,
            isStandaloneMarker,
            insideManagedHistory,
        };
    });

    let scanIdx = 0;
    while (scanIdx < lines.length) {
        const meta = lineMeta[scanIdx];
        if (!meta.hasMarker || meta.inFence || meta.insideManagedHistory) {
            scanIdx += 1;
            continue;
        }

        // Case 1: Standalone `<!-- human_authored -->` immediately preceding a heading (only blank lines between).
        let attachedHeadingIdx = -1;
        if (meta.isStandaloneMarker) {
            for (let j = scanIdx + 1; j < lines.length; j++) {
                if (lines[j].trim() === '') continue;
                if (!lineMeta[j].inFence && lineMeta[j].headingLevel > 0) {
                    attachedHeadingIdx = j;
                }
                break;
            }
        }

        let blockStart = scanIdx;
        let headingLevel = 0;
        let stopAtAnySubheading = false;
        let headingName = 'Overview';

        if (attachedHeadingIdx !== -1) {
            blockStart = scanIdx;
            headingLevel = lineMeta[attachedHeadingIdx].headingLevel;
            headingName = lineMeta[attachedHeadingIdx].headingText || 'Section';
        } else if (meta.headingLevel > 0) {
            // Case 2: Marker on the same line as a heading.
            blockStart = scanIdx;
            headingLevel = meta.headingLevel;
            headingName = meta.headingText || 'Section';
        } else {
            // Case 3: Marker inside an existing heading section or preamble.
            let ownerHeadingIdx = -1;
            for (let j = scanIdx - 1; j >= 0; j--) {
                if (!lineMeta[j].inFence && lineMeta[j].headingLevel > 0) {
                    ownerHeadingIdx = j;
                    break;
                }
            }
            if (ownerHeadingIdx !== -1) {
                blockStart = ownerHeadingIdx;
                headingLevel = lineMeta[ownerHeadingIdx].headingLevel;
                headingName = lineMeta[ownerHeadingIdx].headingText || 'Section';
                // If marker is placed inside an `# H1` intro before `##` sections, protect
                // only the H1 intro block rather than swallowing every subsequent `##` section.
                if (headingLevel === 1) {
                    stopAtAnySubheading = true;
                }
            } else {
                blockStart = 0;
                headingLevel = 0;
                headingName = 'Overview';
            }
        }

        // Extend block until next heading of equal-or-higher rank (lower-or-equal `#` count),
        // or managed historical heading/marker, or EOF.
        const bodySearchStart = attachedHeadingIdx !== -1 ? attachedHeadingIdx + 1 : blockStart + 1;
        let blockEndExclusive = lines.length;
        for (let j = bodySearchStart; j < lines.length; j++) {
            const jMeta = lineMeta[j];
            if (jMeta.inFence) continue;
            if (
                histBounds.hasManagedBlock
                && (j === histBounds.startLineIdx || (histBounds.headingBelongsToManagedBlock && j === histBounds.headingLineIdx))
            ) {
                blockEndExclusive = j;
                break;
            }
            if (jMeta.headingLevel > 0) {
                if (headingLevel === 0 || stopAtAnySubheading || jMeta.headingLevel <= headingLevel) {
                    // If the line immediately before this next heading is a standalone `<!-- human_authored -->`
                    // belonging to that next heading, stop before that standalone marker!
                    let stopAt = j;
                    for (let k = j - 1; k > blockStart; k--) {
                        if (lines[k].trim() === '') continue;
                        if (lineMeta[k].isStandaloneMarker) {
                            stopAt = k;
                        }
                        break;
                    }
                    blockEndExclusive = stopAt;
                    break;
                }
            }
        }

        const rawBlock = lines.slice(blockStart, blockEndExclusive).join('\n').trim();
        if (rawBlock) {
            protectedSections.push({
                heading: headingName,
                rawBlock,
            });
        }
        scanIdx = Math.max(scanIdx + 1, blockEndExclusive);
    }

    return protectedSections;
}

function classifyFrontmatterLockValue(rawValue) {
    if (rawValue === true) return 'append_only';
    if (typeof rawValue === 'string') {
        const lower = rawValue.trim().toLowerCase();
        if (lower === 'strict') return 'strict_lock';
        if (lower === 'true' || lower === 'yes' || lower === 'append_only') return 'append_only';
    }
    return 'none';
}

/**
 * Multi-layer `human_authored` protection inspector (§6.2):
 *  - `human_authored: 'strict'` / `ravenvault_lock: 'strict'` / `lock: 'strict'` -> `mode: 'strict_lock'`
 *  - `human_authored: true` / `lock: true` / `ravenvault_lock: true` -> `mode: 'append_only'`
 *  - Inline `<!-- human_authored -->` markers on non-locked pages -> captured verbatim in `protectedSections`
 */
export function inspectHumanAuthoredProtection(rawContent) {
    const raw = String(rawContent ?? '');
    const inspected = inspectFrontmatterOnly(raw);
    const extraProps = inspected?.properties?.extraProperties ?? {};

    let mode = 'none';
    let reason = null;

    const lockKeyMap = new Map();
    for (const [k, v] of Object.entries(extraProps)) {
        const lowerKey = k.trim().toLowerCase();
        if (lowerKey === 'human_authored' || lowerKey === 'ravenvault_lock' || lowerKey === 'lock') {
            lockKeyMap.set(lowerKey, v);
        }
    }

    // Fallback scan of raw frontmatter text when YAML itself is invalid so strict locks never fail open.
    if (!inspected.yamlValid && inspected.frontmatterText) {
        for (const line of inspected.frontmatterText.split('\n')) {
            const m = line.match(/^\s*(human_authored|ravenvault_lock|lock)\s*:\s*["']?([A-Za-z0-9_-]+)["']?/i);
            if (!m) continue;
            const k = m[1].toLowerCase();
            const v = m[2].toLowerCase() === 'true' ? true : m[2];
            if (!lockKeyMap.has(k)) lockKeyMap.set(k, v);
        }
    }

    for (const [key, val] of lockKeyMap.entries()) {
        const cls = classifyFrontmatterLockValue(val);
        if (cls === 'strict_lock') {
            mode = 'strict_lock';
            reason = `${key}: strict`;
            break;
        }
        if (cls === 'append_only' && mode === 'none') {
            mode = 'append_only';
            reason = `${key}: true`;
        }
    }

    const bodyNormalized = String(inspected.body ?? '').replace(/\r\n/g, '\n');
    const protectedSections = extractInlineProtectedSections(bodyNormalized);

    return {
        mode,
        reason,
        yamlValid: Boolean(inspected.yamlValid),
        hasFrontmatter: Boolean(inspected.hasFrontmatter),
        protectedSections,
    };
}

function formatHistoricalTimeSpan(entry) {
    if (typeof entry.timeSpan === 'string' && entry.timeSpan.trim()) {
        return escapeHistoricalMarkdownText(sanitizeInlineText(entry.timeSpan));
    }
    const startLabel = sanitizeInlineText(entry.storyTimeLabel ?? entry.story_time_label ?? '');
    const eventLabel = sanitizeInlineText(
        sanitizeEventTimeLabel(entry.eventTimeLabel !== undefined ? entry.eventTimeLabel : entry.event_time_label),
    );
    const endLabel = sanitizeInlineText(entry.supersededTimeLabel ?? entry.endTimeLabel ?? '');
    const startTick = entry.validFromTick ?? entry.valid_from_tick;
    const endTick = entry.supersededAtTick ?? entry.superseded_at_tick ?? entry.validUntilTick ?? entry.valid_until_tick;

    const hasDistinctEvent = Boolean(
        eventLabel
        && eventLabel.toLowerCase() !== startLabel.toLowerCase()
        && eventLabel.toLowerCase() !== endLabel.toLowerCase(),
    );

    if (startLabel && endLabel && startLabel.toLowerCase() !== endLabel.toLowerCase()) {
        const span = hasDistinctEvent
            ? `${startLabel} (Event: ${eventLabel}) -> ${endLabel}`
            : `${startLabel} -> ${endLabel}`;
        return escapeHistoricalMarkdownText(span);
    }
    if (startLabel) {
        const span = hasDistinctEvent
            ? `${startLabel} (Event: ${eventLabel})`
            : startLabel;
        return escapeHistoricalMarkdownText(span);
    }
    if (eventLabel) {
        const span = (endLabel && eventLabel.toLowerCase() !== endLabel.toLowerCase())
            ? `Event: ${eventLabel} -> ${endLabel}`
            : `Event: ${eventLabel}`;
        return escapeHistoricalMarkdownText(span);
    }
    if (Number.isFinite(Number(startTick)) && Number.isFinite(Number(endTick))) {
        return `Tick ${Number(startTick)} -> Tick ${Number(endTick)}`;
    }
    if (Number.isFinite(Number(startTick))) {
        return `Tick ${Number(startTick)}`;
    }
    return 'Prior State';
}

function formatHistoricalBullet(entry) {
    const safeEdgeId = sanitizeEdgeIdForMarker(entry?.edgeId ?? entry?.edge_id ?? '');
    if (!safeEdgeId) return null;

    const rawFact = sanitizeInlineText(entry?.factText ?? entry?.fact_text ?? '');
    const fallbackFact = sanitizeInlineText(
        [entry?.subjectRaw ?? entry?.subject_raw, entry?.predicate, entry?.objectRaw ?? entry?.object_raw]
            .filter(Boolean)
            .join(' '),
    );
    const factText = escapeHistoricalMarkdownText(rawFact || fallbackFact);
    if (!factText) return null;

    const rawTimeSpan = escapeHistoricalMarkdownText(formatHistoricalTimeSpan(entry));
    // M9: Neutralize boundary `[` / `]` so `**[${timeSpan}]**` cannot synthesize `[[wikilinks]]`.
    const timeSpan = rawTimeSpan
        .replace(/^\[/, '\u200B[')
        .replace(/\]$/, ']\u200B');
    const reason = escapeHistoricalMarkdownText(
        sanitizeInlineText(entry?.reason ?? entry?.supersessionReason ?? entry?.supersession_reason ?? 'superseded') || 'superseded',
    );
    return {
        edgeId: safeEdgeId,
        rawEdgeId: String(entry?.edgeId ?? entry?.edge_id ?? '').trim(),
        line: `- **[${timeSpan}]** ${factText} *(${reason})* <!-- rv-edge:${safeEdgeId} -->`,
    };
}

/**
 * Pure deterministic helper (§6.2 / §6.3): merges new historical bullets into `existingContent`
 * inside the managed `## Historical & Superseded State` block while preserving YAML frontmatter
 * and all human-authored sections byte-for-byte, with strict `<!-- rv-edge:<edgeId> -->` idempotency.
 */
export function reconcileHistoricalSectionInMarkdown(existingContent, historicalEntries = [], {
    allowAppendOnHumanAuthored = true,
    maxHistoricalBullets = MAX_HISTORICAL_BULLETS_PER_NOTE,
} = {}) {
    const raw = String(existingContent ?? '');
    const protection = inspectHumanAuthoredProtection(raw);

    if (protection.mode === 'strict_lock') {
        return {
            changed: false,
            skippedReason: 'strict_lock',
            content: raw,
            addedEdgeIds: [],
            protectionMode: 'strict_lock',
        };
    }

    if (protection.mode === 'append_only' && !allowAppendOnHumanAuthored) {
        return {
            changed: false,
            skippedReason: 'human_authored_append_disabled',
            content: raw,
            addedEdgeIds: [],
            protectionMode: 'append_only',
        };
    }

    if (!Array.isArray(historicalEntries) || historicalEntries.length === 0) {
        return {
            changed: false,
            skippedReason: null,
            content: raw,
            addedEdgeIds: [],
            protectionMode: protection.mode,
        };
    }

    const safeMaxBullets = (Number.isFinite(Number(maxHistoricalBullets)) && Number(maxHistoricalBullets) >= 1)
        ? Math.floor(Number(maxHistoricalBullets))
        : (maxHistoricalBullets === Infinity ? Infinity : MAX_HISTORICAL_BULLETS_PER_NOTE);

    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const bounds = findManagedHistoricalBlockBounds(raw);

    const existingMarkerIds = new Set();
    let priorCompactedCount = 0;
    const existingBulletLines = [];
    if (bounds.hasManagedBlock) {
        const innerBlock = raw.slice(bounds.startMarkerEndOffset, bounds.endOffset);
        for (const match of innerBlock.matchAll(RV_EDGE_MARKER_RE)) {
            if (match[1]) existingMarkerIds.add(match[1].trim());
        }
        if (protection.mode === 'none') {
            for (const innerLine of innerBlock.split(/\r?\n/)) {
                const trimmed = innerLine.trim();
                if (!trimmed) continue;
                const compactedMatch = trimmed.match(RV_COMPACTED_HEADER_RE);
                if (compactedMatch) {
                    const parsedCount = Number.parseInt(compactedMatch[1], 10);
                    if (Number.isSafeInteger(parsedCount) && parsedCount >= 0) {
                        priorCompactedCount += parsedCount;
                    }
                    continue;
                }
                existingBulletLines.push(innerLine.replace(/\r$/, ''));
            }
        }
    }

    const newBullets = [];
    const addedEdgeIds = [];
    for (const entry of historicalEntries) {
        const formatted = formatHistoricalBullet(entry);
        if (!formatted) continue;
        if (existingMarkerIds.has(formatted.edgeId)) continue;
        existingMarkerIds.add(formatted.edgeId);
        newBullets.push(formatted.line);
        addedEdgeIds.push(formatted.rawEdgeId || formatted.edgeId);
    }

    if (newBullets.length === 0) {
        return {
            changed: false,
            skippedReason: null,
            content: raw,
            addedEdgeIds: [],
            protectionMode: protection.mode,
        };
    }

    if (bounds.hasManagedBlock) {
        if (protection.mode === 'none') {
            const allBullets = [...existingBulletLines, ...newBullets];
            if (allBullets.length > safeMaxBullets) {
                const droppedCount = allBullets.length - safeMaxBullets;
                const retainedBullets = allBullets.slice(droppedCount);
                const totalCompacted = priorCompactedCount + droppedCount;
                const beforeStart = raw.slice(0, bounds.startOffset);
                const afterEnd = raw.slice(bounds.endOffset);
                const rebuiltBlock = [
                    HISTORICAL_START_MARKER,
                    `<!-- rv-compacted:${totalCompacted} -->`,
                    ...retainedBullets,
                ].join(eol) + eol;
                return {
                    changed: true,
                    skippedReason: null,
                    content: `${beforeStart}${rebuiltBlock}${afterEnd}`,
                    addedEdgeIds,
                    protectionMode: protection.mode,
                };
            }
        }

        // Insert new bullets right before `<!-- ravenvault:historical:end -->`, leaving
        // everything prior to `endOffset` (frontmatter + human prose + existing bullets) byte-for-byte intact.
        const beforeEnd = raw.slice(0, bounds.endOffset);
        const afterEnd = raw.slice(bounds.endOffset);
        const needsLeadingNewline = beforeEnd.length > 0 && !beforeEnd.endsWith('\n') && !beforeEnd.endsWith('\r\n');
        const prefixSep = needsLeadingNewline ? eol : '';
        const updated = `${beforeEnd}${prefixSep}${newBullets.join(eol)}${eol}${afterEnd}`;
        return {
            changed: true,
            skippedReason: null,
            content: updated,
            addedEdgeIds,
            protectionMode: protection.mode,
        };
    }

    // No managed markers yet: close any unclosed fenced code block before appending at EOF
    // while keeping `raw` 100% byte-for-byte identical as prefix.
    let fenceCloseBlock = '';
    if (bounds.hasUnclosedFence && bounds.unclosedFenceChar && bounds.unclosedFenceLen >= 3) {
        const needsNlBeforeFenceClose = raw.length > 0 && !raw.endsWith('\n') && !raw.endsWith('\r\n');
        const closeFence = bounds.unclosedFenceChar.repeat(bounds.unclosedFenceLen);
        fenceCloseBlock = `${needsNlBeforeFenceClose ? eol : ''}${closeFence}${eol}`;
    }

    const prefixWithClosedFence = fenceCloseBlock ? `${raw}${fenceCloseBlock}` : raw;
    let sep = '';
    if (prefixWithClosedFence.length > 0) {
        if (prefixWithClosedFence.endsWith(`${eol}${eol}`) || prefixWithClosedFence.endsWith('\n\n')) {
            sep = '';
        } else if (prefixWithClosedFence.endsWith(eol) || prefixWithClosedFence.endsWith('\n')) {
            sep = eol;
        } else {
            sep = `${eol}${eol}`;
        }
    }

    const headingPrefix = (bounds.headingOffset !== -1 && !bounds.hasHeadingAfterManualHistorical)
        ? ''
        : `${HISTORICAL_SECTION_HEADING}${eol}`;

    let bodyBullets = newBullets;
    let compactedLine = '';
    if (protection.mode === 'none' && newBullets.length > safeMaxBullets) {
        const droppedCount = newBullets.length - safeMaxBullets;
        bodyBullets = newBullets.slice(droppedCount);
        compactedLine = `<!-- rv-compacted:${droppedCount} -->${eol}`;
    }

    const managedBlock =
        `${sep}${headingPrefix}${HISTORICAL_START_MARKER}${eol}` +
        `${compactedLine}` +
        `${bodyBullets.join(eol)}${eol}` +
        `${HISTORICAL_END_MARKER}${eol}`;

    return {
        changed: true,
        skippedReason: null,
        content: `${prefixWithClosedFence}${managedBlock}`,
        addedEdgeIds,
        protectionMode: protection.mode,
    };
}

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
async function resolveSafeVaultFilePath(vaultDir, relPath, { mustExist = true } = {}) {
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

function collectExistingHistoricalEdgeIds(rawContent) {
    const raw = String(rawContent ?? '');
    const bounds = findManagedHistoricalBlockBounds(raw);
    const existingIds = new Set();
    if (!bounds.hasManagedBlock) return existingIds;
    const innerBlock = raw.slice(bounds.startMarkerEndOffset, bounds.endOffset);
    for (const match of innerBlock.matchAll(RV_EDGE_MARKER_RE)) {
        if (match[1]) existingIds.add(match[1].trim());
    }
    return existingIds;
}

const PLAN_SECRET_KEYS_MAP = new WeakMap();

function attachNonEnumerableSecretKeys(plan, secretKeysIterable) {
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

function toCanonicalVaultRelKey(pathFromVaultRoot) {
    const norm = path.posix.normalize('/' + String(pathFromVaultRoot ?? ''))
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')
        .replace(/\.md$/i, '')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
    return norm;
}

function normalizeRelVaultLinkKey(rawTarget) {
    const slashNorm = String(rawTarget ?? '')
        .normalize('NFC')
        .replace(/\\/g, '/')
        .trim();
    if (!slashNorm) return '';
    const posixNorm = path.posix.normalize(slashNorm);
    if (posixNorm === '.' || posixNorm === '..' || posixNorm === '/') return '';
    return posixNorm
        .replace(/^(?:\.\/|\.\.\/)+/, '')
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')
        .replace(/\.md$/i, '')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function resolvePlanSourceDir(planRelPath) {
    const cleanRel = normalizeRelVaultLinkKey(planRelPath);
    if (!cleanRel || !cleanRel.includes('/')) return '';
    const dir = path.posix.dirname(cleanRel);
    return dir && dir !== '.' ? dir : '';
}

function collectCandidateRelTargetKeys(rawTarget, planSourceDir = '', { resolveBareRelativeToSourceDir = false } = {}) {
    const keys = [];
    const addKey = (k) => {
        if (k && !keys.includes(k)) keys.push(k);
    };
    const slashNorm = String(rawTarget ?? '')
        .normalize('NFC')
        .replace(/\\/g, '/')
        .trim();
    if (!slashNorm || slashNorm === '.' || slashNorm === '..' || /^\/+$/.test(slashNorm)) {
        return keys;
    }

    const hasExplicitPath = slashNorm.includes('/');
    const isRootAnchored = slashNorm.startsWith('/');
    const isDotRelative = /^\.\.?(?:\/|$)/.test(slashNorm);

    if (!hasExplicitPath) {
        const bareKey = normalizeRelVaultLinkKey(slashNorm);
        addKey(bareKey);
        if (resolveBareRelativeToSourceDir && bareKey) {
            const relFromSource = planSourceDir ? `${planSourceDir}/${bareKey}` : bareKey;
            if (relFromSource.includes('/')) addKey(relFromSource);
            addKey(`@root/${relFromSource}`);
        }
        return keys;
    }

    if (isRootAnchored) {
        const resolvedRoot = toCanonicalVaultRelKey(slashNorm);
        if (resolvedRoot) {
            if (resolvedRoot.includes('/')) addKey(resolvedRoot);
            addKey(`@root/${resolvedRoot}`);
        }
        return keys;
    }

    if (isDotRelative) {
        const baseDir = planSourceDir ? `/${planSourceDir}` : '/';
        const resolvedRel = toCanonicalVaultRelKey(path.posix.join(baseDir, slashNorm));
        if (resolvedRel) {
            if (resolvedRel.includes('/')) addKey(resolvedRel);
            addKey(`@root/${resolvedRel}`);
        }
        return keys;
    }

    const fromVaultRoot = toCanonicalVaultRelKey(slashNorm);
    if (fromVaultRoot) {
        if (fromVaultRoot.includes('/')) addKey(fromVaultRoot);
        addKey(`@root/${fromVaultRoot}`);
    }
    if (planSourceDir) {
        const fromSourceDir = toCanonicalVaultRelKey(path.posix.join('/', planSourceDir, slashNorm));
        if (fromSourceDir) {
            if (fromSourceDir.includes('/')) addKey(fromSourceDir);
            addKey(`@root/${fromSourceDir}`);
        }
    }
    return keys;
}

async function readSkippedVaultPages(vaultDir, existingPages = []) {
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

function buildVaultPageLookup(existingPages = [], skippedPages = [], externalEntityKeys = []) {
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

function resolveTargetPageForEdge(edge, lookup) {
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

function buildPageConsolidationUserPrompt({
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

function stripManagedHistoricalSection(markdownBody, { stripUnmarkedHeading = false } = {}) {
    const text = String(markdownBody ?? '');
    const bounds = findManagedHistoricalBlockBounds(text);
    if (bounds.hasManagedBlock) {
        const cutStart = bounds.headingBelongsToManagedBlock
            ? bounds.headingOffset
            : bounds.startOffset;
        const before = text.slice(0, cutStart).replace(/\s+$/, '');
        const after = text.slice(bounds.endLineEndOffset).replace(/^\s+/, '');
        const extractedManagedBlock = text.slice(cutStart, bounds.endLineEndOffset).trim();
        const combined = [before, after].filter(Boolean).join('\n\n');
        return { bodyWithoutHistory: combined, extractedManagedBlock };
    }
    if (stripUnmarkedHeading && bounds.headingOffset !== -1) {
        const lines = text.split('\n');
        let endLine = lines.length;
        for (let i = bounds.headingLineIdx + 1; i < lines.length; i++) {
            if (/^#{1,2}\s+/.test(lines[i].replace(/\r$/, ''))) {
                endLine = i;
                break;
            }
        }
        const before = lines.slice(0, bounds.headingLineIdx).join('\n').replace(/\s+$/, '');
        const after = lines.slice(endLine).join('\n').replace(/^\s+/, '');
        return {
            bodyWithoutHistory: [before, after].filter(Boolean).join('\n\n'),
            extractedManagedBlock: '',
        };
    }
    return { bodyWithoutHistory: text, extractedManagedBlock: '' };
}

function stripDelimitedBlocksLinear(text, openTag, closeTag, { caseInsensitive = false } = {}) {
    const src = String(text ?? '');
    if (!src) return '';
    const hay = caseInsensitive ? src.toLowerCase() : src;
    const openNeedle = caseInsensitive ? openTag.toLowerCase() : openTag;
    const closeNeedle = caseInsensitive ? closeTag.toLowerCase() : closeTag;
    let openIdx = hay.indexOf(openNeedle);
    if (openIdx === -1) return src;

    const parts = [];
    let cursor = 0;
    while (openIdx !== -1) {
        const closeIdx = hay.indexOf(closeNeedle, openIdx + openNeedle.length);
        if (closeIdx === -1) {
            break;
        }
        if (openIdx > cursor) {
            parts.push(src.slice(cursor, openIdx));
        }
        cursor = closeIdx + closeNeedle.length;
        openIdx = hay.indexOf(openNeedle, cursor);
    }
    if (cursor === 0) return src;
    if (cursor < src.length) {
        parts.push(src.slice(cursor));
    }
    return parts.join('');
}

function measureProseLength(markdownBody) {
    const { bodyWithoutHistory } = stripManagedHistoricalSection(markdownBody);
    return stripDelimitedBlocksLinear(bodyWithoutHistory, '<!--', '-->')
        .replace(/\s+/g, ' ')
        .trim()
        .length;
}

/**
 * Unwraps a single outer Markdown fence wrapper (` ```markdown ... ``` ` or ` ~~~md ... ~~~ `)
 * ONLY when the opening fence's own matching closing fence is the final trailing line of `text`.
 * Never unwraps separate start + end fenced code blocks (M9).
 */
function stripOuterMarkdownFence(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return trimmed;
    const lines = trimmed.split('\n');
    if (lines.length < 2) return trimmed;
    const open = parseFenceOpenLine(lines[0]);
    if (!open) return trimmed;
    const openInfoMatch = expandCommonMarkTabs(lines[0]).match(/^ {0,3}(?:`{3,}|~{3,})(.*)$/);
    const infoStr = openInfoMatch ? openInfoMatch[1].trim() : '';
    if (!/^(?:markdown|md)?$/i.test(infoStr)) {
        return trimmed;
    }
    for (let i = 1; i < lines.length; i++) {
        if (isFenceCloseLine(lines[i], open.ch, open.len)) {
            if (i === lines.length - 1) {
                return lines.slice(1, lines.length - 1).join('\n').trim();
            }
            return trimmed;
        }
    }
    return trimmed;
}

const UNSAFE_ST_MACRO_TOKEN_RE = /\{\{[^\n{}]{0,200}\}\}|\{\{|<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi;
const UNSAFE_CONTROL_TOKEN_RE = /<\|[^\n<>]{0,80}(?:\|>|>)?|<｜[^\n<>]{0,80}(?:｜>|>)?|<[A-Za-z0-9_:-]{1,64}\|>|<(?:end_of_turn|start_of_turn|bos|eos)\b(?:[^\n<>]{0,80}>)?|<\/?s>|\[\/?INST\]|<<\/?SYS>>|<\/?think\b[^\n<>]*>/gi;

function countTokenOccurrences(text, regex) {
    const counts = new Map();
    const re = new RegExp(regex.source, regex.flags);
    for (const match of String(text ?? '').matchAll(re)) {
        const rawTok = match[0];
        const normTok = rawTok.startsWith('{{') ? rawTok : rawTok.toLowerCase();
        counts.set(normTok, (counts.get(normTok) || 0) + 1);
    }
    return counts;
}

function countSubstring(text, sub) {
    const str = String(text ?? '');
    let count = 0;
    let idx = 0;
    while ((idx = str.indexOf(sub, idx)) !== -1) {
        count += 1;
        idx += sub.length;
    }
    return count;
}

function detectNewlyIntroducedUnsafeTokens(origProse, candProse) {
    if (countSubstring(candProse, '{{') > countSubstring(origProse, '{{')) {
        return 'llm_injected_st_macro';
    }
    const origMacros = countTokenOccurrences(origProse, UNSAFE_ST_MACRO_TOKEN_RE);
    const candMacros = countTokenOccurrences(candProse, UNSAFE_ST_MACRO_TOKEN_RE);
    for (const [tok, count] of candMacros.entries()) {
        if (count > (origMacros.get(tok) || 0)) {
            return 'llm_injected_st_macro';
        }
    }

    const origCtrl = countTokenOccurrences(origProse, UNSAFE_CONTROL_TOKEN_RE);
    const candCtrl = countTokenOccurrences(candProse, UNSAFE_CONTROL_TOKEN_RE);
    for (const [tok, count] of candCtrl.entries()) {
        if (count > (origCtrl.get(tok) || 0)) {
            return 'llm_injected_control_token';
        }
    }
    return null;
}

function matchCommonMarkListOpenerAt(expandedLine, baseIndent = 0) {
    const len = expandedLine.length;
    if (baseIndent >= len) return null;
    let p = baseIndent;
    let preSpaces = 0;
    while (preSpaces < 3 && p < len && expandedLine.charCodeAt(p) === 32) {
        preSpaces += 1;
        p += 1;
    }
    if (p >= len) return null;

    const c0 = expandedLine.charCodeAt(p);
    let markerLen = 0;
    let markerType = '';
    let isBullet = false;
    let isOrderedOne = false;

    if (c0 === 45 /* '-' */ || c0 === 42 /* '*' */ || c0 === 43 /* '+' */) {
        markerLen = 1;
        markerType = expandedLine[p];
        isBullet = true;
        p += 1;
    } else if (c0 >= 48 && c0 <= 57) {
        let dEnd = p + 1;
        const maxDigitsEnd = Math.min(len, p + 9);
        while (dEnd < maxDigitsEnd) {
            const dc = expandedLine.charCodeAt(dEnd);
            if (dc < 48 || dc > 57) break;
            dEnd += 1;
        }
        if (dEnd >= len) return null;
        const delimCode = expandedLine.charCodeAt(dEnd);
        if (delimCode !== 46 /* '.' */ && delimCode !== 41 /* ')' */) {
            return null;
        }
        const digitCount = dEnd - p;
        markerLen = digitCount + 1;
        markerType = delimCode === 46 ? '.' : ')';
        isOrderedOne = digitCount === 1 && c0 === 49 /* '1' */;
        p = dEnd + 1;
    } else {
        return null;
    }

    if (p < len && expandedLine.charCodeAt(p) !== 32) {
        return null;
    }

    let afterSpaces = p;
    while (afterSpaces < len && expandedLine.charCodeAt(afterSpaces) === 32) {
        afterSpaces += 1;
    }
    const postSpaces = afterSpaces - p;
    const isBlankAfter = afterSpaces === len;
    // CommonMark §5.2: if line is empty after marker or starts with >4 spaces (indented code in list),
    // content indent is base + pre + marker + 1; otherwise base + pre + marker + postSpaces.
    const effectivePost = (isBlankAfter || postSpaces >= 5) ? 1 : postSpaces;
    return {
        nextIndent: baseIndent + preSpaces + markerLen + effectivePost,
        afterSpacesPos: afterSpaces,
        preSpaces,
        markerLen,
        postSpaces,
        isBlankAfter,
        markerType,
        isBullet,
        isOrderedOne,
    };
}

function canListOpenerInterruptParagraph(op) {
    if (!op || op.preSpaces > 3 || op.isBlankAfter) return false;
    return op.isBullet || op.isOrderedOne;
}

function isThematicBreakAt(expandedText, startPos = 0) {
    const len = expandedText.length;
    let p = startPos;
    let spaces = 0;
    while (spaces < 3 && p < len && expandedText.charCodeAt(p) === 32) {
        spaces += 1;
        p += 1;
    }
    if (p >= len) return false;
    const markerCode = expandedText.charCodeAt(p);
    if (markerCode !== 45 /* '-' */ && markerCode !== 42 /* '*' */ && markerCode !== 95 /* '_' */) {
        return false;
    }
    let count = 0;
    while (p < len) {
        const c = expandedText.charCodeAt(p);
        if (c === markerCode) {
            count += 1;
        } else if (c !== 32) {
            return false;
        }
        p += 1;
    }
    return count >= 3;
}

function peelFixedBlockquoteLimit(expandedLine, maxDepth) {
    const len = expandedLine.length;
    let bqDepth = 0;
    let pos = 0;
    while (bqDepth < maxDepth && pos < len) {
        let spaces = 0;
        while (spaces < 3 && pos + spaces < len && expandedLine.charCodeAt(pos + spaces) === 32) {
            spaces += 1;
        }
        const gtPos = pos + spaces;
        if (gtPos >= len || expandedLine.charCodeAt(gtPos) !== 62 /* '>' */) {
            break;
        }
        bqDepth += 1;
        pos = gtPos + 1;
        if (pos < len && expandedLine.charCodeAt(pos) === 32) {
            pos += 1;
        }
    }
    return { bqDepth, pos };
}

const CM_HTML_TYPE1_OPEN_RE = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const CM_HTML_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const CM_HTML_TYPE6_OPEN_RE = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/>|$)/i;
const CM_HTML_TYPE7_TAIL_RE = /^<(?:[A-Za-z][A-Za-z0-9-]*(?:\s[^>\n]*)?\/?>|\/[A-Za-z][A-Za-z0-9-]*\s*>) *$/;

function detectHtmlBlockStart(subRest, allowType7 = false) {
    const len = subRest.length;
    let p = 0;
    while (p < 3 && p < len && subRest.charCodeAt(p) === 32) {
        p += 1;
    }
    if (p >= len || subRest.charCodeAt(p) !== 60 /* '<' */) {
        return { type: 0, openPos: -1 };
    }
    const tail = p === 0 ? subRest : subRest.slice(p);
    if (CM_HTML_TYPE1_OPEN_RE.test(tail)) return { type: 1, openPos: p };
    if (tail.startsWith('<!--')) return { type: 2, openPos: p };
    if (tail.startsWith('<?')) return { type: 3, openPos: p };
    // CommonMark §4.6 Condition 5 (`<![CDATA[`) is strictly case-sensitive.
    if (tail.startsWith('<![CDATA[')) return { type: 5, openPos: p };
    // CommonMark §4.6 Condition 4 (`<![A-Za-z]`) requires an ASCII letter after `<!` (never bare `<!` or `<!1>`).
    if (tail.length >= 3 && tail.charCodeAt(1) === 33 /* '!' */ && isAsciiAlphaCode(tail.charCodeAt(2))) {
        return { type: 4, openPos: p };
    }
    if (CM_HTML_TYPE6_OPEN_RE.test(tail)) return { type: 6, openPos: p };
    if (allowType7 && CM_HTML_TYPE7_TAIL_RE.test(tail)) return { type: 7, openPos: p };
    return { type: 0, openPos: -1 };
}

function doesHtmlBlockEndOnLine(type, lineText, minSearchPos = 0) {
    if (type === 1) {
        return CM_HTML_TYPE1_CLOSE_RE.test(minSearchPos > 0 ? lineText.slice(minSearchPos) : lineText);
    }
    if (type === 2) return lineText.indexOf('-->', minSearchPos) !== -1;
    if (type === 3) return lineText.indexOf('?>', minSearchPos) !== -1;
    if (type === 4) return lineText.indexOf('>', minSearchPos) !== -1;
    if (type === 5) return lineText.indexOf(']]>', minSearchPos) !== -1;
    return false;
}

function htmlBlockOpeningEndSearchOffset(type, openPos) {
    if (type === 5) return openPos + 9; // after `<![CDATA[`
    if (type === 2 || type === 3 || type === 4) return openPos + 2; // allows `<!-->` while preventing `<?>` self-overlap
    return openPos;
}

function advanceObsidianCommentOnLine(lineText, inObsComment) {
    if (!inObsComment && !lineText.includes('%%')) return false;
    if (!lineText.includes('`')) {
        let state = inObsComment;
        let p = 0;
        while (p < lineText.length) {
            const nextIdx = lineText.indexOf('%%', p);
            if (nextIdx === -1) break;
            if (!state && (countPrecedingBackslashes(lineText, nextIdx) % 2) === 1) {
                p = nextIdx + 1;
                continue;
            }
            state = !state;
            p = nextIdx + 2;
        }
        return state;
    }

    const runsByLen = new Map();
    const ptrByLen = new Map();
    let scanPos = 0;
    while (scanPos < lineText.length) {
        if (lineText.charCodeAt(scanPos) !== 96 /* '`' */) {
            scanPos += 1;
            continue;
        }
        let rEnd = scanPos + 1;
        while (rEnd < lineText.length && lineText.charCodeAt(rEnd) === 96) rEnd += 1;
        const rLen = rEnd - scanPos;
        let bucket = runsByLen.get(rLen);
        if (!bucket) {
            bucket = [];
            runsByLen.set(rLen, bucket);
        }
        bucket.push(scanPos);
        scanPos = rEnd;
    }

    let state = inObsComment;
    let p = 0;
    while (p < lineText.length) {
        if (state) {
            const closeIdx = lineText.indexOf('%%', p);
            if (closeIdx === -1) return true;
            state = false;
            p = closeIdx + 2;
            continue;
        }
        const ch = lineText[p];
        if (ch === '\\') {
            p += 2;
            continue;
        }
        if (ch === '%' && lineText[p + 1] === '%') {
            state = true;
            p += 2;
            continue;
        }
        if (ch === '`') {
            let openEnd = p + 1;
            while (openEnd < lineText.length && lineText.charCodeAt(openEnd) === 96) openEnd += 1;
            const runLen = openEnd - p;
            const bucket = runsByLen.get(runLen);
            let ptr = ptrByLen.get(runLen) ?? 0;
            while (bucket && ptr < bucket.length && bucket[ptr] < openEnd) ptr += 1;
            if (bucket && ptr < bucket.length) {
                const closeStart = bucket[ptr];
                ptrByLen.set(runLen, ptr + 1);
                p = closeStart + runLen;
            } else {
                if (bucket) ptrByLen.set(runLen, bucket.length);
                p = openEnd;
            }
            continue;
        }
        p += 1;
    }
    return state;
}

function collectNonFencedLines(markdownBody) {
    const lines = String(markdownBody ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    const listIndents = []; // Array<{ bqDepth: number, indent: number, markerType: string }>
    let prevBlank = true;
    let inParagraph = false;
    let paraBqDepth = 0;
    let inFence = false;
    let fenceCh = '';
    let fenceLen = 0;
    let fenceMinIndent = 0;
    let fenceBqDepth = 0;
    let htmlBlockType = 0;
    let htmlBlockBqDepth = 0;
    let htmlBlockMinIndent = 0;
    let inObsComment = false;

    for (const line of lines) {
        const expanded = expandCommonMarkTabs(line);

        if (inFence) {
            const limited = peelFixedBlockquoteLimit(expanded, fenceBqDepth);
            if (limited.bqDepth < fenceBqDepth) {
                // Dedenting out of an enclosing blockquote closes the fenced code block immediately.
                inFence = false;
                fenceCh = '';
                fenceLen = 0;
                fenceMinIndent = 0;
                fenceBqDepth = 0;
                while (listIndents.length > 0 && listIndents[listIndents.length - 1].bqDepth > limited.bqDepth) {
                    listIndents.pop();
                }
            } else {
                const restStart = limited.pos;
                let nonSpacePos = restStart;
                while (nonSpacePos < expanded.length && expanded.charCodeAt(nonSpacePos) === 32) {
                    nonSpacePos += 1;
                }
                const isBlankInFence = nonSpacePos === expanded.length;
                if (isBlankInFence) {
                    prevBlank = true;
                    inParagraph = false;
                    continue;
                }
                const leadingCols = nonSpacePos - restStart;
                if (leadingCols < fenceMinIndent) {
                    // CommonMark §5.2: dedenting below an enclosing list item's content indent
                    // immediately closes the fenced code block (fences have no lazy continuation).
                    const closedBq = fenceBqDepth;
                    inFence = false;
                    fenceCh = '';
                    fenceLen = 0;
                    fenceMinIndent = 0;
                    fenceBqDepth = 0;
                    while (
                        listIndents.length > 0
                        && listIndents[listIndents.length - 1].bqDepth === closedBq
                        && leadingCols < listIndents[listIndents.length - 1].indent
                    ) {
                        listIndents.pop();
                    }
                } else {
                    if (isFenceCloseAt(expanded, restStart + fenceMinIndent, fenceCh, fenceLen)) {
                        inFence = false;
                        fenceCh = '';
                        fenceLen = 0;
                        fenceMinIndent = 0;
                        fenceBqDepth = 0;
                    }
                    prevBlank = false;
                    inParagraph = false;
                    continue;
                }
            }
        }

        if (htmlBlockType !== 0) {
            const limitedHtml = peelFixedBlockquoteLimit(expanded, htmlBlockBqDepth);
            if (limitedHtml.bqDepth < htmlBlockBqDepth) {
                htmlBlockType = 0;
                htmlBlockBqDepth = 0;
                htmlBlockMinIndent = 0;
                while (listIndents.length > 0 && listIndents[listIndents.length - 1].bqDepth > limitedHtml.bqDepth) {
                    listIndents.pop();
                }
            } else {
                const restAtHtmlBq = limitedHtml.pos === 0 ? expanded : expanded.slice(limitedHtml.pos);
                const isBlankInHtml = CM_BLANK_LINE_RE.test(restAtHtmlBq);
                if (isBlankInHtml) {
                    if (htmlBlockType === 6 || htmlBlockType === 7) {
                        htmlBlockType = 0;
                        htmlBlockBqDepth = 0;
                        htmlBlockMinIndent = 0;
                    }
                    prevBlank = true;
                    inParagraph = false;
                    out.push(line);
                    continue;
                }
                const htmlLeadingCols = countLeadingIndentColumns(restAtHtmlBq);
                if (htmlLeadingCols < htmlBlockMinIndent) {
                    const closedHtmlBq = htmlBlockBqDepth;
                    htmlBlockType = 0;
                    htmlBlockBqDepth = 0;
                    htmlBlockMinIndent = 0;
                    while (
                        listIndents.length > 0
                        && listIndents[listIndents.length - 1].bqDepth === closedHtmlBq
                        && htmlLeadingCols < listIndents[listIndents.length - 1].indent
                    ) {
                        listIndents.pop();
                    }
                } else {
                    if (doesHtmlBlockEndOnLine(htmlBlockType, restAtHtmlBq, 0)) {
                        htmlBlockType = 0;
                        htmlBlockBqDepth = 0;
                        htmlBlockMinIndent = 0;
                    }
                    prevBlank = false;
                    inParagraph = false;
                    out.push(line);
                    continue;
                }
            }
        }

        if (inObsComment) {
            inObsComment = advanceObsidianCommentOnLine(expanded, true);
            prevBlank = false;
            out.push(line);
            continue;
        }

        const { bqDepth, rest, prefixEnd } = peelBlockquotePrefix(expanded, true);
        while (listIndents.length > 0 && listIndents[listIndents.length - 1].bqDepth > bqDepth) {
            listIndents.pop();
        }
        if (inParagraph && bqDepth > paraBqDepth) {
            inParagraph = false;
        }

        const isBlank = CM_BLANK_LINE_RE.test(rest);
        if (isBlank) {
            prevBlank = true;
            inParagraph = false;
            out.push(line);
            continue;
        }

        const leadingCols = countLeadingIndentColumns(rest);
        let poppedSiblingMarkerType = null;

        if (prevBlank) {
            while (
                listIndents.length > 0
                && listIndents[listIndents.length - 1].bqDepth === bqDepth
                && leadingCols < listIndents[listIndents.length - 1].indent
            ) {
                poppedSiblingMarkerType = listIndents.pop().markerType;
            }
        } else if (
            listIndents.length > 0
            && listIndents[listIndents.length - 1].bqDepth === bqDepth
            && leadingCols < listIndents[listIndents.length - 1].indent
        ) {
            const topLevelOp = matchCommonMarkListOpenerAt(rest, 0);
            let matchingOpenMarker = false;
            if (topLevelOp && (!inParagraph || bqDepth === paraBqDepth)) {
                for (let k = listIndents.length - 1; k >= 0; k--) {
                    const item = listIndents[k];
                    if (item.bqDepth !== bqDepth || leadingCols >= item.indent) break;
                    if (item.markerType === topLevelOp.markerType) {
                        matchingOpenMarker = true;
                        break;
                    }
                }
            }
            const interruptsFromOutside = isInterruptingSingleLineBlock(rest)
                || (topLevelOp !== null && (!inParagraph || canListOpenerInterruptParagraph(topLevelOp) || matchingOpenMarker));
            if (interruptsFromOutside) {
                while (
                    listIndents.length > 0
                    && listIndents[listIndents.length - 1].bqDepth === bqDepth
                    && leadingCols < listIndents[listIndents.length - 1].indent
                ) {
                    poppedSiblingMarkerType = listIndents.pop().markerType;
                }
            }
        }

        const topList = (listIndents.length > 0 && listIndents[listIndents.length - 1].bqDepth === bqDepth)
            ? listIndents[listIndents.length - 1]
            : null;
        const activeListIndent = topList ? topList.indent : 0;
        const candidateMinIndent = leadingCols >= activeListIndent ? activeListIndent : 0;
        const subRest = candidateMinIndent > 0 ? rest.slice(candidateMinIndent) : rest;

        // CommonMark §4.3: Setext heading underline closes an open paragraph at the same container depth.
        if (
            inParagraph
            && bqDepth === paraBqDepth
            && leadingCols >= activeListIndent
            && CM_SETEXT_UNDERLINE_RE.test(subRest)
        ) {
            inParagraph = false;
            prevBlank = false;
            out.push(line);
            continue;
        }

        const open = parseFenceOpenAt(rest, candidateMinIndent);
        if (open) {
            while (
                listIndents.length > 0
                && listIndents[listIndents.length - 1].bqDepth === bqDepth
                && candidateMinIndent < listIndents[listIndents.length - 1].indent
            ) {
                listIndents.pop();
            }
            inFence = true;
            fenceCh = open.ch;
            fenceLen = open.len;
            fenceMinIndent = candidateMinIndent;
            fenceBqDepth = bqDepth;
            inParagraph = false;
            prevBlank = false;
            out.push('');
            continue;
        }

        const htmlStart = detectHtmlBlockStart(subRest, !inParagraph);
        if (htmlStart.type !== 0) {
            inParagraph = false;
            prevBlank = false;
            const minEndPos = htmlBlockOpeningEndSearchOffset(htmlStart.type, htmlStart.openPos);
            if (!(htmlStart.type <= 5 && doesHtmlBlockEndOnLine(htmlStart.type, subRest, minEndPos))) {
                htmlBlockType = htmlStart.type;
                htmlBlockBqDepth = bqDepth;
                htmlBlockMinIndent = candidateMinIndent;
            }
            out.push(line);
            continue;
        }

        if (isThematicBreakAt(rest, candidateMinIndent) || CM_ATX_HEADING_RE.test(subRest)) {
            inParagraph = false;
            prevBlank = false;
            inObsComment = advanceObsidianCommentOnLine(subRest, false);
            out.push(line);
            continue;
        }

        const firstOp = matchCommonMarkListOpenerAt(rest, candidateMinIndent);
        const canOpenList = firstOp !== null && (
            !inParagraph
            || canListOpenerInterruptParagraph(firstOp)
            || (poppedSiblingMarkerType !== null && bqDepth === paraBqDepth && firstOp.markerType === poppedSiblingMarkerType)
        );

        if (canOpenList) {
            listIndents.push({
                bqDepth,
                indent: firstOp.nextIndent,
                markerType: firstOp.markerType,
            });
            let cursorIndent = firstOp.nextIndent;
            let lastOp = firstOp;
            let openedSameLineFence = false;

            if (!firstOp.isBlankAfter && firstOp.postSpaces < 5) {
                while (true) {
                    const nestedFence = parseFenceOpenAt(rest, cursorIndent);
                    if (nestedFence) {
                        inFence = true;
                        fenceCh = nestedFence.ch;
                        fenceLen = nestedFence.len;
                        fenceMinIndent = cursorIndent;
                        fenceBqDepth = bqDepth;
                        inParagraph = false;
                        prevBlank = false;
                        openedSameLineFence = true;
                        out.push('');
                        break;
                    }
                    const nextOp = matchCommonMarkListOpenerAt(rest, cursorIndent);
                    if (!nextOp) break;
                    listIndents.push({
                        bqDepth,
                        indent: nextOp.nextIndent,
                        markerType: nextOp.markerType,
                    });
                    cursorIndent = nextOp.nextIndent;
                    lastOp = nextOp;
                    if (nextOp.isBlankAfter || nextOp.postSpaces >= 5) break;
                }
            }

            if (openedSameLineFence) {
                continue;
            }

            if (lastOp.isBlankAfter || lastOp.postSpaces >= 5) {
                inParagraph = false;
            } else {
                const afterMarkers = cursorIndent < rest.length ? rest.slice(cursorIndent) : '';
                const listHtmlStart = detectHtmlBlockStart(afterMarkers, true);
                if (listHtmlStart.type !== 0) {
                    inParagraph = false;
                    const minEndPos = htmlBlockOpeningEndSearchOffset(listHtmlStart.type, listHtmlStart.openPos);
                    if (!(listHtmlStart.type <= 5 && doesHtmlBlockEndOnLine(listHtmlStart.type, afterMarkers, minEndPos))) {
                        htmlBlockType = listHtmlStart.type;
                        htmlBlockBqDepth = bqDepth;
                        htmlBlockMinIndent = cursorIndent;
                    }
                } else if (isThematicBreakAt(rest, cursorIndent) || CM_ATX_HEADING_RE.test(afterMarkers)) {
                    inParagraph = false;
                    inObsComment = advanceObsidianCommentOnLine(afterMarkers, false);
                } else {
                    inParagraph = true;
                    paraBqDepth = bqDepth;
                    inObsComment = advanceObsidianCommentOnLine(afterMarkers, false);
                }
            }
            prevBlank = false;
            out.push(line);
            continue;
        }

        if (!inParagraph) {
            if (leadingCols - candidateMinIndent < 4) {
                inParagraph = true;
                paraBqDepth = bqDepth;
            }
        }

        inObsComment = advanceObsidianCommentOnLine(subRest, false);
        void prefixEnd;
        prevBlank = false;
        out.push(line);
    }
    return out;
}

function countPrecedingBackslashes(str, pos) {
    let count = 0;
    let k = pos - 1;
    while (k >= 0 && str[k] === '\\') {
        count += 1;
        k -= 1;
    }
    return count;
}

const HTML5_ASCII_NAMED_ENTITIES = Object.freeze({
    amp: '&',
    AMP: '&',
    lt: '<',
    LT: '<',
    gt: '>',
    GT: '>',
    quot: '"',
    QUOT: '"',
    apos: "'",
    percnt: '%',
    lowbar: '_',
    UnderBar: '_',
    hyphen: '-',
    dash: '-',
    sol: '/',
    bsol: '\\',
    period: '.',
    colon: ':',
    Colon: '::',
    semi: ';',
    commat: '@',
    num: '#',
    quest: '?',
    excl: '!',
    equals: '=',
    plus: '+',
    ast: '*',
    midast: '*',
    dollar: '$',
    lpar: '(',
    rpar: ')',
    lsqb: '[',
    lbrack: '[',
    rsqb: ']',
    rbrack: ']',
    lcub: '{',
    lbrace: '{',
    rcub: '}',
    rbrace: '}',
    vert: '|',
    verbar: '|',
    VerticalLine: '|',
    Hat: '^',
    grave: '`',
    DiacriticalGrave: '`',
    tilde: '~',
    DiacriticalTilde: '~',
    comma: ',',
    Tab: '\t',
    NewLine: '\n',
    nbsp: '\u00a0',
    NBSP: '\u00a0',
    NonBreakingSpace: '\u00a0',
    fjlig: 'fj',
});

const CM_HTML_ENTITY_ONLY_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;
const CM_ENTITY_OR_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;

function resolveDecodedHtmlEntity(fullMatch, decDigits, hexDigits, namedEntity) {
    if (decDigits !== undefined) {
        const cp = Number.parseInt(decDigits, 10);
        return (cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff))
            ? String.fromCodePoint(cp)
            : '\uFFFD';
    }
    if (hexDigits !== undefined) {
        const cp = Number.parseInt(hexDigits, 16);
        return (cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff))
            ? String.fromCodePoint(cp)
            : '\uFFFD';
    }
    if (namedEntity !== undefined && Object.prototype.hasOwnProperty.call(HTML5_ASCII_NAMED_ENTITIES, namedEntity)) {
        return HTML5_ASCII_NAMED_ENTITIES[namedEntity];
    }
    return fullMatch;
}

function decodeCommonMarkHtmlEntities(raw) {
    const str = String(raw ?? '');
    if (!str.includes('&')) return str;
    return str.replace(CM_HTML_ENTITY_ONLY_RE, resolveDecodedHtmlEntity);
}

function decodeCommonMarkEntitiesAndEscapes(raw) {
    const str = String(raw ?? '');
    if (!str.includes('&') && !str.includes('\\')) return str;
    return str.replace(CM_ENTITY_OR_ESCAPE_RE, (fullMatch, escapedPunct, decDigits, hexDigits, namedEntity) => {
        if (escapedPunct !== undefined) return escapedPunct;
        return resolveDecodedHtmlEntity(fullMatch, decDigits, hexDigits, namedEntity);
    });
}

function skipCommonMarkLinkWs(text, startPos) {
    let p = startPos;
    let sawNewline = false;
    while (p < text.length) {
        const ch = text[p];
        if (ch === ' ' || ch === '\t') {
            p += 1;
            continue;
        }
        if (ch === '\n') {
            if (sawNewline) return -1;
            sawNewline = true;
            p += 1;
            continue;
        }
        break;
    }
    return p;
}

function scanCommonMarkDestination(text, startPos, memo = null) {
    if (startPos >= text.length) return null;
    if (text[startPos] === '<') {
        let p = startPos + 1;
        while (p < text.length) {
            const ch = text[p];
            if (ch === '\\' && p + 1 < text.length) {
                if (text[p + 1] === '\n' || text[p + 1] === '\r') return null;
                p += 2;
                continue;
            }
            if (ch === '<' || ch === '\n' || ch === '\r') return null;
            if (ch === '>') {
                return {
                    rawDest: decodeCommonMarkEntitiesAndEscapes(text.slice(startPos + 1, p).trim()),
                    nextIdx: p + 1,
                };
            }
            p += 1;
        }
        return null;
    }

    let p = startPos;
    let parenDepth = 0;
    if (memo && memo.parenOvPos > startPos && memo.parenOvStart !== -1 && memo.parenOvStart <= startPos) {
        let cur = memo.parenOvStart;
        let depth = memo.parenOvDepth;
        while (cur < startPos) {
            const ch = text[cur];
            if (ch === '\\' && cur + 1 < text.length) {
                cur += 2;
                continue;
            }
            if (ch === '(') {
                depth -= 1;
            }
            cur += 1;
        }
        memo.parenOvStart = startPos;
        memo.parenOvDepth = depth;
        if (depth > 32) {
            return null;
        }
        p = memo.parenOvPos;
        parenDepth = depth;
    }

    let sawCloseParen = false;
    while (p < text.length) {
        const ch = text[p];
        if (ch === '\\' && p + 1 < text.length) {
            if (text[p + 1] === '\n' || text[p + 1] === '\r') break;
            p += 2;
            continue;
        }
        if (ch === '(') {
            parenDepth += 1;
            if (parenDepth > 32) {
                if (memo && !sawCloseParen) {
                    memo.parenOvStart = startPos;
                    memo.parenOvPos = p + 1;
                    memo.parenOvDepth = parenDepth;
                }
                return null;
            }
            p += 1;
            continue;
        }
        if (ch === ')') {
            if (parenDepth === 0) break;
            sawCloseParen = true;
            parenDepth -= 1;
            p += 1;
            continue;
        }
        if (ch <= ' ' || ch === '\x7f') break;
        p += 1;
    }
    if (parenDepth !== 0 || p === startPos) return null;
    return {
        rawDest: decodeCommonMarkEntitiesAndEscapes(text.slice(startPos, p).trim()),
        nextIdx: p,
    };
}

function scanCommonMarkLinkTitle(text, startPos, memo = null) {
    if (startPos >= text.length) return -1;
    const openQuote = text[startPos];
    if (openQuote !== '"' && openQuote !== "'" && openQuote !== '(') return -1;
    if (memo) {
        if (openQuote === '"' && memo.noMoreDoubleQuoteFrom !== -1 && startPos >= memo.noMoreDoubleQuoteFrom) {
            return -1;
        }
        if (openQuote === "'" && memo.noMoreSingleQuoteFrom !== -1 && startPos >= memo.noMoreSingleQuoteFrom) {
            return -1;
        }
    }
    const closeQuote = openQuote === '(' ? ')' : openQuote;
    let q = startPos + 1;
    while (q < text.length) {
        const ch = text[q];
        if (ch === '\\' && q + 1 < text.length) {
            q += 2;
            continue;
        }
        if (openQuote === '(' && ch === '(') return -1;
        if (ch === '\n') {
            let look = q + 1;
            while (look < text.length && (text[look] === ' ' || text[look] === '\t')) {
                look += 1;
            }
            if (look >= text.length || text[look] === '\n') return -1;
        }
        if (ch === closeQuote) return q + 1;
        q += 1;
    }
    if (memo && q >= text.length) {
        if (openQuote === '"' && (memo.noMoreDoubleQuoteFrom === -1 || startPos < memo.noMoreDoubleQuoteFrom)) {
            memo.noMoreDoubleQuoteFrom = startPos;
        } else if (openQuote === "'" && (memo.noMoreSingleQuoteFrom === -1 || startPos < memo.noMoreSingleQuoteFrom)) {
            memo.noMoreSingleQuoteFrom = startPos;
        }
    }
    return -1;
}

function createLinkTailMemo() {
    return {
        noMoreDoubleQuoteFrom: -1,
        noMoreSingleQuoteFrom: -1,
        noMoreCloseParen: false,
        nextCloseParenIdx: -1,
        parenOvStart: -1,
        parenOvPos: -1,
        parenOvDepth: 0,
    };
}

function parseInlineLinkTail(text, openParenIdx, memo = null) {
    if (openParenIdx >= text.length || text[openParenIdx] !== '(') return null;
    if (memo) {
        if (memo.noMoreCloseParen) return null;
        if (memo.nextCloseParenIdx <= openParenIdx) {
            memo.nextCloseParenIdx = text.indexOf(')', openParenIdx + 1);
            if (memo.nextCloseParenIdx === -1) {
                memo.noMoreCloseParen = true;
                return null;
            }
        }
    }
    const afterOpenWs = skipCommonMarkLinkWs(text, openParenIdx + 1);
    if (afterOpenWs === -1 || afterOpenWs >= text.length) return null;
    if (text[afterOpenWs] === ')') {
        return { rawDest: '', endIdx: afterOpenWs + 1 };
    }

    const destRes = scanCommonMarkDestination(text, afterOpenWs, memo);
    if (!destRes) return null;
    const posAfterDest = destRes.nextIdx;
    if (posAfterDest >= text.length) return null;
    if (text[posAfterDest] === ')') {
        return { rawDest: destRes.rawDest, endIdx: posAfterDest + 1 };
    }

    const afterDestWs = skipCommonMarkLinkWs(text, posAfterDest);
    if (afterDestWs === -1 || afterDestWs === posAfterDest || afterDestWs >= text.length) {
        return null;
    }
    if (text[afterDestWs] === ')') {
        return { rawDest: destRes.rawDest, endIdx: afterDestWs + 1 };
    }

    const afterTitle = scanCommonMarkLinkTitle(text, afterDestWs, memo);
    if (afterTitle === -1) return null;
    const beforeClose = skipCommonMarkLinkWs(text, afterTitle);
    if (beforeClose === -1 || beforeClose >= text.length || text[beforeClose] !== ')') {
        return null;
    }
    return { rawDest: destRes.rawDest, endIdx: beforeClose + 1 };
}

function isAsciiAlphaCode(c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isUriSchemeCharCode(c) {
    return isAsciiAlphaCode(c)
        || (c >= 48 && c <= 57)
        || c === 43 /* '+' */
        || c === 45 /* '-' */
        || c === 46 /* '.' */;
}

function scanAngleAutolinkEnd(text, openAngleIdx) {
    if (text.charCodeAt(openAngleIdx) !== 60 /* '<' */) return -1;
    let p = openAngleIdx + 1;
    if (p >= text.length || !isAsciiAlphaCode(text.charCodeAt(p))) return -1;
    const schemeStart = p;
    p += 1;
    while (p < text.length && isUriSchemeCharCode(text.charCodeAt(p)) && (p - schemeStart) < 32) {
        p += 1;
    }
    if (p >= text.length || text.charCodeAt(p) !== 58 /* ':' */) return -1;
    p += 1;
    while (p < text.length) {
        const chCode = text.charCodeAt(p);
        if (chCode === 62 /* '>' */) return p + 1;
        if (chCode <= 32 || chCode === 60 /* '<' */ || chCode === 127) return -1;
        p += 1;
    }
    return -1;
}

function stripInlineCodeInParagraph(para, maskChar = ' ', commonMarkInlinePrecedence = true) {
    if (!para.includes('`')) return para;

    // Pre-index all maximal backtick runs once in O(L) so closing-backtick lookup is O(1) amortized
    // even across hundreds of distinct unmatched backtick run lengths.
    const runsByLen = new Map();
    const ptrByLen = new Map();
    let scanPos = 0;
    while (scanPos < para.length) {
        if (para.charCodeAt(scanPos) !== 96 /* '`' */) {
            scanPos += 1;
            continue;
        }
        let rEnd = scanPos + 1;
        while (rEnd < para.length && para.charCodeAt(rEnd) === 96) rEnd += 1;
        const rLen = rEnd - scanPos;
        let bucket = runsByLen.get(rLen);
        if (!bucket) {
            bucket = [];
            runsByLen.set(rLen, bucket);
        }
        bucket.push(scanPos);
        scanPos = rEnd;
    }
    if (runsByLen.size === 0) return para;

    const linkTailMemo = createLinkTailMemo();
    const parts = [];
    let noMoreHtmlComment = false;
    let noMoreObsComment = false;
    let nextNlPos = -2;
    let lastCopy = 0;
    let openBrackets = 0;
    let idx = 0;

    while (idx < para.length) {
        const ch = para[idx];
        if (ch === '\\') {
            idx += 2;
            continue;
        }
        if (commonMarkInlinePrecedence) {
            if (ch === '<') {
                if (!noMoreHtmlComment && para.startsWith('<!--', idx)) {
                    const closeComment = para.indexOf('-->', idx + 4);
                    if (closeComment !== -1) {
                        idx = closeComment + 3;
                        continue;
                    }
                    noMoreHtmlComment = true;
                }
                const autoEnd = scanAngleAutolinkEnd(para, idx);
                if (autoEnd !== -1) {
                    idx = autoEnd;
                    continue;
                }
                idx += 1;
                continue;
            }
            if (ch === '%' && para[idx + 1] === '%') {
                if (!noMoreObsComment) {
                    const closeObsComment = para.indexOf('%%', idx + 2);
                    if (closeObsComment !== -1) {
                        idx = closeObsComment + 2;
                        continue;
                    }
                    noMoreObsComment = true;
                }
                idx += 2;
                continue;
            }
            if (ch === '[') {
                openBrackets += 1;
                idx += 1;
                continue;
            }
            if (ch === ']' && openBrackets > 0) {
                openBrackets -= 1;
                if (para[idx + 1] === '(') {
                    const linkTail = parseInlineLinkTail(para, idx + 1, linkTailMemo);
                    if (linkTail) {
                        idx = linkTail.endIdx;
                        continue;
                    }
                }
                idx += 1;
                continue;
            }
        }
        if (ch !== '`') {
            idx += 1;
            continue;
        }

        let openEnd = idx + 1;
        while (openEnd < para.length && para.charCodeAt(openEnd) === 96) openEnd += 1;
        const runLen = openEnd - idx;

        const bucket = runsByLen.get(runLen);
        let ptr = ptrByLen.get(runLen) ?? 0;
        while (bucket && ptr < bucket.length && bucket[ptr] < openEnd) {
            ptr += 1;
        }

        if (bucket && ptr < bucket.length) {
            const closeStart = bucket[ptr];
            const closeEnd = closeStart + runLen;
            ptrByLen.set(runLen, ptr + 1);
            if (nextNlPos === -2 || (nextNlPos !== -1 && nextNlPos < idx)) {
                nextNlPos = para.indexOf('\n', idx);
            }
            parts.push(para.slice(lastCopy, idx));
            if (nextNlPos === -1 || nextNlPos >= closeEnd) {
                parts.push(maskChar.repeat(closeEnd - idx));
            } else {
                parts.push(para.slice(idx, closeEnd).replace(/[^\n]/g, maskChar));
            }
            lastCopy = closeEnd;
            idx = closeEnd;
        } else {
            if (bucket) ptrByLen.set(runLen, bucket.length);
            idx = openEnd;
        }
    }

    if (lastCopy === 0) return para;
    parts.push(para.slice(lastCopy));
    return parts.join('');
}

function stripInlineCodeIntersection(para, maskChar = ' ') {
    if (!para.includes('`')) return para;
    const cmMasked = stripInlineCodeInParagraph(para, maskChar, true);
    const rawMasked = stripInlineCodeInParagraph(para, maskChar, false);
    if (cmMasked === rawMasked) return cmMasked;
    const out = new Array(para.length);
    for (let i = 0; i < para.length; i++) {
        const origCh = para[i];
        if (origCh !== '\n' && cmMasked[i] === maskChar && rawMasked[i] === maskChar) {
            out[i] = maskChar;
        } else {
            out[i] = origCh;
        }
    }
    return out.join('');
}

const CM_BLANK_LINE_RE = /^ *$/;
const CM_ATX_HEADING_RE = /^ {0,3}#{1,6}(?: +|$)/;
const CM_SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+) *$/;
const CM_STANDALONE_BOLD_HEADING_RE = /^ {0,3}\*\*[^*\n]{2,70}\*\*:? *$/;
const CM_CONTAINER_FENCE_CLOSE_RE = /^ *(?:`{3,}[^`\n]*|~{3,} *)$/;
const CM_REF_DEF_START_RE = /^ {0,3}\[(?:\\.|[^\[\]]){1,999}\]:( *.*)$/;
const GFM_TABLE_DELIM_RE = /^ {0,3}\|?(?: *:?-+:? *\|)+ *:?-+:? *\|? *$|^ {0,3}\| *:?-+:? *\| *$/;

function peelBlockquotePrefix(line, alreadyExpanded = false) {
    const expanded = alreadyExpanded ? line : expandCommonMarkTabs(line);
    const len = expanded.length;
    let bqDepth = 0;
    let pos = 0;
    while (pos < len) {
        let spaces = 0;
        while (spaces < 3 && pos + spaces < len && expanded.charCodeAt(pos + spaces) === 32) {
            spaces += 1;
        }
        const gtPos = pos + spaces;
        if (gtPos >= len || expanded.charCodeAt(gtPos) !== 62 /* '>' */) {
            break;
        }
        bqDepth += 1;
        pos = gtPos + 1;
        if (pos < len && expanded.charCodeAt(pos) === 32) {
            pos += 1;
        }
    }
    return {
        bqDepth,
        rest: pos === 0 ? expanded : expanded.slice(pos),
        prefixEnd: pos,
    };
}

function hasUnescapedPipe(text) {
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '|' && (countPrecedingBackslashes(text, i) % 2 === 0)) {
            return true;
        }
    }
    return false;
}

function countLeadingIndentColumns(text) {
    let cols = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === ' ') cols += 1;
        else if (ch === '\t') cols += 4 - (cols % 4);
        else break;
    }
    return cols;
}

function maskInlineCodeInTableRow(line, maskChar) {
    if (!line.includes('`')) return line;
    const cells = [];
    let start = 0;
    for (let i = 0; i < line.length; i++) {
        if (line[i] === '|' && (countPrecedingBackslashes(line, i) % 2 === 0)) {
            cells.push(stripInlineCodeIntersection(line.slice(start, i), maskChar));
            start = i + 1;
        }
    }
    cells.push(stripInlineCodeIntersection(line.slice(start), maskChar));
    return cells.join('|');
}

function isInterruptingSingleLineBlock(rest) {
    return (
        isThematicBreakAt(rest, 0)
        || CM_ATX_HEADING_RE.test(rest)
        || detectHtmlBlockStart(rest, false).type !== 0
        || parseFenceOpenAt(rest, 0) !== null
        || CM_CONTAINER_FENCE_CLOSE_RE.test(rest)
    );
}

function maskFencedAndInlineCode(markdownBody, maskChar = ' ') {
    const lines = collectNonFencedLines(markdownBody);
    const nonFenced = lines.join('\n');
    if (!nonFenced.includes('`')) return nonFenced;

    const peeled = lines.map(l => peelBlockquotePrefix(l));
    const isTableRow = new Array(lines.length).fill(false);
    if (nonFenced.includes('|')) {
        for (let i = 0; i < lines.length; i++) {
            if (isTableRow[i]) continue;
            const { bqDepth, rest } = peeled[i];
            if (
                !CM_BLANK_LINE_RE.test(rest)
                && !GFM_TABLE_DELIM_RE.test(rest)
                && hasUnescapedPipe(rest)
                && i + 1 < lines.length
                && peeled[i + 1].bqDepth === bqDepth
                && GFM_TABLE_DELIM_RE.test(peeled[i + 1].rest)
            ) {
                isTableRow[i] = true;
                isTableRow[i + 1] = true;
                continue;
            }
            if (
                i > 0
                && isTableRow[i - 1]
                && peeled[i - 1].bqDepth === bqDepth
                && !CM_BLANK_LINE_RE.test(rest)
                && hasUnescapedPipe(rest)
            ) {
                isTableRow[i] = true;
            }
        }
    }

    const paraMaskCache = new Map();
    const maskChunkCached = (chunk) => {
        if (!chunk.includes('`')) return chunk;
        let cached = paraMaskCache.get(chunk);
        if (cached === undefined) {
            cached = stripInlineCodeIntersection(chunk, maskChar);
            paraMaskCache.set(chunk, cached);
        }
        return cached;
    };

    const outLines = [];
    let paraLines = [];
    let currentBqDepth = 0;
    let inIndentedCode = false;
    let inListContext = false;
    let pendingMultilineRefDef = false;
    let justFinishedRefDefDest = false;
    let inRefDefTitle = false;

    const flushPara = () => {
        if (paraLines.length === 0) {
            inIndentedCode = false;
            pendingMultilineRefDef = false;
            inRefDefTitle = false;
            return;
        }
        const masked = maskChunkCached(paraLines.join('\n'));
        outLines.push(...masked.split('\n'));
        paraLines = [];
        inIndentedCode = false;
        pendingMultilineRefDef = false;
        inRefDefTitle = false;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const { bqDepth, rest } = peeled[i];

        if (paraLines.length > 0 && bqDepth > currentBqDepth) {
            flushPara();
            inListContext = false;
            justFinishedRefDefDest = false;
        } else if (paraLines.length > 0 && bqDepth < currentBqDepth && inIndentedCode) {
            flushPara();
            inListContext = false;
            justFinishedRefDefDest = false;
        }

        if (CM_BLANK_LINE_RE.test(rest)) {
            flushPara();
            inListContext = false;
            justFinishedRefDefDest = false;
            outLines.push(line);
            continue;
        }

        if (isTableRow[i]) {
            flushPara();
            inListContext = false;
            justFinishedRefDefDest = false;
            outLines.push(maskInlineCodeInTableRow(line, maskChar));
            continue;
        }

        if (
            paraLines.length > 0
            && !inIndentedCode
            && bqDepth === currentBqDepth
            && CM_SETEXT_UNDERLINE_RE.test(rest)
        ) {
            paraLines.push(line);
            flushPara();
            inListContext = false;
            justFinishedRefDefDest = false;
            continue;
        }

        if (
            isInterruptingSingleLineBlock(rest)
            || (paraLines.length === 0 && (CM_STANDALONE_BOLD_HEADING_RE.test(rest) || detectHtmlBlockStart(rest, true).type === 7))
        ) {
            flushPara();
            inListContext = false;
            justFinishedRefDefDest = false;
            outLines.push(maskChunkCached(line));
            continue;
        }

        const listOp = matchCommonMarkListOpenerAt(rest, 0);
        if (
            listOp
            && (paraLines.length === 0 || inIndentedCode || inListContext || canListOpenerInterruptParagraph(listOp))
        ) {
            flushPara();
            inListContext = true;
            justFinishedRefDefDest = false;
            if (listOp.isBlankAfter) {
                outLines.push(line);
                continue;
            }
            const afterList = rest.slice(listOp.afterSpacesPos);
            if (
                /^ {0,3}>/.test(afterList)
                || isInterruptingSingleLineBlock(afterList)
                || CM_STANDALONE_BOLD_HEADING_RE.test(afterList)
            ) {
                outLines.push(maskChunkCached(line));
                continue;
            }
            currentBqDepth = bqDepth;
            inIndentedCode = listOp.postSpaces >= 5;
            paraLines.push(line);
            continue;
        }

        if (pendingMultilineRefDef) {
            paraLines.push(line);
            flushPara();
            justFinishedRefDefDest = true;
            continue;
        }

        if (justFinishedRefDefDest && /^ *["'(]/.test(rest)) {
            justFinishedRefDefDest = false;
            inRefDefTitle = true;
            currentBqDepth = bqDepth;
            paraLines.push(line);
            continue;
        }
        justFinishedRefDefDest = false;

        if (inRefDefTitle && CM_REF_DEF_START_RE.test(rest)) {
            flushPara();
        }

        const leadingCols = countLeadingIndentColumns(rest);
        if (paraLines.length === 0 && leadingCols >= 4) {
            currentBqDepth = bqDepth;
            inIndentedCode = true;
            paraLines.push(line);
            continue;
        }
        if (inIndentedCode && leadingCols < 4) {
            flushPara();
        }

        if (paraLines.length === 0) {
            const refMatch = rest.match(CM_REF_DEF_START_RE);
            if (refMatch) {
                const afterColon = (refMatch[1] ?? '').trim();
                if (afterColon) {
                    outLines.push(maskChunkCached(line));
                    justFinishedRefDefDest = true;
                } else {
                    currentBqDepth = bqDepth;
                    pendingMultilineRefDef = true;
                    paraLines.push(line);
                }
                continue;
            }
        }

        if (paraLines.length === 0) {
            currentBqDepth = bqDepth;
        }
        paraLines.push(line);
    }

    flushPara();
    const blockSplitMasked = outLines.join('\n');

    // Conservative character-by-character intersection against blank-line-chunked inline masking:
    // a character is treated as inert inline code ONLY when BOTH CommonMark leaf-block splitting
    // AND blank-line paragraph chunking agree it is inside a matched inline code span.
    const blankParts = nonFenced.split(/(\n[ \t]*\n)/);
    for (let p = 0; p < blankParts.length; p += 2) {
        blankParts[p] = maskChunkCached(blankParts[p]);
    }
    const blankChunkMasked = blankParts.join('');
    if (blockSplitMasked === blankChunkMasked) {
        return blockSplitMasked;
    }

    const combined = new Array(nonFenced.length);
    for (let k = 0; k < nonFenced.length; k++) {
        const origCh = nonFenced[k];
        if (origCh !== '\n' && blockSplitMasked[k] === maskChar && blankChunkMasked[k] === maskChar) {
            combined[k] = maskChar;
        } else {
            combined[k] = origCh;
        }
    }
    return combined.join('');
}

function stripFencedAndInlineCode(markdownBody) {
    return maskFencedAndInlineCode(markdownBody, ' ');
}

const MD_REF_LINK_DEF_SCAN_RE = /^[ \t]{0,3}(?:(?:>[ \t]*)|(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[((?:\\[\s\S]|[^\[\]]){1,999})\]:[ \t]*(?:\n[ \t]*(?:>[ \t]*)*)?/gm;
const OBSIDIAN_ACTION_HOSTS = new Set([
    'open',
    'new',
    'daily',
    'search',
    'choose-vault',
    'hook-get-address',
    'adv-uri',
    'advanced-uri',
]);

function findNextLineBreakPos(text, fromIdx) {
    for (let k = fromIdx; k < text.length; k++) {
        const c = text.charCodeAt(k);
        if (c === 10 /* '\n' */ || c === 13 /* '\r' */) return k;
    }
    return text.length;
}

/**
 * Linear O(L) scanner for `![[...]]` (`embedsOnly: true`) and plain `[[...]]` (`embedsOnly: false`),
 * eliminating catastrophic O(L²) regex backtracking on unclosed `"[[a|".repeat(N)` lines.
 */
function scanDoubleBracketWikilinkInners(nonCodeText, { embedsOnly = false } = {}) {
    const text = String(nonCodeText ?? '');
    const out = [];
    if (!text.includes(']]')) return out;
    const needle = embedsOnly ? '![[' : '[[';
    if (!text.includes(needle)) return out;

    const len = text.length;
    const openOffset = embedsOnly ? 3 : 2;
    let cachedNlIdx = -1;
    let cachedCloseIdx = -2; // -2 = uninitialized, -1 = none left in text
    let pos = 0;

    while (pos < len) {
        const found = text.indexOf(needle, pos);
        if (found === -1) break;
        if (!embedsOnly && found > 0 && text.charCodeAt(found - 1) === 33 /* '!' */) {
            pos = found + 2;
            continue;
        }

        const innerStart = found + openOffset;
        let p = innerStart;
        let hitPipe = -1;
        let matchedEnd = -1;
        let nextPos = found + openOffset;

        while (p < len) {
            const c = text.charCodeAt(p);
            if (c === 10 /* '\n' */ || c === 13 /* '\r' */) {
                nextPos = p + 1;
                break;
            }
            if (c === 124 /* '|' */) {
                if (p > innerStart) {
                    hitPipe = p;
                } else {
                    nextPos = p + 1;
                }
                break;
            }
            if (c === 93 /* ']' */) {
                if (p > innerStart && p + 1 < len && text.charCodeAt(p + 1) === 93) {
                    matchedEnd = p;
                } else {
                    nextPos = p + 1;
                }
                break;
            }
            if (c === 91 /* '[' */) {
                if (p + 1 < len && text.charCodeAt(p + 1) === 91) {
                    nextPos = (embedsOnly && p > 0 && text.charCodeAt(p - 1) === 33) ? p - 1 : p;
                    break;
                }
                p += 1;
                continue;
            }
            p += 1;
        }

        if (matchedEnd !== -1) {
            out.push(text.slice(innerStart, matchedEnd));
            pos = matchedEnd + 2;
            continue;
        }

        if (hitPipe !== -1) {
            if (cachedNlIdx < hitPipe) {
                cachedNlIdx = findNextLineBreakPos(text, hitPipe + 1);
            }
            if (cachedCloseIdx !== -1 && cachedCloseIdx <= hitPipe) {
                cachedCloseIdx = text.indexOf(']]', hitPipe + 1);
            }
            if (cachedCloseIdx === -1) {
                break;
            }
            if (cachedCloseIdx < cachedNlIdx) {
                out.push(text.slice(innerStart, cachedCloseIdx));
                pos = cachedCloseIdx + 2;
                continue;
            }
            // No `]]` exists anywhere before the end of this line — skip the entire remainder of the line in O(1)!
            pos = cachedNlIdx + 1;
            continue;
        }

        if (p >= len) break;
        pos = nextPos;
    }

    return out;
}

function collectObsidianEmbeds(nonCodeText, planSourceDir = '') {
    const embeds = [];
    const normSet = new Set();
    for (const rawCaptured of scanDoubleBracketWikilinkInners(nonCodeText, { embedsOnly: true })) {
        const rawInner = String(rawCaptured ?? '').trim();
        if (!rawInner) continue;
        const normInner = rawInner
            .normalize('NFC')
            .replace(/[’']/g, "'")
            .replace(/\s+/g, ' ')
            .toLowerCase();
        if (normSet.has(normInner)) continue;
        normSet.add(normInner);
        const { targetRaw } = splitWikilinkTarget(rawInner);
        const targetKey = normalizeLookupKey(targetRaw);
        const relTargetKeys = collectCandidateRelTargetKeys(targetRaw, planSourceDir);
        embeds.push({ rawInner, normInner, targetKey, relTargetKeys });
    }
    return { embeds, normSet };
}

function safeDecodeUriComponent(raw, { plusAsSpace = false } = {}) {
    const str = String(raw ?? '');
    if (!str) return '';
    const prep = plusAsSpace ? str.replace(/\+/g, '%20') : str;
    try {
        return decodeURIComponent(prep);
    } catch {
        return str;
    }
}

function extractObsidianUriTargets(rawHref) {
    const targets = [];
    const addTarget = (rawCandidate) => {
        const cleaned = splitWikilinkTarget(String(rawCandidate ?? '').trim()).targetRaw
            .replace(/[.,;:!?]+$/, '')
            .trim();
        if (cleaned && !targets.includes(cleaned)) {
            targets.push(cleaned);
        }
    };

    const afterScheme = String(rawHref ?? '').replace(/^obsidian:/i, '');
    const withoutAuthoritySlashes = afterScheme.startsWith('//')
        ? afterScheme.slice(2)
        : afterScheme;
    const beforeFragment = withoutAuthoritySlashes.split('#')[0];
    const qIdx = beforeFragment.indexOf('?');
    const hierarchyPart = qIdx >= 0 ? beforeFragment.slice(0, qIdx) : beforeFragment;
    const queryPart = qIdx >= 0 ? beforeFragment.slice(qIdx + 1) : '';

    if (queryPart) {
        for (const paramMatch of queryPart.matchAll(/(?:^|&)(?:file|filepath|path)=([^&#\s]+)/gi)) {
            if (paramMatch[1]) {
                addTarget(safeDecodeUriComponent(paramMatch[1], { plusAsSpace: true }));
            }
        }
    }

    const trimmedHierarchy = hierarchyPart.trim();
    if (trimmedHierarchy) {
        if (trimmedHierarchy.startsWith('/')) {
            addTarget(safeDecodeUriComponent(trimmedHierarchy));
        } else {
            const slashIdx = trimmedHierarchy.indexOf('/');
            if (slashIdx === -1) {
                const decodedHost = safeDecodeUriComponent(trimmedHierarchy);
                if (decodedHost && !OBSIDIAN_ACTION_HOSTS.has(decodedHost.toLowerCase())) {
                    addTarget(decodedHost);
                }
            } else {
                const hostLower = trimmedHierarchy.slice(0, slashIdx).toLowerCase();
                const restPath = trimmedHierarchy.slice(slashIdx + 1);
                if (hostLower === 'vault') {
                    // Official Obsidian shorthand: obsidian://vault/<VaultName>/<NotePath>
                    const decodedVaultRest = safeDecodeUriComponent(restPath);
                    addTarget(decodedVaultRest);
                    const innerSlash = restPath.indexOf('/');
                    if (innerSlash !== -1) {
                        const afterVaultName = restPath.slice(innerSlash + 1);
                        addTarget(safeDecodeUriComponent(afterVaultName));
                    }
                } else if (restPath) {
                    addTarget(safeDecodeUriComponent(restPath));
                    if (!OBSIDIAN_ACTION_HOSTS.has(hostLower)) {
                        addTarget(safeDecodeUriComponent(trimmedHierarchy));
                    }
                }
            }
        }
    }

    return targets;
}

function scanBareObsidianUri(text, startIdx) {
    let p = startIdx + 'obsidian://'.length;
    let parenDepth = 0;
    while (p < text.length) {
        const ch = text[p];
        if (
            ch <= ' '
            || ch === '\x7f'
            || ch === '<'
            || ch === '>'
            || ch === '"'
            || ch === "'"
            || ch === ']'
            || ch === '['
        ) {
            break;
        }
        if (ch === '(') {
            parenDepth += 1;
            p += 1;
            continue;
        }
        if (ch === ')') {
            if (parenDepth === 0) break;
            parenDepth -= 1;
            p += 1;
            continue;
        }
        p += 1;
    }
    let rawUri = text.slice(startIdx, p).replace(/[.,;:!?]+$/, '');
    return { rawUri, nextIdx: p };
}

function startsWithAsciiCaseInsensitive(text, pos, lowerAsciiNeedle) {
    const nLen = lowerAsciiNeedle.length;
    if (pos + nLen > text.length) return false;
    // Check last char first (e.g. ':' or '/') to reject non-matches in 1 charCode check!
    if ((text.charCodeAt(pos + nLen - 1) | 32) !== (lowerAsciiNeedle.charCodeAt(nLen - 1) | 32)) {
        return false;
    }
    for (let k = 0; k < nLen; k++) {
        const expected = lowerAsciiNeedle.charCodeAt(k);
        const actual = text.charCodeAt(pos + k);
        if (expected >= 97 && expected <= 122) {
            if ((actual | 32) !== expected) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

const HTML_LINK_ATTR_NAMES = new Set([
    'href',
    'src',
    'data',
    'action',
    'formaction',
    'poster',
    'xlink:href',
]);

function isHtmlWhitespaceCode(c) {
    return c === 32 /* ' ' */ || c === 9 /* '\t' */ || c === 10 /* '\n' */ || c === 13 /* '\r' */;
}

function isHtmlAttrNameStartCode(c) {
    return isAsciiAlphaCode(c) || c === 95 /* '_' */ || c === 58 /* ':' */;
}

function isHtmlAttrNameCharCode(c) {
    return isHtmlAttrNameStartCode(c)
        || (c >= 48 && c <= 57)
        || c === 45 /* '-' */
        || c === 46 /* '.' */;
}

function scanHtmlOpenTagLinkAttrs(text, openAngleIdx, htmlMemo) {
    const len = text.length;
    if (openAngleIdx + 3 >= len || !isAsciiAlphaCode(text.charCodeAt(openAngleIdx + 1))) {
        return null;
    }
    if (htmlMemo.noMoreCloseAngle) return null;
    if (htmlMemo.nextCloseAngleIdx <= openAngleIdx) {
        htmlMemo.nextCloseAngleIdx = text.indexOf('>', openAngleIdx + 2);
        if (htmlMemo.nextCloseAngleIdx === -1) {
            htmlMemo.noMoreCloseAngle = true;
            return null;
        }
    }

    let p = openAngleIdx + 2;
    const maxTagNameEnd = Math.min(len, openAngleIdx + 34);
    while (p < maxTagNameEnd) {
        const c = text.charCodeAt(p);
        if (!isAsciiAlphaCode(c) && !(c >= 48 && c <= 57) && c !== 45 /* '-' */) break;
        p += 1;
    }
    if (p >= len || !isHtmlWhitespaceCode(text.charCodeAt(p))) {
        return null;
    }

    const values = [];
    while (p < len) {
        while (p < len && (isHtmlWhitespaceCode(text.charCodeAt(p)) || text.charCodeAt(p) === 47 /* '/' */)) {
            p += 1;
        }
        if (p >= len) return null;
        const chCode = text.charCodeAt(p);
        if (chCode === 62 /* '>' */) {
            return { values, endIdx: p + 1 };
        }
        if (chCode === 60 /* '<' */ || !isHtmlAttrNameStartCode(chCode)) {
            return null;
        }

        const attrStart = p;
        p += 1;
        while (p < len && isHtmlAttrNameCharCode(text.charCodeAt(p))) {
            p += 1;
        }
        const attrName = text.slice(attrStart, p).toLowerCase();

        while (p < len && isHtmlWhitespaceCode(text.charCodeAt(p))) {
            p += 1;
        }
        if (p < len && text.charCodeAt(p) === 61 /* '=' */) {
            p += 1;
            while (p < len && isHtmlWhitespaceCode(text.charCodeAt(p))) {
                p += 1;
            }
            if (p >= len) return null;
            const qc = text.charCodeAt(p);
            let rawVal = '';
            if (qc === 34 /* '"' */ || qc === 39 /* "'" */) {
                if (qc === 34 && htmlMemo.noMoreDqFrom !== -1 && p >= htmlMemo.noMoreDqFrom) {
                    return null;
                }
                if (qc === 39 && htmlMemo.noMoreSqFrom !== -1 && p >= htmlMemo.noMoreSqFrom) {
                    return null;
                }
                const closeQ = text.indexOf(qc === 34 ? '"' : "'", p + 1);
                if (closeQ === -1) {
                    if (qc === 34 && (htmlMemo.noMoreDqFrom === -1 || p < htmlMemo.noMoreDqFrom)) {
                        htmlMemo.noMoreDqFrom = p;
                    } else if (qc === 39 && (htmlMemo.noMoreSqFrom === -1 || p < htmlMemo.noMoreSqFrom)) {
                        htmlMemo.noMoreSqFrom = p;
                    }
                    return null;
                }
                rawVal = text.slice(p + 1, closeQ);
                p = closeQ + 1;
            } else {
                const valStart = p;
                while (p < len) {
                    const vc = text.charCodeAt(p);
                    if (
                        isHtmlWhitespaceCode(vc)
                        || vc === 62 /* '>' */
                        || vc === 60 /* '<' */
                        || vc === 34 /* '"' */
                        || vc === 39 /* "'" */
                        || vc === 61 /* '=' */
                        || vc === 96 /* '`' */
                    ) {
                        break;
                    }
                    p += 1;
                }
                if (p === valStart) return null;
                rawVal = text.slice(valStart, p);
            }

            if (HTML_LINK_ATTR_NAMES.has(attrName)) {
                const decoded = decodeCommonMarkHtmlEntities(rawVal).trim();
                if (decoded) values.push(decoded);
            }
        }
    }
    return null;
}

function scanCommonMarkLinksAndObsidianUris(nonCodeText) {
    const text = String(nonCodeText ?? '');
    const rawTargets = [];
    const openBrackets = [];
    const linkTailMemo = createLinkTailMemo();
    const htmlAttrMemo = {
        noMoreCloseAngle: false,
        nextCloseAngleIdx: -1,
        noMoreDqFrom: -1,
        noMoreSqFrom: -1,
    };
    let lastBlankLineEnd = -1;
    let sawNlSinceNonBlank = false;
    let blankScanIdx = 0;

    const advanceBlankTrackerTo = (limit) => {
        while (blankScanIdx < limit) {
            const c = text.charCodeAt(blankScanIdx);
            if (c === 10 /* '\n' */) {
                if (sawNlSinceNonBlank) {
                    lastBlankLineEnd = blankScanIdx + 1;
                }
                sawNlSinceNonBlank = true;
            } else if (c !== 32 /* ' ' */ && c !== 9 /* '\t' */) {
                sawNlSinceNonBlank = false;
            }
            blankScanIdx += 1;
        }
    };

    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }

        // 1. Angle-bracket `<obsidian:...>` autolink or raw HTML `<a href="...">` / `<img src="...">` attributes
        if (ch === '<') {
            if (startsWithAsciiCaseInsensitive(text, i, '<obsidian:')) {
                let p = i + 10;
                let matchedAngle = false;
                while (p < text.length) {
                    const c = text.charCodeAt(p);
                    if (c === 62 /* '>' */) {
                        rawTargets.push(decodeCommonMarkHtmlEntities(text.slice(i + 1, p).trim()));
                        i = p + 1;
                        matchedAngle = true;
                        break;
                    }
                    if (c === 60 /* '<' */ || c === 10 /* '\n' */ || c === 13 /* '\r' */) {
                        break;
                    }
                    p += 1;
                }
                if (matchedAngle) {
                    continue;
                }
            }

            const htmlTagAttrs = scanHtmlOpenTagLinkAttrs(text, i, htmlAttrMemo);
            if (htmlTagAttrs) {
                for (const val of htmlTagAttrs.values) {
                    rawTargets.push(val);
                }
                i = htmlTagAttrs.endIdx;
                continue;
            }
        }

        // 2. CommonMark `[label](dest "title")` & `![alt](dest "title")` bracket stack
        if (ch === '[') {
            openBrackets.push(i);
            i += 1;
            continue;
        }
        if (ch === ']') {
            if (openBrackets.length > 0) {
                const openIdx = openBrackets.pop();
                if (text[i + 1] === '(') {
                    advanceBlankTrackerTo(i);
                    if (openIdx >= lastBlankLineEnd) {
                        const tail = parseInlineLinkTail(text, i + 1, linkTailMemo);
                        if (tail) {
                            if (tail.rawDest) {
                                rawTargets.push(tail.rawDest);
                            }
                            i = tail.endIdx;
                            continue;
                        }
                    }
                }
            }
            i += 1;
            continue;
        }

        // 3. Bare `obsidian://...` URI anywhere in non-code prose
        if (
            (ch === 'o' || ch === 'O')
            && startsWithAsciiCaseInsensitive(text, i, 'obsidian://')
            && (i === 0 || !isUriSchemeCharCode(text.charCodeAt(i - 1)))
        ) {
            const bare = scanBareObsidianUri(text, i);
            if (bare.rawUri.length > 'obsidian://'.length) {
                rawTargets.push(decodeCommonMarkHtmlEntities(bare.rawUri));
            }
            i = bare.nextIdx;
            continue;
        }

        i += 1;
    }

    // 4. CommonMark reference link definitions `[ref]: dest` (supporting leading `>` / list markers and newline wrap)
    if (text.includes(']:') && text.includes('[')) {
        MD_REF_LINK_DEF_SCAN_RE.lastIndex = 0;
        let refMatch;
        while ((refMatch = MD_REF_LINK_DEF_SCAN_RE.exec(text)) !== null) {
            const labelBody = refMatch[1] ?? '';
            if (!labelBody.trim() || /\n[ \t]*\n/.test(labelBody)) continue;
            const destStart = refMatch.index + refMatch[0].length;
            const destRes = scanCommonMarkDestination(text, destStart);
            if (destRes && destRes.rawDest) {
                rawTargets.push(destRes.rawDest);
            }
        }
    }

    return rawTargets;
}

function collectMarkdownLinkTargets(nonCodeText, planSourceDir = '') {
    const items = [];
    const normHrefSet = new Set();
    const seenRawTargets = new Set();
    const rawTargets = scanCommonMarkLinksAndObsidianUris(nonCodeText);

    for (const rawCaptured of rawTargets) {
        const trimmedCaptured = rawCaptured.trim();
        if (!trimmedCaptured || seenRawTargets.has(trimmedCaptured)) continue;
        seenRawTargets.add(trimmedCaptured);
        const rawHref = trimmedCaptured.startsWith('<') && trimmedCaptured.endsWith('>')
            ? trimmedCaptured.slice(1, -1).trim()
            : trimmedCaptured;
        if (!rawHref || rawHref.startsWith('#')) continue;

        const schemeMatch = rawHref.match(/^([a-z][a-z0-9+.-]*):/i);
        if (schemeMatch) {
            const scheme = schemeMatch[1].toLowerCase();
            if (scheme === 'obsidian') {
                const obsTargets = extractObsidianUriTargets(rawHref);
                const normObs = `obsidian:${rawHref.normalize('NFC').trim().toLowerCase()}`;
                normHrefSet.add(normObs);
                if (obsTargets.length === 0) {
                    items.push({
                        isObsidianUri: true,
                        normHrefKey: normObs,
                        lookupKey: '',
                        relTargetKeys: [],
                        hasMdExt: false,
                    });
                } else {
                    for (const obsTarget of obsTargets) {
                        const relTargetKeys = collectCandidateRelTargetKeys(obsTarget, planSourceDir);
                        items.push({
                            isObsidianUri: true,
                            normHrefKey: normObs,
                            lookupKey: normalizeLookupKey(obsTarget),
                            relTargetKeys,
                            hasMdExt: /\.md$/i.test(obsTarget.trim()),
                        });
                    }
                }
            }
            continue;
        }

        const rawPathPart = rawHref.split('#')[0].split('?')[0].trim();
        if (!rawPathPart) continue;
        const decodedPath = safeDecodeUriComponent(rawPathPart);
        const relTargetKeys = collectCandidateRelTargetKeys(decodedPath, planSourceDir, {
            resolveBareRelativeToSourceDir: true,
        });
        const hasMdExt = /\.md$/i.test(decodedPath.trim());
        const canonicalPathSig = relTargetKeys.length > 0
            ? `${relTargetKeys.join('|')}|md=${hasMdExt ? 1 : 0}`
            : decodedPath.normalize('NFC').replace(/\\/g, '/').trim().toLowerCase();
        if (!canonicalPathSig) continue;
        normHrefSet.add(canonicalPathSig);
        items.push({
            isObsidianUri: false,
            normHrefKey: canonicalPathSig,
            lookupKey: normalizeLookupKey(decodedPath),
            relTargetKeys,
            hasMdExt,
        });
    }
    return { items, normHrefSet };
}

function computeDualMaskedProse(markdownBody) {
    const str = String(markdownBody ?? '');
    if (!str.includes('\x00')) {
        const nulMasked = maskFencedAndInlineCode(str, '\x00');
        const nonCodeText = nulMasked.includes('\x00')
            ? nulMasked.replace(/\x00/g, ' ')
            : nulMasked;
        return {
            nonCodeText,
            blockMaskedNul: nulMasked.includes('`') ? nulMasked.replace(/`/g, '\x00') : nulMasked,
        };
    }
    return {
        nonCodeText: stripFencedAndInlineCode(str),
        blockMaskedNul: maskFencedAndInlineCode(str, '\x00').replace(/`/g, '\x00'),
    };
}

function collectBodyTypedAndPlainLinks(
    markdownBody,
    precomputedNonCode = null,
    planSourceDir = '',
    plan = null,
    precomputedBlockMaskedNul = null,
) {
    const dataviewKeys = new Set();
    const wikilinkTargetKeys = new Set();
    const qualifiedRelTargetSigs = new Set();
    const seenWikilinkItemSigs = new Set();
    const wikilinkItems = [];

    const strBody = String(markdownBody ?? '');
    if (!strBody.includes('[[')) {
        return { dataviewKeys, wikilinkTargetKeys, qualifiedRelTargetSigs, wikilinkItems };
    }

    const recordWikilinkTarget = (targetRaw, fallbackKey = '') => {
        const rawStr = String(targetRaw ?? '').trim();
        const targetKey = fallbackKey || normalizeLookupKey(rawStr);
        const rawHasPath = /[\\/]/.test(rawStr);
        const relTargetKeys = collectCandidateRelTargetKeys(rawStr, planSourceDir);
        const relSig = relTargetKeys.join('|');
        if (targetKey && !rawHasPath) {
            wikilinkTargetKeys.add(targetKey);
        }
        if (rawHasPath && relSig) {
            qualifiedRelTargetSigs.add(relSig);
        }
        if (targetKey || relTargetKeys.length > 0) {
            const itemSig = `${targetKey}\x00${rawHasPath ? 1 : 0}\x00${relSig}`;
            if (!seenWikilinkItemSigs.has(itemSig)) {
                seenWikilinkItemSigs.add(itemSig);
                wikilinkItems.push({ targetKey, rawHasPath, relTargetKeys, relSig });
            }
        }
    };

    const blockMaskedNul = precomputedBlockMaskedNul !== null
        ? precomputedBlockMaskedNul
        : maskFencedAndInlineCode(strBody, '\x00').replace(/`/g, '\x00');
    for (const link of extractTypedLinksFromBody(blockMaskedNul)) {
        if (!link || !link.targetKey) continue;
        recordWikilinkTarget(link.targetRaw || link.targetKey, link.targetKey);
        if (link.sourceKind !== 'wikilink') {
            dataviewKeys.add(`${link.relationType}::${link.targetKey}`);
        }
    }
    for (const maskedLine of blockMaskedNul.split('\n')) {
        if (!maskedLine.includes('::') || !maskedLine.includes('[[')) continue;
        for (const link of extractTypedLinksFromBody(maskedLine)) {
            if (!link || !link.targetKey) continue;
            if (link.sourceKind !== 'wikilink') {
                dataviewKeys.add(`${link.relationType}::${link.targetKey}`);
            }
        }
    }

    // Zero-differential parity guard against core/markdown-parser.mjs (`parseMarkdownNote`):
    // ensure no link that `parseMarkdownNote` would index into SQLite `page_links` can ever slip past.
    // Pass `summary: "parity"` + `maxSectionTokens: 1_000_000` so `parseMarkdownNote` skips section
    // sub-chunking and summary formatting while running the exact `splitBodyIntoSections` + `extractLinksFromNote` path.
    const syntheticFmTitle = JSON.stringify(String(plan?.title ?? 'Note'));
    const parsedForIndexParity = parseMarkdownNote({
        relPath: String(plan?.relPath ?? 'note.md'),
        content: `---\ntitle: ${syntheticFmTitle}\nsummary: "parity"\n---\n${strBody}`,
        maxSectionTokens: 1_000_000,
    });
    for (const link of parsedForIndexParity.links) {
        if (!link || !link.targetKey || link.sourceKind === 'frontmatter') continue;
        recordWikilinkTarget(link.targetRaw || link.targetKey, link.targetKey);
        if (link.sourceKind !== 'wikilink') {
            dataviewKeys.add(`${link.relationType}::${link.targetKey}`);
        }
    }

    const nonCode = precomputedNonCode !== null ? precomputedNonCode : stripFencedAndInlineCode(strBody);
    for (const rawInner of scanDoubleBracketWikilinkInners(nonCode, { embedsOnly: false })) {
        const { targetRaw } = splitWikilinkTarget(rawInner);
        if (!targetRaw) continue;
        recordWikilinkTarget(targetRaw);
    }

    return { dataviewKeys, wikilinkTargetKeys, qualifiedRelTargetSigs, wikilinkItems };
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
function applyPokaYokePageSynthesis({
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

/**
 * RavenVault Memory Consolidator: Deterministic polarity/predicate contradiction detection and LLM contradiction parser.
 */
import { extractFirstJsonValue, sanitizeInlineText } from '../doc-compiler.mjs';
import {
    canNewerVisibilitySupersedeOlder,
    compareEdgeRecency,
    escapePromptTokens,
    isHumanAuthoredEdge,
    isStrictlyNewerEdge,
    MAX_LLM_REPLY_CHARS,
    normalizeEdgeRecord,
    normalizePredicateName,
} from './markdown-safety.mjs';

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

export const CONTRADICTION_CHECK_SYSTEM_PROMPT =
    'You audit active episodic roleplay facts for strict factual contradictions. ' +
    'Output ONLY a valid JSON array of objects with keys: ' +
    '{"olderEdgeId": string, "newerEdgeId": string, "detail": string}. ' +
    'Include a pair ONLY when newerEdgeId strictly contradicts or replaces olderEdgeId for the same entity, ' +
    'both IDs appear verbatim in the provided Active Edges list, they are distinct, and olderEdgeId is not newer than newerEdgeId. ' +
    'If no contradictions exist, output []. Never invent edge IDs or prose outside JSON.';

const MAX_CONTRADICTION_PAIRS = 50;

const MAX_CONTRADICTION_PROMPT_EDGES = 60;

const MAX_CONTRADICTION_PROMPT_CHARS = 24_000;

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

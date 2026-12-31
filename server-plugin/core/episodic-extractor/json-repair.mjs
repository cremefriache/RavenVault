/**
 * RavenVault Episodic Extractor: Balanced JSON extraction, syntax repair, and multi-delta merging.
 */
import { sanitizeInlineText } from '../doc-compiler.mjs';
import {
    EDGE_ONLY_KEYS,
    EDGE_SHARED_DELTA_KEYS,
    isPlainObject,
    MAX_TEMP_ID_CHARS,
    ROOT_ONLY_DELTA_KEYS,
    sanitizeStringOnly,
    toFiniteNumber,
    truncateSurrogateSafe,
} from './prompts.mjs';

export function findBalancedJsonSpanLocal(text, startIdx, scanBudget = null) {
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

const isJsonWhitespace = c => c === ' ' || c === '\t' || c === '\r' || c === '\n';

function canDropStrayDuplicateCloser(src, idx, ch, stack, lastSigChar, droppedMismatchedCount) {
    if (stack.length === 0 || stack[stack.length - 1] === ch) return false;
    if (ch !== lastSigChar || droppedMismatchedCount !== 0) return false;
    let m = idx + 1;
    while (m < src.length && isJsonWhitespace(src[m])) m++;
    return m < src.length && (src[m] === ',' || src[m] === '}' || src[m] === ']');
}

function findBalancedJsonSpanWithStrayCloser(text, startIdx, scanBudget = null) {
    const stack = [];
    let inString = false;
    let escaped = false;
    let lastSigChar = '';
    let droppedMismatchedCount = 0;
    let sawStrayCloser = false;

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
                lastSigChar = '"';
                droppedMismatchedCount = 0;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
        } else if (ch === '{' || ch === '[') {
            stack.push(ch === '{' ? '}' : ']');
            lastSigChar = ch;
            droppedMismatchedCount = 0;
        } else if (ch === '}' || ch === ']') {
            if (stack.length > 0 && stack[stack.length - 1] === ch) {
                stack.pop();
                lastSigChar = ch;
                droppedMismatchedCount = 0;
                if (stack.length === 0) {
                    return sawStrayCloser ? i : -1;
                }
            } else if (canDropStrayDuplicateCloser(text, i, ch, stack, lastSigChar, droppedMismatchedCount)) {
                droppedMismatchedCount = 1;
                sawStrayCloser = true;
            } else {
                return -1;
            }
        } else if (!isJsonWhitespace(ch)) {
            if (ch === ',') {
                let j = i + 1;
                while (j < text.length && isJsonWhitespace(text[j])) j++;
                if (j < text.length && (text[j] === '}' || text[j] === ']')) {
                    continue;
                }
            }
            lastSigChar = ch;
            droppedMismatchedCount = 0;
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

export function normalizeSchemaObjectKeys(obj) {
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

export function normalizeEnumToken(raw) {
    return sanitizeInlineText(raw)
        .toLowerCase()
        .replace(/\s*[_-]\s*/g, '_')
        .replace(/\s+/g, '_');
}

export function normalizeFactDedupKey(text) {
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
 *   5) A single stray duplicate closing delimiter (`]` when enclosing container expects `}`,
 *      or `}` when enclosing container expects `]`) immediately following a matching closer
 *      and preceding `,`, `}`, or `]` (e.g. `"new_edges":[...}]],"supersede_edges":[...]}`)
 * Never fabricates missing closing braces/quotes, silently re-parents swapped delimiters,
 * or alters valid JSON escape sequences / string literals.
 */
function repairMinorJsonSyntaxGlitches(text) {
    const src = String(text ?? '');
    if (!src) return { text: src, repaired: false };

    let out = '';
    let inString = false;
    let escaped = false;
    let repaired = false;
    const len = src.length;
    const stack = [];
    let lastSigChar = '';
    let droppedMismatchedCount = 0;

    const isWs = isJsonWhitespace;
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
                    lastSigChar = '"';
                    droppedMismatchedCount = 0;
                }
            }
            continue;
        }

        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }

        if (ch === '{' || ch === '[') {
            stack.push(ch === '{' ? '}' : ']');
            lastSigChar = ch;
            droppedMismatchedCount = 0;
            out += ch;
            continue;
        }

        if (ch === '}' || ch === ']') {
            if (stack.length > 0 && stack[stack.length - 1] === ch) {
                stack.pop();
                lastSigChar = ch;
                droppedMismatchedCount = 0;
                out += ch;
                continue;
            }
            if (canDropStrayDuplicateCloser(src, i, ch, stack, lastSigChar, droppedMismatchedCount)) {
                repaired = true;
                droppedMismatchedCount = 1;
                continue;
            }
            lastSigChar = ch;
            droppedMismatchedCount = 0;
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
            lastSigChar = ',';
            droppedMismatchedCount = 0;
            out += ch;
            continue;
        }

        if (ch === ':') {
            lastSigChar = ':';
            droppedMismatchedCount = 0;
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

        if (!isWs(ch)) {
            lastSigChar = ch;
            droppedMismatchedCount = 0;
        }
        out += ch;
    }

    return { text: out, repaired };
}

export function parseJsonWithConservativeRepair(candidate) {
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

export function hasRecognizedDeltaKey(obj) {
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

export function mergeDeltaObjects(deltaList) {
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

export function describeNonObjectJsonRootError(val) {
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

export function tryExtractDeltaObjectFromSegment(segment) {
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
        let end = findBalancedJsonSpanLocal(trimmed, i, scanBudget);
        if (end <= i && (ch === '{' || ch === '[')) {
            const repairedEnd = findBalancedJsonSpanWithStrayCloser(trimmed, i, scanBudget);
            if (repairedEnd > i) {
                end = repairedEnd;
            }
        }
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

export function hasUnclosedReasoningTagOutsideJson(text) {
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

export function stripPairedThoughtBlocksForExtraction(rawText) {
    let text = String(rawText ?? '');
    text = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '');
    text = text.replace(/<(?:think|thought|thinking|reasoning)>[\s\S]*?<\/(?:think|thought|thinking|reasoning)>/gi, '');
    return text.trim();
}

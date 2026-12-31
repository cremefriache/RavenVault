/**
 * RavenVault Episodic Extractor: Poka-Yoke delta schema, epistemic anti-spoofing, and causal/supersession DAG validator.
 */
import { sanitizeInlineText } from '../doc-compiler.mjs';
import { normalizeLookupKey } from '../markdown-parser.mjs';
import {
    advanceNarrativeClock,
    DEFAULT_NARRATIVE_CLOCK,
    normalizeNarrativeClock,
    resolveEdgeTemporalFields,
} from '../temporal-anchor.mjs';
import {
    describeNonObjectJsonRootError,
    findBalancedJsonSpanLocal,
    hasRecognizedDeltaKey,
    hasUnclosedReasoningTagOutsideJson,
    mergeDeltaObjects,
    normalizeEnumToken,
    normalizeFactDedupKey,
    normalizeSchemaObjectKeys,
    parseJsonWithConservativeRepair,
    stripPairedThoughtBlocksForExtraction,
    tryExtractDeltaObjectFromSegment,
} from './json-repair.mjs';
import {
    clamp,
    computeBatchExtractionCaps,
    dedupeSanitizedNames,
    EDGE_KIND_SET,
    EPISTEMIC_PRECEDENCE,
    EPISTEMIC_STATE_SET,
    getCausedByEdgeId,
    getEdgeId,
    getEdgeKind,
    getFactText,
    getSourceMesId,
    getSubjectRaw,
    getThreadStatus,
    getValidFromTick,
    getVisibility,
    hasExplicitSourceMesId,
    hasExplicitValidFromTick,
    isHumanAuthoredEdge,
    isPlainObject,
    isUnresolvedThreadEdge,
    MAX_BELIEVED_FACT_CHARS,
    MAX_ENTITY_LABEL_CHARS,
    MAX_EPISTEMICS_PER_EDGE,
    MAX_EXTRACTION_REPLY_CHARS,
    MAX_FACT_TEXT_CHARS,
    MAX_STORY_TIME_LABEL_CHARS,
    MAX_TEMP_ID_CHARS,
    normalizeArcId,
    normalizePredicate,
    RECOGNIZED_DELTA_KEYS,
    resolvePromptHandleRef,
    sanitizePromptHandleMap,
    sanitizeStringOnly,
    selectAndAssignPromptEdgeHandles,
    SUPERSESSION_REASON_SET,
    THREAD_STATUS_SET,
    toFiniteNumber,
    toNonNegativeInt,
    toSafeNonNegativeInt,
    truncateSurrogateSafe,
    UPDATABLE_THREAD_STATUS_SET,
} from './prompts.mjs';

const PLIST_RECORD_LINE_RE = /^[ \t]*(M|E|S|U|BF):(?:[ \t]*(.*))?$/;
const PLIST_ANY_LINE_DETECTOR_RE = /^[ \t]*(?:M|E|S|U|BF):(?:[ \t]|$)/m;
const PLIST_EMPTY_TOKEN_RE = /^(?:NONE|EMPTY)\.?$/i;
const PLIST_FACT_MARKER_RE = /^(?:f|fact):[ \t]*(.*)$/i;
const PLIST_JSON_ROOT_LINE_RE = /^[ \t]*(?:\{\s*(?:"|\})|\[\s*(?:\{|\]))/m;
const PLIST_JSON_FENCE_RE = /```json(?=[ \t\r\n{\[])/i;
const PLIST_OPT_KV_PREFIX_RE = /^(?:id|m|st|arc|cb|do|tr|loc|ep)=/i;
const PLIST_REASONING_OPEN_TAG_RE = /<(?:\|channel>thought\b|(?:think|thought|thinking|reasoning)>)/i;
const PLIST_FINITE_NUM_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

const PLIST_VIS_ALIASES = Object.freeze({
    pub: 'public',
    public: 'public',
    sl: 'scene_local',
    local: 'scene_local',
    scene_local: 'scene_local',
    'scene-local': 'scene_local',
    sec: 'secret',
    secret: 'secret',
});

const PLIST_KIND_ALIASES = Object.freeze({
    state: 'state',
    event: 'event',
    plot: 'plot_thread',
    plot_thread: 'plot_thread',
    'plot-thread': 'plot_thread',
    rel: 'relationship',
    relationship: 'relationship',
    bel: 'belief',
    belief: 'belief',
});

const PLIST_THREAD_STATUS_ALIASES = Object.freeze({
    o: 'open',
    open: 'open',
    p: 'progressed',
    prog: 'progressed',
    progressed: 'progressed',
    r: 'resolved',
    res: 'resolved',
    resolved: 'resolved',
    a: 'abandoned',
    abnd: 'abandoned',
    abandoned: 'abandoned',
    none: 'none',
});

const PLIST_EPISTEMIC_ALIASES = Object.freeze({
    dw: 'direct_witness',
    direct_witness: 'direct_witness',
    'direct-witness': 'direct_witness',
    ps: 'present_in_scene',
    present_in_scene: 'present_in_scene',
    'present-in-scene': 'present_in_scene',
    tb: 'told_by',
    told_by: 'told_by',
    'told-by': 'told_by',
    fb: 'false_belief',
    false_belief: 'false_belief',
    'false-belief': 'false_belief',
});

const PLIST_SUP_REASON_ALIASES = Object.freeze({
    sup: 'superseded',
    superseded: 'superseded',
    con: 'contradicted',
    contradicted: 'contradicted',
    res: 'resolved',
    resolved: 'resolved',
    consolidated: 'consolidated',
    manual: 'manual',
});

function splitEscapedRaw(text, delimiter) {
    const src = String(text ?? '');
    const parts = [];
    let start = 0;
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '\\' && i + 1 < src.length && (src[i + 1] === delimiter || src[i + 1] === '\\')) {
            i += 2;
            continue;
        }
        if (ch === delimiter) {
            parts.push(src.slice(start, i));
            start = i + 1;
        }
        i += 1;
    }
    parts.push(src.slice(start));
    return parts;
}

function unescapeDelimitedToken(text, escapedChars) {
    const src = String(text ?? '');
    let out = '';
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (ch === '\\' && i + 1 < src.length && escapedChars.has(src[i + 1])) {
            out += src[i + 1];
            i += 1;
            continue;
        }
        out += ch;
    }
    return out;
}

const PIPE_ESCAPE_CHARS = new Set(['|', '\\']);
const COMMA_PIPE_ESCAPE_CHARS = new Set([',', '|', '\\']);
const EP_ESCAPE_CHARS = new Set([';', ':', '@', '|', '\\']);

function findFirstUnescapedChar(text, targetChar, fromIdx = 0) {
    const src = String(text ?? '');
    for (let i = fromIdx; i < src.length; i++) {
        const ch = src[i];
        if (ch === '\\' && i + 1 < src.length && (src[i + 1] === targetChar || src[i + 1] === '\\')) {
            i += 1;
            continue;
        }
        if (ch === targetChar) return i;
    }
    return -1;
}

function stripPlistCodeFences(text) {
    const src = String(text ?? '').trim();
    if (!src.includes('```')) return { text: src, warnings: [] };
    const warnings = [];
    const lines = src.split('\n');
    const out = [];
    let inFence = false;
    let fenceLang = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const openMatch = /^[ \t]*```([a-zA-Z0-9_-]*)[ \t]*$/.exec(line);
        if (openMatch) {
            if (!inFence) {
                inFence = true;
                fenceLang = (openMatch[1] || '').toLowerCase();
                continue;
            }
            if (!openMatch[1]) {
                inFence = false;
                fenceLang = '';
                continue;
            }
        }
        if (inFence && fenceLang === 'json') {
            continue;
        }
        out.push(line);
    }
    if (inFence) {
        warnings.push('Stripped unclosed markdown fence from PList extraction reply.');
    }
    return { text: out.join('\n').trim(), warnings };
}

function parsePlistEpistemics(rawEpVal, warnings, lineNo) {
    const out = [];
    const entries = splitEscapedRaw(rawEpVal, ';');
    for (const rawEntry of entries) {
        const trimmed = rawEntry.trim();
        if (!trimmed) continue;

        const colonPositions = [];
        for (let i = 0; i < trimmed.length; i++) {
            const ch = trimmed[i];
            if (ch === '\\' && i + 1 < trimmed.length && EP_ESCAPE_CHARS.has(trimmed[i + 1])) {
                i += 1;
                continue;
            }
            if (ch === ':') colonPositions.push(i);
        }
        if (colonPositions.length === 0) {
            warnings.push(`Dropped malformed PList ep= entry "${trimmed}" on line ${lineNo}: missing ":state".`);
            continue;
        }

        let chosenColon = colonPositions[colonPositions.length - 1];
        for (let c = colonPositions.length - 1; c >= 0; c--) {
            const pos = colonPositions[c];
            const tail = trimmed.slice(pos + 1);
            const atIdx = findFirstUnescapedChar(tail, '@');
            const candidateState = (atIdx === -1 ? tail : tail.slice(0, atIdx)).trim().toLowerCase();
            if (Object.prototype.hasOwnProperty.call(PLIST_EPISTEMIC_ALIASES, candidateState)) {
                chosenColon = pos;
                break;
            }
        }

        const holderRaw = unescapeDelimitedToken(trimmed.slice(0, chosenColon).trim(), EP_ESCAPE_CHARS).trim();
        const stateAndSrc = trimmed.slice(chosenColon + 1);
        const atIdx = findFirstUnescapedChar(stateAndSrc, '@');
        const stateToken = (atIdx === -1 ? stateAndSrc : stateAndSrc.slice(0, atIdx)).trim().toLowerCase();
        const sourceRaw = atIdx === -1
            ? ''
            : unescapeDelimitedToken(stateAndSrc.slice(atIdx + 1).trim(), EP_ESCAPE_CHARS).trim();
        const epistemicState = Object.prototype.hasOwnProperty.call(PLIST_EPISTEMIC_ALIASES, stateToken)
            ? PLIST_EPISTEMIC_ALIASES[stateToken]
            : stateToken;

        const epObj = {
            holder: holderRaw,
            epistemic_state: epistemicState,
        };
        if (sourceRaw) {
            epObj.source_entity = sourceRaw;
        }
        out.push(epObj);
    }
    return out;
}

function isPlistVisAlias(token) {
    return Object.prototype.hasOwnProperty.call(PLIST_VIS_ALIASES, token);
}

function isPlistKindAlias(token) {
    return Object.prototype.hasOwnProperty.call(PLIST_KIND_ALIASES, token);
}

function isOmittedVisPrefix(field0, field1) {
    const f0 = unescapeDelimitedToken(String(field0 ?? '').trim(), PIPE_ESCAPE_CHARS).toLowerCase();
    const f1 = unescapeDelimitedToken(String(field1 ?? '').trim(), PIPE_ESCAPE_CHARS).trim();
    return isPlistKindAlias(f0) && !isPlistVisAlias(f0) && PLIST_FINITE_NUM_RE.test(f1);
}

function parsePlistEdgeLine(rest, warnings, lineNo) {
    // Scan pipe-separated slots 0..5 (`vis | kind | sal | subject | predicate | object`),
    // or 0..4 when `vis` was omitted (`kind | sal | subject | predicate | object`),
    // then optional `| k=v` slots until the FIRST `| f:` (or `| fact:`, case-insensitive),
    // after which all remaining characters on the line belong verbatim to `fact_text` (no escaping!).
    const fields = [];
    let factText = null;
    let i = 0;
    let fieldStart = 0;

    while (i <= rest.length) {
        const atEnd = i === rest.length;
        const ch = atEnd ? '' : rest[i];
        if (!atEnd && ch === '\\' && i + 1 < rest.length && PIPE_ESCAPE_CHARS.has(rest[i + 1])) {
            i += 2;
            continue;
        }
        if (atEnd || ch === '|') {
            const rawField = rest.slice(fieldStart, i);
            const canCheckFactMarker = fields.length >= 6
                || (fields.length === 5 && isOmittedVisPrefix(fields[0], fields[1]));
            if (canCheckFactMarker) {
                const trimmedField = rawField.trim();
                const factMatch = PLIST_FACT_MARKER_RE.exec(trimmedField);
                if (factMatch) {
                    const leadingWsLen = rawField.length - rawField.trimStart().length;
                    const markerLen = rawField.slice(leadingWsLen).indexOf(':') + 1;
                    factText = rest.slice(fieldStart + leadingWsLen + markerLen).trim();
                    break;
                }
            }
            fields.push(rawField);
            if (atEnd) break;
            fieldStart = i + 1;
        }
        i += 1;
    }

    if (fields.length < 5 || factText === null) {
        warnings.push(`Dropped malformed/truncated PList E: line ${lineNo}: expected 6 fields and "| f: <fact_text>".`);
        return null;
    }
    if (!factText) {
        warnings.push(`Dropped PList E: line ${lineNo}: empty fact_text after "| f:".`);
        return null;
    }

    const rawF0 = unescapeDelimitedToken(fields[0].trim(), PIPE_ESCAPE_CHARS).toLowerCase();
    const rawF1 = unescapeDelimitedToken(fields[1].trim(), PIPE_ESCAPE_CHARS).toLowerCase();
    const rawF2 = unescapeDelimitedToken(fields[2].trim(), PIPE_ESCAPE_CHARS).trim();

    if (isPlistKindAlias(rawF0) && !isPlistVisAlias(rawF0)) {
        if (isPlistVisAlias(rawF1)) {
            const tmp = fields[0];
            fields[0] = fields[1];
            fields[1] = tmp;
            warnings.push(`Swapped inverted PList E: columns "${rawF0} | ${rawF1}" on line ${lineNo}.`);
        } else if (PLIST_FINITE_NUM_RE.test(rawF1)) {
            fields.unshift('secret');
            warnings.push(`Detected omitted visibility column on PList E: line ${lineNo} ("${rawF0} | ${rawF1}"); defaulted fail-closed to "secret".`);
        } else {
            warnings.push(`Dropped misaligned PList E: line ${lineNo}: "${rawF0} | ${rawF1} | ${rawF2}" does not align with "vis | kind | sal".`);
            return null;
        }
    }

    if (fields.length < 6) {
        warnings.push(`Dropped malformed/truncated PList E: line ${lineNo}: expected 6 fields and "| f: <fact_text>".`);
        return null;
    }

    const visToken = unescapeDelimitedToken(fields[0].trim(), PIPE_ESCAPE_CHARS).toLowerCase();
    const kindToken = unescapeDelimitedToken(fields[1].trim(), PIPE_ESCAPE_CHARS).toLowerCase();
    const salRaw = unescapeDelimitedToken(fields[2].trim(), PIPE_ESCAPE_CHARS).trim();
    const subject = unescapeDelimitedToken(fields[3].trim(), PIPE_ESCAPE_CHARS).trim();
    const predicate = unescapeDelimitedToken(fields[4].trim(), PIPE_ESCAPE_CHARS).trim();
    const rawObjField = fields[5].trim();
    let object = unescapeDelimitedToken(rawObjField, PIPE_ESCAPE_CHARS).trim();
    let kvStartIdx = 6;
    if (PLIST_OPT_KV_PREFIX_RE.test(rawObjField)) {
        warnings.push(`Detected omitted empty object column before "${truncateSurrogateSafe(rawObjField, 32)}" on PList E: line ${lineNo}; treated object as empty and parsed as option.`);
        object = '';
        kvStartIdx = 5;
    }

    const edge = {
        visibility: visToken === ''
            ? 'public'
            : (isPlistVisAlias(visToken)
                ? PLIST_VIS_ALIASES[visToken]
                : visToken),
        edge_kind: kindToken === ''
            ? undefined
            : (isPlistKindAlias(kindToken)
                ? PLIST_KIND_ALIASES[kindToken]
                : kindToken),
        subject,
        predicate,
        object,
        fact_text: factText,
        epistemics: [],
    };
    if (salRaw !== '') {
        const parsedSal = Number(salRaw);
        edge.base_salience = Number.isFinite(parsedSal) ? parsedSal : salRaw;
    }

    for (let fIdx = kvStartIdx; fIdx < fields.length; fIdx++) {
        const tok = fields[fIdx].trim();
        if (!tok) continue;
        const eqIdx = tok.indexOf('=');
        if (eqIdx <= 0) {
            warnings.push(`Ignored malformed PList E: option "${tok}" on line ${lineNo}: expected "key=value".`);
            continue;
        }
        const key = tok.slice(0, eqIdx).trim().toLowerCase();
        const rawVal = tok.slice(eqIdx + 1).trim();
        const val = unescapeDelimitedToken(rawVal, PIPE_ESCAPE_CHARS).trim();
        switch (key) {
            case 'id':
                if (val) edge.temp_id = val;
                break;
            case 'm':
                if (val !== '') {
                    const parsedMes = Number(val);
                    edge.source_mes_id = Number.isFinite(parsedMes) ? parsedMes : val;
                }
                break;
            case 'st': {
                const stLower = val.toLowerCase();
                if (stLower) {
                    edge.thread_status = Object.prototype.hasOwnProperty.call(PLIST_THREAD_STATUS_ALIASES, stLower)
                        ? PLIST_THREAD_STATUS_ALIASES[stLower]
                        : val;
                }
                break;
            }
            case 'arc':
                if (val) edge.arc_id = val;
                break;
            case 'cb':
                if (val) edge.caused_by = val;
                break;
            case 'do':
                if (val !== '') {
                    const parsedDo = Number(val);
                    edge.day_offset = Number.isFinite(parsedDo) ? parsedDo : val;
                }
                break;
            case 'tr':
                if (val) edge.event_time_ref = val;
                break;
            case 'loc':
                if (val) edge.scene_location = val;
                break;
            case 'ep':
                if (rawVal) {
                    edge.epistemics.push(...parsePlistEpistemics(rawVal, warnings, lineNo));
                }
                break;
            default:
                warnings.push(`Ignored unknown PList E: option "${key}" on line ${lineNo}.`);
                break;
        }
    }

    return edge;
}

/**
 * Parses bracket-free 1-line-per-record PList extraction lines (`M:`/`E:`/`BF:`/`S:`/`U:` or `NONE`).
 * Preserves partial-line survival (valid lines commit while malformed/truncated lines warn & drop)
 * and keeps `fact_text` and `believed_fact` verbatim after their final markers.
 */
export function parsePlistExtractionLines(rawText, { finishReason = '' } = {}) {
    const warnings = [];
    const fenced = stripPlistCodeFences(rawText);
    warnings.push(...fenced.warnings);
    const cleaned = fenced.text;
    if (!cleaned) {
        return { ok: false, error: 'Empty PList extraction reply.', warnings };
    }

    if (PLIST_EMPTY_TOKEN_RE.test(cleaned)) {
        return {
            ok: true,
            value: {
                story_time_label: '',
                days_elapsed: 0,
                time_skip_unspecified: false,
                scene_location: '',
                present_characters: [],
                new_edges: [],
                supersede_edges: [],
                thread_updates: [],
            },
            warnings,
        };
    }

    const lines = cleaned.split('\n');
    const isLengthTruncated = String(finishReason ?? '').trim().toLowerCase() === 'length';
    const hasTrailingNewline = /\r?\n[ \t]*$/.test(String(rawText ?? ''));
    let activeLineEnd = lines.length;
    if (isLengthTruncated && !hasTrailingNewline) {
        while (activeLineEnd > 0 && !lines[activeLineEnd - 1].trim()) {
            activeLineEnd -= 1;
        }
        if (activeLineEnd > 0) {
            warnings.push(`Dropped truncated trailing PList line ${activeLineEnd} (finish_reason=length).`);
            activeLineEnd -= 1;
        }
    }

    const delta = {
        story_time_label: '',
        days_elapsed: 0,
        time_skip_unspecified: false,
        scene_location: '',
        present_characters: [],
        new_edges: [],
        supersede_edges: [],
        thread_updates: [],
    };
    let validRecordCount = 0;
    let lastParsedEdge = null;
    let seenMeta = false;

    for (let idx = 0; idx < activeLineEnd; idx++) {
        const lineNo = idx + 1;
        const line = lines[idx];
        if (!line.trim()) continue;
        const match = PLIST_RECORD_LINE_RE.exec(line);
        if (!match) {
            warnings.push(`Ignored unrecognized PList line ${lineNo}: "${truncateSurrogateSafe(line.trim(), 80)}".`);
            lastParsedEdge = null;
            continue;
        }
        const tag = match[1];
        const rest = String(match[2] ?? '').trim();

        if (tag === 'M') {
            lastParsedEdge = null;
            if (!rest) {
                warnings.push(`Dropped empty PList M: line ${lineNo}.`);
                continue;
            }
            const parts = splitEscapedRaw(rest, '|').map(p => p.trim());
            const timeLabel = unescapeDelimitedToken(parts[0] || '', PIPE_ESCAPE_CHARS).trim();
            const sceneLoc = parts.length > 1 ? unescapeDelimitedToken(parts[1], PIPE_ESCAPE_CHARS).trim() : '';
            if (timeLabel) delta.story_time_label = timeLabel;
            if (sceneLoc) delta.scene_location = sceneLoc;

            let kvStartIdx = 3;
            if (parts.length > 2 && parts[2]) {
                if (/^(?:de|tsu|pc)=|^(?:f|fact):/i.test(parts[2])) {
                    kvStartIdx = 2;
                } else {
                    const chars = splitEscapedRaw(parts[2], ',')
                        .map(c => unescapeDelimitedToken(c.trim(), COMMA_PIPE_ESCAPE_CHARS).trim())
                        .filter(Boolean);
                    delta.present_characters.push(...chars);
                }
            }
            for (let pIdx = kvStartIdx; pIdx < parts.length; pIdx++) {
                const tok = parts[pIdx];
                if (!tok) continue;
                if (/^(?:f|fact):/i.test(tok)) {
                    warnings.push(`Ignored stray "| f:" field on PList M: line ${lineNo} (M: accepts metadata only, never a fact summary).`);
                    continue;
                }
                const eqIdx = tok.indexOf('=');
                if (eqIdx <= 0) {
                    warnings.push(`Ignored malformed PList M: option "${tok}" on line ${lineNo}.`);
                    continue;
                }
                const key = tok.slice(0, eqIdx).trim().toLowerCase();
                const rawVal = tok.slice(eqIdx + 1).trim();
                const val = unescapeDelimitedToken(rawVal, PIPE_ESCAPE_CHARS).trim();
                if (key === 'de') {
                    const parsedDays = Number(val);
                    const daysVal = (val !== '' && Number.isFinite(parsedDays)) ? parsedDays : val;
                    if (typeof daysVal === 'number' && daysVal > 0) {
                        if (seenMeta && delta.time_skip_unspecified) {
                            delta.time_skip_unspecified = false;
                            delta.days_elapsed = daysVal;
                        } else if (seenMeta) {
                            delta.days_elapsed = (typeof delta.days_elapsed === 'number' ? delta.days_elapsed : 0) + daysVal;
                        } else {
                            delta.days_elapsed = daysVal;
                        }
                    } else if (!seenMeta || delta.days_elapsed === 0) {
                        delta.days_elapsed = daysVal;
                    }
                } else if (key === 'tsu') {
                    const low = val.toLowerCase();
                    if (low === '1' || low === 'true') {
                        delta.time_skip_unspecified = true;
                        delta.days_elapsed = 0;
                    } else if (low === '0' || low === 'false') {
                        delta.time_skip_unspecified = false;
                    } else {
                        delta.time_skip_unspecified = val;
                    }
                } else if (key === 'pc') {
                    const chars = splitEscapedRaw(rawVal, ',')
                        .map(c => unescapeDelimitedToken(c.trim(), COMMA_PIPE_ESCAPE_CHARS).trim())
                        .filter(Boolean);
                    delta.present_characters.push(...chars);
                } else {
                    warnings.push(`Ignored unknown PList M: option "${key}" on line ${lineNo}.`);
                }
            }
            seenMeta = true;
            validRecordCount += 1;
            continue;
        }

        if (tag === 'E') {
            const edge = parsePlistEdgeLine(rest, warnings, lineNo);
            if (!edge) {
                lastParsedEdge = null;
                continue;
            }
            delta.new_edges.push(edge);
            lastParsedEdge = edge;
            validRecordCount += 1;
            continue;
        }

        if (tag === 'BF') {
            if (!lastParsedEdge) {
                warnings.push(`Dropped orphan PList BF: line ${lineNo}: must immediately follow a valid E: line.`);
                continue;
            }
            const sepIdx = findFirstUnescapedChar(rest, '|');
            if (sepIdx === -1) {
                warnings.push(`Dropped malformed PList BF: line ${lineNo}: missing "|" delimiter.`);
                continue;
            }
            const holderRaw = unescapeDelimitedToken(rest.slice(0, sepIdx).trim(), PIPE_ESCAPE_CHARS).trim();
            const believedFact = rest.slice(sepIdx + 1).trim();
            if (!holderRaw || !believedFact) {
                warnings.push(`Dropped malformed PList BF: line ${lineNo}: empty holder or believed_fact.`);
                continue;
            }
            const holderKey = normalizeLookupKey(holderRaw);
            const targetEp = lastParsedEdge.epistemics.find(
                ep => normalizeLookupKey(ep.holder) === holderKey,
            );
            if (!targetEp) {
                if (lastParsedEdge.epistemics.length >= MAX_EPISTEMICS_PER_EDGE) {
                    warnings.push(`Dropped PList BF: line ${lineNo} for "${holderRaw}": preceding E: edge already at epistemic cap (${MAX_EPISTEMICS_PER_EDGE}).`);
                    continue;
                }
                // Zero-secret-leak rescue: `false_belief` is excluded from TRUTH_EPISTEMIC_STATES across
                // `core/episodic-ledger/{epistemic,query}.mjs` (redacts truth factText, eventTime, relativeAge,
                // dot-products, and entityDf). Rescue strictly when Holder is omitted from ep=, believed_fact
                // is non-empty, and BF: immediately follows a valid E: line — never overwrite dw/ps/tb.
                lastParsedEdge.epistemics.push({
                    holder: holderRaw,
                    epistemic_state: 'false_belief',
                    believed_fact: believedFact,
                });
                warnings.push(`Rescued PList BF: line ${lineNo} for unlisted holder "${holderRaw}" as false_belief (declare "${holderRaw}:fb" in ep=).`);
                continue;
            }
            if (targetEp.epistemic_state !== 'false_belief') {
                warnings.push(`Ignored PList BF: line ${lineNo} for "${holderRaw}": epistemic_state is "${targetEp.epistemic_state}", not "false_belief".`);
                continue;
            }
            if (targetEp.believed_fact) {
                warnings.push(`Replaced duplicate PList BF: line ${lineNo} for "${holderRaw}".`);
            }
            targetEp.believed_fact = believedFact;
            continue;
        }

        if (tag === 'S') {
            lastParsedEdge = null;
            const parts = splitEscapedRaw(rest, '|').map(p => unescapeDelimitedToken(p.trim(), PIPE_ESCAPE_CHARS).trim());
            const edgeId = parts[0] || '';
            if (!edgeId) {
                warnings.push(`Dropped malformed PList S: line ${lineNo}: missing edge_id.`);
                continue;
            }
            const sup = { edge_id: edgeId };
            if (parts.length > 1 && parts[1]) {
                sup.superseded_by = parts[1];
            }
            if (parts.length > 2 && parts[2]) {
                const reasonLow = parts[2].toLowerCase();
                sup.reason = Object.prototype.hasOwnProperty.call(PLIST_SUP_REASON_ALIASES, reasonLow)
                    ? PLIST_SUP_REASON_ALIASES[reasonLow]
                    : parts[2];
            }
            if (parts.length > 3 && parts.slice(3).some(Boolean)) {
                warnings.push(`Ignored extra trailing field(s) on PList S: line ${lineNo}.`);
            }
            delta.supersede_edges.push(sup);
            validRecordCount += 1;
            continue;
        }

        if (tag === 'U') {
            lastParsedEdge = null;
            const parts = splitEscapedRaw(rest, '|').map(p => unescapeDelimitedToken(p.trim(), PIPE_ESCAPE_CHARS).trim());
            const edgeId = parts[0] || '';
            const statusRaw = parts[1] || '';
            if (!edgeId || !statusRaw) {
                warnings.push(`Dropped malformed PList U: line ${lineNo}: expected "edge_id | thread_status".`);
                continue;
            }
            const statusLow = statusRaw.toLowerCase();
            const tu = {
                edge_id: edgeId,
                thread_status: Object.prototype.hasOwnProperty.call(PLIST_THREAD_STATUS_ALIASES, statusLow)
                    ? PLIST_THREAD_STATUS_ALIASES[statusLow]
                    : statusRaw,
            };
            if (parts.length > 2 && parts[2]) {
                tu.caused_by = parts[2];
            }
            if (parts.length > 3 && parts.slice(3).some(Boolean)) {
                warnings.push(`Ignored extra trailing field(s) on PList U: line ${lineNo}.`);
            }
            delta.thread_updates.push(tu);
            validRecordCount += 1;
        }
    }

    if (validRecordCount === 0) {
        return {
            ok: false,
            error: 'No valid PList delta records found in extraction reply.',
            warnings,
        };
    }

    return { ok: true, value: delta, warnings };
}

function looksLikeJsonPayload(effectiveText) {
    const trimmed = String(effectiveText ?? '').trim();
    if (!trimmed) return false;
    if (PLIST_JSON_FENCE_RE.test(trimmed)) return true;
    return /^[\{\[]/.test(trimmed);
}

function shouldParseAsPlist(effectiveText, wireFormat) {
    const mode = String(wireFormat ?? 'auto').trim().toLowerCase();
    if (mode === 'json') return false;
    if (looksLikeJsonPayload(effectiveText)) return false;
    if (mode === 'plist') return true;
    const unfenced = stripPlistCodeFences(String(effectiveText ?? '').trim()).text;
    if (!unfenced) return false;
    if (PLIST_EMPTY_TOKEN_RE.test(unfenced)) return true;
    if (PLIST_JSON_ROOT_LINE_RE.test(unfenced)) return false;
    return PLIST_ANY_LINE_DETECTOR_RE.test(unfenced);
}

function extractPlistNonVerbatimLinePortion(line) {
    const match = PLIST_RECORD_LINE_RE.exec(line);
    if (!match) return line;
    const tag = match[1];
    const rest = String(match[2] ?? '');
    if (tag === 'BF') {
        const sepIdx = findFirstUnescapedChar(rest, '|');
        return sepIdx === -1 ? rest : rest.slice(0, sepIdx);
    }
    if (tag === 'E') {
        let fieldCount = 0;
        let i = 0;
        let fieldStart = 0;
        let omittedVis = false;
        let f0 = '';
        while (i <= rest.length) {
            const atEnd = i === rest.length;
            const ch = atEnd ? '' : rest[i];
            if (!atEnd && ch === '\\' && i + 1 < rest.length && PIPE_ESCAPE_CHARS.has(rest[i + 1])) {
                i += 2;
                continue;
            }
            if (atEnd || ch === '|') {
                const rawField = rest.slice(fieldStart, i);
                if (fieldCount === 0) f0 = rawField;
                else if (fieldCount === 1) omittedVis = isOmittedVisPrefix(f0, rawField);
                if (fieldCount >= 6 || (fieldCount === 5 && omittedVis)) {
                    if (PLIST_FACT_MARKER_RE.test(rawField.trim())) {
                        return rest.slice(0, fieldStart);
                    }
                }
                fieldCount += 1;
                if (atEnd) break;
                fieldStart = i + 1;
            }
            i += 1;
        }
    }
    return line;
}

function hasUnclosedReasoningTagForPlist(text) {
    const unfenced = stripPlistCodeFences(String(text ?? '').trim()).text;
    if (!unfenced || !PLIST_REASONING_OPEN_TAG_RE.test(unfenced)) return false;
    const lines = unfenced.split('\n');
    for (const line of lines) {
        if (!line.trim()) continue;
        const prefixToScan = extractPlistNonVerbatimLinePortion(line);
        if (PLIST_REASONING_OPEN_TAG_RE.test(prefixToScan)) {
            return true;
        }
    }
    return false;
}

/**
 * Parses and strictly validates an LLM extraction reply against the `v2` delta schema.
 * Dual-mode: accepts BOTH canonical JSON (100% backward-compatible) AND bracket-free
 * PList lines (`M:`/`E:`/`BF:`/`S:`/`U:` or `NONE`). Tolerates `<think>` / `<|channel>thought`
 * blocks and markdown fences, but rejects oversized (>100KB -> 413) or malformed / non-object
 * output (`{ ok: false, error, statusCode: 502 }`).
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
    wireFormat = 'auto',
    finishReason = '',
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
    while (!/^\s*(?:[\{\[]|```|(?:M|E|S|U|BF):(?:[ \t]|$))/.test(effectiveText)) {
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
    // anywhere outside JSON (or outside PList verbatim `| f:` / `BF:` tails) and hit `max_tokens`
    // before closing it, NEVER pluck draft snippets out of the unfinished thought block — fail
    // cleanly with HTTP 502 (H3).
    const parseAsPlist = shouldParseAsPlist(effectiveText, wireFormat);
    const hasUnclosedReasoning = parseAsPlist
        ? hasUnclosedReasoningTagForPlist(effectiveText)
        : hasUnclosedReasoningTagOutsideJson(effectiveText);
    if (hasUnclosedReasoning) {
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

    let parsed = null;
    let parseWarnings = [];
    let firstNonObjectSeen = false;
    let firstNonObjectValue = undefined;
    let sawMalformedCandidate = false;
    let sawTruncatedCandidate = false;

    if (parseAsPlist) {
        const plistAttempt = parsePlistExtractionLines(effectiveText, { finishReason });
        if (!plistAttempt.ok) {
            return {
                ok: false,
                error: plistAttempt.error || 'Malformed PList extraction reply.',
                statusCode: 502,
                warnings: Array.isArray(plistAttempt.warnings) ? plistAttempt.warnings : [],
                delta: null,
            };
        }
        parsed = plistAttempt.value;
        parseWarnings = Array.isArray(plistAttempt.warnings) ? [...plistAttempt.warnings] : [];
    } else {
        const attempt = extractDeltaFromSource(effectiveText);
        parsed = (attempt.ok && isPlainObject(attempt.value)) ? attempt.value : null;
        parseWarnings = (attempt.ok && Array.isArray(attempt.warnings)) ? [...attempt.warnings] : [];
        firstNonObjectSeen = Object.prototype.hasOwnProperty.call(attempt, 'nonObjectValue');
        firstNonObjectValue = firstNonObjectSeen ? attempt.nonObjectValue : undefined;
        sawMalformedCandidate = Boolean(attempt.sawCandidate);
        sawTruncatedCandidate = Boolean(attempt.truncatedJson);
    }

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
        // Detect flattened top-level epistemic fields (e.g. `holder` / `epistemic_state` emitted directly on the edge
        // instead of nested inside `epistemics: [...]`). Always warn loudly; rescue into `epistemics[0]` only when
        // nested `epistemics` is absent/empty so all existing validation, anti-spoofing, and `false_belief` guards run identically.
        const epistemicByHolder = new Map();
        const flatHolderVal = item.holder ?? item.holder_raw ?? item.holderRaw;
        const flatEpStateVal = item.epistemic_state ?? item.epistemicState;
        const flatSourceEntityVal = item.source_entity ?? item.sourceEntity ?? item.source_entity_raw ?? item.sourceEntityRaw;
        const flatBelievedFactVal = item.believed_fact ?? item.believedFact ?? item.believed_fact_text ?? item.believedFactText;
        const hasFlatEpistemicFields = (
            (flatHolderVal !== undefined && flatHolderVal !== null && String(flatHolderVal).trim() !== '')
            || (flatEpStateVal !== undefined && flatEpStateVal !== null && String(flatEpStateVal).trim() !== '')
            || (flatSourceEntityVal !== undefined && flatSourceEntityVal !== null && String(flatSourceEntityVal).trim() !== '')
            || (flatBelievedFactVal !== undefined && flatBelievedFactVal !== null && String(flatBelievedFactVal).trim() !== '')
        );
        const rawNestedEpistemics = Array.isArray(item.epistemics) ? item.epistemics : [];
        let rawEpistemics = rawNestedEpistemics;
        if (hasFlatEpistemicFields) {
            if (rawNestedEpistemics.length === 0) {
                warnings.push(
                    `Detected flattened epistemic field(s) on new_edges[${idx}] ("${subjectRaw}") without nested epistemics[]; rescuing into epistemics[0] for validation.`,
                );
                rawEpistemics = [{
                    holder: flatHolderVal,
                    epistemic_state: flatEpStateVal,
                    source_entity: flatSourceEntityVal,
                    believed_fact: flatBelievedFactVal,
                }];
            } else {
                warnings.push(
                    `Ignored stray flattened epistemic field(s) on new_edges[${idx}] ("${subjectRaw}") because nested epistemics[] is already present.`,
                );
            }
        }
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

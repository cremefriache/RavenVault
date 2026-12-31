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

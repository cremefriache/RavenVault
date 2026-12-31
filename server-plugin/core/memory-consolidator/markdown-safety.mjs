/**
 * RavenVault Memory Consolidator: CommonMark/HTML5/URI/frontmatter injection guards, edge normalization, and human_authored protection.
 */
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeInlineText } from '../doc-compiler.mjs';
import {
    extractTypedLinksFromBody,
    inspectMarkdownNote,
    normalizeLookupKey,
    parseMarkdownNote,
    splitWikilinkTarget,
} from '../markdown-parser.mjs';
import { normalizeNarrativeClock, sanitizeEventDay, sanitizeEventTimeLabel } from '../temporal-anchor.mjs';

export const HISTORICAL_SECTION_HEADING = '## Historical & Superseded State';

export const HISTORICAL_START_MARKER = '<!-- ravenvault:historical:start -->';

export const HISTORICAL_END_MARKER = '<!-- ravenvault:historical:end -->';

export const MAX_HISTORICAL_BULLETS_PER_NOTE = 40;

export const AUTHORIZED_EPISTEMIC_STATES = new Set([
    'direct_witness',
    'present_in_scene',
    'told_by',
]);

export const MAX_LLM_REPLY_CHARS = 100_000;

export const MAX_NOTE_FILE_BYTES = 2_000_000;

export const MAX_FM_STRIP_PASSES = 8;

export const MIN_LLM_PROSE_RETENTION_RATIO = 0.80;

export const HUMAN_AUTHORED_MARKER_RE = /<!--\s*human_authored\s*-->/i;

export const MANAGED_HISTORICAL_MARKER_RE = /<!--\s*ravenvault:historical:(?:start|end)\s*-->/i;

export const RV_EDGE_ANY_MARKER_RE = /<!--\s*rv-edge:/i;

export const RV_EDGE_MARKER_RE = /<!--\s*rv-edge:([^\s>]+)\s*-->/g;

export const RV_COMPACTED_HEADER_RE = /^<!--\s*rv-compacted:(\d+)\s*-->$/i;

export const LEADING_FM_DELIM_RE = /^---[ \t]*(?:\n|$)/;

export const LEADING_FM_DELIM_RAW_RE = /^---[ \t]*(?:\r?\n|\r|$)/;

export function toFiniteNumber(value, fallback = 0) {
    if (value === null || value === undefined || value === '') return fallback;
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

export function sha256Buffer(buf) {
    return createHash('sha256').update(buf).digest('hex');
}

export function normalizePredicateName(raw) {
    return String(raw ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_')
        .replace(/[^a-z0-9_]+/g, '')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
}

export function sanitizeEdgeIdForMarker(rawEdgeId) {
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
export function escapeHistoricalMarkdownText(text) {
    return escapePromptTokens(escapeHtmlCommentTokens(String(text ?? '')))
        .replace(/\[(?=\[)/g, '[\u200B')
        .replace(/\](?=\])/g, ']\u200B')
        .replace(/:(?=:)/g, ':\u200B');
}

export function normalizeEdgeVisibility(rawVis) {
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

export function canNewerVisibilitySupersedeOlder(olderVis, newerVis) {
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

export function isHumanAuthoredEdge(edge) {
    const origin = normalizeEdgeOrigin(edge?.origin);
    return origin === 'manual' || origin === 'edited';
}

export function normalizeEdgeRecord(raw, inputOrder = 0) {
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

export function compareEdgeRecency(a, b) {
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

export function isStrictlyNewerEdge(candidateNewer, candidateOlder) {
    if (candidateNewer.validFromTick !== candidateOlder.validFromTick) {
        return candidateNewer.validFromTick > candidateOlder.validFromTick;
    }
    return candidateNewer.sourceMesId > candidateOlder.sourceMesId;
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
export function findManagedHistoricalBlockBounds(rawContent) {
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

export function inspectFrontmatterOnly(rawContent) {
    return inspectMarkdownNote({
        content: rawContent,
        maxSectionTokens: 1_000_000,
    });
}

/**
 * Extracts raw YAML frontmatter prefix verbatim (preserving exact bytes, comments, and line endings).
 */
export function extractRawFrontmatterPrefix(rawContent) {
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
export function extractInlineProtectedSections(bodyNormalized) {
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

export function classifyFrontmatterLockValue(rawValue) {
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

export function normalizeRelVaultLinkKey(rawTarget) {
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

export function resolvePlanSourceDir(planRelPath) {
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

export function stripManagedHistoricalSection(markdownBody, { stripUnmarkedHeading = false } = {}) {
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

export function stripDelimitedBlocksLinear(text, openTag, closeTag, { caseInsensitive = false } = {}) {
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

export function measureProseLength(markdownBody) {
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
export function stripOuterMarkdownFence(text) {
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

export function detectNewlyIntroducedUnsafeTokens(origProse, candProse) {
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

export function collectObsidianEmbeds(nonCodeText, planSourceDir = '') {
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

export function collectMarkdownLinkTargets(nonCodeText, planSourceDir = '') {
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

export function computeDualMaskedProse(markdownBody) {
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

export function collectBodyTypedAndPlainLinks(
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

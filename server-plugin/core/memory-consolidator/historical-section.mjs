/**
 * RavenVault Memory Consolidator: Idempotent Historical & Superseded State markdown section reconciliation.
 */
import { sanitizeInlineText } from '../doc-compiler.mjs';
import { sanitizeEventTimeLabel } from '../temporal-anchor.mjs';
import {
    escapeHistoricalMarkdownText,
    findManagedHistoricalBlockBounds,
    HISTORICAL_END_MARKER,
    HISTORICAL_SECTION_HEADING,
    HISTORICAL_START_MARKER,
    inspectHumanAuthoredProtection,
    MAX_HISTORICAL_BULLETS_PER_NOTE,
    RV_COMPACTED_HEADER_RE,
    RV_EDGE_MARKER_RE,
    sanitizeEdgeIdForMarker,
} from './markdown-safety.mjs';

export function formatHistoricalTimeSpan(entry) {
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

export function collectExistingHistoricalEdgeIds(rawContent) {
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

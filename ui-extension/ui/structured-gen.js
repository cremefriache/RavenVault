/**
 * RavenVault UI: RP sampler YAML stripping, safe structured/text completion overrides, and ST Active API generation runner (Layer 2).
 */
import { stBridge } from './st-bridge.js';
import { escapeStMacros } from './text-utils.js';

export const RP_SAMPLER_ADDITIONAL_BODY_KEYS = new Set([
    'temperature',
    'frequency_penalty',
    'presence_penalty',
    'repetition_penalty',
    'repetition_penalty_range',
    'repetition_decay',
    'encoder_repetition_penalty',
    'rep_pen',
    'rep_pen_range',
    'rep_pen_slope',
    'repeat_penalty',
    'repeat_last_n',
    'dry_multiplier',
    'dry_base',
    'dry_allowed_length',
    'dry_penalty_last_n',
    'dry_sequence_breakers',
    'xtc_threshold',
    'xtc_probability',
    'dynamic_temperature',
    'dynatemp_mode',
    'dynatemp_min',
    'dynatemp_max',
    'dynatemp_low',
    'dynatemp_high',
    'dynatemp_range',
    'dynatemp_exponent',
    'smoothing_factor',
    'smoothing_curve',
    'mirostat',
    'mirostat_mode',
    'mirostat_tau',
    'mirostat_eta',
    'penalty_alpha',
    'skew',
    'adaptive_target',
    'adaptive_decay',
    'no_repeat_ngram_size',
    'guidance_scale',
    'negative_prompt',
    'banned_tokens',
    'banned_strings',
    'custom_token_bans',
    'logit_bias',
    'grammar',
    'grammar_string',
    'guided_grammar',
    'grammar_retain_state',
    'json_schema',
    'guided_json',
    'ban_eos_token',
    'ignore_eos',
    'min_tokens',
    'min_length',
    'minimum_message_content_tokens',
    'stop',
    'stop_sequence',
    'stop_sequences',
    'stopping_strings',
]);

export const RP_SAMPLER_NESTED_CONTAINERS = new Set([
    'extra_body',
    'generationconfig',
    'options',
]);

export function escapeRegExpLiteral(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isYamlContentLine(line) {
    const t = line.trim();
    return Boolean(t) && !t.startsWith('#') && t !== '---' && t !== '...';
}

export function trimYamlBlankBoundaryLines(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && !lines[start].trim()) start++;
    while (end > start && !lines[end - 1].trim()) end--;
    return lines.slice(start, end);
}

export function stripYamlInlineComment(text) {
    let out = '';
    let inSingle = false;
    let inDouble = false;
    let atScalarStart = true;
    let tokenStart = '';
    let tokenLen = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inSingle) {
            out += ch;
            if (ch === '\'') {
                if (text[i + 1] === '\'') {
                    out += text[++i];
                } else {
                    inSingle = false;
                    atScalarStart = false;
                    tokenStart = '';
                    tokenLen = 0;
                }
            }
            continue;
        }
        if (inDouble) {
            out += ch;
            if (ch === '\\') {
                if (i + 1 < text.length) out += text[++i];
                continue;
            }
            if (ch === '"') {
                inDouble = false;
                atScalarStart = false;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '#' && (i === 0 || /[ \t\r\n]/.test(text[i - 1]))) {
            // Strip comment strictly through end-of-line (never to EOF on multiline flow blocks!).
            while (i < text.length && text[i] !== '\n') i++;
            if (i < text.length && text[i] === '\n') {
                out += '\n';
                atScalarStart = true;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '\'' && atScalarStart) {
            inSingle = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            out += ch;
            continue;
        }
        if (ch === '"' && atScalarStart) {
            inDouble = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            out += ch;
            continue;
        }
        out += ch;
        if (ch === '\n' || ch === '\r' || ch === '{' || ch === '[' || ch === ',' || ch === ':') {
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ' ' || ch === '\t') {
            if (tokenLen > 0) {
                if (
                    tokenStart === '&'
                    || tokenStart === '!'
                    || (tokenLen === 1 && (tokenStart === '-' || tokenStart === '?'))
                ) {
                    atScalarStart = true;
                }
                tokenStart = '';
                tokenLen = 0;
            }
        } else {
            if (tokenLen === 0) tokenStart = ch;
            tokenLen += 1;
            atScalarStart = false;
        }
    }
    return out;
}

export function advanceYamlFlowState(text, state) {
    let atScalarStart = state.atScalarStart !== false;
    let tokenStart = '';
    let tokenLen = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (state.inSingle) {
            if (ch === '\'') {
                if (text[i + 1] === '\'') i++;
                else {
                    state.inSingle = false;
                    atScalarStart = false;
                    tokenStart = '';
                    tokenLen = 0;
                }
            }
            continue;
        }
        if (state.inDouble) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') {
                state.inDouble = false;
                atScalarStart = false;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '#' && (i === 0 || /[ \t\r\n]/.test(text[i - 1]))) {
            break;
        }
        // Only enter quoted scalars at valid YAML scalar boundaries (never on apostrophes/quotes
        // inside plain scalars like `Don't write purple prose` or `Alice's campaign`), and only
        // open flow containers at depth 0 when they begin the scalar (never mid-plain-scalar `[OOC]`).
        if (ch === '\'' && atScalarStart) {
            state.inSingle = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if (ch === '"' && atScalarStart) {
            state.inDouble = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if ((ch === '[' || ch === '{') && (state.depth > 0 || atScalarStart)) {
            state.depth += 1;
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if ((ch === ']' || ch === '}') && state.depth > 0) {
            state.depth = Math.max(0, state.depth - 1);
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
            continue;
        }
        if (state.depth > 0 && (ch === ',' || ch === ':')) {
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ' ' || ch === '\t') {
            if (tokenLen > 0) {
                if (
                    tokenStart === '&'
                    || tokenStart === '!'
                    || (tokenLen === 1 && (tokenStart === '-' || tokenStart === '?'))
                ) {
                    atScalarStart = true;
                }
                tokenStart = '';
                tokenLen = 0;
            }
        } else {
            if (tokenLen === 0) tokenStart = ch;
            tokenLen += 1;
            atScalarStart = false;
        }
    }
    // Across newlines inside a flow collection, the next line can start a new quoted/flow token
    // if the previous line ended at a boundary (e.g. `,`, `:`, `{`, `[`).
    state.atScalarStart = state.depth > 0 ? atScalarStart : false;
}

export function extractYamlAnchors(text) {
    const anchors = [];
    const anchorRe = /(?:^|[\s:,[\]{}])&([^\s,[\]{}]+)/g;
    let m;
    while ((m = anchorRe.exec(text)) !== null) {
        anchors.push(m[1]);
    }
    return anchors;
}

export function textReferencesYamlAnchor(text, anchorName) {
    const escaped = escapeRegExpLiteral(anchorName);
    const aliasRe = new RegExp(`(?:^|[\\s:,[\\]{}])\\*${escaped}(?=[\\s,[\\]{}#:]|$)`);
    return aliasRe.test(text);
}

export function resolveDocumentYamlAnchors(allBlocks) {
    let changed = true;
    while (changed) {
        changed = false;
        const keptText = allBlocks
            .filter(b => !b.strip)
            .map(b => b.lines.join('\n'))
            .join('\n');
        for (const block of allBlocks) {
            if (!block.strip) continue;
            const anchors = extractYamlAnchors(block.lines.join('\n'));
            if (anchors.some(a => textReferencesYamlAnchor(keptText, a))) {
                block.strip = false;
                changed = true;
            }
        }
    }
}

export function stripRpKeysFromYamlFlowMapping(flowText, { recurseNested = true, externalKeptText = '' } = {}) {
    const trimmed = stripYamlInlineComment(String(flowText ?? '')).trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return flowText;
    const inner = trimmed.slice(1, -1);
    const entries = [];
    let start = 0;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let atScalarStart = true;
    let tokenStart = '';
    let tokenLen = 0;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (inSingle) {
            if (ch === '\'') {
                if (inner[i + 1] === '\'') i++;
                else {
                    inSingle = false;
                    atScalarStart = false;
                    tokenStart = '';
                    tokenLen = 0;
                }
            }
            continue;
        }
        if (inDouble) {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '"') {
                inDouble = false;
                atScalarStart = false;
                tokenStart = '';
                tokenLen = 0;
            }
            continue;
        }
        if (ch === '\'' && atScalarStart) {
            inSingle = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === '"' && atScalarStart) {
            inDouble = true;
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === '{' || ch === '[') {
            depth++;
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === '}' || ch === ']') {
            depth = Math.max(0, depth - 1);
            atScalarStart = false;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ',' && depth === 0) {
            entries.push(inner.slice(start, i));
            start = i + 1;
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ',' || ch === ':' || ch === '\n' || ch === '\r') {
            atScalarStart = true;
            tokenStart = '';
            tokenLen = 0;
        } else if (ch === ' ' || ch === '\t') {
            if (tokenLen > 0) {
                if (tokenStart === '&' || tokenStart === '!') {
                    atScalarStart = true;
                }
                tokenStart = '';
                tokenLen = 0;
            }
        } else {
            if (tokenLen === 0) tokenStart = ch;
            tokenLen += 1;
            atScalarStart = false;
        }
    }
    if (start < inner.length) {
        entries.push(inner.slice(start));
    }

    const parsedEntries = entries
        .map(raw => raw.trim())
        .filter(Boolean)
        .map(entry => {
            const quotedMatch = entry.match(/^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')[ \t]*:(.*)$/s);
            const unquotedMatch = !quotedMatch ? entry.match(/^([A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*$)$/s) : null;
            const key = quotedMatch
                ? String(quotedMatch[1] ?? quotedMatch[2] ?? '').toLowerCase()
                : unquotedMatch
                    ? String(unquotedMatch[1] ?? '').toLowerCase()
                    : null;
            const rawVal = quotedMatch ? String(quotedMatch[3] ?? '').trim() : unquotedMatch ? String(unquotedMatch[2] ?? '').trim() : '';
            if (key && recurseNested && RP_SAMPLER_NESTED_CONTAINERS.has(key) && rawVal.startsWith('{') && rawVal.endsWith('}')) {
                const nestedStripped = stripRpKeysFromYamlFlowMapping(rawVal, { recurseNested: false, externalKeptText });
                if (!nestedStripped) {
                    return { strip: true, lines: [entry], entry };
                }
                const keyPrefix = entry.slice(0, entry.indexOf(':') + 1);
                const rebuilt = `${keyPrefix} ${nestedStripped}`;
                return { strip: false, lines: [rebuilt], entry: rebuilt };
            }
            return {
                strip: Boolean(key && RP_SAMPLER_ADDITIONAL_BODY_KEYS.has(key)),
                lines: [entry],
                entry,
            };
        });

    if (externalKeptText) {
        parsedEntries.push({ strip: false, lines: [externalKeptText], synthetic: true });
    }
    resolveDocumentYamlAnchors(parsedEntries);
    const kept = parsedEntries.filter(e => !e.strip && !e.synthetic).map(e => e.entry);
    return kept.length > 0 ? `{ ${kept.join(', ')} }` : '';
}

export function matchYamlMappingKeyLine(line, baseIndent) {
    const quotedRe = new RegExp(`^ {${baseIndent}}(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^']|'')*)')[ \\t]*:(?:[ \\t]*(.*))?$`);
    const qm = line.match(quotedRe);
    if (qm) {
        return {
            key: String(qm[1] ?? qm[2] ?? '').toLowerCase(),
            rawRest: String(qm[3] ?? ''),
        };
    }
    const unquotedRe = new RegExp(`^ {${baseIndent}}([A-Za-z0-9_.-]+)[ \\t]*:(?:[ \\t]+(.*)|[ \\t]*$)$`);
    const um = line.match(unquotedRe);
    if (um) {
        return {
            key: String(um[1] ?? '').toLowerCase(),
            rawRest: String(um[2] ?? ''),
        };
    }
    return null;
}

export function parseYamlMappingBlocks(lines, baseIndent = 0, { recurseNested = true } = {}) {
    const indentPrefix = ' '.repeat(baseIndent);
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const m = matchYamlMappingKeyLine(line, baseIndent);
        if (!m) {
            blocks.push({ key: null, strip: false, lines: [line], children: null });
            i++;
            continue;
        }
        const key = m.key;
        const rawRest = m.rawRest;
        const restWithoutComment = stripYamlInlineComment(rawRest).trim();
        const blockLines = [line];
        const flowState = { depth: 0, inSingle: false, inDouble: false, atScalarStart: true };
        advanceYamlFlowState(rawRest, flowState);
        const allowSameIndentSeq = flowState.depth === 0
            && !flowState.inSingle
            && !flowState.inDouble
            && /^(?:&[^\s,[\]{}]+|![^\s,[\]{}]*|\s)*$/.test(restWithoutComment);
        i++;

        const trailingTrivia = [];
        while (i < lines.length) {
            const next = lines[i];
            if (flowState.depth > 0 || flowState.inSingle || flowState.inDouble) {
                blockLines.push(...trailingTrivia, next);
                trailingTrivia.length = 0;
                advanceYamlFlowState(next, flowState);
                i++;
                continue;
            }
            if (/^\s*$/.test(next) || /^\s*#/.test(next)) {
                trailingTrivia.push(next);
                i++;
                continue;
            }
            const nextIndentMatch = next.match(/^( *)/);
            const nextIndent = nextIndentMatch ? nextIndentMatch[1].length : 0;
            const isTabContinuation = baseIndent === 0 && next.startsWith('\t');
            const isDeeper = nextIndent > baseIndent || isTabContinuation;
            const isSameIndentSeq = allowSameIndentSeq
                && nextIndent === baseIndent
                && next.startsWith(`${indentPrefix}-`)
                && (next.length === baseIndent + 1 || /\s/.test(next[baseIndent + 1]));
            if (isDeeper || isSameIndentSeq) {
                blockLines.push(...trailingTrivia, next);
                trailingTrivia.length = 0;
                i++;
                continue;
            }
            break;
        }

        const strip = RP_SAMPLER_ADDITIONAL_BODY_KEYS.has(key);
        if (!strip && recurseNested && RP_SAMPLER_NESTED_CONTAINERS.has(key)) {
            if (restWithoutComment.startsWith('{')) {
                const fullFlow = [rawRest, ...blockLines.slice(1)].join('\n').trim();
                const strippedFlow = stripRpKeysFromYamlFlowMapping(fullFlow, { recurseNested: false });
                if (!strippedFlow) {
                    blocks.push({ key, strip: true, lines: blockLines, children: null });
                } else {
                    const colonIdx = line.indexOf(':');
                    blocks.push({ key, strip: false, lines: [`${line.slice(0, colonIdx + 1)} ${strippedFlow}`], children: null });
                }
            } else if (blockLines.length > 1) {
                const childLines = blockLines.slice(1);
                const firstChild = childLines.find(isYamlContentLine);
                const childIndentMatch = firstChild ? firstChild.match(/^( *)/) : null;
                const childIndent = childIndentMatch ? childIndentMatch[1].length : 0;
                if (childIndent > baseIndent) {
                    const childBlocks = parseYamlMappingBlocks(childLines, childIndent, { recurseNested: false });
                    blocks.push({
                        key,
                        strip: false,
                        lines: [blockLines[0]],
                        children: childBlocks,
                    });
                } else {
                    blocks.push({ key, strip: false, lines: blockLines, children: null });
                }
            } else {
                blocks.push({ key, strip: false, lines: blockLines, children: null });
            }
        } else {
            blocks.push({ key, strip, lines: blockLines, children: null });
        }

        for (const triviaLine of trailingTrivia) {
            blocks.push({ key: null, strip: false, lines: [triviaLine], children: null });
        }
    }
    return blocks;
}

export function flattenBlocksForAnchorResolution(blocks, target = []) {
    for (const block of blocks) {
        if (block.children) {
            target.push({ strip: false, lines: block.lines });
            flattenBlocksForAnchorResolution(block.children, target);
        } else {
            target.push(block);
        }
    }
    return target;
}

export function renderResolvedBlocks(blocks) {
    const out = [];
    for (const block of blocks) {
        if (block.children) {
            const keptChildren = renderResolvedBlocks(block.children);
            if (keptChildren.some(isYamlContentLine)) {
                out.push(...block.lines, ...keptChildren);
            }
        } else if (!block.strip) {
            out.push(...block.lines);
        }
    }
    return out;
}

/**
 * Surgically strips RP anti-repetition, dynamic-temperature, XTC, DRY, CFG, grammar, stop-string,
 * and prose token-ban keys from SillyTavern's YAML/JSON Additional Parameters (`custom_include_body`
 * or `additional_parameters.include_body`) while preserving all non-sampler routing, provider,
 * template, and model fields untouched — and preserving valid YAML indentation & anchor/alias refs.
 *
 * SillyTavern `1.20.1+` merges `include_body` *last* on the backend, so leaving `dry_multiplier`
 * or `banned_tokens` in place overrides client-side deterministic sampling and forces local models
 * to mutate repeated JSON schema keys across multi-edge arrays.
 */
export function stripRpSamplersFromAdditionalBody(rawBody) {
    if (typeof rawBody !== 'string') return rawBody;
    if (!rawBody.trim()) return rawBody;

    const lines = rawBody.replace(/\r\n?/g, '\n').split('\n');
    const firstContentIdx = lines.findIndex(isYamlContentLine);
    if (firstContentIdx === -1) return rawBody;

    const headerLines = lines.slice(0, firstContentIdx);
    const bodyLines = lines.slice(firstContentIdx);
    const firstLine = bodyLines[0];
    const baseIndentMatch = firstLine.match(/^( *)/);
    const baseIndent = baseIndentMatch ? baseIndentMatch[1].length : 0;
    const firstTrimmed = firstLine.trim();

    // 1. JSON object or array of objects fast path (including after leading `# comments` or `---`).
    if (firstTrimmed.startsWith('{') || firstTrimmed.startsWith('[')) {
        const bodyText = bodyLines.join('\n').trim();
        try {
            const parsed = JSON.parse(bodyText);
            const stripPlainObj = (obj, recurseNested = true) => {
                const filtered = {};
                for (const [k, v] of Object.entries(obj)) {
                    const lk = k.toLowerCase();
                    if (RP_SAMPLER_ADDITIONAL_BODY_KEYS.has(lk)) continue;
                    if (recurseNested && RP_SAMPLER_NESTED_CONTAINERS.has(lk) && v && typeof v === 'object' && !Array.isArray(v)) {
                        const nested = stripPlainObj(v, false);
                        if (Object.keys(nested).length > 0) {
                            filtered[k] = nested;
                        }
                        continue;
                    }
                    filtered[k] = v;
                }
                return filtered;
            };
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const filtered = stripPlainObj(parsed);
                return Object.keys(filtered).length > 0 ? JSON.stringify(filtered) : '';
            }
            if (Array.isArray(parsed) && parsed.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
                const filteredArr = parsed
                    .map(item => stripPlainObj(item))
                    .filter(obj => Object.keys(obj).length > 0);
                return filteredArr.length > 0 ? JSON.stringify(filteredArr) : '';
            }
            return rawBody;
        } catch {
            // Valid YAML flow mapping (`{ dry_multiplier: 0.8, min_p: 0.05 }`)
            const bodyNoTrailingComment = stripYamlInlineComment(bodyText).trim();
            if (firstTrimmed.startsWith('{') && bodyNoTrailingComment.endsWith('}')) {
                const strippedFlow = stripRpKeysFromYamlFlowMapping(bodyNoTrailingComment, { recurseNested: true });
                return strippedFlow;
            }
            return rawBody;
        }
    }

    const basePrefix = ' '.repeat(baseIndent);
    const seqItemRe = new RegExp(`^ {${baseIndent}}-(?:[ \\t]+(.*)|[ \\t]*$)$`);

    // 2. YAML top-level sequence of mappings (handles indented sequences, bare `-`, and `- { ... }` flow items).
    if (seqItemRe.test(firstLine)) {
        const items = [];
        let idx = 0;
        while (idx < bodyLines.length) {
            const line = bodyLines[idx];
            const itemMatch = line.match(seqItemRe);
            if (!itemMatch) {
                items.push({ kind: 'raw', blocks: [{ strip: false, lines: [line] }] });
                idx++;
                continue;
            }
            const itemLines = [line];
            const itemFlowState = { depth: 0, inSingle: false, inDouble: false, atScalarStart: true };
            if (itemMatch[1] !== undefined) {
                advanceYamlFlowState(itemMatch[1], itemFlowState);
            }
            idx++;
            while (idx < bodyLines.length) {
                const next = bodyLines[idx];
                if (itemFlowState.depth > 0 || itemFlowState.inSingle || itemFlowState.inDouble) {
                    itemLines.push(next);
                    advanceYamlFlowState(next, itemFlowState);
                    idx++;
                    continue;
                }
                if (seqItemRe.test(next)) break;
                const nextIndentMatch = next.match(/^( *)/);
                const nextIndent = nextIndentMatch ? nextIndentMatch[1].length : 0;
                if (isYamlContentLine(next) && nextIndent <= baseIndent) {
                    break;
                }
                itemLines.push(next);
                idx++;
            }
            const restAfterDash = itemMatch[1];
            const trimmedRest = restAfterDash !== undefined ? stripYamlInlineComment(restAfterDash).trim() : '';

            // 2a. Flow-mapping sequence item (`- { dry_multiplier: 0.8, min_p: 0.05 }`)
            if (trimmedRest.startsWith('{')) {
                const fullFlow = stripYamlInlineComment([restAfterDash, ...itemLines.slice(1)].join('\n')).trim();
                const otherText = bodyLines.filter(l => !itemLines.includes(l)).join('\n');
                const strippedFlow = stripRpKeysFromYamlFlowMapping(fullFlow, { recurseNested: true, externalKeptText: otherText });
                items.push({
                    kind: 'flow',
                    blocks: strippedFlow
                        ? [{ strip: false, lines: [`${basePrefix}- ${strippedFlow}`] }]
                        : [{ strip: true, lines: itemLines }],
                });
                continue;
            }

            // 2b. Bare `-` followed by indented mapping on next lines
            if (trimmedRest === '') {
                const childLines = itemLines.slice(1);
                const firstChild = childLines.find(isYamlContentLine);
                const childIndentMatch = firstChild ? firstChild.match(/^( *)/) : null;
                const childIndent = childIndentMatch ? childIndentMatch[1].length : 0;
                if (childIndent > baseIndent) {
                    const blocks = parseYamlMappingBlocks(childLines, childIndent, { recurseNested: true });
                    items.push({ kind: 'bare', dashLine: itemLines[0], blocks });
                } else {
                    items.push({ kind: 'raw', blocks: [{ strip: false, lines: itemLines }] });
                }
                continue;
            }

            // 2c. Inline `- key: val` mapping item
            const dashWsMatch = itemLines[0].match(new RegExp(`^ {${baseIndent}}-([ \\t]+)(.*)$`));
            if (!dashWsMatch) {
                items.push({ kind: 'raw', blocks: [{ strip: false, lines: itemLines }] });
                continue;
            }
            const dashGap = dashWsMatch[1].length;
            const itemIndent = baseIndent + 1 + dashGap;
            const normalized = [
                ' '.repeat(itemIndent) + dashWsMatch[2],
                ...itemLines.slice(1),
            ];
            const blocks = parseYamlMappingBlocks(normalized, itemIndent, { recurseNested: true });
            items.push({ kind: 'inline', itemIndent, dashGap, blocks });
        }

        // Cross-item & transitive YAML anchor resolution across the entire sequence document.
        const allDocBlocks = [];
        for (const item of items) {
            flattenBlocksForAnchorResolution(item.blocks, allDocBlocks);
        }
        resolveDocumentYamlAnchors(allDocBlocks);

        const resultLines = [];
        for (const item of items) {
            const rendered = renderResolvedBlocks(item.blocks);
            if (item.kind === 'raw' || item.kind === 'flow') {
                resultLines.push(...rendered);
            } else if (item.kind === 'bare') {
                if (rendered.some(isYamlContentLine)) {
                    resultLines.push(item.dashLine, ...rendered);
                }
            } else if (item.kind === 'inline') {
                const firstKeptIdx = rendered.findIndex(isYamlContentLine);
                if (firstKeptIdx >= 0) {
                    const target = rendered[firstKeptIdx];
                    if (target.startsWith(' '.repeat(item.itemIndent))) {
                        rendered[firstKeptIdx] = `${basePrefix}-${' '.repeat(item.dashGap)}${target.slice(item.itemIndent)}`;
                    }
                    resultLines.push(...rendered);
                }
            }
        }
        if (!resultLines.some(isYamlContentLine)) return '';
        return trimYamlBlankBoundaryLines([...headerLines, ...resultLines]).join('\n');
    }

    // 3. Standard YAML top-level mapping (preserving original leading indentation on line 1).
    const blocks = parseYamlMappingBlocks(bodyLines, baseIndent, { recurseNested: true });
    resolveDocumentYamlAnchors(flattenBlocksForAnchorResolution(blocks));
    const keptLines = renderResolvedBlocks(blocks);
    if (!keptLines.some(isYamlContentLine)) return '';
    return trimYamlBlankBoundaryLines([...headerLines, ...keptLines]).join('\n');
}

/**
 * Applies provider-safe deterministic sampling & reasoning-effort overrides onto a mutable
 * SillyTavern `CHAT_COMPLETION_SETTINGS_READY` `generateData` payload strictly for RavenVault's
 * own in-flight `quiet` background jobs (C1, L1).
 *
 * `CHAT_COMPLETION_SETTINGS_READY` fires AFTER ST `1.20.1` has already translated `'min'` into
 * provider-specific enums and stripped unsupported fields, so we never unconditionally inject
 * `'min'` or `temperature` onto models/providers that reject them with HTTP 400.
 */
export function applySafeStructuredGenerationOverrides(
    generateData,
    {
        promptSentinel = '',
        sysSentinel = '',
        structuredJson = true,
    } = {},
) {
    if (!generateData || typeof generateData !== 'object') return false;
    if (generateData.type !== undefined && generateData.type !== 'quiet') return false;

    const msgs = Array.isArray(generateData.messages) ? generateData.messages : [];
    const messageContainsSentinel = (msg, sentinel) => {
        if (!sentinel || !msg || typeof msg !== 'object') return false;
        if (typeof msg.content === 'string') {
            return msg.content.includes(sentinel);
        }
        if (Array.isArray(msg.content)) {
            return msg.content.some(part => typeof part?.text === 'string' && part.text.includes(sentinel));
        }
        return false;
    };
    const matchesOurPrompt = Boolean(
        (promptSentinel && msgs.some(m => messageContainsSentinel(m, promptSentinel)))
        || (sysSentinel && msgs.some(m => messageContainsSentinel(m, sysSentinel))),
    );
    if (!matchesOurPrompt) return false;

    const source = String(generateData.chat_completion_source ?? '').toLowerCase();
    const model = String(generateData.model ?? '');
    const isClaudeFableOr5 = /claude-(?:fable|opus-5|sonnet-5|haiku-5)/i.test(model);
    const isOpenAiReasoningOnly = /^(?:o1|o3|o4(?:-|$))/i.test(model);
    const isGpt5 = /^gpt-5(?:\.|-|$)/i.test(model) && !/^gpt-5-chat(?:-|$)/i.test(model);
    const isGpt6 = /^gpt-6(?:\.\d+)?-/i.test(model);
    const isGptNoneEffortModel = /^(?:gpt-5\.(?:4|5|6)|gpt-6-(?:sol|luna)|gpt-6\.1-terra)/i.test(model);
    const isMandatoryReasoningModel = /claude-(?:opus-4-[78]|fable|opus-5|sonnet-5|haiku-5)/i.test(model)
        || /(?:^|\/)(?:o1|o3|o4)(?:-|$)/i.test(model)
        || /(?:^|\/)gemini-2\.5-pro\b/i.test(model)
        || /(?:^|\/)deepseek-r1\b/i.test(model);
    const isHighEffortValue = val => typeof val === 'string'
        && /^(?:medium|high|max|xhigh)$/i.test(val.trim());
    const hasActiveReasoningEffort = generateData.reasoning_effort !== undefined
        && generateData.reasoning_effort !== 'auto';

    // Clamp creative RP temperature and neutralize repetition penalties (when already present)
    // so RP samplers don't punish repeated JSON schema keys (`temp_id`, `source_mes_id`, `epistemics`)
    // across multi-edge arrays, while respecting models whose sampling params ST deleted.
    const targetTemp = structuredJson ? 0.1 : 0.2;
    if (!isClaudeFableOr5 && !isOpenAiReasoningOnly) {
        if (typeof generateData.temperature === 'number' && generateData.temperature > targetTemp + 0.05) {
            generateData.temperature = targetTemp;
        }
        if (typeof generateData.frequency_penalty === 'number' && generateData.frequency_penalty !== 0) {
            generateData.frequency_penalty = 0;
        }
        if (typeof generateData.presence_penalty === 'number' && generateData.presence_penalty !== 0) {
            generateData.presence_penalty = 0;
        }
        if (typeof generateData.repetition_penalty === 'number' && generateData.repetition_penalty !== 1) {
            generateData.repetition_penalty = 1;
        }
    }

    // H3: ST `1.20.1` (`chat-completions.js`) deletes `temperature` on Claude 4.1–4.6 whenever
    // `top_p < 1` so Anthropic doesn't receive both. Remove RP `top_p < 1` so `temperature: 0.1` survives.
    if (source === 'claude' && typeof generateData.temperature === 'number' && typeof generateData.top_p === 'number' && generateData.top_p < 1) {
        delete generateData.top_p;
    }

    // Surgically strip RP DRY/XTC/rep_pen/banned_tokens/stop overrides from ST Additional
    // Parameters (`custom_include_body` / `additional_parameters.include_body`) and clear RP
    // logit bias presets so server-side YAML merges can't re-introduce prose anti-repetition.
    if (typeof generateData.custom_include_body === 'string' && generateData.custom_include_body.trim()) {
        generateData.custom_include_body = stripRpSamplersFromAdditionalBody(generateData.custom_include_body);
    }
    if (
        generateData.additional_parameters
        && typeof generateData.additional_parameters === 'object'
        && typeof generateData.additional_parameters.include_body === 'string'
        && generateData.additional_parameters.include_body.trim()
    ) {
        generateData.additional_parameters = {
            ...generateData.additional_parameters,
            include_body: stripRpSamplersFromAdditionalBody(generateData.additional_parameters.include_body),
        };
    }
    if (generateData.logit_bias !== undefined) {
        delete generateData.logit_bias;
    }

    if (structuredJson) {
        if (source === 'custom' && /^koboldcpp\//i.test(model)) {
            generateData.reasoning_effort = 'minimal';
            generateData.include_reasoning = false;
        } else if (source === 'openrouter' || source === 'fireworks') {
            // H1: Never unconditionally inject `reasoning_effort: 'none'` when disabled (`auto`/unset)
            // or onto mandatory-reasoning models (o1/o3/o4, Claude 4.7+/5/Fable, Gemini 2.5 Pro, R1).
            if (!isClaudeFableOr5) {
                generateData.include_reasoning = false;
                if (hasActiveReasoningEffort) {
                    if (isMandatoryReasoningModel) {
                        if (isHighEffortValue(generateData.reasoning_effort)) {
                            generateData.reasoning_effort = 'low';
                        }
                    } else {
                        generateData.reasoning_effort = 'none';
                    }
                }
            }
        } else if (source === 'nanogpt') {
            // H1: Respect Claude 5/Fable reasoning ban and avoid injecting reasoning_effort when unset.
            if (!isClaudeFableOr5) {
                generateData.include_reasoning = false;
                if (hasActiveReasoningEffort) {
                    if (isMandatoryReasoningModel) {
                        if (isHighEffortValue(generateData.reasoning_effort)) {
                            generateData.reasoning_effort = 'low';
                        }
                    } else {
                        generateData.reasoning_effort = 'min';
                    }
                }
            }
        } else if (source === 'makersuite' || source === 'vertexai') {
            generateData.reasoning_effort = 'min';
            generateData.include_reasoning = false;
        } else if (source === 'deepseek' || source === 'moonshot' || source === 'zai') {
            generateData.include_reasoning = false;
            if (source === 'deepseek' && isHighEffortValue(generateData.reasoning_effort)) {
                generateData.reasoning_effort = 'low';
            }
        } else if (source === 'claude') {
            // Never turn extended/adaptive thinking ON when user has thinking disabled ('auto'/unset).
            if (isHighEffortValue(generateData.reasoning_effort)) {
                generateData.reasoning_effort = 'low';
            }
            if (!generateData.reasoning_effort || generateData.reasoning_effort === 'auto') {
                generateData.include_reasoning = false;
            }
        } else if (source === 'openai' || source === 'azure_openai') {
            // Only adjust reasoning_effort when already active; never inject onto models/modes
            // where ST kept temperature (e.g. gpt-5.1..5.4 with thinking off, gpt-5-chat-latest) or unsupported models.
            if (hasActiveReasoningEffort) {
                if (isGptNoneEffortModel) {
                    generateData.reasoning_effort = 'none';
                } else if (isGpt5) {
                    generateData.reasoning_effort = 'min';
                    delete generateData.temperature;
                } else if (isOpenAiReasoningOnly) {
                    generateData.reasoning_effort = 'low';
                    delete generateData.temperature;
                } else if (isHighEffortValue(generateData.reasoning_effort)) {
                    generateData.reasoning_effort = 'low';
                    if (isGpt6) {
                        delete generateData.temperature;
                    }
                }
            }
        } else if (source === 'xai') {
            if (/grok-3-mini/i.test(model) && isHighEffortValue(generateData.reasoning_effort)) {
                generateData.reasoning_effort = 'low';
            }
        } else if (!isClaudeFableOr5 && isHighEffortValue(generateData.reasoning_effort)) {
            // Passthrough / catalog-checked sources (ElectronHub, Chutes, AI/ML API, Perplexity,
            // Pollinations, generic Custom): never inject when absent; only downgrade high -> low.
            generateData.reasoning_effort = 'low';
        }
    }

    // Never let user RP stop strings truncate structured JSON or Markdown mid-stream.
    if (Array.isArray(generateData.stop)) {
        delete generateData.stop;
    }
    return true;
}

/**
 * Applies backend-safe deterministic sampling overrides onto a mutable SillyTavern
 * `TEXT_COMPLETION_SETTINGS_READY` `params` payload strictly for RavenVault's own
 * in-flight `quiet` background jobs (KoboldCpp, llama.cpp, TabbyAPI, Oobabooga,
 * Aphrodite, vLLM, Ollama, Mancer, Featherless, Infermatic, OpenRouter, TogetherAI, etc.).
 *
 * Unlike Chat Completion, Text Completion `stop` / `stopping_strings` carry instruct-mode
 * EOS and turn-boundary sequences (`<|im_end|>`, `<end_of_turn>`, `</s>`), so they are
 * intentionally preserved while RP anti-repetition, DRY, XTC, CFG, grammar/schema, and token-ban
 * samplers are neutralized only when already present on `params`.
 */
export function applySafeTextCompletionOverrides(
    params,
    {
        promptSentinel = '',
        sysSentinel = '',
        structuredJson = true,
    } = {},
) {
    if (!params || typeof params !== 'object') return false;
    if (typeof params.prompt !== 'string' || !params.prompt) return false;

    const matchesOurPrompt = Boolean(
        (promptSentinel && params.prompt.includes(promptSentinel))
        || (sysSentinel && params.prompt.includes(sysSentinel)),
    );
    if (!matchesOurPrompt) return false;

    const targetTemp = structuredJson ? 0.1 : 0.2;
    if (typeof params.temperature === 'number' && params.temperature > targetTemp + 0.05) {
        params.temperature = targetTemp;
    }
    if (typeof params.dynamic_temperature === 'boolean') {
        params.dynamic_temperature = false;
    }
    if (typeof params.dynatemp_mode === 'number' && params.dynatemp_mode !== 0) {
        params.dynatemp_mode = 0;
    }
    for (const key of ['dynatemp_low', 'dynatemp_high', 'dynatemp_min', 'dynatemp_max', 'dynatemp_range', 'dynatemp_exponent']) {
        if (params[key] !== undefined) {
            delete params[key];
        }
    }

    for (const key of ['repetition_penalty', 'rep_pen', 'repeat_penalty', 'encoder_repetition_penalty']) {
        if (typeof params[key] === 'number' && params[key] !== 1) {
            params[key] = 1;
        }
    }
    for (const key of [
        'frequency_penalty',
        'presence_penalty',
        'dry_multiplier',
        'xtc_probability',
        'no_repeat_ngram_size',
        'smoothing_factor',
        'mirostat_mode',
        'mirostat',
        'penalty_alpha',
        'skew',
    ]) {
        if (typeof params[key] === 'number' && params[key] !== 0) {
            params[key] = 0;
        }
    }
    if (typeof params.adaptive_target === 'number' && params.adaptive_target >= 0) {
        params.adaptive_target = -1;
    }
    if (typeof params.guidance_scale === 'number' && params.guidance_scale !== 1) {
        params.guidance_scale = 1;
    }
    if (typeof params.negative_prompt === 'string' && params.negative_prompt) {
        params.negative_prompt = '';
    }

    // Clear RP token/string bans and logit bias while preserving each backend's expected type
    // (Aphrodite/Mancer use int[] for custom_token_bans; llama.cpp/Ollama use array for logit_bias).
    if (Array.isArray(params.custom_token_bans)) {
        params.custom_token_bans = [];
    } else if (typeof params.custom_token_bans === 'string' && params.custom_token_bans) {
        params.custom_token_bans = '';
    }
    if (Array.isArray(params.banned_strings)) {
        params.banned_strings = [];
    }
    if (Array.isArray(params.banned_tokens)) {
        params.banned_tokens = [];
    }
    if (Array.isArray(params.logit_bias)) {
        params.logit_bias = [];
    } else if (params.logit_bias && typeof params.logit_bias === 'object') {
        delete params.logit_bias;
    }

    // H2: Prevent active RP grammars, RP JSON schemas, EOS bans, or min-length floors from blocking or padding output.
    for (const key of ['grammar_string', 'grammar', 'guided_grammar', 'grammar_retain_state', 'json_schema', 'guided_json']) {
        if (params[key] !== undefined) {
            delete params[key];
        }
    }
    if (params.ban_eos_token === true) {
        params.ban_eos_token = false;
    }
    if (params.ignore_eos === true) {
        params.ignore_eos = false;
    }
    for (const key of ['min_length', 'min_tokens', 'minimum_message_content_tokens']) {
        if (typeof params[key] === 'number' && params[key] > 0) {
            params[key] = 0;
        }
    }
    if (structuredJson && typeof params.include_reasoning === 'boolean') {
        params.include_reasoning = false;
    }

    return true;
}

/**
 * Invokes SillyTavern's active chat API for RavenVault's background jobs
 * (Episodic Extraction, Memory Sleep, AI Wiki Builder) while protecting structured output
 * from RP prose settings:
 *   1) Scopes one-shot `CHAT_COMPLETION_SETTINGS_READY` and `TEXT_COMPLETION_SETTINGS_READY`
 *      overrides matching ONLY our in-flight `quiet` prompt using provider-safe overrides
 *      (`applySafeStructuredGenerationOverrides` / `applySafeTextCompletionOverrides`).
 *   2) Uses `ctx.generateRawData` + `ctx.extractMessageFromData` when running against real ST
 *      `1.20.1+` (`ctx.generateRaw === stScriptNamespace.generateRaw`) so `cleanUpMessage()`
 *      (`AI_OUTPUT` regex scripts, `fixMarkdown`, stopping-string trims) never mutates JSON
 *      or Markdown frontmatter, while preserving full fallback to `ctx.generateRaw` on older ST
 *      builds or test mocks.
 */
export async function runStActiveStructuredGeneration(
    ctx,
    {
        systemPrompt = '',
        prompt = '',
        responseLength = 1400,
        trimNames = false,
        structuredJson = true,
    } = {},
) {
    const escapedSystemPrompt = escapeStMacros(systemPrompt || '');
    const escapedPrompt = escapeStMacros(prompt || '');
    const canBypassCleanUp = Boolean(
        typeof ctx?.generateRaw === 'function'
        && typeof stBridge.stScriptNamespace?.generateRaw === 'function'
        && ctx.generateRaw === stBridge.stScriptNamespace.generateRaw
        && typeof ctx?.generateRawData === 'function'
        && typeof ctx?.extractMessageFromData === 'function',
    );

    const chatSettingsReadyEvent = stBridge.event_types?.CHAT_COMPLETION_SETTINGS_READY;
    const textSettingsReadyEvent = stBridge.event_types?.TEXT_COMPLETION_SETTINGS_READY;
    const canUseEventSource = Boolean(
        typeof stBridge.eventSource?.on === 'function'
        && typeof stBridge.eventSource?.removeListener === 'function',
    );
    const promptSentinel = escapedPrompt.trim().slice(0, 96);
    const sysSentinel = escapedSystemPrompt.trim().slice(0, 96);

    const onChatSettingsReady = (generateData) => {
        applySafeStructuredGenerationOverrides(generateData, {
            promptSentinel,
            sysSentinel,
            structuredJson,
        });
    };
    const onTextSettingsReady = (params) => {
        applySafeTextCompletionOverrides(params, {
            promptSentinel,
            sysSentinel,
            structuredJson,
        });
    };

    if (canUseEventSource && chatSettingsReadyEvent) {
        stBridge.eventSource.on(chatSettingsReadyEvent, onChatSettingsReady);
    }
    if (canUseEventSource && textSettingsReadyEvent) {
        stBridge.eventSource.on(textSettingsReadyEvent, onTextSettingsReady);
    }
    try {
        if (canBypassCleanUp) {
            const rawData = await ctx.generateRawData({
                systemPrompt: escapedSystemPrompt,
                prompt: escapedPrompt,
                responseLength,
            });
            const extracted = ctx.extractMessageFromData(rawData);
            const text = typeof extracted === 'string' ? extracted : String(extracted ?? '');
            if (!text) {
                throw new Error('No message generated');
            }
            return text;
        }
        return await ctx.generateRaw({
            systemPrompt: escapedSystemPrompt,
            prompt: escapedPrompt,
            responseLength,
            trimNames,
        });
    } finally {
        if (canUseEventSource && chatSettingsReadyEvent) {
            try {
                stBridge.eventSource.removeListener(chatSettingsReadyEvent, onChatSettingsReady);
            } catch {
                // Ignore listener cleanup errors.
            }
        }
        if (canUseEventSource && textSettingsReadyEvent) {
            try {
                stBridge.eventSource.removeListener(textSettingsReadyEvent, onTextSettingsReady);
            } catch {
                // Ignore listener cleanup errors.
            }
        }
    }
}

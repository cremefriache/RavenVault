/**
 * RavenVault UI: Settings, capability gates, tier resolution, prompt clearing, and chat lineage helpers (Layer 2).
 */
import {
    getDefaultSettings,
    getPromptPositions,
    getStContext,
    stBridge,
} from './st-bridge.js';
import {
    ALLOWED_COMPILER_SOURCES,
    ALLOWED_CONSOLIDATION_MODES,
    ALLOWED_EMBEDDER_MODES,
    ALLOWED_EMBEDDER_SECRET_KEYS,
    ALLOWED_EPISODIC_WIRE_FORMATS,
    ALLOWED_MODAL_EDITOR_MODES,
    ALLOWED_MODAL_SORT_ORDERS,
    ALLOWED_ONBOARDING_MEMORY_CHOICES,
    ALLOWED_ONBOARDING_MODEL_CHOICES,
    ALLOWED_ONBOARDING_STEPS,
    ALLOWED_SCOPES,
    BACKFILL_DEFAULT_CHUNK_TURNS,
    BACKFILL_MAX_CHUNK_MESSAGES,
    BACKFILL_MAX_MULTI_TURN_WINDOW_CAP,
    CHAT_VAULT_META_KEY,
    clampInt,
    classifyPluginDisconnect,
    computeChatMessageHashes,
    EXTENSION_NAME,
    EXTENSION_PROMPT_KEY,
    PINNED_EXTENSION_PROMPT_DEPTH,
    PINNED_EXTENSION_PROMPT_KEY,
    formatEpisodicBackfillConfirmMessage,
    formatEpisodicPreflightHint,
    hasMessageErrorFlag,
    LEGACY_CHAT_VAULT_META_KEY,
    LEGACY_EXTENSION_NAME,
    LEGACY_EXTENSION_PROMPT_KEY,
    LEGACY_PLUGIN_UPGRADE_NOTICE,
    LEGACY_V20_SCENE_GROUNDING_PROMPT_TEMPLATE,
    normalizeUiEmbedderMode,
    SCENE_GROUNDING_PROMPT_TEMPLATE,
} from './text-utils.js';
import { uiState } from './state.js';

export function isSubstantiveEpisodicAssistantTurn(msg, mesId) {
    const idx = Number(mesId);
    if (!Number.isInteger(idx) || idx < 1) return false;
    if (!msg || typeof msg !== 'object') return false;
    if (msg.is_user || msg.is_system || msg.extra?.is_quiet || hasMessageErrorFlag(msg)) {
        return false;
    }
    return !isSkippableEpisodicTurnText(msg.mes);
}

export function isSubstantiveEpisodicUserTurn(msg, mesId) {
    const idx = Number(mesId);
    if (!Number.isInteger(idx) || idx < 1) return false;
    if (!msg || typeof msg !== 'object') return false;
    if (!msg.is_user || msg.is_system || msg.extra?.is_quiet || hasMessageErrorFlag(msg)) {
        return false;
    }
    return !isSkippableEpisodicTurnText(msg.mes);
}

export function extractQueryWindow(chatArray, queryMessagesCount, { type } = {}) {
    const visible = (Array.isArray(chatArray) ? chatArray : [])
        .filter(m => m && !m.is_system && m.mes)
        .map(m => ({
            isUser: Boolean(m.is_user),
            text: stripStQueryNoise(cleanMessageForQuery(m.mes)),
        }))
        .filter(m => Boolean(m.text));

    if (visible.length === 0) {
        return { latestTurnText: '', priorContextText: '', queryText: '' };
    }
    const count = clampInt(queryMessagesCount, 1, 10, 2);
    const windowStart = Math.max(0, visible.length - count);
    const windowSlice = visible.slice(windowStart);

    if (type === 'continue' && !visible[visible.length - 1].isUser) {
        let userIdx = -1;
        for (let i = visible.length - 2; i >= 0; i--) {
            if (visible[i].isUser) {
                userIdx = i;
                break;
            }
        }
        if (userIdx >= 0) {
            const combinedLatest = visible.slice(userIdx).map(m => m.text).join('\n');
            const priorSlice = userIdx > windowStart ? visible.slice(windowStart, userIdx) : [];
            const priorContextText = priorSlice.map(m => m.text).join('\n');
            const queryWindow = userIdx < windowStart ? visible.slice(userIdx) : windowSlice;
            return {
                latestTurnText: combinedLatest,
                priorContextText,
                queryText: queryWindow.map(m => m.text).join('\n'),
            };
        }
    }

    const latestTurnText = windowSlice[windowSlice.length - 1]?.text ?? '';
    const priorContextText = windowSlice.slice(0, -1).map(m => m.text).join('\n');
    return {
        latestTurnText,
        priorContextText,
        queryText: windowSlice.map(m => m.text).join('\n'),
    };
}

export function isSkippableEpisodicTurnText(rawMes) {
    const cleaned = cleanMessageForQuery(rawMes)
        .replace(/<\|channel>thought[\s\S]*$/i, '')
        .replace(/<think>[\s\S]*$/i, '')
        .trim();
    if (!cleaned || cleaned === '...') return true;
    return !/[\p{L}\p{N}]/u.test(cleaned);
}

export function formatPluginHttpError(status, rawText = '', { endpoint = '', compilerApiUrl = '', pluginConnected = undefined } = {}) {
    const code = Number(status) || 0;
    const body = String(rawText ?? '').trim();
    const { variant, parsedError, stripped, isJson } = classifyPluginDisconnect(code, body);

    if (variant === 'nimo_multiplayer') {
        return 'RavenVault is paused on NimoTavern Multiplayer — switch back to your private tavern to use your vaults.';
    }
    if (variant === 'nimo_branch') {
        const cleanBody = stripped.slice(0, 260);
        return cleanBody || 'NimoFramework backend not loaded yet. Switch RavenVault to the nimo branch and reload.';
    }

    if (code === 404 && (!isJson || /<!doctype html>|<html\b/i.test(body))) {
        if (String(endpoint || '').startsWith('/agent/') && pluginConnected === true) {
            return "RavenVault Server Plugin update needed for AI tool lookups (HTTP 404). Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
        }
        if (String(endpoint || '').startsWith('/episodic/') && pluginConnected === true) {
            return "RavenVault Server Plugin update needed for Episodic Chat Memory (HTTP 404). Restart SillyTavern to auto-update, or run 'node plugins.js update' and restart.";
        }
        return "Server plugin not detected (HTTP 404). From your SillyTavern root folder run 'node plugins.js install https://github.com/cremefriache/RavenVault.git', set 'enableServerPlugins: true' in config.yaml (Node v22.5+), and restart SillyTavern.";
    }

    if (endpoint === '/compile' && code === 502 && /upstream compiler request failed:\s*fetch failed/i.test(parsedError || body)) {
        const urlLabel = compilerApiUrl || getSettings().compilerApiUrl || getDefaultSettings().compilerApiUrl;
        return `Compiler LLM unreachable at ${urlLabel}. Use 'Import Notes & Docs' for instant indexing of .txt/.md/.pdf/.docx without extra AI calls, or set Compiler LLM URL under Import & Add Lore.`;
    }

    if (parsedError) {
        return `HTTP ${code}: ${parsedError}`;
    }

    const clipped = stripped.slice(0, 220);
    return clipped ? `HTTP ${code}: ${clipped}` : `HTTP ${code}`;
}

export function cleanMessageForQuery(mes) {
    const raw = String(mes ?? '');
    const withoutReasoning = typeof stBridge.removeReasoningFromString === 'function'
        ? stBridge.removeReasoningFromString(raw)
        : raw;
    return withoutReasoning
        .replace(/<\|channel>thought[\s\S]*?<channel\|>/g, '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
}

const ST_NOISE_TAG_NAMES = Object.freeze(new Set([
    'details',
    'status',
    'hud',
    'tracker',
    'ooc',
    'stats',
    'meta',
    'scene_status',
    'scene-status',
    'statusbar',
    'status_bar',
    'status-bar',
    'char_status',
    'char-status',
    'character_status',
    'character-status',
    'scene_tracker',
    'scene-tracker',
    'infoblock',
    'info_block',
    'info-block',
    'ooc_note',
    'ooc-note',
]));

const ST_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([a-z][a-z0-9_-]*)[ \t]*$/i;
const ST_XML_TAG_RE = /<(\/?)([a-z][a-z0-9_-]*)(?=[\s/>])[^<>]*>/gi;
const ST_SINGLE_WRAPPER_OOC_PREFIX_RE = /^[ \t]*(?:(?:ooc|оос|pl発言|fuera[ \t]+de[ \t]+rol)(?:[ \t]*[:：\-–—－]|[ \t]+)|(?:out[ \t]+of[ \t]+character|场外|場外|皮下|メタ|中の人|вне[ \t]+игры)(?:[ \t]*[:：]|[ \t]+[\-－][ \t]+))/iu;
const ST_STANDALONE_OOC_LINE_RE = /^[ \t]*(?:>[ \t]*)?(?:\*{1,2}|_{1,2})?(?:ooc|out[ \t]+of[ \t]+character|оос|pl発言|fuera[ \t]+de[ \t]+rol|场外|場外|皮下|メタ|中の人|вне[ \t]+игры)(?:\*{1,2}|_{1,2})?[ \t]*[:：][^\n]*$/gimu;
const ST_MULTI_PIPE_TRACKER_LINE_RE = /^[ \t]*(?:(?<!\[)\[[^\[\]\n|｜]*(?:[|｜][^\[\]\n|｜]*){2,}\]|【[^【】\n|｜]*(?:[|｜][^【】\n|｜]*){2,}】|［[^［］\n|｜]*(?:[|｜][^［］\n|｜]*){2,}］|〔[^〔〕\n|｜]*(?:[|｜][^〔〕\n|｜]*){2,}〕)[ \t]*$/gm;
const ST_HORIZONTAL_RULE_LINE_RE = /^[ \t]*([-*_─━═—–])(?:[ \t]*\1){2,}[ \t]*$/gm;
const ST_LINE_START_MACRO_SPEAKER_RE = /^[ \t]*(?:\{\{(?:user|char|persona|scenario|system|bot|group|charifnotgroup)\}\}|<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>)[ \t]*[:：][ \t]*/gim;
const ST_INLINE_MACRO_RE = /\{\{(?:user|char|persona|scenario|system|bot|group|charifnotgroup)\}\}|<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi;

function parsePureClosingFence(line) {
    const trimmedStart = line.trimStart();
    if (line.length - trimmedStart.length > 3) return null;
    const trimmed = trimmedStart.trimEnd();
    if (trimmed.length < 3) return null;
    const ch = trimmed[0];
    if (ch !== '`' && ch !== '~') return null;
    for (let k = 1; k < trimmed.length; k += 1) {
        if (trimmed[k] !== ch) return null;
    }
    return { ch, len: trimmed.length };
}

function stripAllowlistedFencedBlocks(text) {
    if (!text.includes('```') && !text.includes('~~~')) return text;
    const lines = text.split('\n');
    const n = lines.length;
    const closeInfo = new Array(n);
    const suffixMaxBacktick = new Int32Array(n + 1);
    const suffixMaxTilde = new Int32Array(n + 1);
    for (let k = n - 1; k >= 0; k -= 1) {
        const parsed = parsePureClosingFence(lines[k]);
        closeInfo[k] = parsed;
        suffixMaxBacktick[k] = parsed && parsed.ch === '`'
            ? Math.max(parsed.len, suffixMaxBacktick[k + 1])
            : suffixMaxBacktick[k + 1];
        suffixMaxTilde[k] = parsed && parsed.ch === '~'
            ? Math.max(parsed.len, suffixMaxTilde[k + 1])
            : suffixMaxTilde[k + 1];
    }

    const out = [];
    for (let i = 0; i < n; i += 1) {
        const openMatch = lines[i].match(ST_FENCE_OPEN_RE);
        if (!openMatch || !ST_NOISE_TAG_NAMES.has(openMatch[2].toLowerCase())) {
            out.push(lines[i]);
            continue;
        }
        const fenceChar = openMatch[1][0];
        const fenceLen = openMatch[1].length;
        const maxCloseAfter = fenceChar === '`'
            ? suffixMaxBacktick[i + 1]
            : suffixMaxTilde[i + 1];
        if (fenceLen > maxCloseAfter) {
            out.push(lines[i]);
            continue;
        }
        let closeIdx = -1;
        for (let j = i + 1; j < n; j += 1) {
            const c = closeInfo[j];
            if (c && c.ch === fenceChar && c.len >= fenceLen) {
                closeIdx = j;
                break;
            }
        }
        if (closeIdx >= 0) {
            i = closeIdx;
        } else {
            out.push(lines[i]);
        }
    }
    return out.join('\n');
}

function stripAllowlistedXmlBlocks(text) {
    if (!text.includes('<')) return text;
    const ranges = [];
    const stack = [];
    const openCounts = new Map();
    ST_XML_TAG_RE.lastIndex = 0;
    let match;
    while ((match = ST_XML_TAG_RE.exec(text)) !== null) {
        const isClosing = match[1] === '/';
        const tagName = match[2].toLowerCase();
        if (!ST_NOISE_TAG_NAMES.has(tagName)) continue;
        const start = match.index;
        const end = start + match[0].length;
        if (isClosing) {
            if (!(openCounts.get(tagName) > 0)) continue;
            for (let k = stack.length - 1; k >= 0; k -= 1) {
                const frameTag = stack[k].tag;
                const nextCount = (openCounts.get(frameTag) ?? 1) - 1;
                if (nextCount > 0) openCounts.set(frameTag, nextCount);
                else openCounts.delete(frameTag);
                if (frameTag === tagName) {
                    ranges.push([stack[k].start, end]);
                    stack.length = k;
                    break;
                }
            }
        } else if (match[0].endsWith('/>')) {
            ranges.push([start, end]);
        } else {
            stack.push({ tag: tagName, start });
            openCounts.set(tagName, (openCounts.get(tagName) ?? 0) + 1);
        }
    }
    if (ranges.length === 0) return text;
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = '';
    let cursor = 0;
    for (const [start, end] of ranges) {
        if (start > cursor) {
            out += text.slice(cursor, start);
        }
        if (end > cursor) {
            out += ' ';
            cursor = end;
        }
    }
    if (cursor < text.length) {
        out += text.slice(cursor);
    }
    return out;
}

function stripDoubleParenOoc(text, openChar, closeChar) {
    const doubleOpen = openChar + openChar;
    const doubleClose = closeChar + closeChar;
    if (!text.includes(doubleOpen) || !text.includes(doubleClose)) return text;
    const scanBudget = Math.max(4096, text.length * 4);
    let scanned = 0;
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (
            text[i] === openChar
            && text[i + 1] === openChar
            && text[i - 1] !== openChar
            && scanned < scanBudget
        ) {
            let j = i + 2;
            let innerDepth = 0;
            let closedAt = -1;
            let aborted = false;
            let sawDoubleClose = false;
            while (j < text.length && scanned < scanBudget) {
                scanned += 1;
                if (text[j] === closeChar) {
                    if (text[j + 1] === closeChar) {
                        sawDoubleClose = true;
                    }
                    if (innerDepth === 0) {
                        if (text[j + 1] === closeChar) {
                            closedAt = j + 2;
                            break;
                        }
                        aborted = true;
                        break;
                    }
                    innerDepth -= 1;
                    j += 1;
                } else if (text[j] === openChar) {
                    innerDepth += 1;
                    j += 1;
                } else {
                    j += 1;
                }
            }
            if (closedAt >= 0) {
                out += ' ';
                i = closedAt;
                continue;
            }
            if (!aborted && !sawDoubleClose && j >= text.length) {
                out += text.slice(i);
                return out;
            }
        }
        out += text[i];
        i += 1;
    }
    return out;
}

function stripSingleWrapperExplicitOoc(text, openChar, closeChar) {
    if (!text.includes(openChar) || !text.includes(closeChar)) return text;
    const scanBudget = Math.max(4096, text.length * 4);
    let scanned = 0;
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (
            text[i] === openChar
            && !(openChar === '[' && (text[i - 1] === '[' || text[i + 1] === '['))
            && scanned < scanBudget
            && ST_SINGLE_WRAPPER_OOC_PREFIX_RE.test(text.slice(i + 1, i + 64))
        ) {
            let j = i + 1;
            let depth = 0;
            let closedAt = -1;
            let sawClose = false;
            while (j < text.length && scanned < scanBudget) {
                scanned += 1;
                if (text[j] === closeChar) {
                    sawClose = true;
                    if (depth === 0) {
                        closedAt = j + 1;
                        break;
                    }
                    depth -= 1;
                    j += 1;
                } else if (text[j] === openChar) {
                    depth += 1;
                    j += 1;
                } else {
                    j += 1;
                }
            }
            if (closedAt >= 0) {
                out += ' ';
                i = closedAt;
                continue;
            }
            if (!sawClose && j >= text.length) {
                out += text.slice(i);
                return out;
            }
        }
        out += text[i];
        i += 1;
    }
    return out;
}

/**
 * Strips deterministic SillyTavern UI/HUD/tracker/OOC/macro clutter strictly for RAG query
 * construction while preserving normal narrative parentheses, single brackets, and dialogue.
 * Falls back to the original cleaned text if scrubbing empties a turn.
 */
export function stripStQueryNoise(rawText) {
    const original = String(rawText ?? '').trim();
    if (!original) return '';

    let text = original.replace(/\r\n?/g, '\n');
    text = stripAllowlistedFencedBlocks(text);
    text = stripAllowlistedXmlBlocks(text);
    text = stripDoubleParenOoc(text, '(', ')');
    text = stripDoubleParenOoc(text, '（', '）');
    text = stripSingleWrapperExplicitOoc(text, '(', ')');
    text = stripSingleWrapperExplicitOoc(text, '[', ']');
    text = stripSingleWrapperExplicitOoc(text, '（', '）');
    text = stripSingleWrapperExplicitOoc(text, '【', '】');
    text = stripSingleWrapperExplicitOoc(text, '［', '］');
    text = stripSingleWrapperExplicitOoc(text, '〔', '〕');
    text = text
        .replace(ST_LINE_START_MACRO_SPEAKER_RE, '')
        .replace(ST_STANDALONE_OOC_LINE_RE, ' ')
        .replace(ST_MULTI_PIPE_TRACKER_LINE_RE, ' ')
        .replace(ST_HORIZONTAL_RULE_LINE_RE, ' ')
        .replace(ST_INLINE_MACRO_RE, ' ')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    if (!text) {
        return original;
    }
    return text;
}

export function computeEpisodicBackfillPlan(
    rawChat,
    stats,
    {
        windowSize = getDefaultSettings().episodicWindowSize,
        chunkAssistantTarget = BACKFILL_DEFAULT_CHUNK_TURNS,
    } = {},
) {
    const messages = Array.isArray(rawChat) ? rawChat : [];
    const clampedWindow = clampInt(windowSize, 2, 12, getDefaultSettings().episodicWindowSize);
    const maxAsstPerChunk = clampInt(chunkAssistantTarget, 1, 6, BACKFILL_DEFAULT_CHUNK_TURNS);
    // Keep [batchStartMesId..targetMesId] + windowSize strictly <= BACKFILL_MAX_MULTI_TURN_WINDOW_CAP (26).
    const maxMessageSpan = Math.min(
        BACKFILL_MAX_CHUNK_MESSAGES,
        Math.max(4, BACKFILL_MAX_MULTI_TURN_WINDOW_CAP - Math.max(2, clampedWindow)),
    );

    const hasExplicitIds = Boolean(stats && Array.isArray(stats.extractedMesIds));
    const hasExplicitCount = Boolean(
        stats
        && typeof stats.extractedTurnCount === 'number'
        && Number.isFinite(stats.extractedTurnCount),
    );
    const hasCoverageStats = hasExplicitIds || hasExplicitCount;
    if (!hasCoverageStats) {
        return {
            hasCoverageStats: false,
            extractedTurnCount: 0,
            firstExtractedMesId: null,
            lastExtractedMesId: null,
            substantiveAssistantCount: 0,
            unindexedMesIds: [],
            unindexedCount: 0,
            hasUnindexed: false,
            chunks: [],
            batchCount: 0,
            hintText: '',
            confirmText: '',
        };
    }

    const extractedMesIds = hasExplicitIds
        ? stats.extractedMesIds
            .map(n => Number(n))
            .filter(n => Number.isInteger(n) && n >= 0)
            .sort((a, b) => a - b)
        : [];
    const extractedSet = new Set(extractedMesIds);
    const extractedTurnCount = hasExplicitCount
        ? Math.max(0, Math.floor(stats.extractedTurnCount))
        : extractedSet.size;
    const firstExtractedMesId = (
        stats?.firstExtractedMesId !== null
        && stats?.firstExtractedMesId !== undefined
        && Number.isInteger(Number(stats.firstExtractedMesId))
        && Number(stats.firstExtractedMesId) >= 0
    )
        ? Math.floor(Number(stats.firstExtractedMesId))
        : (extractedMesIds.length > 0 ? extractedMesIds[0] : null);
    const lastExtractedMesId = (
        stats?.lastExtractedMesId !== null
        && stats?.lastExtractedMesId !== undefined
        && Number.isInteger(Number(stats.lastExtractedMesId))
        && Number(stats.lastExtractedMesId) >= 0
    )
        ? Math.floor(Number(stats.lastExtractedMesId))
        : (extractedMesIds.length > 0 ? extractedMesIds[extractedMesIds.length - 1] : null);

    // Handle extreme >10,000-turn chats where server caps extractedMesIds to the most recent 10,000 IDs.
    const isCappedCoverage = extractedTurnCount > extractedMesIds.length && extractedMesIds.length > 0;
    const minTrackedMesId = isCappedCoverage ? extractedMesIds[0] : 0;

    const substantiveAssistantMesIds = [];
    const unindexedMesIds = [];
    for (let mesId = 1; mesId < messages.length; mesId += 1) {
        const msg = messages[mesId];
        if (!isSubstantiveEpisodicAssistantTurn(msg, mesId)) continue;
        substantiveAssistantMesIds.push(mesId);
        let alreadyExtracted = extractedSet.has(mesId);
        if (!alreadyExtracted && isCappedCoverage && mesId < minTrackedMesId) {
            alreadyExtracted = firstExtractedMesId !== null && mesId >= firstExtractedMesId;
        }
        if (!alreadyExtracted) {
            unindexedMesIds.push(mesId);
        }
    }

    const hasExtractedBetween = (fromExclusive, toExclusive) => {
        for (let m = fromExclusive + 1; m < toExclusive; m += 1) {
            if (extractedSet.has(m)) return true;
        }
        return false;
    };

    const resolveMultiTurnBatchStart = (firstAsstMesId) => {
        const prevIdx = firstAsstMesId - 1;
        if (
            prevIdx >= 1
            && !extractedSet.has(prevIdx)
            && isSubstantiveEpisodicUserTurn(messages[prevIdx], prevIdx)
        ) {
            return prevIdx;
        }
        return firstAsstMesId;
    };

    const chunks = [];
    let activeGroup = null;

    const finalizeGroup = (group) => {
        if (!group || group.assistantMesIds.length === 0) return;
        const firstAsst = group.assistantMesIds[0];
        const targetMesId = group.assistantMesIds[group.assistantMesIds.length - 1];
        const isMulti = group.assistantMesIds.length > 1;
        let batchStartMesId = null;
        if (isMulti) {
            const candidateStart = resolveMultiTurnBatchStart(firstAsst);
            const span = targetMesId - candidateStart + 1;
            batchStartMesId = (span <= maxMessageSpan && span + clampedWindow <= BACKFILL_MAX_MULTI_TURN_WINDOW_CAP)
                ? candidateStart
                : firstAsst;
        }
        chunks.push({
            assistantMesIds: [...group.assistantMesIds],
            firstAssistantMesId: firstAsst,
            targetMesId,
            batchStartMesId,
            messageSpan: batchStartMesId !== null ? (targetMesId - batchStartMesId + 1) : 1,
        });
    };

    for (const mesId of unindexedMesIds) {
        if (!activeGroup) {
            activeGroup = { assistantMesIds: [mesId] };
            continue;
        }
        const firstAsst = activeGroup.assistantMesIds[0];
        const prevAsst = activeGroup.assistantMesIds[activeGroup.assistantMesIds.length - 1];
        const candidateStart = resolveMultiTurnBatchStart(firstAsst);
        const candidateSpan = mesId - candidateStart + 1;
        const fitsTurnCount = activeGroup.assistantMesIds.length < maxAsstPerChunk;
        const fitsWindowCap = (
            candidateSpan <= maxMessageSpan
            && (candidateSpan + clampedWindow) <= BACKFILL_MAX_MULTI_TURN_WINDOW_CAP
        );
        const contiguousUnextracted = !hasExtractedBetween(prevAsst, mesId);

        if (fitsTurnCount && fitsWindowCap && contiguousUnextracted) {
            activeGroup.assistantMesIds.push(mesId);
        } else {
            finalizeGroup(activeGroup);
            activeGroup = { assistantMesIds: [mesId] };
        }
    }
    finalizeGroup(activeGroup);

    const plan = {
        hasCoverageStats: true,
        extractedTurnCount,
        firstExtractedMesId,
        lastExtractedMesId,
        substantiveAssistantCount: substantiveAssistantMesIds.length,
        unindexedMesIds,
        unindexedCount: unindexedMesIds.length,
        hasUnindexed: unindexedMesIds.length > 0,
        chunks,
        batchCount: chunks.length,
        hintText: '',
        confirmText: '',
    };
    plan.hintText = formatEpisodicPreflightHint(plan);
    plan.confirmText = formatEpisodicBackfillConfirmMessage(plan);
    return plan;
}

export function isNimoBrowserHost() {
    return Boolean(
        uiState.detectedNimoClient
        || uiState.serverPluginCapabilities.runtime === 'nimo'
        || globalThis.window?.NimoTavern?.framework,
    );
}

export function canUseLocalTransformers() {
    if (uiState.hasCompletedStatusCheck && uiState.serverPluginAvailable) {
        const flag = uiState.serverPluginCapabilities.localKestrel ?? uiState.serverPluginCapabilities.localTransformers;
        return flag !== false;
    }
    return !isNimoBrowserHost();
}

export function canUseExternalVaultPaths() {
    if (uiState.hasCompletedStatusCheck && uiState.serverPluginAvailable) {
        return uiState.serverPluginCapabilities.externalVaultPaths !== false;
    }
    return !isNimoBrowserHost();
}

export function canUseEpisodicMemory() {
    if (uiState.hasCompletedStatusCheck && uiState.serverPluginAvailable) {
        return Boolean(uiState.serverPluginCapabilities.episodicLedger);
    }
    if (isNimoBrowserHost()) {
        return false;
    }
    return true;
}

/**
 * Ordered applicable connected-onboarding steps for the active host capabilities.
 * Step 1 (Server Plugin) is implicitly complete once connected.
 */
export function getApplicableOnboardingSteps(settings = getSettings()) {
    const steps = [];
    const effectiveMode = getEffectiveEmbedderMode(settings);
    const allowLocal = canUseLocalTransformers();
    if (allowLocal && effectiveMode !== 'openai') {
        steps.push('model');
    }
    if (canUseEpisodicMemory()) {
        steps.push('memory');
    }
    steps.push('lore');
    return steps;
}

export function getNextOnboardingStep(currentStep, settings = getSettings()) {
    const steps = getApplicableOnboardingSteps(settings);
    const idx = steps.indexOf(currentStep);
    if (idx >= 0 && idx + 1 < steps.length) {
        return steps[idx + 1];
    }
    return 'lore';
}

export function resolveActiveOnboardingStep(settings = getSettings()) {
    if (settings?.onboardingCompleted) {
        return 'lore';
    }
    const applicable = getApplicableOnboardingSteps(settings);
    const explicit = String(settings?.onboardingStep ?? '').trim().toLowerCase();
    if (explicit && applicable.includes(explicit)) {
        return explicit;
    }
    if (explicit === 'model') {
        return applicable.includes('memory') ? 'memory' : 'lore';
    }
    if (explicit === 'memory') {
        return 'lore';
    }
    if (
        applicable.includes('model')
        && getEffectiveEmbedderMode(settings) === 'kestrel'
        && !settings?.onboardingModelChoice
    ) {
        return 'model';
    }
    if (
        applicable.includes('memory')
        && !settings?.onboardingMemoryChoice
        && !settings?.enableEpisodicMemory
    ) {
        return 'memory';
    }
    return 'lore';
}

export function getSettings() {
    if (
        !stBridge.extension_settings[EXTENSION_NAME]
        || typeof stBridge.extension_settings[EXTENSION_NAME] !== 'object'
        || Array.isArray(stBridge.extension_settings[EXTENSION_NAME])
    ) {
        const legacy = stBridge.extension_settings[LEGACY_EXTENSION_NAME];
        if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
            stBridge.extension_settings[EXTENSION_NAME] = {
                ...legacy,
                characterVaults: (
                    legacy.characterVaults
                    && typeof legacy.characterVaults === 'object'
                    && !Array.isArray(legacy.characterVaults)
                ) ? { ...legacy.characterVaults } : {},
                groupVaults: (
                    legacy.groupVaults
                    && typeof legacy.groupVaults === 'object'
                    && !Array.isArray(legacy.groupVaults)
                ) ? { ...legacy.groupVaults } : {},
                disabledCharacters: (
                    legacy.disabledCharacters
                    && typeof legacy.disabledCharacters === 'object'
                    && !Array.isArray(legacy.disabledCharacters)
                ) ? { ...legacy.disabledCharacters } : {},
            };
            if (typeof stBridge.saveSettingsDebounced === 'function') {
                stBridge.saveSettingsDebounced();
            }
        } else {
            stBridge.extension_settings[EXTENSION_NAME] = {
                ...getDefaultSettings(),
                characterVaults: {},
                groupVaults: {},
                disabledCharacters: {},
            };
        }
    }
    const settings = stBridge.extension_settings[EXTENSION_NAME];
    const hadGlobalVaultId = settings.globalVaultId !== undefined;
    for (const [k, v] of Object.entries(getDefaultSettings())) {
        if (settings[k] === undefined) {
            if (k === 'characterVaults' || k === 'groupVaults' || k === 'disabledCharacters') {
                settings[k] = {};
            } else {
                settings[k] = v;
            }
        }
    }
    if (!hadGlobalVaultId) {
        settings.globalVaultId = settings.vaultId || 'default';
    } else if (
        settings.globalVaultId !== 'none'
        && settings.vaultId
        && settings.vaultId !== 'none'
        && settings.vaultId !== settings.globalVaultId
    ) {
        settings.globalVaultId = settings.vaultId;
    }
    if (!settings.characterVaults || typeof settings.characterVaults !== 'object' || Array.isArray(settings.characterVaults)) {
        settings.characterVaults = {};
    }
    if (!settings.groupVaults || typeof settings.groupVaults !== 'object' || Array.isArray(settings.groupVaults)) {
        settings.groupVaults = {};
    }
    if (!settings.disabledCharacters || typeof settings.disabledCharacters !== 'object' || Array.isArray(settings.disabledCharacters)) {
        settings.disabledCharacters = {};
    } else {
        // Mutate in place to keep references held by UI closures valid while dropping unsafe/invalid entries.
        for (const key of Object.keys(settings.disabledCharacters)) {
            const trimmed = key.trim();
            if (
                !trimmed
                || FORBIDDEN_SETTING_KEYS.has(key)
                || FORBIDDEN_SETTING_KEYS.has(trimmed)
                || settings.disabledCharacters[key] !== true
            ) {
                delete settings.disabledCharacters[key];
            } else if (trimmed !== key) {
                delete settings.disabledCharacters[key];
                settings.disabledCharacters[trimmed] = true;
            }
        }
    }
    settings.tokenBudget = clampInt(settings.tokenBudget, 80, 2500, getDefaultSettings().tokenBudget);
    settings.queryMessages = clampInt(settings.queryMessages, 1, 10, getDefaultSettings().queryMessages);
    settings.depth = clampInt(settings.depth, 0, 20, getDefaultSettings().depth);
    const parsedPos = Number(settings.position);
    settings.position = getPromptPositions().ALLOWED_POSITIONS.has(parsedPos) ? parsedPos : getPromptPositions().IN_CHAT_POSITION;
    settings.scanWorldInfo = Boolean(settings.scanWorldInfo);
    settings.splitPinnedPrompt = Boolean(settings.splitPinnedPrompt);
    settings.enableAgentTools = Boolean(settings.enableAgentTools);
    settings.enableEpisodicMemory = Boolean(settings.enableEpisodicMemory);
    settings.enableWorldDirector = Boolean(settings.enableWorldDirector);
    settings.enableCompactLore = Boolean(settings.enableCompactLore);
    settings.episodicWindowSize = clampInt(
        settings.episodicWindowSize,
        2,
        12,
        getDefaultSettings().episodicWindowSize,
    );
    settings.episodicExtractInterval = clampInt(
        settings.episodicExtractInterval,
        1,
        8,
        getDefaultSettings().episodicExtractInterval,
    );
    settings.episodicBudgetPct = clampInt(
        settings.episodicBudgetPct,
        15,
        50,
        getDefaultSettings().episodicBudgetPct,
    );
    const rawWireFormat = String(settings.episodicWireFormat ?? '').trim().toLowerCase();
    settings.episodicWireFormat = ALLOWED_EPISODIC_WIRE_FORMATS.has(rawWireFormat)
        ? rawWireFormat
        : getDefaultSettings().episodicWireFormat;
    const rawConsMode = String(settings.episodicConsolidationMode ?? '').trim().toLowerCase();
    settings.episodicConsolidationMode = ALLOWED_CONSOLIDATION_MODES.has(rawConsMode)
        ? rawConsMode
        : getDefaultSettings().episodicConsolidationMode;
    settings.episodicAutoConsolidateTurns = clampInt(
        settings.episodicAutoConsolidateTurns,
        0,
        200,
        getDefaultSettings().episodicAutoConsolidateTurns,
    );
    if (typeof settings.promptTemplate !== 'string') {
        settings.promptTemplate = getDefaultSettings().promptTemplate;
    } else if (settings.promptTemplate === LEGACY_V20_SCENE_GROUNDING_PROMPT_TEMPLATE) {
        settings.promptTemplate = SCENE_GROUNDING_PROMPT_TEMPLATE;
    }
    settings.embedderMode = normalizeUiEmbedderMode(
        settings.embedderMode,
        getDefaultSettings().embedderMode,
    );
    settings.embedderModel = typeof settings.embedderModel === 'string'
        ? settings.embedderModel.trim()
        : '';
    settings.embedderApiUrl = typeof settings.embedderApiUrl === 'string'
        ? settings.embedderApiUrl.trim()
        : getDefaultSettings().embedderApiUrl;
    const rawSecretKey = typeof settings.embedderSecretKey === 'string'
        ? settings.embedderSecretKey.trim()
        : '';
    settings.embedderSecretKey = ALLOWED_EMBEDDER_SECRET_KEYS.has(rawSecretKey)
        ? rawSecretKey
        : '';
    const rawCompilerSource = String(settings.compilerSource ?? '').trim().toLowerCase();
    settings.compilerSource = ALLOWED_COMPILER_SOURCES.has(rawCompilerSource)
        ? rawCompilerSource
        : getDefaultSettings().compilerSource;
    settings.compilerApiUrl = typeof settings.compilerApiUrl === 'string'
        ? settings.compilerApiUrl.trim()
        : getDefaultSettings().compilerApiUrl;
    const rawModalSort = String(settings.modalSortOrder ?? '').trim();
    settings.modalSortOrder = ALLOWED_MODAL_SORT_ORDERS.has(rawModalSort)
        ? rawModalSort
        : getDefaultSettings().modalSortOrder;
    const rawModalEditorMode = String(settings.modalEditorMode ?? '').trim().toLowerCase();
    settings.modalEditorMode = ALLOWED_MODAL_EDITOR_MODES.has(rawModalEditorMode)
        ? rawModalEditorMode
        : getDefaultSettings().modalEditorMode;
    const rawOnboardingStep = String(settings.onboardingStep ?? '').trim().toLowerCase();
    settings.onboardingStep = ALLOWED_ONBOARDING_STEPS.has(rawOnboardingStep)
        ? rawOnboardingStep
        : getDefaultSettings().onboardingStep;
    const rawOnboardingModelChoice = String(settings.onboardingModelChoice ?? '').trim().toLowerCase();
    settings.onboardingModelChoice = ALLOWED_ONBOARDING_MODEL_CHOICES.has(rawOnboardingModelChoice)
        ? rawOnboardingModelChoice
        : getDefaultSettings().onboardingModelChoice;
    const rawOnboardingMemoryChoice = String(settings.onboardingMemoryChoice ?? '').trim().toLowerCase();
    settings.onboardingMemoryChoice = ALLOWED_ONBOARDING_MEMORY_CHOICES.has(rawOnboardingMemoryChoice)
        ? rawOnboardingMemoryChoice
        : getDefaultSettings().onboardingMemoryChoice;
    settings.onboardingCompleted = Boolean(settings.onboardingCompleted);
    if ('embedderApiKey' in settings) {
        delete settings.embedderApiKey;
    }
    return settings;
}

export function getEffectiveExternalPath(settings = getSettings()) {
    if (!canUseExternalVaultPaths()) {
        return '';
    }
    return String(settings?.externalPath ?? '').trim();
}

export function getEffectiveEmbedderMode(settings = getSettings()) {
    const normalized = normalizeUiEmbedderMode(
        settings?.embedderMode,
        getDefaultSettings().embedderMode,
    );
    if (normalized === 'kestrel' && !canUseLocalTransformers()) {
        return 'lexical';
    }
    return normalized;
}

/**
 * Pure read-only extraction of SillyTavern chat lineage, active swipes, message hashes,
 * and authoritative room-presence roster (excluding disabled group members).
 * Never mutates `context.chat`.
 */
export function getEffectiveCharacterMode(settings = getSettings()) {
    const raw = String(settings?.characterMode ?? '').trim().toLowerCase();
    return raw === 'world_narrator' ? 'world_narrator' : 'character';
}

export function getEmbedderPayload(settings = getSettings()) {
    const embedderMode = getEffectiveEmbedderMode(settings);
    if (embedderMode !== 'openai') {
        return {
            embedderMode,
            embedderModel: '',
            embedderApiUrl: '',
            embedderSecretKey: '',
        };
    }
    const rawSecretKey = String(settings?.embedderSecretKey ?? '').trim();
    return {
        embedderMode: 'openai',
        embedderModel: String(settings?.embedderModel ?? '').trim(),
        embedderApiUrl: String(settings?.embedderApiUrl ?? '').trim(),
        embedderSecretKey: ALLOWED_EMBEDDER_SECRET_KEYS.has(rawSecretKey) ? rawSecretKey : '',
    };
}

const FORBIDDEN_SETTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isCharacterDisabledInSettings(settings, avatar) {
    const clean = String(avatar ?? '').trim();
    if (!clean || FORBIDDEN_SETTING_KEYS.has(clean)) return false;
    const map = settings?.disabledCharacters;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
    return Object.hasOwn(map, clean) && map[clean] === true;
}

export function setCharacterDisabledInSettings(settings, avatar, disabled) {
    const clean = String(avatar ?? '').trim();
    if (!settings || !clean || FORBIDDEN_SETTING_KEYS.has(clean)) return false;
    if (!settings.disabledCharacters || typeof settings.disabledCharacters !== 'object' || Array.isArray(settings.disabledCharacters)) {
        settings.disabledCharacters = {};
    }
    if (disabled) {
        settings.disabledCharacters[clean] = true;
    } else {
        delete settings.disabledCharacters[clean];
    }
    return Boolean(disabled);
}

export function isRavenVaultDisabledForContext(context = getStContext(), settings = getSettings()) {
    if (!context || typeof context !== 'object') return false;
    if (context.groupId !== undefined && context.groupId !== null && String(context.groupId).trim() !== '') {
        const gid = String(context.groupId).trim();
        const groups = Array.isArray(context.groups) ? context.groups : [];
        const group = groups.find(g => String(g?.id ?? '').trim() === gid) || null;
        if (!group) return false;
        const mutedSet = new Set(
            (Array.isArray(group.disabled_members) ? group.disabled_members : [])
                .map(m => String(m ?? '').trim())
                .filter(Boolean),
        );
        const activeMembers = (Array.isArray(group.members) ? group.members : [])
            .map(m => String(m ?? '').trim())
            .filter(m => m && !mutedSet.has(m));
        // Option B: pause a group chat only when every non-muted member is toggled off.
        return activeMembers.length > 0 && activeMembers.every(m => isCharacterDisabledInSettings(settings, m));
    }
    const avatar = getActiveCharacterAvatar(context);
    if (!avatar) return false;
    return isCharacterDisabledInSettings(settings, avatar);
}

export function isRavenVaultActiveForContext(context = getStContext(), settings = getSettings()) {
    return Boolean(settings?.enabled && !isRavenVaultDisabledForContext(context, settings));
}

export function getActiveCharacterAvatar(context = stBridge.getContext()) {
    if (!context || context.groupId) return '';
    const chid = context.characterId;
    if (chid === undefined || chid === null || chid === '') return '';
    const charObj = context.characters?.[chid];
    return charObj?.avatar ? String(charObj.avatar).trim() : '';
}

export function getChatVaultOverride(context = stBridge.getContext()) {
    const meta = context?.chatMetadata;
    if (!meta || typeof meta !== 'object') return '';
    const raw = meta[CHAT_VAULT_META_KEY] ?? meta[LEGACY_CHAT_VAULT_META_KEY] ?? '';
    return String(raw).trim();
}

export function setChatVaultOverride(context, vaultId) {
    const meta = context?.chatMetadata;
    if (!meta || typeof meta !== 'object') return false;
    const clean = String(vaultId ?? '').trim();
    let changed = false;
    if (!clean || clean === 'none') {
        if (CHAT_VAULT_META_KEY in meta) {
            delete meta[CHAT_VAULT_META_KEY];
            changed = true;
        }
        if (LEGACY_CHAT_VAULT_META_KEY in meta) {
            delete meta[LEGACY_CHAT_VAULT_META_KEY];
            changed = true;
        }
    } else {
        if (meta[CHAT_VAULT_META_KEY] !== clean) {
            meta[CHAT_VAULT_META_KEY] = clean;
            changed = true;
        }
        if (LEGACY_CHAT_VAULT_META_KEY in meta) {
            delete meta[LEGACY_CHAT_VAULT_META_KEY];
            changed = true;
        }
    }
    return changed;
}

export function resolveActiveTiers(context = stBridge.getContext(), { scope = 'all' } = {}) {
    const settings = getSettings();
    const normalizedScope = String(scope ?? 'all').trim().toLowerCase() || 'all';
    if (!ALLOWED_SCOPES.has(normalizedScope)) {
        return [];
    }

    const extPath = getEffectiveExternalPath(settings);
    const hasCustomVaultDir = Boolean(extPath || (canUseExternalVaultPaths() && String(settings?.vaultDir || '').trim()));
    if (uiState.hasFetchedVaultList && uiState.cachedVaultList.length === 0 && !hasCustomVaultDir) {
        return [];
    }

    const raw = [];

    const chatVault = getChatVaultOverride(context);
    if (chatVault && chatVault !== 'none') {
        raw.push({ tier: 'chat', vaultId: chatVault });
    }

    if (context?.groupId) {
        const gid = String(context.groupId);
        const groupVault = String(settings.groupVaults?.[gid] ?? '').trim();
        if (groupVault && groupVault !== 'none') {
            raw.push({ tier: 'group', vaultId: groupVault });
        }
    } else {
        const avatar = getActiveCharacterAvatar(context);
        if (avatar) {
            const charVault = String(settings.characterVaults?.[avatar] ?? '').trim();
            if (charVault && charVault !== 'none') {
                raw.push({ tier: 'character', vaultId: charVault });
            }
        }
    }

    const globalVault = String(settings.globalVaultId ?? '').trim();
    if (globalVault && globalVault !== 'none') {
        const entry = { tier: 'global', vaultId: globalVault };
        if (extPath) {
            entry.externalPath = extPath;
        }
        raw.push(entry);
    }

    const scoped = normalizedScope === 'all'
        ? raw
        : raw.filter(item => {
            if (normalizedScope === 'character') {
                return item.tier === 'character' || item.tier === 'group';
            }
            return item.tier === normalizedScope;
        });

    const deduped = [];
    const seen = new Set();
    for (const item of scoped) {
        const key = item.externalPath ? `ext:${item.externalPath}` : `id:${item.vaultId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
    }
    return deduped;
}

export async function rewriteVaultBindingsOnRename(oldVaultId, newVaultId, {
    settings = getSettings(),
    context = stBridge.getContext(),
    saveSettings = stBridge.saveSettingsDebounced,
    saveMetadata = null,
} = {}) {
    const oldId = String(oldVaultId ?? '').trim();
    const newId = String(newVaultId ?? '').trim();
    const summary = {
        settingsChanged: false,
        chatUpdated: false,
        characterCount: 0,
        groupCount: 0,
    };
    if (!oldId || !newId || oldId === newId) {
        return summary;
    }

    if (settings && typeof settings === 'object') {
        if (settings.globalVaultId === oldId) {
            settings.globalVaultId = newId;
            summary.settingsChanged = true;
        }
        if (settings.vaultId === oldId) {
            settings.vaultId = newId;
            summary.settingsChanged = true;
        }
        if (settings.characterVaults && typeof settings.characterVaults === 'object' && !Array.isArray(settings.characterVaults)) {
            for (const [key, val] of Object.entries(settings.characterVaults)) {
                if (val === oldId) {
                    settings.characterVaults[key] = newId;
                    summary.characterCount += 1;
                    summary.settingsChanged = true;
                }
            }
        }
        if (settings.groupVaults && typeof settings.groupVaults === 'object' && !Array.isArray(settings.groupVaults)) {
            for (const [key, val] of Object.entries(settings.groupVaults)) {
                if (val === oldId) {
                    settings.groupVaults[key] = newId;
                    summary.groupCount += 1;
                    summary.settingsChanged = true;
                }
            }
        }
        if (summary.settingsChanged && typeof saveSettings === 'function') {
            saveSettings();
        }
    }

    if (context?.chatMetadata && typeof context.chatMetadata === 'object' && getChatVaultOverride(context) === oldId) {
        setChatVaultOverride(context, newId);
        summary.chatUpdated = true;
        const persistMeta = typeof saveMetadata === 'function'
            ? saveMetadata
            : (typeof context.saveMetadata === 'function' ? () => context.saveMetadata() : null);
        if (persistMeta) {
            await persistMeta();
        }
    }

    return summary;
}

export function getTargetWriteVaultId(context = stBridge.getContext()) {
    const settings = getSettings();
    const tiers = resolveActiveTiers(context);
    if (tiers.length > 0 && tiers[0].vaultId) {
        return tiers[0].vaultId;
    }
    if (settings.globalVaultId && settings.globalVaultId !== 'none') {
        return settings.globalVaultId;
    }
    return 'default';
}

export function getLiveMaxContext(context = getStContext()) {
    const raw = Number(context?.maxContext);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.floor(raw);
}

export function evaluatePinnedContextNotice({
    pinnedNoteCount = 0,
    pinnedTokenEstimate = 0,
    maxContext = 0,
} = {}) {
    const count = Math.max(0, Math.round(Number(pinnedNoteCount) || 0));
    if (count <= 0) {
        return { hidden: true, tone: 'neutral', text: '' };
    }
    const tokens = Math.max(0, Math.round(Number(pinnedTokenEstimate) || 0));
    const limit = Math.max(0, Math.floor(Number(maxContext) || 0));
    const noteWord = count === 1 ? 'note' : 'notes';

    if (limit <= 0) {
        return {
            hidden: false,
            tone: 'accent',
            text: `Always active: ${count} ${noteWord} (~${tokens} tok)`,
        };
    }

    const ratio = tokens / limit;
    const pct = Math.round(ratio * 100);

    if (ratio < 0.25) {
        return {
            hidden: false,
            tone: 'accent',
            text: `Always active: ${count} ${noteWord} (~${tokens} tok \u00B7 ${pct}% of ${limit} context)`,
        };
    }
    if (ratio < 0.80) {
        return {
            hidden: false,
            tone: 'warn',
            text: `Always-active notes use ~${tokens} tokens (${pct}% of your ${limit} context limit), leaving less room for chat history.`,
        };
    }
    return {
        hidden: false,
        tone: 'danger',
        text: `Always-active notes (~${tokens} tokens) exceed or nearly fill your SillyTavern context limit (${limit} tokens). Unpin large compendium files or move core rules into a smaller note.`,
    };
}

export function clearExtensionPrompts(settings = getSettings()) {
    const pos = getPromptPositions();
    const systemRole = stBridge.extension_prompt_roles?.SYSTEM ?? 0;
    stBridge.setExtensionPrompt(
        EXTENSION_PROMPT_KEY,
        '',
        settings.position,
        settings.depth,
        settings.scanWorldInfo,
        settings.role,
    );
    stBridge.setExtensionPrompt(
        PINNED_EXTENSION_PROMPT_KEY,
        '',
        pos.IN_PROMPT_POSITION,
        PINNED_EXTENSION_PROMPT_DEPTH,
        false,
        systemRole,
    );
    stBridge.setExtensionPrompt(
        LEGACY_EXTENSION_PROMPT_KEY,
        '',
        settings.position,
        settings.depth,
        settings.scanWorldInfo,
        settings.role,
    );
}

export function isEpisodicActiveInUi(settings = getSettings()) {
    return Boolean(settings?.enableEpisodicMemory && canUseEpisodicMemory());
}

export function computeIsNullLibrary(vaults = uiState.cachedVaultList, totalNotes = uiState.cachedTotalNotes, settings = getSettings()) {
    const extPath = getEffectiveExternalPath(settings);
    const hasCustomVaultDir = Boolean(extPath || (canUseExternalVaultPaths() && String(settings?.vaultDir || '').trim()));
    const hasNumericTotalNotes = typeof totalNotes === 'number' && Number.isFinite(totalNotes);
    return !hasCustomVaultDir && (vaults.length === 0 || (hasNumericTotalNotes && totalNotes === 0));
}

export function formatTierChainText(context = stBridge.getContext()) {
    const tiers = resolveActiveTiers(context);
    if (tiers.length === 0) {
        return 'None';
    }
    const labelForTier = tier => {
        if (tier === 'chat') return 'Chat';
        if (tier === 'group') return 'Group';
        if (tier === 'character') return 'Character';
        return 'Global';
    };
    return tiers.map(t => `${labelForTier(t.tier)} (${t.vaultId})`).join(' > ');
}

export function formatTargetIndicatorText(context = stBridge.getContext()) {
    const settings = getSettings();
    if (!settings.enabled) {
        return 'Paused';
    }
    if (isRavenVaultDisabledForContext(context, settings)) {
        return 'Paused \u00B7 Off for this character';
    }

    const tiers = resolveActiveTiers(context);
    const episodicOn = isEpisodicActiveInUi(settings);
    const hasVault = tiers.length > 0;

    if (!hasVault && !episodicOn) {
        return 'Idle \u00B7 No vault or memory active';
    }
    if (!hasVault && episodicOn) {
        return 'Ready \u00B7 Chat Memory';
    }

    const globalTier = tiers.find(t => t.tier === 'global');
    const overrideTiers = tiers.filter(t => t.tier !== 'global');

    const tierLabel = tier => {
        if (tier === 'chat') return 'Chat';
        if (tier === 'group') return 'Group';
        if (tier === 'character') return 'Character';
        return 'Vault';
    };

    const formatVaultWithCount = (vaultId, compactCount) => {
        const count = uiState.cachedVaultCounts?.[vaultId];
        if (typeof count === 'number' && Number.isFinite(count)) {
            if (compactCount) {
                return `${vaultId} (${count})`;
            }
            return `${vaultId} (${count} ${count === 1 ? 'note' : 'notes'})`;
        }
        return vaultId;
    };

    const parts = [];
    if (globalTier) {
        parts.push(formatVaultWithCount(globalTier.vaultId, episodicOn));
    }
    for (const ov of overrideTiers) {
        const prefix = `${tierLabel(ov.tier)}: ${ov.vaultId}`;
        parts.push(parts.length > 0 ? `+ ${prefix}` : prefix);
    }
    if (episodicOn) {
        parts.push('+ Chat Memory');
    }

    return `Ready \u00B7 ${parts.join(' ')}`;
}

export function deriveChatScopeKey(context) {
    if (!context || typeof context !== 'object') return '';
    if (context.groupId !== undefined && context.groupId !== null && String(context.groupId).trim() !== '') {
        return `group:${String(context.groupId).trim()}`;
    }
    const avatar = getActiveCharacterAvatar(context);
    if (avatar) {
        return `char:${avatar}`;
    }
    if (context.characterId !== undefined && context.characterId !== null && String(context.characterId).trim() !== '') {
        return `charid:${String(context.characterId).trim()}`;
    }
    const name2 = String(context.name2 ?? '').trim();
    if (name2) {
        return `charname:${name2.toLowerCase()}`;
    }
    return '';
}

export function extractChatLineageAndPresence(
    context = getStContext(),
    { chatOverride = null, excludeLastMessage = false, characterMode = undefined } = {},
) {
    const scopeKey = deriveChatScopeKey(context);
    const chatMetadata = context?.chatMetadata && typeof context.chatMetadata === 'object'
        ? context.chatMetadata
        : {};
    const chatIntegrity = String(chatMetadata.integrity ?? '').trim();
    const mainChat = String(chatMetadata.main_chat ?? '').trim();
    const rawChatId = context?.chatId
        ?? (typeof context?.getCurrentChatId === 'function' ? context.getCurrentChatId() : '')
        ?? '';
    const chatId = String(rawChatId ?? '').trim();
    const chatName = String(chatMetadata.chat_name || chatId || mainChat || '').trim();

    const rawChat = Array.isArray(chatOverride)
        ? chatOverride
        : (Array.isArray(context?.chat) ? context.chat : []);
    const effectiveLen = excludeLastMessage
        ? Math.max(0, rawChat.length - 1)
        : rawChat.length;
    const headMesId = effectiveLen - 1;
    const activeSwipes = {};
    const messageHashes = computeChatMessageHashes(rawChat, { maxLen: effectiveLen });
    for (let i = 0; i < effectiveLen; i += 1) {
        const msg = rawChat[i];
        if (!msg || typeof msg !== 'object') continue;
        const parsedSwipe = Number(msg.swipe_id ?? 0);
        activeSwipes[i] = Number.isFinite(parsedSwipe) && parsedSwipe >= 0
            ? Math.floor(parsedSwipe)
            : 0;
    }
    const currentTick = Math.max(0, headMesId);

    const presentCharacters = [];
    const seenPresent = new Set();
    const pushPresent = (rawName) => {
        const clean = String(rawName ?? '').trim();
        if (!clean) return;
        const key = clean.toLowerCase();
        if (seenPresent.has(key)) return;
        seenPresent.add(key);
        presentCharacters.push(clean);
    };

    const disabledNameKeys = new Set();
    if (context?.groupId) {
        const gid = String(context.groupId);
        const groups = Array.isArray(context.groups) ? context.groups : [];
        const group = groups.find(g => String(g?.id ?? '') === gid) || null;
        const disabledSet = new Set(
            (Array.isArray(group?.disabled_members) ? group.disabled_members : [])
                .map(m => String(m ?? '').trim())
                .filter(Boolean),
        );
        const members = Array.isArray(group?.members) ? group.members : [];
        const characters = Array.isArray(context.characters) ? context.characters : [];
        for (const disabledAvatar of disabledSet) {
            const matchedDisabled = characters.find(c => String(c?.avatar ?? '').trim() === disabledAvatar);
            if (matchedDisabled?.name) {
                disabledNameKeys.add(String(matchedDisabled.name).trim().toLowerCase());
            }
            disabledNameKeys.add(disabledAvatar.replace(/\.(?:png|webp|jpe?g|json)$/i, '').toLowerCase());
        }
        for (const member of members) {
            const avatarKey = String(member ?? '').trim();
            if (!avatarKey || disabledSet.has(avatarKey)) continue;
            const matchedChar = characters.find(c => String(c?.avatar ?? '').trim() === avatarKey);
            if (matchedChar?.name) {
                pushPresent(matchedChar.name);
            } else {
                pushPresent(avatarKey.replace(/\.(?:png|webp|jpe?g|json)$/i, ''));
            }
        }
        pushPresent(context?.name1);
    } else {
        pushPresent(context?.name2);
        pushPresent(context?.name1);
    }

    const effectiveMode = characterMode !== undefined
        ? (String(characterMode).trim().toLowerCase() === 'world_narrator' ? 'world_narrator' : 'character')
        : getEffectiveCharacterMode();
    if (effectiveMode === 'world_narrator' || Boolean(context?.groupId)) {
        const sceneMeta = chatMetadata?.ravenvault_scene;
        const rawScenePresent = sceneMeta && typeof sceneMeta === 'object' && !Array.isArray(sceneMeta)
            ? sceneMeta.presentCharacters
            : null;
        if (Array.isArray(rawScenePresent)) {
            const limit = Math.min(rawScenePresent.length, 32);
            for (let i = 0; i < limit; i += 1) {
                const candidate = rawScenePresent[i];
                if (typeof candidate !== 'string') continue;
                const cleanName = candidate.replace(/[\u0000-\u001F\u007F]/g, '').trim();
                if (!cleanName || cleanName.length > 120) continue;
                if (disabledNameKeys.has(cleanName.toLowerCase())) continue;
                pushPresent(cleanName);
            }
        }
    }

    return {
        scopeKey,
        mainChat,
        chatId,
        chatIntegrity,
        chatName,
        headMesId,
        activeSwipes,
        currentTick,
        presentCharacters,
        messageHashes,
    };
}

export function hasActiveChatLineage(lineage) {
    return Boolean(lineage && (lineage.chatIntegrity || lineage.chatId || lineage.mainChat));
}

export function getChatLineageKey(lineage) {
    if (!lineage) return '';
    const base = lineage.chatIntegrity || lineage.chatId || lineage.mainChat || '';
    if (!base) return '';
    return lineage.scopeKey ? `${lineage.scopeKey}|${base}` : base;
}

export function getCurrentEpisodicChatKey(context = getStContext()) {
    return getChatLineageKey(extractChatLineageAndPresence(context));
}

export function getMemorySleepPausedWarning(settings = getSettings(), context = getStContext()) {
    if (uiState.extensionDisabled || !settings?.enabled) {
        return 'RavenVault is paused \u2014 resume RavenVault before running Memory Sleep.';
    }
    if (isRavenVaultDisabledForContext(context, settings)) {
        return 'RavenVault is turned off for this character \u2014 toggle the bird icon on the character sheet to enable Memory Sleep.';
    }
    if (!settings?.enableEpisodicMemory) {
        return 'Episodic Chat Memory is disabled \u2014 enable Episodic Chat Memory before running Memory Sleep.';
    }
    return '';
}

export function getCompilerOnlineStatus(ctx = getStContext()) {
    if (ctx?.onlineStatus !== undefined && ctx.onlineStatus !== uiState.lastSeenCtxOnlineStatus) {
        uiState.lastSeenCtxOnlineStatus = ctx.onlineStatus;
        uiState.observedOnlineStatus = ctx.onlineStatus;
    }
    return String(uiState.observedOnlineStatus ?? ctx?.onlineStatus ?? '').trim();
}

export function getBackfillPreflightError(ctx = getStContext(), settings = getSettings()) {
    if (uiState.extensionDisabled || !settings?.enabled) {
        return 'RavenVault is paused \u2014 resume RavenVault before backfilling earlier messages.';
    }
    if (isRavenVaultDisabledForContext(ctx, settings)) {
        return 'RavenVault is turned off for this character \u2014 toggle the crow icon on the character sheet to backfill earlier messages.';
    }
    if (!settings?.enableEpisodicMemory || !canUseEpisodicMemory()) {
        return 'Episodic Chat Memory is disabled \u2014 enable Episodic Chat Memory before backfilling earlier messages.';
    }
    if (!uiState.serverPluginAvailable) {
        return 'Server plugin unavailable \u2014 reconnect before backfilling earlier messages.';
    }
    const lineage = extractChatLineageAndPresence(ctx);
    if (!hasActiveChatLineage(lineage)) {
        return 'Open a chat before backfilling earlier messages.';
    }
    if (settings.compilerSource === 'custom') {
        if (!String(settings.compilerApiUrl ?? '').trim()) {
            return 'Set a custom API URL in AI Wiki Builder before backfilling earlier messages.';
        }
        return '';
    }
    const hasGenFn = typeof ctx?.generateRaw === 'function';
    const onlineStatus = getCompilerOnlineStatus(ctx);
    if (!hasGenFn || onlineStatus === 'no_connection') {
        return 'No active AI connection \u2014 connect an API in SillyTavern or set a custom endpoint in AI Wiki Builder before backfilling.';
    }
    return '';
}

export function getOptionalCustomMaxPrimarySections(settings) {
    const raw = settings?.maxPrimarySections;
    if (raw === undefined || raw === null || raw === '') return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 1) return undefined;
    const normalized = clampInt(parsed, 1, 20, getDefaultSettings().maxPrimarySections);
    return normalized !== getDefaultSettings().maxPrimarySections ? normalized : undefined;
}

export function getWalkthroughOfflineStatus(variant = uiState.nimoWalkthroughVariant, detail = uiState.serverPluginLastError) {
    if (variant === 'nimo_multiplayer') {
        return {
            text: detail || 'RavenVault is paused on NimoTavern Multiplayer.',
            state: 'neutral',
        };
    }
    if (variant === 'nimo_branch') {
        return {
            text: detail || 'NimoFramework backend not loaded yet. Switch to the nimo branch and reload.',
            state: 'warning',
        };
    }
    if (variant === 'legacy_plugin') {
        return {
            text: detail || LEGACY_PLUGIN_UPGRADE_NOTICE,
            state: 'warning',
        };
    }
    const suffix = detail && !/server plugin not detected/i.test(detail)
        ? ` (${detail})`
        : '';
    return {
        text: `Server Plugin not detected yet${suffix}. Complete the 3 steps above and click Check Connection.`,
        state: 'warning',
    };
}

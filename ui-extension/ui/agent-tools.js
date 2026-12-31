/**
 * RavenVault UI: Opt-in read-only SillyTavern ToolManager function-tool registration & knower extraction (Layer 4).
 */
import { getStContext, stBridge } from './st-bridge.js';
import {
    AGENT_TOOL_NAMES,
    ALLOWED_NEIGHBOR_DIRECTIONS,
    computeMessageFingerprint,
    computeTurnContentSha256Client,
    escapePromptTokens,
    escapeStMacros,
    hasMessageErrorFlag,
    OPAQUE_UNAVAILABLE_TURN_MESSAGE,
    parseStrictNonNegativeIntSwipeId,
    PLUGIN_BASE,
    stripReasoningBlocks,
    VAULT_AGENT_TOOL_NAMES,
} from './text-utils.js';
import { estimateTokensClient } from './markdown-client.js';
import { uiHooks, uiState } from './state.js';
import {
    cleanMessageForQuery,
    extractChatLineageAndPresence,
    formatPluginHttpError,
    getEffectiveExternalPath,
    getEmbedderPayload,
    getOptionalCustomMaxPrimarySections,
    getSettings,
    hasActiveChatLineage,
    isRavenVaultActiveForContext,
    resolveActiveTiers,
} from './settings-tiers.js';
import { refreshVaultDropdown } from './drawer-sync.js';

const MAX_EXTRACTOR_TARGET_TURN_CHARS = 8000;
const MAX_EXTRACTOR_SPEAKER_CHARS = 120;

const registeredToolNames = new Set();
let resolveTurnEndpointUnsupported = false;
let lastSyncedStatusRefreshSeq = -1;
let lastSyncedEpisodicDesired = false;

function truncateSurrogateSafeClient(text, maxChars) {
    const str = String(text ?? '');
    if (str.length <= maxChars) return str;
    let end = maxChars;
    const prev = str.charCodeAt(end - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) {
        end -= 1;
    }
    return str.slice(0, Math.max(0, end));
}

function sanitizeInlineSpeakerClient(raw) {
    return String(raw ?? '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim();
}

function clampTextToTokenBudgetClient(text, maxTokens) {
    const str = String(text ?? '').trim();
    if (!str || maxTokens <= 0) return '';
    if (estimateTokensClient(str) <= maxTokens) return str;
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        let end = mid;
        if (end > 0) {
            const prev = str.charCodeAt(end - 1);
            if (prev >= 0xD800 && prev <= 0xDBFF) {
                end -= 1;
            }
        }
        const candidate = `${str.slice(0, end).trimEnd()}\u2026`;
        if (estimateTokensClient(candidate) <= maxTokens) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    if (lo <= 0) return '';
    let end = lo;
    const prev = str.charCodeAt(end - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) {
        end -= 1;
    }
    const trimmed = str.slice(0, end).trimEnd();
    return trimmed ? `${trimmed}\u2026` : '';
}

function buildOptionalVaultTierPayload(context, settings) {
    const tiers = resolveActiveTiers(context, { scope: 'all' });
    if (tiers.length === 0) {
        return {};
    }
    const extPath = getEffectiveExternalPath(settings);
    return {
        vaultId: tiers[0].vaultId,
        tiers,
        ...(extPath ? { externalPath: extPath } : {}),
    };
}

function isDereferenceableEpisodicHit(item) {
    if (!item || typeof item !== 'object') return false;
    const edgeId = typeof item.edgeId === 'string' ? item.edgeId.trim() : '';
    if (!edgeId) return false;
    const origin = String(item.origin ?? '').trim().toLowerCase();
    if (origin !== 'extracted') return false;
    if (Boolean(item.isPinned ?? item.is_pinned)) return false;
    if (
        Boolean(item.isFalseBelief ?? item.is_false_belief)
        || item.epistemicView === 'false_belief'
        || item.epistemicView === 'public_with_false_belief'
    ) {
        return false;
    }
    return true;
}

function clampEpisodicLinePreservingHandle(line, maxTokens) {
    const str = String(line ?? '').trim();
    if (!str || maxTokens <= 0) return '';
    if (estimateTokensClient(str) <= maxTokens) return str;
    const handleMatch = str.match(/(\s+\[edge_id:\s*[^\]\s]+\])$/);
    if (handleMatch) {
        const handleSuffix = handleMatch[1];
        const bodyPart = str.slice(0, str.length - handleSuffix.length).trimEnd();
        const suffixTok = estimateTokensClient(handleSuffix);
        if (maxTokens > suffixTok + 6) {
            const clampedBody = clampTextToTokenBudgetClient(bodyPart, maxTokens - suffixTok);
            if (clampedBody) {
                const candidate = `${clampedBody}${handleSuffix}`;
                if (estimateTokensClient(candidate) <= maxTokens) {
                    return candidate;
                }
            }
        }
        return clampTextToTokenBudgetClient(bodyPart, maxTokens);
    }
    return clampTextToTokenBudgetClient(str, maxTokens);
}
function formatEpisodicItemLine(item, { allowHandles = true } = {}) {
    const rendered = typeof item?.renderedLine === 'string' ? item.renderedLine.trim() : '';
    let base = rendered ? escapePromptTokens(rendered) : '';
    if (!base) {
        const fact = escapePromptTokens(
            String(item?.factText ?? item?.believedFactText ?? '').replace(/[\r\n\t]+/g, ' ').trim(),
        );
        if (!fact) return '';
        const timeLabel = escapePromptTokens(
            String(item?.storyTimeLabel ?? item?.eventTimeLabel ?? '').replace(/[\r\n\t]+/g, ' ').trim(),
        );
        const threadStatus = String(item?.threadStatus ?? '').trim().toLowerCase();
        const timePrefix = timeLabel ? `[${timeLabel}] ` : '';
        const statusSuffix = (threadStatus && threadStatus !== 'none')
            ? ` (${escapePromptTokens(threadStatus)})`
            : '';
        base = `- ${timePrefix}${fact}${statusSuffix}`;
    }
    if (allowHandles && isDereferenceableEpisodicHit(item) && !base.includes('[edge_id:')) {
        return `${base} [edge_id: ${escapePromptTokens(item.edgeId.trim())}]`;
    }
    return base;
}

function formatCompactCausalBreadcrumb(chainEntry) {
    const steps = Array.isArray(chainEntry?.chain) ? chainEntry.chain : [];
    if (steps.length < 2) return '';
    const labels = [];
    for (const step of steps) {
        const rawFact = String(step?.factText ?? step?.subjectRaw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
        if (!rawFact) continue;
        const compact = rawFact.length > 72
            ? `${truncateSurrogateSafeClient(rawFact, 69).trimEnd()}\u2026`
            : rawFact;
        labels.push(escapePromptTokens(compact));
    }
    if (labels.length < 2) return '';
    return `  Cause chain: ${labels.join(' -> ')}`;
}

export function formatEpisodicSearchPrompt(res, { tokenBudget = 320, query = '', allowHandles = true } = {}) {
    const safeBudget = Math.max(80, Math.min(1200, Math.floor(Number(tokenBudget) || 320)));
    const hits = Array.isArray(res?.hits) ? res.hits : [];
    const openThreads = Array.isArray(res?.openThreads) ? res.openThreads : [];
    const causalChains = res?.causalChains && typeof res.causalChains === 'object'
        ? res.causalChains
        : {};

    const seenEdgeIds = new Set();
    const primaryItems = [];
    for (const hit of hits) {
        if (!hit || typeof hit !== 'object') continue;
        const eid = typeof hit.edgeId === 'string' ? hit.edgeId.trim() : '';
        if (eid) {
            if (seenEdgeIds.has(eid)) continue;
            seenEdgeIds.add(eid);
        }
        const line = formatEpisodicItemLine(hit, { allowHandles });
        if (!line) continue;
        const chainLine = eid ? formatCompactCausalBreadcrumb(causalChains[eid]) : '';
        primaryItems.push({ line, chainLine });
    }

    const extraThreadLines = [];
    for (const thread of openThreads) {
        if (!thread || typeof thread !== 'object') continue;
        const eid = typeof thread.edgeId === 'string' ? thread.edgeId.trim() : '';
        if (eid) {
            if (seenEdgeIds.has(eid)) continue;
            seenEdgeIds.add(eid);
        }
        const line = formatEpisodicItemLine(thread, { allowHandles });
        if (line) {
            extraThreadLines.push(line);
        }
    }

    if (primaryItems.length === 0 && extraThreadLines.length === 0) {
        const fallbackPrompt = String(res?.injectedPrompt ?? '').trim();
        if (!res?.gatedOut && fallbackPrompt) {
            return clampTextToTokenBudgetClient(escapePromptTokens(fallbackPrompt), safeBudget);
        }
        return `No matching chat memory found for "${escapePromptTokens(query)}".`;
    }

    const header = '[Chat Memory Search Results]';
    const outLines = [header];

    for (const item of primaryItems) {
        const candidate = `${outLines.join('\n')}\n${item.line}`;
        if (estimateTokensClient(candidate) <= safeBudget) {
            outLines.push(item.line);
            if (item.chainLine) {
                const withChain = `${outLines.join('\n')}\n${item.chainLine}`;
                if (estimateTokensClient(withChain) <= safeBudget) {
                    outLines.push(item.chainLine);
                }
            }
        } else if (outLines.length === 1) {
            const headerTok = estimateTokensClient(`${header}\n`);
            const remaining = Math.max(0, safeBudget - headerTok);
            const trimmed = clampEpisodicLinePreservingHandle(item.line, remaining);
            if (trimmed && estimateTokensClient(`${header}\n${trimmed}`) <= safeBudget) {
                outLines.push(trimmed);
            }
            break;
        } else {
            break;
        }
    }

    if (extraThreadLines.length > 0) {
        const threadHeader = '### Open Plot Threads';
        let addedThreadHeader = false;
        for (const line of extraThreadLines) {
            const candidate = addedThreadHeader
                ? `${outLines.join('\n')}\n${line}`
                : `${outLines.join('\n')}\n${threadHeader}\n${line}`;
            if (estimateTokensClient(candidate) <= safeBudget) {
                if (!addedThreadHeader) {
                    outLines.push(threadHeader);
                    addedThreadHeader = true;
                }
                outLines.push(line);
            } else if (outLines.length === 1) {
                const prefix = `${header}\n${threadHeader}\n`;
                const remaining = Math.max(0, safeBudget - estimateTokensClient(prefix));
                const trimmed = clampEpisodicLinePreservingHandle(line, remaining);
                if (trimmed && estimateTokensClient(`${prefix}${trimmed}`) <= safeBudget) {
                    outLines.push(threadHeader, trimmed);
                }
                break;
            } else {
                break;
            }
        }
    }

    if (outLines.length <= 1) {
        return `No matching chat memory found for "${escapePromptTokens(query)}".`;
    }

    const joined = outLines.join('\n');
    return estimateTokensClient(joined) <= safeBudget
        ? joined
        : clampTextToTokenBudgetClient(joined, safeBudget);
}

async function verifyTurnContentSha256(msg, targetMesId, targetSwipeId, rawText, expectedContentSha256, context) {
    const expectedSha = String(expectedContentSha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        return false;
    }
    const isUser = Boolean(msg.is_user);
    const cleanActiveChar = truncateSurrogateSafeClient(
        sanitizeInlineSpeakerClient(context?.name2 ?? ''),
        MAX_EXTRACTOR_SPEAKER_CHARS,
    );
    const cleanMsgName = sanitizeInlineSpeakerClient(msg.name);
    const promptsSpeaker = truncateSurrogateSafeClient(
        cleanMsgName || (isUser ? 'User' : (cleanActiveChar || 'Character')),
        MAX_EXTRACTOR_SPEAKER_CHARS,
    );
    const speakerCandidates = [promptsSpeaker];
    const addSpeaker = (cand) => {
        if (typeof cand === 'string' && !speakerCandidates.includes(cand)) {
            speakerCandidates.push(cand);
        }
    };
    if (!cleanMsgName) {
        if (isUser) {
            addSpeaker(sanitizeInlineSpeakerClient(context?.name1) || 'User');
        } else {
            addSpeaker(cleanActiveChar);
            addSpeaker('Character');
        }
        addSpeaker('');
    } else if (typeof msg.name === 'string' && msg.name !== promptsSpeaker) {
        addSpeaker(msg.name);
    }

    const promptsText = truncateSurrogateSafeClient(
        stripReasoningBlocks(rawText),
        MAX_EXTRACTOR_TARGET_TURN_CHARS,
    );
    const textCandidates = [promptsText];
    if (rawText !== promptsText) {
        textCandidates.push(rawText);
    }

    for (const speaker of speakerCandidates) {
        for (const text of textCandidates) {
            const sha = await computeTurnContentSha256Client({
                targetMesId,
                targetSwipeId,
                speaker,
                isUser,
                text,
            });
            if (sha === expectedSha) {
                return true;
            }
        }
    }
    return false;
}

async function verifyAndExtractTurnMessage(chat, spec, context, { requireUser = false } = {}) {
    if (!Array.isArray(chat) || !spec || typeof spec !== 'object') return null;
    if (!Number.isInteger(spec.mesId) || spec.mesId < 0) return null;
    if (!Number.isInteger(spec.swipeId) || spec.swipeId < 0) return null;
    if (typeof spec.expectedMessageHash !== 'string' || !spec.expectedMessageHash) return null;

    const msg = chat[spec.mesId];
    if (!msg || typeof msg !== 'object') return null;
    if (requireUser && msg.is_user !== true) return null;
    if (msg.is_system || msg.extra?.is_quiet || hasMessageErrorFlag(msg)) return null;
    if (parseStrictNonNegativeIntSwipeId(msg.swipe_id) !== spec.swipeId) return null;

    const swipeEntry = Array.isArray(msg.swipes) ? msg.swipes[spec.swipeId] : undefined;
    if (typeof msg.mes === 'string' && typeof swipeEntry === 'string' && msg.mes !== swipeEntry) {
        return null;
    }

    const rawText = typeof msg.mes === 'string'
        ? msg.mes
        : (typeof swipeEntry === 'string' ? swipeEntry : null);
    if (typeof rawText !== 'string') return null;

    if (computeMessageFingerprint(msg) !== spec.expectedMessageHash) {
        return null;
    }

    if (spec.expectedContentSha256) {
        const shaOk = await verifyTurnContentSha256(
            msg,
            spec.mesId,
            spec.swipeId,
            rawText,
            spec.expectedContentSha256,
            context,
        );
        if (!shaOk) return null;
    } else if (spec.swipeId > 0) {
        return null;
    }

    let withoutHostReasoning = rawText;
    if (typeof stBridge.removeReasoningFromString === 'function') {
        try {
            const stripped = stBridge.removeReasoningFromString(rawText);
            if (typeof stripped === 'string') {
                withoutHostReasoning = stripped;
            }
        } catch {
            withoutHostReasoning = rawText;
        }
    }
    const cleanedBody = stripReasoningBlocks(withoutHostReasoning);
    if (!cleanedBody) return null;

    const rawSpeaker = sanitizeInlineSpeakerClient(msg.name)
        || (msg.is_user
            ? (sanitizeInlineSpeakerClient(context?.name1) || 'User')
            : (sanitizeInlineSpeakerClient(context?.name2) || 'Character'));
    const safeSpeaker = escapePromptTokens(rawSpeaker);
    const safeBody = escapePromptTokens(cleanedBody);
    if (!safeBody) return null;

    return {
        mesId: spec.mesId,
        swipeId: spec.swipeId,
        isUser: Boolean(msg.is_user),
        speaker: safeSpeaker,
        body: safeBody,
    };
}

function formatReadTurnOutput(edgeId, targetTurn, precedingTurn, tokenBudget) {
    const safeBudget = Math.max(80, Math.min(600, Math.floor(Number(tokenBudget) || 600)));
    const header = `[Original Chat Turn \u2014 edge_id: ${escapePromptTokens(edgeId)}, turn #${targetTurn.mesId}]`;
    const targetLine = `${targetTurn.speaker}: ${targetTurn.body}`;
    if (!precedingTurn) {
        const full = `${header}\n${targetLine}`;
        return estimateTokensClient(full) <= safeBudget
            ? full
            : clampTextToTokenBudgetClient(full, safeBudget);
    }

    const prevPrefix = `${precedingTurn.speaker} (preceding): `;
    const full = `${header}\n${prevPrefix}${precedingTurn.body}\n${targetLine}`;
    if (estimateTokensClient(full) <= safeBudget) {
        return full;
    }

    const headerTok = estimateTokensClient(`${header}\n`);
    const remaining = Math.max(16, safeBudget - headerTok);
    const targetTok = estimateTokensClient(targetLine);
    const prevBudget = targetTok < remaining
        ? Math.max(0, remaining - targetTok - 2)
        : Math.floor(remaining * 0.3);
    if (prevBudget >= 12) {
        const clampedPrev = clampTextToTokenBudgetClient(`${prevPrefix}${precedingTurn.body}`, prevBudget);
        const combined = clampedPrev
            ? `${header}\n${clampedPrev}\n${targetLine}`
            : `${header}\n${targetLine}`;
        return estimateTokensClient(combined) <= safeBudget
            ? combined
            : clampTextToTokenBudgetClient(combined, safeBudget);
    }

    const targetOnly = `${header}\n${targetLine}`;
    return estimateTokensClient(targetOnly) <= safeBudget
        ? targetOnly
        : clampTextToTokenBudgetClient(targetOnly, safeBudget);
}

export function extractAgentSceneKnowerContext(context = getStContext()) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (chat.length === 0) return '';
    const isGroup = Boolean(context?.groupId);
    const activeChar = String(context?.name2 ?? '').trim();

    for (let i = chat.length - 1; i >= 0; i -= 1) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const cleaned = cleanMessageForQuery(m.mes);
        if (!cleaned || cleaned === '...') continue;

        if (!isGroup) {
            if (m.is_user === true) {
                return cleaned;
            }
            continue;
        }

        if (!m.is_user && activeChar && String(m.name ?? '').trim() === activeChar) {
            continue;
        }
        return cleaned;
    }
    return '';
}

export function normalizeAgentOptionalString(rawVal) {
    if (rawVal === undefined || rawVal === null) return undefined;
    const str = String(rawVal).trim();
    return str.length > 0 ? str : undefined;
}

export function normalizeAgentOptionalPositiveInt(rawVal, min, max) {
    if (rawVal === undefined || rawVal === null || rawVal === '' || typeof rawVal === 'boolean' || Array.isArray(rawVal)) {
        return undefined;
    }
    const parsed = Number(rawVal);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return undefined;
    }
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function formatVaultReadPagePrompt(res) {
    if (!res?.found) return '';
    const title = escapeStMacros(res.title || res.relPath || 'Untitled');
    const relPath = escapeStMacros(res.relPath || '');
    const entityType = escapeStMacros(res.entityType || 'note');
    const tier = escapeStMacros(res.tier || 'global');
    const lines = [`# ${title} (${entityType} | ${relPath} | tier: ${tier})`];

    const aliases = Array.isArray(res.aliases) ? res.aliases.map(escapeStMacros).filter(Boolean) : [];
    if (aliases.length > 0) {
        lines.push(`Aliases: ${aliases.join(', ')}`);
    }
    const tags = Array.isArray(res.tags) ? res.tags.map(escapeStMacros).filter(Boolean) : [];
    if (tags.length > 0) {
        lines.push(`Tags: ${tags.join(', ')}`);
    }
    if (res.truncated) {
        lines.push(`[Truncated: showing ${res.returnedSections ?? 0}/${res.totalSections ?? 0} section(s), ~${res.tokenEstimate ?? 0} tok]`);
    }

    const sections = Array.isArray(res.sections) ? res.sections : [];
    if (sections.length === 0) {
        const available = Array.isArray(res.availableHeadings)
            ? res.availableHeadings.map(escapeStMacros).filter(Boolean)
            : [];
        if (available.length > 0) {
            lines.push('', `No sections matched the requested heading. Available headings: ${available.join(' | ')}`);
        } else if (res.leadSummary) {
            lines.push('', escapeStMacros(res.leadSummary));
        }
        return lines.join('\n');
    }

    for (const sec of sections) {
        const heading = escapeStMacros(sec?.headingPath || '');
        const content = escapeStMacros(sec?.content || '').trim();
        lines.push('');
        if (heading) {
            lines.push(`## ${heading}`);
        }
        if (content) {
            lines.push(content);
        }
    }
    return lines.join('\n');
}

export function formatVaultNeighborsPrompt(res) {
    if (!res?.found) return '';
    const title = escapeStMacros(res.title || res.relPath || 'Untitled');
    const relPath = escapeStMacros(res.relPath || '');
    const entityType = escapeStMacros(res.entityType || 'note');
    const tier = escapeStMacros(res.tier || 'global');
    const lines = [`# Links for ${title} (${entityType} | ${relPath} | tier: ${tier})`];
    if (res.leadSummary) {
        lines.push(`Summary: ${escapeStMacros(res.leadSummary)}`);
    }

    const outgoing = Array.isArray(res.outgoingLinks) ? res.outgoingLinks : [];
    const backlinks = Array.isArray(res.backlinks) ? res.backlinks : [];

    lines.push('', `Outgoing Links (${outgoing.length}):`);
    if (outgoing.length === 0) {
        lines.push('- (none)');
    } else {
        for (const link of outgoing) {
            const relType = escapeStMacros(link?.relationType || 'mentions');
            if (link?.resolved) {
                const tTitle = escapeStMacros(link.targetTitle || link.targetRelPath || link.targetRaw || '');
                const tPath = escapeStMacros(link.targetRelPath || '');
                const tType = escapeStMacros(link.targetEntityType || 'note');
                const summary = link.leadSummary ? ` — ${escapeStMacros(link.leadSummary)}` : '';
                lines.push(`- [${relType}] [[${tTitle}]] (${tType}, ${tPath})${summary}`);
            } else {
                const tRaw = escapeStMacros(link?.targetRaw || '');
                lines.push(`- [${relType}] [[${tRaw}]] (unresolved)`);
            }
        }
    }

    lines.push('', `Incoming Backlinks (${backlinks.length}):`);
    if (backlinks.length === 0) {
        lines.push('- (none)');
    } else {
        for (const bl of backlinks) {
            const relType = escapeStMacros(bl?.relationType || 'mentions');
            const sTitle = escapeStMacros(bl?.title || bl?.relPath || '');
            const sPath = escapeStMacros(bl?.relPath || '');
            const sType = escapeStMacros(bl?.entityType || 'note');
            const summary = bl?.leadSummary ? ` — ${escapeStMacros(bl.leadSummary)}` : '';
            lines.push(`- [${relType}] [[${sTitle}]] (${sType}, ${sPath})${summary}`);
        }
    }
    return lines.join('\n');
}

export function buildAgentFunctionToolDefinitions() {
    const shouldRegister = () => {
        const settings = getSettings();
        const context = getStContext();
        return Boolean(
            uiState.hasCompletedStatusCheck
            && uiState.serverPluginAvailable
            && uiState.serverPluginCapabilities.agentTools
            && isRavenVaultActiveForContext(context, settings)
            && settings.enableAgentTools
            && resolveActiveTiers(context).length > 0,
        );
    };

    const shouldRegisterEpisodicSearch = () => {
        const settings = getSettings();
        const context = getStContext();
        return Boolean(
            uiState.hasCompletedStatusCheck
            && uiState.serverPluginAvailable
            && uiState.serverPluginCapabilities.agentTools
            && uiState.serverPluginCapabilities.episodicLedger
            && isRavenVaultActiveForContext(context, settings)
            && settings.enableAgentTools
            && settings.enableEpisodicMemory
            && hasActiveChatLineage(extractChatLineageAndPresence(context)),
        );
    };

    const shouldRegisterEpisodicReadTurn = () => Boolean(
        shouldRegisterEpisodicSearch() && !resolveTurnEndpointUnsupported,
    );

    return [
        {
            name: 'vault_search',
            displayName: 'Search RavenVault',
            description: 'Search active Markdown lore vaults by keywords, entity names, or concepts. Use this to find relevant lore pages before reading full sections.',
            stealth: false,
            shouldRegister,
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Search query text, entity name, or keywords to look up in the vault.',
                    },
                    tokenBudget: {
                        type: 'integer',
                        description: 'Optional maximum token budget for returned search results (80 to 2500).',
                    },
                },
                required: ['query'],
            },
            formatMessage: params => {
                const q = String(params?.query ?? '').trim();
                return `Searching RavenVault for "${q || '...'}"...`;
            },
            action: async params => {
                try {
                    const query = normalizeAgentOptionalString(params?.query);
                    if (!query) {
                        return 'Please provide a non-empty search query.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    if (!isRavenVaultActiveForContext(context, settings)) {
                        return 'RavenVault is turned off for this character.';
                    }
                    const tiers = resolveActiveTiers(context, { scope: 'all' });
                    if (tiers.length === 0) {
                        return 'No active RavenVault configured for this chat.';
                    }
                    const tokenBudget = normalizeAgentOptionalPositiveInt(params?.tokenBudget, 80, 2500)
                        ?? settings.tokenBudget;
                    const resp = await fetch(`${PLUGIN_BASE}/query`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: tiers[0].vaultId,
                            tiers,
                            externalPath: getEffectiveExternalPath(settings),
                            ...getEmbedderPayload(settings),
                            queryText: query,
                            latestTurnText: query,
                            priorContextText: '',
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                            includeConstant: false,
                            tokenBudget,
                            ...(getOptionalCustomMaxPrimarySections(settings) !== undefined
                                ? { maxPrimarySections: getOptionalCustomMaxPrimarySections(settings) }
                                : {}),
                            expandHops: settings.expandHops ? 1 : 0,
                        }),
                    });
                    if (!resp.ok) {
                        return `Vault search failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    const promptText = String(res?.injectedPrompt ?? '').trim();
                    if (res?.gatedOut || !promptText) {
                        return `No matching vault lore found for "${escapeStMacros(query)}".`;
                    }
                    return escapeStMacros(promptText);
                } catch (err) {
                    console.error('[RavenVault] vault_search tool error:', err);
                    return `Vault search failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
        {
            name: 'vault_read_page',
            displayName: 'Read RavenVault Page',
            description: 'Read a specific RavenVault page (or one section heading) by title, alias, path, or [[wikilink]].',
            stealth: false,
            shouldRegister,
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        description: 'Page title, alias, relative path, or [[wikilink]] to read.',
                    },
                    heading: {
                        type: 'string',
                        description: 'Optional section heading to filter the returned page sections.',
                    },
                    tokenBudget: {
                        type: 'integer',
                        description: 'Optional maximum token budget for returned sections (80 to 2500).',
                    },
                },
                required: ['target'],
            },
            formatMessage: params => {
                const target = String(params?.target ?? '').trim();
                return `Reading RavenVault page "${target || '...'}"...`;
            },
            action: async params => {
                try {
                    const target = normalizeAgentOptionalString(params?.target);
                    if (!target) {
                        return 'Please provide a target page title or path.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    if (!isRavenVaultActiveForContext(context, settings)) {
                        return 'RavenVault is turned off for this character.';
                    }
                    const tiers = resolveActiveTiers(context, { scope: 'all' });
                    if (tiers.length === 0) {
                        return 'No active RavenVault configured for this chat.';
                    }
                    const heading = normalizeAgentOptionalString(params?.heading);
                    const tokenBudget = normalizeAgentOptionalPositiveInt(params?.tokenBudget, 80, 2500);
                    const resp = await fetch(`${PLUGIN_BASE}/agent/read-page`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: tiers[0].vaultId,
                            tiers,
                            externalPath: getEffectiveExternalPath(settings),
                            target,
                            ...(heading !== undefined ? { heading } : {}),
                            ...(tokenBudget !== undefined ? { tokenBudget } : {}),
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        if (resp.status === 404) {
                            const msg = formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/agent/read-page',
                                pluginConnected: uiState.serverPluginAvailable,
                            });
                            if (uiState.serverPluginAvailable) {
                                uiState.serverPluginCapabilities.agentTools = false;
                                syncAgentFunctionTools();
                                void refreshVaultDropdown();
                            }
                            return msg;
                        }
                        return `Vault read failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    if (!res?.found) {
                        return `No matching vault note found for "${escapeStMacros(target)}".`;
                    }
                    return formatVaultReadPagePrompt(res);
                } catch (err) {
                    console.error('[RavenVault] vault_read_page tool error:', err);
                    return `Vault read failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
        {
            name: 'vault_neighbors',
            displayName: 'Inspect RavenVault Links',
            description: 'Inspect outgoing [[wikilinks]] and incoming backlinks connected to a RavenVault page.',
            stealth: false,
            shouldRegister,
            parameters: {
                type: 'object',
                properties: {
                    target: {
                        type: 'string',
                        description: 'Page title, alias, relative path, or [[wikilink]] whose graph links to inspect.',
                    },
                    direction: {
                        type: 'string',
                        enum: ['both', 'outgoing', 'backlinks'],
                        description: 'Link direction to inspect: both, outgoing, or backlinks.',
                    },
                    relationType: {
                        type: 'string',
                        description: 'Optional relationship predicate filter (for example: located_in, faction, mentions).',
                    },
                    limit: {
                        type: 'integer',
                        description: 'Optional maximum number of links to return per direction (1 to 100).',
                    },
                },
                required: ['target'],
            },
            formatMessage: params => {
                const target = String(params?.target ?? '').trim();
                return `Inspecting RavenVault links for "${target || '...'}"...`;
            },
            action: async params => {
                try {
                    const target = normalizeAgentOptionalString(params?.target);
                    if (!target) {
                        return 'Please provide a target page title or path.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    if (!isRavenVaultActiveForContext(context, settings)) {
                        return 'RavenVault is turned off for this character.';
                    }
                    const tiers = resolveActiveTiers(context, { scope: 'all' });
                    if (tiers.length === 0) {
                        return 'No active RavenVault configured for this chat.';
                    }
                    const rawDir = normalizeAgentOptionalString(params?.direction)?.toLowerCase();
                    const normalizedDir = rawDir === 'incoming' ? 'backlinks' : rawDir;
                    const direction = normalizedDir && ALLOWED_NEIGHBOR_DIRECTIONS.has(normalizedDir)
                        ? normalizedDir
                        : undefined;
                    const relationType = normalizeAgentOptionalString(params?.relationType);
                    const limit = normalizeAgentOptionalPositiveInt(params?.limit, 1, 100);
                    const resp = await fetch(`${PLUGIN_BASE}/agent/neighbors`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            vaultId: tiers[0].vaultId,
                            tiers,
                            externalPath: getEffectiveExternalPath(settings),
                            target,
                            ...(direction !== undefined ? { direction } : {}),
                            ...(relationType !== undefined ? { relationType } : {}),
                            ...(limit !== undefined ? { limit } : {}),
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        if (resp.status === 404) {
                            const msg = formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/agent/neighbors',
                                pluginConnected: uiState.serverPluginAvailable,
                            });
                            if (uiState.serverPluginAvailable) {
                                uiState.serverPluginCapabilities.agentTools = false;
                                syncAgentFunctionTools();
                                void refreshVaultDropdown();
                            }
                            return msg;
                        }
                        return `Vault neighbors lookup failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    if (!res?.found) {
                        return `No matching vault note found for "${escapeStMacros(target)}".`;
                    }
                    return formatVaultNeighborsPrompt(res);
                } catch (err) {
                    console.error('[RavenVault] vault_neighbors tool error:', err);
                    return `Vault neighbors lookup failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
        {
            name: 'vault_episodic_search',
            displayName: 'Search Chat Memory',
            description: 'Search this chat\'s active episodic memory (past events, facts, relationships, and open plot threads) on the current branch timeline. Extracted entries include an [edge_id: ...] handle you can pass to vault_episodic_read_turn to read the original chat turn.',
            stealth: false,
            shouldRegister: shouldRegisterEpisodicSearch,
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Search query, character name, event, or topic to look up in this chat\'s episodic memory.',
                    },
                    tokenBudget: {
                        type: 'integer',
                        description: 'Optional maximum token budget for returned episodic memories (80 to 1200).',
                    },
                    maxEdges: {
                        type: 'integer',
                        description: 'Optional maximum number of episodic memory facts to return (1 to 16).',
                    },
                },
                required: ['query'],
            },
            formatMessage: params => {
                const q = String(params?.query ?? '').trim();
                return `Searching Chat Memory for "${q || '...'}"...`;
            },
            action: async params => {
                try {
                    const query = normalizeAgentOptionalString(params?.query);
                    if (!query) {
                        return 'Please provide a non-empty search query.';
                    }
                    const settings = getSettings();
                    const context = getStContext();
                    if (
                        !isRavenVaultActiveForContext(context, settings)
                        || !uiState.serverPluginCapabilities.episodicLedger
                        || !settings.enableEpisodicMemory
                    ) {
                        return 'Episodic Chat Memory is not enabled for this chat.';
                    }
                    const lineage = extractChatLineageAndPresence(context);
                    if (!hasActiveChatLineage(lineage)) {
                        return 'No active chat session available for episodic memory search.';
                    }
                    const tokenBudget = normalizeAgentOptionalPositiveInt(
                        params?.tokenBudget ?? params?.token_budget,
                        80,
                        1200,
                    ) ?? 320;
                    const maxEdges = normalizeAgentOptionalPositiveInt(
                        params?.maxEdges ?? params?.max_edges,
                        1,
                        16,
                    ) ?? 8;
                    const resp = await fetch(`${PLUGIN_BASE}/episodic/query`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            scopeKey: lineage.scopeKey,
                            mainChat: lineage.mainChat,
                            chatId: lineage.chatId,
                            chatIntegrity: lineage.chatIntegrity,
                            chatName: lineage.chatName,
                            headMesId: lineage.headMesId,
                            activeSwipes: lineage.activeSwipes,
                            currentTick: lineage.currentTick,
                            queryText: query,
                            latestTurnText: query,
                            priorContextText: '',
                            activeCharacter: context?.name2 ?? '',
                            characterMode: settings.characterMode,
                            presentCharacters: lineage.presentCharacters,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                            tokenBudget,
                            maxEdges,
                            includeOpenThreads: true,
                            recordRecall: false,
                            ...buildOptionalVaultTierPayload(context, settings),
                        }),
                    });
                    if (!resp.ok) {
                        const rawText = await resp.text().catch(() => '');
                        if (resp.status === 404) {
                            const msg = formatPluginHttpError(resp.status, rawText, {
                                endpoint: '/episodic/query',
                                pluginConnected: uiState.serverPluginAvailable,
                            });
                            if (uiState.serverPluginAvailable) {
                                uiState.serverPluginCapabilities.episodicLedger = false;
                                syncAgentFunctionTools();
                                void refreshVaultDropdown();
                            }
                            return msg;
                        }
                        return `Chat memory search failed (HTTP ${resp.status}).`;
                    }
                    const res = await resp.json();
                    return formatEpisodicSearchPrompt(res, {
                        tokenBudget,
                        query,
                        allowHandles: !resolveTurnEndpointUnsupported,
                    });
                } catch (err) {
                    console.error('[RavenVault] vault_episodic_search tool error:', err);
                    return `Chat memory search failed: ${err?.message || 'Unknown error'}`;
                }
            },
        },
        {
            name: 'vault_episodic_read_turn',
            displayName: 'Read Original Chat Turn',
            description: 'Read the original chat turn text behind a specific extracted episodic memory edge_id returned by vault_episodic_search.',
            stealth: false,
            shouldRegister: shouldRegisterEpisodicReadTurn,
            parameters: {
                type: 'object',
                properties: {
                    edge_id: {
                        type: 'string',
                        description: 'Exact edge_id handle returned by vault_episodic_search for an extracted memory.',
                    },
                    tokenBudget: {
                        type: 'integer',
                        description: 'Optional maximum token budget for the returned turn excerpt (80 to 600).',
                    },
                },
                required: ['edge_id'],
            },
            formatMessage: params => {
                const edgeId = String(params?.edge_id ?? params?.edgeId ?? '').trim();
                return `Reading original chat turn for "${edgeId || '...'}"...`;
            },
            action: async params => {
                try {
                    const rawEdgeId = params?.edge_id !== undefined ? params.edge_id : params?.edgeId;
                    if (typeof rawEdgeId !== 'string' || !rawEdgeId.trim()) {
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    const edgeId = rawEdgeId.trim();
                    const tokenBudget = normalizeAgentOptionalPositiveInt(
                        params?.tokenBudget ?? params?.token_budget,
                        80,
                        600,
                    ) ?? 600;
                    const settings = getSettings();
                    const context = getStContext();
                    if (
                        !isRavenVaultActiveForContext(context, settings)
                        || !uiState.serverPluginCapabilities.episodicLedger
                        || !settings.enableEpisodicMemory
                        || resolveTurnEndpointUnsupported
                    ) {
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    const lineage = extractChatLineageAndPresence(context);
                    if (!hasActiveChatLineage(lineage)) {
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    const initialActiveCharacter = String(context?.name2 ?? '');
                    const initialCharacterMode = settings.characterMode;
                    const resp = await fetch(`${PLUGIN_BASE}/episodic/resolve-turn`, {
                        method: 'POST',
                        headers: stBridge.getRequestHeaders(),
                        body: JSON.stringify({
                            scopeKey: lineage.scopeKey,
                            mainChat: lineage.mainChat,
                            chatId: lineage.chatId,
                            chatIntegrity: lineage.chatIntegrity,
                            chatName: lineage.chatName,
                            edgeId,
                            headMesId: lineage.headMesId,
                            currentTick: lineage.currentTick,
                            activeSwipes: lineage.activeSwipes,
                            characterMode: initialCharacterMode,
                            activeCharacter: initialActiveCharacter,
                            presentCharacters: lineage.presentCharacters,
                            knowerContextText: extractAgentSceneKnowerContext(context),
                            ...buildOptionalVaultTierPayload(context, settings),
                        }),
                    });
                    if (!resp.ok) {
                        if (resp.status === 404 && uiState.serverPluginAvailable) {
                            resolveTurnEndpointUnsupported = true;
                            syncAgentFunctionTools();
                        }
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    const res = await resp.json();
                    if (
                        !res?.ok
                        || !res?.available
                        || !Number.isInteger(res.sourceMesId)
                        || res.sourceMesId < 0
                        || !Number.isInteger(res.sourceSwipeId)
                        || res.sourceSwipeId < 0
                        || typeof res.expectedMessageHash !== 'string'
                        || !res.expectedMessageHash
                    ) {
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    const liveContext = getStContext();
                    const liveLineage = extractChatLineageAndPresence(liveContext);
                    if (
                        !hasActiveChatLineage(liveLineage)
                        || liveLineage.scopeKey !== lineage.scopeKey
                        || liveLineage.chatIntegrity !== lineage.chatIntegrity
                        || liveLineage.chatId !== lineage.chatId
                        || liveLineage.mainChat !== lineage.mainChat
                        || String(liveContext?.name2 ?? '') !== initialActiveCharacter
                        || !isRavenVaultActiveForContext(liveContext, getSettings())
                        || getSettings().characterMode !== initialCharacterMode
                    ) {
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    const targetTurn = await verifyAndExtractTurnMessage(
                        liveContext?.chat,
                        {
                            mesId: res.sourceMesId,
                            swipeId: res.sourceSwipeId,
                            expectedMessageHash: res.expectedMessageHash,
                            expectedContentSha256: res.expectedContentSha256 ?? null,
                        },
                        liveContext,
                    );
                    if (!targetTurn) {
                        return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                    }
                    let precedingTurn = null;
                    if (
                        !targetTurn.isUser
                        && res.precedingUser
                        && typeof res.precedingUser === 'object'
                        && Number.isInteger(res.precedingUser.mesId)
                        && res.precedingUser.mesId >= 0
                        && Number.isInteger(res.precedingUser.swipeId)
                        && res.precedingUser.swipeId >= 0
                    ) {
                        precedingTurn = await verifyAndExtractTurnMessage(
                            liveContext?.chat,
                            {
                                mesId: res.precedingUser.mesId,
                                swipeId: res.precedingUser.swipeId,
                                expectedMessageHash: res.precedingUser.expectedMessageHash,
                                expectedContentSha256: res.precedingUser.expectedContentSha256 ?? null,
                            },
                            liveContext,
                            { requireUser: true },
                        );
                    }
                    return formatReadTurnOutput(res.edgeId || edgeId, targetTurn, precedingTurn, tokenBudget);
                } catch (err) {
                    console.error('[RavenVault] vault_episodic_read_turn tool error:', err);
                    return OPAQUE_UNAVAILABLE_TURN_MESSAGE;
                }
            },
        },
    ];
}

export function unregisterAgentFunctionTools() {
    const ctx = getStContext();
    for (const toolName of AGENT_TOOL_NAMES) {
        try {
            ctx?.unregisterFunctionTool?.(toolName);
        } catch (err) {
            console.warn(`[RavenVault] Failed to unregister tool '${toolName}':`, err);
        }
    }
    registeredToolNames.clear();
    resolveTurnEndpointUnsupported = false;
    lastSyncedEpisodicDesired = false;
    uiState.agentToolsRegistered = false;
}

export function syncAgentFunctionTools() {
    const settings = getSettings();
    const ctx = getStContext();
    const baseActive = Boolean(
        uiState.hasCompletedStatusCheck
        && uiState.serverPluginAvailable
        && uiState.serverPluginCapabilities.agentTools
        && isRavenVaultActiveForContext(ctx, settings)
        && settings.enableAgentTools,
    );
    if (!baseActive) {
        unregisterAgentFunctionTools();
        return false;
    }

    if (!uiState.agentToolsRegistered && registeredToolNames.size > 0) {
        registeredToolNames.clear();
    }

    const episodicDesired = Boolean(
        uiState.serverPluginCapabilities.episodicLedger
        && settings.enableEpisodicMemory,
    );
    const currentStatusSeq = uiState.statusRefreshSeq;
    if (
        (lastSyncedStatusRefreshSeq >= 0 && currentStatusSeq !== lastSyncedStatusRefreshSeq)
        || (episodicDesired && !lastSyncedEpisodicDesired)
    ) {
        resolveTurnEndpointUnsupported = false;
    }
    lastSyncedStatusRefreshSeq = currentStatusSeq;
    lastSyncedEpisodicDesired = episodicDesired;

    const desiredNames = new Set(VAULT_AGENT_TOOL_NAMES);
    if (episodicDesired) {
        desiredNames.add('vault_episodic_search');
        if (!resolveTurnEndpointUnsupported) {
            desiredNames.add('vault_episodic_read_turn');
        }
    }

    for (const toolName of [...registeredToolNames]) {
        if (!desiredNames.has(toolName)) {
            try {
                ctx?.unregisterFunctionTool?.(toolName);
            } catch (err) {
                console.warn(`[RavenVault] Failed to unregister tool '${toolName}':`, err);
            }
            registeredToolNames.delete(toolName);
        }
    }

    const missingNames = [...desiredNames].filter(name => !registeredToolNames.has(name));
    if (missingNames.length > 0) {
        if (typeof ctx?.registerFunctionTool !== 'function') {
            uiState.agentToolsRegistered = registeredToolNames.size > 0;
            return false;
        }
        const defsByName = new Map(
            buildAgentFunctionToolDefinitions().map(def => [def.name, def]),
        );
        for (const toolName of missingNames) {
            const toolDef = defsByName.get(toolName);
            if (!toolDef) continue;
            ctx.registerFunctionTool(toolDef);
            registeredToolNames.add(toolName);
        }
    }

    uiState.agentToolsRegistered = registeredToolNames.size > 0;
    return uiState.agentToolsRegistered;
}

uiHooks.syncAgentFunctionTools = syncAgentFunctionTools;

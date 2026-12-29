/**
 * Embedded `node:sqlite` Hybrid Indexer & 4-Signal Passive Retriever (`v1` Obsidian Vault-RAG).
 *
 * Signals fused in `<15ms` with `0` LLM calls and `0 MB` GPU VRAM:
 *   1. Gazetteer Title & Alias Word-Boundary Match
 *   2. SQLite FTS5 Sparse BM25 (`bm25(sections_fts, 6.0, 5.0, 2.5, 1.0)`)
 *   3. CPU ONNX Dense Cosine (`Xenova/all-mpnet-base-v2`, 768-d L2-normalized)
 *   4. Weighted Reciprocal Rank Fusion (RRF) + Bidirectional 1-Hop `[[wikilink]]` Expansion
 *      + Static `visibility: secret` / `known_by` Epistemic Gate + Chitchat Zero-Noise Floor.
 */
import { createHash } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver, openDatabase } from './db-driver.mjs';
import {
    bufferToFloat32,
    cosineDotNormalized,
    createVaultEmbedder,
    float32ToBuffer,
} from './embedder.mjs';
import {
    cleanMarkdownForSummary,
    estimateTokens,
    formatWikilinkDisplay,
    normalizeLookupKey,
    normalizePredicate,
    parseMarkdownNote,
    splitWikilinkTarget,
} from './markdown-parser.mjs';
import { atomicWriteFile, RUNTIME_CAPABILITIES } from './runtime.mjs';

export const SCHEMA_VERSION = '5';
const MAX_EMBEDDING_SIDECAR_BYTES = 6 * 1024 * 1024;

const TIER_PRECEDENCE = {
    chat: 3,
    character: 2,
    group: 2,
    global: 1,
};

function normalizeTagKey(raw) {
    return String(raw ?? '')
        .normalize('NFC')
        .trim()
        .replace(/^#+/, '')
        .replace(/\\/g, '/')
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase()
        .trim();
}

function normalizeTagFilterList(raw) {
    if (!raw) return [];
    const items = typeof raw === 'string' ? [raw] : (typeof raw[Symbol.iterator] === 'function' ? [...raw] : []);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const key = normalizeTagKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

function normalizeEntityTypeFilterList(raw) {
    if (!raw) return [];
    const items = typeof raw === 'string' ? [raw] : (typeof raw[Symbol.iterator] === 'function' ? [...raw] : []);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const key = String(item ?? '').normalize('NFC').trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

function normalizeKnowerKey(raw) {
    const trimmed = String(raw ?? '').normalize('NFC').trim();
    if (!trimmed) return '';
    let target = trimmed;
    if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length >= 4) {
        const inner = trimmed.slice(2, -2);
        if (!inner.includes('[[') && !inner.includes(']]')) {
            target = splitWikilinkTarget(inner).targetRaw;
        }
    }
    const normalizedSlashes = target.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!normalizedSlashes) return '';
    if (normalizedSlashes.includes('/')) {
        return normalizedSlashes
            .replace(/\.md$/i, '')
            .replace(/[’']/g, "'")
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }
    return normalizeLookupKey(normalizedSlashes);
}

function normalizeIdentityKeyList(raw) {
    if (!raw) return [];
    const items = typeof raw === 'string' ? [raw] : (typeof raw[Symbol.iterator] === 'function' ? [...raw] : []);
    const seen = new Set();
    const out = [];
    for (const item of items) {
        const key = normalizeKnowerKey(item);
        if (key && !seen.has(key)) {
            seen.add(key);
            out.push(key);
        }
    }
    return out;
}

function normalizeRelPathSet(relPaths) {
    const set = new Set();
    if (!relPaths) return set;
    for (const raw of relPaths) {
        const clean = String(raw ?? '')
            .replace(/\\/g, '/')
            .replace(/^\/+/, '')
            .trim();
        if (clean) set.add(clean);
    }
    return set;
}

function _pageClaimsLookupKey(page, candKey) {
    if (!page || !candKey) return false;
    const idLower = String(page.pageId ?? '').toLowerCase();
    if (idLower === candKey) return true;
    if (normalizeLookupKey(page.pageId) === candKey) return true;
    if (normalizeKnowerKey(page.relPath) === candKey) return true;
    if (normalizeLookupKey(page.relPath) === candKey) return true;
    if ((page.titleKey || '') === candKey) return true;
    return Array.isArray(page.aliases) && page.aliases.some(a => normalizeLookupKey(a) === candKey);
}

function _isDistinctKnowerEntity(knowerPage, knowerTierIdx, otherPage, otherTierIdx) {
    if (!knowerPage || !otherPage) return false;
    const kTk = knowerPage.titleKey || '';
    const oTk = otherPage.titleKey || '';
    if (kTk && oTk) {
        if (kTk !== oTk) return true;
        // Same-tier duplicate title_key on different pageIds = two distinct entities.
        return knowerTierIdx === otherTierIdx && knowerPage.pageId !== otherPage.pageId;
    }
    return knowerTierIdx !== otherTierIdx || knowerPage.pageId !== otherPage.pageId;
}

function _collectUnambiguousKnowerTermsForPage(knowerPage, knowerTierIdx, allPageEntries) {
    if (!knowerPage) return [];
    const terms = [];
    const titleKey = knowerPage.titleKey || normalizeLookupKey(knowerPage.title);
    const hasSameTierTitleDuplicate = Boolean(
        titleKey &&
        allPageEntries.some(({ tierIdx, page }) =>
            tierIdx === knowerTierIdx &&
            page.pageId !== knowerPage.pageId &&
            (page.titleKey || normalizeLookupKey(page.title)) === titleKey,
        ),
    );
    if (knowerPage.title && !hasSameTierTitleDuplicate) {
        terms.push(knowerPage.title);
    }

    const knowerStemKey = normalizeLookupKey(knowerPage.relPath);
    for (const alias of knowerPage.aliases ?? []) {
        const ak = normalizeLookupKey(alias);
        if (!ak) continue;
        const isAutoStem = ak === knowerStemKey;
        const claimedByDistinctEntity = allPageEntries.some(({ tierIdx, page: otherPage }) => {
            if (!_isDistinctKnowerEntity(knowerPage, knowerTierIdx, otherPage, tierIdx)) {
                return false;
            }
            if (_pageClaimsLookupKey(otherPage, ak)) {
                return true;
            }
            // Also guard auto-derived filename stems (e.g. `vane.md` -> `'vane'` on "Dockhand Vane")
            // from matching a distinct character's multi-word title ("Captain Vane") in world_narrator prose.
            if (isAutoStem && otherPage.entityType === 'character' && matchesGazetteerTerm(alias, otherPage.title)) {
                return true;
            }
            return false;
        });
        if (!claimedByDistinctEntity) {
            terms.push(alias);
        }
    }
    return terms;
}

export function buildPageLookupMaps(pages) {
    const byId = new Map();
    const byLookupKey = new Map();
    for (const page of pages) {
        byId.set(page.pageId, page);
    }
    // Prioritize titleKey and relPath stem before aliases/pageIds in lookup maps.
    for (const page of pages) {
        if (page.titleKey && !byLookupKey.has(page.titleKey)) {
            byLookupKey.set(page.titleKey, page);
        }
        const relKey = normalizeLookupKey(page.relPath);
        if (relKey && !byLookupKey.has(relKey)) {
            byLookupKey.set(relKey, page);
        }
    }
    for (const page of pages) {
        for (const alias of page.aliases) {
            const k = normalizeLookupKey(alias);
            if (k && !byLookupKey.has(k)) byLookupKey.set(k, page);
        }
        const idKey = normalizeLookupKey(page.pageId);
        if (idKey && !byLookupKey.has(idKey)) byLookupKey.set(idKey, page);
    }
    return { byId, byLookupKey };
}

function isKnowerTermInLatest(knowerTerms, rawLatestNorm) {
    return knowerTerms.some(term => {
        const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
        if (!clean) return false;
        if (CJK_SCRIPT_RE.test(clean)) {
            return clean.length >= 2 && rawLatestNorm.includes(clean);
        }
        const isShortHashEntity = SHORT_HASH_ENTITY_RE.test(clean);
        if (clean.length < 3 && !isShortHashEntity) return false;
        const leftGuard = isShortHashEntity ? '(?<![\\p{L}\\p{N}#])' : '(?<![\\p{L}\\p{N}])';
        const rightGuard = clean.endsWith('#') ? '(?![\\p{L}\\p{N}#])' : '(?![\\p{L}\\p{N}])';
        const re = new RegExp(`${leftGuard}${escapeRegExp(clean)}(?:'s)?${rightGuard}`, 'iu');
        return re.test(rawLatestNorm);
    });
}

function renderFormattedPrompt(hitsList, neighborsList = [], getGroupKey = h => h.page.pageId, directorBlock = '') {
    if (hitsList.length === 0 && !directorBlock) return '';
    const groupedByPage = new Map();
    for (const hit of hitsList) {
        const key = getGroupKey(hit);
        if (!groupedByPage.has(key)) {
            groupedByPage.set(key, { page: hit.page, sections: [] });
        }
        groupedByPage.get(key).sections.push(hit.section);
    }

    const outLines = ['[World & Lore Reference — Grounded Canon]'];
    for (const { page, sections } of groupedByPage.values()) {
        const sortedSecs = [...sections].sort((a, b) => a.section_ord - b.section_ord);
        const aliasBadge = page.aliases.length ? ` (aka ${page.aliases.slice(0, 2).join(', ')})` : '';
        const secretBadge = page.visibility === 'secret' && page.knownBy.length
            ? ` [Secret — Known ONLY by: ${page.knownBy.join(', ')}]`
            : '';
        outLines.push(`### ${page.title}${aliasBadge} [${page.entityType}]${secretBadge}`);
        for (const sec of sortedSecs) {
            const subHeading = sec.heading_path.includes(' > ')
                ? sec.heading_path.split(' > ').slice(1).join(' > ')
                : '';
            const cleanBody = sec.raw_body
                .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
                .trim();
            if (subHeading && subHeading !== 'Overview') {
                outLines.push(`**${subHeading}:** ${cleanBody}`);
            } else {
                outLines.push(cleanBody);
            }
        }
    }

    if (neighborsList.length > 0) {
        outLines.push('### Connected Entities');
        for (const n of neighborsList) {
            outLines.push(n.line);
        }
    }

    if (directorBlock) {
        outLines.push(directorBlock);
    }

    return escapeStMacros(outLines.join('\n'));
}

function trimSingleHitToBudget(item, safeBudget, getGroupKey = h => h.page.pageId) {
    const codePoints = Array.from(
        item.section.raw_body
            .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
            .trim(),
    );
    let lo = 0;
    let hi = codePoints.length;
    let bestBody = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidateBody = mid < codePoints.length
            ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
            : codePoints.join('');
        const candidateItem = {
            ...item,
            section: { ...item.section, raw_body: candidateBody },
        };
        if (estimateTokens(renderFormattedPrompt([candidateItem], [], getGroupKey)) <= safeBudget) {
            bestBody = candidateBody;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return {
        ...item,
        section: { ...item.section, raw_body: bestBody },
    };
}

function clampPromptToBudget(injectedPrompt, safeBudget) {
    if (estimateTokens(injectedPrompt) <= safeBudget) return injectedPrompt;
    const codePoints = Array.from(injectedPrompt);
    let lo = 0;
    let hi = codePoints.length;
    let best = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const slice = codePoints.slice(0, mid).join('');
        if (estimateTokens(slice) <= safeBudget) {
            best = slice;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

const IGNORED_DIRS = new Set([
    '.obsidian',
    '.trash',
    '.git',
    '.github',
    'node_modules',
    '_raw',
    'raw',
]);

const ENGLISH_STOPWORDS = new Set([
    'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and',
    'any', 'are', 'around', 'as', 'ask', 'asks', 'at', 'away', 'back', 'be', 'because', 'been',
    'before', 'behind', 'being', 'below', 'between', 'both', 'but', 'by', 'call', 'came', 'can',
    'come', 'could', 'day', 'did', 'do', 'does', 'doing', 'done', 'down', 'during', 'each', 'even',
    'ever', 'every', 'few', 'find', 'first', 'for', 'from', 'get', 'gets', 'give', 'go', 'goes',
    'going', 'good', 'got', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers',
    'him', 'his', 'hold', 'holding', 'how', 'i', 'if', 'in', 'inside', 'into', 'is', 'it', 'its',
    'just', 'keep', 'keeps', 'know', 'last', 'let', 'like', 'look', 'looking', 'made', 'make',
    'many', 'may', 'me', 'might', 'more', 'most', 'much', 'must', 'my', 'near', 'need',
    'never', 'new', 'next', 'night', 'no', 'not', 'now', 'of', 'off', 'old', 'on', 'once', 'one',
    'only', 'open', 'or', 'other', 'our', 'out', 'over', 'own', 'push', 'put', 'right', 'said',
    'same', 'saw', 'say', 'says', 'see', 'seen', 'she', 'should', 'since', 'so', 'some',
    'still', 'such', 'take', 'tell', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
    'these', 'they', 'thing', 'think', 'this', 'those', 'through', 'time', 'to', 'today', 'told',
    'too', 'toward', 'try', 'tries', 'two', 'under', 'until', 'up', 'upon', 'us', 'use',
    'very', 'want', 'was', 'way', 'we', 'well', 'went', 'were', 'what', 'when', 'where', 'which',
    'while', 'who', 'whom', 'why', 'will', 'with', 'without', 'would', 'you', 'your',
]);

const SMALL_VAULT_CHITCHAT_TERMS = new Set([
    'afternoon', 'alright', 'appreciate', 'appreciated', 'appreciates', 'appreciating',
    'breakfast', 'bye', 'coffee', 'dinner', 'doing', 'earlier', 'evening', 'feel', 'feeling',
    'fine', 'glad', 'goodbye', 'goodnight', 'great', 'happy', 'headache', 'hello', 'help',
    'helped', 'helping', 'helps', 'hey', 'hi', 'hope', 'hoped', 'hoping', 'how', 'hungry',
    'lately', 'lunch', 'maybe', 'morning', 'neck', 'nice', 'night', 'ok', 'okay', 'outside', 'please',
    'rain', 'raining', 'really', 'recently', 'sleep', 'slept', 'soon', 'sorry', 'thank',
    'thanks', 'tired', 'today', 'tomorrow', 'tonight', 'weather', 'welcome', 'wonderful',
    'worried', 'worry', 'worries', 'worrying', 'yesterday',
]);

const GENERIC_STRUCTURAL_HEADINGS = new Set([
    'overview', 'introduction', 'intro', 'summary', 'notes', 'history', 'background',
    'appearance', 'personality', 'details', 'general', 'index', 'contents', 'table of contents',
    'quick walkthrough', 'detailed walkthrough', 'related quests', 'see also', 'references', 'links',
]);

const NAVIGATION_LIST_HEADINGS = new Set([
    'related quests', 'index', 'contents', 'table of contents', 'see also', 'references', 'links',
]);

const PASS_RRF_FLOOR_RATIO = 0.40;
const PASS1_MIN_REMAINING_TOKENS = 20;
const PASS1_MAX_SKIPS = 6;
const PASS2_SNIPPET_MAX_TOKENS = 35;
const CONSTANT_HUB_NEIGHBOR_TYPES = new Set(['situation', 'rule', 'law', 'lore']);
const WORLD_DIRECTOR_ENTITY_TYPES = new Set(['situation', 'event']);
const WORLD_DIRECTOR_MAX_TOKENS = 110;
const WORLD_DIRECTOR_MIN_HEADROOM_TOKENS = 64;

const DIRECTOR_RECALL_PHRASE_RE = /\b(?:do you remember|can you recall|could you recall|remind me\s+(?:what|who|where|when|why|how|which|about|of what)|what do you (?:personally )?know|what did you (?:personally )?(?:see|hear|witness|observe)|tell me (?:everything|what) you know)\b/i;
const DIRECTOR_RECALL_IMPERATIVE_RE = /(?:^|[.!;:\n—–,"“'‘(*_])[ \t\r]*(?:(?:can|could|would|will)\s+you\s+)?(?:(?:please|just)\s+)?(?:walk me through|summarize|recap|list all|recite\s+(?:the|all|every|my|our|your|his|her|their))\b/i;
const DIRECTOR_FORWARD_QUESTION_RE = /\b(?:what(?:'s| is)\s+(?:happening|going on|new|next|ahead|out there|the\s+(?:news|trouble|word|plan))|what\s+happens\s+next|(?:what|where)\s+(?:should|shall|do we)\s+(?:do|go|head|try|check)|where(?:'re|\s+are)\s+we\s+(?:going|headed|heading)\b|(?:what|where)\s+(?:could|would)\s+(?!have\b)(?:we|you)\s+(?:do|go|try|like)|who(?:'s|\s+is)\s+(?:coming|ready|with\s+(?:me|us))\b|who\s+(?:wants to|is coming|comes with)\b|where(?:'s| is)\s+(?:everyone|everybody)\b|anything\s+(?:happening|unusual|new|wrong|stirring)|is\s+(?:anyone|anybody)\s+(?:around|here|there)|is\s+there\s+any\s+(?:word|news|trouble)|shall\s+we\b)\b/i;
const DIRECTOR_INTERROGATIVE_LEAD_RE = /(?:^|[,;:\n—–\-"“'‘(*_])[ \t\r]*(?:where(?:'s)?|when|who(?:'s)?|whose|why|what(?:'s)?|which|how|did|was|were|had|has|have|does|do)\b/i;
const DIRECTOR_PAST_OR_RECALL_MARKER_RE = /\b(?:did|was|were|had|happened|took|left|said|told|promised|vowed|signed|built|found|lost|dropped|gave|handed|paid|cost|owed|stolen|stole|went|came|met|heard|saw|witnessed|received|recovered|evolved|changed|resolved|earlier|before|last|ago|originally|back in|since|yet|so far|ever)\b/i;
const DIRECTOR_STATUS_INTERROGATIVE_RE = /(?:^|[,;:\n—–\-"“'‘(*_])[ \t\r]*(?:how\s+(?:many|much|long|often|old|has|have)\b|when\b|whose\b|which\b|where(?:'s|\s+(?:is|are|was|were|do|does|has|have))\b|who(?:'s|\s+(?:is|are|was|were|has|have|dwells|lives|runs|leads|owns|commands|guards|holds))\b|what(?:'s|\s+(?:is|are|was|were|has|have))\s+(?:the|his|her|their|our|my|your|a|an|\S+'s)\b|has\s+\S+\s+\S+|does\s+(?:\S+\s+){1,4}(?:know|have|own|remember|hold|carry|keep)\b)/i;
const DIRECTOR_CJK_RECALL_Q_RE = /(?:哪里|哪儿|何时|什么时候|多少|几个|几名|是谁|谁(?:拿|偷|说|给|放|去)|发生(?:了)?什么|记得|回忆|怎么回事)/u;
const DIRECTOR_SENTENCE_MATCH_RE = /[^.!?\n？！。]+(?:[.!?？！。]+["”')*_\]」』》】]*|$)/gu;
const DIRECTOR_QUESTION_END_RE = /[?？][.!?？！。"”')*_\]」』》】]*$/u;
const DIRECTOR_TRAILING_Q_PUNCT_RE = /[.!?？！。"”')*_\]」』》】]+$/u;
const DIRECTOR_CLAUSE_SPLIT_RE = /(?:[,;—–][ \t]*(?:and|or|but)[ \t]+|—[ \t]*|[ \t]–[ \t]+|;[ \t]*)/i;
const DIRECTOR_RELATIVE_ASIDE_RE = /,[ \t]*(?:who|which|whose)\b[^,\n]{1,80},/gi;
const DIRECTOR_ADVERBIAL_WHEN_ASIDE_RE = /,[ \t]*when[ \t]+(?:we|you|i|they|he|she)\b[^,\n]{1,80},/gi;
const DIRECTOR_INTERJECTION_PREFIX_RE = /^(?:wait|hey|say|listen|look|tell me|excuse me|pardon me|by the way|btw|honestly|actually|seriously|quick question|real quick|sorry|so|well|now|um|uh|oh|ah|alright|all right|okay|ok)$/i;
const DIRECTOR_TRAILING_TAG_RE = /^(?:by the way|remind me|you know|i mean|right now|at all|in fact|after all|to be honest|for real|for sure|of course|if you remember|if you know|(?:do|would|did|can|could)[ \t]+you[ \t]+(?:think|say|know|recall|remember|mean)|my[ \t]+(?:friend|lord|lady|king|queen|captain|lieutenant|factor))$/i;
const DIRECTOR_TRAILING_PROPER_VOCATIVE_RE = /^(?:[A-Z][\p{L}'-]+)(?:[ \t]+[A-Z][\p{L}'-]+){0,2}$/u;

function stripNonRestrictiveAsides(cleanedSentence) {
    const isGenuineAsideContinuation = (after) => (
        Boolean(after)
        && /\S[ \t]+\S/.test(after)
        && !DIRECTOR_TRAILING_TAG_RE.test(after)
        && !DIRECTOR_TRAILING_PROPER_VOCATIVE_RE.test(after)
    );
    const withoutRelative = cleanedSentence.replace(DIRECTOR_RELATIVE_ASIDE_RE, (match, offset, str) => {
        const before = str.slice(0, offset).replace(/^[\s"“'‘(*_]+/, '').trim();
        const after = str.slice(offset + match.length).trim();
        if (!before || DIRECTOR_INTERJECTION_PREFIX_RE.test(before)) return match;
        if (!isGenuineAsideContinuation(after)) return match;
        return ', ';
    });
    return withoutRelative.replace(DIRECTOR_ADVERBIAL_WHEN_ASIDE_RE, (match, offset, str) => {
        const after = str.slice(offset + match.length).trim();
        if (!isGenuineAsideContinuation(after)) return match;
        return ', ';
    });
}

/**
 * Deterministic, strictly linear-time (`O(N)`, bounded to last 2,000 chars, zero variable-length
 * lookbehinds) classifier for turns that ask for direct factual or retrospective recall (where
 * injecting an unsolicited `[Dormant World Hook]` complication distracts from answering the
 * question), while allowing forward-moving roleplay beats and open-ended scene invitations.
 */
export function isDirectRecallOrQuestionTurn(rawLatestText) {
    const raw = String(rawLatestText ?? '').normalize('NFC').replace(/[’']/g, "'").trim();
    if (!raw) return false;
    const text = raw.length > 2000 ? raw.slice(-2000) : raw;

    if (DIRECTOR_RECALL_PHRASE_RE.test(text) || DIRECTOR_RECALL_IMPERATIVE_RE.test(text)) {
        return true;
    }
    if (!text.includes('?') && !text.includes('？')) {
        return false;
    }

    const sentences = text.match(DIRECTOR_SENTENCE_MATCH_RE) ?? [];
    for (let i = 0; i < sentences.length; i++) {
        const s = sentences[i].trim();
        if (!s || !DIRECTOR_QUESTION_END_RE.test(s)) continue;
        // Strip bounded non-restrictive relative/adverbial parenthetical asides before clause checks
        // while preserving `, ` boundaries and vocative/tag-framed recall questions.
        const cleaned = stripNonRestrictiveAsides(
            s.replace(DIRECTOR_TRAILING_Q_PUNCT_RE, '').trim(),
        ).trim();
        if (!cleaned) continue;
        const clauses = cleaned.split(DIRECTOR_CLAUSE_SPLIT_RE);
        for (let c = 0; c < clauses.length; c++) {
            const clause = clauses[c].trim();
            if (!clause) continue;
            if (DIRECTOR_FORWARD_QUESTION_RE.test(clause)) continue;
            if (DIRECTOR_STATUS_INTERROGATIVE_RE.test(clause)) return true;
            if (DIRECTOR_INTERROGATIVE_LEAD_RE.test(clause) && DIRECTOR_PAST_OR_RECALL_MARKER_RE.test(clause)) {
                return true;
            }
            if (DIRECTOR_CJK_RECALL_Q_RE.test(clause)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Returns true when episodic memory already fills a high-density share of the turn's
 * episodic budget (`>= 3` rendered episodic items or `>= 75%` of `episodicBudget`),
 * so opt-in World Director defers cleanly instead of competing with active recall.
 */
export function shouldDeferWorldDirectorForEpisodic(opts = {}) {
    const {
        usedEpisodicTokens = 0,
        episodicBudget = 0,
        episodicHitCount = 0,
    } = (opts && typeof opts === 'object') ? opts : {};
    const used = Number.isFinite(Number(usedEpisodicTokens)) ? Math.max(0, Number(usedEpisodicTokens)) : 0;
    const budget = Number.isFinite(Number(episodicBudget)) ? Math.max(0, Number(episodicBudget)) : 0;
    const hits = Number.isFinite(Number(episodicHitCount)) ? Math.max(0, Math.floor(Number(episodicHitCount))) : 0;
    if (used <= 0 || budget <= 0) return false;
    const minFloor = Math.min(60, Math.floor(budget * 0.65));
    const tokenFloor = Math.min(160, Math.max(minFloor, Math.floor(budget * 0.60)));
    return used >= tokenFloor && (hits >= 3 || used >= Math.floor(budget * 0.75));
}

function _isConstantHubEligibleType(entityType) {
    return CONSTANT_HUB_NEIGHBOR_TYPES.has(String(entityType ?? '').trim().toLowerCase());
}

export function isDirectorEntityType(entityType) {
    return WORLD_DIRECTOR_ENTITY_TYPES.has(String(entityType ?? '').trim().toLowerCase());
}

function _isConstantHubNeighborEligible(
    targetPage,
    pageSecs,
    getSecId,
    { ftsScoreBySection, rawDenseScoreBySection, aliasBoostBySection, wantWorldDirector = false },
) {
    if (wantWorldDirector && _isConstantHubEligibleType(targetPage?.entityType)) return true;
    for (const s of pageSecs) {
        const secId = getSecId(s);
        if ((ftsScoreBySection.get(secId) ?? 0) > 0) return true;
        if ((aliasBoostBySection.get(secId) ?? 0) > 0) return true;
        if ((rawDenseScoreBySection.get(secId) ?? 0) >= 0.22) return true;
    }
    return false;
}

function _stripTargetHeadingFragment(raw) {
    const trimmed = String(raw ?? '').normalize('NFC').trim();
    if (!trimmed) return '';
    let inner = trimmed;
    if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length >= 4) {
        const candidate = trimmed.slice(2, -2);
        if (!candidate.includes('[[') && !candidate.includes(']]')) {
            inner = candidate;
        }
    }
    return splitWikilinkTarget(inner).targetRaw;
}

function _normalizeDirectorExcludeKeys(rawList) {
    const keys = new Set();
    let iter = rawList;
    if (!iter || typeof iter === 'string' || typeof iter[Symbol.iterator] !== 'function') {
        if (typeof iter === 'string' && iter.trim()) {
            iter = [iter];
        } else {
            return keys;
        }
    }
    for (const item of iter) {
        if (item === null || item === undefined) continue;
        const clean = _stripTargetHeadingFragment(item);
        if (!clean) continue;
        keys.add(clean.toLowerCase());
        const relClean = normRelPathTarget(clean).toLowerCase();
        if (relClean) keys.add(relClean);
        const noMd = clean.replace(/\.md$/i, '').trim().toLowerCase();
        if (noMd) keys.add(noMd);
        const exact = normExactTarget(clean);
        if (exact) keys.add(exact);
        const lk = normalizeLookupKey(clean);
        if (lk) keys.add(lk);
        const kk = normalizeKnowerKey(clean);
        if (kk) keys.add(kk);
        if (/[-_]/.test(clean)) {
            const spaced = clean.replace(/[-_]+/g, ' ').trim();
            if (spaced) {
                keys.add(spaced.toLowerCase());
                const spacedLk = normalizeLookupKey(spaced);
                if (spacedLk) keys.add(spacedLk);
            }
        }
    }
    return keys;
}

function _buildUnambiguousAliasMap(entries, getPageObj) {
    const claimCount = new Map();
    for (const entry of entries) {
        const page = getPageObj(entry);
        const seenOnPage = new Set();
        for (const alias of page.aliases ?? []) {
            const ak = normalizeLookupKey(alias);
            if (ak && !seenOnPage.has(ak)) {
                seenOnPage.add(ak);
                claimCount.set(ak, (claimCount.get(ak) ?? 0) + 1);
            }
        }
    }
    return claimCount;
}

function _createDirectorExclusionChecker(excludeDirectorPageIds, entries, getPageObj) {
    const excludedKeys = _normalizeDirectorExcludeKeys(excludeDirectorPageIds);
    if (excludedKeys.size === 0) {
        return () => false;
    }
    const aliasClaimCount = _buildUnambiguousAliasMap(entries, getPageObj);
    const nonHashTitleKeys = new Set();
    const stemClaimCount = new Map();
    for (const entry of entries) {
        const p = getPageObj(entry);
        if (!p) continue;
        if (!String(p.title ?? '').includes('#') && p.titleKey) {
            nonHashTitleKeys.add(p.titleKey);
        }
        const stem = normalizeLookupKey(_stripTargetHeadingFragment(p.relPath));
        if (stem) {
            stemClaimCount.set(stem, (stemClaimCount.get(stem) ?? 0) + 1);
        }
    }
    return page => {
        if (!page) return true;
        const titleHasHash = String(page.title ?? '').includes('#');
        const cleanPid = _stripTargetHeadingFragment(page.pageId);
        const cleanRel = _stripTargetHeadingFragment(page.relPath);
        const pidLower = cleanPid.toLowerCase();
        if (pidLower && excludedKeys.has(pidLower) && (!titleHasHash || !nonHashTitleKeys.has(pidLower))) {
            return true;
        }
        const relLower = normRelPathTarget(cleanRel).toLowerCase();
        if (relLower && excludedKeys.has(relLower)) return true;
        const relKk = normalizeKnowerKey(cleanRel);
        if (relKk && excludedKeys.has(relKk) && (!titleHasHash || relKk.includes('/') || !nonHashTitleKeys.has(relKk))) {
            return true;
        }
        if (!titleHasHash) {
            const pidLk = normalizeLookupKey(cleanPid);
            if (pidLk && excludedKeys.has(pidLk) && (stemClaimCount.get(pidLk) ?? 0) <= 1) return true;
            const relLk = normalizeLookupKey(cleanRel);
            if (relLk && excludedKeys.has(relLk) && (stemClaimCount.get(relLk) ?? 0) <= 1) return true;
        }
        const exactTitle = normExactTarget(page.title);
        if (exactTitle && excludedKeys.has(exactTitle)) return true;
        if (!titleHasHash && page.titleKey && excludedKeys.has(page.titleKey)) {
            return true;
        }
        for (const alias of page.aliases ?? []) {
            const ak = normalizeLookupKey(alias);
            if (ak && excludedKeys.has(ak) && (aliasClaimCount.get(ak) ?? 0) <= 1) {
                return true;
            }
        }
        return false;
    };
}

function _collectPageCanonicalTargetKeys(page, aliasClaimCount) {
    const out = new Set();
    if (!page) return out;
    if (page.titleKey) out.add(page.titleKey);
    const relLk = normalizeLookupKey(page.relPath);
    if (relLk) out.add(relLk);
    const pidLower = String(page.pageId ?? '').toLowerCase();
    if (pidLower) out.add(pidLower);
    const pidLk = normalizeLookupKey(page.pageId);
    if (pidLk) out.add(pidLk);
    for (const alias of page.aliases ?? []) {
        const ak = normalizeLookupKey(alias);
        if (ak && (!aliasClaimCount || (aliasClaimCount.get(ak) ?? 0) <= 1)) {
            out.add(ak);
        }
    }
    return out;
}

const MIN_DIRECTOR_SNIPPET_CHARS = 24;
const MIN_DIRECTOR_SNIPPET_WORDS = 4;

function _hasMeaningfulDirectorSnippet(snippetText) {
    const core = String(snippetText ?? '')
        .replace(/\.{3}$/, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (core.length < MIN_DIRECTOR_SNIPPET_CHARS) return false;
    if (CJK_SCRIPT_RE.test(core)) {
        return Array.from(core).length >= MIN_DIRECTOR_SNIPPET_CHARS;
    }
    return core.split(' ').filter(Boolean).length >= MIN_DIRECTOR_SNIPPET_WORDS;
}

function _buildFittedDirectorHookBlock({
    page,
    pageSecs = [],
    getSecObj = s => s,
    selectedDynamicHits = [],
    neighborSummaries = [],
    renderPrompt,
    safeBudget,
}) {
    const secretTag = page.visibility === 'secret' && page.knownBy.length
        ? ` [Secret — Known only by: ${page.knownBy.join(', ')}]`
        : '';
    let rawSummary = String(page.leadSummary ?? '').replace(/\s+/g, ' ').trim();
    if (!rawSummary && pageSecs.length > 0) {
        const sortedSecs = [...pageSecs].sort((a, b) => (getSecObj(a).section_ord ?? 0) - (getSecObj(b).section_ord ?? 0));
        rawSummary = cleanMarkdownForSummary(String(getSecObj(sortedSecs[0])?.raw_body ?? ''))
            .replace(/\s+/g, ' ')
            .trim();
    }
    if (!_hasMeaningfulDirectorSnippet(rawSummary)) {
        return null;
    }

    const formatBlock = snippetText => [
        '[Dormant World Hook — Optional Scene Complication]',
        `- ${page.title} [${page.entityType}]: ${snippetText}${secretTag}`,
    ].join('\n');

    const fitsAllCaps = candidateBlock => {
        const escapedTokens = estimateTokens(escapeStMacros(candidateBlock));
        if (escapedTokens > WORLD_DIRECTOR_MAX_TOKENS) return false;
        if (selectedDynamicHits.length === 0) {
            return escapedTokens <= safeBudget;
        }
        return estimateTokens(renderPrompt(selectedDynamicHits, neighborSummaries, candidateBlock)) <= safeBudget;
    };

    const fullCandidate = formatBlock(rawSummary);
    if (fitsAllCaps(fullCandidate)) {
        return fullCandidate;
    }

    const words = rawSummary.split(' ').filter(Boolean);
    if (words.length >= MIN_DIRECTOR_SNIPPET_WORDS) {
        let lo = MIN_DIRECTOR_SNIPPET_WORDS;
        let hi = words.length - 1;
        let bestBlock = null;
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const core = words.slice(0, mid).join(' ').replace(/[,;:\-–—]+$/, '').trim();
            if (!_hasMeaningfulDirectorSnippet(core)) {
                lo = mid + 1;
                continue;
            }
            const snippet = `${core}...`;
            const candidateBlock = formatBlock(snippet);
            if (fitsAllCaps(candidateBlock)) {
                bestBlock = candidateBlock;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (bestBlock) return bestBlock;
    }

    if (CJK_SCRIPT_RE.test(rawSummary)) {
        const cps = Array.from(rawSummary);
        let lo = MIN_DIRECTOR_SNIPPET_CHARS;
        let hi = cps.length - 1;
        let bestCpBlock = null;
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const core = cps.slice(0, mid).join('').trimEnd();
            if (!_hasMeaningfulDirectorSnippet(core)) {
                lo = mid + 1;
                continue;
            }
            const snippet = `${core}...`;
            const candidateBlock = formatBlock(snippet);
            if (fitsAllCaps(candidateBlock)) {
                bestCpBlock = candidateBlock;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (bestCpBlock) return bestCpBlock;
    }

    return null;
}

function stripHeadingWikilinks(text) {
    return String(text ?? '')
        .replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner))
        .replace(/\s*\(Part\s+\d+\)\s*$/i, '')
        .trim();
}

function isNavigationStubSection(sec) {
    const parts = String(sec?.heading_path ?? '')
        .split(' > ')
        .slice(1)
        .map(p => stripHeadingWikilinks(p).toLowerCase());
    return parts.some(p => NAVIGATION_LIST_HEADINGS.has(p));
}

/**
 * Classifies a section body's structural prose density and verbatim-dialogue ratio.
 * Used to suppress zero-prose markup stubs (e.g. broken wiki sub-headers / bare link bullets)
 * and debias conversational-register cosine inflation on unanchored NPC dialogue transcripts.
 */
function analyzeSectionBody(rawBody) {
    const raw = String(rawBody ?? '');
    if (!raw.trim()) {
        return {
            proseWords: 0,
            cjkChars: 0,
            isEmptyMarkupStub: true,
            isBareListStub: true,
            dialogueQuoteRatio: 0,
        };
    }
    const unwrapped = raw.replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner) => formatWikilinkDisplay(inner));
    const withoutHeadings = unwrapped
        .replace(/^#{1,6}\s+.*$/gm, ' ')
        .replace(/={2,}[^=\n]+={2,}/g, ' ')
        .replace(/^\s*(?:[-*_]){3,}\s*$/gm, ' ');

    const cjkMatches = withoutHeadings.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? [];
    const cjkChars = cjkMatches.length;
    const latinWords = withoutHeadings
        .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, ' ')
        .match(/[\p{L}\p{N}]{2,}/gu) ?? [];
    const proseWords = latinWords.length;
    const isEmptyMarkupStub = proseWords < 3 && cjkChars < 4;

    const nonEmptyLines = withoutHeadings.split('\n').map(l => l.trim()).filter(Boolean);
    const hasKeyValue = nonEmptyLines.some(l => /^(?:[-*+]\s+)?(?:\*{1,2})?[\p{L}\p{N}][^:\n]{1,30}(?:\*{1,2})?:\s+\S/u.test(l));
    const hasSentencePunct = /[.!?。！？](?:\s|$|["'”’)])/.test(withoutHeadings);
    const allBulletItems = nonEmptyLines.length > 0 && nonEmptyLines.every(l => /^[-*+]\s+/.test(l));
    const isBareListStub = !isEmptyMarkupStub && allBulletItems && !hasKeyValue && !hasSentencePunct && proseWords < 12 && cjkChars < 18;

    const rawNonWsLen = raw.replace(/\s+/g, '').length;
    let quotedNonWsLen = 0;
    for (const m of raw.matchAll(/["“][^"\n”]{12,}["”]/g)) {
        quotedNonWsLen += m[0].replace(/\s+/g, '').length;
    }
    const dialogueQuoteRatio = rawNonWsLen > 0 ? Math.min(1, quotedNonWsLen / rawNonWsLen) : 0;

    return { proseWords, cjkChars, isEmptyMarkupStub, isBareListStub, dialogueQuoteRatio };
}

function isExcludedEmptyStub(quality, pageSectionCount) {
    if (!quality?.isEmptyMarkupStub) return false;
    return pageSectionCount > 1 || (quality.proseWords === 0 && quality.cjkChars === 0);
}

function isLowValueSubSectionStub(sec, quality, pageSectionCount) {
    if (isNavigationStubSection(sec)) return true;
    if (pageSectionCount > 1 && (sec?.section_ord ?? 0) > 0 && (quality?.isEmptyMarkupStub || quality?.isBareListStub)) {
        return true;
    }
    return false;
}

function getSectionHeadingDepth(sec) {
    return String(sec?.heading_path ?? '').split(' > ').length;
}

function isDeepNestedSubSection(sec, { totalAllowedPages, totalAllowedSections }) {
    const depth = getSectionHeadingDepth(sec);
    if (totalAllowedPages > 6) return depth >= 3;
    if (totalAllowedSections >= 20) return depth >= 4;
    return false;
}

function isEntityLeadSection(sec, { totalAllowedPages, totalAllowedSections }) {
    if (totalAllowedPages > 6) return (sec?.section_ord ?? 0) === 0;
    if (totalAllowedSections >= 20) return getSectionHeadingDepth(sec) === 2;
    return false;
}

function isDialogueTranscriptSubSection(sec, quality, { totalAllowedPages, totalAllowedSections }) {
    if (!quality || quality.dialogueQuoteRatio < 0.45) return false;
    if (totalAllowedPages > 6) return (sec?.section_ord ?? 0) > 0;
    if (totalAllowedSections >= 20) return getSectionHeadingDepth(sec) >= 3;
    return (sec?.section_ord ?? 0) > 0;
}

function computeDialogueDenseCosineMultiplier(quality) {
    const excess = Math.min(1, Math.max(0, (quality.dialogueQuoteRatio - 0.35) / 0.50));
    return 1 - 0.30 * excess;
}

function computeDialogueRrfMultiplier(quality) {
    const excess = Math.min(1, Math.max(0, (quality.dialogueQuoteRatio - 0.35) / 0.50));
    return 1 - 0.48 * excess;
}

function createEntityAnchorChecker(normalizedQuery, { totalAllowedPages, totalAllowedSections }) {
    const pageCache = new Map();
    const headingCache = new Map();
    const isMonolithicCompendium = totalAllowedPages <= 6 && totalAllowedSections >= 20;

    const isPageAnchored = (pageKey, page) => {
        if (pageCache.has(pageKey)) return pageCache.get(pageKey);
        const candidates = [page.title, ...(page.aliases ?? [])]
            .map(s => String(s ?? '').normalize('NFC').trim().replace(/[’']/g, "'"))
            .filter(s => (CJK_SCRIPT_RE.test(s) ? s.length >= 2 : (s.length >= 3 || SHORT_HASH_ENTITY_RE.test(s))));
        const hit = candidates.some(term => matchesGazetteerTerm(term, normalizedQuery));
        pageCache.set(pageKey, hit);
        return hit;
    };

    return (pageKey, page, sec) => {
        if (isMonolithicCompendium) {
            const parts = String(sec?.heading_path ?? '').split(' > ');
            if (parts.length >= 2) {
                const entityName = stripHeadingWikilinks(parts[1]).normalize('NFC').trim().replace(/[’']/g, "'");
                if (entityName && (CJK_SCRIPT_RE.test(entityName) ? entityName.length >= 2 : (entityName.length >= 3 || SHORT_HASH_ENTITY_RE.test(entityName)))) {
                    const key = entityName.toLowerCase();
                    if (!headingCache.has(key)) {
                        headingCache.set(key, matchesGazetteerTerm(entityName, normalizedQuery));
                    }
                    if (headingCache.get(key)) return true;
                }
            }
        }
        return isPageAnchored(pageKey, page);
    };
}

function computeStructuralRrfMultiplier({
    sec,
    quality,
    pageSectionCount,
    rAlias,
    bm25Val,
    cosVal,
    isEntityAnchored,
    isBroadQuery,
    inDegree,
    maxInDegree,
    totalAllowedPages,
    totalAllowedSections,
}) {
    let mult = 1.0;

    if (quality?.isEmptyMarkupStub) {
        mult *= 0.30;
    } else if (isNavigationStubSection(sec)) {
        mult *= 0.55;
    } else if (pageSectionCount > 1 && (sec?.section_ord ?? 0) > 0 && quality?.isBareListStub) {
        mult *= 0.40;
    }

    const isTranscript = isDialogueTranscriptSubSection(sec, quality, { totalAllowedPages, totalAllowedSections });
    if (isTranscript && !isEntityAnchored && !rAlias && bm25Val < 15.0) {
        mult *= computeDialogueRrfMultiplier(quality);
    }

    if (isBroadQuery) {
        const isDeep = isDeepNestedSubSection(sec, { totalAllowedPages, totalAllowedSections });
        const isLead = isEntityLeadSection(sec, { totalAllowedPages, totalAllowedSections });
        const isStub = isLowValueSubSectionStub(sec, quality, pageSectionCount);
        if (isDeep && !rAlias && bm25Val < 10.0 && cosVal < 0.55) {
            mult *= 0.74;
        } else if (isLead && !isStub) {
            mult *= 1.10;
        }
        if (totalAllowedPages > 6 && maxInDegree >= 3 && !isDeep && !isStub && inDegree > 0) {
            const logRatio = Math.min(1, Math.log1p(inDegree) / Math.log1p(maxInDegree));
            mult *= 1 + 0.32 * (logRatio * logRatio);
        }
    }

    return mult;
}

/**
 * Smooth soft-IDF damping factor based on matched-term corpus document frequency ratio.
 * Returns `1.0` at or below `knee`, decaying smoothly down to `floor` for ubiquitous hub terms.
 */
function computeSoftDfDamping(df, totalDocs, { knee = 0.18, floor = 0.30 } = {}) {
    if (totalDocs <= 0 || df <= 1) return 1.0;
    const ratio = Math.min(1, df / totalDocs);
    if (ratio <= knee) return 1.0;
    const raw = Math.pow(Math.log(1 / ratio) / Math.log(1 / knee), 1.2);
    return Math.max(floor, Math.min(1.0, raw));
}

/**
 * Lazily computes matched-term page & section DF strictly over already-filtered
 * `allowedPages` and `allSections` (zero raw SQL, zero secret/disabled note leakage).
 */
function createFilteredDfCounter(allowedPagesList, getPageKey, getPageObj, sectionsByPageMap, getSectionObj) {
    let pageTexts = null;
    let sectionTexts = null;
    const cache = new Map();

    const ensureTexts = () => {
        if (pageTexts !== null) return;
        pageTexts = [];
        sectionTexts = [];
        for (const item of allowedPagesList) {
            const page = getPageObj(item);
            const pageKey = getPageKey(item);
            const secs = sectionsByPageMap.get(pageKey) ?? [];
            const parts = [page.title, ...(page.aliases ?? [])];
            for (const s of secs) {
                const sec = getSectionObj(s);
                const secNorm = `${sec.heading_path ?? ''}\n${sec.raw_body ?? ''}`
                    .normalize('NFC')
                    .replace(/[’']/g, "'");
                sectionTexts.push(secNorm);
                parts.push(secNorm);
            }
            pageTexts.push(parts.join('\n').normalize('NFC').replace(/[’']/g, "'"));
        }
    };

    return term => {
        const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
        const cacheKey = CJK_SCRIPT_RE.test(clean)
            ? clean
            : (clean.length === 3 ? `3:${clean}` : clean.toLowerCase());
        if (cache.has(cacheKey)) return cache.get(cacheKey);

        ensureTexts();
        let pageDf = 0;
        let sectionDf = 0;
        if (CJK_SCRIPT_RE.test(clean)) {
            if (clean.length >= 2) {
                for (let i = 0; i < pageTexts.length; i++) {
                    if (pageTexts[i].includes(clean)) pageDf += 1;
                }
                for (let i = 0; i < sectionTexts.length; i++) {
                    if (sectionTexts[i].includes(clean)) sectionDf += 1;
                }
            }
        } else {
            const re = buildGazetteerTermRegex(clean);
            if (re) {
                for (let i = 0; i < pageTexts.length; i++) {
                    if (re.test(pageTexts[i])) pageDf += 1;
                }
                for (let i = 0; i < sectionTexts.length; i++) {
                    if (re.test(sectionTexts[i])) sectionDf += 1;
                }
            }
        }

        const res = {
            pageDf,
            sectionDf,
            pageDfRatio: pageTexts.length > 0 ? pageDf / pageTexts.length : 0,
            sectionDfRatio: sectionTexts.length > 0 ? sectionDf / sectionTexts.length : 0,
        };
        cache.set(cacheKey, res);
        return res;
    };
}

/**
 * Discounts deep sub-headings (e.g. walkthrough branches / repeated sub-lists)
 * relative to top-level page/compendium entity headings.
 */
function getHeadingDepthMultiplier(headingPath, { totalAllowedPages, totalAllowedSections }) {
    const depth = String(headingPath ?? '').split(' > ').length;
    if (totalAllowedPages > 6) {
        if (depth >= 3) return 0.35;
        return 0.75;
    }
    if (totalAllowedSections >= 20) {
        if (depth >= 4) return 0.30;
        if (depth === 3) return 0.65;
        return 1.0;
    }
    return 1.0;
}

/**
 * Computes a candidate 1-hop neighbor page's best already-computed query-relevance score
 * across its allowed sections using raw dense cosine, FTS BM25, and damped Gazetteer boost.
 */
function computeNeighborQueryScore(
    pageSecs,
    getSecId,
    {
        rawDenseScoreBySection,
        ftsScoreBySection,
        aliasBoostBySection,
        safeRrfK,
        direction = 'outgoing',
        getSecObj = s => s,
        sectionQualityById = null,
        isBroadQuery = false,
        totalAllowedPages = 0,
        totalAllowedSections = 0,
        inDegree = 0,
        maxInDegree = 0,
    },
) {
    let bestScore = 0;
    const pageSectionCount = pageSecs.length;
    for (const s of pageSecs) {
        const secId = getSecId(s);
        const secObj = getSecObj(s);
        const quality = sectionQualityById?.get(secId) ?? null;
        if (quality && isExcludedEmptyStub(quality, pageSectionCount)) continue;
        const rawDense = Math.max(0, rawDenseScoreBySection.get(secId) ?? 0);
        const fts = Math.max(0, ftsScoreBySection.get(secId) ?? 0);
        const aliasBoost = Math.max(0, aliasBoostBySection.get(secId) ?? 0);
        let secScore = (rawDense * 4.0) + Math.log1p(fts) + (aliasBoost * (safeRrfK + 1) * 1.5);
        if (quality && isLowValueSubSectionStub(secObj, quality, pageSectionCount)) {
            secScore *= 0.45;
        }
        if (quality && isDialogueTranscriptSubSection(secObj, quality, { totalAllowedPages, totalAllowedSections }) && aliasBoost <= 0 && fts < 15.0) {
            secScore *= 0.52;
        }
        if (isBroadQuery && isDeepNestedSubSection(secObj, { totalAllowedPages, totalAllowedSections }) && aliasBoost <= 0 && fts < 10.0) {
            secScore *= 0.72;
        }
        if (secScore > bestScore) bestScore = secScore;
    }
    const logHubRatio = (isBroadQuery && totalAllowedPages > 6 && maxInDegree >= 3 && inDegree > 0)
        ? Math.min(1, Math.log1p(inDegree) / Math.log1p(maxInDegree))
        : 0;
    const hubTieBreaker = 0.55 * (logHubRatio * logHubRatio);
    // Preserve explicit outgoing links over incidental incoming backlinks when query scores are nearly tied
    // (while still letting strongly matching incoming backlinks win).
    return bestScore + hubTieBreaker + (direction === 'outgoing' ? 0.35 : 0);
}

/**
 * Re-orders Pass 3 candidates (already filtered by `pass3RrfFloor`) with a gentle
 * submodular marginal-coverage bonus for query content terms not yet covered by
 * Pass 1 hits or Pass 2 neighbor summaries.
 */
function orderPass3ByMarginalCoverage(pass3Candidates, alreadyRenderedText, contentTerms) {
    if (pass3Candidates.length <= 1 || !Array.isArray(contentTerms) || contentTerms.length === 0) {
        return pass3Candidates;
    }
    const coveredRaw = String(alreadyRenderedText ?? '').normalize('NFC').toLowerCase();
    const coveredStems = new Set(tokenizeForMatch(coveredRaw).map(normalizeStemToken));
    const uncoveredTerms = [];
    const seenUncovered = new Set();
    for (const term of contentTerms) {
        const isCjk = CJK_SCRIPT_RE.test(term);
        const key = isCjk ? term : normalizeStemToken(term);
        if (!key || seenUncovered.has(key)) continue;
        const alreadyCovered = isCjk ? coveredRaw.includes(term) : coveredStems.has(key);
        if (!alreadyCovered) {
            seenUncovered.add(key);
            uncoveredTerms.push({ term, key, isCjk });
        }
    }
    if (uncoveredTerms.length === 0) return pass3Candidates;

    return pass3Candidates
        .map(entry => {
            const { item } = entry;
            const text = `${item.page.title ?? ''} ${item.section.heading_path ?? ''} ${item.section.raw_body ?? ''}`
                .normalize('NFC')
                .toLowerCase();
            const stems = new Set(tokenizeForMatch(text).map(normalizeStemToken));
            let novelHits = 0;
            for (const u of uncoveredTerms) {
                if (u.isCjk ? text.includes(u.term) : stems.has(u.key)) {
                    novelHits += 1;
                }
            }
            const marginalScore = item.rrfScore * (1 + Math.min(3, novelHits) * 0.22);
            return { ...entry, marginalScore };
        })
        .sort((a, b) =>
            (Math.abs(b.marginalScore - a.marginalScore) > 1e-6 ? b.marginalScore - a.marginalScore : 0) ||
            (a.idx - b.idx),
        );
}

/**
 * Render-time word/ellipsis cap for Pass 2 `### Connected Entities` neighbor snippets.
 * Leaves `pages.lead_summary` schema and `core/markdown-parser.mjs` untouched.
 */
function trimNeighborSummarySnippet(summaryText, maxTokens = PASS2_SNIPPET_MAX_TOKENS) {
    const clean = String(summaryText ?? '').replace(/\s+/g, ' ').trim();
    if (!clean || estimateTokens(clean) <= maxTokens) return clean;
    const words = clean.split(' ');
    if (words.length > 1) {
        let lo = 1;
        let hi = words.length - 1;
        let best = '';
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const candidate = `${words.slice(0, mid).join(' ').replace(/[,;:\-–—]+$/, '')}...`;
            if (estimateTokens(candidate) <= maxTokens) {
                best = candidate;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (best) return best;
    }
    const codePoints = Array.from(clean);
    let lo = 1;
    let hi = codePoints.length;
    let best = '...';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = `${codePoints.slice(0, mid).join('').trimEnd()}...`;
        if (estimateTokens(candidate) <= maxTokens) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SHORT_HASH_ENTITY_RE = /^[\p{L}\p{N}]#$/u;

function tokenizeForMatch(text) {
    const cleaned = String(text ?? '')
        .normalize('NFC')
        .replace(/[’']/g, "'")
        .replace(/([\p{L}\p{N}]+)'s(?![\p{L}\p{N}])/gu, '$1')
        .toLowerCase();
    return cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function normalizeStemToken(token) {
    const raw = String(token ?? '').toLowerCase();
    if (!raw || CJK_SCRIPT_RE.test(raw) || /\d/.test(raw) || raw.length < 4) {
        return raw;
    }
    let t = raw;
    // 1. Plural/noun suffixes
    if (t.length >= 5 && t.endsWith('ies')) {
        t = `${t.slice(0, -3)}y`;
    } else if (t.length >= 6 && /(?:ch|sh|x|z|ss)es$/.test(t)) {
        t = t.slice(0, -2);
    } else if (t.length >= 5 && t.endsWith('s') && !/(?:ss|is|us|ous)$/.test(t)) {
        t = t.slice(0, -1);
    }
    // 2. Verb inflections
    if (t.length >= 6 && t.endsWith('ing')) {
        t = t.slice(0, -3);
        if (t.length >= 4) {
            t = t.replace(/([bcdfghjklmnpqrstvwxz])\1$/, '$1');
        }
    } else if (t.length >= 5 && t.endsWith('ed')) {
        t = t.slice(0, -2);
        if (t.length >= 4) {
            t = t.replace(/([bcdfghjklmnpqrstvwxz])\1$/, '$1');
        }
    }
    // 3. Trailing silent `-e` normalization
    if (t.length >= 5 && t.endsWith('e') && !/[aeiou]e$/.test(t)) {
        t = t.slice(0, -1);
    }
    return t;
}

function buildSectionTokenEntry(page, sec) {
    const titleStr = String(page?.title ?? '');
    const aliasesStr = (page?.aliases ?? []).join(' ');
    const headingStr = String(sec.heading_path ?? '');
    const bodyStr = String(sec.raw_body ?? '');
    const titleTokens = tokenizeForMatch(titleStr).map(normalizeStemToken);
    const aliasTokens = tokenizeForMatch(aliasesStr).map(normalizeStemToken);
    const headingTokens = tokenizeForMatch(headingStr).map(normalizeStemToken);
    const bodyTokens = tokenizeForMatch(bodyStr).map(normalizeStemToken);
    return {
        titleTokens,
        aliasTokens,
        headingTokens,
        bodyTokens,
        titleNorm: titleStr.normalize('NFC').toLowerCase(),
        aliasesNorm: aliasesStr.normalize('NFC').toLowerCase(),
        headingNorm: headingStr.normalize('NFC').toLowerCase(),
        bodyNorm: bodyStr.normalize('NFC').toLowerCase(),
        allStemSet: new Set([...titleTokens, ...aliasTokens, ...headingTokens, ...bodyTokens]),
        haystack: `${titleStr} ${aliasesStr} ${headingStr} ${bodyStr}`.normalize('NFC').toLowerCase(),
    };
}

function filterActiveTerms(terms, { isSmallCorpus = false } = {}) {
    return terms.filter(t => (
        (CJK_SCRIPT_RE.test(t) || t.length >= 2) &&
        !ENGLISH_STOPWORDS.has(t) &&
        (!isSmallCorpus || !SMALL_VAULT_CHITCHAT_TERMS.has(t))
    ));
}

function countTermMatches(terms, page, sec, { isSmallCorpus = false, tokenEntry = null } = {}) {
    const activeTerms = filterActiveTerms(terms, { isSmallCorpus });
    if (activeTerms.length === 0) return 0;
    const entry = tokenEntry ?? buildSectionTokenEntry(page, sec);
    let matchedTerms = 0;
    for (const term of activeTerms) {
        if (CJK_SCRIPT_RE.test(term) || /\s/.test(term)) {
            if (entry.haystack.includes(term)) matchedTerms += 1;
        } else {
            const stem = normalizeStemToken(term);
            if (entry.allStemSet.has(stem) || entry.haystack.includes(term)) {
                matchedTerms += 1;
            }
        }
    }
    return matchedTerms;
}

function countOccurrencesInField(tokens, normText, term, termStem, isCjk) {
    if (isCjk) {
        if (!normText || !term) return 0;
        let count = 0;
        let pos = 0;
        while (true) {
            const idx = normText.indexOf(term, pos);
            if (idx === -1) break;
            count += 1;
            pos = idx + term.length;
        }
        return count;
    }
    let count = 0;
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === termStem) count += 1;
    }
    return count;
}

function computeSmallVaultBm25Plus({ activeTerms, candidateEntry, corpusEntries, avgBodyLen }) {
    const N = corpusEntries.length;
    if (N <= 0 || activeTerms.length === 0 || !candidateEntry) return 0;
    const k1 = 1.2;
    const b = 0.75;
    const delta = 0.8;
    const safeAvgBodyLen = Math.max(1, avgBodyLen);
    const bodyLen = candidateEntry.bodyTokens.length;
    let totalScore = 0;

    for (const term of activeTerms) {
        const isCjk = CJK_SCRIPT_RE.test(term);
        const termStem = isCjk ? term : normalizeStemToken(term);
        let df = 0;
        for (const entry of corpusEntries) {
            const hit =
                countOccurrencesInField(entry.titleTokens, entry.titleNorm, term, termStem, isCjk) > 0 ||
                countOccurrencesInField(entry.aliasTokens, entry.aliasesNorm, term, termStem, isCjk) > 0 ||
                countOccurrencesInField(entry.headingTokens, entry.headingNorm, term, termStem, isCjk) > 0 ||
                countOccurrencesInField(entry.bodyTokens, entry.bodyNorm, term, termStem, isCjk) > 0;
            if (hit) df += 1;
        }
        if (df === 0) continue;

        const effN = (df < N || N === 1) ? Math.max(N, 24) : N;
        const idf = Math.max(1.4, 1.6 * Math.log(1 + (effN + 0.5) / (df + 0.5)));
        const cTitle = countOccurrencesInField(candidateEntry.titleTokens, candidateEntry.titleNorm, term, termStem, isCjk);
        const cAliases = countOccurrencesInField(candidateEntry.aliasTokens, candidateEntry.aliasesNorm, term, termStem, isCjk);
        const cHeading = countOccurrencesInField(candidateEntry.headingTokens, candidateEntry.headingNorm, term, termStem, isCjk);
        const cBody = countOccurrencesInField(candidateEntry.bodyTokens, candidateEntry.bodyNorm, term, termStem, isCjk);
        const bm25Body = cBody > 0
            ? (((k1 + 1) * cBody) / (k1 * (1 - b + b * (bodyLen / safeAvgBodyLen)) + cBody) + delta)
            : 0;
        const tfWeighted =
            6.0 * Math.min(2, cTitle) +
            5.0 * Math.min(2, cAliases) +
            2.5 * Math.min(2, cHeading) +
            1.0 * bm25Body;
        if (tfWeighted > 0) {
            totalScore += idf * tfWeighted;
        }
    }
    return totalScore;
}

function buildGazetteerTermRegex(term) {
    const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean || CJK_SCRIPT_RE.test(clean)) {
        return null;
    }
    if (SHORT_HASH_ENTITY_RE.test(clean)) {
        return new RegExp(`(?<![\\p{L}\\p{N}#])${escapeRegExp(clean)}(?:'s|')?(?![\\p{L}\\p{N}#])`, 'iu');
    }
    if (clean.length < 3) {
        return null;
    }
    const rightGuard = clean.endsWith('#') ? '(?![\\p{L}\\p{N}#])' : '(?![\\p{L}\\p{N}])';
    if (clean.length === 3) {
        return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?:'s)?${rightGuard}`, 'u');
    }
    const m = clean.match(/^(.*?)([A-Za-z]{4,})$/);
    if (m) {
        const prefix = m[1];
        const lastWord = m[2];
        const variants = new Set([lastWord]);
        const lw = lastWord.toLowerCase();
        // Singular -> Plural
        if (/[^aeiou]y$/i.test(lastWord)) {
            variants.add(`${lastWord.slice(0, -1)}ies`);
        } else if (/(?:ch|sh|x|z|ss)$/i.test(lastWord)) {
            variants.add(`${lastWord}es`);
        } else if (!/s$/i.test(lastWord)) {
            variants.add(`${lastWord}s`);
        }
        // Plural -> Singular
        if (lw.length >= 5 && lw.endsWith('ies')) {
            variants.add(`${lastWord.slice(0, -3)}y`);
        } else if (lw.length >= 6 && /(?:ch|sh|x|z|ss)es$/i.test(lw)) {
            variants.add(lastWord.slice(0, -2));
        } else if (lw.length >= 5 && lw.endsWith('s') && !/(?:ss|is|us|ous)$/i.test(lw)) {
            variants.add(lastWord.slice(0, -1));
        }
        const sortedVariants = [...variants].sort((a, b) => b.length - a.length);
        return new RegExp(
            `(?<![\\p{L}\\p{N}])${escapeRegExp(prefix)}(?:${sortedVariants.map(escapeRegExp).join('|')})(?:'s|')?(?![\\p{L}\\p{N}])`,
            'iu',
        );
    }
    return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?:'s|')?${rightGuard}`, 'iu');
}

function matchesGazetteerTerm(term, normalizedQuery) {
    const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean) return false;
    if (CJK_SCRIPT_RE.test(clean)) {
        return clean.length >= 2 && normalizedQuery.includes(clean);
    }
    if (clean.length < 3 && !SHORT_HASH_ENTITY_RE.test(clean)) return false;
    const re = buildGazetteerTermRegex(clean);
    return re ? re.test(normalizedQuery) : false;
}

function extractMeaningfulLeafHeading(headingPath, pageTitle) {
    const parts = String(headingPath ?? '').split(' > ');
    // Never treat headings nested inside navigation/index lists (e.g. `Related Quests > Faction`) as entity headings.
    for (let i = 1; i < parts.length - 1; i++) {
        const ancestor = stripHeadingWikilinks(parts[i]).normalize('NFC').replace(/[’']/g, "'").toLowerCase();
        if (NAVIGATION_LIST_HEADINGS.has(ancestor)) return null;
    }
    const leaf = stripHeadingWikilinks(parts[parts.length - 1] ?? '')
        .normalize('NFC')
        .replace(/[’']/g, "'")
        .trim();
    if (!leaf) return null;
    const leafLower = leaf.toLowerCase();
    const titleLower = String(pageTitle ?? '').normalize('NFC').replace(/[’']/g, "'").trim().toLowerCase();
    if (leafLower === titleLower) return null;
    if (GENERIC_STRUCTURAL_HEADINGS.has(leafLower)) return null;
    if (CJK_SCRIPT_RE.test(leaf) ? leaf.length < 2 : (leaf.length < 3 && !SHORT_HASH_ENTITY_RE.test(leaf))) return null;
    return leaf;
}

function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Escapes SillyTavern macros, legacy angle-bracket macros, and LLM special/control tokens
 * so retrieved Markdown remains strictly passive data inside prompts.
 */
export function escapeStMacros(text) {
    if (!text) return '';
    return String(text)
        .replace(/\{(?=\{)/g, '{\u200B')
        .replace(/<(USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi, '<\u200B$1>')
        .replace(/<\|/g, '<\u200B|')
        .replace(/<(?=(?:end_of_turn|start_of_turn)\b)/gi, '<\u200B')
        .replace(/<(?=(?:channel|turn)\|>)/gi, '<\u200B');
}

function extractSearchTerms(queryText, maxTokens = 64) {
    const cleaned = String(queryText ?? '')
        .normalize('NFC')
        .replace(/[’']/g, "'")
        .replace(/([\p{L}\p{N}]+)'s(?![\p{L}\p{N}])/gu, '$1');

    const expressions = [];
    const individualTerms = [];
    const contentExpressions = [];
    const contentTerms = [];
    const seen = new Set();

    // 1. Preserve hyphenated/slashed alphanumeric codes (e.g. "Form-7B" -> `"form 7b"`).
    for (const m of cleaned.matchAll(/(?<![\p{L}\p{N}])([\p{L}\p{N}]{1,16})[-/]([\p{L}\p{N}]{1,16})(?![\p{L}\p{N}])/gu)) {
        const p1 = m[1].toLowerCase();
        const p2 = m[2].toLowerCase();
        if (/\d/.test(p1) || /\d/.test(p2) || (p1.length >= 2 && p2.length >= 1)) {
            const phrase = `${p1} ${p2}`;
            if (!seen.has(phrase)) {
                seen.add(phrase);
                const expr = `"${phrase.replace(/"/g, '""')}"`;
                expressions.push(expr);
                if (
                    (!ENGLISH_STOPWORDS.has(p1) && !SMALL_VAULT_CHITCHAT_TERMS.has(p1)) ||
                    (!ENGLISH_STOPWORDS.has(p2) && !SMALL_VAULT_CHITCHAT_TERMS.has(p2))
                ) {
                    contentExpressions.push(expr);
                }
                if (expressions.length >= maxTokens) break;
            }
        }
    }

    // 1b. Preserve 2-part alphanumeric underscore codes containing a digit (e.g. "CO_8" -> `"co 8"`, "CO_12a" -> `"co 12a"`)
    // without partially splitting multi-part `snake_case_id` identifiers.
    if (expressions.length < maxTokens) {
        for (const m of cleaned.matchAll(/(?<![\p{L}\p{N}_])([\p{L}\p{N}]{1,16})_([\p{L}\p{N}]{1,16})(?![\p{L}\p{N}_])/gu)) {
            const p1 = m[1].toLowerCase();
            const p2 = m[2].toLowerCase();
            if (!/\d/.test(p1) && !/\d/.test(p2)) continue;
            const phrase = `${p1} ${p2}`;
            if (!seen.has(phrase)) {
                seen.add(phrase);
                const expr = `"${phrase.replace(/"/g, '""')}"`;
                expressions.push(expr);
                if (
                    (!ENGLISH_STOPWORDS.has(p1) && !SMALL_VAULT_CHITCHAT_TERMS.has(p1)) ||
                    (!ENGLISH_STOPWORDS.has(p2) && !SMALL_VAULT_CHITCHAT_TERMS.has(p2))
                ) {
                    contentExpressions.push(expr);
                }
                if (expressions.length >= maxTokens) break;
            }
        }
    }

    // 2. Individual Unicode alphanumeric tokens.
    const rawMatches = cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const raw of rawMatches) {
        if (expressions.length >= maxTokens) break;
        const lower = raw.toLowerCase();
        const isCjk = CJK_SCRIPT_RE.test(raw);
        if (!isCjk && lower.length < 2) continue;
        const hasDigit = /\d/.test(raw);
        if (!hasDigit && !isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
        if (seen.has(lower)) continue;
        seen.add(lower);
        const expr = `"${lower.replace(/"/g, '""')}"`;
        individualTerms.push(lower);
        expressions.push(expr);
        if (!SMALL_VAULT_CHITCHAT_TERMS.has(lower)) {
            contentTerms.push(lower);
            contentExpressions.push(expr);
        }
    }

    return { expressions, individualTerms, contentExpressions, contentTerms };
}

/**
 * Builds a safe SQLite FTS5 `MATCH` expression (`"tok1" OR "tok2" ...`)
 * completely immune to FTS5 syntax errors on quotes, hyphens, `#`, colons, or boolean keywords.
 * Emits multi-token phrases (e.g. `"form 7b"`) for hyphenated codes alongside sub-tokens.
 */
export function buildSafeFts5Query(queryText, maxTokens = 64) {
    const { expressions } = extractSearchTerms(queryText, maxTokens);
    if (expressions.length === 0) return '';
    return expressions.join(' OR ');
}

const CROSS_TURN_FOLLOWUP_RE = /\b(?:tell me more|more about|what about|how about|(?:about|into|inside|under|from|with|runs|commands|owns|holds|guards|leads|open|unlock|break)\s+(?:it|that|them|him|her|there|those|these)|who\s+(?:is|are|was|were|runs|commands|leads)\s+(?:it|that|them|him|her|they|he|she))\b/i;

async function walkMarkdownFiles(rootDir, currentRel = '') {
    const absDir = currentRel ? path.join(rootDir, currentRel) : rootDir;
    if (!existsSync(absDir)) return [];
    const entries = await readdir(absDir, { withFileTypes: true });
    const results = [];
    const subDirs = [];

    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
        const nextRel = currentRel ? path.posix.join(currentRel, entry.name) : entry.name;
        if (entry.isDirectory()) {
            subDirs.push(nextRel);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
            const lowerBase = entry.name.toLowerCase();
            if (lowerBase === 'index.md' || lowerBase === 'schema.md' || lowerBase === 'log.md') {
                continue;
            }
            results.push(nextRel);
        }
    }
    if (subDirs.length > 0) {
        const nested = await Promise.all(subDirs.map(sub => walkMarkdownFiles(rootDir, sub)));
        for (const arr of nested) {
            results.push(...arr);
        }
    }
    return currentRel === '' ? results.sort() : results;
}

function sectionEmbeddingHash(contextHeader, rawBody) {
    return sha256Hex(`${String(contextHeader ?? '')}\0${String(rawBody ?? '')}`);
}

async function readEmbeddingSidecar(cachePath, expectedEmbedderId) {
    const out = new Map();
    if (!cachePath || !expectedEmbedderId) return out;
    let raw;
    try {
        raw = await readFile(cachePath);
    } catch {
        return out;
    }
    const bytes = raw instanceof Uint8Array
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw);
    if (bytes.byteLength < 8 || bytes.byteLength > MAX_EMBEDDING_SIDECAR_BYTES) return out;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = view.getUint32(0, false);
    if (headerLen === 0 || 4 + headerLen > bytes.byteLength) return out;
    let header;
    try {
        header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLen)));
    } catch {
        return out;
    }
    if (
        !header
        || header.v !== 1
        || header.embedderId !== expectedEmbedderId
        || !Array.isArray(header.entries)
    ) {
        return out;
    }
    // Payload starts at the first 4-byte-aligned offset after [4-byte headerLen][header JSON].
    let offset = Math.ceil((4 + headerLen) / 4) * 4;
    if (offset > bytes.byteLength) return out;
    for (const item of header.entries) {
        if (!Array.isArray(item) || item.length !== 2) return new Map();
        const [hash, byteLen] = item;
        if (
            typeof hash !== 'string'
            || !hash
            || !Number.isInteger(byteLen)
            || byteLen <= 0
            || byteLen % 4 !== 0
            || offset + byteLen > bytes.byteLength
        ) {
            return new Map();
        }
        out.set(hash, bytes.slice(offset, offset + byteLen));
        offset += byteLen;
    }
    return out;
}

async function writeEmbeddingSidecar(cachePath, embedderId, cacheMap) {
    if (!cachePath || !embedderId || !(cacheMap instanceof Map)) return;
    const encoder = new TextEncoder();
    const kept = [];
    let payloadBytes = 0;
    const baseHeaderOverhead = encoder.encode(JSON.stringify({ v: 1, embedderId, entries: [] })).byteLength + 16;
    // Keep the most recently inserted/refreshed entries within the 6 MB budget.
    const entriesDesc = [...cacheMap.entries()].reverse();
    for (const [hash, vecBytes] of entriesDesc) {
        if (!hash || !(vecBytes instanceof Uint8Array) || vecBytes.byteLength === 0 || vecBytes.byteLength % 4 !== 0) {
            continue;
        }
        const estimatedEntryHeader = hash.length + 18;
        if (payloadBytes + vecBytes.byteLength + (kept.length + 1) * estimatedEntryHeader + baseHeaderOverhead > MAX_EMBEDDING_SIDECAR_BYTES) {
            continue;
        }
        kept.push([hash, vecBytes]);
        payloadBytes += vecBytes.byteLength;
    }
    kept.reverse();

    let headerBytes;
    let alignedPayloadOffset;
    let totalBytes;
    for (;;) {
        const headerObj = {
            v: 1,
            embedderId,
            entries: kept.map(([hash, vecBytes]) => [hash, vecBytes.byteLength]),
        };
        headerBytes = encoder.encode(JSON.stringify(headerObj));
        alignedPayloadOffset = Math.ceil((4 + headerBytes.byteLength) / 4) * 4;
        totalBytes = alignedPayloadOffset + payloadBytes;
        if (totalBytes <= MAX_EMBEDDING_SIDECAR_BYTES) {
            break;
        }
        if (kept.length === 0) {
            return;
        }
        const [, evicted] = kept.shift();
        payloadBytes -= evicted.byteLength;
    }

    const out = new Uint8Array(totalBytes);
    new DataView(out.buffer).setUint32(0, headerBytes.byteLength, false);
    out.set(headerBytes, 4);
    let offset = alignedPayloadOffset;
    for (const [, vecBytes] of kept) {
        out.set(vecBytes, offset);
        offset += vecBytes.byteLength;
    }
    await atomicWriteFile(cachePath, out);
}

export class ObsidianVaultIndex {
    /**
     * @param {object} opts
     * @param {string} opts.vaultDir Root directory of the Obsidian Markdown vault
     * @param {string} opts.dbPath Path to the derived SQLite index (kept outside vaultDir!)
     * @param {ReturnType<typeof createVaultEmbedder>} [opts.embedder]
     * @param {number} [opts.maxSectionTokens]
     * @param {string[]} [opts.candidateHostDirs]
     * @param {boolean} [opts.createMissingVaultDir]
     * @param {string | null} [opts.embeddingCachePath] Optional sidecar cache for ephemeral WASM DBs
     */
    constructor({
        vaultDir,
        dbPath,
        embedder = null,
        maxSectionTokens = 320,
        candidateHostDirs = [],
        createMissingVaultDir = true,
        embeddingCachePath = null,
    }) {
        this.vaultDir = path.resolve(vaultDir);
        const rawDb = String(dbPath ?? '').trim();
        this.dbPath = rawDb === ':memory:' ? ':memory:' : path.resolve(rawDb);
        this.embedder = embedder ?? createVaultEmbedder({ hostDirs: candidateHostDirs });
        this.maxSectionTokens = maxSectionTokens;
        this.candidateHostDirs = candidateHostDirs;
        this.createMissingVaultDir = Boolean(createMissingVaultDir);
        this.embeddingCachePath = embeddingCachePath ? path.resolve(embeddingCachePath) : null;
        this.db = null;
        this.watcher = null;
        this.watchTimer = null;
        this._openPromise = null;
        this._syncPromise = null;
        this._freshPromise = null;
        this._backfillPromise = null;
        this._backfillGeneration = 0;
        this._closeResolvers = new Set();
        this._backfillWakeResolvers = new Set();
        this._embeddingCache = null;
        this._embeddingCacheEmbedderId = null;
        this._lastStatSignature = null;
        this._lastStatCheckAt = 0;
        this._closed = false;
        this._watcherSyncCount = 0;
    }

    async open() {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        if (this.db) return;
        if (this._openPromise) {
            return this._openPromise;
        }
        const openP = (async () => {
            const prepTasks = [
                this.createMissingVaultDir
                    ? mkdir(this.vaultDir, { recursive: true })
                    : stat(this.vaultDir).then(st => {
                        if (!st.isDirectory()) {
                            throw new Error(`Vault directory is not a directory: ${this.vaultDir}`);
                        }
                    }),
            ];
            if (!isEphemeralDbDriver && this.dbPath !== ':memory:') {
                prepTasks.push(mkdir(path.dirname(this.dbPath), { recursive: true }));
            }
            await Promise.all(prepTasks);
            if (this._closed) {
                throw new Error('ObsidianVaultIndex is closed.');
            }

            const db = await openDatabase(this.dbPath);
            if (this._closed) {
                try {
                    db.close();
                } catch {
                    // Ignore close errors on aborted open.
                }
                throw new Error('ObsidianVaultIndex is closed.');
            }

            this.db = db;
            try {
                this.db.exec('PRAGMA synchronous = NORMAL;');
                this.db.exec('PRAGMA journal_mode = WAL;');
                this.db.exec('PRAGMA foreign_keys = ON;');
                this.db.exec('PRAGMA busy_timeout = 5000;');
                this._initSchema();
            } catch (initErr) {
                this.db = null;
                try {
                    db.close();
                } catch {
                    // Ignore close errors after failed schema init.
                }
                throw initErr;
            }
        })().finally(() => {
            if (this._openPromise === openP) {
                this._openPromise = null;
            }
        });
        this._openPromise = openP;
        return openP;
    }

    _initSchema() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
        `);

        const verRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
        const needsSchemaMigration = !verRow || verRow.value !== SCHEMA_VERSION;

        const schemaDdl = `
            CREATE TABLE IF NOT EXISTS pages (
                page_id TEXT PRIMARY KEY,
                rel_path TEXT NOT NULL UNIQUE,
                file_sha256 TEXT NOT NULL,
                title TEXT NOT NULL,
                title_key TEXT NOT NULL,
                entity_type TEXT NOT NULL DEFAULT 'note',
                visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'secret')),
                lead_summary TEXT NOT NULL,
                rag_enabled INTEGER NOT NULL DEFAULT 1,
                is_constant INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS page_aliases (
                page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                alias_key TEXT NOT NULL,
                alias_raw TEXT NOT NULL,
                PRIMARY KEY (page_id, alias_key)
            );

            CREATE TABLE IF NOT EXISTS page_tags (
                page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                tag_key TEXT NOT NULL,
                tag_raw TEXT NOT NULL,
                PRIMARY KEY (page_id, tag_key)
            );

            CREATE TABLE IF NOT EXISTS page_known_by (
                page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                knower_key TEXT NOT NULL,
                knower_raw TEXT NOT NULL,
                PRIMARY KEY (page_id, knower_key)
            );

            CREATE TABLE IF NOT EXISTS sections (
                section_id TEXT PRIMARY KEY,
                page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                section_ord INTEGER NOT NULL,
                heading_path TEXT NOT NULL,
                context_header TEXT NOT NULL,
                raw_body TEXT NOT NULL,
                token_estimate INTEGER NOT NULL,
                embedding_f32 BLOB,
                UNIQUE (page_id, section_ord)
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS sections_fts USING fts5(
                section_id UNINDEXED,
                title,
                aliases,
                heading_path,
                raw_body,
                tokenize = 'porter unicode61'
            );

            CREATE TRIGGER IF NOT EXISTS trg_sections_ad AFTER DELETE ON sections BEGIN
                DELETE FROM sections_fts WHERE rowid = OLD.rowid;
            END;

            CREATE TABLE IF NOT EXISTS page_links (
                from_page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                to_target_key TEXT NOT NULL,
                to_target_raw TEXT NOT NULL,
                relation_type TEXT NOT NULL DEFAULT 'mentions',
                source_kind TEXT NOT NULL DEFAULT 'wikilink',
                section_ord INTEGER,
                PRIMARY KEY (from_page_id, to_target_key, relation_type)
            );

            CREATE INDEX IF NOT EXISTS idx_pages_title_key ON pages(title_key);
            CREATE INDEX IF NOT EXISTS idx_pages_rag_enabled ON pages(rag_enabled);
            CREATE INDEX IF NOT EXISTS idx_pages_is_constant ON pages(is_constant);
            CREATE INDEX IF NOT EXISTS idx_pages_visibility ON pages(visibility);
            CREATE INDEX IF NOT EXISTS idx_pages_entity_type ON pages(entity_type);
            CREATE INDEX IF NOT EXISTS idx_page_aliases_key ON page_aliases(alias_key);
            CREATE INDEX IF NOT EXISTS idx_page_tags_key ON page_tags(tag_key);
            CREATE INDEX IF NOT EXISTS idx_page_known_by_key ON page_known_by(knower_key);
            CREATE INDEX IF NOT EXISTS idx_sections_page ON sections(page_id);
            CREATE INDEX IF NOT EXISTS idx_links_to_target ON page_links(to_target_key);
            CREATE INDEX IF NOT EXISTS idx_links_relation_type ON page_links(relation_type);
            CREATE INDEX IF NOT EXISTS idx_links_from_rel ON page_links(from_page_id, relation_type);
        `;

        if (needsSchemaMigration) {
            this.db.exec('BEGIN IMMEDIATE;');
            try {
                this.db.exec(`
                    DROP TRIGGER IF EXISTS trg_sections_ad;
                    DROP TABLE IF EXISTS sections_fts;
                    DROP TABLE IF EXISTS page_known_by;
                    DROP TABLE IF EXISTS page_tags;
                    DROP TABLE IF EXISTS page_aliases;
                    DROP TABLE IF EXISTS page_links;
                    DROP TABLE IF EXISTS sections;
                    DROP TABLE IF EXISTS pages;
                `);
                this.db.exec(schemaDdl);
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_rowid_aligned', '1');
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lookup_key_v2', '1');
                this.db.exec('COMMIT;');
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }
        } else {
            this.db.exec(schemaDdl);
            const alignedRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('fts_rowid_aligned');
            if (!alignedRow || alignedRow.value !== '1') {
                this.db.exec('BEGIN IMMEDIATE;');
                try {
                    this.db.exec(`
                        DROP TRIGGER IF EXISTS trg_sections_ad;
                        CREATE TRIGGER trg_sections_ad AFTER DELETE ON sections BEGIN
                            DELETE FROM sections_fts WHERE rowid = OLD.rowid;
                        END;
                        DELETE FROM sections_fts;
                    `);
                    const aliasesByPage = new Map();
                    for (const aRow of this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
                        if (!aliasesByPage.has(aRow.page_id)) aliasesByPage.set(aRow.page_id, []);
                        aliasesByPage.get(aRow.page_id).push(aRow.alias_raw);
                    }
                    const backfillFts = this.db.prepare(`
                        INSERT INTO sections_fts (rowid, section_id, title, aliases, heading_path, raw_body)
                        VALUES (?, ?, ?, ?, ?, ?)
                    `);
                    const secRows = this.db.prepare(`
                        SELECT s.rowid AS sec_rowid, s.section_id, s.page_id, p.title, s.heading_path, s.raw_body
                        FROM sections s
                        JOIN pages p ON p.page_id = s.page_id
                        ORDER BY s.rowid ASC
                    `).all();
                    for (const sr of secRows) {
                        const aliasesJoined = (aliasesByPage.get(sr.page_id) ?? []).join(' | ');
                        backfillFts.run(
                            sr.sec_rowid,
                            sr.section_id,
                            sr.title,
                            aliasesJoined,
                            sr.heading_path,
                            sr.raw_body,
                        );
                    }
                    this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_rowid_aligned', '1');
                    this.db.exec('COMMIT;');
                } catch (err) {
                    this.db.exec('ROLLBACK;');
                    throw err;
                }
            }
            const lookupKeyV2Row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('lookup_key_v2');
            if (!lookupKeyV2Row || lookupKeyV2Row.value !== '1') {
                this.db.exec('BEGIN IMMEDIATE;');
                try {
                    const updTitle = this.db.prepare('UPDATE pages SET title_key = ? WHERE page_id = ?');
                    for (const pRow of this.db.prepare('SELECT page_id, title, title_key FROM pages').all()) {
                        const nextTk = normalizeLookupKey(pRow.title);
                        if (nextTk !== pRow.title_key) {
                            updTitle.run(nextTk, pRow.page_id);
                        }
                    }

                    const aliasRows = this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all();
                    if (aliasRows.length > 0) {
                        this.db.exec('DELETE FROM page_aliases;');
                        const insAlias = this.db.prepare('INSERT OR IGNORE INTO page_aliases (page_id, alias_key, alias_raw) VALUES (?, ?, ?)');
                        for (const aRow of aliasRows) {
                            const ak = normalizeLookupKey(aRow.alias_raw);
                            if (ak) insAlias.run(aRow.page_id, ak, aRow.alias_raw);
                        }
                    }

                    const knowerRows = this.db.prepare('SELECT page_id, knower_raw FROM page_known_by ORDER BY rowid ASC').all();
                    if (knowerRows.length > 0) {
                        this.db.exec('DELETE FROM page_known_by;');
                        const insKnower = this.db.prepare('INSERT OR IGNORE INTO page_known_by (page_id, knower_key, knower_raw) VALUES (?, ?, ?)');
                        for (const kRow of knowerRows) {
                            const kk = normalizeKnowerKey(kRow.knower_raw);
                            if (kk) insKnower.run(kRow.page_id, kk, kRow.knower_raw);
                        }
                    }

                    const linkRows = this.db.prepare(
                        'SELECT from_page_id, to_target_raw, relation_type, source_kind, section_ord FROM page_links ORDER BY rowid ASC',
                    ).all();
                    if (linkRows.length > 0) {
                        this.db.exec('DELETE FROM page_links;');
                        const insLink = this.db.prepare(`
                            INSERT OR IGNORE INTO page_links (
                                from_page_id, to_target_key, to_target_raw, relation_type, source_kind, section_ord
                            ) VALUES (?, ?, ?, ?, ?, ?)
                        `);
                        for (const lRow of linkRows) {
                            const tk = normalizeLookupKey(lRow.to_target_raw);
                            if (tk) {
                                insLink.run(
                                    lRow.from_page_id,
                                    tk,
                                    lRow.to_target_raw,
                                    lRow.relation_type,
                                    lRow.source_kind ?? 'wikilink',
                                    lRow.section_ord,
                                );
                            }
                        }
                    }

                    this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lookup_key_v2', '1');
                    this.db.exec('COMMIT;');
                } catch (err) {
                    this.db.exec('ROLLBACK;');
                    throw err;
                }
            }
        }
    }

    _wipeAllTables() {
        this.db.exec(`
            DELETE FROM sections_fts;
            DELETE FROM page_known_by;
            DELETE FROM page_tags;
            DELETE FROM page_aliases;
            DELETE FROM page_links;
            DELETE FROM sections;
            DELETE FROM pages;
        `);
    }

    _deletePageById(pageId) {
        this.db.prepare('DELETE FROM pages WHERE page_id = ?').run(pageId);
    }

    _raceWithClose(promise) {
        const safePromise = Promise.resolve(promise);
        // Attach a no-op rejection handler so if close() wakes the race first and the
        // underlying worker RPC rejects later, Node never emits unhandledRejection.
        safePromise.catch(() => {});
        if (this._closed) {
            return Promise.resolve(undefined);
        }
        let onClose;
        const closePromise = new Promise(resolve => {
            onClose = () => resolve(undefined);
            this._closeResolvers.add(onClose);
        });
        return Promise.race([safePromise, closePromise]).finally(() => {
            this._closeResolvers.delete(onClose);
        });
    }

    _wakeBackfill() {
        if (this._backfillWakeResolvers.size > 0) {
            const resolvers = [...this._backfillWakeResolvers];
            this._backfillWakeResolvers.clear();
            for (const resolve of resolvers) {
                resolve();
            }
        }
    }

    _startEmbeddingBackfill({ deferMs = 0 } = {}) {
        if (this._closed || !this.db || this.embedder.mode === 'lexical') {
            return Promise.resolve();
        }
        if (this._backfillPromise) {
            if (deferMs <= 0) {
                this._wakeBackfill();
            }
            return this._backfillPromise;
        }
        const runGeneration = this._backfillGeneration;
        const runEmbedderId = this.embedder.id;
        let myPromise = null;
        let finishedSynchronously = false;
        myPromise = this._runEmbeddingBackfill({
            runGeneration,
            runEmbedderId,
            deferMs,
            clearIfCurrent: () => {
                finishedSynchronously = true;
                if (myPromise && this._backfillPromise === myPromise) {
                    this._backfillPromise = null;
                }
            },
        }).finally(() => {
            if (this._backfillPromise === myPromise) {
                this._backfillPromise = null;
            }
        });
        if (!finishedSynchronously && !this._closed && runGeneration === this._backfillGeneration) {
            this._backfillPromise = myPromise;
        }
        return myPromise;
    }

    async _runEmbeddingBackfill({ runGeneration, runEmbedderId, deferMs = 0, clearIfCurrent }) {
        const failedKeys = new Set();
        const maxBatchSize = this.embedder.mode === 'openai' ? 64 : 4;
        const useSidecar = Boolean(isEphemeralDbDriver && this.embeddingCachePath && this.embedder.mode === 'openai');
        let sidecarDirty = false;
        try {
            if (deferMs > 0) {
                await new Promise(resolve => {
                    let settled = false;
                    let timer = null;
                    const done = () => {
                        if (settled) return;
                        settled = true;
                        if (timer !== null) {
                            clearTimeout(timer);
                            timer = null;
                        }
                        this._closeResolvers.delete(done);
                        this._backfillWakeResolvers.delete(done);
                        resolve();
                    };
                    this._closeResolvers.add(done);
                    this._backfillWakeResolvers.add(done);
                    timer = setTimeout(done, deferMs);
                    timer.unref?.();
                });
                if (
                    this._closed
                    || !this.db
                    || runGeneration !== this._backfillGeneration
                    || this.embedder.mode === 'lexical'
                ) {
                    return;
                }
            }
            while (true) {
                if (
                    this._closed
                    || !this.db
                    || runGeneration !== this._backfillGeneration
                    || this.embedder.mode === 'lexical'
                ) {
                    return;
                }

                const pendingRows = this.db.prepare(`
                    SELECT s.section_id, s.page_id, s.context_header, s.raw_body, p.file_sha256
                    FROM sections s
                    JOIN pages p ON p.page_id = s.page_id
                    WHERE s.embedding_f32 IS NULL
                    ORDER BY s.page_id ASC, s.section_ord ASC
                `).all();

                const batch = [];
                for (const row of pendingRows) {
                    const key = `${row.section_id}::${row.file_sha256}`;
                    if (failedKeys.has(key)) continue;
                    batch.push(row);
                    if (batch.length >= maxBatchSize) break;
                }

                if (batch.length === 0) {
                    clearIfCurrent();
                    return;
                }

                const inputs = batch.map(r => `${r.context_header}\n${r.raw_body}`);
                const vecs = await this._raceWithClose(
                    this.embedder.embedBatch(inputs, { priority: 'low' }),
                );
                if (this._closed || !this.db || runGeneration !== this._backfillGeneration) {
                    return;
                }
                if (!Array.isArray(vecs)) {
                    return;
                }

                const validUpdates = [];
                for (let i = 0; i < batch.length; i++) {
                    const row = batch[i];
                    const vec = vecs[i];
                    if (!vec) {
                        failedKeys.add(`${row.section_id}::${row.file_sha256}`);
                    } else {
                        const blob = float32ToBuffer(vec);
                        validUpdates.push({
                            sectionId: row.section_id,
                            fileSha256: row.file_sha256,
                            contentHash: useSidecar ? sectionEmbeddingHash(row.context_header, row.raw_body) : null,
                            blob,
                        });
                    }
                }

                if (validUpdates.length === 0) {
                    return;
                }

                this.db.exec('BEGIN IMMEDIATE;');
                try {
                    if (this._closed || !this.db || runGeneration !== this._backfillGeneration) {
                        this.db.exec('ROLLBACK;');
                        return;
                    }
                    const metaRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('embedder_id');
                    if (!metaRow || metaRow.value !== runEmbedderId) {
                        this.db.exec('ROLLBACK;');
                        return;
                    }
                    const updateStmt = this.db.prepare(`
                        UPDATE sections
                        SET embedding_f32 = ?
                        WHERE section_id = ?
                          AND EXISTS (
                              SELECT 1 FROM pages
                              WHERE pages.page_id = sections.page_id
                                AND pages.file_sha256 = ?
                          )
                    `);
                    for (const upd of validUpdates) {
                        updateStmt.run(upd.blob, upd.sectionId, upd.fileSha256);
                        if (useSidecar && upd.contentHash && upd.blob) {
                            if (!this._embeddingCache || this._embeddingCacheEmbedderId !== runEmbedderId) {
                                this._embeddingCache = new Map();
                                this._embeddingCacheEmbedderId = runEmbedderId;
                            }
                            this._embeddingCache.set(
                                upd.contentHash,
                                new Uint8Array(upd.blob.buffer, upd.blob.byteOffset, upd.blob.byteLength).slice(),
                            );
                            sidecarDirty = true;
                        }
                    }
                    this.db.exec('COMMIT;');
                } catch (txErr) {
                    try {
                        this.db.exec('ROLLBACK;');
                    } catch {
                        // Ignore rollback errors if connection is closing.
                    }
                    throw txErr;
                }
            }
        } catch (err) {
            if (this._closed) {
                return;
            }
            throw err;
        } finally {
            if (
                !this._closed
                && sidecarDirty
                && useSidecar
                && this._embeddingCache
                && this._embeddingCacheEmbedderId === runEmbedderId
            ) {
                await writeEmbeddingSidecar(this.embeddingCachePath, runEmbedderId, this._embeddingCache).catch(() => {});
            }
        }
    }

    /**
     * Two-phase incremental synchronization of all `.md` files in `vaultDir` into `node:sqlite`.
     * Phase 1 (`<30ms`, zero ONNX) parses & commits Markdown/FTS5/links, preserving existing
     * embeddings on unchanged files. Phase 2 backfills `embedding_f32 IS NULL` sections in the
     * background via `'low'`-priority worker RPCs.
     */
    async syncVault({ force = false, waitForEmbeddings = true } = {}) {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        const t0 = performance.now();
        while (this._syncPromise) {
            if (!force) {
                break;
            }
            try {
                await this._syncPromise;
            } catch {
                // Retry forced sync if still open.
            }
            if (this._closed) {
                throw new Error('ObsidianVaultIndex is closed.');
            }
        }
        let phase1Promise = this._syncPromise;
        if (!phase1Promise) {
            const runP = this._runSyncVault({ force, waitForEmbeddings }).finally(() => {
                if (this._syncPromise === runP) {
                    this._syncPromise = null;
                }
            });
            this._syncPromise = runP;
            phase1Promise = runP;
        }
        const phase1Result = await phase1Promise;
        if (waitForEmbeddings) {
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
            if (this._backfillPromise) {
                this._wakeBackfill();
                await this._backfillPromise;
            }
            if (
                !this._closed
                && this.db
                && this.embedder.mode !== 'lexical'
                && !this.embedder.fallbackReason
                && this.db.prepare('SELECT 1 FROM sections WHERE embedding_f32 IS NULL LIMIT 1').get()
            ) {
                await this._startEmbeddingBackfill({ deferMs: 0 });
            }
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
            const refreshedStats = this.getStats();
            return {
                ...phase1Result,
                ...refreshedStats,
                syncMs: Number((performance.now() - t0).toFixed(2)),
            };
        }
        return phase1Result;
    }

    async _runSyncVault({ force = false, waitForEmbeddings = true } = {}) {
        await this.open();
        const t0 = performance.now();
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex closed during sync.');
        }

        const currentEmbedderId = this.embedder.id;
        const prevEmbedderRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('embedder_id');
        const modelChanged = Boolean(
            prevEmbedderRow &&
            prevEmbedderRow.value !== currentEmbedderId &&
            currentEmbedderId !== 'lexical:none',
        );
        const shouldWipe = Boolean(force);

        // Walk once and snapshot stat signature BEFORE reading files so concurrent edits during
        // async sync are always detected on the next `ensureFresh()` call.
        const diskRelPaths = await walkMarkdownFiles(this.vaultDir);
        const preReadStatSig = await this._computeVaultStatSignature(diskRelPaths);
        const diskSet = new Set(diskRelPaths);

        const existingRows = this.db.prepare('SELECT page_id, rel_path, file_sha256 FROM pages').all();
        const existingByRel = shouldWipe
            ? new Map()
            : new Map(existingRows.map(r => [r.rel_path, r]));

        const deletedRows = shouldWipe
            ? []
            : existingRows.filter(row => !diskSet.has(row.rel_path));

        let added = 0;
        let updated = 0;
        let removed = 0;
        let unchanged = 0;

        // Phase 1 (zero ONNX): read & parse new or modified Markdown notes in bounded parallel chunks
        // outside SQLite transactions while preserving deterministic file order.
        const fileResults = new Array(diskRelPaths.length);
        const READ_CONCURRENCY = 8;
        for (let offset = 0; offset < diskRelPaths.length; offset += READ_CONCURRENCY) {
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
            const slice = diskRelPaths.slice(offset, offset + READ_CONCURRENCY);
            await Promise.all(slice.map(async (relPath, idx) => {
                const absPath = path.join(this.vaultDir, relPath);
                const content = await readFile(absPath, 'utf8');
                if (this._closed || !this.db) return;
                const hash = sha256Hex(content);
                const prev = existingByRel.get(relPath);
                if (!shouldWipe && prev && prev.file_sha256 === hash) {
                    fileResults[offset + idx] = { status: 'unchanged' };
                    return;
                }
                const parsed = parseMarkdownNote({
                    relPath,
                    content,
                    maxSectionTokens: this.maxSectionTokens,
                    candidateHostDirs: this.candidateHostDirs,
                });
                fileResults[offset + idx] = {
                    status: 'upsert',
                    upsert: {
                        parsed,
                        hash,
                        isUpdate: Boolean(prev),
                        prevPageId: prev?.page_id ?? null,
                    },
                };
            }));
        }

        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex closed during sync.');
        }

        const pendingUpserts = [];
        for (const item of fileResults) {
            if (!item) continue;
            if (item.status === 'unchanged') {
                unchanged += 1;
            } else {
                pendingUpserts.push(item.upsert);
            }
        }

        const useSidecar = Boolean(isEphemeralDbDriver && this.embeddingCachePath && this.embedder.mode === 'openai');
        if (useSidecar && (!this._embeddingCache || this._embeddingCacheEmbedderId !== currentEmbedderId || shouldWipe)) {
            this._embeddingCache = shouldWipe
                ? new Map()
                : await readEmbeddingSidecar(this.embeddingCachePath, currentEmbedderId);
            this._embeddingCacheEmbedderId = currentEmbedderId;
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
        }

        const shouldUpdateEmbedderMeta = Boolean(
            !prevEmbedderRow ||
            (prevEmbedderRow.value !== currentEmbedderId &&
                (currentEmbedderId !== 'lexical:none' || this.embedder.mode === 'lexical')),
        );

        let sidecarNeedsPruneFlush = false;
        if (shouldWipe || modelChanged || deletedRows.length > 0 || pendingUpserts.length > 0 || shouldUpdateEmbedderMeta) {
            const insertPage = this.db.prepare(`
                INSERT INTO pages (
                    page_id, rel_path, file_sha256, title, title_key, entity_type,
                    visibility, lead_summary, rag_enabled, is_constant
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insertAlias = this.db.prepare(`
                INSERT OR IGNORE INTO page_aliases (page_id, alias_key, alias_raw)
                VALUES (?, ?, ?)
            `);
            const insertTag = this.db.prepare(`
                INSERT OR IGNORE INTO page_tags (page_id, tag_key, tag_raw)
                VALUES (?, ?, ?)
            `);
            const insertKnownBy = this.db.prepare(`
                INSERT OR IGNORE INTO page_known_by (page_id, knower_key, knower_raw)
                VALUES (?, ?, ?)
            `);
            const insertSection = this.db.prepare(`
                INSERT INTO sections (
                    section_id, page_id, section_ord, heading_path, context_header,
                    raw_body, token_estimate, embedding_f32
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insertFts = this.db.prepare(`
                INSERT INTO sections_fts (rowid, section_id, title, aliases, heading_path, raw_body)
                VALUES (?, ?, ?, ?, ?, ?)
            `);
            const insertLink = this.db.prepare(`
                INSERT OR IGNORE INTO page_links (
                    from_page_id, to_target_key, to_target_raw, relation_type, source_kind, section_ord
                ) VALUES (?, ?, ?, ?, ?, ?)
            `);

            this.db.exec('BEGIN IMMEDIATE;');
            try {
                if (shouldWipe) {
                    this._wipeAllTables();
                    this._backfillGeneration += 1;
                    this._backfillPromise = null;
                } else if (modelChanged) {
                    this.db.exec('UPDATE sections SET embedding_f32 = NULL;');
                    this._backfillGeneration += 1;
                    this._backfillPromise = null;
                }

                for (const row of deletedRows) {
                    this._deletePageById(row.page_id);
                    removed += 1;
                }

                for (const item of pendingUpserts) {
                    const { parsed, hash, isUpdate, prevPageId } = item;
                    if (prevPageId) {
                        this._deletePageById(prevPageId);
                    }
                    // Also guard against duplicate YAML `id` collisions across renamed files.
                    this._deletePageById(parsed.pageId);

                    insertPage.run(
                        parsed.pageId,
                        parsed.relPath,
                        hash,
                        parsed.title,
                        normalizeLookupKey(parsed.title),
                        parsed.entityType,
                        parsed.visibility === 'secret' ? 'secret' : 'public',
                        parsed.leadSummary,
                        parsed.ragEnabled === false ? 0 : 1,
                        parsed.constant === true ? 1 : 0,
                    );

                    for (const aliasRaw of parsed.aliases) {
                        const aliasKey = normalizeLookupKey(aliasRaw);
                        if (aliasKey) {
                            insertAlias.run(parsed.pageId, aliasKey, aliasRaw);
                        }
                    }

                    for (const tagRaw of parsed.tags) {
                        const tagKey = normalizeTagKey(tagRaw);
                        if (tagKey) {
                            insertTag.run(parsed.pageId, tagKey, tagRaw);
                        }
                    }

                    for (const knowerRaw of parsed.knownBy) {
                        const knowerKey = normalizeKnowerKey(knowerRaw);
                        if (knowerKey) {
                            insertKnownBy.run(parsed.pageId, knowerKey, knowerRaw);
                        }
                    }

                    const aliasesJoined = parsed.aliases.join(' | ');
                    for (const sec of parsed.sections) {
                        const cachedVec = useSidecar && this._embeddingCache
                            ? (this._embeddingCache.get(sectionEmbeddingHash(sec.contextHeader, sec.rawBody)) ?? null)
                            : null;
                        const secRes = insertSection.run(
                            sec.sectionId,
                            parsed.pageId,
                            sec.sectionOrd,
                            sec.headingPath,
                            sec.contextHeader,
                            sec.rawBody,
                            sec.tokenEstimate,
                            cachedVec,
                        );
                        insertFts.run(
                            secRes.lastInsertRowid,
                            sec.sectionId,
                            parsed.title,
                            aliasesJoined,
                            sec.headingPath,
                            sec.rawBody,
                        );
                    }

                    for (const link of parsed.links) {
                        insertLink.run(
                            parsed.pageId,
                            link.targetKey,
                            link.targetRaw,
                            link.relationType,
                            link.sourceKind ?? 'wikilink',
                            Number.isInteger(link.sectionOrd) ? link.sectionOrd : null,
                        );
                    }

                    if (isUpdate) updated += 1;
                    else added += 1;
                }

                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lookup_key_v2', '1');
                if (shouldUpdateEmbedderMeta) {
                    this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedder_id', currentEmbedderId);
                }
                this.db.exec('COMMIT;');
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }

            if (useSidecar && this._embeddingCache && (shouldWipe || deletedRows.length > 0 || updated > 0)) {
                if (shouldWipe) {
                    sidecarNeedsPruneFlush = true;
                }
                const liveHashes = new Set(
                    this.db.prepare('SELECT context_header, raw_body FROM sections').all()
                        .map(r => sectionEmbeddingHash(r.context_header, r.raw_body)),
                );
                for (const hash of [...this._embeddingCache.keys()]) {
                    if (!liveHashes.has(hash)) {
                        this._embeddingCache.delete(hash);
                        sidecarNeedsPruneFlush = true;
                    }
                }
            }
        }

        if (!this._closed && sidecarNeedsPruneFlush && useSidecar && this._embeddingCache) {
            await writeEmbeddingSidecar(this.embeddingCachePath, currentEmbedderId, this._embeddingCache).catch(() => {});
        }

        this._lastStatSignature = preReadStatSig;
        this._lastStatCheckAt = performance.now();

        if (
            this.embedder.mode !== 'lexical'
            && (!isEphemeralDbDriver || waitForEmbeddings)
            && this.db.prepare('SELECT 1 FROM sections WHERE embedding_f32 IS NULL LIMIT 1').get()
        ) {
            const backfill = this._startEmbeddingBackfill({
                deferMs: waitForEmbeddings ? 0 : 50,
            });
            backfill.catch(() => {});
        }

        const stats = this.getStats();
        return {
            ...stats,
            added,
            updated,
            removed,
            unchanged,
            embedderId: currentEmbedderId,
            syncMs: Number((performance.now() - t0).toFixed(2)),
        };
    }

    async _computeVaultStatSignature(relPaths = null) {
        const files = Array.isArray(relPaths) ? relPaths : await walkMarkdownFiles(this.vaultDir);
        const parts = new Array(files.length);
        const STAT_CONCURRENCY = 32;
        for (let offset = 0; offset < files.length; offset += STAT_CONCURRENCY) {
            const slice = files.slice(offset, offset + STAT_CONCURRENCY);
            await Promise.all(slice.map(async (rel, idx) => {
                try {
                    const st = await stat(path.join(this.vaultDir, rel), { bigint: true });
                    const mtimeToken = st.mtimeNs !== undefined ? st.mtimeNs : st.mtimeMs;
                    parts[offset + idx] = `${rel}:${st.size}:${mtimeToken}:${st.ino ?? 0}`;
                } catch {
                    parts[offset + idx] = null;
                }
            }));
        }
        return parts.filter(Boolean).join('|');
    }

    /**
     * Sub-millisecond `(relPath, size, mtimeNs, ino)` freshness check (throttled to 200ms)
     * so external Obsidian atomic-rename saves, newly created subdirectories, WSL2, and
     * Linux container mounts always hot-sync reliably before a query runs.
     */
    async ensureFresh({ throttleMs = 200, requireEmbeddings = true } = {}) {
        if (this._closed) return false;
        let changed = false;
        if (this._syncPromise) {
            await this._syncPromise;
            changed = !this._closed;
        } else if (this._freshPromise) {
            changed = await this._freshPromise;
        } else if (this._lastStatSignature !== null && (performance.now() - this._lastStatCheckAt) < throttleMs) {
            changed = false;
        } else {
            const freshP = (async () => {
                if (this._closed) return false;
                const sig = await this._computeVaultStatSignature();
                this._lastStatCheckAt = performance.now();
                if (this._closed) return false;
                if (sig !== this._lastStatSignature) {
                    await this.syncVault({ waitForEmbeddings: requireEmbeddings });
                    return true;
                }
                return false;
            })().finally(() => {
                if (this._freshPromise === freshP) {
                    this._freshPromise = null;
                }
            });
            this._freshPromise = freshP;
            changed = await freshP;
        }

        if (!this._closed && requireEmbeddings && this.embedder.mode !== 'lexical') {
            if (this._backfillPromise) {
                this._wakeBackfill();
                await this._backfillPromise;
            }
            if (
                !this._closed
                && this.db
                && !this.embedder.fallbackReason
                && this.db.prepare('SELECT 1 FROM sections WHERE embedding_f32 IS NULL LIMIT 1').get()
            ) {
                await this._startEmbeddingBackfill({ deferMs: 0 });
            }
        }
        return changed;
    }

    getIndexingStatus() {
        if (this._closed || !this.db) {
            return {
                pendingSections: 0,
                totalSections: 0,
                indexing: false,
            };
        }
        const row = this.db.prepare(`
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN embedding_f32 IS NULL THEN 1 ELSE 0 END) AS pending
            FROM sections
        `).get();
        const totalSections = Number(row?.total ?? 0) || 0;
        const pendingSections = this.embedder.mode === 'lexical'
            ? 0
            : (Number(row?.pending ?? 0) || 0);
        const indexing = this.embedder.mode !== 'lexical' && Boolean(this._backfillPromise);
        return {
            pendingSections,
            totalSections,
            indexing,
        };
    }

    getStats() {
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        const pageCount = this.db.prepare('SELECT COUNT(*) AS c FROM pages').get().c;
        const sectionCount = this.db.prepare('SELECT COUNT(*) AS c FROM sections').get().c;
        const linkCount = this.db.prepare('SELECT COUNT(*) AS c FROM page_links').get().c;
        return {
            vaultDir: this.vaultDir,
            dbPath: this.dbPath,
            pageCount: Number(pageCount),
            sectionCount: Number(sectionCount),
            linkCount: Number(linkCount),
            embedderMode: this.embedder.mode,
            embedderId: this.embedder.id,
            watcherSyncCount: this._watcherSyncCount,
            ...this.getIndexingStatus(),
        };
    }

    /**
     * Starts a debounced recursive directory watcher for live Obsidian saves.
     */
    startWatcher({ debounceMs = 200, onSync = null } = {}) {
        if (this._closed || this.watcher || !RUNTIME_CAPABILITIES.fsWatch) return;
        try {
            this.watcher = watch(this.vaultDir, { recursive: true }, (_eventType, filename) => {
                if (this._closed) return;
                if (filename) {
                    const norm = String(filename).replace(/\\/g, '/');
                    const segs = norm.split('/').filter(Boolean);
                    if (segs.some(seg => seg.startsWith('.') || IGNORED_DIRS.has(seg))) return;
                    const ext = path.extname(norm).toLowerCase();
                    if (ext && ext !== '.md') return;
                }

                if (this.watchTimer) clearTimeout(this.watchTimer);
                this.watchTimer = setTimeout(async () => {
                    if (this._closed) return;
                    try {
                        const res = await this.syncVault({ waitForEmbeddings: false });
                        if (this._closed) return;
                        this._watcherSyncCount += 1;
                        if (typeof onSync === 'function') onSync(res);
                    } catch (err) {
                        if (!this._closed) {
                            console.error('[VaultRAG] Live sync error:', err);
                        }
                    }
                }, debounceMs);
                this.watchTimer.unref?.();
            });
        } catch (err) {
            console.warn('[VaultRAG] Recursive fs.watch unavailable on this platform:', err.message);
        }
    }

    stopWatcher() {
        if (this.watchTimer) {
            clearTimeout(this.watchTimer);
            this.watchTimer = null;
        }
        if (this.watcher) {
            this.watcher.close();
            this.watcher = null;
        }
    }

    async close() {
        this._closed = true;
        this._backfillGeneration += 1;
        const backfillP = this._backfillPromise;
        this._backfillPromise = null;
        this._wakeBackfill();
        if (this._closeResolvers.size > 0) {
            const resolvers = [...this._closeResolvers];
            this._closeResolvers.clear();
            for (const resolve of resolvers) {
                resolve();
            }
        }
        this.stopWatcher();
        if (this._openPromise) {
            try {
                await this._openPromise;
            } catch {
                // Swallow in-flight open errors during shutdown.
            }
        }
        if (this._syncPromise) {
            try {
                await this._syncPromise;
            } catch {
                // Swallow in-flight sync errors during shutdown.
            }
        }
        if (this._freshPromise) {
            try {
                await this._freshPromise;
            } catch {
                // Swallow in-flight freshness check errors during shutdown.
            }
        }
        if (backfillP) {
            try {
                await backfillP;
            } catch {
                // Swallow in-flight backfill errors during shutdown.
            }
        }
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }

    _assertOpen() {
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    _hydratePagesWithJunctions(pageRows, { filterByPageIds = false } = {}) {
        if (!pageRows || pageRows.length === 0) return [];
        const aliasesByPage = new Map();
        const tagsByPage = new Map();
        const knownByPage = new Map();

        const pushGrouped = (map, pageId, val) => {
            if (!map.has(pageId)) map.set(pageId, []);
            map.get(pageId).push(val);
        };

        if (!filterByPageIds) {
            for (const row of this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
                pushGrouped(aliasesByPage, row.page_id, row.alias_raw);
            }
            for (const row of this.db.prepare('SELECT page_id, tag_raw FROM page_tags ORDER BY rowid ASC').all()) {
                pushGrouped(tagsByPage, row.page_id, row.tag_raw);
            }
            for (const row of this.db.prepare('SELECT page_id, knower_raw FROM page_known_by ORDER BY rowid ASC').all()) {
                pushGrouped(knownByPage, row.page_id, row.knower_raw);
            }
        } else {
            const ids = pageRows.map(r => r.page_id);
            const CHUNK = 400;
            for (let i = 0; i < ids.length; i += CHUNK) {
                const slice = ids.slice(i, i + CHUNK);
                const placeholders = slice.map(() => '?').join(', ');
                for (const row of this.db.prepare(`SELECT page_id, alias_raw FROM page_aliases WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                    pushGrouped(aliasesByPage, row.page_id, row.alias_raw);
                }
                for (const row of this.db.prepare(`SELECT page_id, tag_raw FROM page_tags WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                    pushGrouped(tagsByPage, row.page_id, row.tag_raw);
                }
                for (const row of this.db.prepare(`SELECT page_id, knower_raw FROM page_known_by WHERE page_id IN (${placeholders}) ORDER BY rowid ASC`).all(...slice)) {
                    pushGrouped(knownByPage, row.page_id, row.knower_raw);
                }
            }
        }

        return pageRows.map(row => ({
            pageId: row.page_id,
            relPath: row.rel_path,
            title: row.title,
            titleKey: row.title_key,
            entityType: row.entity_type,
            aliases: aliasesByPage.get(row.page_id) ?? [],
            tags: tagsByPage.get(row.page_id) ?? [],
            visibility: row.visibility,
            knownBy: knownByPage.get(row.page_id) ?? [],
            leadSummary: row.lead_summary,
            ragEnabled: Number(row.rag_enabled ?? 1) !== 0,
            isConstant: Number(row.is_constant ?? 0) !== 0,
        }));
    }

    _hydratePagesByIds(pageIds) {
        if (!Array.isArray(pageIds) || pageIds.length === 0) return [];
        const uniqueIds = [...new Set(pageIds.filter(Boolean))];
        if (uniqueIds.length === 0) return [];
        const pageRows = [];
        const CHUNK = 400;
        for (let i = 0; i < uniqueIds.length; i += CHUNK) {
            const slice = uniqueIds.slice(i, i + CHUNK);
            const placeholders = slice.map(() => '?').join(', ');
            const rows = this.db
                .prepare(`SELECT * FROM pages WHERE page_id IN (${placeholders})`)
                .all(...slice);
            pageRows.push(...rows);
        }
        pageRows.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
        return this._hydratePagesWithJunctions(pageRows, { filterByPageIds: true });
    }

    _readAllPages() {
        this._assertOpen();
        const rows = this.db.prepare('SELECT * FROM pages ORDER BY rel_path ASC').all();
        return this._hydratePagesWithJunctions(rows, { filterByPageIds: false });
    }

    _buildResolveIdentitySql(rawName) {
        const rawStr = String(rawName ?? '').trim();
        const key = normalizeLookupKey(rawStr);
        if (!key) return null;

        let unwrappedRaw = rawStr;
        if (rawStr.startsWith('[[') && rawStr.endsWith(']]') && rawStr.length >= 4) {
            const inner = rawStr.slice(2, -2);
            if (!inner.includes('[[') && !inner.includes(']]')) {
                unwrappedRaw = splitWikilinkTarget(inner).targetRaw;
            }
        }
        const relCandidate = unwrappedRaw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
        const relMdCandidate = relCandidate && !relCandidate.toLowerCase().endsWith('.md')
            ? `${relCandidate}.md`
            : relCandidate;

        return {
            key,
            rawStr,
            relCandidate,
            tiers: [
                {
                    tier: 1,
                    sql: 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.page_id IN (?, ?)',
                    params: [rawStr, key],
                },
                {
                    tier: 2,
                    sql: 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.rel_path IN (?, ?)',
                    params: [relCandidate, relMdCandidate],
                },
                {
                    tier: 3,
                    sql: 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.title_key = ?',
                    params: [key],
                },
                {
                    tier: 4,
                    sql: `
                        SELECT pages.page_id, pages.rel_path, pages.title_key
                        FROM page_aliases
                        CROSS JOIN pages ON pages.page_id = page_aliases.page_id
                        WHERE page_aliases.alias_key = ?
                    `,
                    params: [key],
                },
            ],
            stemSql: key.includes('-')
                ? 'SELECT pages.page_id, pages.rel_path, pages.title_key FROM pages WHERE pages.title_key = ?'
                : null,
            stemParams: key.includes('-') ? [key.replace(/-/g, ' ')] : [],
        };
    }

    _resolveCanonicalIdentityInternal(rawName, { allowAliasTier = true } = {}) {
        this._assertOpen();
        const built = this._buildResolveIdentitySql(rawName);
        if (!built) {
            return {
                keys: new Set(),
                canonicalBridgeKeys: [],
                matchedPageIds: [],
                matchTier: null,
                matchedTitleKeys: [],
                ambiguousMatch: false,
                ambiguousMatchTier: null,
            };
        }
        const { key, rawStr, relCandidate, tiers, stemSql, stemParams } = built;
        const keys = new Set([key]);

        const failClosed = (ambiguousMatchTier = null) => ({
            keys,
            canonicalBridgeKeys: [],
            matchedPageIds: [],
            matchTier: null,
            matchedTitleKeys: [],
            ambiguousMatch: ambiguousMatchTier !== null,
            ambiguousMatchTier,
        });

        const uniqueByPageId = rows => {
            const map = new Map();
            for (const row of rows) map.set(row.page_id, row);
            return map;
        };

        let matchedRow = null;
        let matchTier = null;

        // Tier 1: exact page_id
        const t1 = this.db.prepare(tiers[0].sql).all(...tiers[0].params);
        if (t1.length > 0) {
            const exactRaw = t1.length > 1 ? t1.filter(r => r.page_id === rawStr) : t1;
            const byId = uniqueByPageId(exactRaw.length > 0 ? exactRaw : t1);
            if (byId.size > 1) return failClosed(1);
            matchedRow = [...byId.values()][0];
            matchTier = 1;
        }

        // Tier 2: exact rel_path
        if (!matchedRow) {
            const t2 = this.db.prepare(tiers[1].sql).all(...tiers[1].params);
            if (t2.length > 0) {
                const exactRel = t2.length > 1 ? t2.filter(r => r.rel_path === relCandidate) : t2;
                const byId = uniqueByPageId(exactRel.length > 0 ? exactRel : t2);
                if (byId.size > 1) return failClosed(2);
                matchedRow = [...byId.values()][0];
                matchTier = 2;
            }
        }

        // Tier 3: exact title_key (+ strict hyphenated-stem fallback ONLY when title_key matched 0 rows;
        // fails closed when >1 distinct pages share the exact title_key or stem!)
        if (!matchedRow) {
            const t3 = this.db.prepare(tiers[2].sql).all(...tiers[2].params);
            if (t3.length > 0) {
                const byId = uniqueByPageId(t3);
                if (byId.size > 1) return failClosed(3);
                matchedRow = [...byId.values()][0];
                matchTier = 3;
            } else if (stemSql) {
                // Only allow hyphenated-stem -> spaced-title resolution when the page's actual file stem
                // or page_id matches `key`, preventing cross-character conflation (e.g. `Jean-Paul` vs `Jean Paul`).
                const stemMatches = this.db
                    .prepare(stemSql)
                    .all(...stemParams)
                    .filter(row => normalizeLookupKey(row.rel_path) === key || normalizeLookupKey(row.page_id) === key);
                if (stemMatches.length > 0) {
                    const byId = uniqueByPageId(stemMatches);
                    if (byId.size > 1) return failClosed(3);
                    matchedRow = [...byId.values()][0];
                    matchTier = 3;
                }
            }
        }

        // Tier 4: page_aliases.alias_key (ONLY when Tiers 1-3 matched 0 rows; fails closed when ambiguous >1 page!)
        if (!matchedRow && allowAliasTier) {
            const t4Raw = this.db.prepare(tiers[3].sql).all(...tiers[3].params);
            const t4ById = uniqueByPageId(t4Raw);
            if (t4ById.size === 1) {
                matchedRow = [...t4ById.values()][0];
                matchTier = 4;
            } else if (t4ById.size > 1) {
                return failClosed(4);
            }
        }

        if (!matchedRow) {
            return failClosed(null);
        }

        const matchedPageIds = [matchedRow.page_id];
        const matchedTitleKeys = matchedRow.title_key ? [matchedRow.title_key] : [];
        const pid = matchedRow.page_id;
        keys.add(pid);
        keys.add(pid.toLowerCase());

        const normRelNoExt = normalizeKnowerKey(matchedRow.rel_path);
        if (normRelNoExt) {
            keys.add(normRelNoExt);
        }

        const otherPrimaryStmt = this.db.prepare(
            'SELECT 1 FROM pages WHERE page_id != ? AND (page_id = ? OR title_key = ? OR LOWER(rel_path) IN (?, ?)) LIMIT 1',
        );
        const otherAliasStmt = this.db.prepare(
            'SELECT 1 FROM page_aliases WHERE page_id != ? AND alias_key = ? LIMIT 1',
        );
        const isUnambiguouslyOwnedKey = candKey => {
            if (!candKey) return false;
            if (otherPrimaryStmt.get(pid, candKey, candKey, candKey, `${candKey}.md`)) {
                return false;
            }
            const ownsPrimary =
                pid === candKey ||
                pid.toLowerCase() === candKey ||
                normRelNoExt === candKey ||
                matchedRow.title_key === candKey;
            if (ownsPrimary) return true;
            return !otherAliasStmt.get(pid, candKey);
        };

        if (matchedRow.title_key && isUnambiguouslyOwnedKey(matchedRow.title_key)) {
            keys.add(matchedRow.title_key);
            const relDir = normRelNoExt ? path.posix.dirname(normRelNoExt) : '.';
            if (relDir && relDir !== '.') {
                keys.add(`${relDir}/${matchedRow.title_key}`);
            }
        }
        const idKey = normalizeLookupKey(pid);
        if (idKey && isUnambiguouslyOwnedKey(idKey)) keys.add(idKey);
        const relKey = normalizeLookupKey(matchedRow.rel_path);
        if (relKey && isUnambiguouslyOwnedKey(relKey)) keys.add(relKey);

        const siblingAliases = this.db
            .prepare('SELECT alias_key FROM page_aliases WHERE page_id = ?')
            .all(pid);
        for (const row of siblingAliases) {
            if (row.alias_key && isUnambiguouslyOwnedKey(row.alias_key)) {
                keys.add(row.alias_key);
            }
        }

        const canonicalBridgeKeys = [];
        if (matchedRow.title_key) canonicalBridgeKeys.push(matchedRow.title_key);
        if (matchedRow.page_id && !canonicalBridgeKeys.includes(matchedRow.page_id)) {
            canonicalBridgeKeys.push(matchedRow.page_id);
        }

        return {
            keys,
            canonicalBridgeKeys,
            matchedPageIds,
            matchTier,
            matchedTitleKeys,
            ambiguousMatch: false,
            ambiguousMatchTier: null,
        };
    }

    /**
     * Strict 4-tier precedence identity resolution on a single ObsidianVaultIndex:
     *   Tier 1: `pages.page_id`
     *   Tier 2: `pages.rel_path`
     *   Tier 3: `pages.title_key` (+ strict hyphenated-stem fallback when `rel_path`/`page_id` matches `key`)
     *   Tier 4: `page_aliases.alias_key` ONLY when Tiers 1-3 matched 0 rows; fails closed when >1 distinct pages match.
     */
    resolveCanonicalIdentitySql(rawName) {
        const { keys, canonicalBridgeKeys, matchedPageIds } = this._resolveCanonicalIdentityInternal(rawName);
        return { keys, canonicalBridgeKeys, matchedPageIds };
    }

    /**
     * Resolves a raw entity/character name against indexed `pages(page_id, title_key, rel_path)`
     * and `page_aliases(alias_key)`, returning all equivalent canonical identity keys.
     */
    resolveIdentityKeysSql(rawName) {
        return this.resolveCanonicalIdentitySql(rawName).keys;
    }

    _buildAllowedPageIdsSql({
        characterMode = 'character',
        activeIdentityKeys = [],
        requiredTags = [],
        excludedTags = [],
        entityTypes = [],
        disabledRelPaths = [],
    } = {}) {
        const clauses = ['pages.rag_enabled = 1'];
        const params = [];

        if (characterMode !== 'world_narrator') {
            const knowerKeys = normalizeIdentityKeyList(activeIdentityKeys);
            if (knowerKeys.length > 0) {
                clauses.push(
                    "(pages.visibility != 'secret' OR EXISTS (SELECT 1 FROM page_known_by WHERE page_known_by.page_id = pages.page_id AND page_known_by.knower_key IN (SELECT value FROM json_each(?))))",
                );
                params.push(JSON.stringify(knowerKeys));
            } else {
                clauses.push("pages.visibility != 'secret'");
            }
        }

        const normRequiredTags = normalizeTagFilterList(requiredTags);
        if (normRequiredTags.length > 0) {
            clauses.push(
                'EXISTS (SELECT 1 FROM page_tags WHERE page_tags.page_id = pages.page_id AND page_tags.tag_key IN (SELECT value FROM json_each(?)))',
            );
            params.push(JSON.stringify(normRequiredTags));
        }

        const normExcludedTags = normalizeTagFilterList(excludedTags);
        if (normExcludedTags.length > 0) {
            clauses.push(
                'NOT EXISTS (SELECT 1 FROM page_tags WHERE page_tags.page_id = pages.page_id AND page_tags.tag_key IN (SELECT value FROM json_each(?)))',
            );
            params.push(JSON.stringify(normExcludedTags));
        }

        const normEntityTypes = normalizeEntityTypeFilterList(entityTypes);
        if (normEntityTypes.length > 0) {
            clauses.push('pages.entity_type IN (SELECT value FROM json_each(?))');
            params.push(JSON.stringify(normEntityTypes));
        }

        const disabledList = [...normalizeRelPathSet(disabledRelPaths)];
        if (disabledList.length > 0) {
            clauses.push('pages.rel_path NOT IN (SELECT value FROM json_each(?))');
            params.push(JSON.stringify(disabledList));
        }

        const sql = `SELECT pages.page_id FROM pages WHERE ${clauses.join(' AND ')} ORDER BY pages.rel_path ASC`;
        return { sql, params };
    }

    /**
     * Single parameterized O(log N) SQL query returning allowed `page_id`s via indexed
     * `EXISTS(...)` / `NOT EXISTS(...)` predicates on 4NF junction tables.
     */
    queryAllowedPageIdsSql({
        characterMode = 'character',
        activeIdentityKeys = [],
        requiredTags = [],
        excludedTags = [],
        entityTypes = [],
        disabledRelPaths = [],
    } = {}) {
        this._assertOpen();
        const { sql, params } = this._buildAllowedPageIdsSql({
            characterMode,
            activeIdentityKeys,
            requiredTags,
            excludedTags,
            entityTypes,
            disabledRelPaths,
        });
        return this.db.prepare(sql).all(...params).map(r => r.page_id);
    }

    _buildPagesByTagSql(tag, { includeDisabled = false, disabledRelPaths = null } = {}) {
        const tagKey = normalizeTagKey(tag);
        if (!tagKey) return null;
        const clauses = ['page_tags.tag_key = ?'];
        const params = [tagKey];
        if (!includeDisabled) {
            clauses.push('pages.rag_enabled = 1');
        }
        const disabledList = [...normalizeRelPathSet(disabledRelPaths)];
        if (disabledList.length > 0) {
            clauses.push('pages.rel_path NOT IN (SELECT value FROM json_each(?))');
            params.push(JSON.stringify(disabledList));
        }
        return {
            sql: `
                SELECT pages.page_id
                FROM page_tags
                CROSS JOIN pages ON pages.page_id = page_tags.page_id
                WHERE ${clauses.join(' AND ')}
                ORDER BY pages.rel_path ASC
            `,
            params,
        };
    }

    /**
     * Indexed O(log N) lookup of hydrated pages carrying a given `#tag`.
     */
    queryPagesByTag(tag, { includeDisabled = false, disabledRelPaths = null } = {}) {
        this._assertOpen();
        const built = this._buildPagesByTagSql(tag, { includeDisabled, disabledRelPaths });
        if (!built) return [];
        const rows = this.db.prepare(built.sql).all(...built.params);
        return this._hydratePagesByIds(rows.map(r => r.page_id));
    }

    _buildPagesByAliasSql(alias) {
        const aliasKey = normalizeLookupKey(alias);
        if (!aliasKey) return null;
        return {
            sql: `
                SELECT pages.page_id
                FROM page_aliases
                CROSS JOIN pages ON pages.page_id = page_aliases.page_id
                WHERE page_aliases.alias_key = ?
                ORDER BY pages.rel_path ASC
            `,
            params: [aliasKey],
        };
    }

    /**
     * Indexed O(log N) lookup of hydrated pages matching an alias.
     */
    queryPagesByAlias(alias) {
        this._assertOpen();
        const built = this._buildPagesByAliasSql(alias);
        if (!built) return [];
        const rows = this.db.prepare(built.sql).all(...built.params);
        return this._hydratePagesByIds(rows.map(r => r.page_id));
    }

    _buildPagesKnownBySql(knowerKeys) {
        const normKeys = normalizeIdentityKeyList(knowerKeys);
        if (normKeys.length === 0) return null;
        return {
            sql: `
                SELECT DISTINCT pages.page_id
                FROM page_known_by
                CROSS JOIN pages ON pages.page_id = page_known_by.page_id
                WHERE page_known_by.knower_key IN (SELECT value FROM json_each(?))
                ORDER BY pages.rel_path ASC
            `,
            params: [JSON.stringify(normKeys)],
        };
    }

    /**
     * Indexed O(log N) lookup of hydrated pages known by any of `knowerKeys`.
     */
    queryPagesKnownBy(knowerKeys) {
        this._assertOpen();
        const built = this._buildPagesKnownBySql(knowerKeys);
        if (!built) return [];
        const rows = this.db.prepare(built.sql).all(...built.params);
        return this._hydratePagesByIds(rows.map(r => r.page_id));
    }

    _buildTypedLinksSql({
        fromPageId = null,
        toTargetKey = null,
        relationType = null,
        sourceKind = null,
        limit = 100,
    } = {}) {
        const clauses = [];
        const params = [];

        if (fromPageId !== null && fromPageId !== undefined && String(fromPageId).trim() !== '') {
            clauses.push('from_page_id = ?');
            params.push(String(fromPageId).trim());
        }
        if (toTargetKey !== null && toTargetKey !== undefined && String(toTargetKey).trim() !== '') {
            const normTarget = normalizeLookupKey(toTargetKey);
            if (!normTarget) return null;
            clauses.push('to_target_key = ?');
            params.push(normTarget);
        }
        if (relationType !== null && relationType !== undefined && String(relationType).trim() !== '') {
            const rawRel = String(relationType).trim();
            if (!/[\p{L}\p{N}]/u.test(rawRel)) return null;
            clauses.push('relation_type = ?');
            params.push(normalizePredicate(rawRel));
        }
        if (sourceKind !== null && sourceKind !== undefined && String(sourceKind).trim() !== '') {
            clauses.push('source_kind = ?');
            params.push(String(sourceKind).trim());
        }

        const parsedLimit = Number(limit);
        const safeLimit = Number.isFinite(parsedLimit) && parsedLimit >= 1
            ? Math.min(1000, Math.floor(parsedLimit))
            : 100;
        params.push(safeLimit);

        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        return {
            sql: `
                SELECT from_page_id, to_target_key, to_target_raw, relation_type, source_kind, section_ord
                FROM page_links
                ${whereSql}
                ORDER BY from_page_id ASC, COALESCE(section_ord, -1) ASC, relation_type ASC, to_target_key ASC
                LIMIT ?
            `,
            params,
        };
    }

    /**
     * Indexed lookup over typed links (`page_links`) filtering by source, target, predicate, and/or sourceKind.
     */
    queryTypedLinks({
        fromPageId = null,
        toTargetKey = null,
        relationType = null,
        sourceKind = null,
        limit = 100,
    } = {}) {
        this._assertOpen();
        const built = this._buildTypedLinksSql({
            fromPageId,
            toTargetKey,
            relationType,
            sourceKind,
            limit,
        });
        if (!built) return [];
        const rows = this.db.prepare(built.sql).all(...built.params);

        return rows.map(row => ({
            fromPageId: row.from_page_id,
            toTargetKey: row.to_target_key,
            toTargetRaw: row.to_target_raw,
            relationType: row.relation_type,
            sourceKind: row.source_kind ?? 'wikilink',
            sectionOrd: row.section_ord === null || row.section_ord === undefined ? null : Number(row.section_ord),
        }));
    }

    /**
     * Batch-hydrates all pages + section token totals + 4NF aliases/tags/known_by in 4 O(N) queries
     * (zero N+1 queries, zero `*_json` columns).
     */
    listPagesWithSummary() {
        this._assertOpen();
        const pageRows = this.db.prepare(`
            SELECT
                p.page_id,
                p.rel_path,
                p.title,
                p.title_key,
                p.entity_type,
                p.visibility,
                p.lead_summary,
                p.rag_enabled,
                p.is_constant,
                COALESCE(SUM(s.token_estimate), 0) AS token_estimate
            FROM pages p
            LEFT JOIN sections s ON s.page_id = p.page_id
            GROUP BY p.page_id
            ORDER BY p.rel_path ASC
        `).all();

        const aliasesByPage = new Map();
        const tagsByPage = new Map();
        const knownByPage = new Map();

        const pushGrouped = (map, pageId, val) => {
            if (!map.has(pageId)) map.set(pageId, []);
            map.get(pageId).push(val);
        };

        for (const row of this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
            pushGrouped(aliasesByPage, row.page_id, row.alias_raw);
        }
        for (const row of this.db.prepare('SELECT page_id, tag_raw FROM page_tags ORDER BY rowid ASC').all()) {
            pushGrouped(tagsByPage, row.page_id, row.tag_raw);
        }
        for (const row of this.db.prepare('SELECT page_id, knower_raw FROM page_known_by ORDER BY rowid ASC').all()) {
            pushGrouped(knownByPage, row.page_id, row.knower_raw);
        }

        return pageRows.map(row => ({
            page_id: row.page_id,
            rel_path: row.rel_path,
            title: row.title,
            title_key: row.title_key,
            entity_type: row.entity_type,
            visibility: row.visibility,
            lead_summary: row.lead_summary,
            rag_enabled: Number(row.rag_enabled ?? 1),
            is_constant: Number(row.is_constant ?? 0),
            token_estimate: Math.max(0, Number(row.token_estimate ?? 0) || 0),
            aliases: aliasesByPage.get(row.page_id) ?? [],
            tags: tagsByPage.get(row.page_id) ?? [],
            knownBy: knownByPage.get(row.page_id) ?? [],
        }));
    }

    /**
     * Builds lookup maps for resolving titles, aliases, and page_ids -> canonical `page` objects,
     * and applies `rag_enabled`, `disabledRelPaths`, optional `tags`/`excludeTags`/`entityTypes`,
     * and static `visibility: secret` / `known_by` filters via indexed SQL `EXISTS(...)`.
     */
    _loadPagesAndVisibility({
        activeCharacter = '',
        characterMode = 'character',
        latestTurnText = '',
        queryText = '',
        knowerContextText = undefined,
        disabledRelPaths = null,
        tags = null,
        excludeTags = null,
        entityTypes = null,
    }) {
        const allPages = this._readAllPages();
        const { byId: allById } = buildPageLookupMaps(allPages);

        // Resolve activeCharacter strictly via 4-tier precedence SQL (fail-closed on ambiguous aliases).
        const activeIdentity = this.resolveCanonicalIdentitySql(activeCharacter);
        const activeIdentityKeys = activeIdentity.keys;
        const activeCharPageId = activeIdentity.matchedPageIds.length === 1
            ? activeIdentity.matchedPageIds[0]
            : null;

        // Pre-filter via O(log N) SQL EXISTS(...) on 4NF junction tables.
        const sqlAllowedIds = new Set(this.queryAllowedPageIdsSql({
            characterMode,
            activeIdentityKeys,
            requiredTags: tags,
            excludedTags: excludeTags,
            entityTypes,
            disabledRelPaths,
        }));

        // In world_narrator mode, evaluate knower presence ONLY against `knowerContextText` (when
        // explicitly provided as a string, even '') or `latestTurnText` (never `priorContextText`).
        const rawKnowerText = typeof knowerContextText === 'string'
            ? knowerContextText
            : String(latestTurnText || queryText || '');
        const rawLatestNorm = rawKnowerText
            .normalize('NFC')
            .replace(/[’']/g, "'");

        const allowedPageIds = new Set();
        const allowedPages = [];
        const allowedById = new Map();
        const singleTierPageEntries = characterMode === 'world_narrator'
            ? allPages.map(p => ({ tierIdx: 0, page: p }))
            : null;

        for (const page of allPages) {
            if (!sqlAllowedIds.has(page.pageId)) continue;
            let allowed = true;
            if (page.visibility === 'secret' && characterMode === 'world_narrator') {
                // Expand `knownBy` entries via strict precedence (fail-closed on ambiguous aliases
                // and excluding aliases/auto-stems claimed by any distinct entity in the vault).
                const knowerTerms = [];
                for (const rawKnower of page.knownBy) {
                    const k = normalizeLookupKey(rawKnower);
                    if (!k) continue;
                    knowerTerms.push(rawKnower);
                    const knowerIdRes = this.resolveCanonicalIdentitySql(rawKnower);
                    if (knowerIdRes.matchedPageIds.length === 1) {
                        const knowerPage = allById.get(knowerIdRes.matchedPageIds[0]);
                        if (knowerPage) {
                            knowerTerms.push(
                                ..._collectUnambiguousKnowerTermsForPage(knowerPage, 0, singleTierPageEntries),
                            );
                        }
                    }
                }
                allowed = isKnowerTermInLatest(knowerTerms, rawLatestNorm);
            }

            if (allowed) {
                allowedPageIds.add(page.pageId);
                allowedPages.push(page);
                allowedById.set(page.pageId, page);
            }
        }

        const { byLookupKey: allowedByLookupKey } = buildPageLookupMaps(allowedPages);

        return {
            allowedPages,
            allowedPageIds,
            allowedById,
            allowedByLookupKey,
            activeCharPageId,
        };
    }

    /**
     * Runs `<15ms` passive 4-Signal Hybrid Retrieval over the vault.
     */
    async queryVault({
        queryText,
        latestTurnText = '',
        priorContextText = '',
        activeCharacter = '',
        characterMode = 'character',
        knowerContextText = undefined,
        includeConstant = true,
        tokenBudget = 800,
        maxPrimarySections = 5,
        expandHops = 1,
        rrfK = 60,
        disabledRelPaths = null,
        pinnedRelPaths = null,
        unpinnedRelPaths = null,
        tags = null,
        excludeTags = null,
        entityTypes = null,
        enableWorldDirector = false,
        excludeDirectorPageIds = [],
        requireEmbeddings = !isEphemeralDbDriver,
    }) {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        await this.open();
        await this.ensureFresh({ requireEmbeddings });
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        const t0 = performance.now();

        const safeBudget = Number.isFinite(Number(tokenBudget)) && Number(tokenBudget) >= 40
            ? Math.floor(Number(tokenBudget))
            : 800;
        const safeMaxPrimary = Number.isFinite(Number(maxPrimarySections)) && Number(maxPrimarySections) >= 1
            ? Math.floor(Number(maxPrimarySections))
            : 5;
        const safeExpandHops = Number.isFinite(Number(expandHops)) && Number(expandHops) > 0
            ? Math.floor(Number(expandHops))
            : 0;
        const safeRrfK = Number.isFinite(Number(rrfK)) && Number(rrfK) > 0
            ? Number(rrfK)
            : 60;

        const trimmedLatest = String(latestTurnText ?? '').normalize('NFC').trim();
        const rawLatest = trimmedLatest || String(queryText ?? '').normalize('NFC').trim();
        const rawPrior = trimmedLatest ? String(priorContextText ?? '').normalize('NFC').trim() : '';
        if (!rawLatest) {
            return {
                injectedPrompt: '',
                hits: [],
                neighborSummaries: [],
                tokenEstimate: 0,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                latencyMs: 0,
                gatedOut: true,
                directorHook: null,
                telemetry: {
                    topBm25: 0,
                    topCosine: 0,
                    gazetteerHits: 0,
                    effectiveEmbedderMode: this.embedder.mode,
                    embedderFallbackReason: this.embedder.fallbackReason ?? null,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    directorHook: null,
                },
            };
        }

        // Turn-1 Greeting Contamination Guard:
        // Keep `rawLatest` as the primary unpolluted query unless `rawLatest` is a short cross-turn
        // pronoun follow-up ("Tell me more about that", "Who commands them?") lacking standalone lore terms.
        const latestFtsTokens = buildSafeFts5Query(rawLatest);
        const ftsTermCount = latestFtsTokens ? latestFtsTokens.split(' OR ').length : 0;
        const needsPriorContext = Boolean(
            rawPrior &&
            rawLatest.length <= 110 &&
            ftsTermCount <= 2 &&
            CROSS_TURN_FOLLOWUP_RE.test(rawLatest),
        );

        const cleanQuery = needsPriorContext
            ? `${rawPrior.slice(-260)}\n${rawLatest}`
            : rawLatest;

        const {
            allowedPages,
            allowedPageIds,
            allowedById,
            allowedByLookupKey,
            activeCharPageId,
        } = this._loadPagesAndVisibility({
            activeCharacter,
            characterMode,
            latestTurnText: rawLatest,
            knowerContextText,
            disabledRelPaths,
            tags,
            excludeTags,
            entityTypes,
        });

        if (allowedPages.length === 0) {
            return {
                injectedPrompt: '',
                hits: [],
                neighborSummaries: [],
                tokenEstimate: 0,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                gatedOut: true,
                directorHook: null,
                telemetry: {
                    topBm25: 0,
                    topCosine: 0,
                    gazetteerHits: 0,
                    effectiveEmbedderMode: this.embedder.mode,
                    embedderFallbackReason: this.embedder.fallbackReason ?? null,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    directorHook: null,
                },
            };
        }

        const allSections = this.db
            .prepare('SELECT section_id, page_id, section_ord, heading_path, context_header, raw_body, token_estimate, embedding_f32 FROM sections')
            .all()
            .filter(sec => allowedPageIds.has(sec.page_id));

        const sectionsById = new Map(allSections.map(s => [s.section_id, s]));
        const sectionsByPage = new Map();
        for (const sec of allSections) {
            if (!sectionsByPage.has(sec.page_id)) sectionsByPage.set(sec.page_id, []);
            sectionsByPage.get(sec.page_id).push(sec);
        }

        const totalAllowedPages = allowedPages.length;
        const totalAllowedSections = allSections.length;
        const isSmallCorpus = totalAllowedSections > 0 && totalAllowedSections < 8;

        const renderPrompt = (hitsList, neighborsList = [], directorBlock = '') =>
            renderFormattedPrompt(hitsList, neighborsList, h => h.page.pageId, directorBlock);

        const mapHit = h => ({
            sectionId: h.section.section_id,
            pageId: h.page.pageId,
            title: h.page.title,
            headingPath: h.section.heading_path,
            isConstant: Boolean(h.isConstant),
            rrfScore: Number(h.rrfScore.toFixed(5)),
            rAlias: h.rAlias,
            rFts: h.rFts,
            rDense: h.rDense,
            bm25: Number(h.bm25.toFixed(3)),
            cosine: Number(h.cosine.toFixed(4)),
        });

        // Collect active constant/pinned pages & all their sections in canonical document order (`section_ord ASC`),
        // unless `includeConstant === false` (agentic search mode).
        const constantPageIds = new Set();
        let activeConstantPages = [];
        const pinnedHits = [];
        let pinnedCount = 0;
        if (includeConstant !== false) {
            const pinnedSet = normalizeRelPathSet(pinnedRelPaths);
            const unpinnedSet = normalizeRelPathSet(unpinnedRelPaths);
            activeConstantPages = allowedPages
                .filter(page => pinnedSet.has(page.relPath) || (page.isConstant && !unpinnedSet.has(page.relPath)))
                .sort((a, b) => a.relPath.localeCompare(b.relPath));

            for (const page of activeConstantPages) {
                constantPageIds.add(page.pageId);
                const pageSecs = (sectionsByPage.get(page.pageId) ?? [])
                    .slice()
                    .sort((a, b) => a.section_ord - b.section_ord);
                if (pageSecs.length === 0) continue;
                pinnedCount += 1;
                for (const sec of pageSecs) {
                    pinnedHits.push({
                        section: sec,
                        page,
                        isConstant: true,
                        rrfScore: 0,
                        rAlias: null,
                        rFts: null,
                        rDense: null,
                        bm25: 0,
                        cosine: 0,
                    });
                }
            }
        }
        const pinnedTokenEstimate = pinnedHits.length > 0
            ? estimateTokens(renderPrompt(pinnedHits, []))
            : 0;

        // Precompute section structural quality, entity-anchor checker & allowed-graph in-degree
        const normalizedQuery = cleanQuery.normalize('NFC').replace(/[’']/g, "'");
        const sectionQualityById = new Map();
        for (const sec of allSections) {
            sectionQualityById.set(sec.section_id, analyzeSectionBody(sec.raw_body));
        }
        const isEntityAnchoredForSection = createEntityAnchorChecker(normalizedQuery, {
            totalAllowedPages,
            totalAllowedSections,
        });
        const inDegreeByPage = new Map();
        let maxInDegree = 0;
        if (totalAllowedPages > 6) {
            const seenInPairs = new Set();
            for (const row of this.db.prepare('SELECT from_page_id, to_target_key FROM page_links').all()) {
                if (!allowedById.has(row.from_page_id)) continue;
                const targetPage = allowedByLookupKey.get(row.to_target_key);
                if (!targetPage || targetPage.pageId === row.from_page_id) continue;
                const pairKey = `${row.from_page_id}\0${targetPage.pageId}`;
                if (seenInPairs.has(pairKey)) continue;
                seenInPairs.add(pairKey);
                const next = (inDegreeByPage.get(targetPage.pageId) ?? 0) + 1;
                inDegreeByPage.set(targetPage.pageId, next);
                if (next > maxInDegree) maxInDegree = next;
            }
        }

        // --- Signal B: SQLite FTS5 Sparse BM25 ---
        const {
            expressions: ftsExpressions,
            individualTerms: ftsIndividualTerms,
            contentExpressions,
            contentTerms,
        } = extractSearchTerms(cleanQuery);
        const ftsQuery = ftsExpressions.join(' OR ');
        const ftsRankBySection = new Map();
        const ftsScoreBySection = new Map();
        const contentBm25BySection = new Map();
        let topBm25 = 0;
        let topContentBm25 = 0;
        let topSectionContentMatchedTerms = 0;

        if (ftsQuery) {
            const ftsRows = this.db.prepare(`
                SELECT section_id, (-bm25(sections_fts, 6.0, 5.0, 2.5, 1.0)) AS score
                FROM sections_fts
                WHERE sections_fts MATCH ?
                ORDER BY score DESC
                LIMIT 40
            `).all(ftsQuery);

            let smallCorpusData = null;
            const ensureSmallCorpusData = () => {
                if (smallCorpusData) return smallCorpusData;
                const entryBySecId = new Map();
                const corpusEntries = [];
                let totalBodyLen = 0;
                for (const s of allSections) {
                    const p = allowedById.get(s.page_id);
                    const entry = buildSectionTokenEntry(p, s);
                    entryBySecId.set(s.section_id, entry);
                    corpusEntries.push(entry);
                    totalBodyLen += entry.bodyTokens.length;
                }
                const avgBodyLen = Math.max(1, totalBodyLen / Math.max(1, corpusEntries.length));
                const activeTerms = filterActiveTerms(ftsIndividualTerms, { isSmallCorpus: true });
                smallCorpusData = { entryBySecId, corpusEntries, avgBodyLen, activeTerms };
                return smallCorpusData;
            };

            const scoredFtsRows = [];
            for (const row of ftsRows) {
                const sec = sectionsById.get(row.section_id);
                if (!sec) continue;
                const secQuality = sectionQualityById.get(row.section_id);
                const pageSecCount = (sectionsByPage.get(sec.page_id) ?? []).length;
                if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
                let s = Number(row.score) || 0;
                if (isSmallCorpus) {
                    // On small corpora (`< 8` sections), evaluate positive-IDF BM25+ smoothing for ALL rows
                    // so chitchat-only hits in `N = 3..7` are eliminated cleanly without a `0.5` score cliff.
                    const data = ensureSmallCorpusData();
                    const candidateEntry = data.entryBySecId.get(row.section_id);
                    s = computeSmallVaultBm25Plus({
                        activeTerms: data.activeTerms,
                        candidateEntry,
                        corpusEntries: data.corpusEntries,
                        avgBodyLen: data.avgBodyLen,
                    });
                    if (s <= 0) continue;
                } else if (s < 0.5) {
                    // Discard SQLite FTS5 epsilon-IDF noise (`~1e-6` when term DF >= 50%) on normal/large corpora.
                    continue;
                }
                scoredFtsRows.push({ sectionId: row.section_id, sec, score: s });
            }

            let contentScoreBySection = null;
            if (scoredFtsRows.length > 0 && contentExpressions.length > 0 && contentExpressions.length < ftsExpressions.length) {
                const contentFtsQuery = contentExpressions.join(' OR ');
                const contentRows = this.db.prepare(`
                    SELECT section_id, (-bm25(sections_fts, 6.0, 5.0, 2.5, 1.0)) AS score
                    FROM sections_fts
                    WHERE sections_fts MATCH ?
                `).all(contentFtsQuery);
                contentScoreBySection = new Map();
                for (const r of contentRows) {
                    const cs = Number(r.score) || 0;
                    if (isSmallCorpus || cs >= 0.5) {
                        contentScoreBySection.set(r.section_id, cs);
                    }
                }
            }

            scoredFtsRows.sort((a, b) => (b.score - a.score) || (a.sec.section_ord - b.sec.section_ord));
            let rank = 1;
            for (const item of scoredFtsRows) {
                const { sectionId, sec, score: s } = item;
                if (s > topBm25) topBm25 = s;
                ftsScoreBySection.set(sectionId, s);
                ftsRankBySection.set(sectionId, rank++);

                let secContentBm25 = 0;
                if (contentExpressions.length === 0) {
                    secContentBm25 = 0;
                } else if (contentExpressions.length === ftsExpressions.length) {
                    secContentBm25 = s;
                } else if (isSmallCorpus) {
                    secContentBm25 = contentScoreBySection?.has(sectionId) ? s : 0;
                } else {
                    secContentBm25 = contentScoreBySection?.get(sectionId) ?? 0;
                }

                if (secContentBm25 > 0) {
                    contentBm25BySection.set(sectionId, secContentBm25);
                    if (secContentBm25 > topContentBm25) topContentBm25 = secContentBm25;

                    const page = allowedById.get(sec.page_id);
                    const tokenEntry = smallCorpusData?.entryBySecId.get(sectionId) ?? null;
                    const contentMatchedTerms = Math.max(1, countTermMatches(contentTerms, page, sec, {
                        isSmallCorpus: true,
                        tokenEntry,
                    }));
                    if (contentMatchedTerms > topSectionContentMatchedTerms) {
                        topSectionContentMatchedTerms = contentMatchedTerms;
                    }
                }
            }
        }

        // --- Signal C: CPU ONNX Dense Cosine ---
        const denseRankBySection = new Map();
        const denseScoreBySection = new Map();
        const rawDenseScoreBySection = new Map();
        let topCosine = 0;
        const hasAnyEmbeddedSection = allSections.some(sec => Boolean(sec.embedding_f32));
        const queryVec = (this.embedder.mode !== 'lexical' && hasAnyEmbeddedSection)
            ? await this.embedder.embedText(cleanQuery)
            : null;
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }

        const effectiveEmbedderMode = (this.embedder.mode !== 'lexical' && !queryVec)
            ? 'lexical'
            : this.embedder.mode;
        const embedderFallbackReason = (this.embedder.mode !== 'lexical' && !queryVec)
            ? (this.embedder.fallbackReason ?? (hasAnyEmbeddedSection ? 'Embedding unavailable; fell back to lexical mode.' : 'Embeddings pending sync; using lexical search.'))
            : (this.embedder.fallbackReason ?? null);

        if (queryVec) {
            const scoredDense = [];
            for (const sec of allSections) {
                if (!sec.embedding_f32) continue;
                const secQuality = sectionQualityById.get(sec.section_id);
                const pageSecCount = (sectionsByPage.get(sec.page_id) ?? []).length;
                if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
                const secVec = bufferToFloat32(sec.embedding_f32);
                if (!secVec) continue;
                let cos = cosineDotNormalized(queryVec, secVec);
                const page = allowedById.get(sec.page_id);
                if (
                    page &&
                    isDialogueTranscriptSubSection(sec, secQuality, { totalAllowedPages, totalAllowedSections }) &&
                    !isEntityAnchoredForSection(page.pageId, page, sec)
                ) {
                    cos *= computeDialogueDenseCosineMultiplier(secQuality);
                }
                rawDenseScoreBySection.set(sec.section_id, cos);
                if (cos > topCosine) topCosine = cos;
                if (cos >= 0.26) {
                    scoredDense.push({ sectionId: sec.section_id, cos });
                }
            }
            scoredDense.sort((a, b) => b.cos - a.cos);
            scoredDense.slice(0, 40).forEach((item, idx) => {
                denseScoreBySection.set(item.sectionId, item.cos);
                denseRankBySection.set(item.sectionId, idx + 1);
            });
        }

        // --- Signal A: Title, Alias & Meaningful Heading Gazetteer Match (Section-Aware) ---
        const usePageDfDamping = totalAllowedPages > 6;
        const useHeadingDfDamping = totalAllowedPages > 6 || totalAllowedSections >= 20;
        const getTermDf = createFilteredDfCounter(
            allowedPages,
            p => p.pageId,
            p => p,
            sectionsByPage,
            s => s,
        );
        const gazetteerMatchedPages = [];

        for (const page of allowedPages) {
            const candidates = [page.title, ...page.aliases]
                .map(s => String(s ?? '').normalize('NFC').trim().replace(/[’']/g, "'"))
                .filter(s => (CJK_SCRIPT_RE.test(s) ? s.length >= 2 : s.length >= 3))
                .sort((a, b) => b.length - a.length);

            let bestMatch = null;
            for (const term of candidates) {
                if (!matchesGazetteerTerm(term, normalizedQuery)) continue;
                const dfInfo = usePageDfDamping ? getTermDf(term) : { pageDf: 0, pageDfRatio: 0 };
                const damping = usePageDfDamping
                    ? computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 })
                    : 1.0;
                const cand = {
                    matchLen: term.length,
                    damping,
                    dfRatio: dfInfo.pageDfRatio,
                };
                if (
                    !bestMatch ||
                    cand.damping > bestMatch.damping + 1e-6 ||
                    (Math.abs(cand.damping - bestMatch.damping) <= 1e-6 && cand.dfRatio < bestMatch.dfRatio - 1e-6) ||
                    (Math.abs(cand.damping - bestMatch.damping) <= 1e-6 && Math.abs(cand.dfRatio - bestMatch.dfRatio) <= 1e-6 && cand.matchLen > bestMatch.matchLen)
                ) {
                    bestMatch = cand;
                }
                if (!usePageDfDamping) break;
            }
            if (bestMatch) {
                gazetteerMatchedPages.push({
                    page,
                    matchLen: bestMatch.matchLen,
                    damping: bestMatch.damping,
                    dfRatio: bestMatch.dfRatio,
                });
            }
        }
        gazetteerMatchedPages.sort((a, b) =>
            (Math.abs(b.damping - a.damping) > 1e-6 ? b.damping - a.damping : 0) ||
            (Math.abs(a.dfRatio - b.dfRatio) > 1e-6 ? a.dfRatio - b.dfRatio : 0) ||
            (b.matchLen - a.matchLen) ||
            a.page.pageId.localeCompare(b.page.pageId),
        );

        // Map page-level Gazetteer matches onto the single best anchor section of that page
        // (suppressing redundant Overview secondary boost when a specific sub-section won rAlias,
        // and discounting `activeCharPageId` self-bios in 1-on-1 character mode).
        const aliasBoostBySection = new Map();
        const aliasRankBySection = new Map();
        let pageRank = 1;
        for (const { page, damping } of gazetteerMatchedPages) {
            const currentRank = pageRank++;
            const isSelfCard = characterMode === 'character' && activeCharPageId && page.pageId === activeCharPageId;
            const selfMult = (isSelfCard ? 0.45 : 1.0) * damping;

            const pageSecs = (sectionsByPage.get(page.pageId) ?? []).slice();
            const pageSecCount = pageSecs.length;
            pageSecs.sort((a, b) => {
                const navA = isLowValueSubSectionStub(a, sectionQualityById.get(a.section_id), pageSecCount) ? 1 : 0;
                const navB = isLowValueSubSectionStub(b, sectionQualityById.get(b.section_id), pageSecCount) ? 1 : 0;
                if (navA !== navB) return navA - navB;
                const scoreA = (ftsScoreBySection.get(a.section_id) ?? 0) + (denseScoreBySection.get(a.section_id) ?? 0) * 10;
                const scoreB = (ftsScoreBySection.get(b.section_id) ?? 0) + (denseScoreBySection.get(b.section_id) ?? 0) * 10;
                if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
                return a.section_ord - b.section_ord;
            });

            if (pageSecs[0]) {
                const sec0NavMult = isLowValueSubSectionStub(pageSecs[0], sectionQualityById.get(pageSecs[0].section_id), pageSecCount) ? 0.35 : 1.0;
                aliasRankBySection.set(pageSecs[0].section_id, currentRank);
                aliasBoostBySection.set(pageSecs[0].section_id, (1.45 * selfMult * sec0NavMult) / (safeRrfK + currentRank));
            }
            if (!isSelfCard && pageSecs[1] && !isLowValueSubSectionStub(pageSecs[1], sectionQualityById.get(pageSecs[1].section_id), pageSecCount) && (pageSecs[1].token_estimate ?? 0) >= 22) {
                const sec2Id = pageSecs[1].section_id;
                const suppressOverviewRedundantBoost = pageSecs[0].section_ord > 0 && pageSecs[1].section_ord === 0;
                const hasIndependentMatch =
                    (ftsScoreBySection.get(sec2Id) ?? 0) >= 1.5 ||
                    (denseScoreBySection.get(sec2Id) ?? 0) >= 0.30;
                if (!suppressOverviewRedundantBoost && hasIndependentMatch) {
                    aliasRankBySection.set(sec2Id, currentRank + 1);
                    aliasBoostBySection.set(sec2Id, (0.45 * selfMult) / (safeRrfK + currentRank + 1));
                }
            }
        }

        // Map meaningful leaf section headings (for monolithic compendiums without pre-splitting).
        const headingGroupsMap = new Map();
        for (const page of allowedPages) {
            const pageSecs = sectionsByPage.get(page.pageId) ?? [];
            const pageSecCount = pageSecs.length;
            for (const sec of pageSecs) {
                const secQuality = sectionQualityById.get(sec.section_id);
                if (isExcludedEmptyStub(secQuality, pageSecCount) || isLowValueSubSectionStub(sec, secQuality, pageSecCount)) {
                    continue;
                }
                const leaf = extractMeaningfulLeafHeading(sec.heading_path, page.title);
                if (!leaf) continue;
                const depthMult = getHeadingDepthMultiplier(sec.heading_path, {
                    totalAllowedPages,
                    totalAllowedSections,
                });
                const depthBucket = depthMult < 0.5 ? 'deep' : (depthMult < 0.9 ? 'mid' : 'top');
                const groupKey = `${page.pageId}\0${leaf.toLowerCase()}\0${depthBucket}`;
                if (!headingGroupsMap.has(groupKey)) {
                    headingGroupsMap.set(groupKey, { page, leaf, depthMult, isDeep: depthMult < 0.5, sections: [] });
                }
                headingGroupsMap.get(groupKey).sections.push(sec);
            }
        }

        const gazetteerMatchedHeadingGroups = [];
        for (const group of headingGroupsMap.values()) {
            if (!matchesGazetteerTerm(group.leaf, normalizedQuery)) continue;
            let maxFtsPlusDense = -Infinity;
            let firstOrd = Infinity;
            for (const sec of group.sections) {
                const score = (ftsScoreBySection.get(sec.section_id) ?? 0) + (denseScoreBySection.get(sec.section_id) ?? 0) * 10;
                if (score > maxFtsPlusDense) maxFtsPlusDense = score;
                if (sec.section_ord < firstOrd) firstOrd = sec.section_ord;
            }
            let damping = 1.0;
            let dfRatio = 0;
            if (useHeadingDfDamping) {
                const dfInfo = getTermDf(group.leaf);
                if (totalAllowedPages > 6) {
                    dfRatio = dfInfo.pageDfRatio;
                    damping = computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 });
                } else {
                    dfRatio = dfInfo.sectionDfRatio;
                    damping = computeSoftDfDamping(dfInfo.sectionDf, totalAllowedSections, { knee: 0.08, floor: 0.30 });
                }
            }
            const effectiveWeight = damping * group.depthMult;
            gazetteerMatchedHeadingGroups.push({
                ...group,
                matchLen: group.leaf.length,
                maxFtsPlusDense,
                firstOrd,
                damping,
                dfRatio,
                effectiveWeight,
            });
        }
        gazetteerMatchedHeadingGroups.sort((a, b) =>
            (Math.abs(b.effectiveWeight - a.effectiveWeight) > 1e-6 ? b.effectiveWeight - a.effectiveWeight : 0) ||
            (Math.abs(a.dfRatio - b.dfRatio) > 1e-6 ? a.dfRatio - b.dfRatio : 0) ||
            (b.matchLen - a.matchLen) ||
            (b.maxFtsPlusDense - a.maxFtsPlusDense) ||
            (a.firstOrd - b.firstOrd) ||
            a.page.pageId.localeCompare(b.page.pageId) ||
            a.leaf.localeCompare(b.leaf),
        );

        let nextRank = pageRank;
        for (const group of gazetteerMatchedHeadingGroups) {
            const groupRank = nextRank++;
            const isSelfCard = characterMode === 'character' && activeCharPageId && group.page.pageId === activeCharPageId;
            const selfMult = (isSelfCard ? 0.45 : 1.0) * group.effectiveWeight;

            const groupSecs = group.sections.slice().sort((a, b) => {
                const scoreA = (ftsScoreBySection.get(a.section_id) ?? 0) + (denseScoreBySection.get(a.section_id) ?? 0) * 10;
                const scoreB = (ftsScoreBySection.get(b.section_id) ?? 0) + (denseScoreBySection.get(b.section_id) ?? 0) * 10;
                if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
                return a.section_ord - b.section_ord;
            });

            groupSecs.forEach((sec, idx) => {
                if (group.isDeep && idx > 0) {
                    const hasIndependentMatch =
                        (ftsScoreBySection.get(sec.section_id) ?? 0) >= 1.5 ||
                        (denseScoreBySection.get(sec.section_id) ?? 0) >= 0.30;
                    if (idx > 1 || !hasIndependentMatch) return;
                }
                const secRank = groupRank + idx;
                const secBoost = idx === 0
                    ? (1.45 * selfMult) / (safeRrfK + groupRank)
                    : (0.45 * selfMult) / (safeRrfK + groupRank + idx);
                if (!aliasBoostBySection.has(sec.section_id) || secBoost > aliasBoostBySection.get(sec.section_id)) {
                    aliasBoostBySection.set(sec.section_id, secBoost);
                    aliasRankBySection.set(sec.section_id, secRank);
                }
            });
        }

        const totalGazetteerHits = gazetteerMatchedPages.length + gazetteerMatchedHeadingGroups.length;

        // --- Zero-Noise Chitchat Gate ---
        const isLexicalMode = this.embedder.mode === 'lexical' || !queryVec;
        let hasCorroboratedSection = false;
        if (!isLexicalMode) {
            for (const [secId, secContentBm25] of contentBm25BySection.entries()) {
                if (secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(secId) ?? 0) >= 0.22) {
                    hasCorroboratedSection = true;
                    break;
                }
            }
        }
        const hasStrongSignal = isLexicalMode
            ? (
                totalGazetteerHits > 0 ||
                (topSectionContentMatchedTerms >= 2 && topContentBm25 >= 3.5) ||
                topContentBm25 >= 6.0
            )
            : (
                totalGazetteerHits > 0 ||
                topCosine >= 0.36 ||
                hasCorroboratedSection ||
                (topContentBm25 >= 5.0 && topCosine >= 0.10) ||
                topContentBm25 >= 6.0
            );

        if (!hasStrongSignal) {
            if (pinnedHits.length === 0) {
                return {
                    injectedPrompt: '',
                    hits: [],
                    neighborSummaries: [],
                    tokenEstimate: 0,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    latencyMs: Number((performance.now() - t0).toFixed(2)),
                    gatedOut: true,
                    directorHook: null,
                    telemetry: {
                        topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                        topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                        gazetteerHits: 0,
                        effectiveEmbedderMode,
                        embedderFallbackReason,
                        pinnedCount: 0,
                        pinnedTokenEstimate: 0,
                        directorHook: null,
                    },
                };
            }
            const pinnedPrompt = renderPrompt(pinnedHits, []);
            return {
                injectedPrompt: pinnedPrompt,
                hits: pinnedHits.map(mapHit),
                neighborSummaries: [],
                tokenEstimate: pinnedTokenEstimate,
                pinnedCount,
                pinnedTokenEstimate,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                gatedOut: false,
                directorHook: null,
                telemetry: {
                    topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                    topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                    gazetteerHits: 0,
                    effectiveEmbedderMode,
                    embedderFallbackReason,
                    pinnedCount,
                    pinnedTokenEstimate,
                    directorHook: null,
                },
            };
        }

        // --- Signal D: Weighted Reciprocal Rank Fusion (RRF) ---
        const hasSpecificGazetteerHit =
            gazetteerMatchedPages.some(m => m.damping >= 0.70) ||
            gazetteerMatchedHeadingGroups.some(g => g.damping >= 0.70 && !g.isDeep);
        const isBroadQuery = !hasSpecificGazetteerHit && topContentBm25 < 12.0;

        const candidateIds = new Set([
            ...aliasBoostBySection.keys(),
            ...ftsRankBySection.keys(),
            ...denseRankBySection.keys(),
        ]);

        const fused = [];
        for (const sectionId of candidateIds) {
            const sec = sectionsById.get(sectionId);
            if (!sec) continue;
            const page = allowedById.get(sec.page_id);
            if (!page) continue;
            const rAlias = aliasRankBySection.get(sectionId);
            const rFts = ftsRankBySection.get(sectionId);
            const rDense = denseRankBySection.get(sectionId);

            let rrfScore = aliasBoostBySection.get(sectionId) ?? 0;
            const bm25Val = ftsScoreBySection.get(sectionId) ?? 0;
            const cosVal = denseScoreBySection.get(sectionId) ?? 0;
            if (rFts) {
                rrfScore += 1.05 / (safeRrfK + rFts);
                // Magnitude bonus for high-IDF exact code / rare proper-noun hits so two lukewarm matches don't outvote an exact code.
                if (bm25Val >= 4.5 && topBm25 > 0) {
                    rrfScore += 0.009 * Math.min(1, bm25Val / Math.max(6.0, topBm25));
                }
            }
            if (rDense) {
                rrfScore += 1.10 / (safeRrfK + rDense);
                if (cosVal >= 0.45) {
                    rrfScore += 0.006 * Math.min(1, (cosVal - 0.45) / 0.40);
                }
            }
            rrfScore *= computeStructuralRrfMultiplier({
                sec,
                quality: sectionQualityById.get(sectionId),
                pageSectionCount: (sectionsByPage.get(page.pageId) ?? []).length,
                rAlias,
                bm25Val,
                cosVal,
                isEntityAnchored: isEntityAnchoredForSection(page.pageId, page, sec),
                isBroadQuery,
                inDegree: inDegreeByPage.get(page.pageId) ?? 0,
                maxInDegree,
                totalAllowedPages,
                totalAllowedSections,
            });

            fused.push({
                section: sec,
                page,
                rrfScore,
                rAlias: rAlias ?? null,
                rFts: rFts ?? null,
                rDense: rDense ?? null,
                bm25: bm25Val,
                cosine: cosVal,
            });
        }

        fused.sort((a, b) => b.rrfScore - a.rrfScore);

        // --- Pass 1: Primary Sections (Exact Incremental Budget Check w/ Bounded Skipping & RRF Floor) ---
        const wantWorldDirector = enableWorldDirector === true && !isDirectRecallOrQuestionTurn(rawLatest);
        const isExcludedDirectorPage = wantWorldDirector
            ? _createDirectorExclusionChecker(excludeDirectorPageIds, allowedPages, p => p)
            : null;
        const eligibleDirectorPages = wantWorldDirector
            ? allowedPages.filter(p =>
                isDirectorEntityType(p.entityType) &&
                !constantPageIds.has(p.pageId) &&
                !isExcludedDirectorPage(p),
            )
            : [];
        const dynamicPass12Budget = safeBudget;

        const hasDualSignalCandidate = fused.some(item => item.rFts !== null && item.rDense !== null);
        const isLexicalSafetyNetOnly =
            !isLexicalMode &&
            totalGazetteerHits === 0 &&
            !hasDualSignalCandidate &&
            topCosine < 0.36;
        const effectiveMaxPrimary = isLexicalSafetyNetOnly
            ? Math.min(safeMaxPrimary, topContentBm25 >= 8.0 ? 2 : 1)
            : (safeBudget > 600
                ? Math.max(safeMaxPrimary, Math.min(12, Math.floor(safeBudget / 280)))
                : safeMaxPrimary);
        const effectivePassRrfFloorRatio = isLexicalSafetyNetOnly ? 0.75 : PASS_RRF_FLOOR_RATIO;
        const reservedHopBudget = (safeExpandHops > 0 && !isLexicalSafetyNetOnly)
            ? Math.min(90, Math.floor(dynamicPass12Budget * 0.20))
            : 0;
        const primaryCap = Math.max(0, dynamicPass12Budget - reservedHopBudget);
        const maxPass1Window = effectiveMaxPrimary <= 5 ? 14 : effectiveMaxPrimary * 3;

        const selectedDynamicHits = [];
        const selectedIndices = new Set();
        const perPageSectionCount = new Map();
        let pass1Skips = 0;
        let pass1Tokens = 0;

        for (let i = 0; i < fused.length; i++) {
            if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
            const item = fused[i];
            if (constantPageIds.has(item.page.pageId)) continue;
            if (isLexicalSafetyNetOnly) {
                const secContentBm25 = contentBm25BySection.get(item.section.section_id) ?? 0;
                const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(item.section.section_id) ?? 0) >= 0.22;
                if (secContentBm25 < 5.0 && !isCorroborated) continue;
            }
            if (selectedDynamicHits.length > 0 && item.rrfScore < selectedDynamicHits[0].rrfScore * effectivePassRrfFloorRatio) {
                break;
            }
            const isSelfCard = characterMode === 'character' && activeCharPageId && item.page.pageId === activeCharPageId;
            const pageSectionCount = (sectionsByPage.get(item.page.pageId) ?? []).length;
            const maxPerPage = isSelfCard
                ? 1
                : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                    ? effectiveMaxPrimary
                    : (safeBudget > 600 ? Math.min(effectiveMaxPrimary, 3) : 2);
            const pageCount = perPageSectionCount.get(item.page.pageId) ?? 0;
            if (pageCount >= maxPerPage) continue;

            if (selectedDynamicHits.length === 0) {
                const singleTokens = estimateTokens(renderPrompt([item], []));
                selectedDynamicHits.push(
                    singleTokens > safeBudget
                        ? trimSingleHitToBudget(item, safeBudget, h => h.page.pageId)
                        : item,
                );
                selectedIndices.add(i);
                perPageSectionCount.set(item.page.pageId, pageCount + 1);
                pass1Tokens = estimateTokens(renderPrompt(selectedDynamicHits, []));
                continue;
            }

            if (primaryCap - pass1Tokens < PASS1_MIN_REMAINING_TOKENS) break;
            if (pass1Skips >= PASS1_MAX_SKIPS || i >= maxPass1Window) break;

            const candidateHits = [...selectedDynamicHits, item];
            const candidateTokens = estimateTokens(renderPrompt(candidateHits, []));
            if (candidateTokens <= primaryCap) {
                selectedDynamicHits.push(item);
                selectedIndices.add(i);
                perPageSectionCount.set(item.page.pageId, pageCount + 1);
                pass1Tokens = candidateTokens;
            } else {
                pass1Skips += 1;
                if (pass1Skips >= PASS1_MAX_SKIPS) break;
            }
        }

        const selectedDynamicPageIds = new Set(selectedDynamicHits.map(h => h.page.pageId));
        let hasDynamicDirectorHit = selectedDynamicHits.some(h => isDirectorEntityType(h.page.entityType));
        const activePass2Ceiling = safeBudget;

        // --- Pass 2: 1-Hop [[wikilink]] Bidirectional Neighbor Expansion (Query-Relevance Ranked) ---
        const neighborSummaries = [];
        const remainingNeighborSummaries = [];
        const pass2BudgetCap = Math.min(activePass2Ceiling, pass1Tokens + reservedHopBudget);
        const outStmt = this.db.prepare(
            'SELECT to_target_key, relation_type FROM page_links WHERE from_page_id = ?',
        );
        const outLinksCache = new Map();
        const getOutLinks = pageId => {
            let rows = outLinksCache.get(pageId);
            if (rows === undefined) {
                rows = outStmt.all(pageId);
                outLinksCache.set(pageId, rows);
            }
            return rows;
        };
        if (safeExpandHops > 0 && !isLexicalSafetyNetOnly && selectedDynamicPageIds.size > 0) {
            const neighborCandidates = [];
            const seenNeighborPages = new Set([...constantPageIds, ...selectedDynamicPageIds]);

            const inStmt = this.db.prepare(
                'SELECT from_page_id, relation_type FROM page_links WHERE to_target_key = ?',
            );

            // 1. Outgoing links from primary matched pages (highest tie-break priority).
            for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
                const hit = selectedDynamicHits[hitIdx];
                const outLinks = getOutLinks(hit.page.pageId);
                for (const l of outLinks) {
                    const targetPage = allowedByLookupKey.get(l.to_target_key);
                    if (!targetPage || seenNeighborPages.has(targetPage.pageId)) continue;
                    seenNeighborPages.add(targetPage.pageId);
                    neighborCandidates.push({
                        page: targetPage,
                        viaTitle: hit.page.title,
                        relationType: l.relation_type,
                        direction: 'outgoing',
                        scoreDirection: 'outgoing',
                        directionRank: 0,
                        hitOrder: hitIdx,
                        origOrder: neighborCandidates.length,
                        queryScore: 0,
                    });
                }
            }

            // 2. Incoming backlinks from allowed pages (secondary tie-break priority).
            for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
                const hit = selectedDynamicHits[hitIdx];
                const keysToCheck = [...new Set([
                    hit.page.titleKey,
                    normalizeLookupKey(hit.page.relPath),
                    hit.page.pageId,
                    normalizeLookupKey(hit.page.pageId),
                    ...hit.page.aliases.map(normalizeLookupKey),
                ].filter(Boolean))];
                for (const tKey of keysToCheck) {
                    const inLinks = inStmt.all(tKey);
                    for (const l of inLinks) {
                        const sourcePage = allowedById.get(l.from_page_id);
                        if (!sourcePage || seenNeighborPages.has(sourcePage.pageId)) continue;
                        seenNeighborPages.add(sourcePage.pageId);
                        neighborCandidates.push({
                            page: sourcePage,
                            viaTitle: hit.page.title,
                            relationType: l.relation_type,
                            direction: 'incoming',
                            scoreDirection: 'incoming',
                            directionRank: 1,
                            hitOrder: hitIdx,
                            origOrder: neighborCandidates.length,
                            queryScore: 0,
                        });
                    }
                }
            }

            // 3. Outgoing links from active constant hub pages (when dynamic gate already passed & target has query overlap or opt-in World Director rule/situation/law/lore type).
            for (let constIdx = 0; constIdx < activeConstantPages.length; constIdx++) {
                const cPage = activeConstantPages[constIdx];
                const outLinks = getOutLinks(cPage.pageId);
                for (const l of outLinks) {
                    const targetPage = allowedByLookupKey.get(l.to_target_key);
                    if (!targetPage || seenNeighborPages.has(targetPage.pageId)) continue;
                    const targetSecs = sectionsByPage.get(targetPage.pageId) ?? [];
                    if (!_isConstantHubNeighborEligible(
                        targetPage,
                        targetSecs,
                        s => s.section_id,
                        { ftsScoreBySection, rawDenseScoreBySection, aliasBoostBySection, wantWorldDirector },
                    )) {
                        continue;
                    }
                    seenNeighborPages.add(targetPage.pageId);
                    neighborCandidates.push({
                        page: targetPage,
                        viaTitle: cPage.title,
                        relationType: l.relation_type,
                        direction: 'outgoing',
                        scoreDirection: 'constant_outgoing',
                        directionRank: 2,
                        hitOrder: selectedDynamicHits.length + constIdx,
                        origOrder: neighborCandidates.length,
                        queryScore: 0,
                    });
                }
            }

            for (const cand of neighborCandidates) {
                const pageSecs = sectionsByPage.get(cand.page.pageId) ?? [];
                cand.queryScore = computeNeighborQueryScore(
                    pageSecs,
                    s => s.section_id,
                    {
                        rawDenseScoreBySection,
                        ftsScoreBySection,
                        aliasBoostBySection,
                        safeRrfK,
                        direction: cand.scoreDirection ?? cand.direction,
                        getSecObj: s => s,
                        sectionQualityById,
                        isBroadQuery,
                        totalAllowedPages,
                        totalAllowedSections,
                        inDegree: inDegreeByPage.get(cand.page.pageId) ?? 0,
                        maxInDegree,
                    },
                );
            }
            neighborCandidates.sort((a, b) =>
                (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
                (a.directionRank - b.directionRank) ||
                (a.hitOrder - b.hitOrder) ||
                (a.origOrder - b.origOrder),
            );

            for (const cand of neighborCandidates) {
                const secretTag = cand.page.visibility === 'secret' && cand.page.knownBy.length
                    ? ` [Secret — Known only by: ${cand.page.knownBy.join(', ')}]`
                    : '';
                const snippet = trimNeighborSummarySnippet(cand.page.leadSummary, PASS2_SNIPPET_MAX_TOKENS);
                const line = `- ${cand.page.title} (${cand.page.entityType}): ${snippet}${secretTag}`;
                const candidateSummary = {
                    pageId: cand.page.pageId,
                    title: cand.page.title,
                    entityType: cand.page.entityType,
                    relationType: cand.relationType,
                    direction: cand.direction,
                    viaTitle: cand.viaTitle,
                    line,
                };
                if (
                    neighborSummaries.length < 3 &&
                    estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass2BudgetCap
                ) {
                    neighborSummaries.push(candidateSummary);
                } else if (remainingNeighborSummaries.length < 4) {
                    remainingNeighborSummaries.push(candidateSummary);
                }
            }
        }

        // --- Pass 3: Reclaim unused `reservedHopBudget` for remaining primary candidates (marginal-coverage ordered) ---
        const pass3RrfFloor = selectedDynamicHits.length > 0
            ? selectedDynamicHits[0].rrfScore * effectivePassRrfFloorRatio
            : 0;
        const rawPass3Candidates = [];
        for (let i = 0; i < fused.length; i++) {
            if (selectedIndices.has(i)) continue;
            const item = fused[i];
            if (constantPageIds.has(item.page.pageId)) continue;
            if (isLexicalSafetyNetOnly) {
                const secContentBm25 = contentBm25BySection.get(item.section.section_id) ?? 0;
                const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(item.section.section_id) ?? 0) >= 0.22;
                if (secContentBm25 < 5.0 && !isCorroborated) continue;
            }
            if (selectedDynamicHits.length > 0 && item.rrfScore < pass3RrfFloor) break;
            rawPass3Candidates.push({ idx: i, item });
        }
        const pass3Candidates = orderPass3ByMarginalCoverage(
            rawPass3Candidates,
            renderPrompt(selectedDynamicHits, neighborSummaries),
            contentTerms,
        );
        for (const { idx: i, item } of pass3Candidates) {
            if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
            const isSelfCard = characterMode === 'character' && activeCharPageId && item.page.pageId === activeCharPageId;
            const pageSectionCount = (sectionsByPage.get(item.page.pageId) ?? []).length;
            const maxPerPage = isSelfCard
                ? 1
                : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                    ? effectiveMaxPrimary
                    : (safeBudget > 600 || pageSectionCount >= 4 ? Math.min(effectiveMaxPrimary, 3) : 2);
            const pageCount = perPageSectionCount.get(item.page.pageId) ?? 0;
            if (pageCount >= maxPerPage) continue;

            const itemIsDirectorType = isDirectorEntityType(item.page.entityType);
            const pass3Ceiling = safeBudget;
            const candidateHits = [...selectedDynamicHits, item];
            if (estimateTokens(renderPrompt(candidateHits, neighborSummaries)) <= pass3Ceiling) {
                selectedDynamicHits.push(item);
                selectedIndices.add(i);
                perPageSectionCount.set(item.page.pageId, pageCount + 1);
                if (itemIsDirectorType) {
                    hasDynamicDirectorHit = true;
                }
            }
        }

        // --- Pass 3b: Fill leftover tail budget (after Pass 3 primary reclamation) with deferred relevant neighbors ---
        const finalDynamicPageIds = new Set(selectedDynamicHits.map(h => h.page.pageId));
        const pass3bCeiling = safeBudget;
        if (safeExpandHops > 0 && neighborSummaries.length < 3 && remainingNeighborSummaries.length > 0) {
            for (const candidateSummary of remainingNeighborSummaries) {
                if (neighborSummaries.length >= 3) break;
                if (finalDynamicPageIds.has(candidateSummary.pageId)) continue;
                if (estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass3bCeiling) {
                    neighborSummaries.push(candidateSummary);
                }
            }
        }

        const combinedHits = [...pinnedHits, ...selectedDynamicHits];
        const gatedOut = combinedHits.length === 0;

        // --- Opt-In World Director (`enableWorldDirector === true`) ---
        const neighborPageIds = new Set(neighborSummaries.map(n => n.pageId));
        const dynamicBaseTokens = selectedDynamicHits.length > 0
            ? estimateTokens(renderPrompt(selectedDynamicHits, neighborSummaries))
            : 0;
        const hasDirectorHeadroom = (safeBudget - dynamicBaseTokens) >= WORLD_DIRECTOR_MIN_HEADROOM_TOKENS;
        let directorHook = null;
        let directorBlock = '';
        if (
            wantWorldDirector
            && hasDirectorHeadroom
            && selectedDynamicHits.length > 0
            && !hasDynamicDirectorHit
            && eligibleDirectorPages.length > 0
        ) {
            const aliasClaimCount = _buildUnambiguousAliasMap(allowedPages, p => p);
            const anchorPageIds = new Set([...constantPageIds, ...finalDynamicPageIds]);
            const anchorOutTargetKeys = new Set();
            const anchorCanonicalKeys = new Set();
            for (const anchorPid of anchorPageIds) {
                const anchorPage = allowedById.get(anchorPid);
                if (!anchorPage) continue;
                for (const k of _collectPageCanonicalTargetKeys(anchorPage, aliasClaimCount)) {
                    anchorCanonicalKeys.add(k);
                }
                for (const l of getOutLinks(anchorPid)) {
                    if (l.to_target_key) anchorOutTargetKeys.add(l.to_target_key);
                }
            }

            const directorCandidates = [];
            for (const candPage of eligibleDirectorPages) {
                if (finalDynamicPageIds.has(candPage.pageId) || neighborPageIds.has(candPage.pageId)) continue;
                let isConnected = 0;
                if (anchorPageIds.size > 0) {
                    const candKeys = _collectPageCanonicalTargetKeys(candPage, aliasClaimCount);
                    for (const k of candKeys) {
                        if (anchorOutTargetKeys.has(k)) {
                            isConnected = 1;
                            break;
                        }
                    }
                    if (!isConnected) {
                        for (const outKey of anchorOutTargetKeys) {
                            if (allowedByLookupKey.get(outKey)?.pageId === candPage.pageId) {
                                isConnected = 1;
                                break;
                            }
                        }
                    }
                    if (!isConnected) {
                        for (const l of getOutLinks(candPage.pageId)) {
                            const tk = l.to_target_key;
                            if (!tk) continue;
                            if (anchorCanonicalKeys.has(tk)) {
                                isConnected = 1;
                                break;
                            }
                            const resolved = allowedByLookupKey.get(tk);
                            if (resolved && anchorPageIds.has(resolved.pageId)) {
                                isConnected = 1;
                                break;
                            }
                        }
                    }
                }

                const pageSecs = sectionsByPage.get(candPage.pageId) ?? [];
                const queryScore = computeNeighborQueryScore(
                    pageSecs,
                    s => s.section_id,
                    {
                        rawDenseScoreBySection,
                        ftsScoreBySection,
                        aliasBoostBySection,
                        safeRrfK,
                        direction: 'director',
                        getSecObj: s => s,
                        sectionQualityById,
                        isBroadQuery,
                        totalAllowedPages,
                        totalAllowedSections,
                        inDegree: inDegreeByPage.get(candPage.pageId) ?? 0,
                        maxInDegree,
                    },
                );
                directorCandidates.push({
                    page: candPage,
                    pageSecs,
                    isConnected,
                    queryScore,
                });
            }

            directorCandidates.sort((a, b) =>
                (b.isConnected - a.isConnected) ||
                (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
                a.page.pageId.localeCompare(b.page.pageId),
            );

            for (const cand of directorCandidates) {
                const fitted = _buildFittedDirectorHookBlock({
                    page: cand.page,
                    pageSecs: cand.pageSecs,
                    getSecObj: s => s,
                    selectedDynamicHits,
                    neighborSummaries,
                    renderPrompt,
                    safeBudget,
                });
                if (fitted) {
                    directorBlock = fitted;
                    directorHook = {
                        pageId: cand.page.pageId,
                        title: cand.page.title,
                        entityType: cand.page.entityType,
                    };
                    break;
                }
            }
        }

        const injectedPrompt = pinnedHits.length > 0
            ? renderPrompt(combinedHits, neighborSummaries, directorBlock)
            : clampPromptToBudget(renderPrompt(selectedDynamicHits, neighborSummaries, directorBlock), safeBudget);
        const finalTokens = estimateTokens(injectedPrompt);

        return {
            injectedPrompt,
            tokenEstimate: finalTokens,
            pinnedCount,
            pinnedTokenEstimate,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut,
            directorHook,
            hits: combinedHits.map(mapHit),
            neighborSummaries,
            telemetry: {
                topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                gazetteerHits: gatedOut ? 0 : totalGazetteerHits,
                effectiveEmbedderMode,
                embedderFallbackReason,
                pinnedCount,
                pinnedTokenEstimate,
                directorHook,
            },
        };
    }
}

function _normalizeAndSortTiers(tiers = []) {
    const rawTiers = Array.isArray(tiers) ? tiers : [];
    const sortedInput = rawTiers
        .map((entry, origIdx) => ({ entry, origIdx }))
        .filter(({ entry }) => Boolean(entry && entry.index))
        .sort((a, b) => {
            const precDiff = (TIER_PRECEDENCE[b.entry.tier] ?? 0) - (TIER_PRECEDENCE[a.entry.tier] ?? 0);
            if (precDiff !== 0) return precDiff;
            return a.origIdx - b.origIdx;
        });

    const seenDbPaths = new Set();
    const dedupedTiers = [];
    for (const { entry } of sortedInput) {
        const rawEntryDb = String(entry.index.dbPath ?? '').trim();
        const dedupeKey = rawEntryDb === ':memory:' ? entry.index : path.resolve(rawEntryDb);
        if (seenDbPaths.has(dedupeKey)) continue;
        seenDbPaths.add(dedupeKey);
        dedupedTiers.push({
            tier: entry.tier,
            vaultId: String(entry.vaultId ?? ''),
            index: entry.index,
            disabledSet: normalizeRelPathSet(entry.disabledRelPaths ?? null),
            pinnedSet: normalizeRelPathSet(entry.pinnedRelPaths ?? null),
            unpinnedSet: normalizeRelPathSet(entry.unpinnedRelPaths ?? null),
        });
    }
    return dedupedTiers;
}

function _resolveIdentityAcrossTiers(tierStates, rawName) {
    const baseKey = normalizeKnowerKey(rawName) || normalizeLookupKey(rawName);
    const keys = new Set([baseKey].filter(Boolean));
    const matchedQPageIds = new Set();
    const matchedPages = [];
    const canonicalTitleKeys = new Set();
    if (!baseKey || tierStates.length === 0) {
        return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
    }

    // Pass 1: Strict 4-tier precedence resolution on each tier.
    const pass1Results = tierStates.map(ts =>
        ts.tierEntry.index._resolveCanonicalIdentityInternal(rawName),
    );

    let minMatchedTier = null;
    let minAmbiguousTier = null;
    for (const r of pass1Results) {
        if (r.matchTier !== null && (minMatchedTier === null || r.matchTier < minMatchedTier)) {
            minMatchedTier = r.matchTier;
        }
        if (
            r.ambiguousMatch &&
            r.ambiguousMatchTier !== null &&
            (minAmbiguousTier === null || r.ambiguousMatchTier < minAmbiguousTier)
        ) {
            minAmbiguousTier = r.ambiguousMatchTier;
        }
    }

    // Fail closed if no tier matched OR any tier was ambiguous at an equal-or-higher precedence tier.
    if (minMatchedTier === null || (minAmbiguousTier !== null && minAmbiguousTier <= minMatchedTier)) {
        return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
    }

    // Verify cross-tier entity consistency among winning-tier (`minMatchedTier`) matches:
    // disagreeing non-empty `title_key`s ALWAYS represent distinct entities even if filename-derived
    // `page_id`s collide (e.g. `vane.md` titled "Captain Vane" vs `vane.md` titled "Dockhand Vane").
    const winningClusters = [];
    for (const r of pass1Results) {
        if (r.matchTier !== minMatchedTier || r.matchedPageIds.length !== 1) continue;
        const tk = r.matchedTitleKeys[0] || '';
        const pid = r.matchedPageIds[0] || '';
        const existingCluster = winningClusters.find(c => {
            if (tk && c.titleKeys.size > 0) {
                return c.titleKeys.has(tk);
            }
            return Boolean(pid && c.pageIds.has(pid));
        });
        if (existingCluster) {
            if (tk) existingCluster.titleKeys.add(tk);
            if (pid) existingCluster.pageIds.add(pid);
        } else {
            winningClusters.push({
                titleKeys: new Set(tk ? [tk] : []),
                pageIds: new Set(pid ? [pid] : []),
            });
        }
    }
    if (winningClusters.length > 1) {
        return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
    }
    const winCluster = winningClusters[0] ?? { titleKeys: new Set(), pageIds: new Set() };

    const crossTierBridges = [];
    const seenMatchedQIds = new Set();
    const recordMatch = (ts, res) => {
        for (const k of res.keys) {
            if (k) keys.add(k);
        }
        for (const tk of res.matchedTitleKeys) {
            if (tk) canonicalTitleKeys.add(tk);
        }
        for (const pid of res.matchedPageIds) {
            const qId = `${ts.tIdx}::${pid}`;
            matchedQPageIds.add(qId);
            if (!seenMatchedQIds.has(qId)) {
                seenMatchedQIds.add(qId);
                const pageObj = ts.allById.get(pid);
                if (pageObj) matchedPages.push(pageObj);
            }
        }
    };

    for (let i = 0; i < tierStates.length; i++) {
        const ts = tierStates[i];
        const res = pass1Results[i];
        if (res.matchTier === null || res.matchedPageIds.length !== 1) continue;
        const candTk = res.matchedTitleKeys[0] || '';
        const candPid = res.matchedPageIds[0] || '';
        if (res.matchTier > minMatchedTier) {
            // Only accept a lower-precedence tier match when it refers to the same canonical entity
            // without conflicting non-empty `title_key`.
            const sharesCanonical = (candTk && winCluster.titleKeys.size > 0)
                ? winCluster.titleKeys.has(candTk)
                : Boolean(candPid && winCluster.pageIds.has(candPid));
            if (!sharesCanonical) continue;
        }
        recordMatch(ts, res);
        for (const bridgeKey of res.canonicalBridgeKeys) {
            if (bridgeKey) {
                crossTierBridges.push({
                    sourceTierIdx: i,
                    sourceTitleKey: candTk,
                    bridgeKey,
                });
            }
        }
    }

    // Pass 2: Non-transitive canonical bridging strictly to OTHER tiers (`j !== sourceTierIdx`)
    // using Tiers 1-3 only (`allowAliasTier: false`) — never re-querying source tier, never 3rd hop!
    // Reject any bridged candidate whose non-empty `title_key` disagrees with `sourceTitleKey`
    // so colliding filename-derived `page_id`s (`vane.md` -> `'vane'`) never leak cross-tier secrets.
    if (tierStates.length > 1 && crossTierBridges.length > 0) {
        const seenBridge = new Set();
        for (const { sourceTierIdx, sourceTitleKey, bridgeKey } of crossTierBridges) {
            for (let j = 0; j < tierStates.length; j++) {
                if (j === sourceTierIdx) continue;
                const dedupe = `${j}::${sourceTitleKey}::${bridgeKey}`;
                if (seenBridge.has(dedupe)) continue;
                seenBridge.add(dedupe);
                const bridged = tierStates[j].tierEntry.index._resolveCanonicalIdentityInternal(
                    bridgeKey,
                    { allowAliasTier: false },
                );
                if (bridged.matchedPageIds.length === 1) {
                    const bridgedTitleKey = bridged.matchedTitleKeys[0] || '';
                    if (sourceTitleKey && bridgedTitleKey && sourceTitleKey !== bridgedTitleKey) {
                        continue;
                    }
                    recordMatch(tierStates[j], bridged);
                }
            }
        }
    }

    return { keys, matchedQPageIds, matchedPages, canonicalTitleKeys };
}

function _filterTierIdentityKeysForConflicts(activeIdentityKeys, canonicalTitleKeys, tierPages, allCorpusPages = null) {
    if (!canonicalTitleKeys || canonicalTitleKeys.size === 0 || !Array.isArray(tierPages)) {
        return activeIdentityKeys;
    }
    const corpusPages = Array.isArray(allCorpusPages) ? allCorpusPages : tierPages;
    const filtered = [];
    for (const k of activeIdentityKeys) {
        if (!k) continue;
        if (canonicalTitleKeys.has(k)) {
            filtered.push(k);
            continue;
        }
        let matchedTierConflict = false;
        let matchedTierSameEntity = false;
        for (const page of tierPages) {
            if (!_pageClaimsLookupKey(page, k)) continue;
            const pTk = page.titleKey || '';
            if (pTk && !canonicalTitleKeys.has(pTk)) {
                matchedTierConflict = true;
                break;
            }
            matchedTierSameEntity = true;
        }
        // Fail closed if ANY distinct entity in this tier claims `k` (via pageId, relPath/stem, titleKey, OR aliases).
        if (matchedTierConflict) {
            continue;
        }
        // Also fail closed when this tier has no same-entity page claiming `k` (e.g. a chat-tier secret vault
        // with no character card) while a distinct entity in another active tier claims `k`.
        if (!matchedTierSameEntity && corpusPages !== tierPages) {
            let matchedCrossTierConflict = false;
            for (const page of corpusPages) {
                const pTk = page.titleKey || '';
                if (pTk && !canonicalTitleKeys.has(pTk) && _pageClaimsLookupKey(page, k)) {
                    matchedCrossTierConflict = true;
                    break;
                }
            }
            if (matchedCrossTierConflict) {
                continue;
            }
        }
        filtered.push(k);
    }
    return filtered;
}

async function _loadUnifiedTiersAndVisibility({
    dedupedTiers,
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = undefined,
    fallbackKnowerText = '',
    requireEmbeddings = true,
    tags = null,
    excludeTags = null,
    entityTypes = null,
}) {
    for (const tierEntry of dedupedTiers) {
        if (tierEntry.index._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        await tierEntry.index.open();
        await tierEntry.index.ensureFresh({ requireEmbeddings });
        if (tierEntry.index._closed || !tierEntry.index.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    // Pre-collect all pages across active tiers for cross-tier `activeCharacter` and `known_by` resolution.
    const tierStates = dedupedTiers.map((tierEntry, tIdx) => {
        const allPages = tierEntry.index._readAllPages();
        const { byId: allById } = buildPageLookupMaps(allPages);
        return {
            tIdx,
            tierEntry,
            allPages,
            allById,
            allowedPages: [],
            allowedPageIds: new Set(),
            allowedById: new Map(),
        };
    });

    const activeIdentityRes = _resolveIdentityAcrossTiers(tierStates, activeCharacter);
    const activeIdentityKeys = activeIdentityRes.keys;
    const activeCanonicalTitleKeys = activeIdentityRes.canonicalTitleKeys;
    const activeCharQPageIds = activeIdentityRes.matchedQPageIds;

    const allCorpusPages = tierStates.flatMap(t => t.allPages);
    const allUnifiedPageEntries = characterMode === 'world_narrator'
        ? tierStates.flatMap(t => t.allPages.map(p => ({ tierIdx: t.tIdx, page: p })))
        : null;
    const resolveKnowerEntriesCrossTier = rawKnower => {
        const res = _resolveIdentityAcrossTiers(tierStates, rawKnower);
        const entries = [];
        for (const qId of res.matchedQPageIds) {
            const sepIdx = qId.indexOf('::');
            const tIdx = Number(qId.slice(0, sepIdx));
            const pid = qId.slice(sepIdx + 2);
            const pageObj = tierStates[tIdx]?.allById.get(pid);
            if (pageObj) entries.push({ tierIdx: tIdx, page: pageObj });
        }
        return entries;
    };

    const rawKnowerText = typeof knowerContextText === 'string'
        ? knowerContextText
        : String(fallbackKnowerText || '');
    const rawLatestNorm = rawKnowerText
        .normalize('NFC')
        .replace(/[’']/g, "'");

    // Filter each tier in descending precedence order (`Chat > Character/Group > Global`)
    // via O(log N) SQL `EXISTS(...)` pre-filtering and enforce `title_key` override precedence across tiers
    // (with muted-override fallback).
    // Titles containing `#` use exact title shadowing so `"Chain-Locker #14"` never shadows `"Chain-Locker"`.
    const seenTitleKeys = new Set();
    const allAllowedPageRecs = [];

    for (const ts of tierStates) {
        const tierIdentityKeys = _filterTierIdentityKeysForConflicts(
            activeIdentityKeys,
            activeCanonicalTitleKeys,
            ts.allPages,
            allCorpusPages,
        );
        const sqlAllowedIds = new Set(ts.tierEntry.index.queryAllowedPageIdsSql({
            characterMode,
            activeIdentityKeys: tierIdentityKeys,
            requiredTags: tags,
            excludedTags: excludeTags,
            entityTypes,
            disabledRelPaths: ts.tierEntry.disabledSet,
        }));

        for (const page of ts.allPages) {
            const shadowKey = _shadowTitleKey(page);
            if (shadowKey && seenTitleKeys.has(shadowKey)) {
                continue;
            }
            let allowed = sqlAllowedIds.has(page.pageId);
            if (allowed && page.visibility === 'secret' && characterMode === 'world_narrator') {
                const knowerTerms = [];
                for (const rawKnower of page.knownBy) {
                    const k = normalizeLookupKey(rawKnower);
                    if (!k) continue;
                    knowerTerms.push(rawKnower);
                    for (const { tierIdx: kTierIdx, page: knowerPage } of resolveKnowerEntriesCrossTier(rawKnower)) {
                        knowerTerms.push(
                            ..._collectUnambiguousKnowerTermsForPage(knowerPage, kTierIdx, allUnifiedPageEntries),
                        );
                    }
                }
                allowed = isKnowerTermInLatest(knowerTerms, rawLatestNorm);
            }

            if (allowed) {
                const qPageId = `${ts.tIdx}::${page.pageId}`;
                const pageRec = {
                    qPageId,
                    tIdx: ts.tIdx,
                    tierEntry: ts.tierEntry,
                    page,
                };
                ts.allowedPages.push(pageRec);
                ts.allowedPageIds.add(page.pageId);
                ts.allowedById.set(page.pageId, pageRec);
                allAllowedPageRecs.push(pageRec);
            }
        }

        // Register surviving shadow keys AFTER filtering this tier so same-tier duplicate titles stay intact.
        for (const pageRec of ts.allowedPages) {
            const shadowKey = _shadowTitleKey(pageRec.page);
            if (shadowKey) {
                seenTitleKeys.add(shadowKey);
            }
        }
    }

    // Build cross-tier lookup map in descending tier precedence:
    // non-`#` titleKey/relPath and exact `#` titles first, then `#`-truncated fallback, then aliases & pageId.
    const unifiedByLookupKey = new Map();
    for (const ts of tierStates) {
        for (const pageRec of ts.allowedPages) {
            const { page } = pageRec;
            const titleHasHash = String(page.title ?? '').includes('#');
            if (!titleHasHash && page.titleKey && !unifiedByLookupKey.has(page.titleKey)) {
                unifiedByLookupKey.set(page.titleKey, pageRec);
            } else if (titleHasHash) {
                const exactTitleKey = normExactTarget(page.title);
                if (exactTitleKey && !unifiedByLookupKey.has(exactTitleKey)) {
                    unifiedByLookupKey.set(exactTitleKey, pageRec);
                }
            }
            const relKey = normalizeLookupKey(page.relPath);
            if (relKey && !String(page.relPath ?? '').includes('#') && !unifiedByLookupKey.has(relKey)) {
                unifiedByLookupKey.set(relKey, pageRec);
            }
        }
    }
    for (const ts of tierStates) {
        for (const pageRec of ts.allowedPages) {
            const { page } = pageRec;
            if (page.titleKey && !unifiedByLookupKey.has(page.titleKey)) {
                unifiedByLookupKey.set(page.titleKey, pageRec);
            }
            const relKey = normalizeLookupKey(page.relPath);
            if (relKey && !unifiedByLookupKey.has(relKey)) {
                unifiedByLookupKey.set(relKey, pageRec);
            }
        }
    }
    for (const ts of tierStates) {
        for (const pageRec of ts.allowedPages) {
            const { page } = pageRec;
            for (const alias of page.aliases) {
                const k = normalizeLookupKey(alias);
                if (k && !unifiedByLookupKey.has(k)) unifiedByLookupKey.set(k, pageRec);
            }
            const idKey = normalizeLookupKey(page.pageId);
            if (idKey && !unifiedByLookupKey.has(idKey)) unifiedByLookupKey.set(idKey, pageRec);
        }
    }

    return {
        tierStates,
        activeCharQPageIds,
        allAllowedPageRecs,
        unifiedByLookupKey,
    };
}

function _shadowTitleKey(page) {
    const title = String(page?.title ?? '');
    if (title.includes('#')) {
        return `exact:${normExactTarget(title)}`;
    }
    return page?.titleKey || normExactTarget(title);
}

function normExactTarget(value) {
    return String(value ?? '')
        .normalize('NFC')
        .trim()
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

function normRelPathTarget(value) {
    return String(value ?? '')
        .normalize('NFC')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .trim();
}

function _lookupExactTargetInAllowed(allAllowedPageRecs, candidate, { allowTitleKeyFallback = true } = {}) {
    if (!candidate || allAllowedPageRecs.length === 0) return null;

    // 1. Exact `relPath` match (exact case, then case-insensitive; also `.md` suffix if omitted).
    const candRel = normRelPathTarget(candidate);
    if (candRel) {
        const candRelLower = candRel.toLowerCase();
        for (const rec of allAllowedPageRecs) {
            if (normRelPathTarget(rec.page.relPath) === candRel) return rec;
        }
        for (const rec of allAllowedPageRecs) {
            if (normRelPathTarget(rec.page.relPath).toLowerCase() === candRelLower) return rec;
        }
        if (!candRelLower.endsWith('.md')) {
            const candRelMd = `${candRel}.md`;
            const candRelMdLower = `${candRelLower}.md`;
            for (const rec of allAllowedPageRecs) {
                if (normRelPathTarget(rec.page.relPath) === candRelMd) return rec;
            }
            for (const rec of allAllowedPageRecs) {
                if (normRelPathTarget(rec.page.relPath).toLowerCase() === candRelMdLower) return rec;
            }
        }
    }

    // 2. Exact `pageId` match (exact case, then case-insensitive).
    const candIdLower = candidate.toLowerCase();
    for (const rec of allAllowedPageRecs) {
        if (rec.page.pageId === candidate) return rec;
    }
    for (const rec of allAllowedPageRecs) {
        if (rec.page.pageId.toLowerCase() === candIdLower) return rec;
    }

    // 3. Exact literal `title` match first; fallback to `titleKey === normalizeLookupKey(candidate)`
    //    only for non-`#` candidates against non-`#` titles (so `"Chain-Locker"` never matches `"Chain-Locker #14"`).
    const candExact = normExactTarget(candidate);
    for (const rec of allAllowedPageRecs) {
        if (normExactTarget(rec.page.title) === candExact) return rec;
    }
    if (!candidate.includes('#') && allowTitleKeyFallback) {
        const candLookup = normalizeLookupKey(candidate);
        if (candLookup) {
            for (const rec of allAllowedPageRecs) {
                if (!String(rec.page.title ?? '').includes('#') && rec.page.titleKey === candLookup) {
                    return rec;
                }
            }
        }
    }

    // 4. Exact literal `aliases` match.
    for (const rec of allAllowedPageRecs) {
        if (rec.page.aliases.some(a => normExactTarget(a) === candExact)) return rec;
    }

    // 5. Unambiguous normalized file-stem match.
    const candStem = normExactTarget(candidate.replace(/\.md$/i, ''));
    if (candStem) {
        const matches = allAllowedPageRecs.filter(
            rec => normExactTarget(path.posix.basename(rec.page.relPath, '.md')) === candStem,
        );
        if (matches.length === 1) return matches[0];
    }

    return null;
}

function _resolveAllowedTargetPage(allAllowedPageRecs, rawTarget) {
    const trimmed = String(rawTarget ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
    const pipeIdx = trimmed.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
    if (!withoutAlias) {
        return { pageRec: null, fragment: '' };
    }

    const directHit = _lookupExactTargetInAllowed(allAllowedPageRecs, withoutAlias, { allowTitleKeyFallback: true });
    if (directHit) {
        return { pageRec: directHit, fragment: '' };
    }

    if (withoutAlias.includes('#')) {
        for (const allowTitleKeyFallback of [false, true]) {
            let searchEnd = withoutAlias.length;
            while (searchEnd > 0) {
                const hashIdx = withoutAlias.lastIndexOf('#', searchEnd - 1);
                if (hashIdx < 0) break;
                const isNonDelimiterHash =
                    hashIdx === 0
                    || hashIdx === withoutAlias.length - 1
                    || withoutAlias[hashIdx + 1] === '#'
                    || /\s/.test(withoutAlias[hashIdx + 1])
                    || (/\s/.test(withoutAlias[hashIdx - 1]) && /^\d/.test(withoutAlias.slice(hashIdx + 1)));
                if (!isNonDelimiterHash) {
                    const baseTarget = withoutAlias.slice(0, hashIdx).trim();
                    const fragment = withoutAlias.slice(hashIdx + 1).trim();
                    if (baseTarget) {
                        const splitHit = _lookupExactTargetInAllowed(allAllowedPageRecs, baseTarget, { allowTitleKeyFallback });
                        if (splitHit) {
                            return { pageRec: splitHit, fragment };
                        }
                    }
                }
                searchEnd = hashIdx;
            }
        }
    }

    return { pageRec: null, fragment: '' };
}

function _truncateSectionBodyToBudget(rawBody, safeBudget) {
    const trimmed = String(rawBody ?? '').trim();
    if (estimateTokens(trimmed) <= safeBudget) return trimmed;
    const codePoints = Array.from(trimmed);
    let lo = 0;
    let hi = codePoints.length;
    let best = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = mid < codePoints.length
            ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
            : codePoints.join('');
        if (estimateTokens(candidate) <= safeBudget) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best || '...';
}

/**
 * Runs `<15ms` passive 4-Signal Hybrid Retrieval pooled across 1..N active vault tiers
 * (`Chat > Character/Group > Global`) inside ONE shared `tokenBudget` (`<= 800` default).
 */
export async function queryVaultsUnified({
    tiers = [],
    queryText = '',
    latestTurnText = '',
    priorContextText = '',
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = undefined,
    includeConstant = true,
    tokenBudget = 800,
    maxPrimarySections = 5,
    expandHops = 1,
    rrfK = 60,
    tags = null,
    excludeTags = null,
    entityTypes = null,
    enableWorldDirector = false,
    excludeDirectorPageIds = [],
    requireEmbeddings = !isEphemeralDbDriver,
} = {}) {
    const t0 = performance.now();

    const safeBudget = Number.isFinite(Number(tokenBudget)) && Number(tokenBudget) >= 40
        ? Math.floor(Number(tokenBudget))
        : 800;
    const safeMaxPrimary = Number.isFinite(Number(maxPrimarySections)) && Number(maxPrimarySections) >= 1
        ? Math.floor(Number(maxPrimarySections))
        : 5;
    const safeExpandHops = Number.isFinite(Number(expandHops)) && Number(expandHops) > 0
        ? Math.floor(Number(expandHops))
        : 0;
    const safeRrfK = Number.isFinite(Number(rrfK)) && Number(rrfK) > 0
        ? Number(rrfK)
        : 60;

    // 1. Validate, stably sort by descending tier precedence, and deduplicate by `index.dbPath`.
    const dedupedTiers = _normalizeAndSortTiers(tiers);

    const trimmedLatest = String(latestTurnText ?? '').normalize('NFC').trim();
    const rawLatest = trimmedLatest || String(queryText ?? '').normalize('NFC').trim();
    const rawPrior = trimmedLatest ? String(priorContextText ?? '').normalize('NFC').trim() : '';
    if (dedupedTiers.length === 0 || !rawLatest) {
        const firstEmbedder = dedupedTiers[0]?.index?.embedder ?? null;
        return {
            injectedPrompt: '',
            hits: [],
            neighborSummaries: [],
            tokenEstimate: 0,
            pinnedCount: 0,
            pinnedTokenEstimate: 0,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut: true,
            directorHook: null,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: firstEmbedder?.mode ?? 'lexical',
                embedderFallbackReason: firstEmbedder?.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                directorHook: null,
            },
        };
    }

    const latestFtsTokens = buildSafeFts5Query(rawLatest);
    const ftsTermCount = latestFtsTokens ? latestFtsTokens.split(' OR ').length : 0;
    const needsPriorContext = Boolean(
        rawPrior &&
        rawLatest.length <= 110 &&
        ftsTermCount <= 2 &&
        CROSS_TURN_FOLLOWUP_RE.test(rawLatest),
    );
    const cleanQuery = needsPriorContext
        ? `${rawPrior.slice(-260)}\n${rawLatest}`
        : rawLatest;

    // 2. Open/sync tiers, resolve cross-tier activeCharacter + known_by, and apply tier precedence.
    const {
        tierStates,
        activeCharQPageIds,
        allAllowedPageRecs,
        unifiedByLookupKey,
    } = await _loadUnifiedTiersAndVisibility({
        dedupedTiers,
        activeCharacter,
        characterMode,
        knowerContextText,
        fallbackKnowerText: rawLatest,
        requireEmbeddings,
        tags,
        excludeTags,
        entityTypes,
    });

    if (allAllowedPageRecs.length === 0) {
        const firstEmbedder = dedupedTiers[0]?.index?.embedder ?? null;
        return {
            injectedPrompt: '',
            hits: [],
            neighborSummaries: [],
            tokenEstimate: 0,
            pinnedCount: 0,
            pinnedTokenEstimate: 0,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut: true,
            directorHook: null,
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: firstEmbedder?.mode ?? 'lexical',
                embedderFallbackReason: firstEmbedder?.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                directorHook: null,
            },
        };
    }

    // Load surviving sections keyed by `${tIdx}::${section_id}` and `${tIdx}::${page_id}`.
    const sectionsById = new Map();
    const sectionsByPage = new Map();
    const sectionsByTier = new Map();

    for (const ts of tierStates) {
        const tierSecs = [];
        const rows = ts.tierEntry.index.db
            .prepare('SELECT section_id, page_id, section_ord, heading_path, context_header, raw_body, token_estimate, embedding_f32 FROM sections')
            .all();
        for (const sec of rows) {
            if (!ts.allowedPageIds.has(sec.page_id)) continue;
            const pageRec = ts.allowedById.get(sec.page_id);
            if (!pageRec) continue;
            const qPageId = pageRec.qPageId;
            const qSecId = `${ts.tIdx}::${sec.section_id}`;
            const secRec = {
                qSecId,
                qPageId,
                tIdx: ts.tIdx,
                tierEntry: ts.tierEntry,
                page: pageRec.page,
                sec,
            };
            sectionsById.set(qSecId, secRec);
            if (!sectionsByPage.has(qPageId)) sectionsByPage.set(qPageId, []);
            sectionsByPage.get(qPageId).push(secRec);
            tierSecs.push(secRec);
        }
        sectionsByTier.set(ts.tIdx, tierSecs);
    }

    const totalAllowedPages = allAllowedPageRecs.length;
    const totalAllowedSections = sectionsById.size;

    const renderPrompt = (hitsList, neighborsList = [], directorBlock = '') =>
        renderFormattedPrompt(hitsList, neighborsList, h => h.qPageId, directorBlock);

    const mapHit = h => ({
        sectionId: h.section.section_id,
        pageId: h.page.pageId,
        title: h.page.title,
        headingPath: h.section.heading_path,
        isConstant: Boolean(h.isConstant),
        rrfScore: Number(h.rrfScore.toFixed(5)),
        rAlias: h.rAlias,
        rFts: h.rFts,
        rDense: h.rDense,
        bm25: Number(h.bm25.toFixed(3)),
        cosine: Number(h.cosine.toFixed(4)),
        tier: h.tierEntry.tier,
        vaultId: h.tierEntry.vaultId,
    });

    // Collect active constant/pinned pages & all their sections in canonical document order (`section_ord ASC`),
    // unless `includeConstant === false` (agentic search mode).
    const constantQPageIds = new Set();
    let activeConstantPageRecs = [];
    const pinnedHits = [];
    let pinnedCount = 0;
    if (includeConstant !== false) {
        activeConstantPageRecs = allAllowedPageRecs
            .filter(rec => rec.tierEntry.pinnedSet.has(rec.page.relPath) || (rec.page.isConstant && !rec.tierEntry.unpinnedSet.has(rec.page.relPath)))
            .sort((a, b) => (a.tIdx - b.tIdx) || a.page.relPath.localeCompare(b.page.relPath));

        for (const pageRec of activeConstantPageRecs) {
            constantQPageIds.add(pageRec.qPageId);
            const pageSecs = (sectionsByPage.get(pageRec.qPageId) ?? [])
                .slice()
                .sort((a, b) => a.sec.section_ord - b.sec.section_ord);
            if (pageSecs.length === 0) continue;
            pinnedCount += 1;
            for (const secRec of pageSecs) {
                pinnedHits.push({
                    qSecId: secRec.qSecId,
                    qPageId: secRec.qPageId,
                    tIdx: secRec.tIdx,
                    tierEntry: secRec.tierEntry,
                    section: secRec.sec,
                    page: secRec.page,
                    isConstant: true,
                    rrfScore: 0,
                    rAlias: null,
                    rFts: null,
                    rDense: null,
                    bm25: 0,
                    cosine: 0,
                });
            }
        }
    }
    const pinnedTokenEstimate = pinnedHits.length > 0
        ? estimateTokens(renderPrompt(pinnedHits, []))
        : 0;

    // Precompute section structural quality, entity-anchor checker & allowed-graph in-degree
    const normalizedQuery = cleanQuery.normalize('NFC').replace(/[’']/g, "'");
    const sectionQualityById = new Map();
    for (const secRec of sectionsById.values()) {
        sectionQualityById.set(secRec.qSecId, analyzeSectionBody(secRec.sec.raw_body));
    }
    const isEntityAnchoredForSection = createEntityAnchorChecker(normalizedQuery, {
        totalAllowedPages,
        totalAllowedSections,
    });
    const inDegreeByPage = new Map();
    let maxInDegree = 0;
    if (totalAllowedPages > 6) {
        const seenInPairs = new Set();
        for (const ts of tierStates) {
            for (const row of ts.tierEntry.index.db.prepare('SELECT from_page_id, to_target_key FROM page_links').all()) {
                const srcPageRec = ts.allowedById.get(row.from_page_id);
                if (!srcPageRec) continue;
                const targetPageRec = unifiedByLookupKey.get(row.to_target_key);
                if (!targetPageRec || targetPageRec.qPageId === srcPageRec.qPageId) continue;
                const pairKey = `${srcPageRec.qPageId}\0${targetPageRec.qPageId}`;
                if (seenInPairs.has(pairKey)) continue;
                seenInPairs.add(pairKey);
                const next = (inDegreeByPage.get(targetPageRec.qPageId) ?? 0) + 1;
                inDegreeByPage.set(targetPageRec.qPageId, next);
                if (next > maxInDegree) maxInDegree = next;
            }
        }
    }

    // --- Signal B: Pooled SQLite FTS5 Sparse BM25 ---
    const {
        expressions: ftsExpressions,
        individualTerms: ftsIndividualTerms,
        contentExpressions,
        contentTerms,
    } = extractSearchTerms(cleanQuery);
    const ftsQuery = ftsExpressions.join(' OR ');
    const ftsRankBySection = new Map();
    const ftsScoreBySection = new Map();
    const contentBm25BySection = new Map();
    let topBm25 = 0;
    let topContentBm25 = 0;
    let topSectionContentMatchedTerms = 0;

    if (ftsQuery) {
        const pooledFts = [];
        const smallTierDataByIdx = new Map();
        const getSmallTierData = (tIdx, tierSections) => {
            if (smallTierDataByIdx.has(tIdx)) return smallTierDataByIdx.get(tIdx);
            const entryByQSecId = new Map();
            const corpusEntries = [];
            let totalBodyLen = 0;
            for (const sr of tierSections) {
                const entry = buildSectionTokenEntry(sr.page, sr.sec);
                entryByQSecId.set(sr.qSecId, entry);
                corpusEntries.push(entry);
                totalBodyLen += entry.bodyTokens.length;
            }
            const avgBodyLen = Math.max(1, totalBodyLen / Math.max(1, corpusEntries.length));
            const activeTerms = filterActiveTerms(ftsIndividualTerms, { isSmallCorpus: true });
            const data = { entryByQSecId, corpusEntries, avgBodyLen, activeTerms };
            smallTierDataByIdx.set(tIdx, data);
            return data;
        };

        for (const ts of tierStates) {
            const tierSections = sectionsByTier.get(ts.tIdx) ?? [];
            const isSmallTier = tierSections.length > 0 && tierSections.length < 8;
            const ftsRows = ts.tierEntry.index.db.prepare(`
                SELECT section_id, (-bm25(sections_fts, 6.0, 5.0, 2.5, 1.0)) AS score
                FROM sections_fts
                WHERE sections_fts MATCH ?
                ORDER BY score DESC
                LIMIT 80
            `).all(ftsQuery);
            for (const row of ftsRows) {
                const qSecId = `${ts.tIdx}::${row.section_id}`;
                const secRec = sectionsById.get(qSecId);
                if (!secRec) continue;
                const secQuality = sectionQualityById.get(qSecId);
                const pageSecCount = (sectionsByPage.get(secRec.qPageId) ?? []).length;
                if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
                let s = Number(row.score) || 0;
                if (isSmallTier) {
                    const data = getSmallTierData(ts.tIdx, tierSections);
                    const candidateEntry = data.entryByQSecId.get(qSecId);
                    s = computeSmallVaultBm25Plus({
                        activeTerms: data.activeTerms,
                        candidateEntry,
                        corpusEntries: data.corpusEntries,
                        avgBodyLen: data.avgBodyLen,
                    });
                    if (s <= 0) continue;
                } else if (s < 0.5) {
                    continue;
                }
                pooledFts.push({ qSecId, rawSectionId: row.section_id, secRec, score: s, tIdx: ts.tIdx, isSmallTier });
            }
        }
        pooledFts.sort((a, b) => (b.score - a.score) || (a.tIdx - b.tIdx));
        const topPooledFts = pooledFts.slice(0, 40);

        const contentScoresByTier = new Map();
        if (topPooledFts.length > 0 && contentExpressions.length > 0 && contentExpressions.length < ftsExpressions.length) {
            const contentFtsQuery = contentExpressions.join(' OR ');
            const activeTierIndices = new Set(topPooledFts.map(item => item.tIdx));
            for (const tIdx of activeTierIndices) {
                const ts = tierStates[tIdx];
                const tierSections = sectionsByTier.get(tIdx) ?? [];
                const isSmallTier = tierSections.length > 0 && tierSections.length < 8;
                const contentRows = ts.tierEntry.index.db.prepare(`
                    SELECT section_id, (-bm25(sections_fts, 6.0, 5.0, 2.5, 1.0)) AS score
                    FROM sections_fts
                    WHERE sections_fts MATCH ?
                `).all(contentFtsQuery);
                const scoreMap = new Map();
                for (const r of contentRows) {
                    const cs = Number(r.score) || 0;
                    if (isSmallTier || cs >= 0.5) {
                        scoreMap.set(r.section_id, cs);
                    }
                }
                contentScoresByTier.set(tIdx, scoreMap);
            }
        }

        topPooledFts.forEach((item, idx) => {
            if (item.score > topBm25) topBm25 = item.score;
            ftsScoreBySection.set(item.qSecId, item.score);
            ftsRankBySection.set(item.qSecId, idx + 1);

            let secContentBm25 = 0;
            if (contentExpressions.length === 0) {
                secContentBm25 = 0;
            } else if (contentExpressions.length === ftsExpressions.length) {
                secContentBm25 = item.score;
            } else if (item.isSmallTier) {
                const scoreMap = contentScoresByTier.get(item.tIdx);
                secContentBm25 = scoreMap?.has(item.rawSectionId) ? item.score : 0;
            } else {
                const scoreMap = contentScoresByTier.get(item.tIdx);
                secContentBm25 = scoreMap?.get(item.rawSectionId) ?? 0;
            }

            if (secContentBm25 > 0) {
                contentBm25BySection.set(item.qSecId, secContentBm25);
                if (secContentBm25 > topContentBm25) topContentBm25 = secContentBm25;

                const { page, sec } = item.secRec;
                const tokenEntry = smallTierDataByIdx.get(item.tIdx)?.entryByQSecId.get(item.qSecId) ?? null;
                const contentMatchedTerms = Math.max(1, countTermMatches(contentTerms, page, sec, {
                    isSmallCorpus: true,
                    tokenEntry,
                }));
                if (contentMatchedTerms > topSectionContentMatchedTerms) {
                    topSectionContentMatchedTerms = contentMatchedTerms;
                }
            }
        });
    }

    // --- Signal C: Per-Embedder Cached CPU ONNX Dense Cosine ---
    const denseRankBySection = new Map();
    const denseScoreBySection = new Map();
    const rawDenseScoreBySection = new Map();
    let topCosine = 0;
    let anyQueryVec = false;
    const queryVecByEmbedderId = new Map();

    const tierHasEmbeddedByIdx = new Map();
    for (const ts of tierStates) {
        const tierSecs = sectionsByTier.get(ts.tIdx) ?? [];
        tierHasEmbeddedByIdx.set(ts.tIdx, tierSecs.some(secRec => Boolean(secRec.sec.embedding_f32)));
    }

    let anyEmbeddedSectionAcrossTiers = false;
    for (const ts of tierStates) {
        const embId = ts.tierEntry.index.embedder.id;
        const tierHasEmbedded = Boolean(tierHasEmbeddedByIdx.get(ts.tIdx));
        if (tierHasEmbedded) anyEmbeddedSectionAcrossTiers = true;
        if (!tierHasEmbedded || ts.tierEntry.index.embedder.mode === 'lexical') {
            if (!queryVecByEmbedderId.has(embId)) {
                queryVecByEmbedderId.set(embId, null);
            }
            continue;
        }
        if (!queryVecByEmbedderId.get(embId)) {
            const qv = await ts.tierEntry.index.embedder.embedText(cleanQuery);
            queryVecByEmbedderId.set(embId, qv ?? null);
        }
    }
    for (const ts of tierStates) {
        if (ts.tierEntry.index._closed || !ts.tierEntry.index.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    const scoredDense = [];
    for (const ts of tierStates) {
        if (!tierHasEmbeddedByIdx.get(ts.tIdx)) continue;
        const queryVec = queryVecByEmbedderId.get(ts.tierEntry.index.embedder.id);
        if (!queryVec) continue;
        anyQueryVec = true;
        const tierSecs = sectionsByTier.get(ts.tIdx) ?? [];
        for (const secRec of tierSecs) {
            if (!secRec.sec.embedding_f32) continue;
            const secQuality = sectionQualityById.get(secRec.qSecId);
            const pageSecCount = (sectionsByPage.get(secRec.qPageId) ?? []).length;
            if (isExcludedEmptyStub(secQuality, pageSecCount)) continue;
            const secVec = bufferToFloat32(secRec.sec.embedding_f32);
            if (!secVec) continue;
            let cos = cosineDotNormalized(queryVec, secVec);
            if (
                isDialogueTranscriptSubSection(secRec.sec, secQuality, { totalAllowedPages, totalAllowedSections }) &&
                !isEntityAnchoredForSection(secRec.qPageId, secRec.page, secRec.sec)
            ) {
                cos *= computeDialogueDenseCosineMultiplier(secQuality);
            }
            rawDenseScoreBySection.set(secRec.qSecId, cos);
            if (cos > topCosine) topCosine = cos;
            if (cos >= 0.26) {
                scoredDense.push({ qSecId: secRec.qSecId, cos, tIdx: ts.tIdx });
            }
        }
    }
    scoredDense.sort((a, b) => (b.cos - a.cos) || (a.tIdx - b.tIdx));
    scoredDense.slice(0, 40).forEach((item, idx) => {
        denseScoreBySection.set(item.qSecId, item.cos);
        denseRankBySection.set(item.qSecId, idx + 1);
    });

    const isLexicalMode = !anyQueryVec;
    const fallbackReasons = [...new Set(
        tierStates.map(ts => ts.tierEntry.index.embedder.fallbackReason).filter(Boolean),
    )];
    const anyNonLexicalTier = tierStates.some(ts => ts.tierEntry.index.embedder.mode !== 'lexical');
    const firstVecTier = tierStates.find(ts => Boolean(queryVecByEmbedderId.get(ts.tierEntry.index.embedder.id)));
    const effectiveEmbedderMode = isLexicalMode
        ? 'lexical'
        : (firstVecTier?.tierEntry.index.embedder.mode ?? 'transformers');
    const embedderFallbackReason = fallbackReasons.length > 0
        ? fallbackReasons.join('; ')
        : (isLexicalMode && anyNonLexicalTier
            ? (anyEmbeddedSectionAcrossTiers ? 'Embedding unavailable; fell back to lexical mode.' : 'Embeddings pending sync; using lexical search.')
            : null);

    // --- Signal A: Title, Alias & Meaningful Heading Gazetteer Match (Section-Aware) ---
    const usePageDfDamping = totalAllowedPages > 6;
    const useHeadingDfDamping = totalAllowedPages > 6 || totalAllowedSections >= 20;
    const getTermDf = createFilteredDfCounter(
        allAllowedPageRecs,
        rec => rec.qPageId,
        rec => rec.page,
        sectionsByPage,
        sr => sr.sec,
    );
    const gazetteerMatchedPages = [];

    for (const pageRec of allAllowedPageRecs) {
        const { page } = pageRec;
        const candidates = [page.title, ...page.aliases]
            .map(s => String(s ?? '').normalize('NFC').trim().replace(/[’']/g, "'"))
            .filter(s => (CJK_SCRIPT_RE.test(s) ? s.length >= 2 : s.length >= 3))
            .sort((a, b) => b.length - a.length);

        let bestMatch = null;
        for (const term of candidates) {
            if (!matchesGazetteerTerm(term, normalizedQuery)) continue;
            const dfInfo = usePageDfDamping ? getTermDf(term) : { pageDf: 0, pageDfRatio: 0 };
            const damping = usePageDfDamping
                ? computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 })
                : 1.0;
            const cand = {
                matchLen: term.length,
                damping,
                dfRatio: dfInfo.pageDfRatio,
            };
            if (
                !bestMatch ||
                cand.damping > bestMatch.damping + 1e-6 ||
                (Math.abs(cand.damping - bestMatch.damping) <= 1e-6 && cand.dfRatio < bestMatch.dfRatio - 1e-6) ||
                (Math.abs(cand.damping - bestMatch.damping) <= 1e-6 && Math.abs(cand.dfRatio - bestMatch.dfRatio) <= 1e-6 && cand.matchLen > bestMatch.matchLen)
            ) {
                bestMatch = cand;
            }
            if (!usePageDfDamping) break;
        }
        if (bestMatch) {
            gazetteerMatchedPages.push({
                pageRec,
                matchLen: bestMatch.matchLen,
                damping: bestMatch.damping,
                dfRatio: bestMatch.dfRatio,
            });
        }
    }
    gazetteerMatchedPages.sort((a, b) =>
        (Math.abs(b.damping - a.damping) > 1e-6 ? b.damping - a.damping : 0) ||
        (Math.abs(a.dfRatio - b.dfRatio) > 1e-6 ? a.dfRatio - b.dfRatio : 0) ||
        (b.matchLen - a.matchLen) ||
        (a.pageRec.tIdx - b.pageRec.tIdx) ||
        a.pageRec.qPageId.localeCompare(b.pageRec.qPageId),
    );

    const aliasBoostBySection = new Map();
    const aliasRankBySection = new Map();
    let pageRank = 1;
    for (const { pageRec, damping } of gazetteerMatchedPages) {
        const currentRank = pageRank++;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(pageRec.qPageId);
        const selfMult = (isSelfCard ? 0.45 : 1.0) * damping;

        const pageSecs = (sectionsByPage.get(pageRec.qPageId) ?? []).slice();
        const pageSecCount = pageSecs.length;
        pageSecs.sort((a, b) => {
            const navA = isLowValueSubSectionStub(a.sec, sectionQualityById.get(a.qSecId), pageSecCount) ? 1 : 0;
            const navB = isLowValueSubSectionStub(b.sec, sectionQualityById.get(b.qSecId), pageSecCount) ? 1 : 0;
            if (navA !== navB) return navA - navB;
            const scoreA = (ftsScoreBySection.get(a.qSecId) ?? 0) + (denseScoreBySection.get(a.qSecId) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.qSecId) ?? 0) + (denseScoreBySection.get(b.qSecId) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.sec.section_ord - b.sec.section_ord;
        });

        if (pageSecs[0]) {
            const sec0NavMult = isLowValueSubSectionStub(pageSecs[0].sec, sectionQualityById.get(pageSecs[0].qSecId), pageSecCount) ? 0.35 : 1.0;
            aliasRankBySection.set(pageSecs[0].qSecId, currentRank);
            aliasBoostBySection.set(pageSecs[0].qSecId, (1.45 * selfMult * sec0NavMult) / (safeRrfK + currentRank));
        }
        if (!isSelfCard && pageSecs[1] && !isLowValueSubSectionStub(pageSecs[1].sec, sectionQualityById.get(pageSecs[1].qSecId), pageSecCount) && (pageSecs[1].sec.token_estimate ?? 0) >= 22) {
            const sec2Id = pageSecs[1].qSecId;
            const suppressOverviewRedundantBoost = pageSecs[0].sec.section_ord > 0 && pageSecs[1].sec.section_ord === 0;
            const hasIndependentMatch =
                (ftsScoreBySection.get(sec2Id) ?? 0) >= 1.5 ||
                (denseScoreBySection.get(sec2Id) ?? 0) >= 0.30;
            if (!suppressOverviewRedundantBoost && hasIndependentMatch) {
                aliasRankBySection.set(sec2Id, currentRank + 1);
                aliasBoostBySection.set(sec2Id, (0.45 * selfMult) / (safeRrfK + currentRank + 1));
            }
        }
    }

    // Map meaningful leaf section headings (for monolithic compendiums without pre-splitting).
    const headingGroupsMap = new Map();
    for (const pageRec of allAllowedPageRecs) {
        const pageSecs = sectionsByPage.get(pageRec.qPageId) ?? [];
        const pageSecCount = pageSecs.length;
        for (const secRec of pageSecs) {
            const secQuality = sectionQualityById.get(secRec.qSecId);
            if (isExcludedEmptyStub(secQuality, pageSecCount) || isLowValueSubSectionStub(secRec.sec, secQuality, pageSecCount)) {
                continue;
            }
            const leaf = extractMeaningfulLeafHeading(secRec.sec.heading_path, pageRec.page.title);
            if (!leaf) continue;
            const depthMult = getHeadingDepthMultiplier(secRec.sec.heading_path, {
                totalAllowedPages,
                totalAllowedSections,
            });
            const depthBucket = depthMult < 0.5 ? 'deep' : (depthMult < 0.9 ? 'mid' : 'top');
            const groupKey = `${pageRec.qPageId}\0${leaf.toLowerCase()}\0${depthBucket}`;
            if (!headingGroupsMap.has(groupKey)) {
                headingGroupsMap.set(groupKey, { pageRec, leaf, depthMult, isDeep: depthMult < 0.5, sections: [] });
            }
            headingGroupsMap.get(groupKey).sections.push(secRec);
        }
    }

    const gazetteerMatchedHeadingGroups = [];
    for (const group of headingGroupsMap.values()) {
        if (!matchesGazetteerTerm(group.leaf, normalizedQuery)) continue;
        let maxFtsPlusDense = -Infinity;
        let firstOrd = Infinity;
        for (const secRec of group.sections) {
            const score = (ftsScoreBySection.get(secRec.qSecId) ?? 0) + (denseScoreBySection.get(secRec.qSecId) ?? 0) * 10;
            if (score > maxFtsPlusDense) maxFtsPlusDense = score;
            if (secRec.sec.section_ord < firstOrd) firstOrd = secRec.sec.section_ord;
        }
        let damping = 1.0;
        let dfRatio = 0;
        if (useHeadingDfDamping) {
            const dfInfo = getTermDf(group.leaf);
            if (totalAllowedPages > 6) {
                dfRatio = dfInfo.pageDfRatio;
                damping = computeSoftDfDamping(dfInfo.pageDf, totalAllowedPages, { knee: 0.18, floor: 0.30 });
            } else {
                dfRatio = dfInfo.sectionDfRatio;
                damping = computeSoftDfDamping(dfInfo.sectionDf, totalAllowedSections, { knee: 0.08, floor: 0.30 });
            }
        }
        const effectiveWeight = damping * group.depthMult;
        gazetteerMatchedHeadingGroups.push({
            ...group,
            matchLen: group.leaf.length,
            maxFtsPlusDense,
            firstOrd,
            damping,
            dfRatio,
            effectiveWeight,
        });
    }
    gazetteerMatchedHeadingGroups.sort((a, b) =>
        (Math.abs(b.effectiveWeight - a.effectiveWeight) > 1e-6 ? b.effectiveWeight - a.effectiveWeight : 0) ||
        (Math.abs(a.dfRatio - b.dfRatio) > 1e-6 ? a.dfRatio - b.dfRatio : 0) ||
        (b.matchLen - a.matchLen) ||
        (b.maxFtsPlusDense - a.maxFtsPlusDense) ||
        (a.firstOrd - b.firstOrd) ||
        (a.pageRec.tIdx - b.pageRec.tIdx) ||
        a.pageRec.qPageId.localeCompare(b.pageRec.qPageId) ||
        a.leaf.localeCompare(b.leaf),
    );

    let nextRank = pageRank;
    for (const group of gazetteerMatchedHeadingGroups) {
        const groupRank = nextRank++;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(group.pageRec.qPageId);
        const selfMult = (isSelfCard ? 0.45 : 1.0) * group.effectiveWeight;

        const groupSecs = group.sections.slice().sort((a, b) => {
            const scoreA = (ftsScoreBySection.get(a.qSecId) ?? 0) + (denseScoreBySection.get(a.qSecId) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.qSecId) ?? 0) + (denseScoreBySection.get(b.qSecId) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.sec.section_ord - b.sec.section_ord;
        });

        groupSecs.forEach((secRec, idx) => {
            if (group.isDeep && idx > 0) {
                const hasIndependentMatch =
                    (ftsScoreBySection.get(secRec.qSecId) ?? 0) >= 1.5 ||
                    (denseScoreBySection.get(secRec.qSecId) ?? 0) >= 0.30;
                if (idx > 1 || !hasIndependentMatch) return;
            }
            const secRank = groupRank + idx;
            const secBoost = idx === 0
                ? (1.45 * selfMult) / (safeRrfK + groupRank)
                : (0.45 * selfMult) / (safeRrfK + groupRank + idx);
            if (!aliasBoostBySection.has(secRec.qSecId) || secBoost > aliasBoostBySection.get(secRec.qSecId)) {
                aliasBoostBySection.set(secRec.qSecId, secBoost);
                aliasRankBySection.set(secRec.qSecId, secRank);
            }
        });
    }

    const totalGazetteerHits = gazetteerMatchedPages.length + gazetteerMatchedHeadingGroups.length;

    // --- Zero-Noise Chitchat Gate ---
    let hasCorroboratedSection = false;
    if (!isLexicalMode) {
        for (const [secId, secContentBm25] of contentBm25BySection.entries()) {
            if (secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(secId) ?? 0) >= 0.22) {
                hasCorroboratedSection = true;
                break;
            }
        }
    }
    const hasStrongSignal = isLexicalMode
        ? (
            totalGazetteerHits > 0 ||
            (topSectionContentMatchedTerms >= 2 && topContentBm25 >= 3.5) ||
            topContentBm25 >= 6.0
        )
        : (
            totalGazetteerHits > 0 ||
            topCosine >= 0.36 ||
            hasCorroboratedSection ||
            (topContentBm25 >= 5.0 && topCosine >= 0.10) ||
            topContentBm25 >= 6.0
        );

    if (!hasStrongSignal) {
        if (pinnedHits.length === 0) {
            return {
                injectedPrompt: '',
                hits: [],
                neighborSummaries: [],
                tokenEstimate: 0,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
                latencyMs: Number((performance.now() - t0).toFixed(2)),
                gatedOut: true,
                directorHook: null,
                telemetry: {
                    topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                    topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                    gazetteerHits: 0,
                    effectiveEmbedderMode,
                    embedderFallbackReason,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    directorHook: null,
                },
            };
        }
        const pinnedPrompt = renderPrompt(pinnedHits, []);
        return {
            injectedPrompt: pinnedPrompt,
            hits: pinnedHits.map(mapHit),
            neighborSummaries: [],
            tokenEstimate: pinnedTokenEstimate,
            pinnedCount,
            pinnedTokenEstimate,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut: false,
            directorHook: null,
            telemetry: {
                topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                gazetteerHits: 0,
                effectiveEmbedderMode,
                embedderFallbackReason,
                pinnedCount,
                pinnedTokenEstimate,
                directorHook: null,
            },
        };
    }

    // --- Signal D: Weighted Reciprocal Rank Fusion (RRF) ---
    const hasSpecificGazetteerHit =
        gazetteerMatchedPages.some(m => m.damping >= 0.70) ||
        gazetteerMatchedHeadingGroups.some(g => g.damping >= 0.70 && !g.isDeep);
    const isBroadQuery = !hasSpecificGazetteerHit && topContentBm25 < 12.0;

    const candidateIds = new Set([
        ...aliasBoostBySection.keys(),
        ...ftsRankBySection.keys(),
        ...denseRankBySection.keys(),
    ]);

    const fused = [];
    for (const qSecId of candidateIds) {
        const secRec = sectionsById.get(qSecId);
        if (!secRec) continue;
        const rAlias = aliasRankBySection.get(qSecId);
        const rFts = ftsRankBySection.get(qSecId);
        const rDense = denseRankBySection.get(qSecId);

        let rrfScore = aliasBoostBySection.get(qSecId) ?? 0;
        const bm25Val = ftsScoreBySection.get(qSecId) ?? 0;
        const cosVal = denseScoreBySection.get(qSecId) ?? 0;
        if (rFts) {
            rrfScore += 1.05 / (safeRrfK + rFts);
            if (bm25Val >= 4.5 && topBm25 > 0) {
                rrfScore += 0.009 * Math.min(1, bm25Val / Math.max(6.0, topBm25));
            }
        }
        if (rDense) {
            rrfScore += 1.10 / (safeRrfK + rDense);
            if (cosVal >= 0.45) {
                rrfScore += 0.006 * Math.min(1, (cosVal - 0.45) / 0.40);
            }
        }
        rrfScore *= computeStructuralRrfMultiplier({
            sec: secRec.sec,
            quality: sectionQualityById.get(qSecId),
            pageSectionCount: (sectionsByPage.get(secRec.qPageId) ?? []).length,
            rAlias,
            bm25Val,
            cosVal,
            isEntityAnchored: isEntityAnchoredForSection(secRec.qPageId, secRec.page, secRec.sec),
            isBroadQuery,
            inDegree: inDegreeByPage.get(secRec.qPageId) ?? 0,
            maxInDegree,
            totalAllowedPages,
            totalAllowedSections,
        });

        fused.push({
            qSecId,
            qPageId: secRec.qPageId,
            tIdx: secRec.tIdx,
            tierEntry: secRec.tierEntry,
            section: secRec.sec,
            page: secRec.page,
            rrfScore,
            rAlias: rAlias ?? null,
            rFts: rFts ?? null,
            rDense: rDense ?? null,
            bm25: bm25Val,
            cosine: cosVal,
        });
    }

    fused.sort((a, b) => (b.rrfScore - a.rrfScore) || (a.tIdx - b.tIdx));

    // --- Pass 1: Primary Sections (Single Shared Token Budget w/ Bounded Skipping & RRF Floor) ---
    const wantWorldDirector = enableWorldDirector === true && !isDirectRecallOrQuestionTurn(rawLatest);
    const isExcludedDirectorPage = wantWorldDirector
        ? _createDirectorExclusionChecker(excludeDirectorPageIds, allAllowedPageRecs, rec => rec.page)
        : null;
    const eligibleDirectorRecs = wantWorldDirector
        ? allAllowedPageRecs.filter(rec =>
            isDirectorEntityType(rec.page.entityType) &&
            !constantQPageIds.has(rec.qPageId) &&
            !isExcludedDirectorPage(rec.page),
        )
        : [];
    const dynamicPass12Budget = safeBudget;

    const hasDualSignalCandidate = fused.some(item => item.rFts !== null && item.rDense !== null);
    const isLexicalSafetyNetOnly =
        !isLexicalMode &&
        totalGazetteerHits === 0 &&
        !hasDualSignalCandidate &&
        topCosine < 0.36;
    const effectiveMaxPrimary = isLexicalSafetyNetOnly
        ? Math.min(safeMaxPrimary, topContentBm25 >= 8.0 ? 2 : 1)
        : (safeBudget > 600
            ? Math.max(safeMaxPrimary, Math.min(12, Math.floor(safeBudget / 280)))
            : safeMaxPrimary);
    const effectivePassRrfFloorRatio = isLexicalSafetyNetOnly ? 0.75 : PASS_RRF_FLOOR_RATIO;
    const reservedHopBudget = (safeExpandHops > 0 && !isLexicalSafetyNetOnly)
        ? Math.min(90, Math.floor(dynamicPass12Budget * 0.20))
        : 0;
    const primaryCap = Math.max(0, dynamicPass12Budget - reservedHopBudget);
    const maxPass1Window = effectiveMaxPrimary <= 5 ? 14 : effectiveMaxPrimary * 3;

    const selectedDynamicHits = [];
    const selectedIndices = new Set();
    const perPageSectionCount = new Map();
    let pass1Skips = 0;
    let pass1Tokens = 0;

    for (let i = 0; i < fused.length; i++) {
        if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
        const item = fused[i];
        if (constantQPageIds.has(item.qPageId)) continue;
        if (isLexicalSafetyNetOnly) {
            const secContentBm25 = contentBm25BySection.get(item.qSecId) ?? 0;
            const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(item.qSecId) ?? 0) >= 0.22;
            if (secContentBm25 < 5.0 && !isCorroborated) continue;
        }
        if (selectedDynamicHits.length > 0 && item.rrfScore < selectedDynamicHits[0].rrfScore * effectivePassRrfFloorRatio) {
            break;
        }
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(item.qPageId);
        const pageSectionCount = (sectionsByPage.get(item.qPageId) ?? []).length;
        const maxPerPage = isSelfCard
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : (safeBudget > 600 ? Math.min(effectiveMaxPrimary, 3) : 2);
        const pageCount = perPageSectionCount.get(item.qPageId) ?? 0;
        if (pageCount >= maxPerPage) continue;

        if (selectedDynamicHits.length === 0) {
            const singleTokens = estimateTokens(renderPrompt([item], []));
            selectedDynamicHits.push(
                singleTokens > safeBudget
                    ? trimSingleHitToBudget(item, safeBudget, h => h.qPageId)
                    : item,
            );
            selectedIndices.add(i);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
            pass1Tokens = estimateTokens(renderPrompt(selectedDynamicHits, []));
            continue;
        }

        if (primaryCap - pass1Tokens < PASS1_MIN_REMAINING_TOKENS) break;
        if (pass1Skips >= PASS1_MAX_SKIPS || i >= maxPass1Window) break;

        const candidateHits = [...selectedDynamicHits, item];
        const candidateTokens = estimateTokens(renderPrompt(candidateHits, []));
        if (candidateTokens <= primaryCap) {
            selectedDynamicHits.push(item);
            selectedIndices.add(i);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
            pass1Tokens = candidateTokens;
        } else {
            pass1Skips += 1;
            if (pass1Skips >= PASS1_MAX_SKIPS) break;
        }
    }

    const selectedDynamicPageIds = new Set(selectedDynamicHits.map(h => h.qPageId));
    let hasDynamicDirectorHit = selectedDynamicHits.some(h => isDirectorEntityType(h.page.entityType));
    const activePass2Ceiling = safeBudget;

    // --- Pass 2: Cross-Tier 1-Hop [[wikilink]] Bidirectional Neighbor Expansion (Query-Relevance Ranked) ---
    const neighborSummaries = [];
    const remainingNeighborSummaries = [];
    const pass2BudgetCap = Math.min(activePass2Ceiling, pass1Tokens + reservedHopBudget);
    const outStmts = tierStates.map(ts =>
        ts.tierEntry.index.db.prepare('SELECT to_target_key, relation_type FROM page_links WHERE from_page_id = ?'),
    );
    const outLinksCaches = tierStates.map(() => new Map());
    const getTierOutLinks = (tIdx, pageId) => {
        const cache = outLinksCaches[tIdx];
        let rows = cache.get(pageId);
        if (rows === undefined) {
            rows = outStmts[tIdx].all(pageId);
            cache.set(pageId, rows);
        }
        return rows;
    };
    if (safeExpandHops > 0 && !isLexicalSafetyNetOnly && selectedDynamicPageIds.size > 0) {
        const neighborCandidates = [];
        const seenNeighborPages = new Set([...constantQPageIds, ...selectedDynamicPageIds]);

        const inStmts = tierStates.map(ts =>
            ts.tierEntry.index.db.prepare('SELECT from_page_id, relation_type FROM page_links WHERE to_target_key = ?'),
        );

        // 1. Outgoing links from primary matched pages (highest tie-break priority).
        for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
            const hit = selectedDynamicHits[hitIdx];
            const outLinks = getTierOutLinks(hit.tIdx, hit.page.pageId);
            for (const l of outLinks) {
                const targetPageRec = unifiedByLookupKey.get(l.to_target_key);
                if (!targetPageRec || seenNeighborPages.has(targetPageRec.qPageId)) continue;
                seenNeighborPages.add(targetPageRec.qPageId);
                neighborCandidates.push({
                    pageRec: targetPageRec,
                    viaTitle: hit.page.title,
                    relationType: l.relation_type,
                    direction: 'outgoing',
                    scoreDirection: 'outgoing',
                    directionRank: 0,
                    hitOrder: hitIdx,
                    origOrder: neighborCandidates.length,
                    queryScore: 0,
                });
            }
        }

        // 2. Incoming backlinks across all active tiers (secondary tie-break priority).
        for (let hitIdx = 0; hitIdx < selectedDynamicHits.length; hitIdx++) {
            const hit = selectedDynamicHits[hitIdx];
            const keysToCheck = [...new Set([
                hit.page.titleKey,
                normalizeLookupKey(hit.page.relPath),
                hit.page.pageId,
                normalizeLookupKey(hit.page.pageId),
                ...hit.page.aliases.map(normalizeLookupKey),
            ].filter(Boolean))];
            for (const tKey of keysToCheck) {
                for (let tIdx = 0; tIdx < tierStates.length; tIdx++) {
                    const ts = tierStates[tIdx];
                    const inLinks = inStmts[tIdx].all(tKey);
                    for (const l of inLinks) {
                        const sourcePageRec = ts.allowedById.get(l.from_page_id);
                        if (!sourcePageRec || seenNeighborPages.has(sourcePageRec.qPageId)) continue;
                        seenNeighborPages.add(sourcePageRec.qPageId);
                        neighborCandidates.push({
                            pageRec: sourcePageRec,
                            viaTitle: hit.page.title,
                            relationType: l.relation_type,
                            direction: 'incoming',
                            scoreDirection: 'incoming',
                            directionRank: 1,
                            hitOrder: hitIdx,
                            origOrder: neighborCandidates.length,
                            queryScore: 0,
                        });
                    }
                }
            }
        }

        // 3. Outgoing links from active constant hub pages across tiers (when dynamic gate already passed).
        for (let constIdx = 0; constIdx < activeConstantPageRecs.length; constIdx++) {
            const cRec = activeConstantPageRecs[constIdx];
            const outLinks = getTierOutLinks(cRec.tIdx, cRec.page.pageId);
            for (const l of outLinks) {
                const targetPageRec = unifiedByLookupKey.get(l.to_target_key);
                if (!targetPageRec || seenNeighborPages.has(targetPageRec.qPageId)) continue;
                const targetSecs = sectionsByPage.get(targetPageRec.qPageId) ?? [];
                if (!_isConstantHubNeighborEligible(
                    targetPageRec.page,
                    targetSecs,
                    sr => sr.qSecId,
                    { ftsScoreBySection, rawDenseScoreBySection, aliasBoostBySection, wantWorldDirector },
                )) {
                    continue;
                }
                seenNeighborPages.add(targetPageRec.qPageId);
                neighborCandidates.push({
                    pageRec: targetPageRec,
                    viaTitle: cRec.page.title,
                    relationType: l.relation_type,
                    direction: 'outgoing',
                    scoreDirection: 'constant_outgoing',
                    directionRank: 2,
                    hitOrder: selectedDynamicHits.length + constIdx,
                    origOrder: neighborCandidates.length,
                    queryScore: 0,
                });
            }
        }

        for (const cand of neighborCandidates) {
            const pageSecs = sectionsByPage.get(cand.pageRec.qPageId) ?? [];
            cand.queryScore = computeNeighborQueryScore(
                pageSecs,
                sr => sr.qSecId,
                {
                    rawDenseScoreBySection,
                    ftsScoreBySection,
                    aliasBoostBySection,
                    safeRrfK,
                    direction: cand.scoreDirection ?? cand.direction,
                    getSecObj: sr => sr.sec,
                    sectionQualityById,
                    isBroadQuery,
                    totalAllowedPages,
                    totalAllowedSections,
                    inDegree: inDegreeByPage.get(cand.pageRec.qPageId) ?? 0,
                    maxInDegree,
                },
            );
        }
        neighborCandidates.sort((a, b) =>
            (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
            (a.directionRank - b.directionRank) ||
            (a.hitOrder - b.hitOrder) ||
            (a.origOrder - b.origOrder) ||
            (a.pageRec.tIdx - b.pageRec.tIdx),
        );

        for (const cand of neighborCandidates) {
            const { page, tierEntry } = cand.pageRec;
            const secretTag = page.visibility === 'secret' && page.knownBy.length
                ? ` [Secret — Known only by: ${page.knownBy.join(', ')}]`
                : '';
            const snippet = trimNeighborSummarySnippet(page.leadSummary, PASS2_SNIPPET_MAX_TOKENS);
            const line = `- ${page.title} (${page.entityType}): ${snippet}${secretTag}`;
            const candidateSummary = {
                qPageId: cand.pageRec.qPageId,
                pageId: page.pageId,
                title: page.title,
                entityType: page.entityType,
                relationType: cand.relationType,
                direction: cand.direction,
                viaTitle: cand.viaTitle,
                line,
                tier: tierEntry.tier,
                vaultId: tierEntry.vaultId,
            };
            if (
                neighborSummaries.length < 3 &&
                estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass2BudgetCap
            ) {
                neighborSummaries.push(candidateSummary);
            } else if (remainingNeighborSummaries.length < 4) {
                remainingNeighborSummaries.push(candidateSummary);
            }
        }
    }

    // --- Pass 3: Reclaim unused `reservedHopBudget` for remaining primary candidates (marginal-coverage ordered) ---
    const pass3RrfFloor = selectedDynamicHits.length > 0
        ? selectedDynamicHits[0].rrfScore * effectivePassRrfFloorRatio
        : 0;
    const rawPass3Candidates = [];
    for (let i = 0; i < fused.length; i++) {
        if (selectedIndices.has(i)) continue;
        const item = fused[i];
        if (constantQPageIds.has(item.qPageId)) continue;
        if (isLexicalSafetyNetOnly) {
            const secContentBm25 = contentBm25BySection.get(item.qSecId) ?? 0;
            const isCorroborated = secContentBm25 >= 2.2 && (rawDenseScoreBySection.get(item.qSecId) ?? 0) >= 0.22;
            if (secContentBm25 < 5.0 && !isCorroborated) continue;
        }
        if (selectedDynamicHits.length > 0 && item.rrfScore < pass3RrfFloor) break;
        rawPass3Candidates.push({ idx: i, item });
    }
    const pass3Candidates = orderPass3ByMarginalCoverage(
        rawPass3Candidates,
        renderPrompt(selectedDynamicHits, neighborSummaries),
        contentTerms,
    );
    for (const { idx: i, item } of pass3Candidates) {
        if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(item.qPageId);
        const pageSectionCount = (sectionsByPage.get(item.qPageId) ?? []).length;
        const maxPerPage = isSelfCard
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : (safeBudget > 600 || pageSectionCount >= 4 ? Math.min(effectiveMaxPrimary, 3) : 2);
        const pageCount = perPageSectionCount.get(item.qPageId) ?? 0;
        if (pageCount >= maxPerPage) continue;

        const itemIsDirectorType = isDirectorEntityType(item.page.entityType);
        const pass3Ceiling = safeBudget;
        const candidateHits = [...selectedDynamicHits, item];
        if (estimateTokens(renderPrompt(candidateHits, neighborSummaries)) <= pass3Ceiling) {
            selectedDynamicHits.push(item);
            selectedIndices.add(i);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
            if (itemIsDirectorType) {
                hasDynamicDirectorHit = true;
            }
        }
    }

    // --- Pass 3b: Fill leftover tail budget (after Pass 3 primary reclamation) with deferred relevant neighbors ---
    const finalDynamicPageIds = new Set(selectedDynamicHits.map(h => h.qPageId));
    const pass3bCeiling = safeBudget;
    if (safeExpandHops > 0 && neighborSummaries.length < 3 && remainingNeighborSummaries.length > 0) {
        for (const candidateSummary of remainingNeighborSummaries) {
            if (neighborSummaries.length >= 3) break;
            if (finalDynamicPageIds.has(candidateSummary.qPageId)) continue;
            if (estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) <= pass3bCeiling) {
                neighborSummaries.push(candidateSummary);
            }
        }
    }
    const neighborQPageIds = new Set(neighborSummaries.map(n => n.qPageId).filter(Boolean));
    for (const n of neighborSummaries) {
        delete n.qPageId;
    }

    const combinedHits = [...pinnedHits, ...selectedDynamicHits];
    const gatedOut = combinedHits.length === 0;

    // --- Opt-In World Director (`enableWorldDirector === true`) ---
    const dynamicBaseTokens = selectedDynamicHits.length > 0
        ? estimateTokens(renderPrompt(selectedDynamicHits, neighborSummaries))
        : 0;
    const hasDirectorHeadroom = (safeBudget - dynamicBaseTokens) >= WORLD_DIRECTOR_MIN_HEADROOM_TOKENS;
    let directorHook = null;
    let directorBlock = '';
    if (
        wantWorldDirector
        && hasDirectorHeadroom
        && selectedDynamicHits.length > 0
        && !hasDynamicDirectorHit
        && eligibleDirectorRecs.length > 0
    ) {
        const aliasClaimCount = _buildUnambiguousAliasMap(allAllowedPageRecs, rec => rec.page);
        const allowedRecByQId = new Map(allAllowedPageRecs.map(rec => [rec.qPageId, rec]));
        const anchorQPageIds = new Set([...constantQPageIds, ...finalDynamicPageIds]);
        const anchorOutTargetKeys = new Set();
        const anchorCanonicalKeys = new Set();
        for (const anchorQId of anchorQPageIds) {
            const anchorRec = allowedRecByQId.get(anchorQId);
            if (!anchorRec) continue;
            for (const k of _collectPageCanonicalTargetKeys(anchorRec.page, aliasClaimCount)) {
                anchorCanonicalKeys.add(k);
            }
            for (const l of getTierOutLinks(anchorRec.tIdx, anchorRec.page.pageId)) {
                if (l.to_target_key) anchorOutTargetKeys.add(l.to_target_key);
            }
        }

        const directorCandidates = [];
        for (const candRec of eligibleDirectorRecs) {
            if (finalDynamicPageIds.has(candRec.qPageId) || neighborQPageIds.has(candRec.qPageId)) continue;
            let isConnected = 0;
            if (anchorQPageIds.size > 0) {
                const candKeys = _collectPageCanonicalTargetKeys(candRec.page, aliasClaimCount);
                for (const k of candKeys) {
                    if (anchorOutTargetKeys.has(k)) {
                        isConnected = 1;
                        break;
                    }
                }
                if (!isConnected) {
                    for (const outKey of anchorOutTargetKeys) {
                        if (unifiedByLookupKey.get(outKey)?.qPageId === candRec.qPageId) {
                            isConnected = 1;
                            break;
                        }
                    }
                }
                if (!isConnected) {
                    for (const l of getTierOutLinks(candRec.tIdx, candRec.page.pageId)) {
                        const tk = l.to_target_key;
                        if (!tk) continue;
                        if (anchorCanonicalKeys.has(tk)) {
                            isConnected = 1;
                            break;
                        }
                        const resolved = unifiedByLookupKey.get(tk);
                        if (resolved && anchorQPageIds.has(resolved.qPageId)) {
                            isConnected = 1;
                            break;
                        }
                    }
                }
            }

            const pageSecs = sectionsByPage.get(candRec.qPageId) ?? [];
            const queryScore = computeNeighborQueryScore(
                pageSecs,
                sr => sr.qSecId,
                {
                    rawDenseScoreBySection,
                    ftsScoreBySection,
                    aliasBoostBySection,
                    safeRrfK,
                    direction: 'director',
                    getSecObj: sr => sr.sec,
                    sectionQualityById,
                    isBroadQuery,
                    totalAllowedPages,
                    totalAllowedSections,
                    inDegree: inDegreeByPage.get(candRec.qPageId) ?? 0,
                    maxInDegree,
                },
            );
            directorCandidates.push({
                pageRec: candRec,
                page: candRec.page,
                tIdx: candRec.tIdx,
                pageSecs,
                isConnected,
                queryScore,
            });
        }

        directorCandidates.sort((a, b) =>
            (b.isConnected - a.isConnected) ||
            (Math.abs(b.queryScore - a.queryScore) > 1e-6 ? b.queryScore - a.queryScore : 0) ||
            (a.tIdx - b.tIdx) ||
            a.page.pageId.localeCompare(b.page.pageId),
        );

        for (const cand of directorCandidates) {
            const fitted = _buildFittedDirectorHookBlock({
                page: cand.page,
                pageSecs: cand.pageSecs,
                getSecObj: sr => sr.sec,
                selectedDynamicHits,
                neighborSummaries,
                renderPrompt,
                safeBudget,
            });
            if (fitted) {
                directorBlock = fitted;
                directorHook = {
                    pageId: cand.page.pageId,
                    title: cand.page.title,
                    entityType: cand.page.entityType,
                };
                break;
            }
        }
    }

    const injectedPrompt = pinnedHits.length > 0
        ? renderPrompt(combinedHits, neighborSummaries, directorBlock)
        : clampPromptToBudget(renderPrompt(selectedDynamicHits, neighborSummaries, directorBlock), safeBudget);
    const finalTokens = estimateTokens(injectedPrompt);

    return {
        injectedPrompt,
        tokenEstimate: finalTokens,
        pinnedCount,
        pinnedTokenEstimate,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        gatedOut,
        directorHook,
        hits: combinedHits.map(mapHit),
        neighborSummaries,
        telemetry: {
            topBm25: Math.max(0, Number(topBm25.toFixed(3))),
            topCosine: Math.max(0, Number(topCosine.toFixed(4))),
            gazetteerHits: gatedOut ? 0 : totalGazetteerHits,
            effectiveEmbedderMode,
            embedderFallbackReason,
            pinnedCount,
            pinnedTokenEstimate,
            directorHook,
        },
    };
}

/**
 * Passive, read-only SQLite-backed page reader for opt-in multi-hop agent lookup (`vault_read_page`).
 * Enforces cross-tier precedence, `visibility: secret` / `known_by` epistemic gating,
 * zero existence leaks, `tokenBudget` accumulation, and `escapeStMacros()` on every returned string.
 */
export async function readVaultPageUnified({
    tiers = [],
    target = '',
    heading = '',
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = '',
    tokenBudget = 600,
} = {}) {
    const safeKnowerContext = typeof knowerContextText === 'string' ? knowerContextText : '';
    const parsedBudget = Number(tokenBudget);
    const safeBudget = (
        tokenBudget !== null
        && tokenBudget !== ''
        && typeof tokenBudget !== 'boolean'
        && Number.isFinite(parsedBudget)
    )
        ? Math.min(2500, Math.max(80, Math.floor(parsedBudget)))
        : 600;

    const dedupedTiers = _normalizeAndSortTiers(tiers);
    const trimmedTarget = String(target ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
    const pipeIdx = trimmedTarget.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? trimmedTarget.slice(0, pipeIdx) : trimmedTarget).trim();
    if (dedupedTiers.length === 0 || !withoutAlias) {
        return { found: false };
    }

    const { allAllowedPageRecs } = await _loadUnifiedTiersAndVisibility({
        dedupedTiers,
        activeCharacter,
        characterMode,
        knowerContextText: safeKnowerContext,
        fallbackKnowerText: '',
        requireEmbeddings: false,
    });
    if (allAllowedPageRecs.length === 0) {
        return { found: false };
    }

    const { pageRec: matchedRec, fragment } = _resolveAllowedTargetPage(allAllowedPageRecs, target);
    if (!matchedRec) {
        return { found: false };
    }

    const { tierEntry, page } = matchedRec;
    const allPageSections = tierEntry.index.db
        .prepare('SELECT section_id, section_ord, heading_path, raw_body, token_estimate FROM sections WHERE page_id = ? ORDER BY section_ord ASC')
        .all(page.pageId);

    const availableHeadings = allPageSections.map(sec => escapeStMacros(sec.heading_path));
    const explicitHeading = String(heading ?? '').trim();
    const effectiveHeading = explicitHeading || fragment;

    let candidateSections = allPageSections;
    if (effectiveHeading) {
        const needle = effectiveHeading.normalize('NFC').replace(/[’']/g, "'").trim().toLowerCase();
        candidateSections = allPageSections.filter(sec => {
            const hp = String(sec.heading_path ?? '').normalize('NFC').replace(/[’']/g, "'");
            if (hp.toLowerCase().includes(needle)) return true;
            const leafRaw = String(hp.split(' > ').pop() ?? '').trim();
            const leafStripped = leafRaw.replace(/\s*\(Part\s+\d+\)\s*$/i, '').trim();
            return leafRaw.toLowerCase() === needle || leafStripped.toLowerCase() === needle;
        });
    }

    const selectedSections = [];
    let cumulativeTokens = 0;
    let truncated = false;

    for (const sec of candidateSections) {
        const secBody = String(sec.raw_body ?? '');
        const secTokens = estimateTokens(secBody);
        if (selectedSections.length === 0) {
            if (secTokens <= safeBudget) {
                selectedSections.push({
                    sectionId: sec.section_id,
                    sectionOrd: sec.section_ord,
                    headingPath: sec.heading_path,
                    content: secBody,
                    tokenEstimate: secTokens,
                });
                cumulativeTokens += secTokens;
            } else {
                const truncatedBody = _truncateSectionBodyToBudget(secBody, safeBudget);
                const truncTokens = estimateTokens(truncatedBody);
                selectedSections.push({
                    sectionId: sec.section_id,
                    sectionOrd: sec.section_ord,
                    headingPath: sec.heading_path,
                    content: truncatedBody,
                    tokenEstimate: truncTokens,
                });
                cumulativeTokens += truncTokens;
                truncated = true;
                break;
            }
        } else if (cumulativeTokens + secTokens <= safeBudget) {
            selectedSections.push({
                sectionId: sec.section_id,
                sectionOrd: sec.section_ord,
                headingPath: sec.heading_path,
                content: secBody,
                tokenEstimate: secTokens,
            });
            cumulativeTokens += secTokens;
        } else {
            truncated = true;
            break;
        }
    }

    return {
        found: true,
        tier: tierEntry.tier,
        vaultId: tierEntry.vaultId,
        pageId: escapeStMacros(page.pageId),
        relPath: escapeStMacros(page.relPath),
        title: escapeStMacros(page.title),
        entityType: escapeStMacros(page.entityType),
        aliases: page.aliases.map(escapeStMacros),
        tags: page.tags.map(escapeStMacros),
        visibility: page.visibility,
        knownBy: page.knownBy.map(escapeStMacros),
        leadSummary: escapeStMacros(page.leadSummary),
        totalSections: allPageSections.length,
        returnedSections: selectedSections.length,
        truncated,
        tokenEstimate: cumulativeTokens,
        availableHeadings,
        sections: selectedSections.map(s => ({
            sectionId: escapeStMacros(s.sectionId),
            sectionOrd: s.sectionOrd,
            headingPath: escapeStMacros(s.headingPath),
            content: escapeStMacros(s.content),
            tokenEstimate: s.tokenEstimate,
        })),
    };
}

/**
 * Passive, read-only SQLite-backed 1-hop graph neighbor reader (`vault_neighbors`).
 * Enforces cross-tier precedence, `visibility: secret` / `known_by` epistemic gating,
 * zero existence leaks on outgoing/backlink targets, and `escapeStMacros()` on every string.
 */
export async function queryVaultNeighborsUnified({
    tiers = [],
    target = '',
    direction = 'both',
    relationType = '',
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = '',
    limit = 25,
} = {}) {
    if (typeof direction !== 'string') {
        const err = new Error(`Invalid direction '${direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.`);
        err.statusCode = 400;
        throw err;
    }
    let normDirection = direction.trim().toLowerCase();
    if (normDirection === 'incoming') normDirection = 'backlinks';
    if (normDirection !== 'both' && normDirection !== 'outgoing' && normDirection !== 'backlinks') {
        const err = new Error(`Invalid direction '${direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.`);
        err.statusCode = 400;
        throw err;
    }

    const safeKnowerContext = typeof knowerContextText === 'string' ? knowerContextText : '';
    const rawRelFilter = String(relationType ?? '').trim();
    const normRelFilter = rawRelFilter
        ? (/[\p{L}\p{N}]/u.test(rawRelFilter) ? normalizePredicate(rawRelFilter) : '\0__INVALID_PREDICATE__')
        : '';
    const parsedLimit = Number(limit);
    const safeLimit = (
        limit !== null
        && limit !== ''
        && typeof limit !== 'boolean'
        && Number.isFinite(parsedLimit)
    )
        ? Math.min(100, Math.max(1, Math.floor(parsedLimit)))
        : 25;

    const dedupedTiers = _normalizeAndSortTiers(tiers);
    const trimmedTarget = String(target ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
    const pipeIdx = trimmedTarget.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? trimmedTarget.slice(0, pipeIdx) : trimmedTarget).trim();
    if (dedupedTiers.length === 0 || !withoutAlias) {
        return { found: false };
    }

    const {
        tierStates,
        allAllowedPageRecs,
        unifiedByLookupKey,
    } = await _loadUnifiedTiersAndVisibility({
        dedupedTiers,
        activeCharacter,
        characterMode,
        knowerContextText: safeKnowerContext,
        fallbackKnowerText: '',
        requireEmbeddings: false,
    });
    if (allAllowedPageRecs.length === 0) {
        return { found: false };
    }

    const { pageRec: matchedRec } = _resolveAllowedTargetPage(allAllowedPageRecs, target);
    if (!matchedRec) {
        return { found: false };
    }

    const { tierEntry: matchedTier, page: matchedPage } = matchedRec;
    const outgoingLinks = [];
    const backlinks = [];

    if (normDirection === 'both' || normDirection === 'outgoing') {
        const outRows = matchedTier.index.db
            .prepare('SELECT to_target_key, to_target_raw, relation_type FROM page_links WHERE from_page_id = ?')
            .all(matchedPage.pageId);
        for (const row of outRows) {
            if (outgoingLinks.length >= safeLimit) break;
            const relTypeStr = String(row.relation_type ?? 'mentions');
            if (normRelFilter && relTypeStr.trim().toLowerCase() !== normRelFilter) {
                continue;
            }
            const targetRec = unifiedByLookupKey.get(row.to_target_key) ?? null;
            if (targetRec) {
                outgoingLinks.push({
                    targetRaw: escapeStMacros(row.to_target_raw),
                    relationType: escapeStMacros(relTypeStr),
                    resolved: true,
                    tier: targetRec.tierEntry.tier,
                    vaultId: targetRec.tierEntry.vaultId,
                    targetPageId: escapeStMacros(targetRec.page.pageId),
                    targetRelPath: escapeStMacros(targetRec.page.relPath),
                    targetTitle: escapeStMacros(targetRec.page.title),
                    targetEntityType: escapeStMacros(targetRec.page.entityType),
                    leadSummary: escapeStMacros(targetRec.page.leadSummary),
                });
            } else {
                outgoingLinks.push({
                    targetRaw: escapeStMacros(row.to_target_raw),
                    relationType: escapeStMacros(relTypeStr),
                    resolved: false,
                    tier: null,
                    vaultId: null,
                    targetPageId: null,
                    targetRelPath: null,
                    targetTitle: null,
                    targetEntityType: null,
                    leadSummary: null,
                });
            }
        }
    }

    if (normDirection === 'both' || normDirection === 'backlinks') {
        const keysToCheck = [...new Set([
            matchedPage.titleKey,
            normalizeLookupKey(matchedPage.relPath),
            matchedPage.pageId,
            normalizeLookupKey(matchedPage.pageId),
            ...matchedPage.aliases.map(normalizeLookupKey),
            normalizeLookupKey(path.posix.basename(matchedPage.relPath, '.md')),
        ].filter(Boolean))];

        if (keysToCheck.length > 0) {
            const sql = 'SELECT from_page_id, relation_type FROM page_links WHERE to_target_key IN (SELECT value FROM json_each(?))';
            const keysJson = JSON.stringify(keysToCheck);
            const seenBacklinks = new Set();

            for (const ts of tierStates) {
                if (backlinks.length >= safeLimit) break;
                const inRows = ts.tierEntry.index.db.prepare(sql).all(keysJson);
                for (const row of inRows) {
                    if (backlinks.length >= safeLimit) break;
                    const sourceRec = ts.allowedById.get(row.from_page_id);
                    if (!sourceRec || sourceRec.qPageId === matchedRec.qPageId) continue;
                    const relTypeStr = String(row.relation_type ?? 'mentions');
                    if (normRelFilter && relTypeStr.trim().toLowerCase() !== normRelFilter) {
                        continue;
                    }
                    const dedupeKey = `${sourceRec.qPageId}::${relTypeStr}`;
                    if (seenBacklinks.has(dedupeKey)) continue;
                    seenBacklinks.add(dedupeKey);
                    backlinks.push({
                        tier: sourceRec.tierEntry.tier,
                        vaultId: sourceRec.tierEntry.vaultId,
                        pageId: escapeStMacros(sourceRec.page.pageId),
                        relPath: escapeStMacros(sourceRec.page.relPath),
                        title: escapeStMacros(sourceRec.page.title),
                        entityType: escapeStMacros(sourceRec.page.entityType),
                        relationType: escapeStMacros(relTypeStr),
                        leadSummary: escapeStMacros(sourceRec.page.leadSummary),
                    });
                }
            }
        }
    }

    return {
        found: true,
        tier: matchedTier.tier,
        vaultId: matchedTier.vaultId,
        pageId: escapeStMacros(matchedPage.pageId),
        relPath: escapeStMacros(matchedPage.relPath),
        title: escapeStMacros(matchedPage.title),
        entityType: escapeStMacros(matchedPage.entityType),
        leadSummary: escapeStMacros(matchedPage.leadSummary),
        outgoingLinks,
        backlinks,
    };
}

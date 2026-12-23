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
import { DatabaseSync } from 'node:sqlite';
import {
    bufferToFloat32,
    cosineDotNormalized,
    createVaultEmbedder,
    float32ToBuffer,
} from './embedder.mjs';
import {
    estimateTokens,
    normalizeLookupKey,
    parseMarkdownNote,
} from './markdown-parser.mjs';

const SCHEMA_VERSION = '4';

const TIER_PRECEDENCE = {
    chat: 3,
    character: 2,
    group: 2,
    global: 1,
};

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

const normalizeDisabledRelPaths = normalizeRelPathSet;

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
        if (clean.length < 3) return false;
        const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?:'s)?(?![\\p{L}\\p{N}])`, 'iu');
        return re.test(rawLatestNorm);
    });
}

function renderFormattedPrompt(hitsList, neighborsList = [], getGroupKey = h => h.page.pageId) {
    if (hitsList.length === 0) return '';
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
                .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, t, a) => (a || t).trim())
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

    return escapeStMacros(outLines.join('\n'));
}

function trimSingleHitToBudget(item, safeBudget, getGroupKey = h => h.page.pageId) {
    const codePoints = Array.from(
        item.section.raw_body
            .replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (_m, t, a) => (a || t).trim())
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
]);

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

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
    if (!clean || CJK_SCRIPT_RE.test(clean) || clean.length < 3) {
        return null;
    }
    if (clean.length === 3) {
        return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?:'s)?(?![\\p{L}\\p{N}])`, 'u');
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
    return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?:'s|')?(?![\\p{L}\\p{N}])`, 'iu');
}

function matchesGazetteerTerm(term, normalizedQuery) {
    const clean = String(term ?? '').normalize('NFC').trim().replace(/[’']/g, "'");
    if (!clean) return false;
    if (CJK_SCRIPT_RE.test(clean)) {
        return clean.length >= 2 && normalizedQuery.includes(clean);
    }
    if (clean.length < 3) return false;
    const re = buildGazetteerTermRegex(clean);
    return re ? re.test(normalizedQuery) : false;
}

function extractMeaningfulLeafHeading(headingPath, pageTitle) {
    const parts = String(headingPath ?? '').split(' > ');
    let leaf = String(parts[parts.length - 1] ?? '').normalize('NFC').replace(/[’']/g, "'").trim();
    leaf = leaf.replace(/\s*\(Part\s+\d+\)\s*$/i, '').trim();
    if (!leaf) return null;
    const leafLower = leaf.toLowerCase();
    const titleLower = String(pageTitle ?? '').normalize('NFC').replace(/[’']/g, "'").trim().toLowerCase();
    if (leafLower === titleLower) return null;
    if (GENERIC_STRUCTURAL_HEADINGS.has(leafLower)) return null;
    if (CJK_SCRIPT_RE.test(leaf) ? leaf.length < 2 : leaf.length < 3) return null;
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

function extractSearchTerms(queryText, maxTokens = 28) {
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
export function buildSafeFts5Query(queryText, maxTokens = 28) {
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

    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
        const nextRel = currentRel ? path.posix.join(currentRel, entry.name) : entry.name;
        if (entry.isDirectory()) {
            results.push(...await walkMarkdownFiles(rootDir, nextRel));
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
            const lowerBase = entry.name.toLowerCase();
            if (lowerBase === 'index.md' || lowerBase === 'schema.md' || lowerBase === 'log.md') {
                continue;
            }
            results.push(nextRel);
        }
    }
    return results.sort();
}

export class ObsidianVaultIndex {
    /**
     * @param {object} opts
     * @param {string} opts.vaultDir Root directory of the Obsidian Markdown vault
     * @param {string} opts.dbPath Path to the derived SQLite index (kept outside vaultDir!)
     * @param {ReturnType<typeof createVaultEmbedder>} [opts.embedder]
     * @param {number} [opts.maxSectionTokens]
     * @param {string[]} [opts.candidateHostDirs]
     */
    constructor({
        vaultDir,
        dbPath,
        embedder = null,
        maxSectionTokens = 320,
        candidateHostDirs = [],
        createMissingVaultDir = true,
    }) {
        this.vaultDir = path.resolve(vaultDir);
        this.dbPath = path.resolve(dbPath);
        this.embedder = embedder ?? createVaultEmbedder({ hostDirs: candidateHostDirs });
        this.maxSectionTokens = maxSectionTokens;
        this.candidateHostDirs = candidateHostDirs;
        this.createMissingVaultDir = Boolean(createMissingVaultDir);
        this.db = null;
        this.watcher = null;
        this.watchTimer = null;
        this._syncPromise = null;
        this._freshPromise = null;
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
        await mkdir(path.dirname(this.dbPath), { recursive: true });
        if (this.createMissingVaultDir) {
            await mkdir(this.vaultDir, { recursive: true });
        } else {
            const st = await stat(this.vaultDir);
            if (!st.isDirectory()) {
                throw new Error(`Vault directory is not a directory: ${this.vaultDir}`);
            }
        }
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }

        this.db = new DatabaseSync(this.dbPath);
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        this.db.exec('PRAGMA foreign_keys = ON;');
        this.db.exec('PRAGMA busy_timeout = 5000;');

        this._initSchema();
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
                aliases_json TEXT NOT NULL DEFAULT '[]',
                tags_json TEXT NOT NULL DEFAULT '[]',
                visibility TEXT NOT NULL DEFAULT 'public',
                known_by_json TEXT NOT NULL DEFAULT '[]',
                lead_summary TEXT NOT NULL,
                rag_enabled INTEGER NOT NULL DEFAULT 1,
                is_constant INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS sections (
                section_id TEXT PRIMARY KEY,
                page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                section_ord INTEGER NOT NULL,
                heading_path TEXT NOT NULL,
                context_header TEXT NOT NULL,
                raw_body TEXT NOT NULL,
                token_estimate INTEGER NOT NULL,
                embedding_f32 BLOB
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
                DELETE FROM sections_fts WHERE section_id = OLD.section_id;
            END;

            CREATE TABLE IF NOT EXISTS page_links (
                from_page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
                to_target_key TEXT NOT NULL,
                to_target_raw TEXT NOT NULL,
                relation_type TEXT NOT NULL DEFAULT 'mentions',
                PRIMARY KEY (from_page_id, to_target_key, relation_type)
            );

            CREATE INDEX IF NOT EXISTS idx_sections_page ON sections(page_id);
            CREATE INDEX IF NOT EXISTS idx_links_to_target ON page_links(to_target_key);
            CREATE INDEX IF NOT EXISTS idx_pages_rag_enabled ON pages(rag_enabled);
            CREATE INDEX IF NOT EXISTS idx_pages_is_constant ON pages(is_constant);
        `;

        if (needsSchemaMigration) {
            this.db.exec('BEGIN IMMEDIATE;');
            try {
                this.db.exec(`
                    DROP TRIGGER IF EXISTS trg_sections_ad;
                    DROP TABLE IF EXISTS sections_fts;
                    DROP TABLE IF EXISTS page_links;
                    DROP TABLE IF EXISTS sections;
                    DROP TABLE IF EXISTS pages;
                `);
                this.db.exec(schemaDdl);
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
                this.db.exec('COMMIT;');
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }
        } else {
            this.db.exec(schemaDdl);
        }
    }

    _wipeAllTables() {
        this.db.exec(`
            DELETE FROM sections_fts;
            DELETE FROM page_links;
            DELETE FROM sections;
            DELETE FROM pages;
        `);
    }

    _deletePageById(pageId) {
        this.db.prepare(`
            DELETE FROM sections_fts
            WHERE section_id IN (SELECT section_id FROM sections WHERE page_id = ?)
        `).run(pageId);
        this.db.prepare('DELETE FROM pages WHERE page_id = ?').run(pageId);
    }

    /**
     * Incrementally synchronizes all `.md` files in `vaultDir` into `node:sqlite`.
     * Unchanged files (by SHA-256) are skipped in `<1ms`.
     */
    async syncVault({ force = false } = {}) {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        if (this._syncPromise) {
            return this._syncPromise;
        }
        this._syncPromise = this._runSyncVault({ force }).finally(() => {
            this._syncPromise = null;
        });
        return this._syncPromise;
    }

    async _runSyncVault({ force = false } = {}) {
        await this.open();
        const t0 = performance.now();

        // Warm embedder once so any cold-start initialization happens outside SQLite transactions.
        await this.embedder.embedText('warmup');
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
        const shouldWipe = Boolean(force || modelChanged);

        // Identify pages missing embeddings so recovery after a transient embedding failure
        // re-embeds unchanged files once a non-lexical embedder becomes healthy again.
        const missingEmbPageIds = this.embedder.mode !== 'lexical'
            ? new Set(
                this.db.prepare('SELECT DISTINCT page_id FROM sections WHERE embedding_f32 IS NULL')
                    .all()
                    .map(r => r.page_id),
            )
            : new Set();

        // Snapshot stat signature BEFORE reading files so concurrent edits during async sync
        // are always detected on the next `ensureFresh()` call.
        const preReadStatSig = await this._computeVaultStatSignature();
        const diskRelPaths = await walkMarkdownFiles(this.vaultDir);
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

        // Parse & embed new, modified, or missing-embedding notes OUTSIDE SQLite transactions.
        const pendingUpserts = [];
        for (const relPath of diskRelPaths) {
            if (this._closed || !this.db) {
                throw new Error('ObsidianVaultIndex closed during sync.');
            }
            const absPath = path.join(this.vaultDir, relPath);
            const content = await readFile(absPath, 'utf8');
            const hash = sha256Hex(content);
            const prev = existingByRel.get(relPath);
            const needsEmbRecovery = Boolean(prev && missingEmbPageIds.has(prev.page_id));
            if (!shouldWipe && prev && prev.file_sha256 === hash && !needsEmbRecovery) {
                unchanged += 1;
                continue;
            }

            const parsed = parseMarkdownNote({
                relPath,
                content,
                maxSectionTokens: this.maxSectionTokens,
                candidateHostDirs: this.candidateHostDirs,
            });
            const embeddings = await this.embedder.embedBatch(
                parsed.sections.map(sec => sec.embeddingInput),
            );
            pendingUpserts.push({
                parsed,
                hash,
                embeddings,
                isUpdate: Boolean(prev),
                prevPageId: prev?.page_id ?? null,
            });
        }

        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex closed during sync.');
        }

        const shouldUpdateEmbedderMeta = Boolean(
            !prevEmbedderRow ||
            (prevEmbedderRow.value !== currentEmbedderId &&
                (currentEmbedderId !== 'lexical:none' || this.embedder.mode === 'lexical')),
        );

        if (shouldWipe || deletedRows.length > 0 || pendingUpserts.length > 0 || shouldUpdateEmbedderMeta) {
            const insertPage = this.db.prepare(`
                INSERT INTO pages (
                    page_id, rel_path, file_sha256, title, title_key, entity_type,
                    aliases_json, tags_json, visibility, known_by_json, lead_summary, rag_enabled, is_constant
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insertSection = this.db.prepare(`
                INSERT INTO sections (
                    section_id, page_id, section_ord, heading_path, context_header,
                    raw_body, token_estimate, embedding_f32
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insertFts = this.db.prepare(`
                INSERT INTO sections_fts (section_id, title, aliases, heading_path, raw_body)
                VALUES (?, ?, ?, ?, ?)
            `);
            const insertLink = this.db.prepare(`
                INSERT OR IGNORE INTO page_links (from_page_id, to_target_key, to_target_raw, relation_type)
                VALUES (?, ?, ?, ?)
            `);

            this.db.exec('BEGIN IMMEDIATE;');
            try {
                if (shouldWipe) {
                    this._wipeAllTables();
                }

                for (const row of deletedRows) {
                    this._deletePageById(row.page_id);
                    removed += 1;
                }

                for (const item of pendingUpserts) {
                    const { parsed, hash, embeddings, isUpdate, prevPageId } = item;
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
                        JSON.stringify(parsed.aliases),
                        JSON.stringify(parsed.tags),
                        parsed.visibility,
                        JSON.stringify(parsed.knownBy),
                        parsed.leadSummary,
                        parsed.ragEnabled === false ? 0 : 1,
                        parsed.constant === true ? 1 : 0,
                    );

                    const aliasesJoined = parsed.aliases.join(' | ');
                    parsed.sections.forEach((sec, idx) => {
                        const embBlob = embeddings[idx] ? float32ToBuffer(embeddings[idx]) : null;
                        insertSection.run(
                            sec.sectionId,
                            parsed.pageId,
                            sec.sectionOrd,
                            sec.headingPath,
                            sec.contextHeader,
                            sec.rawBody,
                            sec.tokenEstimate,
                            embBlob,
                        );
                        insertFts.run(
                            sec.sectionId,
                            parsed.title,
                            aliasesJoined,
                            sec.headingPath,
                            sec.rawBody,
                        );
                    });

                    for (const link of parsed.links) {
                        insertLink.run(parsed.pageId, link.targetKey, link.targetRaw, link.relationType);
                    }

                    if (isUpdate) updated += 1;
                    else added += 1;
                }

                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
                if (shouldUpdateEmbedderMeta) {
                    this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedder_id', currentEmbedderId);
                }
                this.db.exec('COMMIT;');
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }
        }

        const stats = this.getStats();
        this._lastStatSignature = preReadStatSig;
        this._lastStatCheckAt = performance.now();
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

    async _computeVaultStatSignature() {
        const relPaths = await walkMarkdownFiles(this.vaultDir);
        const parts = [];
        for (const rel of relPaths) {
            try {
                const st = await stat(path.join(this.vaultDir, rel), { bigint: true });
                parts.push(`${rel}:${st.size}:${st.mtimeNs}:${st.ino}`);
            } catch {
                // File vanished mid-scan.
            }
        }
        return parts.join('|');
    }

    /**
     * Sub-millisecond `(relPath, size, mtimeNs, ino)` freshness check (throttled to 200ms)
     * so external Obsidian atomic-rename saves, newly created subdirectories, WSL2, and
     * Linux container mounts always hot-sync reliably before a query runs.
     */
    async ensureFresh({ throttleMs = 200 } = {}) {
        if (this._closed) return false;
        if (this._syncPromise) {
            await this._syncPromise;
            return !this._closed;
        }
        if (this._freshPromise) {
            return this._freshPromise;
        }
        this._freshPromise = (async () => {
            if (this._closed) return false;
            const now = performance.now();
            if (this._lastStatSignature !== null && now - this._lastStatCheckAt < throttleMs) {
                return false;
            }
            const sig = await this._computeVaultStatSignature();
            this._lastStatCheckAt = performance.now();
            if (this._closed) return false;
            if (sig !== this._lastStatSignature) {
                await this.syncVault();
                return true;
            }
            return false;
        })().finally(() => {
            this._freshPromise = null;
        });
        return this._freshPromise;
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
        };
    }

    /**
     * Starts a debounced recursive directory watcher for live Obsidian saves.
     */
    startWatcher({ debounceMs = 200, onSync = null } = {}) {
        if (this._closed || this.watcher) return;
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
                        const res = await this.syncVault();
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
        this.stopWatcher();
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
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }

    _readAllPages() {
        const rows = this.db.prepare('SELECT * FROM pages').all();
        return rows.map(row => ({
            pageId: row.page_id,
            relPath: row.rel_path,
            title: row.title,
            titleKey: row.title_key,
            entityType: row.entity_type,
            aliases: JSON.parse(row.aliases_json || '[]'),
            tags: JSON.parse(row.tags_json || '[]'),
            visibility: row.visibility,
            knownBy: JSON.parse(row.known_by_json || '[]'),
            leadSummary: row.lead_summary,
            ragEnabled: Number(row.rag_enabled ?? 1) !== 0,
            isConstant: Number(row.is_constant ?? 0) !== 0,
        }));
    }

    /**
     * Builds lookup maps for resolving titles, aliases, and page_ids -> canonical `page` objects,
     * and applies `rag_enabled`, `disabledRelPaths`, and static `visibility: secret` / `known_by` filters.
     */
    _loadPagesAndVisibility({
        activeCharacter = '',
        characterMode = 'character',
        latestTurnText = '',
        queryText = '',
        knowerContextText = undefined,
        disabledRelPaths = null,
    }) {
        const allPages = this._readAllPages();
        const { byId: allById, byLookupKey: allByLookupKey } = buildPageLookupMaps(allPages);

        // Resolve activeCharacter to its canonical pageId/titleKey (supporting aliases!).
        const activeCharKey = normalizeLookupKey(activeCharacter);
        const resolvedActiveChar = activeCharKey
            ? (allById.get(activeCharacter) ?? allByLookupKey.get(activeCharKey) ?? null)
            : null;
        const activeIdentityKeys = new Set([activeCharKey].filter(Boolean));
        if (resolvedActiveChar) {
            activeIdentityKeys.add(resolvedActiveChar.pageId);
            activeIdentityKeys.add(normalizeLookupKey(resolvedActiveChar.pageId));
            activeIdentityKeys.add(resolvedActiveChar.titleKey);
            activeIdentityKeys.add(normalizeLookupKey(resolvedActiveChar.relPath));
            for (const a of resolvedActiveChar.aliases) activeIdentityKeys.add(normalizeLookupKey(a));
        }

        // In world_narrator mode, evaluate knower presence ONLY against `knowerContextText` (when
        // explicitly provided as a string, even '') or `latestTurnText` (never `priorContextText`).
        const rawKnowerText = typeof knowerContextText === 'string'
            ? knowerContextText
            : String(latestTurnText || queryText || '');
        const rawLatestNorm = rawKnowerText
            .normalize('NFC')
            .replace(/[’']/g, "'");

        const disabledSet = normalizeRelPathSet(disabledRelPaths);
        const allowedPageIds = new Set();
        const allowedPages = [];
        const allowedById = new Map();

        for (const page of allPages) {
            let allowed = page.ragEnabled && !disabledSet.has(page.relPath);
            if (allowed && page.visibility === 'secret') {
                // Expand `knownBy` entries through alias resolution too.
                const knowerKeys = new Set();
                const knowerTerms = [];
                for (const rawKnower of page.knownBy) {
                    const k = normalizeLookupKey(rawKnower);
                    if (!k) continue;
                    knowerKeys.add(k);
                    knowerTerms.push(rawKnower);
                    const knowerPage = allById.get(rawKnower) ?? allByLookupKey.get(k);
                    if (knowerPage) {
                        knowerKeys.add(knowerPage.pageId);
                        knowerKeys.add(normalizeLookupKey(knowerPage.pageId));
                        knowerKeys.add(knowerPage.titleKey);
                        knowerKeys.add(normalizeLookupKey(knowerPage.relPath));
                        knowerTerms.push(knowerPage.title, ...knowerPage.aliases);
                    }
                }

                if (characterMode === 'world_narrator') {
                    // In multi-NPC World Narrator mode, only surface a secret page if an authorized
                    // knower is actually present/mentioned in `latestTurnText` with strict boundaries.
                    allowed = isKnowerTermInLatest(knowerTerms, rawLatestNorm);
                } else {
                    // Hard Theory-of-Mind filter for single-character cards:
                    allowed = [...activeIdentityKeys].some(idKey => knowerKeys.has(idKey));
                }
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
            activeCharPageId: resolvedActiveChar?.pageId ?? null,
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
        tokenBudget = 450,
        maxPrimarySections = 5,
        expandHops = 1,
        rrfK = 60,
        disabledRelPaths = null,
        pinnedRelPaths = null,
        unpinnedRelPaths = null,
    }) {
        if (this._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        await this.open();
        await this.ensureFresh();
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        const t0 = performance.now();

        const safeBudget = Number.isFinite(Number(tokenBudget)) && Number(tokenBudget) >= 40
            ? Math.floor(Number(tokenBudget))
            : 450;
        const safeMaxPrimary = Number.isFinite(Number(maxPrimarySections)) && Number(maxPrimarySections) >= 1
            ? Math.floor(Number(maxPrimarySections))
            : 5;
        const safeExpandHops = Number.isFinite(Number(expandHops)) && Number(expandHops) > 0
            ? Math.floor(Number(expandHops))
            : 0;
        const safeRrfK = Number.isFinite(Number(rrfK)) && Number(rrfK) > 0
            ? Number(rrfK)
            : 60;

        const rawLatest = String(latestTurnText || queryText || '').normalize('NFC').trim();
        const rawPrior = latestTurnText ? String(priorContextText || '').normalize('NFC').trim() : '';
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
                telemetry: {
                    topBm25: 0,
                    topCosine: 0,
                    gazetteerHits: 0,
                    effectiveEmbedderMode: this.embedder.mode,
                    embedderFallbackReason: this.embedder.fallbackReason ?? null,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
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
                telemetry: {
                    topBm25: 0,
                    topCosine: 0,
                    gazetteerHits: 0,
                    effectiveEmbedderMode: this.embedder.mode,
                    embedderFallbackReason: this.embedder.fallbackReason ?? null,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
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

        const renderPrompt = (hitsList, neighborsList = []) =>
            renderFormattedPrompt(hitsList, neighborsList, h => h.page.pageId);

        const trimSingleHitToFit = item =>
            trimSingleHitToBudget(item, safeBudget, h => h.page.pageId);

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
        const pinnedHits = [];
        let pinnedCount = 0;
        if (includeConstant !== false) {
            const pinnedSet = normalizeRelPathSet(pinnedRelPaths);
            const unpinnedSet = normalizeRelPathSet(unpinnedRelPaths);
            const constantPages = allowedPages
                .filter(page => pinnedSet.has(page.relPath) || (page.isConstant && !unpinnedSet.has(page.relPath)))
                .sort((a, b) => a.relPath.localeCompare(b.relPath));

            for (const page of constantPages) {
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

            let contentMatchedSectionIds = null;
            if (scoredFtsRows.length > 0 && contentExpressions.length > 0 && contentExpressions.length < ftsExpressions.length) {
                const contentFtsQuery = contentExpressions.join(' OR ');
                const contentRows = this.db.prepare(`
                    SELECT section_id
                    FROM sections_fts
                    WHERE sections_fts MATCH ?
                `).all(contentFtsQuery);
                contentMatchedSectionIds = new Set(contentRows.map(r => r.section_id));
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
                } else {
                    secContentBm25 = contentMatchedSectionIds?.has(sectionId) ? s : 0;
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
        const queryVec = await this.embedder.embedText(cleanQuery);
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }

        const effectiveEmbedderMode = (this.embedder.mode !== 'lexical' && !queryVec)
            ? 'lexical'
            : this.embedder.mode;
        const embedderFallbackReason = (this.embedder.mode !== 'lexical' && !queryVec)
            ? (this.embedder.fallbackReason ?? 'Embedding unavailable; fell back to lexical mode.')
            : (this.embedder.fallbackReason ?? null);

        if (queryVec) {
            const scoredDense = [];
            for (const sec of allSections) {
                if (!sec.embedding_f32) continue;
                const secVec = bufferToFloat32(sec.embedding_f32);
                if (!secVec) continue;
                const cos = cosineDotNormalized(queryVec, secVec);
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
        const normalizedQuery = cleanQuery.normalize('NFC').replace(/[’']/g, "'");
        const gazetteerMatchedPages = [];

        for (const page of allowedPages) {
            const candidates = [page.title, ...page.aliases]
                .map(s => String(s ?? '').normalize('NFC').trim().replace(/[’']/g, "'"))
                .filter(s => (CJK_SCRIPT_RE.test(s) ? s.length >= 2 : s.length >= 3))
                .sort((a, b) => b.length - a.length);

            let bestMatchLen = 0;
            for (const term of candidates) {
                if (matchesGazetteerTerm(term, normalizedQuery)) {
                    bestMatchLen = Math.max(bestMatchLen, term.length);
                    break;
                }
            }
            if (bestMatchLen > 0) {
                gazetteerMatchedPages.push({ page, matchLen: bestMatchLen });
            }
        }
        gazetteerMatchedPages.sort((a, b) => b.matchLen - a.matchLen);

        // Map page-level Gazetteer matches onto the single best anchor section of that page
        // (suppressing redundant Overview secondary boost when a specific sub-section won rAlias,
        // and discounting `activeCharPageId` self-bios in 1-on-1 character mode).
        const aliasBoostBySection = new Map();
        const aliasRankBySection = new Map();
        let pageRank = 1;
        for (const { page } of gazetteerMatchedPages) {
            const currentRank = pageRank++;
            const isSelfCard = characterMode === 'character' && activeCharPageId && page.pageId === activeCharPageId;
            const selfMult = isSelfCard ? 0.45 : 1.0;

            const pageSecs = (sectionsByPage.get(page.pageId) ?? []).slice();
            pageSecs.sort((a, b) => {
                const scoreA = (ftsScoreBySection.get(a.section_id) ?? 0) + (denseScoreBySection.get(a.section_id) ?? 0) * 10;
                const scoreB = (ftsScoreBySection.get(b.section_id) ?? 0) + (denseScoreBySection.get(b.section_id) ?? 0) * 10;
                if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
                return a.section_ord - b.section_ord;
            });

            if (pageSecs[0]) {
                aliasRankBySection.set(pageSecs[0].section_id, currentRank);
                aliasBoostBySection.set(pageSecs[0].section_id, (1.45 * selfMult) / (safeRrfK + currentRank));
            }
            if (!isSelfCard && pageSecs[1]) {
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
            for (const sec of pageSecs) {
                const leaf = extractMeaningfulLeafHeading(sec.heading_path, page.title);
                if (!leaf) continue;
                const groupKey = `${page.pageId}\0${leaf.toLowerCase()}`;
                if (!headingGroupsMap.has(groupKey)) {
                    headingGroupsMap.set(groupKey, { page, leaf, sections: [] });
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
            gazetteerMatchedHeadingGroups.push({
                ...group,
                matchLen: group.leaf.length,
                maxFtsPlusDense,
                firstOrd,
            });
        }
        gazetteerMatchedHeadingGroups.sort((a, b) =>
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
            const selfMult = isSelfCard ? 0.45 : 1.0;

            const groupSecs = group.sections.slice().sort((a, b) => {
                const scoreA = (ftsScoreBySection.get(a.section_id) ?? 0) + (denseScoreBySection.get(a.section_id) ?? 0) * 10;
                const scoreB = (ftsScoreBySection.get(b.section_id) ?? 0) + (denseScoreBySection.get(b.section_id) ?? 0) * 10;
                if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
                return a.section_ord - b.section_ord;
            });

            groupSecs.forEach((sec, idx) => {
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
                    telemetry: {
                        topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                        topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                        gazetteerHits: 0,
                        effectiveEmbedderMode,
                        embedderFallbackReason,
                        pinnedCount: 0,
                        pinnedTokenEstimate: 0,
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
                telemetry: {
                    topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                    topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                    gazetteerHits: 0,
                    effectiveEmbedderMode,
                    embedderFallbackReason,
                    pinnedCount,
                    pinnedTokenEstimate,
                },
            };
        }

        // --- Signal D: Weighted Reciprocal Rank Fusion (RRF) ---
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

        // --- Pass 1: Primary Sections (Exact Incremental Budget Check) ---
        const effectiveMaxPrimary = safeBudget > 600
            ? Math.max(safeMaxPrimary, Math.min(12, Math.floor(safeBudget / 280)))
            : safeMaxPrimary;
        const reservedHopBudget = safeExpandHops > 0 ? Math.min(90, Math.floor(safeBudget * 0.20)) : 0;
        const primaryCap = Math.max(0, safeBudget - reservedHopBudget);

        const selectedDynamicHits = [];
        const selectedIndices = new Set();
        const perPageSectionCount = new Map();

        for (let i = 0; i < fused.length; i++) {
            if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
            const item = fused[i];
            if (constantPageIds.has(item.page.pageId)) continue;
            const isSelfCard = characterMode === 'character' && activeCharPageId && item.page.pageId === activeCharPageId;
            const pageSectionCount = (sectionsByPage.get(item.page.pageId) ?? []).length;
            const maxPerPage = isSelfCard
                ? 1
                : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                    ? effectiveMaxPrimary
                    : 2;
            const pageCount = perPageSectionCount.get(item.page.pageId) ?? 0;
            if (pageCount >= maxPerPage) continue;

            if (selectedDynamicHits.length === 0) {
                const singleTokens = estimateTokens(renderPrompt([item], []));
                selectedDynamicHits.push(singleTokens > safeBudget ? trimSingleHitToFit(item) : item);
                selectedIndices.add(i);
                perPageSectionCount.set(item.page.pageId, pageCount + 1);
                continue;
            }

            const candidateHits = [...selectedDynamicHits, item];
            if (estimateTokens(renderPrompt(candidateHits, [])) <= primaryCap) {
                selectedDynamicHits.push(item);
                selectedIndices.add(i);
                perPageSectionCount.set(item.page.pageId, pageCount + 1);
            } else {
                break;
            }
        }

        const selectedDynamicPageIds = new Set(selectedDynamicHits.map(h => h.page.pageId));

        // --- Pass 2: 1-Hop [[wikilink]] Bidirectional Neighbor Expansion ---
        const neighborSummaries = [];
        if (safeExpandHops > 0 && selectedDynamicPageIds.size > 0) {
            const neighborCandidates = [];
            const seenNeighborPages = new Set([...constantPageIds, ...selectedDynamicPageIds]);

            const outStmt = this.db.prepare(
                'SELECT to_target_key, relation_type FROM page_links WHERE from_page_id = ?',
            );
            const inStmt = this.db.prepare(
                'SELECT from_page_id, relation_type FROM page_links WHERE to_target_key = ?',
            );

            // 1. Outgoing links from primary matched pages (highest priority!).
            for (const hit of selectedDynamicHits) {
                const outLinks = outStmt.all(hit.page.pageId);
                for (const l of outLinks) {
                    const targetPage = allowedByLookupKey.get(l.to_target_key);
                    if (!targetPage || seenNeighborPages.has(targetPage.pageId)) continue;
                    seenNeighborPages.add(targetPage.pageId);
                    neighborCandidates.push({
                        page: targetPage,
                        viaTitle: hit.page.title,
                        relationType: l.relation_type,
                        direction: 'outgoing',
                    });
                }
            }

            // 2. Incoming backlinks from allowed pages (secondary priority).
            for (const hit of selectedDynamicHits) {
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
                        });
                    }
                }
            }

            for (const cand of neighborCandidates) {
                const secretTag = cand.page.visibility === 'secret' && cand.page.knownBy.length
                    ? ` [Secret — Known only by: ${cand.page.knownBy.join(', ')}]`
                    : '';
                const line = `- ${cand.page.title} (${cand.page.entityType}): ${cand.page.leadSummary}${secretTag}`;
                const candidateSummary = {
                    pageId: cand.page.pageId,
                    title: cand.page.title,
                    entityType: cand.page.entityType,
                    relationType: cand.relationType,
                    direction: cand.direction,
                    viaTitle: cand.viaTitle,
                    line,
                };
                if (estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) > safeBudget) {
                    continue;
                }
                neighborSummaries.push(candidateSummary);
                if (neighborSummaries.length >= 3) break;
            }
        }

        // --- Pass 3: Reclaim unused `reservedHopBudget` for remaining primary candidates ---
        for (let i = 0; i < fused.length; i++) {
            if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
            if (selectedIndices.has(i)) continue;
            const item = fused[i];
            if (constantPageIds.has(item.page.pageId)) continue;
            const isSelfCard = characterMode === 'character' && activeCharPageId && item.page.pageId === activeCharPageId;
            const pageSectionCount = (sectionsByPage.get(item.page.pageId) ?? []).length;
            const maxPerPage = isSelfCard
                ? 1
                : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                    ? effectiveMaxPrimary
                    : 2;
            const pageCount = perPageSectionCount.get(item.page.pageId) ?? 0;
            if (pageCount >= maxPerPage) continue;

            const candidateHits = [...selectedDynamicHits, item];
            if (estimateTokens(renderPrompt(candidateHits, neighborSummaries)) <= safeBudget) {
                selectedDynamicHits.push(item);
                selectedIndices.add(i);
                perPageSectionCount.set(item.page.pageId, pageCount + 1);
            }
        }

        const combinedHits = [...pinnedHits, ...selectedDynamicHits];
        const injectedPrompt = pinnedHits.length > 0
            ? renderPrompt(combinedHits, neighborSummaries)
            : clampPromptToBudget(renderPrompt(selectedDynamicHits, neighborSummaries), safeBudget);
        const finalTokens = estimateTokens(injectedPrompt);
        const gatedOut = combinedHits.length === 0;

        return {
            injectedPrompt,
            tokenEstimate: finalTokens,
            pinnedCount,
            pinnedTokenEstimate,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            gatedOut,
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
        const resolvedDb = path.resolve(entry.index.dbPath);
        if (seenDbPaths.has(resolvedDb)) continue;
        seenDbPaths.add(resolvedDb);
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

async function _loadUnifiedTiersAndVisibility({
    dedupedTiers,
    activeCharacter = '',
    characterMode = 'character',
    knowerContextText = undefined,
    fallbackKnowerText = '',
}) {
    for (const tierEntry of dedupedTiers) {
        if (tierEntry.index._closed) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
        await tierEntry.index.open();
        await tierEntry.index.ensureFresh();
        if (tierEntry.index._closed || !tierEntry.index.db) {
            throw new Error('ObsidianVaultIndex is closed.');
        }
    }

    // Pre-collect all pages across active tiers for cross-tier `activeCharacter` and `known_by` resolution.
    const tierStates = dedupedTiers.map((tierEntry, tIdx) => {
        const allPages = tierEntry.index._readAllPages();
        const { byId: allById, byLookupKey: allByLookupKey } = buildPageLookupMaps(allPages);
        const byTitleOrRel = new Map();
        for (const page of allPages) {
            if (page.titleKey && !byTitleOrRel.has(page.titleKey)) {
                byTitleOrRel.set(page.titleKey, page);
            }
            const relKey = normalizeLookupKey(page.relPath);
            if (relKey && !byTitleOrRel.has(relKey)) {
                byTitleOrRel.set(relKey, page);
            }
        }
        return {
            tIdx,
            tierEntry,
            allPages,
            allById,
            allByTitleOrRel: byTitleOrRel,
            allByLookupKey,
            allowedPages: [],
            allowedPageIds: new Set(),
            allowedById: new Map(),
        };
    });

    const activeCharKey = normalizeLookupKey(activeCharacter);
    const activeIdentityKeys = new Set([activeCharKey].filter(Boolean));
    const activeCharQPageIds = new Set();
    if (activeCharKey) {
        for (const ts of tierStates) {
            const resolvedActiveChar = ts.allById.get(activeCharacter) ?? ts.allByLookupKey.get(activeCharKey) ?? null;
            if (resolvedActiveChar) {
                activeIdentityKeys.add(resolvedActiveChar.pageId);
                activeIdentityKeys.add(normalizeLookupKey(resolvedActiveChar.pageId));
                activeIdentityKeys.add(resolvedActiveChar.titleKey);
                activeIdentityKeys.add(normalizeLookupKey(resolvedActiveChar.relPath));
                for (const a of resolvedActiveChar.aliases) activeIdentityKeys.add(normalizeLookupKey(a));
                activeCharQPageIds.add(`${ts.tIdx}::${resolvedActiveChar.pageId}`);
            }
        }
    }

    const resolveKnowerCrossTier = (rawKnower, k) => {
        for (const ts of tierStates) {
            const hit = ts.allById.get(rawKnower);
            if (hit) return hit;
        }
        for (const ts of tierStates) {
            const hit = ts.allByTitleOrRel.get(k);
            if (hit) return hit;
        }
        for (const ts of tierStates) {
            const hit = ts.allByLookupKey.get(k);
            if (hit) return hit;
        }
        return null;
    };

    const rawKnowerText = typeof knowerContextText === 'string'
        ? knowerContextText
        : String(fallbackKnowerText || '');
    const rawLatestNorm = rawKnowerText
        .normalize('NFC')
        .replace(/[’']/g, "'");

    // Filter each tier in descending precedence order (`Chat > Character/Group > Global`)
    // and enforce `title_key` override precedence across tiers (with muted-override fallback).
    // Titles containing `#` use exact title shadowing so `"Chain-Locker #14"` never shadows `"Chain-Locker"`.
    const seenTitleKeys = new Set();
    const allAllowedPageRecs = [];

    for (const ts of tierStates) {
        for (const page of ts.allPages) {
            const shadowKey = _shadowTitleKey(page);
            if (shadowKey && seenTitleKeys.has(shadowKey)) {
                continue;
            }
            let allowed = page.ragEnabled && !ts.tierEntry.disabledSet.has(page.relPath);
            if (allowed && page.visibility === 'secret') {
                const knowerKeys = new Set();
                const knowerTerms = [];
                for (const rawKnower of page.knownBy) {
                    const k = normalizeLookupKey(rawKnower);
                    if (!k) continue;
                    knowerKeys.add(k);
                    knowerTerms.push(rawKnower);
                    const knowerPage = resolveKnowerCrossTier(rawKnower, k);
                    if (knowerPage) {
                        knowerKeys.add(knowerPage.pageId);
                        knowerKeys.add(normalizeLookupKey(knowerPage.pageId));
                        knowerKeys.add(knowerPage.titleKey);
                        knowerKeys.add(normalizeLookupKey(knowerPage.relPath));
                        knowerTerms.push(knowerPage.title, ...knowerPage.aliases);
                    }
                }
                if (characterMode === 'world_narrator') {
                    allowed = isKnowerTermInLatest(knowerTerms, rawLatestNorm);
                } else {
                    allowed = [...activeIdentityKeys].some(idKey => knowerKeys.has(idKey));
                }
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
                const baseTarget = withoutAlias.slice(0, hashIdx).trim();
                const fragment = withoutAlias.slice(hashIdx + 1).trim();
                if (baseTarget) {
                    const splitHit = _lookupExactTargetInAllowed(allAllowedPageRecs, baseTarget, { allowTitleKeyFallback });
                    if (splitHit) {
                        return { pageRec: splitHit, fragment };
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
 * (`Chat > Character/Group > Global`) inside ONE shared `tokenBudget` (`<= 450` default).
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
    tokenBudget = 450,
    maxPrimarySections = 5,
    expandHops = 1,
    rrfK = 60,
} = {}) {
    const t0 = performance.now();

    const safeBudget = Number.isFinite(Number(tokenBudget)) && Number(tokenBudget) >= 40
        ? Math.floor(Number(tokenBudget))
        : 450;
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

    const rawLatest = String(latestTurnText || queryText || '').normalize('NFC').trim();
    const rawPrior = latestTurnText ? String(priorContextText || '').normalize('NFC').trim() : '';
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
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: firstEmbedder?.mode ?? 'lexical',
                embedderFallbackReason: firstEmbedder?.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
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
            telemetry: {
                topBm25: 0,
                topCosine: 0,
                gazetteerHits: 0,
                effectiveEmbedderMode: firstEmbedder?.mode ?? 'lexical',
                embedderFallbackReason: firstEmbedder?.fallbackReason ?? null,
                pinnedCount: 0,
                pinnedTokenEstimate: 0,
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

    const renderPrompt = (hitsList, neighborsList = []) =>
        renderFormattedPrompt(hitsList, neighborsList, h => h.qPageId);

    const trimSingleHitToFit = item =>
        trimSingleHitToBudget(item, safeBudget, h => h.qPageId);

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
    const pinnedHits = [];
    let pinnedCount = 0;
    if (includeConstant !== false) {
        const constantPageRecs = allAllowedPageRecs
            .filter(rec => rec.tierEntry.pinnedSet.has(rec.page.relPath) || (rec.page.isConstant && !rec.tierEntry.unpinnedSet.has(rec.page.relPath)))
            .sort((a, b) => (a.tIdx - b.tIdx) || a.page.relPath.localeCompare(b.page.relPath));

        for (const pageRec of constantPageRecs) {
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

        const contentMatchedByTier = new Map();
        if (topPooledFts.length > 0 && contentExpressions.length > 0 && contentExpressions.length < ftsExpressions.length) {
            const contentFtsQuery = contentExpressions.join(' OR ');
            const activeTierIndices = new Set(topPooledFts.map(item => item.tIdx));
            for (const tIdx of activeTierIndices) {
                const ts = tierStates[tIdx];
                const contentRows = ts.tierEntry.index.db.prepare(`
                    SELECT section_id
                    FROM sections_fts
                    WHERE sections_fts MATCH ?
                `).all(contentFtsQuery);
                contentMatchedByTier.set(tIdx, new Set(contentRows.map(r => r.section_id)));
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
            } else {
                const matchedSet = contentMatchedByTier.get(item.tIdx);
                secContentBm25 = matchedSet?.has(item.rawSectionId) ? item.score : 0;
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

    for (const ts of tierStates) {
        const embId = ts.tierEntry.index.embedder.id;
        if (!queryVecByEmbedderId.has(embId)) {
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
        const queryVec = queryVecByEmbedderId.get(ts.tierEntry.index.embedder.id);
        if (!queryVec) continue;
        anyQueryVec = true;
        const tierSecs = sectionsByTier.get(ts.tIdx) ?? [];
        for (const secRec of tierSecs) {
            if (!secRec.sec.embedding_f32) continue;
            const secVec = bufferToFloat32(secRec.sec.embedding_f32);
            if (!secVec) continue;
            const cos = cosineDotNormalized(queryVec, secVec);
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
        : (isLexicalMode && anyNonLexicalTier ? 'Embedding unavailable; fell back to lexical mode.' : null);

    // --- Signal A: Title, Alias & Meaningful Heading Gazetteer Match (Section-Aware) ---
    const normalizedQuery = cleanQuery.normalize('NFC').replace(/[’']/g, "'");
    const gazetteerMatchedPages = [];

    for (const pageRec of allAllowedPageRecs) {
        const { page } = pageRec;
        const candidates = [page.title, ...page.aliases]
            .map(s => String(s ?? '').normalize('NFC').trim().replace(/[’']/g, "'"))
            .filter(s => (CJK_SCRIPT_RE.test(s) ? s.length >= 2 : s.length >= 3))
            .sort((a, b) => b.length - a.length);

        let bestMatchLen = 0;
        for (const term of candidates) {
            if (matchesGazetteerTerm(term, normalizedQuery)) {
                bestMatchLen = Math.max(bestMatchLen, term.length);
                break;
            }
        }
        if (bestMatchLen > 0) {
            gazetteerMatchedPages.push({ pageRec, matchLen: bestMatchLen });
        }
    }
    gazetteerMatchedPages.sort((a, b) => (b.matchLen - a.matchLen) || (a.pageRec.tIdx - b.pageRec.tIdx));

    const aliasBoostBySection = new Map();
    const aliasRankBySection = new Map();
    let pageRank = 1;
    for (const { pageRec } of gazetteerMatchedPages) {
        const currentRank = pageRank++;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(pageRec.qPageId);
        const selfMult = isSelfCard ? 0.45 : 1.0;

        const pageSecs = (sectionsByPage.get(pageRec.qPageId) ?? []).slice();
        pageSecs.sort((a, b) => {
            const scoreA = (ftsScoreBySection.get(a.qSecId) ?? 0) + (denseScoreBySection.get(a.qSecId) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.qSecId) ?? 0) + (denseScoreBySection.get(b.qSecId) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.sec.section_ord - b.sec.section_ord;
        });

        if (pageSecs[0]) {
            aliasRankBySection.set(pageSecs[0].qSecId, currentRank);
            aliasBoostBySection.set(pageSecs[0].qSecId, (1.45 * selfMult) / (safeRrfK + currentRank));
        }
        if (!isSelfCard && pageSecs[1]) {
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
        for (const secRec of pageSecs) {
            const leaf = extractMeaningfulLeafHeading(secRec.sec.heading_path, pageRec.page.title);
            if (!leaf) continue;
            const groupKey = `${pageRec.qPageId}\0${leaf.toLowerCase()}`;
            if (!headingGroupsMap.has(groupKey)) {
                headingGroupsMap.set(groupKey, { pageRec, leaf, sections: [] });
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
        gazetteerMatchedHeadingGroups.push({
            ...group,
            matchLen: group.leaf.length,
            maxFtsPlusDense,
            firstOrd,
        });
    }
    gazetteerMatchedHeadingGroups.sort((a, b) =>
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
        const selfMult = isSelfCard ? 0.45 : 1.0;

        const groupSecs = group.sections.slice().sort((a, b) => {
            const scoreA = (ftsScoreBySection.get(a.qSecId) ?? 0) + (denseScoreBySection.get(a.qSecId) ?? 0) * 10;
            const scoreB = (ftsScoreBySection.get(b.qSecId) ?? 0) + (denseScoreBySection.get(b.qSecId) ?? 0) * 10;
            if (Math.abs(scoreB - scoreA) > 1e-6) return scoreB - scoreA;
            return a.sec.section_ord - b.sec.section_ord;
        });

        groupSecs.forEach((secRec, idx) => {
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
                telemetry: {
                    topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                    topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                    gazetteerHits: 0,
                    effectiveEmbedderMode,
                    embedderFallbackReason,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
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
            telemetry: {
                topBm25: Math.max(0, Number(topBm25.toFixed(3))),
                topCosine: Math.max(0, Number(topCosine.toFixed(4))),
                gazetteerHits: 0,
                effectiveEmbedderMode,
                embedderFallbackReason,
                pinnedCount,
                pinnedTokenEstimate,
            },
        };
    }

    // --- Signal D: Weighted Reciprocal Rank Fusion (RRF) ---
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

    // --- Pass 1: Primary Sections (Single Shared Token Budget) ---
    const effectiveMaxPrimary = safeBudget > 600
        ? Math.max(safeMaxPrimary, Math.min(12, Math.floor(safeBudget / 280)))
        : safeMaxPrimary;
    const reservedHopBudget = safeExpandHops > 0 ? Math.min(90, Math.floor(safeBudget * 0.20)) : 0;
    const primaryCap = Math.max(0, safeBudget - reservedHopBudget);

    const selectedDynamicHits = [];
    const selectedIndices = new Set();
    const perPageSectionCount = new Map();

    for (let i = 0; i < fused.length; i++) {
        if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
        const item = fused[i];
        if (constantQPageIds.has(item.qPageId)) continue;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(item.qPageId);
        const pageSectionCount = (sectionsByPage.get(item.qPageId) ?? []).length;
        const maxPerPage = isSelfCard
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : 2;
        const pageCount = perPageSectionCount.get(item.qPageId) ?? 0;
        if (pageCount >= maxPerPage) continue;

        if (selectedDynamicHits.length === 0) {
            const singleTokens = estimateTokens(renderPrompt([item], []));
            selectedDynamicHits.push(singleTokens > safeBudget ? trimSingleHitToFit(item) : item);
            selectedIndices.add(i);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
            continue;
        }

        const candidateHits = [...selectedDynamicHits, item];
        if (estimateTokens(renderPrompt(candidateHits, [])) <= primaryCap) {
            selectedDynamicHits.push(item);
            selectedIndices.add(i);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
        } else {
            break;
        }
    }

    const selectedDynamicPageIds = new Set(selectedDynamicHits.map(h => h.qPageId));

    // --- Pass 2: Cross-Tier 1-Hop [[wikilink]] Bidirectional Neighbor Expansion ---
    const neighborSummaries = [];
    if (safeExpandHops > 0 && selectedDynamicPageIds.size > 0) {
        const neighborCandidates = [];
        const seenNeighborPages = new Set([...constantQPageIds, ...selectedDynamicPageIds]);

        const outStmts = tierStates.map(ts =>
            ts.tierEntry.index.db.prepare('SELECT to_target_key, relation_type FROM page_links WHERE from_page_id = ?'),
        );
        const inStmts = tierStates.map(ts =>
            ts.tierEntry.index.db.prepare('SELECT from_page_id, relation_type FROM page_links WHERE to_target_key = ?'),
        );

        // 1. Outgoing links from primary matched pages (highest priority).
        for (const hit of selectedDynamicHits) {
            const outLinks = outStmts[hit.tIdx].all(hit.page.pageId);
            for (const l of outLinks) {
                const targetPageRec = unifiedByLookupKey.get(l.to_target_key);
                if (!targetPageRec || seenNeighborPages.has(targetPageRec.qPageId)) continue;
                seenNeighborPages.add(targetPageRec.qPageId);
                neighborCandidates.push({
                    pageRec: targetPageRec,
                    viaTitle: hit.page.title,
                    relationType: l.relation_type,
                    direction: 'outgoing',
                });
            }
        }

        // 2. Incoming backlinks across all active tiers (secondary priority).
        for (const hit of selectedDynamicHits) {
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
                        });
                    }
                }
            }
        }

        for (const cand of neighborCandidates) {
            const { page, tierEntry } = cand.pageRec;
            const secretTag = page.visibility === 'secret' && page.knownBy.length
                ? ` [Secret — Known only by: ${page.knownBy.join(', ')}]`
                : '';
            const line = `- ${page.title} (${page.entityType}): ${page.leadSummary}${secretTag}`;
            const candidateSummary = {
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
            if (estimateTokens(renderPrompt(selectedDynamicHits, [...neighborSummaries, candidateSummary])) > safeBudget) {
                continue;
            }
            neighborSummaries.push(candidateSummary);
            if (neighborSummaries.length >= 3) break;
        }
    }

    // --- Pass 3: Reclaim unused `reservedHopBudget` for remaining primary candidates ---
    for (let i = 0; i < fused.length; i++) {
        if (selectedDynamicHits.length >= effectiveMaxPrimary) break;
        if (selectedIndices.has(i)) continue;
        const item = fused[i];
        if (constantQPageIds.has(item.qPageId)) continue;
        const isSelfCard = characterMode === 'character' && activeCharQPageIds.has(item.qPageId);
        const pageSectionCount = (sectionsByPage.get(item.qPageId) ?? []).length;
        const maxPerPage = isSelfCard
            ? 1
            : (pageSectionCount >= 8 || totalAllowedPages <= 2)
                ? effectiveMaxPrimary
                : 2;
        const pageCount = perPageSectionCount.get(item.qPageId) ?? 0;
        if (pageCount >= maxPerPage) continue;

        const candidateHits = [...selectedDynamicHits, item];
        if (estimateTokens(renderPrompt(candidateHits, neighborSummaries)) <= safeBudget) {
            selectedDynamicHits.push(item);
            selectedIndices.add(i);
            perPageSectionCount.set(item.qPageId, pageCount + 1);
        }
    }

    const combinedHits = [...pinnedHits, ...selectedDynamicHits];
    const injectedPrompt = pinnedHits.length > 0
        ? renderPrompt(combinedHits, neighborSummaries)
        : clampPromptToBudget(renderPrompt(selectedDynamicHits, neighborSummaries), safeBudget);
    const finalTokens = estimateTokens(injectedPrompt);
    const gatedOut = combinedHits.length === 0;

    return {
        injectedPrompt,
        tokenEstimate: finalTokens,
        pinnedCount,
        pinnedTokenEstimate,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        gatedOut,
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
    const normRelFilter = String(relationType ?? '').trim().toLowerCase();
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
            const placeholders = keysToCheck.map(() => '?').join(', ');
            const sql = `SELECT from_page_id, relation_type FROM page_links WHERE to_target_key IN (${placeholders})`;
            const seenBacklinks = new Set();

            for (const ts of tierStates) {
                if (backlinks.length >= safeLimit) break;
                const inRows = ts.tierEntry.index.db.prepare(sql).all(...keysToCheck);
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

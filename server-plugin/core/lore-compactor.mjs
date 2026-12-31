/**
 * Opt-In Offline LLM Compact Lore (`plist_v1`) helpers, prompt contract, validator,
 * and OpenAI-compatible batch runner.
 *
 * Strictly zero-dependency pure JS (100% Nimo WASM compatible via `./runtime.mjs`).
 * Markdown vaults remain 100% read-only; validated projections are stored in the derived
 * SQLite index table `section_compact_projections` and substituted strictly at prompt
 * packing/rendering time when `enableCompactLore === true` and effective static lore
 * budget `<= COMPACT_MAX_BUDGET_TOKENS` (`1300`).
 */
import { createHash } from 'node:crypto';
import { estimateTokens, formatWikilinkDisplay } from './markdown-parser.mjs';
import { createTimeoutSignal, httpFetch } from './runtime.mjs';
import { escapeStMacros } from './vault-index/constants.mjs';

export const COMPACT_MODE = 'plist_v1';
export const COMPACT_MIN_SECTION_TOKENS = 80;
export const COMPACT_MAX_BUDGET_TOKENS = 1300;
export const COMPACT_MIN_TOKENS_ARG = 20;
export const COMPACT_MAX_TOKENS_ARG = 500;
export const COMPACT_MAX_FINALIZE_ITEMS = 200;
export const COMPACT_MAX_OUTPUT_CHARS = 100_000;
export const COMPACT_MAX_MODEL_ID_CHARS = 160;
export const COMPACT_SHA256_RE = /^[0-9a-f]{64}$/i;

const WIKILINK_RE = /\[\[([^\[\]\n]+)\]\]/g;
const ORDERED_LIST_MARKER_RE = /^[ \t]*\d+[.)][ \t]+/gm;
const ST_MACRO_RE = /\{\{[^{}]+\}\}|<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>|\[Secret\s*[—–-][^\]]*\]/gi;
const CONTROL_TAG_RE = /<\/?(?:think|thought|thinking|reasoning)\b|<\|(?:channel|im_start|im_end|eot_id|start_of_turn|end_of_turn|begin_of_text|end_of_text)?|<end_of_turn|<start_of_turn|<channel\|>|<turn\|>/i;
const LEGACY_ROLE_MACRO_RE = /<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi;

// Exact word-bounded inflectional polarity families (no open prefixes like `ban*` or `den*`).
const EN_NEG_RE = /\b(?:not|never|no|none|nothing|nobody|nowhere|neither|nor|cannot|can't|won't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|without|unable|impossible|forbid|forbids|forbade|forbidding|forbidden|prohibit|prohibits|prohibited|prohibiting|ban|bans|banned|banning|prevent|prevents|prevented|preventing|restrict|restricts|restricted|restricting|refuse|refuses|refused|refusing|avoid|avoids|avoided|avoiding|deny|denies|denied|denying|denial|denials)\b/gi;
const ES_NEG_RE = /(?<![\p{L}\p{N}])(?:no|nunca|jamás|jamas|ningún|ningun|ninguna|ninguno|ningunas|ningunos|nada|nadie|ni|tampoco|sin|imposible|incapaz|prohibido|prohibida|prohibidos|prohibidas|prohíbe|prohíben|prohibe|prohiben|impide|impiden|restringe|restringen|evita|evitan|niega|niegan|rechaza|rechazan)(?![\p{L}\p{N}])/giu;
const DE_NEG_RE = /(?<![\p{L}\p{N}])(?:nicht|nie|niemals|nichts|niemand|niemanden|niemandem|kein|keine|keinen|keinem|keiner|keines|weder|ohne|unmöglich|unfähig|verboten|verbietet|verbieten|verhindert|verweigert|ablehnt)(?![\p{L}\p{N}])/giu;
const FR_NEG_RE = /(?<![\p{L}\p{N}])(?:n'(?=\p{L})|(?:ne|pas|jamais|aucun|aucune|rien|personne|ni|sans|impossible|incapable|interdit|interdite|interdits|interdites|empêche|empêchent|refuse|refusent|évite|évitent|nie|nient)(?![\p{L}\p{N}]))/giu;
const JA_NEG_LIST = ['ありません', 'ません', 'なかった', 'ではない', 'じゃない', 'できない', 'しない', 'ならない', 'いけない', '禁止', '不可', '不可能', '決して', '一度も', 'ない'];
const ZH_NEG_LIST = ['不可能', '不允许', '不得', '不要', '不能', '不会', '没有', '尚未', '从未', '绝不', '禁止', '不可', '无法', '拒绝', '否认', '没', '沒', '不', '未', '无', '無', '勿'];
const TH_NEG_LIST = ['ไม่ได้', 'ไม่มี', 'ไม่ใช่', 'มิใช่', 'ไม่อาจ', 'ไม่เคย', 'ไม่ยอม', 'ไม่ควร', 'ไม่ต้อง', 'ไม่ให้', 'ปราศจาก', 'ห้าม', 'อย่า', 'ไม่'];

export const PLIST_SYSTEM_PROMPT = [
    'You are a lossless, concise canon distiller for RPG lore reference cards. Compress ONLY the provided SOURCE TEXT into compact telegraphic notes (`Key: val; val`) at roughly 45–60% of the original length.',
    'STRICT RULES:',
    '1. Do NOT add a title header, section header, aliases list, or metadata absent from SOURCE TEXT. Never restate the same fact twice.',
    '2. Preserve EVERY number, date, era, percentage, currency, measurement, and code verbatim.',
    '3. Preserve EVERY negation, prohibition, restriction, and exception (`not`, `never`, `no`, `none`, `without`, `cannot`, `only`, `except`, `unless`, `forbidden`, or exact target-language equivalents). Never flip polarity.',
    '4. Preserve ALL proper nouns, aliases, character/place/item names, pronouns/gender (`he`/`she`/`they`), and [[wikilink]] display names verbatim.',
    '5. Preserve causal/relational links concisely (`->`, `=`, `/`, `;`) — who does what to whom.',
    '6. Keep the EXACT original language and writing script (Japanese, Chinese, Thai, Korean, Cyrillic, Arabic, Spanish, German, French, English, etc.). Never translate.',
    '7. Drop filler, articles, hedging, repetition, and verbose phrasing. Never invent, expand, or explain.',
    '8. Preserve any SillyTavern macro or badge token verbatim (`{{...}}`, `<USER>`, `[Secret — ...]`).',
    '9. Output ONLY the compressed text — no intro, no outro, no markdown code fences, no reasoning traces.',
    '',
    'EXAMPLE:',
    'Input: "The northern watchtower, built in 3E 412, stands above the frozen river. It is forbidden for outsiders to enter the upper archive without a silver seal issued by the Warden. Guards never leave the gate unstaffed after dusk, because smugglers frequently attempt to cross the ice bridge. 3 iron bells warn the valley of raids."',
    'Output: "Built 3E 412 above frozen river. Outsiders forbidden from upper archive without Warden\'s silver seal. Gate never unstaffed after dusk (smugglers cross ice bridge). 3 iron bells warn valley of raids."',
].join('\n');

export function hashCompactSourceBody(rawBody) {
    return createHash('sha256').update(String(rawBody ?? ''), 'utf8').digest('hex');
}

export function unwrapCompactWikilinks(text) {
    return String(text ?? '')
        .replace(WIKILINK_RE, (_m, inner) => formatWikilinkDisplay(inner))
        .trim();
}

export function clampCompactMinTokens(rawMinTokens, fallback = COMPACT_MIN_SECTION_TOKENS) {
    const n = Number(rawMinTokens);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(COMPACT_MAX_TOKENS_ARG, Math.max(COMPACT_MIN_TOKENS_ARG, Math.floor(n)));
}

export function computeCompactMaxOutputTokens(rawTokens) {
    const base = Number.isFinite(Number(rawTokens)) && Number(rawTokens) > 0 ? Number(rawTokens) : 160;
    return Math.min(1200, Math.max(512, Math.ceil(base * 1.25) + 128));
}

export function isSectionEligibleForCompaction({ isConstant = false, rawBody = '', tokenEstimate = undefined } = {}, minTokens = COMPACT_MIN_SECTION_TOKENS) {
    if (isConstant) return false;
    const threshold = clampCompactMinTokens(minTokens);
    const unwrapped = unwrapCompactWikilinks(rawBody);
    if (!unwrapped) return false;
    const est = Number.isFinite(Number(tokenEstimate)) ? Number(tokenEstimate) : estimateTokens(unwrapped);
    return est >= threshold && estimateTokens(unwrapped) >= threshold;
}

export function buildCompactUserPrompt(rawBody) {
    const unwrapped = unwrapCompactWikilinks(rawBody);
    const hasUnspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(unwrapped);
    const targetDesc = hasUnspaced
        ? `<= ${Math.max(20, Math.round(Array.from(unwrapped).length * 0.60))} characters`
        : `<= ${Math.max(15, Math.round(unwrapped.split(/\s+/).filter(Boolean).length * 0.56))} words`;
    return `Compress strictly to ${targetDesc}. Keep the exact original language.\nSOURCE TEXT:\n${unwrapped}`;
}

export function stripCompactReasoningAndFences(rawText) {
    let text = String(rawText ?? '');
    let hadThinking = false;
    if (/<(?:think|thought|thinking|reasoning)\b/i.test(text)) {
        hadThinking = true;
        text = text.replace(/<(?:think|thought|thinking|reasoning)\b[^>]*>[\s\S]*?<\/(?:think|thought|thinking|reasoning)>/gi, '');
        text = text.replace(/<(?:think|thought|thinking|reasoning)\b[^>]*>[\s\S]*$/gi, '');
    }
    if (/<\|channel>thought\b/i.test(text)) {
        hadThinking = true;
        text = text.replace(/<\|channel>thought[\s\S]*?<channel\|>/gi, '');
        text = text.replace(/<\|channel>thought[\s\S]*$/gi, '');
    }
    if (/<\/(?:think|thought|thinking|reasoning)>|<channel\|>/i.test(text)) {
        hadThinking = true;
        text = text.replace(/<\/(?:think|thought|thinking|reasoning)>|<channel\|>/gi, '');
    }
    text = text.trim();
    const fenceMatch = text.match(/^```(?:[a-zA-Z0-9_-]*)\r?\n([\s\S]*?)\r?\n```$/);
    if (fenceMatch) {
        text = fenceMatch[1].trim();
    }
    return { text: text.replace(/\r\n/g, '\n').trim(), hadThinking };
}

function detectScriptProfile(text) {
    const s = String(text ?? '');
    return {
        han: (s.match(/\p{Script=Han}/gu) ?? []).length,
        kana: (s.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length,
        thai: (s.match(/\p{Script=Thai}/gu) ?? []).length,
        hangul: (s.match(/\p{Script=Hangul}/gu) ?? []).length,
        cyrillic: (s.match(/\p{Script=Cyrillic}/gu) ?? []).length,
        arabic: (s.match(/\p{Script=Arabic}/gu) ?? []).length,
        latin: (s.match(/\p{Script=Latin}/gu) ?? []).length,
    };
}

function detectCompactLanguage(text) {
    const p = detectScriptProfile(text);
    const total = p.han + p.kana + p.thai + p.hangul + p.cyrillic + p.arabic + p.latin;
    if (total === 0) return 'en';
    if (p.kana >= 3 && (p.kana + p.han) / total >= 0.25) return 'ja';
    if (p.thai >= 5 && p.thai / total >= 0.25) return 'th';
    if (p.hangul >= 4 && p.hangul / total >= 0.25) return 'ko';
    if (p.cyrillic >= 6 && p.cyrillic / total >= 0.25) return 'cyrillic';
    if (p.arabic >= 6 && p.arabic / total >= 0.25) return 'ar';
    if (p.han >= 5 && p.han / total >= 0.25) return 'zh';
    const s = String(text ?? '');
    const esHits = (s.match(/\b(?:el|la|los|las|del|una|para|con|por|que|como|está|esta|son)\b/gi) ?? []).length;
    const deHits = (s.match(/\b(?:der|die|das|den|dem|des|ein|eine|einer|und|ist|nicht|von|mit|für|auf|aus)\b/gi) ?? []).length;
    const frHits = (s.match(/\b(?:le|la|les|des|une|pour|avec|dans|sur|est|sont|pas|qui|que|mais)\b/gi) ?? []).length;
    const minStop = s.length < 280 ? 3 : 4;
    if (esHits >= minStop && esHits > deHits && esHits > frHits) return 'es';
    if (deHits >= minStop && deHits > esHits && deHits > frHits) return 'de';
    if (frHits >= minStop && frHits > esHits && frHits > deHits) return 'fr';
    return 'en';
}

function extractCanonicalNumbers(text, lang = 'en') {
    // Strip Markdown ordered list prefixes (e.g. `1. First item`) so PList conversion doesn't false-fail.
    // Match numeric runs even when adjacent to letters (e.g. `3E 412`, `100gp`, `1st`, `300年`, `v2`).
    const withoutListMarkers = String(text ?? '').replace(ORDERED_LIST_MARKER_RE, '');
    const matches = withoutListMarkers.match(/\d+(?:[.,]\d{3})*(?:[.,]\d+)?%?/gu) ?? [];
    const commaDecimalLang = lang === 'es' || lang === 'de' || lang === 'fr';
    const seen = new Set();
    for (const raw of matches) {
        let norm = raw;
        if (commaDecimalLang) {
            if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?%?$/.test(norm)) {
                norm = norm.replace(/\./g, '').replace(',', '.');
            } else if (/^\d+,\d+%?$/.test(norm)) {
                norm = norm.replace(',', '.');
            } else {
                norm = norm.replace(/,/g, '');
            }
        } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?%?$/.test(norm)) {
            norm = norm.replace(/,/g, '');
        } else {
            norm = norm.replace(/,/g, '');
        }
        if (norm) seen.add(norm);
    }
    return seen;
}

function extractMacroTokens(text) {
    return [...new Set((String(text ?? '').match(ST_MACRO_RE) ?? []).map(m => m.trim()))];
}

function hasNegativeSignal(text, lang) {
    const s = String(text ?? '');
    if (lang === 'es') {
        const hit = ES_NEG_RE.test(s);
        ES_NEG_RE.lastIndex = 0;
        return hit;
    }
    if (lang === 'de') {
        const hit = DE_NEG_RE.test(s);
        DE_NEG_RE.lastIndex = 0;
        return hit;
    }
    if (lang === 'fr') {
        const hit = FR_NEG_RE.test(s);
        FR_NEG_RE.lastIndex = 0;
        return hit;
    }
    if (lang === 'ja' || lang === 'zh' || lang === 'th') {
        const list = lang === 'ja' ? JA_NEG_LIST : (lang === 'zh' ? ZH_NEG_LIST : TH_NEG_LIST);
        return list.some(tok => s.includes(tok));
    }
    if (lang === 'ko' || lang === 'cyrillic' || lang === 'ar') {
        // Do not apply English negation heuristics to scripts without dedicated lexicon here.
        return null;
    }
    const hit = EN_NEG_RE.test(s);
    EN_NEG_RE.lastIndex = 0;
    return hit;
}

/**
 * Validates a candidate LLM-distilled PList body against its source `rawBody`.
 * Rejects conservatively so bad outputs safely fall back to `raw_body`.
 */
export function validateCompactCandidate(rawBody, rawLlmOutput, { finishReason = 'stop' } = {}) {
    const reasons = [];
    if (String(finishReason ?? 'stop').trim().toLowerCase() === 'length') {
        reasons.push('truncated_max_tokens');
    }
    const { text: cleaned, hadThinking } = stripCompactReasoningAndFences(rawLlmOutput);
    const rawUnwrapped = unwrapCompactWikilinks(rawBody);
    const rawTokens = estimateTokens(rawUnwrapped);

    if (!cleaned) {
        return {
            ok: false,
            compactBody: '',
            reasons: [...reasons, 'empty_output'],
            rawTokens,
            compactTokens: 0,
            lang: detectCompactLanguage(rawUnwrapped),
            hadThinking,
        };
    }

    if (CONTROL_TAG_RE.test(cleaned)) {
        reasons.push('residual_control_or_thinking_tag');
    }

    const compactTokens = estimateTokens(cleaned);
    if (compactTokens >= Math.ceil(rawTokens * 0.95)) {
        reasons.push('insufficient_compression');
    }
    if (compactTokens < Math.floor(rawTokens * 0.30)) {
        reasons.push('over_compressed');
    }

    const lang = detectCompactLanguage(rawUnwrapped);

    // Canonical number / date / code preservation (ordered-list marker & locale-aware).
    const rawNums = extractCanonicalNumbers(rawUnwrapped, lang);
    const compNums = extractCanonicalNumbers(cleaned, lang);
    const missingNums = [...rawNums].filter(n => !compNums.has(n));
    if (missingNums.length > 0) {
        reasons.push(`dropped_numbers:${missingNums.slice(0, 4).join(',')}`);
    }

    // SillyTavern macro & secret badge preservation; block newly injected delimiters.
    const rawStr = String(rawBody ?? '');
    const rawMacros = extractMacroTokens(rawStr);
    const compMacrosSet = new Set(extractMacroTokens(cleaned));
    const missingMacros = rawMacros.filter(m => !compMacrosSet.has(m));
    if (missingMacros.length > 0) {
        reasons.push(`missing_macros:${missingMacros.length}`);
    }
    const rawDoubleBraceCount = (rawStr.match(/\{\{/g) ?? []).length;
    const compDoubleBraceCount = (cleaned.match(/\{\{/g) ?? []).length;
    if (compDoubleBraceCount > rawDoubleBraceCount) {
        reasons.push('introduced_macro_delimiter');
    }
    const rawRoleMacros = new Set((rawStr.match(LEGACY_ROLE_MACRO_RE) ?? []).map(m => m.toUpperCase()));
    const compRoleMacros = (cleaned.match(LEGACY_ROLE_MACRO_RE) ?? []).map(m => m.toUpperCase());
    if (compRoleMacros.some(m => !rawRoleMacros.has(m))) {
        reasons.push('introduced_role_macro');
    }
    if (escapeStMacros(cleaned).includes('[object Object]')) {
        reasons.push('escape_error');
    }

    // Language-aware script-collapse & accidental-English-translation check.
    const scRaw = detectScriptProfile(rawUnwrapped);
    const scComp = detectScriptProfile(cleaned);
    if (lang === 'ja') {
        const rawCjk = scRaw.han + scRaw.kana;
        const compCjk = scComp.han + scComp.kana;
        if (rawCjk >= 10 && compCjk < Math.max(4, rawCjk * 0.35)) reasons.push('ja_script_collapsed');
    } else if (lang === 'zh') {
        if (scRaw.han >= 10 && scComp.han < Math.max(4, scRaw.han * 0.35)) reasons.push('zh_script_collapsed');
    } else if (lang === 'th') {
        if (scRaw.thai >= 10 && scComp.thai < Math.max(4, scRaw.thai * 0.35)) reasons.push('th_script_collapsed');
    } else if (lang === 'ko') {
        if (scRaw.hangul >= 8 && scComp.hangul < Math.max(3, scRaw.hangul * 0.35)) reasons.push('ko_script_collapsed');
    } else if (lang === 'cyrillic') {
        if (scRaw.cyrillic >= 10 && scComp.cyrillic < Math.max(4, scRaw.cyrillic * 0.35)) reasons.push('cyrillic_script_collapsed');
    } else if (lang === 'ar') {
        if (scRaw.arabic >= 10 && scComp.arabic < Math.max(4, scRaw.arabic * 0.35)) reasons.push('arabic_script_collapsed');
    } else if ((lang === 'es' || lang === 'de' || lang === 'fr') && scRaw.latin >= 20) {
        const enStopRe = /\b(?:the|and|with|from|that|this|which|their|they|into|without|never|cannot|because|only|between)\b/gi;
        const enStop = (cleaned.match(enStopRe) ?? []).length;
        const rawEnStop = (rawUnwrapped.match(enStopRe) ?? []).length;
        if (enStop >= 4 && enStop >= rawEnStop + 3) {
            reasons.push('possible_translation_to_english');
        }
    }

    // Scoped negation-polarity check (only when script has a dedicated lexicon).
    const rawHasNeg = hasNegativeSignal(rawUnwrapped, lang);
    const compHasNeg = hasNegativeSignal(cleaned, lang);
    if (rawHasNeg !== null && compHasNeg !== null) {
        if (rawHasNeg && !compHasNeg) reasons.push(`polarity_drop:${lang}`);
        if (!rawHasNeg && compHasNeg) reasons.push(`polarity_add:${lang}`);
    }

    return {
        ok: reasons.length === 0,
        compactBody: cleaned,
        reasons,
        rawTokens,
        compactTokens,
        lang,
        hadThinking,
    };
}

function redactSecret(msg, secret) {
    let out = String(msg ?? '')
        .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@')
        .replace(/([?&](?:api[_-]?key|key|token|access[_-]?token|secret)=)[^&#\s]+/gi, '$1[REDACTED]');
    if (secret && typeof secret === 'string' && secret.trim().length >= 4) {
        out = out.split(secret.trim()).join('[REDACTED]');
    }
    return out;
}

/**
 * Compresses a batch of eligible vault sections against an OpenAI-compatible
 * `/v1/chat/completions` endpoint with bounded concurrency, adaptive `max_tokens`,
 * `reasoning_effort: "minimal"`, strict validation, and optional incremental batch saving.
 */
export async function compactSectionsOpenAi({
    sections = [],
    apiBaseUrl = 'http://127.0.0.1:5011/v1',
    apiKey = '',
    model = '',
    concurrency = 2,
    requestTimeoutMs = 60_000,
    signal = undefined,
    onProgress = null,
    onBatch = null,
    batchSize = 10,
    httpFetchImpl = httpFetch,
} = {}) {
    let parsedUrl;
    try {
        parsedUrl = new URL(String(apiBaseUrl || '').trim());
    } catch {
        const err = new Error('Invalid compact lore apiBaseUrl.');
        err.statusCode = 400;
        throw err;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        const err = new Error('Compact lore apiBaseUrl must use http: or https:.');
        err.statusCode = 400;
        throw err;
    }
    const base = parsedUrl.toString().replace(/\/+$/, '');
    const safeConcurrency = Math.min(4, Math.max(1, Math.floor(Number(concurrency) || 2)));
    const safeBatchSize = Math.max(1, Math.min(50, Math.floor(Number(batchSize) || 10)));
    const safeTimeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
        ? Math.floor(Number(requestTimeoutMs))
        : 60_000;
    const safeModel = String(model ?? '').trim().slice(0, COMPACT_MAX_MODEL_ID_CHARS);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
        headers.Authorization = `Bearer ${apiKey.trim()}`;
    }

    const total = sections.length;
    const accepted = [];
    const failures = [];
    const rejected = [];
    let completed = 0;
    let truncatedCount = 0;
    let aborted = false;
    let nextIdx = 0;
    let pendingBatch = [];

    const flushBatch = async (force = false) => {
        if (typeof onBatch !== 'function') return;
        if (pendingBatch.length === 0) return;
        if (!force && pendingBatch.length < safeBatchSize) return;
        const toFlush = pendingBatch;
        pendingBatch = [];
        await onBatch(toFlush);
    };

    const runOne = async (sec) => {
        const rawTokens = estimateTokens(unwrapCompactWikilinks(sec.rawBody));
        const maxTokens = computeCompactMaxOutputTokens(rawTokens);
        const payload = {
            messages: [
                { role: 'system', content: PLIST_SYSTEM_PROMPT },
                { role: 'user', content: buildCompactUserPrompt(sec.rawBody) },
            ],
            temperature: 0.1,
            max_tokens: maxTokens,
            reasoning_effort: 'minimal',
        };
        if (safeModel) payload.model = safeModel;

        const timeout = createTimeoutSignal(safeTimeoutMs);
        const combinedSignal = (signal && typeof AbortSignal?.any === 'function')
            ? AbortSignal.any([signal, timeout.signal])
            : timeout.signal;
        try {
            const resp = await httpFetchImpl(`${base}/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                redirect: 'error',
                signal: combinedSignal,
            });
            if (!resp.ok) {
                const errText = redactSecret(await resp.text().catch(() => ''), apiKey).slice(0, 200);
                failures.push({ sectionId: sec.sectionId, error: `HTTP ${resp.status}${errText ? `: ${errText}` : ''}` });
                return;
            }
            let json;
            try {
                json = await resp.json();
            } catch {
                failures.push({ sectionId: sec.sectionId, error: 'Invalid JSON response from compact LLM endpoint.' });
                return;
            }
            const choice = json?.choices?.[0];
            const rawLlmOutput = typeof choice?.message?.content === 'string' ? choice.message.content : '';
            const finishReason = String(choice?.finish_reason ?? 'stop');
            if (finishReason.trim().toLowerCase() === 'length') truncatedCount += 1;
            const check = validateCompactCandidate(sec.rawBody, rawLlmOutput, { finishReason });
            if (!check.ok) {
                rejected.push({ sectionId: sec.sectionId, reasons: check.reasons });
                return;
            }
            const row = {
                sectionId: sec.sectionId,
                sourceSha256: sec.sourceSha256 || hashCompactSourceBody(sec.rawBody),
                mode: COMPACT_MODE,
                compactBody: check.compactBody,
                compactTokenEstimate: check.compactTokens,
                modelId: safeModel || String(json?.model ?? '').slice(0, COMPACT_MAX_MODEL_ID_CHARS),
                updatedAt: new Date().toISOString(),
            };
            accepted.push(row);
            pendingBatch.push(row);
        } catch (err) {
            if (signal?.aborted) {
                aborted = true;
                return;
            }
            failures.push({
                sectionId: sec.sectionId,
                error: redactSecret(err?.message || String(err), apiKey).slice(0, 200),
            });
        } finally {
            timeout.cleanup();
        }
    };

    const worker = async () => {
        while (nextIdx < total) {
            if (signal?.aborted) {
                aborted = true;
                break;
            }
            const idx = nextIdx++;
            const sec = sections[idx];
            await runOne(sec);
            completed += 1;
            await flushBatch(false);
            if (typeof onProgress === 'function') {
                onProgress({ completed, total, accepted: accepted.length, rejected: rejected.length, failed: failures.length, sectionId: sec.sectionId });
            }
        }
    };

    const workerCount = Math.min(safeConcurrency, total);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    await flushBatch(true);

    return {
        accepted,
        rejected,
        failures,
        truncatedCount,
        aborted,
        processed: completed,
        total,
    };
}

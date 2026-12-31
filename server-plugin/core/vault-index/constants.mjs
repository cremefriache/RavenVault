/**
 * RavenVault 4NF Vault Index constants, normalization helpers, tokenization, and ST macro escaping.
 */
import { createHash } from 'node:crypto';
import {
    extractUnspacedFtsTokens,
    normalizeLookupKey,
    splitWikilinkTarget,
    UNSPACED_OR_CJK_SCRIPT_RE,
    UNSPACED_SCRIPT_RE,
} from '../markdown-parser.mjs';

export { extractUnspacedFtsTokens, UNSPACED_OR_CJK_SCRIPT_RE, UNSPACED_SCRIPT_RE };

export const SCHEMA_VERSION = '5';

export const MAX_EMBEDDING_SIDECAR_BYTES = 6 * 1024 * 1024;

export const TIER_PRECEDENCE = {
    chat: 3,
    character: 2,
    group: 2,
    global: 1,
};

export function normalizeTagKey(raw) {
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

export function normalizeTagFilterList(raw) {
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

export function normalizeEntityTypeFilterList(raw) {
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

export function normalizeKnowerKey(raw) {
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

export function normalizeIdentityKeyList(raw) {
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

export function normalizeRelPathSet(relPaths) {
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

export const IGNORED_DIRS = new Set([
    '.obsidian',
    '.trash',
    '.git',
    '.github',
    'node_modules',
    '_raw',
    'raw',
]);

export const ENGLISH_STOPWORDS = new Set([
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

export const SMALL_VAULT_CHITCHAT_TERMS = new Set([
    'afternoon', 'alright', 'appreciate', 'appreciated', 'appreciates', 'appreciating',
    'awful', 'awhile', 'breakfast', 'brr', 'bye', 'coffee', 'dinner', 'doing', 'earlier',
    'evening', 'feel', 'feeling', 'fine', 'glad', 'goodbye', 'goodnight', 'great', 'haha',
    'happy', 'headache', 'heh', 'hello', 'help', 'helped', 'helping', 'helps', 'hey', 'hi',
    'hmm', 'hope', 'hoped', 'hoping', 'how', 'hungry', 'lately', 'lunch', 'maybe', 'morning',
    'neck', 'nice', 'night', 'ok', 'okay', 'outside', 'phew', 'please', 'rain', 'raining',
    'really', 'recently', 'sigh', 'sleep', 'slept', 'soon', 'sorry', 'terribly', 'thank',
    'thanks', 'tired', 'today', 'tomorrow', 'tonight', 'ugh', 'weather', 'welcome',
    'wonderful', 'worried', 'worry', 'worries', 'worrying', 'yesterday',
]);

export const GENERIC_STRUCTURAL_HEADINGS = new Set([
    'overview', 'introduction', 'intro', 'summary', 'notes', 'history', 'background',
    'appearance', 'personality', 'details', 'general', 'index', 'contents', 'table of contents',
    'quick walkthrough', 'detailed walkthrough', 'related quests', 'see also', 'references', 'links',
]);

export const NAVIGATION_LIST_HEADINGS = new Set([
    'related quests', 'index', 'contents', 'table of contents', 'see also', 'references', 'links',
]);

export const PASS_RRF_FLOOR_RATIO = 0.40;

export const EXPLICIT_ALIAS_RRF_FLOOR_RATIO = 0.24;

export const PRIOR_CARRYOVER_WEIGHT = 0.80;

export const MAX_PRIOR_CARRYOVER_PAGES = 3;

export const PRIOR_CONTEXT_CARRYOVER_TAIL_CHARS = 1200;

export const PASS1_MIN_REMAINING_TOKENS = 20;

export const PASS1_MAX_SKIPS = 6;

export const PASS1_MMR_REDUNDANCY_WEIGHT = 0.28;

export const PASS1_MMR_NOVELTY_WEIGHT = 0.06;

export const PASS1_MMR_SAME_ENTITY_VEC_SIM_FLOOR = 0.83;

export const PASS1_MMR_CROSS_ENTITY_VEC_SIM_FLOOR = 0.91;

export const PASS1_MMR_LEX_COVER_FLOOR = 0.56;

export const PASS1_CROWDING_REF_TOKENS = 720;

export const PASS1_BUDGET_SHARE_KNEE = 0.25;

export const PASS1_BUDGET_SHARE_EXPONENT = 0.18;

export const PASS1_TAIL_CLIFF_TOP_RATIO = 0.52;

export const PASS2_SNIPPET_MAX_TOKENS = 35;

export const PASS2_TAIL_NEIGHBOR_MIN_HIT_ORDER = 5;

export const PASS2_TAIL_NEIGHBOR_MIN_QUERY_SCORE = 0.38;

export const QUERY_SUBCLAUSE_MIN_CHARS = 72;

export const QUERY_SUBCLAUSE_MAX_CHARS = 380;

export const QUERY_SUBCLAUSE_MIN_SPAN_CHARS = 28;

export const QUERY_SUBCLAUSE_MIN_CONTENT_TERMS = 4;

export const MAX_QUERY_SUBCLAUSES = 2;

export const QUERY_SUBCLAUSE_SKIP_MIN_SECTION_BM25 = 3.5;

export const QUERY_SUBCLAUSE_SKIP_MIN_LEAD_BM25 = 6.0;

export const QUERY_SUBCLAUSE_SKIP_MIN_CLAUSE_TERMS = 2;

export const QUERY_SUBCLAUSE_SKIP_MAX_CANDIDATE_SECTIONS = 12;

export const GAZETTEER_HOMONYM_MIN_CHARS = 51;

export const GAZETTEER_HOMONYM_MIN_WORDS = 7;

export const ZERO_NOISE_BM25_BASE_TERM_COUNT = 12;

export const ZERO_NOISE_BM25_BASE_FLOOR = 6.0;

export const ZERO_NOISE_MIN_MATCHED_RATIO = 0.04;

export const LONG_QUERY_WINDOW_MIN_CHARS = 2400;

export const LONG_QUERY_WINDOW_MAX_CHARS = 1600;

export const LONG_QUERY_WINDOW_MAX_EST_TOKENS = 450;

export const QUERY_CONTRASTIVE_VETO_RE = /\b(?:rather\s+than|instead\s+of|as\s+opposed\s+to|unlike|not\s+(?:the|a|an|any|from|by|in|on|for)|except\s+for|save\s+for)\b/i;

export const QUERY_NEGATION_LEAD_RE = /^(?:not|never|without|nor|unlike|except|instead|rather)\b/i;

export const QUERY_ANAPHORIC_SUBCLAUSE_RE = /\b(?:he|him|his|she|her|hers|it|its|they|them|their|theirs|that|those|these|there)\b/i;

export const QUERY_COMPOUND_INTERROGATIVE_SPLIT_RE = /\s+\b(?:and|or)\s+(?=(?:what|who|whom|whose|where|when|why|how|which)\b)/i;

export const CONSTANT_HUB_NEIGHBOR_TYPES = new Set(['situation', 'rule', 'law', 'lore']);

export const WORLD_DIRECTOR_ENTITY_TYPES = new Set(['situation', 'event']);

export const WORLD_DIRECTOR_MAX_TOKENS = 110;

export const WORLD_DIRECTOR_MIN_HEADROOM_TOKENS = 64;

export const DIRECTOR_RECALL_PHRASE_RE = /\b(?:do you remember|can you recall|could you recall|remind me\s+(?:what|who|where|when|why|how|which|about|of what)|what do you (?:personally )?know|what did you (?:personally )?(?:see|hear|witness|observe)|tell me (?:everything|what) you know)\b/i;

export const DIRECTOR_RECALL_IMPERATIVE_RE = /(?:^|[.!;:\n—–,"“'‘(*_])[ \t\r]*(?:(?:can|could|would|will)\s+you\s+)?(?:(?:please|just)\s+)?(?:walk me through|summarize|recap|list all|recite\s+(?:the|all|every|my|our|your|his|her|their))\b/i;

export const DIRECTOR_FORWARD_QUESTION_RE = /\b(?:what(?:'s| is)\s+(?:happening|going on|new|next|ahead|out there|the\s+(?:news|trouble|word|plan))|what\s+happens\s+next|(?:what|where)\s+(?:should|shall|do we)\s+(?:do|go|head|try|check)|where(?:'re|\s+are)\s+we\s+(?:going|headed|heading)\b|(?:what|where)\s+(?:could|would)\s+(?!have\b)(?:we|you)\s+(?:do|go|try|like)|who(?:'s|\s+is)\s+(?:coming|ready|with\s+(?:me|us))\b|who\s+(?:wants to|is coming|comes with)\b|where(?:'s| is)\s+(?:everyone|everybody)\b|anything\s+(?:happening|unusual|new|wrong|stirring)|is\s+(?:anyone|anybody)\s+(?:around|here|there)|is\s+there\s+any\s+(?:word|news|trouble)|shall\s+we\b)\b/i;

export const DIRECTOR_INTERROGATIVE_LEAD_RE = /(?:^|[,;:\n—–\-"“'‘(*_])[ \t\r]*(?:where(?:'s)?|when|who(?:'s)?|whose|why|what(?:'s)?|which|how|did|was|were|had|has|have|does|do)\b/i;

export const DIRECTOR_PAST_OR_RECALL_MARKER_RE = /\b(?:did|was|were|had|happened|took|left|said|told|promised|vowed|signed|built|found|lost|dropped|gave|handed|paid|cost|owed|stolen|stole|went|came|met|heard|saw|witnessed|received|recovered|evolved|changed|resolved|earlier|before|last|ago|originally|back in|since|yet|so far|ever)\b/i;

export const DIRECTOR_STATUS_INTERROGATIVE_RE = /(?:^|[,;:\n—–\-"“'‘(*_])[ \t\r]*(?:how\s+(?:many|much|long|often|old|has|have)\b|when\b|whose\b|which\b|where(?:'s|\s+(?:is|are|was|were|do|does|has|have))\b|who(?:'s|\s+(?:is|are|was|were|has|have|dwells|lives|runs|leads|owns|commands|guards|holds))\b|what(?:'s|\s+(?:is|are|was|were|has|have))\s+(?:the|his|her|their|our|my|your|a|an|\S+'s)\b|has\s+\S+\s+\S+|does\s+(?:\S+\s+){1,4}(?:know|have|own|remember|hold|carry|keep)\b)/i;

export const DIRECTOR_CJK_RECALL_Q_RE = /(?:哪里|哪儿|何时|什么时候|多少|几个|几名|是谁|谁(?:拿|偷|说|给|放|去)|发生(?:了)?什么|记得|回忆|怎么回事)/u;

export const DIRECTOR_SENTENCE_MATCH_RE = /[^.!?\n？！。]+(?:[.!?？！。]+["”')*_\]」』》】]*|$)/gu;

export const DIRECTOR_QUESTION_END_RE = /[?？][.!?？！。"”')*_\]」』》】]*$/u;

export const DIRECTOR_TRAILING_Q_PUNCT_RE = /[.!?？！。"”')*_\]」』》】]+$/u;

export const DIRECTOR_CLAUSE_SPLIT_RE = /(?:[,;—–][ \t]*(?:and|or|but)[ \t]+|—[ \t]*|[ \t]–[ \t]+|;[ \t]*)/i;

export const DIRECTOR_RELATIVE_ASIDE_RE = /,[ \t]*(?:who|which|whose)\b[^,\n]{1,80},/gi;

export const DIRECTOR_ADVERBIAL_WHEN_ASIDE_RE = /,[ \t]*when[ \t]+(?:we|you|i|they|he|she)\b[^,\n]{1,80},/gi;

export const DIRECTOR_INTERJECTION_PREFIX_RE = /^(?:wait|hey|say|listen|look|tell me|excuse me|pardon me|by the way|btw|honestly|actually|seriously|quick question|real quick|sorry|so|well|now|um|uh|oh|ah|alright|all right|okay|ok)$/i;

export const DIRECTOR_TRAILING_TAG_RE = /^(?:by the way|remind me|you know|i mean|right now|at all|in fact|after all|to be honest|for real|for sure|of course|if you remember|if you know|(?:do|would|did|can|could)[ \t]+you[ \t]+(?:think|say|know|recall|remember|mean)|my[ \t]+(?:friend|lord|lady|king|queen|captain|lieutenant|factor))$/i;

export const DIRECTOR_TRAILING_PROPER_VOCATIVE_RE = /^(?:[A-Z][\p{L}'-]+)(?:[ \t]+[A-Z][\p{L}'-]+){0,2}$/u;

export const MIN_DIRECTOR_SNIPPET_CHARS = 24;

export const MIN_DIRECTOR_SNIPPET_WORDS = 4;

export const PHATIC_SMALL_TALK_MAX_CHARS = 260;

export const PHATIC_SMALL_TALK_CUE_RE = new RegExp(
    [
        String.raw`\b(?:good\s+(?:morning|afternoon|evening|night)|how\s+(?:are|have)\s+you\s+(?:been|doing|holding\s+up|feeling|faring)|how(?:'re|'ve)\s+you\s+(?:been|doing|holding\s+up|feeling|faring)|how\s+are\s+you\b|did\s+you\s+sleep\b|slept\s+(?:terribly|awful|badly|poorly|well|alright|fine)\b|thanks?\s+for\s+(?:waiting|having|letting|checking)\b|thank\s+you\s+for\s+(?:waiting|having|letting|checking)\b|mind\s+if\s+(?:i|we)\s+(?:sit|rest|warm|catch|stay|take\s+a|pour|grab)\b|(?:let\s+me\s+|just\s+)?catch\s+(?:my|our)\s+breath\b|(?:hold\s+on|give\s+me|wait)\s+a\s+(?:second|minute|moment)\b|fair\s+enough\b|(?:warming|warm)\s+(?:my|our)\s+(?:hands|fingers|boots|feet)\b|pour\s+(?:yourself|myself)\s+a\b)`,
        // Standard closed-class multilingual greetings, farewells, how-are-you phrases, and thanks
        String.raw`(?<![\p{L}\p{M}\p{N}])(?:buenos\s+días|buenas\s+(?:tardes|noches)|hola|gracias|cómo\s+est[aá]s|qué\s+tal|guten\s+(?:morgen|tag|abend)|gute\s+nacht|hallo|danke|wie\s+geht(?:'s|\s+es)\s+(?:dir|euch|ihnen)|wie\s+war\s+(?:dein|euer|ihr)\s+tag)(?![\p{L}\p{M}\p{N}])`,
        String.raw`(?:おはよう|こんにちは|こんばんは|おやすみ|ありがとう|你好|早上好|早安|晚安|谢谢|สวัสดี|ขอบคุณ|ราตรีสวัสดิ์)`,
    ].join('|'),
    'iu',
);

export const PHATIC_WEATHER_TAG_RE = /(?:^|[.!;:\n—–"“'‘(*_])[ \t]*(?:quiet|nice|cold|chilly|freezing|lovely|rough|long|wild|peaceful|calm|foggy|stormy|rainy|snowy|windy)\s+(?:morning|afternoon|evening|night|day|weather|shift)\b[^?\n]{0,80}\b(?:isn't|ain't|wasn't)\s+it\b/i;

export const PHATIC_LORE_VETO_RE = new RegExp(
    [
        String.raw`\b(?:who(?:'s|\b)|whose\b|where(?:'s|\b)|when(?:'s|\b)|why(?:'s|\b)|which\b|what(?:'s|\s+(?:is|are|was|were|has|have|had|do|does|did|can|could|should|shall|will|would|happened|happens|about|kind|sort|type))\b|how\s+(?:many|much|often|old|far|deep|high|do|does|did|can|could|should|shall|will|would|is|are|was|were)\b(?!\s+you\b)|tell\s+(?:me|us)\s+(?:about|what|who|where|when|why|how)\b|explain\b|describe\b|remind\s+me\b|do\s+you\s+(?:know|remember|recall)\b|order|ordering|buy|buying|sell|selling|trade|trading|hire|hiring|bribe|bribing|rumors?|news|wares|bounty|bounties|quests?|contracts?|enter|entering|(?<!out\s)(?:step|walk|duck|slip|sneak)\s+(?:into|inside)\b|(?:climb|descend|sprint)\s+(?:into|inside|down|up|onto)\b|unlock|unlocking|lockpicks?|search|searching|inspect|inspecting|examine|examining|investigate|investigating|look\s+around\b|scan|scanning|attack|attacking|draw|drawing|unsheathe|confront|confronting|steal|stealing|cast|casting|sail|sailing|board|boarding|smuggle|smuggling|fence|fencing)\b`,
        // Multilingual interrogative/inquiry/action vetoes so greeting-prefixed lore queries are never treated as phatic small talk
        String.raw`(?<![\p{L}\p{M}\p{N}])(?:qué\s+(?!buen|lindo|bonito|rico|calor|frío|bien|mal|tal\b|d[ií]a|tarde|noche|mañana|tiempo)|cómo\s+(?!est[aá]s|te\s+va|and[aá]s|has\s+estado)|wie\s+(?!geht|war\s+(?:dein|euer|ihr))|(?:was\s+(?:ist|sind|war|waren|hat|haben|gibt|passiert|geschieht|geschah|bedeutet|steckt|liegt|verbirgt|kann|können|soll|wird|wurde|macht|tun|weißt|weisst|kennst)|quién|quiénes|dónde|por\s+qué|cuál|cuénta\p{L}*|dime|conoce\p{L}*|sabe\p{L}*|busca\p{L}*|investiga\p{L}*|explica\p{L}*|compra\p{L}*|entra\p{L}*|wer|wo|wohin|woher|warum|welche\p{L}*|erzähl\p{L}*|sag\s+mir|kennst|weißt|weisst|such(?:e|en|st|t)|untersuch\p{L}*|erklär\p{L}*|kauf\p{L}*)(?![\p{L}\p{M}\p{N}]))`,
        String.raw`(?:どこ|誰|なぜ|どう(?:やって|す|な|し|い|動|鳴|使|作|開)|何(?:が|を|の|か|だ|です)|教え|詳しく|知(?:り|って|る)|探(?:し|す)|調(?:べ|査)|秘密|仕組み|什么|哪|谁|怎么(?!样|了\s*$)|为什么|告诉|请问|知道|了解|找|查|买|打听|อะไร|ที่ไหน|ใคร|ทำไม|อย่างไร|เล่าเรื่อง|ถาม|รู้|หา|ซื้อ|ซ่อน|ใช่ไหม)`,
    ].join('|'),
    'iu',
);

export const CJK_SCRIPT_RE = UNSPACED_OR_CJK_SCRIPT_RE;

export const SHORT_HASH_ENTITY_RE = /^[\p{L}\p{N}]#$/u;

export const UNSPACED_FTS_MAX_TERMS = 48;

const PURE_HIRAGANA_RUN_RE = /^[\p{Script=Hiragana}\u30FC\u309D\u309E]+$/u;

const NON_ASCII_WORD_RE = /[^\x00-\x7F\u2000-\u206F]/;

export function tokenizeForMatch(text) {
    const raw = String(text ?? '');
    if (!raw) return [];
    if (!NON_ASCII_WORD_RE.test(raw)) {
        const lower = raw
            .replace(/([A-Za-z0-9]+)[’']s(?![A-Za-z0-9])/g, '$1')
            .toLowerCase();
        return lower.match(/[a-z0-9]+/g) ?? [];
    }
    const cleaned = raw
        .normalize('NFC')
        .replace(/[’']/g, "'")
        .replace(/([\p{L}\p{N}][\p{L}\p{M}\p{N}]*)'s(?![\p{L}\p{M}\p{N}])/gu, '$1')
        .toLowerCase();
    return cleaned.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
}

export function normalizeStemToken(token) {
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

export function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function escapeRegExp(str) {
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

export function extractSearchTerms(queryText, maxTokens = 160, options = {}) {
    let rawMaxTokens = maxTokens;
    let opts = options;
    if (typeof maxTokens === 'object' && maxTokens !== null) {
        opts = maxTokens;
        rawMaxTokens = opts.maxTokens ?? 160;
    }
    const enableUnspacedSegmentation = opts?.enableUnspacedSegmentation !== false;
    const budget = Number.isFinite(rawMaxTokens) ? Math.max(0, Math.trunc(rawMaxTokens)) : 160;
    if (budget === 0) {
        return {
            expressions: [],
            individualTerms: [],
            contentExpressions: [],
            contentTerms: [],
            unspacedTermMeta: new Map(),
            hasOnlyHiraganaContent: false,
        };
    }

    const rawStr = String(queryText ?? '');
    const isAsciiOnly = !NON_ASCII_WORD_RE.test(rawStr);
    const cleaned = isAsciiOnly
        ? rawStr.replace(/([A-Za-z0-9]+)[’']s(?![A-Za-z0-9])/g, '$1')
        : rawStr
            .normalize('NFC')
            .replace(/[’']/g, "'")
            .replace(/([\p{L}\p{N}][\p{L}\p{M}\p{N}]*)'s(?![\p{L}\p{M}\p{N}])/gu, '$1');

    const expressions = [];
    const individualTerms = [];
    const contentExpressions = [];
    const contentTerms = [];
    const unspacedTermMeta = new Map();

    // Collect 2-part hyphenated/slashed/underscore code phrases in last-occurrence order.
    const hasHyphenOrSlash = cleaned.includes('-') || cleaned.includes('/');
    const hasUnderscore = cleaned.includes('_');
    let codePhraseMap = null;
    if (hasHyphenOrSlash || hasUnderscore) {
        codePhraseMap = new Map();
        const recordCodePhrase = (p1, p2) => {
            const phrase = `${p1} ${p2}`;
            const isContent =
                (!ENGLISH_STOPWORDS.has(p1) && !SMALL_VAULT_CHITCHAT_TERMS.has(p1))
                || (!ENGLISH_STOPWORDS.has(p2) && !SMALL_VAULT_CHITCHAT_TERMS.has(p2));
            if (codePhraseMap.has(phrase)) codePhraseMap.delete(phrase);
            codePhraseMap.set(phrase, isContent);
        };
        if (hasHyphenOrSlash) {
            const re = isAsciiOnly
                ? /(?<![A-Za-z0-9])([A-Za-z0-9]{1,16})[-/]([A-Za-z0-9]{1,16})(?![A-Za-z0-9])/g
                : /(?<![\p{L}\p{M}\p{N}])([\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,15})[-/]([\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,15})(?![\p{L}\p{M}\p{N}])/gu;
            for (const m of cleaned.matchAll(re)) {
                const p1 = m[1].toLowerCase();
                const p2 = m[2].toLowerCase();
                if (/\d/.test(p1) || /\d/.test(p2) || (p1.length >= 2 && p2.length >= 1)) {
                    recordCodePhrase(p1, p2);
                }
            }
        }
        if (hasUnderscore) {
            const re = isAsciiOnly
                ? /(?<![A-Za-z0-9_])([A-Za-z0-9]{1,16})_([A-Za-z0-9]{1,16})(?![A-Za-z0-9_])/g
                : /(?<![\p{L}\p{M}\p{N}_])([\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,15})_([\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,15})(?![\p{L}\p{M}\p{N}_])/gu;
            for (const m of cleaned.matchAll(re)) {
                const p1 = m[1].toLowerCase();
                const p2 = m[2].toLowerCase();
                if (!/\d/.test(p1) && !/\d/.test(p2)) continue;
                recordCodePhrase(p1, p2);
            }
        }
    }

    const useUnspacedPath = !isAsciiOnly && enableUnspacedSegmentation && UNSPACED_SCRIPT_RE.test(cleaned);

    // O(1) spaced-only fast-path: identical behavior & 160-token cap for English / Latin / Hangul / Cyrillic / Arabic.
    if (!useUnspacedPath) {
        const rawMatches = isAsciiOnly
            ? (cleaned.toLowerCase().match(/[a-z0-9]+/g) ?? [])
            : (cleaned.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []);
        const codeCount = codePhraseMap ? codePhraseMap.size : 0;

        if (codeCount + rawMatches.length <= budget) {
            const seen = new Set();
            if (codePhraseMap) {
                for (const [phrase, isContent] of codePhraseMap.entries()) {
                    seen.add(phrase);
                    const expr = `"${phrase}"`;
                    expressions.push(expr);
                    if (isContent) contentExpressions.push(expr);
                }
            }
            for (let i = 0; i < rawMatches.length; i++) {
                const raw = rawMatches[i];
                const lower = isAsciiOnly ? raw : raw.toLowerCase();
                const isCjk = !isAsciiOnly && UNSPACED_OR_CJK_SCRIPT_RE.test(raw);
                if (!isCjk && lower.length < 2) continue;
                if (!isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
                if (seen.has(lower)) continue;
                seen.add(lower);
                const expr = `"${lower}"`;
                individualTerms.push(lower);
                expressions.push(expr);
                if (!SMALL_VAULT_CHITCHAT_TERMS.has(lower)) {
                    contentTerms.push(lower);
                    contentExpressions.push(expr);
                }
            }
            return {
                expressions,
                individualTerms,
                contentExpressions,
                contentTerms,
                unspacedTermMeta,
                hasOnlyHiraganaContent: false,
            };
        }

        const recentTokens = new Set();
        for (let i = 0; i < rawMatches.length; i++) {
            const raw = rawMatches[i];
            const lower = isAsciiOnly ? raw : raw.toLowerCase();
            const isCjk = !isAsciiOnly && UNSPACED_OR_CJK_SCRIPT_RE.test(raw);
            if (!isCjk && lower.length < 2) continue;
            if (!isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
            if (recentTokens.has(lower)) recentTokens.delete(lower);
            recentTokens.add(lower);
        }

        if (codePhraseMap && codePhraseMap.size > 0) {
            const codeEntries = Array.from(codePhraseMap.entries());
            const keepCodeCount = Math.min(
                codeEntries.length,
                Math.max(Math.floor(budget * 0.4), budget - recentTokens.size),
            );
            const keptCodes = keepCodeCount > 0 ? codeEntries.slice(-keepCodeCount) : [];
            for (const [phrase, isContent] of keptCodes) {
                const expr = `"${phrase}"`;
                expressions.push(expr);
                if (isContent) contentExpressions.push(expr);
            }
        }

        const remForTokens = budget - expressions.length;
        if (remForTokens > 0 && recentTokens.size > 0) {
            const allTokens = Array.from(recentTokens);
            const keptTokens = allTokens.length > remForTokens ? allTokens.slice(-remForTokens) : allTokens;
            for (let i = 0; i < keptTokens.length; i++) {
                const lower = keptTokens[i];
                const expr = `"${lower}"`;
                individualTerms.push(lower);
                expressions.push(expr);
                if (!SMALL_VAULT_CHITCHAT_TERMS.has(lower)) {
                    contentTerms.push(lower);
                    contentExpressions.push(expr);
                }
            }
        }

        return {
            expressions,
            individualTerms,
            contentExpressions,
            contentTerms,
            unspacedTermMeta,
            hasOnlyHiraganaContent: false,
        };
    }

    // Unspaced-script query path: preserve raw unspaced runs alongside script-aware FTS5 n-grams
    // with a 2-tier 48-term cap (content scripts + raw runs first, Hiragana 3-grams second) and exact UTF-16 spans.
    const spacedRecent = new Set();
    const tier1Unspaced = new Set(); // han, kata, abugida, mixed_spaced, han_num_bridge, non-hira raw_unspaced
    const tier2Hira = new Set(); // hira 3-grams and pure-hira raw runs (len >= 3)
    const allUnspacedMeta = new Map();

    const recordUnspacedToken = (tokenRaw, script, isUnspacedNgram, start, end) => {
        const lower = String(tokenRaw ?? '').toLowerCase();
        if (!lower) return;
        if (script === 'mixed_spaced' && (lower.length < 2 || ENGLISH_STOPWORDS.has(lower))) return;
        let meta = allUnspacedMeta.get(lower);
        if (!meta) {
            meta = { script, isUnspacedNgram, spans: [] };
            allUnspacedMeta.set(lower, meta);
        } else if (meta.script === 'raw_unspaced' && script !== 'raw_unspaced') {
            meta.script = script;
            meta.isUnspacedNgram = isUnspacedNgram;
        }
        if (!meta.spans.some(s => s.start === start && s.end === end)) {
            meta.spans.push({ start, end, script });
        }
        if (meta.script === 'hira') {
            if (!tier1Unspaced.has(lower)) {
                if (tier2Hira.has(lower)) tier2Hira.delete(lower);
                tier2Hira.add(lower);
            }
        } else {
            if (tier2Hira.has(lower)) tier2Hira.delete(lower);
            if (tier1Unspaced.has(lower)) tier1Unspaced.delete(lower);
            tier1Unspaced.add(lower);
        }
    };

    for (const m of cleaned.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)) {
        const raw = m[0];
        const lower = raw.toLowerCase();
        const start = m.index ?? 0;
        const end = start + raw.length;
        if (UNSPACED_SCRIPT_RE.test(raw)) {
            if (PURE_HIRAGANA_RUN_RE.test(raw)) {
                if (Array.from(raw).length >= 3) {
                    recordUnspacedToken(lower, 'hira', false, start, end);
                }
            } else {
                recordUnspacedToken(lower, 'raw_unspaced', false, start, end);
            }
        } else {
            const isCjk = UNSPACED_OR_CJK_SCRIPT_RE.test(raw);
            if (!isCjk && lower.length < 2) continue;
            if (!isCjk && ENGLISH_STOPWORDS.has(lower)) continue;
            if (spacedRecent.has(lower)) spacedRecent.delete(lower);
            spacedRecent.add(lower);
        }
    }

    const extractedTokens = extractUnspacedFtsTokens(cleaned);
    for (let i = 0; i < extractedTokens.length; i++) {
        const tok = extractedTokens[i];
        recordUnspacedToken(tok.token, tok.script, Boolean(tok.isUnspacedNgram), tok.start, tok.end);
    }

    const tier1Arr = Array.from(tier1Unspaced);
    const tier2Arr = Array.from(tier2Hira);
    const allUnspacedTokenSet = new Set([...tier1Arr, ...tier2Arr]);
    const dedupedSpaced = Array.from(spacedRecent).filter(t => !allUnspacedTokenSet.has(t));
    const totalUnspacedEstimate = Math.min(UNSPACED_FTS_MAX_TERMS, tier1Arr.length + tier2Arr.length);

    // Pack code phrases first, then apply 2-tier unspaced cap against `remBudget` so Tier-2
    // Hiragana 3-grams can never evict Tier-1 Han/Katakana/Abugida tokens when `budget < 48`.
    const seenFinal = new Set();
    let hasContentCodePhrase = false;
    if (codePhraseMap && codePhraseMap.size > 0) {
        const codeEntries = Array.from(codePhraseMap.entries());
        const keepCodeCount = Math.min(
            codeEntries.length,
            Math.max(Math.floor(budget * 0.4), budget - dedupedSpaced.length - totalUnspacedEstimate),
        );
        const keptCodes = keepCodeCount > 0 ? codeEntries.slice(-keepCodeCount) : [];
        for (const [phrase, isContent] of keptCodes) {
            if (seenFinal.has(phrase)) continue;
            seenFinal.add(phrase);
            const expr = `"${phrase}"`;
            expressions.push(expr);
            if (isContent) {
                contentExpressions.push(expr);
                hasContentCodePhrase = true;
            }
        }
    }

    const remBudget = Math.max(0, budget - expressions.length);
    const unspacedCap = Math.min(UNSPACED_FTS_MAX_TERMS, remBudget);
    const keptTier1 = unspacedCap > 0
        ? (tier1Arr.length > unspacedCap ? tier1Arr.slice(-unspacedCap) : tier1Arr)
        : [];
    const hiraSlots = Math.max(0, unspacedCap - keptTier1.length);
    const keptTier2 = hiraSlots > 0
        ? (tier2Arr.length > hiraSlots ? tier2Arr.slice(-hiraSlots) : tier2Arr)
        : [];
    const unspacedTake = [...keptTier1, ...keptTier2];
    const spacedRoom = Math.max(0, remBudget - unspacedTake.length);
    const spacedTake = spacedRoom > 0
        ? (dedupedSpaced.length > spacedRoom ? dedupedSpaced.slice(-spacedRoom) : dedupedSpaced)
        : [];

    for (const lower of spacedTake) {
        if (seenFinal.has(lower)) continue;
        seenFinal.add(lower);
        const expr = `"${lower}"`;
        individualTerms.push(lower);
        expressions.push(expr);
        if (!SMALL_VAULT_CHITCHAT_TERMS.has(lower)) {
            contentTerms.push(lower);
            contentExpressions.push(expr);
        }
    }

    for (const lower of unspacedTake) {
        if (seenFinal.has(lower)) continue;
        seenFinal.add(lower);
        const meta = allUnspacedMeta.get(lower);
        if (meta) unspacedTermMeta.set(lower, meta);
        const expr = `"${lower}"`;
        individualTerms.push(lower);
        expressions.push(expr);
        if (!SMALL_VAULT_CHITCHAT_TERMS.has(lower)) {
            contentTerms.push(lower);
            contentExpressions.push(expr);
        }
    }

    let hasHiraContent = false;
    let hasNonHiraContent = hasContentCodePhrase;
    for (let i = 0; i < contentTerms.length; i++) {
        const meta = unspacedTermMeta.get(contentTerms[i]);
        if (meta && meta.script === 'hira') {
            hasHiraContent = true;
        } else {
            hasNonHiraContent = true;
            break;
        }
    }

    return {
        expressions,
        individualTerms,
        contentExpressions,
        contentTerms,
        unspacedTermMeta,
        hasOnlyHiraganaContent: hasHiraContent && !hasNonHiraContent,
    };
}

/**
 * Builds a safe SQLite FTS5 `MATCH` expression (`"tok1" OR "tok2" ...`)
 * completely immune to FTS5 syntax errors on quotes, hyphens, `#`, colons, or boolean keywords.
 * Emits multi-token phrases (e.g. `"form 7b"`) for hyphenated codes alongside sub-tokens.
 */
export function buildSafeFts5Query(queryText, maxTokens = 160, options = {}) {
    const { expressions } = extractSearchTerms(queryText, maxTokens, options);
    if (expressions.length === 0) return '';
    return expressions.join(' OR ');
}

const CROSS_TURN_EN_FOLLOWUP_PATTERN = String.raw`\b(?:tell me more|more about|what about|how about|(?:about|into|inside|under|from|with|runs|commands|owns|holds|guards|leads|open|unlock|break|follow|confront|search|inspect|question|interrogate)\s+(?:it|that|them|him|her|there|those|these)|who\s+(?:is|are|was|were|runs|commands|leads|else)\b|(?:why|how|where|when|what)\s+(?:did|does|do|is|are|was|were|would|could|should)\s+(?:he|she|they|it|that|those|these)\b|what(?:'s|\s+is)\s+(?:his|her|their|its)\s+[\p{L}]{3,})`;

const CROSS_TURN_NON_EN_FOLLOWUP_PATTERNS = [
    // Japanese follow-up/anaphoric inquiry (requires closed-class demonstrative/pronoun + inquiry/question cue)
    String.raw`(?:(?:それ|そこ|その|あれ|あそこ|あの|これ|ここ|この|彼|彼女|あいつ|やつ)[^\n]{0,60}(?:何|どこ|誰|なぜ|どう|教え|詳しく|もっと|[?？])|(?:何|どこ|誰|なぜ|どう|教え|詳しく|もっと)[^\n]{0,40}(?:それ|そこ|その|あれ|あそこ|あの|これ|ここ|この|彼|彼女|あいつ|やつ))`,
    // Chinese follow-up/anaphoric inquiry
    String.raw`(?:(?:他|她|它|他们|她们|那个|那里|那儿|这个|这里|这儿|这位|那位|此地|此处)[^\n]{0,60}(?:什么|哪|谁|怎么|为什么|告诉|详细|再说|[?？])|(?:什么|哪|谁|怎么|为什么|告诉|详细|再说)[^\n]{0,40}(?:他|她|它|他们|她们|那个|那里|那儿|这个|这里|这儿|这位|那位|此地|此处))`,
    // Thai follow-up/anaphoric inquiry
    String.raw`(?:(?:เขา|เธอ|มัน|พวก|นั่น|นี่|ที่นั่น|ที่นี่|แห่งนั้น|คนนั้น)[^\n]{0,60}(?:อะไร|ไหน|ใคร|ทำไม|อย่างไร|เล่า|บอก|ไหม|[?？])|(?:อะไร|ไหน|ใคร|ทำไม|อย่างไร|เล่า|บอก)[^\n]{0,40}(?:เขา|เธอ|มัน|พวก|นั่น|นี่|ที่นั่น|ที่นี่|แห่งนั้น|คนนั้น))`,
    // Spanish follow-up/anaphoric inquiry
    String.raw`(?:(?<![\p{L}\p{M}\p{N}])(?:qué|quién|quiénes|dónde|cómo|por\s+qué|cuál|cuénta\p{L}*|dime|más\s+sobre)(?![\p{L}\p{M}\p{N}])[^\n]{0,60}(?<![\p{L}\p{M}\p{N}])(?:él|ella|ellos|ellas|eso|esa|ese|esos|esas|allí|allá|aquel|aquella)(?![\p{L}\p{M}\p{N}])|(?<![\p{L}\p{M}\p{N}])(?:él|ella|ellos|ellas|eso|esa|ese|esos|esas|allí|allá|aquel|aquella)(?![\p{L}\p{M}\p{N}])[^\n]{0,50}\?)`,
    // German follow-up/anaphoric inquiry (excluding impersonal dummy-subject small-talk idioms)
    String.raw`(?:(?<![\p{L}\p{M}\p{N}])(?:was(?!\s+gibt\s+es\s+zum\s+(?:essen|frühstück|mittag|abendessen)(?![\p{L}\p{M}\p{N}]))|wer|wo|wohin|woher|wie(?!\s+(?:geht(?:'s|\s+es)\s+(?:dir|euch|ihnen)(?![\p{L}\p{M}\p{N}])|(?:spät|kalt|warm)\s+ist\s+es(?![\p{L}\p{M}\p{N}])|war\s+(?:dein|euer|ihr)\s+tag(?![\p{L}\p{M}\p{N}])))|warum|welche\p{L}*|erzähl\p{L}*|sag\p{L}*|mehr\s+über)(?![\p{L}\p{M}\p{N}])[^\n]{0,60}(?<![\p{L}\p{M}\p{N}])(?:er|sie|es|ihm|ihr|ihnen|dieser|diese|dieses|diesen|diesem|jener|jene|jenes|jenen|jenem|dort|dahin|davon|darüber)(?![\p{L}\p{M}\p{N}]))`,
];

export const CROSS_TURN_NON_EN_FOLLOWUP_RE = new RegExp(
    CROSS_TURN_NON_EN_FOLLOWUP_PATTERNS.join('|'),
    'iu',
);

export const CROSS_TURN_FOLLOWUP_RE = new RegExp(
    [CROSS_TURN_EN_FOLLOWUP_PATTERN, ...CROSS_TURN_NON_EN_FOLLOWUP_PATTERNS].join('|'),
    'iu',
);

export const CROSS_TURN_PLURAL_OR_DEMONSTRATIVE_RE = new RegExp(
    [
        String.raw`\b(?:they|them|their|theirs|both(?:\s+of\s+them)?|either\s+of\s+them|(?:that|this|those|these)\s+(?:same\s+)?[\p{L}]{3,}|(?:back|down|up|inside|over)\s+there)\b`,
        String.raw`(?:それ|そこ|その|あれ|あそこ|あの|これ|ここ|この|彼ら|彼女ら)`,
        String.raw`(?:他们|她们|那个|那里|那儿|这个|这里|这儿|此地|此处)`,
        String.raw`(?:พวก|นั่น|นี่|ที่นั่น|ที่นี่|แห่งนั้น)`,
        String.raw`(?<![\p{L}\p{M}\p{N}])(?:ellos|ellas|eso|esa|ese|esos|esas|allí|allá|aquel|aquella)(?![\p{L}\p{M}\p{N}])`,
        String.raw`(?<![\p{L}\p{M}\p{N}])(?:ihnen|dieser|diese|dieses|diesen|diesem|jener|jene|jenes|jenen|jenem|dort|dahin|davon|darüber)(?![\p{L}\p{M}\p{N}])`,
    ].join('|'),
    'iu',
);

export const CROSS_TURN_SINGULAR_PRONOUN_RE = new RegExp(
    [
        String.raw`\b(?:he|him|his|she|her|hers)\b`,
        String.raw`(?:彼|彼女|あいつ|やつ)`,
        String.raw`(?:他|她|它|这位|那位)`,
        String.raw`(?:เขา|เธอ|มัน|คนนั้น)`,
        String.raw`(?<![\p{L}\p{M}\p{N}])(?:él|ella)(?![\p{L}\p{M}\p{N}])`,
        String.raw`(?<![\p{L}\p{M}\p{N}])(?:er|sie|es|ihm|ihr)(?![\p{L}\p{M}\p{N}])`,
    ].join('|'),
    'iu',
);

export const CROSS_TURN_DEFINITE_ROLE_RE = /\b(?:the|our|those|these)\s+(?:[\p{L}-]+\s+){0,2}(?:merchants?|traders?|smith|blacksmith|publican|barkeep|bartender|innkeeper|tavernkeeper|patrons?|brawler|drunk|miners?|workers?|laborers?|guards?|watchm[ae]n|sentr(?:y|ies)|captain|deputy|factor|syndic|magistrate|clerk|broker|apothecary|fence|assassin|thief|smugglers?|stranger|priest|chieftain|elder|survivors?|prisoners?|agent|courier|hunter|archer)\b/iu;

export function normExactTarget(value) {
    return String(value ?? '')
        .normalize('NFC')
        .trim()
        .replace(/[’']/g, "'")
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

export function normRelPathTarget(value) {
    return String(value ?? '')
        .normalize('NFC')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .trim();
}

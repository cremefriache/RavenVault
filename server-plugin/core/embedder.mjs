/**
 * Pluggable Embedding Provider for RavenVault (`0 MB` GPU VRAM by default).
 *
 * Modes:
 *   1. `'kestrel'` (default; legacy `'transformers'` / `'gguf'` silently coerced):
 *      Runs a local **Kestrel** (`llama.cpp` / `ggml` `wasm32-simd` + `-pthread`) embeddings
 *      session inside an isolated worker thread (defaulting to `harrier-oss-v1-270m` `Q8_0` `640-d`,
 *      plus `embeddinggemma-2` and `granite-embedding-97m-multilingual-r2`) with bundled
 *      `core/wasm/` runtime, shared-memory multi-threading (`nThreads`), multi-sequence `GEMM`
 *      micro-batching (`embedBatch`), strict GGUF filename allowlisting, `NODEFS` streaming,
 *      Matryoshka pre-norm slicing, monotonic `Design A` cosine calibration, and transient
 *      per-call fallback to `'lexical'` without downgrading configured mode.
 *   2. `'lexical'`: Zero-model mode (`null` embeddings) — runs Gazetteer + SQLite FTS5 BM25 + 1-Hop Links.
 *   3. `'openai'`: Calls an external OpenAI-compatible `/v1/embeddings` endpoint.
 */
import { createTimeoutSignal, httpFetch, UPSTREAM_ERROR_MAX_CHARS } from './runtime.mjs';
import {
    DEFAULT_SHARED_CACHE_DIR,
    disposeEmbedderWorker,
    getEmbedderModelStatus,
    redirectWorkerStdoutToStderr,
    resolveTransformersCacheDir,
    submitWorkerEmbedBatch,
} from './transformers-worker.mjs';

export const DEFAULT_KESTREL_MODEL = 'harrier-oss-v1-270m';
export const DEFAULT_KESTREL_QUANT = 'Q8_0';
export const DEFAULT_KESTREL_HF_REPO = 'cremefriache/ravenvault-kestrel-gguf';
export const DEFAULT_EMBEDDINGGEMMA_HF_REPO = 'ggml-org/embeddinggemma-2-GGUF';
export const DEFAULT_TRANSFORMERS_MODEL = DEFAULT_KESTREL_MODEL;
export { DEFAULT_SHARED_CACHE_DIR, disposeEmbedderWorker, getEmbedderModelStatus, redirectWorkerStdoutToStderr };

export const PINNED_GGUF_SHA256 = Object.freeze({
    'harrier-oss-v1-270m-Q8_0.gguf': 'e0be88be4ad1ab0d7a2229d401ea3aa37850755f20198c6daac12c204bae305f',
    'harrier-oss-v1-270m-IQ4_NL_Q8_0.gguf': 'ad9dd38215b8b1137d0087de14146688d1d63fc5b9679b4e3d3134e99de5f3bb',
    'harrier-oss-v1-270m-BF16.gguf': '2f450cea2edb20ca17bf480f71b6dcbbe791f96a0d4f22cfa5a7732f7f750830',
    'embeddinggemma-2-Q8_0.gguf': '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
    'embeddinggemma-2-BF16.gguf': '68bae29d62fb8c7d23e98d21fd4662753ddd636e6b62b8a70dfe059a9844f216',
});

export const DESIGN_A_MAX_TARGET_CEILING = 0.22;

const IDENTITY_CALIBRATION = Object.freeze({ kind: 'identity' });

export const EMBEDDER_PROFILES = Object.freeze({
    'embeddinggemma-2': Object.freeze({
        id: 'embeddinggemma-2',
        family: 'embeddinggemma-2',
        engine: 'kestrel',
        pooling: 'mean',
        nativeDim: 768,
        allowedMrlDims: Object.freeze([768, 512, 256, 128]),
        defaultMrlDim: 768,
        nCtx: 1024,
        queryPrefix: 'task: search result | query: ',
        useTitleDocFormat: true,
        defaultHfRepo: DEFAULT_EMBEDDINGGEMMA_HF_REPO,
        defaultGgufFilenames: Object.freeze([
            'embeddinggemma-2-Q8_0.gguf',
            'embeddinggemma-2-BF16.gguf',
        ]),
        calibration: Object.freeze({
            kind: 'linear',
            chitchatCeiling: 0.42,
            strongMatchAnchor: 0.72,
            targetCeiling: 0.16,
            targetAnchor: 0.70,
        }),
    }),
    'harrier-oss-v1-270m': Object.freeze({
        id: 'harrier-oss-v1-270m',
        family: 'harrier-oss-v1-270m',
        engine: 'kestrel',
        pooling: 'last',
        nativeDim: 640,
        allowedMrlDims: Object.freeze([640]),
        defaultMrlDim: 640,
        nCtx: 1024,
        queryPrefix: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ',
        useTitleDocFormat: false,
        useCausalSectionDocFormat: true,
        defaultHfRepo: DEFAULT_KESTREL_HF_REPO,
        defaultGgufFilenames: Object.freeze([
            'harrier-oss-v1-270m-Q8_0.gguf',
            'harrier-oss-v1-270m-BF16.gguf',
            'harrier-oss-v1-270m-IQ4_NL_Q8_0.gguf',
        ]),
        calibration: Object.freeze({
            kind: 'linear',
            chitchatCeiling: 0.41125,
            strongMatchAnchor: 0.605455,
            targetCeiling: 0.16,
            targetAnchor: 0.74,
        }),
    }),
    'granite-embedding-97m-multilingual-r2': Object.freeze({
        id: 'granite-embedding-97m-multilingual-r2',
        family: 'granite-embedding-97m-multilingual-r2',
        engine: 'kestrel',
        pooling: 'cls',
        nativeDim: 384,
        allowedMrlDims: Object.freeze([384]),
        defaultMrlDim: 384,
        nCtx: 1024,
        queryPrefix: '',
        useTitleDocFormat: false,
        defaultHfRepo: '',
        defaultGgufFilenames: Object.freeze([
            'granite-embedding-97m-multilingual-r2-Q8_0.gguf',
            'granite-embedding-97m-multilingual-r2-Q6_K.gguf',
            'granite-embedding-97m-multilingual-r2-Q4_K_M.gguf',
            'granite-embedding-97m-multilingual-r2-BF16.gguf',
        ]),
        calibration: Object.freeze({
            kind: 'linear',
            chitchatCeiling: 0.45,
            strongMatchAnchor: 0.76,
            targetCeiling: 0.16,
            targetAnchor: 0.70,
        }),
    }),
});

const KNOWN_QUANT_TAGS = Object.freeze(['Q8_0', 'IQ4_NL_Q8_0', 'Q6_K', 'Q5_K_M', 'Q4_K_M', 'Q4_0', 'BF16', 'F16', 'F32']);
const KNOWN_QUANT_TAGS_BY_LENGTH = Object.freeze([...KNOWN_QUANT_TAGS].sort((a, b) => b.length - a.length));

const SAFE_DIAGNOSTIC_TAG_RE = /^[A-Za-z0-9._-]+$/;
const ALLOWED_GGUF_FILENAME_RE = /^(?:embeddinggemma-2|gemma-embedding2|harrier-oss-v1-270m|harrier-270m|granite-embedding-97m-multilingual-r2|granite-embedding-97m|mock-spike)(?:-[A-Za-z0-9._-]+)?\.gguf$/;
const HF_REPO_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function validateKestrelHfRepoSlug(rawRepo) {
    if (typeof rawRepo !== 'string') {
        const err = new Error('HuggingFace repository slug must be a string.');
        err.statusCode = 400;
        throw err;
    }
    const clean = rawRepo.trim();
    if (
        !clean
        || /[\s%?#\\\x00-\x1f\x7f]/.test(clean)
    ) {
        const err = new Error(`Invalid HuggingFace repository slug: '${clean || '<empty>'}'.`);
        err.statusCode = 400;
        throw err;
    }
    const parts = clean.split('/');
    if (parts.length !== 2) {
        const err = new Error(`Invalid HuggingFace repository slug: '${clean}'.`);
        err.statusCode = 400;
        throw err;
    }
    for (const seg of parts) {
        if (
            !HF_REPO_SEGMENT_RE.test(seg)
            || seg.includes('..')
            || seg.toLowerCase().endsWith('.git')
        ) {
            const err = new Error(`Invalid HuggingFace repository slug: '${clean}'.`);
            err.statusCode = 400;
            throw err;
        }
    }
    return `${parts[0]}/${parts[1]}`;
}

export function resolveKestrelHfRepo({ hfRepo = undefined, profile = null, env = undefined } = {}) {
    if (hfRepo !== undefined && hfRepo !== null) {
        if (typeof hfRepo !== 'string') {
            const err = new Error('hfRepo must be a string.');
            err.statusCode = 400;
            throw err;
        }
        const trimmed = hfRepo.trim();
        return trimmed ? validateKestrelHfRepoSlug(trimmed) : '';
    }
    const envVal = env !== undefined
        ? env
        : (typeof process !== 'undefined' && process.env ? process.env.RAVENVAULT_KESTREL_HF_REPO : undefined);
    if (envVal !== undefined && envVal !== null) {
        if (typeof envVal !== 'string') {
            const err = new Error('RAVENVAULT_KESTREL_HF_REPO must be a string.');
            err.statusCode = 400;
            throw err;
        }
        const trimmedEnv = envVal.trim();
        if (trimmedEnv) {
            return validateKestrelHfRepoSlug(trimmedEnv);
        }
    }
    if (profile && typeof profile.defaultHfRepo === 'string') {
        return profile.defaultHfRepo ? validateKestrelHfRepoSlug(profile.defaultHfRepo) : '';
    }
    return DEFAULT_KESTREL_HF_REPO;
}

function validateOptionalSha256Hex(rawSha) {
    if (rawSha === undefined || rawSha === null || rawSha === '') {
        return '';
    }
    if (typeof rawSha !== 'string') {
        const err = new Error('expectedSha256 must be a 64-character hex string.');
        err.statusCode = 400;
        throw err;
    }
    const normalized = rawSha.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(normalized)) {
        const err = new Error(`Invalid expectedSha256 checksum: '${rawSha}'.`);
        err.statusCode = 400;
        throw err;
    }
    return normalized;
}

const PROFILE_GGUF_PREFIXES = Object.freeze({
    'embeddinggemma-2': Object.freeze(['embeddinggemma-2', 'gemma-embedding2']),
    'harrier-oss-v1-270m': Object.freeze(['harrier-oss-v1-270m', 'harrier-270m']),
    'granite-embedding-97m-multilingual-r2': Object.freeze([
        'granite-embedding-97m-multilingual-r2',
        'granite-embedding-97m',
    ]),
    'mock-spike': Object.freeze(['mock-spike']),
});

export function assertAllowedGgufFilenameForProfile(rawFilename, expectedProfileId = '') {
    const name = String(rawFilename ?? '').trim();
    if (
        !name
        || name.includes('\0')
        || name.includes('/')
        || name.includes('\\')
        || name.includes('..')
        || name.toLowerCase().startsWith('mmproj-')
        || !ALLOWED_GGUF_FILENAME_RE.test(name)
    ) {
        const err = new Error(`Disallowed or unsafe GGUF model filename: '${name || '<empty>'}'.`);
        err.statusCode = 400;
        throw err;
    }
    if (expectedProfileId && PROFILE_GGUF_PREFIXES[expectedProfileId]) {
        const lower = name.toLowerCase();
        const allowedPrefixes = PROFILE_GGUF_PREFIXES[expectedProfileId];
        const matchesFamily = allowedPrefixes.some(
            p => lower === `${p}.gguf` || lower.startsWith(`${p}-`),
        );
        if (!matchesFamily) {
            const err = new Error(
                `GGUF filename '${name}' does not match profile '${expectedProfileId}'.`,
            );
            err.statusCode = 400;
            throw err;
        }
    }
    return name;
}

function extractVariantTagFromGgufFilename(validatedFilename, profileId) {
    const withoutExt = validatedFilename.replace(/\.gguf$/i, '');
    const prefixes = PROFILE_GGUF_PREFIXES[profileId] ?? [profileId];
    for (const prefix of prefixes) {
        if (withoutExt.toLowerCase() === prefix.toLowerCase()) {
            return '';
        }
        if (withoutExt.toLowerCase().startsWith(`${prefix.toLowerCase()}-`)) {
            const suffix = withoutExt.slice(prefix.length + 1);
            const canonicalQuant = KNOWN_QUANT_TAGS.find(q => q.toLowerCase() === suffix.toLowerCase());
            return canonicalQuant || suffix.replace(/:/g, '-');
        }
    }
    return withoutExt.replace(/:/g, '-');
}

export function validateCalibrationConfig(rawCalibration) {
    if (!rawCalibration || rawCalibration.kind === 'identity') {
        return IDENTITY_CALIBRATION;
    }
    if (rawCalibration.kind !== 'linear') {
        const err = new RangeError(`Unsupported cosine calibration kind: ${String(rawCalibration.kind)}`);
        err.statusCode = 400;
        throw err;
    }
    const chitchatCeiling = Number(rawCalibration.chitchatCeiling);
    const strongMatchAnchor = Number(rawCalibration.strongMatchAnchor);
    const targetCeiling = rawCalibration.targetCeiling === undefined ? 0.16 : Number(rawCalibration.targetCeiling);
    const targetAnchor = rawCalibration.targetAnchor === undefined ? 0.70 : Number(rawCalibration.targetAnchor);

    if (
        !Number.isFinite(chitchatCeiling)
        || !Number.isFinite(strongMatchAnchor)
        || !Number.isFinite(targetCeiling)
        || !Number.isFinite(targetAnchor)
    ) {
        const err = new RangeError('Cosine calibration anchors must be finite numbers.');
        err.statusCode = 400;
        throw err;
    }
    if (targetCeiling < 0 || targetCeiling >= DESIGN_A_MAX_TARGET_CEILING) {
        const err = new RangeError(
            `Design A targetCeiling must be in [0, ${DESIGN_A_MAX_TARGET_CEILING}) (got ${targetCeiling}); >= 0.22 trips hybrid BM25+dense corroboration.`,
        );
        err.statusCode = 400;
        throw err;
    }
    if (targetAnchor <= targetCeiling || targetAnchor > 1.0) {
        const err = new RangeError(
            `Design A targetAnchor must be in (${targetCeiling}, 1.0] (got ${targetAnchor}).`,
        );
        err.statusCode = 400;
        throw err;
    }
    if (strongMatchAnchor <= chitchatCeiling || chitchatCeiling < -1.0 || strongMatchAnchor > 1.0) {
        const err = new RangeError(
            `Design A requires -1 <= chitchatCeiling < strongMatchAnchor <= 1 (got [${chitchatCeiling}, ${strongMatchAnchor}]).`,
        );
        err.statusCode = 400;
        throw err;
    }
    return Object.freeze({
        kind: 'linear',
        chitchatCeiling,
        strongMatchAnchor,
        targetCeiling,
        targetAnchor,
    });
}

/**
 * Centralized monotonic cosine calibration (`Design A`):
 *   - Identity (`x => x`) for `Xenova/all-mpnet-base-v2` and unprofiled models.
 *   - Monotonic piecewise-linear mapping `[chitchatCeiling, strongMatchAnchor] -> [0.16, 0.70]`
 *     (strictly `< 0.22` at `chitchatCeiling`) and `(strongMatchAnchor, 1.0] -> (0.70, 1.0]`.
 */
export function calibrateCosine(rawCos, profileOrCalibration = null) {
    const cal = profileOrCalibration?.calibration ?? profileOrCalibration;
    if (!cal || cal.kind === 'identity') {
        return rawCos;
    }
    const x = Number(rawCos) || 0;
    const {
        chitchatCeiling: c0,
        strongMatchAnchor: c1,
        targetCeiling: y0,
        targetAnchor: y1,
    } = cal;
    if (x <= c1 || c1 >= 1.0 || y1 >= 1.0) {
        const slope = (y1 - y0) / (c1 - c0);
        return Math.max(-1, Math.min(1, y0 + (x - c0) * slope));
    }
    const upperSlope = (1.0 - y1) / (1.0 - c1);
    return Math.max(-1, Math.min(1, y1 + (x - c1) * upperSlope));
}

function computeQuantileSorted(sorted, q) {
    if (sorted.length === 0) return 0;
    if (sorted.length === 1) return sorted[0];
    const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    const frac = pos - lo;
    return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Fits a deterministic `Design A` monotonic calibration config from Phase 1a raw relevant
 * and chitchat cosine distributions (`[max(chitchat), p75(relevant)] -> [0.16, 0.70]`).
 */
export function fitDesignACalibration({
    relevantScores = [],
    chitchatScores = [],
    targetCeiling = 0.16,
    targetAnchor = 0.70,
    anchorQuantile = 0.75,
    ceilingPad = 0.0,
} = {}) {
    const rel = relevantScores.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    const chit = chitchatScores.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (rel.length === 0 || chit.length === 0) {
        throw new RangeError('fitDesignACalibration requires non-empty relevantScores and chitchatScores.');
    }
    const chitchatMax = chit[chit.length - 1];
    const relevantMedian = computeQuantileSorted(rel, 0.50);
    const relevantAnchorRaw = computeQuantileSorted(rel, anchorQuantile);
    const chitchatCeiling = Math.min(0.95, chitchatMax + (Number(ceilingPad) || 0));
    const strongMatchAnchor = Math.min(1.0, Math.max(chitchatCeiling + 0.05, relevantAnchorRaw));
    const calibration = validateCalibrationConfig({
        kind: 'linear',
        chitchatCeiling,
        strongMatchAnchor,
        targetCeiling,
        targetAnchor,
    });
    return {
        calibration,
        stats: {
            relevantCount: rel.length,
            relevantMin: rel[0],
            relevantP10: computeQuantileSorted(rel, 0.10),
            relevantMedian,
            relevantP90: computeQuantileSorted(rel, 0.90),
            chitchatCount: chit.length,
            chitchatMedian: computeQuantileSorted(chit, 0.50),
            chitchatP95: computeQuantileSorted(chit, 0.95),
            chitchatMax,
            marginMedianMinusMax: Number((relevantMedian - chitchatMax).toFixed(6)),
            minPositiveMinusMaxChitchat: Number((rel[0] - chitchatMax).toFixed(6)),
        },
    };
}

const CAUSAL_TAIL_SECTION_MIN_BODY_CHARS = 380;

function extractContextHeaderEntityTitle(rawText) {
    const str = String(rawText ?? '');
    if (!str.startsWith('[Entity:')) return '';
    const m = str.match(/^\[Entity:\s*([^|\]]+?)\s*(?:\||\])/);
    return m?.[1] ? m[1].replace(/[\r\n]+/g, ' ').trim() : '';
}

function stripLeadingContextHeaderLine(rawText) {
    const str = String(rawText ?? '');
    if (!str.startsWith('[Entity:')) return str;
    const nlIdx = str.indexOf('\n');
    if (nlIdx < 0) return str;
    return str.slice(nlIdx + 1);
}

/**
 * Formats contextualized `[Entity: ... | Section: ...]\n<body>` chunks for causal
 * `last_token_pool` (`<eos>`) embedders:
 *   1. Leaves unheaded text and root `Overview` (including `Overview (Part N)`) sections untouched.
 *   2. Deduplicates redundant `<Entity> > ` repetition inside `Section:` so 1-file compendiums
 *      and multi-section pages do not double-weight umbrella titles over sub-headings.
 *   3. On longer sub-sections (`>= 380` body chars) where causal RoPE recency decays from
 *      token `0` to `<eos>`, moves `[Section: <SubPath>]` right before `<eos>`.
 */
function formatCausalSectionDocument(rawText, explicitTitle = '') {
    const str = String(rawText ?? '');
    if (!str.startsWith('[Entity:')) return str;
    const nlIdx = str.indexOf('\n');
    if (nlIdx < 0) return str;
    const headerLine = str.slice(0, nlIdx);
    if (!headerLine.endsWith(']')) return str;
    const secIdx = headerLine.lastIndexOf(' | Section: ');
    if (secIdx < 0) return str;

    const sectionPath = headerLine.slice(secIdx + ' | Section: '.length, -1).trim();
    if (!sectionPath) return str;

    const cleanExplicitTitle = String(explicitTitle ?? '').replace(/[\r\n]+/g, ' ').trim();
    const resolvedEntity = cleanExplicitTitle || extractContextHeaderEntityTitle(headerLine);
    const rawParts = sectionPath.split(' > ').map(s => s.trim()).filter(Boolean);
    const subHeadings = (
        resolvedEntity
        && rawParts.length > 0
        && rawParts[0].toLowerCase() === resolvedEntity.toLowerCase()
    )
        ? rawParts.slice(1)
        : rawParts;

    if (
        subHeadings.length === 0
        || (subHeadings.length === 1 && /^overview(?:\s+\(part\s+\d+\))?$/i.test(subHeadings[0]))
    ) {
        return str;
    }

    const body = str.slice(nlIdx + 1);
    const subStr = subHeadings.join(' > ');
    if (body.length < CAUSAL_TAIL_SECTION_MIN_BODY_CHARS) {
        return `${headerLine.slice(0, secIdx)} | Section: ${subStr}]\n${body}`;
    }
    return `${headerLine.slice(0, secIdx)}]\n${body}\n[Section: ${subStr}]`;
}

/**
 * Formats an input string according to an embedder profile's query/document prompt contract.
 */
export function formatEmbedderInput(text, {
    profile = null,
    role = null,
    title = '',
    prefixMode = 'default',
} = {}) {
    const raw = String(text ?? '');
    if (!profile || prefixMode === 'none' || !role) {
        return raw;
    }
    if (role === 'query') {
        return profile.queryPrefix ? `${profile.queryPrefix}${raw}` : raw;
    }
    if (role === 'document') {
        if (profile.useCausalSectionDocFormat) {
            return formatCausalSectionDocument(raw, title);
        }
        if (!profile.useTitleDocFormat) {
            return raw;
        }
        const explicitTitle = String(title ?? '').replace(/[\r\n]+/g, ' ').trim();
        const resolvedTitle = explicitTitle || extractContextHeaderEntityTitle(raw) || 'none';
        const body = prefixMode === 'title_strip_header'
            ? stripLeadingContextHeaderLine(raw)
            : raw;
        return `title: ${resolvedTitle} | text: ${body}`;
    }
    return raw;
}

/**
 * Slices Matryoshka (`mrlDim`) dimensions *before* computing FP32 L2-normalization.
 */
export function applyMrlAndNormalize(vec, mrlDim = 0) {
    if (!vec || typeof vec.length !== 'number') {
        return new Float32Array(0);
    }
    const targetLen = (Number.isInteger(mrlDim) && mrlDim > 0 && mrlDim < vec.length)
        ? mrlDim
        : vec.length;
    const out = new Float32Array(targetLen);
    let sumSq = 0;
    for (let i = 0; i < targetLen; i++) {
        const v = Number(vec[i]) || 0;
        out[i] = v;
        sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq);
    if (norm > 1e-12) {
        for (let i = 0; i < out.length; i++) out[i] /= norm;
    }
    return out;
}

function l2Normalize(vec) {
    return applyMrlAndNormalize(vec, 0);
}

function coerceEmbedderMode(rawMode) {
    const normalized = String(rawMode ?? 'kestrel').trim().toLowerCase();
    if (!normalized || normalized === 'kestrel' || normalized === 'transformers' || normalized === 'gguf') {
        return 'kestrel';
    }
    return normalized;
}

function isLegacyMpnetModelAlias(rawModel) {
    const lower = String(rawModel ?? '').trim().toLowerCase();
    return lower === 'xenova/all-mpnet-base-v2'
        || lower === 'all-mpnet-base-v2'
        || lower === 'transformers:xenova/all-mpnet-base-v2'
        || lower === 'transformers:all-mpnet-base-v2';
}

function parseModelDescriptor(rawModelInput, { isGgufMode = false } = {}) {
    let working = typeof rawModelInput === 'string' ? rawModelInput.trim() : '';
    let hasGgufPrefix = false;
    let prefixScheme = '';
    if (/^kestrel:/i.test(working)) {
        hasGgufPrefix = true;
        prefixScheme = 'kestrel';
        working = working.slice('kestrel:'.length).trim();
    } else if (/^gguf:/i.test(working)) {
        hasGgufPrefix = true;
        prefixScheme = 'gguf';
        working = working.slice('gguf:'.length).trim();
    }

    const strictLocalProfile = Boolean(isGgufMode || hasGgufPrefix);
    if (strictLocalProfile && /:\d{2,5}$/.test(working)) {
        const err = new Error(
            `Bare numeric dimension suffix in '${rawModelInput}' is disallowed (use ':d<dim>', e.g. ':d256').`,
        );
        err.statusCode = 400;
        throw err;
    }

    let inlineMrlDim = null;
    const dimMatch = working.match(/[:-]d(\d{2,4})$/i);
    if (dimMatch) {
        inlineMrlDim = Number(dimMatch[1]);
        working = working.slice(0, -dimMatch[0].length).trim();
    }

    let explicitGgufFile = '';
    if (/\.gguf$/i.test(working)) {
        assertAllowedGgufFilenameForProfile(working);
        explicitGgufFile = working;
        working = working.slice(0, -5);
    }

    let inlinePrefixMode = null;
    if (/-noprefix$/i.test(working)) {
        inlinePrefixMode = 'none';
        working = working.slice(0, -'-noprefix'.length);
    } else if (/-stripheader$/i.test(working)) {
        inlinePrefixMode = 'title_strip_header';
        working = working.slice(0, -'-stripheader'.length);
    }

    let detectedQuant = '';
    for (const q of KNOWN_QUANT_TAGS_BY_LENGTH) {
        const suffixRe = new RegExp(`[-_]${q}$`, 'i');
        if (suffixRe.test(working)) {
            detectedQuant = q;
            working = working.replace(suffixRe, '');
            break;
        }
    }

    const lower = working.toLowerCase();
    let baseProfile = null;
    if (
        lower === 'embeddinggemma-2'
        || lower === 'google/embeddinggemma-2'
        || lower === 'ggml-org/embeddinggemma-2-gguf'
        || lower === 'gemma-embedding2'
    ) {
        baseProfile = EMBEDDER_PROFILES['embeddinggemma-2'];
    } else if (
        lower === 'harrier-oss-v1-270m'
        || lower === 'microsoft/harrier-oss-v1-270m'
        || lower === 'harrier-270m'
    ) {
        baseProfile = EMBEDDER_PROFILES['harrier-oss-v1-270m'];
    } else if (
        lower === 'granite-embedding-97m-multilingual-r2'
        || lower === 'ibm-granite/granite-embedding-97m-multilingual-r2'
        || lower === 'granite-97m-r2'
        || lower === 'granite-embedding-97m'
    ) {
        baseProfile = EMBEDDER_PROFILES['granite-embedding-97m-multilingual-r2'];
    } else if (strictLocalProfile && lower === 'mock-spike') {
        baseProfile = Object.freeze({
            id: 'mock-spike',
            family: 'mock-spike',
            engine: 'kestrel',
            pooling: 'mean',
            nativeDim: 768,
            allowedMrlDims: Object.freeze([768, 512, 256, 128]),
            defaultMrlDim: 768,
            nCtx: 1024,
            queryPrefix: '',
            useTitleDocFormat: false,
            defaultHfRepo: '',
            defaultGgufFilenames: Object.freeze(['mock-spike.gguf']),
            calibration: IDENTITY_CALIBRATION,
        });
    } else if (
        lower.startsWith('embeddinggemma-2')
        || lower.startsWith('gemma-embedding2')
        || lower.startsWith('harrier-oss')
        || lower.startsWith('microsoft/harrier-')
        || lower.startsWith('harrier-270m')
        || lower.startsWith('granite-embedding-97m')
        || lower.startsWith('granite-97m-r2')
    ) {
        const err = new Error(
            `Unrecognized variant or quant suffix in contender model identifier: '${rawModelInput}'.`,
        );
        err.statusCode = 400;
        throw err;
    }

    return {
        hasGgufPrefix,
        prefixScheme,
        inlineMrlDim,
        inlinePrefixMode,
        explicitGgufFile,
        detectedQuant,
        cleanedModel: working,
        baseProfile,
    };
}

/**
 * Resolves an embedder profile, Matryoshka dimension, prompt formatting mode, and
 * `Design A` calibration curve from a model identifier and options.
 */
export function resolveEmbedderProfile(modelOrId = '', {
    mode = 'kestrel',
    mrlDim = null,
    prefixMode = undefined,
    calibration = null,
    quant = '',
    ggufFile = '',
    nCtx = null,
} = {}) {
    const rawStr = typeof modelOrId === 'string' ? modelOrId.trim() : '';
    const effectiveMode = coerceEmbedderMode(mode);
    const isLocalWasmMode = effectiveMode === 'kestrel';
    const effectiveRaw = (isLocalWasmMode && (!rawStr || isLegacyMpnetModelAlias(rawStr)))
        ? DEFAULT_KESTREL_MODEL
        : rawStr;
    const parsed = parseModelDescriptor(effectiveRaw, { isGgufMode: isLocalWasmMode });

    let baseProfile = parsed.baseProfile;
    if (!baseProfile && (isLocalWasmMode || parsed.hasGgufPrefix)) {
        if (!effectiveRaw && isLocalWasmMode) {
            baseProfile = EMBEDDER_PROFILES[DEFAULT_KESTREL_MODEL];
        } else {
            const err = new Error(`Disallowed local GGUF embedder profile: '${effectiveRaw}'.`);
            err.statusCode = 400;
            throw err;
        }
    }

    const effectivePrefixInput = prefixMode !== undefined && prefixMode !== null && prefixMode !== ''
        ? prefixMode
        : (parsed.inlinePrefixMode ?? 'default');
    const normalizedPrefixMode = effectivePrefixInput === 'none'
        ? 'none'
        : effectivePrefixInput === 'title_strip_header'
            ? 'title_strip_header'
            : 'default';

    if (!baseProfile) {
        if (ggufFile) {
            assertAllowedGgufFilenameForProfile(ggufFile);
        }
        const customMrl = (mrlDim !== null && mrlDim !== undefined && mrlDim !== '')
            ? Number(mrlDim)
            : parsed.inlineMrlDim;
        if (customMrl !== null && (!Number.isInteger(customMrl) || customMrl <= 0)) {
            const err = new RangeError(`Invalid mrlDim: ${String(customMrl)}`);
            err.statusCode = 400;
            throw err;
        }
        const resolvedCal = validateCalibrationConfig(calibration ?? IDENTITY_CALIBRATION);
        return Object.freeze({
            id: effectiveRaw || 'default',
            family: 'custom',
            engine: effectiveMode === 'openai' ? 'openai' : 'kestrel',
            pooling: 'mean',
            nativeDim: customMrl ?? 0,
            mrlDim: customMrl ?? 0,
            allowedMrlDims: Object.freeze(customMrl ? [customMrl] : []),
            nCtx: Number.isInteger(nCtx) && nCtx >= 32 ? nCtx : 1024,
            queryPrefix: '',
            useTitleDocFormat: false,
            prefixMode: normalizedPrefixMode,
            hasCustomDocFormat: false,
            quant: '',
            ggufFile: '',
            defaultGgufFilenames: Object.freeze([]),
            calibration: resolvedCal,
            isContenderProfile: false,
        });
    }

    const requestedDim = (mrlDim !== null && mrlDim !== undefined && mrlDim !== '')
        ? Number(mrlDim)
        : (parsed.inlineMrlDim ?? baseProfile.defaultMrlDim);
    if (!Number.isInteger(requestedDim) || !baseProfile.allowedMrlDims.includes(requestedDim)) {
        const err = new RangeError(
            `Unsupported mrlDim ${String(requestedDim)} for profile '${baseProfile.id}' (allowed: ${baseProfile.allowedMrlDims.join(', ')}).`,
        );
        err.statusCode = 400;
        throw err;
    }

    const explicitFileRaw = String(ggufFile || parsed.explicitGgufFile || '').trim();
    const validatedExplicitFile = explicitFileRaw
        ? assertAllowedGgufFilenameForProfile(explicitFileRaw, baseProfile.id)
        : '';
    const fileDerivedTag = validatedExplicitFile
        ? extractVariantTagFromGgufFilename(validatedExplicitFile, baseProfile.id)
        : '';

    const explicitQuantInput = String(quant || '').trim();
    if (explicitQuantInput) {
        if (!SAFE_DIAGNOSTIC_TAG_RE.test(explicitQuantInput)) {
            const err = new Error(`Invalid quant tag: '${explicitQuantInput}'.`);
            err.statusCode = 400;
            throw err;
        }
        const canonicalExplicitQuant = KNOWN_QUANT_TAGS.find(
            q => q.toLowerCase() === explicitQuantInput.toLowerCase(),
        );
        if (!canonicalExplicitQuant) {
            const err = new Error(
                `Unsupported quant tag '${explicitQuantInput}' (allowed: ${KNOWN_QUANT_TAGS.join(', ')}).`,
            );
            err.statusCode = 400;
            throw err;
        }
        if (
            fileDerivedTag
            && fileDerivedTag.toLowerCase() !== canonicalExplicitQuant.toLowerCase()
        ) {
            const err = new Error(
                `Conflicting quant '${canonicalExplicitQuant}' and ggufFile '${validatedExplicitFile}'.`,
            );
            err.statusCode = 400;
            throw err;
        }
    }

    const resolvedQuantRaw = explicitQuantInput
        ? KNOWN_QUANT_TAGS.find(q => q.toLowerCase() === explicitQuantInput.toLowerCase())
        : (fileDerivedTag || parsed.detectedQuant || '');
    if (resolvedQuantRaw && !SAFE_DIAGNOSTIC_TAG_RE.test(resolvedQuantRaw)) {
        const err = new Error(`Invalid quant tag: '${resolvedQuantRaw}'.`);
        err.statusCode = 400;
        throw err;
    }

    const inferredFile = validatedExplicitFile
        || (resolvedQuantRaw && baseProfile.engine === 'kestrel'
            ? `${baseProfile.id}-${resolvedQuantRaw}.gguf`
            : '');

    const resolvedCal = validateCalibrationConfig(calibration ?? baseProfile.calibration);
    const resolvedEngine = (effectiveMode === 'openai')
        ? 'openai'
        : 'kestrel';
    const resolvedNCtx = (Number.isInteger(nCtx) && nCtx >= 32 && nCtx <= 8192)
        ? nCtx
        : baseProfile.nCtx;
    const hasCustomDocFormat = Boolean(
        (baseProfile.useTitleDocFormat || baseProfile.useCausalSectionDocFormat)
        && normalizedPrefixMode !== 'none',
    );

    return Object.freeze({
        ...baseProfile,
        engine: resolvedEngine,
        mrlDim: requestedDim,
        nCtx: resolvedNCtx,
        prefixMode: normalizedPrefixMode,
        hasCustomDocFormat,
        quant: resolvedQuantRaw,
        ggufFile: inferredFile,
        calibration: resolvedCal,
        isContenderProfile: true,
    });
}

/**
 * Builds a diagnostic-safe `embedder.id` that never trips `ui-extension/ui/text-utils.js`
 * port redaction (`/:\d{2,5}(?:\/|$)/`) or IPv6 hex-group redaction (`(?:[0-9a-fA-F]{1,4}:){2,}`).
 */
export function buildDiagnosticSafeGgufId(profile, { scheme = 'kestrel' } = {}) {
    const stemParts = [profile.id];
    if (profile.quant) {
        stemParts.push(profile.quant);
    }
    if (
        profile.prefixMode === 'none'
        && (profile.queryPrefix || profile.useTitleDocFormat || profile.useCausalSectionDocFormat)
    ) {
        stemParts.push('noprefix');
    } else if (profile.prefixMode === 'title_strip_header') {
        stemParts.push('stripheader');
    }
    const cleanStem = stemParts.join('-').replace(/:/g, '-');
    const resolvedScheme = scheme === 'gguf' ? 'gguf' : 'kestrel';
    return `${resolvedScheme}:${cleanStem}:d${profile.mrlDim}`;
}

export function buildDiagnosticSafeKestrelId(profile) {
    return buildDiagnosticSafeGgufId(profile, { scheme: 'kestrel' });
}

export function normalizeOpenAiBaseUrl(rawUrl) {
    const str = String(rawUrl ?? '').trim();
    if (!str) return 'unconfigured';
    try {
        const parsed = new URL(str);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return 'unconfigured';
        }
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString().replace(/\/+$/, '');
    } catch {
        return 'unconfigured';
    }
}

function sanitizeUpstreamErrorMessage(raw, apiKey = '') {
    let text = String(raw ?? '');
    if (typeof apiKey === 'string' && apiKey.length > 0) {
        text = text.split(apiKey).join('[REDACTED]');
    }
    text = text
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/(\bhttps?:\/\/)([^/\s:@]+:[^/\s@]+@)/gi, '$1[REDACTED]@')
        .replace(/([?&](?:api[_-]?key|key|token|access[_-]?token|secret|auth|password)=)[^&\s"']+/gi, '$1[REDACTED]');
    text = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return text.slice(0, UPSTREAM_ERROR_MAX_CHARS) || 'Upstream embeddings request failed.';
}

export const INT8_BLOB_MAGIC = 0x7FC05256;

function _toUint8Array(blob) {
    if (!blob) return null;
    if (blob instanceof Uint8Array) {
        return blob;
    }
    if (Buffer.isBuffer(blob)) {
        return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    }
    if (ArrayBuffer.isView(blob)) {
        return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    }
    if (blob instanceof ArrayBuffer) {
        return new Uint8Array(blob);
    }
    return new Uint8Array(blob);
}

function _quantizeFloat32ToInt8(srcF32, dstInt8, dstOffset = 0) {
    const dim = srcF32.length;
    let maxAbs = 0;
    for (let i = 0; i < dim; i++) {
        const v = Number.isFinite(srcF32[i]) ? srcF32[i] : 0;
        const av = v < 0 ? -v : v;
        if (av > maxAbs) maxAbs = av;
    }

    const initScale = maxAbs > 0 ? Math.fround(maxAbs / 127) : 0;
    if (!(initScale > 0 && Number.isFinite(initScale))) {
        dstInt8.fill(0, dstOffset, dstOffset + dim);
        return 0;
    }

    // Symmetric Int8 quantization followed by L2-optimal scale projection
    // s* = (v . q) / (q . q) so radial rounding drift drops from O(eps) to O(eps^2).
    let dotVI8 = 0;
    let dotI8 = 0;
    for (let i = 0; i < dim; i++) {
        const v = Number.isFinite(srcF32[i]) ? srcF32[i] : 0;
        const q = Math.max(-127, Math.min(127, Math.round(v / initScale)));
        dstInt8[dstOffset + i] = q;
        dotVI8 += v * q;
        dotI8 += q * q;
    }
    if (dotI8 > 0 && dotVI8 > 0) {
        const optScale = Math.fround(dotVI8 / dotI8);
        if (optScale > 0 && Number.isFinite(optScale)) {
            return optScale;
        }
    }
    return initScale;
}

export function float32ToBuffer(f32) {
    if (!f32) return null;
    const arr = f32 instanceof Float32Array ? f32 : new Float32Array(f32);
    const dim = arr.length;
    if (dim === 0) return Buffer.alloc(0);

    const buf = Buffer.allocUnsafe(8 + dim);
    const i8 = new Int8Array(buf.buffer, buf.byteOffset + 8, dim);
    const scale = _quantizeFloat32ToInt8(arr, i8, 0);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    view.setUint32(0, INT8_BLOB_MAGIC, true);
    view.setFloat32(4, scale, true);
    return buf;
}

export function inspectVectorBlobHeader(blob) {
    const u8 = _toUint8Array(blob);
    if (!u8 || u8.byteLength === 0) return null;
    if (u8.byteLength >= 8) {
        const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        if (view.getUint32(0, true) === INT8_BLOB_MAGIC) {
            if (u8.byteLength < 9) return null;
            const rawScale = view.getFloat32(4, true);
            if (!Number.isFinite(rawScale) || rawScale < 0) return null;
            return {
                format: 'int8',
                dim: u8.byteLength - 8,
                scale: rawScale === 0 ? 0 : rawScale,
            };
        }
    }
    if (u8.byteLength % 4 !== 0) return null;
    return {
        format: 'f32',
        dim: u8.byteLength / 4,
        scale: 1,
    };
}

export function isValidVectorBlob(blob) {
    return inspectVectorBlobHeader(blob) !== null;
}

export function bufferToFloat32(blob) {
    const u8 = _toUint8Array(blob);
    if (!u8 || u8.byteLength === 0) return null;
    if (u8.byteLength >= 8) {
        const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        if (view.getUint32(0, true) === INT8_BLOB_MAGIC) {
            if (u8.byteLength < 9) return null;
            const scale = view.getFloat32(4, true);
            if (!Number.isFinite(scale) || scale < 0) return null;
            const dim = u8.byteLength - 8;
            const i8 = new Int8Array(u8.buffer, u8.byteOffset + 8, dim);
            const out = new Float32Array(dim);
            if (scale > 0) {
                for (let i = 0; i < dim; i++) {
                    out[i] = i8[i] * scale;
                }
            }
            return out;
        }
    }
    if (u8.byteLength % 4 !== 0) return null;
    // Copy if byteOffset is not 4-byte aligned (important for node:sqlite Uint8Array slices!).
    if (u8.byteOffset % 4 === 0) {
        return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
    }
    const copy = u8.slice();
    return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
}

export function decodeVectorBlobToInt8(blob, dstInt8, dstOffset = 0) {
    if (!(dstInt8 instanceof Int8Array) || !Number.isInteger(dstOffset) || dstOffset < 0) {
        return null;
    }
    const u8 = _toUint8Array(blob);
    const header = inspectVectorBlobHeader(u8);
    if (!header) return null;
    const { format, dim } = header;
    if (dstOffset + dim > dstInt8.length) return null;

    if (format === 'int8') {
        const src = new Int8Array(u8.buffer, u8.byteOffset + 8, dim);
        dstInt8.set(src, dstOffset);
        return { dim, scale: header.scale };
    }

    const f32 = u8.byteOffset % 4 === 0
        ? new Float32Array(u8.buffer, u8.byteOffset, dim)
        : (() => {
            const copy = u8.slice();
            return new Float32Array(copy.buffer, 0, dim);
        })();
    const scale = _quantizeFloat32ToInt8(f32, dstInt8, dstOffset);
    return { dim, scale };
}

export function dotFloat32Int8(queryF32, matrixInt8, rowOffset, dim, scale) {
    if (
        !queryF32
        || !matrixInt8
        || !Number.isInteger(dim)
        || dim <= 0
        || queryF32.length !== dim
        || !Number.isFinite(scale)
        || scale === 0
    ) {
        return 0;
    }
    if (!Number.isInteger(rowOffset) || rowOffset < 0 || rowOffset + dim > matrixInt8.length) {
        return 0;
    }
    let dot = 0;
    for (let i = 0; i < dim; i++) {
        dot += queryF32[i] * matrixInt8[rowOffset + i];
    }
    return dot * scale;
}

export function cosineDotNormalized(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
    }
    return dot;
}

/**
 * Creates a unified embedder instance with automatic graceful fallback if requested.
 */
export function createVaultEmbedder({
    mode = 'kestrel',
    model,
    cacheDir = null,
    localFilesOnly = false,
    allowLexicalFallback = true,
    apiBaseUrl = '',
    apiKey = '',
    hostDirs: _hostDirs = [],
    requestTimeoutMs = 30000,
    maxOpenAiBatchSize = 64,
    mrlDim = null,
    prefixMode = undefined,
    calibration = null,
    quant = '',
    ggufFile = '',
    hfRepo = undefined,
    expectedSha256 = undefined,
    nCtx = null,
    nThreads = 0,
    subBatchSize = 8,
    maxBatchSeqs = 8,
    wasmModulePath = null,
    wasmBinaryPath = null,
    maxInputChars = 0,
} = {}) {
    const activeMode = coerceEmbedderMode(mode);
    const rawModel = typeof model === 'string' ? model.trim() : '';
    const resolvedProfile = activeMode === 'lexical'
        ? null
        : resolveEmbedderProfile(rawModel, {
            mode: activeMode,
            mrlDim,
            prefixMode,
            calibration,
            quant,
            ggufFile,
            nCtx,
        });

    const isKestrelEngine = Boolean(resolvedProfile && resolvedProfile.engine === 'kestrel');
    const resolvedHfRepo = isKestrelEngine
        ? resolveKestrelHfRepo({ hfRepo, profile: resolvedProfile })
        : '';
    const resolvedExpectedSha256 = isKestrelEngine
        ? validateOptionalSha256Hex(expectedSha256)
        : '';
    const effectiveModel = activeMode === 'openai'
        ? rawModel
        : (resolvedProfile?.id || DEFAULT_KESTREL_MODEL);

    let fallbackReason = null;
    const safeTimeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
        ? Math.floor(Number(requestTimeoutMs))
        : 30000;
    const safeBatchSize = Number.isFinite(Number(maxOpenAiBatchSize)) && Number(maxOpenAiBatchSize) >= 1
        ? Math.floor(Number(maxOpenAiBatchSize))
        : 64;
    const safeMaxInputChars = Number.isFinite(Number(maxInputChars)) && Number(maxInputChars) > 0
        ? Math.floor(Number(maxInputChars))
        : 0;
    const parsedNThreads = Number(nThreads);
    const safeNThreads = Number.isFinite(parsedNThreads) && parsedNThreads >= 1
        ? Math.min(16, Math.floor(parsedNThreads))
        : 0;
    const parsedSubBatchSize = Number(subBatchSize);
    const safeSubBatchSize = Number.isFinite(parsedSubBatchSize) && parsedSubBatchSize >= 1
        ? Math.min(16, Math.floor(parsedSubBatchSize))
        : 8;
    const parsedMaxBatchSeqs = Number(maxBatchSeqs);
    const safeMaxBatchSeqs = Number.isFinite(parsedMaxBatchSeqs) && parsedMaxBatchSeqs >= 1
        ? Math.min(64, Math.floor(parsedMaxBatchSeqs))
        : 8;

    function clampCharsIfConfigured(str) {
        if (safeMaxInputChars > 0 && str.length > safeMaxInputChars) {
            return Array.from(str).slice(0, safeMaxInputChars).join('');
        }
        return str;
    }

    function formatOne(text, role = null, title = '') {
        const formatted = formatEmbedderInput(text, {
            profile: resolvedProfile,
            role,
            title,
            prefixMode: resolvedProfile?.prefixMode ?? 'default',
        });
        return clampCharsIfConfigured(formatted);
    }

    async function embedBatchKestrel(texts, priority = 'high') {
        const resolvedCache = resolveTransformersCacheDir(cacheDir);
        return submitWorkerEmbedBatch({
            engine: 'kestrel',
            profileId: resolvedProfile.id,
            ggufFile: resolvedProfile.ggufFile || '',
            defaultGgufFilenames: [...resolvedProfile.defaultGgufFilenames],
            pooling: resolvedProfile.pooling,
            mrlDim: resolvedProfile.mrlDim,
            nCtx: resolvedProfile.nCtx,
            nThreads: safeNThreads,
            subBatchSize: safeSubBatchSize,
            maxBatchSeqs: safeMaxBatchSeqs,
            cacheDir: resolvedCache,
            localFilesOnly: Boolean(localFilesOnly),
            hfRepo: resolvedHfRepo,
            expectedSha256: resolvedExpectedSha256,
            wasmModulePath: wasmModulePath ? String(wasmModulePath) : '',
            wasmBinaryPath: wasmBinaryPath ? String(wasmBinaryPath) : '',
            texts,
        }, priority);
    }

    async function embedBatchOpenAi(texts) {
        const normalizedBase = normalizeOpenAiBaseUrl(apiBaseUrl);
        if (normalizedBase === 'unconfigured') {
            const err = new Error('OpenAI embeddings require a valid http/https apiBaseUrl.');
            err.statusCode = 502;
            throw err;
        }
        const url = `${normalizedBase}/embeddings`;
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

        const targetMrlDim = resolvedProfile?.mrlDim ?? 0;
        const allEmbeddings = [];
        for (let offset = 0; offset < texts.length; offset += safeBatchSize) {
            const chunk = texts.slice(offset, offset + safeBatchSize);
            const payload = { input: chunk };
            if (effectiveModel) {
                payload.model = effectiveModel;
            }
            let resp;
            const timeout = createTimeoutSignal(safeTimeoutMs);
            try {
                resp = await httpFetch(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(payload),
                    redirect: 'error',
                    signal: timeout.signal,
                });
            } catch (fetchErr) {
                const err = new Error(sanitizeUpstreamErrorMessage(fetchErr?.message || String(fetchErr), apiKey));
                err.statusCode = 502;
                throw err;
            } finally {
                timeout.cleanup();
            }
            if (!resp.ok) {
                const bodyText = await resp.text().catch(() => '');
                const err = new Error(
                    sanitizeUpstreamErrorMessage(`OpenAI embeddings HTTP ${resp.status}: ${bodyText}`, apiKey),
                );
                err.statusCode = 502;
                throw err;
            }
            let data;
            try {
                data = await resp.json();
            } catch (parseErr) {
                const err = new Error(
                    sanitizeUpstreamErrorMessage(
                        `Invalid JSON from OpenAI embeddings endpoint: ${parseErr?.message || String(parseErr)}`,
                        apiKey,
                    ),
                );
                err.statusCode = 502;
                throw err;
            }
            const items = Array.isArray(data?.data)
                ? [...data.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))
                : [];
            if (items.length !== chunk.length) {
                const err = new Error(`OpenAI embeddings count mismatch: expected ${chunk.length}, got ${items.length}`);
                err.statusCode = 502;
                throw err;
            }
            for (const item of items) {
                const vec = item?.embedding;
                if (!Array.isArray(vec) || vec.length === 0 || !vec.every(v => typeof v === 'number' && Number.isFinite(v))) {
                    const err = new Error('OpenAI embeddings response contained an invalid or non-numeric embedding vector.');
                    err.statusCode = 502;
                    throw err;
                }
                allEmbeddings.push(targetMrlDim > 0 ? applyMrlAndNormalize(vec, targetMrlDim) : l2Normalize(vec));
            }
        }
        return allEmbeddings;
    }

    const activeCalibration = resolvedProfile?.calibration ?? IDENTITY_CALIBRATION;

    return {
        get id() {
            if (activeMode === 'lexical') return 'lexical:none';
            if (isKestrelEngine) {
                return buildDiagnosticSafeKestrelId(resolvedProfile);
            }
            if (activeMode === 'openai') {
                const baseId = `openai:${normalizeOpenAiBaseUrl(apiBaseUrl)}:${effectiveModel || 'default'}`;
                if (resolvedProfile?.isContenderProfile) {
                    const tags = [resolvedProfile.id];
                    if (resolvedProfile.quant) tags.push(resolvedProfile.quant);
                    if (resolvedProfile.prefixMode !== 'default') tags.push(resolvedProfile.prefixMode);
                    return `${baseId}:${tags.join('-')}:d${resolvedProfile.mrlDim}`;
                }
                if (resolvedProfile?.mrlDim > 0) {
                    return `${baseId}:d${resolvedProfile.mrlDim}`;
                }
                return baseId;
            }
            return `kestrel:${effectiveModel}`;
        },
        get mode() {
            return activeMode;
        },
        get fallbackReason() {
            return fallbackReason;
        },
        get profile() {
            return resolvedProfile;
        },
        get hfRepo() {
            return resolvedHfRepo;
        },
        get hasCustomDocFormat() {
            return Boolean(resolvedProfile?.hasCustomDocFormat);
        },
        get nThreads() {
            return safeNThreads;
        },
        get subBatchSize() {
            return safeSubBatchSize;
        },
        get maxBatchSeqs() {
            return safeMaxBatchSeqs;
        },
        formatQueryText(text) {
            return formatOne(text, 'query', '');
        },
        formatDocumentText(text, opts = {}) {
            return formatOne(text, 'document', opts?.title ?? '');
        },
        calibrateCosine(rawCos) {
            return calibrateCosine(rawCos, activeCalibration);
        },
        async embedText(text, opts = {}) {
            if (activeMode === 'lexical') return null;
            const priority = opts?.priority === 'low' ? 'low' : 'high';
            const role = opts?.role === 'query' || opts?.role === 'document' ? opts.role : null;
            const formatted = formatOne(text, role, opts?.title ?? '');
            try {
                let vec = null;
                if (activeMode === 'openai') {
                    const [first] = await embedBatchOpenAi([formatted]);
                    vec = first ?? null;
                } else {
                    const [first] = await embedBatchKestrel([formatted], priority);
                    vec = first ?? null;
                }
                fallbackReason = null;
                return vec;
            } catch (error) {
                if (allowLexicalFallback) {
                    fallbackReason = sanitizeUpstreamErrorMessage(error?.message || String(error), apiKey);
                    return null;
                }
                throw error;
            }
        },
        async embedBatch(texts, opts = {}) {
            if (!Array.isArray(texts) || texts.length === 0) return [];
            if (activeMode === 'lexical') return texts.map(() => null);
            const priority = opts?.priority === 'low' ? 'low' : 'high';
            const role = opts?.role === 'query' || opts?.role === 'document' ? opts.role : null;
            const titles = Array.isArray(opts?.titles) ? opts.titles : null;
            const fallbackTitle = opts?.title ?? '';
            const formattedTexts = texts.map((t, idx) =>
                formatOne(t, role, titles ? (titles[idx] ?? fallbackTitle) : fallbackTitle),
            );
            try {
                let out;
                if (activeMode === 'openai') {
                    out = await embedBatchOpenAi(formattedTexts);
                } else {
                    out = await embedBatchKestrel(formattedTexts, priority);
                }
                fallbackReason = null;
                return out;
            } catch (error) {
                if (allowLexicalFallback) {
                    fallbackReason = sanitizeUpstreamErrorMessage(error?.message || String(error), apiKey);
                    return texts.map(() => null);
                }
                throw error;
            }
        },
    };
}

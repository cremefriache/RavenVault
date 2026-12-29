/**
 * SillyTavern `1.20.1` Server Plugin: `ravenvault` (`/api/plugins/ravenvault/*`).
 *
 * Zero static bare npm imports (safe when symlinked or copied into `<ST>/plugins/ravenvault`).
 * Enforces strict `path.relative` + `realpath` containment per user (`req.user.directories.root`),
 * keeps derived SQLite indexes outside the clean Markdown vault, and cleans up all
 * file watchers + SQLite handles on `exit()`.
 */
import { createHash } from 'node:crypto';
import {
    lstat,
    mkdir,
    readdir,
    readFile,
    realpath,
    rename,
    rm,
    stat,
    unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver } from './core/db-driver.mjs';
import {
    buildCompiledVaultFiles,
    buildMergedNoteFile,
    compileDocumentToVault,
    mergeVaultNotesToTarget,
    normalizeCompilerSubDir,
    planWikiCompilation,
    prepareDocumentChunks,
    prepareNoteMerge,
    readExistingVaultWikiContext,
} from './core/doc-compiler.mjs';
import { createVaultEmbedder, DEFAULT_TRANSFORMERS_MODEL, disposeEmbedderWorker } from './core/embedder.mjs';
import {
    applyValidatedExtractionReply,
    buildCausalChainsMap as buildCausalChainsMapCore,
    createOpenAiExtractorTransport,
    parseAndValidateExtractionDelta,
    prepareEpisodicExtraction,
    summarizeStoryArcs,
} from './core/episodic-extractor.mjs';
import {
    deriveBranchId,
    deriveChatLedgerKey,
    EpisodicLedger,
    escapeStMacros,
} from './core/episodic-ledger.mjs';
import {
    convertLorebookToMarkdownNotes,
    extractFirstH1OutsideFences,
} from './core/lorebook-converter.mjs';
import {
    composeMarkdownNote,
    estimateTokens,
    extractLinksFromNote,
    inspectMarkdownNote,
    normalizeLookupKey,
    slugifyId,
} from './core/markdown-parser.mjs';
import {
    CONTRADICTION_CHECK_SYSTEM_PROMPT,
    buildContradictionCheckPrompt,
    consolidateMemory,
    countContradictionEligibleEdges,
    finalizeMemoryConsolidation,
    parseContradictionCheckReply,
    prepareMemoryConsolidation,
} from './core/memory-consolidator.mjs';
import {
    validateCompilerApiBaseUrl as validateCompilerApiBaseUrlCore,
    validateEmbedderApiBaseUrl as validateEmbedderApiBaseUrlCore,
} from './core/net-guard.mjs';
import {
    atomicWriteFile,
    createTimeoutSignal,
    ensureLegacyStorageMigrated,
    getDefaultHostDirs,
    getEmbeddingCacheRoot,
    getEpisodicRoot,
    getIndexRoot,
    getMetaRoot,
    httpFetch,
    isAdminAuthorized,
    RUNTIME_CAPABILITIES,
    RUNTIME_NAME,
    UPSTREAM_ERROR_MAX_CHARS,
} from './core/runtime.mjs';
import {
    exportVaultAsLorebook,
    exportVaultAsMarkdown,
    exportVaultAsZip,
} from './core/vault-export.mjs';
import {
    buildPageLookupMaps,
    isDirectRecallOrQuestionTurn,
    isDirectorEntityType,
    ObsidianVaultIndex,
    queryVaultNeighborsUnified,
    queryVaultsUnified,
    readVaultPageUnified,
    shouldDeferWorldDirectorForEpisodic,
} from './core/vault-index.mjs';

export const PLUGIN_VERSION = '2.0.0';

export const PLUGIN_CAPABILITIES = RUNTIME_CAPABILITIES;

export const info = {
    id: 'ravenvault',
    name: 'RavenVault',
    description: 'RavenVault — Passive 4-Signal Markdown Wiki-RAG (Gazetteer + SQLite FTS5 BM25 + CPU ONNX + 1-Hop Wikilinks)',
};

const SAFE_VAULT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_EMBEDDER_MODES = new Set(['transformers', 'lexical', 'openai']);
const ALLOWED_EMBEDDER_SECRET_KEYS = new Set(['', 'api_key_openai', 'api_key_openrouter', 'api_key_custom']);
const MAX_COMPILE_RAW_TEXT_CHARS = 500_000;
const MAX_LOREBOOK_JSON_CHARS = 2_000_000;
const MAX_VAULT_EXPORT_BYTES = 20 * 1024 * 1024;
const MAX_VAULT_EXPORT_FILES = 5000;
const MAX_VAULT_WALK_DEPTH = 32;
const MAX_NOTE_OPERATION_BYTES = 2_000_000;
const ALLOWED_VAULT_EXPORT_FORMATS = new Set(['zip', 'lorebook', 'markdown']);
const MAX_STATUS_NOTE_SCAN_DEPTH = 8;
const MAX_OPEN_LEDGERS = 32;
const MAX_BRANCH_PRUNE_EPOCH_ENTRIES = 1024;
const MAX_BRANCH_PRUNE_HISTORY_EVENTS = 64;
const MAX_TURN_SLOT_EDIT_ENTRIES = 2048;
const MAX_EPISODIC_CHAT_MESSAGES = 500;
const MAX_EPISODIC_CHAT_MESSAGE_SLOTS = 10_000;
const MAX_EPISODIC_SWIPES_PER_MESSAGE = 512;
const MAX_EPISODIC_TOTAL_TEXT_CHARS = 512_000;
const MAX_EPISODIC_MESSAGE_HASHES = 10_000;
const MAX_EPISODIC_ACTIVE_SWIPES = 10_000;
const MAX_EPISODIC_RAW_REPLY_CHARS = 100_000;
const MAX_CONSOLIDATE_LLM_REPLY_KEYS = 100;
const MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS = 100_000;
const TIER_PRECEDENCE = Object.freeze({
    chat: 3,
    character: 2,
    group: 2,
    global: 1,
});

/**
 * @typedef {{
 *   idx: ObsidianVaultIndex,
 *   resolved: { vaultId: string, vaultDir: string, dbPath: string, isExternal: boolean },
 *   inFlight: number,
 *   drainWaiters: Array<() => void>,
 * }} OpenIndexEntry
 */
/** @type {Map<string, OpenIndexEntry>} */
const openIndexes = new Map();
/** @type {Map<string, Promise<OpenIndexEntry>>} */
const pendingOpens = new Map();
/** @type {Map<string, Promise<void>>} */
const dbOpenLocks = new Map();
/** @type {Map<string, Promise<void>>} */
const metaWriteLocks = new Map();

/**
 * @typedef {{
 *   ledger: EpisodicLedger,
 *   dbPath: string,
 *   ledgerKey: string,
 *   dev: number,
 *   ino: number,
 *   inFlight: number,
 *   lastUsedAt: number,
 *   drainWaiters: Array<() => void>,
 * }} OpenLedgerEntry
 */
/** @type {Map<string, OpenLedgerEntry>} */
const openLedgers = new Map();
/** @type {Map<string, Promise<OpenLedgerEntry>>} */
const pendingLedgerOpens = new Map();
/** @type {Map<string, Promise<void>>} */
const ledgerOpenLocks = new Map();
/**
 * @typedef {{
 *   currentEpoch: number,
 *   events: Array<{ epoch: number, minInvalidatedMesId: number }>,
 * }} BranchPruneHistoryState
 */
/** @type {Map<string, BranchPruneHistoryState>} */
const branchPruneHistory = new Map();
/**
 * @typedef {{
 *   preparedSeqBySlot: Map<string, number>,
 *   invalidations: Array<{ seq: number, minInvalidatedMesId: number }>,
 * }} MissingDbPreparedBranchState
 */
/** @type {Map<string, MissingDbPreparedBranchState>} */
const preparedMissingLedgerBranches = new Map();
/** @type {Map<string, number>} */
const branchConsolidationEpochs = new Map();
/** @type {Map<string, Set<{ ctrl: AbortController, abortedByPrune: boolean }>>} */
const activeConsolidationControllers = new Map();
/**
 * @typedef {{
 *   latestEditSeq: number,
 *   committedSeq: number,
 *   controllers: Set<{ ctrl: AbortController, seq: number, isEdit: boolean, superseded: boolean }>,
 * }} TurnSlotEditState
 */
/** @type {Map<string, TurnSlotEditState>} */
const turnSlotEditStates = new Map();
/** @type {Map<string, Promise<void>>} */
const resourceLocks = new Map();
let ledgerLruSeq = 0;
let turnSlotEditCounter = 0;
let missingDbEventSeq = 0;

function normalizeEmbedderMode(rawMode, { strictLocalTransformers = false } = {}) {
    const defaultMode = RUNTIME_CAPABILITIES.localTransformers ? 'transformers' : 'lexical';
    if (rawMode === undefined || rawMode === null || (typeof rawMode === 'string' && rawMode.trim() === '')) {
        return defaultMode;
    }
    const normalized = String(rawMode).trim().toLowerCase();
    if (ALLOWED_EMBEDDER_MODES.has(normalized)) {
        if (normalized === 'transformers' && !RUNTIME_CAPABILITIES.localTransformers) {
            if (strictLocalTransformers) {
                const err = new Error(
                    'Local CPU ONNX embeddings are unavailable in browser/NimoFramework mode; choose lexical or OpenAI-compatible embeddings.',
                );
                err.statusCode = 501;
                throw err;
            }
            return 'lexical';
        }
        return normalized;
    }
    const err = new Error(`Invalid embedderMode '${rawMode}'. Allowed values: 'transformers', 'lexical', 'openai'.`);
    err.statusCode = 400;
    throw err;
}

function normalizeEmbedderSecretKey(rawKey) {
    if (rawKey === undefined || rawKey === null) {
        return '';
    }
    const normalized = String(rawKey).trim();
    if (ALLOWED_EMBEDDER_SECRET_KEYS.has(normalized)) {
        return normalized;
    }
    const err = new Error(
        `Invalid embedderSecretKey '${rawKey}'. Allowed values: '', 'api_key_openai', 'api_key_openrouter', 'api_key_custom'.`,
    );
    err.statusCode = 400;
    throw err;
}

function validateCompilerApiBaseUrl(req, rawUrl) {
    return validateCompilerApiBaseUrlCore(req, rawUrl, { isAdminAuthorized });
}

function validateEmbedderApiBaseUrl(req, rawUrl) {
    return validateEmbedderApiBaseUrlCore(req, rawUrl, { isAdminAuthorized });
}

async function resolveEmbedderApiKey(req, rawSecretKey) {
    const secretKey = normalizeEmbedderSecretKey(rawSecretKey);
    let resolvedKey = '';

    if (secretKey) {
        const userRoot = req?.user?.directories?.root;
        if (!userRoot) {
            const err = new Error('Missing authenticated user directories on request.');
            err.statusCode = 401;
            throw err;
        }
        const secretsPath = await assertPathUnderRoot(userRoot, path.join(userRoot, 'secrets.json'));
        let st = null;
        try {
            st = await lstat(secretsPath);
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
        if (st) {
            if (st.isSymbolicLink()) {
                const err = new Error('Refusing symbolic link for secrets.json.');
                err.statusCode = 400;
                throw err;
            }
            if (!st.isFile()) {
                const err = new Error('secrets.json must be a regular file.');
                err.statusCode = 400;
                throw err;
            }
            const rawSecrets = await readFile(secretsPath, 'utf8');
            let parsedSecrets;
            try {
                parsedSecrets = JSON.parse(rawSecrets);
            } catch {
                parsedSecrets = null;
            }
            if (parsedSecrets && typeof parsedSecrets === 'object') {
                const bucket = parsedSecrets[secretKey];
                if (Array.isArray(bucket)) {
                    const activeEntry = bucket.find(entry => entry?.active === true && typeof entry?.value === 'string');
                    if (activeEntry?.value) {
                        resolvedKey = activeEntry.value;
                    }
                } else if (typeof bucket === 'string') {
                    resolvedKey = bucket;
                }
            }
        }
    }

    if (!resolvedKey) {
        resolvedKey = String(
            process.env.RAVENVAULT_EMBEDDER_API_KEY
            || process.env.ST_VAULT_RAG_EMBEDDER_API_KEY
            || '',
        );
    }

    return resolvedKey;
}

async function resolveEmbedderOptions(req, raw = {}, { strictLocalTransformers = false } = {}) {
    const mode = normalizeEmbedderMode(raw?.embedderMode, { strictLocalTransformers });
    const secretKey = normalizeEmbedderSecretKey(raw?.embedderSecretKey);
    const rawModel = typeof raw?.embedderModel === 'string' ? raw.embedderModel.trim() : '';

    if (mode === 'openai') {
        const apiBaseUrl = await validateEmbedderApiBaseUrl(req, raw?.embedderApiUrl);
        const apiKey = await resolveEmbedderApiKey(req, secretKey);
        const model = rawModel;
        const secretHash = createHash('sha256').update(`${secretKey}\0${apiKey}`).digest('hex').slice(0, 12);
        return {
            mode,
            model,
            apiBaseUrl,
            apiKey,
            secretKey,
            signature: `openai:${apiBaseUrl}:${model || 'default'}:${secretHash}`,
        };
    }

    if (mode === 'transformers') {
        const model = rawModel || DEFAULT_TRANSFORMERS_MODEL;
        return {
            mode,
            model,
            apiBaseUrl: '',
            apiKey: '',
            secretKey: '',
            signature: `transformers:${model}`,
        };
    }

    return {
        mode: 'lexical',
        model: '',
        apiBaseUrl: '',
        apiKey: '',
        secretKey: '',
        signature: 'lexical:none',
    };
}

function extractEmbedderPayload(raw = {}) {
    return {
        embedderMode: raw?.embedderMode,
        embedderModel: raw?.embedderModel,
        embedderApiUrl: raw?.embedderApiUrl,
        embedderSecretKey: raw?.embedderSecretKey,
    };
}

async function resolveRealOrPlannedPath(targetPath) {
    const abs = path.resolve(targetPath);
    const tail = [];
    let cur = abs;
    for (;;) {
        try {
            const real = await realpath(cur);
            return tail.length ? path.join(real, ...tail) : real;
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
            const parent = path.dirname(cur);
            if (parent === cur) return abs;
            tail.unshift(path.basename(cur));
            cur = parent;
        }
    }
}

async function assertPathUnderRoot(rootDir, candidatePath, { allowEqual = false } = {}) {
    const realRoot = await resolveRealOrPlannedPath(rootDir);
    const resolvedTarget = await resolveRealOrPlannedPath(candidatePath);
    const rel = path.relative(realRoot, resolvedTarget);
    if (rel === '') {
        if (allowEqual) return resolvedTarget;
        const err = new Error(`Target path must be a child under ${realRoot}`);
        err.statusCode = 400;
        throw err;
    }
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        const err = new Error(`Path traversal blocked: ${candidatePath} escapes ${realRoot}`);
        err.statusCode = 400;
        throw err;
    }
    return resolvedTarget;
}

function getUserVaultsRoot(req) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    return path.join(userRoot, 'vaults');
}

function getUserIndexRoot(req) {
    return getIndexRoot(req);
}

async function getVaultEmbeddingCachePath(req, vaultId) {
    const cacheRoot = getEmbeddingCacheRoot(req);
    if (!cacheRoot) return null;
    await mkdir(cacheRoot, { recursive: true });
    return assertPathUnderRoot(cacheRoot, path.join(cacheRoot, `${vaultId}.emb`));
}

function assertEpisodicRuntimeSupported() {
    if (!RUNTIME_CAPABILITIES.episodicLedger) {
        const err = new Error(
            'Episodic Chat Memory requires self-hosted SillyTavern (Node.js v22.5+); browser/NimoFramework Service Workers are ephemeral.',
        );
        err.statusCode = 501;
        throw err;
    }
}

function getUserEpisodicRoot(req) {
    return getEpisodicRoot(req);
}

function getAllowedExternalDirsRaw() {
    const primary = String(process.env.RAVENVAULT_EXTERNAL_DIRS ?? '').trim();
    return primary || String(process.env.ST_VAULT_RAG_EXTERNAL_DIRS ?? '').trim();
}

function parseOptionalNullableString(val, fieldName) {
    if (val === undefined || val === null) return '';
    if (typeof val !== 'string') {
        const err = new Error(`${fieldName} must be a string when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

function parseOptionalIntArg(val, fieldName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
        const err = new Error(`${fieldName} must be an integer >= ${min} when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

function parseOptionalStringListArg(val, fieldName) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed ? [trimmed] : null;
    }
    if (Array.isArray(val)) {
        const out = [];
        for (const item of val) {
            if (typeof item !== 'string') {
                const err = new Error(`${fieldName} must contain only strings.`);
                err.statusCode = 400;
                throw err;
            }
            const trimmed = item.trim();
            if (trimmed) out.push(trimmed);
        }
        return out.length > 0 ? out : null;
    }
    const err = new Error(`${fieldName} must be a string or array of strings when provided.`);
    err.statusCode = 400;
    throw err;
}

function parseOptionalStringArrayArg(val, fieldName) {
    if (val === undefined || val === null) return [];
    if (!Array.isArray(val)) {
        const err = new Error(`${fieldName} must be an array of strings when provided.`);
        err.statusCode = 400;
        throw err;
    }
    const out = [];
    for (const item of val) {
        if (typeof item !== 'string') {
            const err = new Error(`${fieldName} must contain only strings.`);
            err.statusCode = 400;
            throw err;
        }
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
    }
    return out;
}

function parseOptionalActiveSwipes(val, fieldName = 'activeSwipes') {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'object' || Array.isArray(val)) {
        const err = new Error(`${fieldName} must be a plain object mapping mesId to swipeId.`);
        err.statusCode = 400;
        throw err;
    }
    const entries = Object.entries(val);
    if (entries.length > MAX_EPISODIC_ACTIVE_SWIPES) {
        const err = new Error(`${fieldName} exceeds maximum allowed size (${MAX_EPISODIC_ACTIVE_SWIPES} entries).`);
        err.statusCode = 413;
        throw err;
    }
    const normalized = {};
    for (const [k, v] of entries) {
        if (!/^\d+$/.test(k)) {
            const err = new Error(`${fieldName} key '${k}' must be a non-negative integer message index.`);
            err.statusCode = 400;
            throw err;
        }
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
            const err = new Error(`${fieldName}['${k}'] must be a non-negative integer swipe index.`);
            err.statusCode = 400;
            throw err;
        }
        normalized[k] = v;
    }
    return normalized;
}

const MAX_EPISODIC_PROMPT_HANDLES = 256;
const MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS = 128;

function parseOptionalPromptHandleMap(val, fieldName = 'promptHandleMap') {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'object' || Array.isArray(val)) {
        const err = new Error(`${fieldName} must be a plain object mapping E1..En handles to edge IDs.`);
        err.statusCode = 400;
        throw err;
    }
    const proto = Object.getPrototypeOf(val);
    if (proto !== null && proto !== Object.prototype) {
        const err = new Error(`${fieldName} must be a plain object mapping E1..En handles to edge IDs.`);
        err.statusCode = 400;
        throw err;
    }
    const entries = Object.entries(val);
    if (entries.length > MAX_EPISODIC_PROMPT_HANDLES) {
        const err = new Error(`${fieldName} exceeds maximum allowed size (${MAX_EPISODIC_PROMPT_HANDLES} entries).`);
        err.statusCode = 400;
        throw err;
    }
    const normalized = {};
    for (const [rawKey, rawEdgeId] of entries) {
        const cleanKey = String(rawKey ?? '').trim().toUpperCase();
        if (!/^E\d+$/.test(cleanKey)) {
            const err = new Error(`${fieldName} key '${rawKey}' must be a handle matching E1..En.`);
            err.statusCode = 400;
            throw err;
        }
        if (typeof rawEdgeId !== 'string') {
            const err = new Error(`${fieldName}['${rawKey}'] must be a non-empty string edge ID.`);
            err.statusCode = 400;
            throw err;
        }
        const cleanId = rawEdgeId.replace(/[\u0000-\u001F\u007F]/g, '').trim();
        if (!cleanId || cleanId.length > MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS) {
            const err = new Error(
                `${fieldName}['${rawKey}'] must be a non-empty string edge ID (<= ${MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS} characters).`,
            );
            err.statusCode = 400;
            throw err;
        }
        normalized[cleanKey] = cleanId;
    }
    return normalized;
}

function parseOptionalMessageHashes(val, fieldName = 'messageHashes') {
    if (val === undefined || val === null) return null;
    if (!Array.isArray(val)) {
        const err = new Error(`${fieldName} must be an array of strings when provided.`);
        err.statusCode = 400;
        throw err;
    }
    if (val.length > MAX_EPISODIC_MESSAGE_HASHES) {
        const err = new Error(`${fieldName} exceeds maximum allowed length (${MAX_EPISODIC_MESSAGE_HASHES} entries).`);
        err.statusCode = 413;
        throw err;
    }
    const out = [];
    for (let i = 0; i < val.length; i++) {
        if (typeof val[i] !== 'string') {
            const err = new Error(`${fieldName}[${i}] must be a string.`);
            err.statusCode = 400;
            throw err;
        }
        out.push(val[i].trim());
    }
    return out;
}

function validateEpisodicChatMessages(chatMessages) {
    if (!Array.isArray(chatMessages)) {
        const err = new Error('chatMessages must be an array.');
        err.statusCode = 400;
        throw err;
    }
    if (chatMessages.length > MAX_EPISODIC_CHAT_MESSAGE_SLOTS) {
        const err = new Error(
            `chatMessages exceeds maximum allowed array length (${MAX_EPISODIC_CHAT_MESSAGE_SLOTS} entries).`,
        );
        err.statusCode = 413;
        throw err;
    }
    let nonEmptyCount = 0;
    let totalChars = 0;
    for (let i = 0; i < chatMessages.length; i++) {
        const msg = chatMessages[i];
        if (!msg || typeof msg !== 'object') continue;
        let hasNonEmptyContent = false;
        if (typeof msg.name === 'string') totalChars += msg.name.length;
        if (msg.swipes !== undefined && msg.swipes !== null && !Array.isArray(msg.swipes)) {
            const err = new Error(`chatMessages[${i}].swipes must be an array when provided.`);
            err.statusCode = 400;
            throw err;
        }
        if (Array.isArray(msg.swipes) && msg.swipes.length > MAX_EPISODIC_SWIPES_PER_MESSAGE) {
            const err = new Error(
                `chatMessages[${i}].swipes exceeds maximum allowed length (${MAX_EPISODIC_SWIPES_PER_MESSAGE} swipes).`,
            );
            err.statusCode = 400;
            throw err;
        }
        if (Array.isArray(msg.swipes) && msg.swipes.length > 0) {
            let mesCountedInSwipes = false;
            for (const sw of msg.swipes) {
                if (typeof sw === 'string') {
                    totalChars += sw.length;
                    if (!hasNonEmptyContent && sw.trim().length > 0) hasNonEmptyContent = true;
                    if (sw === msg.mes) mesCountedInSwipes = true;
                }
            }
            if (!mesCountedInSwipes && typeof msg.mes === 'string') {
                totalChars += msg.mes.length;
                if (!hasNonEmptyContent && msg.mes.trim().length > 0) hasNonEmptyContent = true;
            }
        } else if (typeof msg.mes === 'string') {
            totalChars += msg.mes.length;
            if (msg.mes.trim().length > 0) hasNonEmptyContent = true;
        }
        if (hasNonEmptyContent) {
            nonEmptyCount += 1;
            if (nonEmptyCount > MAX_EPISODIC_CHAT_MESSAGES) {
                const err = new Error(
                    `chatMessages exceeds maximum allowed non-empty messages (${MAX_EPISODIC_CHAT_MESSAGES} messages).`,
                );
                err.statusCode = 413;
                throw err;
            }
        }
        if (totalChars > MAX_EPISODIC_TOTAL_TEXT_CHARS) {
            const err = new Error(
                `Total chatMessages text exceeds maximum allowed length (${MAX_EPISODIC_TOTAL_TEXT_CHARS} characters).`,
            );
            err.statusCode = 413;
            throw err;
        }
    }
}

function parseOptionalLlmRepliesByRelPath(val) {
    if (val === undefined || val === null) return {};
    if (typeof val !== 'object' || Array.isArray(val)) {
        const err = new Error('llmRepliesByRelPath must be a plain object when provided.');
        err.statusCode = 400;
        throw err;
    }
    const entries = Object.entries(val);
    if (entries.length > MAX_CONSOLIDATE_LLM_REPLY_KEYS) {
        const err = new Error(
            `llmRepliesByRelPath exceeds maximum allowed keys (${MAX_CONSOLIDATE_LLM_REPLY_KEYS} entries).`,
        );
        err.statusCode = 413;
        throw err;
    }
    const out = {};
    for (const [relPath, reply] of entries) {
        if (typeof reply !== 'string') {
            const err = new Error(`llmRepliesByRelPath['${relPath}'] must be a string.`);
            err.statusCode = 400;
            throw err;
        }
        if (reply.length > MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS) {
            const err = new Error(
                `llmRepliesByRelPath['${relPath}'] exceeds maximum allowed length (${MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS} characters).`,
            );
            err.statusCode = 413;
            throw err;
        }
        out[relPath] = reply;
    }
    return out;
}

function branchPruneEpochKey(dbPath, branchId) {
    return `${dbPath}::${branchId}`;
}

function getBranchPruneEpoch(dbPath, branchId) {
    return branchPruneHistory.get(branchPruneEpochKey(dbPath, branchId))?.currentEpoch ?? 0;
}

function getBranchConsolidationEpoch(dbPath, branchId) {
    return branchConsolidationEpochs.get(branchPruneEpochKey(dbPath, branchId)) ?? 0;
}

function isPruneEpochStaleForTarget(dbPath, branchId, expectedPruneEpoch, targetMesId) {
    if (expectedPruneEpoch === null || expectedPruneEpoch === undefined) {
        return false;
    }
    const state = branchPruneHistory.get(branchPruneEpochKey(dbPath, branchId));
    const currentEpoch = state?.currentEpoch ?? 0;
    if (expectedPruneEpoch === currentEpoch) {
        return false;
    }
    if (expectedPruneEpoch > currentEpoch) {
        return true;
    }
    const events = state?.events;
    if (!Array.isArray(events) || events.length === 0) {
        return true;
    }
    if (events[0].epoch > expectedPruneEpoch + 1) {
        return true;
    }
    const safeTargetMesId = Number.isInteger(targetMesId) && targetMesId >= 0 ? targetMesId : 0;
    for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (ev.epoch > expectedPruneEpoch && safeTargetMesId >= ev.minInvalidatedMesId) {
            return true;
        }
    }
    return false;
}

function markBranchPreparedWithoutDb(dbPath, branchId, targetMesId = 0, targetSwipeId = 0) {
    const key = branchPruneEpochKey(dbPath, branchId);
    const prev = preparedMissingLedgerBranches.get(key);
    const state = prev || { preparedSeqBySlot: new Map(), invalidations: [] };
    const safeMes = Number.isInteger(targetMesId) && targetMesId >= 0 ? targetMesId : 0;
    const safeSwipe = Number.isInteger(targetSwipeId) && targetSwipeId >= 0 ? targetSwipeId : 0;
    state.preparedSeqBySlot.set(`${safeMes}:${safeSwipe}`, ++missingDbEventSeq);
    if (state.preparedSeqBySlot.size > 64) {
        const oldestSlot = state.preparedSeqBySlot.keys().next().value;
        if (oldestSlot !== undefined) state.preparedSeqBySlot.delete(oldestSlot);
    }
    preparedMissingLedgerBranches.delete(key);
    preparedMissingLedgerBranches.set(key, state);
    while (preparedMissingLedgerBranches.size > MAX_BRANCH_PRUNE_EPOCH_ENTRIES) {
        const oldestKey = preparedMissingLedgerBranches.keys().next().value;
        if (oldestKey === undefined) break;
        preparedMissingLedgerBranches.delete(oldestKey);
    }
}

function invalidateMissingDbPreparedBranch(dbPath, branchId, minInvalidatedMesId = 0) {
    const key = branchPruneEpochKey(dbPath, branchId);
    const state = preparedMissingLedgerBranches.get(key);
    if (!state) return;
    const safeMin = Number.isInteger(minInvalidatedMesId) && minInvalidatedMesId > 0 ? minInvalidatedMesId : 0;
    state.invalidations.push({ seq: ++missingDbEventSeq, minInvalidatedMesId: safeMin });
    if (state.invalidations.length > MAX_BRANCH_PRUNE_HISTORY_EVENTS) {
        state.invalidations.splice(0, state.invalidations.length - MAX_BRANCH_PRUNE_HISTORY_EVENTS);
    }
}

function isMissingDbFinalizeStale(dbPath, branchId, targetMesId, targetSwipeId = 0) {
    const key = branchPruneEpochKey(dbPath, branchId);
    const state = preparedMissingLedgerBranches.get(key);
    if (!state) {
        return true;
    }
    const safeTarget = Number.isInteger(targetMesId) && targetMesId >= 0 ? targetMesId : 0;
    const safeSwipe = Number.isInteger(targetSwipeId) && targetSwipeId >= 0 ? targetSwipeId : 0;
    const slotPrepSeq = state.preparedSeqBySlot.get(`${safeTarget}:${safeSwipe}`);
    if (slotPrepSeq === undefined) {
        return true;
    }
    for (let i = 0; i < state.invalidations.length; i++) {
        const ev = state.invalidations[i];
        if (ev.seq > slotPrepSeq && safeTarget >= ev.minInvalidatedMesId) {
            return true;
        }
    }
    return false;
}

function turnSlotEditKey(dbPath, branchId, mesId, swipeId) {
    return `${dbPath}::${branchId}::${mesId}::${swipeId}`;
}

function evictIdleTurnSlotEditStatesIfNeeded(excludeKey = '') {
    if (turnSlotEditStates.size <= MAX_TURN_SLOT_EDIT_ENTRIES) return;
    for (const [key, state] of turnSlotEditStates.entries()) {
        if (turnSlotEditStates.size <= MAX_TURN_SLOT_EDIT_ENTRIES) break;
        if (key === excludeKey || state.controllers.size > 0) continue;
        turnSlotEditStates.delete(key);
    }
}

function getOrCreateTurnSlotEditState(slotKey) {
    let state = turnSlotEditStates.get(slotKey);
    if (state) {
        turnSlotEditStates.delete(slotKey);
        turnSlotEditStates.set(slotKey, state);
        return state;
    }
    state = {
        latestEditSeq: 0,
        committedSeq: 0,
        controllers: new Set(),
    };
    turnSlotEditStates.set(slotKey, state);
    evictIdleTurnSlotEditStatesIfNeeded(slotKey);
    return state;
}

function createSupersededEditAbortError() {
    const err = new Error('Episodic edit extraction superseded by a newer edit on the same turn slot.');
    err.name = 'AbortError';
    err.code = 'RV_SUPERSEDED_BY_NEWER_EDIT';
    return err;
}

function abortSupersededTurnSlotControllers(state, newerSeq) {
    if (!state || state.controllers.size === 0) return;
    for (const handle of state.controllers) {
        if (handle.seq < newerSeq) {
            handle.superseded = true;
            if (!handle.ctrl.signal.aborted) {
                handle.ctrl.abort(createSupersededEditAbortError());
            }
        }
    }
}

function abortOverlappingBatchControllersOnEdit(dbPath, branchId, editedMesId, newerSeq) {
    if (!Number.isInteger(editedMesId) || editedMesId < 0) return;
    const prefix = `${dbPath}::${branchId}::`;
    for (const [key, state] of turnSlotEditStates.entries()) {
        if (!key.startsWith(prefix) || state.controllers.size === 0) continue;
        for (const handle of state.controllers) {
            if (
                handle.seq < newerSeq
                && Number.isInteger(handle.startMesId)
                && Number.isInteger(handle.endMesId)
                && handle.startMesId <= editedMesId
                && editedMesId <= handle.endMesId
            ) {
                handle.superseded = true;
                if (!handle.ctrl.signal.aborted) {
                    handle.ctrl.abort(createSupersededEditAbortError());
                }
            }
        }
    }
}

function hasAnySlotEditedInRangeSince(dbPath, branchId, startMesId, endMesId, snapshotSeq) {
    if (
        !Number.isInteger(startMesId)
        || !Number.isInteger(endMesId)
        || startMesId < 0
        || endMesId < startMesId
        || !Number.isInteger(snapshotSeq)
        || snapshotSeq < 0
    ) {
        return false;
    }
    const prefix = `${dbPath}::${branchId}::`;
    for (const [key, state] of turnSlotEditStates.entries()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const sep = rest.indexOf('::');
        const slotMes = sep >= 0 ? Number(rest.slice(0, sep)) : NaN;
        if (!Number.isInteger(slotMes) || slotMes < startMesId || slotMes > endMesId) continue;
        if (state.latestEditSeq > snapshotSeq || state.committedSeq > snapshotSeq) {
            return true;
        }
    }
    return false;
}

function beginTurnSlotExtraction(
    dbPath,
    branchId,
    mesId,
    swipeId,
    { isEdit = false, reqSignal = null, batchStartMesId = null } = {},
) {
    const slotKey = turnSlotEditKey(dbPath, branchId, mesId, swipeId);
    const state = getOrCreateTurnSlotEditState(slotKey);
    const rangeStartMesId = (
        !isEdit
        && Number.isInteger(batchStartMesId)
        && batchStartMesId >= 0
        && batchStartMesId < mesId
    )
        ? batchStartMesId
        : mesId;
    let mySeq;
    if (isEdit) {
        mySeq = ++turnSlotEditCounter;
        state.latestEditSeq = mySeq;
        abortSupersededTurnSlotControllers(state, mySeq);
        abortOverlappingBatchControllersOnEdit(dbPath, branchId, mesId, mySeq);
    } else {
        mySeq = Math.max(turnSlotEditCounter, state.latestEditSeq, state.committedSeq);
    }

    const ctrl = new AbortController();
    const handle = {
        ctrl,
        seq: mySeq,
        isEdit: Boolean(isEdit),
        startMesId: rangeStartMesId,
        endMesId: mesId,
        superseded: false,
    };
    state.controllers.add(handle);

    const onReqAbort = () => {
        if (!ctrl.signal.aborted) {
            const abortErr = new Error('Episodic extraction aborted by client.');
            abortErr.name = 'AbortError';
            ctrl.abort(abortErr);
        }
    };
    if (reqSignal?.aborted) {
        onReqAbort();
    } else if (reqSignal && typeof reqSignal.addEventListener === 'function') {
        reqSignal.addEventListener('abort', onReqAbort, { once: true });
    }

    const isSuperseded = () => {
        if (handle.superseded) return true;
        const cur = turnSlotEditStates.get(slotKey);
        if (cur && (cur.latestEditSeq > mySeq || cur.committedSeq > mySeq)) {
            return true;
        }
        if (!isEdit && rangeStartMesId < mesId) {
            return hasAnySlotEditedInRangeSince(dbPath, branchId, rangeStartMesId, mesId, mySeq);
        }
        return false;
    };

    const markCommitted = () => {
        const cur = getOrCreateTurnSlotEditState(slotKey);
        if (isEdit && mySeq > cur.committedSeq) {
            cur.committedSeq = mySeq;
        }
        if (isEdit && mySeq > cur.latestEditSeq) {
            cur.latestEditSeq = mySeq;
        }
    };

    const unregister = () => {
        if (reqSignal && typeof reqSignal.removeEventListener === 'function') {
            reqSignal.removeEventListener('abort', onReqAbort);
        }
        const cur = turnSlotEditStates.get(slotKey);
        if (cur) {
            cur.controllers.delete(handle);
            evictIdleTurnSlotEditStatesIfNeeded();
        }
    };

    return { mySeq, handle, signal: ctrl.signal, isSuperseded, markCommitted, unregister };
}

function allocatePreparedTurnSlotEditSeq(dbPath, branchId, mesId, swipeId) {
    if (!Number.isInteger(mesId) || mesId < 0 || !Number.isInteger(swipeId) || swipeId < 0) {
        return ++turnSlotEditCounter;
    }
    const slotKey = turnSlotEditKey(dbPath, branchId, mesId, swipeId);
    const state = getOrCreateTurnSlotEditState(slotKey);
    const seq = ++turnSlotEditCounter;
    state.latestEditSeq = seq;
    abortSupersededTurnSlotControllers(state, seq);
    abortOverlappingBatchControllersOnEdit(dbPath, branchId, mesId, seq);
    return seq;
}

function isTurnSlotEditSeqSuperseded(dbPath, branchId, mesId, swipeId, expectedEditSeq) {
    if (!Number.isInteger(expectedEditSeq) || expectedEditSeq <= 0) return false;
    const curSlot = turnSlotEditStates.get(turnSlotEditKey(dbPath, branchId, mesId, swipeId));
    if (!curSlot) return false;
    return expectedEditSeq < curSlot.committedSeq || expectedEditSeq < curSlot.latestEditSeq;
}

function recordCommittedTurnSlotEdit(dbPath, branchId, mesId, swipeId, explicitEditSeq = null) {
    const slotKey = turnSlotEditKey(dbPath, branchId, mesId, swipeId);
    const state = getOrCreateTurnSlotEditState(slotKey);
    const hasExplicit = Number.isInteger(explicitEditSeq) && explicitEditSeq > 0;
    const seq = hasExplicit
        ? explicitEditSeq
        : ++turnSlotEditCounter;
    if (seq < state.committedSeq || (hasExplicit && seq < state.latestEditSeq)) {
        return { superseded: true, committedSeq: state.committedSeq };
    }
    state.committedSeq = seq;
    if (seq > state.latestEditSeq) {
        state.latestEditSeq = seq;
    }
    abortSupersededTurnSlotControllers(state, seq);
    abortOverlappingBatchControllersOnEdit(dbPath, branchId, mesId, seq);
    return { superseded: false, committedSeq: seq };
}

function abortInFlightConsolidations(dbPath, branchId = null) {
    if (branchId !== null && branchId !== undefined) {
        const key = branchPruneEpochKey(dbPath, branchId);
        const controllers = activeConsolidationControllers.get(key);
        if (!controllers) return;
        for (const handle of controllers) {
            handle.abortedByPrune = true;
            if (!handle.ctrl.signal.aborted) {
                handle.ctrl.abort(createStalePrunedBranchError());
            }
        }
        return;
    }
    const prefix = `${dbPath}::`;
    for (const [key, controllers] of activeConsolidationControllers.entries()) {
        if (!key.startsWith(prefix)) continue;
        for (const handle of controllers) {
            handle.abortedByPrune = true;
            if (!handle.ctrl.signal.aborted) {
                handle.ctrl.abort(createStalePrunedBranchError());
            }
        }
    }
}

function clearBranchPruneEpochsForDb(dbPath) {
    abortInFlightConsolidations(dbPath);
    const prefix = `${dbPath}::`;
    for (const key of [...branchPruneHistory.keys()]) {
        if (key.startsWith(prefix)) {
            branchPruneHistory.delete(key);
        }
    }
    for (const key of [...preparedMissingLedgerBranches.keys()]) {
        if (key.startsWith(prefix)) {
            preparedMissingLedgerBranches.delete(key);
        }
    }
    for (const key of [...branchConsolidationEpochs.keys()]) {
        if (key.startsWith(prefix)) {
            branchConsolidationEpochs.delete(key);
        }
    }
    for (const [key, state] of [...turnSlotEditStates.entries()]) {
        if (key.startsWith(prefix) && state.controllers.size === 0) {
            turnSlotEditStates.delete(key);
        }
    }
}

function bumpBranchConsolidationEpoch(dbPath, branchId) {
    const key = branchPruneEpochKey(dbPath, branchId);
    const next = (branchConsolidationEpochs.get(key) ?? 0) + 1;
    branchConsolidationEpochs.delete(key);
    branchConsolidationEpochs.set(key, next);
    while (branchConsolidationEpochs.size > MAX_BRANCH_PRUNE_EPOCH_ENTRIES) {
        const oldestKey = branchConsolidationEpochs.keys().next().value;
        if (oldestKey === undefined) break;
        branchConsolidationEpochs.delete(oldestKey);
    }
    abortInFlightConsolidations(dbPath, branchId);
    return next;
}

function bumpBranchPruneEpoch(dbPath, branchId, minInvalidatedMesId = 0) {
    const key = branchPruneEpochKey(dbPath, branchId);
    const safeMinMesId = Number.isInteger(minInvalidatedMesId) && minInvalidatedMesId > 0
        ? minInvalidatedMesId
        : 0;
    const prev = branchPruneHistory.get(key);
    const nextEpoch = (prev?.currentEpoch ?? 0) + 1;
    const events = prev
        ? [...prev.events, { epoch: nextEpoch, minInvalidatedMesId: safeMinMesId }]
        : [{ epoch: nextEpoch, minInvalidatedMesId: safeMinMesId }];
    if (events.length > MAX_BRANCH_PRUNE_HISTORY_EVENTS) {
        events.splice(0, events.length - MAX_BRANCH_PRUNE_HISTORY_EVENTS);
    }
    // Delete + set refreshes insertion order for O(1) LRU capping (M13).
    branchPruneHistory.delete(key);
    branchPruneHistory.set(key, { currentEpoch: nextEpoch, events });
    while (branchPruneHistory.size > MAX_BRANCH_PRUNE_EPOCH_ENTRIES) {
        const oldestKey = branchPruneHistory.keys().next().value;
        if (oldestKey === undefined) break;
        branchPruneHistory.delete(oldestKey);
    }
    bumpBranchConsolidationEpoch(dbPath, branchId);
    return nextEpoch;
}

function haveEffectiveSwipesChanged(beforeSwipes, afterSwipes) {
    if (!(beforeSwipes instanceof Map) || !(afterSwipes instanceof Map)) return false;
    for (const [mesId, prevSwipe] of beforeSwipes.entries()) {
        if ((afterSwipes.get(mesId) ?? 0) !== (prevSwipe ?? 0)) return true;
    }
    for (const [mesId, nextSwipe] of afterSwipes.entries()) {
        if ((beforeSwipes.get(mesId) ?? 0) !== (nextSwipe ?? 0)) return true;
    }
    return false;
}

function ledgerHasPriorTurnSwipeState(ledger, branchId, mesId, swipeId) {
    if (!ledger || mesId < 0 || swipeId < 0) return false;
    const timeline = ledger.resolveTimeline(branchId);
    if (!timeline?.exists) return false;
    if (ledger.hasExtractionLog({ branchId, mesId, swipeId })) {
        return true;
    }
    const existingEdges = ledger.getActiveEdges({
        branchId,
        headMesId: mesId,
        activeSwipes: { [mesId]: swipeId },
        includeSuperseded: true,
        includeExpired: true,
    });
    if (Array.isArray(existingEdges) && existingEdges.some(
        e => Number(e?.sourceMesId ?? e?.source_mes_id ?? -1) === mesId
            && Number(e?.sourceSwipeId ?? e?.source_swipe_id ?? 0) === swipeId,
    )) {
        return true;
    }
    if (ledger.db && typeof ledger.db.prepare === 'function') {
        const segments = Array.isArray(timeline.segments) && timeline.segments.length > 0
            ? timeline.segments
            : [{ branchId, maxMesId: Number.MAX_SAFE_INTEGER }];
        const checkSql = ledger.db.prepare(`
            SELECT 1 AS hit FROM edge_supersessions
             WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
            UNION ALL
            SELECT 1 AS hit FROM edge_thread_events
             WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
            UNION ALL
            SELECT 1 AS hit FROM edge_epistemics
             WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?
            LIMIT 1
        `);
        for (const seg of segments) {
            const segBranch = seg?.branchId;
            const segMax = Number.isFinite(Number(seg?.maxMesId)) ? Number(seg.maxMesId) : Number.MAX_SAFE_INTEGER;
            if (!segBranch || mesId > segMax) continue;
            if (checkSql.get(segBranch, mesId, swipeId, segBranch, mesId, swipeId, segBranch, mesId, swipeId)) {
                return true;
            }
        }
    }
    return false;
}

function stripSecretConsolidationPlanFields(prepared) {
    if (!prepared || typeof prepared !== 'object') return prepared;
    const safePlans = Array.isArray(prepared.plans)
        ? prepared.plans.map(plan => {
            if (!plan || typeof plan !== 'object') return plan;
            const { secretOnlyPageKeys: _secretOnlyPageKeys, ...publicPlan } = plan;
            return publicPlan;
        })
        : [];
    const { secretOnlyPageKeys: _topSecretOnlyPageKeys, ...rest } = prepared;
    return { ...rest, plans: safePlans };
}

function assertZeroStage3ConsolidationDrift(stage1Prepared, stage3Prepared) {
    if (!stage1Prepared || !stage3Prepared) {
        throw createStalePrunedBranchError();
    }
    const plans1 = Array.isArray(stage1Prepared.plans) ? stage1Prepared.plans : [];
    const plans3 = Array.isArray(stage3Prepared.plans) ? stage3Prepared.plans : [];
    if (plans1.length !== plans3.length) {
        throw createStalePrunedBranchError();
    }
    const plan3ByRel = new Map();
    for (const p3 of plans3) {
        plan3ByRel.set(normalizeMetaRelPath(p3.relPath), p3);
    }
    const entriesMatch = (listA, listB) => {
        const a = Array.isArray(listA) ? listA : [];
        const b = Array.isArray(listB) ? listB : [];
        if (a.length !== b.length) return false;
        const bById = new Map(b.map(e => [String(e?.edgeId ?? ''), e]));
        if (bById.size !== b.length) return false;
        for (const ea of a) {
            const id = String(ea?.edgeId ?? '');
            const eb = bById.get(id);
            if (!eb || ea.visibility !== eb.visibility || ea.factText !== eb.factText) {
                return false;
            }
        }
        return true;
    };
    for (const p1 of plans1) {
        const rel = normalizeMetaRelPath(p1.relPath);
        const p3 = plan3ByRel.get(rel);
        if (!p3) {
            throw createStalePrunedBranchError();
        }
        if (
            String(p1.fileSha256 ?? '').toLowerCase() !== String(p3.fileSha256 ?? '').toLowerCase()
            || p1.visibility !== p3.visibility
            || p1.protectionMode !== p3.protectionMode
            || Boolean(p1.needsLlm) !== Boolean(p3.needsLlm)
            || !entriesMatch(p1.historicalEntries, p3.historicalEntries)
            || !entriesMatch(p1.enduringEntries, p3.enduringEntries)
        ) {
            throw createStalePrunedBranchError();
        }
    }

    const contra1 = Array.isArray(stage1Prepared.contradictions) ? stage1Prepared.contradictions : [];
    const contra3 = Array.isArray(stage3Prepared.contradictions) ? stage3Prepared.contradictions : [];
    if (contra1.length !== contra3.length) {
        throw createStalePrunedBranchError();
    }
    const contra3ByOlder = new Map(contra3.map(c => [String(c?.olderEdgeId ?? ''), String(c?.newerEdgeId ?? '')]));
    if (contra3ByOlder.size !== contra3.length) {
        throw createStalePrunedBranchError();
    }
    for (const c1 of contra1) {
        const olderId = String(c1?.olderEdgeId ?? '');
        const newerId = String(c1?.newerEdgeId ?? '');
        if (contra3ByOlder.get(olderId) !== newerId) {
            throw createStalePrunedBranchError();
        }
    }

    const arch1 = Array.isArray(stage1Prepared.alreadyArchivedByRelPath) ? stage1Prepared.alreadyArchivedByRelPath : [];
    const arch3 = Array.isArray(stage3Prepared.alreadyArchivedByRelPath) ? stage3Prepared.alreadyArchivedByRelPath : [];
    if (arch1.length !== arch3.length) {
        throw createStalePrunedBranchError();
    }
    const arch3ByRel = new Map(
        arch3.map(item => [normalizeMetaRelPath(item?.relPath), new Set(item?.edgeIds || [])]),
    );
    for (const item1 of arch1) {
        const rel = normalizeMetaRelPath(item1?.relPath);
        const set3 = arch3ByRel.get(rel);
        const ids1 = Array.isArray(item1?.edgeIds) ? item1.edgeIds : [];
        if (!set3 || ids1.length !== set3.size || ids1.some(id => !set3.has(id))) {
            throw createStalePrunedBranchError();
        }
    }
}

function createStalePrunedBranchError() {
    const err = new Error('Branch history was pruned or modified during consolidation; retry Memory Sleep.');
    err.statusCode = 409;
    err.code = 'STALE_PRUNED_BRANCH';
    return err;
}

function registerActiveConsolidationController(dbPath, branchId, reqSignal) {
    const key = branchPruneEpochKey(dbPath, branchId);
    const ctrl = new AbortController();
    const handle = { ctrl, abortedByPrune: false };
    let bucket = activeConsolidationControllers.get(key);
    if (!bucket) {
        bucket = new Set();
        activeConsolidationControllers.set(key, bucket);
    }
    bucket.add(handle);

    const onReqAbort = () => {
        if (!ctrl.signal.aborted) {
            const abortErr = new Error('Memory consolidation aborted.');
            abortErr.name = 'AbortError';
            ctrl.abort(abortErr);
        }
    };
    if (reqSignal?.aborted) {
        onReqAbort();
    } else if (reqSignal && typeof reqSignal.addEventListener === 'function') {
        reqSignal.addEventListener('abort', onReqAbort, { once: true });
    }

    const unregister = () => {
        if (reqSignal && typeof reqSignal.removeEventListener === 'function') {
            reqSignal.removeEventListener('abort', onReqAbort);
        }
        const cur = activeConsolidationControllers.get(key);
        if (cur) {
            cur.delete(handle);
            if (cur.size === 0) {
                activeConsolidationControllers.delete(key);
            }
        }
    };

    return { handle, signal: ctrl.signal, unregister };
}

function stripTurnReasoningForClearCheck(rawText) {
    let text = String(rawText ?? '');
    text = text.replace(/<\|channel>thought[\s\S]*?(?:<channel\|>|$)/g, '');
    text = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
    text = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '');
    return text.replace(/\r\n/g, '\n').trim();
}

function isSkippableTurnForClear(chatMessages, targetMesId = null, targetSwipeId = null) {
    if (!Array.isArray(chatMessages)) return false;
    const resolvedMesId = targetMesId !== null && targetMesId !== undefined
        ? targetMesId
        : chatMessages.length - 1;
    if (resolvedMesId < 0 || resolvedMesId >= chatMessages.length) {
        return true;
    }
    const targetMsg = chatMessages[resolvedMesId];
    if (!targetMsg || typeof targetMsg !== 'object' || targetMsg.is_system === true) {
        return true;
    }
    const msgActiveSwipeId = Number.isInteger(targetMsg.swipe_id) && targetMsg.swipe_id >= 0
        ? targetMsg.swipe_id
        : 0;
    const resolvedSwipeId = targetSwipeId !== null && targetSwipeId !== undefined
        ? targetSwipeId
        : msgActiveSwipeId;
    const requestsDifferentSwipe = targetSwipeId !== null && targetSwipeId !== undefined && resolvedSwipeId !== msgActiveSwipeId;
    const hasTargetSwipeEntry = Array.isArray(targetMsg.swipes)
        && typeof targetMsg.swipes[resolvedSwipeId] === 'string';
    if (requestsDifferentSwipe && !hasTargetSwipeEntry) {
        return true;
    }
    const rawTargetText = requestsDifferentSwipe
        ? targetMsg.swipes[resolvedSwipeId]
        : (typeof targetMsg.mes === 'string'
            ? targetMsg.mes
            : (hasTargetSwipeEntry ? targetMsg.swipes[resolvedSwipeId] : ''));
    const cleaned = stripTurnReasoningForClearCheck(rawTargetText);
    return !cleaned || !/[\p{L}\p{N}]/u.test(cleaned);
}

function extractSingleTargetMessageHash(messageHashes, targetMesId) {
    if (
        !Array.isArray(messageHashes)
        || !Number.isInteger(targetMesId)
        || targetMesId < 0
        || targetMesId >= messageHashes.length
    ) {
        return undefined;
    }
    const clean = String(messageHashes[targetMesId] ?? '').trim();
    return clean || undefined;
}

function seedMissingBranchMessagesOnly(ledger, branchId, messageHashes) {
    if (!Array.isArray(messageHashes) || messageHashes.length === 0) return;
    if (!ledger || typeof ledger.syncBranchState !== 'function') return;
    const timeline = typeof ledger.resolveTimeline === 'function'
        ? ledger.resolveTimeline(branchId)
        : null;
    if (!timeline || !timeline.exists || timeline.headMesId < 0) return;
    const current = typeof ledger._getEffectiveBranchMessagesMap === 'function'
        ? ledger._getEffectiveBranchMessagesMap(branchId)
        : new Map();
    const maxIdx = Math.min(messageHashes.length - 1, timeline.headMesId);
    if (maxIdx < 0) return;
    let hasMissing = false;
    const missingOnly = new Array(maxIdx + 1).fill('');
    for (let i = 0; i <= maxIdx; i++) {
        const incoming = String(messageHashes[i] ?? '').trim();
        if (!incoming) continue;
        const existing = String(current.get(i) ?? '').trim();
        if (!existing) {
            missingOnly[i] = incoming;
            hasMissing = true;
        }
    }
    if (!hasMissing) return;
    ledger.syncBranchState({
        branchId,
        messageHashes: missingOnly,
        pruneBeyondHead: false,
        swipeOnly: true,
    });
}

function syncTargetAndMissingBranchMessages(ledger, branchId, messageHashes, targetMesId) {
    if (!Array.isArray(messageHashes) || messageHashes.length === 0) return;
    if (!ledger || typeof ledger.syncBranchState !== 'function') return;
    const timeline = typeof ledger.resolveTimeline === 'function'
        ? ledger.resolveTimeline(branchId)
        : null;
    if (!timeline || !timeline.exists || timeline.headMesId < 0) return;
    const current = typeof ledger._getEffectiveBranchMessagesMap === 'function'
        ? ledger._getEffectiveBranchMessagesMap(branchId)
        : new Map();
    const maxIdx = Math.min(messageHashes.length - 1, timeline.headMesId);
    if (maxIdx < 0) return;
    let hasUpdate = false;
    const sparseUpdates = new Array(maxIdx + 1).fill('');
    for (let i = 0; i <= maxIdx; i++) {
        const incoming = String(messageHashes[i] ?? '').trim();
        if (!incoming) continue;
        const existing = String(current.get(i) ?? '').trim();
        if (i === targetMesId) {
            if (existing !== incoming) {
                sparseUpdates[i] = incoming;
                hasUpdate = true;
            }
        } else if (!existing) {
            sparseUpdates[i] = incoming;
            hasUpdate = true;
        }
    }
    if (!hasUpdate) return;
    ledger.syncBranchState({
        branchId,
        messageHashes: sparseUpdates,
        pruneBeyondHead: false,
        swipeOnly: true,
    });
}

function resolveReadOnlyParentFallback(ledger, resolved, parentBranchId) {
    if (parentBranchId && ledger.resolveTimeline(parentBranchId).exists) {
        return parentBranchId;
    }
    if (!resolved.mainChat || !ledger) return null;
    if (typeof ledger._findParentBranchByMainChat === 'function') {
        const parentRow = ledger._findParentBranchByMainChat(
            resolved.branchId,
            resolved.scopeKey || '',
            resolved.mainChat,
        );
        if (parentRow?.branch_id && parentRow.branch_id !== resolved.branchId) {
            return parentRow.branch_id;
        }
    } else if (ledger.db) {
        const rootRow = ledger.db.prepare(`
            SELECT branch_id FROM branches
             WHERE (chat_id = ? OR main_chat = ? OR branch_id = ?)
               AND parent_branch_id IS NULL
             ORDER BY created_at ASC
             LIMIT 1
        `).get(resolved.mainChat, resolved.mainChat, resolved.mainChat);
        if (rootRow?.branch_id && rootRow.branch_id !== resolved.branchId) {
            return rootRow.branch_id;
        }
    }
    return null;
}

function readPriorActiveEdgesReadOnly(ledger, resolved, {
    provisionalMesId,
    provisionalTick,
    parentBranchId = null,
    forkMesId = null,
    parsedActiveSwipes = null,
    messageHashes = null,
} = {}) {
    const timeline = ledger.resolveTimeline(resolved.branchId);
    if (provisionalMesId <= 0) {
        return { timeline, activeEdges: [], fallbackParentId: null, inheritedCap: -1 };
    }
    if (timeline.exists) {
        const activeEdges = ledger.getActiveEdges({
            branchId: resolved.branchId,
            headMesId: provisionalMesId - 1,
            currentTick: provisionalTick,
            ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
        }) || [];
        return { timeline, activeEdges, fallbackParentId: null, inheritedCap: -1 };
    }
    const fallbackParentId = resolveReadOnlyParentFallback(ledger, resolved, parentBranchId);
    if (!fallbackParentId) {
        return { timeline, activeEdges: [], fallbackParentId: null, inheritedCap: -1 };
    }
    let effectiveFork = forkMesId;
    if (
        effectiveFork === null
        && Array.isArray(messageHashes)
        && typeof ledger._inferForkMesIdFromHashes === 'function'
    ) {
        effectiveFork = ledger._inferForkMesIdFromHashes(fallbackParentId, messageHashes);
    }
    const inheritedCap = effectiveFork !== null && effectiveFork >= 0
        ? Math.min(provisionalMesId - 1, effectiveFork)
        : provisionalMesId - 1;
    const activeEdges = inheritedCap >= 0
        ? (ledger.getActiveEdges({
            branchId: fallbackParentId,
            headMesId: inheritedCap,
            currentTick: provisionalTick,
            ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
        }) || [])
        : [];
    return { timeline, activeEdges, fallbackParentId, inheritedCap };
}

function ensureLedgerBranchMessagesSynced(ledger, branchId, messageHashes) {
    if (!Array.isArray(messageHashes) || messageHashes.length === 0) return;
    if (!ledger || typeof ledger.syncBranchState !== 'function') return;
    if (typeof ledger._getEffectiveBranchMessagesMap === 'function') {
        const timeline = typeof ledger.resolveTimeline === 'function'
            ? ledger.resolveTimeline(branchId)
            : null;
        const current = ledger._getEffectiveBranchMessagesMap(branchId);
        let matches = !timeline || !timeline.exists || timeline.headMesId >= messageHashes.length - 1;
        if (matches) {
            for (let i = 0; i < messageHashes.length; i++) {
                const h = String(messageHashes[i] ?? '').trim();
                if (!h) continue;
                if (current.get(i) !== h) {
                    matches = false;
                    break;
                }
            }
        }
        if (matches) return;
        const nextHead = timeline && timeline.exists
            ? Math.max(timeline.headMesId, messageHashes.length - 1)
            : messageHashes.length - 1;
        ledger.syncBranchState({
            branchId,
            headMesId: nextHead,
            messageHashes,
            pruneBeyondHead: false,
            swipeOnly: false,
        });
        return;
    }
    ledger.syncBranchState({
        branchId,
        messageHashes,
        pruneBeyondHead: false,
        swipeOnly: false,
    });
}

function createRequestAbortController(req, res) {
    const ctrl = new AbortController();
    const onClose = () => {
        if (!res?.writableEnded && !ctrl.signal.aborted) {
            ctrl.abort(new Error('Client disconnected before response completed.'));
        }
    };
    if (
        req?.aborted === true
        || req?.destroyed === true
        || res?.destroyed === true
        || (res?.closed === true && !res?.writableEnded)
    ) {
        onClose();
    }
    if (res && typeof res.on === 'function') {
        res.on('close', onClose);
    }
    if (req && typeof req.on === 'function') {
        req.on('aborted', onClose);
    }
    const cleanup = () => {
        if (res && typeof res.off === 'function') {
            res.off('close', onClose);
        } else if (res && typeof res.removeListener === 'function') {
            res.removeListener('close', onClose);
        }
        if (req && typeof req.off === 'function') {
            req.off('aborted', onClose);
        } else if (req && typeof req.removeListener === 'function') {
            req.removeListener('aborted', onClose);
        }
    };
    return { ctrl, signal: ctrl.signal, cleanup };
}

async function withSingleResourceLock(key, fn) {
    const prev = resourceLocks.get(key) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    resourceLocks.set(key, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (resourceLocks.get(key) === chained) {
            resourceLocks.delete(key);
        }
    }
}

async function withResourceLocks(keys, fn) {
    const uniqueSorted = [...new Set((Array.isArray(keys) ? keys : []).filter(Boolean))].sort();
    if (uniqueSorted.length === 0) {
        return fn();
    }
    const acquireAt = idx => {
        if (idx >= uniqueSorted.length) {
            return fn();
        }
        return withSingleResourceLock(uniqueSorted[idx], () => acquireAt(idx + 1));
    };
    return acquireAt(0);
}

function buildCausalChainsMap(authorizedEdges, targetEdgeIds, { maxDepth = 6, escapeMacros = false } = {}) {
    const fmt = escapeMacros ? val => escapeStMacros(val ?? '') : val => String(val ?? '');
    const delegated = buildCausalChainsMapCore(authorizedEdges, targetEdgeIds, {
        maxDepth,
        escapeMacros,
    });
    if (delegated && typeof delegated === 'object' && Array.isArray(authorizedEdges) && authorizedEdges.length > 0) {
        const edgeById = new Map();
        for (const edge of authorizedEdges) {
            if (!edge || typeof edge !== 'object') continue;
            const id = String(edge.edgeId ?? edge.edge_id ?? '').trim();
            if (id) edgeById.set(id, edge);
        }
        for (const entry of Object.values(delegated)) {
            if (!entry || !Array.isArray(entry.chain)) continue;
            entry.chain = entry.chain.map(item => {
                const src = edgeById.get(item?.edgeId);
                if (!src) return item;
                const fb = Boolean(src.isFalseBelief);
                return {
                    ...item,
                    eventTimeLabel: fb ? '' : fmt(item.eventTimeLabel ?? src.eventTimeLabel ?? src.event_time_label ?? ''),
                    timeEpoch: (fb && src.visibility !== 'public') ? 0 : (item.timeEpoch ?? src.timeEpoch ?? src.time_epoch ?? 0),
                    storyDay: (fb && src.visibility !== 'public') ? 0 : (item.storyDay ?? src.storyDay ?? src.story_day ?? 0),
                    eventDay: fb ? null : (item.eventDay !== undefined ? item.eventDay : (src.eventDay ?? src.event_day ?? null)),
                };
            });
        }
    }
    return delegated;
}

function buildEpistemicSafeCausalPool(queryResult) {
    const byId = new Map();
    const addSanitized = edge => {
        if (!edge || typeof edge !== 'object' || !edge.edgeId) return;
        if (byId.has(edge.edgeId)) return;
        // Never allow false_belief views of non-public edges into causal chain topology!
        if (edge.isFalseBelief && edge.visibility !== 'public') return;
        byId.set(edge.edgeId, edge);
    };
    for (const hit of (queryResult?.hits ?? [])) addSanitized(hit);
    for (const thread of (queryResult?.openThreads ?? [])) addSanitized(thread);
    return [...byId.values()];
}

function buildEmptyEpisodicQueryResult(branchId, { headMesId = -1, currentTick = 0 } = {}) {
    return {
        injectedPrompt: '',
        hits: [],
        openThreads: [],
        causalChains: {},
        tokenEstimate: 0,
        latencyMs: 0,
        gatedOut: true,
        telemetry: {
            branchId,
            headMesId: headMesId !== null && headMesId !== undefined ? headMesId : -1,
            currentTick: currentTick !== null && currentTick !== undefined ? currentTick : 0,
            narrativeClock: { timeEpoch: 0, storyDay: 0 },
            activeEdgeCount: 0,
            supersededCount: 0,
            openThreadCount: 0,
            falseBeliefCount: 0,
            filteredSecretCount: 0,
        },
    };
}

async function resolveLedgerPaths(req, rawCtx = {}, { createDir = true } = {}) {
    assertEpisodicRuntimeSupported();
    if (!rawCtx || typeof rawCtx !== 'object' || Array.isArray(rawCtx)) {
        const err = new Error('Episodic lineage context must be an object.');
        err.statusCode = 400;
        throw err;
    }
    const scopeKey = parseOptionalNullableString(rawCtx.scopeKey, 'scopeKey').trim();
    if (scopeKey && (/[\x00-\x1f\x7f]/.test(scopeKey) || scopeKey.length > 256)) {
        const err = new Error('Invalid scopeKey: control characters are not allowed and max length is 256.');
        err.statusCode = 400;
        throw err;
    }
    const mainChat = parseOptionalNullableString(rawCtx.mainChat, 'mainChat').trim();
    const chatId = parseOptionalNullableString(rawCtx.chatId, 'chatId').trim();
    const chatIntegrity = parseOptionalNullableString(rawCtx.chatIntegrity, 'chatIntegrity').trim();
    const chatName = parseOptionalNullableString(rawCtx.chatName, 'chatName').trim();
    const explicitBranchId = parseOptionalNullableString(rawCtx.branchId, 'branchId').trim();
    if (explicitBranchId && (/[\x00-\x1f\x7f]/.test(explicitBranchId) || explicitBranchId.length > 128)) {
        const err = new Error('Invalid branchId: control characters are not allowed and max length is 128.');
        err.statusCode = 400;
        throw err;
    }

    await ensureLegacyStorageMigrated(req, { indexes: false, episodic: true });
    const episodicRoot = getUserEpisodicRoot(req);
    if (createDir) {
        await mkdir(episodicRoot, { recursive: true });
    }
    const ledgerKey = deriveChatLedgerKey({ scopeKey, mainChat, chatId, chatIntegrity });
    const branchId = explicitBranchId || deriveBranchId({ chatIntegrity, chatId });
    const dbPath = await assertPathUnderRoot(episodicRoot, path.join(episodicRoot, `${ledgerKey}.sqlite`));
    return {
        ledgerKey,
        branchId,
        dbPath,
        scopeKey,
        mainChat,
        chatId,
        chatIntegrity,
        chatName,
    };
}

async function statRegularFileOrNull(filePath) {
    try {
        const st = await stat(filePath);
        return st.isFile() ? st : null;
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return null;
        }
        throw err;
    }
}

function isLedgerEntryInodeCurrent(entry, st) {
    return Boolean(
        entry
        && st
        && entry.dev === st.dev
        && entry.ino === st.ino,
    );
}

function evictIdleLedgersIfNeeded(excludeCacheKey = '') {
    if (openLedgers.size <= MAX_OPEN_LEDGERS) return;
    const idleCandidates = [];
    for (const [key, entry] of openLedgers.entries()) {
        if (key === excludeCacheKey) continue;
        if (entry.inFlight === 0 && !ledgerOpenLocks.has(key) && !pendingLedgerOpens.has(key)) {
            idleCandidates.push([key, entry]);
        }
    }
    idleCandidates.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [key, entry] of idleCandidates) {
        if (openLedgers.size <= MAX_OPEN_LEDGERS) break;
        openLedgers.delete(key);
        clearBranchPruneEpochsForDb(key);
        try {
            entry.ledger.close();
        } catch {
            // Ignore close errors during LRU eviction.
        }
    }
}

function acquireLedgerEntryLease(entry) {
    entry.lastUsedAt = ++ledgerLruSeq;
    const baseRelease = acquireEntryLease(entry);
    return () => {
        baseRelease();
        if (openLedgers.size > MAX_OPEN_LEDGERS) {
            evictIdleLedgersIfNeeded();
        }
    };
}

async function withLedgerOpenLock(dbPath, fn) {
    const prev = ledgerOpenLocks.get(dbPath) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    ledgerOpenLocks.set(dbPath, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (ledgerOpenLocks.get(dbPath) === chained) {
            ledgerOpenLocks.delete(dbPath);
        }
    }
}

async function drainAndCloseLedgerEntry(entry) {
    if (!entry) return;
    await waitForEntryDrain(entry);
    try {
        entry.ledger.close();
    } catch {
        // Ignore shutdown errors.
    }
}

async function acquireLedger(req, rawCtx = {}, { createDir = true, requireExisting = false, readOnly = false } = {}) {
    const resolved = await resolveLedgerPaths(req, rawCtx, { createDir: createDir && !requireExisting && !readOnly });
    const cacheKey = resolved.dbPath;
    const initialStat = await statRegularFileOrNull(cacheKey);

    if (!ledgerOpenLocks.has(cacheKey) && openLedgers.has(cacheKey)) {
        const entry = openLedgers.get(cacheKey);
        if (isLedgerEntryInodeCurrent(entry, initialStat)) {
            return { ledger: entry.ledger, resolved, release: acquireLedgerEntryLease(entry) };
        }
    } else if ((requireExisting || readOnly) && !openLedgers.has(cacheKey) && !initialStat) {
        return { missing: true, resolved };
    }

    return withLedgerOpenLock(cacheKey, async () => {
        const pendingExisting = pendingLedgerOpens.get(cacheKey);
        if (pendingExisting) {
            await pendingExisting.catch(() => null);
        }

        let currentStat = await statRegularFileOrNull(cacheKey);
        const existing = openLedgers.get(cacheKey);
        if (existing) {
            if (isLedgerEntryInodeCurrent(existing, currentStat)) {
                return { ledger: existing.ledger, resolved, release: acquireLedgerEntryLease(existing) };
            }
            openLedgers.delete(cacheKey);
            clearBranchPruneEpochsForDb(cacheKey);
            await drainAndCloseLedgerEntry(existing);
            currentStat = await statRegularFileOrNull(cacheKey);
        }

        if ((requireExisting || readOnly) && !currentStat) {
            return { missing: true, resolved };
        }

        if (readOnly) {
            const roLedger = new EpisodicLedger({ dbPath: resolved.dbPath, readOnly: true });
            try {
                await roLedger.open({ readOnly: true });
            } catch (err) {
                try {
                    roLedger.close();
                } catch {
                    // Ignore close errors after failed read-only open.
                }
                if (err?.code === 'ENOENT') {
                    return { missing: true, resolved };
                }
                throw err;
            }
            let released = false;
            return {
                ledger: roLedger,
                resolved,
                release: () => {
                    if (released) return;
                    released = true;
                    try {
                        roLedger.close();
                    } catch {
                        // Ignore close errors on ephemeral read-only handle.
                    }
                },
            };
        }

        let pending = pendingLedgerOpens.get(cacheKey);
        if (!pending) {
            pending = (async () => {
                if (createDir && !requireExisting) {
                    await mkdir(path.dirname(resolved.dbPath), { recursive: true });
                }
                const created = new EpisodicLedger({ dbPath: resolved.dbPath });
                try {
                    await created.open();
                    const openedStat = await stat(resolved.dbPath);
                    const entry = {
                        ledger: created,
                        dbPath: resolved.dbPath,
                        ledgerKey: resolved.ledgerKey,
                        dev: openedStat.dev,
                        ino: openedStat.ino,
                        inFlight: 0,
                        lastUsedAt: ++ledgerLruSeq,
                        drainWaiters: [],
                    };
                    openLedgers.set(cacheKey, entry);
                    evictIdleLedgersIfNeeded(cacheKey);
                    return entry;
                } catch (err) {
                    try {
                        created.close();
                    } catch {
                        // Ignore close errors after failed open.
                    }
                    throw err;
                }
            })().finally(() => {
                if (pendingLedgerOpens.get(cacheKey) === pending) {
                    pendingLedgerOpens.delete(cacheKey);
                }
            });
            pendingLedgerOpens.set(cacheKey, pending);
        }
        const entry = await pending;
        const release = acquireLedgerEntryLease(entry);
        evictIdleLedgersIfNeeded(cacheKey);
        return { ledger: entry.ledger, resolved, release };
    });
}

async function withLedger(req, rawCtx, fn) {
    const lease = await acquireLedger(req, rawCtx, { createDir: true, requireExisting: false });
    try {
        return await fn(lease);
    } finally {
        lease.release();
    }
}

async function withExistingLedger(req, rawCtx, fn, onMissing = () => null, { readOnly = false } = {}) {
    const resolved = await resolveLedgerPaths(req, rawCtx, { createDir: false });
    if (!openLedgers.has(resolved.dbPath) && !(await statRegularFileOrNull(resolved.dbPath))) {
        return onMissing(resolved);
    }
    const lease = await acquireLedger(req, rawCtx, { createDir: false, requireExisting: true, readOnly });
    if (lease.missing) {
        return onMissing(lease.resolved);
    }
    try {
        return await fn(lease);
    } finally {
        lease.release();
    }
}

function syncBranchStateFromBody(ledger, resolved, raw = {}, { allowPrune = false } = {}) {
    if (raw?.pruneBeyondHead !== undefined && typeof raw.pruneBeyondHead !== 'boolean') {
        const err = new Error('pruneBeyondHead must be a boolean when provided.');
        err.statusCode = 400;
        throw err;
    }
    if (raw?.swipeOnly !== undefined && typeof raw.swipeOnly !== 'boolean') {
        const err = new Error('swipeOnly must be a boolean when provided.');
        err.statusCode = 400;
        throw err;
    }
    const parentBranchIdRaw = raw?.parentBranchId;
    const parentBranchId = parentBranchIdRaw === undefined || parentBranchIdRaw === null || parentBranchIdRaw === ''
        ? null
        : parseOptionalNullableString(parentBranchIdRaw, 'parentBranchId').trim() || null;
    const forkMesId = parseOptionalIntArg(raw?.forkMesId, 'forkMesId', { min: -1 });
    const headMesId = parseOptionalIntArg(raw?.headMesId, 'headMesId', { min: -1 });
    const currentTick = parseOptionalIntArg(raw?.currentTick, 'currentTick', { min: 0 });
    const activeSwipes = parseOptionalActiveSwipes(raw?.activeSwipes, 'activeSwipes');
    const messageHashes = parseOptionalMessageHashes(raw?.messageHashes, 'messageHashes');
    const pruneBeyondHead = allowPrune && raw?.pruneBeyondHead === true;
    const swipeOnly = raw?.swipeOnly === true;

    try {
        const priorTimeline = ledger.resolveTimeline(resolved.branchId);
        const priorHashesMap = (pruneBeyondHead && priorTimeline?.exists && typeof ledger._getEffectiveBranchMessagesMap === 'function')
            ? new Map(ledger._getEffectiveBranchMessagesMap(resolved.branchId))
            : null;
        const result = ledger.syncBranchState({
            branchId: resolved.branchId,
            scopeKey: resolved.scopeKey,
            mainChat: resolved.mainChat,
            chatId: resolved.chatId,
            chatName: resolved.chatName,
            parentBranchId,
            forkMesId,
            headMesId,
            currentTick,
            activeSwipes,
            messageHashes,
            pruneBeyondHead,
            swipeOnly,
        });
        if (!pruneBeyondHead && messageHashes !== null) {
            ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
        }
        if (pruneBeyondHead || result?.splicedRange !== null) {
            let minInvalidatedMesId = Number.isInteger(result?.headMesId)
                ? Math.max(0, result.headMesId + 1)
                : 0;
            if (result?.splicedRange && Number.isInteger(result.splicedRange.startMesId)) {
                let spliceStart = Math.max(0, result.splicedRange.startMesId);
                const delCount = Number.isInteger(result.splicedRange.deleteCount) && result.splicedRange.deleteCount > 0
                    ? result.splicedRange.deleteCount
                    : 1;
                while (
                    spliceStart > 0
                    && priorHashesMap?.get(spliceStart - 1)
                    && priorHashesMap.get(spliceStart - 1) === priorHashesMap.get(spliceStart - 1 + delCount)
                ) {
                    spliceStart -= 1;
                }
                minInvalidatedMesId = Math.min(minInvalidatedMesId, spliceStart);
            } else if (priorHashesMap && priorHashesMap.size > 0) {
                while (
                    minInvalidatedMesId > 0
                    && priorHashesMap.get(minInvalidatedMesId - 1)
                    && priorHashesMap.get(minInvalidatedMesId - 1) === priorHashesMap.get(minInvalidatedMesId)
                ) {
                    minInvalidatedMesId -= 1;
                }
            }
            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, minInvalidatedMesId);
        } else if (priorTimeline?.exists) {
            const afterTimeline = ledger.resolveTimeline(resolved.branchId);
            if (
                haveEffectiveSwipesChanged(priorTimeline.effectiveSwipes, afterTimeline.effectiveSwipes)
                || (headMesId !== null && afterTimeline.headMesId < priorTimeline.headMesId)
            ) {
                bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
            }
        }
        return result;
    } catch (err) {
        if (!Number.isInteger(err?.statusCode)) {
            err.statusCode = 400;
        }
        throw err;
    }
}

/**
 * Syncs branch lineage/swipes/head metadata BEFORE turn extraction or consolidation writes
 * without prematurely overwriting `branch_messages` on an already-existing branch before
 * `recordTurnDelta` runs Copy-on-Write (`_copyOnWriteForkedChildrenTx`) for forked children.
 * On a brand-new branch (`!branchExists`), `messageHashes` IS included so `_inferForkMesIdFromHashes`
 * can infer the exact fork point from parent `branch_messages`.
 */
function syncPreWriteBranchMetadata(ledger, resolved, body = {}) {
    const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
    if (branchExists) {
        if (
            body.headMesId !== undefined
            || body.activeSwipes !== undefined
            || body.parentBranchId !== undefined
            || body.forkMesId !== undefined
        ) {
            syncBranchStateFromBody(
                ledger,
                resolved,
                { ...body, messageHashes: undefined },
                { allowPrune: false },
            );
        }
        return;
    }
    if (
        body.headMesId !== undefined
        || body.activeSwipes !== undefined
        || body.parentBranchId !== undefined
        || body.forkMesId !== undefined
        || body.messageHashes !== undefined
        || Boolean(resolved.mainChat)
    ) {
        syncBranchStateFromBody(ledger, resolved, body, { allowPrune: false });
    }
}

/**
 * Non-transitive cross-tier identity resolution using Track R1's strict 4-tier precedence
 * `ObsidianVaultIndex.prototype.resolveCanonicalIdentitySql(seed)`:
 *   Pass 1: Single-hop `resolveCanonicalIdentitySql(seed)` on each vault for every direct seed.
 *   Pass 2: Propagates ONLY canonical `title_key`/`page_id` from unambiguous single-page matches
 *           to OTHER vault tiers (never re-querying raw or shared aliases back into the same vault).
 */
function lookupPageTitleKey(idx, pageId) {
    if (!idx?.db || !pageId) return '';
    try {
        return String(idx.db.prepare('SELECT title_key FROM pages WHERE page_id = ?').get(pageId)?.title_key ?? '').trim();
    } catch {
        return '';
    }
}

function hasConflictingClaimAcrossIndexes(indexes, canonicalTitleKeys, candidateKey) {
    if (!candidateKey || canonicalTitleKeys.has(candidateKey)) return false;
    for (const idx of indexes) {
        if (!idx?.db) continue;
        try {
            const rows = idx.db.prepare(`
                SELECT DISTINCT p.title_key
                FROM pages p
                LEFT JOIN page_aliases pa ON pa.page_id = p.page_id
                WHERE p.page_id = ?
                   OR LOWER(p.rel_path) = ?
                   OR p.title_key = ?
                   OR pa.alias_key = ?
            `).all(candidateKey, candidateKey, candidateKey, candidateKey);
            for (const row of rows) {
                const tk = String(row?.title_key ?? '').trim();
                if (tk && !canonicalTitleKeys.has(tk)) {
                    return true;
                }
            }
        } catch {
            // Ignore lookup errors on non-standard mock indexes.
        }
    }
    return false;
}

function resolveIdentityKeysAcrossIndexes(indexes, seedNames = []) {
    const validIndexes = (Array.isArray(indexes) ? indexes : []).filter(idx => idx && !idx._closed && idx.db);
    const seedKeys = new Set();
    const resolved = new Set();
    const cleanSeeds = [];
    const seenSeedKeys = new Set();
    for (const raw of seedNames) {
        const clean = String(raw ?? '').trim();
        const key = normalizeLookupKey(clean);
        if (!clean || !key) continue;
        seedKeys.add(key);
        resolved.add(key);
        if (!seenSeedKeys.has(key)) {
            seenSeedKeys.add(key);
            cleanSeeds.push(clean);
        }
    }
    if (validIndexes.length === 0 || cleanSeeds.length === 0) {
        return resolved;
    }

    const canonicalTitleKeys = new Set();
    // Pass 1: Strict 4-tier single-hop resolution per index.
    const crossTierBridges = [];
    const candidateDerivedKeys = new Set();
    for (let i = 0; i < validIndexes.length; i++) {
        const idx = validIndexes[i];
        for (const seed of cleanSeeds) {
            const { keys, canonicalBridgeKeys, matchedPageIds } = idx.resolveCanonicalIdentitySql(seed);
            const sourceTitleKey = Array.isArray(matchedPageIds) && matchedPageIds.length === 1
                ? lookupPageTitleKey(idx, matchedPageIds[0])
                : '';
            if (sourceTitleKey) {
                canonicalTitleKeys.add(sourceTitleKey);
                resolved.add(sourceTitleKey);
            }
            for (const k of keys) {
                if (k) candidateDerivedKeys.add(k);
            }
            for (const bridgeKey of canonicalBridgeKeys) {
                if (bridgeKey) {
                    crossTierBridges.push({ sourceIdx: i, key: bridgeKey, sourceTitleKey });
                }
            }
        }
    }

    // Pass 2: Cross-tier canonical bridge strictly to OTHER vaults, rejecting bridges where
    // source and target pages have disagreeing non-empty `title_key`s (H1 cross-tier page_id guard).
    if (validIndexes.length > 1 && crossTierBridges.length > 0) {
        const seenBridge = new Set();
        for (const { sourceIdx, key, sourceTitleKey } of crossTierBridges) {
            for (let j = 0; j < validIndexes.length; j++) {
                if (j === sourceIdx) continue;
                const dedupe = `${j}::${key}::${sourceTitleKey}`;
                if (seenBridge.has(dedupe)) continue;
                seenBridge.add(dedupe);
                const bridged = validIndexes[j].resolveCanonicalIdentitySql(key);
                const targetTitleKey = Array.isArray(bridged.matchedPageIds) && bridged.matchedPageIds.length === 1
                    ? lookupPageTitleKey(validIndexes[j], bridged.matchedPageIds[0])
                    : '';
                if (sourceTitleKey && targetTitleKey && sourceTitleKey !== targetTitleKey) {
                    continue;
                }
                if (targetTitleKey) {
                    canonicalTitleKeys.add(targetTitleKey);
                    resolved.add(targetTitleKey);
                }
                for (const discovered of bridged.keys) {
                    if (discovered) candidateDerivedKeys.add(discovered);
                }
            }
        }
    }

    for (const k of candidateDerivedKeys) {
        if (seedKeys.has(k) || canonicalTitleKeys.has(k)) {
            resolved.add(k);
            continue;
        }
        if (validIndexes.length > 1 && canonicalTitleKeys.size > 0
            && hasConflictingClaimAcrossIndexes(validIndexes, canonicalTitleKeys, k)) {
            continue;
        }
        resolved.add(k);
    }

    return resolved;
}

function clampMergedPromptToTokenBudget(staticPrompt, episodicPrompt, maxTokens) {
    const joined = [staticPrompt, episodicPrompt].filter(Boolean).join('\n\n');
    if (!joined || estimateTokens(joined) <= maxTokens) {
        return joined;
    }
    if (staticPrompt && episodicPrompt && estimateTokens(episodicPrompt) < maxTokens) {
        const codePoints = Array.from(staticPrompt);
        let lo = 0;
        let hi = codePoints.length;
        let bestStatic = '';
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const candStatic = mid < codePoints.length
                ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
                : codePoints.join('');
            const candMerged = candStatic ? `${candStatic}\n\n${episodicPrompt}` : episodicPrompt;
            if (estimateTokens(candMerged) <= maxTokens) {
                bestStatic = candStatic;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        const trimmedMerged = bestStatic ? `${bestStatic}\n\n${episodicPrompt}` : episodicPrompt;
        if (estimateTokens(trimmedMerged) <= maxTokens) {
            return trimmedMerged;
        }
    }
    const allChars = Array.from(joined);
    let lo = 0;
    let hi = allChars.length;
    let best = '';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const slice = allChars.slice(0, mid).join('');
        if (estimateTokens(slice) <= maxTokens) {
            best = slice;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

async function resolveVaultPaths(req, rawVaultId = 'default', externalPath = '') {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const indexRoot = getUserIndexRoot(req);
    if (!isEphemeralDbDriver) {
        await mkdir(indexRoot, { recursive: true });
    }

    if (externalPath && String(externalPath).trim()) {
        if (!RUNTIME_CAPABILITIES.externalVaultPaths) {
            const err = new Error('External vault paths are not supported in browser/NimoFramework mode.');
            err.statusCode = 403;
            throw err;
        }
        if (!(await isAdminAuthorized(req))) {
            const err = new Error('Admin privileges are required to access external vault directories.');
            err.statusCode = 403;
            throw err;
        }

        const rawAllowed = getAllowedExternalDirsRaw();
        const allowedRoots = rawAllowed.split(path.delimiter).map(s => s.trim()).filter(Boolean);
        if (allowedRoots.length === 0) {
            const err = new Error('External vault paths are disabled unless RAVENVAULT_EXTERNAL_DIRS is set.');
            err.statusCode = 403;
            throw err;
        }

        let verifiedDir = null;
        for (const allowedRoot of allowedRoots) {
            try {
                verifiedDir = await assertPathUnderRoot(allowedRoot, externalPath, { allowEqual: true });
                break;
            } catch {
                // Check next allowed root.
            }
        }
        if (!verifiedDir) {
            const err = new Error('External vault path is not inside RAVENVAULT_EXTERNAL_DIRS.');
            err.statusCode = 403;
            throw err;
        }

        let extStat;
        try {
            extStat = await lstat(verifiedDir);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                const notFound = new Error('External vault directory does not exist.');
                notFound.statusCode = 404;
                throw notFound;
            }
            throw err;
        }
        if (!extStat.isDirectory()) {
            const notDir = new Error('External vault path must be an existing directory.');
            notDir.statusCode = 400;
            throw notDir;
        }
        const realVerifiedDir = await realpath(verifiedDir);

        const extHash = createHash('sha256').update(realVerifiedDir).digest('hex').slice(0, 16);
        return {
            vaultId: `ext_${extHash}`,
            vaultDir: realVerifiedDir,
            dbPath: path.join(indexRoot, `ext_${extHash}.sqlite`),
            isExternal: true,
        };
    }

    if (rawVaultId !== undefined && rawVaultId !== null && typeof rawVaultId !== 'string') {
        const err = new Error('Invalid vaultId: must be a string.');
        err.statusCode = 400;
        throw err;
    }
    const vaultId = String(rawVaultId || 'default').trim();
    if (!SAFE_VAULT_ID_RE.test(vaultId)) {
        const err = new Error(`Invalid vaultId '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
        err.statusCode = 400;
        throw err;
    }

    const vaultsRoot = getUserVaultsRoot(req);
    await mkdir(vaultsRoot, { recursive: true });
    const rawVaultDir = path.join(vaultsRoot, vaultId);
    let rawVaultStat = null;
    try {
        rawVaultStat = await lstat(rawVaultDir);
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    if (rawVaultStat && (rawVaultStat.isSymbolicLink() || !rawVaultStat.isDirectory())) {
        const err = new Error(`Refusing symbolic link or non-directory vault '${vaultId}'.`);
        err.statusCode = 400;
        throw err;
    }
    const vaultDir = await assertPathUnderRoot(vaultsRoot, rawVaultDir);
    const dbPath = await assertPathUnderRoot(indexRoot, path.join(indexRoot, `${vaultId}.sqlite`));
    return { vaultId, vaultDir, dbPath, isExternal: false };
}

async function withDbOpenLock(dbPath, fn) {
    const prev = dbOpenLocks.get(dbPath) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    dbOpenLocks.set(dbPath, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (dbOpenLocks.get(dbPath) === chained) {
            dbOpenLocks.delete(dbPath);
        }
    }
}

async function withDbOpenLocks(dbPaths, fn) {
    const uniqueSorted = [...new Set((Array.isArray(dbPaths) ? dbPaths : []).filter(Boolean))].sort();
    if (uniqueSorted.length === 0) {
        return fn();
    }
    const acquireAt = idx => {
        if (idx >= uniqueSorted.length) {
            return fn();
        }
        return withDbOpenLock(uniqueSorted[idx], () => acquireAt(idx + 1));
    };
    return acquireAt(0);
}

async function evictOpenIndexesForDbPaths(dbPaths) {
    const targets = [...new Set((Array.isArray(dbPaths) ? dbPaths : []).filter(Boolean))];
    if (targets.length === 0) return;

    const matchingPending = [];
    for (const [key, promise] of pendingOpens.entries()) {
        if (targets.some(dbPath => key.startsWith(`${dbPath}::`))) {
            matchingPending.push(promise.catch(() => null));
        }
    }
    if (matchingPending.length > 0) {
        await Promise.allSettled(matchingPending);
    }

    const toEvict = [];
    for (const [key, entry] of openIndexes.entries()) {
        if (targets.some(dbPath => entry.idx.dbPath === dbPath || key.startsWith(`${dbPath}::`))) {
            openIndexes.delete(key);
            toEvict.push(entry);
        }
    }
    if (toEvict.length > 0) {
        await Promise.all(toEvict.map(drainAndCloseEntry));
    }
}

function acquireEntryLease(entry) {
    entry.inFlight += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        if (entry.inFlight === 0 && entry.drainWaiters.length > 0) {
            const waiters = entry.drainWaiters.splice(0);
            for (const resolve of waiters) {
                resolve();
            }
        }
    };
}

async function waitForEntryDrain(entry) {
    if (!entry || entry.inFlight <= 0) return;
    await new Promise(resolve => {
        entry.drainWaiters.push(resolve);
    });
}

async function drainAndCloseEntry(entry) {
    if (!entry) return;
    await waitForEntryDrain(entry);
    await Promise.resolve(entry.idx.close()).catch(() => {});
}

async function acquireVaultIndexWithResolved(req, resolved, emb, { requireEmbeddings = true } = {}) {
    const cacheKey = `${resolved.dbPath}::${emb.signature}`;

    if (!dbOpenLocks.has(resolved.dbPath) && openIndexes.has(cacheKey)) {
        const entry = openIndexes.get(cacheKey);
        return { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
    }

    return withDbOpenLock(resolved.dbPath, async () => {
        const existing = openIndexes.get(cacheKey);
        if (existing) {
            return { idx: existing.idx, resolved, release: acquireEntryLease(existing) };
        }

        const matchingPending = [];
        for (const [key, promise] of pendingOpens.entries()) {
            if (key.startsWith(`${resolved.dbPath}::`)) {
                matchingPending.push(promise.catch(() => null));
            }
        }
        if (matchingPending.length > 0) {
            await Promise.allSettled(matchingPending);
        }

        const toEvict = [];
        for (const [key, oldEntry] of openIndexes.entries()) {
            if (oldEntry.idx.dbPath === resolved.dbPath || key.startsWith(`${resolved.dbPath}::`)) {
                openIndexes.delete(key);
                toEvict.push(oldEntry);
            }
        }
        if (toEvict.length > 0) {
            await Promise.all(toEvict.map(drainAndCloseEntry));
        }

        let pending = pendingOpens.get(cacheKey);
        if (!pending) {
            pending = (async () => {
                const hostDirs = getDefaultHostDirs();
                const embedder = createVaultEmbedder({
                    mode: emb.mode,
                    model: emb.model,
                    apiBaseUrl: emb.apiBaseUrl,
                    apiKey: emb.apiKey,
                    cacheDir: process.env.ST_TRANSFORMERS_CACHE_DIR || null,
                    allowLexicalFallback: true,
                    hostDirs,
                });
                const embeddingCachePath = emb.mode === 'openai'
                    ? await getVaultEmbeddingCachePath(req, resolved.vaultId)
                    : null;
                const created = new ObsidianVaultIndex({
                    vaultDir: resolved.vaultDir,
                    dbPath: resolved.dbPath,
                    embedder,
                    candidateHostDirs: hostDirs,
                    createMissingVaultDir: !resolved.isExternal,
                    embeddingCachePath,
                });
                try {
                    await created.open();
                    await created.syncVault({ waitForEmbeddings: requireEmbeddings });
                    created.startWatcher();
                    const entry = {
                        idx: created,
                        resolved,
                        inFlight: 0,
                        drainWaiters: [],
                    };
                    openIndexes.set(cacheKey, entry);
                    return entry;
                } catch (err) {
                    await Promise.resolve(created.close()).catch(() => {});
                    throw err;
                }
            })().finally(() => {
                if (pendingOpens.get(cacheKey) === pending) {
                    pendingOpens.delete(cacheKey);
                }
            });
            pendingOpens.set(cacheKey, pending);
        }
        const entry = await pending;
        return { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
    });
}

async function acquireVaultIndex(req, {
    vaultId = 'default',
    externalPath = '',
    embedderMode = undefined,
    embedderModel = '',
    embedderApiUrl = '',
    embedderSecretKey = '',
    requireEmbeddings = !isEphemeralDbDriver,
} = {}) {
    const emb = await resolveEmbedderOptions(req, {
        embedderMode,
        embedderModel,
        embedderApiUrl,
        embedderSecretKey,
    });
    const resolved = await resolveVaultPaths(req, vaultId, externalPath);
    return acquireVaultIndexWithResolved(req, resolved, emb, { requireEmbeddings });
}

async function withVaultIndex(req, options, fn) {
    const lease = await acquireVaultIndex(req, options);
    try {
        return await fn(lease);
    } finally {
        lease.release();
    }
}

async function acquireExistingOrOpenVaultIndex(req, resolved, fallbackEmb, { requireEmbeddings = false } = {}) {
    if (!dbOpenLocks.has(resolved.dbPath)) {
        for (const entry of openIndexes.values()) {
            if (entry.idx.dbPath === resolved.dbPath && !entry.idx._closed) {
                return { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
            }
        }
    }
    let existingLease = null;
    await withDbOpenLock(resolved.dbPath, async () => {
        for (const entry of openIndexes.values()) {
            if (entry.idx.dbPath === resolved.dbPath && !entry.idx._closed) {
                existingLease = { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
                return;
            }
        }
    });
    if (existingLease) return existingLease;
    return acquireVaultIndexWithResolved(req, resolved, fallbackEmb, { requireEmbeddings });
}

async function resolveMutationResyncEmbedder(req, rawBody = {}) {
    const embPayload = extractEmbedderPayload(rawBody);
    const hasAnyExplicitEmb = (
        (embPayload.embedderMode !== undefined && embPayload.embedderMode !== null && String(embPayload.embedderMode).trim() !== '')
        || (embPayload.embedderModel !== undefined && embPayload.embedderModel !== null && String(embPayload.embedderModel).trim() !== '')
        || (embPayload.embedderApiUrl !== undefined && embPayload.embedderApiUrl !== null && String(embPayload.embedderApiUrl).trim() !== '')
        || (embPayload.embedderSecretKey !== undefined && embPayload.embedderSecretKey !== null && String(embPayload.embedderSecretKey).trim() !== '')
    );
    return resolveEmbedderOptions(req, hasAnyExplicitEmb ? embPayload : { embedderMode: 'lexical' });
}

async function resyncVaultAfterMutation(req, resolvedVault, validatedEmb) {
    const lease = await acquireExistingOrOpenVaultIndex(req, resolvedVault, validatedEmb, { requireEmbeddings: false });
    try {
        return await lease.idx.syncVault();
    } finally {
        lease.release();
    }
}

/**
 * Verifies a client-supplied `prepared` consolidation payload against an authoritative
 * server-side `prepareMemoryConsolidation(...)` derivation before touching disk or SQLite.
 * Preserves HTTP `409` on concurrent disk edits while rejecting tampered plans, visibility
 * downgrades, muted-note targets, fabricated bullets, or forged contradictions with `400`/`403`.
 */
async function verifyClientPreparedAgainstServer({
    clientPrepared,
    serverPrepared,
    vaultDir,
    branchId,
    serverDisabledRelPaths = [],
}) {
    if (
        clientPrepared.branchId !== undefined
        && clientPrepared.branchId !== null
        && String(clientPrepared.branchId).trim() !== branchId
    ) {
        const err = new Error('prepared.branchId does not match request branchId.');
        err.statusCode = 400;
        throw err;
    }

    if (!Array.isArray(clientPrepared.plans)) {
        const err = new Error('prepared.plans must be an array.');
        err.statusCode = 400;
        throw err;
    }

    const serverDisabledSet = new Set(serverDisabledRelPaths.map(normalizeMetaRelPath));
    const serverPlanByRel = new Map();
    for (const sPlan of (serverPrepared.plans || [])) {
        serverPlanByRel.set(normalizeMetaRelPath(sPlan.relPath), sPlan);
    }
    const serverSkippedSecretRels = new Set(
        (serverPrepared.skippedSecretMismatch || []).map(m => normalizeMetaRelPath(m.targetRelPath)),
    );

    const seenClientRels = new Set();
    for (const cPlan of clientPrepared.plans) {
        if (!cPlan || typeof cPlan !== 'object' || Array.isArray(cPlan)) {
            const err = new Error('Invalid entry in prepared.plans.');
            err.statusCode = 400;
            throw err;
        }
        if (typeof cPlan.relPath !== 'string' || !cPlan.relPath.trim()) {
            const err = new Error('prepared.plans entry is missing relPath.');
            err.statusCode = 400;
            throw err;
        }
        if (typeof cPlan.fileSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(cPlan.fileSha256)) {
            const err = new Error(`Invalid or missing fileSha256 on prepared plan for '${cPlan.relPath}'.`);
            err.statusCode = 400;
            throw err;
        }

        const { cleanRel, targetAbs } = await validateNotePath(vaultDir, cPlan.relPath, { mustExist: false });
        const rel = normalizeMetaRelPath(cleanRel);
        if (seenClientRels.has(rel)) {
            const err = new Error(`Duplicate relPath '${rel}' in prepared.plans.`);
            err.statusCode = 400;
            throw err;
        }
        seenClientRels.add(rel);

        if (serverDisabledSet.has(rel)) {
            const err = new Error(`Refusing to consolidate muted vault note '${rel}'.`);
            err.statusCode = 403;
            throw err;
        }

        const sPlan = serverPlanByRel.get(rel);
        const clientShaLower = cPlan.fileSha256.toLowerCase();

        if (!sPlan) {
            if (serverSkippedSecretRels.has(rel)) {
                const err = new Error(`Secret visibility isolation blocked consolidation into '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
            let diskBuf = null;
            try {
                diskBuf = await readFile(targetAbs);
            } catch (readErr) {
                if (readErr?.code === 'ENOENT') {
                    const missingErr = new Error(`Planned vault note '${rel}' no longer exists on disk.`);
                    missingErr.statusCode = 409;
                    throw missingErr;
                }
                throw readErr;
            }
            const diskSha = createHash('sha256').update(diskBuf).digest('hex');
            if (diskSha !== clientShaLower) {
                const conflictErr = new Error(
                    `Concurrent modification detected on '${rel}' (expected SHA-256 ${cPlan.fileSha256}, found ${diskSha}).`,
                );
                conflictErr.statusCode = 409;
                throw conflictErr;
            }
            const tamperErr = new Error(`Prepared plan target '${rel}' does not match current authoritative consolidation plan.`);
            tamperErr.statusCode = 403;
            throw tamperErr;
        }

        if (sPlan.fileSha256.toLowerCase() !== clientShaLower) {
            const conflictErr = new Error(
                `Concurrent modification detected on '${rel}' (expected SHA-256 ${cPlan.fileSha256}, found ${sPlan.fileSha256}).`,
            );
            conflictErr.statusCode = 409;
            throw conflictErr;
        }

        if (cPlan.visibility !== undefined && cPlan.visibility !== sPlan.visibility) {
            const err = new Error(`Tampered visibility in prepared plan for '${rel}'.`);
            err.statusCode = 403;
            throw err;
        }
        if (cPlan.protectionMode !== undefined && cPlan.protectionMode !== sPlan.protectionMode) {
            const err = new Error(`Tampered protectionMode in prepared plan for '${rel}'.`);
            err.statusCode = 403;
            throw err;
        }
        if (cPlan.needsLlm !== undefined && Boolean(cPlan.needsLlm) !== Boolean(sPlan.needsLlm)) {
            const err = new Error(`Tampered needsLlm flag in prepared plan for '${rel}'.`);
            err.statusCode = 403;
            throw err;
        }

        if (!Array.isArray(cPlan.historicalEntries)) {
            const err = new Error(`prepared.plans['${rel}'].historicalEntries must be an array.`);
            err.statusCode = 400;
            throw err;
        }
        const sHistById = new Map((sPlan.historicalEntries || []).map(e => [e.edgeId, e]));
        if (cPlan.historicalEntries.length !== sHistById.size) {
            const err = new Error(`Tampered historicalEntries count in prepared plan for '${rel}'.`);
            err.statusCode = 403;
            throw err;
        }
        const seenHistIds = new Set();
        for (const ce of cPlan.historicalEntries) {
            const eid = String(ce?.edgeId ?? '').trim();
            const se = sHistById.get(eid);
            if (
                !se
                || seenHistIds.has(eid)
                || (ce?.visibility !== undefined && ce.visibility !== se.visibility)
                || (ce?.factText !== undefined && ce.factText !== se.factText)
            ) {
                const err = new Error(`Tampered historical entry '${eid}' in prepared plan for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
            seenHistIds.add(eid);
        }

        if (cPlan.enduringEntries !== undefined) {
            if (!Array.isArray(cPlan.enduringEntries)) {
                const err = new Error(`prepared.plans['${rel}'].enduringEntries must be an array.`);
                err.statusCode = 400;
                throw err;
            }
            const sEndById = new Map((sPlan.enduringEntries || []).map(e => [e.edgeId, e]));
            if (cPlan.enduringEntries.length !== sEndById.size) {
                const err = new Error(`Tampered enduringEntries count in prepared plan for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
            const seenEndIds = new Set();
            for (const ce of cPlan.enduringEntries) {
                const eid = String(ce?.edgeId ?? '').trim();
                const se = sEndById.get(eid);
                if (
                    !se
                    || seenEndIds.has(eid)
                    || (ce?.visibility !== undefined && ce.visibility !== se.visibility)
                    || (ce?.factText !== undefined && ce.factText !== se.factText)
                ) {
                    const err = new Error(`Tampered enduring entry '${eid}' in prepared plan for '${rel}'.`);
                    err.statusCode = 403;
                    throw err;
                }
                seenEndIds.add(eid);
            }
        }
    }

    if (seenClientRels.size !== serverPlanByRel.size) {
        const staleErr = new Error('Prepared consolidation plan is stale relative to current vault/ledger state; re-run prepare.');
        staleErr.statusCode = 409;
        throw staleErr;
    }

    if (clientPrepared.contradictions !== undefined) {
        if (!Array.isArray(clientPrepared.contradictions)) {
            const err = new Error('prepared.contradictions must be an array when provided.');
            err.statusCode = 400;
            throw err;
        }
        const serverContraByOlder = new Map(
            (serverPrepared.contradictions || []).map(c => [c.olderEdgeId, c.newerEdgeId]),
        );
        const seenOlder = new Set();
        for (const cc of clientPrepared.contradictions) {
            const olderId = String(cc?.olderEdgeId ?? '').trim();
            const newerId = String(cc?.newerEdgeId ?? '').trim();
            if (!olderId || !newerId) {
                const err = new Error('Invalid contradiction entry in prepared.contradictions.');
                err.statusCode = 400;
                throw err;
            }
            if (seenOlder.has(olderId)) {
                const err = new Error(`Duplicate contradiction for '${olderId}' in prepared.contradictions.`);
                err.statusCode = 400;
                throw err;
            }
            seenOlder.add(olderId);
            if (serverContraByOlder.get(olderId) !== newerId) {
                const err = new Error(`Unauthorized or forged contradiction (${olderId} -> ${newerId}) in prepared.contradictions.`);
                err.statusCode = 403;
                throw err;
            }
        }
    }

    if (clientPrepared.alreadyArchivedByRelPath !== undefined) {
        if (!Array.isArray(clientPrepared.alreadyArchivedByRelPath)) {
            const err = new Error('prepared.alreadyArchivedByRelPath must be an array when provided.');
            err.statusCode = 400;
            throw err;
        }
        const serverArchivedByRel = new Map(
            (serverPrepared.alreadyArchivedByRelPath || []).map(item => [
                normalizeMetaRelPath(item.relPath),
                new Set(item.edgeIds || []),
            ]),
        );
        for (const item of clientPrepared.alreadyArchivedByRelPath) {
            const rel = normalizeMetaRelPath(item?.relPath);
            const allowedIds = serverArchivedByRel.get(rel);
            if (!allowedIds || !Array.isArray(item?.edgeIds) || item.edgeIds.some(id => !allowedIds.has(id))) {
                const err = new Error(`Unauthorized alreadyArchivedByRelPath entry for '${rel}'.`);
                err.statusCode = 403;
                throw err;
            }
        }
    }
}

/**
 * Helper to lease any existing mounted vault indexes specified in a request body (`tiers`,
 * `vaultId`, `chatVaultId`, `charVaultId`, `globalVaultId`, `externalPath`) without creating
 * missing vault directories.
 */
async function withOptionalExistingVaultIndexes(req, body = {}, fn) {
    if (body?.tiers !== undefined && !Array.isArray(body.tiers)) {
        const err = new Error('tiers must be an array when provided.');
        err.statusCode = 400;
        throw err;
    }

    const candidateSpecs = [];
    if (Array.isArray(body?.tiers) && body.tiers.length > 0) {
        const validated = validateTierItems(req, body.tiers);
        for (const item of validated) {
            candidateSpecs.push({ vaultId: item.vaultId, externalPath: item.externalPath });
        }
    } else {
        const ext = parseOptionalNullableString(body?.externalPath, 'externalPath').trim();
        const tierFields = [
            { field: 'chatVaultId', val: body?.chatVaultId },
            { field: 'charVaultId', val: body?.charVaultId },
            { field: 'globalVaultId', val: body?.globalVaultId },
            ...(ext ? [] : [{ field: 'vaultId', val: body?.vaultId }]),
        ];
        for (const { field, val } of tierFields) {
            const clean = parseOptionalNullableString(val, field).trim();
            if (clean) {
                candidateSpecs.push({ vaultId: clean, externalPath: '' });
            }
        }
        if (ext) {
            candidateSpecs.push({ vaultId: '', externalPath: ext });
        }
    }

    if (candidateSpecs.length === 0) {
        return fn([]);
    }

    const resolvedSpecs = [];
    const seenDbPaths = new Set();
    for (const spec of candidateSpecs) {
        const resolved = await preflightExistingVaultPaths(req, spec.vaultId, spec.externalPath);
        if (!resolved || seenDbPaths.has(resolved.dbPath)) continue;
        seenDbPaths.add(resolved.dbPath);
        resolvedSpecs.push(resolved);
    }
    if (resolvedSpecs.length === 0) {
        return fn([]);
    }

    const embPayload = extractEmbedderPayload(body);
    const hasExplicitEmb = embPayload.embedderMode !== undefined && embPayload.embedderMode !== null && String(embPayload.embedderMode).trim() !== '';
    const fallbackEmb = await resolveEmbedderOptions(req, hasExplicitEmb ? embPayload : { embedderMode: 'lexical' });

    const acquireOrder = [...resolvedSpecs].sort((a, b) => a.dbPath.localeCompare(b.dbPath));
    const leases = [];
    try {
        for (const resolved of acquireOrder) {
            const lease = await acquireExistingOrOpenVaultIndex(req, resolved, fallbackEmb, { requireEmbeddings: false });
            leases.push(lease);
        }
        await Promise.all(leases.map(l => l.idx.ensureFresh({ requireEmbeddings: false })));
        return await fn(leases);
    } finally {
        for (const lease of leases) {
            lease.release();
        }
    }
}

/**
 * Collects epistemic-safe known entity titles/aliases from configured vaults for episodic
 * extraction prompts, filtering strictly via SQL `queryAllowedPageIdsSql` + non-transitive
 * cross-vault `resolveIdentityKeysAcrossIndexes` so unauthorized `visibility: secret` vault
 * titles NEVER leak.
 */
async function collectEpistemicSafeKnownEntities(req, body = {}) {
    const characterMode = parseOptionalCharacterMode(body?.characterMode);
    const activeCharacter = parseOptionalNullableString(body?.activeCharacter, 'activeCharacter').trim();
    const presentCharacters = parseOptionalStringArrayArg(body?.presentCharacters, 'presentCharacters');
    const extraDisabledPaths = [
        ...parseOptionalStringArrayArg(body?.disabledPaths, 'disabledPaths'),
        ...parseOptionalStringArrayArg(body?.disabledRelPaths, 'disabledRelPaths'),
    ];

    return withOptionalExistingVaultIndexes(req, body, async leases => {
        if (leases.length === 0) return [];
        const indexes = leases.map(l => l.idx);

        // Strict epistemic seed:
        // - In `character` mode: ONLY `activeCharacter` (anti-spoofing: never presentCharacters!).
        // - In `world_narrator` mode: ONLY authoritative `presentCharacters` (empty -> zero secrets).
        const identitySeeds = characterMode === 'world_narrator'
            ? presentCharacters
            : (activeCharacter ? [activeCharacter] : []);
        const authorizedKnowerKeys = resolveIdentityKeysAcrossIndexes(indexes, identitySeeds);

        const knownEntities = [];
        const seenKeys = new Set();
        const pushEntity = rawName => {
            const clean = String(rawName ?? '').trim();
            const key = normalizeLookupKey(clean);
            if (!clean || !key || seenKeys.has(key)) return;
            seenKeys.add(key);
            knownEntities.push(clean);
        };

        for (const lease of leases) {
            const metaPath = await getVaultMetaPath(req, lease.resolved.vaultId);
            const meta = await readVaultMeta(metaPath);
            const disabledRelPaths = [...new Set([...meta.disabledRelPaths, ...extraDisabledPaths])];
            const allowedPageIds = new Set(lease.idx.queryAllowedPageIdsSql({
                characterMode: 'character',
                activeIdentityKeys: authorizedKnowerKeys,
                disabledRelPaths,
            }));
            if (allowedPageIds.size === 0) continue;

            for (const page of lease.idx.listPagesWithSummary()) {
                if (!allowedPageIds.has(page.page_id)) continue;
                pushEntity(page.title);
                for (const alias of page.aliases) {
                    pushEntity(alias);
                }
            }
        }

        return knownEntities;
    });
}

const TRUTH_EPISTEMIC_STATE_SET = new Set(['direct_witness', 'present_in_scene', 'told_by']);

/**
 * In vault-free Chat-Only mode (`knownEntities.length === 0`), derives an epistemic-safe
 * canonical entity glossary (`<= 48` names) from prior active edges so the extractor reuses
 * consistent `subject`/`object` names across turns without ever leaking unauthorized secrets.
 */
function deriveEpistemicSafeLedgerEntities(
    priorActiveEdges = [],
    { characterMode = 'character', activeCharacter = '', presentCharacters = [] } = {},
) {
    if (!Array.isArray(priorActiveEdges) || priorActiveEdges.length === 0) return [];
    const safeMode = characterMode === 'world_narrator' ? 'world_narrator' : 'character';
    const seeds = safeMode === 'world_narrator'
        ? (Array.isArray(presentCharacters) ? presentCharacters : [])
        : (activeCharacter ? [activeCharacter] : []);
    const authorizedKeys = new Set(
        seeds.map(s => normalizeLookupKey(String(s ?? '').trim())).filter(Boolean),
    );

    const countsByKey = new Map();
    const labelByKey = new Map();
    const recordCandidate = rawName => {
        const clean = String(rawName ?? '').trim();
        if (!clean || clean.length < 2 || clean.length > 72) return;
        const key = normalizeLookupKey(clean);
        if (!key) return;
        countsByKey.set(key, (countsByKey.get(key) ?? 0) + 1);
        if (!labelByKey.has(key)) {
            labelByKey.set(key, clean);
        }
    };

    for (const edge of priorActiveEdges) {
        if (!edge || typeof edge !== 'object') continue;
        const kind = String(edge.edgeKind ?? edge.edge_kind ?? '').trim().toLowerCase();
        if (kind === 'belief') continue;
        const vis = String(edge.visibility ?? 'public').trim().toLowerCase();
        const eps = Array.isArray(edge.epistemics) ? edge.epistemics : [];
        if (vis === 'secret' || vis === 'scene_local') {
            if (authorizedKeys.size === 0) continue;
            const isAuthorized = eps.some(ep => {
                const state = String(ep?.epistemicState ?? ep?.epistemic_state ?? '').trim().toLowerCase();
                if (!TRUTH_EPISTEMIC_STATE_SET.has(state)) return false;
                const hKey = normalizeLookupKey(String(ep?.holderKey ?? ep?.holder_key ?? ep?.holderRaw ?? ep?.holder_raw ?? ''));
                return Boolean(hKey && authorizedKeys.has(hKey));
            });
            if (!isAuthorized) continue;
        } else if (authorizedKeys.size > 0 && eps.length > 0) {
            let hasTruthForAuthorized = false;
            let hasFalseBeliefForAuthorized = false;
            for (const ep of eps) {
                const hKey = normalizeLookupKey(String(ep?.holderKey ?? ep?.holder_key ?? ep?.holderRaw ?? ep?.holder_raw ?? ''));
                if (!hKey || !authorizedKeys.has(hKey)) continue;
                const state = String(ep?.epistemicState ?? ep?.epistemic_state ?? '').trim().toLowerCase();
                if (TRUTH_EPISTEMIC_STATE_SET.has(state)) {
                    hasTruthForAuthorized = true;
                } else if (state === 'false_belief') {
                    hasFalseBeliefForAuthorized = true;
                }
            }
            if (hasFalseBeliefForAuthorized && !hasTruthForAuthorized) {
                continue;
            }
        }
        recordCandidate(edge.subjectRaw ?? edge.subject_raw ?? '');
        const objRaw = String(edge.objectRaw ?? edge.object_raw ?? '').trim();
        if (objRaw && !/^\d/.test(objRaw) && objRaw.split(/\s+/).length <= 5 && kind !== 'state') {
            recordCandidate(objRaw);
        }
    }

    return [...countsByKey.entries()]
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        .slice(0, 48)
        .map(([k]) => labelByKey.get(k));
}

function mergeEpistemicSafeKnownEntities(vaultEntities = [], ledgerEntities = [], maxCount = 80) {
    const out = [];
    const seen = new Set();
    for (const list of [vaultEntities, ledgerEntities]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
            const clean = String(item ?? '').trim();
            if (!clean) continue;
            const key = normalizeLookupKey(clean);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push(clean);
            if (out.length >= maxCount) return out;
        }
    }
    return out;
}

function buildBatchTargetTurnSlots({
    chatMessages = null,
    batchStartMesId = null,
    targetMesId = null,
    targetSwipeId = 0,
    parsedActiveSwipes = null,
    messageHashes = null,
} = {}) {
    if (
        batchStartMesId === null
        || batchStartMesId === undefined
        || targetMesId === null
        || targetMesId === undefined
        || batchStartMesId >= targetMesId
    ) {
        return null;
    }
    const slots = [];
    const hasMessages = Array.isArray(chatMessages);
    for (let m = batchStartMesId; m <= targetMesId; m++) {
        if (hasMessages) {
            const msg = chatMessages[m];
            if (!msg || typeof msg !== 'object') continue;
            if (msg.is_system === true || msg.extra?.is_quiet) continue;
            if (msg.is_user === true && m !== targetMesId) continue;
        }
        const swipeFromMap = parsedActiveSwipes && Number.isInteger(parsedActiveSwipes[m]) && parsedActiveSwipes[m] >= 0
            ? parsedActiveSwipes[m]
            : null;
        const hasMsgSwipe = hasMessages && Number.isInteger(chatMessages[m]?.swipe_id) && chatMessages[m].swipe_id >= 0;
        const msgSwipe = hasMsgSwipe ? chatMessages[m].swipe_id : 0;
        const slotSwipe = m === targetMesId
            ? targetSwipeId
            : (hasMsgSwipe ? msgSwipe : (swipeFromMap !== null ? swipeFromMap : 0));
        const slotHash = extractSingleTargetMessageHash(messageHashes, m);
        slots.push({
            mesId: m,
            swipeId: slotSwipe,
            ...(slotHash ? { messageHash: slotHash } : {}),
        });
    }
    return slots.length > 1 ? slots : null;
}

/**
 * Collects entity identity keys (title, page_id, filename stem, and aliases) from any
 * configured sibling vault tiers (`tiers`, `chatVaultId`, `charVaultId`, `groupVaultId`,
 * `globalVaultId`, `siblingVaultIds`) plus explicit `body.externalEntityKeys`, excluding
 * `targetVault` itself so `prepareMemoryConsolidation` / `consolidateMemory` never
 * mis-fallback split-tier subjects onto `targetVault` `objectKey` notes (`[H5]`).
 */
async function collectSiblingTierEntityKeys(req, body = {}, targetVault = null) {
    const explicitKeys = parseOptionalStringArrayArg(body?.externalEntityKeys, 'externalEntityKeys');
    const siblingVaultIds = parseOptionalStringArrayArg(body?.siblingVaultIds, 'siblingVaultIds');
    if (body?.tiers !== undefined && !Array.isArray(body.tiers)) {
        const err = new Error('tiers must be an array when provided.');
        err.statusCode = 400;
        throw err;
    }

    const candidateSpecs = [];
    if (Array.isArray(body?.tiers) && body.tiers.length > 0) {
        const validated = validateTierItems(req, body.tiers);
        for (const item of validated) {
            candidateSpecs.push({ vaultId: item.vaultId, externalPath: item.externalPath });
        }
    }
    for (const [field, val] of [
        ['chatVaultId', body?.chatVaultId],
        ['charVaultId', body?.charVaultId],
        ['groupVaultId', body?.groupVaultId],
        ['globalVaultId', body?.globalVaultId],
    ]) {
        const clean = parseOptionalNullableString(val, field).trim();
        if (clean && clean !== 'none') {
            candidateSpecs.push({ vaultId: clean, externalPath: '' });
        }
    }
    for (const sibId of siblingVaultIds) {
        const clean = String(sibId ?? '').trim();
        if (clean && clean !== 'none') {
            candidateSpecs.push({ vaultId: clean, externalPath: '' });
        }
    }

    const seenKeys = new Set();
    const collected = [];
    const pushKey = rawVal => {
        const clean = String(rawVal ?? '').trim();
        const norm = normalizeLookupKey(clean);
        if (!clean || !norm || seenKeys.has(norm)) return;
        seenKeys.add(norm);
        collected.push(clean);
    };
    for (const k of explicitKeys) {
        pushKey(k);
    }

    if (candidateSpecs.length === 0) {
        return collected;
    }

    const targetDbPath = targetVault?.dbPath || '';
    const targetVaultDir = targetVault?.vaultDir ? path.resolve(targetVault.vaultDir) : '';
    const resolvedSpecs = [];
    const seenDbPaths = new Set();
    for (const spec of candidateSpecs) {
        const resolved = await preflightExistingVaultPaths(req, spec.vaultId, spec.externalPath);
        if (!resolved || seenDbPaths.has(resolved.dbPath)) continue;
        if (targetDbPath && resolved.dbPath === targetDbPath) continue;
        if (targetVaultDir && path.resolve(resolved.vaultDir) === targetVaultDir) continue;
        seenDbPaths.add(resolved.dbPath);
        resolvedSpecs.push(resolved);
    }
    if (resolvedSpecs.length === 0) {
        return collected;
    }

    const fallbackEmb = await resolveEmbedderOptions(req, { embedderMode: 'lexical' });
    const acquireOrder = [...resolvedSpecs].sort((a, b) => a.dbPath.localeCompare(b.dbPath));
    const leases = [];
    try {
        for (const resolved of acquireOrder) {
            const lease = await acquireExistingOrOpenVaultIndex(req, resolved, fallbackEmb, { requireEmbeddings: false });
            leases.push(lease);
        }
        await Promise.all(leases.map(l => l.idx.ensureFresh({ requireEmbeddings: false })));
        for (const lease of leases) {
            const pageRows = lease.idx.db.prepare('SELECT page_id, rel_path, title, title_key FROM pages').all();
            for (const row of pageRows) {
                pushKey(row.title);
                pushKey(row.title_key);
                pushKey(row.page_id);
                const normRel = String(row.rel_path ?? '').replace(/\\/g, '/');
                if (normRel) {
                    pushKey(normRel);
                    pushKey(path.posix.basename(normRel, '.md'));
                }
            }
            const aliasRows = lease.idx.db.prepare('SELECT alias_raw, alias_key FROM page_aliases').all();
            for (const row of aliasRows) {
                pushKey(row.alias_raw);
                pushKey(row.alias_key);
            }
        }
    } finally {
        for (const lease of leases) {
            lease.release();
        }
    }

    return collected;
}

function validateTierItems(req, rawItems) {
    const validatedItems = rawItems.map((item, idxPos) => {
        if (!item || typeof item !== 'object') {
            const err = new Error(`Invalid tier entry at index ${idxPos}.`);
            err.statusCode = 400;
            throw err;
        }
        const tier = String(item.tier ?? '').trim();
        if (!Object.prototype.hasOwnProperty.call(TIER_PRECEDENCE, tier)) {
            const err = new Error(`Invalid tier '${tier}' at index ${idxPos}. Expected global, character, group, or chat.`);
            err.statusCode = 400;
            throw err;
        }
        const vaultId = String(item.vaultId ?? '').trim();
        const externalPath = String(item.externalPath ?? '').trim();
        if (!vaultId && !externalPath) {
            const err = new Error(`Tier '${tier}' at index ${idxPos} must provide non-empty vaultId or externalPath.`);
            err.statusCode = 400;
            throw err;
        }
        return {
            tier,
            precedence: TIER_PRECEDENCE[tier],
            idxPos,
            vaultId,
            externalPath,
            embedderMode: item.embedderMode ?? req.body?.embedderMode,
            embedderModel: item.embedderModel ?? req.body?.embedderModel,
            embedderApiUrl: item.embedderApiUrl ?? req.body?.embedderApiUrl,
            embedderSecretKey: item.embedderSecretKey ?? req.body?.embedderSecretKey,
        };
    });
    validatedItems.sort((a, b) => (b.precedence - a.precedence) || (a.idxPos - b.idxPos));
    return validatedItems;
}

async function withResolvedTierIndexes(req, rawItems, fn, { requireEmbeddings = !isEphemeralDbDriver } = {}) {
    const validatedItems = validateTierItems(req, rawItems);
    const tierSpecs = [];
    const seenDbPaths = new Set();
    for (const item of validatedItems) {
        const emb = await resolveEmbedderOptions(req, {
            embedderMode: item.embedderMode,
            embedderModel: item.embedderModel,
            embedderApiUrl: item.embedderApiUrl,
            embedderSecretKey: item.embedderSecretKey,
        });
        const resolved = await resolveVaultPaths(req, item.vaultId, item.externalPath);
        if (seenDbPaths.has(resolved.dbPath)) {
            continue;
        }
        seenDbPaths.add(resolved.dbPath);
        tierSpecs.push({ tier: item.tier, resolved, emb });
    }

    // Acquire unique dbPath leases in deterministic sorted dbPath order to prevent lock-ordering cycles.
    const acquireOrder = [...tierSpecs].sort((a, b) => a.resolved.dbPath.localeCompare(b.resolved.dbPath));
    const leasesByDbPath = new Map();
    try {
        for (const spec of acquireOrder) {
            const lease = await acquireVaultIndexWithResolved(req, spec.resolved, spec.emb, { requireEmbeddings });
            leasesByDbPath.set(spec.resolved.dbPath, lease);
        }

        const activeTiers = [];
        for (const spec of tierSpecs) {
            const lease = leasesByDbPath.get(spec.resolved.dbPath);
            const metaPath = await getVaultMetaPath(req, spec.resolved.vaultId);
            const meta = await readVaultMeta(metaPath);
            activeTiers.push({
                tier: spec.tier,
                vaultId: spec.resolved.vaultId,
                index: lease.idx,
                disabledRelPaths: meta.disabledRelPaths,
                pinnedRelPaths: meta.pinnedRelPaths,
                unpinnedRelPaths: meta.unpinnedRelPaths,
            });
        }

        return await fn(activeTiers);
    } finally {
        for (const lease of leasesByDbPath.values()) {
            lease.release();
        }
    }
}

function parseOptionalStringArg(val, fieldName) {
    if (val === undefined) return '';
    if (typeof val !== 'string') {
        const err = new Error(`${fieldName} must be a string when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

function parseOptionalCharacterMode(val) {
    if (val === undefined) return 'character';
    if (typeof val !== 'string') {
        const err = new Error("characterMode must be 'character' or 'world_narrator'.");
        err.statusCode = 400;
        throw err;
    }
    const trimmed = val.trim();
    if (trimmed !== 'character' && trimmed !== 'world_narrator') {
        const err = new Error(`Invalid characterMode '${val}'. Expected 'character' or 'world_narrator'.`);
        err.statusCode = 400;
        throw err;
    }
    return trimmed;
}

function parseOptionalPositiveNumberArg(val, fieldName, { defaultVal, min, max }) {
    if (val === undefined) return defaultVal;
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
        const err = new Error(`${fieldName} must be a positive finite number when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return Math.min(max, Math.max(min, Math.floor(val)));
}

function parseAgentTiersInput(body) {
    if (body?.tiers !== undefined) {
        if (!Array.isArray(body.tiers)) {
            const err = new Error('tiers must be an array when provided.');
            err.statusCode = 400;
            throw err;
        }
        return body.tiers;
    }
    if (body?.vaultId !== undefined && typeof body.vaultId !== 'string') {
        const err = new Error('vaultId must be a string when provided.');
        err.statusCode = 400;
        throw err;
    }
    if (body?.externalPath !== undefined && typeof body.externalPath !== 'string') {
        const err = new Error('externalPath must be a string when provided.');
        err.statusCode = 400;
        throw err;
    }
    return [{
        tier: 'global',
        vaultId: String(body?.vaultId || 'default').trim(),
        externalPath: String(body?.externalPath ?? '').trim(),
    }];
}

async function validateNotePath(vaultDir, rawRelPath, { mustExist = false } = {}) {
    const rawStr = String(rawRelPath ?? '');
    if (/[\x00-\x1f\x7f]/.test(rawStr)) {
        const err = new Error('Invalid note relPath: control characters are not allowed.');
        err.statusCode = 400;
        throw err;
    }
    const cleanRel = rawStr.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanRel || !cleanRel.toLowerCase().endsWith('.md')) {
        const err = new Error(`Invalid note relPath '${rawRelPath}': must be a non-empty .md path.`);
        err.statusCode = 400;
        throw err;
    }
    const segments = cleanRel.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
        const err = new Error(`Invalid note relPath '${rawRelPath}': dot segments are not allowed.`);
        err.statusCode = 400;
        throw err;
    }

    const realVaultDir = await realpath(vaultDir);
    let cur = realVaultDir;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const isLeaf = i === segments.length - 1;
        cur = path.join(cur, seg);
        let st;
        try {
            st = await lstat(cur);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                if (mustExist) {
                    const notFound = new Error(`Note not found: ${cleanRel}`);
                    notFound.statusCode = 404;
                    throw notFound;
                }
                break;
            }
            throw err;
        }
        if (st.isSymbolicLink()) {
            const symErr = new Error(`Refusing symbolic link in note path: ${cleanRel}`);
            symErr.statusCode = 400;
            throw symErr;
        }
        if (isLeaf) {
            if (!st.isFile()) {
                const typeErr = new Error(`Note path must refer to a regular file: ${cleanRel}`);
                typeErr.statusCode = 400;
                throw typeErr;
            }
        } else if (!st.isDirectory()) {
            const dirErr = new Error(`Parent segment is not a directory: ${cleanRel}`);
            dirErr.statusCode = 400;
            throw dirErr;
        }
    }

    const targetAbs = await assertPathUnderRoot(realVaultDir, path.join(realVaultDir, cleanRel));
    return { cleanRel, targetAbs };
}

async function atomicWriteMarkdown(targetAbs, content) {
    await atomicWriteFile(targetAbs, String(content ?? ''), 'utf8');
}

function normalizeMetaRelPath(raw) {
    return String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

async function getVaultMetaPath(req, vaultId) {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const metaRoot = getMetaRoot(req);
    await mkdir(metaRoot, { recursive: true });
    return assertPathUnderRoot(metaRoot, path.join(metaRoot, `${vaultId}.meta.json`));
}

async function getVaultMetaPathNoCreate(req, vaultId) {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const metaRoot = getMetaRoot(req);
    return assertPathUnderRoot(metaRoot, path.join(metaRoot, `${vaultId}.meta.json`));
}

async function getVaultEmbeddingCachePathNoCreate(req, vaultId) {
    const cacheRoot = getEmbeddingCacheRoot(req);
    if (!cacheRoot) return null;
    return assertPathUnderRoot(cacheRoot, path.join(cacheRoot, `${vaultId}.emb`));
}

async function withMetaLock(metaPath, fn) {
    const prev = metaWriteLocks.get(metaPath) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    metaWriteLocks.set(metaPath, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (metaWriteLocks.get(metaPath) === chained) {
            metaWriteLocks.delete(metaPath);
        }
    }
}

async function withMetaLocks(metaPaths, fn) {
    const uniqueSorted = [...new Set((Array.isArray(metaPaths) ? metaPaths : []).filter(Boolean))].sort();
    if (uniqueSorted.length === 0) {
        return fn();
    }
    const acquireAt = idx => {
        if (idx >= uniqueSorted.length) {
            return fn();
        }
        return withMetaLock(uniqueSorted[idx], () => acquireAt(idx + 1));
    };
    return acquireAt(0);
}

function parseStrictVaultId(rawVaultId, fieldName = 'vaultId') {
    if (typeof rawVaultId !== 'string') {
        const err = new Error(`Invalid ${fieldName}: must be a non-empty string.`);
        err.statusCode = 400;
        throw err;
    }
    const vaultId = rawVaultId.trim();
    if (!SAFE_VAULT_ID_RE.test(vaultId)) {
        const err = new Error(`Invalid ${fieldName} '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
        err.statusCode = 400;
        throw err;
    }
    return vaultId;
}

function parseOptionalStrictBoolean(val, fieldName, defaultVal) {
    if (val === undefined) return defaultVal;
    if (typeof val !== 'boolean') {
        const err = new Error(`${fieldName} must be a boolean when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

async function resolveManagedVaultSpecNoCreate(req, rawVaultId, fieldName = 'vaultId') {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const vaultId = parseStrictVaultId(rawVaultId, fieldName);
    const vaultsRoot = getUserVaultsRoot(req);
    const indexRoot = getUserIndexRoot(req);
    const rawVaultDir = path.join(vaultsRoot, vaultId);
    const dbPath = await assertPathUnderRoot(indexRoot, path.join(indexRoot, `${vaultId}.sqlite`));
    const metaPath = await getVaultMetaPathNoCreate(req, vaultId);
    const embCachePath = await getVaultEmbeddingCachePathNoCreate(req, vaultId);
    return {
        vaultId,
        vaultsRoot,
        rawVaultDir,
        dbPath,
        metaPath,
        embCachePath,
        isExternal: false,
    };
}

async function assertExistingManagedVaultDir(spec, label = 'Vault') {
    let st;
    try {
        st = await lstat(spec.rawVaultDir);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            const notFound = new Error(`${label} '${spec.vaultId}' not found.`);
            notFound.statusCode = 404;
            throw notFound;
        }
        throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
        const err = new Error(`Refusing symbolic link or non-directory vault '${spec.vaultId}'.`);
        err.statusCode = 400;
        throw err;
    }
    const vaultDir = await assertPathUnderRoot(spec.vaultsRoot, spec.rawVaultDir);
    return { ...spec, vaultDir, stat: st };
}

async function assertAbsentManagedVaultDir(spec) {
    let st = null;
    try {
        st = await lstat(spec.rawVaultDir);
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    if (st) {
        const conflict = new Error(`Target vault '${spec.vaultId}' already exists.`);
        conflict.statusCode = 409;
        throw conflict;
    }
    const vaultDir = await assertPathUnderRoot(spec.vaultsRoot, spec.rawVaultDir);
    return { ...spec, vaultDir };
}

function compareCodePointStrings(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * Safely walks a vault directory tree with segment-by-segment `lstat` symlink refusal,
 * `realpath` + `path.relative` containment, depth guard, and file/size caps.
 */
async function collectVaultFilesSafe(
    vaultDir,
    {
        onlyMarkdown = true,
        maxFiles = MAX_VAULT_EXPORT_FILES,
        maxTotalBytes = MAX_VAULT_EXPORT_BYTES,
    } = {},
) {
    let rootStat;
    try {
        rootStat = await lstat(vaultDir);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            const notFound = new Error('Vault directory not found.');
            notFound.statusCode = 404;
            throw notFound;
        }
        throw err;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        const err = new Error('Refusing symbolic link or non-directory vault root.');
        err.statusCode = 400;
        throw err;
    }
    const realRoot = await realpath(vaultDir);
    const files = [];
    const dirs = [];
    let totalBytes = 0;

    async function walk(curAbs, relPrefix, depth) {
        const entries = await readdir(curAbs, { withFileTypes: true });
        entries.sort((a, b) => compareCodePointStrings(a.name, b.name));
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            if (entry.name === 'node_modules') continue;
            const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            const entryAbs = path.join(curAbs, entry.name);
            const st = await lstat(entryAbs);
            if (st.isSymbolicLink()) {
                const symErr = new Error(`Refusing symbolic link inside vault: '${nextRel}'.`);
                symErr.statusCode = 400;
                throw symErr;
            }
            if (st.isDirectory()) {
                await assertPathUnderRoot(realRoot, entryAbs);
                if (depth >= MAX_VAULT_WALK_DEPTH) {
                    const depthErr = new Error(`Vault directory nesting exceeds maximum depth (${MAX_VAULT_WALK_DEPTH}).`);
                    depthErr.statusCode = 400;
                    throw depthErr;
                }
                dirs.push(nextRel);
                await walk(entryAbs, nextRel, depth + 1);
            } else if (st.isFile()) {
                if (onlyMarkdown && !entry.name.toLowerCase().endsWith('.md')) {
                    continue;
                }
                await assertPathUnderRoot(realRoot, entryAbs);
                const realEntry = await realpath(entryAbs);
                await assertPathUnderRoot(realRoot, realEntry);
                if (files.length + 1 > maxFiles) {
                    const limitErr = new Error(`Vault exceeds maximum file limit (${maxFiles} files).`);
                    limitErr.statusCode = 413;
                    throw limitErr;
                }
                if (totalBytes + st.size > maxTotalBytes) {
                    const sizeErr = new Error(`Vault exceeds maximum size limit (${maxTotalBytes} bytes).`);
                    sizeErr.statusCode = 413;
                    throw sizeErr;
                }
                const rawBytes = await readFile(entryAbs);
                if (totalBytes + rawBytes.byteLength > maxTotalBytes) {
                    const sizeErr = new Error(`Vault exceeds maximum size limit (${maxTotalBytes} bytes).`);
                    sizeErr.statusCode = 413;
                    throw sizeErr;
                }
                totalBytes += rawBytes.byteLength;
                files.push({
                    relPath: nextRel,
                    rawBytes,
                    mtimeMs: Math.round(Number(st.mtimeMs) || 0),
                });
            } else if (!onlyMarkdown || entry.name.toLowerCase().endsWith('.md')) {
                const specialErr = new Error(`Refusing non-regular file inside vault: '${nextRel}'.`);
                specialErr.statusCode = 400;
                throw specialErr;
            }
        }
    }

    await walk(realRoot, '', 0);
    files.sort((a, b) => compareCodePointStrings(a.relPath, b.relPath));
    dirs.sort(compareCodePointStrings);
    return { files, dirs, totalBytes };
}

async function assertRegularOrAbsentSidecar(filePath) {
    if (!filePath) return null;
    let st = null;
    try {
        st = await lstat(filePath);
    } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
        const err = new Error('Refusing symbolic link or non-regular sidecar file.');
        err.statusCode = 400;
        throw err;
    }
    return st;
}

async function moveSidecarFileSafe(srcPath, dstPath) {
    if (!srcPath || !dstPath) return false;
    const srcStat = await assertRegularOrAbsentSidecar(srcPath);
    if (!srcStat) {
        await rm(dstPath, { force: true }).catch(() => {});
        return false;
    }
    const bytes = await readFile(srcPath);
    await atomicWriteFile(dstPath, bytes);
    await rm(srcPath, { force: true });
    return true;
}

async function copySidecarFileSafe(srcPath, dstPath) {
    if (!srcPath || !dstPath) return false;
    const srcStat = await assertRegularOrAbsentSidecar(srcPath);
    if (!srcStat) {
        await rm(dstPath, { force: true }).catch(() => {});
        return false;
    }
    const bytes = await readFile(srcPath);
    await atomicWriteFile(dstPath, bytes);
    return true;
}

async function findUniqueSiblingNotePath(vaultDir, baseRelPath) {
    const cleanBase = String(baseRelPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const dir = path.posix.dirname(cleanBase);
    const baseName = path.posix.basename(cleanBase);
    const extLen = baseName.toLowerCase().endsWith('.md') ? 3 : 0;
    const rawStem = extLen > 0 ? baseName.slice(0, -extLen) : baseName;
    const ext = extLen > 0 ? baseName.slice(-extLen) : '.md';
    const stemBase = rawStem.replace(/-copy(?:-\d+)?$/i, '') || rawStem;

    const maxStemBytes = 180;
    let cappedStem = stemBase;
    if (Buffer.byteLength(cappedStem, 'utf8') > maxStemBytes) {
        let acc = '';
        let used = 0;
        for (const cp of cappedStem) {
            const b = Buffer.byteLength(cp, 'utf8');
            if (used + b > maxStemBytes) break;
            acc += cp;
            used += b;
        }
        cappedStem = acc.replace(/[-.]+$/g, '') || 'note';
    }

    for (let copyNum = 1; copyNum <= 1000; copyNum++) {
        const suffix = copyNum === 1 ? '-copy' : `-copy-${copyNum}`;
        const candidateName = `${cappedStem}${suffix}${ext}`;
        const candidateRel = dir && dir !== '.' ? `${dir}/${candidateName}` : candidateName;
        const validated = await validateNotePath(vaultDir, candidateRel, { mustExist: false });
        try {
            await lstat(validated.targetAbs);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return { ...validated, copyNum };
            }
            throw err;
        }
    }
    const err = new Error(`Could not allocate a unique copy filename for '${cleanBase}'.`);
    err.statusCode = 409;
    throw err;
}

function formatCopiedNoteTitle(origTitle, copyNum) {
    const clean = String(origTitle ?? '').trim();
    if (!clean) return '';
    const base = clean.replace(/\s*\(Copy(?:\s+\d+)?\)\s*$/i, '').trim() || clean;
    const suffix = copyNum && copyNum >= 2 ? `(Copy ${copyNum})` : '(Copy)';
    return `${base} ${suffix}`;
}

function formatCopiedNoteId(origId, targetRelPath, copyNum) {
    const clean = String(origId ?? '').trim();
    if (!clean) return '';
    if (copyNum !== null && copyNum !== undefined) {
        const base = clean.replace(/[-_]copy(?:[-_]\d+)?$/i, '') || clean;
        return copyNum >= 2 ? `${base}-copy-${copyNum}` : `${base}-copy`;
    }
    const stemSlug = slugifyId(path.posix.basename(targetRelPath, path.posix.extname(targetRelPath)));
    if (stemSlug && stemSlug.toLowerCase() !== clean.toLowerCase()) {
        return stemSlug;
    }
    const relSlug = slugifyId(targetRelPath).replace(/\//g, '_');
    if (relSlug && relSlug.toLowerCase() !== clean.toLowerCase()) {
        return relSlug;
    }
    return `${clean}-copy`;
}

function replaceFirstH1OutsideFences(markdown, nextHeadingText) {
    const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inFence) {
            const open = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
            if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
                inFence = true;
                fenceChar = open[1][0];
                fenceLen = open[1].length;
                continue;
            }
            if (/^#\s+(.+?)\s*$/.test(line)) {
                lines[i] = `# ${nextHeadingText}`;
                return lines.join('\n');
            }
        } else {
            const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
            if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
        }
    }
    return lines.join('\n');
}

function buildDuplicatedNoteContent({
    rawContent,
    sourceRelPath,
    targetRelPath,
    copyNum,
    extractFirstH1,
}) {
    const candidateHostDirs = getDefaultHostDirs();
    const inspected = inspectMarkdownNote({
        relPath: sourceRelPath,
        content: rawContent,
        candidateHostDirs,
    });

    // Never corrupt malformed YAML frontmatter — copy verbatim so the user can inspect/fix safely.
    if (inspected.hasFrontmatter && !inspected.yamlValid) {
        return rawContent;
    }

    if (inspected.hasFrontmatter && inspected.yamlValid) {
        const nextId = inspected.properties.id
            ? formatCopiedNoteId(inspected.properties.id, targetRelPath, copyNum)
            : '';
        const origTitle = String(inspected.properties.title ?? '').trim();
        const nextTitle = origTitle ? formatCopiedNoteTitle(origTitle, copyNum) : '';
        let nextBody = inspected.body;
        if (origTitle && nextTitle) {
            const firstH1 = extractFirstH1(inspected.body);
            if (firstH1 && firstH1.toLowerCase() === origTitle.toLowerCase()) {
                nextBody = replaceFirstH1OutsideFences(inspected.body, nextTitle);
            }
        }
        return composeMarkdownNote({
            existingRawContent: rawContent,
            properties: {
                ...inspected.properties,
                id: nextId,
                title: nextTitle,
            },
            body: nextBody,
            candidateHostDirs,
        }).content;
    }

    // Plain Markdown note (no YAML frontmatter): update leading H1 cleanly without adding boilerplate YAML.
    const firstH1 = extractFirstH1(rawContent);
    if (firstH1) {
        return replaceFirstH1OutsideFences(rawContent, formatCopiedNoteTitle(firstH1, copyNum));
    }
    return rawContent;
}

function dedupeNormalizedMetaList(rawList) {
    const list = Array.isArray(rawList) ? rawList : [];
    const deduped = [];
    const seen = new Set();
    for (const item of list) {
        const clean = normalizeMetaRelPath(item);
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            deduped.push(clean);
        }
    }
    return deduped;
}

async function readVaultMeta(metaPath) {
    try {
        const raw = await readFile(metaPath, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            disabledRelPaths: dedupeNormalizedMetaList(parsed?.disabledRelPaths),
            pinnedRelPaths: dedupeNormalizedMetaList(parsed?.pinnedRelPaths),
            unpinnedRelPaths: dedupeNormalizedMetaList(parsed?.unpinnedRelPaths),
        };
    } catch (err) {
        if (err?.code === 'ENOENT' || err instanceof SyntaxError) {
            return {
                disabledRelPaths: [],
                pinnedRelPaths: [],
                unpinnedRelPaths: [],
            };
        }
        throw err;
    }
}

async function writeVaultMetaAtomic(metaPath, metaInput) {
    if (!metaInput || typeof metaInput !== 'object' || Array.isArray(metaInput)) {
        throw new TypeError('writeVaultMetaAtomic requires a { disabledRelPaths, pinnedRelPaths, unpinnedRelPaths } object.');
    }
    const disabledRelPaths = dedupeNormalizedMetaList(metaInput.disabledRelPaths).sort();
    const pinnedRelPaths = dedupeNormalizedMetaList(metaInput.pinnedRelPaths).sort();
    const pinnedSet = new Set(pinnedRelPaths);
    const unpinnedRelPaths = dedupeNormalizedMetaList(metaInput.unpinnedRelPaths)
        .filter(p => !pinnedSet.has(p))
        .sort();
    const normalized = {
        disabledRelPaths,
        pinnedRelPaths,
        unpinnedRelPaths,
    };
    await atomicWriteFile(metaPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
    return normalized;
}

function computeVaultPinnedStats(idx, meta) {
    const disabledSet = new Set(Array.isArray(meta?.disabledRelPaths) ? meta.disabledRelPaths : []);
    const pinnedSet = new Set(Array.isArray(meta?.pinnedRelPaths) ? meta.pinnedRelPaths : []);
    const unpinnedSet = new Set(Array.isArray(meta?.unpinnedRelPaths) ? meta.unpinnedRelPaths : []);
    const rows = idx.db.prepare(`
        SELECT
            p.rel_path,
            p.rag_enabled,
            p.is_constant,
            COALESCE(SUM(s.token_estimate), 0) AS token_estimate
        FROM pages p
        LEFT JOIN sections s ON s.page_id = p.page_id
        GROUP BY p.page_id
    `).all();

    let pinnedNoteCount = 0;
    let pinnedTokenEstimate = 0;
    for (const row of rows) {
        const ragEnabled = Number(row.rag_enabled ?? 1) !== 0;
        if (!ragEnabled || disabledSet.has(row.rel_path)) continue;
        const yamlConstant = Number(row.is_constant ?? 0) !== 0;
        const isEffectivePinned = pinnedSet.has(row.rel_path) || (yamlConstant && !unpinnedSet.has(row.rel_path));
        if (!isEffectivePinned) continue;
        pinnedNoteCount += 1;
        pinnedTokenEstimate += Math.max(0, Number(row.token_estimate ?? 0) || 0);
    }
    return { pinnedNoteCount, pinnedTokenEstimate };
}

async function preflightExistingVaultPaths(req, rawVaultId = 'default', externalPath = '') {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    if (externalPath && String(externalPath).trim()) {
        if (!RUNTIME_CAPABILITIES.externalVaultPaths) {
            const err = new Error('External vault paths are not supported in browser/NimoFramework mode.');
            err.statusCode = 403;
            throw err;
        }
        if (!(await isAdminAuthorized(req))) {
            const err = new Error('Admin privileges are required to access external vault directories.');
            err.statusCode = 403;
            throw err;
        }
        const rawAllowed = getAllowedExternalDirsRaw();
        const allowedRoots = rawAllowed.split(path.delimiter).map(s => s.trim()).filter(Boolean);
        if (allowedRoots.length === 0) {
            const err = new Error('External vault paths are disabled unless RAVENVAULT_EXTERNAL_DIRS is set.');
            err.statusCode = 403;
            throw err;
        }
        let verifiedDir = null;
        for (const allowedRoot of allowedRoots) {
            try {
                verifiedDir = await assertPathUnderRoot(allowedRoot, externalPath, { allowEqual: true });
                break;
            } catch {
                // Check next allowed root.
            }
        }
        if (!verifiedDir) {
            const err = new Error('External vault path is not inside RAVENVAULT_EXTERNAL_DIRS.');
            err.statusCode = 403;
            throw err;
        }
        let extStat;
        try {
            extStat = await lstat(verifiedDir);
        } catch (err) {
            if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                return null;
            }
            throw err;
        }
        if (extStat.isSymbolicLink() || !extStat.isDirectory()) {
            return null;
        }
        return resolveVaultPaths(req, rawVaultId, externalPath);
    }

    if (rawVaultId !== undefined && rawVaultId !== null && typeof rawVaultId !== 'string') {
        const err = new Error('Invalid vaultId: must be a string.');
        err.statusCode = 400;
        throw err;
    }
    const vaultId = String(rawVaultId || 'default').trim();
    if (!SAFE_VAULT_ID_RE.test(vaultId)) {
        const err = new Error(`Invalid vaultId '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
        err.statusCode = 400;
        throw err;
    }

    const vaultsRoot = getUserVaultsRoot(req);
    const rawCandidateVaultDir = path.join(vaultsRoot, vaultId);
    let st;
    try {
        st = await lstat(rawCandidateVaultDir);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return null;
        }
        throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
    }
    await assertPathUnderRoot(vaultsRoot, rawCandidateVaultDir);
    return resolveVaultPaths(req, vaultId, '');
}

function sha256Utf8(text) {
    return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

async function assertDistinctSizedMergeTargets(sourceValidated, targetValidated) {
    if (
        sourceValidated.cleanRel.normalize('NFC') === targetValidated.cleanRel.normalize('NFC')
        || sourceValidated.targetAbs === targetValidated.targetAbs
    ) {
        const selfErr = new Error('Cannot merge a note into itself.');
        selfErr.statusCode = 400;
        throw selfErr;
    }
    const [sourceStat, targetStat] = await Promise.all([
        lstat(sourceValidated.targetAbs),
        lstat(targetValidated.targetAbs),
    ]);
    if (
        sourceStat.ino !== 0
        && sourceStat.dev === targetStat.dev
        && sourceStat.ino === targetStat.ino
    ) {
        const sameInodeErr = new Error('Cannot merge a note into itself.');
        sameInodeErr.statusCode = 400;
        throw sameInodeErr;
    }
    if (sourceStat.size > 2_000_000 || targetStat.size > 2_000_000) {
        const sizeErr = new Error('Note exceeds maximum allowed merge file size (2000000 bytes).');
        sizeErr.statusCode = 413;
        throw sizeErr;
    }
}

function redactSensitiveErrorMessage(rawText, rawApiKey = '') {
    let message = String(rawText ?? '');
    const key = typeof rawApiKey === 'string' ? rawApiKey : '';
    const trimmedKey = key.trim();
    if (key && key !== 'not-needed') {
        message = message.split(key).join('[REDACTED]');
    }
    if (trimmedKey && trimmedKey !== 'not-needed') {
        if (trimmedKey !== key) {
            message = message.split(trimmedKey).join('[REDACTED]');
        }
        if (trimmedKey.length >= 4) {
            const encoded = encodeURIComponent(trimmedKey);
            if (encoded && encoded !== trimmedKey) {
                message = message.split(encoded).join('[REDACTED]');
            }
        }
    }
    return message
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(https?:\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, '$1?[REDACTED]')
        .replace(
            /([?&](?:api[_-]?key|key|token|secret|access[_-]?token|auth|authorization|password|passwd|credential|sig|signature)=)[^&\s"'<>]+/gi,
            '$1[REDACTED]',
        )
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/Basic\s+\S+/gi, 'Basic [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, UPSTREAM_ERROR_MAX_CHARS);
}

function sanitizeCompilerUpstreamError(rawErr, rawApiKey = '') {
    const rawMsg = rawErr instanceof Error ? rawErr.message : String(rawErr ?? '');
    const isClientUrlError = (
        rawErr?.statusCode === 400
        || rawErr?.code === 'INVALID_EXTRACTOR_URL'
        || /embedded credentials/i.test(rawMsg)
    );
    const message = redactSensitiveErrorMessage(rawMsg, rawApiKey)
        || (isClientUrlError ? 'Invalid upstream API URL.' : 'Upstream compiler request failed.');
    const err = new Error(message);
    if (isClientUrlError) {
        err.statusCode = 400;
        err.code = rawErr?.code || 'INVALID_EXTRACTOR_URL';
    } else if (rawErr?.statusCode === 403 || rawErr?.statusCode === 413 || rawErr?.statusCode === 504) {
        err.statusCode = rawErr.statusCode;
    } else {
        err.statusCode = 502;
    }
    return err;
}

function sendError(res, err) {
    let code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    if (err?.code === 'INVALID_EXTRACTOR_URL') {
        code = 400;
    } else if (code === 500) {
        if (err?.code === 'ENOENT') code = 404;
        else if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR') code = 400;
    }
    let message = err?.message || 'Internal server error.';
    if (code === 500) {
        message = 'Internal server error.';
    } else {
        message = redactSensitiveErrorMessage(message)
            || (code === 502 ? 'Upstream request failed.' : 'Request failed.');
    }
    const payload = { ok: false, error: message };
    if (code !== 500 && typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(err.code)) {
        payload.code = err.code;
    }
    res.status(code).json(payload);
}

async function countVaultMarkdownNotes(dirPath, depth = 0) {
    if (depth > MAX_STATUS_NOTE_SCAN_DEPTH) {
        return 0;
    }
    let entries;
    try {
        entries = await readdir(dirPath, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EACCES' || err?.code === 'EPERM') {
            return 0;
        }
        throw err;
    }

    let count = 0;
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.')) continue;

        if (entry.isFile()) {
            const lowerName = entry.name.toLowerCase();
            if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) {
                count += 1;
            }
        } else if (entry.isDirectory() && depth < MAX_STATUS_NOTE_SCAN_DEPTH) {
            count += await countVaultMarkdownNotes(path.join(dirPath, entry.name), depth + 1);
        }
    }
    return count;
}

export async function init(router) {
    router.post('/probe', (_req, res) => {
        if (typeof res.sendStatus === 'function') {
            return res.sendStatus(204);
        }
        return res.status(204).end?.();
    });

    router.get('/status', async (req, res) => {
        try {
            await ensureLegacyStorageMigrated(req, { indexes: true, episodic: true });
            const vaultsRoot = getUserVaultsRoot(req);
            const indexRoot = path.resolve(getUserIndexRoot(req));
            let vaults = [];
            try {
                const entries = await readdir(vaultsRoot, { withFileTypes: true });
                vaults = entries
                    .filter(e => e.isDirectory() && !e.isSymbolicLink() && SAFE_VAULT_ID_RE.test(e.name))
                    .map(e => e.name)
                    .sort();
            } catch (err) {
                if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
            }

            const counts = await Promise.all(
                vaults.map(async vaultId => [
                    vaultId,
                    await countVaultMarkdownNotes(path.join(vaultsRoot, vaultId), 0),
                ]),
            );
            const vaultCounts = {};
            let totalNotes = 0;
            for (const [vaultId, noteCount] of counts) {
                Object.defineProperty(vaultCounts, vaultId, {
                    value: noteCount,
                    enumerable: true,
                    writable: true,
                    configurable: true,
                });
                totalNotes += noteCount;
            }

            const prefix = indexRoot.endsWith(path.sep) ? indexRoot : `${indexRoot}${path.sep}`;
            let activeIndexes = 0;
            const indexingProgress = {};
            for (const entry of openIndexes.values()) {
                if (path.resolve(entry.idx.dbPath).startsWith(prefix)) {
                    activeIndexes += 1;
                    if (!entry.idx._closed) {
                        Object.defineProperty(indexingProgress, entry.resolved.vaultId, {
                            value: entry.idx.getIndexingStatus(),
                            enumerable: true,
                            writable: true,
                            configurable: true,
                        });
                    }
                }
            }

            const episodicRoot = path.resolve(getUserEpisodicRoot(req));
            const episodicPrefix = episodicRoot.endsWith(path.sep) ? episodicRoot : `${episodicRoot}${path.sep}`;
            let activeLedgers = 0;
            for (const entry of openLedgers.values()) {
                if (path.resolve(entry.dbPath).startsWith(episodicPrefix)) {
                    activeLedgers += 1;
                }
            }

            res.json({
                ok: true,
                pluginId: info.id,
                pluginVersion: PLUGIN_VERSION,
                runtime: RUNTIME_NAME,
                capabilities: PLUGIN_CAPABILITIES,
                vaults,
                activeIndexes,
                activeLedgers,
                totalNotes,
                vaultCounts,
                indexingProgress,
            });
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/embedder/test', async (req, res) => {
        try {
            const emb = await resolveEmbedderOptions(req, req.body ?? {}, { strictLocalTransformers: true });
            if (emb.mode === 'lexical') {
                return res.json({
                    ok: true,
                    mode: 'lexical',
                    embedderId: 'lexical:none',
                    dimensions: 0,
                    fallbackReason: null,
                });
            }

            const embedder = createVaultEmbedder({
                mode: emb.mode,
                model: emb.model,
                apiBaseUrl: emb.apiBaseUrl,
                apiKey: emb.apiKey,
                cacheDir: process.env.ST_TRANSFORMERS_CACHE_DIR || null,
                allowLexicalFallback: false,
                hostDirs: getDefaultHostDirs(),
            });

            let vec;
            try {
                vec = await embedder.embedText('vault rag embedder health check');
            } catch (err) {
                if (!Number.isInteger(err?.statusCode)) {
                    err.statusCode = 502;
                }
                throw err;
            }

            return res.json({
                ok: true,
                mode: embedder.mode,
                embedderId: embedder.id,
                dimensions: vec?.length ?? 0,
                fallbackReason: embedder.fallbackReason ?? null,
            });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/vaults', async (req, res) => {
        try {
            const rawAction = req.body?.action;
            if (rawAction !== undefined && rawAction !== null && typeof rawAction !== 'string') {
                return res.status(400).json({ ok: false, error: 'action must be a string when provided.' });
            }
            const action = String(rawAction ?? '').trim() || 'list';
            const vaultsRoot = getUserVaultsRoot(req);

            if (action === 'create') {
                await mkdir(vaultsRoot, { recursive: true });
                const { vaultId, vaultDir } = await resolveVaultPaths(req, req.body?.vaultId);
                await mkdir(vaultDir, { recursive: true });
                const stats = await withVaultIndex(
                    req,
                    { vaultId, ...extractEmbedderPayload(req.body) },
                    ({ idx }) => idx.getStats(),
                );
                return res.json({ ok: true, vaultId, stats });
            }

            if (action === 'delete') {
                const { vaultId, vaultDir, dbPath } = await resolveVaultPaths(req, req.body?.vaultId);
                const metaPath = await getVaultMetaPathNoCreate(req, vaultId);
                const embCachePath = await getVaultEmbeddingCachePathNoCreate(req, vaultId);
                await withResourceLocks([`vault:${dbPath}`], async () => {
                    await withDbOpenLocks([dbPath], async () => {
                        await evictOpenIndexesForDbPaths([dbPath]);
                        await withMetaLocks([metaPath], async () => {
                            await rm(vaultDir, { recursive: true, force: true });
                            if (!isEphemeralDbDriver) {
                                await rm(dbPath, { force: true });
                                await rm(`${dbPath}-wal`, { force: true });
                                await rm(`${dbPath}-shm`, { force: true });
                            }
                            await rm(metaPath, { force: true });
                            if (embCachePath) {
                                await rm(embCachePath, { force: true });
                            }
                        });
                    });
                });
                return res.json({ ok: true, deleted: vaultId });
            }

            if (action === 'rename') {
                const oldSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.vaultId, 'vaultId');
                const newSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.newVaultId, 'newVaultId');
                if (oldSpec.vaultId === newSpec.vaultId) {
                    const sameErr = new Error(`Target vault '${newSpec.vaultId}' must differ from source vault.`);
                    sameErr.statusCode = 409;
                    throw sameErr;
                }
                const resyncEmb = await resolveMutationResyncEmbedder(req, req.body);

                const result = await withResourceLocks(
                    [`vault:${oldSpec.dbPath}`, `vault:${newSpec.dbPath}`],
                    async () => {
                        let newResolved;
                        await withDbOpenLocks([oldSpec.dbPath, newSpec.dbPath], async () => {
                            const existingOld = await assertExistingManagedVaultDir(oldSpec, 'Source vault');
                            const absentNew = await assertAbsentManagedVaultDir(newSpec);

                            await evictOpenIndexesForDbPaths([oldSpec.dbPath, newSpec.dbPath]);

                            // Pre-validate source sidecars BEFORE moving the vault directory so a symlinked
                            // or non-regular sidecar fails cleanly with zero partial on-disk state.
                            await withMetaLocks([oldSpec.metaPath, newSpec.metaPath], async () => {
                                await assertRegularOrAbsentSidecar(oldSpec.metaPath);
                                await assertRegularOrAbsentSidecar(oldSpec.embCachePath);

                                const copyAndRemoveTree = async () => {
                                    const walked = await collectVaultFilesSafe(existingOld.vaultDir, {
                                        onlyMarkdown: false,
                                        maxFiles: MAX_VAULT_EXPORT_FILES,
                                        maxTotalBytes: MAX_VAULT_EXPORT_BYTES,
                                    });
                                    await mkdir(absentNew.vaultDir, { recursive: true });
                                    try {
                                        for (const subDir of walked.dirs) {
                                            const dstDirAbs = await assertPathUnderRoot(
                                                absentNew.vaultDir,
                                                path.join(absentNew.vaultDir, subDir),
                                            );
                                            await mkdir(dstDirAbs, { recursive: true });
                                        }
                                        for (const file of walked.files) {
                                            const dstFileAbs = await assertPathUnderRoot(
                                                absentNew.vaultDir,
                                                path.join(absentNew.vaultDir, file.relPath),
                                            );
                                            await atomicWriteFile(dstFileAbs, file.rawBytes);
                                        }
                                    } catch (copyErr) {
                                        await rm(absentNew.vaultDir, { recursive: true, force: true }).catch(() => {});
                                        throw copyErr;
                                    }
                                    await rm(existingOld.vaultDir, { recursive: true, force: true });
                                };

                                if (RUNTIME_NAME === 'nimo' || isEphemeralDbDriver) {
                                    // Nimo VFS `renameSync` only handles files (not directories) and marks `.tmp-*` dirty.
                                    await copyAndRemoveTree();
                                } else {
                                    try {
                                        await rename(existingOld.vaultDir, absentNew.vaultDir);
                                    } catch (renameErr) {
                                        if (renameErr?.code === 'EXDEV') {
                                            await copyAndRemoveTree();
                                        } else {
                                            throw renameErr;
                                        }
                                    }
                                }

                                await moveSidecarFileSafe(oldSpec.metaPath, newSpec.metaPath);
                                if (oldSpec.embCachePath && newSpec.embCachePath) {
                                    await moveSidecarFileSafe(oldSpec.embCachePath, newSpec.embCachePath);
                                }
                            });

                            if (!isEphemeralDbDriver) {
                                await rm(oldSpec.dbPath, { force: true });
                                await rm(`${oldSpec.dbPath}-wal`, { force: true });
                                await rm(`${oldSpec.dbPath}-shm`, { force: true });
                                await rm(newSpec.dbPath, { force: true });
                                await rm(`${newSpec.dbPath}-wal`, { force: true });
                                await rm(`${newSpec.dbPath}-shm`, { force: true });
                            }

                            newResolved = {
                                vaultId: newSpec.vaultId,
                                vaultDir: absentNew.vaultDir,
                                dbPath: newSpec.dbPath,
                                isExternal: false,
                            };
                        });

                        // Re-index renamed vault AFTER releasing `withDbOpenLocks` (non-reentrant lock!).
                        if (!isEphemeralDbDriver) {
                            await mkdir(getUserIndexRoot(req), { recursive: true });
                        }
                        const lease = await acquireVaultIndexWithResolved(req, newResolved, resyncEmb, {
                            requireEmbeddings: false,
                        });
                        try {
                            const stats = lease.idx.getStats();
                            return {
                                ok: true,
                                oldVaultId: oldSpec.vaultId,
                                vaultId: newSpec.vaultId,
                                stats,
                            };
                        } finally {
                            lease.release();
                        }
                    },
                );
                return res.json(result);
            }

            if (action === 'duplicate') {
                const srcSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.vaultId, 'vaultId');
                const dstSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.newVaultId, 'newVaultId');
                if (srcSpec.vaultId === dstSpec.vaultId) {
                    const sameErr = new Error(`Target vault '${dstSpec.vaultId}' must differ from source vault.`);
                    sameErr.statusCode = 409;
                    throw sameErr;
                }
                const resyncEmb = await resolveMutationResyncEmbedder(req, req.body);

                const result = await withResourceLocks(
                    [`vault:${srcSpec.dbPath}`, `vault:${dstSpec.dbPath}`],
                    async () => {
                        const existingSrc = await assertExistingManagedVaultDir(srcSpec, 'Source vault');
                        const absentDst = await assertAbsentManagedVaultDir(dstSpec);

                        // Pre-validate source sidecars BEFORE creating target vault dir.
                        await assertRegularOrAbsentSidecar(srcSpec.metaPath);
                        await assertRegularOrAbsentSidecar(srcSpec.embCachePath);

                        const walked = await collectVaultFilesSafe(existingSrc.vaultDir, {
                            onlyMarkdown: true,
                            maxFiles: MAX_VAULT_EXPORT_FILES,
                            maxTotalBytes: MAX_VAULT_EXPORT_BYTES,
                        });

                        await mkdir(absentDst.vaultDir, { recursive: true });
                        const copiedFiles = [];
                        try {
                            for (const file of walked.files) {
                                const { cleanRel, targetAbs } = await validateNotePath(
                                    absentDst.vaultDir,
                                    file.relPath,
                                    { mustExist: false },
                                );
                                await atomicWriteFile(targetAbs, file.rawBytes);
                                copiedFiles.push(cleanRel);
                            }
                        } catch (copyErr) {
                            await rm(absentDst.vaultDir, { recursive: true, force: true }).catch(() => {});
                            throw copyErr;
                        }

                        await withMetaLocks([srcSpec.metaPath, dstSpec.metaPath], async () => {
                            const copiedSet = new Set(copiedFiles);
                            const srcMeta = await readVaultMeta(srcSpec.metaPath);
                            const filteredDisabled = srcMeta.disabledRelPaths.filter(p => copiedSet.has(p));
                            const filteredPinned = srcMeta.pinnedRelPaths.filter(p => copiedSet.has(p));
                            const filteredUnpinned = srcMeta.unpinnedRelPaths.filter(p => copiedSet.has(p));
                            if (filteredDisabled.length > 0 || filteredPinned.length > 0 || filteredUnpinned.length > 0) {
                                await writeVaultMetaAtomic(dstSpec.metaPath, {
                                    disabledRelPaths: filteredDisabled,
                                    pinnedRelPaths: filteredPinned,
                                    unpinnedRelPaths: filteredUnpinned,
                                });
                            } else {
                                await rm(dstSpec.metaPath, { force: true }).catch(() => {});
                            }
                        });

                        if (srcSpec.embCachePath && dstSpec.embCachePath) {
                            await copySidecarFileSafe(srcSpec.embCachePath, dstSpec.embCachePath);
                        }

                        await withDbOpenLocks([dstSpec.dbPath], async () => {
                            await evictOpenIndexesForDbPaths([dstSpec.dbPath]);
                            if (!isEphemeralDbDriver) {
                                await rm(dstSpec.dbPath, { force: true });
                                await rm(`${dstSpec.dbPath}-wal`, { force: true });
                                await rm(`${dstSpec.dbPath}-shm`, { force: true });
                            }
                        });

                        if (!isEphemeralDbDriver) {
                            await mkdir(getUserIndexRoot(req), { recursive: true });
                        }
                        const dstResolved = {
                            vaultId: dstSpec.vaultId,
                            vaultDir: absentDst.vaultDir,
                            dbPath: dstSpec.dbPath,
                            isExternal: false,
                        };
                        const lease = await acquireVaultIndexWithResolved(req, dstResolved, resyncEmb, {
                            requireEmbeddings: false,
                        });
                        try {
                            const stats = lease.idx.getStats();
                            return {
                                ok: true,
                                sourceVaultId: srcSpec.vaultId,
                                vaultId: dstSpec.vaultId,
                                copiedFiles,
                                copiedCount: copiedFiles.length,
                                stats,
                            };
                        } finally {
                            lease.release();
                        }
                    },
                );
                return res.json(result);
            }

            if (action === 'export') {
                const rawFormat = req.body?.format;
                if (typeof rawFormat !== 'string' || !ALLOWED_VAULT_EXPORT_FORMATS.has(rawFormat.trim().toLowerCase())) {
                    return res.status(400).json({
                        ok: false,
                        error: "Invalid export format. Allowed values: 'zip', 'lorebook', 'markdown'.",
                    });
                }
                const format = rawFormat.trim().toLowerCase();
                const includeSecrets = parseOptionalStrictBoolean(
                    req.body?.includeSecrets,
                    'includeSecrets',
                    format === 'zip',
                );
                const includeDisabled = parseOptionalStrictBoolean(
                    req.body?.includeDisabled,
                    'includeDisabled',
                    format !== 'markdown',
                );

                const rawExtPath = req.body?.externalPath;
                if (rawExtPath !== undefined && rawExtPath !== null && typeof rawExtPath !== 'string') {
                    return res.status(400).json({ ok: false, error: 'externalPath must be a string when provided.' });
                }
                const hasExternalPath = typeof rawExtPath === 'string' && rawExtPath.trim() !== '';
                let lockDbPath;
                let managedSpec = null;
                let extResolved = null;
                if (hasExternalPath) {
                    extResolved = await preflightExistingVaultPaths(req, req.body?.vaultId, rawExtPath);
                    if (!extResolved) {
                        const notFound = new Error('External vault directory not found.');
                        notFound.statusCode = 404;
                        throw notFound;
                    }
                    lockDbPath = extResolved.dbPath;
                } else {
                    managedSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.vaultId, 'vaultId');
                    lockDbPath = managedSpec.dbPath;
                }

                const result = await withResourceLocks([`vault:${lockDbPath}`], async () => {
                    const targetSpec = hasExternalPath
                        ? {
                            ...extResolved,
                            metaPath: await getVaultMetaPathNoCreate(req, extResolved.vaultId),
                        }
                        : await assertExistingManagedVaultDir(managedSpec, 'Vault');

                    const walked = await collectVaultFilesSafe(targetSpec.vaultDir, {
                        onlyMarkdown: true,
                        maxFiles: MAX_VAULT_EXPORT_FILES,
                        maxTotalBytes: MAX_VAULT_EXPORT_BYTES,
                    });
                    const meta = await readVaultMeta(targetSpec.metaPath);
                    const disabledSet = new Set(meta.disabledRelPaths);
                    const pinnedSet = new Set(meta.pinnedRelPaths);
                    const unpinnedSet = new Set(meta.unpinnedRelPaths);

                    const noteEntries = walked.files.map(file => ({
                        relPath: file.relPath,
                        rawBytes: file.rawBytes,
                        content: file.rawBytes.toString('utf8'),
                        mtimeMs: file.mtimeMs,
                        disabled: disabledSet.has(file.relPath),
                        pinned: pinnedSet.has(file.relPath),
                        unpinned: unpinnedSet.has(file.relPath),
                    }));

                    const candidateHostDirs = getDefaultHostDirs();

                    if (format === 'zip') {
                        const exported = exportVaultAsZip(noteEntries, {
                            includeSecrets,
                            includeDisabled,
                            candidateHostDirs,
                        });
                        if (exported.zipBytes.byteLength > MAX_VAULT_EXPORT_BYTES) {
                            const sizeErr = new Error(`Vault export exceeds maximum size limit (${MAX_VAULT_EXPORT_BYTES} bytes).`);
                            sizeErr.statusCode = 413;
                            throw sizeErr;
                        }
                        return {
                            ok: true,
                            vaultId: targetSpec.vaultId,
                            format,
                            filename: `${targetSpec.vaultId}.zip`,
                            mimeType: 'application/zip',
                            encoding: 'base64',
                            data: exported.zipBytes.toString('base64'),
                            exportedCount: exported.exportedCount,
                            skippedSecretCount: exported.skippedSecretCount,
                            secretCount: exported.secretCount,
                            skippedDisabledCount: exported.skippedDisabledCount,
                            byteLength: exported.zipBytes.byteLength,
                        };
                    }

                    if (format === 'lorebook') {
                        const exported = exportVaultAsLorebook(noteEntries, {
                            includeSecrets,
                            includeDisabled,
                            candidateHostDirs,
                        });
                        const byteLength = Buffer.byteLength(exported.jsonText, 'utf8');
                        if (byteLength > MAX_VAULT_EXPORT_BYTES) {
                            const sizeErr = new Error(`Vault export exceeds maximum size limit (${MAX_VAULT_EXPORT_BYTES} bytes).`);
                            sizeErr.statusCode = 413;
                            throw sizeErr;
                        }
                        return {
                            ok: true,
                            vaultId: targetSpec.vaultId,
                            format,
                            filename: `${targetSpec.vaultId}-lorebook.json`,
                            mimeType: 'application/json',
                            encoding: 'utf8',
                            data: exported.jsonText,
                            exportedCount: exported.exportedCount,
                            skippedSecretCount: exported.skippedSecretCount,
                            secretCount: exported.secretCount,
                            skippedDisabledCount: exported.skippedDisabledCount,
                            byteLength,
                        };
                    }

                    const exported = exportVaultAsMarkdown(noteEntries, {
                        vaultId: targetSpec.vaultId,
                        includeSecrets,
                        includeDisabled,
                        candidateHostDirs,
                    });
                    const byteLength = Buffer.byteLength(exported.markdown, 'utf8');
                    if (byteLength > MAX_VAULT_EXPORT_BYTES) {
                        const sizeErr = new Error(`Vault export exceeds maximum size limit (${MAX_VAULT_EXPORT_BYTES} bytes).`);
                        sizeErr.statusCode = 413;
                        throw sizeErr;
                    }
                    return {
                        ok: true,
                        vaultId: targetSpec.vaultId,
                        format,
                        filename: `${targetSpec.vaultId}-handbook.md`,
                        mimeType: 'text/markdown; charset=utf-8',
                        encoding: 'utf8',
                        data: exported.markdown,
                        exportedCount: exported.exportedCount,
                        skippedSecretCount: exported.skippedSecretCount,
                        secretCount: exported.secretCount,
                        skippedDisabledCount: exported.skippedDisabledCount,
                        byteLength,
                    };
                });
                return res.json(result);
            }

            if (action !== 'list') {
                return res.status(400).json({
                    ok: false,
                    error: `Invalid vault action '${action}'. Allowed values: 'list', 'create', 'delete', 'rename', 'duplicate', 'export'.`,
                });
            }

            let vaults = [];
            try {
                const entries = await readdir(vaultsRoot, { withFileTypes: true });
                vaults = entries
                    .filter(e => e.isDirectory() && !e.isSymbolicLink() && SAFE_VAULT_ID_RE.test(e.name))
                    .map(e => e.name)
                    .sort();
            } catch (err) {
                if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
            }
            return res.json({ ok: true, vaults });
        } catch (err) {
            return sendError(res, err);
        }
    });

    function buildVaultBrowserFtsQuery(rawQuery) {
        const tokens = [...String(rawQuery ?? '').matchAll(/[\p{L}\p{N}]+/gu)]
            .map(m => m[0].toLowerCase())
            .filter(Boolean)
            .slice(0, 12);
        if (tokens.length === 0) return '';
        return tokens.map(tok => `"${tok}"*`).join(' AND ');
    }

    function formatBodySearchSnippet(rawBody, rawQuery, ftsSnippet = '') {
        const cleanLine = text => String(text ?? '')
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/^#{1,6}\s+/gm, '')
            .replace(/[*_`~]+/g, '')
            .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
            .replace(/\[\[([^\]]+)\]\]/g, '$1')
            .replace(/\s+/g, ' ')
            .trim();

        const cleanedFts = cleanLine(ftsSnippet);
        const bodyClean = cleanLine(rawBody);
        const needle = String(rawQuery ?? '').trim().toLowerCase();
        if (bodyClean && needle) {
            const idxPos = bodyClean.toLowerCase().indexOf(needle);
            if (idxPos >= 0) {
                const start = Math.max(0, idxPos - 36);
                const end = Math.min(bodyClean.length, idxPos + needle.length + 64);
                const prefix = start > 0 ? '\u2026' : '';
                const suffix = end < bodyClean.length ? '\u2026' : '';
                return `${prefix}${bodyClean.slice(start, end).trim()}${suffix}`;
            }
        }
        if (cleanedFts) {
            return cleanedFts.length > 120 ? `${cleanedFts.slice(0, 117).trim()}\u2026` : cleanedFts;
        }
        if (!bodyClean) return '';
        return bodyClean.length > 120 ? `${bodyClean.slice(0, 117).trim()}\u2026` : bodyClean;
    }

    router.post('/notes/list', async (req, res) => {
        try {
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    await idx.ensureFresh({ requireEmbeddings: false });
                    const rawNotes = idx.listPagesWithSummary();
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const disabledSet = new Set(meta.disabledRelPaths);
                    const pinnedSet = new Set(meta.pinnedRelPaths);
                    const unpinnedSet = new Set(meta.unpinnedRelPaths);
                    const mtimes = await Promise.all(
                        rawNotes.map(async row => {
                            try {
                                const st = await lstat(path.join(idx.vaultDir, row.rel_path));
                                return Math.max(0, Math.round(Number(st.mtimeMs) || 0));
                            } catch {
                                return 0;
                            }
                        }),
                    );
                    let pinnedNoteCount = 0;
                    let pinnedTokenEstimate = 0;
                    const notes = rawNotes.map((row, rowIdx) => {
                        const ragEnabled = Number(row.rag_enabled ?? 1) !== 0;
                        const disabled = disabledSet.has(row.rel_path);
                        const yamlConstant = Number(row.is_constant ?? 0) !== 0;
                        const pinned = pinnedSet.has(row.rel_path) || (yamlConstant && !unpinnedSet.has(row.rel_path));
                        const tokenEstimate = Math.max(0, Number(row.token_estimate ?? 0) || 0);
                        const aliases = Array.isArray(row.aliases) ? row.aliases : [];
                        const tags = Array.isArray(row.tags) ? row.tags : [];
                        const knownBy = Array.isArray(row.knownBy) ? row.knownBy : [];
                        const mtimeMs = mtimes[rowIdx] ?? 0;
                        if (ragEnabled && !disabled && pinned) {
                            pinnedNoteCount += 1;
                            pinnedTokenEstimate += tokenEstimate;
                        }
                        return {
                            ...row,
                            aliases,
                            tags,
                            knownBy,
                            mtimeMs,
                            token_estimate: tokenEstimate,
                            tokenEstimate,
                            ragEnabled,
                            disabled,
                            yamlConstant,
                            pinned,
                        };
                    });
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        stats: idx.getStats(),
                        disabledRelPaths: meta.disabledRelPaths,
                        pinnedRelPaths: meta.pinnedRelPaths,
                        unpinnedRelPaths: meta.unpinnedRelPaths,
                        pinnedNoteCount,
                        pinnedTokenEstimate,
                        notes,
                    };
                },
            );
            res.json(payload);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/notes/search', async (req, res) => {
        try {
            const rawQuery = String(req.body?.query ?? '').trim().slice(0, 240);
            if (rawQuery.length < 2) {
                return res.json({
                    ok: true,
                    vaultId: String(req.body?.vaultId ?? ''),
                    query: rawQuery,
                    matches: [],
                });
            }
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    await idx.ensureFresh({ requireEmbeddings: false });
                    const byRelPath = new Map();
                    const ftsExpr = buildVaultBrowserFtsQuery(rawQuery);
                    if (ftsExpr) {
                        const ftsRows = idx.db
                            .prepare(`
                                SELECT
                                    p.rel_path,
                                    s.heading_path,
                                    s.raw_body,
                                    snippet(sections_fts, 4, '', '', '\u2026', 14) AS fts_snippet,
                                    (-bm25(sections_fts, 0.0, 4.0, 3.0, 2.0, 1.5)) AS fts_score
                                FROM sections_fts
                                JOIN sections s ON s.section_id = sections_fts.section_id
                                JOIN pages p ON p.page_id = s.page_id
                                WHERE sections_fts MATCH ?
                                ORDER BY bm25(sections_fts, 0.0, 4.0, 3.0, 2.0, 1.5) ASC
                                LIMIT 200
                            `)
                            .all(ftsExpr);
                        for (const row of ftsRows) {
                            const rel = String(row.rel_path ?? '');
                            if (!rel) continue;
                            const score = Math.max(0.05, Number(row.fts_score ?? 0) || 0.05);
                            const prev = byRelPath.get(rel);
                            if (!prev || score > prev.score) {
                                byRelPath.set(rel, {
                                    rel_path: rel,
                                    score: Number(score.toFixed(4)),
                                    heading_path: String(row.heading_path ?? ''),
                                    snippet: formatBodySearchSnippet(row.raw_body, rawQuery, row.fts_snippet),
                                });
                            }
                        }
                    }

                    const lowerNeedle = rawQuery.toLowerCase();
                    const substrRows = idx.db
                        .prepare(`
                            SELECT
                                p.rel_path,
                                s.heading_path,
                                s.raw_body
                            FROM sections s
                            JOIN pages p ON p.page_id = s.page_id
                            WHERE INSTR(LOWER(s.raw_body), ?) > 0
                               OR INSTR(LOWER(s.heading_path), ?) > 0
                            ORDER BY s.section_ord ASC
                            LIMIT 200
                        `)
                        .all(lowerNeedle, lowerNeedle);
                    for (const row of substrRows) {
                        const rel = String(row.rel_path ?? '');
                        if (!rel || byRelPath.has(rel)) continue;
                        byRelPath.set(rel, {
                            rel_path: rel,
                            score: 1.0,
                            heading_path: String(row.heading_path ?? ''),
                            snippet: formatBodySearchSnippet(row.raw_body, rawQuery, ''),
                        });
                    }

                    const matches = [...byRelPath.values()].sort(
                        (a, b) => b.score - a.score || a.rel_path.localeCompare(b.rel_path),
                    );
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        query: rawQuery,
                        matches,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/notes/pin', async (req, res) => {
        try {
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    const { cleanRel } = await validateNotePath(resolved.vaultDir, req.body?.relPath, { mustExist: false });
                    await idx.ensureFresh({ requireEmbeddings: false });
                    const pageRow = idx.db
                        .prepare('SELECT is_constant FROM pages WHERE rel_path = ?')
                        .get(cleanRel);
                    const yamlConstant = Number(pageRow?.is_constant ?? 0) !== 0;
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const result = await withMetaLock(metaPath, async () => {
                        const meta = await readVaultMeta(metaPath);
                        const pinnedSet = new Set(meta.pinnedRelPaths);
                        const unpinnedSet = new Set(meta.unpinnedRelPaths);
                        const curPinned = pinnedSet.has(cleanRel) || (yamlConstant && !unpinnedSet.has(cleanRel));
                        const nextPinned = typeof req.body?.pinned === 'boolean'
                            ? req.body.pinned
                            : !curPinned;
                        if (yamlConstant) {
                            pinnedSet.delete(cleanRel);
                            if (nextPinned) {
                                unpinnedSet.delete(cleanRel);
                            } else {
                                unpinnedSet.add(cleanRel);
                            }
                        } else {
                            unpinnedSet.delete(cleanRel);
                            if (nextPinned) {
                                pinnedSet.add(cleanRel);
                            } else {
                                pinnedSet.delete(cleanRel);
                            }
                        }
                        const updatedMeta = await writeVaultMetaAtomic(metaPath, {
                            disabledRelPaths: meta.disabledRelPaths,
                            pinnedRelPaths: [...pinnedSet],
                            unpinnedRelPaths: [...unpinnedSet],
                        });
                        const { pinnedNoteCount, pinnedTokenEstimate } = computeVaultPinnedStats(idx, updatedMeta);
                        return {
                            nextPinned,
                            pinnedRelPaths: updatedMeta.pinnedRelPaths,
                            unpinnedRelPaths: updatedMeta.unpinnedRelPaths,
                            pinnedNoteCount,
                            pinnedTokenEstimate,
                        };
                    });
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        relPath: cleanRel,
                        pinned: result.nextPinned,
                        yamlConstant,
                        pinnedRelPaths: result.pinnedRelPaths,
                        unpinnedRelPaths: result.unpinnedRelPaths,
                        pinnedNoteCount: result.pinnedNoteCount,
                        pinnedTokenEstimate: result.pinnedTokenEstimate,
                    };
                },
            );
            res.json(payload);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/notes/toggle', async (req, res) => {
        try {
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    const { cleanRel } = await validateNotePath(resolved.vaultDir, req.body?.relPath, { mustExist: false });
                    await idx.ensureFresh({ requireEmbeddings: false });
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const result = await withMetaLock(metaPath, async () => {
                        const meta = await readVaultMeta(metaPath);
                        const disabledSet = new Set(meta.disabledRelPaths);
                        const nextDisabled = typeof req.body?.disabled === 'boolean'
                            ? req.body.disabled
                            : !disabledSet.has(cleanRel);
                        if (nextDisabled) {
                            disabledSet.add(cleanRel);
                        } else {
                            disabledSet.delete(cleanRel);
                        }
                        const updatedMeta = await writeVaultMetaAtomic(metaPath, {
                            disabledRelPaths: [...disabledSet],
                            pinnedRelPaths: meta.pinnedRelPaths,
                            unpinnedRelPaths: meta.unpinnedRelPaths,
                        });
                        const { pinnedNoteCount, pinnedTokenEstimate } = computeVaultPinnedStats(idx, updatedMeta);
                        return {
                            nextDisabled,
                            disabledRelPaths: updatedMeta.disabledRelPaths,
                            pinnedNoteCount,
                            pinnedTokenEstimate,
                        };
                    });
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        relPath: cleanRel,
                        disabled: result.nextDisabled,
                        disabledRelPaths: result.disabledRelPaths,
                        pinnedNoteCount: result.pinnedNoteCount,
                        pinnedTokenEstimate: result.pinnedTokenEstimate,
                    };
                },
            );
            res.json(payload);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/notes/read', async (req, res) => {
        try {
            const resolved = await resolveVaultPaths(req, req.body?.vaultId, req.body?.externalPath);
            const { cleanRel, targetAbs } = await validateNotePath(resolved.vaultDir, req.body?.relPath, { mustExist: true });
            const content = await readFile(targetAbs, 'utf8');
            res.json({ ok: true, vaultId: resolved.vaultId, relPath: cleanRel, content });
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/notes/inspect', async (req, res) => {
        try {
            const rawBodyContent = req.body?.content;
            if (rawBodyContent !== undefined && rawBodyContent !== null && typeof rawBodyContent !== 'string') {
                return res.status(400).json({ ok: false, error: 'content must be a string when provided.' });
            }

            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    await idx.ensureFresh({ requireEmbeddings: false });

                    let cleanRel;
                    let content;
                    if (typeof rawBodyContent === 'string') {
                        const rawRel = req.body?.relPath;
                        if (rawRel !== undefined && rawRel !== null && String(rawRel).trim() !== '') {
                            const validated = await validateNotePath(resolved.vaultDir, rawRel, { mustExist: false });
                            cleanRel = validated.cleanRel;
                        } else {
                            cleanRel = 'note.md';
                        }
                        content = rawBodyContent;
                    } else {
                        const validated = await validateNotePath(resolved.vaultDir, req.body?.relPath, { mustExist: true });
                        cleanRel = validated.cleanRel;
                        content = await readFile(validated.targetAbs, 'utf8');
                    }

                    const parsed = inspectMarkdownNote({
                        relPath: cleanRel,
                        content,
                        maxSectionTokens: idx.maxSectionTokens,
                        candidateHostDirs: idx.candidateHostDirs,
                    });

                    const pageRows = idx.listPagesWithSummary();
                    const mappedPages = pageRows.map(row => ({
                        pageId: row.page_id,
                        relPath: row.rel_path,
                        title: row.title,
                        titleKey: row.title_key,
                        entityType: row.entity_type,
                        aliases: Array.isArray(row.aliases) ? row.aliases : [],
                        visibility: row.visibility,
                    }));
                    const { byId, byLookupKey } = buildPageLookupMaps(mappedPages);
                    const vaultTargets = mappedPages.map(p => ({
                        relPath: p.relPath,
                        title: p.title,
                        entityType: p.entityType,
                        aliases: p.aliases,
                        visibility: p.visibility,
                    }));

                    const fmForLinks = { ...parsed.properties.extraProperties };
                    for (const rel of parsed.properties.relations) {
                        const wrapped = `[[${rel.target}]]`;
                        if (Object.prototype.hasOwnProperty.call(fmForLinks, rel.predicate)) {
                            const existing = fmForLinks[rel.predicate];
                            fmForLinks[rel.predicate] = Array.isArray(existing) ? [...existing, wrapped] : [existing, wrapped];
                        } else {
                            fmForLinks[rel.predicate] = wrapped;
                        }
                    }
                    const rawOutgoing = extractLinksFromNote(fmForLinks, parsed.body);
                    const outgoingLinks = rawOutgoing.map(link => {
                        const targetPage = byLookupKey.get(link.targetKey) ?? null;
                        return {
                            targetRaw: link.targetRaw,
                            targetKey: link.targetKey,
                            relationType: link.relationType,
                            resolved: Boolean(targetPage),
                            targetRelPath: targetPage?.relPath ?? null,
                            targetTitle: targetPage?.title ?? null,
                            targetEntityType: targetPage?.entityType ?? null,
                        };
                    });

                    const fileStem = path.basename(cleanRel, '.md');
                    const effectiveTitle = String(
                        parsed.properties.title || extractFirstH1OutsideFences(parsed.body) || fileStem,
                    ).trim() || fileStem;
                    const targetKeys = new Set();
                    const addTargetKey = raw => {
                        const k = normalizeLookupKey(raw);
                        if (k) targetKeys.add(k);
                    };
                    addTargetKey(effectiveTitle);
                    addTargetKey(cleanRel);
                    addTargetKey(parsed.properties.id);
                    for (const alias of parsed.properties.aliases) {
                        addTargetKey(alias);
                    }
                    const indexedRow = mappedPages.find(p => p.relPath === cleanRel);
                    if (indexedRow) {
                        addTargetKey(indexedRow.pageId);
                        if (indexedRow.titleKey) targetKeys.add(indexedRow.titleKey);
                        for (const alias of indexedRow.aliases) {
                            addTargetKey(alias);
                        }
                    }

                    const backlinks = [];
                    if (targetKeys.size > 0) {
                        const keysArr = [...targetKeys];
                        const placeholders = keysArr.map(() => '?').join(', ');
                        const linkRows = idx.db.prepare(`
                            SELECT from_page_id, relation_type
                            FROM page_links
                            WHERE to_target_key IN (${placeholders})
                        `).all(...keysArr);
                        const seenBacklinks = new Set();
                        for (const linkRow of linkRows) {
                            const fromPage = byId.get(linkRow.from_page_id);
                            if (!fromPage || fromPage.relPath === cleanRel) continue;
                            const relType = String(linkRow.relation_type || 'mentions');
                            const dedupeKey = `${fromPage.relPath}::${relType}`;
                            if (seenBacklinks.has(dedupeKey)) continue;
                            seenBacklinks.add(dedupeKey);
                            backlinks.push({
                                relPath: fromPage.relPath,
                                title: fromPage.title,
                                entityType: fromPage.entityType,
                                relationType: relType,
                            });
                        }
                        backlinks.sort((a, b) => a.relPath.localeCompare(b.relPath) || a.relationType.localeCompare(b.relationType));
                    }

                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        relPath: cleanRel,
                        content,
                        parsed,
                        outgoingLinks,
                        backlinks,
                        vaultTargets,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/notes/compose', async (req, res) => {
        try {
            const rawExisting = req.body?.existingRawContent;
            if (rawExisting !== undefined && typeof rawExisting !== 'string') {
                return res.status(400).json({ ok: false, error: 'existingRawContent must be a string when provided.' });
            }
            const rawProps = req.body?.properties;
            if (rawProps !== undefined && (rawProps === null || typeof rawProps !== 'object' || Array.isArray(rawProps))) {
                return res.status(400).json({ ok: false, error: 'properties must be a plain object when provided.' });
            }
            const rawBody = req.body?.body;
            if (rawBody !== undefined && typeof rawBody !== 'string') {
                return res.status(400).json({ ok: false, error: 'body must be a string when provided.' });
            }

            const result = composeMarkdownNote({
                existingRawContent: rawExisting ?? '',
                properties: rawProps ?? {},
                body: rawBody ?? '',
                candidateHostDirs: getDefaultHostDirs(),
            });
            return res.json({
                ok: true,
                content: result.content,
                parsed: result.parsed,
            });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/notes/upsert', async (req, res) => {
        try {
            const notes = Array.isArray(req.body?.notes)
                ? req.body.notes
                : (req.body?.relPath ? [{ relPath: req.body.relPath, content: req.body.content }] : []);

            if (notes.length === 0) {
                return res.status(400).json({ ok: false, error: 'Expected non-empty notes array or { relPath, content }.' });
            }

            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const written = [];
                    for (const item of notes) {
                        const { cleanRel, targetAbs } = await validateNotePath(resolved.vaultDir, item?.relPath, { mustExist: false });
                        await atomicWriteMarkdown(targetAbs, item?.content ?? '');
                        written.push(cleanRel);
                    }

                    const syncResult = req.body?.sync === false ? idx.getStats() : await idx.syncVault();
                    return { ok: true, vaultId: resolved.vaultId, written, sync: syncResult };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/notes/delete', async (req, res) => {
        try {
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const { cleanRel, targetAbs } = await validateNotePath(resolved.vaultDir, req.body?.relPath, { mustExist: false });
                    try {
                        await unlink(targetAbs);
                    } catch (err) {
                        if (err?.code !== 'ENOENT') throw err;
                    }
                    const syncResult = await idx.syncVault();
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    await withMetaLock(metaPath, async () => {
                        const meta = await readVaultMeta(metaPath);
                        const hasDisabled = meta.disabledRelPaths.includes(cleanRel);
                        const hasPinned = meta.pinnedRelPaths.includes(cleanRel);
                        const hasUnpinned = meta.unpinnedRelPaths.includes(cleanRel);
                        if (hasDisabled || hasPinned || hasUnpinned) {
                            await writeVaultMetaAtomic(metaPath, {
                                disabledRelPaths: meta.disabledRelPaths.filter(p => p !== cleanRel),
                                pinnedRelPaths: meta.pinnedRelPaths.filter(p => p !== cleanRel),
                                unpinnedRelPaths: meta.unpinnedRelPaths.filter(p => p !== cleanRel),
                            });
                        }
                    });
                    return { ok: true, vaultId: resolved.vaultId, deleted: cleanRel, sync: syncResult };
                },
            );
            res.json(payload);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/notes/duplicate', async (req, res) => {
        try {
            const rawRelPath = req.body?.relPath;
            if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
                return res.status(400).json({ ok: false, error: 'relPath must be a non-empty string.' });
            }
            const rawNewRelPath = req.body?.newRelPath;
            if (rawNewRelPath !== undefined && rawNewRelPath !== null && typeof rawNewRelPath !== 'string') {
                return res.status(400).json({ ok: false, error: 'newRelPath must be a string when provided.' });
            }
            const rawExtPath = req.body?.externalPath;
            if (rawExtPath !== undefined && rawExtPath !== null && typeof rawExtPath !== 'string') {
                return res.status(400).json({ ok: false, error: 'externalPath must be a string when provided.' });
            }
            const resyncEmb = await resolveMutationResyncEmbedder(req, req.body);

            const hasExternalPath = typeof rawExtPath === 'string' && rawExtPath.trim() !== '';
            let lockDbPath;
            let managedSpec = null;
            let extResolved = null;
            if (hasExternalPath) {
                extResolved = await preflightExistingVaultPaths(req, req.body?.vaultId, rawExtPath);
                if (!extResolved) {
                    const notFound = new Error('External vault directory not found.');
                    notFound.statusCode = 404;
                    throw notFound;
                }
                lockDbPath = extResolved.dbPath;
            } else {
                managedSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.vaultId, 'vaultId');
                lockDbPath = managedSpec.dbPath;
            }

            const payload = await withResourceLocks([`vault:${lockDbPath}`], async () => {
                let targetResolved;
                if (hasExternalPath) {
                    targetResolved = extResolved;
                } else {
                    const existing = await assertExistingManagedVaultDir(managedSpec, 'Vault');
                    targetResolved = {
                        vaultId: existing.vaultId,
                        vaultDir: existing.vaultDir,
                        dbPath: existing.dbPath,
                        isExternal: false,
                    };
                }
                const src = await validateNotePath(targetResolved.vaultDir, rawRelPath, { mustExist: true });
                const srcStat = await lstat(src.targetAbs);
                if (srcStat.size > MAX_NOTE_OPERATION_BYTES) {
                    const sizeErr = new Error(
                        `Note '${src.cleanRel}' exceeds maximum allowed size (${MAX_NOTE_OPERATION_BYTES} bytes).`,
                    );
                    sizeErr.statusCode = 413;
                    throw sizeErr;
                }

                let dest;
                let copyNum = null;
                const explicitNewRel = typeof rawNewRelPath === 'string' ? rawNewRelPath.trim() : '';
                if (explicitNewRel) {
                    dest = await validateNotePath(targetResolved.vaultDir, explicitNewRel, { mustExist: false });
                    let destExists = false;
                    try {
                        await lstat(dest.targetAbs);
                        destExists = true;
                    } catch (err) {
                        if (err?.code !== 'ENOENT') throw err;
                    }
                    if (destExists) {
                        const conflict = new Error(`Target note '${dest.cleanRel}' already exists.`);
                        conflict.statusCode = 409;
                        throw conflict;
                    }
                } else {
                    const allocated = await findUniqueSiblingNotePath(targetResolved.vaultDir, src.cleanRel);
                    dest = { cleanRel: allocated.cleanRel, targetAbs: allocated.targetAbs };
                    copyNum = allocated.copyNum;
                }

                const rawContent = await readFile(src.targetAbs, 'utf8');
                const duplicatedContent = buildDuplicatedNoteContent({
                    rawContent,
                    sourceRelPath: src.cleanRel,
                    targetRelPath: dest.cleanRel,
                    copyNum,
                    extractFirstH1: extractFirstH1OutsideFences,
                });

                await atomicWriteMarkdown(dest.targetAbs, duplicatedContent);

                if (!isEphemeralDbDriver) {
                    await mkdir(getUserIndexRoot(req), { recursive: true });
                }
                const lease = await acquireExistingOrOpenVaultIndex(req, targetResolved, resyncEmb, {
                    requireEmbeddings: false,
                });
                try {
                    const syncResult = await lease.idx.syncVault();
                    const metaPath = await getVaultMetaPathNoCreate(req, targetResolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const disabledSet = new Set(meta.disabledRelPaths);
                    const pinnedSet = new Set(meta.pinnedRelPaths);
                    const unpinnedSet = new Set(meta.unpinnedRelPaths);

                    let mtimeMs = 0;
                    try {
                        const dstStat = await lstat(dest.targetAbs);
                        mtimeMs = Math.max(0, Math.round(Number(dstStat.mtimeMs) || 0));
                    } catch {
                        mtimeMs = 0;
                    }

                    const row = lease.idx.listPagesWithSummary().find(r => r.rel_path === dest.cleanRel);
                    let note;
                    if (row) {
                        const ragEnabled = Number(row.rag_enabled ?? 1) !== 0;
                        const disabled = disabledSet.has(row.rel_path);
                        const yamlConstant = Number(row.is_constant ?? 0) !== 0;
                        const pinned = pinnedSet.has(row.rel_path) || (yamlConstant && !unpinnedSet.has(row.rel_path));
                        const tokenEstimate = Math.max(0, Number(row.token_estimate ?? 0) || 0);
                        note = {
                            ...row,
                            relPath: row.rel_path,
                            aliases: Array.isArray(row.aliases) ? row.aliases : [],
                            tags: Array.isArray(row.tags) ? row.tags : [],
                            knownBy: Array.isArray(row.knownBy) ? row.knownBy : [],
                            mtimeMs,
                            token_estimate: tokenEstimate,
                            tokenEstimate,
                            ragEnabled,
                            disabled,
                            yamlConstant,
                            pinned,
                        };
                    } else {
                        const parsed = inspectMarkdownNote({
                            relPath: dest.cleanRel,
                            content: duplicatedContent,
                            candidateHostDirs: getDefaultHostDirs(),
                        });
                        const fileStem = path.posix.basename(dest.cleanRel, path.posix.extname(dest.cleanRel));
                        note = {
                            rel_path: dest.cleanRel,
                            relPath: dest.cleanRel,
                            title: parsed.properties.title || extractFirstH1OutsideFences(parsed.body) || fileStem,
                            entity_type: parsed.properties.type,
                            visibility: parsed.properties.visibility,
                            summary: parsed.properties.summary,
                            aliases: parsed.properties.aliases,
                            tags: parsed.properties.tags,
                            knownBy: parsed.properties.knownBy,
                            mtimeMs,
                            token_estimate: parsed.totalTokens,
                            tokenEstimate: parsed.totalTokens,
                            ragEnabled: parsed.properties.rag,
                            disabled: disabledSet.has(dest.cleanRel),
                            yamlConstant: parsed.properties.constant,
                            pinned: parsed.properties.constant && !unpinnedSet.has(dest.cleanRel),
                        };
                    }

                    return {
                        ok: true,
                        vaultId: targetResolved.vaultId,
                        sourceRelPath: src.cleanRel,
                        relPath: dest.cleanRel,
                        note,
                        sync: syncResult,
                    };
                } finally {
                    lease.release();
                }
            });

            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/notes/transfer', async (req, res) => {
        try {
            const srcSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.sourceVaultId, 'sourceVaultId');
            const dstSpec = await resolveManagedVaultSpecNoCreate(req, req.body?.targetVaultId, 'targetVaultId');

            const rawRelPath = req.body?.relPath;
            if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
                return res.status(400).json({ ok: false, error: 'relPath must be a non-empty string.' });
            }
            const rawTargetRelPath = req.body?.targetRelPath;
            if (rawTargetRelPath !== undefined && rawTargetRelPath !== null && typeof rawTargetRelPath !== 'string') {
                return res.status(400).json({ ok: false, error: 'targetRelPath must be a string when provided.' });
            }

            const rawMode = req.body?.mode;
            if (rawMode !== undefined && rawMode !== null && typeof rawMode !== 'string') {
                return res.status(400).json({ ok: false, error: "mode must be 'copy' or 'move'." });
            }
            const mode = String(rawMode ?? '').trim().toLowerCase() || 'copy';
            if (mode !== 'copy' && mode !== 'move') {
                return res.status(400).json({ ok: false, error: `Invalid transfer mode '${mode}'. Allowed values: 'copy', 'move'.` });
            }

            const overwrite = parseOptionalStrictBoolean(req.body?.overwrite, 'overwrite', false);
            const autoRename = parseOptionalStrictBoolean(req.body?.autoRename, 'autoRename', false);
            if (overwrite && autoRename) {
                return res.status(400).json({
                    ok: false,
                    error: 'Cannot combine overwrite: true with autoRename: true.',
                });
            }

            const resyncEmb = await resolveMutationResyncEmbedder(req, req.body);

            // Sorted multi-vault lock order (`withResourceLocks` deduplicates & sorts keys lexicographically).
            const payload = await withResourceLocks(
                [`vault:${srcSpec.dbPath}`, `vault:${dstSpec.dbPath}`],
                async () => {
                    const existingSrc = await assertExistingManagedVaultDir(srcSpec, 'Source vault');
                    const existingDst = await assertExistingManagedVaultDir(dstSpec, 'Target vault');

                    const src = await validateNotePath(existingSrc.vaultDir, rawRelPath, { mustExist: true });
                    const srcStat = await lstat(src.targetAbs);
                    if (srcStat.size > MAX_NOTE_OPERATION_BYTES) {
                        const sizeErr = new Error(
                            `Note '${src.cleanRel}' exceeds maximum allowed size (${MAX_NOTE_OPERATION_BYTES} bytes).`,
                        );
                        sizeErr.statusCode = 413;
                        throw sizeErr;
                    }

                    const requestedDestRel = (typeof rawTargetRelPath === 'string' && rawTargetRelPath.trim())
                        ? rawTargetRelPath.trim()
                        : src.cleanRel;
                    let dst = await validateNotePath(existingDst.vaultDir, requestedDestRel, { mustExist: false });

                    let dstStat = null;
                    try {
                        dstStat = await lstat(dst.targetAbs);
                    } catch (err) {
                        if (err?.code !== 'ENOENT') throw err;
                    }

                    const isSameTarget = (
                        src.targetAbs === dst.targetAbs
                        || (
                            dstStat !== null
                            && srcStat.ino !== 0
                            && srcStat.dev === dstStat.dev
                            && srcStat.ino === dstStat.ino
                        )
                    );

                    let overwrote = false;
                    let renamed = false;

                    if (isSameTarget) {
                        if (autoRename && mode === 'copy') {
                            const allocated = await findUniqueSiblingNotePath(existingDst.vaultDir, dst.cleanRel);
                            dst = { cleanRel: allocated.cleanRel, targetAbs: allocated.targetAbs };
                            renamed = true;
                        } else {
                            const selfErr = new Error(
                                `Source and destination refer to the same note '${src.cleanRel}' in vault '${srcSpec.vaultId}'.`,
                            );
                            selfErr.statusCode = 409;
                            throw selfErr;
                        }
                    } else if (dstStat !== null) {
                        if (autoRename) {
                            const allocated = await findUniqueSiblingNotePath(existingDst.vaultDir, dst.cleanRel);
                            dst = { cleanRel: allocated.cleanRel, targetAbs: allocated.targetAbs };
                            renamed = true;
                        } else if (overwrite) {
                            overwrote = true;
                        } else {
                            const conflict = new Error(
                                `Target note '${dst.cleanRel}' already exists in vault '${dstSpec.vaultId}'.`,
                            );
                            conflict.statusCode = 409;
                            throw conflict;
                        }
                    }

                    const rawBytes = await readFile(src.targetAbs);
                    await atomicWriteFile(dst.targetAbs, rawBytes);

                    // Remove source on 'move' ONLY after destination write succeeds.
                    if (mode === 'move') {
                        if (src.targetAbs !== dst.targetAbs) {
                            await unlink(src.targetAbs);
                        }
                    }

                    // Propagate/clean per-note meta flags under sorted multi-meta lock.
                    await withMetaLocks([srcSpec.metaPath, dstSpec.metaPath], async () => {
                        const sameMeta = srcSpec.metaPath === dstSpec.metaPath;
                        const srcMeta = await readVaultMeta(srcSpec.metaPath);
                        const srcDisabled = srcMeta.disabledRelPaths.includes(src.cleanRel);
                        const srcPinned = srcMeta.pinnedRelPaths.includes(src.cleanRel);
                        const srcUnpinned = srcMeta.unpinnedRelPaths.includes(src.cleanRel);
                        const srcHasAny = srcDisabled || srcPinned || srcUnpinned;

                        if (sameMeta) {
                            const disabledSet = new Set(srcMeta.disabledRelPaths);
                            const pinnedSet = new Set(srcMeta.pinnedRelPaths);
                            const unpinnedSet = new Set(srcMeta.unpinnedRelPaths);
                            const dstHadAny = disabledSet.has(dst.cleanRel)
                                || pinnedSet.has(dst.cleanRel)
                                || unpinnedSet.has(dst.cleanRel);
                            if (srcHasAny || (overwrote && dstHadAny)) {
                                if (mode === 'move') {
                                    disabledSet.delete(src.cleanRel);
                                    pinnedSet.delete(src.cleanRel);
                                    unpinnedSet.delete(src.cleanRel);
                                }
                                if (srcDisabled) disabledSet.add(dst.cleanRel);
                                else disabledSet.delete(dst.cleanRel);
                                if (srcPinned) pinnedSet.add(dst.cleanRel);
                                else pinnedSet.delete(dst.cleanRel);
                                if (srcUnpinned) unpinnedSet.add(dst.cleanRel);
                                else unpinnedSet.delete(dst.cleanRel);
                                await writeVaultMetaAtomic(srcSpec.metaPath, {
                                    disabledRelPaths: [...disabledSet],
                                    pinnedRelPaths: [...pinnedSet],
                                    unpinnedRelPaths: [...unpinnedSet],
                                });
                            }
                        } else {
                            const dstMeta = await readVaultMeta(dstSpec.metaPath);
                            const dstDisabledSet = new Set(dstMeta.disabledRelPaths);
                            const dstPinnedSet = new Set(dstMeta.pinnedRelPaths);
                            const dstUnpinnedSet = new Set(dstMeta.unpinnedRelPaths);
                            const dstHadAny = dstDisabledSet.has(dst.cleanRel)
                                || dstPinnedSet.has(dst.cleanRel)
                                || dstUnpinnedSet.has(dst.cleanRel);

                            if (srcHasAny || (overwrote && dstHadAny)) {
                                if (srcDisabled) dstDisabledSet.add(dst.cleanRel);
                                else dstDisabledSet.delete(dst.cleanRel);
                                if (srcPinned) dstPinnedSet.add(dst.cleanRel);
                                else dstPinnedSet.delete(dst.cleanRel);
                                if (srcUnpinned) dstUnpinnedSet.add(dst.cleanRel);
                                else dstUnpinnedSet.delete(dst.cleanRel);
                                await writeVaultMetaAtomic(dstSpec.metaPath, {
                                    disabledRelPaths: [...dstDisabledSet],
                                    pinnedRelPaths: [...dstPinnedSet],
                                    unpinnedRelPaths: [...dstUnpinnedSet],
                                });
                            }

                            if (mode === 'move' && srcHasAny) {
                                await writeVaultMetaAtomic(srcSpec.metaPath, {
                                    disabledRelPaths: srcMeta.disabledRelPaths.filter(p => p !== src.cleanRel),
                                    pinnedRelPaths: srcMeta.pinnedRelPaths.filter(p => p !== src.cleanRel),
                                    unpinnedRelPaths: srcMeta.unpinnedRelPaths.filter(p => p !== src.cleanRel),
                                });
                            }
                        }
                    });

                    if (!isEphemeralDbDriver) {
                        await mkdir(getUserIndexRoot(req), { recursive: true });
                    }

                    const srcResolved = {
                        vaultId: existingSrc.vaultId,
                        vaultDir: existingSrc.vaultDir,
                        dbPath: existingSrc.dbPath,
                        isExternal: false,
                    };
                    const dstResolved = {
                        vaultId: existingDst.vaultId,
                        vaultDir: existingDst.vaultDir,
                        dbPath: existingDst.dbPath,
                        isExternal: false,
                    };

                    const targetSync = await resyncVaultAfterMutation(req, dstResolved, resyncEmb);
                    let sourceSync = null;
                    if (mode === 'move' && srcResolved.dbPath !== dstResolved.dbPath) {
                        sourceSync = await resyncVaultAfterMutation(req, srcResolved, resyncEmb);
                    }

                    return {
                        ok: true,
                        mode,
                        sourceVaultId: existingSrc.vaultId,
                        targetVaultId: existingDst.vaultId,
                        sourceRelPath: src.cleanRel,
                        targetRelPath: dst.cleanRel,
                        overwrote,
                        renamed,
                        targetSync,
                        ...(sourceSync ? { sourceSync } : {}),
                    };
                },
            );

            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/sync', async (req, res) => {
        try {
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    // Defer embedding wait to the explicit syncVault() call below so
                    // `force: true` on a cold vault never embeds sections twice.
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    const syncResult = await idx.syncVault({
                        force: Boolean(req.body?.force),
                        waitForEmbeddings: true,
                    });
                    return { ok: true, vaultId: resolved.vaultId, sync: syncResult };
                },
            );
            res.json(payload);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/query', async (req, res) => {
        try {
            if (req.body?.knowerContextText !== undefined && typeof req.body.knowerContextText !== 'string') {
                return res.status(400).json({ ok: false, error: 'knowerContextText must be a string when provided.' });
            }
            if (req.body?.includeConstant !== undefined && typeof req.body.includeConstant !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'includeConstant must be a boolean when provided.' });
            }
            if (req.body?.enableWorldDirector !== undefined && typeof req.body.enableWorldDirector !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'enableWorldDirector must be a boolean when provided.' });
            }

            if (req.body?.episodic !== undefined && req.body.episodic !== null && (typeof req.body.episodic !== 'object' || Array.isArray(req.body.episodic))) {
                return res.status(400).json({ ok: false, error: 'episodic must be an object when provided.' });
            }

            const tags = parseOptionalStringListArg(req.body?.tags, 'tags');
            const excludeTags = parseOptionalStringListArg(req.body?.excludeTags, 'excludeTags');
            const entityTypes = parseOptionalStringListArg(req.body?.entityTypes, 'entityTypes');
            const enableWorldDirector = req.body?.enableWorldDirector === true;
            const callerExcludeDirectorPageIds = parseOptionalStringArrayArg(
                req.body?.excludeDirectorPageIds,
                'excludeDirectorPageIds',
            );

            const rawTokenBudget = Number(req.body?.tokenBudget);
            const safeTokenBudget = Number.isFinite(rawTokenBudget) && rawTokenBudget > 0
                ? Math.floor(rawTokenBudget)
                : 800;
            const rawMaxPrimary = Number(req.body?.maxPrimarySections);
            const safeMaxPrimary = Number.isFinite(rawMaxPrimary) && rawMaxPrimary > 0
                ? Math.floor(rawMaxPrimary)
                : 5;

            const queryArgs = {
                queryText: req.body?.queryText ?? '',
                latestTurnText: req.body?.latestTurnText ?? '',
                priorContextText: req.body?.priorContextText ?? '',
                activeCharacter: req.body?.activeCharacter ?? '',
                characterMode: req.body?.characterMode ?? 'character',
                tokenBudget: safeTokenBudget,
                maxPrimarySections: safeMaxPrimary,
                expandHops: req.body?.expandHops === false || Number(req.body?.expandHops) === 0 ? 0 : 1,
                tags,
                excludeTags,
                entityTypes,
                enableWorldDirector,
                excludeDirectorPageIds: callerExcludeDirectorPageIds,
            };
            if (typeof req.body?.knowerContextText === 'string') {
                queryArgs.knowerContextText = req.body.knowerContextText;
            }
            if (typeof req.body?.includeConstant === 'boolean') {
                queryArgs.includeConstant = req.body.includeConstant;
            }

            const episodicCfg = (req.body?.episodic?.enabled === true && RUNTIME_CAPABILITIES.episodicLedger)
                ? req.body.episodic
                : null;

            const runUnifiedEpisodic = async (vaultIndexes, { hasStaticVaults = true } = {}) => {
                const effectiveHasStaticVaults = Boolean(hasStaticVaults)
                    && Array.isArray(vaultIndexes)
                    && vaultIndexes.length > 0;
                const totalBudget = queryArgs.tokenBudget;
                let episodicBudget;
                if (!effectiveHasStaticVaults) {
                    episodicBudget = totalBudget;
                } else {
                    const rawRatio = episodicCfg.budgetRatio !== undefined && episodicCfg.budgetRatio !== null
                        ? Number(episodicCfg.budgetRatio)
                        : 0.35;
                    const clampedRatio = Math.min(0.50, Math.max(0.15, Number.isFinite(rawRatio) ? rawRatio : 0.35));
                    const rawEpisodicBudget = Math.floor(totalBudget * clampedRatio);
                    // When static vaults are mounted, keep >= 42 tokens available for static lore + joiner
                    // so vault-index never trips its `< 40 -> 800` fallback and combined output stays <= totalBudget.
                    episodicBudget = Math.min(rawEpisodicBudget, Math.max(0, totalBudget - 42));
                }

                const explicitAliases = parseOptionalStringArrayArg(
                    episodicCfg.activeCharacterAliases,
                    'episodic.activeCharacterAliases',
                );
                const presentCharacters = parseOptionalStringArrayArg(
                    episodicCfg.presentCharacters !== undefined ? episodicCfg.presentCharacters : req.body?.presentCharacters,
                    'episodic.presentCharacters',
                );
                const effectiveLatestTurnText = (typeof req.body?.latestTurnText === 'string' && req.body.latestTurnText.trim())
                    ? req.body.latestTurnText
                    : String(queryArgs.queryText ?? '');
                let deferDirector = !enableWorldDirector
                    || !effectiveHasStaticVaults
                    || isDirectRecallOrQuestionTurn(effectiveLatestTurnText);

                let resolvedAliases = explicitAliases;
                let resolvedPresentCharacters = presentCharacters;
                if ((queryArgs.activeCharacter || presentCharacters.length > 0 || !deferDirector) && vaultIndexes.length > 0) {
                    await Promise.all(vaultIndexes.map(idx => idx.ensureFresh({ requireEmbeddings: false })));
                    if (queryArgs.activeCharacter) {
                        const expanded = resolveIdentityKeysAcrossIndexes(
                            vaultIndexes,
                            [queryArgs.activeCharacter],
                        );
                        for (const alias of explicitAliases) {
                            const k = normalizeLookupKey(alias);
                            if (k) expanded.add(k);
                        }
                        resolvedAliases = [...expanded];
                    }
                    if (presentCharacters.length > 0) {
                        const expandedPresent = resolveIdentityKeysAcrossIndexes(
                            vaultIndexes,
                            presentCharacters,
                        );
                        resolvedPresentCharacters = [...expandedPresent];
                    }
                }

                const epHeadMesId = parseOptionalIntArg(episodicCfg.headMesId, 'episodic.headMesId', { min: -1 });
                const epCurrentTick = parseOptionalIntArg(episodicCfg.currentTick, 'episodic.currentTick', { min: 0 });
                const epActiveSwipes = parseOptionalActiveSwipes(episodicCfg.activeSwipes, 'episodic.activeSwipes');
                const defaultEpMaxEdges = !effectiveHasStaticVaults
                    ? Math.min(32, Math.max(8, Math.floor(totalBudget / 45)))
                    : 8;
                const epMaxEdges = episodicCfg.maxEdges !== undefined
                    ? parseOptionalPositiveNumberArg(episodicCfg.maxEdges, 'episodic.maxEdges', { defaultVal: defaultEpMaxEdges, min: 1, max: 32 })
                    : defaultEpMaxEdges;
                const epMinSalience = episodicCfg.minSalience !== undefined && Number.isFinite(Number(episodicCfg.minSalience))
                    ? Number(episodicCfg.minSalience)
                    : 0.08;

                let ledgerExcludeDirectorKeys = [];
                let usedEpisodicTokens = 0;
                const effectiveKnowerContextText = typeof req.body?.knowerContextText === 'string'
                    ? req.body.knowerContextText
                    : undefined;
                const episodicRes = await withExistingLedger(
                    req,
                    episodicCfg,
                    ({ ledger, resolved: resolvedLedger }) => {
                        const epRes = ledger.queryEpisodicMemory({
                            branchId: resolvedLedger.branchId,
                            headMesId: epHeadMesId,
                            currentTick: epCurrentTick,
                            activeSwipes: epActiveSwipes,
                            queryText: queryArgs.queryText,
                            latestTurnText: typeof req.body?.latestTurnText === 'string' ? req.body.latestTurnText : undefined,
                            priorContextText: queryArgs.priorContextText,
                            hasStaticVaults: effectiveHasStaticVaults,
                            activeCharacter: queryArgs.activeCharacter,
                            activeCharacterAliases: resolvedAliases,
                            characterMode: queryArgs.characterMode,
                            presentCharacters: resolvedPresentCharacters,
                            knowerContextText: effectiveKnowerContextText,
                            tokenBudget: episodicBudget,
                            maxEdges: epMaxEdges,
                            minSalience: epMinSalience,
                            includeOpenThreads: episodicCfg.includeOpenThreads !== false,
                            recordRecall: episodicCfg.recordRecall === true,
                        });

                        usedEpisodicTokens = epRes.injectedPrompt
                            ? estimateTokens(epRes.injectedPrompt)
                            : 0;
                        if (!deferDirector) {
                            const renderedEpIds = new Set();
                            for (const h of (epRes.hits ?? [])) {
                                if (h?.edgeId) renderedEpIds.add(h.edgeId);
                            }
                            for (const t of (epRes.openThreads ?? [])) {
                                if (t?.edgeId) renderedEpIds.add(t.edgeId);
                            }
                            const episodicHitCount = renderedEpIds.size
                                || (Array.isArray(epRes.hits) ? epRes.hits.length : 0);
                            if (shouldDeferWorldDirectorForEpisodic({
                                usedEpisodicTokens,
                                episodicBudget,
                                episodicHitCount,
                            })) {
                                deferDirector = true;
                            }
                        }

                        if (!deferDirector) {
                            const directorTargets = [];
                            for (const idx of vaultIndexes) {
                                if (!idx?.db || idx._closed) continue;
                                const pageRows = idx.db.prepare(
                                    'SELECT page_id, rel_path, title, title_key, entity_type FROM pages WHERE rag_enabled = 1 AND is_constant = 0',
                                ).all();
                                const eligibleRows = pageRows.filter(row => isDirectorEntityType(row.entity_type));
                                if (eligibleRows.length === 0) continue;
                                const aliasesByPageId = new Map();
                                const aliasRows = idx.db.prepare('SELECT page_id, alias_raw FROM page_aliases').all();
                                for (const aRow of aliasRows) {
                                    let list = aliasesByPageId.get(aRow.page_id);
                                    if (!list) {
                                        list = [];
                                        aliasesByPageId.set(aRow.page_id, list);
                                    }
                                    if (aRow.alias_raw) list.push(aRow.alias_raw);
                                }
                                for (const row of eligibleRows) {
                                    directorTargets.push({
                                        pageId: row.page_id,
                                        relPath: row.rel_path,
                                        title: row.title,
                                        titleKey: row.title_key,
                                        aliases: aliasesByPageId.get(row.page_id) ?? [],
                                    });
                                }
                            }
                            ledgerExcludeDirectorKeys = ledger.collectDirectorExclusionKeys({
                                branchId: resolvedLedger.branchId,
                                headMesId: epHeadMesId,
                                currentTick: epCurrentTick,
                                activeSwipes: epActiveSwipes,
                                characterMode: queryArgs.characterMode,
                                activeCharacter: queryArgs.activeCharacter,
                                activeCharacterAliases: resolvedAliases,
                                presentCharacters: resolvedPresentCharacters,
                                latestTurnText: effectiveLatestTurnText,
                                knowerContextText: effectiveKnowerContextText,
                                entityAliasKeys: resolvedAliases,
                                directorTargets,
                            });
                        }

                        return epRes;
                    },
                    resolvedLedger => buildEmptyEpisodicQueryResult(resolvedLedger.branchId, {
                        headMesId: epHeadMesId,
                        currentTick: epCurrentTick,
                    }),
                    { readOnly: episodicCfg.recordRecall !== true },
                );

                const joinerReserve = usedEpisodicTokens > 0 ? 2 : 0;
                const effectiveLoreBudget = Math.max(40, totalBudget - usedEpisodicTokens - joinerReserve);
                return {
                    episodicRes,
                    effectiveLoreBudget,
                    ledgerExcludeDirectorKeys,
                    effectiveWorldDirector: !deferDirector,
                };
            };

            const mergeEpisodicIntoQueryPayload = (basePayload, episodicRes) => {
                const staticPrompt = basePayload.injectedPrompt || '';
                const episodicPrompt = episodicRes.injectedPrompt || '';
                const hasPinned = Number(basePayload.pinnedCount ?? 0) > 0;
                const mergedPrompt = hasPinned
                    ? [staticPrompt, episodicPrompt].filter(Boolean).join('\n\n')
                    : clampMergedPromptToTokenBudget(staticPrompt, episodicPrompt, queryArgs.tokenBudget);
                const mergedTokenEstimate = mergedPrompt ? estimateTokens(mergedPrompt) : 0;
                const mergedGatedOut = Boolean(basePayload.gatedOut) && Boolean(episodicRes.gatedOut);
                return {
                    ...basePayload,
                    injectedPrompt: mergedPrompt,
                    tokenEstimate: mergedTokenEstimate,
                    gatedOut: mergedGatedOut,
                    episodicHits: episodicRes.hits,
                    episodicTokenEstimate: episodicRes.tokenEstimate,
                    episodicTelemetry: episodicRes.telemetry,
                };
            };

            if (req.body?.tiers === undefined) {
                const payload = await withVaultIndex(
                    req,
                    {
                        vaultId: req.body?.vaultId,
                        externalPath: req.body?.externalPath,
                        ...extractEmbedderPayload(req.body),
                        requireEmbeddings: !isEphemeralDbDriver,
                    },
                    async ({ idx, resolved }) => {
                        let effectiveBudget = queryArgs.tokenBudget;
                        let effectiveWorldDirector = queryArgs.enableWorldDirector;
                        let episodicRes = null;
                        let combinedExcludeDirectorPageIds = callerExcludeDirectorPageIds;
                        if (episodicCfg) {
                            const epRun = await runUnifiedEpisodic([idx]);
                            episodicRes = epRun.episodicRes;
                            effectiveBudget = epRun.effectiveLoreBudget;
                            effectiveWorldDirector = epRun.effectiveWorldDirector;
                            if (epRun.ledgerExcludeDirectorKeys.length > 0) {
                                combinedExcludeDirectorPageIds = [
                                    ...callerExcludeDirectorPageIds,
                                    ...epRun.ledgerExcludeDirectorKeys,
                                ];
                            }
                        }
                        const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                        const meta = await readVaultMeta(metaPath);
                        const result = await idx.queryVault({
                            ...queryArgs,
                            enableWorldDirector: effectiveWorldDirector,
                            excludeDirectorPageIds: combinedExcludeDirectorPageIds,
                            requireEmbeddings: !isEphemeralDbDriver,
                            tokenBudget: effectiveBudget,
                            disabledRelPaths: meta.disabledRelPaths,
                            pinnedRelPaths: meta.pinnedRelPaths,
                            unpinnedRelPaths: meta.unpinnedRelPaths,
                        });
                        const relByPageId = new Map(
                            idx.db.prepare('SELECT page_id, rel_path FROM pages').all().map(r => [r.page_id, r.rel_path]),
                        );
                        const hits = Array.isArray(result.hits)
                            ? result.hits.map(hit => ({ ...hit, relPath: relByPageId.get(hit.pageId) ?? '' }))
                            : [];
                        const basePayload = {
                            ok: true,
                            vaultId: resolved.vaultId,
                            ...result,
                            directorHook: result?.directorHook ?? null,
                            hits,
                        };
                        return episodicRes ? mergeEpisodicIntoQueryPayload(basePayload, episodicRes) : basePayload;
                    },
                );
                return res.json(payload);
            }

            if (!Array.isArray(req.body.tiers)) {
                return res.status(400).json({ ok: false, error: 'tiers must be an array when provided.' });
            }

            if (req.body.tiers.length === 0) {
                let effectiveEmbedderMode = RUNTIME_CAPABILITIES.localTransformers ? 'transformers' : 'lexical';
                try {
                    effectiveEmbedderMode = normalizeEmbedderMode(req.body?.embedderMode);
                } catch {
                    // Preserve empty-tier early-exit tolerance for unknown embedderMode strings.
                }
                const baseEmptyPayload = {
                    ok: true,
                    vaultIds: [],
                    tiers: [],
                    injectedPrompt: '',
                    hits: [],
                    neighborSummaries: [],
                    directorHook: null,
                    tokenEstimate: 0,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    latencyMs: 0,
                    gatedOut: true,
                    telemetry: {
                        topBm25: 0,
                        topCosine: 0,
                        gazetteerHits: 0,
                        effectiveEmbedderMode,
                        embedderFallbackReason: null,
                        pinnedCount: 0,
                        pinnedTokenEstimate: 0,
                        directorHook: null,
                    },
                };
                if (episodicCfg) {
                    const { episodicRes } = await runUnifiedEpisodic([], { hasStaticVaults: false });
                    return res.json(mergeEpisodicIntoQueryPayload(baseEmptyPayload, episodicRes));
                }
                return res.json(baseEmptyPayload);
            }

            const payload = await withResolvedTierIndexes(
                req,
                req.body.tiers,
                async activeTiers => {
                    let effectiveBudget = queryArgs.tokenBudget;
                    let effectiveWorldDirector = queryArgs.enableWorldDirector;
                    let episodicRes = null;
                    let combinedExcludeDirectorPageIds = callerExcludeDirectorPageIds;
                    if (episodicCfg) {
                        const epRun = await runUnifiedEpisodic(activeTiers.map(t => t.index), {
                            hasStaticVaults: activeTiers.length > 0,
                        });
                        episodicRes = epRun.episodicRes;
                        effectiveBudget = epRun.effectiveLoreBudget;
                        effectiveWorldDirector = epRun.effectiveWorldDirector;
                        if (epRun.ledgerExcludeDirectorKeys.length > 0) {
                            combinedExcludeDirectorPageIds = [
                                ...callerExcludeDirectorPageIds,
                                ...epRun.ledgerExcludeDirectorKeys,
                            ];
                        }
                    }
                    const result = await queryVaultsUnified({
                        tiers: activeTiers,
                        ...queryArgs,
                        enableWorldDirector: effectiveWorldDirector,
                        excludeDirectorPageIds: combinedExcludeDirectorPageIds,
                        requireEmbeddings: !isEphemeralDbDriver,
                        tokenBudget: effectiveBudget,
                    });
                    const relByTierAndPage = new Map();
                    for (const tier of activeTiers) {
                        const rows = tier.index.db.prepare('SELECT page_id, rel_path FROM pages').all();
                        for (const row of rows) {
                            relByTierAndPage.set(`${tier.vaultId}::${row.page_id}`, row.rel_path);
                        }
                    }
                    const hits = Array.isArray(result.hits)
                        ? result.hits.map(hit => ({
                            ...hit,
                            relPath: relByTierAndPage.get(`${hit.vaultId}::${hit.pageId}`) ?? '',
                        }))
                        : [];
                    const basePayload = {
                        ok: true,
                        vaultIds: activeTiers.map(t => t.vaultId),
                        tiers: activeTiers.map(t => ({ tier: t.tier, vaultId: t.vaultId })),
                        ...result,
                        directorHook: result?.directorHook ?? null,
                        hits,
                    };
                    return episodicRes ? mergeEpisodicIntoQueryPayload(basePayload, episodicRes) : basePayload;
                },
                { requireEmbeddings: !isEphemeralDbDriver },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/agent/read-page', async (req, res) => {
        try {
            const rawTarget = req.body?.target;
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                return res.status(400).json({ ok: false, error: 'target must be a non-empty string.' });
            }
            const heading = parseOptionalStringArg(req.body?.heading, 'heading');
            const tokenBudget = parseOptionalPositiveNumberArg(req.body?.tokenBudget, 'tokenBudget', {
                defaultVal: 600,
                min: 80,
                max: 2500,
            });
            const activeCharacter = parseOptionalStringArg(req.body?.activeCharacter, 'activeCharacter');
            const characterMode = parseOptionalCharacterMode(req.body?.characterMode);
            const knowerContextText = parseOptionalStringArg(req.body?.knowerContextText, 'knowerContextText');
            const rawTiers = parseAgentTiersInput(req.body);

            if (rawTiers.length === 0) {
                return res.json({ ok: true, found: false });
            }

            const result = await withResolvedTierIndexes(req, rawTiers, activeTiers => readVaultPageUnified({
                tiers: activeTiers,
                target: rawTarget,
                heading,
                activeCharacter,
                characterMode,
                knowerContextText,
                tokenBudget,
            }), { requireEmbeddings: false });
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/agent/neighbors', async (req, res) => {
        try {
            const rawTarget = req.body?.target;
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                return res.status(400).json({ ok: false, error: 'target must be a non-empty string.' });
            }
            let direction = 'both';
            if (req.body?.direction !== undefined) {
                if (typeof req.body.direction !== 'string') {
                    return res.status(400).json({ ok: false, error: "direction must be 'both', 'outgoing', 'backlinks', or 'incoming'." });
                }
                const normDir = req.body.direction.trim().toLowerCase();
                if (normDir !== 'both' && normDir !== 'outgoing' && normDir !== 'backlinks' && normDir !== 'incoming') {
                    return res.status(400).json({ ok: false, error: `Invalid direction '${req.body.direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.` });
                }
                direction = normDir;
            }
            const relationType = parseOptionalStringArg(req.body?.relationType, 'relationType');
            const limit = parseOptionalPositiveNumberArg(req.body?.limit, 'limit', {
                defaultVal: 25,
                min: 1,
                max: 100,
            });
            const activeCharacter = parseOptionalStringArg(req.body?.activeCharacter, 'activeCharacter');
            const characterMode = parseOptionalCharacterMode(req.body?.characterMode);
            const knowerContextText = parseOptionalStringArg(req.body?.knowerContextText, 'knowerContextText');
            const rawTiers = parseAgentTiersInput(req.body);

            if (rawTiers.length === 0) {
                return res.json({ ok: true, found: false });
            }

            const result = await withResolvedTierIndexes(req, rawTiers, activeTiers => queryVaultNeighborsUnified({
                tiers: activeTiers,
                target: rawTarget,
                direction,
                relationType,
                activeCharacter,
                characterMode,
                knowerContextText,
                limit,
            }), { requireEmbeddings: false });
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/vaults/pinned-summary', async (req, res) => {
        try {
            if (req.body?.tiers !== undefined) {
                if (!Array.isArray(req.body.tiers)) {
                    return res.status(400).json({ ok: false, error: 'tiers must be an array when provided.' });
                }
                if (req.body.tiers.length === 0) {
                    return res.json({
                        ok: true,
                        pinnedNoteCount: 0,
                        pinnedTokenEstimate: 0,
                        tiers: [],
                    });
                }
            }

            const rawItems = req.body?.tiers !== undefined
                ? req.body.tiers
                : [{
                    tier: 'global',
                    vaultId: String(req.body?.vaultId || 'default').trim(),
                    externalPath: String(req.body?.externalPath ?? '').trim(),
                }];

            const validatedItems = rawItems.map((item, idxPos) => {
                if (!item || typeof item !== 'object') {
                    const err = new Error(`Invalid tier entry at index ${idxPos}.`);
                    err.statusCode = 400;
                    throw err;
                }
                const tier = String(item.tier ?? '').trim();
                if (!Object.prototype.hasOwnProperty.call(TIER_PRECEDENCE, tier)) {
                    const err = new Error(`Invalid tier '${tier}' at index ${idxPos}. Expected global, character, group, or chat.`);
                    err.statusCode = 400;
                    throw err;
                }
                const vaultId = String(item.vaultId ?? '').trim();
                const externalPath = String(item.externalPath ?? '').trim();
                if (!vaultId && !externalPath) {
                    const err = new Error(`Tier '${tier}' at index ${idxPos} must provide non-empty vaultId or externalPath.`);
                    err.statusCode = 400;
                    throw err;
                }
                return {
                    tier,
                    precedence: TIER_PRECEDENCE[tier],
                    idxPos,
                    vaultId,
                    externalPath,
                    embedderMode: item.embedderMode ?? req.body?.embedderMode,
                    embedderModel: item.embedderModel ?? req.body?.embedderModel,
                    embedderApiUrl: item.embedderApiUrl ?? req.body?.embedderApiUrl,
                    embedderSecretKey: item.embedderSecretKey ?? req.body?.embedderSecretKey,
                };
            });

            validatedItems.sort((a, b) => (b.precedence - a.precedence) || (a.idxPos - b.idxPos));

            const tierSpecs = [];
            const seenDbPaths = new Set();
            for (const item of validatedItems) {
                const emb = await resolveEmbedderOptions(req, {
                    embedderMode: item.embedderMode,
                    embedderModel: item.embedderModel,
                    embedderApiUrl: item.embedderApiUrl,
                    embedderSecretKey: item.embedderSecretKey,
                });
                const resolved = await preflightExistingVaultPaths(req, item.vaultId, item.externalPath);
                if (!resolved) {
                    continue;
                }
                if (seenDbPaths.has(resolved.dbPath)) {
                    continue;
                }
                seenDbPaths.add(resolved.dbPath);
                tierSpecs.push({ tier: item.tier, resolved, emb });
            }

            if (tierSpecs.length === 0) {
                return res.json({
                    ok: true,
                    pinnedNoteCount: 0,
                    pinnedTokenEstimate: 0,
                    tiers: [],
                });
            }

            // Acquire unique dbPath leases in deterministic sorted dbPath order to prevent lock-ordering cycles.
            const acquireOrder = [...tierSpecs].sort((a, b) => a.resolved.dbPath.localeCompare(b.resolved.dbPath));
            const leasesByDbPath = new Map();
            try {
                for (const spec of acquireOrder) {
                    const lease = await acquireVaultIndexWithResolved(req, spec.resolved, spec.emb, { requireEmbeddings: false });
                    leasesByDbPath.set(spec.resolved.dbPath, lease);
                }

                const seenTitleKeys = new Set();
                let pinnedNoteCount = 0;
                let pinnedTokenEstimate = 0;
                const tierSummaries = [];

                for (const spec of tierSpecs) {
                    const lease = leasesByDbPath.get(spec.resolved.dbPath);
                    await lease.idx.ensureFresh({ requireEmbeddings: false });
                    const metaPath = await getVaultMetaPath(req, spec.resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const disabledSet = new Set(meta.disabledRelPaths);
                    const pinnedSet = new Set(meta.pinnedRelPaths);
                    const unpinnedSet = new Set(meta.unpinnedRelPaths);

                    const rows = lease.idx.db.prepare(`
                        SELECT
                            p.page_id,
                            p.rel_path,
                            p.title_key,
                            p.rag_enabled,
                            p.is_constant,
                            COALESCE(SUM(s.token_estimate), 0) AS token_estimate
                        FROM pages p
                        LEFT JOIN sections s ON s.page_id = p.page_id
                        GROUP BY p.page_id
                    `).all();

                    const allowedTitleKeys = [];
                    let tierPinnedCount = 0;
                    let tierPinnedTokens = 0;

                    for (const row of rows) {
                        if (row.title_key && seenTitleKeys.has(row.title_key)) {
                            continue;
                        }
                        const ragEnabled = Number(row.rag_enabled ?? 1) !== 0;
                        if (!ragEnabled || disabledSet.has(row.rel_path)) {
                            continue;
                        }
                        if (row.title_key) {
                            allowedTitleKeys.push(row.title_key);
                        }
                        const yamlConstant = Number(row.is_constant ?? 0) !== 0;
                        const isEffectivePinned = pinnedSet.has(row.rel_path) || (yamlConstant && !unpinnedSet.has(row.rel_path));
                        if (isEffectivePinned) {
                            tierPinnedCount += 1;
                            tierPinnedTokens += Math.max(0, Number(row.token_estimate ?? 0) || 0);
                        }
                    }

                    for (const tk of allowedTitleKeys) {
                        seenTitleKeys.add(tk);
                    }

                    pinnedNoteCount += tierPinnedCount;
                    pinnedTokenEstimate += tierPinnedTokens;
                    tierSummaries.push({
                        tier: spec.tier,
                        vaultId: spec.resolved.vaultId,
                        pinnedNoteCount: tierPinnedCount,
                        pinnedTokenEstimate: tierPinnedTokens,
                    });
                }

                return res.json({
                    ok: true,
                    pinnedNoteCount,
                    pinnedTokenEstimate,
                    tiers: tierSummaries,
                });
            } finally {
                for (const lease of leasesByDbPath.values()) {
                    lease.release();
                }
            }
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/import-lorebook', async (req, res) => {
        try {
            const rawLorebook = req.body?.lorebook;
            if (rawLorebook === undefined || rawLorebook === null || rawLorebook === '') {
                return res.status(400).json({ ok: false, error: 'Missing lorebook payload.' });
            }
            let serializedLength = 0;
            if (typeof rawLorebook === 'string') {
                serializedLength = rawLorebook.length;
            } else if (typeof rawLorebook === 'object') {
                serializedLength = JSON.stringify(rawLorebook).length;
            } else {
                return res.status(400).json({ ok: false, error: 'Invalid lorebook payload type.' });
            }
            if (serializedLength > MAX_LOREBOOK_JSON_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `Lorebook payload exceeds maximum allowed length (${MAX_LOREBOOK_JSON_CHARS} characters).`,
                });
            }

            const converted = convertLorebookToMarkdownNotes(rawLorebook, {
                sourceName: String(req.body?.sourceName || 'lorebook'),
                subDir: req.body?.subDir !== undefined ? String(req.body.subDir) : 'lorebook',
                includeDisabled: Boolean(req.body?.includeDisabled),
                autoLink: req.body?.autoLink !== false,
            });

            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const validatedNotes = [];
                    for (const note of converted.notes) {
                        const { cleanRel, targetAbs } = await validateNotePath(resolved.vaultDir, note.relPath, { mustExist: false });
                        validatedNotes.push({ cleanRel, targetAbs, content: note.content });
                    }

                    const files = [];
                    for (const note of validatedNotes) {
                        await atomicWriteMarkdown(note.targetAbs, note.content);
                        files.push(note.cleanRel);
                    }

                    const syncResult = await idx.syncVault();
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        imported: files.length,
                        skippedDisabled: converted.skippedDisabled,
                        stats: converted.stats,
                        files,
                        sync: syncResult,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compile', async (req, res) => {
        try {
            const rawText = String(req.body?.rawText ?? '').trim();
            if (!rawText) {
                return res.status(400).json({ ok: false, error: 'Missing rawText to compile.' });
            }
            if (rawText.length > MAX_COMPILE_RAW_TEXT_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `rawText exceeds maximum allowed length (${MAX_COMPILE_RAW_TEXT_CHARS} characters).`,
                });
            }

            const rawApiBaseUrl = String(req.body?.apiBaseUrl || 'http://127.0.0.1:5011/v1');
            const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);

            const parsedMax = Number(req.body?.maxEntities);
            const maxEntities = Number.isFinite(parsedMax) && parsedMax > 0
                ? Math.min(50, Math.max(1, Math.floor(parsedMax)))
                : 30;

            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const excludeRelPaths = typeof req.body?.excludeRelPath === 'string' && req.body.excludeRelPath.trim()
                        ? [req.body.excludeRelPath.trim()]
                        : [];
                    const rawApiKey = String(req.body?.apiKey || 'not-needed');
                    let compiled;
                    try {
                        compiled = await compileDocumentToVault({
                            rawText,
                            sourceName: String(req.body?.sourceName || 'uploaded-document'),
                            vaultDir: resolved.vaultDir,
                            subDir: req.body?.subDir,
                            apiBaseUrl: validatedApiBaseUrl,
                            apiKey: rawApiKey,
                            model: String(req.body?.model || ''),
                            maxEntities,
                            excludeRelPaths,
                            disabledRelPaths: meta.disabledRelPaths,
                        });
                    } catch (compErr) {
                        if (compErr?.statusCode === 502) {
                            throw sanitizeCompilerUpstreamError(compErr, rawApiKey);
                        }
                        throw compErr;
                    }
                    const syncResult = await idx.syncVault();
                    return { ok: true, vaultId: resolved.vaultId, compiled, sync: syncResult };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/prepare', async (req, res) => {
        try {
            const rawText = String(req.body?.rawText ?? '').trim();
            if (!rawText) {
                return res.status(400).json({ ok: false, error: 'Missing rawText to compile.' });
            }
            if (rawText.length > MAX_COMPILE_RAW_TEXT_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `rawText exceeds maximum allowed length (${MAX_COMPILE_RAW_TEXT_CHARS} characters).`,
                });
            }

            const rawMaxChunk = req.body?.maxChunkChars;
            const parsedMaxChunk = rawMaxChunk !== undefined && rawMaxChunk !== null && rawMaxChunk !== ''
                ? Number(rawMaxChunk)
                : Number.NaN;
            const maxChunkChars = Number.isFinite(parsedMaxChunk) && parsedMaxChunk >= 200
                ? Math.min(50_000, Math.max(200, Math.floor(parsedMaxChunk)))
                : 5500;

            const prepared = prepareDocumentChunks({ rawText, maxChunkChars });
            if (prepared.chunks.length > 200) {
                return res.status(400).json({
                    ok: false,
                    error: 'Document splits into too many chunks (max 200). Increase maxChunkChars or split the document.',
                });
            }
            return res.json({ ok: true, ...prepared });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/plan', async (req, res) => {
        try {
            const chunks = req.body?.chunks;
            if (
                !Array.isArray(chunks)
                || chunks.length === 0
                || chunks.length > 200
                || chunks.some(c => typeof c !== 'string')
            ) {
                return res.status(400).json({
                    ok: false,
                    error: 'chunks must be a non-empty array of at most 200 strings.',
                });
            }

            const totalChunkChars = chunks.reduce((sum, c) => sum + c.length, 0);
            if (totalChunkChars > MAX_COMPILE_RAW_TEXT_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `Total chunks length exceeds maximum allowed length (${MAX_COMPILE_RAW_TEXT_CHARS} characters).`,
                });
            }

            const rawChunkReplies = req.body?.rawChunkReplies;
            if (
                !Array.isArray(rawChunkReplies)
                || rawChunkReplies.length !== chunks.length
                || rawChunkReplies.some(r => typeof r !== 'string')
            ) {
                return res.status(400).json({
                    ok: false,
                    error: 'rawChunkReplies must be an array of strings matching chunks length.',
                });
            }
            if (rawChunkReplies.some(r => r.length > 100_000)) {
                return res.status(413).json({
                    ok: false,
                    error: 'Individual rawChunkReplies entry exceeds 100000 characters.',
                });
            }

            const parsedMax = Number(req.body?.maxEntities);
            const maxEntities = Number.isFinite(parsedMax) && parsedMax > 0
                ? Math.min(50, Math.max(1, Math.floor(parsedMax)))
                : 30;

            let existingPages = [];
            const hasExplicitVaultTarget = Boolean(
                (typeof req.body?.vaultId === 'string' && req.body.vaultId.trim())
                || (typeof req.body?.externalPath === 'string' && req.body.externalPath.trim()),
            );
            if (hasExplicitVaultTarget || req?.user?.directories?.root) {
                const resolved = await preflightExistingVaultPaths(req, req.body?.vaultId, req.body?.externalPath);
                if (resolved) {
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const excludeRelPaths = typeof req.body?.excludeRelPath === 'string' && req.body.excludeRelPath.trim()
                        ? [req.body.excludeRelPath.trim()]
                        : [];
                    existingPages = await readExistingVaultWikiContext(resolved.vaultDir, {
                        excludeRelPaths,
                        disabledRelPaths: meta.disabledRelPaths,
                    });
                }
            }

            const planned = planWikiCompilation({
                chunks,
                rawChunkReplies,
                maxEntities,
                subDir: req.body?.subDir,
                existingPages,
            });
            return res.json({ ok: true, ...planned });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/finalize', async (req, res) => {
        try {
            const rawText = String(req.body?.rawText ?? '').trim();
            if (!rawText) {
                return res.status(400).json({ ok: false, error: 'Missing rawText to compile.' });
            }
            if (rawText.length > MAX_COMPILE_RAW_TEXT_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `rawText exceeds maximum allowed length (${MAX_COMPILE_RAW_TEXT_CHARS} characters).`,
                });
            }

            const entities = req.body?.entities;
            if (!Array.isArray(entities) || entities.length > 50) {
                return res.status(400).json({
                    ok: false,
                    error: 'entities must be an array of at most 50 entries.',
                });
            }

            const rawPageReplies = req.body?.rawPageReplies;
            if (
                !Array.isArray(rawPageReplies)
                || rawPageReplies.length !== entities.length
                || rawPageReplies.some(r => typeof r !== 'string')
            ) {
                return res.status(400).json({
                    ok: false,
                    error: 'rawPageReplies must be an array of strings matching entities length.',
                });
            }
            if (entities.length === 0) {
                return res.status(422).json({
                    ok: false,
                    error: 'Cannot finalize wiki compilation with 0 extracted entities.',
                });
            }

            const rawChunkCount = req.body?.chunkCount;
            const parsedChunkCount = rawChunkCount !== undefined && rawChunkCount !== null && rawChunkCount !== ''
                ? Number(rawChunkCount)
                : Number.NaN;
            const chunkCount = Number.isInteger(parsedChunkCount) && parsedChunkCount >= 0
                ? parsedChunkCount
                : (Array.isArray(req.body?.chunks) ? req.body.chunks.length : 0);

            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const excludeRelPaths = typeof req.body?.excludeRelPath === 'string' && req.body.excludeRelPath.trim()
                        ? [req.body.excludeRelPath.trim()]
                        : [];
                    const existingPages = await readExistingVaultWikiContext(resolved.vaultDir, {
                        excludeRelPaths,
                        disabledRelPaths: meta.disabledRelPaths,
                    });
                    const built = buildCompiledVaultFiles({
                        sourceName: String(req.body?.sourceName || 'uploaded-document'),
                        rawText,
                        subDir: req.body?.subDir,
                        entities,
                        rawPageReplies,
                        existingPages,
                    });

                    const filesToWrite = [built.rawFile, ...built.pageFiles, built.indexFile];
                    const validatedTargets = [];
                    for (const item of filesToWrite) {
                        const { targetAbs } = await validateNotePath(resolved.vaultDir, item.relPath, { mustExist: false });
                        validatedTargets.push({ targetAbs, content: item.content });
                    }
                    for (const target of validatedTargets) {
                        await atomicWriteMarkdown(target.targetAbs, target.content);
                    }

                    const syncResult = await idx.syncVault();
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        compiled: {
                            sourceName: built.cleanSourceName,
                            chunkCount,
                            entityCount: built.pageFiles.length,
                            createdCount: built.createdCount,
                            mergedCount: built.mergedCount,
                            indexRelPath: built.indexFile.relPath,
                            files: built.pageFiles.map(f => f.meta),
                        },
                        sync: syncResult,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/merge/prepare', async (req, res) => {
        try {
            const resolved = await preflightExistingVaultPaths(req, req.body?.vaultId, req.body?.externalPath);
            if (!resolved) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const sourceValidated = await validateNotePath(
                resolved.vaultDir,
                req.body?.sourceRelPath,
                { mustExist: true },
            );
            const targetValidated = await validateNotePath(
                resolved.vaultDir,
                req.body?.targetRelPath,
                { mustExist: true },
            );
            await assertDistinctSizedMergeTargets(sourceValidated, targetValidated);
            const { cleanRel: cleanSource, targetAbs: sourceAbs } = sourceValidated;
            const { cleanRel: cleanTarget, targetAbs: targetAbs } = targetValidated;

            const metaPath = await getVaultMetaPath(req, resolved.vaultId);
            const meta = await readVaultMeta(metaPath);
            const [sourceContent, targetContent, existingPages] = await Promise.all([
                readFile(sourceAbs, 'utf8'),
                readFile(targetAbs, 'utf8'),
                readExistingVaultWikiContext(resolved.vaultDir, {
                    excludeRelPaths: [cleanSource, cleanTarget],
                    disabledRelPaths: meta.disabledRelPaths,
                }),
            ]);

            const prepared = prepareNoteMerge({
                sourceRelPath: cleanSource,
                sourceContent,
                targetRelPath: cleanTarget,
                targetContent,
                existingPages,
            });

            return res.json({
                ok: true,
                vaultId: resolved.vaultId,
                sourceRelPath: prepared.sourceRelPath,
                targetRelPath: prepared.targetRelPath,
                sourceSha256: sha256Utf8(sourceContent),
                targetSha256: sha256Utf8(targetContent),
                sourceTitle: prepared.sourceTitle,
                targetTitle: prepared.targetTitle,
                systemPrompt: prepared.systemPrompt,
                userPrompt: prepared.userPrompt,
            });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/merge/finalize', async (req, res) => {
        try {
            const rawReply = req.body?.rawReply;
            if (typeof rawReply !== 'string') {
                return res.status(400).json({ ok: false, error: 'rawReply must be a string.' });
            }
            if (rawReply.length > 100_000) {
                return res.status(413).json({ ok: false, error: 'rawReply exceeds maximum allowed length (100000 characters).' });
            }

            const preflighted = await preflightExistingVaultPaths(req, req.body?.vaultId, req.body?.externalPath);
            if (!preflighted) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const muteSource = req.body?.muteSource !== false;
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const sourceValidated = await validateNotePath(
                        resolved.vaultDir,
                        req.body?.sourceRelPath,
                        { mustExist: true },
                    );
                    const targetValidated = await validateNotePath(
                        resolved.vaultDir,
                        req.body?.targetRelPath,
                        { mustExist: true },
                    );
                    await assertDistinctSizedMergeTargets(sourceValidated, targetValidated);
                    const { cleanRel: cleanSource, targetAbs: sourceAbs } = sourceValidated;
                    const { cleanRel: cleanTarget, targetAbs: targetAbs } = targetValidated;

                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const [sourceContent, targetContent, existingPages] = await Promise.all([
                        readFile(sourceAbs, 'utf8'),
                        readFile(targetAbs, 'utf8'),
                        readExistingVaultWikiContext(resolved.vaultDir, {
                            excludeRelPaths: [cleanSource, cleanTarget],
                            disabledRelPaths: meta.disabledRelPaths,
                        }),
                    ]);

                    const expectedSourceSha = typeof req.body?.sourceSha256 === 'string' ? req.body.sourceSha256.trim() : '';
                    const expectedTargetSha = typeof req.body?.targetSha256 === 'string' ? req.body.targetSha256.trim() : '';
                    if (
                        (expectedSourceSha && expectedSourceSha !== sha256Utf8(sourceContent))
                        || (expectedTargetSha && expectedTargetSha !== sha256Utf8(targetContent))
                    ) {
                        const conflictErr = new Error('Source or target note changed on disk while AI merge was running. Reload and retry so concurrent edits are not lost.');
                        conflictErr.statusCode = 409;
                        throw conflictErr;
                    }

                    const prepared = prepareNoteMerge({
                        sourceRelPath: cleanSource,
                        sourceContent,
                        targetRelPath: cleanTarget,
                        targetContent,
                        existingPages,
                    });

                    const candidateSubDirs = [];
                    if (req.body?.subDir !== undefined && req.body?.subDir !== null && String(req.body.subDir).trim()) {
                        candidateSubDirs.push(normalizeCompilerSubDir(req.body.subDir));
                    } else {
                        candidateSubDirs.push('wiki');
                        if (cleanTarget.includes('/')) {
                            const topDir = cleanTarget.split('/')[0];
                            if (topDir && topDir !== 'wiki') {
                                candidateSubDirs.push(normalizeCompilerSubDir(topDir));
                            }
                        }
                    }

                    let chosenIndexRel = '';
                    let existingIndexTarget = null;
                    for (const dirCandidate of candidateSubDirs) {
                        const candidateIndexRel = path.posix.join(dirCandidate, 'index.md');
                        try {
                            existingIndexTarget = await validateNotePath(resolved.vaultDir, candidateIndexRel, { mustExist: true });
                            chosenIndexRel = candidateIndexRel;
                            break;
                        } catch (err) {
                            if (err?.statusCode !== 404) {
                                throw err;
                            }
                            existingIndexTarget = null;
                        }
                    }

                    const built = buildMergedNoteFile({
                        prepared,
                        rawReply,
                        existingPages,
                        indexRelPath: existingIndexTarget ? chosenIndexRel : '',
                    });

                    await atomicWriteMarkdown(targetAbs, built.targetFile.content);
                    if (built.indexFile && existingIndexTarget) {
                        await atomicWriteMarkdown(existingIndexTarget.targetAbs, built.indexFile.content);
                    }

                    const syncResult = await idx.syncVault();
                    const preserveMutedTarget = req.body?.preserveMutedTarget === true;
                    const metaResult = await withMetaLock(metaPath, async () => {
                        const latestMeta = await readVaultMeta(metaPath);
                        if (!muteSource) {
                            const stats = computeVaultPinnedStats(idx, latestMeta);
                            return { ...stats, disabledRelPaths: latestMeta.disabledRelPaths };
                        }
                        const disabledSet = new Set(latestMeta.disabledRelPaths);
                        const pinnedSet = new Set(latestMeta.pinnedRelPaths);
                        const unpinnedSet = new Set(latestMeta.unpinnedRelPaths);
                        const sourceWasActive = !disabledSet.has(cleanSource);
                        disabledSet.add(cleanSource);
                        if (sourceWasActive && !preserveMutedTarget) {
                            disabledSet.delete(cleanTarget);
                        }
                        pinnedSet.delete(cleanSource);
                        const srcRow = idx.db.prepare('SELECT is_constant FROM pages WHERE rel_path = ?').get(cleanSource);
                        if (Number(srcRow?.is_constant ?? 0) !== 0) {
                            unpinnedSet.add(cleanSource);
                        }
                        const updatedMeta = await writeVaultMetaAtomic(metaPath, {
                            disabledRelPaths: [...disabledSet],
                            pinnedRelPaths: [...pinnedSet],
                            unpinnedRelPaths: [...unpinnedSet],
                        });
                        const stats = computeVaultPinnedStats(idx, updatedMeta);
                        return { ...stats, disabledRelPaths: updatedMeta.disabledRelPaths };
                    });

                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        sourceRelPath: cleanSource,
                        targetRelPath: cleanTarget,
                        sourceMuted: muteSource,
                        indexRelPath: built.indexFile ? built.indexFile.relPath : null,
                        merged: built.targetFile.meta,
                        disabledRelPaths: metaResult.disabledRelPaths,
                        pinnedNoteCount: metaResult.pinnedNoteCount,
                        pinnedTokenEstimate: metaResult.pinnedTokenEstimate,
                        sync: syncResult,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/merge', async (req, res) => {
        try {
            const rawApiBaseUrl = String(req.body?.apiBaseUrl || 'http://127.0.0.1:5011/v1');
            const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);

            const preflighted = await preflightExistingVaultPaths(req, req.body?.vaultId, req.body?.externalPath);
            if (!preflighted) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const muteSource = req.body?.muteSource !== false;
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const sourceValidated = await validateNotePath(
                        resolved.vaultDir,
                        req.body?.sourceRelPath,
                        { mustExist: true },
                    );
                    const targetValidated = await validateNotePath(
                        resolved.vaultDir,
                        req.body?.targetRelPath,
                        { mustExist: true },
                    );
                    await assertDistinctSizedMergeTargets(sourceValidated, targetValidated);
                    const { cleanRel: cleanSource } = sourceValidated;
                    const { cleanRel: cleanTarget } = targetValidated;

                    const metaPath = await getVaultMetaPath(req, resolved.vaultId);
                    const meta = await readVaultMeta(metaPath);
                    const rawApiKey = String(req.body?.apiKey || 'not-needed');
                    let result;
                    try {
                        result = await mergeVaultNotesToTarget({
                            vaultDir: resolved.vaultDir,
                            sourceRelPath: cleanSource,
                            targetRelPath: cleanTarget,
                            subDir: req.body?.subDir,
                            apiBaseUrl: validatedApiBaseUrl,
                            apiKey: rawApiKey,
                            model: String(req.body?.model || ''),
                            disabledRelPaths: meta.disabledRelPaths,
                        });
                    } catch (mergeErr) {
                        if (mergeErr?.statusCode === 502) {
                            throw sanitizeCompilerUpstreamError(mergeErr, rawApiKey);
                        }
                        throw mergeErr;
                    }

                    const syncResult = await idx.syncVault();
                    const preserveMutedTarget = req.body?.preserveMutedTarget === true;
                    const metaResult = await withMetaLock(metaPath, async () => {
                        const latestMeta = await readVaultMeta(metaPath);
                        if (!muteSource) {
                            const stats = computeVaultPinnedStats(idx, latestMeta);
                            return { ...stats, disabledRelPaths: latestMeta.disabledRelPaths };
                        }
                        const disabledSet = new Set(latestMeta.disabledRelPaths);
                        const pinnedSet = new Set(latestMeta.pinnedRelPaths);
                        const unpinnedSet = new Set(latestMeta.unpinnedRelPaths);
                        const sourceWasActive = !disabledSet.has(cleanSource);
                        disabledSet.add(cleanSource);
                        if (sourceWasActive && !preserveMutedTarget) {
                            disabledSet.delete(cleanTarget);
                        }
                        pinnedSet.delete(cleanSource);
                        const srcRow = idx.db.prepare('SELECT is_constant FROM pages WHERE rel_path = ?').get(cleanSource);
                        if (Number(srcRow?.is_constant ?? 0) !== 0) {
                            unpinnedSet.add(cleanSource);
                        }
                        const updatedMeta = await writeVaultMetaAtomic(metaPath, {
                            disabledRelPaths: [...disabledSet],
                            pinnedRelPaths: [...pinnedSet],
                            unpinnedRelPaths: [...unpinnedSet],
                        });
                        const stats = computeVaultPinnedStats(idx, updatedMeta);
                        return { ...stats, disabledRelPaths: updatedMeta.disabledRelPaths };
                    });

                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        sourceRelPath: cleanSource,
                        targetRelPath: cleanTarget,
                        sourceMuted: muteSource,
                        indexRelPath: result.indexRelPath,
                        merged: result.merged,
                        disabledRelPaths: metaResult.disabledRelPaths,
                        pinnedNoteCount: metaResult.pinnedNoteCount,
                        pinnedTokenEstimate: metaResult.pinnedTokenEstimate,
                        sync: syncResult,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compiler/test', async (req, res) => {
        try {
            const rawApiBaseUrl = String(req.body?.apiBaseUrl ?? '').trim();
            if (!rawApiBaseUrl) {
                return res.status(400).json({ ok: false, error: 'Missing compiler apiBaseUrl.' });
            }
            const validatedUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);
            const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
            const headers = { 'Content-Type': 'application/json' };
            if (rawApiKey) {
                headers.Authorization = `Bearer ${rawApiKey}`;
            }

            let modelsResp;
            const modelsTimeout = createTimeoutSignal(10_000);
            try {
                modelsResp = await httpFetch(`${validatedUrl}/models`, {
                    method: 'GET',
                    headers,
                    redirect: 'error',
                    signal: modelsTimeout.signal,
                });
            } catch (err) {
                throw sanitizeCompilerUpstreamError(err, rawApiKey);
            } finally {
                modelsTimeout.cleanup();
            }

            if (modelsResp.ok) {
                const json = await modelsResp.json().catch(() => null);
                if (json && typeof json === 'object' && !Array.isArray(json)) {
                    const modelCount = Array.isArray(json?.data)
                        ? json.data.length
                        : (Array.isArray(json?.models) ? json.models.length : null);
                    return res.json({ ok: true, apiBaseUrl: validatedUrl, modelCount });
                }
            }

            const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
            const chatPayload = {
                messages: [{ role: 'user', content: 'ping' }],
                max_tokens: 1,
                temperature: 0,
            };
            if (model) {
                chatPayload.model = model;
            }

            let chatResp;
            const chatTimeout = createTimeoutSignal(10_000);
            try {
                chatResp = await httpFetch(`${validatedUrl}/chat/completions`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(chatPayload),
                    redirect: 'error',
                    signal: chatTimeout.signal,
                });
            } catch (err) {
                throw sanitizeCompilerUpstreamError(err, rawApiKey);
            } finally {
                chatTimeout.cleanup();
            }

            if (!chatResp.ok) {
                const errText = await chatResp.text().catch(() => '');
                throw sanitizeCompilerUpstreamError(
                    `Upstream compiler HTTP ${chatResp.status}${errText ? `: ${errText}` : ''}`,
                    rawApiKey,
                );
            }

            const chatJson = await chatResp.json().catch(() => null);
            if (chatJson && typeof chatJson === 'object' && !Array.isArray(chatJson)) {
                return res.json({ ok: true, apiBaseUrl: validatedUrl, modelCount: null });
            }
            throw sanitizeCompilerUpstreamError('Upstream compiler endpoint did not return valid OpenAI JSON.', rawApiKey);
        } catch (err) {
            return sendError(res, err);
        }
    });

    // --- v2 Episodic Ledger, Post-Turn Async Extraction & Memory Sleep Consolidation Routes ---

    router.post('/episodic/sync-state', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.pruneBeyondHead !== undefined && typeof body.pruneBeyondHead !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'pruneBeyondHead must be a boolean when provided.' });
            }
            if (body.swipeOnly !== undefined && typeof body.swipeOnly !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'swipeOnly must be a boolean when provided.' });
            }
            const parsedSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            if (body.parentBranchId !== undefined && body.parentBranchId !== null) {
                parseOptionalNullableString(body.parentBranchId, 'parentBranchId');
            }
            parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });

            let singleSwipeMesId = null;
            let singleSwipeId = null;
            if (body.swipeOnly === true && (body.mesId !== undefined || body.swipeId !== undefined)) {
                singleSwipeMesId = parseOptionalIntArg(body.mesId, 'mesId', { min: 0 });
                singleSwipeId = parseOptionalIntArg(body.swipeId, 'swipeId', { min: 0 });
                if (singleSwipeMesId === null) {
                    return res.status(400).json({ ok: false, error: 'mesId must be a non-negative integer when swipeOnly is true.' });
                }
                if (singleSwipeId === null) {
                    return res.status(400).json({ ok: false, error: 'swipeId must be a non-negative integer when swipeOnly is true.' });
                }
            }

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            if (body.pruneBeyondHead === true) {
                // H7: Immediately abort any in-flight LLM consolidation BEFORE waiting on the ledger lock!
                abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            }

            const result = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withLedger(req, body, ({ ledger, resolved }) => {
                    if (body.swipeOnly === true && singleSwipeMesId !== null && singleSwipeId !== null) {
                        const priorTimeline = ledger.resolveTimeline(resolved.branchId);
                        if (priorTimeline.exists) {
                            try {
                                const priorSwipe = priorTimeline.effectiveSwipes.get(singleSwipeMesId) ?? 0;
                                const swRes = ledger.setActiveSwipe({
                                    branchId: resolved.branchId,
                                    mesId: singleSwipeMesId,
                                    swipeId: singleSwipeId,
                                    ...(messageHashes !== null ? { messageHashes } : {}),
                                });
                                if (messageHashes !== null) {
                                    ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                                }
                                if (priorSwipe !== singleSwipeId) {
                                    recordCommittedTurnSlotEdit(resolved.dbPath, resolved.branchId, singleSwipeMesId, priorSwipe);
                                    recordCommittedTurnSlotEdit(resolved.dbPath, resolved.branchId, singleSwipeMesId, singleSwipeId);
                                    bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                                }
                                return { ...swRes, syncMs: swRes.latencyMs };
                            } catch (err) {
                                if (!Number.isInteger(err?.statusCode)) err.statusCode = 400;
                                throw err;
                            }
                        }
                        // Brand-new / newly forked branch not yet in `branches`: run full lineage sync
                        // so `parent_branch_id`, `main_chat`, `chat_id`, `scope_key`, `head_mes_id`,
                        // and `branch_messages` are preserved instead of creating an orphan row!
                        const fallbackBody = {
                            ...body,
                            swipeOnly: false,
                            activeSwipes: { ...(parsedSwipes ?? {}), [String(singleSwipeMesId)]: singleSwipeId },
                            ...(messageHashes !== null ? { messageHashes } : {}),
                        };
                        const synced = syncBranchStateFromBody(ledger, resolved, fallbackBody, { allowPrune: false });
                        if (singleSwipeId !== 0) {
                            recordCommittedTurnSlotEdit(resolved.dbPath, resolved.branchId, singleSwipeMesId, singleSwipeId);
                            bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        }
                        return {
                            ...synced,
                            mesId: singleSwipeMesId,
                            swipeId: singleSwipeId,
                            latencyMs: synced.syncMs,
                        };
                    }

                    return syncBranchStateFromBody(ledger, resolved, body, { allowPrune: true });
                }),
            );
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/swipe-delete', async (req, res) => {
        try {
            const body = req.body ?? {};
            const mesId = parseOptionalIntArg(body.mesId, 'mesId', { min: 0 });
            if (mesId === null) {
                return res.status(400).json({ ok: false, error: 'mesId must be a non-negative integer.' });
            }
            const deletedSwipeId = parseOptionalIntArg(body.deletedSwipeId, 'deletedSwipeId', { min: 0 });
            if (deletedSwipeId === null) {
                return res.status(400).json({ ok: false, error: 'deletedSwipeId must be a non-negative integer.' });
            }
            const newActiveSwipeId = parseOptionalIntArg(body.newActiveSwipeId, 'newActiveSwipeId', { min: 0 });
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');

            const result = await withExistingLedger(
                req,
                body,
                async ({ ledger, resolved }) => {
                    abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                    return withResourceLocks([`ledger:${resolved.dbPath}`], () => {
                        try {
                            const hasLineageHint = Boolean(
                                resolved.mainChat
                                || (typeof body.parentBranchId === 'string' && body.parentBranchId.trim()),
                            );
                            if (!ledger.resolveTimeline(resolved.branchId).exists && hasLineageHint) {
                                syncBranchStateFromBody(ledger, resolved, body, { allowPrune: false });
                            }
                            const deleted = ledger.deleteSwipe({
                                branchId: resolved.branchId,
                                mesId,
                                deletedSwipeId,
                                newActiveSwipeId,
                                messageHashes,
                            });
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, mesId);
                            return deleted;
                        } catch (err) {
                            if (!Number.isInteger(err?.statusCode)) err.statusCode = 400;
                            throw err;
                        }
                    });
                },
                resolved => {
                    invalidateMissingDbPreparedBranch(resolved.dbPath, resolved.branchId, mesId);
                    return {
                        branchId: resolved.branchId,
                        mesId,
                        deletedSwipeId,
                        newActiveSwipeId: newActiveSwipeId ?? 0,
                        latencyMs: 0,
                    };
                },
            );
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/extract/prepare', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.isEdit !== undefined && typeof body.isEdit !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'isEdit must be a boolean when provided.' });
            }
            const isEdit = body.isEdit === true;
            validateEpisodicChatMessages(body.chatMessages);
            const targetMesId = parseOptionalIntArg(body.targetMesId, 'targetMesId', { min: 0 });
            const targetSwipeId = parseOptionalIntArg(body.targetSwipeId, 'targetSwipeId', { min: 0 });
            const rawBatchStartMesId = parseOptionalIntArg(body.batchStartMesId, 'batchStartMesId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const windowSize = body.windowSize !== undefined
                ? parseOptionalPositiveNumberArg(body.windowSize, 'windowSize', { defaultVal: 6, min: 2, max: 12 })
                : 6;
            const characterMode = parseOptionalCharacterMode(body.characterMode);
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter').trim();
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const storyTimeHint = parseOptionalNullableString(body.storyTimeHint, 'storyTimeHint').trim();
            const parsedActiveSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            const parentBranchId = body.parentBranchId === undefined || body.parentBranchId === null || body.parentBranchId === ''
                ? null
                : parseOptionalNullableString(body.parentBranchId, 'parentBranchId').trim() || null;
            const forkMesId = parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });

            const knownEntities = await collectEpistemicSafeKnownEntities(req, body);
            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            const provisionalMesId = targetMesId !== null ? targetMesId : body.chatMessages.length - 1;
            const batchStartMesId = (!isEdit && rawBatchStartMesId !== null && rawBatchStartMesId < provisionalMesId)
                ? rawBatchStartMesId
                : null;
            const priorCeilingMesId = batchStartMesId !== null ? batchStartMesId : provisionalMesId;
            const provisionalTick = currentTick !== null ? currentTick : Math.max(0, provisionalMesId);

            const buildPreparePayload = (resolved, pruneEpoch, prepared, { alreadyExtracted = false, currentClock = null } = {}) => {
                const resolvedClock = prepared.currentClock ?? currentClock ?? { timeEpoch: 0, storyDay: 0 };
                const allocatedEditSeq = isEdit
                    ? allocatePreparedTurnSlotEditSeq(
                        resolved.dbPath,
                        resolved.branchId,
                        prepared.targetMesId,
                        prepared.targetSwipeId,
                    )
                    : null;
                if (prepared.skippable) {
                    return {
                        ok: true,
                        skipped: true,
                        skipReason: prepared.skipReason,
                        branchId: resolved.branchId,
                        pruneEpoch,
                        ...(allocatedEditSeq !== null ? { editSeq: allocatedEditSeq } : {}),
                        targetMesId: prepared.targetMesId,
                        targetSwipeId: prepared.targetSwipeId,
                        currentTick: prepared.currentTick,
                        storyTimeHint: prepared.storyTimeHint ?? '',
                        narrativeClock: resolvedClock,
                        contentSha256: prepared.contentSha256,
                        systemPrompt: prepared.systemPrompt,
                        userPrompt: prepared.userPrompt,
                        promptHandleMap: prepared.promptHandleMap ?? null,
                    };
                }
                if (alreadyExtracted) {
                    return {
                        ok: true,
                        skipped: true,
                        skipReason: 'already_extracted',
                        branchId: resolved.branchId,
                        pruneEpoch,
                        targetMesId: prepared.targetMesId,
                        targetSwipeId: prepared.targetSwipeId,
                        currentTick: prepared.currentTick,
                        storyTimeHint: prepared.storyTimeHint ?? '',
                        narrativeClock: resolvedClock,
                        contentSha256: prepared.contentSha256,
                        systemPrompt: prepared.systemPrompt,
                        userPrompt: '',
                        promptHandleMap: null,
                    };
                }
                return {
                    ok: true,
                    skipped: false,
                    skipReason: null,
                    branchId: resolved.branchId,
                    pruneEpoch,
                    batchEditWatermark: turnSlotEditCounter,
                    ...(allocatedEditSeq !== null ? { editSeq: allocatedEditSeq } : {}),
                    targetMesId: prepared.targetMesId,
                    targetSwipeId: prepared.targetSwipeId,
                    batchStartMesId: prepared.batchStartMesId ?? prepared.targetMesId,
                    recommendedMaxTokens: prepared.recommendedMaxTokens ?? 900,
                    currentTick: prepared.currentTick,
                    storyTimeHint: prepared.storyTimeHint ?? '',
                    narrativeClock: resolvedClock,
                    contentSha256: prepared.contentSha256,
                    systemPrompt: prepared.systemPrompt,
                    userPrompt: prepared.userPrompt,
                    promptHandleMap: prepared.promptHandleMap ?? null,
                };
            };

            const prepareOnMissing = resolved => {
                const pruneEpoch = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                const prepared = prepareEpisodicExtraction({
                    chatMessages: body.chatMessages,
                    targetMesId,
                    targetSwipeId: targetSwipeId ?? undefined,
                    batchStartMesId,
                    windowSize,
                    activeCharacter,
                    presentCharacters,
                    knownEntities,
                    activeEdges: [],
                    storyTimeHint,
                    currentClock: { timeEpoch: 0, storyDay: 0 },
                    currentTick,
                });
                if (!prepared.skippable) {
                    markBranchPreparedWithoutDb(
                        resolved.dbPath,
                        resolved.branchId,
                        prepared.targetMesId,
                        prepared.targetSwipeId,
                    );
                }
                return buildPreparePayload(resolved, pruneEpoch, prepared);
            };

            if (!openLedgers.has(previewResolved.dbPath) && !(await statRegularFileOrNull(previewResolved.dbPath))) {
                return res.json(prepareOnMissing(previewResolved));
            }

            const payload = await withResourceLocks([`ledger:${previewResolved.dbPath}`], () =>
                withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const pruneEpoch = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                        const { timeline, activeEdges, fallbackParentId, inheritedCap } = readPriorActiveEdgesReadOnly(
                            ledger,
                            resolved,
                            {
                                provisionalMesId: priorCeilingMesId,
                                provisionalTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            },
                        );

                        const effectiveKnownEntities = mergeEpistemicSafeKnownEntities(
                            knownEntities,
                            deriveEpistemicSafeLedgerEntities(activeEdges, {
                                characterMode,
                                activeCharacter,
                                presentCharacters,
                            }),
                        );
                        const priorTemporalBranchId = timeline.exists
                            ? resolved.branchId
                            : (fallbackParentId || resolved.branchId);
                        const priorTemporalHeadMesId = timeline.exists
                            ? (priorCeilingMesId - 1)
                            : Math.min(inheritedCap, priorCeilingMesId - 1);
                        const effectiveStoryTimeHint = storyTimeHint || (
                            priorCeilingMesId > 0 && priorTemporalHeadMesId >= 0
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: priorTemporalBranchId,
                                    headMesId: priorTemporalHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : ''
                        );
                        const currentClock = (priorCeilingMesId > 0 && priorTemporalHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: priorTemporalBranchId,
                                headMesId: priorTemporalHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };

                        const prepared = prepareEpisodicExtraction({
                            chatMessages: body.chatMessages,
                            targetMesId,
                            targetSwipeId: targetSwipeId ?? undefined,
                            batchStartMesId,
                            windowSize,
                            activeCharacter,
                            presentCharacters,
                            knownEntities: effectiveKnownEntities,
                            activeEdges,
                            storyTimeHint: effectiveStoryTimeHint,
                            currentClock,
                            currentTick,
                        });

                        if (prepared.skippable) {
                            return buildPreparePayload(resolved, pruneEpoch, prepared, { currentClock });
                        }

                        const checkLogBranchId = timeline.exists
                            ? resolved.branchId
                            : (fallbackParentId && prepared.targetMesId <= inheritedCap ? fallbackParentId : null);
                        const alreadyExtracted = !isEdit
                            && checkLogBranchId !== null
                            && ledger.hasExtractionLog({
                                branchId: checkLogBranchId,
                                mesId: prepared.targetMesId,
                                swipeId: prepared.targetSwipeId,
                                contentSha256: prepared.contentSha256,
                            });

                        return buildPreparePayload(resolved, pruneEpoch, prepared, { alreadyExtracted, currentClock });
                    },
                    prepareOnMissing,
                    { readOnly: true },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/extract/finalize', async (req, res) => {
        const { signal, cleanup } = createRequestAbortController(req, res);
        try {
            const body = req.body ?? {};
            if (body.clearTurn !== undefined && typeof body.clearTurn !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'clearTurn must be a boolean when provided.' });
            }
            if (body.isEdit !== undefined && typeof body.isEdit !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'isEdit must be a boolean when provided.' });
            }
            const clearTurn = body.clearTurn === true;
            const isEdit = body.isEdit === true;
            if (body.chatMessages !== undefined) {
                validateEpisodicChatMessages(body.chatMessages);
            }

            const targetMesId = parseOptionalIntArg(body.targetMesId, 'targetMesId', { min: 0 });
            if (targetMesId === null) {
                return res.status(400).json({ ok: false, error: 'targetMesId must be a non-negative integer.' });
            }
            const explicitSwipeId = parseOptionalIntArg(body.targetSwipeId, 'targetSwipeId', { min: 0 });
            const targetSwipeId = explicitSwipeId ?? 0;
            const rawFinalizeBatchStart = parseOptionalIntArg(body.batchStartMesId, 'batchStartMesId', { min: 0 });
            const batchStartMesId = (!isEdit && !clearTurn && rawFinalizeBatchStart !== null && rawFinalizeBatchStart < targetMesId)
                ? rawFinalizeBatchStart
                : null;
            const priorFinalizeCeilingMesId = batchStartMesId !== null ? batchStartMesId : targetMesId;
            const explicitHeadMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 }) ?? targetMesId;
            const expectedPruneEpoch = parseOptionalIntArg(body.pruneEpoch, 'pruneEpoch', { min: 0 });
            const expectedEditSeq = parseOptionalIntArg(body.editSeq, 'editSeq', { min: 1 });
            const expectedBatchEditWatermark = parseOptionalIntArg(body.batchEditWatermark, 'batchEditWatermark', { min: 0 });
            const contentSha256 = parseOptionalNullableString(body.contentSha256, 'contentSha256').trim();
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const storyTimeHint = parseOptionalNullableString(body.storyTimeHint, 'storyTimeHint').trim();
            const parsedActiveSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const promptHandleMap = parseOptionalPromptHandleMap(body.promptHandleMap, 'promptHandleMap');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            const parentBranchId = body.parentBranchId === undefined || body.parentBranchId === null || body.parentBranchId === ''
                ? null
                : parseOptionalNullableString(body.parentBranchId, 'parentBranchId').trim() || null;
            const forkMesId = parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });

            const shouldClearTurn = clearTurn
                || (isEdit && Array.isArray(body.chatMessages) && isSkippableTurnForClear(body.chatMessages, targetMesId, explicitSwipeId));

            if (shouldClearTurn) {
                if (body.rawReply !== undefined && body.rawReply !== null) {
                    if (typeof body.rawReply !== 'string') {
                        return res.status(400).json({ ok: false, error: 'rawReply must be a string.' });
                    }
                    if (body.rawReply.length > MAX_EPISODIC_RAW_REPLY_CHARS) {
                        return res.status(413).json({
                            ok: false,
                            error: `rawReply exceeds maximum allowed length (${MAX_EPISODIC_RAW_REPLY_CHARS} characters).`,
                        });
                    }
                }
                const clearReason = clearTurn ? 'cleared_turn' : 'empty_or_skippable_edit';
                const clearPayload = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        return withResourceLocks([`ledger:${resolved.dbPath}`], () => {
                            if (signal.aborted) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'stale_aborted_turn',
                                    clearedPriorTurn: false,
                                    reason: 'stale_aborted_turn',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            if (
                                expectedEditSeq !== null
                                && isTurnSlotEditSeqSuperseded(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    targetMesId,
                                    targetSwipeId,
                                    expectedEditSeq,
                                )
                            ) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'superseded_by_newer_edit',
                                    clearedPriorTurn: false,
                                    reason: 'superseded_by_newer_edit',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            if (isPruneEpochStaleForTarget(resolved.dbPath, resolved.branchId, expectedPruneEpoch, targetMesId)) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'stale_aborted_turn',
                                    clearedPriorTurn: false,
                                    reason: 'stale_aborted_turn',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const slotCommit = recordCommittedTurnSlotEdit(
                                resolved.dbPath,
                                resolved.branchId,
                                targetMesId,
                                targetSwipeId,
                                expectedEditSeq,
                            );
                            if (slotCommit.superseded) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'superseded_by_newer_edit',
                                    clearedPriorTurn: false,
                                    reason: 'superseded_by_newer_edit',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const timeline = ledger.resolveTimeline(resolved.branchId);
                            if (!timeline.exists) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'no_existing_branch',
                                    clearedPriorTurn: false,
                                    reason: 'no_existing_branch',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const targetSingleHash = extractSingleTargetMessageHash(messageHashes, targetMesId);
                            if (!ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, targetMesId, targetSwipeId)) {
                                if (messageHashes !== null && timeline.headMesId >= 0) {
                                    syncTargetAndMissingBranchMessages(ledger, resolved.branchId, messageHashes, targetMesId);
                                }
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: clearReason,
                                    clearedPriorTurn: false,
                                    reason: clearReason,
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                            ledger.recordTurnDelta({
                                branchId: resolved.branchId,
                                parentBranchId,
                                forkMesId,
                                mesId: targetMesId,
                                swipeId: targetSwipeId,
                                tick: currentTick,
                                contentSha256: '',
                                replaceExisting: true,
                                replace: true,
                                edges: [],
                                supersessions: [],
                                supersedeEdges: [],
                                epistemics: [],
                                threadUpdates: [],
                                resolveThreads: [],
                                reopenThreads: [],
                                ...(targetSingleHash && targetMesId <= timeline.headMesId
                                    ? { messageHash: targetSingleHash }
                                    : {}),
                            });
                            if (messageHashes !== null) {
                                seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                            }
                            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, targetMesId);
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: clearReason,
                                clearedPriorTurn: true,
                                reason: clearReason,
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        });
                    },
                    resolved => {
                        if (signal.aborted) {
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: 'stale_aborted_turn',
                                clearedPriorTurn: false,
                                reason: 'stale_aborted_turn',
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        }
                        const slotCommit = recordCommittedTurnSlotEdit(
                            resolved.dbPath,
                            resolved.branchId,
                            targetMesId,
                            targetSwipeId,
                            expectedEditSeq,
                        );
                        if (slotCommit.superseded) {
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: 'superseded_by_newer_edit',
                                clearedPriorTurn: false,
                                reason: 'superseded_by_newer_edit',
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        }
                        return {
                            ok: true,
                            skipped: true,
                            skipReason: 'no_existing_ledger',
                            clearedPriorTurn: false,
                            reason: 'no_existing_ledger',
                            edgesInserted: 0,
                            warnings: [],
                            insertedEdgeIds: [],
                            insertedSupersessionIds: [],
                            updatedThreadIds: [],
                            storyTimeLabel: '',
                        };
                    },
                );
                if (res.writableEnded) return;
                return res.json(clearPayload);
            }

            if (typeof body.rawReply !== 'string') {
                return res.status(400).json({ ok: false, error: 'rawReply must be a string.' });
            }
            if (body.rawReply.length > MAX_EPISODIC_RAW_REPLY_CHARS) {
                return res.status(413).json({
                    ok: false,
                    error: `rawReply exceeds maximum allowed length (${MAX_EPISODIC_RAW_REPLY_CHARS} characters).`,
                });
            }

            const buildStaleFinalizePayload = () => ({
                ok: true,
                skipped: true,
                skipReason: 'stale_aborted_turn',
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });
            const buildSupersededFinalizePayload = () => ({
                ok: true,
                skipped: true,
                skipReason: 'superseded_by_newer_edit',
                reason: 'superseded_by_newer_edit',
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });

            // L1/L2: Check abort / superseded editSeq / stale pruneEpoch / missing unlinked DB BEFORE acquireLedger so stale finalize never creates empty .sqlite files!
            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            const previewStat = await statRegularFileOrNull(previewResolved.dbPath);
            if (!previewStat && openLedgers.has(previewResolved.dbPath)) {
                await acquireLedger(req, body, { createDir: false, requireExisting: true });
            }
            if (signal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleFinalizePayload());
            }
            if (
                (isEdit
                    && expectedEditSeq !== null
                    && isTurnSlotEditSeqSuperseded(
                        previewResolved.dbPath,
                        previewResolved.branchId,
                        targetMesId,
                        targetSwipeId,
                        expectedEditSeq,
                    ))
                || (!isEdit
                    && batchStartMesId !== null
                    && expectedBatchEditWatermark !== null
                    && hasAnySlotEditedInRangeSince(
                        previewResolved.dbPath,
                        previewResolved.branchId,
                        batchStartMesId,
                        targetMesId,
                        expectedBatchEditWatermark,
                    ))
            ) {
                if (res.writableEnded) return;
                return res.json(buildSupersededFinalizePayload());
            }
            const missingDbStale = !previewStat
                && expectedPruneEpoch !== null
                && (
                    expectedPruneEpoch !== 0
                    || isMissingDbFinalizeStale(previewResolved.dbPath, previewResolved.branchId, targetMesId, targetSwipeId)
                );
            if (
                missingDbStale
                || isPruneEpochStaleForTarget(previewResolved.dbPath, previewResolved.branchId, expectedPruneEpoch, targetMesId)
            ) {
                if (res.writableEnded) return;
                return res.json(buildStaleFinalizePayload());
            }
            if (isEdit && previewStat) {
                abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            }

            const result = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                async () => {
                    if (signal.aborted) {
                        return buildStaleFinalizePayload();
                    }
                    if (
                        (isEdit
                            && expectedEditSeq !== null
                            && isTurnSlotEditSeqSuperseded(
                                previewResolved.dbPath,
                                previewResolved.branchId,
                                targetMesId,
                                targetSwipeId,
                                expectedEditSeq,
                            ))
                        || (!isEdit
                            && batchStartMesId !== null
                            && expectedBatchEditWatermark !== null
                            && hasAnySlotEditedInRangeSince(
                                previewResolved.dbPath,
                                previewResolved.branchId,
                                batchStartMesId,
                                targetMesId,
                                expectedBatchEditWatermark,
                            ))
                    ) {
                        return buildSupersededFinalizePayload();
                    }
                    const lockedStat = await statRegularFileOrNull(previewResolved.dbPath);
                    const lockedMissingDbStale = !lockedStat
                        && expectedPruneEpoch !== null
                        && (
                            expectedPruneEpoch !== 0
                            || isMissingDbFinalizeStale(previewResolved.dbPath, previewResolved.branchId, targetMesId, targetSwipeId)
                        );
                    if (
                        lockedMissingDbStale
                        || isPruneEpochStaleForTarget(previewResolved.dbPath, previewResolved.branchId, expectedPruneEpoch, targetMesId)
                    ) {
                        return buildStaleFinalizePayload();
                    }
                    if (!lockedStat) {
                        const preValidated = parseAndValidateExtractionDelta(body.rawReply, {
                            activeEdges: [],
                            presentCharacters,
                            defaultTick: currentTick,
                            targetMesId,
                            batchStartMesId,
                            storyTimeHint,
                            promptHandleMap,
                        });
                        if (!preValidated.ok) {
                            return {
                                ok: false,
                                statusCode: preValidated.statusCode,
                                error: preValidated.error,
                                warnings: preValidated.warnings,
                            };
                        }
                    }
                    return withLedger(req, body, ({ ledger, resolved }) => {
                        preparedMissingLedgerBranches.delete(branchPruneEpochKey(resolved.dbPath, resolved.branchId));
                        if (signal.aborted) {
                            return buildStaleFinalizePayload();
                        }
                        if (
                            (isEdit
                                && expectedEditSeq !== null
                                && isTurnSlotEditSeqSuperseded(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    targetMesId,
                                    targetSwipeId,
                                    expectedEditSeq,
                                ))
                            || (!isEdit
                                && batchStartMesId !== null
                                && expectedBatchEditWatermark !== null
                                && hasAnySlotEditedInRangeSince(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    batchStartMesId,
                                    targetMesId,
                                    expectedBatchEditWatermark,
                                ))
                        ) {
                            return buildSupersededFinalizePayload();
                        }
                        if (lockedStat && isPruneEpochStaleForTarget(resolved.dbPath, resolved.branchId, expectedPruneEpoch, targetMesId)) {
                            return buildStaleFinalizePayload();
                        }
                        if (
                            !isEdit
                            && batchStartMesId !== null
                            && parsedActiveSwipes
                            && Array.isArray(body.chatMessages)
                        ) {
                            for (let m = batchStartMesId; m < targetMesId; m++) {
                                const msg = body.chatMessages[m];
                                if (!msg || typeof msg !== 'object' || msg.is_system === true || msg.is_user === true) continue;
                                if (
                                    Number.isInteger(parsedActiveSwipes[m])
                                    && Number.isInteger(msg.swipe_id)
                                    && parsedActiveSwipes[m] !== msg.swipe_id
                                ) {
                                    return buildStaleFinalizePayload();
                                }
                            }
                        }
                        const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                        const branchExisted = liveTimeline.exists;
                        if (!branchExisted) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const postSyncExists = branchExisted || ledger.resolveTimeline(resolved.branchId).exists;
                        const priorFinalizeCtx = (priorFinalizeCeilingMesId > 0 && !postSyncExists)
                            ? readPriorActiveEdgesReadOnly(ledger, resolved, {
                                provisionalMesId: priorFinalizeCeilingMesId,
                                provisionalTick: currentTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            })
                            : null;
                        const liveActiveEdges = priorFinalizeCeilingMesId > 0
                            ? (postSyncExists
                                ? (ledger.getActiveEdges({
                                    branchId: resolved.branchId,
                                    headMesId: priorFinalizeCeilingMesId - 1,
                                    currentTick,
                                    ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
                                }) || [])
                                : priorFinalizeCtx.activeEdges)
                            : [];
                        const finalizeClockBranchId = postSyncExists
                            ? resolved.branchId
                            : (priorFinalizeCtx?.fallbackParentId || resolved.branchId);
                        const finalizeClockHeadMesId = postSyncExists
                            ? (priorFinalizeCeilingMesId - 1)
                            : Math.min(priorFinalizeCtx?.inheritedCap ?? -1, priorFinalizeCeilingMesId - 1);
                        const effectiveStoryTimeHint = storyTimeHint || (
                            priorFinalizeCeilingMesId > 0 && finalizeClockHeadMesId >= 0
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: finalizeClockBranchId,
                                    headMesId: finalizeClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : ''
                        );
                        const currentClock = (priorFinalizeCeilingMesId > 0 && finalizeClockHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: finalizeClockBranchId,
                                headMesId: finalizeClockHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };
                        const targetSingleHash = extractSingleTargetMessageHash(messageHashes, targetMesId);
                        const batchTargetTurns = batchStartMesId !== null
                            ? buildBatchTargetTurnSlots({
                                chatMessages: body.chatMessages,
                                batchStartMesId,
                                targetMesId,
                                targetSwipeId,
                                parsedActiveSwipes,
                                messageHashes,
                            })
                            : null;
                        const applied = applyValidatedExtractionReply({
                            ledger,
                            branchId: resolved.branchId,
                            parentBranchId,
                            forkMesId,
                            targetMesId,
                            targetSwipeId,
                            batchStartMesId,
                            batchTargetTurns,
                            contentSha256,
                            currentTick,
                            currentClock,
                            rawReply: body.rawReply,
                            presentCharacters,
                            storyTimeHint: effectiveStoryTimeHint,
                            activeEdges: liveActiveEdges,
                            promptHandleMap,
                            ...(branchExisted
                                ? (targetSingleHash ? { messageHash: targetSingleHash } : {})
                                : { messageHashes }),
                            isEdit,
                            replace: isEdit,
                        });
                        if (applied?.ok) {
                            if (isEdit && !applied.skipped) {
                                recordCommittedTurnSlotEdit(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    targetMesId,
                                    targetSwipeId,
                                    expectedEditSeq,
                                );
                                bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            }
                            if (branchExisted) {
                                const currentEpochNow = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                                if (
                                    explicitHeadMesId !== null
                                    && expectedPruneEpoch !== null
                                    && expectedPruneEpoch === currentEpochNow
                                ) {
                                    const afterApplyTl = ledger.resolveTimeline(resolved.branchId);
                                    if (afterApplyTl.exists && explicitHeadMesId > afterApplyTl.headMesId) {
                                        ledger.rewindToMessage({
                                            branchId: resolved.branchId,
                                            headMesId: explicitHeadMesId,
                                            pruneBeyondHead: false,
                                        });
                                    }
                                }
                                if (messageHashes !== null) {
                                    seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                                }
                            } else if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                        }
                        return applied;
                    });
                },
            );

            if (res.writableEnded) return;
            if (!result.ok) {
                return res.status(result.statusCode || 502).json({
                    ok: false,
                    error: result.error || 'Extraction reply rejected.',
                    warnings: result.warnings ?? [],
                });
            }

            return res.json({
                ok: true,
                skipped: Boolean(result.skipped),
                skipReason: result.skipReason ?? null,
                warnings: result.warnings ?? [],
                insertedEdgeIds: result.insertedEdgeIds ?? [],
                insertedSupersessionIds: result.insertedSupersessionIds ?? [],
                updatedThreadIds: result.updatedThreadIds ?? [],
                storyTimeLabel: result.storyTimeLabel ?? '',
                narrativeClock: result.narrativeClock ?? {
                    timeEpoch: result.timeEpoch ?? 0,
                    storyDay: result.storyDay ?? 0,
                },
            });
        } catch (err) {
            if (res.writableEnded) return;
            return sendError(res, err);
        } finally {
            cleanup();
        }
    });

    router.post('/episodic/extract', async (req, res) => {
        const { signal: reqSignal, cleanup } = createRequestAbortController(req, res);
        let unregisterSlotExtraction = null;
        try {
            const body = req.body ?? {};
            if (body.clearTurn !== undefined && typeof body.clearTurn !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'clearTurn must be a boolean when provided.' });
            }
            if (body.isEdit !== undefined && typeof body.isEdit !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'isEdit must be a boolean when provided.' });
            }
            const clearTurn = body.clearTurn === true;
            const isEdit = body.isEdit === true;

            if (!clearTurn || body.chatMessages !== undefined) {
                validateEpisodicChatMessages(body.chatMessages);
            }
            const rawApiKey = typeof body.apiKey === 'string' ? body.apiKey : 'not-needed';
            const model = parseOptionalNullableString(body.model, 'model').trim();
            const hasExplicitMaxTokens = body.maxTokens !== undefined;
            const maxTokens = hasExplicitMaxTokens
                ? parseOptionalPositiveNumberArg(body.maxTokens, 'maxTokens', { defaultVal: 900, min: 64, max: 8192 })
                : 900;
            const temperature = body.temperature !== undefined && Number.isFinite(Number(body.temperature))
                ? Number(body.temperature)
                : 0.1;

            const targetMesId = parseOptionalIntArg(body.targetMesId, 'targetMesId', { min: 0 });
            const targetSwipeId = parseOptionalIntArg(body.targetSwipeId, 'targetSwipeId', { min: 0 });
            const rawExtractBatchStart = parseOptionalIntArg(body.batchStartMesId, 'batchStartMesId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const windowSize = body.windowSize !== undefined
                ? parseOptionalPositiveNumberArg(body.windowSize, 'windowSize', { defaultVal: 6, min: 2, max: 12 })
                : 6;
            const characterMode = parseOptionalCharacterMode(body.characterMode);
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter').trim();
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const storyTimeHint = parseOptionalNullableString(body.storyTimeHint, 'storyTimeHint').trim();
            const parsedActiveSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            const parentBranchId = body.parentBranchId === undefined || body.parentBranchId === null || body.parentBranchId === ''
                ? null
                : parseOptionalNullableString(body.parentBranchId, 'parentBranchId').trim() || null;
            const forkMesId = parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });

            const resolvedClearMesId = targetMesId !== null
                ? targetMesId
                : (Array.isArray(body.chatMessages) ? body.chatMessages.length - 1 : null);
            const shouldClearTurn = clearTurn
                || (isEdit && isSkippableTurnForClear(body.chatMessages, resolvedClearMesId, targetSwipeId));

            const buildStaleAbortedExtractPayload = (forClear = false) => ({
                ok: true,
                skipped: true,
                skipReason: 'stale_aborted_turn',
                ...(forClear ? { clearedPriorTurn: false, reason: 'stale_aborted_turn', edgesInserted: 0 } : {}),
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });

            const buildSupersededEditPayload = () => ({
                ok: true,
                skipped: true,
                skipReason: 'superseded_by_newer_edit',
                reason: 'superseded_by_newer_edit',
                warnings: [],
                insertedEdgeIds: [],
                insertedSupersessionIds: [],
                updatedThreadIds: [],
                storyTimeLabel: '',
            });

            // L5: Check reqSignal.aborted BEFORE touching any ledger, DNS lookup, or vault index!
            if (reqSignal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(shouldClearTurn));
            }

            if (shouldClearTurn) {
                if (resolvedClearMesId === null || resolvedClearMesId < 0) {
                    return res.status(400).json({
                        ok: false,
                        error: 'targetMesId must be a non-negative integer when clearing a turn.',
                    });
                }
                const clearMsg = Array.isArray(body.chatMessages) ? body.chatMessages[resolvedClearMesId] : null;
                const resolvedClearSwipeId = targetSwipeId !== null
                    ? targetSwipeId
                    : (Number.isInteger(clearMsg?.swipe_id) && clearMsg.swipe_id >= 0 ? clearMsg.swipe_id : 0);
                const resolvedClearTick = currentTick !== null ? currentTick : resolvedClearMesId;
                const clearReason = clearTurn ? 'cleared_turn' : 'empty_or_skippable_edit';

                const clearPayload = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        return withResourceLocks([`ledger:${resolved.dbPath}`], () => {
                            if (reqSignal.aborted) {
                                return buildStaleAbortedExtractPayload(true);
                            }
                            recordCommittedTurnSlotEdit(
                                resolved.dbPath,
                                resolved.branchId,
                                resolvedClearMesId,
                                resolvedClearSwipeId,
                            );
                            const timeline = ledger.resolveTimeline(resolved.branchId);
                            if (!timeline.exists) {
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: 'no_existing_branch',
                                    clearedPriorTurn: false,
                                    reason: 'no_existing_branch',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            const targetSingleHash = extractSingleTargetMessageHash(messageHashes, resolvedClearMesId);
                            if (!ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, resolvedClearMesId, resolvedClearSwipeId)) {
                                if (messageHashes !== null && timeline.headMesId >= 0) {
                                    syncTargetAndMissingBranchMessages(ledger, resolved.branchId, messageHashes, resolvedClearMesId);
                                }
                                return {
                                    ok: true,
                                    skipped: true,
                                    skipReason: clearReason,
                                    clearedPriorTurn: false,
                                    reason: clearReason,
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: '',
                                };
                            }
                            abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                            ledger.recordTurnDelta({
                                branchId: resolved.branchId,
                                parentBranchId,
                                forkMesId,
                                mesId: resolvedClearMesId,
                                swipeId: resolvedClearSwipeId,
                                tick: resolvedClearTick,
                                contentSha256: '',
                                replaceExisting: true,
                                replace: true,
                                edges: [],
                                supersessions: [],
                                supersedeEdges: [],
                                epistemics: [],
                                threadUpdates: [],
                                resolveThreads: [],
                                reopenThreads: [],
                                ...(targetSingleHash && resolvedClearMesId <= timeline.headMesId
                                    ? { messageHash: targetSingleHash }
                                    : {}),
                            });
                            if (messageHashes !== null) {
                                seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                            }
                            bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, resolvedClearMesId);
                            return {
                                ok: true,
                                skipped: true,
                                skipReason: clearReason,
                                clearedPriorTurn: true,
                                reason: clearReason,
                                edgesInserted: 0,
                                warnings: [],
                                insertedEdgeIds: [],
                                insertedSupersessionIds: [],
                                updatedThreadIds: [],
                                storyTimeLabel: '',
                            };
                        });
                    },
                    resolved => {
                        if (!reqSignal.aborted) {
                            recordCommittedTurnSlotEdit(
                                resolved.dbPath,
                                resolved.branchId,
                                resolvedClearMesId,
                                resolvedClearSwipeId,
                            );
                        }
                        return {
                            ok: true,
                            skipped: true,
                            skipReason: 'no_existing_ledger',
                            clearedPriorTurn: false,
                            reason: 'no_existing_ledger',
                            edgesInserted: 0,
                            warnings: [],
                            insertedEdgeIds: [],
                            insertedSupersessionIds: [],
                            updatedThreadIds: [],
                            storyTimeLabel: '',
                        };
                    },
                );
                if (res.writableEnded) return;
                return res.json(clearPayload);
            }

            // H9: Validate/resolve remote apiBaseUrl AFTER shouldClearTurn so offline turn-clears never fail on DNS lookup!
            const rawApiBaseUrl = String(body.apiBaseUrl || 'http://127.0.0.1:5011/v1');
            const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);
            if (reqSignal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }

            const provisionalMesId = targetMesId !== null ? targetMesId : body.chatMessages.length - 1;
            const batchStartMesId = (!isEdit && !shouldClearTurn && rawExtractBatchStart !== null && rawExtractBatchStart < provisionalMesId)
                ? rawExtractBatchStart
                : null;
            const priorExtractCeilingMesId = batchStartMesId !== null ? batchStartMesId : provisionalMesId;
            const provisionalTick = currentTick !== null ? currentTick : Math.max(0, provisionalMesId);
            const provisionalMsg = provisionalMesId >= 0 && provisionalMesId < body.chatMessages.length
                ? body.chatMessages[provisionalMesId]
                : null;
            const provisionalSwipeId = targetSwipeId !== null
                ? targetSwipeId
                : (Number.isInteger(provisionalMsg?.swipe_id) && provisionalMsg.swipe_id >= 0 ? provisionalMsg.swipe_id : 0);

            // L3: Register per-slot edit generation & immediately abort any older in-flight extraction on the same (dbPath, branchId, mesId, swipeId) when isEdit === true!
            const slotTracker = provisionalMesId >= 0 && provisionalSwipeId >= 0
                ? beginTurnSlotExtraction(
                    previewResolved.dbPath,
                    previewResolved.branchId,
                    provisionalMesId,
                    provisionalSwipeId,
                    { isEdit, reqSignal, batchStartMesId },
                )
                : null;
            const signal = slotTracker ? slotTracker.signal : reqSignal;
            unregisterSlotExtraction = slotTracker ? slotTracker.unregister : null;

            const knownEntities = await collectEpistemicSafeKnownEntities(req, body);
            if (reqSignal.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }
            if (slotTracker?.isSuperseded()) {
                if (res.writableEnded) return;
                return res.json(buildSupersededEditPayload());
            }

            const baseTransport = createOpenAiExtractorTransport({
                apiBaseUrl: validatedApiBaseUrl,
                apiKey: rawApiKey,
                model,
                maxTokens,
                temperature,
            });

            // L5: 3-stage extraction pipeline:
            //   Stage 1 (locked fast prepare via withExistingLedger — 0 .sqlite files created if DB does not exist yet!)
            //   Stage 2 (unlocked LLM HTTP transport — 0 locks held, 0 OpenLedgerEntry handles pinned!)
            //   Stage 3 (locked commit via withLedger / acquireLedger — stat()-verifies (dev, ino) to survive mid-LLM unlink!)
            const ledgerLockKey = `ledger:${previewResolved.dbPath}`;
            const fallbackStoryTime = storyTimeHint.slice(0, 120);

            const stage1 = await withResourceLocks([ledgerLockKey], () =>
                withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        if (reqSignal.aborted) {
                            return { aborted: true };
                        }
                        if (slotTracker?.isSuperseded()) {
                            return { superseded: true };
                        }
                        const epochBefore = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                        const { timeline, activeEdges: priorActiveEdges, fallbackParentId, inheritedCap } = readPriorActiveEdgesReadOnly(
                            ledger,
                            resolved,
                            {
                                provisionalMesId: priorExtractCeilingMesId,
                                provisionalTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            },
                        );
                        if (isEdit && timeline.exists) {
                            abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                        }

                        const effectiveKnownEntities = mergeEpistemicSafeKnownEntities(
                            knownEntities,
                            deriveEpistemicSafeLedgerEntities(priorActiveEdges, {
                                characterMode,
                                activeCharacter,
                                presentCharacters,
                            }),
                        );
                        const extractClockBranchId = timeline.exists
                            ? resolved.branchId
                            : (fallbackParentId || resolved.branchId);
                        const extractClockHeadMesId = timeline.exists
                            ? (priorExtractCeilingMesId - 1)
                            : Math.min(inheritedCap, priorExtractCeilingMesId - 1);
                        const effectiveStoryTimeHint = storyTimeHint || (
                            priorExtractCeilingMesId > 0 && extractClockHeadMesId >= 0
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: extractClockBranchId,
                                    headMesId: extractClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : ''
                        );
                        const currentClock = (priorExtractCeilingMesId > 0 && extractClockHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: extractClockBranchId,
                                headMesId: extractClockHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };

                        const prepared = prepareEpisodicExtraction({
                            chatMessages: body.chatMessages,
                            targetMesId,
                            targetSwipeId: targetSwipeId ?? undefined,
                            batchStartMesId,
                            windowSize,
                            activeCharacter,
                            presentCharacters,
                            knownEntities: effectiveKnownEntities,
                            activeEdges: priorActiveEdges,
                            storyTimeHint: effectiveStoryTimeHint,
                            currentClock,
                            currentTick,
                        });

                        if (prepared.skippable) {
                            const canClearTarget = timeline.exists
                                && prepared.targetMesId >= 0
                                && prepared.targetSwipeId >= 0
                                && prepared.skipReason !== 'missing_target_message'
                                && prepared.skipReason !== 'invalid_target_swipe_id'
                                && ledgerHasPriorTurnSwipeState(ledger, resolved.branchId, prepared.targetMesId, prepared.targetSwipeId);
                            if (canClearTarget) {
                                abortInFlightConsolidations(resolved.dbPath, resolved.branchId);
                                recordCommittedTurnSlotEdit(
                                    resolved.dbPath,
                                    resolved.branchId,
                                    prepared.targetMesId,
                                    prepared.targetSwipeId,
                                );
                                const targetSingleHash = extractSingleTargetMessageHash(messageHashes, prepared.targetMesId);
                                ledger.recordTurnDelta({
                                    branchId: resolved.branchId,
                                    parentBranchId,
                                    forkMesId,
                                    mesId: prepared.targetMesId,
                                    swipeId: prepared.targetSwipeId,
                                    tick: prepared.currentTick,
                                    contentSha256: '',
                                    replaceExisting: true,
                                    replace: true,
                                    edges: [],
                                    supersessions: [],
                                    supersedeEdges: [],
                                    epistemics: [],
                                    threadUpdates: [],
                                    resolveThreads: [],
                                    reopenThreads: [],
                                    ...(targetSingleHash && prepared.targetMesId <= timeline.headMesId
                                        ? { messageHash: targetSingleHash }
                                        : {}),
                                });
                                if (messageHashes !== null) {
                                    seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                                }
                                bumpBranchPruneEpoch(resolved.dbPath, resolved.branchId, prepared.targetMesId);
                            }
                            return {
                                aborted: false,
                                done: true,
                                result: {
                                    ok: true,
                                    skipped: true,
                                    clearedPriorTurn: canClearTarget,
                                    skipReason: prepared.skipReason,
                                    reason: prepared.skipReason,
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: fallbackStoryTime,
                                },
                            };
                        }

                        if (
                            !isEdit
                            && timeline.exists
                            && ledger.hasExtractionLog({
                                branchId: resolved.branchId,
                                mesId: prepared.targetMesId,
                                swipeId: prepared.targetSwipeId,
                                contentSha256: prepared.contentSha256,
                            })
                        ) {
                            return {
                                aborted: false,
                                done: true,
                                result: {
                                    ok: true,
                                    skipped: true,
                                    clearedPriorTurn: false,
                                    skipReason: 'already_extracted',
                                    reason: 'already_extracted',
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: fallbackStoryTime,
                                },
                            };
                        }

                        return {
                            aborted: false,
                            done: false,
                            epochBefore,
                            prepared,
                        };
                    },
                    resolved => {
                        if (reqSignal.aborted) {
                            return { aborted: true };
                        }
                        if (slotTracker?.isSuperseded()) {
                            return { superseded: true };
                        }
                        const epochBefore = getBranchPruneEpoch(resolved.dbPath, resolved.branchId);
                        const prepared = prepareEpisodicExtraction({
                            chatMessages: body.chatMessages,
                            targetMesId,
                            targetSwipeId: targetSwipeId ?? undefined,
                            batchStartMesId,
                            windowSize,
                            activeCharacter,
                            presentCharacters,
                            knownEntities,
                            activeEdges: [],
                            storyTimeHint,
                            currentTick,
                        });
                        if (prepared.skippable) {
                            return {
                                aborted: false,
                                done: true,
                                result: {
                                    ok: true,
                                    skipped: true,
                                    clearedPriorTurn: false,
                                    skipReason: prepared.skipReason,
                                    reason: prepared.skipReason,
                                    edgesInserted: 0,
                                    warnings: [],
                                    insertedEdgeIds: [],
                                    insertedSupersessionIds: [],
                                    updatedThreadIds: [],
                                    storyTimeLabel: fallbackStoryTime,
                                },
                            };
                        }
                        return {
                            aborted: false,
                            done: false,
                            epochBefore,
                            prepared,
                        };
                    },
                ),
            );

            if (stage1.aborted) {
                if (res.writableEnded) return;
                return res.json(buildStaleAbortedExtractPayload(false));
            }
            if (stage1.superseded) {
                if (res.writableEnded) return;
                return res.json(buildSupersededEditPayload());
            }

            let result;
            if (stage1.done) {
                result = stage1.result;
            } else {
                const { epochBefore, prepared } = stage1;
                const isStalePruneOrClientAbort = () =>
                    reqSignal.aborted
                    || isPruneEpochStaleForTarget(
                        previewResolved.dbPath,
                        previewResolved.branchId,
                        epochBefore,
                        prepared.targetMesId,
                    );

                if (isStalePruneOrClientAbort()) {
                    if (res.writableEnded) return;
                    return res.json(buildStaleAbortedExtractPayload(false));
                }
                if (slotTracker?.isSuperseded()) {
                    if (res.writableEnded) return;
                    return res.json(buildSupersededEditPayload());
                }

                // Stage 2: Unlocked external LLM transport call (0 locks held, 0 .sqlite files created on abort/failure).
                let rawReply;
                try {
                    rawReply = await baseTransport({
                        systemPrompt: prepared.systemPrompt,
                        userPrompt: prepared.userPrompt,
                        ...(!hasExplicitMaxTokens && prepared.recommendedMaxTokens
                            ? { maxTokens: prepared.recommendedMaxTokens }
                            : {}),
                        signal,
                    });
                } catch (extErr) {
                    if (
                        !reqSignal.aborted
                        && (slotTracker?.isSuperseded() || extErr?.code === 'RV_SUPERSEDED_BY_NEWER_EDIT')
                    ) {
                        if (res.writableEnded) return;
                        return res.json(buildSupersededEditPayload());
                    }
                    if (extErr?.code === 'RV_STALE_ABORTED_TURN' || signal.aborted || extErr?.name === 'AbortError') {
                        if (res.writableEnded) return;
                        return res.json(buildStaleAbortedExtractPayload(false));
                    }
                    if (
                        extErr?.statusCode === 400
                        || extErr?.code === 'INVALID_EXTRACTOR_URL'
                        || extErr?.statusCode === 502
                        || extErr?.statusCode === 504
                    ) {
                        throw sanitizeCompilerUpstreamError(extErr, rawApiKey);
                    }
                    throw extErr;
                }

                if (isStalePruneOrClientAbort()) {
                    if (res.writableEnded) return;
                    return res.json(buildStaleAbortedExtractPayload(false));
                }
                if (slotTracker?.isSuperseded()) {
                    if (res.writableEnded) return;
                    return res.json(buildSupersededEditPayload());
                }

                // Stage 3: Re-check epoch & slot edit generation under ledger lock, acquireLedger (stat()-verifies (dev, ino)
                // so mid-LLM unlink reopens a real on-disk .sqlite file!), and commit non-clobbering applyValidatedExtractionReply.
                result = await withResourceLocks([ledgerLockKey], async () => {
                    if (isStalePruneOrClientAbort()) {
                        return buildStaleAbortedExtractPayload(false);
                    }
                    if (slotTracker?.isSuperseded()) {
                        return buildSupersededEditPayload();
                    }
                    const lockedStat = await statRegularFileOrNull(previewResolved.dbPath);
                    if (!lockedStat) {
                        const preValidated = parseAndValidateExtractionDelta(rawReply, {
                            activeEdges: [],
                            presentCharacters,
                            defaultTick: prepared.currentTick,
                            targetMesId: prepared.targetMesId,
                            batchStartMesId: prepared.batchStartMesId,
                            storyTimeHint,
                            promptHandleMap: prepared.promptHandleMap ?? null,
                        });
                        if (!preValidated.ok) {
                            return {
                                ok: false,
                                statusCode: preValidated.statusCode,
                                error: preValidated.error,
                                warnings: preValidated.warnings,
                            };
                        }
                    }
                    return withLedger(req, body, ({ ledger, resolved }) => {
                        if (reqSignal.aborted) {
                            return buildStaleAbortedExtractPayload(false);
                        }
                        if (slotTracker?.isSuperseded()) {
                            return buildSupersededEditPayload();
                        }
                        const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                        const branchExisted = liveTimeline.exists;
                        if (!branchExisted) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const postSyncExists = branchExisted || ledger.resolveTimeline(resolved.branchId).exists;
                        const effectivePriorMesId = (prepared.batchStartMesId !== undefined && prepared.batchStartMesId < prepared.targetMesId)
                            ? prepared.batchStartMesId
                            : prepared.targetMesId;
                        const priorExtractCtx = (effectivePriorMesId > 0 && !postSyncExists)
                            ? readPriorActiveEdgesReadOnly(ledger, resolved, {
                                provisionalMesId: effectivePriorMesId,
                                provisionalTick: prepared.currentTick,
                                parentBranchId,
                                forkMesId,
                                parsedActiveSwipes,
                                messageHashes,
                            })
                            : null;
                        const liveActiveEdges = effectivePriorMesId > 0
                            ? (postSyncExists
                                ? (ledger.getActiveEdges({
                                    branchId: resolved.branchId,
                                    headMesId: effectivePriorMesId - 1,
                                    currentTick: prepared.currentTick,
                                    ...(parsedActiveSwipes ? { activeSwipes: parsedActiveSwipes } : {}),
                                }) || [])
                                : priorExtractCtx.activeEdges)
                            : [];
                        const applyClockBranchId = postSyncExists
                            ? resolved.branchId
                            : (priorExtractCtx?.fallbackParentId || resolved.branchId);
                        const applyClockHeadMesId = postSyncExists
                            ? (effectivePriorMesId - 1)
                            : Math.min(priorExtractCtx?.inheritedCap ?? -1, effectivePriorMesId - 1);
                        const effectiveStoryTimeHint = storyTimeHint || (
                            effectivePriorMesId > 0 && applyClockHeadMesId >= 0
                                ? ledger.getLatestStoryTimeLabel({
                                    branchId: applyClockBranchId,
                                    headMesId: applyClockHeadMesId,
                                    activeSwipes: parsedActiveSwipes,
                                })
                                : ''
                        ) || prepared.storyTimeHint || '';
                        const currentClock = (effectivePriorMesId > 0 && applyClockHeadMesId >= 0)
                            ? ledger.getNarrativeClock({
                                branchId: applyClockBranchId,
                                headMesId: applyClockHeadMesId,
                                activeSwipes: parsedActiveSwipes,
                            })
                            : { timeEpoch: 0, storyDay: 0 };
                        const targetSingleHash = extractSingleTargetMessageHash(messageHashes, prepared.targetMesId);
                        const batchTargetTurns = (prepared.batchStartMesId !== undefined && prepared.batchStartMesId < prepared.targetMesId)
                            ? buildBatchTargetTurnSlots({
                                chatMessages: body.chatMessages,
                                batchStartMesId: prepared.batchStartMesId,
                                targetMesId: prepared.targetMesId,
                                targetSwipeId: prepared.targetSwipeId,
                                parsedActiveSwipes,
                                messageHashes,
                            })
                            : null;
                        const applied = applyValidatedExtractionReply({
                            ledger,
                            branchId: resolved.branchId,
                            parentBranchId,
                            forkMesId,
                            targetMesId: prepared.targetMesId,
                            targetSwipeId: prepared.targetSwipeId,
                            batchStartMesId: prepared.batchStartMesId,
                            batchTargetTurns,
                            contentSha256: prepared.contentSha256,
                            currentTick: prepared.currentTick,
                            currentClock,
                            rawReply,
                            presentCharacters,
                            storyTimeHint: effectiveStoryTimeHint,
                            activeEdges: liveActiveEdges,
                            promptHandleMap: prepared.promptHandleMap ?? null,
                            ...(branchExisted
                                ? (targetSingleHash ? { messageHash: targetSingleHash } : {})
                                : { messageHashes }),
                            isEdit,
                            replace: isEdit,
                        });
                        if (applied?.ok) {
                            if (isEdit && !applied.skipped) {
                                slotTracker?.markCommitted();
                                bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            }
                            if (branchExisted) {
                                if (messageHashes !== null) {
                                    seedMissingBranchMessagesOnly(ledger, resolved.branchId, messageHashes);
                                }
                            } else if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                        }
                        return applied;
                    });
                });
            }

            if (res.writableEnded) return;
            if (!result.ok) {
                return res.status(result.statusCode || 502).json({
                    ok: false,
                    error: result.error || 'Extraction reply rejected.',
                    warnings: result.warnings ?? [],
                });
            }

            return res.json({
                ok: true,
                skipped: Boolean(result.skipped),
                skipReason: result.skipReason ?? null,
                ...(result.clearedPriorTurn !== undefined ? { clearedPriorTurn: Boolean(result.clearedPriorTurn) } : {}),
                ...(result.reason !== undefined ? { reason: result.reason } : {}),
                ...(result.edgesInserted !== undefined ? { edgesInserted: result.edgesInserted } : {}),
                warnings: result.warnings ?? [],
                insertedEdgeIds: result.insertedEdgeIds ?? [],
                insertedSupersessionIds: result.insertedSupersessionIds ?? [],
                updatedThreadIds: result.updatedThreadIds ?? [],
                storyTimeLabel: result.storyTimeLabel ?? '',
                narrativeClock: result.narrativeClock ?? {
                    timeEpoch: result.timeEpoch ?? 0,
                    storyDay: result.storyDay ?? 0,
                },
            });
        } catch (err) {
            if (res.writableEnded) return;
            return sendError(res, err);
        } finally {
            if (unregisterSlotExtraction) unregisterSlotExtraction();
            cleanup();
        }
    });

    router.post('/episodic/query', async (req, res) => {
        try {
            const body = req.body ?? {};
            const characterMode = parseOptionalCharacterMode(body.characterMode);
            if (body.knowerContextText !== undefined && typeof body.knowerContextText !== 'string') {
                return res.status(400).json({ ok: false, error: 'knowerContextText must be a string when provided.' });
            }
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const queryText = parseOptionalNullableString(body.queryText, 'queryText');
            const latestTurnText = body.latestTurnText !== undefined
                ? parseOptionalNullableString(body.latestTurnText, 'latestTurnText')
                : undefined;
            const priorContextText = parseOptionalNullableString(body.priorContextText, 'priorContextText');
            const activeCharacter = parseOptionalNullableString(body.activeCharacter, 'activeCharacter');
            const explicitAliases = parseOptionalStringArrayArg(body.activeCharacterAliases, 'activeCharacterAliases');
            const presentCharacters = parseOptionalStringArrayArg(body.presentCharacters, 'presentCharacters');
            const tokenBudget = body.tokenBudget !== undefined
                ? parseOptionalPositiveNumberArg(body.tokenBudget, 'tokenBudget', { defaultVal: 280, min: 40, max: 2500 })
                : 280;
            const maxEdges = body.maxEdges !== undefined
                ? parseOptionalPositiveNumberArg(body.maxEdges, 'maxEdges', { defaultVal: 8, min: 1, max: 32 })
                : 8;
            const minSalience = body.minSalience !== undefined && Number.isFinite(Number(body.minSalience))
                ? Number(body.minSalience)
                : 0.08;

            let resolvedAliases = explicitAliases;
            let resolvedPresentCharacters = presentCharacters;
            if (activeCharacter || presentCharacters.length > 0) {
                await withOptionalExistingVaultIndexes(req, body, leases => {
                    if (leases.length === 0) return;
                    const indexes = leases.map(l => l.idx);
                    if (activeCharacter) {
                        const expanded = resolveIdentityKeysAcrossIndexes(indexes, [activeCharacter]);
                        for (const alias of explicitAliases) {
                            const k = normalizeLookupKey(alias);
                            if (k) expanded.add(k);
                        }
                        resolvedAliases = [...expanded];
                    }
                    if (presentCharacters.length > 0) {
                        resolvedPresentCharacters = [...resolveIdentityKeysAcrossIndexes(indexes, presentCharacters)];
                    }
                });
            }

            const result = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => {
                    const queryRes = ledger.queryEpisodicMemory({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick,
                        activeSwipes,
                        queryText,
                        latestTurnText,
                        priorContextText,
                        activeCharacter,
                        activeCharacterAliases: resolvedAliases,
                        characterMode,
                        presentCharacters: resolvedPresentCharacters,
                        knowerContextText: typeof body.knowerContextText === 'string' ? body.knowerContextText : undefined,
                        tokenBudget,
                        maxEdges,
                        minSalience,
                        includeOpenThreads: body.includeOpenThreads !== false,
                        recordRecall: body.recordRecall === true,
                    });
                    const authorizedEdges = buildEpistemicSafeCausalPool(queryRes);
                    const causalChains = buildCausalChainsMap(
                        authorizedEdges,
                        (queryRes.hits ?? []).map(h => h.edgeId),
                        { maxDepth: 6, escapeMacros: true },
                    );
                    return { ...queryRes, causalChains };
                },
                resolved => buildEmptyEpisodicQueryResult(resolved.branchId, { headMesId, currentTick }),
                { readOnly: body.recordRecall !== true },
            );
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/inspect', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.includeCausalChains !== undefined && typeof body.includeCausalChains !== 'boolean') {
                return res.status(400).json({
                    ok: false,
                    error: 'includeCausalChains must be a boolean when provided.',
                });
            }
            const includeCausalChains = body.includeCausalChains !== false;
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');

            const payload = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => {
                    const timeline = ledger.resolveTimeline(resolved.branchId, { headMesId, activeSwipes });
                    const effectiveTick = currentTick !== null ? currentTick : timeline.currentTick;
                    const extractionCoverage = ledger.getExtractedTurnCoverage(resolved.branchId, {
                        headMesId,
                        activeSwipes,
                    });
                    const stats = {
                        ...ledger.getStats(resolved.branchId, { headMesId, activeSwipes }),
                        ...extractionCoverage,
                    };
                    const narrativeClock = ledger.getNarrativeClock({
                        branchId: resolved.branchId,
                        headMesId,
                        activeSwipes,
                    });
                    const activeEdges = ledger.getActiveEdges({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick: effectiveTick,
                        activeSwipes,
                    });
                    const supersededEdges = ledger.getSupersededAndExpiredEdges({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick: effectiveTick,
                        activeSwipes,
                        onlyUnconsolidated: false,
                    });
                    const storyArcs = summarizeStoryArcs(activeEdges, { currentTick: effectiveTick });
                    const causalChains = includeCausalChains
                        ? buildCausalChainsMap(
                            activeEdges,
                            activeEdges.map(e => e.edgeId),
                            { maxDepth: 6 },
                        )
                        : {};

                    return {
                        ok: true,
                        branchId: resolved.branchId,
                        narrativeClock,
                        stats,
                        activeEdges,
                        supersededEdges,
                        storyArcs,
                        causalChains,
                    };
                },
                resolved => ({
                    ok: true,
                    branchId: resolved.branchId,
                    narrativeClock: { timeEpoch: 0, storyDay: 0 },
                    stats: {
                        dbPath: resolved.dbPath,
                        branchCount: 0,
                        totalEdges: 0,
                        activeEdges: 0,
                        supersededEdges: 0,
                        openThreads: 0,
                        consolidatedEdges: 0,
                        epistemicRows: 0,
                        narrativeClock: { timeEpoch: 0, storyDay: 0 },
                        extractedTurnCount: 0,
                        firstExtractedMesId: null,
                        lastExtractedMesId: null,
                        extractedMesIds: [],
                    },
                    activeEdges: [],
                    supersededEdges: [],
                    storyArcs: [],
                    causalChains: {},
                }),
                { readOnly: true },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    function parseOptionalKnownByArg(val, { allowOmitted = false } = {}) {
        if (val === undefined) {
            return allowOmitted ? undefined : [];
        }
        if (val === null) return [];
        const rawList = parseOptionalStringArrayArg(val, 'knownBy');
        if (rawList.length > 32) {
            const err = new Error('knownBy exceeds maximum count of 32 entries.');
            err.statusCode = 400;
            throw err;
        }
        return rawList.map(item => item.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 120)).filter(Boolean);
    }

    router.post('/episodic/edge/create', async (req, res) => {
        try {
            const body = req.body ?? {};
            const factText = parseOptionalNullableString(body.factText, 'factText').trim();
            if (!factText) {
                return res.status(400).json({ ok: false, error: 'factText must be a non-empty string.' });
            }
            const edgeKind = parseOptionalNullableString(body.edgeKind, 'edgeKind').trim() || 'state';
            const threadStatus = body.threadStatus !== undefined && body.threadStatus !== null
                ? parseOptionalNullableString(body.threadStatus, 'threadStatus').trim()
                : undefined;
            const visibility = parseOptionalNullableString(body.visibility, 'visibility').trim() || 'public';
            const knownBy = parseOptionalKnownByArg(body.knownBy, { allowOmitted: false });
            const subjectRaw = parseOptionalNullableString(body.subjectRaw, 'subjectRaw');
            const storyTimeLabel = parseOptionalNullableString(body.storyTimeLabel, 'storyTimeLabel');
            const isPinned = parseOptionalStrictBoolean(body.isPinned, 'isPinned', false);
            const explicitMesId = parseOptionalIntArg(body.sourceMesId, 'sourceMesId', { min: -1 });
            const explicitSwipeId = parseOptionalIntArg(body.sourceSwipeId, 'sourceSwipeId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            // Validate optional lineage fields before opening ledger
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withLedger(req, body, ({ ledger, resolved }) => {
                    syncPreWriteBranchMetadata(ledger, resolved, body);
                    preparedMissingLedgerBranches.delete(branchPruneEpochKey(resolved.dbPath, resolved.branchId));

                    const timeline = ledger.resolveTimeline(resolved.branchId);
                    const resolvedMesId = explicitMesId !== null
                        ? explicitMesId
                        : (timeline.exists ? timeline.headMesId : (parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 }) ?? -1));
                    const resolvedSwipeId = explicitSwipeId !== null
                        ? explicitSwipeId
                        : (resolvedMesId >= 0 ? (timeline.effectiveSwipes.get(resolvedMesId) ?? 0) : 0);

                    const { edgeId, edge } = ledger.addManualEdge({
                        branchId: resolved.branchId,
                        factText,
                        edgeKind,
                        threadStatus,
                        visibility,
                        knownBy,
                        subjectRaw,
                        storyTimeLabel,
                        isPinned,
                        sourceMesId: isPinned ? 0 : (resolvedMesId >= 0 ? resolvedMesId : null),
                        sourceSwipeId: isPinned ? 0 : resolvedSwipeId,
                        currentTick: currentTick !== null ? currentTick : (timeline.exists ? timeline.currentTick : null),
                    });
                    bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                    return {
                        ok: true,
                        branchId: resolved.branchId,
                        edgeId,
                        edge,
                    };
                }),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/update', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            const factText = body.factText !== undefined
                ? parseOptionalNullableString(body.factText, 'factText')
                : undefined;
            const edgeKind = body.edgeKind !== undefined
                ? parseOptionalNullableString(body.edgeKind, 'edgeKind')
                : undefined;
            const threadStatus = body.threadStatus !== undefined
                ? parseOptionalNullableString(body.threadStatus, 'threadStatus')
                : undefined;
            const visibility = body.visibility !== undefined
                ? parseOptionalNullableString(body.visibility, 'visibility')
                : undefined;
            const knownBy = parseOptionalKnownByArg(body.knownBy, { allowOmitted: true });
            const subjectRaw = body.subjectRaw !== undefined
                ? parseOptionalNullableString(body.subjectRaw, 'subjectRaw')
                : undefined;
            const storyTimeLabel = body.storyTimeLabel !== undefined
                ? parseOptionalNullableString(body.storyTimeLabel, 'storyTimeLabel')
                : undefined;
            const isPinned = body.isPinned !== undefined
                ? parseOptionalStrictBoolean(body.isPinned, 'isPinned', false)
                : undefined;
            const currentMesId = parseOptionalIntArg(body.currentMesId, 'currentMesId', { min: -1 });
            const currentSwipeId = parseOptionalIntArg(body.currentSwipeId, 'currentSwipeId', { min: 0 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const resUpdate = ledger.updateEdge({
                            branchId: resolved.branchId,
                            edgeId,
                            factText,
                            edgeKind,
                            threadStatus,
                            visibility,
                            knownBy,
                            subjectRaw,
                            storyTimeLabel,
                            isPinned,
                            currentMesId,
                            currentSwipeId,
                            currentTick,
                        });
                        bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        return {
                            ok: true,
                            branchId: resolved.branchId,
                            edgeId: resUpdate.edgeId,
                            edge: resUpdate.edge,
                        };
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/restore', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const resRestore = ledger.restoreSupersededEdge({
                            branchId: resolved.branchId,
                            edgeId,
                        });
                        bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        return {
                            ok: true,
                            branchId: resolved.branchId,
                            edgeId: resRestore.edgeId,
                            restoredSupersessions: resRestore.restoredSupersessions,
                            clearedExpiry: resRestore.clearedExpiry,
                        };
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/delete', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const resDel = ledger.deleteEdge({
                            branchId: resolved.branchId,
                            edgeId,
                        });
                        bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        return {
                            ok: true,
                            branchId: resolved.branchId,
                            edgeId: resDel.edgeId,
                            deleted: resDel.deleted,
                        };
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/edge/supersede', async (req, res) => {
        try {
            const body = req.body ?? {};
            const edgeId = parseOptionalNullableString(body.edgeId, 'edgeId').trim();
            if (!edgeId) {
                return res.status(400).json({ ok: false, error: 'edgeId must be a non-empty string.' });
            }
            const explicitMesId = parseOptionalIntArg(body.sourceMesId, 'sourceMesId', { min: 0 });
            const explicitSwipeId = parseOptionalIntArg(body.sourceSwipeId, 'sourceSwipeId', { min: 0 });
            const supersededAtTick = parseOptionalIntArg(body.supersededAtTick, 'supersededAtTick', { min: 0 });
            const reason = parseOptionalNullableString(body.reason, 'reason').trim() || 'manual';
            // H3: Validate optional lineage fields upfront before opening ledger
            parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            parseOptionalMessageHashes(body.messageHashes, 'messageHashes');

            const previewResolved = await resolveLedgerPaths(req, body, { createDir: false });
            abortInFlightConsolidations(previewResolved.dbPath, previewResolved.branchId);
            const payload = await withResourceLocks(
                [`ledger:${previewResolved.dbPath}`],
                () => withExistingLedger(
                    req,
                    body,
                    ({ ledger, resolved }) => {
                        const branchExists = ledger.resolveTimeline(resolved.branchId).exists;
                        if (branchExists || resolved.mainChat || body.parentBranchId !== undefined || body.forkMesId !== undefined) {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                        }
                        const timeline = ledger.resolveTimeline(resolved.branchId);
                        const sourceMesId = explicitMesId !== null ? explicitMesId : Math.max(0, timeline.headMesId);
                        const sourceSwipeId = explicitSwipeId !== null
                            ? explicitSwipeId
                            : (timeline.effectiveSwipes.get(sourceMesId) ?? 0);

                        try {
                            const { supersessionId } = ledger.supersedeEdge({
                                branchId: resolved.branchId,
                                supersededEdgeId: edgeId,
                                sourceMesId,
                                sourceSwipeId,
                                supersededAtTick,
                                reason,
                                requireBranchVisible: true,
                            });
                            bumpBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            return {
                                ok: true,
                                supersessionId,
                                branchId: resolved.branchId,
                                edgeId,
                            };
                        } catch (supErr) {
                            if (!Number.isInteger(supErr?.statusCode)) {
                                supErr.statusCode = /does not exist/i.test(String(supErr?.message || '')) ? 404 : 400;
                            }
                            throw supErr;
                        }
                    },
                    () => {
                        const err = new Error(`Edge '${edgeId}' does not exist.`);
                        err.statusCode = 404;
                        throw err;
                    },
                ),
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/consolidate/prepare', async (req, res) => {
        try {
            const body = req.body ?? {};
            const mode = body.mode !== undefined ? String(body.mode).trim().toLowerCase() : 'deterministic';
            if (mode !== 'deterministic' && mode !== 'llm') {
                return res.status(400).json({ ok: false, error: "mode must be 'deterministic' or 'llm'." });
            }
            const writeToVault = parseOptionalStrictBoolean(body.writeToVault, 'writeToVault', false);

            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');

            if (!writeToVault) {
                const prepared = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        const timeline = ledger.resolveTimeline(resolved.branchId);
                        const branchConsolidationEpoch = getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                        const timelineSnapshot = {
                            exists: Boolean(timeline.exists),
                            headMesId: timeline.headMesId,
                            effectiveSwipes: Object.fromEntries(timeline.effectiveSwipes),
                        };
                        const prepOut = await prepareMemoryConsolidation({
                            ledger,
                            vaultDir: null,
                            branchId: resolved.branchId,
                            headMesId,
                            currentTick,
                            activeSwipes,
                            mode,
                            writeToVault: false,
                        });
                        return {
                            ...prepOut,
                            branchConsolidationEpoch,
                            timelineSnapshot,
                        };
                    },
                    resolved => ({
                        branchId: resolved.branchId,
                        headMesId,
                        currentTick,
                        mode,
                        writeToVault: false,
                        branchConsolidationEpoch: getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId),
                        timelineSnapshot: {
                            exists: false,
                            headMesId: -1,
                            effectiveSwipes: {},
                        },
                        allowAppendOnHumanAuthored: false,
                        contradictions: [],
                        contradictionCheck: null,
                        plans: [],
                        alreadyArchivedByRelPath: [],
                        skippedHumanAuthored: [],
                        skippedSecretMismatch: [],
                        unmatchedSubjects: [],
                    }),
                    { readOnly: true },
                );

                const safePrepared = stripSecretConsolidationPlanFields(prepared);
                return res.json({
                    ok: true,
                    ...safePrepared,
                    writeToVault: false,
                });
            }

            const resolvedVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
            if (!resolvedVault) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const maxPages = body.maxPages !== undefined
                ? parseOptionalPositiveNumberArg(body.maxPages, 'maxPages', { defaultVal: 20, min: 1, max: 100 })
                : 20;
            const metaPath = await getVaultMetaPath(req, resolvedVault.vaultId);
            const meta = await readVaultMeta(metaPath);
            const disabledRelPaths = [
                ...new Set([
                    ...meta.disabledRelPaths,
                    ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                    ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
                ]),
            ];

            const includeEnduringFacts = Boolean(body.includeEnduringFacts);
            const allowAppendOnHumanAuthored = body.allowAppendOnHumanAuthored !== false;
            const externalEntityKeys = await collectSiblingTierEntityKeys(req, body, resolvedVault);
            const prepared = await withExistingLedger(
                req,
                body,
                ({ ledger, resolved }) => prepareMemoryConsolidation({
                    ledger,
                    vaultDir: resolvedVault.vaultDir,
                    branchId: resolved.branchId,
                    headMesId,
                    currentTick,
                    activeSwipes,
                    mode,
                    writeToVault: true,
                    includeEnduringFacts,
                    allowAppendOnHumanAuthored,
                    disabledRelPaths,
                    externalEntityKeys,
                    maxPages,
                }),
                resolved => ({
                    branchId: resolved.branchId,
                    headMesId,
                    currentTick,
                    mode,
                    writeToVault: true,
                    allowAppendOnHumanAuthored,
                    contradictions: [],
                    contradictionCheck: null,
                    plans: [],
                    alreadyArchivedByRelPath: [],
                    skippedHumanAuthored: [],
                    skippedSecretMismatch: [],
                    unmatchedSubjects: [],
                }),
                { readOnly: true },
            );

            const safePrepared = stripSecretConsolidationPlanFields(prepared);
            return res.json({
                ok: true,
                ...safePrepared,
                writeToVault: true,
                includeEnduringFacts,
                maxPages,
                disabledRelPaths,
            });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/consolidate/finalize', async (req, res) => {
        try {
            const body = req.body ?? {};
            if (!body.prepared || typeof body.prepared !== 'object' || Array.isArray(body.prepared)) {
                return res.status(400).json({ ok: false, error: 'prepared must be an object.' });
            }
            const writeToVault = parseOptionalStrictBoolean(body.writeToVault, 'writeToVault', false);
            const validatedLlmReplies = parseOptionalLlmRepliesByRelPath(body.llmRepliesByRelPath);
            const clientPrepared = body.prepared;
            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            if (body.parentBranchId !== undefined && body.parentBranchId !== null) {
                parseOptionalNullableString(body.parentBranchId, 'parentBranchId');
            }
            parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            const effectiveHeadMesId = headMesId !== null
                ? headMesId
                : parseOptionalIntArg(clientPrepared.headMesId, 'prepared.headMesId', { min: -1 });
            const effectiveCurrentTick = currentTick !== null
                ? currentTick
                : parseOptionalIntArg(clientPrepared.currentTick, 'prepared.currentTick', { min: 0 });
            const rawMode = body.mode !== undefined
                ? String(body.mode).trim().toLowerCase()
                : (clientPrepared.mode !== undefined ? String(clientPrepared.mode).trim().toLowerCase() : 'deterministic');
            if (rawMode !== 'deterministic' && rawMode !== 'llm') {
                return res.status(400).json({ ok: false, error: "mode must be 'deterministic' or 'llm'." });
            }
            const dryRun = Boolean(body.dryRun);

            if (!writeToVault) {
                if (clientPrepared.plans !== undefined && !Array.isArray(clientPrepared.plans)) {
                    return res.status(400).json({ ok: false, error: 'prepared.plans must be an array.' });
                }
                if (Array.isArray(clientPrepared.plans) && clientPrepared.plans.length > 0) {
                    return res.status(400).json({
                        ok: false,
                        error: 'Vault page plans require writeToVault: true; ledger-only Memory Sleep never writes to Markdown vaults.',
                    });
                }
                let contradictionReply = '';
                if (body.contradictionReply !== undefined && body.contradictionReply !== null) {
                    if (typeof body.contradictionReply !== 'string') {
                        return res.status(400).json({ ok: false, error: 'contradictionReply must be a string.' });
                    }
                    if (body.contradictionReply.length > 100_000) {
                        return res.status(413).json({ ok: false, error: 'contradictionReply exceeds maximum allowed size.' });
                    }
                    contradictionReply = body.contradictionReply;
                }

                // H2: Validate optional prepare-stage epoch and timeline snapshot so 3-stage ST Active API
                // Memory Sleep rejects mid-flight swipes, rewinds, edits, or new turns with 409 STALE_PRUNED_BRANCH.
                let expectedPreparedEpoch = null;
                if (clientPrepared.branchConsolidationEpoch !== undefined && clientPrepared.branchConsolidationEpoch !== null) {
                    const parsedEpoch = Number(clientPrepared.branchConsolidationEpoch);
                    if (!Number.isInteger(parsedEpoch) || parsedEpoch < 0) {
                        return res.status(400).json({ ok: false, error: 'prepared.branchConsolidationEpoch must be a non-negative integer.' });
                    }
                    expectedPreparedEpoch = parsedEpoch;
                }
                let preparedTimelineSnapshot = null;
                if (clientPrepared.timelineSnapshot !== undefined && clientPrepared.timelineSnapshot !== null) {
                    if (typeof clientPrepared.timelineSnapshot !== 'object' || Array.isArray(clientPrepared.timelineSnapshot)) {
                        return res.status(400).json({ ok: false, error: 'prepared.timelineSnapshot must be an object.' });
                    }
                    const snapHead = Number(clientPrepared.timelineSnapshot.headMesId);
                    if (!Number.isInteger(snapHead) || snapHead < -1) {
                        return res.status(400).json({ ok: false, error: 'prepared.timelineSnapshot.headMesId must be an integer >= -1.' });
                    }
                    const rawSnapSwipes = clientPrepared.timelineSnapshot.effectiveSwipes;
                    const snapSwipesMap = new Map();
                    if (rawSnapSwipes !== undefined && rawSnapSwipes !== null) {
                        if (typeof rawSnapSwipes !== 'object' || Array.isArray(rawSnapSwipes)) {
                            return res.status(400).json({ ok: false, error: 'prepared.timelineSnapshot.effectiveSwipes must be an object.' });
                        }
                        for (const [k, v] of Object.entries(rawSnapSwipes)) {
                            const mesNum = Number(k);
                            const swipeNum = Number(v);
                            if (Number.isInteger(mesNum) && mesNum >= 0 && Number.isInteger(swipeNum) && swipeNum >= 0) {
                                snapSwipesMap.set(mesNum, swipeNum);
                            }
                        }
                    }
                    preparedTimelineSnapshot = {
                        exists: Boolean(clientPrepared.timelineSnapshot.exists),
                        headMesId: snapHead,
                        effectiveSwipes: snapSwipesMap,
                    };
                }

                const runLedgerOnlyFinalize = async ({ ledger, resolved }) => {
                    if (
                        clientPrepared.branchId !== undefined
                        && clientPrepared.branchId !== null
                        && String(clientPrepared.branchId).trim() !== resolved.branchId
                    ) {
                        const err = new Error('prepared.branchId does not match request branchId.');
                        err.statusCode = 400;
                        throw err;
                    }
                    if (
                        expectedPreparedEpoch !== null
                        && getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId) !== expectedPreparedEpoch
                    ) {
                        throw createStalePrunedBranchError();
                    }
                    const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                    if (preparedTimelineSnapshot) {
                        if (
                            Boolean(liveTimeline.exists) !== preparedTimelineSnapshot.exists
                            || liveTimeline.headMesId !== preparedTimelineSnapshot.headMesId
                            || haveEffectiveSwipesChanged(preparedTimelineSnapshot.effectiveSwipes, liveTimeline.effectiveSwipes)
                        ) {
                            throw createStalePrunedBranchError();
                        }
                    }
                    // H2: NEVER call syncPreWriteBranchMetadata on an already-existing branch during finalize,
                    // so stale prepare-time headMesId/activeSwipes can never roll back live branch state!
                    if (!dryRun && !liveTimeline.exists) {
                        syncPreWriteBranchMetadata(ledger, resolved, body);
                        if (body.messageHashes !== undefined) {
                            ensureLedgerBranchMessagesSynced(
                                ledger,
                                resolved.branchId,
                                parseOptionalMessageHashes(body.messageHashes, 'messageHashes'),
                            );
                        }
                    }
                    let extraContradictions = [];
                    const auditWarnings = [];
                    let llmAuditFailed = false;
                    if (rawMode === 'llm') {
                        const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};
                        const rawActive = await ledger.getActiveEdges({
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            ...swipeOpt,
                        });
                        if (contradictionReply.trim()) {
                            const checked = parseContradictionCheckReply(contradictionReply, rawActive);
                            extraContradictions = checked.pairs;
                            if (checked.warnings.length > 0) {
                                auditWarnings.push(...checked.warnings);
                            }
                            if (checked.parseFailed) {
                                llmAuditFailed = true;
                            }
                        } else if (
                            (clientPrepared.contradictionCheck && typeof clientPrepared.contradictionCheck === 'object')
                            || (body.contradictionReply !== undefined && countContradictionEligibleEdges(rawActive) >= 2)
                        ) {
                            llmAuditFailed = true;
                            auditWarnings.push('Empty contradiction check reply.');
                        }
                    }
                    const serverPrepared = await prepareMemoryConsolidation({
                        ledger,
                        vaultDir: null,
                        branchId: resolved.branchId,
                        headMesId: effectiveHeadMesId,
                        currentTick: effectiveCurrentTick,
                        activeSwipes,
                        mode: rawMode,
                        writeToVault: false,
                        extraContradictions,
                    });
                    const finalized = await finalizeMemoryConsolidation({
                        ledger,
                        vaultDir: null,
                        branchId: resolved.branchId,
                        headMesId: effectiveHeadMesId,
                        currentTick: effectiveCurrentTick,
                        activeSwipes,
                        prepared: serverPrepared,
                        writeToVault: false,
                        dryRun,
                    });
                    if (llmAuditFailed || auditWarnings.length > 0) {
                        return {
                            ...finalized,
                            llmAuditFailed,
                            warnings: auditWarnings,
                        };
                    }
                    return finalized;
                };

                const buildMissingLedgerResult = async (resolved) => {
                    if (
                        clientPrepared.branchId !== undefined
                        && clientPrepared.branchId !== null
                        && String(clientPrepared.branchId).trim() !== resolved.branchId
                    ) {
                        const err = new Error('prepared.branchId does not match request branchId.');
                        err.statusCode = 400;
                        throw err;
                    }
                    if (
                        (expectedPreparedEpoch !== null
                            && getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId) !== expectedPreparedEpoch)
                        || preparedTimelineSnapshot?.exists === true
                    ) {
                        throw createStalePrunedBranchError();
                    }
                    return {
                        ok: true,
                        dryRun,
                        writeToVault: false,
                        prunedContradictionCount: 0,
                        updatedFiles: [],
                        consolidatedEdgeCount: 0,
                        skippedHumanAuthored: [],
                        skippedSecretMismatch: [],
                    };
                };

                if (dryRun) {
                    const finalizeResult = await withExistingLedger(
                        req,
                        body,
                        runLedgerOnlyFinalize,
                        buildMissingLedgerResult,
                        { readOnly: true },
                    );
                    return res.json({ ok: true, ...finalizeResult });
                }

                const resolvedLedgerPreview = await resolveLedgerPaths(req, body, { createDir: false });
                const finalizeResult = await withResourceLocks(
                    [`ledger:${resolvedLedgerPreview.dbPath}`],
                    () => withExistingLedger(req, body, runLedgerOnlyFinalize, buildMissingLedgerResult),
                );
                return res.json({ ok: true, ...finalizeResult });
            }

            // Validate explicit embedder* fields BEFORE any disk or ledger mutation.
            const resyncEmb = await resolveMutationResyncEmbedder(req, body);

            const resolvedVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
            if (!resolvedVault) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const includeEnduringFacts = body.includeEnduringFacts !== undefined
                ? Boolean(body.includeEnduringFacts)
                : Boolean(clientPrepared.includeEnduringFacts);
            const allowAppendOnHumanAuthored = body.allowAppendOnHumanAuthored !== undefined
                ? Boolean(body.allowAppendOnHumanAuthored)
                : (clientPrepared.allowAppendOnHumanAuthored !== false);
            const maxPages = body.maxPages !== undefined
                ? parseOptionalPositiveNumberArg(body.maxPages, 'maxPages', { defaultVal: 20, min: 1, max: 100 })
                : (clientPrepared.maxPages !== undefined
                    ? parseOptionalPositiveNumberArg(clientPrepared.maxPages, 'prepared.maxPages', { defaultVal: 20, min: 1, max: 100 })
                    : 20);

            const metaPath = await getVaultMetaPath(req, resolvedVault.vaultId);
            const meta = await readVaultMeta(metaPath);
            // Union authoritative server meta.disabledRelPaths with any caller/prepared restrictions
            // (additional entries can only restrict targets, never bypass server-muted notes).
            const serverDisabledRelPaths = [
                ...new Set([
                    ...meta.disabledRelPaths,
                    ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                    ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
                    ...parseOptionalStringArrayArg(clientPrepared.disabledRelPaths, 'prepared.disabledRelPaths'),
                ]),
            ];

            const externalEntityKeys = await collectSiblingTierEntityKeys(req, body, resolvedVault);

            if (dryRun) {
                const finalizeResult = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        const serverPrepared = await prepareMemoryConsolidation({
                            ledger,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            activeSwipes,
                            mode: rawMode,
                            includeEnduringFacts,
                            allowAppendOnHumanAuthored,
                            disabledRelPaths: serverDisabledRelPaths,
                            externalEntityKeys,
                            maxPages,
                        });

                        await verifyClientPreparedAgainstServer({
                            clientPrepared,
                            serverPrepared,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            serverDisabledRelPaths,
                        });

                        return finalizeMemoryConsolidation({
                            ledger,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            activeSwipes,
                            prepared: serverPrepared,
                            llmRepliesByRelPath: validatedLlmReplies,
                            dryRun: true,
                        });
                    },
                    async resolved => {
                        const emptyServerPrepared = {
                            branchId: resolved.branchId,
                            headMesId: effectiveHeadMesId,
                            currentTick: effectiveCurrentTick,
                            mode: rawMode,
                            allowAppendOnHumanAuthored,
                            contradictions: [],
                            plans: [],
                            alreadyArchivedByRelPath: [],
                            skippedHumanAuthored: [],
                            skippedSecretMismatch: [],
                            unmatchedSubjects: [],
                        };
                        await verifyClientPreparedAgainstServer({
                            clientPrepared,
                            serverPrepared: emptyServerPrepared,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            serverDisabledRelPaths,
                        });
                        return {
                            ok: true,
                            dryRun: true,
                            prunedContradictionCount: 0,
                            updatedFiles: [],
                            consolidatedEdgeCount: 0,
                            skippedHumanAuthored: [],
                            skippedSecretMismatch: [],
                        };
                    },
                    { readOnly: true },
                );
                return res.json({ ok: true, ...finalizeResult });
            }

            const resolvedLedgerPreview = await resolveLedgerPaths(req, body, { createDir: false });
            const finalizeResult = await withResourceLocks(
                [`vault:${resolvedVault.dbPath}`, `ledger:${resolvedLedgerPreview.dbPath}`],
                async () => {
                    const currentVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
                    if (!currentVault) {
                        const err = new Error('Vault not found.');
                        err.statusCode = 404;
                        throw err;
                    }
                    const latestMeta = await readVaultMeta(metaPath);
                    const lockedDisabledRelPaths = [
                        ...new Set([
                            ...latestMeta.disabledRelPaths,
                            ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                            ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
                            ...parseOptionalStringArrayArg(clientPrepared.disabledRelPaths, 'prepared.disabledRelPaths'),
                        ]),
                    ];

                    const resObj = await withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (body.messageHashes !== undefined) {
                                ensureLedgerBranchMessagesSynced(
                                    ledger,
                                    resolved.branchId,
                                    parseOptionalMessageHashes(body.messageHashes, 'messageHashes'),
                                );
                            }
                            // Re-derive authoritative server plan so untrusted client `body.prepared`
                            // cannot bypass secret isolation, muted notes, human_authored guards, or ledger integrity.
                            const serverPrepared = await prepareMemoryConsolidation({
                                ledger,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId: effectiveHeadMesId,
                                currentTick: effectiveCurrentTick,
                                activeSwipes,
                                mode: rawMode,
                                includeEnduringFacts,
                                allowAppendOnHumanAuthored,
                                disabledRelPaths: lockedDisabledRelPaths,
                                externalEntityKeys,
                                maxPages,
                            });

                            await verifyClientPreparedAgainstServer({
                                clientPrepared,
                                serverPrepared,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                serverDisabledRelPaths: lockedDisabledRelPaths,
                            });

                            return finalizeMemoryConsolidation({
                                ledger,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId: effectiveHeadMesId,
                                currentTick: effectiveCurrentTick,
                                activeSwipes,
                                prepared: serverPrepared,
                                llmRepliesByRelPath: validatedLlmReplies,
                                dryRun: false,
                            });
                        },
                        async resolved => {
                            const emptyServerPrepared = {
                                branchId: resolved.branchId,
                                headMesId: effectiveHeadMesId,
                                currentTick: effectiveCurrentTick,
                                mode: rawMode,
                                allowAppendOnHumanAuthored,
                                contradictions: [],
                                plans: [],
                                alreadyArchivedByRelPath: [],
                                skippedHumanAuthored: [],
                                skippedSecretMismatch: [],
                                unmatchedSubjects: [],
                            };
                            await verifyClientPreparedAgainstServer({
                                clientPrepared,
                                serverPrepared: emptyServerPrepared,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                serverDisabledRelPaths: lockedDisabledRelPaths,
                            });
                            return {
                                ok: true,
                                dryRun: false,
                                prunedContradictionCount: 0,
                                updatedFiles: [],
                                consolidatedEdgeCount: 0,
                                skippedHumanAuthored: [],
                                skippedSecretMismatch: [],
                            };
                        },
                    );

                    if (Array.isArray(resObj.updatedFiles) && resObj.updatedFiles.length > 0) {
                        await resyncVaultAfterMutation(req, currentVault, resyncEmb);
                    }
                    return resObj;
                },
            );

            return res.json({ ok: true, ...finalizeResult });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/episodic/consolidate', async (req, res) => {
        const { signal: reqSignal, cleanup } = createRequestAbortController(req, res);
        let unregisterConsolidation = null;
        let consHandle = null;
        const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey : 'not-needed';
        try {
            const body = req.body ?? {};
            const mode = body.mode !== undefined ? String(body.mode).trim().toLowerCase() : 'deterministic';
            if (mode !== 'deterministic' && mode !== 'llm') {
                return res.status(400).json({ ok: false, error: "mode must be 'deterministic' or 'llm'." });
            }
            const writeToVault = parseOptionalStrictBoolean(body.writeToVault, 'writeToVault', false);

            // Validate explicit embedder* fields BEFORE any disk or ledger mutation when vault writeback is enabled.
            const resyncEmb = writeToVault ? await resolveMutationResyncEmbedder(req, body) : null;

            let baseLlmTransport = null;
            if (mode === 'llm') {
                const rawApiBaseUrl = String(body.apiBaseUrl || 'http://127.0.0.1:5011/v1');
                const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);
                const model = parseOptionalNullableString(body.model, 'model').trim();
                baseLlmTransport = createOpenAiExtractorTransport({
                    apiBaseUrl: validatedApiBaseUrl,
                    apiKey: rawApiKey,
                    model,
                    maxTokens: 2048,
                    temperature: 0.1,
                });
            }

            const headMesId = parseOptionalIntArg(body.headMesId, 'headMesId', { min: -1 });
            const currentTick = parseOptionalIntArg(body.currentTick, 'currentTick', { min: 0 });
            const activeSwipes = parseOptionalActiveSwipes(body.activeSwipes, 'activeSwipes');
            const messageHashes = parseOptionalMessageHashes(body.messageHashes, 'messageHashes');
            if (body.parentBranchId !== undefined && body.parentBranchId !== null) {
                parseOptionalNullableString(body.parentBranchId, 'parentBranchId');
            }
            parseOptionalIntArg(body.forkMesId, 'forkMesId', { min: -1 });
            const dryRun = Boolean(body.dryRun);

            const resolvedLedgerPreview = await resolveLedgerPaths(req, body, { createDir: false });
            const registered = registerActiveConsolidationController(
                resolvedLedgerPreview.dbPath,
                resolvedLedgerPreview.branchId,
                reqSignal,
            );
            consHandle = registered.handle;
            const consSignal = registered.signal;
            unregisterConsolidation = registered.unregister;

            const assertNotAbortedOrPruned = expectedEpoch => {
                if (reqSignal.aborted) {
                    const abortErr = new Error('Memory consolidation aborted.');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (
                    consHandle.abortedByPrune
                    || consSignal.aborted
                    || getBranchConsolidationEpoch(resolvedLedgerPreview.dbPath, resolvedLedgerPreview.branchId) !== expectedEpoch
                ) {
                    throw createStalePrunedBranchError();
                }
            };

            const buildGuardedLlmTransport = expectedEpoch => {
                if (!baseLlmTransport) return null;
                return async args => {
                    assertNotAbortedOrPruned(expectedEpoch);
                    const reply = await baseLlmTransport({ ...args, signal: consSignal });
                    assertNotAbortedOrPruned(expectedEpoch);
                    return reply;
                };
            };

            const buildNoOpConsolidationReport = () => ({
                ok: true,
                dryRun,
                writeToVault,
                prunedContradictionCount: 0,
                updatedFiles: [],
                consolidatedEdgeCount: 0,
                skippedHumanAuthored: [],
                skippedSecretMismatch: [],
            });

            // Default v2.0 Ledger-Only Memory Sleep (`writeToVault === false`):
            // Prunes deterministic & optional semantic contradictions strictly inside the per-chat
            // SQLite ledger with zero Markdown vault reads, locks, writes, or re-syncs.
            if (!writeToVault) {
                if (dryRun) {
                    const epochBefore = getBranchConsolidationEpoch(
                        resolvedLedgerPreview.dbPath,
                        resolvedLedgerPreview.branchId,
                    );
                    const llmTransport = buildGuardedLlmTransport(epochBefore);
                    const consolidateResult = await withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            const out = await consolidateMemory({
                                ledger,
                                vaultDir: null,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                activeSwipes,
                                mode,
                                llmTransport,
                                enableLlmContradictionCheck: mode === 'llm',
                                writeToVault: false,
                                dryRun: true,
                                signal: consSignal,
                            });
                            assertNotAbortedOrPruned(epochBefore);
                            return out;
                        },
                        buildNoOpConsolidationReport,
                        { readOnly: true },
                    );
                    if (res.writableEnded) return;
                    return res.json({ ok: true, ...consolidateResult });
                }

                if (mode === 'llm') {
                    // Stage 1: Short ledger lock to snapshot active edges + branch epoch before external LLM call.
                    const prepStep = await withResourceLocks(
                        [`ledger:${resolvedLedgerPreview.dbPath}`],
                        () => withExistingLedger(
                            req,
                            body,
                            async ({ ledger, resolved }) => {
                                if (reqSignal.aborted) {
                                    const abortErr = new Error('Memory consolidation aborted.');
                                    abortErr.name = 'AbortError';
                                    throw abortErr;
                                }
                                syncPreWriteBranchMetadata(ledger, resolved, body);
                                if (messageHashes !== null) {
                                    ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                                }
                                const stage1Timeline = ledger.resolveTimeline(resolved.branchId);
                                const epochSnapshot = getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                                assertNotAbortedOrPruned(epochSnapshot);
                                const swipeOpt = activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {};
                                const rawActive = await ledger.getActiveEdges({
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...swipeOpt,
                                });
                                return {
                                    missing: false,
                                    epochBefore: epochSnapshot,
                                    stage1Exists: stage1Timeline.exists,
                                    stage1HeadMesId: stage1Timeline.headMesId,
                                    stage1EffectiveSwipes: new Map(stage1Timeline.effectiveSwipes),
                                    rawActive: Array.isArray(rawActive) ? rawActive : [],
                                };
                            },
                            () => ({
                                missing: true,
                                epochBefore: 0,
                                stage1Exists: false,
                                stage1HeadMesId: -1,
                                stage1EffectiveSwipes: new Map(),
                                rawActive: [],
                            }),
                        ),
                    );

                    if (prepStep.missing) {
                        if (res.writableEnded) return;
                        return res.json(buildNoOpConsolidationReport());
                    }

                    const {
                        epochBefore,
                        stage1Exists,
                        stage1HeadMesId,
                        stage1EffectiveSwipes,
                        rawActive,
                    } = prepStep;
                    const llmTransport = buildGuardedLlmTransport(epochBefore);

                    // Stage 2: Execute semantic contradiction audit OUTSIDE ledger lock!
                    let extraContradictions = [];
                    const auditWarnings = [];
                    let llmAuditFailed = false;
                    if (countContradictionEligibleEdges(rawActive) >= 2) {
                        assertNotAbortedOrPruned(epochBefore);
                        try {
                            const rawReply = await llmTransport({
                                systemPrompt: CONTRADICTION_CHECK_SYSTEM_PROMPT,
                                userPrompt: buildContradictionCheckPrompt(rawActive),
                                signal: consSignal,
                            });
                            if (typeof rawReply === 'string' && rawReply.trim()) {
                                const checked = parseContradictionCheckReply(rawReply, rawActive);
                                extraContradictions = checked.pairs;
                                if (checked.warnings.length > 0) {
                                    auditWarnings.push(...checked.warnings);
                                }
                                if (checked.parseFailed) {
                                    llmAuditFailed = true;
                                }
                            } else {
                                llmAuditFailed = true;
                                auditWarnings.push('Empty contradiction check reply.');
                            }
                        } catch (llmErr) {
                            if (
                                reqSignal.aborted
                                || consHandle.abortedByPrune
                                || consSignal.aborted
                                || llmErr?.code === 'STALE_PRUNED_BRANCH'
                                || llmErr?.name === 'AbortError'
                            ) {
                                throw llmErr;
                            }
                            if (llmErr?.statusCode === 400 || llmErr?.code === 'INVALID_EXTRACTOR_URL') {
                                throw sanitizeCompilerUpstreamError(llmErr, rawApiKey);
                            }
                            // Non-abort upstream errors fall back cleanly to deterministic contradiction pruning
                            // while surfacing a clear sanitized warning so callers never report silent false-success (H4).
                            const sanitized = sanitizeCompilerUpstreamError(llmErr, rawApiKey);
                            llmAuditFailed = true;
                            auditWarnings.push(
                                `AI contradiction audit failed (${sanitized?.message || 'LLM request failed'}); fell back to deterministic pruning.`,
                            );
                        }
                    }

                    assertNotAbortedOrPruned(epochBefore);

                    // Stage 3: Re-acquire ledger lock, verify branch epoch & timeline drift, and prune ledger only!
                    const consolidateResult = await withResourceLocks(
                        [`ledger:${resolvedLedgerPreview.dbPath}`],
                        () => withExistingLedger(
                            req,
                            body,
                            async ({ ledger, resolved }) => {
                                assertNotAbortedOrPruned(epochBefore);
                                const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                                if (
                                    Boolean(liveTimeline.exists) !== stage1Exists
                                    || liveTimeline.headMesId < stage1HeadMesId
                                    || haveEffectiveSwipesChanged(stage1EffectiveSwipes, liveTimeline.effectiveSwipes)
                                ) {
                                    throw createStalePrunedBranchError();
                                }
                                const serverPrepared = await prepareMemoryConsolidation({
                                    ledger,
                                    vaultDir: null,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    mode: 'llm',
                                    writeToVault: false,
                                    extraContradictions,
                                });
                                const finalized = await finalizeMemoryConsolidation({
                                    ledger,
                                    vaultDir: null,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    prepared: serverPrepared,
                                    writeToVault: false,
                                    dryRun: false,
                                });
                                if (llmAuditFailed || auditWarnings.length > 0) {
                                    return {
                                        ...finalized,
                                        llmAuditFailed,
                                        warnings: auditWarnings,
                                    };
                                }
                                return finalized;
                            },
                            () => {
                                throw createStalePrunedBranchError();
                            },
                        ),
                    );
                    if (res.writableEnded) return;
                    return res.json({ ok: true, ...consolidateResult });
                }

                // Deterministic ledger-only live consolidation (`mode === 'deterministic'`, `dryRun === false`):
                if (!openLedgers.has(resolvedLedgerPreview.dbPath) && !(await statRegularFileOrNull(resolvedLedgerPreview.dbPath))) {
                    if (res.writableEnded) return;
                    return res.json(buildNoOpConsolidationReport());
                }

                const epochBefore = getBranchConsolidationEpoch(
                    resolvedLedgerPreview.dbPath,
                    resolvedLedgerPreview.branchId,
                );
                const consolidateResult = await withResourceLocks(
                    [`ledger:${resolvedLedgerPreview.dbPath}`],
                    () => withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            assertNotAbortedOrPruned(epochBefore);
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            return consolidateMemory({
                                ledger,
                                vaultDir: null,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                activeSwipes,
                                mode: 'deterministic',
                                llmTransport: null,
                                writeToVault: false,
                                dryRun: false,
                                signal: consSignal,
                            });
                        },
                        buildNoOpConsolidationReport,
                    ),
                );
                if (res.writableEnded) return;
                return res.json({ ok: true, ...consolidateResult });
            }

            const resolvedVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
            if (!resolvedVault) {
                return res.status(404).json({ ok: false, error: 'Vault not found.' });
            }

            const maxPages = body.maxPages !== undefined
                ? parseOptionalPositiveNumberArg(body.maxPages, 'maxPages', { defaultVal: 20, min: 1, max: 100 })
                : 20;
            const includeEnduringFacts = Boolean(body.includeEnduringFacts);
            const allowAppendOnHumanAuthored = body.allowAppendOnHumanAuthored !== false;
            const extraBodyDisabledPaths = [
                ...parseOptionalStringArrayArg(body.disabledPaths, 'disabledPaths'),
                ...parseOptionalStringArrayArg(body.disabledRelPaths, 'disabledRelPaths'),
            ];
            const metaPath = await getVaultMetaPath(req, resolvedVault.vaultId);
            const meta = await readVaultMeta(metaPath);
            const disabledRelPaths = [
                ...new Set([
                    ...meta.disabledRelPaths,
                    ...extraBodyDisabledPaths,
                ]),
            ];

            const externalEntityKeys = await collectSiblingTierEntityKeys(req, body, resolvedVault);

            if (dryRun) {
                const epochBefore = getBranchConsolidationEpoch(
                    resolvedLedgerPreview.dbPath,
                    resolvedLedgerPreview.branchId,
                );
                const llmTransport = buildGuardedLlmTransport(epochBefore);
                const consolidateResult = await withExistingLedger(
                    req,
                    body,
                    async ({ ledger, resolved }) => {
                        const out = await consolidateMemory({
                            ledger,
                            vaultDir: resolvedVault.vaultDir,
                            branchId: resolved.branchId,
                            headMesId,
                            currentTick,
                            activeSwipes,
                            mode,
                            llmTransport,
                            includeEnduringFacts,
                            allowAppendOnHumanAuthored,
                            disabledRelPaths,
                            externalEntityKeys,
                            maxPages,
                            dryRun: true,
                            signal: consSignal,
                        });
                        assertNotAbortedOrPruned(epochBefore);
                        return out;
                    },
                    buildNoOpConsolidationReport,
                    { readOnly: true },
                );
                if (res.writableEnded) return;
                return res.json({ ok: true, ...consolidateResult });
            }

            if (mode === 'llm') {
                // H7 + L1: Stage 1 — Prepare under short ledger lock (using withExistingLedger so missing DB creates 0 .sqlite files),
                // then release locks BEFORE awaiting external LLM calls so /episodic/sync-state never stalls and can abort immediately!
                const prepStep = await withResourceLocks(
                    [`ledger:${resolvedLedgerPreview.dbPath}`],
                    () => withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            if (reqSignal.aborted) {
                                const abortErr = new Error('Memory consolidation aborted.');
                                abortErr.name = 'AbortError';
                                throw abortErr;
                            }
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            const stage1Timeline = ledger.resolveTimeline(resolved.branchId);
                            const epochSnapshot = getBranchConsolidationEpoch(resolved.dbPath, resolved.branchId);
                            assertNotAbortedOrPruned(epochSnapshot);
                            const prepared = await prepareMemoryConsolidation({
                                ledger,
                                vaultDir: resolvedVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                mode: 'llm',
                                includeEnduringFacts,
                                allowAppendOnHumanAuthored,
                                disabledRelPaths,
                                externalEntityKeys,
                                maxPages,
                            });
                            return {
                                missing: false,
                                epochBefore: epochSnapshot,
                                stage1Exists: stage1Timeline.exists,
                                stage1HeadMesId: stage1Timeline.headMesId,
                                stage1EffectiveSwipes: new Map(stage1Timeline.effectiveSwipes),
                                prepared,
                            };
                        },
                        () => ({
                            missing: true,
                            epochBefore: 0,
                            stage1Exists: false,
                            stage1HeadMesId: -1,
                            stage1EffectiveSwipes: new Map(),
                            prepared: null,
                        }),
                    ),
                );

                if (prepStep.missing) {
                    if (res.writableEnded) return;
                    return res.json(buildNoOpConsolidationReport());
                }

                const {
                    epochBefore,
                    stage1Exists,
                    stage1HeadMesId,
                    stage1EffectiveSwipes,
                    prepared,
                } = prepStep;
                const llmTransport = buildGuardedLlmTransport(epochBefore);

                // Stage 2 — Execute external LLM synthesis calls OUTSIDE vault/ledger locks!
                const llmRepliesByRelPath = {};
                for (const plan of prepared.plans) {
                    if (!plan.needsLlm || !plan.systemPrompt || !plan.userPrompt) continue;
                    assertNotAbortedOrPruned(epochBefore);
                    try {
                        const reply = await llmTransport({
                            systemPrompt: plan.systemPrompt,
                            userPrompt: plan.userPrompt,
                            signal: consSignal,
                        });
                        if (typeof reply === 'string') {
                            llmRepliesByRelPath[plan.relPath] = reply;
                        }
                    } catch (llmErr) {
                        if (
                            reqSignal.aborted
                            || consHandle.abortedByPrune
                            || consSignal.aborted
                            || llmErr?.code === 'STALE_PRUNED_BRANCH'
                            || llmErr?.name === 'AbortError'
                        ) {
                            throw llmErr;
                        }
                        if (llmErr?.statusCode === 400 || llmErr?.code === 'INVALID_EXTRACTOR_URL') {
                            throw sanitizeCompilerUpstreamError(llmErr, rawApiKey);
                        }
                        // Non-abort upstream errors leave relPath absent so finalize falls back deterministically.
                    }
                }

                assertNotAbortedOrPruned(epochBefore);

                // Stage 3 — Acquire canonical vault + ledger locks, re-verify branchConsolidationEpoch & re-derive serverPrepared BEFORE Phase-1 writes!
                const consolidateResult = await withResourceLocks(
                    [`vault:${resolvedVault.dbPath}`, `ledger:${resolvedLedgerPreview.dbPath}`],
                    async () => {
                        assertNotAbortedOrPruned(epochBefore);
                        const currentVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
                        if (!currentVault) {
                            const err = new Error('Vault not found.');
                            err.statusCode = 404;
                            throw err;
                        }
                        const latestMeta = await readVaultMeta(metaPath);
                        const lockedDisabledRelPaths = [
                            ...new Set([
                                ...latestMeta.disabledRelPaths,
                                ...extraBodyDisabledPaths,
                            ]),
                        ];
                        const lockedDisabledSet = new Set(lockedDisabledRelPaths.map(normalizeMetaRelPath));
                        for (const plan of prepared.plans) {
                            const normRel = normalizeMetaRelPath(plan.relPath);
                            if (lockedDisabledSet.has(normRel)) {
                                const muteErr = new Error(
                                    `Planned vault note '${normRel}' was muted during consolidation; retry Memory Sleep.`,
                                );
                                muteErr.statusCode = 409;
                                throw muteErr;
                            }
                        }

                        const resObj = await withExistingLedger(
                            req,
                            body,
                            async ({ ledger, resolved }) => {
                                assertNotAbortedOrPruned(epochBefore);
                                const liveTimeline = ledger.resolveTimeline(resolved.branchId);
                                if (
                                    Boolean(liveTimeline.exists) !== stage1Exists
                                    || liveTimeline.headMesId < stage1HeadMesId
                                    || haveEffectiveSwipesChanged(stage1EffectiveSwipes, liveTimeline.effectiveSwipes)
                                ) {
                                    throw createStalePrunedBranchError();
                                }
                                const serverPrepared = await prepareMemoryConsolidation({
                                    ledger,
                                    vaultDir: currentVault.vaultDir,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    mode: 'llm',
                                    includeEnduringFacts,
                                    allowAppendOnHumanAuthored,
                                    disabledRelPaths: lockedDisabledRelPaths,
                                    externalEntityKeys,
                                    maxPages,
                                });
                                assertZeroStage3ConsolidationDrift(prepared, serverPrepared);
                                return finalizeMemoryConsolidation({
                                    ledger,
                                    vaultDir: currentVault.vaultDir,
                                    branchId: resolved.branchId,
                                    headMesId,
                                    currentTick,
                                    ...(activeSwipes !== null && activeSwipes !== undefined ? { activeSwipes } : {}),
                                    prepared: serverPrepared,
                                    llmRepliesByRelPath,
                                    dryRun: false,
                                });
                            },
                            () => {
                                throw createStalePrunedBranchError();
                            },
                        );

                        if (Array.isArray(resObj.updatedFiles) && resObj.updatedFiles.length > 0) {
                            await resyncVaultAfterMutation(req, currentVault, resyncEmb);
                        }
                        return resObj;
                    },
                );

                if (res.writableEnded) return;
                return res.json({ ok: true, ...consolidateResult });
            }

            // Deterministic live consolidation (`mode === 'deterministic'`, `dryRun === false`):
            // L1: Fast non-creating check first; re-verified via withExistingLedger under lock!
            if (!openLedgers.has(resolvedLedgerPreview.dbPath) && !(await statRegularFileOrNull(resolvedLedgerPreview.dbPath))) {
                if (res.writableEnded) return;
                return res.json(buildNoOpConsolidationReport());
            }

            const epochBefore = getBranchConsolidationEpoch(
                resolvedLedgerPreview.dbPath,
                resolvedLedgerPreview.branchId,
            );
            const consolidateResult = await withResourceLocks(
                [`vault:${resolvedVault.dbPath}`, `ledger:${resolvedLedgerPreview.dbPath}`],
                async () => {
                    assertNotAbortedOrPruned(epochBefore);
                    const currentVault = await preflightExistingVaultPaths(req, body.vaultId, body.externalPath);
                    if (!currentVault) {
                        const err = new Error('Vault not found.');
                        err.statusCode = 404;
                        throw err;
                    }
                    const latestMeta = await readVaultMeta(metaPath);
                    const lockedDisabledRelPaths = [
                        ...new Set([
                            ...latestMeta.disabledRelPaths,
                            ...extraBodyDisabledPaths,
                        ]),
                    ];

                    const resObj = await withExistingLedger(
                        req,
                        body,
                        async ({ ledger, resolved }) => {
                            assertNotAbortedOrPruned(epochBefore);
                            syncPreWriteBranchMetadata(ledger, resolved, body);
                            if (messageHashes !== null) {
                                ensureLedgerBranchMessagesSynced(ledger, resolved.branchId, messageHashes);
                            }
                            return consolidateMemory({
                                ledger,
                                vaultDir: currentVault.vaultDir,
                                branchId: resolved.branchId,
                                headMesId,
                                currentTick,
                                activeSwipes,
                                mode: 'deterministic',
                                llmTransport: null,
                                includeEnduringFacts,
                                allowAppendOnHumanAuthored,
                                disabledRelPaths: lockedDisabledRelPaths,
                                externalEntityKeys,
                                maxPages,
                                dryRun: false,
                                signal: consSignal,
                            });
                        },
                        buildNoOpConsolidationReport,
                    );

                    if (Array.isArray(resObj.updatedFiles) && resObj.updatedFiles.length > 0) {
                        await resyncVaultAfterMutation(req, currentVault, resyncEmb);
                    }
                    return resObj;
                },
            );

            if (res.writableEnded) return;
            return res.json({ ok: true, ...consolidateResult });
        } catch (err) {
            if (res.writableEnded) return;
            if (
                consHandle?.abortedByPrune
                || err?.code === 'STALE_PRUNED_BRANCH'
                || consHandle?.ctrl?.signal?.reason?.code === 'STALE_PRUNED_BRANCH'
            ) {
                return res.status(409).json({
                    ok: false,
                    code: 'STALE_PRUNED_BRANCH',
                    error: 'Branch history was pruned or modified during consolidation; retry Memory Sleep.',
                });
            }
            if (reqSignal.aborted || err?.name === 'AbortError') {
                return res.status(499).json({ ok: false, aborted: true, error: 'Memory consolidation aborted.' });
            }
            if (err?.statusCode === 502 || err?.statusCode === 504 || err?.statusCode === 400 || err?.code === 'INVALID_EXTRACTOR_URL') {
                return sendError(res, sanitizeCompilerUpstreamError(err, rawApiKey));
            }
            return sendError(res, err);
        } finally {
            if (unregisterConsolidation) unregisterConsolidation();
            cleanup();
        }
    });
}

export async function exit() {
    for (const controllers of activeConsolidationControllers.values()) {
        for (const handle of controllers) {
            if (!handle.ctrl.signal.aborted) {
                const abortErr = new Error('Server plugin shutting down.');
                abortErr.name = 'AbortError';
                handle.ctrl.abort(abortErr);
            }
        }
    }
    activeConsolidationControllers.clear();
    while (
        resourceLocks.size > 0
        || pendingOpens.size > 0
        || dbOpenLocks.size > 0
        || pendingLedgerOpens.size > 0
        || ledgerOpenLocks.size > 0
    ) {
        await Promise.allSettled([
            ...resourceLocks.values(),
            ...pendingOpens.values(),
            ...dbOpenLocks.values(),
            ...pendingLedgerOpens.values(),
            ...ledgerOpenLocks.values(),
        ]);
    }
    const entries = [...openIndexes.values()];
    openIndexes.clear();
    for (const entry of entries) {
        try {
            await drainAndCloseEntry(entry);
        } catch {
            // Ignore shutdown errors.
        }
    }
    const ledgerEntries = [...openLedgers.values()];
    openLedgers.clear();
    for (const entry of ledgerEntries) {
        try {
            await drainAndCloseLedgerEntry(entry);
        } catch {
            // Ignore shutdown errors.
        }
    }
    for (const state of turnSlotEditStates.values()) {
        for (const handle of state.controllers) {
            if (!handle.ctrl.signal.aborted) {
                const abortErr = new Error('Server plugin shutting down.');
                abortErr.name = 'AbortError';
                handle.ctrl.abort(abortErr);
            }
        }
    }
    turnSlotEditStates.clear();
    branchPruneHistory.clear();
    preparedMissingLedgerBranches.clear();
    branchConsolidationEpochs.clear();
    await disposeEmbedderWorker().catch(() => {});
}

export default { info, init, exit };

/**
 * Isolated CPU WASM Worker Thread for `core/embedder.mjs` (**Kestrel** `wasm32-simd` + `-pthread` local embeddings).
 *
 * Holds its own `ggmlSessionCache` and services a 2-tier priority queue
 * (`high` preempts `low` batches via `SharedArrayBuffer` atomic flag + `setImmediate` yields).
 */
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

import { isBlockedIp } from './net-guard.mjs';

export const DEFAULT_KESTREL_HF_REPO = 'cremefriache/ravenvault-kestrel-gguf';
const DEFAULT_PINNED_HF_REPOS = Object.freeze(new Set([
    'cremefriache/ravenvault-kestrel-gguf',
    'ggml-org/embeddinggemma-2-gguf',
]));
export const PINNED_GGUF_SHA256 = Object.freeze({
    'harrier-oss-v1-270m-Q8_0.gguf': 'e0be88be4ad1ab0d7a2229d401ea3aa37850755f20198c6daac12c204bae305f',
    'harrier-oss-v1-270m-IQ4_NL_Q8_0.gguf': 'ad9dd38215b8b1137d0087de14146688d1d63fc5b9679b4e3d3134e99de5f3bb',
    'harrier-oss-v1-270m-BF16.gguf': '2f450cea2edb20ca17bf480f71b6dcbbe791f96a0d4f22cfa5a7732f7f750830',
    'embeddinggemma-2-Q8_0.gguf': '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
    'embeddinggemma-2-BF16.gguf': '68bae29d62fb8c7d23e98d21fd4662753ddd636e6b62b8a70dfe059a9844f216',
});
const GGUF_DOWNLOAD_TIMEOUT_MS = 600_000;
const MAX_GGUF_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_GGUF_REDIRECT_HOPS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const HF_REPO_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const pendingGgufDownloads = new Map();

const ggmlSessionCache = new Map();
const ggmlSessionMeta = new Map();
const pendingGgmlInits = new Map();
const MAX_IDLE_GGML_SESSIONS = 1;

const MAX_WORKER_WASM_MODULES = 2;
const workerWasmModules = new Map();
const pendingWasmCompiles = new Map();

function setWorkerWasmModule(cacheKey, mod) {
    if (typeof cacheKey !== 'string' || cacheKey.length === 0) return;
    if (!(mod instanceof WebAssembly.Module)) return;
    if (workerWasmModules.has(cacheKey)) {
        workerWasmModules.delete(cacheKey);
    } else if (workerWasmModules.size >= MAX_WORKER_WASM_MODULES) {
        const oldestKey = workerWasmModules.keys().next().value;
        if (oldestKey !== undefined) {
            workerWasmModules.delete(oldestKey);
        }
    }
    workerWasmModules.set(cacheKey, mod);
}

if (Array.isArray(workerData?.wasmModules)) {
    for (const pair of workerData.wasmModules) {
        if (
            Array.isArray(pair)
            && pair.length >= 2
            && typeof pair[0] === 'string'
            && pair[0].length > 0
            && pair[1] instanceof WebAssembly.Module
        ) {
            setWorkerWasmModule(pair[0], pair[1]);
        }
    }
}

const highQueue = [];
const lowQueue = [];
const highWaitResolvers = new Set();
let processing = false;

const preemptI32 = (
    workerData?.preemptBuffer instanceof SharedArrayBuffer
    && workerData.preemptBuffer.byteLength >= Int32Array.BYTES_PER_ELEMENT
)
    ? new Int32Array(workerData.preemptBuffer, 0, 1)
    : null;
const MAX_PREEMPT_SYNC_WAIT_MS = 25;

const ALLOWED_GGUF_FILENAME_RE = /^(?:embeddinggemma-2|gemma-embedding2|harrier-oss-v1-270m|harrier-270m|granite-embedding-97m-multilingual-r2|granite-embedding-97m|mock-spike)(?:-[A-Za-z0-9._-]+)?\.gguf$/;
const WORKER_PROFILE_GGUF_PREFIXES = Object.freeze({
    'embeddinggemma-2': Object.freeze(['embeddinggemma-2', 'gemma-embedding2']),
    'harrier-oss-v1-270m': Object.freeze(['harrier-oss-v1-270m', 'harrier-270m']),
    'granite-embedding-97m-multilingual-r2': Object.freeze([
        'granite-embedding-97m-multilingual-r2',
        'granite-embedding-97m',
    ]),
    'mock-spike': Object.freeze(['mock-spike']),
});
const MAX_GGUF_MANIFEST_BYTES = 5 * 1024 * 1024;
const MODEL_STATUS_THROTTLE_MS = 200;
const activeModelOps = new Set();
let modelStatusSeq = 0;
let lastEmittedModelPhase = 'idle';

function sanitizeModelStatusFilename(rawName) {
    const name = String(rawName ?? '').trim();
    return ALLOWED_GGUF_FILENAME_RE.test(name) ? name : '';
}

function mapSafeModelStatusError(err) {
    const msg = String(err?.message ?? '');
    if (/timed out/i.test(msg)) return 'Search model download timed out.';
    const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i);
    if (httpMatch) return `Search model download failed (HTTP ${httpMatch[1]}).`;
    if (/sha-?256 mismatch/i.test(msg)) return 'Search model checksum verification failed.';
    if (/valid GGUF magic/i.test(msg)) return 'Downloaded search model file was invalid.';
    if (/exceeded maximum allowed size|exceeds maximum allowed limit/i.test(msg)) {
        return 'Search model download exceeded size limit.';
    }
    if (/redirect/i.test(msg)) return 'Search model download redirect failed.';
    if (/no pinned sha-?256|unpinned/i.test(msg)) return 'Search model is not pinned for auto-download.';
    if (/no huggingface repository/i.test(msg)) return 'No model repository is configured for auto-download.';
    if (/local gguf model file not found/i.test(msg)) return 'Local search model file was not found.';
    return 'Local search model failed to load.';
}

function emitModelStatus({
    active = false,
    phase = 'idle',
    filename = '',
    downloadedBytes = 0,
    totalBytes = null,
    error = '',
} = {}) {
    if (!parentPort || typeof parentPort.postMessage !== 'function') return;
    const safeFilename = sanitizeModelStatusFilename(filename);
    const safeDownloaded = Number.isFinite(Number(downloadedBytes)) && Number(downloadedBytes) >= 0
        ? Math.floor(Number(downloadedBytes))
        : 0;
    const safeTotal = (
        totalBytes !== null
        && totalBytes !== undefined
        && Number.isFinite(Number(totalBytes))
        && Number(totalBytes) > 0
    )
        ? Math.floor(Number(totalBytes))
        : null;
    const normalizedPhase = String(phase || 'idle');
    lastEmittedModelPhase = normalizedPhase;
    try {
        parentPort.postMessage({
            op: 'modelStatus',
            seq: ++modelStatusSeq,
            active: Boolean(active),
            phase: normalizedPhase,
            filename: safeFilename,
            downloadedBytes: safeDownloaded,
            totalBytes: safeTotal,
            error: error ? String(error).slice(0, 120) : '',
        });
    } catch {
        // Ignore sideband postMessage failures during shutdown.
    }
}

function sliceAndL2Normalize(vec, mrlDim = 0) {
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

const GIB_BYTES = 1024 * 1024 * 1024;

export function resolveEffectiveGgmlThreads(
    requestedNThreads = 0,
    availableCores = null,
    totalMemBytes = null,
) {
    const n = Number(requestedNThreads);
    if (Number.isFinite(n) && n >= 1) {
        return Math.min(16, Math.floor(n));
    }
    const isExplicitCoresArg = availableCores !== null && availableCores !== undefined;
    const isExplicitMemArg = totalMemBytes !== null && totalMemBytes !== undefined;
    const isExplicitProbe = isExplicitCoresArg || isExplicitMemArg;
    if (!isExplicitProbe) {
        const envThreads = Number(process.env.RAVENVAULT_KESTREL_THREADS);
        if (Number.isFinite(envThreads) && envThreads >= 1) {
            return Math.min(16, Math.floor(envThreads));
        }
    }
    const rawAvail = (Number.isInteger(availableCores) && availableCores >= 1)
        ? availableCores
        : (typeof os.availableParallelism === 'function'
            ? os.availableParallelism()
            : (os.cpus()?.length || 1));
    let politeAuto = Math.min(4, Math.max(1, Math.floor(rawAvail / 2)));

    // RAM-aware auto cap: Emscripten `-pthread` sub-workers each spin up a V8 isolate,
    // so auto-mode trims thread count on <= 12 GiB hosts while keeping explicit overrides
    // and legacy 2-arg `(0, cores)` unit probes deterministic.
    const effectiveMemBytes = isExplicitMemArg
        ? Number(totalMemBytes)
        : (!isExplicitCoresArg && typeof os.totalmem === 'function'
            ? os.totalmem()
            : null);
    if (Number.isFinite(effectiveMemBytes) && effectiveMemBytes > 0) {
        const ramCap = effectiveMemBytes <= 4.5 * GIB_BYTES
            ? 1
            : effectiveMemBytes <= 8.5 * GIB_BYTES
                ? 2
                : effectiveMemBytes < 14.0 * GIB_BYTES
                    ? 3
                    : 4;
        politeAuto = Math.min(politeAuto, ramCap);
    }

    if (!isExplicitProbe && process.env.RV_TEST_SHARD) {
        return Math.min(2, politeAuto);
    }
    return politeAuto;
}

function finalizeWorkerVector(rawVec, targetMrlDim, seenBuffers) {
    if (
        rawVec instanceof Float32Array
        && rawVec.length > 0
        && (targetMrlDim === 0 || rawVec.length === targetMrlDim)
        && rawVec.byteOffset === 0
        && rawVec.buffer.byteLength === rawVec.byteLength
        && !seenBuffers.has(rawVec.buffer)
    ) {
        let sumSq = 0;
        for (let i = 0; i < rawVec.length; i++) {
            const v = rawVec[i];
            sumSq += v * v;
        }
        if (Number.isFinite(sumSq) && Math.abs(sumSq - 1.0) <= 1e-3) {
            seenBuffers.add(rawVec.buffer);
            return rawVec;
        }
    }
    const vec = sliceAndL2Normalize(rawVec, targetMrlDim);
    seenBuffers.add(vec.buffer);
    return vec;
}

function evictIdleGgmlSessionsForLoad(targetModelPath) {
    for (const [key, meta] of [...ggmlSessionMeta.entries()]) {
        if (meta.refCount > 0) continue;
        if (meta.modelPath === targetModelPath) {
            ggmlSessionCache.delete(key);
            ggmlSessionMeta.delete(key);
            try {
                meta.session?.dispose?.();
            } catch {
                // Ignore session disposal errors during cache eviction.
            }
        }
    }
    while (ggmlSessionCache.size >= MAX_IDLE_GGML_SESSIONS) {
        const oldestIdle = [...ggmlSessionMeta.entries()].find(([, m]) => m.refCount === 0);
        if (!oldestIdle) break;
        const [evictKey, evictMeta] = oldestIdle;
        ggmlSessionCache.delete(evictKey);
        ggmlSessionMeta.delete(evictKey);
        try {
            evictMeta.session?.dispose?.();
        } catch {
            // Ignore session disposal errors during cache eviction.
        }
    }
}

function assertAllowedGgufFilename(rawName) {
    const name = String(rawName ?? '').trim();
    if (
        !name
        || name.includes('\0')
        || name.includes('/')
        || name.includes('\\')
        || name.includes('..')
        || path.posix.basename(name) !== name
        || path.win32.basename(name) !== name
        || name.toLowerCase().startsWith('mmproj-')
        || !ALLOWED_GGUF_FILENAME_RE.test(name)
    ) {
        const err = new Error(`Disallowed or unsafe GGUF model filename: '${name || '<empty>'}'.`);
        err.statusCode = 400;
        throw err;
    }
    return name;
}

function isContainedInsideDir(realDir, realCandidate) {
    const rel = path.relative(realDir, realCandidate);
    return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readManifestCandidateFilenames(ggufDir, realGgufDir, profileId) {
    const manifestPath = path.join(ggufDir, 'manifest.json');
    if (!existsSync(manifestPath)) return [];
    try {
        const st = lstatSync(manifestPath);
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_GGUF_MANIFEST_BYTES) {
            return [];
        }
        const realManifest = realpathSync(manifestPath);
        if (!isContainedInsideDir(realGgufDir, realManifest)) {
            return [];
        }
        const parsed = JSON.parse(readFileSync(realManifest, 'utf8'));
        const models = Array.isArray(parsed?.models) ? parsed.models : [];
        const rawProfileId = String(profileId ?? '').trim();
        const prefixes = WORKER_PROFILE_GGUF_PREFIXES[rawProfileId]
            ?? (rawProfileId ? [rawProfileId.toLowerCase()] : []);
        const names = [];
        for (const item of models) {
            const filename = typeof item?.filename === 'string' ? item.filename.trim() : '';
            if (!filename) continue;
            try {
                assertAllowedGgufFilename(filename);
            } catch {
                continue;
            }
            const lowerFn = filename.toLowerCase();
            if (
                prefixes.length === 0
                || prefixes.some(p => lowerFn === `${p}.gguf` || lowerFn.startsWith(`${p}-`))
            ) {
                names.push(filename);
            }
        }
        return names;
    } catch {
        return [];
    }
}

function resolveGgufDirValidated(cacheDir, { createIfMissing = false } = {}) {
    if (!cacheDir || typeof cacheDir !== 'string') {
        throw new Error('Missing cacheDir for Kestrel GGUF WASM embedder.');
    }
    const resolvedCacheRoot = path.resolve(cacheDir);
    if (existsSync(resolvedCacheRoot)) {
        const rootStat = lstatSync(resolvedCacheRoot);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
            const err = new Error('Kestrel cache root directory must be a non-symlink directory.');
            err.statusCode = 400;
            throw err;
        }
    }
    const ggufDir = path.resolve(resolvedCacheRoot, 'gguf');
    let dirStat = null;
    try {
        dirStat = lstatSync(ggufDir);
    } catch (err) {
        if (!err || err.code !== 'ENOENT') {
            throw err;
        }
        if (!createIfMissing) {
            throw new Error(`GGUF cache directory does not exist: ${ggufDir}`);
        }
        mkdirSync(ggufDir, { recursive: true });
        dirStat = lstatSync(ggufDir);
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        const err = new Error('GGUF cache directory must be a non-symlink directory.');
        err.statusCode = 400;
        throw err;
    }
    return { ggufDir, realGgufDir: realpathSync(ggufDir) };
}

function buildValidatedGgufCandidates({ ggufDir, realGgufDir, profileId = '', ggufFile = '', defaultGgufFilenames = [] }) {
    const candidates = [];
    if (ggufFile) {
        candidates.push(assertAllowedGgufFilename(ggufFile));
    } else {
        for (const fn of readManifestCandidateFilenames(ggufDir, realGgufDir, profileId)) {
            if (!candidates.includes(fn)) candidates.push(fn);
        }
        if (Array.isArray(defaultGgufFilenames)) {
            for (const fn of defaultGgufFilenames) {
                const validated = assertAllowedGgufFilename(fn);
                if (!candidates.includes(validated)) candidates.push(validated);
            }
        }
    }
    if (candidates.length === 0) {
        const err = new Error(`No allowlisted GGUF filename candidates configured for profile '${profileId}'.`);
        err.statusCode = 400;
        throw err;
    }
    return candidates;
}

function findExistingValidatedGgufPath(ggufDir, realGgufDir, candidates) {
    for (const filename of candidates) {
        const candidatePath = path.join(ggufDir, filename);
        let st;
        try {
            st = lstatSync(candidatePath);
        } catch (err) {
            if (err && err.code === 'ENOENT') continue;
            throw err;
        }
        if (!st.isFile() || st.isSymbolicLink()) {
            const err = new Error(`Refusing non-regular or symlinked GGUF model file: ${filename}`);
            err.statusCode = 400;
            throw err;
        }
        const realModelPath = realpathSync(candidatePath);
        if (!isContainedInsideDir(realGgufDir, realModelPath)) {
            const err = new Error(`GGUF model path escapes cache directory: ${filename}`);
            err.statusCode = 400;
            throw err;
        }
        return realModelPath;
    }
    return null;
}

export function validateKestrelHfRepoSlug(rawRepo) {
    if (typeof rawRepo !== 'string') {
        const err = new Error('HuggingFace repository slug must be a string.');
        err.statusCode = 400;
        throw err;
    }
    const clean = rawRepo.trim();
    if (!clean || /[\s%?#\\\x00-\x1f\x7f]/.test(clean)) {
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

export function isAllowedHuggingFaceDownloadUrl(rawUrl, { isRedirectHop = false } = {}) {
    if (typeof rawUrl !== 'string' || !rawUrl || /[\x00-\x1f\x7f]/.test(rawUrl)) {
        return false;
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port !== '' && parsed.port !== '443') return false;

    const rawHost = parsed.hostname;
    if (!rawHost || rawHost.endsWith('.') || rawHost.startsWith('[') || rawHost.endsWith(']')) {
        return false;
    }
    const host = rawHost.toLowerCase();
    if (net.isIP(host) !== 0) return false;

    const labels = host.split('.');
    if (labels.length < 2 || labels.some(l => !VALID_DNS_LABEL_RE.test(l))) {
        return false;
    }

    if (
        host === 'huggingface.co'
        || host.endsWith('.huggingface.co')
        || host.endsWith('.hf.co')
    ) {
        return true;
    }
    if (
        isRedirectHop
        && (host.endsWith('.cloudfront.net') || host.endsWith('.amazonaws.com'))
    ) {
        return true;
    }
    return false;
}

async function assertPublicDownloadHostname(hostname, dnsLookupImpl) {
    let addrs;
    try {
        addrs = await dnsLookupImpl(hostname, { all: true });
    } catch {
        throw new Error(`Unable to resolve download hostname '${hostname}'.`);
    }
    if (!Array.isArray(addrs) || addrs.length === 0) {
        throw new Error(`Unable to resolve download hostname '${hostname}'.`);
    }
    for (const entry of addrs) {
        if (isBlockedIp(entry?.address)) {
            throw new Error(`Blocked private or reserved IP resolved for download host '${hostname}'.`);
        }
    }
}

function formatSafeErrorUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl ?? ''));
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return '<invalid-url>';
    }
}

function resolveExpectedGgufSha256({ filename, cleanRepo, expectedSha256 = '' }) {
    const pinned = PINNED_GGUF_SHA256[filename] ?? '';
    if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== '') {
        if (typeof expectedSha256 !== 'string') {
            const err = new Error('expectedSha256 must be a 64-character hex string.');
            err.statusCode = 400;
            throw err;
        }
        const normalized = expectedSha256.trim().toLowerCase();
        if (!SHA256_HEX_RE.test(normalized)) {
            const err = new Error(`Invalid expectedSha256 checksum: '${expectedSha256}'.`);
            err.statusCode = 400;
            throw err;
        }
        if (pinned && DEFAULT_PINNED_HF_REPOS.has(cleanRepo.toLowerCase()) && normalized !== pinned) {
            const err = new Error(
                `Refusing to override pinned SHA-256 for '${filename}' on default repository '${cleanRepo}'.`,
            );
            err.statusCode = 400;
            throw err;
        }
        return normalized;
    }
    if (pinned) {
        return pinned;
    }
    throw new Error(
        `Refusing unpinned GGUF auto-download for '${filename}': no pinned SHA-256 checksum is registered.`,
    );
}

function parseValidatedContentLength(rawHeader, maxBytes) {
    if (rawHeader === null || rawHeader === undefined || rawHeader === '') {
        return null;
    }
    const trimmed = String(rawHeader).trim();
    if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Invalid Content-Length header '${trimmed}' while downloading GGUF model.`);
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 4) {
        throw new Error(`Invalid Content-Length (${trimmed}) while downloading GGUF model.`);
    }
    if (parsed > maxBytes) {
        throw new Error(`GGUF download Content-Length (${parsed} bytes) exceeds maximum allowed limit (${maxBytes} bytes).`);
    }
    return parsed;
}

export async function downloadAllowlistedGgufToCache({
    realGgufDir,
    filename,
    hfRepo = DEFAULT_KESTREL_HF_REPO,
    expectedSha256 = '',
    fetchImpl = fetch,
    dnsLookupImpl = null,
    maxBytes = MAX_GGUF_DOWNLOAD_BYTES,
    timeoutMs = GGUF_DOWNLOAD_TIMEOUT_MS,
    onProgress = null,
}) {
    if (typeof realGgufDir !== 'string' || !realGgufDir.trim()) {
        const err = new Error('Missing GGUF cache directory for download.');
        err.statusCode = 400;
        throw err;
    }
    const resolvedDir = path.resolve(realGgufDir);
    let dirStat;
    try {
        dirStat = lstatSync(resolvedDir);
    } catch {
        const err = new Error(`GGUF cache directory does not exist: ${resolvedDir}`);
        err.statusCode = 400;
        throw err;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        const err = new Error('GGUF cache directory must be a regular non-symlink directory.');
        err.statusCode = 400;
        throw err;
    }
    const canonicalDir = realpathSync(resolvedDir);

    const validatedName = assertAllowedGgufFilename(filename);
    const targetPath = path.resolve(canonicalDir, validatedName);
    if (!isContainedInsideDir(canonicalDir, targetPath)) {
        const err = new Error(`GGUF download target escapes cache directory: ${validatedName}`);
        err.statusCode = 400;
        throw err;
    }

    if (hfRepo === '') {
        throw new Error(
            `No HuggingFace repository configured for '${validatedName}' (set RAVENVAULT_KESTREL_HF_REPO, pass hfRepo, or place the GGUF locally in ${canonicalDir}).`,
        );
    }
    const cleanRepo = validateKestrelHfRepoSlug(hfRepo);
    const normalizedRepoKey = cleanRepo.toLowerCase();
    const requiredSha256 = resolveExpectedGgufSha256({
        filename: validatedName,
        cleanRepo,
        expectedSha256,
    });
    const safeMaxBytes = Number.isInteger(maxBytes) && maxBytes >= 4 ? maxBytes : MAX_GGUF_DOWNLOAD_BYTES;
    const safeTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : GGUF_DOWNLOAD_TIMEOUT_MS;

    const existingInflight = pendingGgufDownloads.get(targetPath);
    if (existingInflight) {
        if (existingInflight.normalizedRepoKey === normalizedRepoKey && existingInflight.requiredSha256 === requiredSha256) {
            return existingInflight.promise;
        }
        throw new Error(`Conflicting concurrent GGUF download already in flight for '${validatedName}'.`);
    }

    const dlPromise = (async () => {
        const tmpPath = path.join(canonicalDir, `.${validatedName}.tmp-${process.pid}-${randomUUID()}`);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort(new Error(`Timed out downloading '${validatedName}' after ${safeTimeoutMs} ms.`));
        }, safeTimeoutMs);

        let tmpCreated = false;
        let activeResp = null;
        let bodyConsumed = false;
        try {
            const [owner, repo] = cleanRepo.split('/');
            let currentUrl = `https://huggingface.co/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/resolve/main/${encodeURIComponent(validatedName)}`;
            let resp = null;
            const activeDnsLookup = dnsLookupImpl || (fetchImpl === fetch ? dns.promises.lookup : null);

            for (let hop = 0; hop <= MAX_GGUF_REDIRECT_HOPS; hop++) {
                if (!isAllowedHuggingFaceDownloadUrl(currentUrl, { isRedirectHop: hop > 0 })) {
                    throw new Error(`Blocked disallowed GGUF download URL: '${formatSafeErrorUrl(currentUrl)}'.`);
                }
                if (activeDnsLookup) {
                    const parsedHop = new URL(currentUrl);
                    await assertPublicDownloadHostname(parsedHop.hostname, activeDnsLookup);
                }
                resp = await fetchImpl(currentUrl, {
                    method: 'GET',
                    redirect: 'manual',
                    credentials: 'omit',
                    signal: controller.signal,
                });
                activeResp = resp;
                if (REDIRECT_STATUS_CODES.has(resp.status)) {
                    const rawLocation = resp.headers?.get?.('location') ?? '';
                    await resp.body?.cancel?.().catch(() => {});
                    activeResp = null;
                    if (!rawLocation || !rawLocation.trim() || /[\x00-\x1f\x7f]/.test(rawLocation)) {
                        throw new Error(`Invalid or missing redirect Location header (HTTP ${resp.status}).`);
                    }
                    if (hop === MAX_GGUF_REDIRECT_HOPS) {
                        throw new Error(`Exceeded maximum redirect hops (${MAX_GGUF_REDIRECT_HOPS}) downloading '${validatedName}'.`);
                    }
                    let nextUrl;
                    try {
                        nextUrl = new URL(rawLocation.trim(), currentUrl).toString();
                    } catch {
                        throw new Error(`Malformed redirect Location header '${formatSafeErrorUrl(rawLocation)}'.`);
                    }
                    currentUrl = nextUrl;
                    continue;
                }
                break;
            }

            if (!resp || !resp.ok || !resp.body) {
                await resp?.body?.cancel?.().catch(() => {});
                activeResp = null;
                throw new Error(`HTTP ${resp?.status ?? 'unknown'} from ${formatSafeErrorUrl(currentUrl)}`);
            }

            const expectedBytes = parseValidatedContentLength(resp.headers?.get?.('content-length'), safeMaxBytes);
            const notifyProgress = (phase, downloadedBytes) => {
                if (typeof onProgress !== 'function') return;
                try {
                    onProgress({
                        active: true,
                        phase,
                        filename: validatedName,
                        downloadedBytes,
                        totalBytes: expectedBytes,
                    });
                } catch {
                    // Never abort a model download due to a progress listener error.
                }
            };
            notifyProgress('downloading', 0);

            const hash = createHash('sha256');
            const magicBuf = Buffer.alloc(4);
            let magicBytes = 0;
            let totalBytes = 0;
            let lastEmitMs = Date.now();

            const verifyTransform = new Transform({
                transform(rawChunk, _encoding, callback) {
                    const buf = Buffer.isBuffer(rawChunk)
                        ? rawChunk
                        : rawChunk instanceof Uint8Array
                            ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
                            : Buffer.from(rawChunk);
                    if (buf.byteLength === 0) {
                        callback();
                        return;
                    }
                    totalBytes += buf.byteLength;
                    if (totalBytes > safeMaxBytes) {
                        callback(new Error(
                            `GGUF download '${validatedName}' exceeded maximum allowed size (${safeMaxBytes} bytes).`,
                        ));
                        return;
                    }
                    if (magicBytes < 4) {
                        const needed = 4 - magicBytes;
                        const take = Math.min(needed, buf.byteLength);
                        buf.copy(magicBuf, magicBytes, 0, take);
                        magicBytes += take;
                        if (magicBytes === 4 && magicBuf.toString('ascii') !== 'GGUF') {
                            callback(new Error(
                                `Downloaded file '${validatedName}' does not have valid GGUF magic header.`,
                            ));
                            return;
                        }
                    }
                    hash.update(buf);
                    const now = Date.now();
                    if (now - lastEmitMs >= MODEL_STATUS_THROTTLE_MS) {
                        lastEmitMs = now;
                        notifyProgress('downloading', totalBytes);
                    }
                    callback(null, buf);
                },
                flush(callback) {
                    if (totalBytes < 4 || magicBytes < 4 || magicBuf.toString('ascii') !== 'GGUF') {
                        callback(new Error(
                            `Downloaded file '${validatedName}' does not have valid GGUF magic header.`,
                        ));
                        return;
                    }
                    callback();
                },
            });

            const ws = createWriteStream(tmpPath, { flags: 'wx', mode: 0o644 });
            ws.once('open', () => {
                tmpCreated = true;
            });

            const nodeStream = typeof resp.body.getReader === 'function'
                ? Readable.fromWeb(resp.body)
                : resp.body;
            bodyConsumed = true;
            await pipeline(nodeStream, verifyTransform, ws, { signal: controller.signal });
            activeResp = null;

            notifyProgress('downloading', totalBytes);
            notifyProgress('verifying', totalBytes);

            const actualSha256 = hash.digest('hex');
            if (actualSha256 !== requiredSha256) {
                throw new Error(
                    `SHA-256 mismatch for '${validatedName}': expected ${requiredSha256}, got ${actualSha256}.`,
                );
            }

            try {
                const preStat = lstatSync(targetPath);
                if (!preStat.isFile() || preStat.isSymbolicLink()) {
                    throw new Error(`Refusing to overwrite non-regular or symlinked target: ${validatedName}`);
                }
            } catch (statErr) {
                if (!statErr || statErr.code !== 'ENOENT') {
                    throw statErr;
                }
            }

            renameSync(tmpPath, targetPath);
            tmpCreated = false;

            const finalStat = lstatSync(targetPath);
            if (!finalStat.isFile() || finalStat.isSymbolicLink()) {
                throw new Error(`Post-rename GGUF target is not a regular non-symlink file: ${validatedName}`);
            }
            const realTarget = realpathSync(targetPath);
            if (!isContainedInsideDir(canonicalDir, realTarget)) {
                throw new Error(`Post-rename GGUF target escapes cache directory: ${validatedName}`);
            }
            return realTarget;
        } catch (err) {
            controller.abort();
            if (!bodyConsumed && activeResp?.body?.cancel) {
                await activeResp.body.cancel().catch(() => {});
            }
            if (tmpCreated && err?.code !== 'EEXIST') {
                try { unlinkSync(tmpPath); } catch {}
            }
            throw err;
        } finally {
            clearTimeout(timer);
        }
    })();

    pendingGgufDownloads.set(targetPath, { promise: dlPromise, normalizedRepoKey, requiredSha256 });
    try {
        return await dlPromise;
    } finally {
        pendingGgufDownloads.delete(targetPath);
    }
}

export async function resolveValidatedGgufPath({
    cacheDir,
    profileId = '',
    ggufFile = '',
    defaultGgufFilenames = [],
    localFilesOnly = false,
    hfRepo = DEFAULT_KESTREL_HF_REPO,
    expectedSha256 = '',
    fetchImpl = fetch,
    dnsLookupImpl = null,
    onProgress = null,
} = {}) {
    const { ggufDir, realGgufDir } = resolveGgufDirValidated(cacheDir, {
        createIfMissing: !localFilesOnly,
    });
    const candidates = buildValidatedGgufCandidates({
        ggufDir,
        realGgufDir,
        profileId,
        ggufFile,
        defaultGgufFilenames,
    });
    const existing = findExistingValidatedGgufPath(ggufDir, realGgufDir, candidates);
    if (existing) {
        return existing;
    }

    // Never let an untrusted local manifest.json hijack which file gets auto-downloaded.
    const downloadFilename = ggufFile
        ? assertAllowedGgufFilename(ggufFile)
        : (Array.isArray(defaultGgufFilenames) && defaultGgufFilenames[0]
            ? assertAllowedGgufFilename(defaultGgufFilenames[0])
            : '');

    if (!localFilesOnly && downloadFilename && profileId !== 'mock-spike') {
        const effectiveHfRepo = hfRepo === undefined ? DEFAULT_KESTREL_HF_REPO : hfRepo;
        if (effectiveHfRepo === '') {
            throw new Error(
                `Local GGUF model file not found in ${ggufDir} (checked: ${candidates.join(', ')}; no HuggingFace repository configured for profile '${profileId}' — set RAVENVAULT_KESTREL_HF_REPO, pass hfRepo, or place ${downloadFilename} in ${ggufDir}).`,
            );
        }
        try {
            return await downloadAllowlistedGgufToCache({
                realGgufDir,
                filename: downloadFilename,
                hfRepo: effectiveHfRepo,
                expectedSha256,
                fetchImpl,
                dnsLookupImpl,
                onProgress,
            });
        } catch (dlErr) {
            const wrapped = new Error(
                `Local GGUF model file not found in ${ggufDir} (checked: ${candidates.join(', ')}; auto-download failed: ${dlErr?.message || String(dlErr)}).`,
            );
            if (Number.isInteger(dlErr?.statusCode)) {
                wrapped.statusCode = dlErr.statusCode;
            }
            throw wrapped;
        }
    }
    throw new Error(
        `Local GGUF model file not found in ${ggufDir} (checked: ${candidates.join(', ')}).`,
    );
}

const BUNDLED_KESTREL_WASM_DIR = fileURLToPath(
    new URL('./wasm', import.meta.url),
);

const BUNDLED_KESTREL_REQUIRED_FILES = Object.freeze([
    'ravenvault-kestrel-embed.mjs',
    'ravenvault-kestrel-core.mjs',
    'ravenvault-kestrel-core.wasm',
]);

const OPTIONAL_WASM_SIBLING_FILES = Object.freeze([
    'ravenvault-kestrel-core.mjs',
    'ravenvault-kestrel-core.wasm',
    'ravenvault-ggml-core.mjs',
    'ravenvault-ggml-core.wasm',
    'ravenvault-kestrel-core.worker.mjs',
    'ravenvault-ggml-core.worker.mjs',
]);

function validateOptionalSiblingWasmFiles(dirPath, realDirPath, siblingFiles = OPTIONAL_WASM_SIBLING_FILES) {
    for (const siblingFilename of siblingFiles) {
        const siblingPath = path.join(dirPath, siblingFilename);
        let sibStat;
        try {
            sibStat = lstatSync(siblingPath);
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                continue;
            }
            throw err;
        }
        if (!sibStat.isFile() || sibStat.isSymbolicLink()) {
            const err = new Error('Kestrel WASM sibling runtime artifacts must be regular non-symlink files.');
            err.statusCode = 400;
            throw err;
        }
        const realSibPath = realpathSync(siblingPath);
        if (!isContainedInsideDir(realDirPath, realSibPath)) {
            const err = new Error('Kestrel WASM sibling runtime artifact escapes wasm directory.');
            err.statusCode = 400;
            throw err;
        }
    }
}

function resolveBundledWasmModulePath() {
    let dirStat;
    try {
        dirStat = lstatSync(BUNDLED_KESTREL_WASM_DIR);
    } catch {
        throw new Error(`Bundled Kestrel WASM directory not found: ${BUNDLED_KESTREL_WASM_DIR}`);
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        const err = new Error('Bundled Kestrel WASM directory must be a regular non-symlink directory.');
        err.statusCode = 400;
        throw err;
    }
    const realBundledDir = realpathSync(BUNDLED_KESTREL_WASM_DIR);
    for (const requiredFilename of BUNDLED_KESTREL_REQUIRED_FILES) {
        const candidatePath = path.join(BUNDLED_KESTREL_WASM_DIR, requiredFilename);
        let st;
        try {
            st = lstatSync(candidatePath);
        } catch {
            throw new Error(`Bundled Kestrel WASM runtime file not found: ${candidatePath}`);
        }
        if (!st.isFile() || st.isSymbolicLink()) {
            const err = new Error(`Bundled Kestrel WASM runtime file must be a regular non-symlink file: ${requiredFilename}`);
            err.statusCode = 400;
            throw err;
        }
        const realCandidatePath = realpathSync(candidatePath);
        if (!isContainedInsideDir(realBundledDir, realCandidatePath)) {
            const err = new Error('Bundled Kestrel WASM runtime file escapes bundled wasm directory.');
            err.statusCode = 400;
            throw err;
        }
    }
    validateOptionalSiblingWasmFiles(BUNDLED_KESTREL_WASM_DIR, realBundledDir);
    return realpathSync(path.join(BUNDLED_KESTREL_WASM_DIR, 'ravenvault-kestrel-embed.mjs'));
}

function resolveValidatedWasmModulePath({ cacheDir, wasmModulePath = '' } = {}) {
    const explicit = typeof wasmModulePath === 'string' ? wasmModulePath.trim() : '';
    if (explicit) {
        if (explicit.includes('\0') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(explicit)) {
            const err = new Error('wasmModulePath must be a local filesystem path, not a URL.');
            err.statusCode = 400;
            throw err;
        }
        const resolved = path.resolve(explicit);
        if (!/\.(?:mjs|js)$/i.test(resolved)) {
            const err = new Error('wasmModulePath must reference a .mjs or .js ESM module.');
            err.statusCode = 400;
            throw err;
        }
        let st;
        try {
            st = lstatSync(resolved);
        } catch {
            throw new Error(`GGML WASM loader module not found: ${resolved}`);
        }
        if (!st.isFile() || st.isSymbolicLink()) {
            const err = new Error('wasmModulePath must be a regular non-symlink file.');
            err.statusCode = 400;
            throw err;
        }
        const explicitDir = path.dirname(resolved);
        validateOptionalSiblingWasmFiles(explicitDir, realpathSync(explicitDir));
        return realpathSync(resolved);
    }

    if (cacheDir && typeof cacheDir === 'string') {
        const defaultWasmDir = path.resolve(cacheDir, 'wasm');
        let dirStat = null;
        try {
            dirStat = lstatSync(defaultWasmDir);
        } catch (err) {
            if (!err || err.code !== 'ENOENT') {
                throw err;
            }
        }
        if (dirStat !== null) {
            if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
                const err = new Error('Kestrel WASM loader directory and module must be regular non-symlink entries.');
                err.statusCode = 400;
                throw err;
            }
            const realWasmDir = realpathSync(defaultWasmDir);
            validateOptionalSiblingWasmFiles(defaultWasmDir, realWasmDir);
            const loaderCandidates = [
                'ravenvault-kestrel-embed.mjs',
                'ravenvault-ggml-embed.mjs',
            ];
            for (const loaderFilename of loaderCandidates) {
                const candidateModulePath = path.join(defaultWasmDir, loaderFilename);
                let fileStat;
                try {
                    fileStat = lstatSync(candidateModulePath);
                } catch (err) {
                    if (err && err.code === 'ENOENT') {
                        continue;
                    }
                    throw err;
                }
                if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
                    const err = new Error('Kestrel WASM loader directory and module must be regular non-symlink entries.');
                    err.statusCode = 400;
                    throw err;
                }
                const realModulePath = realpathSync(candidateModulePath);
                if (!isContainedInsideDir(realWasmDir, realModulePath)) {
                    const err = new Error('Kestrel WASM loader module escapes wasm cache directory.');
                    err.statusCode = 400;
                    throw err;
                }
                return realModulePath;
            }
        }
    }

    return resolveBundledWasmModulePath();
}

function resolveOptionalWasmBinaryPath(wasmBinaryPath = '') {
    const explicit = typeof wasmBinaryPath === 'string' ? wasmBinaryPath.trim() : '';
    if (!explicit) return undefined;
    if (explicit.includes('\0') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(explicit)) {
        const err = new Error('wasmBinaryPath must be a local filesystem path, not a URL.');
        err.statusCode = 400;
        throw err;
    }
    const resolved = path.resolve(explicit);
    if (!resolved.toLowerCase().endsWith('.wasm')) {
        const err = new Error('wasmBinaryPath must end with .wasm.');
        err.statusCode = 400;
        throw err;
    }
    let st;
    try {
        st = lstatSync(resolved);
    } catch {
        throw new Error(`GGML WASM binary not found: ${resolved}`);
    }
    if (!st.isFile() || st.isSymbolicLink()) {
        const err = new Error('wasmBinaryPath must be a regular non-symlink file.');
        err.statusCode = 400;
        throw err;
    }
    return realpathSync(resolved);
}

const CACHEABLE_WASM_BINARY_CANDIDATES = Object.freeze([
    'ravenvault-kestrel-core.wasm',
    'ravenvault-ggml-core.wasm',
]);

function resolveCacheableWasmBinaryPath(loaderPath, explicitBinaryPath) {
    if (explicitBinaryPath) {
        return explicitBinaryPath;
    }
    if (!loaderPath || typeof loaderPath !== 'string') {
        return null;
    }
    const loaderDir = path.dirname(loaderPath);
    const realLoaderDir = realpathSync(loaderDir);
    for (const filename of CACHEABLE_WASM_BINARY_CANDIDATES) {
        const candidatePath = path.join(loaderDir, filename);
        let st;
        try {
            st = lstatSync(candidatePath);
        } catch (err) {
            if (err && err.code === 'ENOENT') continue;
            throw err;
        }
        if (!st.isFile() || st.isSymbolicLink()) {
            const err = new Error(`Kestrel WASM binary artifact must be a regular non-symlink file: ${filename}`);
            err.statusCode = 400;
            throw err;
        }
        const realCandidatePath = realpathSync(candidatePath);
        if (!isContainedInsideDir(realLoaderDir, realCandidatePath)) {
            const err = new Error(`Kestrel WASM binary artifact escapes loader directory: ${filename}`);
            err.statusCode = 400;
            throw err;
        }
        return realCandidatePath;
    }
    return null;
}

async function resolveCompiledWasmModule(loaderPath, explicitBinaryPath) {
    const cacheableWasmPath = resolveCacheableWasmBinaryPath(loaderPath, explicitBinaryPath);
    if (!cacheableWasmPath) return undefined;
    const st = lstatSync(cacheableWasmPath);
    if (!st.isFile() || st.isSymbolicLink()) {
        const err = new Error('Kestrel WASM binary artifact must be a regular non-symlink file.');
        err.statusCode = 400;
        throw err;
    }
    const wasmCacheKey = `${cacheableWasmPath}::${st.ino}::${st.mtimeMs}::${st.size}`;
    if (workerWasmModules.has(wasmCacheKey)) {
        const cached = workerWasmModules.get(wasmCacheKey);
        setWorkerWasmModule(wasmCacheKey, cached);
        return cached;
    }
    if (pendingWasmCompiles.has(wasmCacheKey)) {
        return pendingWasmCompiles.get(wasmCacheKey);
    }
    const compilePromise = (async () => {
        const compiled = await WebAssembly.compile(readFileSync(cacheableWasmPath));
        setWorkerWasmModule(wasmCacheKey, compiled);
        try {
            parentPort?.postMessage({ op: 'cacheWasmModule', cacheKey: wasmCacheKey, module: compiled });
        } catch {
            // Ignore sideband postMessage failures during shutdown.
        }
        return compiled;
    })();
    pendingWasmCompiles.set(wasmCacheKey, compilePromise);
    try {
        return await compilePromise;
    } finally {
        pendingWasmCompiles.delete(wasmCacheKey);
    }
}

async function resolveGgmlWasmSession({
    cacheDir,
    profileId = '',
    ggufFile = '',
    defaultGgufFilenames = [],
    pooling = 'mean',
    nCtx = 1024,
    nThreads = 0,
    maxBatchSeqs = 8,
    localFilesOnly = false,
    hfRepo = DEFAULT_KESTREL_HF_REPO,
    expectedSha256 = '',
    wasmModulePath = '',
    wasmBinaryPath = '',
} = {}) {
    const opToken = Symbol('modelOp');
    activeModelOps.add(opToken);
    let opReportedProgress = false;
    let opError = null;
    let lastFilename = sanitizeModelStatusFilename(ggufFile || defaultGgufFilenames?.[0] || '');
    const handleModelProgress = status => {
        opReportedProgress = true;
        if (status?.filename) lastFilename = sanitizeModelStatusFilename(status.filename);
        emitModelStatus({
            active: true,
            phase: status?.phase || 'downloading',
            filename: status?.filename || lastFilename,
            downloadedBytes: status?.downloadedBytes ?? 0,
            totalBytes: status?.totalBytes ?? null,
        });
    };

    try {
        const modelPath = await resolveValidatedGgufPath({
            cacheDir,
            profileId,
            ggufFile,
            defaultGgufFilenames,
            localFilesOnly,
            hfRepo,
            expectedSha256,
            onProgress: handleModelProgress,
        });
        lastFilename = sanitizeModelStatusFilename(path.basename(modelPath)) || lastFilename;
        const loaderPath = resolveValidatedWasmModulePath({
            cacheDir,
            wasmModulePath,
        });
        const binaryPath = resolveOptionalWasmBinaryPath(wasmBinaryPath);
        const normalizedPooling = pooling === 'cls'
            ? 'cls'
            : pooling === 'last'
                ? 'last'
                : 'mean';
        const safeNCtx = Number.isInteger(nCtx) && nCtx >= 32 && nCtx <= 8192 ? nCtx : 1024;
        const effectiveThreads = resolveEffectiveGgmlThreads(nThreads);
        const safeMaxBatchSeqs = Number.isInteger(maxBatchSeqs) && maxBatchSeqs >= 1
            ? Math.min(64, maxBatchSeqs)
            : 8;

        const cacheKey = `${loaderPath}::${binaryPath || 'default'}::${modelPath}::${normalizedPooling}::${safeNCtx}::t${effectiveThreads}::b${safeMaxBatchSeqs}`;
        if (ggmlSessionCache.has(cacheKey)) {
            if (!opReportedProgress && lastEmittedModelPhase === 'error' && activeModelOps.size === 1) {
                emitModelStatus({
                    active: false,
                    phase: 'idle',
                    filename: '',
                    downloadedBytes: 0,
                    totalBytes: null,
                    error: '',
                });
            }
            return { session: ggmlSessionCache.get(cacheKey), meta: ggmlSessionMeta.get(cacheKey) };
        }
        if (pendingGgmlInits.has(cacheKey)) {
            return await pendingGgmlInits.get(cacheKey);
        }

        opReportedProgress = true;
        emitModelStatus({
            active: true,
            phase: 'loading',
            filename: lastFilename,
            downloadedBytes: 0,
            totalBytes: null,
        });

        const initPromise = (async () => {
            evictIdleGgmlSessionsForLoad(modelPath);
            const [mod, wasmModule] = await Promise.all([
                import(pathToFileURL(loaderPath).href),
                resolveCompiledWasmModule(loaderPath, binaryPath),
            ]);
            const factory = mod?.createKestrelWasmEmbedder
                || mod?.createGgmlWasmEmbedder
                || mod?.createGgmlEmbedder
                || mod?.default;
            if (typeof factory !== 'function') {
                throw new Error(`Kestrel WASM loader at ${loaderPath} does not export createKestrelWasmEmbedder.`);
            }
            const session = await factory({
                modelPath,
                ...(binaryPath ? { wasmBinaryPath: binaryPath, wasmPath: binaryPath } : {}),
                ...(wasmModule ? { wasmModule } : {}),
                nCtx: safeNCtx,
                pooling: normalizedPooling,
                mrlDim: 0,
                normalize: true,
                nThreads: effectiveThreads,
                maxBatchSeqs: safeMaxBatchSeqs,
            });
            if (!session || typeof session.embed !== 'function') {
                throw new Error('GGML WASM session missing embed(text, opts) method.');
            }
            const meta = { session, modelPath, refCount: 0 };
            ggmlSessionCache.set(cacheKey, session);
            ggmlSessionMeta.set(cacheKey, meta);
            return { session, meta };
        })();

        pendingGgmlInits.set(cacheKey, initPromise);
        try {
            return await initPromise;
        } finally {
            pendingGgmlInits.delete(cacheKey);
        }
    } catch (err) {
        opError = err;
        throw err;
    } finally {
        activeModelOps.delete(opToken);
        if (activeModelOps.size === 0 && (opReportedProgress || opError)) {
            if (opError) {
                emitModelStatus({
                    active: false,
                    phase: 'error',
                    filename: lastFilename,
                    downloadedBytes: 0,
                    totalBytes: null,
                    error: mapSafeModelStatusError(opError),
                });
            } else {
                emitModelStatus({
                    active: false,
                    phase: 'idle',
                    filename: '',
                    downloadedBytes: 0,
                    totalBytes: null,
                    error: '',
                });
            }
        }
    }
}

function isGgmlAbortError(err) {
    return Boolean(err && (err.code === 'ERR_GGML_ABORTED' || err.aborted === true));
}

async function waitForHighOrPreemptReset(maxWaitMs = MAX_PREEMPT_SYNC_WAIT_MS) {
    if (highQueue.length > 0 || !preemptI32) {
        return;
    }
    const curVal = Atomics.load(preemptI32, 0);
    if (curVal === 0) {
        return;
    }
    await new Promise(resolve => {
        let settled = false;
        let timer = null;
        const done = () => {
            if (settled) return;
            settled = true;
            highWaitResolvers.delete(done);
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            resolve();
        };
        highWaitResolvers.add(done);

        if (typeof Atomics.waitAsync === 'function') {
            try {
                const waitRes = Atomics.waitAsync(preemptI32, 0, curVal, maxWaitMs);
                if (!waitRes.async) {
                    done();
                    return;
                }
                waitRes.value.then(done, done);
                timer = setTimeout(done, maxWaitMs);
                timer.unref?.();
                return;
            } catch {
                // Fall back to bounded 1ms macrotask polling below.
            }
        }

        const deadline = performance.now() + maxWaitMs;
        const step = () => {
            if (
                highQueue.length > 0
                || Atomics.load(preemptI32, 0) === 0
                || performance.now() >= deadline
            ) {
                done();
                return;
            }
            timer = setTimeout(step, 1);
            timer.unref?.();
        };
        timer = setTimeout(step, 1);
        timer.unref?.();
    });
}

async function drainHighQueue() {
    let drained = 0;
    while (highQueue.length > 0) {
        const highTask = highQueue.shift();
        await runTask(highTask);
        drained += 1;
    }
    return drained;
}

async function syncPreemptedHighQueue() {
    let totalDrained = 0;
    await waitForHighOrPreemptReset(MAX_PREEMPT_SYNC_WAIT_MS);
    totalDrained += await drainHighQueue();
    if (totalDrained > 0 && highQueue.length === 0 && preemptI32 && Atomics.load(preemptI32, 0) !== 0) {
        await waitForHighOrPreemptReset(MAX_PREEMPT_SYNC_WAIT_MS);
        totalDrained += await drainHighQueue();
    }
    return totalDrained;
}

async function runTask(task) {
    try {
        if (task.op !== 'embedBatch') {
            throw new Error(`Unsupported worker operation: ${String(task.op)}`);
        }
        const texts = Array.isArray(task.texts) ? task.texts : [];

        if (!task.engine || task.engine === 'kestrel' || task.engine === 'gguf') {
            if (texts.length === 0) {
                parentPort?.postMessage({ id: task.id, ok: true, embeddings: [] }, []);
                return;
            }
            const isLowPriority = task.priority === 'low';
            const safeNCtx = Number.isInteger(task.nCtx) && task.nCtx >= 32 && task.nCtx <= 8192 ? task.nCtx : 1024;
            const targetMrlDim = Number.isInteger(task.mrlDim) && task.mrlDim > 0 ? task.mrlDim : 0;
            const safeMaxBatchSeqs = Number.isInteger(task.maxBatchSeqs) && task.maxBatchSeqs >= 1
                ? Math.min(64, task.maxBatchSeqs)
                : 8;
            const rawSubBatch = Number.isInteger(task.subBatchSize) && task.subBatchSize >= 1
                ? task.subBatchSize
                : safeMaxBatchSeqs;

            const { session, meta } = await resolveGgmlWasmSession({
                cacheDir: task.cacheDir,
                profileId: task.profileId,
                ggufFile: task.ggufFile,
                defaultGgufFilenames: task.defaultGgufFilenames,
                pooling: task.pooling,
                nCtx: safeNCtx,
                nThreads: task.nThreads,
                maxBatchSeqs: safeMaxBatchSeqs,
                localFilesOnly: Boolean(task.localFilesOnly),
                hfRepo: task.hfRepo !== undefined ? task.hfRepo : DEFAULT_KESTREL_HF_REPO,
                expectedSha256: task.expectedSha256 || '',
                wasmModulePath: task.wasmModulePath,
                wasmBinaryPath: task.wasmBinaryPath,
            });

            if (meta) meta.refCount += 1;
            try {
                if (isLowPriority && (highQueue.length > 0 || (preemptI32 && Atomics.load(preemptI32, 0) !== 0))) {
                    await syncPreemptedHighQueue();
                }

                const baseCallOpts = {
                    mrlDim: targetMrlDim,
                    normalize: true,
                    maxTokens: safeNCtx,
                    abortSignal: null,
                };
                const seenBuffers = new Set();

                // Zero-overhead fast path for single-item high-priority queries (interactive user chat turns):
                if (texts.length === 1 && !isLowPriority) {
                    const rawVec = await session.embed(String(texts[0] ?? ''), baseCallOpts);
                    const vec = finalizeWorkerVector(rawVec, targetMrlDim, seenBuffers);
                    parentPort?.postMessage({ id: task.id, ok: true, embeddings: [vec] }, [vec.buffer]);
                    return;
                }

                const embeddings = [];
                const transfers = [];
                const hasBatchFn = typeof session.embedBatch === 'function';
                const hasTokenizeCount = typeof session.tokenizeCount === 'function';
                const activeMaxSeqs = Number.isInteger(session.maxBatchSeqs) && session.maxBatchSeqs >= 1
                    ? session.maxBatchSeqs
                    : safeMaxBatchSeqs;
                const maxItemsPerSubBatch = isLowPriority
                    ? Math.min(rawSubBatch, activeMaxSeqs)
                    : Math.min(16, rawSubBatch, activeMaxSeqs);
                const microBatchTokenBudget = isLowPriority
                    ? Math.max(64, Math.floor(safeNCtx * 0.92))
                    : safeNCtx;
                const charFastBudget = Math.floor(microBatchTokenBudget * 1.5);

                const estimateSubBatchItemTokens = str => {
                    if (hasTokenizeCount) {
                        try {
                            const count = session.tokenizeCount(str);
                            if (Number.isInteger(count) && count > 0) {
                                return Math.min(safeNCtx, count);
                            }
                        } catch {
                            // Fall back to conservative character estimate if mock loader omits tokenizeCount.
                        }
                    }
                    return Math.min(safeNCtx, Math.max(4, Math.ceil(str.length / 2.5)));
                };

                let cursor = 0;
                let microBatchIdx = 0;
                let bypassAbortOnce = false;
                let replayingAfterAbort = false;
                while (cursor < texts.length) {
                    if (isLowPriority && !replayingAfterAbort && microBatchIdx > 0) {
                        await new Promise(resolve => setImmediate(resolve));
                        if (highQueue.length > 0 || (!bypassAbortOnce && preemptI32 && Atomics.load(preemptI32, 0) !== 0)) {
                            const drained = await syncPreemptedHighQueue();
                            if (drained > 0) {
                                bypassAbortOnce = false;
                            } else if (preemptI32 && Atomics.load(preemptI32, 0) !== 0) {
                                bypassAbortOnce = true;
                            }
                        }
                    }
                    replayingAfterAbort = false;

                    let nextCursor = cursor;
                    let subBatch;
                    if (!hasBatchFn || maxItemsPerSubBatch <= 1) {
                        subBatch = [String(texts[nextCursor] ?? '')];
                        nextCursor += 1;
                    } else {
                        const firstStr = String(texts[nextCursor] ?? '');
                        subBatch = [firstStr];
                        let combinedChars = firstStr.length;
                        let runningTokens = -1;
                        nextCursor += 1;

                        while (nextCursor < texts.length && subBatch.length < maxItemsPerSubBatch) {
                            const candidateStr = String(texts[nextCursor] ?? '');
                            if (combinedChars + candidateStr.length <= charFastBudget) {
                                subBatch.push(candidateStr);
                                combinedChars += candidateStr.length;
                                nextCursor += 1;
                                continue;
                            }
                            if (runningTokens < 0) {
                                runningTokens = 0;
                                for (const s of subBatch) {
                                    runningTokens += estimateSubBatchItemTokens(s);
                                }
                            }
                            const candidateTokens = estimateSubBatchItemTokens(candidateStr);
                            if (runningTokens + candidateTokens > microBatchTokenBudget) {
                                break;
                            }
                            subBatch.push(candidateStr);
                            combinedChars += candidateStr.length;
                            runningTokens += candidateTokens;
                            nextCursor += 1;
                        }
                    }

                    const activeCallOpts = (isLowPriority && preemptI32 && !bypassAbortOnce)
                        ? { ...baseCallOpts, abortSignal: preemptI32 }
                        : baseCallOpts;

                    let rawVecs;
                    try {
                        if (subBatch.length === 1) {
                            rawVecs = [await session.embed(subBatch[0], activeCallOpts)];
                        } else {
                            rawVecs = await session.embedBatch(subBatch, activeCallOpts);
                        }
                    } catch (err) {
                        if (isLowPriority && isGgmlAbortError(err)) {
                            const drained = await syncPreemptedHighQueue();
                            bypassAbortOnce = drained === 0 && Boolean(preemptI32 && Atomics.load(preemptI32, 0) !== 0);
                            replayingAfterAbort = true;
                            continue;
                        }
                        throw err;
                    }

                    bypassAbortOnce = false;
                    if (!Array.isArray(rawVecs) || rawVecs.length !== subBatch.length) {
                        throw new Error(
                            `GGML WASM embedBatch returned ${rawVecs?.length ?? 'non-array'} vectors for micro-batch of ${subBatch.length}.`,
                        );
                    }
                    for (let j = 0; j < rawVecs.length; j++) {
                        const vec = finalizeWorkerVector(rawVecs[j], targetMrlDim, seenBuffers);
                        embeddings.push(vec);
                        transfers.push(vec.buffer);
                    }
                    cursor = nextCursor;
                    microBatchIdx += 1;
                }

                parentPort?.postMessage({ id: task.id, ok: true, embeddings }, transfers);
                return;
            } finally {
                if (meta && meta.refCount > 0) {
                    meta.refCount -= 1;
                }
                if (meta && meta.refCount === 0 && ggmlSessionCache.size > MAX_IDLE_GGML_SESSIONS) {
                    while (ggmlSessionCache.size > MAX_IDLE_GGML_SESSIONS) {
                        const oldestIdle = [...ggmlSessionMeta.entries()].find(
                            ([, m]) => m.refCount === 0 && m !== meta,
                        );
                        if (!oldestIdle) break;
                        const [evictKey, evictMeta] = oldestIdle;
                        ggmlSessionCache.delete(evictKey);
                        ggmlSessionMeta.delete(evictKey);
                        try {
                            evictMeta.session?.dispose?.();
                        } catch {
                            // Ignore session disposal errors during post-task eviction.
                        }
                    }
                }
            }
        }

        throw new Error(`Unsupported worker engine: ${String(task.engine)}`);
    } catch (error) {
        parentPort?.postMessage({
            id: task.id,
            ok: false,
            error: error?.message || String(error),
            ...(Number.isInteger(error?.statusCode) ? { statusCode: error.statusCode } : {}),
        });
    }
}

async function processLoop() {
    if (processing) return;
    processing = true;
    try {
        while (highQueue.length > 0 || lowQueue.length > 0) {
            if (highQueue.length > 0) {
                await drainHighQueue();
            } else if (lowQueue.length > 0) {
                const lowTask = lowQueue.shift();
                await runTask(lowTask);
            }
        }
    } finally {
        processing = false;
    }
}

if (parentPort) {
    parentPort.on('message', msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.priority === 'low') {
            lowQueue.push(msg);
        } else {
            highQueue.push(msg);
            if (highWaitResolvers.size > 0) {
                for (const wake of [...highWaitResolvers]) {
                    wake();
                }
                highWaitResolvers.clear();
            }
        }
        void processLoop();
    });
}

/**
 * Pluggable Embedding Provider for `v1` Obsidian Vault-RAG (`0 MB` GPU VRAM by default).
 *
 * Modes:
 *   1. `'transformers'` (default): Uses SillyTavern's bundled CPU-only WASM ONNX
 *      `sillytavern-transformers` (`Xenova/all-mpnet-base-v2`, 768-d L2-normalized Float32Array),
 *      explicitly isolated from ST's shared `src/transformers.js` `getPipeline()` slot so Stock
 *      Vectors loading Jina never disposes the Vault-RAG ONNX session (`invalid session id`), with
 *      configurable `cacheDir` and transient per-call fallback to `'lexical'` without downgrading mode.
 *   2. `'lexical'`: Zero-model mode (`null` embeddings) — runs Gazetteer + SQLite FTS5 BM25 + 1-Hop Links.
 *   3. `'openai'`: Calls an external OpenAI-compatible `/v1/embeddings` endpoint.
 */
import { createTimeoutSignal, httpFetch, UPSTREAM_ERROR_MAX_CHARS } from './runtime.mjs';
import {
    buildTransformersRoots,
    DEFAULT_SHARED_CACHE_DIR,
    disposeEmbedderWorker,
    redirectWorkerStdoutToStderr,
    resolveTransformersCacheDir,
    submitWorkerEmbedBatch,
} from './transformers-worker.mjs';

export const DEFAULT_TRANSFORMERS_MODEL = 'Xenova/all-mpnet-base-v2';
export { DEFAULT_SHARED_CACHE_DIR, disposeEmbedderWorker, redirectWorkerStdoutToStderr };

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

function l2Normalize(vec) {
    const out = new Float32Array(vec.length);
    let sumSq = 0;
    for (let i = 0; i < vec.length; i++) {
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

export function float32ToBuffer(f32) {
    if (!f32) return null;
    const arr = f32 instanceof Float32Array ? f32 : new Float32Array(f32);
    return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

export function bufferToFloat32(blob) {
    if (!blob) return null;
    const u8 = blob instanceof Uint8Array
        ? blob
        : Buffer.isBuffer(blob)
            ? new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
            : new Uint8Array(blob);
    if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null;
    // Copy if byteOffset is not 4-byte aligned (important for node:sqlite Uint8Array slices!).
    if (u8.byteOffset % 4 === 0) {
        return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
    }
    const copy = u8.slice();
    return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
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
    mode = 'transformers',
    model,
    cacheDir = null,
    localFilesOnly = false,
    allowLexicalFallback = true,
    apiBaseUrl = '',
    apiKey = '',
    hostDirs = [],
    requestTimeoutMs = 30000,
    maxOpenAiBatchSize = 64,
} = {}) {
    const activeMode = mode;
    const rawModel = typeof model === 'string' ? model.trim() : '';
    const effectiveModel = activeMode === 'openai'
        ? rawModel
        : activeMode === 'transformers'
            ? (rawModel || DEFAULT_TRANSFORMERS_MODEL)
            : '';
    let fallbackReason = null;
    const safeTimeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
        ? Math.floor(Number(requestTimeoutMs))
        : 30000;
    const safeBatchSize = Number.isFinite(Number(maxOpenAiBatchSize)) && Number(maxOpenAiBatchSize) >= 1
        ? Math.floor(Number(maxOpenAiBatchSize))
        : 64;

    async function embedBatchTransformers(texts, priority = 'high') {
        const resolvedCache = resolveTransformersCacheDir(cacheDir);
        const roots = buildTransformersRoots(hostDirs);
        return submitWorkerEmbedBatch({
            model: effectiveModel,
            cacheDir: resolvedCache,
            localFilesOnly: Boolean(localFilesOnly),
            roots,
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
                allEmbeddings.push(l2Normalize(vec));
            }
        }
        return allEmbeddings;
    }

    return {
        get id() {
            if (activeMode === 'lexical') return 'lexical:none';
            if (activeMode === 'openai') {
                return `openai:${normalizeOpenAiBaseUrl(apiBaseUrl)}:${effectiveModel || 'default'}`;
            }
            return `transformers:${effectiveModel}`;
        },
        get mode() {
            return activeMode;
        },
        get fallbackReason() {
            return fallbackReason;
        },
        async embedText(text, opts = {}) {
            if (activeMode === 'lexical') return null;
            const priority = opts?.priority === 'low' ? 'low' : 'high';
            try {
                let vec = null;
                if (activeMode === 'openai') {
                    const [first] = await embedBatchOpenAi([String(text ?? '')]);
                    vec = first ?? null;
                } else {
                    const [first] = await embedBatchTransformers([String(text ?? '')], priority);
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
            try {
                let out;
                if (activeMode === 'openai') {
                    out = await embedBatchOpenAi(texts.map(t => String(t ?? '')));
                } else {
                    out = await embedBatchTransformers(texts.map(t => String(t ?? '')), priority);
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

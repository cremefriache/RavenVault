/**
 * Isolated CPU WASM ONNX Worker Thread for `core/embedder.mjs` (`transformers` mode).
 *
 * Holds its own `extractorCache` and `pendingExtractorInits` completely isolated from
 * SillyTavern's shared `src/transformers.js` `getPipeline()` slot, and services a
 * 2-tier priority queue (`high` preempts `low` batches via `setImmediate` yields).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort } from 'node:worker_threads';

const extractorCache = new Map();
const pendingExtractorInits = new Map();

const highQueue = [];
const lowQueue = [];
let processing = false;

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

async function resolveTransformersExtractor({
    model,
    cacheDir,
    localFilesOnly = false,
    roots = [],
} = {}) {
    if (!model) {
        throw new Error('Missing model identifier for transformers embedder.');
    }
    if (!cacheDir) {
        throw new Error('Missing cacheDir for transformers embedder.');
    }
    const cacheKey = `${model}::${cacheDir}::${localFilesOnly ? 'local' : 'net'}`;

    if (extractorCache.has(cacheKey)) {
        return extractorCache.get(cacheKey);
    }
    if (pendingExtractorInits.has(cacheKey)) {
        return pendingExtractorInits.get(cacheKey);
    }

    // Isolated from SillyTavern's `src/transformers.js` shared `tasks['feature-extraction'].pipeline` slot
    // so Stock Vectors loading Jina never disposes our ONNX session (`invalid session id`) or vice versa.
    const initPromise = (async () => {
        for (const root of roots) {
            if (!root) continue;
            const pkgEntry = path.join(root, 'node_modules', 'sillytavern-transformers', 'src', 'transformers.js');
            const distDir = path.join(root, 'node_modules', 'sillytavern-transformers', 'dist') + path.sep;
            if (!existsSync(pkgEntry)) continue;

            const fetchPatchPath = path.join(root, 'src', 'fetch-patch.js');
            if (existsSync(fetchPatchPath)) {
                await import(pathToFileURL(fetchPatchPath).href).catch(() => {});
            }

            const { pipeline, env } = await import(pathToFileURL(pkgEntry).href);
            env.backends.onnx.wasm.numThreads = 1;
            env.backends.onnx.wasm.wasmPaths = distDir;

            const extractor = await pipeline('feature-extraction', model, {
                cache_dir: cacheDir,
                quantized: true,
                local_files_only: Boolean(localFilesOnly),
            });
            extractorCache.set(cacheKey, extractor);
            return extractor;
        }

        throw new Error('Cannot locate sillytavern-transformers in SillyTavern checkout.');
    })();

    pendingExtractorInits.set(cacheKey, initPromise);
    try {
        return await initPromise;
    } finally {
        pendingExtractorInits.delete(cacheKey);
    }
}

async function drainHighQueue() {
    while (highQueue.length > 0) {
        const highTask = highQueue.shift();
        await runTask(highTask);
    }
}

async function runTask(task) {
    try {
        if (task.op !== 'embedBatch') {
            throw new Error(`Unsupported worker operation: ${String(task.op)}`);
        }
        const texts = Array.isArray(task.texts) ? task.texts : [];
        const extractor = await resolveTransformersExtractor({
            model: task.model,
            cacheDir: task.cacheDir,
            localFilesOnly: Boolean(task.localFilesOnly),
            roots: Array.isArray(task.roots) ? task.roots : [],
        });

        if (task.priority === 'low' && highQueue.length > 0) {
            await drainHighQueue();
        }

        const embeddings = [];
        const transfers = [];
        for (let i = 0; i < texts.length; i++) {
            if (task.priority === 'low' && i > 0) {
                await new Promise(resolve => setImmediate(resolve));
                if (highQueue.length > 0) {
                    await drainHighQueue();
                }
            }
            const res = await extractor(String(texts[i] ?? ''), { pooling: 'mean', normalize: true });
            const vec = l2Normalize(res.data);
            embeddings.push(vec);
            transfers.push(vec.buffer);
        }

        parentPort?.postMessage({ id: task.id, ok: true, embeddings }, transfers);
    } catch (error) {
        parentPort?.postMessage({
            id: task.id,
            ok: false,
            error: error?.message || String(error),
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
        }
        void processLoop();
    });
}

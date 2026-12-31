/**
 * Isolated Kestrel WASM Embedding Worker Thread Bridge for `core/embedder.mjs` (Node.js default runtime; filename retained for compatibility).
 *
 * Aliased to `tools/nimo-build/adapters/transformers-worker.nimo.mjs` during NimoFramework CJS
 * builds so `server.cjs` never emits a `require('node:worker_threads')` call.
 */
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

export const DEFAULT_SHARED_CACHE_DIR = path.join(os.tmpdir(), 'ravenvault-transformers-cache');
export const DEFAULT_WORKER_IDLE_TTL_MS = 300_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_COMPILED_WASM_MODULES = 2;

let workerState = null;
let nextRpcId = 1;
let pendingTermination = null;
let explicitDisposeEpoch = 0;
const compiledWasmModules = new Map();

const SAFE_MODEL_PHASES = new Set(['idle', 'downloading', 'verifying', 'loading', 'error']);
const SAFE_MODEL_FILENAME_RE = /^(?:embeddinggemma-2|gemma-embedding2|harrier-oss-v1-270m|harrier-270m|granite-embedding-97m-multilingual-r2|granite-embedding-97m|mock-spike)(?:-[A-Za-z0-9._-]+)?\.gguf$/;

function createIdleModelStatus() {
    return {
        active: false,
        phase: 'idle',
        filename: '',
        downloadedBytes: 0,
        totalBytes: null,
        updatedAt: null,
        error: '',
    };
}

let modelStatus = createIdleModelStatus();
let lastModelStatusSeq = 0;

function resetModelStatus() {
    modelStatus = createIdleModelStatus();
    lastModelStatusSeq = 0;
}

function sanitizeIncomingModelStatus(msg) {
    const rawPhase = String(msg?.phase ?? 'idle');
    const phase = SAFE_MODEL_PHASES.has(rawPhase) ? rawPhase : 'idle';
    const rawFilename = String(msg?.filename ?? '').trim();
    const filename = SAFE_MODEL_FILENAME_RE.test(rawFilename) ? rawFilename : '';
    const rawDownloaded = Number(msg?.downloadedBytes ?? 0);
    const downloadedBytes = Number.isFinite(rawDownloaded) && rawDownloaded >= 0
        ? Math.floor(rawDownloaded)
        : 0;
    const rawTotal = msg?.totalBytes;
    const totalBytes = (
        rawTotal !== null
        && rawTotal !== undefined
        && Number.isFinite(Number(rawTotal))
        && Number(rawTotal) > 0
    )
        ? Math.floor(Number(rawTotal))
        : null;
    const active = Boolean(msg?.active) && phase !== 'idle' && phase !== 'error';
    const error = phase === 'error'
        ? String(msg?.error ?? '').slice(0, 120)
        : '';
    return {
        active,
        phase,
        filename,
        downloadedBytes,
        totalBytes,
        updatedAt: Date.now(),
        error,
    };
}

export function getEmbedderModelStatus() {
    return { ...modelStatus };
}

const ALWAYS_VALUE_STRIPPED_FLAGS = new Set([
    '--input-type',
    '-e',
    '--eval',
    '-p',
    '--print',
]);

const VALUE_STRIPPED_FLAG_RE = /^(?:--max-(?:old|semi)-space-size|--inspect-(?:port|publish-uid)|--debug-port|--(?:cpu|heap)-prof-(?:dir|name|interval)|--watch-(?:path|kill-signal)|--test-(?:name-pattern|skip-pattern|reporter|reporter-destination|concurrency|shard|timeout|rerun-failures|coverage-(?:branches|functions|lines|include|exclude))|--trace-event-(?:categories|file-pattern)|--wasm-(?:max-mem-pages|max-table-size|num-compilation-tasks))$/;

const EXACT_STRIPPED_FLAGS = new Set([
    ...ALWAYS_VALUE_STRIPPED_FLAGS,
    '--expose-gc',
    '--no-expose-gc',
    '--no-wasm-tier-up',
    '--check',
    '-c',
    '--watch',
    '--test',
    '--cpu-prof',
    '--heap-prof',
    '--inspect',
    '--inspect-brk',
    '--inspect-wait',
    '--debug',
    '--debug-brk',
    '--max-old-space-size',
    '--max-semi-space-size',
]);

const PREFIX_STRIPPED_FLAGS = [
    '--trace-',
    '--inspect',
    '--debug',
    '--cpu-prof',
    '--heap-prof',
    '--watch',
    '--test',
    '--wasm-',
    '--no-wasm-',
];

export function resolveWorkerIdleTtlMs(rawValue = process.env.RAVENVAULT_EMBEDDER_IDLE_TTL_MS) {
    if (rawValue === undefined || rawValue === null) {
        return DEFAULT_WORKER_IDLE_TTL_MS;
    }
    const trimmed = String(rawValue).trim();
    if (!trimmed) {
        return DEFAULT_WORKER_IDLE_TTL_MS;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_WORKER_IDLE_TTL_MS;
    }
    if (parsed <= 0) {
        return 0;
    }
    return Math.min(MAX_TIMEOUT_MS, Math.max(50, Math.floor(parsed)));
}

function cacheCompiledWasmModule(cacheKey, mod) {
    if (typeof cacheKey !== 'string' || cacheKey.length === 0) return;
    if (!(mod instanceof WebAssembly.Module)) return;
    if (compiledWasmModules.has(cacheKey)) {
        compiledWasmModules.delete(cacheKey);
    } else if (compiledWasmModules.size >= MAX_COMPILED_WASM_MODULES) {
        const oldestKey = compiledWasmModules.keys().next().value;
        if (oldestKey !== undefined) {
            compiledWasmModules.delete(oldestKey);
        }
    }
    compiledWasmModules.set(cacheKey, mod);
}

export function resolveTransformersCacheDir(cacheDir = null) {
    return cacheDir
        || (globalThis.DATA_ROOT ? path.join(globalThis.DATA_ROOT, '_cache') : DEFAULT_SHARED_CACHE_DIR);
}

export function buildTransformersRoots(hostDirs = []) {
    return [
        process.cwd(),
        ...(Array.isArray(hostDirs) ? hostDirs : []),
        process.env.SILLYTAVERN_DIR || '',
    ].filter(Boolean);
}

function clearIdleTimer(state) {
    if (state && state.idleTimer !== null) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
    }
}

function isWorkerQuiescent(state) {
    return Boolean(
        state
        && workerState === state
        && !state.closed
        && !state.disposing
        && state.pendingRpcs.size === 0
        && state.highQueue.length === 0
        && state.lowQueue.length === 0
        && !state.inFlightLow
    );
}

function startWorkerTermination(state) {
    const prev = pendingTermination;
    const termPromise = (async () => {
        if (prev) {
            await prev.catch(() => {});
        }
        try {
            await state.worker.terminate();
        } catch {
            // Ignore termination errors if worker already exited.
        }
    })();
    pendingTermination = termPromise;
    termPromise.finally(() => {
        if (pendingTermination === termPromise) {
            pendingTermination = null;
        }
    });
    return termPromise;
}

function evictIdleWorker(targetState) {
    clearIdleTimer(targetState);
    if (!isWorkerQuiescent(targetState)) {
        return;
    }
    workerState = null;
    targetState.disposing = true;
    targetState.closed = true;
    resetModelStatus();
    resetPreemptSignal(targetState);
    startWorkerTermination(targetState);
}

function maybeScheduleIdleEviction(state) {
    if (!isWorkerQuiescent(state)) return;
    try {
        state.worker.unref();
    } catch {
        // Worker may already be exiting.
    }
    clearIdleTimer(state);
    const ttlMs = resolveWorkerIdleTtlMs();
    if (ttlMs > 0) {
        state.idleTimer = setTimeout(() => {
            state.idleTimer = null;
            evictIdleWorker(state);
        }, ttlMs);
        state.idleTimer.unref?.();
    }
}

function resetPreemptSignal(state) {
    state.pendingHighCount = 0;
    if (state.preemptI32) {
        Atomics.store(state.preemptI32, 0, 0);
        Atomics.notify(state.preemptI32, 0);
    }
}

function decrementPendingHigh(state) {
    if (state.pendingHighCount > 0) {
        state.pendingHighCount -= 1;
    }
    if (state.pendingHighCount === 0 && state.highQueue.length === 0 && state.preemptI32) {
        Atomics.store(state.preemptI32, 0, 0);
        Atomics.notify(state.preemptI32, 0);
    }
}

function failWorkerState(state, error) {
    if (!state || state.closed) return;
    state.closed = true;
    clearIdleTimer(state);
    if (workerState === state) {
        workerState = null;
        resetModelStatus();
    }
    state.highQueue.length = 0;
    state.lowQueue.length = 0;
    state.inFlightLow = false;
    resetPreemptSignal(state);
    const pending = [...state.pendingRpcs.values()];
    state.pendingRpcs.clear();
    if (!state.disposing) {
        try {
            state.worker.unref();
        } catch {
            // Worker may already be exiting.
        }
    }
    for (const entry of pending) {
        entry.reject(error);
    }
}

function pumpWorkerQueues(state) {
    if (!state || state.closed || state.disposing) return;
    while (state.highQueue.length > 0) {
        const entry = state.highQueue.shift();
        try {
            state.worker.postMessage(entry.payload);
        } catch (err) {
            state.pendingRpcs.delete(entry.id);
            decrementPendingHigh(state);
            maybeScheduleIdleEviction(state);
            entry.reject(err);
        }
    }
    if (!state.inFlightLow && state.lowQueue.length > 0) {
        const entry = state.lowQueue.shift();
        state.inFlightLow = true;
        try {
            state.worker.postMessage(entry.payload);
        } catch (err) {
            state.inFlightLow = false;
            state.pendingRpcs.delete(entry.id);
            entry.reject(err);
            pumpWorkerQueues(state);
            maybeScheduleIdleEviction(state);
        }
    }
}

function isStrippedWorkerFlag(flagName) {
    if (EXACT_STRIPPED_FLAGS.has(flagName)) return true;
    for (const prefix of PREFIX_STRIPPED_FLAGS) {
        if (flagName.startsWith(prefix)) return true;
    }
    return false;
}

export function sanitizeWorkerExecArgv(argv = process.execArgv) {
    if (!Array.isArray(argv) || argv.length === 0) return [];
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i] ?? '');
        const eqIdx = arg.indexOf('=');
        const flagName = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).replace(/_/g, '-');
        if (isStrippedWorkerFlag(flagName)) {
            if (eqIdx < 0) {
                if (ALWAYS_VALUE_STRIPPED_FLAGS.has(flagName)) {
                    i += 1;
                } else if (
                    VALUE_STRIPPED_FLAG_RE.test(flagName)
                    && i + 1 < argv.length
                    && !String(argv[i + 1] ?? '').startsWith('-')
                ) {
                    i += 1;
                }
            }
            continue;
        }
        out.push(arg);
    }
    return out;
}

const WORKER_STDOUT_TO_STDERR_PRELOAD_URL = `data:text/javascript;base64,${Buffer.from(
    'process.stdout.write = process.stderr.write.bind(process.stderr);',
    'utf8',
).toString('base64')}`;

export function redirectWorkerStdoutToStderr(worker) {
    const out = worker?.stdout;
    if (!out) return;
    out.on('error', () => {});
    // Forward any chunks pushed onto worker.stdout via public stream.Readable.push without
    // starting flowing _read() mode (which in Node's ReadableWorkerStdio permanently refs
    // the internal stdio MessagePort and prevents worker.unref() from allowing CLI exit).
    if (typeof out.push === 'function') {
        const origPush = out.push.bind(out);
        out.push = (chunk, encoding) => {
            if (chunk !== null && chunk !== undefined) {
                try {
                    const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
                    process.stderr.write(buf);
                } catch {
                    // Ignore broken host stderr pipe errors.
                }
                return true;
            }
            return origPush(null);
        };
    }
}

function ensureEmbedderWorker() {
    if (workerState && !workerState.closed && !workerState.disposing) {
        return workerState;
    }
    const preemptBuffer = new SharedArrayBuffer(4);
    const preemptI32 = new Int32Array(preemptBuffer);
    const worker = new Worker(new URL('./embedder-worker.mjs', import.meta.url), {
        execArgv: [...sanitizeWorkerExecArgv(), '--import', WORKER_STDOUT_TO_STDERR_PRELOAD_URL],
        stdout: true,
        workerData: { preemptBuffer, wasmModules: [...compiledWasmModules.entries()] },
    });
    redirectWorkerStdoutToStderr(worker);
    worker.unref();

    const state = {
        worker,
        preemptBuffer,
        preemptI32,
        pendingHighCount: 0,
        pendingRpcs: new Map(),
        highQueue: [],
        lowQueue: [],
        inFlightLow: false,
        idleTimer: null,
        disposing: false,
        closed: false,
    };

    worker.on('message', msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.op === 'cacheWasmModule') {
            if (
                workerState === state
                && !state.disposing
                && !state.closed
                && typeof msg.cacheKey === 'string'
                && msg.cacheKey.length > 0
                && msg.module instanceof WebAssembly.Module
            ) {
                cacheCompiledWasmModule(msg.cacheKey, msg.module);
            }
            return;
        }
        if (msg.op === 'modelStatus') {
            if (workerState === state && !state.disposing && !state.closed) {
                const seq = Number(msg.seq ?? 0);
                if (!Number.isFinite(seq) || seq <= 0 || seq >= lastModelStatusSeq) {
                    if (Number.isFinite(seq) && seq > 0) lastModelStatusSeq = seq;
                    modelStatus = sanitizeIncomingModelStatus(msg);
                }
            }
            return;
        }
        const entry = state.pendingRpcs.get(msg.id);
        if (!entry) return;
        state.pendingRpcs.delete(msg.id);
        if (entry.priority === 'low') {
            state.inFlightLow = false;
        } else {
            decrementPendingHigh(state);
        }
        if (!state.disposing && !state.closed) {
            pumpWorkerQueues(state);
            maybeScheduleIdleEviction(state);
        }
        if (msg.ok) {
            const vecs = Array.isArray(msg.embeddings)
                ? msg.embeddings.map(v => (v == null ? null : (v instanceof Float32Array ? v : new Float32Array(v))))
                : [];
            entry.resolve(vecs);
        } else {
            const err = new Error(msg.error || 'Embedder worker request failed.');
            if (msg.statusCode) err.statusCode = msg.statusCode;
            entry.reject(err);
        }
    });

    worker.on('error', err => {
        failWorkerState(state, err instanceof Error ? err : new Error(String(err)));
    });

    worker.on('messageerror', err => {
        failWorkerState(state, err instanceof Error ? err : new Error(String(err)));
    });

    worker.on('exit', code => {
        if (state.disposing) return;
        failWorkerState(state, new Error(`Embedder worker exited unexpectedly (code ${code}).`));
    });

    workerState = state;
    return state;
}

function submitWorkerEmbedBatchSync(payload, priority = 'high') {
    const state = ensureEmbedderWorker();
    clearIdleTimer(state);
    const id = nextRpcId++;
    const normalizedPriority = priority === 'low' ? 'low' : 'high';
    return new Promise((resolve, reject) => {
        const entry = {
            id,
            priority: normalizedPriority,
            payload: {
                ...payload,
                id,
                op: 'embedBatch',
                priority: normalizedPriority,
            },
            resolve,
            reject,
        };
        const prevSize = state.pendingRpcs.size;
        state.pendingRpcs.set(id, entry);
        if (prevSize === 0) {
            try {
                state.worker.ref();
            } catch {}
        }
        if (normalizedPriority === 'low') {
            state.lowQueue.push(entry);
        } else {
            state.pendingHighCount += 1;
            state.highQueue.push(entry);
            Atomics.store(state.preemptI32, 0, 1);
        }
        pumpWorkerQueues(state);
    });
}

export function submitWorkerEmbedBatch(payload, priority = 'high') {
    if (pendingTermination === null) {
        return submitWorkerEmbedBatchSync(payload, priority);
    }
    const myDisposeEpoch = explicitDisposeEpoch;
    return (async () => {
        while (pendingTermination !== null) {
            await pendingTermination;
        }
        if (explicitDisposeEpoch !== myDisposeEpoch) {
            throw new Error('Embedder worker disposed.');
        }
        return submitWorkerEmbedBatchSync(payload, priority);
    })();
}

export async function disposeEmbedderWorker() {
    explicitDisposeEpoch += 1;
    compiledWasmModules.clear();
    resetModelStatus();
    const state = workerState;
    if (state) {
        clearIdleTimer(state);
        workerState = null;
        state.disposing = true;
        failWorkerState(state, new Error('Embedder worker disposed.'));
        startWorkerTermination(state);
    }
    while (pendingTermination !== null) {
        await pendingTermination;
    }
}

export function getEmbedderWorkerLifecycleSnapshot() {
    return {
        hasLiveWorker: Boolean(workerState && !workerState.closed && !workerState.disposing),
        workerThreadId: workerState?.worker?.threadId ?? null,
        hasIdleTimer: Boolean(workerState?.idleTimer),
        hasPendingTermination: pendingTermination !== null,
        cachedWasmModuleCount: compiledWasmModules.size,
        explicitDisposeEpoch,
    };
}

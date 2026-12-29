/**
 * Isolated CPU WASM ONNX Worker Thread Bridge for `core/embedder.mjs` (Node.js default runtime).
 *
 * Aliased to `tools/nimo-build/adapters/transformers-worker.nimo.mjs` during NimoFramework CJS
 * builds so `server.cjs` never emits a `require('node:worker_threads')` call.
 */
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

export const DEFAULT_SHARED_CACHE_DIR = path.join(os.tmpdir(), 'ravenvault-transformers-cache');

let workerState = null;
let nextRpcId = 1;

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

function failWorkerState(state, error) {
    if (!state || state.closed) return;
    state.closed = true;
    if (workerState === state) {
        workerState = null;
    }
    state.highQueue.length = 0;
    state.lowQueue.length = 0;
    state.inFlightLow = false;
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
            if (state.pendingRpcs.size === 0 && !state.disposing) {
                try {
                    state.worker.unref();
                } catch {}
            }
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
            if (state.pendingRpcs.size === 0 && !state.disposing) {
                try {
                    state.worker.unref();
                } catch {}
            }
            entry.reject(err);
            pumpWorkerQueues(state);
        }
    }
}

function sanitizeWorkerExecArgv(argv = process.execArgv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i] ?? '');
        if (arg === '--input-type' || arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
            i += 1;
            continue;
        }
        if (arg.startsWith('--input-type=') || arg.startsWith('--eval=') || arg.startsWith('--print=')) {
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
    const worker = new Worker(new URL('./embedder-worker.mjs', import.meta.url), {
        execArgv: [...sanitizeWorkerExecArgv(), '--import', WORKER_STDOUT_TO_STDERR_PRELOAD_URL],
        stdout: true,
    });
    redirectWorkerStdoutToStderr(worker);
    worker.unref();

    const state = {
        worker,
        pendingRpcs: new Map(),
        highQueue: [],
        lowQueue: [],
        inFlightLow: false,
        disposing: false,
        closed: false,
    };

    worker.on('message', msg => {
        if (!msg || typeof msg !== 'object') return;
        const entry = state.pendingRpcs.get(msg.id);
        if (!entry) return;
        state.pendingRpcs.delete(msg.id);
        if (entry.priority === 'low') {
            state.inFlightLow = false;
        }
        if (state.pendingRpcs.size === 0 && !state.disposing && !state.closed) {
            try {
                state.worker.unref();
            } catch {}
        }
        if (!state.disposing && !state.closed) {
            pumpWorkerQueues(state);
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

export function submitWorkerEmbedBatch(payload, priority = 'high') {
    const state = ensureEmbedderWorker();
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
            state.highQueue.push(entry);
        }
        pumpWorkerQueues(state);
    });
}

export async function disposeEmbedderWorker() {
    const state = workerState;
    if (!state) return;
    workerState = null;
    state.disposing = true;
    failWorkerState(state, new Error('Embedder worker disposed.'));
    try {
        await state.worker.terminate();
    } catch {
        // Ignore termination errors if worker already exited.
    }
}

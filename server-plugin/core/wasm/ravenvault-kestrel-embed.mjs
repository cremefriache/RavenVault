/**
 * Zero-Dependency Node `v22.5+` ESM Wrapper for **Kestrel** — RavenVault's `llama.cpp` (`ggml`)
 * `wasm32-simd` + Shared-Memory `-pthread` Multi-Sequence Embeddings Engine.
 *
 * Key runtime invariants (`docs/SPIKE_KESTREL_WASM_EMBEDDINGS.md` Track 1 + Wave 2):
 *   1. Each `createKestrelWasmEmbedder()` (and backward-compatible aliases
 *      `createGgmlWasmEmbedder()` / `createGgmlEmbedder()`) call instantiates
 *      its own modularized WASM instance (`-sMODULARIZE=1`) with an isolated virtual
 *      `FS`, mounting `path.dirname(modelPath)` via Emscripten `NODEFS` at a unique
 *      mount point and loading with `LLAMA_LOAD_MODE_NONE` — zero full-file `MEMFS`
 *      duplicate buffer copy and zero multi-session `EBUSY` clashes.
 *   2. Supports configurable shared-memory threads (`nThreads = 0` auto -> polite
 *      `Math.min(4, Math.max(1, Math.floor(os.availableParallelism() / 2)))`, or
 *      explicit `1..8`). When `nThreads === 1`, spawns zero pthread Workers; when
 *      `nThreads > 1`, `.unref()`s all Emscripten pthread Workers when idle so a
 *      standalone Node CLI script exits cleanly without requiring `dispose()`.
 *   3. `embedBatch(texts, opts)` packs up to `maxBatchSeqs` sequences (`<= nCtx` total
 *      tokens per pass, auto-chunking larger batches) into a single native multi-sequence
 *      `GEMM` `rv_ggml_embed_batch` call, returning an array of standalone detached
 *      `Float32Array` buffers safe for Worker `postMessage(..., transfers)` lists.
 *   4. Matryoshka (`mrlDim`: `768 / 512 / 256 / 128`) slicing happens inside WASM
 *      strictly BEFORE FP64-accumulated -> FP32 L2-normalization.
 */
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const encoder = new TextEncoder();

export const ERR_GGML_ABORTED = 'ERR_GGML_ABORTED';
const RV_WASM_ERR_ABORTED = -9;

const POOLING_NAME_TO_CODE = new Map([
    ['unspecified', 0],
    ['default', 0],
    ['mean', 1],
    ['cls', 2],
    ['last', 3],
    ['none', 4],
]);

const POOLING_CODE_TO_NAME = new Map([
    [-1, 'unspecified'],
    [0, 'none'],
    [1, 'mean'],
    [2, 'cls'],
    [3, 'last'],
    [4, 'rank'],
]);

let sessionCounter = 0;

function normalizePoolingOption(pooling) {
    const key = String(pooling ?? 'mean').trim().toLowerCase();
    if (!POOLING_NAME_TO_CODE.has(key)) {
        throw new Error(`Unsupported ggml pooling mode '${String(pooling)}' (expected 'mean' | 'cls' | 'last' | 'none').`);
    }
    return { name: key, code: POOLING_NAME_TO_CODE.get(key) };
}

function clampPositiveInt(value, fallback, minVal, maxVal) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    return Math.max(minVal, Math.min(maxVal, Math.trunc(num)));
}

function validateAbortSignal(sig) {
    if (sig === null || sig === undefined) return null;
    if (!(sig instanceof Int32Array) || sig.length < 1) {
        throw new TypeError('abortSignal must be an Int32Array with length >= 1.');
    }
    return sig;
}

function createGgmlAbortedError(message = 'ggml WASM embedding aborted by preemption signal.') {
    const err = new Error(message);
    err.name = 'AbortError';
    err.code = ERR_GGML_ABORTED;
    err.aborted = true;
    return err;
}

export function resolveDefaultGgmlThreads() {
    const avail = typeof os.availableParallelism === 'function'
        ? os.availableParallelism()
        : (os.cpus()?.length || 2);
    return Math.min(4, Math.max(1, Math.floor(avail / 2)));
}

const ALWAYS_VALUE_WORKER_EXEC_FLAGS = new Set(['--input-type', '-e', '--eval', '-p', '--print']);
const UNSAFE_WORKER_EXEC_FLAG_RE = /^(?:--input-type|--eval|--print|--(?:no-)?expose-gc|--max-(?:old|semi)-space-size|--trace-.+|--inspect(?:$|-.+)|--debug(?:$|-.+)|--(?:cpu|heap)-prof(?:$|-.+)|--watch(?:$|-.+)|--test(?:$|-.+)|--(?:no-)?wasm-.+|--check|-c)$/;
const VALUE_WORKER_EXEC_FLAG_RE = /^(?:--max-(?:old|semi)-space-size|--inspect-(?:port|publish-uid)|--debug-port|--(?:cpu|heap)-prof-(?:dir|name|interval)|--watch-(?:path|kill-signal)|--test-(?:name-pattern|skip-pattern|reporter|reporter-destination|concurrency|shard|timeout|rerun-failures|coverage-(?:branches|functions|lines|include|exclude))|--trace-event-(?:categories|file-pattern)|--wasm-(?:max-mem-pages|max-table-size|num-compilation-tasks))$/;

function sanitizeWorkerExecArgv(argv = process.execArgv) {
    if (!Array.isArray(argv) || argv.length === 0) return [];
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i] ?? '');
        const eqIdx = arg.indexOf('=');
        const flagName = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).replace(/_/g, '-');
        if (eqIdx < 0 && ALWAYS_VALUE_WORKER_EXEC_FLAGS.has(flagName)) {
            i += 1;
            continue;
        }
        if (UNSAFE_WORKER_EXEC_FLAG_RE.test(flagName)) {
            if (eqIdx < 0 && VALUE_WORKER_EXEC_FLAG_RE.test(flagName) && i + 1 < argv.length && !String(argv[i + 1] ?? '').startsWith('-')) {
                i += 1;
            }
            continue;
        }
        out.push(arg);
    }
    return out;
}

function ensureSafePthreadExecArgv() {
    if (!Array.isArray(process.execArgv) || process.execArgv.length === 0) return;
    const sanitized = sanitizeWorkerExecArgv(process.execArgv);
    if (sanitized.length !== process.execArgv.length) {
        process.execArgv = sanitized;
    }
}

function unrefEmscriptenPthreads(wasm) {
    const pt = wasm?.PThread;
    if (!pt) return;
    if (Array.isArray(pt.unusedWorkers)) {
        for (const w of pt.unusedWorkers) {
            try { w?.unref?.(); } catch {}
        }
    }
    if (Array.isArray(pt.runningWorkers)) {
        for (const w of pt.runningWorkers) {
            try { w?.unref?.(); } catch {}
        }
    }
    if (pt.pthreads && typeof pt.pthreads === 'object') {
        for (const w of Object.values(pt.pthreads)) {
            try { w?.unref?.(); } catch {}
        }
    }
}

/**
 * Loads a GGUF embedding model inside an isolated `wasm32-simd` (+ optional `-pthread`)
 * `llama.cpp` instance mounted via Emscripten `NODEFS`.
 *
 * @param {object} options
 * @param {string} options.modelPath - Absolute or resolvable host path to `.gguf` file.
 * @param {string} [options.wasmBinaryPath] - Optional override path to `ravenvault-kestrel-core.wasm` (alias `wasmPath`).
 * @param {string} [options.wasmPath] - Alias for `wasmBinaryPath`.
 * @param {WebAssembly.Module|null} [options.wasmModule] - Optional precompiled `WebAssembly.Module` shared across worker sessions (skips disk read and recompilation).
 * @param {string} [options.coreModulePath] - Optional override path to Emscripten `ravenvault-kestrel-core.mjs`.
 * @param {number} [options.nCtx=2048] - Bounded context cap (`16..32768`, typically `1024` or `2048`).
 * @param {'mean'|'cls'|'last'|'none'|'unspecified'} [options.pooling='mean'] - Pooling strategy.
 * @param {number} [options.mrlDim=0] - Optional default Matryoshka dimension (`0` keeps full `nEmbd`).
 * @param {boolean} [options.normalize=true] - FP32 L2-normalize after optional `mrlDim` slice.
 * @param {number} [options.nThreads=0] - Thread count (`0`/omitted = polite auto `1..4`; explicit `1..8`).
 * @param {number} [options.maxBatchSeqs=8] - Max sequences packed into a single multi-sequence GEMM pass (`1..64`).
 * @param {Int32Array|null} [options.abortSignal=null] - Optional default `SharedArrayBuffer`-backed `Int32Array` preemption flag for `embedBatch`.
 */
export async function createKestrelWasmEmbedder(options = {}) {
    const rawModelPath = String(options?.modelPath ?? '').trim();
    if (!rawModelPath) {
        throw new Error('createKestrelWasmEmbedder requires a non-empty modelPath.');
    }
    if (rawModelPath.includes('\0')) {
        throw new Error('Invalid null byte in modelPath.');
    }

    const resolvedModelPath = path.resolve(rawModelPath);
    if (!existsSync(resolvedModelPath)) {
        throw new Error(`GGUF model file does not exist: ${resolvedModelPath}`);
    }
    const modelStat = statSync(resolvedModelPath);
    if (!modelStat.isFile()) {
        throw new Error(`GGUF modelPath is not a regular file: ${resolvedModelPath}`);
    }

    let providedWasmModule = null;
    if (options?.wasmModule !== undefined && options?.wasmModule !== null) {
        if (!(options.wasmModule instanceof WebAssembly.Module)) {
            throw new TypeError('wasmModule must be a WebAssembly.Module instance.');
        }
        providedWasmModule = options.wasmModule;
    }

    const defaultKestrelCoreMjs = path.join(MODULE_DIR, 'ravenvault-kestrel-core.mjs');
    const fallbackGgmlCoreMjs = path.join(MODULE_DIR, 'ravenvault-ggml-core.mjs');
    const coreModulePath = path.resolve(
        options?.coreModulePath
        || (existsSync(defaultKestrelCoreMjs) ? defaultKestrelCoreMjs : fallbackGgmlCoreMjs),
    );
    const defaultKestrelCoreWasm = path.join(MODULE_DIR, 'ravenvault-kestrel-core.wasm');
    const fallbackGgmlCoreWasm = path.join(MODULE_DIR, 'ravenvault-ggml-core.wasm');
    const wasmBinaryPath = path.resolve(
        options?.wasmBinaryPath
        || options?.wasmPath
        || (existsSync(defaultKestrelCoreWasm) ? defaultKestrelCoreWasm : fallbackGgmlCoreWasm),
    );

    if (!existsSync(coreModulePath)) {
        throw new Error(`Missing Emscripten JS loader: ${coreModulePath}`);
    }
    if (!providedWasmModule && !existsSync(wasmBinaryPath)) {
        throw new Error(`Missing compiled Kestrel WASM binary: ${wasmBinaryPath}`);
    }

    const requestedNCtx = clampPositiveInt(options?.nCtx, 2048, 16, 32768);
    const requestedNThreads = (options?.nThreads !== undefined && Number(options.nThreads) > 0)
        ? clampPositiveInt(options.nThreads, 1, 1, 8)
        : resolveDefaultGgmlThreads();
    const requestedMaxBatchSeqs = clampPositiveInt(options?.maxBatchSeqs, 8, 1, 64);
    const { code: poolingCode } = normalizePoolingOption(options?.pooling ?? 'mean');
    const defaultMrlDim = Number.isFinite(Number(options?.mrlDim)) && Number(options.mrlDim) > 0
        ? Math.trunc(Number(options.mrlDim))
        : 0;
    const defaultNormalize = options?.normalize !== undefined ? Boolean(options.normalize) : true;
    const defaultAbortSignal = validateAbortSignal(options?.abortSignal);

    if (requestedNThreads > 1) {
        ensureSafePthreadExecArgv();
    }

    const { default: createRavenvaultKestrelCore } = await import(pathToFileURL(coreModulePath).href);
    let wasmBinaryBuf = providedWasmModule ? null : await readFile(wasmBinaryPath);

    const moduleConfig = {
        mainScriptUrlOrBlob: coreModulePath,
        pthreadPoolSize: Math.max(0, requestedNThreads - 1),
        noInitialRun: true,
        print: () => {},
        printErr: () => {},
        _rvAbortI32: null,
    };
    if (providedWasmModule) {
        moduleConfig.instantiateWasm = (imports, successCallback) => {
            const instance = new WebAssembly.Instance(providedWasmModule, imports);
            successCallback(instance, providedWasmModule);
            return instance.exports;
        };
    } else {
        moduleConfig.wasmBinary = wasmBinaryBuf;
    }

    let wasm;
    try {
        wasm = await createRavenvaultKestrelCore(moduleConfig);
    } catch (initErr) {
        try {
            moduleConfig.PThread?.terminateAllThreads?.();
        } catch {}
        throw initErr;
    } finally {
        wasmBinaryBuf = null;
        if ('wasmBinary' in moduleConfig) {
            moduleConfig.wasmBinary = null;
            delete moduleConfig.wasmBinary;
        }
    }

    unrefEmscriptenPthreads(wasm);
    wasm._rv_ggml_init(1);

    // Growable SharedArrayBuffer views must always track the live `wasmMemory.buffer` byteLength.
    let cachedU8 = null;
    let cachedI32 = null;
    let cachedF32 = null;

    const getHeapU8 = () => {
        const buf = wasm.wasmMemory?.buffer || wasm.HEAPU8.buffer;
        if (!cachedU8 || cachedU8.buffer !== buf || cachedU8.byteLength !== buf.byteLength) {
            cachedU8 = new Uint8Array(buf);
        }
        return cachedU8;
    };

    const getHeapI32 = () => {
        const buf = wasm.wasmMemory?.buffer || wasm.HEAP32.buffer;
        if (!cachedI32 || cachedI32.buffer !== buf || cachedI32.byteLength !== buf.byteLength) {
            cachedI32 = new Int32Array(buf);
        }
        return cachedI32;
    };

    const getHeapF32 = () => {
        const buf = wasm.wasmMemory?.buffer || wasm.HEAPF32.buffer;
        if (!cachedF32 || cachedF32.buffer !== buf || cachedF32.byteLength !== buf.byteLength) {
            cachedF32 = new Float32Array(buf);
        }
        return cachedF32;
    };

    const sessionId = ++sessionCounter;
    const mountPoint = `/rv_models_${sessionId}`;
    const hostDir = path.dirname(resolvedModelPath);
    const fileName = path.basename(resolvedModelPath);
    const virtualModelPath = `${mountPoint}/${fileName}`;

    let mounted = false;
    let handle = 0;
    let textBufPtr = 0;
    let textBufCap = 0;
    let metaBufPtr = 0;
    let metaBufCapSeqs = 0;
    let outBufPtr = 0;
    let outBufCapFloats = 0;
    let disposed = false;

    const readLastError = fallback => {
        try {
            const errPtr = wasm._rv_ggml_last_error();
            const msg = errPtr ? wasm.UTF8ToString(errPtr).trim() : '';
            return msg || fallback;
        } catch {
            return fallback;
        }
    };

    const allocCString = str => {
        const utf8 = encoder.encode(str);
        const ptr = wasm._malloc(utf8.byteLength + 1);
        if (!ptr) {
            throw new Error('WASM malloc failed while allocating C string.');
        }
        const u8 = getHeapU8();
        u8.set(utf8, ptr);
        u8[ptr + utf8.byteLength] = 0;
        return ptr;
    };

    const ensureTextScratch = neededBytes => {
        const required = Math.max(256, neededBytes + 1);
        if (textBufPtr && textBufCap >= required) {
            return textBufPtr;
        }
        if (textBufPtr) {
            wasm._free(textBufPtr);
            textBufPtr = 0;
            textBufCap = 0;
        }
        const nextCap = Math.max(required, 8192);
        const ptr = wasm._malloc(nextCap);
        if (!ptr) {
            throw new Error(`WASM malloc failed for input UTF-8 buffer (${nextCap} bytes).`);
        }
        textBufPtr = ptr;
        textBufCap = nextCap;
        return textBufPtr;
    };

    const ensureMetaScratch = nSeqs => {
        const requiredSeqs = Math.max(8, nSeqs);
        if (metaBufPtr && metaBufCapSeqs >= requiredSeqs) {
            return metaBufPtr;
        }
        if (metaBufPtr) {
            wasm._free(metaBufPtr);
            metaBufPtr = 0;
            metaBufCapSeqs = 0;
        }
        const bytes = requiredSeqs * 2 * Int32Array.BYTES_PER_ELEMENT;
        const ptr = wasm._malloc(bytes);
        if (!ptr) {
            throw new Error(`WASM malloc failed for batch metadata buffer (${bytes} bytes).`);
        }
        metaBufPtr = ptr;
        metaBufCapSeqs = requiredSeqs;
        return metaBufPtr;
    };

    const ensureOutScratch = neededFloats => {
        if (outBufPtr && outBufCapFloats >= neededFloats) {
            return outBufPtr;
        }
        if (outBufPtr) {
            wasm._free(outBufPtr);
            outBufPtr = 0;
            outBufCapFloats = 0;
        }
        const ptr = wasm._malloc(neededFloats * Float32Array.BYTES_PER_ELEMENT);
        if (!ptr) {
            throw new Error(`WASM malloc failed for output float32 buffer (${neededFloats} floats).`);
        }
        outBufPtr = ptr;
        outBufCapFloats = neededFloats;
        return outBufPtr;
    };

    const cleanupResources = () => {
        if (disposed) return;
        disposed = true;
        if (textBufPtr) {
            try { wasm._free(textBufPtr); } catch {}
            textBufPtr = 0;
            textBufCap = 0;
        }
        if (metaBufPtr) {
            try { wasm._free(metaBufPtr); } catch {}
            metaBufPtr = 0;
            metaBufCapSeqs = 0;
        }
        if (outBufPtr) {
            try { wasm._free(outBufPtr); } catch {}
            outBufPtr = 0;
            outBufCapFloats = 0;
        }
        if (handle) {
            try { wasm._rv_ggml_destroy(handle); } catch {}
            handle = 0;
        }
        if (mounted) {
            try { wasm.FS.unmount(mountPoint); } catch {}
            try { wasm.FS.rmdir(mountPoint); } catch {}
            mounted = false;
        }
        try {
            wasm.PThread?.terminateAllThreads?.();
        } catch {}
    };

    try {
        wasm.FS.mkdir(mountPoint);
        wasm.FS.mount(wasm.NODEFS, { root: hostDir }, mountPoint);
        mounted = true;

        const pathPtr = allocCString(virtualModelPath);
        try {
            handle = typeof wasm._rv_ggml_create_ext === 'function'
                ? wasm._rv_ggml_create_ext(pathPtr, requestedNCtx, poolingCode, requestedNThreads, requestedMaxBatchSeqs)
                : wasm._rv_ggml_create(pathPtr, requestedNCtx, poolingCode);
        } finally {
            wasm._free(pathPtr);
        }

        unrefEmscriptenPthreads(wasm);

        if (!handle) {
            throw new Error(readLastError(`Failed to load GGUF model: ${resolvedModelPath}`));
        }

        const nEmbd = wasm._rv_ggml_n_embd(handle);
        const nEmbdInternal = wasm._rv_ggml_n_embd_internal(handle);
        const activeNCtx = wasm._rv_ggml_n_ctx(handle);
        const activeNThreads = typeof wasm._rv_ggml_n_threads === 'function'
            ? wasm._rv_ggml_n_threads(handle)
            : 1;
        const activeMaxBatchSeqs = typeof wasm._rv_ggml_n_seq_max === 'function'
            ? wasm._rv_ggml_n_seq_max(handle)
            : 1;
        const activePoolingCode = wasm._rv_ggml_pooling_type(handle);
        const activePooling = POOLING_CODE_TO_NAME.get(activePoolingCode) || 'mean';

        if (!(nEmbd > 0)) {
            throw new Error(`Invalid output embedding dimension (${nEmbd}) for ${resolvedModelPath}`);
        }

        ensureOutScratch(nEmbd * Math.max(1, activeMaxBatchSeqs));

        const effectiveOutputDim = (defaultMrlDim > 0 && defaultMrlDim < nEmbd) ? defaultMrlDim : nEmbd;

        function assertAlive() {
            if (disposed || !handle) {
                throw new Error('ggml WASM embedder session has already been disposed.');
            }
        }

        function resolveCallOptions(callOpts, { inheritDefaultAbort = false } = {}) {
            const reqMrl = callOpts?.mrlDim !== undefined
                ? (Number.isFinite(Number(callOpts.mrlDim)) && Number(callOpts.mrlDim) > 0
                    ? Math.trunc(Number(callOpts.mrlDim))
                    : 0)
                : defaultMrlDim;
            const reqNorm = callOpts?.normalize !== undefined
                ? Boolean(callOpts.normalize)
                : defaultNormalize;
            const reqMaxTokens = callOpts?.maxTokens !== undefined
                ? clampPositiveInt(callOpts.maxTokens, activeNCtx, 2, activeNCtx)
                : activeNCtx;
            let reqAbortSignal = null;
            if (!callOpts?.ignoreAbort) {
                if (callOpts?.abortSignal !== undefined) {
                    reqAbortSignal = validateAbortSignal(callOpts.abortSignal);
                } else if (inheritDefaultAbort) {
                    reqAbortSignal = defaultAbortSignal;
                }
            }
            return { reqMrl, reqNorm, reqMaxTokens, reqAbortSignal };
        }

        function runWithOptionalAbort(abortSignal, invokeWasmFn) {
            if (abortSignal !== null) {
                if (Atomics.load(abortSignal, 0) !== 0) {
                    throw createGgmlAbortedError();
                }
                if (typeof wasm._rv_ggml_set_abort_enabled === 'function') {
                    wasm._rvAbortI32 = abortSignal;
                    wasm._rv_ggml_set_abort_enabled(handle, 1);
                    try {
                        return invokeWasmFn();
                    } finally {
                        wasm._rv_ggml_set_abort_enabled(handle, 0);
                        wasm._rvAbortI32 = null;
                    }
                }
            }
            return invokeWasmFn();
        }

        function tokenizeCount(text, { addSpecial = true } = {}) {
            assertAlive();
            const utf8 = encoder.encode(String(text ?? ''));
            const ptr = ensureTextScratch(utf8.byteLength);
            const u8 = getHeapU8();
            u8.set(utf8, ptr);
            u8[ptr + utf8.byteLength] = 0;
            const count = wasm._rv_ggml_tokenize_count(handle, ptr, utf8.byteLength, addSpecial ? 1 : 0);
            if (count < 0) {
                throw new Error(readLastError('llama_tokenize failed inside ggml WASM.'));
            }
            return count;
        }

        function embed(text, callOpts = {}) {
            assertAlive();
            const { reqMrl, reqNorm, reqMaxTokens, reqAbortSignal } = resolveCallOptions(callOpts, {
                inheritDefaultAbort: false,
            });
            if (reqAbortSignal !== null && Atomics.load(reqAbortSignal, 0) !== 0) {
                throw createGgmlAbortedError();
            }

            const utf8 = encoder.encode(String(text ?? ''));
            const ptr = ensureTextScratch(utf8.byteLength);
            const outPtr = ensureOutScratch(nEmbd);
            const u8 = getHeapU8();
            u8.set(utf8, ptr);
            u8[ptr + utf8.byteLength] = 0;

            const writtenDim = runWithOptionalAbort(reqAbortSignal, () => wasm._rv_ggml_embed(
                handle,
                ptr,
                utf8.byteLength,
                reqMaxTokens,
                reqMrl,
                reqNorm ? 1 : 0,
                outPtr,
                outBufCapFloats,
            ));

            unrefEmscriptenPthreads(wasm);

            if (writtenDim === RV_WASM_ERR_ABORTED) {
                throw createGgmlAbortedError();
            }
            if (writtenDim <= 0) {
                throw new Error(readLastError(`ggml WASM embedding failed (code ${writtenDim}).`));
            }

            const out = new Float32Array(writtenDim);
            const heapOffset = outPtr >>> 2;
            out.set(getHeapF32().subarray(heapOffset, heapOffset + writtenDim));
            return out;
        }

        function embedBatch(texts, callOpts = {}) {
            assertAlive();
            if (!Array.isArray(texts)) {
                throw new Error('embedBatch expects an array of strings.');
            }
            const nSeqs = texts.length;
            if (nSeqs === 0) {
                return [];
            }
            const { reqMrl, reqNorm, reqMaxTokens, reqAbortSignal } = resolveCallOptions(callOpts, {
                inheritDefaultAbort: true,
            });
            if (reqAbortSignal !== null && Atomics.load(reqAbortSignal, 0) !== 0) {
                throw createGgmlAbortedError();
            }
            if (nSeqs === 1 || typeof wasm._rv_ggml_embed_batch !== 'function') {
                const subOpts = reqAbortSignal !== null
                    ? { ...callOpts, abortSignal: reqAbortSignal }
                    : callOpts;
                const results = new Array(nSeqs);
                for (let i = 0; i < nSeqs; i++) {
                    results[i] = embed(texts[i], subOpts);
                }
                return results;
            }

            const encoded = new Array(nSeqs);
            let totalBytes = 0;
            for (let i = 0; i < nSeqs; i++) {
                const bytes = encoder.encode(String(texts[i] ?? ''));
                encoded[i] = bytes;
                totalBytes += bytes.byteLength + 1;
            }

            const textPtr = ensureTextScratch(totalBytes);
            const metaPtr = ensureMetaScratch(nSeqs);
            const outPtr = ensureOutScratch(nSeqs * nEmbd);

            const u8 = getHeapU8();
            const i32 = getHeapI32();
            const offsetsBase = metaPtr >>> 2;
            const lengthsBase = offsetsBase + nSeqs;

            let cursor = 0;
            for (let i = 0; i < nSeqs; i++) {
                const bytes = encoded[i];
                u8.set(bytes, textPtr + cursor);
                u8[textPtr + cursor + bytes.byteLength] = 0;
                i32[offsetsBase + i] = cursor;
                i32[lengthsBase + i] = bytes.byteLength;
                cursor += bytes.byteLength + 1;
            }

            const writtenDim = runWithOptionalAbort(reqAbortSignal, () => wasm._rv_ggml_embed_batch(
                handle,
                textPtr,
                metaPtr,
                metaPtr + nSeqs * Int32Array.BYTES_PER_ELEMENT,
                nSeqs,
                reqMaxTokens,
                reqMrl,
                reqNorm ? 1 : 0,
                outPtr,
                outBufCapFloats,
            ));

            unrefEmscriptenPthreads(wasm);

            if (writtenDim === RV_WASM_ERR_ABORTED) {
                throw createGgmlAbortedError();
            }
            if (writtenDim <= 0) {
                throw new Error(readLastError(`ggml WASM batch embedding failed (code ${writtenDim}).`));
            }

            // Copy every sequence into its OWN standalone detached ArrayBuffer so
            // Worker `postMessage(res, embeddings.map(v => v.buffer))` never encounters
            // duplicate SharedArrayBuffer / ArrayBuffer transfer entries.
            const f32 = getHeapF32();
            const baseFloatOffset = outPtr >>> 2;
            const results = new Array(nSeqs);
            for (let i = 0; i < nSeqs; i++) {
                const vec = new Float32Array(writtenDim);
                const rowStart = baseFloatOffset + i * writtenDim;
                vec.set(f32.subarray(rowStart, rowStart + writtenDim));
                results[i] = vec;
            }
            return results;
        }

        return {
            nEmbd,
            nEmbdInternal,
            outputDim: effectiveOutputDim,
            nCtx: activeNCtx,
            nThreads: activeNThreads,
            maxBatchSeqs: activeMaxBatchSeqs,
            pooling: activePooling,
            modelPath: resolvedModelPath,
            wasmBinaryPath,
            embed,
            embedBatch,
            tokenizeCount,
            dispose: cleanupResources,
        };
    } catch (err) {
        cleanupResources();
        throw err;
    }
}

export const createGgmlWasmEmbedder = createKestrelWasmEmbedder;
export const createGgmlEmbedder = createKestrelWasmEmbedder;
export default createKestrelWasmEmbedder;

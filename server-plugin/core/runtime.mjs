/**
 * Runtime Platform Descriptor & Host Helpers (Node.js default runtime).
 *
 * Centralizes host-specific mechanics (admin auth, index/meta/cache roots, atomic writes,
 * outbound HTTP fetch, and AbortController timeouts). Aliased to
 * `tools/nimo-build/adapters/runtime.nimo.mjs` during NimoFramework CJS builds so zero
 * dynamic `import()` or Node-only assumptions leak into `server.cjs`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const RUNTIME_NAME = 'node';

export const UPSTREAM_ERROR_MAX_CHARS = 240;

export const RUNTIME_CAPABILITIES = Object.freeze({
    agentTools: true,
    noteWorkbench: true,
    noteMerge: true,
    pinnedNotes: true,
    relational4NF: true,
    episodicLedger: true,
    episodicExtractor: true,
    memoryConsolidator: true,
    runtime: RUNTIME_NAME,
    localKestrel: true,
    localTransformers: true,
    externalVaultPaths: true,
    fsWatch: true,
});

let cachedStUtilModulePromise = null;

async function isUserAccountsEnabled() {
    if (
        process.env.ST_ENABLE_ACCOUNTS === 'true'
        || process.env.SILLYTAVERN_ENABLEUSERACCOUNTS === 'true'
    ) {
        return true;
    }
    const utilPath = path.join(process.cwd(), 'src', 'util.js');
    if (!existsSync(utilPath)) {
        return false;
    }
    try {
        if (!cachedStUtilModulePromise) {
            cachedStUtilModulePromise = import(pathToFileURL(utilPath).href).catch(() => null);
        }
        const utilMod = await cachedStUtilModulePromise;
        if (typeof utilMod?.getConfigValue === 'function') {
            return Boolean(utilMod.getConfigValue('enableUserAccounts', false, 'boolean'));
        }
    } catch {
        // Standalone test environments may not have SillyTavern config.yaml on disk.
    }
    return false;
}

export async function isAdminAuthorized(req) {
    const accountsEnabled = await isUserAccountsEnabled();
    if (req?.user?.profile !== undefined || accountsEnabled) {
        return Boolean(req?.user?.profile?.admin);
    }
    return true;
}

export function getDefaultHostDirs() {
    return [process.cwd()];
}

export function getIndexRoot(req) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    return path.join(userRoot, 'ravenvault-indexes');
}

export function getMetaRoot(req) {
    return getIndexRoot(req);
}

export function getEpisodicRoot(req) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    return path.join(userRoot, 'ravenvault-episodic');
}

/** @type {Map<string, Promise<void>>} */
const storageMigrationLocks = new Map();
/** @type {Map<string, string>} */
const settledLegacyDirMtimes = new Map();
const MAX_SETTLED_LEGACY_CACHE = 512;
const SQLITE_FILE_GROUP_RE = /^(.+\.sqlite)(?:-(wal|shm|journal))?$/i;

async function withStorageMigrationLock(lockKey, fn) {
    const prev = storageMigrationLocks.get(lockKey) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    storageMigrationLocks.set(lockKey, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (storageMigrationLocks.get(lockKey) === chained) {
            storageMigrationLocks.delete(lockKey);
        }
    }
}

async function lstatOrNull(targetPath) {
    try {
        return await lstat(targetPath);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return null;
        }
        throw err;
    }
}

function recordSettledLegacyDir(cacheKey, st) {
    if (!st) return;
    if (settledLegacyDirMtimes.size >= MAX_SETTLED_LEGACY_CACHE && !settledLegacyDirMtimes.has(cacheKey)) {
        const firstKey = settledLegacyDirMtimes.keys().next().value;
        if (firstKey !== undefined) settledLegacyDirMtimes.delete(firstKey);
    }
    settledLegacyDirMtimes.set(cacheKey, `${st.dev}:${st.ino}:${st.mtimeMs}`);
}

/**
 * Safe, serialized, symlink-refusing one-time auto-migration from a legacy storage directory
 * (`vault-rag-indexes` or `vault-rag-episodic`) into its `ravenvault-*` replacement.
 *
 * Guarantees:
 * - Never creates `targetDir` when `legacyDir` does not exist (read-only routes stay 0-write).
 * - Refuses symlinks and non-directories on both source and destination (`lstat`).
 * - Uses atomic sibling `rename()` when `targetDir` does not yet exist.
 * - When both directories exist, merges regular files (never clobbering newer/equal files in
 *   `targetDir`) and moves SQLite databases together with their `-wal`/`-shm`/`-journal`
 *   sidecars as indivisible bundles only when absent in `targetDir`.
 */
export async function migrateLegacyStorageDir(legacyDir, targetDir) {
    const resolvedLegacy = path.resolve(legacyDir);
    const resolvedTarget = path.resolve(targetDir);
    if (resolvedLegacy === resolvedTarget) {
        return { migrated: false, reason: 'same_path' };
    }
    const cacheKey = `${resolvedLegacy}\0${resolvedTarget}`;

    return withStorageMigrationLock(cacheKey, async () => {
        const legacyStat = await lstatOrNull(resolvedLegacy);
        if (!legacyStat) {
            settledLegacyDirMtimes.delete(cacheKey);
            return { migrated: false, reason: 'no_legacy' };
        }
        if (legacyStat.isSymbolicLink()) {
            return { migrated: false, reason: 'legacy_symlink' };
        }
        if (!legacyStat.isDirectory()) {
            return { migrated: false, reason: 'legacy_not_dir' };
        }

        const sig = `${legacyStat.dev}:${legacyStat.ino}:${legacyStat.mtimeMs}`;
        if (settledLegacyDirMtimes.get(cacheKey) === sig) {
            return { migrated: false, reason: 'already_settled' };
        }

        let targetStat = await lstatOrNull(resolvedTarget);
        if (!targetStat) {
            try {
                await rename(resolvedLegacy, resolvedTarget);
                settledLegacyDirMtimes.delete(cacheKey);
                return { migrated: true, mode: 'rename', movedCount: 1, skippedCount: 0 };
            } catch (err) {
                if (
                    err?.code !== 'EEXIST'
                    && err?.code !== 'ENOTEMPTY'
                    && err?.code !== 'EPERM'
                    && err?.code !== 'EISDIR'
                ) {
                    throw err;
                }
                targetStat = await lstatOrNull(resolvedTarget);
                if (!targetStat) {
                    throw err;
                }
            }
        }

        if (targetStat.isSymbolicLink()) {
            return { migrated: false, reason: 'target_symlink' };
        }
        if (!targetStat.isDirectory()) {
            return { migrated: false, reason: 'target_not_dir' };
        }

        const entryNames = await readdir(resolvedLegacy);
        const regularFiles = [];
        /** @type {Map<string, { main: boolean, sidecars: string[] }>} */
        const sqliteBundles = new Map();
        let movedCount = 0;
        let skippedCount = 0;

        for (const name of entryNames) {
            const srcAbs = path.join(resolvedLegacy, name);
            const st = await lstatOrNull(srcAbs);
            if (!st) continue;
            if (st.isSymbolicLink() || !st.isFile()) {
                skippedCount += 1;
                continue;
            }
            const sqliteMatch = SQLITE_FILE_GROUP_RE.exec(name);
            if (sqliteMatch) {
                const baseName = sqliteMatch[1];
                const sidecarKind = sqliteMatch[2] || '';
                let bundle = sqliteBundles.get(baseName);
                if (!bundle) {
                    bundle = { main: false, sidecars: [] };
                    sqliteBundles.set(baseName, bundle);
                }
                if (sidecarKind) {
                    bundle.sidecars.push(name);
                } else {
                    bundle.main = true;
                }
            } else {
                regularFiles.push({ name, stat: st });
            }
        }

        // 1. Merge non-SQLite regular files (e.g. user-authored `<vaultId>.meta.json`) without clobbering newer files.
        for (const item of regularFiles) {
            const srcAbs = path.join(resolvedLegacy, item.name);
            const dstAbs = path.join(resolvedTarget, item.name);
            const dstStat = await lstatOrNull(dstAbs);
            if (!dstStat) {
                await rename(srcAbs, dstAbs);
                movedCount += 1;
            } else if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
                skippedCount += 1;
            } else if (item.stat.mtimeMs > dstStat.mtimeMs) {
                await rename(srcAbs, dstAbs);
                movedCount += 1;
            } else {
                skippedCount += 1;
            }
        }

        // 2. Move SQLite DBs together with `-wal`/`-shm`/`-journal` sidecars only when completely absent in targetDir.
        for (const [baseName, bundle] of sqliteBundles.entries()) {
            if (!bundle.main) {
                skippedCount += bundle.sidecars.length;
                continue;
            }
            const probeNames = [baseName, `${baseName}-wal`, `${baseName}-shm`, `${baseName}-journal`];
            let targetHasAny = false;
            for (const probeName of probeNames) {
                const existing = await lstatOrNull(path.join(resolvedTarget, probeName));
                if (existing) {
                    targetHasAny = true;
                    break;
                }
            }
            if (targetHasAny) {
                skippedCount += 1 + bundle.sidecars.length;
                continue;
            }
            // Move sidecars (-wal/-shm/-journal) BEFORE main .sqlite so a partial failure never orphans .sqlite without its WAL.
            const moveList = [...bundle.sidecars, baseName];
            for (const fileName of moveList) {
                await rename(path.join(resolvedLegacy, fileName), path.join(resolvedTarget, fileName));
                movedCount += 1;
            }
        }

        const remaining = await readdir(resolvedLegacy);
        if (remaining.length === 0) {
            await rmdir(resolvedLegacy).catch(() => {});
            settledLegacyDirMtimes.delete(cacheKey);
        } else {
            const postStat = await lstatOrNull(resolvedLegacy);
            recordSettledLegacyDir(cacheKey, postStat);
        }

        return { migrated: movedCount > 0, mode: 'merge', movedCount, skippedCount };
    });
}

export async function ensureLegacyStorageMigrated(req, { indexes = true, episodic = true } = {}) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    const index = indexes
        ? await migrateLegacyStorageDir(
            path.join(userRoot, 'vault-rag-indexes'),
            path.join(userRoot, 'ravenvault-indexes'),
        )
        : { migrated: false, reason: 'skipped' };
    const episodicRes = episodic
        ? await migrateLegacyStorageDir(
            path.join(userRoot, 'vault-rag-episodic'),
            path.join(userRoot, 'ravenvault-episodic'),
        )
        : { migrated: false, reason: 'skipped' };
    return { index, episodic: episodicRes };
}

export function getEmbeddingCacheRoot(_req) {
    return null;
}

/**
 * Atomic file write via sibling temp file + POSIX rename on Node.js.
 * On NimoFramework VFS, the Nimo runtime adapter writes directly (atomic in RAM)
 * to avoid phantom `/api/nimo/blobs/delete` tombstones on transient `.tmp-*` keys.
 */
export async function atomicWriteFile(targetAbs, data, encoding = undefined) {
    await mkdir(path.dirname(targetAbs), { recursive: true });
    const tmp = `${targetAbs}.tmp-${process.pid ?? 0}-${randomUUID()}`;
    try {
        if (encoding) {
            await writeFile(tmp, data, encoding);
        } else {
            await writeFile(tmp, data);
        }
        await rename(tmp, targetAbs);
    } finally {
        await unlink(tmp).catch(() => {});
    }
}

export function httpFetch(url, opts) {
    return globalThis.fetch(url, opts);
}

/**
 * Creates an AbortController-backed timeout signal whose rejection always has
 * `err.name === 'AbortError'` (avoiding `AbortSignal.timeout()`'s `TimeoutError`,
 * which NimoTavern's `node-fetch` shim misclassifies as a CORS/network failure).
 */
export function createTimeoutSignal(timeoutMs) {
    const controller = new AbortController();
    const safeMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
        ? Math.floor(Number(timeoutMs))
        : 30000;
    const timer = setTimeout(() => {
        controller.abort();
    }, safeMs);
    if (typeof timer?.unref === 'function') {
        timer.unref();
    }
    return {
        signal: controller.signal,
        cleanup() {
            clearTimeout(timer);
        },
    };
}

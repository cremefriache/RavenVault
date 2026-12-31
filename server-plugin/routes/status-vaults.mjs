/**
 * RavenVault Server Plugin Routes: Status, probe, embedder test, vault CRUD/export, sync, and pinned-summary routes.
 */
import {
    mkdir,
    readdir,
    rename,
    rm,
} from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver } from '../core/db-driver.mjs';
import { createVaultEmbedder, getEmbedderModelStatus } from '../core/embedder.mjs';
import {
    atomicWriteFile,
    ensureLegacyStorageMigrated,
    getDefaultHostDirs,
    RUNTIME_NAME,
} from '../core/runtime.mjs';
import { exportVaultAsLorebook, exportVaultAsMarkdown, exportVaultAsZip } from '../core/vault-export.mjs';
import {
    ALLOWED_VAULT_EXPORT_FORMATS,
    MAX_VAULT_EXPORT_BYTES,
    MAX_VAULT_EXPORT_FILES,
    PLUGIN_CAPABILITIES,
    SAFE_VAULT_ID_RE,
    sendError,
    TIER_PRECEDENCE,
} from '../context.mjs';
import {
    assertAbsentManagedVaultDir,
    assertExistingManagedVaultDir,
    assertPathUnderRoot,
    assertRegularOrAbsentSidecar,
    collectVaultFilesSafe,
    copySidecarFileSafe,
    countVaultMarkdownNotes,
    getUserEpisodicRoot,
    getUserIndexRoot,
    getUserVaultsRoot,
    getVaultEmbeddingCachePathNoCreate,
    getVaultMetaPath,
    getVaultMetaPathNoCreate,
    moveSidecarFileSafe,
    parseOptionalStrictBoolean,
    readVaultMeta,
    resolveManagedVaultSpecNoCreate,
    resolveRealOrPlannedPath,
    validateNotePath,
    writeVaultMetaAtomic,
} from '../lib/path-guard.mjs';

export function registerStatusVaultRoutes(router, ctx, services) {
    const {
        openIndexes,
        openLedgers,
        withResourceLocks,
        withDbOpenLocks,
        evictOpenIndexesForDbPaths,
        withMetaLocks,
    } = ctx;
    const {
        resolveEmbedderOptions,
        extractEmbedderPayload,
        resolveVaultPaths,
        acquireVaultIndexWithResolved,
        withVaultIndex,
        resolveMutationResyncEmbedder,
        preflightExistingVaultPaths,
    } = services.vault;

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

            const safeResolveEntryPath = async rawDbPath => {
                if (!rawDbPath || rawDbPath === ':memory:') return null;
                try {
                    return await resolveRealOrPlannedPath(rawDbPath);
                } catch (err) {
                    if (err?.code === 'ENOTDIR' || err?.code === 'EACCES' || err?.code === 'ELOOP') {
                        return null;
                    }
                    throw err;
                }
            };

            const canonicalIndexRoot = await resolveRealOrPlannedPath(indexRoot);
            const prefix = canonicalIndexRoot.endsWith(path.sep) ? canonicalIndexRoot : `${canonicalIndexRoot}${path.sep}`;
            let activeIndexes = 0;
            const indexingProgress = {};
            for (const entry of openIndexes.values()) {
                const resolvedDbPath = await safeResolveEntryPath(entry?.idx?.dbPath);
                if (!resolvedDbPath) continue;
                if (resolvedDbPath.startsWith(prefix)) {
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

            const episodicRoot = await resolveRealOrPlannedPath(getUserEpisodicRoot(req));
            const episodicPrefix = episodicRoot.endsWith(path.sep) ? episodicRoot : `${episodicRoot}${path.sep}`;
            let activeLedgers = 0;
            for (const entry of openLedgers.values()) {
                const resolvedDbPath = await safeResolveEntryPath(entry?.dbPath);
                if (!resolvedDbPath) continue;
                if (resolvedDbPath.startsWith(episodicPrefix)) {
                    activeLedgers += 1;
                }
            }

            res.json({
                ok: true,
                pluginId: ctx.pluginInfo.id,
                pluginVersion: ctx.pluginVersion,
                runtime: RUNTIME_NAME,
                capabilities: PLUGIN_CAPABILITIES,
                vaults,
                activeIndexes,
                activeLedgers,
                totalNotes,
                vaultCounts,
                indexingProgress,
                modelStatus: getEmbedderModelStatus(),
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

}

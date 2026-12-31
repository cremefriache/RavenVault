/**
 * RavenVault Server Plugin Routes: Lorebook import, document compiler, and note-merge routes.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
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
} from '../core/doc-compiler.mjs';
import {
    clampCompactMinTokens,
    COMPACT_MAX_FINALIZE_ITEMS,
    COMPACT_MAX_MODEL_ID_CHARS,
    COMPACT_MAX_OUTPUT_CHARS,
    COMPACT_MODE,
    COMPACT_SHA256_RE,
    compactSectionsOpenAi,
    hashCompactSourceBody,
    PLIST_SYSTEM_PROMPT,
    validateCompactCandidate,
} from '../core/lore-compactor.mjs';
import { convertLorebookToMarkdownNotes } from '../core/lorebook-converter.mjs';
import { createTimeoutSignal, httpFetch } from '../core/runtime.mjs';
import {
    createRequestAbortController,
    MAX_COMPILE_RAW_TEXT_CHARS,
    MAX_LOREBOOK_JSON_CHARS,
    sanitizeCompilerUpstreamError,
    sendError,
    sha256Utf8,
} from '../context.mjs';
import {
    assertDistinctSizedMergeTargets,
    atomicWriteMarkdown,
    getVaultMetaPath,
    getVaultMetaPathNoCreate,
    readVaultMeta,
    validateCompilerApiBaseUrl,
    validateNotePath,
    writeVaultMetaAtomic,
} from '../lib/path-guard.mjs';

export function registerCompilerImportRoutes(router, ctx, services) {
    const {
        withMetaLock,
    } = ctx;
    const {
        extractEmbedderPayload,
        withVaultIndex,
        withExistingVaultIndex,
        computeVaultPinnedStats,
        preflightExistingVaultPaths,
    } = services.vault;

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
                        ...(Array.isArray(converted.warnings) && converted.warnings.length > 0
                            ? { warnings: converted.warnings }
                            : {}),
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

    // --- Opt-In Offline LLM Compact Lore (PList) Routes (Read-Only on Markdown Vaults) ---

    function emptyCompactStatus(vaultId) {
        return {
            ok: true,
            vaultId,
            tablePresent: false,
            mode: COMPACT_MODE,
            totalEligibleSections: 0,
            compactedSections: 0,
            staleSections: 0,
            bytesSaved: 0,
            tokenSavingsPct: 0,
            modelId: '',
        };
    }

    async function readCompactMetaFilters(req, vaultId, { readOnly = false } = {}) {
        const metaPath = readOnly
            ? await getVaultMetaPathNoCreate(req, vaultId)
            : await getVaultMetaPath(req, vaultId);
        const meta = await readVaultMeta(metaPath);
        return {
            disabledRelPaths: meta.disabledRelPaths,
            pinnedRelPaths: meta.pinnedRelPaths,
            unpinnedRelPaths: meta.unpinnedRelPaths,
        };
    }

    async function assertExistingCompactVault(req, body = {}) {
        const resolved = await preflightExistingVaultPaths(req, body?.vaultId, body?.externalPath);
        if (!resolved) {
            const err = new Error(`Vault '${String(body?.vaultId || 'default').trim()}' not found.`);
            err.statusCode = 404;
            throw err;
        }
        return resolved;
    }

    router.post('/compact/status', async (req, res) => {
        try {
            const minTokens = clampCompactMinTokens(req.body?.minTokens);
            const payload = await withExistingVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                },
                async ({ idx, resolved }) => {
                    if (!idx) return emptyCompactStatus(resolved.vaultId);
                    const metaFilters = await readCompactMetaFilters(req, resolved.vaultId, { readOnly: true });
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        ...idx.getCompactStatus({ minTokens, ...metaFilters }),
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compact/prepare', async (req, res) => {
        try {
            await assertExistingCompactVault(req, req.body);
            const force = req.body?.force === true;
            const minTokens = clampCompactMinTokens(req.body?.minTokens);
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    const metaFilters = await readCompactMetaFilters(req, resolved.vaultId);
                    const status = idx.getCompactStatus({ minTokens, ...metaFilters });
                    const sections = idx.listSectionsNeedingCompaction({ force, minTokens, ...metaFilters });
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        mode: COMPACT_MODE,
                        systemPrompt: PLIST_SYSTEM_PROMPT,
                        sections,
                        totalEligible: status.totalEligibleSections,
                        alreadyCompacted: status.compactedSections,
                        status,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compact/finalize', async (req, res) => {
        try {
            await assertExistingCompactVault(req, req.body);
            const rawItems = req.body?.items;
            if (!Array.isArray(rawItems)) {
                return res.status(400).json({ ok: false, error: 'items must be an array.' });
            }
            if (rawItems.length > COMPACT_MAX_FINALIZE_ITEMS) {
                return res.status(413).json({
                    ok: false,
                    error: `items exceeds maximum batch size (${COMPACT_MAX_FINALIZE_ITEMS}).`,
                });
            }
            const modelId = typeof req.body?.modelId === 'string'
                ? req.body.modelId.trim().slice(0, COMPACT_MAX_MODEL_ID_CHARS)
                : '';
            const minTokens = clampCompactMinTokens(req.body?.minTokens);

            const validatedInput = [];
            for (let i = 0; i < rawItems.length; i += 1) {
                const it = rawItems[i];
                if (!it || typeof it !== 'object') {
                    return res.status(400).json({ ok: false, error: `items[${i}] must be an object.` });
                }
                const sectionId = typeof it.sectionId === 'string' ? it.sectionId.trim() : '';
                const sourceSha256 = typeof it.sourceSha256 === 'string' ? it.sourceSha256.trim().toLowerCase() : '';
                const rawLlmOutput = typeof it.rawLlmOutput === 'string' ? it.rawLlmOutput : '';
                const finishReason = typeof it.finishReason === 'string' ? it.finishReason.trim() : 'stop';
                if (!sectionId || !COMPACT_SHA256_RE.test(sourceSha256)) {
                    return res.status(400).json({
                        ok: false,
                        error: `items[${i}] requires a non-empty sectionId and 64-hex sourceSha256.`,
                    });
                }
                if (rawLlmOutput.length > COMPACT_MAX_OUTPUT_CHARS) {
                    return res.status(413).json({
                        ok: false,
                        error: `items[${i}].rawLlmOutput exceeds maximum allowed length (${COMPACT_MAX_OUTPUT_CHARS} characters).`,
                    });
                }
                validatedInput.push({ sectionId, sourceSha256, rawLlmOutput, finishReason });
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
                    const metaFilters = await readCompactMetaFilters(req, resolved.vaultId);
                    // Deduplicate by sectionId (last wins) so repeated entries cannot double-count `saved`.
                    const dedupedBySecId = new Map();
                    for (const it of validatedInput) {
                        dedupedBySecId.set(it.sectionId, it);
                    }
                    const selectSecBody = idx.db.prepare('SELECT raw_body FROM sections WHERE section_id = ?');
                    const rowsToSave = [];
                    const rejected = [];
                    let skippedMissing = 0;
                    let preSkippedStale = 0;
                    for (const it of dedupedBySecId.values()) {
                        const secRow = selectSecBody.get(it.sectionId);
                        if (!secRow || secRow.raw_body === undefined) {
                            skippedMissing += 1;
                            continue;
                        }
                        const rawBody = secRow.raw_body;
                        if (hashCompactSourceBody(rawBody) !== it.sourceSha256) {
                            preSkippedStale += 1;
                            continue;
                        }
                        const check = validateCompactCandidate(rawBody, it.rawLlmOutput, { finishReason: it.finishReason });
                        if (!check.ok) {
                            rejected.push({ sectionId: it.sectionId, reasons: check.reasons });
                            continue;
                        }
                        rowsToSave.push({
                            sectionId: it.sectionId,
                            sourceSha256: it.sourceSha256,
                            mode: COMPACT_MODE,
                            compactBody: check.compactBody,
                            compactTokenEstimate: check.compactTokens,
                            modelId,
                            updatedAt: new Date().toISOString(),
                        });
                    }
                    const saveRes = idx.saveCompactProjections(rowsToSave, metaFilters);
                    const status = idx.getCompactStatus({ minTokens, ...metaFilters });
                    return {
                        ok: true,
                        vaultId: resolved.vaultId,
                        saved: saveRes.saved,
                        skippedStale: preSkippedStale + saveRes.skippedStale,
                        skippedMissing: skippedMissing + saveRes.skippedMissing,
                        rejected,
                        status,
                    };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/compact', async (req, res) => {
        const reqCtrl = createRequestAbortController(req, res);
        try {
            await assertExistingCompactVault(req, req.body);
            const rawApiBaseUrl = String(req.body?.apiBaseUrl ?? 'http://127.0.0.1:5011/v1').trim();
            const validatedApiBaseUrl = await validateCompilerApiBaseUrl(req, rawApiBaseUrl);
            const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
            const model = typeof req.body?.model === 'string'
                ? req.body.model.trim().slice(0, COMPACT_MAX_MODEL_ID_CHARS)
                : '';
            const force = req.body?.force === true;
            const minTokens = clampCompactMinTokens(req.body?.minTokens);
            const concurrency = Math.min(4, Math.max(1, Math.floor(Number(req.body?.concurrency) || 2)));
            const vaultOpts = {
                vaultId: req.body?.vaultId,
                externalPath: req.body?.externalPath,
                ...extractEmbedderPayload(req.body),
                requireEmbeddings: false,
            };

            // Short lease #1: read eligible sections (never hold index lease across slow LLM HTTP calls).
            const prep = await withVaultIndex(req, vaultOpts, async ({ idx, resolved }) => {
                const metaFilters = await readCompactMetaFilters(req, resolved.vaultId);
                return {
                    vaultId: resolved.vaultId,
                    metaFilters,
                    sections: idx.listSectionsNeedingCompaction({ force, minTokens, ...metaFilters }),
                };
            });

            if (prep.sections.length === 0) {
                const status = await withVaultIndex(req, vaultOpts, async ({ idx }) => (
                    idx.getCompactStatus({ minTokens, ...prep.metaFilters })
                ));
                return res.json({
                    ok: true,
                    vaultId: prep.vaultId,
                    saved: 0,
                    skippedStale: 0,
                    rejected: [],
                    failures: [],
                    truncatedCount: 0,
                    aborted: false,
                    status,
                });
            }

            let savedTotal = 0;
            let staleTotal = 0;
            const saveBatch = async (batchRows) => {
                if (!batchRows.length) return;
                await withVaultIndex(req, vaultOpts, async ({ idx, resolved }) => {
                    const freshMetaFilters = await readCompactMetaFilters(req, resolved.vaultId, { readOnly: true });
                    const saveRes = idx.saveCompactProjections(batchRows, freshMetaFilters);
                    savedTotal += saveRes.saved;
                    staleTotal += saveRes.skippedStale;
                });
            };

            let runRes;
            try {
                runRes = await compactSectionsOpenAi({
                    sections: prep.sections,
                    apiBaseUrl: validatedApiBaseUrl,
                    apiKey: rawApiKey,
                    model,
                    concurrency,
                    signal: reqCtrl.signal,
                    batchSize: 10,
                    onBatch: saveBatch,
                });
            } catch (compErr) {
                throw sanitizeCompilerUpstreamError(compErr, rawApiKey);
            }

            if (res.writableEnded || res.destroyed || reqCtrl.signal.aborted) {
                return;
            }
            const status = await withVaultIndex(req, vaultOpts, async ({ idx, resolved }) => {
                const freshMetaFilters = await readCompactMetaFilters(req, resolved.vaultId, { readOnly: true });
                return idx.getCompactStatus({ minTokens, ...freshMetaFilters });
            });
            if (res.writableEnded || res.destroyed) return;
            return res.json({
                ok: true,
                vaultId: prep.vaultId,
                saved: savedTotal,
                skippedStale: staleTotal,
                rejected: runRes.rejected,
                failures: runRes.failures,
                truncatedCount: runRes.truncatedCount,
                aborted: runRes.aborted,
                processed: runRes.processed,
                total: runRes.total,
                status,
            });
        } catch (err) {
            return sendError(res, err);
        } finally {
            reqCtrl.cleanup?.();
        }
    });

    router.post('/compact/clear', async (req, res) => {
        try {
            await assertExistingCompactVault(req, req.body);
            const minTokens = clampCompactMinTokens(req.body?.minTokens);
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                    requireEmbeddings: false,
                },
                async ({ idx, resolved }) => {
                    const metaFilters = await readCompactMetaFilters(req, resolved.vaultId);
                    const { cleared } = idx.clearCompactProjections();
                    const status = idx.getCompactStatus({ minTokens, ...metaFilters });
                    return { ok: true, vaultId: resolved.vaultId, cleared, status };
                },
            );
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    // --- v2 Episodic Ledger, Post-Turn Async Extraction & Memory Sleep Consolidation Routes ---

}

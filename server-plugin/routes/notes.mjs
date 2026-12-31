/**
 * RavenVault Server Plugin Routes: Note list, search, pin, toggle, read, inspect, compose, upsert, delete, duplicate, and transfer routes.
 */
import {
    lstat,
    mkdir,
    readFile,
    unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver } from '../core/db-driver.mjs';
import { extractFirstH1OutsideFences } from '../core/lorebook-converter.mjs';
import {
    composeMarkdownNote,
    extractLinksFromNote,
    inspectMarkdownNote,
    normalizeLookupKey,
} from '../core/markdown-parser.mjs';
import { atomicWriteFile, getDefaultHostDirs } from '../core/runtime.mjs';
import { buildPageLookupMaps } from '../core/vault-index.mjs';
import { MAX_NOTE_OPERATION_BYTES, sendError } from '../context.mjs';
import {
    assertExistingManagedVaultDir,
    atomicWriteMarkdown,
    buildDuplicatedNoteContent,
    findUniqueSiblingNotePath,
    getUserIndexRoot,
    getVaultMetaPath,
    getVaultMetaPathNoCreate,
    parseOptionalStrictBoolean,
    readVaultMeta,
    resolveManagedVaultSpecNoCreate,
    validateNotePath,
    writeVaultMetaAtomic,
} from '../lib/path-guard.mjs';

export function registerNoteRoutes(router, ctx, services) {
    const {
        withResourceLocks,
        withMetaLock,
        withMetaLocks,
    } = ctx;
    const {
        extractEmbedderPayload,
        resolveVaultPaths,
        withVaultIndex,
        acquireExistingOrOpenVaultIndex,
        resolveMutationResyncEmbedder,
        resyncVaultAfterMutation,
        computeVaultPinnedStats,
        preflightExistingVaultPaths,
    } = services.vault;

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

}

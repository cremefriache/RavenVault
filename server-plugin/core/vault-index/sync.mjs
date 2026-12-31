/**
 * RavenVault Markdown vault scanning, incremental 4NF SQLite sync, sidecar cache, and embedding backfill.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver } from '../db-driver.mjs';
import { hashCompactSourceBody } from '../lore-compactor.mjs';
import { hasCompactProjectionsTable } from './schema.mjs';
import { float32ToBuffer, isValidVectorBlob } from '../embedder.mjs';
import { augmentTextForFts5, getFtsIndexableAliases, normalizeLookupKey, parseMarkdownNote } from '../markdown-parser.mjs';
import { atomicWriteFile } from '../runtime.mjs';
import {
    IGNORED_DIRS,
    MAX_EMBEDDING_SIDECAR_BYTES,
    normExactTarget,
    normalizeKnowerKey,
    normalizeTagKey,
    SCHEMA_VERSION,
    sha256Hex,
} from './constants.mjs';

async function walkMarkdownFiles(rootDir, currentRel = '') {
    const absDir = currentRel ? path.join(rootDir, currentRel) : rootDir;
    if (!existsSync(absDir)) return [];
    const entries = await readdir(absDir, { withFileTypes: true });
    const results = [];
    const subDirs = [];

    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
        const nextRel = currentRel ? path.posix.join(currentRel, entry.name) : entry.name;
        if (entry.isDirectory()) {
            subDirs.push(nextRel);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
            const lowerBase = entry.name.toLowerCase();
            if (lowerBase === 'index.md' || lowerBase === 'schema.md' || lowerBase === 'log.md') {
                continue;
            }
            results.push(nextRel);
        }
    }
    if (subDirs.length > 0) {
        const nested = await Promise.all(subDirs.map(sub => walkMarkdownFiles(rootDir, sub)));
        for (const arr of nested) {
            results.push(...arr);
        }
    }
    return currentRel === '' ? results.sort() : results;
}

function sectionEmbeddingHash(contextHeader, rawBody, embedder = null, title = '') {
    if (embedder?.hasCustomDocFormat && typeof embedder.formatDocumentText === 'function') {
        const formatted = embedder.formatDocumentText(
            `${String(contextHeader ?? '')}\n${String(rawBody ?? '')}`,
            { title },
        );
        return sha256Hex(formatted);
    }
    return sha256Hex(`${String(contextHeader ?? '')}\0${String(rawBody ?? '')}`);
}

async function readEmbeddingSidecar(cachePath, expectedEmbedderId) {
    const out = new Map();
    if (!cachePath || !expectedEmbedderId) return out;
    let raw;
    try {
        raw = await readFile(cachePath);
    } catch {
        return out;
    }
    const bytes = raw instanceof Uint8Array
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw);
    if (bytes.byteLength < 8 || bytes.byteLength > MAX_EMBEDDING_SIDECAR_BYTES) return out;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = view.getUint32(0, false);
    if (headerLen === 0 || 4 + headerLen > bytes.byteLength) return out;
    let header;
    try {
        header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLen)));
    } catch {
        return out;
    }
    if (
        !header
        || header.v !== 1
        || header.embedderId !== expectedEmbedderId
        || !Array.isArray(header.entries)
    ) {
        return out;
    }
    // Payload starts at the first 4-byte-aligned offset after [4-byte headerLen][header JSON].
    let offset = Math.ceil((4 + headerLen) / 4) * 4;
    if (offset > bytes.byteLength) return out;
    for (const item of header.entries) {
        if (!Array.isArray(item) || item.length !== 2) return new Map();
        const [hash, byteLen] = item;
        if (
            typeof hash !== 'string'
            || !hash
            || !Number.isInteger(byteLen)
            || byteLen <= 0
            || offset + byteLen > bytes.byteLength
        ) {
            return new Map();
        }
        const sub = bytes.subarray(offset, offset + byteLen);
        if (!isValidVectorBlob(sub)) {
            return new Map();
        }
        out.set(hash, bytes.slice(offset, offset + byteLen));
        offset += byteLen;
    }
    return out;
}

async function writeEmbeddingSidecar(cachePath, embedderId, cacheMap) {
    if (!cachePath || !embedderId || !(cacheMap instanceof Map)) return;
    const encoder = new TextEncoder();
    const kept = [];
    let payloadBytes = 0;
    const baseHeaderOverhead = encoder.encode(JSON.stringify({ v: 1, embedderId, entries: [] })).byteLength + 16;
    // Keep the most recently inserted/refreshed entries within the 6 MB budget.
    const entriesDesc = [...cacheMap.entries()].reverse();
    for (const [hash, vecBytes] of entriesDesc) {
        if (!hash || !(vecBytes instanceof Uint8Array) || !isValidVectorBlob(vecBytes)) {
            continue;
        }
        const estimatedEntryHeader = hash.length + 18;
        if (payloadBytes + vecBytes.byteLength + 3 + (kept.length + 1) * estimatedEntryHeader + baseHeaderOverhead > MAX_EMBEDDING_SIDECAR_BYTES) {
            continue;
        }
        kept.push([hash, vecBytes]);
        payloadBytes += vecBytes.byteLength;
    }
    kept.reverse();

    let headerBytes;
    let alignedPayloadOffset;
    let totalBytes;
    for (;;) {
        const headerObj = {
            v: 1,
            embedderId,
            entries: kept.map(([hash, vecBytes]) => [hash, vecBytes.byteLength]),
        };
        headerBytes = encoder.encode(JSON.stringify(headerObj));
        alignedPayloadOffset = Math.ceil((4 + headerBytes.byteLength) / 4) * 4;
        // Pad only the final sidecar buffer length to 4-byte alignment (supports odd Int8 dims too).
        totalBytes = Math.ceil((alignedPayloadOffset + payloadBytes) / 4) * 4;
        if (totalBytes <= MAX_EMBEDDING_SIDECAR_BYTES) {
            break;
        }
        if (kept.length === 0) {
            return;
        }
        const [, evicted] = kept.shift();
        payloadBytes -= evicted.byteLength;
    }

    const out = new Uint8Array(totalBytes);
    new DataView(out.buffer).setUint32(0, headerBytes.byteLength, false);
    out.set(headerBytes, 4);
    let offset = alignedPayloadOffset;
    for (const [, vecBytes] of kept) {
        out.set(vecBytes, offset);
        offset += vecBytes.byteLength;
    }
    await atomicWriteFile(cachePath, out);
}

export async function runEmbeddingBackfill({ runGeneration, runEmbedderId, deferMs = 0, clearIfCurrent }) {
    const failedKeys = new Set();
    const isKestrelEmbedder = (
        this.embedder.mode === 'kestrel'
        || this.embedder.mode === 'gguf'
        || this.embedder.profile?.engine === 'kestrel'
        || this.embedder.profile?.engine === 'gguf'
    );
    const maxBatchSize = this.embedder.mode === 'openai'
        ? 64
        : isKestrelEmbedder
            ? 16
            : 4;
    const useSidecar = Boolean(isEphemeralDbDriver && this.embeddingCachePath && this.embedder.mode === 'openai');
    let sidecarDirty = false;
    try {
        if (deferMs > 0) {
            await new Promise(resolve => {
                let settled = false;
                let timer = null;
                const done = () => {
                    if (settled) return;
                    settled = true;
                    if (timer !== null) {
                        clearTimeout(timer);
                        timer = null;
                    }
                    this._closeResolvers.delete(done);
                    this._backfillWakeResolvers.delete(done);
                    resolve();
                };
                this._closeResolvers.add(done);
                this._backfillWakeResolvers.add(done);
                timer = setTimeout(done, deferMs);
                timer.unref?.();
            });
            if (
                this._closed
                || !this.db
                || runGeneration !== this._backfillGeneration
                || this.embedder.mode === 'lexical'
            ) {
                return;
            }
        }

        if (
            this._closed
            || !this.db
            || runGeneration !== this._backfillGeneration
            || this.embedder.mode === 'lexical'
        ) {
            return;
        }

        // Hoist prepared statements outside the batch loop and scan a bounded window via
        // `idx_sections_unembedded` so backfill scales O(N) instead of O(N^2).
        const selectPendingStmt = this.db.prepare(`
            SELECT s.section_id, s.page_id, s.context_header, s.raw_body, p.file_sha256, p.title
            FROM sections s
            JOIN pages p ON p.page_id = s.page_id
            WHERE s.embedding_f32 IS NULL
            ORDER BY s.page_id ASC, s.section_ord ASC
            LIMIT ?
        `);
        const selectEmbedderMetaStmt = this.db.prepare('SELECT value FROM meta WHERE key = ?');
        const updateStmt = this.db.prepare(`
            UPDATE sections
            SET embedding_f32 = ?
            WHERE section_id = ?
              AND EXISTS (
                  SELECT 1 FROM pages
                  WHERE pages.page_id = sections.page_id
                    AND pages.file_sha256 = ?
              )
        `);

        while (true) {
            if (
                this._closed
                || !this.db
                || runGeneration !== this._backfillGeneration
                || this.embedder.mode === 'lexical'
            ) {
                return;
            }

            const windowLimit = maxBatchSize * 8 + failedKeys.size;
            const pendingRows = selectPendingStmt.all(windowLimit);

            const candidates = [];
            for (const row of pendingRows) {
                const key = `${row.section_id}::${row.file_sha256}`;
                if (failedKeys.has(key)) continue;
                candidates.push(row);
            }

            if (candidates.length === 0) {
                clearIfCurrent();
                return;
            }

            // Sort bounded pending window by ascending combined text length (deterministic tie-break
            // by section_id) before slicing batches so similarly-sized sections group together for GEMM.
            candidates.sort((a, b) => {
                const lenA = (a.context_header?.length ?? 0) + (a.raw_body?.length ?? 0);
                const lenB = (b.context_header?.length ?? 0) + (b.raw_body?.length ?? 0);
                if (lenA !== lenB) return lenA - lenB;
                return a.section_id < b.section_id ? -1 : (a.section_id > b.section_id ? 1 : 0);
            });

            const batch = candidates.slice(0, maxBatchSize);

            const inputs = batch.map(r => `${r.context_header}\n${r.raw_body}`);
            const titles = batch.map(r => r.title ?? '');
            const vecs = await this._raceWithClose(
                this.embedder.embedBatch(inputs, { priority: 'low', role: 'document', titles }),
            );
            if (this._closed || !this.db || runGeneration !== this._backfillGeneration) {
                return;
            }
            if (!Array.isArray(vecs)) {
                return;
            }

            const validUpdates = [];
            for (let i = 0; i < batch.length; i++) {
                const row = batch[i];
                const vec = vecs[i];
                if (!vec) {
                    failedKeys.add(`${row.section_id}::${row.file_sha256}`);
                } else {
                    const blob = float32ToBuffer(vec);
                    if (!blob || blob.byteLength === 0) {
                        failedKeys.add(`${row.section_id}::${row.file_sha256}`);
                        continue;
                    }
                    validUpdates.push({
                        sectionId: row.section_id,
                        fileSha256: row.file_sha256,
                        contentHash: useSidecar
                            ? sectionEmbeddingHash(row.context_header, row.raw_body, this.embedder, row.title)
                            : null,
                        blob,
                    });
                }
            }

            if (validUpdates.length === 0) {
                return;
            }

            this.db.exec('BEGIN IMMEDIATE;');
            try {
                if (this._closed || !this.db || runGeneration !== this._backfillGeneration) {
                    this.db.exec('ROLLBACK;');
                    return;
                }
                const metaRow = selectEmbedderMetaStmt.get('embedder_id');
                if (!metaRow || metaRow.value !== runEmbedderId) {
                    this.db.exec('ROLLBACK;');
                    return;
                }
                for (const upd of validUpdates) {
                    updateStmt.run(upd.blob, upd.sectionId, upd.fileSha256);
                    if (useSidecar && upd.contentHash && upd.blob) {
                        if (!this._embeddingCache || this._embeddingCacheEmbedderId !== runEmbedderId) {
                            this._embeddingCache = new Map();
                            this._embeddingCacheEmbedderId = runEmbedderId;
                        }
                        this._embeddingCache.set(
                            upd.contentHash,
                            new Uint8Array(upd.blob.buffer, upd.blob.byteOffset, upd.blob.byteLength).slice(),
                        );
                        sidecarDirty = true;
                    }
                }
                this.db.exec('COMMIT;');
                this._bumpMutationSeq?.();
            } catch (txErr) {
                try {
                    this.db.exec('ROLLBACK;');
                } catch {
                    // Ignore rollback errors if connection is closing.
                }
                throw txErr;
            }
        }
    } catch (err) {
        if (this._closed) {
            return;
        }
        throw err;
    } finally {
        if (
            !this._closed
            && sidecarDirty
            && useSidecar
            && this._embeddingCache
            && this._embeddingCacheEmbedderId === runEmbedderId
        ) {
            await writeEmbeddingSidecar(this.embeddingCachePath, runEmbedderId, this._embeddingCache).catch(() => {});
        }
    }
}

export async function runSyncVault({ force = false, waitForEmbeddings = true, _prescanned = null } = {}) {
    await this.open();
    const t0 = performance.now();
    if (this._closed || !this.db) {
        throw new Error('ObsidianVaultIndex closed during sync.');
    }

    const currentEmbedderId = this.embedder.id;
    const prevEmbedderRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('embedder_id');
    const modelChanged = Boolean(
        prevEmbedderRow &&
        prevEmbedderRow.value !== currentEmbedderId &&
        currentEmbedderId !== 'lexical:none',
    );
    const shouldWipe = Boolean(force);
    const statCache = this._fileStatCache instanceof Map ? this._fileStatCache : null;
    if (shouldWipe && statCache) {
        statCache.clear();
    }

    // Walk once and snapshot stat signature BEFORE reading files so concurrent edits during
    // async sync are always detected on the next `ensureFresh()` call. Reuse `_prescanned`
    // from `ensureVaultFresh()` only on non-forced syncs with no prior `_syncPromise`.
    const scanResult = (
        !shouldWipe
        && _prescanned
        && Array.isArray(_prescanned.diskRelPaths)
        && _prescanned.statByRel instanceof Map
    )
        ? _prescanned
        : await scanVaultFilesWithStats(this.vaultDir);
    const { diskRelPaths, statByRel, statSig: preReadStatSig } = scanResult;
    const scanStartedAtMs = Number.isFinite(scanResult.scanStartedAtMs) ? scanResult.scanStartedAtMs : Date.now();
    const diskSet = new Set(diskRelPaths);

    if (statCache) {
        for (const cachedRel of [...statCache.keys()]) {
            if (!diskSet.has(cachedRel)) {
                statCache.delete(cachedRel);
            }
        }
    }

    const existingRows = this.db.prepare('SELECT page_id, rel_path, file_sha256 FROM pages').all();
    const existingByRel = shouldWipe
        ? new Map()
        : new Map(existingRows.map(r => [r.rel_path, r]));

    const deletedRows = shouldWipe
        ? []
        : existingRows.filter(row => !diskSet.has(row.rel_path));

    let added = 0;
    let updated = 0;
    let removed = 0;
    let unchanged = 0;

    // Phase 1 (zero ONNX): read & parse new or modified Markdown notes in bounded parallel chunks
    // outside SQLite transactions while preserving deterministic file order.
    const fileResults = new Array(diskRelPaths.length);
    const READ_CONCURRENCY = 8;
    // Racy-mtime safety margin (1s covers coarse filesystem mtime ticks on FUSE/HFS+/overlayfs):
    // store `observedAtMs` when hashing and refuse trusting any cached entry whose mtime was within
    // the racy window at observation time OR at current scan time (exact racy-git invariant).
    const STAT_CACHE_RACY_MARGIN_MS = 1000;
    const statCutoffMs = scanStartedAtMs - STAT_CACHE_RACY_MARGIN_MS;
    for (let offset = 0; offset < diskRelPaths.length; offset += READ_CONCURRENCY) {
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex closed during sync.');
        }
        const slice = diskRelPaths.slice(offset, offset + READ_CONCURRENCY);
        await Promise.all(slice.map(async (relPath, idx) => {
            const prev = existingByRel.get(relPath);
            const stInfo = statByRel.get(relPath) ?? null;
            if (!shouldWipe && prev && stInfo && statCache) {
                const cached = statCache.get(relPath);
                if (
                    cached
                    && cached.mtimeToken === stInfo.mtimeToken
                    && cached.ctimeToken === stInfo.ctimeToken
                    && cached.size === stInfo.size
                    && cached.ino === stInfo.ino
                    && Number.isFinite(stInfo.mtimeMsNum)
                    && Number.isFinite(cached.observedAtMs)
                    && stInfo.mtimeMsNum <= cached.observedAtMs - STAT_CACHE_RACY_MARGIN_MS
                    && stInfo.mtimeMsNum <= statCutoffMs
                    && cached.sha256 === prev.file_sha256
                ) {
                    fileResults[offset + idx] = { status: 'unchanged' };
                    return;
                }
            }
            const absPath = path.join(this.vaultDir, relPath);
            const content = await readFile(absPath, 'utf8');
            if (this._closed || !this.db) return;
            const hash = sha256Hex(content);
            if (!shouldWipe && prev && prev.file_sha256 === hash) {
                if (statCache) {
                    if (stInfo) {
                        statCache.set(relPath, {
                            mtimeToken: stInfo.mtimeToken,
                            ctimeToken: stInfo.ctimeToken,
                            size: stInfo.size,
                            ino: stInfo.ino,
                            sha256: hash,
                            observedAtMs: scanStartedAtMs,
                        });
                    } else {
                        statCache.delete(relPath);
                    }
                }
                fileResults[offset + idx] = { status: 'unchanged' };
                return;
            }
            const parsed = parseMarkdownNote({
                relPath,
                content,
                maxSectionTokens: this.maxSectionTokens,
                candidateHostDirs: this.candidateHostDirs,
            });
            fileResults[offset + idx] = {
                status: 'upsert',
                upsert: {
                    parsed,
                    hash,
                    stInfo,
                    isUpdate: Boolean(prev),
                    prevPageId: prev?.page_id ?? null,
                },
            };
        }));
    }

    if (this._closed || !this.db) {
        throw new Error('ObsidianVaultIndex closed during sync.');
    }

    const pendingUpserts = [];
    for (const item of fileResults) {
        if (!item) continue;
        if (item.status === 'unchanged') {
            unchanged += 1;
        } else {
            pendingUpserts.push(item.upsert);
        }
    }

    const useSidecar = Boolean(isEphemeralDbDriver && this.embeddingCachePath && this.embedder.mode === 'openai');
    if (useSidecar && (!this._embeddingCache || this._embeddingCacheEmbedderId !== currentEmbedderId || shouldWipe)) {
        this._embeddingCache = shouldWipe
            ? new Map()
            : await readEmbeddingSidecar(this.embeddingCachePath, currentEmbedderId);
        this._embeddingCacheEmbedderId = currentEmbedderId;
        if (this._closed || !this.db) {
            throw new Error('ObsidianVaultIndex closed during sync.');
        }
    }

    const shouldUpdateEmbedderMeta = Boolean(
        !prevEmbedderRow ||
        (prevEmbedderRow.value !== currentEmbedderId &&
            (currentEmbedderId !== 'lexical:none' || this.embedder.mode === 'lexical')),
    );

    let sidecarNeedsPruneFlush = false;
    if (shouldWipe || modelChanged || deletedRows.length > 0 || pendingUpserts.length > 0 || shouldUpdateEmbedderMeta) {
        const insertPage = this.db.prepare(`
            INSERT INTO pages (
                page_id, rel_path, file_sha256, title, title_key, entity_type,
                visibility, lead_summary, rag_enabled, is_constant
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertAlias = this.db.prepare(`
            INSERT OR IGNORE INTO page_aliases (page_id, alias_key, alias_raw)
            VALUES (?, ?, ?)
        `);
        const insertTag = this.db.prepare(`
            INSERT OR IGNORE INTO page_tags (page_id, tag_key, tag_raw)
            VALUES (?, ?, ?)
        `);
        const insertKnownBy = this.db.prepare(`
            INSERT OR IGNORE INTO page_known_by (page_id, knower_key, knower_raw)
            VALUES (?, ?, ?)
        `);
        const insertSelectiveRule = this.db.prepare(`
            INSERT OR REPLACE INTO page_selective_rules (page_id, selective_logic)
            VALUES (?, ?)
        `);
        const insertSecondaryKey = this.db.prepare(`
            INSERT OR IGNORE INTO page_secondary_keys (page_id, secondary_key, secondary_raw)
            VALUES (?, ?, ?)
        `);
        const selectExistingEmbeddings = (!shouldWipe && !modelChanged)
            ? this.db.prepare(`
                SELECT s.context_header, s.raw_body, s.embedding_f32, p.title
                FROM sections s
                JOIN pages p ON p.page_id = s.page_id
                WHERE s.page_id = ? AND s.embedding_f32 IS NOT NULL
            `)
            : null;
        const compactTableExists = hasCompactProjectionsTable(this.db);
        // Preserve valid compact projections across both model switches and forced wipes
        // (invalidation is governed strictly by `source_sha256` against `raw_body`).
        const selectExistingCompactByPage = (!shouldWipe && compactTableExists)
            ? this.db.prepare(`
                SELECT c.section_id, c.source_sha256, c.mode, c.compact_body,
                       c.compact_token_estimate, c.model_id, c.updated_at
                FROM section_compact_projections c
                JOIN sections s ON s.section_id = c.section_id
                WHERE s.page_id = ?
            `)
            : null;
        const insertCompactProjection = compactTableExists
            ? this.db.prepare(`
                INSERT OR REPLACE INTO section_compact_projections (
                    section_id, source_sha256, mode, compact_body,
                    compact_token_estimate, model_id, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
            `)
            : null;
        let preservedCompactByKey = null;
        if (shouldWipe && compactTableExists) {
            const allCompactRows = this.db.prepare(`
                SELECT section_id, source_sha256, mode, compact_body,
                       compact_token_estimate, model_id, updated_at
                FROM section_compact_projections
            `).all();
            if (allCompactRows.length > 0) {
                preservedCompactByKey = new Map();
                for (const cRow of allCompactRows) {
                    preservedCompactByKey.set(`${cRow.section_id}\0${cRow.source_sha256}`, cRow);
                }
            }
        }
        const insertSection = this.db.prepare(`
            INSERT INTO sections (
                section_id, page_id, section_ord, heading_path, context_header,
                raw_body, token_estimate, embedding_f32
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertFts = this.db.prepare(`
            INSERT INTO sections_fts (rowid, section_id, title, aliases, heading_path, raw_body)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        const insertLink = this.db.prepare(`
            INSERT OR IGNORE INTO page_links (
                from_page_id, to_target_key, to_target_raw, relation_type, source_kind, section_ord
            ) VALUES (?, ?, ?, ?, ?, ?)
        `);

        this.db.exec('BEGIN IMMEDIATE;');
        try {
            if (shouldWipe) {
                this._wipeAllTables();
                this._backfillGeneration += 1;
                this._backfillPromise = null;
            } else if (modelChanged) {
                this.db.exec('UPDATE sections SET embedding_f32 = NULL;');
                this._backfillGeneration += 1;
                this._backfillPromise = null;
            }

            for (const row of deletedRows) {
                this._deletePageById(row.page_id);
                removed += 1;
            }

            for (const item of pendingUpserts) {
                const { parsed, hash, isUpdate, prevPageId } = item;
                let preservedVecByHash = null;
                if (selectExistingEmbeddings) {
                    const collectFromPage = pid => {
                        if (!pid) return;
                        for (const row of selectExistingEmbeddings.all(pid)) {
                            if (!row.embedding_f32) continue;
                            if (!preservedVecByHash) preservedVecByHash = new Map();
                            preservedVecByHash.set(
                                sectionEmbeddingHash(row.context_header, row.raw_body, this.embedder, row.title),
                                row.embedding_f32,
                            );
                        }
                    };
                    collectFromPage(prevPageId);
                    if (parsed.pageId !== prevPageId) {
                        collectFromPage(parsed.pageId);
                    }
                }
                let pagePreservedCompactByKey = preservedCompactByKey;
                if (selectExistingCompactByPage) {
                    const collectCompactFromPage = pid => {
                        if (!pid) return;
                        for (const cRow of selectExistingCompactByPage.all(pid)) {
                            if (!pagePreservedCompactByKey) pagePreservedCompactByKey = new Map();
                            pagePreservedCompactByKey.set(`${cRow.section_id}\0${cRow.source_sha256}`, cRow);
                        }
                    };
                    collectCompactFromPage(prevPageId);
                    if (parsed.pageId !== prevPageId) {
                        collectCompactFromPage(parsed.pageId);
                    }
                }
                if (prevPageId) {
                    this._deletePageById(prevPageId);
                }
                // Also guard against duplicate YAML `id` collisions across renamed files.
                this._deletePageById(parsed.pageId);

                insertPage.run(
                    parsed.pageId,
                    parsed.relPath,
                    hash,
                    parsed.title,
                    normalizeLookupKey(parsed.title),
                    parsed.entityType,
                    parsed.visibility === 'secret' ? 'secret' : 'public',
                    parsed.leadSummary,
                    parsed.ragEnabled === false ? 0 : 1,
                    parsed.constant === true ? 1 : 0,
                );

                for (const aliasRaw of parsed.aliases) {
                    const aliasKey = normalizeLookupKey(aliasRaw);
                    if (aliasKey) {
                        insertAlias.run(parsed.pageId, aliasKey, aliasRaw);
                    }
                }

                for (const tagRaw of parsed.tags) {
                    const tagKey = normalizeTagKey(tagRaw);
                    if (tagKey) {
                        insertTag.run(parsed.pageId, tagKey, tagRaw);
                    }
                }

                for (const knowerRaw of parsed.knownBy) {
                    const knowerKey = normalizeKnowerKey(knowerRaw);
                    if (knowerKey) {
                        insertKnownBy.run(parsed.pageId, knowerKey, knowerRaw);
                    }
                }

                if (
                    parsed.selectiveLogic
                    && parsed.selectiveLogic !== 'none'
                    && Array.isArray(parsed.secondaryKeys)
                    && parsed.secondaryKeys.length > 0
                ) {
                    const insertedSecondary = [];
                    for (const rawSk of parsed.secondaryKeys) {
                        const cleanSk = String(rawSk ?? '').trim();
                        if (!cleanSk) continue;
                        const skKey = normExactTarget(cleanSk) || cleanSk.toLowerCase();
                        insertSecondaryKey.run(parsed.pageId, skKey, cleanSk);
                        insertedSecondary.push(skKey);
                    }
                    if (insertedSecondary.length > 0) {
                        insertSelectiveRule.run(parsed.pageId, parsed.selectiveLogic);
                    }
                }

                const aliasesJoined = getFtsIndexableAliases(parsed).join(' | ');
                for (const sec of parsed.sections) {
                    const secHash = (useSidecar && this._embeddingCache) || preservedVecByHash
                        ? sectionEmbeddingHash(sec.contextHeader, sec.rawBody, this.embedder, parsed.title)
                        : null;
                    const cachedVec = secHash
                        ? ((useSidecar && this._embeddingCache ? this._embeddingCache.get(secHash) : null)
                            ?? (preservedVecByHash ? preservedVecByHash.get(secHash) : null)
                            ?? null)
                        : null;
                    const secRes = insertSection.run(
                        sec.sectionId,
                        parsed.pageId,
                        sec.sectionOrd,
                        sec.headingPath,
                        sec.contextHeader,
                        sec.rawBody,
                        sec.tokenEstimate,
                        cachedVec,
                    );
                    insertFts.run(
                        secRes.lastInsertRowid,
                        sec.sectionId,
                        augmentTextForFts5(parsed.title ?? ''),
                        augmentTextForFts5(aliasesJoined),
                        augmentTextForFts5(sec.headingPath ?? ''),
                        augmentTextForFts5(sec.rawBody ?? ''),
                    );
                    if (insertCompactProjection && pagePreservedCompactByKey) {
                        const rawHash = hashCompactSourceBody(sec.rawBody);
                        const savedCompact = pagePreservedCompactByKey.get(`${sec.sectionId}\0${rawHash}`);
                        if (savedCompact) {
                            insertCompactProjection.run(
                                sec.sectionId,
                                savedCompact.source_sha256,
                                savedCompact.mode,
                                savedCompact.compact_body,
                                savedCompact.compact_token_estimate,
                                savedCompact.model_id,
                                savedCompact.updated_at,
                            );
                        }
                    }
                }

                for (const link of parsed.links) {
                    insertLink.run(
                        parsed.pageId,
                        link.targetKey,
                        link.targetRaw,
                        link.relationType,
                        link.sourceKind ?? 'wikilink',
                        Number.isInteger(link.sectionOrd) ? link.sectionOrd : null,
                    );
                }

                if (isUpdate) updated += 1;
                else added += 1;
            }

            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_rowid_aligned', '1');
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_unspaced_v1', '1');
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lookup_key_v2', '1');
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('selective_rules_v1', '1');
            if (shouldUpdateEmbedderMeta) {
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedder_id', currentEmbedderId);
            }
            this.db.exec('COMMIT;');
            this._hasUnspacedFts = true;
            this._bumpMutationSeq?.();
        } catch (err) {
            this.db.exec('ROLLBACK;');
            throw err;
        }

        if (statCache) {
            for (const item of pendingUpserts) {
                if (item.stInfo) {
                    statCache.set(item.parsed.relPath, {
                        mtimeToken: item.stInfo.mtimeToken,
                        ctimeToken: item.stInfo.ctimeToken,
                        size: item.stInfo.size,
                        ino: item.stInfo.ino,
                        sha256: item.hash,
                        observedAtMs: scanStartedAtMs,
                    });
                } else {
                    statCache.delete(item.parsed.relPath);
                }
            }
        }

        if (useSidecar && this._embeddingCache && (shouldWipe || deletedRows.length > 0 || updated > 0)) {
            if (shouldWipe) {
                sidecarNeedsPruneFlush = true;
            }
            const liveHashes = new Set(
                this.db.prepare(`
                    SELECT s.context_header, s.raw_body, p.title
                    FROM sections s
                    JOIN pages p ON p.page_id = s.page_id
                `).all()
                    .map(r => sectionEmbeddingHash(r.context_header, r.raw_body, this.embedder, r.title)),
            );
            for (const hash of [...this._embeddingCache.keys()]) {
                if (!liveHashes.has(hash)) {
                    this._embeddingCache.delete(hash);
                    sidecarNeedsPruneFlush = true;
                }
            }
        }
    }

    if (!this._closed && sidecarNeedsPruneFlush && useSidecar && this._embeddingCache) {
        await writeEmbeddingSidecar(this.embeddingCachePath, currentEmbedderId, this._embeddingCache).catch(() => {});
    }

    this._lastStatSignature = preReadStatSig;
    this._lastStatCheckAt = performance.now();

    if (
        this.embedder.mode !== 'lexical'
        && (!isEphemeralDbDriver || waitForEmbeddings)
        && this.db.prepare('SELECT 1 FROM sections WHERE embedding_f32 IS NULL LIMIT 1').get()
    ) {
        const backfill = this._startEmbeddingBackfill({
            deferMs: waitForEmbeddings ? 0 : 50,
        });
        backfill.catch(() => {});
    }

    const stats = this.getStats();
    return {
        ...stats,
        added,
        updated,
        removed,
        unchanged,
        embedderId: currentEmbedderId,
        syncMs: Number((performance.now() - t0).toFixed(2)),
    };
}

async function scanVaultFilesWithStats(vaultDir, relPaths = null) {
    const scanStartedAtMs = Date.now();
    const files = Array.isArray(relPaths) ? relPaths : await walkMarkdownFiles(vaultDir);
    const parts = new Array(files.length);
    const statByRel = new Map();
    const STAT_CONCURRENCY = 32;
    for (let offset = 0; offset < files.length; offset += STAT_CONCURRENCY) {
        const slice = files.slice(offset, offset + STAT_CONCURRENCY);
        await Promise.all(slice.map(async (rel, idx) => {
            try {
                const st = await stat(path.join(vaultDir, rel), { bigint: true });
                const mtimeToken = st.mtimeNs !== undefined ? st.mtimeNs : st.mtimeMs;
                const ctimeToken = st.ctimeNs !== undefined ? st.ctimeNs : (st.ctimeMs ?? mtimeToken);
                const mtimeMsNum = typeof st.mtimeNs === 'bigint'
                    ? Number(st.mtimeNs / 1_000_000n)
                    : (typeof st.mtimeNs === 'number' && Number.isFinite(st.mtimeNs)
                        ? st.mtimeNs / 1_000_000
                        : Number(st.mtimeMs));
                const size = st.size;
                const ino = st.ino ?? 0;
                parts[offset + idx] = `${rel}:${size}:${mtimeToken}:${ino}`;
                statByRel.set(rel, {
                    mtimeToken,
                    ctimeToken,
                    mtimeMsNum,
                    size,
                    ino,
                });
            } catch {
                parts[offset + idx] = null;
            }
        }));
    }
    return {
        scanStartedAtMs,
        diskRelPaths: files,
        statByRel,
        statSig: parts.filter(Boolean).join('|'),
    };
}

export async function scanVaultFiles(relPaths = null) {
    return scanVaultFilesWithStats(this.vaultDir, relPaths);
}

export async function computeVaultStatSignature(relPaths = null) {
    const { statSig } = await scanVaultFilesWithStats(this.vaultDir, relPaths);
    return statSig;
}

/**
 * Sub-millisecond `(relPath, size, mtimeNs, ino)` freshness check (throttled to 200ms)
 * so external Obsidian atomic-rename saves, newly created subdirectories, WSL2, and
 * Linux container mounts always hot-sync reliably before a query runs.
 */
export async function ensureVaultFresh({ throttleMs = 200, requireEmbeddings = true } = {}) {
    if (this._closed || this.readOnly) return false;
    let changed = false;
    if (this._syncPromise) {
        await this._syncPromise;
        changed = !this._closed;
    } else if (this._freshPromise) {
        changed = await this._freshPromise;
    } else if (this._lastStatSignature !== null && (performance.now() - this._lastStatCheckAt) < throttleMs) {
        changed = false;
    } else {
        const freshP = (async () => {
            if (this._closed) return false;
            const seqBeforeScan = this._syncSeq ?? 0;
            const scanned = await (typeof this._scanVaultFiles === 'function'
                ? this._scanVaultFiles()
                : scanVaultFilesWithStats(this.vaultDir));
            if (this._closed) return false;
            if ((this._syncSeq ?? 0) !== seqBeforeScan) {
                if (this._syncPromise) {
                    await this._syncPromise;
                    return !this._closed;
                }
                return true;
            }
            this._lastStatCheckAt = performance.now();
            if (scanned.statSig !== this._lastStatSignature) {
                await this.syncVault({
                    waitForEmbeddings: requireEmbeddings,
                    _prescanned: !this._syncPromise ? scanned : null,
                });
                return true;
            }
            return false;
        })().finally(() => {
            if (this._freshPromise === freshP) {
                this._freshPromise = null;
            }
        });
        this._freshPromise = freshP;
        changed = await freshP;
    }

    if (!this._closed && requireEmbeddings && this.embedder.mode !== 'lexical') {
        if (this._backfillPromise) {
            this._wakeBackfill();
            await this._backfillPromise;
        }
        if (
            !this._closed
            && this.db
            && !this.embedder.fallbackReason
            && this.db.prepare('SELECT 1 FROM sections WHERE embedding_f32 IS NULL LIMIT 1').get()
        ) {
            await this._startEmbeddingBackfill({ deferMs: 0 });
        }
    }
    return changed;
}

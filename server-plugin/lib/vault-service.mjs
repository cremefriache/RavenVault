/**
 * RavenVault Server Plugin vault lifecycle, embedder resolution, multi-tier lookup, and identity service.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
    lstat,
    mkdir,
    readFile,
    realpath,
} from 'node:fs/promises';
import path from 'node:path';
import { isEphemeralDbDriver } from '../core/db-driver.mjs';
import {
    buildDiagnosticSafeKestrelId,
    createVaultEmbedder,
    resolveEmbedderProfile,
} from '../core/embedder.mjs';
import { estimateTokens, normalizeLookupKey } from '../core/markdown-parser.mjs';
import {
    ensureLegacyStorageMigrated,
    getDefaultHostDirs,
    isAdminAuthorized,
    RUNTIME_CAPABILITIES,
} from '../core/runtime.mjs';
import { ObsidianVaultIndex } from '../core/vault-index.mjs';
import {
    ALLOWED_EMBEDDER_MODES,
    ALLOWED_EMBEDDER_SECRET_KEYS,
    SAFE_VAULT_ID_RE,
    TIER_PRECEDENCE,
} from '../context.mjs';
import {
    assertPathUnderRoot,
    getAllowedExternalDirsRaw,
    getUserIndexRoot,
    getUserVaultsRoot,
    getVaultEmbeddingCachePath,
    getVaultMetaPath,
    parseOptionalCharacterMode,
    parseOptionalNullableString,
    parseOptionalStringArrayArg,
    readVaultMeta,
    validateEmbedderApiBaseUrl,
} from './path-guard.mjs';

export function createVaultService(ctx) {
    const {
        openIndexes,
        pendingOpens,
        dbOpenLocks,
        sharedEmbedders,
        counters,
        withDbOpenLock,
        acquireEntryLease,
        drainAndCloseEntry,
    } = ctx;

    function normalizeEmbedderMode(rawMode, { strictLocalTransformers = false } = {}) {
        const allowLocal = Boolean(RUNTIME_CAPABILITIES.localKestrel ?? RUNTIME_CAPABILITIES.localTransformers);
        const defaultMode = allowLocal ? 'kestrel' : 'lexical';
        if (rawMode === undefined || rawMode === null || (typeof rawMode === 'string' && rawMode.trim() === '')) {
            return defaultMode;
        }
        const normalized = String(rawMode).trim().toLowerCase();
        if (ALLOWED_EMBEDDER_MODES.has(normalized)) {
            const canonical = (normalized === 'transformers' || normalized === 'gguf')
                ? 'kestrel'
                : normalized;
            if (canonical === 'kestrel' && !allowLocal) {
                if (strictLocalTransformers) {
                    const err = new Error(
                        'Local Kestrel WASM embeddings are unavailable in browser/NimoFramework mode; choose lexical or OpenAI-compatible embeddings.',
                    );
                    err.statusCode = 501;
                    throw err;
                }
                return 'lexical';
            }
            return canonical;
        }
        const err = new Error(`Invalid embedderMode '${rawMode}'. Allowed values: 'kestrel', 'lexical', 'openai'.`);
        err.statusCode = 400;
        throw err;
    }

    function normalizeEmbedderSecretKey(rawKey) {
        if (rawKey === undefined || rawKey === null) {
            return '';
        }
        const normalized = String(rawKey).trim();
        if (ALLOWED_EMBEDDER_SECRET_KEYS.has(normalized)) {
            return normalized;
        }
        const err = new Error(
            `Invalid embedderSecretKey '${rawKey}'. Allowed values: '', 'api_key_openai', 'api_key_openrouter', 'api_key_custom'.`,
        );
        err.statusCode = 400;
        throw err;
    }

    async function resolveEmbedderApiKey(req, rawSecretKey) {
        const secretKey = normalizeEmbedderSecretKey(rawSecretKey);
        let resolvedKey = '';

        if (secretKey) {
            const userRoot = req?.user?.directories?.root;
            if (!userRoot) {
                const err = new Error('Missing authenticated user directories on request.');
                err.statusCode = 401;
                throw err;
            }
            const secretsPath = await assertPathUnderRoot(userRoot, path.join(userRoot, 'secrets.json'));
            let st = null;
            try {
                st = await lstat(secretsPath);
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
            if (st) {
                if (st.isSymbolicLink()) {
                    const err = new Error('Refusing symbolic link for secrets.json.');
                    err.statusCode = 400;
                    throw err;
                }
                if (!st.isFile()) {
                    const err = new Error('secrets.json must be a regular file.');
                    err.statusCode = 400;
                    throw err;
                }
                const rawSecrets = await readFile(secretsPath, 'utf8');
                let parsedSecrets;
                try {
                    parsedSecrets = JSON.parse(rawSecrets);
                } catch {
                    parsedSecrets = null;
                }
                if (parsedSecrets && typeof parsedSecrets === 'object') {
                    const bucket = parsedSecrets[secretKey];
                    if (Array.isArray(bucket)) {
                        const activeEntry = bucket.find(entry => entry?.active === true && typeof entry?.value === 'string');
                        if (activeEntry?.value) {
                            resolvedKey = activeEntry.value;
                        }
                    } else if (typeof bucket === 'string') {
                        resolvedKey = bucket;
                    }
                }
            }
        }

        if (!resolvedKey) {
            resolvedKey = String(
                process.env.RAVENVAULT_EMBEDDER_API_KEY
                || process.env.ST_VAULT_RAG_EMBEDDER_API_KEY
                || '',
            );
        }

        return resolvedKey;
    }

    async function resolveEmbedderOptions(req, raw = {}, { strictLocalTransformers = false } = {}) {
        const mode = normalizeEmbedderMode(raw?.embedderMode, { strictLocalTransformers });
        const secretKey = normalizeEmbedderSecretKey(raw?.embedderSecretKey);
        const rawModel = typeof raw?.embedderModel === 'string' ? raw.embedderModel.trim() : '';

        if (mode === 'openai') {
            const apiBaseUrl = await validateEmbedderApiBaseUrl(req, raw?.embedderApiUrl);
            const apiKey = await resolveEmbedderApiKey(req, secretKey);
            const model = rawModel;
            const secretHash = createHash('sha256').update(`${secretKey}\0${apiKey}`).digest('hex').slice(0, 12);
            return {
                mode,
                model,
                apiBaseUrl,
                apiKey,
                secretKey,
                signature: `openai:${apiBaseUrl}:${model || 'default'}:${secretHash}`,
            };
        }

        if (mode === 'kestrel') {
            const profile = resolveEmbedderProfile(rawModel, { mode: 'kestrel' });
            const canonicalSignature = buildDiagnosticSafeKestrelId(profile);
            return {
                mode: 'kestrel',
                model: rawModel,
                apiBaseUrl: '',
                apiKey: '',
                secretKey: '',
                signature: canonicalSignature,
            };
        }

        return {
            mode: 'lexical',
            model: '',
            apiBaseUrl: '',
            apiKey: '',
            secretKey: '',
            signature: 'lexical:none',
        };
    }

    function extractEmbedderPayload(raw = {}) {
        return {
            embedderMode: raw?.embedderMode,
            embedderModel: raw?.embedderModel,
            embedderApiUrl: raw?.embedderApiUrl,
            embedderSecretKey: raw?.embedderSecretKey,
        };
    }

    /**
     * Non-transitive cross-tier identity resolution using Track R1's strict 4-tier precedence
     * `ObsidianVaultIndex.prototype.resolveCanonicalIdentitySql(seed)`:
     *   Pass 1: Single-hop `resolveCanonicalIdentitySql(seed)` on each vault for every direct seed.
     *   Pass 2: Propagates ONLY canonical `title_key`/`page_id` from unambiguous single-page matches
     *           to OTHER vault tiers (never re-querying raw or shared aliases back into the same vault).
     */
    function lookupPageTitleKey(idx, pageId) {
        if (!idx?.db || !pageId) return '';
        try {
            return String(idx.db.prepare('SELECT title_key FROM pages WHERE page_id = ?').get(pageId)?.title_key ?? '').trim();
        } catch {
            return '';
        }
    }

    function hasConflictingClaimAcrossIndexes(indexes, canonicalTitleKeys, candidateKey) {
        if (!candidateKey || canonicalTitleKeys.has(candidateKey)) return false;
        for (const idx of indexes) {
            if (!idx?.db) continue;
            try {
                const rows = idx.db.prepare(`
                    SELECT DISTINCT p.title_key
                    FROM pages p
                    LEFT JOIN page_aliases pa ON pa.page_id = p.page_id
                    WHERE p.page_id = ?
                       OR LOWER(p.rel_path) = ?
                       OR p.title_key = ?
                       OR pa.alias_key = ?
                `).all(candidateKey, candidateKey, candidateKey, candidateKey);
                for (const row of rows) {
                    const tk = String(row?.title_key ?? '').trim();
                    if (tk && !canonicalTitleKeys.has(tk)) {
                        return true;
                    }
                }
            } catch {
                // Ignore lookup errors on non-standard mock indexes.
            }
        }
        return false;
    }

    function resolveIdentityKeysAcrossIndexes(indexes, seedNames = []) {
        const validIndexes = (Array.isArray(indexes) ? indexes : []).filter(idx => idx && !idx._closed && idx.db);
        const seedKeys = new Set();
        const resolved = new Set();
        const cleanSeeds = [];
        const seenSeedKeys = new Set();
        for (const raw of seedNames) {
            const clean = String(raw ?? '').trim();
            const key = normalizeLookupKey(clean);
            if (!clean || !key) continue;
            seedKeys.add(key);
            resolved.add(key);
            if (!seenSeedKeys.has(key)) {
                seenSeedKeys.add(key);
                cleanSeeds.push(clean);
            }
        }
        if (validIndexes.length === 0 || cleanSeeds.length === 0) {
            return resolved;
        }

        const canonicalTitleKeys = new Set();
        // Pass 1: Strict 4-tier single-hop resolution per index.
        const crossTierBridges = [];
        const candidateDerivedKeys = new Set();
        for (let i = 0; i < validIndexes.length; i++) {
            const idx = validIndexes[i];
            for (const seed of cleanSeeds) {
                const { keys, canonicalBridgeKeys, matchedPageIds } = idx.resolveCanonicalIdentitySql(seed);
                const sourceTitleKey = Array.isArray(matchedPageIds) && matchedPageIds.length === 1
                    ? lookupPageTitleKey(idx, matchedPageIds[0])
                    : '';
                if (sourceTitleKey) {
                    canonicalTitleKeys.add(sourceTitleKey);
                    resolved.add(sourceTitleKey);
                }
                for (const k of keys) {
                    if (k) candidateDerivedKeys.add(k);
                }
                for (const bridgeKey of canonicalBridgeKeys) {
                    if (bridgeKey) {
                        crossTierBridges.push({ sourceIdx: i, key: bridgeKey, sourceTitleKey });
                    }
                }
            }
        }

        // Pass 2: Cross-tier canonical bridge strictly to OTHER vaults, rejecting bridges where
        // source and target pages have disagreeing non-empty `title_key`s (H1 cross-tier page_id guard).
        if (validIndexes.length > 1 && crossTierBridges.length > 0) {
            const seenBridge = new Set();
            for (const { sourceIdx, key, sourceTitleKey } of crossTierBridges) {
                for (let j = 0; j < validIndexes.length; j++) {
                    if (j === sourceIdx) continue;
                    const dedupe = `${j}::${key}::${sourceTitleKey}`;
                    if (seenBridge.has(dedupe)) continue;
                    seenBridge.add(dedupe);
                    const bridged = validIndexes[j].resolveCanonicalIdentitySql(key);
                    const targetTitleKey = Array.isArray(bridged.matchedPageIds) && bridged.matchedPageIds.length === 1
                        ? lookupPageTitleKey(validIndexes[j], bridged.matchedPageIds[0])
                        : '';
                    if (sourceTitleKey && targetTitleKey && sourceTitleKey !== targetTitleKey) {
                        continue;
                    }
                    if (targetTitleKey) {
                        canonicalTitleKeys.add(targetTitleKey);
                        resolved.add(targetTitleKey);
                    }
                    for (const discovered of bridged.keys) {
                        if (discovered) candidateDerivedKeys.add(discovered);
                    }
                }
            }
        }

        for (const k of candidateDerivedKeys) {
            if (seedKeys.has(k) || canonicalTitleKeys.has(k)) {
                resolved.add(k);
                continue;
            }
            if (validIndexes.length > 1 && canonicalTitleKeys.size > 0
                && hasConflictingClaimAcrossIndexes(validIndexes, canonicalTitleKeys, k)) {
                continue;
            }
            resolved.add(k);
        }

        return resolved;
    }

    function clampMergedPromptToTokenBudget(staticPrompt, episodicPrompt, maxTokens) {
        const joined = [staticPrompt, episodicPrompt].filter(Boolean).join('\n\n');
        if (!joined || estimateTokens(joined) <= maxTokens) {
            return joined;
        }
        if (staticPrompt && episodicPrompt && estimateTokens(episodicPrompt) < maxTokens) {
            const codePoints = Array.from(staticPrompt);
            let lo = 0;
            let hi = codePoints.length;
            let bestStatic = '';
            while (lo <= hi) {
                const mid = Math.floor((lo + hi) / 2);
                const candStatic = mid < codePoints.length
                    ? `${codePoints.slice(0, mid).join('').trimEnd()}...`
                    : codePoints.join('');
                const candMerged = candStatic ? `${candStatic}\n\n${episodicPrompt}` : episodicPrompt;
                if (estimateTokens(candMerged) <= maxTokens) {
                    bestStatic = candStatic;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            const trimmedMerged = bestStatic ? `${bestStatic}\n\n${episodicPrompt}` : episodicPrompt;
            if (estimateTokens(trimmedMerged) <= maxTokens) {
                return trimmedMerged;
            }
        }
        const allChars = Array.from(joined);
        let lo = 0;
        let hi = allChars.length;
        let best = '';
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const slice = allChars.slice(0, mid).join('');
            if (estimateTokens(slice) <= maxTokens) {
                best = slice;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return best;
    }

    async function resolveVaultPaths(req, rawVaultId = 'default', externalPath = '') {
        await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
        const indexRoot = getUserIndexRoot(req);
        if (!isEphemeralDbDriver) {
            await mkdir(indexRoot, { recursive: true });
        }

        if (externalPath && String(externalPath).trim()) {
            if (!RUNTIME_CAPABILITIES.externalVaultPaths) {
                const err = new Error('External vault paths are not supported in browser/NimoFramework mode.');
                err.statusCode = 403;
                throw err;
            }
            if (!(await isAdminAuthorized(req))) {
                const err = new Error('Admin privileges are required to access external vault directories.');
                err.statusCode = 403;
                throw err;
            }

            const rawAllowed = getAllowedExternalDirsRaw();
            const allowedRoots = rawAllowed.split(path.delimiter).map(s => s.trim()).filter(Boolean);
            if (allowedRoots.length === 0) {
                const err = new Error('External vault paths are disabled unless RAVENVAULT_EXTERNAL_DIRS is set.');
                err.statusCode = 403;
                throw err;
            }

            let verifiedDir = null;
            for (const allowedRoot of allowedRoots) {
                try {
                    verifiedDir = await assertPathUnderRoot(allowedRoot, externalPath, { allowEqual: true });
                    break;
                } catch {
                    // Check next allowed root.
                }
            }
            if (!verifiedDir) {
                const err = new Error('External vault path is not inside RAVENVAULT_EXTERNAL_DIRS.');
                err.statusCode = 403;
                throw err;
            }

            let extStat;
            try {
                extStat = await lstat(verifiedDir);
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    const notFound = new Error('External vault directory does not exist.');
                    notFound.statusCode = 404;
                    throw notFound;
                }
                throw err;
            }
            if (!extStat.isDirectory()) {
                const notDir = new Error('External vault path must be an existing directory.');
                notDir.statusCode = 400;
                throw notDir;
            }
            const realVerifiedDir = await realpath(verifiedDir);

            const extHash = createHash('sha256').update(realVerifiedDir).digest('hex').slice(0, 16);
            const extDbPath = await assertPathUnderRoot(indexRoot, path.join(indexRoot, `ext_${extHash}.sqlite`));
            return {
                vaultId: `ext_${extHash}`,
                vaultDir: realVerifiedDir,
                dbPath: extDbPath,
                isExternal: true,
            };
        }

        if (rawVaultId !== undefined && rawVaultId !== null && typeof rawVaultId !== 'string') {
            const err = new Error('Invalid vaultId: must be a string.');
            err.statusCode = 400;
            throw err;
        }
        const vaultId = String(rawVaultId || 'default').trim();
        if (!SAFE_VAULT_ID_RE.test(vaultId)) {
            const err = new Error(`Invalid vaultId '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
            err.statusCode = 400;
            throw err;
        }

        const vaultsRoot = getUserVaultsRoot(req);
        await mkdir(vaultsRoot, { recursive: true });
        const rawVaultDir = path.join(vaultsRoot, vaultId);
        let rawVaultStat = null;
        try {
            rawVaultStat = await lstat(rawVaultDir);
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
        }
        if (rawVaultStat && (rawVaultStat.isSymbolicLink() || !rawVaultStat.isDirectory())) {
            const err = new Error(`Refusing symbolic link or non-directory vault '${vaultId}'.`);
            err.statusCode = 400;
            throw err;
        }
        const vaultDir = await assertPathUnderRoot(vaultsRoot, rawVaultDir);
        const dbPath = await assertPathUnderRoot(indexRoot, path.join(indexRoot, `${vaultId}.sqlite`));
        return { vaultId, vaultDir, dbPath, isExternal: false };
    }

    async function acquireVaultIndexWithResolved(req, resolved, emb, { requireEmbeddings = true } = {}) {
        const cacheKey = `${resolved.dbPath}::${emb.signature}`;

        if (!dbOpenLocks.has(resolved.dbPath) && openIndexes.has(cacheKey)) {
            const entry = openIndexes.get(cacheKey);
            return { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
        }

        return withDbOpenLock(resolved.dbPath, async () => {
            const existing = openIndexes.get(cacheKey);
            if (existing) {
                return { idx: existing.idx, resolved, release: acquireEntryLease(existing) };
            }

            const matchingPending = [];
            for (const [key, promise] of pendingOpens.entries()) {
                if (key.startsWith(`${resolved.dbPath}::`)) {
                    matchingPending.push(promise.catch(() => null));
                }
            }
            if (matchingPending.length > 0) {
                await Promise.allSettled(matchingPending);
            }

            const toEvict = [];
            for (const [key, oldEntry] of openIndexes.entries()) {
                if (oldEntry.idx.dbPath === resolved.dbPath || key.startsWith(`${resolved.dbPath}::`)) {
                    openIndexes.delete(key);
                    toEvict.push(oldEntry);
                }
            }
            if (toEvict.length > 0) {
                await Promise.all(toEvict.map(drainAndCloseEntry));
            }

            let pending = pendingOpens.get(cacheKey);
            if (!pending) {
                pending = (async () => {
                    const hostDirs = getDefaultHostDirs();
                    const embedder = createVaultEmbedder({
                        mode: emb.mode,
                        model: emb.model,
                        apiBaseUrl: emb.apiBaseUrl,
                        apiKey: emb.apiKey,
                        cacheDir: process.env.ST_TRANSFORMERS_CACHE_DIR || null,
                        allowLexicalFallback: true,
                        hostDirs,
                    });
                    const embeddingCachePath = emb.mode === 'openai'
                        ? await getVaultEmbeddingCachePath(req, resolved.vaultId)
                        : null;
                    const created = new ObsidianVaultIndex({
                        vaultDir: resolved.vaultDir,
                        dbPath: resolved.dbPath,
                        embedder,
                        candidateHostDirs: hostDirs,
                        createMissingVaultDir: !resolved.isExternal,
                        embeddingCachePath,
                    });
                    try {
                        await created.open();
                        await created.syncVault({ waitForEmbeddings: requireEmbeddings });
                        created.startWatcher();
                        const entry = {
                            idx: created,
                            resolved,
                            inFlight: 0,
                            drainWaiters: [],
                        };
                        openIndexes.set(cacheKey, entry);
                        return entry;
                    } catch (err) {
                        await Promise.resolve(created.close()).catch(() => {});
                        throw err;
                    }
                })().finally(() => {
                    if (pendingOpens.get(cacheKey) === pending) {
                        pendingOpens.delete(cacheKey);
                    }
                });
                pendingOpens.set(cacheKey, pending);
            }
            const entry = await pending;
            return { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
        });
    }

    async function acquireVaultIndex(req, {
        vaultId = 'default',
        externalPath = '',
        embedderMode = undefined,
        embedderModel = '',
        embedderApiUrl = '',
        embedderSecretKey = '',
        requireEmbeddings = !isEphemeralDbDriver,
    } = {}) {
        const emb = await resolveEmbedderOptions(req, {
            embedderMode,
            embedderModel,
            embedderApiUrl,
            embedderSecretKey,
        });
        const resolved = await resolveVaultPaths(req, vaultId, externalPath);
        return acquireVaultIndexWithResolved(req, resolved, emb, { requireEmbeddings });
    }

    async function withVaultIndex(req, options, fn) {
        const lease = await acquireVaultIndex(req, options);
        try {
            return await fn(lease);
        } finally {
            lease.release();
        }
    }

    /**
     * Opens an existing vault index strictly without creating directories, DB files,
     * WAL sidecars, or sync mutations. Reuses an already-open RW handle when cached;
     * on native Node cold-opens `{ readOnly: true }` (closing in `finally`); on Nimo
     * ephemeral `:memory:` returns `idx: null` when not already cached.
     */
    async function withExistingVaultIndex(req, { vaultId = 'default', externalPath = '' } = {}, fn) {
        const resolved = await preflightExistingVaultPaths(req, vaultId, externalPath, { noCreate: true });
        if (!resolved) {
            const notFound = new Error(`Vault '${String(vaultId || 'default').trim()}' not found.`);
            notFound.statusCode = 404;
            throw notFound;
        }
        let cachedLease = null;
        if (!dbOpenLocks.has(resolved.dbPath)) {
            for (const entry of openIndexes.values()) {
                if (entry.idx.dbPath === resolved.dbPath && !entry.idx._closed) {
                    cachedLease = { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
                    break;
                }
            }
        }
        if (!cachedLease) {
            await withDbOpenLock(resolved.dbPath, async () => {
                for (const entry of openIndexes.values()) {
                    if (entry.idx.dbPath === resolved.dbPath && !entry.idx._closed) {
                        cachedLease = { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
                        break;
                    }
                }
            });
        }
        if (cachedLease) {
            try {
                return await fn({ idx: cachedLease.idx, resolved: cachedLease.resolved, coldReadOnly: false });
            } finally {
                cachedLease.release();
            }
        }
        if (isEphemeralDbDriver || !existsSync(resolved.dbPath)) {
            return await fn({ idx: null, resolved, coldReadOnly: true });
        }
        const created = new ObsidianVaultIndex({
            vaultDir: resolved.vaultDir,
            dbPath: resolved.dbPath,
            embedder: createVaultEmbedder({ mode: 'lexical' }),
            candidateHostDirs: getDefaultHostDirs(),
            createMissingVaultDir: false,
            readOnly: true,
        });
        try {
            await created.open({ readOnly: true });
            return await fn({ idx: created, resolved, coldReadOnly: true });
        } finally {
            await Promise.resolve(created.close()).catch(() => {});
        }
    }

    async function acquireExistingOrOpenVaultIndex(req, resolved, fallbackEmb, { requireEmbeddings = false } = {}) {
        if (!dbOpenLocks.has(resolved.dbPath)) {
            for (const entry of openIndexes.values()) {
                if (entry.idx.dbPath === resolved.dbPath && !entry.idx._closed) {
                    return { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
                }
            }
        }
        let existingLease = null;
        await withDbOpenLock(resolved.dbPath, async () => {
            for (const entry of openIndexes.values()) {
                if (entry.idx.dbPath === resolved.dbPath && !entry.idx._closed) {
                    existingLease = { idx: entry.idx, resolved, release: acquireEntryLease(entry) };
                    return;
                }
            }
        });
        if (existingLease) return existingLease;
        return acquireVaultIndexWithResolved(req, resolved, fallbackEmb, { requireEmbeddings });
    }

    async function resolveMutationResyncEmbedder(req, rawBody = {}) {
        const embPayload = extractEmbedderPayload(rawBody);
        const hasAnyExplicitEmb = (
            (embPayload.embedderMode !== undefined && embPayload.embedderMode !== null && String(embPayload.embedderMode).trim() !== '')
            || (embPayload.embedderModel !== undefined && embPayload.embedderModel !== null && String(embPayload.embedderModel).trim() !== '')
            || (embPayload.embedderApiUrl !== undefined && embPayload.embedderApiUrl !== null && String(embPayload.embedderApiUrl).trim() !== '')
            || (embPayload.embedderSecretKey !== undefined && embPayload.embedderSecretKey !== null && String(embPayload.embedderSecretKey).trim() !== '')
        );
        return resolveEmbedderOptions(req, hasAnyExplicitEmb ? embPayload : { embedderMode: 'lexical' });
    }

    async function resyncVaultAfterMutation(req, resolvedVault, validatedEmb) {
        const lease = await acquireExistingOrOpenVaultIndex(req, resolvedVault, validatedEmb, { requireEmbeddings: false });
        try {
            return await lease.idx.syncVault();
        } finally {
            lease.release();
        }
    }

    /**
     * Helper to lease any existing mounted vault indexes specified in a request body (`tiers`,
     * `vaultId`, `chatVaultId`, `charVaultId`, `globalVaultId`, `externalPath`) without creating
     * missing vault directories.
     */
    async function withOptionalExistingVaultIndexes(req, body = {}, fn) {
        if (body?.tiers !== undefined && !Array.isArray(body.tiers)) {
            const err = new Error('tiers must be an array when provided.');
            err.statusCode = 400;
            throw err;
        }

        const candidateSpecs = [];
        if (Array.isArray(body?.tiers) && body.tiers.length > 0) {
            const validated = validateTierItems(req, body.tiers);
            for (const item of validated) {
                candidateSpecs.push({ vaultId: item.vaultId, externalPath: item.externalPath });
            }
        } else {
            const ext = parseOptionalNullableString(body?.externalPath, 'externalPath').trim();
            const tierFields = [
                { field: 'chatVaultId', val: body?.chatVaultId },
                { field: 'charVaultId', val: body?.charVaultId },
                { field: 'globalVaultId', val: body?.globalVaultId },
                ...(ext ? [] : [{ field: 'vaultId', val: body?.vaultId }]),
            ];
            for (const { field, val } of tierFields) {
                const clean = parseOptionalNullableString(val, field).trim();
                if (clean) {
                    candidateSpecs.push({ vaultId: clean, externalPath: '' });
                }
            }
            if (ext) {
                candidateSpecs.push({ vaultId: '', externalPath: ext });
            }
        }

        if (candidateSpecs.length === 0) {
            return fn([]);
        }

        const resolvedSpecs = [];
        const seenDbPaths = new Set();
        for (const spec of candidateSpecs) {
            const resolved = await preflightExistingVaultPaths(req, spec.vaultId, spec.externalPath);
            if (!resolved || seenDbPaths.has(resolved.dbPath)) continue;
            seenDbPaths.add(resolved.dbPath);
            resolvedSpecs.push(resolved);
        }
        if (resolvedSpecs.length === 0) {
            return fn([]);
        }

        const embPayload = extractEmbedderPayload(body);
        const hasExplicitEmb = embPayload.embedderMode !== undefined && embPayload.embedderMode !== null && String(embPayload.embedderMode).trim() !== '';
        const fallbackEmb = await resolveEmbedderOptions(req, hasExplicitEmb ? embPayload : { embedderMode: 'lexical' });

        const acquireOrder = [...resolvedSpecs].sort((a, b) => a.dbPath.localeCompare(b.dbPath));
        const leases = [];
        try {
            for (const resolved of acquireOrder) {
                const lease = await acquireExistingOrOpenVaultIndex(req, resolved, fallbackEmb, { requireEmbeddings: false });
                leases.push(lease);
            }
            await Promise.all(leases.map(l => l.idx.ensureFresh({ requireEmbeddings: false })));
            return await fn(leases);
        } finally {
            for (const lease of leases) {
                lease.release();
            }
        }
    }

    /**
     * Collects epistemic-safe known entity titles/aliases from configured vaults for episodic
     * extraction prompts, filtering strictly via SQL `queryAllowedPageIdsSql` + non-transitive
     * cross-vault `resolveIdentityKeysAcrossIndexes` so unauthorized `visibility: secret` vault
     * titles NEVER leak.
     *
     * When `structured: true`, returns canonical `{ name, aliases }` records deduplicated by
     * `normalizeLookupKey(page.title)` (merging unique aliases across mounted vaults).
     * When `includeKnowerKeys: true`, returns `{ entities, authorizedKnowerKeys }` in the same
     * single vault lease.
     */
    async function collectEpistemicSafeKnownEntities(
        req,
        body = {},
        { structured = false, includeKnowerKeys = false } = {},
    ) {
        const characterMode = parseOptionalCharacterMode(body?.characterMode);
        const activeCharacter = parseOptionalNullableString(body?.activeCharacter, 'activeCharacter').trim();
        const presentCharacters = parseOptionalStringArrayArg(body?.presentCharacters, 'presentCharacters');
        const extraDisabledPaths = [
            ...parseOptionalStringArrayArg(body?.disabledPaths, 'disabledPaths'),
            ...parseOptionalStringArrayArg(body?.disabledRelPaths, 'disabledRelPaths'),
        ];

        return withOptionalExistingVaultIndexes(req, body, async leases => {
            if (leases.length === 0) {
                return includeKnowerKeys
                    ? { entities: [], authorizedKnowerKeys: [] }
                    : [];
            }
            const indexes = leases.map(l => l.idx);

            // Strict epistemic seed:
            // - In `character` mode: ONLY `activeCharacter` (anti-spoofing: never presentCharacters!).
            // - In `world_narrator` mode: ONLY authoritative `presentCharacters` (empty -> zero secrets).
            const identitySeeds = characterMode === 'world_narrator'
                ? presentCharacters
                : (activeCharacter ? [activeCharacter] : []);
            const authorizedKnowerKeys = resolveIdentityKeysAcrossIndexes(indexes, identitySeeds);

            const flatStrings = [];
            const seenFlatKeys = new Set();
            const pushFlatEntity = rawName => {
                const clean = String(rawName ?? '').trim();
                const key = normalizeLookupKey(clean);
                if (!clean || !key || seenFlatKeys.has(key)) return;
                seenFlatKeys.add(key);
                flatStrings.push(clean);
            };

            const canonicalByKey = new Map();
            const recordCanonicalPage = (rawTitle, rawAliases = []) => {
                const cleanTitle = String(rawTitle ?? '').trim();
                const titleKey = normalizeLookupKey(cleanTitle);
                if (!cleanTitle || !titleKey) return;
                let entry = canonicalByKey.get(titleKey);
                if (!entry) {
                    entry = {
                        name: cleanTitle,
                        aliases: [],
                        aliasKeys: new Set([titleKey]),
                    };
                    canonicalByKey.set(titleKey, entry);
                }
                if (Array.isArray(rawAliases)) {
                    for (const rawAlias of rawAliases) {
                        const cleanAlias = String(rawAlias ?? '').trim();
                        const aliasKey = normalizeLookupKey(cleanAlias);
                        if (!cleanAlias || !aliasKey || entry.aliasKeys.has(aliasKey)) continue;
                        entry.aliasKeys.add(aliasKey);
                        entry.aliases.push(cleanAlias);
                    }
                }
            };

            for (const lease of leases) {
                const metaPath = await getVaultMetaPath(req, lease.resolved.vaultId);
                const meta = await readVaultMeta(metaPath);
                const disabledRelPaths = [...new Set([...meta.disabledRelPaths, ...extraDisabledPaths])];
                const allowedPageIds = new Set(lease.idx.queryAllowedPageIdsSql({
                    characterMode: 'character',
                    activeIdentityKeys: authorizedKnowerKeys,
                    disabledRelPaths,
                }));
                if (allowedPageIds.size === 0) continue;

                for (const page of lease.idx.listPagesWithSummary()) {
                    if (!allowedPageIds.has(page.page_id)) continue;
                    if (structured) {
                        recordCanonicalPage(page.title, page.aliases);
                    } else {
                        pushFlatEntity(page.title);
                        for (const alias of page.aliases) {
                            pushFlatEntity(alias);
                        }
                    }
                }
            }

            const entities = structured
                ? [...canonicalByKey.values()].map(({ name, aliases }) => ({ name, aliases }))
                : flatStrings;

            if (includeKnowerKeys) {
                return {
                    entities,
                    authorizedKnowerKeys: [...authorizedKnowerKeys],
                };
            }
            return entities;
        });
    }

    /**
     * Collects entity identity keys (title, page_id, filename stem, and aliases) from any
     * configured sibling vault tiers (`tiers`, `chatVaultId`, `charVaultId`, `groupVaultId`,
     * `globalVaultId`, `siblingVaultIds`) plus explicit `body.externalEntityKeys`, excluding
     * `targetVault` itself so `prepareMemoryConsolidation` / `consolidateMemory` never
     * mis-fallback split-tier subjects onto `targetVault` `objectKey` notes (`[H5]`).
     */
    async function collectSiblingTierEntityKeys(req, body = {}, targetVault = null) {
        const explicitKeys = parseOptionalStringArrayArg(body?.externalEntityKeys, 'externalEntityKeys');
        const siblingVaultIds = parseOptionalStringArrayArg(body?.siblingVaultIds, 'siblingVaultIds');
        if (body?.tiers !== undefined && !Array.isArray(body.tiers)) {
            const err = new Error('tiers must be an array when provided.');
            err.statusCode = 400;
            throw err;
        }

        const candidateSpecs = [];
        if (Array.isArray(body?.tiers) && body.tiers.length > 0) {
            const validated = validateTierItems(req, body.tiers);
            for (const item of validated) {
                candidateSpecs.push({ vaultId: item.vaultId, externalPath: item.externalPath });
            }
        }
        for (const [field, val] of [
            ['chatVaultId', body?.chatVaultId],
            ['charVaultId', body?.charVaultId],
            ['groupVaultId', body?.groupVaultId],
            ['globalVaultId', body?.globalVaultId],
        ]) {
            const clean = parseOptionalNullableString(val, field).trim();
            if (clean && clean !== 'none') {
                candidateSpecs.push({ vaultId: clean, externalPath: '' });
            }
        }
        for (const sibId of siblingVaultIds) {
            const clean = String(sibId ?? '').trim();
            if (clean && clean !== 'none') {
                candidateSpecs.push({ vaultId: clean, externalPath: '' });
            }
        }

        const seenKeys = new Set();
        const collected = [];
        const pushKey = rawVal => {
            const clean = String(rawVal ?? '').trim();
            const norm = normalizeLookupKey(clean);
            if (!clean || !norm || seenKeys.has(norm)) return;
            seenKeys.add(norm);
            collected.push(clean);
        };
        for (const k of explicitKeys) {
            pushKey(k);
        }

        if (candidateSpecs.length === 0) {
            return collected;
        }

        const targetDbPath = targetVault?.dbPath || '';
        const targetVaultDir = targetVault?.vaultDir ? path.resolve(targetVault.vaultDir) : '';
        const resolvedSpecs = [];
        const seenDbPaths = new Set();
        for (const spec of candidateSpecs) {
            const resolved = await preflightExistingVaultPaths(req, spec.vaultId, spec.externalPath);
            if (!resolved || seenDbPaths.has(resolved.dbPath)) continue;
            if (targetDbPath && resolved.dbPath === targetDbPath) continue;
            if (targetVaultDir && path.resolve(resolved.vaultDir) === targetVaultDir) continue;
            seenDbPaths.add(resolved.dbPath);
            resolvedSpecs.push(resolved);
        }
        if (resolvedSpecs.length === 0) {
            return collected;
        }

        const fallbackEmb = await resolveEmbedderOptions(req, { embedderMode: 'lexical' });
        const acquireOrder = [...resolvedSpecs].sort((a, b) => a.dbPath.localeCompare(b.dbPath));
        const leases = [];
        try {
            for (const resolved of acquireOrder) {
                const lease = await acquireExistingOrOpenVaultIndex(req, resolved, fallbackEmb, { requireEmbeddings: false });
                leases.push(lease);
            }
            await Promise.all(leases.map(l => l.idx.ensureFresh({ requireEmbeddings: false })));
            for (const lease of leases) {
                const pageRows = lease.idx.db.prepare('SELECT page_id, rel_path, title, title_key FROM pages').all();
                for (const row of pageRows) {
                    pushKey(row.title);
                    pushKey(row.title_key);
                    pushKey(row.page_id);
                    const normRel = String(row.rel_path ?? '').replace(/\\/g, '/');
                    if (normRel) {
                        pushKey(normRel);
                        pushKey(path.posix.basename(normRel, '.md'));
                    }
                }
                const aliasRows = lease.idx.db.prepare('SELECT alias_raw, alias_key FROM page_aliases').all();
                for (const row of aliasRows) {
                    pushKey(row.alias_raw);
                    pushKey(row.alias_key);
                }
            }
        } finally {
            for (const lease of leases) {
                lease.release();
            }
        }

        return collected;
    }

    function validateTierItems(req, rawItems) {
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
        return validatedItems;
    }

    async function withResolvedTierIndexes(req, rawItems, fn, { requireEmbeddings = !isEphemeralDbDriver } = {}) {
        const validatedItems = validateTierItems(req, rawItems);
        const tierSpecs = [];
        const seenDbPaths = new Set();
        for (const item of validatedItems) {
            const emb = await resolveEmbedderOptions(req, {
                embedderMode: item.embedderMode,
                embedderModel: item.embedderModel,
                embedderApiUrl: item.embedderApiUrl,
                embedderSecretKey: item.embedderSecretKey,
            });
            const resolved = await resolveVaultPaths(req, item.vaultId, item.externalPath);
            if (seenDbPaths.has(resolved.dbPath)) {
                continue;
            }
            seenDbPaths.add(resolved.dbPath);
            tierSpecs.push({ tier: item.tier, resolved, emb });
        }

        // Acquire unique dbPath leases in deterministic sorted dbPath order to prevent lock-ordering cycles.
        const acquireOrder = [...tierSpecs].sort((a, b) => a.resolved.dbPath.localeCompare(b.resolved.dbPath));
        const leasesByDbPath = new Map();
        try {
            for (const spec of acquireOrder) {
                const lease = await acquireVaultIndexWithResolved(req, spec.resolved, spec.emb, { requireEmbeddings });
                leasesByDbPath.set(spec.resolved.dbPath, lease);
            }

            const activeTiers = [];
            for (const spec of tierSpecs) {
                const lease = leasesByDbPath.get(spec.resolved.dbPath);
                const metaPath = await getVaultMetaPath(req, spec.resolved.vaultId);
                const meta = await readVaultMeta(metaPath);
                activeTiers.push({
                    tier: spec.tier,
                    vaultId: spec.resolved.vaultId,
                    index: lease.idx,
                    disabledRelPaths: meta.disabledRelPaths,
                    pinnedRelPaths: meta.pinnedRelPaths,
                    unpinnedRelPaths: meta.unpinnedRelPaths,
                });
            }

            return await fn(activeTiers);
        } finally {
            for (const lease of leasesByDbPath.values()) {
                lease.release();
            }
        }
    }

    function computeVaultPinnedStats(idx, meta) {
        const disabledSet = new Set(Array.isArray(meta?.disabledRelPaths) ? meta.disabledRelPaths : []);
        const pinnedSet = new Set(Array.isArray(meta?.pinnedRelPaths) ? meta.pinnedRelPaths : []);
        const unpinnedSet = new Set(Array.isArray(meta?.unpinnedRelPaths) ? meta.unpinnedRelPaths : []);
        const rows = idx.db.prepare(`
            SELECT
                p.rel_path,
                p.rag_enabled,
                p.is_constant,
                COALESCE(SUM(s.token_estimate), 0) AS token_estimate
            FROM pages p
            LEFT JOIN sections s ON s.page_id = p.page_id
            GROUP BY p.page_id
        `).all();

        let pinnedNoteCount = 0;
        let pinnedTokenEstimate = 0;
        for (const row of rows) {
            const ragEnabled = Number(row.rag_enabled ?? 1) !== 0;
            if (!ragEnabled || disabledSet.has(row.rel_path)) continue;
            const yamlConstant = Number(row.is_constant ?? 0) !== 0;
            const isEffectivePinned = pinnedSet.has(row.rel_path) || (yamlConstant && !unpinnedSet.has(row.rel_path));
            if (!isEffectivePinned) continue;
            pinnedNoteCount += 1;
            pinnedTokenEstimate += Math.max(0, Number(row.token_estimate ?? 0) || 0);
        }
        return { pinnedNoteCount, pinnedTokenEstimate };
    }

    async function preflightExistingVaultPaths(req, rawVaultId = 'default', externalPath = '', { noCreate = false } = {}) {
        if (!noCreate) {
            await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
        }
        const indexRoot = getUserIndexRoot(req);
        if (externalPath && String(externalPath).trim()) {
            if (!RUNTIME_CAPABILITIES.externalVaultPaths) {
                const err = new Error('External vault paths are not supported in browser/NimoFramework mode.');
                err.statusCode = 403;
                throw err;
            }
            if (!(await isAdminAuthorized(req))) {
                const err = new Error('Admin privileges are required to access external vault directories.');
                err.statusCode = 403;
                throw err;
            }
            const rawAllowed = getAllowedExternalDirsRaw();
            const allowedRoots = rawAllowed.split(path.delimiter).map(s => s.trim()).filter(Boolean);
            if (allowedRoots.length === 0) {
                const err = new Error('External vault paths are disabled unless RAVENVAULT_EXTERNAL_DIRS is set.');
                err.statusCode = 403;
                throw err;
            }
            let verifiedDir = null;
            for (const allowedRoot of allowedRoots) {
                try {
                    verifiedDir = await assertPathUnderRoot(allowedRoot, externalPath, { allowEqual: true });
                    break;
                } catch {
                    // Check next allowed root.
                }
            }
            if (!verifiedDir) {
                const err = new Error('External vault path is not inside RAVENVAULT_EXTERNAL_DIRS.');
                err.statusCode = 403;
                throw err;
            }
            let extStat;
            try {
                extStat = await lstat(verifiedDir);
            } catch (err) {
                if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                    return null;
                }
                throw err;
            }
            if (extStat.isSymbolicLink() || !extStat.isDirectory()) {
                return null;
            }
            if (noCreate) {
                const realVerifiedDir = await realpath(verifiedDir);
                const extHash = createHash('sha256').update(realVerifiedDir).digest('hex').slice(0, 16);
                return {
                    vaultId: `ext_${extHash}`,
                    vaultDir: realVerifiedDir,
                    dbPath: path.join(indexRoot, `ext_${extHash}.sqlite`),
                    isExternal: true,
                };
            }
            return resolveVaultPaths(req, rawVaultId, externalPath);
        }

        if (rawVaultId !== undefined && rawVaultId !== null && typeof rawVaultId !== 'string') {
            const err = new Error('Invalid vaultId: must be a string.');
            err.statusCode = 400;
            throw err;
        }
        const vaultId = String(rawVaultId || 'default').trim();
        if (!SAFE_VAULT_ID_RE.test(vaultId)) {
            const err = new Error(`Invalid vaultId '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
            err.statusCode = 400;
            throw err;
        }

        const vaultsRoot = getUserVaultsRoot(req);
        const rawCandidateVaultDir = path.join(vaultsRoot, vaultId);
        let st;
        try {
            st = await lstat(rawCandidateVaultDir);
        } catch (err) {
            if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
                return null;
            }
            throw err;
        }
        if (st.isSymbolicLink() || !st.isDirectory()) {
            return null;
        }
        await assertPathUnderRoot(vaultsRoot, rawCandidateVaultDir);
        if (noCreate) {
            const realVaultDir = await realpath(rawCandidateVaultDir);
            return {
                vaultId,
                vaultDir: realVaultDir,
                dbPath: path.join(indexRoot, `${vaultId}.sqlite`),
                isExternal: false,
            };
        }
        return resolveVaultPaths(req, vaultId, '');
    }

    async function getOrCreateSharedEmbedder(req, raw = {}, { localFilesOnly = true } = {}) {
        if (counters?.shuttingDown) return null;
        let emb;
        try {
            emb = await resolveEmbedderOptions(req, raw);
        } catch {
            return null;
        }
        if (!emb || emb.mode === 'lexical') return null;
        const cacheKey = `${emb.signature}:local=${localFilesOnly ? 1 : 0}`;
        const cached = sharedEmbedders.get(cacheKey);
        if (cached) {
            sharedEmbedders.delete(cacheKey);
            sharedEmbedders.set(cacheKey, cached);
            return cached;
        }
        const MAX_SHARED_EMBEDDERS = 8;
        if (sharedEmbedders.size >= MAX_SHARED_EMBEDDERS) {
            const oldestKey = sharedEmbedders.keys().next().value;
            if (oldestKey !== undefined) sharedEmbedders.delete(oldestKey);
        }
        const embedder = createVaultEmbedder({
            mode: emb.mode,
            model: emb.model,
            apiBaseUrl: emb.apiBaseUrl,
            apiKey: emb.apiKey,
            cacheDir: process.env.ST_TRANSFORMERS_CACHE_DIR || null,
            localFilesOnly,
            allowLexicalFallback: true,
            hostDirs: getDefaultHostDirs(),
        });
        sharedEmbedders.set(cacheKey, embedder);
        return embedder;
    }

    return {
        normalizeEmbedderMode,
        normalizeEmbedderSecretKey,
        resolveEmbedderApiKey,
        resolveEmbedderOptions,
        extractEmbedderPayload,
        getOrCreateSharedEmbedder,
        lookupPageTitleKey,
        hasConflictingClaimAcrossIndexes,
        resolveIdentityKeysAcrossIndexes,
        clampMergedPromptToTokenBudget,
        resolveVaultPaths,
        acquireVaultIndexWithResolved,
        acquireVaultIndex,
        withVaultIndex,
        acquireExistingOrOpenVaultIndex,
        resolveMutationResyncEmbedder,
        resyncVaultAfterMutation,
        withOptionalExistingVaultIndexes,
        collectEpistemicSafeKnownEntities,
        collectSiblingTierEntityKeys,
        validateTierItems,
        withResolvedTierIndexes,
        computeVaultPinnedStats,
        preflightExistingVaultPaths,
        withExistingVaultIndex,
    };
}

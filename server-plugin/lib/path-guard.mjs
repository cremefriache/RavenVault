/**
 * RavenVault Server Plugin path containment, request argument parsing, and safe vault file helpers.
 */
import {
    lstat,
    mkdir,
    readdir,
    readFile,
    realpath,
    rm,
    stat,
} from 'node:fs/promises';
import path from 'node:path';
import { composeMarkdownNote, inspectMarkdownNote, slugifyId } from '../core/markdown-parser.mjs';
import { validateCompilerApiBaseUrl as validateCompilerApiBaseUrlCore, validateEmbedderApiBaseUrl as validateEmbedderApiBaseUrlCore } from '../core/net-guard.mjs';
import {
    atomicWriteFile,
    ensureLegacyStorageMigrated,
    getDefaultHostDirs,
    getEmbeddingCacheRoot,
    getEpisodicRoot,
    getIndexRoot,
    getMetaRoot,
    isAdminAuthorized,
} from '../core/runtime.mjs';
import {
    MAX_CONSOLIDATE_LLM_REPLY_KEYS,
    MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS,
    MAX_EPISODIC_ACTIVE_SWIPES,
    MAX_EPISODIC_CHAT_MESSAGE_SLOTS,
    MAX_EPISODIC_CHAT_MESSAGES,
    MAX_EPISODIC_MESSAGE_HASHES,
    MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS,
    MAX_EPISODIC_PROMPT_HANDLES,
    MAX_EPISODIC_SWIPES_PER_MESSAGE,
    MAX_EPISODIC_TOTAL_TEXT_CHARS,
    MAX_STATUS_NOTE_SCAN_DEPTH,
    MAX_VAULT_EXPORT_BYTES,
    MAX_VAULT_EXPORT_FILES,
    MAX_VAULT_WALK_DEPTH,
    SAFE_VAULT_ID_RE,
} from '../context.mjs';

export function validateCompilerApiBaseUrl(req, rawUrl) {
    return validateCompilerApiBaseUrlCore(req, rawUrl, { isAdminAuthorized });
}

export function validateEmbedderApiBaseUrl(req, rawUrl) {
    return validateEmbedderApiBaseUrlCore(req, rawUrl, { isAdminAuthorized });
}

export async function resolveRealOrPlannedPath(targetPath) {
    const abs = path.resolve(targetPath);
    const tail = [];
    let cur = abs;
    for (;;) {
        try {
            const real = await realpath(cur);
            return tail.length ? path.join(real, ...tail) : real;
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
            const parent = path.dirname(cur);
            if (parent === cur) return abs;
            tail.unshift(path.basename(cur));
            cur = parent;
        }
    }
}

export async function assertPathUnderRoot(rootDir, candidatePath, { allowEqual = false } = {}) {
    const realRoot = await resolveRealOrPlannedPath(rootDir);
    const resolvedTarget = await resolveRealOrPlannedPath(candidatePath);
    const rel = path.relative(realRoot, resolvedTarget);
    if (rel === '') {
        if (allowEqual) return resolvedTarget;
        const err = new Error(`Target path must be a child under ${realRoot}`);
        err.statusCode = 400;
        throw err;
    }
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        const err = new Error(`Path traversal blocked: ${candidatePath} escapes ${realRoot}`);
        err.statusCode = 400;
        throw err;
    }
    return resolvedTarget;
}

export function getUserVaultsRoot(req) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    return path.join(userRoot, 'vaults');
}

export function getUserIndexRoot(req) {
    return getIndexRoot(req);
}

export async function getVaultEmbeddingCachePath(req, vaultId) {
    const cacheRoot = getEmbeddingCacheRoot(req);
    if (!cacheRoot) return null;
    await mkdir(cacheRoot, { recursive: true });
    return assertPathUnderRoot(cacheRoot, path.join(cacheRoot, `${vaultId}.emb`));
}

export function getUserEpisodicRoot(req) {
    return getEpisodicRoot(req);
}

export function getAllowedExternalDirsRaw() {
    const primary = String(process.env.RAVENVAULT_EXTERNAL_DIRS ?? '').trim();
    return primary || String(process.env.ST_VAULT_RAG_EXTERNAL_DIRS ?? '').trim();
}

export function parseOptionalNullableString(val, fieldName) {
    if (val === undefined || val === null) return '';
    if (typeof val !== 'string') {
        const err = new Error(`${fieldName} must be a string when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

export function parseOptionalIntArg(val, fieldName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
        const err = new Error(`${fieldName} must be an integer >= ${min} when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

export function parseOptionalStringListArg(val, fieldName) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed ? [trimmed] : null;
    }
    if (Array.isArray(val)) {
        const out = [];
        for (const item of val) {
            if (typeof item !== 'string') {
                const err = new Error(`${fieldName} must contain only strings.`);
                err.statusCode = 400;
                throw err;
            }
            const trimmed = item.trim();
            if (trimmed) out.push(trimmed);
        }
        return out.length > 0 ? out : null;
    }
    const err = new Error(`${fieldName} must be a string or array of strings when provided.`);
    err.statusCode = 400;
    throw err;
}

export function parseOptionalStringArrayArg(val, fieldName) {
    if (val === undefined || val === null) return [];
    if (!Array.isArray(val)) {
        const err = new Error(`${fieldName} must be an array of strings when provided.`);
        err.statusCode = 400;
        throw err;
    }
    const out = [];
    for (const item of val) {
        if (typeof item !== 'string') {
            const err = new Error(`${fieldName} must contain only strings.`);
            err.statusCode = 400;
            throw err;
        }
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
    }
    return out;
}

export function parseOptionalActiveSwipes(val, fieldName = 'activeSwipes') {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'object' || Array.isArray(val)) {
        const err = new Error(`${fieldName} must be a plain object mapping mesId to swipeId.`);
        err.statusCode = 400;
        throw err;
    }
    const entries = Object.entries(val);
    if (entries.length > MAX_EPISODIC_ACTIVE_SWIPES) {
        const err = new Error(`${fieldName} exceeds maximum allowed size (${MAX_EPISODIC_ACTIVE_SWIPES} entries).`);
        err.statusCode = 413;
        throw err;
    }
    const normalized = {};
    for (const [k, v] of entries) {
        if (!/^\d+$/.test(k)) {
            const err = new Error(`${fieldName} key '${k}' must be a non-negative integer message index.`);
            err.statusCode = 400;
            throw err;
        }
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
            const err = new Error(`${fieldName}['${k}'] must be a non-negative integer swipe index.`);
            err.statusCode = 400;
            throw err;
        }
        normalized[k] = v;
    }
    return normalized;
}

export function parseOptionalPromptHandleMap(val, fieldName = 'promptHandleMap') {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'object' || Array.isArray(val)) {
        const err = new Error(`${fieldName} must be a plain object mapping E1..En handles to edge IDs.`);
        err.statusCode = 400;
        throw err;
    }
    const proto = Object.getPrototypeOf(val);
    if (proto !== null && proto !== Object.prototype) {
        const err = new Error(`${fieldName} must be a plain object mapping E1..En handles to edge IDs.`);
        err.statusCode = 400;
        throw err;
    }
    const entries = Object.entries(val);
    if (entries.length > MAX_EPISODIC_PROMPT_HANDLES) {
        const err = new Error(`${fieldName} exceeds maximum allowed size (${MAX_EPISODIC_PROMPT_HANDLES} entries).`);
        err.statusCode = 400;
        throw err;
    }
    const normalized = {};
    for (const [rawKey, rawEdgeId] of entries) {
        const cleanKey = String(rawKey ?? '').trim().toUpperCase();
        if (!/^E\d+$/.test(cleanKey)) {
            const err = new Error(`${fieldName} key '${rawKey}' must be a handle matching E1..En.`);
            err.statusCode = 400;
            throw err;
        }
        if (typeof rawEdgeId !== 'string') {
            const err = new Error(`${fieldName}['${rawKey}'] must be a non-empty string edge ID.`);
            err.statusCode = 400;
            throw err;
        }
        const cleanId = rawEdgeId.replace(/[\u0000-\u001F\u007F]/g, '').trim();
        if (!cleanId || cleanId.length > MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS) {
            const err = new Error(
                `${fieldName}['${rawKey}'] must be a non-empty string edge ID (<= ${MAX_EPISODIC_PROMPT_HANDLE_ID_CHARS} characters).`,
            );
            err.statusCode = 400;
            throw err;
        }
        normalized[cleanKey] = cleanId;
    }
    return normalized;
}

export function parseOptionalMessageHashes(val, fieldName = 'messageHashes') {
    if (val === undefined || val === null) return null;
    if (!Array.isArray(val)) {
        const err = new Error(`${fieldName} must be an array of strings when provided.`);
        err.statusCode = 400;
        throw err;
    }
    if (val.length > MAX_EPISODIC_MESSAGE_HASHES) {
        const err = new Error(`${fieldName} exceeds maximum allowed length (${MAX_EPISODIC_MESSAGE_HASHES} entries).`);
        err.statusCode = 413;
        throw err;
    }
    const out = [];
    for (let i = 0; i < val.length; i++) {
        if (typeof val[i] !== 'string') {
            const err = new Error(`${fieldName}[${i}] must be a string.`);
            err.statusCode = 400;
            throw err;
        }
        out.push(val[i].trim());
    }
    return out;
}

export function validateEpisodicChatMessages(chatMessages) {
    if (!Array.isArray(chatMessages)) {
        const err = new Error('chatMessages must be an array.');
        err.statusCode = 400;
        throw err;
    }
    if (chatMessages.length > MAX_EPISODIC_CHAT_MESSAGE_SLOTS) {
        const err = new Error(
            `chatMessages exceeds maximum allowed array length (${MAX_EPISODIC_CHAT_MESSAGE_SLOTS} entries).`,
        );
        err.statusCode = 413;
        throw err;
    }
    let nonEmptyCount = 0;
    let totalChars = 0;
    for (let i = 0; i < chatMessages.length; i++) {
        const msg = chatMessages[i];
        if (!msg || typeof msg !== 'object') continue;
        let hasNonEmptyContent = false;
        if (typeof msg.name === 'string') totalChars += msg.name.length;
        if (msg.swipes !== undefined && msg.swipes !== null && !Array.isArray(msg.swipes)) {
            const err = new Error(`chatMessages[${i}].swipes must be an array when provided.`);
            err.statusCode = 400;
            throw err;
        }
        if (Array.isArray(msg.swipes) && msg.swipes.length > MAX_EPISODIC_SWIPES_PER_MESSAGE) {
            const err = new Error(
                `chatMessages[${i}].swipes exceeds maximum allowed length (${MAX_EPISODIC_SWIPES_PER_MESSAGE} swipes).`,
            );
            err.statusCode = 400;
            throw err;
        }
        if (Array.isArray(msg.swipes) && msg.swipes.length > 0) {
            let mesCountedInSwipes = false;
            for (const sw of msg.swipes) {
                if (typeof sw === 'string') {
                    totalChars += sw.length;
                    if (!hasNonEmptyContent && sw.trim().length > 0) hasNonEmptyContent = true;
                    if (sw === msg.mes) mesCountedInSwipes = true;
                }
            }
            if (!mesCountedInSwipes && typeof msg.mes === 'string') {
                totalChars += msg.mes.length;
                if (!hasNonEmptyContent && msg.mes.trim().length > 0) hasNonEmptyContent = true;
            }
        } else if (typeof msg.mes === 'string') {
            totalChars += msg.mes.length;
            if (msg.mes.trim().length > 0) hasNonEmptyContent = true;
        }
        if (hasNonEmptyContent) {
            nonEmptyCount += 1;
            if (nonEmptyCount > MAX_EPISODIC_CHAT_MESSAGES) {
                const err = new Error(
                    `chatMessages exceeds maximum allowed non-empty messages (${MAX_EPISODIC_CHAT_MESSAGES} messages).`,
                );
                err.statusCode = 413;
                throw err;
            }
        }
        if (totalChars > MAX_EPISODIC_TOTAL_TEXT_CHARS) {
            const err = new Error(
                `Total chatMessages text exceeds maximum allowed length (${MAX_EPISODIC_TOTAL_TEXT_CHARS} characters).`,
            );
            err.statusCode = 413;
            throw err;
        }
    }
}

export function parseOptionalLlmRepliesByRelPath(val) {
    if (val === undefined || val === null) return {};
    if (typeof val !== 'object' || Array.isArray(val)) {
        const err = new Error('llmRepliesByRelPath must be a plain object when provided.');
        err.statusCode = 400;
        throw err;
    }
    const entries = Object.entries(val);
    if (entries.length > MAX_CONSOLIDATE_LLM_REPLY_KEYS) {
        const err = new Error(
            `llmRepliesByRelPath exceeds maximum allowed keys (${MAX_CONSOLIDATE_LLM_REPLY_KEYS} entries).`,
        );
        err.statusCode = 413;
        throw err;
    }
    const out = {};
    for (const [relPath, reply] of entries) {
        if (typeof reply !== 'string') {
            const err = new Error(`llmRepliesByRelPath['${relPath}'] must be a string.`);
            err.statusCode = 400;
            throw err;
        }
        if (reply.length > MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS) {
            const err = new Error(
                `llmRepliesByRelPath['${relPath}'] exceeds maximum allowed length (${MAX_CONSOLIDATE_LLM_REPLY_VALUE_CHARS} characters).`,
            );
            err.statusCode = 413;
            throw err;
        }
        out[relPath] = reply;
    }
    return out;
}

export async function statRegularFileOrNull(filePath) {
    try {
        const st = await stat(filePath);
        return st.isFile() ? st : null;
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return null;
        }
        throw err;
    }
}

export function parseOptionalStringArg(val, fieldName) {
    if (val === undefined) return '';
    if (typeof val !== 'string') {
        const err = new Error(`${fieldName} must be a string when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

export function parseOptionalCharacterMode(val) {
    if (val === undefined) return 'character';
    if (typeof val !== 'string') {
        const err = new Error("characterMode must be 'character' or 'world_narrator'.");
        err.statusCode = 400;
        throw err;
    }
    const trimmed = val.trim();
    if (trimmed !== 'character' && trimmed !== 'world_narrator') {
        const err = new Error(`Invalid characterMode '${val}'. Expected 'character' or 'world_narrator'.`);
        err.statusCode = 400;
        throw err;
    }
    return trimmed;
}

export function parseOptionalWireFormat(val) {
    if (val === undefined || val === null) return 'json';
    if (typeof val !== 'string') {
        const err = new Error("wireFormat must be 'json' or 'plist'.");
        err.statusCode = 400;
        throw err;
    }
    const trimmed = val.trim();
    if (trimmed !== 'json' && trimmed !== 'plist') {
        const err = new Error(`Invalid wireFormat '${val}'. Expected 'json' or 'plist'.`);
        err.statusCode = 400;
        throw err;
    }
    return trimmed;
}

export function parseOptionalPositiveNumberArg(val, fieldName, { defaultVal, min, max }) {
    if (val === undefined) return defaultVal;
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
        const err = new Error(`${fieldName} must be a positive finite number when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return Math.min(max, Math.max(min, Math.floor(val)));
}

export function parseAgentTiersInput(body) {
    if (body?.tiers !== undefined) {
        if (!Array.isArray(body.tiers)) {
            const err = new Error('tiers must be an array when provided.');
            err.statusCode = 400;
            throw err;
        }
        return body.tiers;
    }
    if (body?.vaultId !== undefined && typeof body.vaultId !== 'string') {
        const err = new Error('vaultId must be a string when provided.');
        err.statusCode = 400;
        throw err;
    }
    if (body?.externalPath !== undefined && typeof body.externalPath !== 'string') {
        const err = new Error('externalPath must be a string when provided.');
        err.statusCode = 400;
        throw err;
    }
    return [{
        tier: 'global',
        vaultId: String(body?.vaultId || 'default').trim(),
        externalPath: String(body?.externalPath ?? '').trim(),
    }];
}

export async function validateNotePath(vaultDir, rawRelPath, { mustExist = false } = {}) {
    const rawStr = String(rawRelPath ?? '');
    if (/[\x00-\x1f\x7f]/.test(rawStr)) {
        const err = new Error('Invalid note relPath: control characters are not allowed.');
        err.statusCode = 400;
        throw err;
    }
    const cleanRel = rawStr.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanRel || !cleanRel.toLowerCase().endsWith('.md')) {
        const err = new Error(`Invalid note relPath '${rawRelPath}': must be a non-empty .md path.`);
        err.statusCode = 400;
        throw err;
    }
    const segments = cleanRel.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
        const err = new Error(`Invalid note relPath '${rawRelPath}': dot segments are not allowed.`);
        err.statusCode = 400;
        throw err;
    }

    const realVaultDir = await realpath(vaultDir);
    let cur = realVaultDir;
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const isLeaf = i === segments.length - 1;
        cur = path.join(cur, seg);
        let st;
        try {
            st = await lstat(cur);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                if (mustExist) {
                    const notFound = new Error(`Note not found: ${cleanRel}`);
                    notFound.statusCode = 404;
                    throw notFound;
                }
                break;
            }
            throw err;
        }
        if (st.isSymbolicLink()) {
            const symErr = new Error(`Refusing symbolic link in note path: ${cleanRel}`);
            symErr.statusCode = 400;
            throw symErr;
        }
        if (isLeaf) {
            if (!st.isFile()) {
                const typeErr = new Error(`Note path must refer to a regular file: ${cleanRel}`);
                typeErr.statusCode = 400;
                throw typeErr;
            }
        } else if (!st.isDirectory()) {
            const dirErr = new Error(`Parent segment is not a directory: ${cleanRel}`);
            dirErr.statusCode = 400;
            throw dirErr;
        }
    }

    const targetAbs = await assertPathUnderRoot(realVaultDir, path.join(realVaultDir, cleanRel));
    return { cleanRel, targetAbs };
}

export async function atomicWriteMarkdown(targetAbs, content) {
    await atomicWriteFile(targetAbs, String(content ?? ''), 'utf8');
}

export function normalizeMetaRelPath(raw) {
    return String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

export async function getVaultMetaPath(req, vaultId) {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const metaRoot = getMetaRoot(req);
    await mkdir(metaRoot, { recursive: true });
    return assertPathUnderRoot(metaRoot, path.join(metaRoot, `${vaultId}.meta.json`));
}

export async function getVaultMetaPathNoCreate(req, vaultId) {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const metaRoot = getMetaRoot(req);
    return assertPathUnderRoot(metaRoot, path.join(metaRoot, `${vaultId}.meta.json`));
}

export async function getVaultEmbeddingCachePathNoCreate(req, vaultId) {
    const cacheRoot = getEmbeddingCacheRoot(req);
    if (!cacheRoot) return null;
    return assertPathUnderRoot(cacheRoot, path.join(cacheRoot, `${vaultId}.emb`));
}

export function parseStrictVaultId(rawVaultId, fieldName = 'vaultId') {
    if (typeof rawVaultId !== 'string') {
        const err = new Error(`Invalid ${fieldName}: must be a non-empty string.`);
        err.statusCode = 400;
        throw err;
    }
    const vaultId = rawVaultId.trim();
    if (!SAFE_VAULT_ID_RE.test(vaultId)) {
        const err = new Error(`Invalid ${fieldName} '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
        err.statusCode = 400;
        throw err;
    }
    return vaultId;
}

export function parseOptionalStrictBoolean(val, fieldName, defaultVal) {
    if (val === undefined) return defaultVal;
    if (typeof val !== 'boolean') {
        const err = new Error(`${fieldName} must be a boolean when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

export async function resolveManagedVaultSpecNoCreate(req, rawVaultId, fieldName = 'vaultId') {
    await ensureLegacyStorageMigrated(req, { indexes: true, episodic: false });
    const vaultId = parseStrictVaultId(rawVaultId, fieldName);
    const vaultsRoot = getUserVaultsRoot(req);
    const indexRoot = getUserIndexRoot(req);
    const rawVaultDir = path.join(vaultsRoot, vaultId);
    const dbPath = await assertPathUnderRoot(indexRoot, path.join(indexRoot, `${vaultId}.sqlite`));
    const metaPath = await getVaultMetaPathNoCreate(req, vaultId);
    const embCachePath = await getVaultEmbeddingCachePathNoCreate(req, vaultId);
    return {
        vaultId,
        vaultsRoot,
        rawVaultDir,
        dbPath,
        metaPath,
        embCachePath,
        isExternal: false,
    };
}

export async function assertExistingManagedVaultDir(spec, label = 'Vault') {
    let st;
    try {
        st = await lstat(spec.rawVaultDir);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            const notFound = new Error(`${label} '${spec.vaultId}' not found.`);
            notFound.statusCode = 404;
            throw notFound;
        }
        throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
        const err = new Error(`Refusing symbolic link or non-directory vault '${spec.vaultId}'.`);
        err.statusCode = 400;
        throw err;
    }
    const vaultDir = await assertPathUnderRoot(spec.vaultsRoot, spec.rawVaultDir);
    return { ...spec, vaultDir, stat: st };
}

export async function assertAbsentManagedVaultDir(spec) {
    let st = null;
    try {
        st = await lstat(spec.rawVaultDir);
    } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
    }
    if (st) {
        const conflict = new Error(`Target vault '${spec.vaultId}' already exists.`);
        conflict.statusCode = 409;
        throw conflict;
    }
    const vaultDir = await assertPathUnderRoot(spec.vaultsRoot, spec.rawVaultDir);
    return { ...spec, vaultDir };
}

export function compareCodePointStrings(a, b) {
    return a < b ? -1 : (a > b ? 1 : 0);
}

/**
 * Safely walks a vault directory tree with segment-by-segment `lstat` symlink refusal,
 * `realpath` + `path.relative` containment, depth guard, and file/size caps.
 */
export async function collectVaultFilesSafe(
    vaultDir,
    {
        onlyMarkdown = true,
        maxFiles = MAX_VAULT_EXPORT_FILES,
        maxTotalBytes = MAX_VAULT_EXPORT_BYTES,
    } = {},
) {
    let rootStat;
    try {
        rootStat = await lstat(vaultDir);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            const notFound = new Error('Vault directory not found.');
            notFound.statusCode = 404;
            throw notFound;
        }
        throw err;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        const err = new Error('Refusing symbolic link or non-directory vault root.');
        err.statusCode = 400;
        throw err;
    }
    const realRoot = await realpath(vaultDir);
    const files = [];
    const dirs = [];
    let totalBytes = 0;

    async function walk(curAbs, relPrefix, depth) {
        const entries = await readdir(curAbs, { withFileTypes: true });
        entries.sort((a, b) => compareCodePointStrings(a.name, b.name));
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            if (entry.name === 'node_modules') continue;
            const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            const entryAbs = path.join(curAbs, entry.name);
            const st = await lstat(entryAbs);
            if (st.isSymbolicLink()) {
                const symErr = new Error(`Refusing symbolic link inside vault: '${nextRel}'.`);
                symErr.statusCode = 400;
                throw symErr;
            }
            if (st.isDirectory()) {
                await assertPathUnderRoot(realRoot, entryAbs);
                if (depth >= MAX_VAULT_WALK_DEPTH) {
                    const depthErr = new Error(`Vault directory nesting exceeds maximum depth (${MAX_VAULT_WALK_DEPTH}).`);
                    depthErr.statusCode = 400;
                    throw depthErr;
                }
                dirs.push(nextRel);
                await walk(entryAbs, nextRel, depth + 1);
            } else if (st.isFile()) {
                if (onlyMarkdown && !entry.name.toLowerCase().endsWith('.md')) {
                    continue;
                }
                await assertPathUnderRoot(realRoot, entryAbs);
                const realEntry = await realpath(entryAbs);
                await assertPathUnderRoot(realRoot, realEntry);
                if (files.length + 1 > maxFiles) {
                    const limitErr = new Error(`Vault exceeds maximum file limit (${maxFiles} files).`);
                    limitErr.statusCode = 413;
                    throw limitErr;
                }
                if (totalBytes + st.size > maxTotalBytes) {
                    const sizeErr = new Error(`Vault exceeds maximum size limit (${maxTotalBytes} bytes).`);
                    sizeErr.statusCode = 413;
                    throw sizeErr;
                }
                const rawBytes = await readFile(entryAbs);
                if (totalBytes + rawBytes.byteLength > maxTotalBytes) {
                    const sizeErr = new Error(`Vault exceeds maximum size limit (${maxTotalBytes} bytes).`);
                    sizeErr.statusCode = 413;
                    throw sizeErr;
                }
                totalBytes += rawBytes.byteLength;
                files.push({
                    relPath: nextRel,
                    rawBytes,
                    mtimeMs: Math.round(Number(st.mtimeMs) || 0),
                });
            } else if (!onlyMarkdown || entry.name.toLowerCase().endsWith('.md')) {
                const specialErr = new Error(`Refusing non-regular file inside vault: '${nextRel}'.`);
                specialErr.statusCode = 400;
                throw specialErr;
            }
        }
    }

    await walk(realRoot, '', 0);
    files.sort((a, b) => compareCodePointStrings(a.relPath, b.relPath));
    dirs.sort(compareCodePointStrings);
    return { files, dirs, totalBytes };
}

export async function assertRegularOrAbsentSidecar(filePath) {
    if (!filePath) return null;
    let st = null;
    try {
        st = await lstat(filePath);
    } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
        const err = new Error('Refusing symbolic link or non-regular sidecar file.');
        err.statusCode = 400;
        throw err;
    }
    return st;
}

export async function moveSidecarFileSafe(srcPath, dstPath) {
    if (!srcPath || !dstPath) return false;
    const srcStat = await assertRegularOrAbsentSidecar(srcPath);
    if (!srcStat) {
        await rm(dstPath, { force: true }).catch(() => {});
        return false;
    }
    const bytes = await readFile(srcPath);
    await atomicWriteFile(dstPath, bytes);
    await rm(srcPath, { force: true });
    return true;
}

export async function copySidecarFileSafe(srcPath, dstPath) {
    if (!srcPath || !dstPath) return false;
    const srcStat = await assertRegularOrAbsentSidecar(srcPath);
    if (!srcStat) {
        await rm(dstPath, { force: true }).catch(() => {});
        return false;
    }
    const bytes = await readFile(srcPath);
    await atomicWriteFile(dstPath, bytes);
    return true;
}

export async function findUniqueSiblingNotePath(vaultDir, baseRelPath) {
    const cleanBase = String(baseRelPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    const dir = path.posix.dirname(cleanBase);
    const baseName = path.posix.basename(cleanBase);
    const extLen = baseName.toLowerCase().endsWith('.md') ? 3 : 0;
    const rawStem = extLen > 0 ? baseName.slice(0, -extLen) : baseName;
    const ext = extLen > 0 ? baseName.slice(-extLen) : '.md';
    const stemBase = rawStem.replace(/-copy(?:-\d+)?$/i, '') || rawStem;

    const maxStemBytes = 180;
    let cappedStem = stemBase;
    if (Buffer.byteLength(cappedStem, 'utf8') > maxStemBytes) {
        let acc = '';
        let used = 0;
        for (const cp of cappedStem) {
            const b = Buffer.byteLength(cp, 'utf8');
            if (used + b > maxStemBytes) break;
            acc += cp;
            used += b;
        }
        cappedStem = acc.replace(/[-.]+$/g, '') || 'note';
    }

    for (let copyNum = 1; copyNum <= 1000; copyNum++) {
        const suffix = copyNum === 1 ? '-copy' : `-copy-${copyNum}`;
        const candidateName = `${cappedStem}${suffix}${ext}`;
        const candidateRel = dir && dir !== '.' ? `${dir}/${candidateName}` : candidateName;
        const validated = await validateNotePath(vaultDir, candidateRel, { mustExist: false });
        try {
            await lstat(validated.targetAbs);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return { ...validated, copyNum };
            }
            throw err;
        }
    }
    const err = new Error(`Could not allocate a unique copy filename for '${cleanBase}'.`);
    err.statusCode = 409;
    throw err;
}

export function formatCopiedNoteTitle(origTitle, copyNum) {
    const clean = String(origTitle ?? '').trim();
    if (!clean) return '';
    const base = clean.replace(/\s*\(Copy(?:\s+\d+)?\)\s*$/i, '').trim() || clean;
    const suffix = copyNum && copyNum >= 2 ? `(Copy ${copyNum})` : '(Copy)';
    return `${base} ${suffix}`;
}

export function formatCopiedNoteId(origId, targetRelPath, copyNum) {
    const clean = String(origId ?? '').trim();
    if (!clean) return '';
    if (copyNum !== null && copyNum !== undefined) {
        const base = clean.replace(/[-_]copy(?:[-_]\d+)?$/i, '') || clean;
        return copyNum >= 2 ? `${base}-copy-${copyNum}` : `${base}-copy`;
    }
    const stemSlug = slugifyId(path.posix.basename(targetRelPath, path.posix.extname(targetRelPath)));
    if (stemSlug && stemSlug.toLowerCase() !== clean.toLowerCase()) {
        return stemSlug;
    }
    const relSlug = slugifyId(targetRelPath).replace(/\//g, '_');
    if (relSlug && relSlug.toLowerCase() !== clean.toLowerCase()) {
        return relSlug;
    }
    return `${clean}-copy`;
}

export function replaceFirstH1OutsideFences(markdown, nextHeadingText) {
    const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!inFence) {
            const open = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
            if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
                inFence = true;
                fenceChar = open[1][0];
                fenceLen = open[1].length;
                continue;
            }
            if (/^#\s+(.+?)\s*$/.test(line)) {
                lines[i] = `# ${nextHeadingText}`;
                return lines.join('\n');
            }
        } else {
            const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
            if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
                inFence = false;
                fenceChar = '';
                fenceLen = 0;
            }
        }
    }
    return lines.join('\n');
}

export function buildDuplicatedNoteContent({
    rawContent,
    sourceRelPath,
    targetRelPath,
    copyNum,
    extractFirstH1,
}) {
    const candidateHostDirs = getDefaultHostDirs();
    const inspected = inspectMarkdownNote({
        relPath: sourceRelPath,
        content: rawContent,
        candidateHostDirs,
    });

    // Never corrupt malformed YAML frontmatter — copy verbatim so the user can inspect/fix safely.
    if (inspected.hasFrontmatter && !inspected.yamlValid) {
        return rawContent;
    }

    if (inspected.hasFrontmatter && inspected.yamlValid) {
        const nextId = inspected.properties.id
            ? formatCopiedNoteId(inspected.properties.id, targetRelPath, copyNum)
            : '';
        const origTitle = String(inspected.properties.title ?? '').trim();
        const nextTitle = origTitle ? formatCopiedNoteTitle(origTitle, copyNum) : '';
        let nextBody = inspected.body;
        if (origTitle && nextTitle) {
            const firstH1 = extractFirstH1(inspected.body);
            if (firstH1 && firstH1.toLowerCase() === origTitle.toLowerCase()) {
                nextBody = replaceFirstH1OutsideFences(inspected.body, nextTitle);
            }
        }
        return composeMarkdownNote({
            existingRawContent: rawContent,
            properties: {
                ...inspected.properties,
                id: nextId,
                title: nextTitle,
            },
            body: nextBody,
            candidateHostDirs,
        }).content;
    }

    // Plain Markdown note (no YAML frontmatter): update leading H1 cleanly without adding boilerplate YAML.
    const firstH1 = extractFirstH1(rawContent);
    if (firstH1) {
        return replaceFirstH1OutsideFences(rawContent, formatCopiedNoteTitle(firstH1, copyNum));
    }
    return rawContent;
}

export function dedupeNormalizedMetaList(rawList) {
    const list = Array.isArray(rawList) ? rawList : [];
    const deduped = [];
    const seen = new Set();
    for (const item of list) {
        const clean = normalizeMetaRelPath(item);
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            deduped.push(clean);
        }
    }
    return deduped;
}

export async function readVaultMeta(metaPath) {
    try {
        const raw = await readFile(metaPath, 'utf8');
        const parsed = JSON.parse(raw);
        return {
            disabledRelPaths: dedupeNormalizedMetaList(parsed?.disabledRelPaths),
            pinnedRelPaths: dedupeNormalizedMetaList(parsed?.pinnedRelPaths),
            unpinnedRelPaths: dedupeNormalizedMetaList(parsed?.unpinnedRelPaths),
        };
    } catch (err) {
        if (err?.code === 'ENOENT' || err instanceof SyntaxError) {
            return {
                disabledRelPaths: [],
                pinnedRelPaths: [],
                unpinnedRelPaths: [],
            };
        }
        throw err;
    }
}

export async function writeVaultMetaAtomic(metaPath, metaInput) {
    if (!metaInput || typeof metaInput !== 'object' || Array.isArray(metaInput)) {
        throw new TypeError('writeVaultMetaAtomic requires a { disabledRelPaths, pinnedRelPaths, unpinnedRelPaths } object.');
    }
    const disabledRelPaths = dedupeNormalizedMetaList(metaInput.disabledRelPaths).sort();
    const pinnedRelPaths = dedupeNormalizedMetaList(metaInput.pinnedRelPaths).sort();
    const pinnedSet = new Set(pinnedRelPaths);
    const unpinnedRelPaths = dedupeNormalizedMetaList(metaInput.unpinnedRelPaths)
        .filter(p => !pinnedSet.has(p))
        .sort();
    const normalized = {
        disabledRelPaths,
        pinnedRelPaths,
        unpinnedRelPaths,
    };
    await atomicWriteFile(metaPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
    return normalized;
}

export async function assertDistinctSizedMergeTargets(sourceValidated, targetValidated) {
    if (
        sourceValidated.cleanRel.normalize('NFC') === targetValidated.cleanRel.normalize('NFC')
        || sourceValidated.targetAbs === targetValidated.targetAbs
    ) {
        const selfErr = new Error('Cannot merge a note into itself.');
        selfErr.statusCode = 400;
        throw selfErr;
    }
    const [sourceStat, targetStat] = await Promise.all([
        lstat(sourceValidated.targetAbs),
        lstat(targetValidated.targetAbs),
    ]);
    if (
        sourceStat.ino !== 0
        && sourceStat.dev === targetStat.dev
        && sourceStat.ino === targetStat.ino
    ) {
        const sameInodeErr = new Error('Cannot merge a note into itself.');
        sameInodeErr.statusCode = 400;
        throw sameInodeErr;
    }
    if (sourceStat.size > 2_000_000 || targetStat.size > 2_000_000) {
        const sizeErr = new Error('Note exceeds maximum allowed merge file size (2000000 bytes).');
        sizeErr.statusCode = 413;
        throw sizeErr;
    }
}

export async function countVaultMarkdownNotes(dirPath, depth = 0) {
    if (depth > MAX_STATUS_NOTE_SCAN_DEPTH) {
        return 0;
    }
    let entries;
    try {
        entries = await readdir(dirPath, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EACCES' || err?.code === 'EPERM') {
            return 0;
        }
        throw err;
    }

    let count = 0;
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.')) continue;

        if (entry.isFile()) {
            const lowerName = entry.name.toLowerCase();
            if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) {
                count += 1;
            }
        } else if (entry.isDirectory() && depth < MAX_STATUS_NOTE_SCAN_DEPTH) {
            count += await countVaultMarkdownNotes(path.join(dirPath, entry.name), depth + 1);
        }
    }
    return count;
}

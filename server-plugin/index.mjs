/**
 * SillyTavern `1.20.1` Server Plugin: `st-vault-rag` (`/api/plugins/st-vault-rag/*`).
 *
 * Zero static bare npm imports (safe when symlinked or copied into `<ST>/plugins/st-vault-rag`).
 * Enforces strict `path.relative` + `realpath` containment per user (`req.user.directories.root`),
 * keeps derived SQLite indexes outside the clean Obsidian Markdown vault, and cleans up all
 * file watchers + SQLite handles on `exit()`.
 */
import { createHash, randomUUID } from 'node:crypto';
import dns from 'node:dns';
import { existsSync } from 'node:fs';
import {
    lstat,
    mkdir,
    readdir,
    readFile,
    realpath,
    rename,
    rm,
    unlink,
    writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
import { createVaultEmbedder, DEFAULT_TRANSFORMERS_MODEL, disposeEmbedderWorker } from '../core/embedder.mjs';
import { convertLorebookToMarkdownNotes } from '../core/lorebook-converter.mjs';
import {
    composeMarkdownNote,
    extractLinksFromNote,
    inspectMarkdownNote,
    normalizeLookupKey,
} from '../core/markdown-parser.mjs';
import { buildPageLookupMaps, ObsidianVaultIndex, queryVaultNeighborsUnified, queryVaultsUnified, readVaultPageUnified } from '../core/vault-index.mjs';

export const PLUGIN_VERSION = '1.4.1';

export const PLUGIN_CAPABILITIES = Object.freeze({
    agentTools: true,
    noteWorkbench: true,
    noteMerge: true,
    pinnedNotes: true,
});

export const info = {
    id: 'st-vault-rag',
    name: 'RavenVault',
    description: 'RavenVault — Passive 4-Signal Markdown Wiki-RAG (Gazetteer + SQLite FTS5 BM25 + CPU ONNX + 1-Hop Wikilinks)',
};

const SAFE_VAULT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_EMBEDDER_MODES = new Set(['transformers', 'lexical', 'openai']);
const ALLOWED_EMBEDDER_SECRET_KEYS = new Set(['', 'api_key_openai', 'api_key_openrouter', 'api_key_custom']);
const MAX_COMPILE_RAW_TEXT_CHARS = 500_000;
const MAX_LOREBOOK_JSON_CHARS = 2_000_000;
const MAX_STATUS_NOTE_SCAN_DEPTH = 8;
const TIER_PRECEDENCE = Object.freeze({
    chat: 3,
    character: 2,
    group: 2,
    global: 1,
});
const LOCAL_LLM_PORTS = [5001, 5011, 11434, 1234, 8080, 5000];
const DEFAULT_ALLOWED_COMPILER_ORIGINS = new Set(
    LOCAL_LLM_PORTS.flatMap(port => [
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
    ]),
);
const DEFAULT_ALLOWED_EMBEDDER_ORIGINS = new Set(
    LOCAL_LLM_PORTS.flatMap(port => [
        `http://127.0.0.1:${port}`,
        `http://localhost:${port}`,
        `http://[::1]:${port}`,
    ]),
);

/**
 * @typedef {{
 *   idx: ObsidianVaultIndex,
 *   resolved: { vaultId: string, vaultDir: string, dbPath: string, isExternal: boolean },
 *   inFlight: number,
 *   drainWaiters: Array<() => void>,
 * }} OpenIndexEntry
 */
/** @type {Map<string, OpenIndexEntry>} */
const openIndexes = new Map();
/** @type {Map<string, Promise<OpenIndexEntry>>} */
const pendingOpens = new Map();
/** @type {Map<string, Promise<void>>} */
const dbOpenLocks = new Map();
/** @type {Map<string, Promise<void>>} */
const metaWriteLocks = new Map();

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

async function isAdminAuthorized(req) {
    const accountsEnabled = await isUserAccountsEnabled();
    if (req?.user?.profile !== undefined || accountsEnabled) {
        return Boolean(req?.user?.profile?.admin);
    }
    return true;
}

function normalizeEmbedderMode(rawMode) {
    if (rawMode === undefined || rawMode === null || (typeof rawMode === 'string' && rawMode.trim() === '')) {
        return 'transformers';
    }
    const normalized = String(rawMode).trim().toLowerCase();
    if (ALLOWED_EMBEDDER_MODES.has(normalized)) {
        return normalized;
    }
    const err = new Error(`Invalid embedderMode '${rawMode}'. Allowed values: 'transformers', 'lexical', 'openai'.`);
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

function parseIpv4ToUint32(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

function isBlockedIpv4(ip) {
    const n = parseIpv4ToUint32(ip);
    if (n === null) return true;
    const a = (n >>> 24) & 0xff;
    const b = (n >>> 16) & 0xff;
    const c = (n >>> 8) & 0xff;

    if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this network")
    if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
    return false;
}

function parseIpv6Groups(rawIp) {
    const ip = String(rawIp).split('%')[0].toLowerCase();
    const doubleColonIdx = ip.indexOf('::');
    let leftParts = [];
    let rightParts = [];
    if (doubleColonIdx >= 0) {
        if (ip.indexOf('::', doubleColonIdx + 2) >= 0) return null;
        const leftStr = ip.slice(0, doubleColonIdx);
        const rightStr = ip.slice(doubleColonIdx + 2);
        leftParts = leftStr ? leftStr.split(':') : [];
        rightParts = rightStr ? rightStr.split(':') : [];
    } else {
        leftParts = ip.split(':');
    }

    const expandEmbeddedIpv4 = parts => {
        if (parts.length === 0) return parts;
        const last = parts[parts.length - 1];
        if (!last.includes('.')) return parts;
        const v4 = parseIpv4ToUint32(last);
        if (v4 === null) return null;
        const hi = ((v4 >>> 16) & 0xffff).toString(16);
        const lo = (v4 & 0xffff).toString(16);
        return [...parts.slice(0, -1), hi, lo];
    };

    if (doubleColonIdx >= 0) {
        rightParts = expandEmbeddedIpv4(rightParts);
        if (!rightParts) return null;
        if (leftParts.some(p => p.includes('.'))) return null;
    } else {
        leftParts = expandEmbeddedIpv4(leftParts);
        if (!leftParts) return null;
    }

    const totalExplicit = leftParts.length + rightParts.length;
    if (doubleColonIdx >= 0 ? totalExplicit >= 8 : totalExplicit !== 8) {
        return null;
    }

    const missing = doubleColonIdx >= 0 ? 8 - totalExplicit : 0;
    const allParts = [
        ...leftParts,
        ...Array.from({ length: missing }, () => '0'),
        ...rightParts,
    ];
    const groups = new Uint16Array(8);
    for (let i = 0; i < 8; i++) {
        if (!/^[0-9a-f]{1,4}$/.test(allParts[i])) return null;
        groups[i] = Number.parseInt(allParts[i], 16);
    }
    return groups;
}

function groupsToIpv4String(hi, lo) {
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function isBlockedIpv6(ip) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;

    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (allZeroPrefix6 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-compatible ::/96
    if (allZeroPrefix6) return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    // IPv4-mapped ::ffff:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
        return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
        return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    }
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)) {
        return isBlockedIpv4(groupsToIpv4String(g[6], g[7]));
    }
    // 6to4 2002::/16
    if (g[0] === 0x2002) {
        return isBlockedIpv4(groupsToIpv4String(g[1], g[2]));
    }
    // Teredo 2001::/32 (client IPv4 obfuscated in g[6], g[7] ^ 0xffff)
    if (g[0] === 0x2001 && g[1] === 0x0000) {
        return isBlockedIpv4(groupsToIpv4String(g[6] ^ 0xffff, g[7] ^ 0xffff));
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // Deprecated site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
}

function isBlockedIp(rawIp) {
    const ip = String(rawIp ?? '').split('%')[0].trim();
    const version = net.isIP(ip);
    if (version === 4) return isBlockedIpv4(ip);
    if (version === 6) return isBlockedIpv6(ip);
    return true;
}

function getAllowedCompilerOrigins() {
    const origins = new Set(DEFAULT_ALLOWED_COMPILER_ORIGINS);
    const raw = String(process.env.ST_VAULT_RAG_ALLOWED_COMPILER_ORIGINS || '').trim();
    if (!raw) return origins;
    for (const token of raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
        try {
            const parsed = new URL(token);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                origins.add(parsed.origin);
            }
        } catch {
            // Ignore malformed whitelist entries.
        }
    }
    return origins;
}

async function validateCompilerApiBaseUrl(req, rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl ?? '').trim());
    } catch {
        const err = new Error('Invalid compiler apiBaseUrl.');
        err.statusCode = 400;
        throw err;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        const err = new Error('Compiler apiBaseUrl must use http: or https:.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.username || parsed.password) {
        const err = new Error('Compiler apiBaseUrl must not contain embedded credentials.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.search || parsed.hash) {
        const err = new Error('Compiler apiBaseUrl must not contain query parameters or hash fragments.');
        err.statusCode = 400;
        throw err;
    }

    const allowedOrigins = getAllowedCompilerOrigins();
    if (allowedOrigins.has(parsed.origin)) {
        return parsed.toString().replace(/\/+$/, '');
    }

    if (!(await isAdminAuthorized(req))) {
        const err = new Error('Admin privileges are required to use custom compiler API endpoints.');
        err.statusCode = 403;
        throw err;
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    if (
        !host
        || host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || host.endsWith('.internal')
    ) {
        const err = new Error(`Blocked private/local compiler hostname '${host}'.`);
        err.statusCode = 403;
        throw err;
    }

    if (net.isIP(host) !== 0) {
        if (isBlockedIp(host)) {
            const err = new Error(`Blocked private/reserved compiler IP '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
        return parsed.toString().replace(/\/+$/, '');
    }

    let resolvedAddrs;
    try {
        resolvedAddrs = await dns.promises.lookup(host, { all: true });
    } catch {
        const err = new Error(`Unable to resolve compiler API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    if (!Array.isArray(resolvedAddrs) || resolvedAddrs.length === 0) {
        const err = new Error(`Unable to resolve compiler API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    for (const entry of resolvedAddrs) {
        if (isBlockedIp(entry?.address)) {
            const err = new Error(`Blocked private/reserved IP resolved for compiler host '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
    }

    return parsed.toString().replace(/\/+$/, '');
}

function getAllowedEmbedderOrigins() {
    const origins = new Set(DEFAULT_ALLOWED_EMBEDDER_ORIGINS);
    const raw = String(process.env.ST_VAULT_RAG_ALLOWED_EMBEDDER_ORIGINS || '').trim();
    if (!raw) return origins;
    for (const token of raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
        try {
            const parsed = new URL(token);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                origins.add(parsed.origin);
            }
        } catch {
            // Ignore malformed whitelist entries.
        }
    }
    return origins;
}

async function validateEmbedderApiBaseUrl(req, rawUrl) {
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed) {
        const err = new Error('embedderApiUrl is required when embedderMode is openai.');
        err.statusCode = 400;
        throw err;
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        const err = new Error('Invalid embedderApiUrl.');
        err.statusCode = 400;
        throw err;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        const err = new Error('embedderApiUrl must use http: or https:.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.username || parsed.password) {
        const err = new Error('embedderApiUrl must not contain embedded credentials.');
        err.statusCode = 400;
        throw err;
    }
    if (parsed.search || parsed.hash) {
        const err = new Error('embedderApiUrl must not contain query parameters or hash fragments.');
        err.statusCode = 400;
        throw err;
    }

    const allowedOrigins = getAllowedEmbedderOrigins();
    if (allowedOrigins.has(parsed.origin)) {
        return parsed.toString().replace(/\/+$/, '');
    }

    if (!(await isAdminAuthorized(req))) {
        const err = new Error('Admin privileges are required to use custom embedder API endpoints.');
        err.statusCode = 403;
        throw err;
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
    if (
        !host
        || host === 'localhost'
        || host.endsWith('.localhost')
        || host.endsWith('.local')
        || host.endsWith('.internal')
    ) {
        const err = new Error(`Blocked private/local embedder hostname '${host}'.`);
        err.statusCode = 403;
        throw err;
    }

    if (net.isIP(host) !== 0) {
        if (isBlockedIp(host)) {
            const err = new Error(`Blocked private/reserved embedder IP '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
        return parsed.toString().replace(/\/+$/, '');
    }

    let resolvedAddrs;
    try {
        resolvedAddrs = await dns.promises.lookup(host, { all: true });
    } catch {
        const err = new Error(`Unable to resolve embedder API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    if (!Array.isArray(resolvedAddrs) || resolvedAddrs.length === 0) {
        const err = new Error(`Unable to resolve embedder API hostname '${host}'.`);
        err.statusCode = 400;
        throw err;
    }
    for (const entry of resolvedAddrs) {
        if (isBlockedIp(entry?.address)) {
            const err = new Error(`Blocked private/reserved IP resolved for embedder host '${host}'.`);
            err.statusCode = 403;
            throw err;
        }
    }

    return parsed.toString().replace(/\/+$/, '');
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
        resolvedKey = String(process.env.ST_VAULT_RAG_EMBEDDER_API_KEY || '');
    }

    return resolvedKey;
}

async function resolveEmbedderOptions(req, raw = {}) {
    const mode = normalizeEmbedderMode(raw?.embedderMode);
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

    if (mode === 'transformers') {
        const model = rawModel || DEFAULT_TRANSFORMERS_MODEL;
        return {
            mode,
            model,
            apiBaseUrl: '',
            apiKey: '',
            secretKey: '',
            signature: `transformers:${model}`,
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

async function resolveRealOrPlannedPath(targetPath) {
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

async function assertPathUnderRoot(rootDir, candidatePath, { allowEqual = false } = {}) {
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

function getUserVaultsRoot(req) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    return path.join(userRoot, 'vaults');
}

function getUserIndexRoot(req) {
    const userRoot = req?.user?.directories?.root;
    if (!userRoot) {
        const err = new Error('Missing authenticated user directories on request.');
        err.statusCode = 401;
        throw err;
    }
    return path.join(userRoot, 'vault-rag-indexes');
}

async function resolveVaultPaths(req, rawVaultId = 'default', externalPath = '') {
    const indexRoot = getUserIndexRoot(req);
    await mkdir(indexRoot, { recursive: true });

    if (externalPath && String(externalPath).trim()) {
        if (!(await isAdminAuthorized(req))) {
            const err = new Error('Admin privileges are required to access external vault directories.');
            err.statusCode = 403;
            throw err;
        }

        const rawAllowed = process.env.ST_VAULT_RAG_EXTERNAL_DIRS || '';
        const allowedRoots = rawAllowed.split(path.delimiter).map(s => s.trim()).filter(Boolean);
        if (allowedRoots.length === 0) {
            const err = new Error('External vault paths are disabled unless ST_VAULT_RAG_EXTERNAL_DIRS is set.');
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
            const err = new Error('External vault path is not inside ST_VAULT_RAG_EXTERNAL_DIRS.');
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
        return {
            vaultId: `ext_${extHash}`,
            vaultDir: realVerifiedDir,
            dbPath: path.join(indexRoot, `ext_${extHash}.sqlite`),
            isExternal: true,
        };
    }

    const vaultId = String(rawVaultId || 'default').trim();
    if (!SAFE_VAULT_ID_RE.test(vaultId)) {
        const err = new Error(`Invalid vaultId '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
        err.statusCode = 400;
        throw err;
    }

    const vaultsRoot = getUserVaultsRoot(req);
    await mkdir(vaultsRoot, { recursive: true });
    const vaultDir = await assertPathUnderRoot(vaultsRoot, path.join(vaultsRoot, vaultId));
    const dbPath = await assertPathUnderRoot(indexRoot, path.join(indexRoot, `${vaultId}.sqlite`));
    return { vaultId, vaultDir, dbPath, isExternal: false };
}

async function withDbOpenLock(dbPath, fn) {
    const prev = dbOpenLocks.get(dbPath) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    dbOpenLocks.set(dbPath, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (dbOpenLocks.get(dbPath) === chained) {
            dbOpenLocks.delete(dbPath);
        }
    }
}

function acquireEntryLease(entry) {
    entry.inFlight += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        if (entry.inFlight === 0 && entry.drainWaiters.length > 0) {
            const waiters = entry.drainWaiters.splice(0);
            for (const resolve of waiters) {
                resolve();
            }
        }
    };
}

async function waitForEntryDrain(entry) {
    if (!entry || entry.inFlight <= 0) return;
    await new Promise(resolve => {
        entry.drainWaiters.push(resolve);
    });
}

async function drainAndCloseEntry(entry) {
    if (!entry) return;
    await waitForEntryDrain(entry);
    await Promise.resolve(entry.idx.close()).catch(() => {});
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
                const embedder = createVaultEmbedder({
                    mode: emb.mode,
                    model: emb.model,
                    apiBaseUrl: emb.apiBaseUrl,
                    apiKey: emb.apiKey,
                    cacheDir: process.env.ST_TRANSFORMERS_CACHE_DIR || null,
                    allowLexicalFallback: true,
                    hostDirs: [process.cwd()],
                });
                const created = new ObsidianVaultIndex({
                    vaultDir: resolved.vaultDir,
                    dbPath: resolved.dbPath,
                    embedder,
                    candidateHostDirs: [process.cwd()],
                    createMissingVaultDir: !resolved.isExternal,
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
    embedderMode = 'transformers',
    embedderModel = '',
    embedderApiUrl = '',
    embedderSecretKey = '',
    requireEmbeddings = true,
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

async function withResolvedTierIndexes(req, rawItems, fn, { requireEmbeddings = true } = {}) {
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

function parseOptionalStringArg(val, fieldName) {
    if (val === undefined) return '';
    if (typeof val !== 'string') {
        const err = new Error(`${fieldName} must be a string when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return val;
}

function parseOptionalCharacterMode(val) {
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

function parseOptionalPositiveNumberArg(val, fieldName, { defaultVal, min, max }) {
    if (val === undefined) return defaultVal;
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
        const err = new Error(`${fieldName} must be a positive finite number when provided.`);
        err.statusCode = 400;
        throw err;
    }
    return Math.min(max, Math.max(min, Math.floor(val)));
}

function parseAgentTiersInput(body) {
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

async function validateNotePath(vaultDir, rawRelPath, { mustExist = false } = {}) {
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

async function atomicWriteMarkdown(targetAbs, content) {
    await mkdir(path.dirname(targetAbs), { recursive: true });
    const tmp = `${targetAbs}.tmp-${process.pid}-${randomUUID()}`;
    try {
        await writeFile(tmp, String(content ?? ''), 'utf8');
        await rename(tmp, targetAbs);
    } finally {
        await unlink(tmp).catch(() => {});
    }
}

function normalizeMetaRelPath(raw) {
    return String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

async function getVaultMetaPath(req, vaultId) {
    const indexRoot = getUserIndexRoot(req);
    await mkdir(indexRoot, { recursive: true });
    return assertPathUnderRoot(indexRoot, path.join(indexRoot, `${vaultId}.meta.json`));
}

async function withMetaLock(metaPath, fn) {
    const prev = metaWriteLocks.get(metaPath) ?? Promise.resolve();
    let release;
    const next = new Promise(resolve => {
        release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    metaWriteLocks.set(metaPath, chained);
    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (metaWriteLocks.get(metaPath) === chained) {
            metaWriteLocks.delete(metaPath);
        }
    }
}

function dedupeNormalizedMetaList(rawList) {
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

async function readVaultMeta(metaPath) {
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

async function writeVaultMetaAtomic(metaPath, metaInput) {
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
    await mkdir(path.dirname(metaPath), { recursive: true });
    const tmp = `${metaPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
        await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
        await rename(tmp, metaPath);
    } finally {
        await unlink(tmp).catch(() => {});
    }
    return normalized;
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

async function preflightExistingVaultPaths(req, rawVaultId = 'default', externalPath = '') {
    if (externalPath && String(externalPath).trim()) {
        if (!(await isAdminAuthorized(req))) {
            const err = new Error('Admin privileges are required to access external vault directories.');
            err.statusCode = 403;
            throw err;
        }
        const rawAllowed = process.env.ST_VAULT_RAG_EXTERNAL_DIRS || '';
        const allowedRoots = rawAllowed.split(path.delimiter).map(s => s.trim()).filter(Boolean);
        if (allowedRoots.length === 0) {
            const err = new Error('External vault paths are disabled unless ST_VAULT_RAG_EXTERNAL_DIRS is set.');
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
            const err = new Error('External vault path is not inside ST_VAULT_RAG_EXTERNAL_DIRS.');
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
        return resolveVaultPaths(req, rawVaultId, externalPath);
    }

    const vaultId = String(rawVaultId || 'default').trim();
    if (!SAFE_VAULT_ID_RE.test(vaultId)) {
        const err = new Error(`Invalid vaultId '${vaultId}'. Use 1-64 alphanumeric, '_' or '-' chars.`);
        err.statusCode = 400;
        throw err;
    }

    const vaultsRoot = getUserVaultsRoot(req);
    const candidateVaultDir = await assertPathUnderRoot(vaultsRoot, path.join(vaultsRoot, vaultId));
    let st;
    try {
        st = await lstat(candidateVaultDir);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return null;
        }
        throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
        return null;
    }
    return resolveVaultPaths(req, vaultId, '');
}

function sha256Utf8(text) {
    return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

async function assertDistinctSizedMergeTargets(sourceValidated, targetValidated) {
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

function sanitizeCompilerUpstreamError(rawErr, rawApiKey = '') {
    let message = rawErr instanceof Error ? rawErr.message : String(rawErr ?? '');
    const key = typeof rawApiKey === 'string' ? rawApiKey : '';
    const trimmedKey = key.trim();
    if (key && key !== 'not-needed') {
        message = message.split(key).join('[REDACTED]');
    }
    if (trimmedKey && trimmedKey !== 'not-needed' && trimmedKey !== key) {
        message = message.split(trimmedKey).join('[REDACTED]');
    }
    message = message
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240) || 'Upstream compiler request failed.';
    const err = new Error(message);
    err.statusCode = 502;
    return err;
}

function sendError(res, err) {
    let code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    if (code === 500) {
        if (err?.code === 'ENOENT') code = 404;
        else if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR') code = 400;
    }
    let message = err?.message || 'Internal server error.';
    if (code === 500) {
        message = 'Internal server error.';
    } else if (code === 502) {
        message = String(message)
            .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
            .replace(/[\x00-\x1f\x7f]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 240) || 'Upstream request failed.';
    }
    res.status(code).json({ ok: false, error: message });
}

async function countVaultMarkdownNotes(dirPath, depth = 0) {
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

export async function init(router) {
    router.get('/status', async (req, res) => {
        try {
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

            const prefix = indexRoot.endsWith(path.sep) ? indexRoot : `${indexRoot}${path.sep}`;
            let activeIndexes = 0;
            const indexingProgress = {};
            for (const entry of openIndexes.values()) {
                if (path.resolve(entry.idx.dbPath).startsWith(prefix)) {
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

            res.json({
                ok: true,
                pluginId: info.id,
                pluginVersion: PLUGIN_VERSION,
                capabilities: PLUGIN_CAPABILITIES,
                vaults,
                activeIndexes,
                totalNotes,
                vaultCounts,
                indexingProgress,
            });
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/embedder/test', async (req, res) => {
        try {
            const emb = await resolveEmbedderOptions(req, req.body ?? {});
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
                hostDirs: [process.cwd()],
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
            const action = String(req.body?.action || 'list');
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
                const metaPath = await getVaultMetaPath(req, vaultId);
                await withDbOpenLock(dbPath, async () => {
                    const matchingPending = [];
                    for (const [key, promise] of pendingOpens.entries()) {
                        if (key.startsWith(`${dbPath}::`)) {
                            matchingPending.push(promise.catch(() => null));
                        }
                    }
                    if (matchingPending.length > 0) {
                        await Promise.allSettled(matchingPending);
                    }
                    const toEvict = [];
                    for (const [key, entry] of openIndexes.entries()) {
                        if (entry.idx.dbPath === dbPath || key.startsWith(`${dbPath}::`)) {
                            openIndexes.delete(key);
                            toEvict.push(entry);
                        }
                    }
                    if (toEvict.length > 0) {
                        await Promise.all(toEvict.map(drainAndCloseEntry));
                    }
                    await rm(vaultDir, { recursive: true, force: true });
                    await rm(dbPath, { force: true });
                    await rm(`${dbPath}-wal`, { force: true });
                    await rm(`${dbPath}-shm`, { force: true });
                    await rm(metaPath, { force: true });
                });
                return res.json({ ok: true, deleted: vaultId });
            }

            let vaults = [];
            try {
                const entries = await readdir(vaultsRoot, { withFileTypes: true });
                vaults = entries
                    .filter(e => e.isDirectory() && SAFE_VAULT_ID_RE.test(e.name))
                    .map(e => e.name)
                    .sort();
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err;
            }
            return res.json({ ok: true, vaults });
        } catch (err) {
            return sendError(res, err);
        }
    });

    function parseStringArrayJson(rawJson) {
        if (typeof rawJson !== 'string' || !rawJson.trim()) return [];
        try {
            const parsed = JSON.parse(rawJson);
            if (!Array.isArray(parsed)) return [];
            return parsed
                .map(v => (typeof v === 'string' ? v.trim() : ''))
                .filter(Boolean);
        } catch {
            return [];
        }
    }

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
                    const rawNotes = idx.db
                        .prepare(`
                            SELECT
                                p.page_id,
                                p.rel_path,
                                p.title,
                                p.entity_type,
                                p.aliases_json,
                                p.tags_json,
                                p.visibility,
                                p.lead_summary,
                                p.rag_enabled,
                                p.is_constant,
                                COALESCE(SUM(s.token_estimate), 0) AS token_estimate
                            FROM pages p
                            LEFT JOIN sections s ON s.page_id = p.page_id
                            GROUP BY p.page_id
                            ORDER BY p.rel_path ASC
                        `)
                        .all();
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
                        const aliases = parseStringArrayJson(row.aliases_json);
                        const tags = parseStringArrayJson(row.tags_json);
                        const mtimeMs = mtimes[rowIdx] ?? 0;
                        if (ragEnabled && !disabled && pinned) {
                            pinnedNoteCount += 1;
                            pinnedTokenEstimate += tokenEstimate;
                        }
                        return {
                            ...row,
                            aliases,
                            tags,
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

    function extractFirstH1OutsideFences(markdown) {
        const lines = String(markdown ?? '').split('\n');
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        for (const line of lines) {
            if (!inFence) {
                const open = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
                if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
                    inFence = true;
                    fenceChar = open[1][0];
                    fenceLen = open[1].length;
                    continue;
                }
                const h1 = line.match(/^#\s+(.+?)\s*$/);
                if (h1) return h1[1].trim();
            } else {
                const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
                if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
                    inFence = false;
                    fenceChar = '';
                    fenceLen = 0;
                }
            }
        }
        return '';
    }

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

                    const pageRows = idx.db.prepare(`
                        SELECT page_id, rel_path, title, title_key, entity_type, aliases_json, visibility
                        FROM pages
                        ORDER BY rel_path ASC
                    `).all();
                    const mappedPages = pageRows.map(row => ({
                        pageId: row.page_id,
                        relPath: row.rel_path,
                        title: row.title,
                        titleKey: row.title_key,
                        entityType: row.entity_type,
                        aliases: parseStringArrayJson(row.aliases_json),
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
                candidateHostDirs: [process.cwd()],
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

    router.post('/sync', async (req, res) => {
        try {
            const payload = await withVaultIndex(
                req,
                {
                    vaultId: req.body?.vaultId,
                    externalPath: req.body?.externalPath,
                    ...extractEmbedderPayload(req.body),
                },
                async ({ idx, resolved }) => {
                    const syncResult = await idx.syncVault({ force: Boolean(req.body?.force) });
                    return { ok: true, vaultId: resolved.vaultId, sync: syncResult };
                },
            );
            res.json(payload);
        } catch (err) {
            sendError(res, err);
        }
    });

    router.post('/query', async (req, res) => {
        try {
            if (req.body?.knowerContextText !== undefined && typeof req.body.knowerContextText !== 'string') {
                return res.status(400).json({ ok: false, error: 'knowerContextText must be a string when provided.' });
            }
            if (req.body?.includeConstant !== undefined && typeof req.body.includeConstant !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'includeConstant must be a boolean when provided.' });
            }

            const queryArgs = {
                queryText: req.body?.queryText ?? '',
                latestTurnText: req.body?.latestTurnText ?? '',
                priorContextText: req.body?.priorContextText ?? '',
                activeCharacter: req.body?.activeCharacter ?? '',
                characterMode: req.body?.characterMode ?? 'character',
                tokenBudget: Number(req.body?.tokenBudget) > 0 ? Number(req.body.tokenBudget) : 800,
                maxPrimarySections: Number(req.body?.maxPrimarySections) > 0 ? Number(req.body.maxPrimarySections) : 5,
                expandHops: req.body?.expandHops === false || Number(req.body?.expandHops) === 0 ? 0 : 1,
            };
            if (typeof req.body?.knowerContextText === 'string') {
                queryArgs.knowerContextText = req.body.knowerContextText;
            }
            if (typeof req.body?.includeConstant === 'boolean') {
                queryArgs.includeConstant = req.body.includeConstant;
            }

            if (req.body?.tiers === undefined) {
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
                        const result = await idx.queryVault({
                            ...queryArgs,
                            disabledRelPaths: meta.disabledRelPaths,
                            pinnedRelPaths: meta.pinnedRelPaths,
                            unpinnedRelPaths: meta.unpinnedRelPaths,
                        });
                        const relByPageId = new Map(
                            idx.db.prepare('SELECT page_id, rel_path FROM pages').all().map(r => [r.page_id, r.rel_path]),
                        );
                        const hits = Array.isArray(result.hits)
                            ? result.hits.map(hit => ({ ...hit, relPath: relByPageId.get(hit.pageId) ?? '' }))
                            : [];
                        return { ok: true, vaultId: resolved.vaultId, ...result, hits };
                    },
                );
                return res.json(payload);
            }

            if (!Array.isArray(req.body.tiers)) {
                return res.status(400).json({ ok: false, error: 'tiers must be an array when provided.' });
            }

            if (req.body.tiers.length === 0) {
                const rawMode = String(req.body?.embedderMode ?? '').trim().toLowerCase();
                const effectiveEmbedderMode = ALLOWED_EMBEDDER_MODES.has(rawMode) ? rawMode : 'transformers';
                return res.json({
                    ok: true,
                    vaultIds: [],
                    tiers: [],
                    injectedPrompt: '',
                    hits: [],
                    neighborSummaries: [],
                    tokenEstimate: 0,
                    pinnedCount: 0,
                    pinnedTokenEstimate: 0,
                    latencyMs: 0,
                    gatedOut: true,
                    telemetry: {
                        topBm25: 0,
                        topCosine: 0,
                        gazetteerHits: 0,
                        effectiveEmbedderMode,
                        embedderFallbackReason: null,
                        pinnedCount: 0,
                        pinnedTokenEstimate: 0,
                    },
                });
            }

            const payload = await withResolvedTierIndexes(req, req.body.tiers, async activeTiers => {
                const result = await queryVaultsUnified({
                    tiers: activeTiers,
                    ...queryArgs,
                });
                const relByTierAndPage = new Map();
                for (const tier of activeTiers) {
                    const rows = tier.index.db.prepare('SELECT page_id, rel_path FROM pages').all();
                    for (const row of rows) {
                        relByTierAndPage.set(`${tier.vaultId}::${row.page_id}`, row.rel_path);
                    }
                }
                const hits = Array.isArray(result.hits)
                    ? result.hits.map(hit => ({
                        ...hit,
                        relPath: relByTierAndPage.get(`${hit.vaultId}::${hit.pageId}`) ?? '',
                    }))
                    : [];
                return {
                    ok: true,
                    vaultIds: activeTiers.map(t => t.vaultId),
                    tiers: activeTiers.map(t => ({ tier: t.tier, vaultId: t.vaultId })),
                    ...result,
                    hits,
                };
            });
            return res.json(payload);
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/agent/read-page', async (req, res) => {
        try {
            const rawTarget = req.body?.target;
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                return res.status(400).json({ ok: false, error: 'target must be a non-empty string.' });
            }
            const heading = parseOptionalStringArg(req.body?.heading, 'heading');
            const tokenBudget = parseOptionalPositiveNumberArg(req.body?.tokenBudget, 'tokenBudget', {
                defaultVal: 600,
                min: 80,
                max: 2500,
            });
            const activeCharacter = parseOptionalStringArg(req.body?.activeCharacter, 'activeCharacter');
            const characterMode = parseOptionalCharacterMode(req.body?.characterMode);
            const knowerContextText = parseOptionalStringArg(req.body?.knowerContextText, 'knowerContextText');
            const rawTiers = parseAgentTiersInput(req.body);

            if (rawTiers.length === 0) {
                return res.json({ ok: true, found: false });
            }

            const result = await withResolvedTierIndexes(req, rawTiers, activeTiers => readVaultPageUnified({
                tiers: activeTiers,
                target: rawTarget,
                heading,
                activeCharacter,
                characterMode,
                knowerContextText,
                tokenBudget,
            }), { requireEmbeddings: false });
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
        }
    });

    router.post('/agent/neighbors', async (req, res) => {
        try {
            const rawTarget = req.body?.target;
            if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
                return res.status(400).json({ ok: false, error: 'target must be a non-empty string.' });
            }
            let direction = 'both';
            if (req.body?.direction !== undefined) {
                if (typeof req.body.direction !== 'string') {
                    return res.status(400).json({ ok: false, error: "direction must be 'both', 'outgoing', 'backlinks', or 'incoming'." });
                }
                const normDir = req.body.direction.trim().toLowerCase();
                if (normDir !== 'both' && normDir !== 'outgoing' && normDir !== 'backlinks' && normDir !== 'incoming') {
                    return res.status(400).json({ ok: false, error: `Invalid direction '${req.body.direction}'. Allowed values: 'both', 'outgoing', 'backlinks', 'incoming'.` });
                }
                direction = normDir;
            }
            const relationType = parseOptionalStringArg(req.body?.relationType, 'relationType');
            const limit = parseOptionalPositiveNumberArg(req.body?.limit, 'limit', {
                defaultVal: 25,
                min: 1,
                max: 100,
            });
            const activeCharacter = parseOptionalStringArg(req.body?.activeCharacter, 'activeCharacter');
            const characterMode = parseOptionalCharacterMode(req.body?.characterMode);
            const knowerContextText = parseOptionalStringArg(req.body?.knowerContextText, 'knowerContextText');
            const rawTiers = parseAgentTiersInput(req.body);

            if (rawTiers.length === 0) {
                return res.json({ ok: true, found: false });
            }

            const result = await withResolvedTierIndexes(req, rawTiers, activeTiers => queryVaultNeighborsUnified({
                tiers: activeTiers,
                target: rawTarget,
                direction,
                relationType,
                activeCharacter,
                characterMode,
                knowerContextText,
                limit,
            }), { requireEmbeddings: false });
            return res.json({ ok: true, ...result });
        } catch (err) {
            return sendError(res, err);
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
            try {
                modelsResp = await fetch(`${validatedUrl}/models`, {
                    method: 'GET',
                    headers,
                    redirect: 'error',
                    signal: AbortSignal.timeout(10_000),
                });
            } catch (err) {
                throw sanitizeCompilerUpstreamError(err, rawApiKey);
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
            try {
                chatResp = await fetch(`${validatedUrl}/chat/completions`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(chatPayload),
                    redirect: 'error',
                    signal: AbortSignal.timeout(10_000),
                });
            } catch (err) {
                throw sanitizeCompilerUpstreamError(err, rawApiKey);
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
}

export async function exit() {
    while (pendingOpens.size > 0 || dbOpenLocks.size > 0) {
        await Promise.allSettled([...pendingOpens.values(), ...dbOpenLocks.values()]);
    }
    const entries = [...openIndexes.values()];
    openIndexes.clear();
    for (const entry of entries) {
        try {
            await drainAndCloseEntry(entry);
        } catch {
            // Ignore shutdown errors.
        }
    }
    await disposeEmbedderWorker().catch(() => {});
}

export default { info, init, exit };

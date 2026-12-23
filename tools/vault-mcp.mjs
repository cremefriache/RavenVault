#!/usr/bin/env node
/**
 * Standalone Zero-Dependency Read-Only MCP Server for RavenVault (`v1`).
 *
 * Exposes `vault_search`, `vault_read_page`, and `vault_neighbors` over stdio JSON-RPC 2.0
 * (auto-detecting newline-delimited JSON and `Content-Length` framing) with zero npm
 * dependencies, zero vault file writes, and strict `visibility: secret` / `known_by` /
 * `.meta.json` `disabledRelPaths` enforcement.
 *
 * Examples:
 *   node /path/to/RavenVault/tools/vault-mcp.mjs --vault /path/to/vault
 *   node /path/to/RavenVault/tools/vault-mcp.mjs --tier global=/path/to/global --tier character=/path/to/char --mode character --char "Captain Vane"
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVaultEmbedder, DEFAULT_TRANSFORMERS_MODEL } from '../core/embedder.mjs';
import * as vaultIndexModule from '../core/vault-index.mjs';

const PACKAGE_VERSION = (() => {
    try {
        const pkgRaw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
        const pkg = JSON.parse(pkgRaw);
        return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '1.4.0';
    } catch {
        return '1.4.0';
    }
})();

const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
    '2025-03-26',
    '2024-11-05',
    '2024-10-07',
]);

const ALLOWED_TIERS = new Set(['global', 'character', 'group', 'chat']);
const ALLOWED_MODES = new Set(['character', 'world_narrator']);
const ALLOWED_EMBEDDER_MODES = new Set(['lexical', 'transformers', 'openai']);
const ALLOWED_NEIGHBOR_DIRECTIONS = new Set(['both', 'outgoing', 'backlinks', 'incoming']);

const REPEATABLE_VALUE_FLAGS = new Set(['vault', 'tier']);
const SINGLE_VALUE_FLAGS = new Set([
    'db',
    'meta',
    'mode',
    'char',
    'scene-text',
    'embedder',
    'embed-url',
    'embed-model',
]);
const ALLOW_EMPTY_VALUE_FLAGS = new Set(['char', 'scene-text']);
const BOOLEAN_FLAGS = new Set(['help']);

const READ_ONLY_ANNOTATIONS = Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
});

export const MCP_TOOLS = Object.freeze([
    {
        name: 'vault_search',
        description: 'Search the configured Markdown lore vault(s) using hybrid retrieval and 1-hop wikilink expansion. Read-only and enforces secret/known_by visibility.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Search query or topic to look up in the vault.',
                },
                tokenBudget: {
                    type: 'integer',
                    description: 'Approximate maximum tokens to return.',
                },
            },
            required: ['query'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
    },
    {
        name: 'vault_read_page',
        description: 'Read a specific vault note or section by title, alias, pageId, relPath, or [[Target#Heading|Alias]]. Read-only and enforces secret/known_by visibility.',
        inputSchema: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'Note title, alias, relPath, pageId, or wikilink target (optionally with #Heading).',
                },
                heading: {
                    type: 'string',
                    description: 'Optional heading filter within the note.',
                },
                tokenBudget: {
                    type: 'integer',
                    description: 'Approximate maximum tokens to return.',
                },
            },
            required: ['target'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
    },
    {
        name: 'vault_neighbors',
        description: 'Inspect 1-hop outgoing wikilinks and incoming backlinks for a vault note. Read-only and scrubs unauthorized or muted notes.',
        inputSchema: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'Note title, alias, relPath, or pageId to inspect links for.',
                },
                direction: {
                    type: 'string',
                    enum: ['both', 'outgoing', 'backlinks'],
                    description: 'Link direction filter: both, outgoing, or backlinks.',
                },
                relationType: {
                    type: 'string',
                    description: 'Optional case-insensitive relation type filter.',
                },
                limit: {
                    type: 'integer',
                    description: 'Maximum links to return per direction.',
                },
            },
            required: ['target'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
    },
]);

function normalizeMetaRelPath(raw) {
    return String(raw ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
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

function defaultDbPathForVault(vaultDir) {
    const hash = createHash('sha256').update(path.resolve(vaultDir)).digest('hex').slice(0, 12);
    return path.join(tmpdir(), 'st-vault-rag-indexes', `vault-${hash}.sqlite`);
}

function resolveMetaCandidatePaths(tierEntry) {
    const explicit = tierEntry?.explicitMetaPath ?? tierEntry?.metaPath ?? '';
    if (explicit) {
        return { explicit: true, paths: [path.resolve(String(explicit))] };
    }
    const candidates = [];
    const dbPath = tierEntry?.dbPath ?? tierEntry?.index?.dbPath ?? '';
    if (dbPath) {
        const resolvedDb = path.resolve(String(dbPath));
        candidates.push(`${resolvedDb.replace(/\.sqlite$/i, '')}.meta.json`);
    }
    const vaultDir = tierEntry?.vaultDir ?? tierEntry?.index?.vaultDir ?? '';
    if (vaultDir) {
        const resolvedVault = path.resolve(String(vaultDir));
        const parentDir = path.dirname(resolvedVault);
        if (path.basename(parentDir) === 'vaults') {
            candidates.push(
                path.resolve(parentDir, '..', 'vault-rag-indexes', `${path.basename(resolvedVault)}.meta.json`),
            );
        }
    }
    return { explicit: false, paths: [...new Set(candidates)] };
}

async function readTierDisabledRelPaths(tierEntry) {
    const { explicit, paths } = resolveMetaCandidatePaths(tierEntry);
    const fallback = Array.isArray(tierEntry?.disabledRelPaths)
        ? dedupeNormalizedMetaList(tierEntry.disabledRelPaths)
        : [];
    if (paths.length === 0) {
        return fallback;
    }

    for (const metaPath of paths) {
        try {
            const raw = await readFile(metaPath, 'utf8');
            const parsed = JSON.parse(raw);
            return dedupeNormalizedMetaList(parsed?.disabledRelPaths);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                if (explicit) return [];
                continue;
            }
            if (err instanceof SyntaxError) {
                return [];
            }
            throw err;
        }
    }
    return fallback;
}

export function parseMcpCliArgs(argv) {
    const opts = {
        vaults: [],
        tiers: [],
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h') {
            opts.help = true;
            continue;
        }
        if (!arg.startsWith('--')) {
            throw new Error(`Unexpected positional argument '${arg}'. Run with --help.`);
        }
        const eqIdx = arg.indexOf('=');
        if (eqIdx >= 0) {
            const key = arg.slice(2, eqIdx);
            const val = arg.slice(eqIdx + 1);
            if (BOOLEAN_FLAGS.has(key)) {
                opts[key] = val === '' ? true : val !== 'false' && val !== '0';
            } else if (REPEATABLE_VALUE_FLAGS.has(key)) {
                if (!val) throw new Error(`Missing value for --${key}.`);
                if (key === 'vault') opts.vaults.push(val);
                else opts.tiers.push(val);
            } else if (SINGLE_VALUE_FLAGS.has(key)) {
                if (!val && !ALLOW_EMPTY_VALUE_FLAGS.has(key)) {
                    throw new Error(`Missing value for --${key}.`);
                }
                opts[key] = val;
            } else {
                throw new Error(`Unknown option --${key}. Run with --help.`);
            }
        } else {
            const key = arg.slice(2);
            if (BOOLEAN_FLAGS.has(key)) {
                opts[key] = true;
            } else if (REPEATABLE_VALUE_FLAGS.has(key) || SINGLE_VALUE_FLAGS.has(key)) {
                const next = argv[i + 1];
                if (next === undefined || (!ALLOW_EMPTY_VALUE_FLAGS.has(key) && (next === '-h' || next.startsWith('--')))) {
                    throw new Error(`Missing value for --${key}.`);
                }
                if (!next && !ALLOW_EMPTY_VALUE_FLAGS.has(key)) {
                    throw new Error(`Missing value for --${key}.`);
                }
                if (key === 'vault') opts.vaults.push(next);
                else if (key === 'tier') opts.tiers.push(next);
                else opts[key] = next;
                i += 1;
            } else {
                throw new Error(`Unknown option --${key}. Run with --help.`);
            }
        }
    }
    return opts;
}

export function formatMcpHelpText() {
    return [
        'RavenVault Read-Only MCP Server (stdio JSON-RPC 2.0)',
        '',
        'Usage:',
        '  node /path/to/RavenVault/tools/vault-mcp.mjs --vault /path/to/vault [options]',
        '  node /path/to/RavenVault/tools/vault-mcp.mjs --tier global=/path/to/global --tier character=/path/to/char [options]',
        '',
        'Options:',
        '  --vault <dir>                            Mount a global vault directory (repeatable)',
        '  --tier <global|character|group|chat>=<dir>  Mount a tiered vault directory (repeatable)',
        '  --db <sqlitePath>                        Override SQLite index path (single-vault only)',
        '  --meta <metaJsonPath>                    Override .meta.json path for disabledRelPaths (single-vault only)',
        '  --mode <character|world_narrator>        Visibility mode (default: character)',
        '  --char <activeCharacter>                 Active character name/alias for secret visibility (default: "")',
        '  --scene-text <text>                      Fixed knowerContextText for world_narrator mode (default: "")',
        '  --embedder <lexical|transformers|openai> Embedding mode (default: lexical)',
        '  --embed-url <url>                        OpenAI-compatible embeddings base URL (--embedder openai)',
        '  --embed-model <model>                    Embedding model override',
        '  -h, --help                               Show this help message',
    ].join('\n');
}

function parseTierSpec(rawSpec) {
    const str = String(rawSpec ?? '');
    const eqIdx = str.indexOf('=');
    if (eqIdx <= 0) {
        throw new Error(`Invalid --tier '${rawSpec}'. Expected <global|character|group|chat>=<dir>.`);
    }
    const tier = str.slice(0, eqIdx).trim().toLowerCase();
    const rawDir = str.slice(eqIdx + 1).trim();
    if (!ALLOWED_TIERS.has(tier)) {
        throw new Error(`Invalid tier '${tier}' in --tier '${rawSpec}'. Allowed tiers: global, character, group, chat.`);
    }
    if (!rawDir) {
        throw new Error(`Missing directory path in --tier '${rawSpec}'.`);
    }
    return { tier, rawDir };
}

function isPositiveFiniteNumber(val) {
    return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

function makeToolError(message) {
    return {
        content: [{ type: 'text', text: String(message || 'Invalid tool arguments.') }],
        isError: true,
    };
}

function makeToolSuccess(payload) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
    };
}

/**
 * Creates a testable MCP JSON-RPC 2.0 dispatcher over one or more RavenVault tiers.
 */
export function createVaultMcpDispatcher({
    tiers = [],
    activeCharacter = '',
    characterMode = 'character',
    sceneText = '',
    serverVersion = PACKAGE_VERSION,
} = {}) {
    const safeMode = ALLOWED_MODES.has(characterMode) ? characterMode : 'character';
    const safeChar = typeof activeCharacter === 'string' ? activeCharacter : String(activeCharacter ?? '');
    const safeSceneText = typeof sceneText === 'string' ? sceneText : '';

    async function buildFreshTiers() {
        const list = Array.isArray(tiers) ? tiers : [];
        const out = [];
        for (const entry of list) {
            if (!entry || !entry.index) continue;
            const disabledRelPaths = await readTierDisabledRelPaths(entry);
            out.push({
                ...entry,
                disabledRelPaths,
            });
        }
        return out;
    }

    async function handleToolCall(id, params) {
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return {
                jsonrpc: '2.0',
                id,
                error: { code: -32602, message: 'Invalid params: expected an object.' },
            };
        }

        const toolName = params.name;
        if (typeof toolName !== 'string' || !['vault_search', 'vault_read_page', 'vault_neighbors'].includes(toolName)) {
            return {
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Unknown tool: ${String(toolName ?? '')}` },
            };
        }

        const rawArgs = params.arguments === undefined ? {} : params.arguments;
        if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
            return {
                jsonrpc: '2.0',
                id,
                result: makeToolError('Invalid arguments: expected a JSON object.'),
            };
        }

        const freshTiers = await buildFreshTiers();

        try {
            if (toolName === 'vault_search') {
                if (typeof rawArgs.query !== 'string' || !rawArgs.query.trim()) {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: query must be a non-empty string.') };
                }
                if (rawArgs.tokenBudget !== undefined && !isPositiveFiniteNumber(rawArgs.tokenBudget)) {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: tokenBudget must be a positive number.') };
                }
                if (typeof vaultIndexModule.queryVaultsUnified !== 'function') {
                    throw new Error('queryVaultsUnified is unavailable in core/vault-index.mjs.');
                }
                const clampedBudget = rawArgs.tokenBudget !== undefined
                    ? Math.min(2500, Math.max(80, Math.floor(rawArgs.tokenBudget)))
                    : 450;
                const result = await vaultIndexModule.queryVaultsUnified({
                    tiers: freshTiers,
                    queryText: rawArgs.query,
                    latestTurnText: rawArgs.query,
                    activeCharacter: safeChar,
                    characterMode: safeMode,
                    knowerContextText: safeSceneText,
                    tokenBudget: clampedBudget,
                    includeConstant: false,
                });
                return { jsonrpc: '2.0', id, result: makeToolSuccess(result) };
            }

            if (toolName === 'vault_read_page') {
                if (typeof rawArgs.target !== 'string' || !rawArgs.target.trim()) {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: target must be a non-empty string.') };
                }
                if (rawArgs.heading !== undefined && typeof rawArgs.heading !== 'string') {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: heading must be a string.') };
                }
                if (rawArgs.tokenBudget !== undefined && !isPositiveFiniteNumber(rawArgs.tokenBudget)) {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: tokenBudget must be a positive number.') };
                }
                if (typeof vaultIndexModule.readVaultPageUnified !== 'function') {
                    throw new Error('readVaultPageUnified is unavailable in core/vault-index.mjs.');
                }
                const result = await vaultIndexModule.readVaultPageUnified({
                    tiers: freshTiers,
                    target: rawArgs.target,
                    heading: rawArgs.heading ?? '',
                    activeCharacter: safeChar,
                    characterMode: safeMode,
                    knowerContextText: safeSceneText,
                    tokenBudget: rawArgs.tokenBudget ?? 600,
                });
                return { jsonrpc: '2.0', id, result: makeToolSuccess(result) };
            }

            if (toolName === 'vault_neighbors') {
                if (typeof rawArgs.target !== 'string' || !rawArgs.target.trim()) {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: target must be a non-empty string.') };
                }
                let direction = 'both';
                if (rawArgs.direction !== undefined) {
                    if (typeof rawArgs.direction !== 'string') {
                        return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: direction must be a string.') };
                    }
                    const normalizedDir = rawArgs.direction.trim().toLowerCase();
                    if (!ALLOWED_NEIGHBOR_DIRECTIONS.has(normalizedDir)) {
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: makeToolError("Invalid arguments: direction must be one of 'both', 'outgoing', 'backlinks', or 'incoming'."),
                        };
                    }
                    direction = normalizedDir;
                }
                if (rawArgs.relationType !== undefined && typeof rawArgs.relationType !== 'string') {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: relationType must be a string.') };
                }
                if (rawArgs.limit !== undefined && !isPositiveFiniteNumber(rawArgs.limit)) {
                    return { jsonrpc: '2.0', id, result: makeToolError('Invalid arguments: limit must be a positive number.') };
                }
                if (typeof vaultIndexModule.queryVaultNeighborsUnified !== 'function') {
                    throw new Error('queryVaultNeighborsUnified is unavailable in core/vault-index.mjs.');
                }
                const result = await vaultIndexModule.queryVaultNeighborsUnified({
                    tiers: freshTiers,
                    target: rawArgs.target,
                    direction,
                    relationType: rawArgs.relationType ?? '',
                    activeCharacter: safeChar,
                    characterMode: safeMode,
                    knowerContextText: safeSceneText,
                    limit: rawArgs.limit ?? 25,
                });
                return { jsonrpc: '2.0', id, result: makeToolSuccess(result) };
            }
        } catch (err) {
            return {
                jsonrpc: '2.0',
                id,
                result: makeToolError(`Tool execution error: ${err?.message || String(err)}`),
            };
        }

        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
        };
    }

    async function dispatch(msg) {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            return {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid Request' },
            };
        }

        const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
        if (!hasId) {
            return null;
        }

        const id = msg.id;
        if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
            return {
                jsonrpc: '2.0',
                id,
                error: { code: -32600, message: 'Invalid Request' },
            };
        }

        switch (msg.method) {
            case 'initialize': {
                const clientVersion = typeof msg.params?.protocolVersion === 'string'
                    ? msg.params.protocolVersion
                    : '';
                const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
                    ? clientVersion
                    : '2024-11-05';
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        protocolVersion,
                        capabilities: { tools: {} },
                        serverInfo: {
                            name: 'ravenvault-mcp',
                            version: serverVersion,
                        },
                    },
                };
            }

            case 'ping':
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {},
                };

            case 'tools/list':
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        tools: MCP_TOOLS,
                    },
                };

            case 'tools/call':
                return handleToolCall(id, msg.params);

            default:
                return {
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32601, message: `Method not found: ${msg.method}` },
                };
        }
    }

    return { dispatch };
}

function findHeaderTerminator(buf) {
    const crlfIdx = buf.indexOf('\r\n\r\n');
    const lfIdx = buf.indexOf('\n\n');
    if (crlfIdx === -1 && lfIdx === -1) return null;
    if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
        return { index: crlfIdx, sepLen: 4 };
    }
    return { index: lfIdx, sepLen: 2 };
}

function looksLikeHeaderFrame(buf) {
    const preview = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8');
    const trimmed = preview.replace(/^[ \t\r\n]+/, '');
    if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return false;
    }
    const firstNl = trimmed.indexOf('\n');
    const firstLine = (firstNl >= 0 ? trimmed.slice(0, firstNl) : trimmed).replace(/\r$/, '');
    return /^[A-Za-z][A-Za-z0-9-]*:\s*/.test(firstLine);
}

function formatFramedReply(mode, response) {
    const json = JSON.stringify(response);
    if (mode === 'content-length') {
        const byteLen = Buffer.byteLength(json, 'utf8');
        return `Content-Length: ${byteLen}\r\n\r\n${json}`;
    }
    return `${json}\n`;
}

async function openConfiguredTiers(opts) {
    const specs = [];
    for (const rawDir of opts.vaults) {
        specs.push({ tier: 'global', rawDir });
    }
    for (const rawTierSpec of opts.tiers) {
        specs.push(parseTierSpec(rawTierSpec));
    }

    if (specs.length === 0) {
        throw new Error('Missing required --vault <dir> or --tier <global|character|group|chat>=<dir> option. Run with --help.');
    }
    if (opts.db !== undefined && specs.length > 1) {
        throw new Error('--db cannot be used when more than one --vault or --tier is configured.');
    }
    if (opts.meta !== undefined && specs.length > 1) {
        throw new Error('--meta cannot be used when more than one --vault or --tier is configured.');
    }

    const mode = opts.mode !== undefined ? String(opts.mode).trim() : 'character';
    if (!ALLOWED_MODES.has(mode)) {
        throw new Error(`Invalid --mode '${opts.mode}'. Allowed values: character, world_narrator.`);
    }

    const embedderMode = opts.embedder !== undefined
        ? String(opts.embedder).trim().toLowerCase()
        : 'lexical';
    if (!ALLOWED_EMBEDDER_MODES.has(embedderMode)) {
        throw new Error(`Invalid --embedder '${opts.embedder}'. Allowed values: lexical, transformers, openai.`);
    }

    let embedApiBaseUrl = '';
    let embedModel = '';
    let embedApiKey = '';
    if (embedderMode === 'openai') {
        const rawEmbedUrl = typeof opts['embed-url'] === 'string' ? opts['embed-url'].trim() : '';
        if (!rawEmbedUrl) {
            throw new Error('Missing required --embed-url <url> when --embedder openai is selected.');
        }
        let parsedEmbedUrl;
        try {
            parsedEmbedUrl = new URL(rawEmbedUrl);
        } catch {
            throw new Error(`Invalid --embed-url '${rawEmbedUrl}'. Expected a valid http:// or https:// URL.`);
        }
        if (parsedEmbedUrl.protocol !== 'http:' && parsedEmbedUrl.protocol !== 'https:') {
            throw new Error(`Invalid --embed-url '${rawEmbedUrl}'. Protocol must be http: or https:.`);
        }
        embedApiBaseUrl = parsedEmbedUrl.toString().replace(/\/+$/, '');
        embedModel = typeof opts['embed-model'] === 'string' ? opts['embed-model'].trim() : '';
        embedApiKey = String(process.env.ST_VAULT_RAG_EMBEDDER_API_KEY || '');
    } else if (embedderMode === 'transformers') {
        embedModel = typeof opts['embed-model'] === 'string' && opts['embed-model'].trim()
            ? opts['embed-model'].trim()
            : DEFAULT_TRANSFORMERS_MODEL;
    }

    const candidateHostDirs = process.env.SILLYTAVERN_DIR ? [path.resolve(process.env.SILLYTAVERN_DIR)] : [];
    const embedder = createVaultEmbedder({
        mode: embedderMode,
        model: embedModel,
        apiBaseUrl: embedApiBaseUrl,
        apiKey: embedApiKey,
        allowLexicalFallback: true,
        hostDirs: candidateHostDirs,
    });

    const explicitMetaPath = opts.meta ? path.resolve(String(opts.meta)) : '';
    const openedTiers = [];

    try {
        for (const spec of specs) {
            const vaultDir = path.resolve(String(spec.rawDir));
            let st;
            try {
                st = await stat(vaultDir);
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    throw new Error(`Vault directory does not exist: ${vaultDir}`);
                }
                throw err;
            }
            if (!st.isDirectory()) {
                throw new Error(`Vault path is not a directory: ${vaultDir}`);
            }

            const dbPath = opts.db ? path.resolve(String(opts.db)) : defaultDbPathForVault(vaultDir);
            const vaultId = path.basename(vaultDir) || spec.tier || 'default';
            const index = new vaultIndexModule.ObsidianVaultIndex({
                vaultDir,
                dbPath,
                embedder,
                candidateHostDirs,
                createMissingVaultDir: false,
            });
            openedTiers.push({
                tier: spec.tier,
                vaultId,
                vaultDir,
                dbPath,
                explicitMetaPath,
                index,
            });
            await index.syncVault();
        }
    } catch (err) {
        await Promise.allSettled(openedTiers.map(t => Promise.resolve(t.index.close())));
        throw err;
    }

    return {
        tiers: openedTiers,
        activeCharacter: opts.char !== undefined ? String(opts.char) : '',
        characterMode: mode,
        sceneText: opts['scene-text'] !== undefined ? String(opts['scene-text']) : '',
    };
}

async function runStdioServer(opts) {
    // Redirect stdout-oriented console methods to stderr so stdout carries strictly JSON-RPC frames.
    console.log = (...args) => console.error(...args);
    console.info = (...args) => console.error(...args);
    console.debug = (...args) => console.error(...args);

    const config = await openConfiguredTiers(opts);
    const { dispatch } = createVaultMcpDispatcher(config);

    let buffer = Buffer.alloc(0);
    const inFlight = new Set();
    let dispatchQueue = Promise.resolve();
    let shutdownPromise = null;

    async function handleParsedPayload(mode, rawJson) {
        let parsed;
        try {
            parsed = JSON.parse(rawJson);
        } catch {
            process.stdout.write(formatFramedReply(mode, {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error' },
            }));
            return;
        }

        if (Array.isArray(parsed)) {
            if (parsed.length === 0) {
                process.stdout.write(formatFramedReply(mode, {
                    jsonrpc: '2.0',
                    id: null,
                    error: { code: -32600, message: 'Invalid Request' },
                }));
                return;
            }
            const replies = (await Promise.all(parsed.map(item => dispatch(item))))
                .filter(res => res !== null && res !== undefined);
            if (replies.length > 0) {
                process.stdout.write(formatFramedReply(mode, replies));
            }
            return;
        }

        const reply = await dispatch(parsed);
        if (reply !== null && reply !== undefined) {
            process.stdout.write(formatFramedReply(mode, reply));
        }
    }

    function enqueueMessage(mode, rawJson) {
        const task = dispatchQueue
            .then(() => handleParsedPayload(mode, rawJson))
            .catch(err => {
                console.error('[ravenvault-mcp] Dispatch failure:', err);
            })
            .finally(() => {
                inFlight.delete(task);
            });
        dispatchQueue = task;
        inFlight.add(task);
    }

    function consumeBuffer({ flushEof = false } = {}) {
        while (buffer.length > 0) {
            let lead = 0;
            while (lead < buffer.length && (buffer[lead] === 0x0d || buffer[lead] === 0x0a)) {
                lead += 1;
            }
            if (lead > 0) {
                buffer = buffer.subarray(lead);
                if (buffer.length === 0) break;
            }

            if (looksLikeHeaderFrame(buffer)) {
                const term = findHeaderTerminator(buffer);
                if (!term) {
                    if (flushEof) {
                        buffer = Buffer.alloc(0);
                    }
                    break;
                }
                const headerStr = buffer.subarray(0, term.index).toString('utf8');
                const bodyStart = term.index + term.sepLen;
                const match = headerStr.match(/(?:^|\r?\n)content-length:\s*(\d+)/i);
                if (!match) {
                    buffer = buffer.subarray(bodyStart);
                    enqueueMessage('content-length', '{invalid-header');
                    continue;
                }
                const contentLength = Number.parseInt(match[1], 10);
                if (!Number.isFinite(contentLength) || contentLength < 0) {
                    buffer = buffer.subarray(bodyStart);
                    enqueueMessage('content-length', '{invalid-length');
                    continue;
                }
                if (buffer.length < bodyStart + contentLength) {
                    if (flushEof) {
                        buffer = Buffer.alloc(0);
                    }
                    break;
                }
                const bodyBuf = buffer.subarray(bodyStart, bodyStart + contentLength);
                buffer = buffer.subarray(bodyStart + contentLength);
                enqueueMessage('content-length', bodyBuf.toString('utf8'));
                continue;
            }

            const nlIdx = buffer.indexOf(0x0a);
            if (nlIdx === -1) {
                if (flushEof) {
                    const tail = buffer.toString('utf8').trim();
                    buffer = Buffer.alloc(0);
                    if (tail) {
                        enqueueMessage('newline', tail);
                    }
                }
                break;
            }
            const lineBuf = buffer.subarray(0, nlIdx);
            buffer = buffer.subarray(nlIdx + 1);
            const line = lineBuf.toString('utf8').trim();
            if (line) {
                enqueueMessage('newline', line);
            }
        }
    }

    async function shutdown() {
        if (!shutdownPromise) {
            shutdownPromise = (async () => {
                while (inFlight.size > 0) {
                    await Promise.allSettled([...inFlight]);
                }
                await Promise.allSettled(config.tiers.map(t => Promise.resolve(t.index.close())));
            })();
        }
        return shutdownPromise;
    }

    process.stdin.on('data', chunk => {
        const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        buffer = Buffer.concat([buffer, chunkBuf]);
        consumeBuffer({ flushEof: false });
    });

    process.stdin.on('end', () => {
        consumeBuffer({ flushEof: true });
        void shutdown();
    });

    process.stdin.on('close', () => {
        void shutdown();
    });

    const handleSignal = () => {
        process.stdin.pause();
        void shutdown().finally(() => {
            process.exit(0);
        });
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);

    process.stdin.resume();
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    try {
        const opts = parseMcpCliArgs(process.argv.slice(2));
        if (opts.help) {
            console.log(formatMcpHelpText());
            process.exit(0);
        }
        await runStdioServer(opts);
    } catch (err) {
        console.error(`Error: ${err?.message || String(err)}`);
        process.exit(1);
    }
}

/**
 * Standalone CLI for `v1` Obsidian Vault-RAG (`sync`, `query`, `stats`, `compile`).
 *
 * Examples:
 *   npm run vault:cli -- sync    --vault /tmp/my-vault
 *   npm run vault:cli -- query   --vault /tmp/my-vault --text "Who is Old Iron-Hook?" --mode world_narrator
 *   npm run vault:cli -- compile --input lore.txt --vault /tmp/my-vault --api http://127.0.0.1:5011/v1
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileDocumentToVault } from '../core/doc-compiler.mjs';
import { createVaultEmbedder, DEFAULT_TRANSFORMERS_MODEL } from '../core/embedder.mjs';
import { convertLorebookToMarkdownNotes } from '../core/lorebook-converter.mjs';
import { ObsidianVaultIndex } from '../core/vault-index.mjs';

const VALUE_FLAGS = new Set([
    'vault',
    'db',
    'text',
    'char',
    'mode',
    'budget',
    'input',
    'api',
    'model',
    'embedder',
    'embed-url',
    'embed-model',
]);

const BOOLEAN_FLAGS = new Set([
    'help',
    'lexical',
    'force',
    'offline',
    'json',
    'no-hops',
    'include-disabled',
    'no-autolink',
]);

const ALLOWED_MODES = new Set(['character', 'world_narrator']);
const ALLOWED_EMBEDDER_MODES = new Set(['transformers', 'lexical', 'openai']);

export function parseCliArgs(argv) {
    const positional = [];
    const opts = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h') {
            opts.help = true;
            continue;
        }
        if (!arg.startsWith('--')) {
            positional.push(arg);
            continue;
        }
        const eqIdx = arg.indexOf('=');
        if (eqIdx >= 0) {
            const key = arg.slice(2, eqIdx);
            const val = arg.slice(eqIdx + 1);
            if (BOOLEAN_FLAGS.has(key)) {
                opts[key] = val === '' ? true : val !== 'false' && val !== '0';
            } else if (VALUE_FLAGS.has(key)) {
                if (!val) {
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
            } else if (VALUE_FLAGS.has(key)) {
                const next = argv[i + 1];
                if (next === undefined || next === '-h' || next.startsWith('--')) {
                    throw new Error(`Missing value for --${key}.`);
                }
                opts[key] = next;
                i += 1;
            } else {
                throw new Error(`Unknown option --${key}. Run with --help.`);
            }
        }
    }
    return { command: positional[0] ?? 'help', positional: positional.slice(1), opts };
}

function defaultDbPathForVault(vaultDir) {
    const hash = createHash('sha256').update(path.resolve(vaultDir)).digest('hex').slice(0, 12);
    return path.join(tmpdir(), 'st-vault-rag-indexes', `vault-${hash}.sqlite`);
}

async function resolveCliNotePath(vaultDir, rawRelPath) {
    const rawStr = String(rawRelPath ?? '');
    if (/[\x00-\x1f\x7f]/.test(rawStr)) {
        throw new Error(`Invalid note relPath '${rawRelPath}': control characters are not allowed.`);
    }
    const cleanRel = rawStr.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanRel || !cleanRel.toLowerCase().endsWith('.md')) {
        throw new Error(`Invalid note relPath '${rawRelPath}': must be a non-empty .md path.`);
    }
    const segments = cleanRel.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
        throw new Error(`Invalid note relPath '${rawRelPath}': dot segments are not allowed.`);
    }
    await mkdir(vaultDir, { recursive: true });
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
            if (err?.code === 'ENOENT') break;
            throw err;
        }
        if (st.isSymbolicLink()) {
            throw new Error(`Refusing symbolic link in note path: ${cleanRel}`);
        }
        if (isLeaf && !st.isFile()) {
            throw new Error(`Note path must refer to a regular file: ${cleanRel}`);
        }
        if (!isLeaf && !st.isDirectory()) {
            throw new Error(`Parent segment is not a directory: ${cleanRel}`);
        }
    }
    const targetAbs = path.resolve(realVaultDir, cleanRel);
    const rel = path.relative(realVaultDir, targetAbs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path traversal blocked: ${rawRelPath}`);
    }
    return { cleanRel, targetAbs };
}

async function atomicWriteFile(targetAbs, content) {
    await mkdir(path.dirname(targetAbs), { recursive: true });
    const tmp = `${targetAbs}.tmp-${process.pid}-${randomUUID()}`;
    try {
        await writeFile(tmp, String(content ?? ''), 'utf8');
        await rename(tmp, targetAbs);
    } finally {
        await unlink(tmp).catch(() => {});
    }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
    try {
        const { command, opts } = parseCliArgs(process.argv.slice(2));
        if (command === 'help' || opts.help) {
            console.log(
                'Usage:\n' +
                '  node tools/vault-cli.mjs sync            --vault <dir> [--db <sqlite>] [--lexical] [--embedder transformers|lexical|openai] [--embed-url <url>] [--embed-model <model>] [--force] [--offline]\n' +
                '  node tools/vault-cli.mjs stats           --vault <dir> [--db <sqlite>] [--lexical] [--embedder transformers|lexical|openai] [--embed-url <url>] [--embed-model <model>] [--offline]\n' +
                '  node tools/vault-cli.mjs query           --vault <dir> --text "<query>" [--char "<name>"] [--mode character|world_narrator] [--budget 450] [--no-hops] [--lexical] [--embedder transformers|lexical|openai] [--embed-url <url>] [--embed-model <model>] [--json]\n' +
                '  node tools/vault-cli.mjs compile         --input <file> --vault <dir> [--api http://127.0.0.1:5011/v1] [--model <id>] [--embedder transformers|lexical|openai] [--embed-url <url>] [--embed-model <model>]\n' +
                '  node tools/vault-cli.mjs import-lorebook --input <file.json> --vault <dir> [--db <sqlite>] [--lexical] [--embedder transformers|lexical|openai] [--embed-url <url>] [--embed-model <model>] [--offline] [--include-disabled] [--no-autolink]',
            );
            process.exit(0);
        }

        if (opts.mode !== undefined && !ALLOWED_MODES.has(String(opts.mode))) {
            throw new Error(`Invalid --mode '${opts.mode}'. Allowed values: character, world_narrator.`);
        }

        let tokenBudget = 450;
        if (opts.budget !== undefined) {
            tokenBudget = Number(opts.budget);
            if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
                throw new Error(`Invalid --budget '${opts.budget}'. Expected a positive finite number.`);
            }
            tokenBudget = Math.floor(tokenBudget);
        }

        const vaultDir = opts.vault ? path.resolve(String(opts.vault)) : null;
        if (!vaultDir) {
            throw new Error('Missing required --vault <dir> option.');
        }
        const dbPath = opts.db ? path.resolve(String(opts.db)) : defaultDbPathForVault(vaultDir);
        let hostDir = process.env.SILLYTAVERN_DIR ? path.resolve(process.env.SILLYTAVERN_DIR) : null;

        let embedderMode = opts.lexical ? 'lexical' : 'transformers';
        if (opts.embedder !== undefined) {
            const normalizedEmbedder = String(opts.embedder).trim().toLowerCase();
            if (!ALLOWED_EMBEDDER_MODES.has(normalizedEmbedder)) {
                throw new Error(
                    `Invalid --embedder '${opts.embedder}'. Allowed values: transformers, lexical, openai.`,
                );
            }
            if (opts.lexical && normalizedEmbedder !== 'lexical') {
                throw new Error(`Conflicting flags: --lexical cannot be combined with --embedder ${normalizedEmbedder}.`);
            }
            embedderMode = normalizedEmbedder;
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

        const embedder = createVaultEmbedder({
            mode: embedderMode,
            model: embedModel,
            apiBaseUrl: embedApiBaseUrl,
            apiKey: embedApiKey,
            localFilesOnly: Boolean(opts.offline),
            allowLexicalFallback: true,
            hostDirs: hostDir ? [hostDir] : [],
        });

        const index = new ObsidianVaultIndex({
            vaultDir,
            dbPath,
            embedder,
            candidateHostDirs: hostDir ? [hostDir] : [],
        });

        try {
            if (command === 'compile') {
                if (!opts.input) throw new Error('Missing required --input <file> for compile.');
                const rawText = await readFile(path.resolve(String(opts.input)), 'utf8');
                const compiled = await compileDocumentToVault({
                    rawText,
                    sourceName: path.basename(String(opts.input), path.extname(String(opts.input))),
                    vaultDir,
                    apiBaseUrl: opts.api ? String(opts.api) : 'http://127.0.0.1:5011/v1',
                    model: opts.model ? String(opts.model) : '',
                });
                const synced = await index.syncVault({ force: true });
                console.log(JSON.stringify({ compiled, synced }, null, 2));
            } else if (command === 'import-lorebook') {
                if (!opts.input) throw new Error('Missing required --input <file.json> for import-lorebook.');
                const inputPath = path.resolve(String(opts.input));
                const rawJson = await readFile(inputPath, 'utf8');
                const sourceName = path.basename(inputPath, path.extname(inputPath)) || 'lorebook';
                const converted = convertLorebookToMarkdownNotes(rawJson, {
                    sourceName,
                    subDir: 'lorebook',
                    includeDisabled: Boolean(opts['include-disabled']),
                    autoLink: !Boolean(opts['no-autolink']),
                });
                const validated = [];
                for (const note of converted.notes) {
                    const { cleanRel, targetAbs } = await resolveCliNotePath(vaultDir, note.relPath);
                    validated.push({ cleanRel, targetAbs, content: note.content });
                }
                const files = [];
                for (const note of validated) {
                    await atomicWriteFile(note.targetAbs, note.content);
                    files.push(note.cleanRel);
                }
                const synced = await index.syncVault({ force: true });
                console.log(JSON.stringify({
                    imported: files.length,
                    skippedDisabled: converted.skippedDisabled,
                    stats: converted.stats,
                    files,
                    sync: synced,
                }, null, 2));
            } else if (command === 'sync') {
                const res = await index.syncVault({ force: Boolean(opts.force) });
                console.log(JSON.stringify(res, null, 2));
            } else if (command === 'stats') {
                await index.open();
                console.log(JSON.stringify(index.getStats(), null, 2));
            } else if (command === 'query') {
                if (!opts.text) throw new Error('Missing required --text "<query>" for query.');
                await index.syncVault();
                const queryStr = String(opts.text);
                const res = await index.queryVault({
                    queryText: queryStr,
                    latestTurnText: queryStr,
                    activeCharacter: opts.char ? String(opts.char) : '',
                    characterMode: opts.mode ? String(opts.mode) : 'character',
                    tokenBudget,
                    expandHops: opts['no-hops'] ? 0 : 1,
                });
                if (opts.json) {
                    console.log(JSON.stringify(res, null, 2));
                } else {
                    console.log(`--- Latency: ${res.latencyMs}ms | ~${res.tokenEstimate} tokens | Hits: ${res.hits.length} | 1-Hop: ${res.neighborSummaries.length} ---`);
                    console.log(res.injectedPrompt || '(gated out: 0 relevant hits)');
                }
            } else {
                throw new Error(`Unknown command '${command}'. Run with --help.`);
            }
        } finally {
            await Promise.resolve(index.close());
        }
    } catch (err) {
        console.error(`Error: ${err?.message || String(err)}`);
        process.exit(1);
    }
}

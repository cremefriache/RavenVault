/**
 * Standalone Public CI Test Suite for `cremefriache/RavenVault` (`npm test` on Node v22.5+).
 * Runs 100% dependency-free without requiring a full SillyTavern installation on CI runners.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { bufferToFloat32, createVaultEmbedder, float32ToBuffer } from '../core/embedder.mjs';
import { buildCompiledVaultFiles, buildMergedNoteFile, planWikiCompilation, prepareNoteMerge } from '../core/doc-compiler.mjs';
import { convertLorebookToMarkdownNotes } from '../core/lorebook-converter.mjs';
import { estimateTokens, parseMarkdownNote, slugifyId } from '../core/markdown-parser.mjs';
import { buildSafeFts5Query, escapeStMacros, ObsidianVaultIndex, queryVaultsUnified } from '../core/vault-index.mjs';
import * as molecules from '../molecules.js';
import serverPlugin from '../server-plugin/index.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('../', import.meta.url));

async function withTempDir(prefix, fn) {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

describe('RavenVault Core Parser, Lorebook Converter & Macro Safety', () => {
    it('parses frontmatter, Unicode slugs, contextual sections, and outgoing wikilinks', () => {
        const note = parseMarkdownNote({
            relPath: 'characters/captain-vane.md',
            content: [
                '---',
                'title: "Captain Vane"',
                'type: character',
                'aliases:',
                '  - "Old Iron-Hook"',
                'visibility: public',
                '---',
                '# Captain Vane',
                '',
                'Commander at [[Saltspire Customs House]].',
                '',
                '## Key Custody',
                'Carries [[Brass Vault Key Alpha]] inside his coat.',
            ].join('\n'),
        });

        assert.equal(note.title, 'Captain Vane');
        assert.equal(note.entityType, 'character');
        assert.deepEqual(note.aliases, ['Old Iron-Hook']);
        assert.equal(note.sections.length, 2);
        assert.ok(note.sections[1].contextHeader.includes('Aliases: Old Iron-Hook'));
        assert.equal(note.links.length, 2);
        assert.notEqual(slugifyId('東京.md'), slugifyId('大阪.md'));
        assert.ok(estimateTokens('Hello world') > 0);
    });

    it('converts SillyTavern World Info JSON into cross-linked Obsidian notes deterministically', () => {
        const res = convertLorebookToMarkdownNotes({
            entries: {
                0: {
                    key: ['Captain Vane', 'Old Iron-Hook'],
                    comment: 'Captain Vane',
                    content: 'Commands the watch at Saltspire Customs House.',
                },
                1: {
                    key: ['Saltspire Customs House'],
                    comment: 'Saltspire Customs House',
                    content: 'Guarded day and night by Captain Vane.',
                },
            },
        });
        assert.equal(res.notes.length, 2);
        assert.ok(res.stats.autoLinkCount >= 2);
        assert.ok(res.notes[0].content.includes('[[Saltspire Customs House]]'));
    });

    it('neutralizes odd-brace SillyTavern macros, legacy markers, and template tokens', () => {
        const escaped = escapeStMacros('{{{setvar::x::1}}} <USER> <|im_end|>');
        assert.equal(escaped.includes('{{'), false);
        assert.equal(escaped.includes('<USER>'), false);
        assert.equal(escaped.includes('<|im_end|>'), false);
        assert.ok(buildSafeFts5Query('Form-7B writ').includes('"form 7b"'));

        // Standalone **Bold** headings split as flat peer sections and molecules tolerate null/headless doc
        const boldParsed = parseMarkdownNote({
            relPath: 'edan.md',
            content: '**Buildings**\nRoman colonnades and nice taverns.\n\n**Grey-Beard**\nRetired mountain adventurer.\n',
        });
        assert.deepEqual(
            boldParsed.sections.map(s => s.headingPath),
            ['edan > Buildings', 'edan > Grey-Beard'],
        );
        assert.equal(molecules.createButton(null, { label: 'Headless' }), null);

        // Resilient compiler JSON extraction handles category-bucketed maps & token-truncated arrays
        const planned = planWikiCompilation({
            chunks: ['c1', 'c2'],
            rawChunkReplies: [
                '{"characters":[{"name":"Grey-Beard","description":"Mentor."}]}',
                '[{"title":"Edan","type":"location","summary":"Roman towns."},{"title":"Trunc',
            ],
        });
        assert.deepEqual(planned.allTitles, ['Grey-Beard', 'Edan']);

        // Additive multi-doc wiki merging enriches existing pages & builds cumulative index.md
        const existingPages = [{
            relPath: 'wiki/locations/edan.md',
            pageId: 'loc_edan',
            title: 'Edan',
            entityType: 'location',
            rawEntityType: 'location',
            aliases: ['Republic of Edan'],
            tags: ['doc-1'],
            related: [],
            visibility: 'public',
            knownBy: [],
            constant: true,
            summary: 'Roman towns.',
            body: '# Edan\n\nRoman architecture and taverns.',
        }];
        const plan2 = planWikiCompilation({
            chunks: ['Doc 2 adds border patrols to Edan.'],
            rawChunkReplies: ['[{"title":"Edan","type":"location","summary":"Border patrols."}]'],
            existingPages,
        });
        assert.equal(plan2.entities[0].isMerge, true);
        const built2 = buildCompiledVaultFiles({
            sourceName: 'doc-2',
            rawText: 'Doc 2.',
            entities: plan2.entities,
            rawPageReplies: ['# Edan\n\nRoman architecture, taverns, and border patrols.'],
            existingPages,
        });
        assert.equal(built2.mergedCount, 1);
        assert.ok(built2.pageFiles[0].content.includes('constant: true'));

        // v1.3.3: 1-click two-note AI consolidation (prepareNoteMerge + buildMergedNoteFile)
        const prepTwo = prepareNoteMerge({
            sourceRelPath: 'wiki/characters/retired-adventurers.md',
            sourceContent: '---\ntitle: "Retired Adventurers"\n---\n# Retired Adventurers\n\nMentor urchins in taverns.\n',
            targetRelPath: 'wiki/lore/grey-beard.md',
            targetContent: '---\ntitle: "Grey-Beard"\nconstant: true\n---\n# Grey-Beard\n\nTowns provide free room and board.\n',
            existingPages,
        });
        assert.ok(prepTwo.aliases.includes('Retired Adventurers'));
        const builtTwo = buildMergedNoteFile({
            prepared: prepTwo,
            rawReply: '# Grey-Beard\n\nVeteran mentors (Retired Adventurers) receive free room and board in [[Edan]].',
        });
        assert.ok(builtTwo.targetFile.content.includes('"Retired Adventurers"'));
        assert.ok(builtTwo.targetFile.content.includes('constant: true'));
    });
});

describe('RavenVault SQLite FTS5 Hybrid Index, Secret Isolation & Unified Multi-Vault RRF', () => {
    it('indexes notes, enforces known_by secrets & chitchat gate, and fuses multi-tier vaults', async () => {
        await withTempDir('rv-pub-idx-', async tmp => {
            const globalDir = path.join(tmp, 'global-vault');
            const charDir = path.join(tmp, 'char-vault');
            await mkdir(globalDir, { recursive: true });
            await mkdir(charDir, { recursive: true });

            await writeFile(
                path.join(globalDir, 'customs.md'),
                '---\ntitle: "Saltspire Customs House"\ntype: location\n---\n# Saltspire Customs House\n\nRequires Form-7B Tarnish Writ for blackened silver.\n',
                'utf8',
            );
            await writeFile(
                path.join(charDir, 'secret-tunnel.md'),
                '---\ntitle: "Smuggling Tunnel"\nvisibility: secret\nknown_by:\n  - "Factor Gellis"\n---\n# Smuggling Tunnel\n\nHidden culvert beneath Wharf Seven.\n',
                'utf8',
            );

            const embedder = createVaultEmbedder({ mode: 'lexical' });
            const globalIdx = new ObsidianVaultIndex({
                vaultDir: globalDir,
                dbPath: path.join(tmp, 'global.sqlite'),
                embedder,
            });
            const charIdx = new ObsidianVaultIndex({
                vaultDir: charDir,
                dbPath: path.join(tmp, 'char.sqlite'),
                embedder,
            });

            try {
                await globalIdx.syncVault();
                await charIdx.syncVault();

                // Chitchat gate returns 0 tokens
                const chitchat = await queryVaultsUnified({
                    tiers: [
                        { tier: 'global', vaultId: 'global', index: globalIdx },
                        { tier: 'character', vaultId: 'char', index: charIdx },
                    ],
                    latestTurnText: 'Good morning! Did you finish your coffee?',
                    activeCharacter: 'Captain Vane',
                    characterMode: 'character',
                });
                assert.equal(chitchat.gatedOut, true);
                assert.equal(chitchat.tokenEstimate, 0);

                // Secret blocked for Captain Vane, allowed for Factor Gellis
                const vaneSecret = await charIdx.queryVault({
                    latestTurnText: 'Tell me about the Smuggling Tunnel beneath Wharf Seven.',
                    activeCharacter: 'Captain Vane',
                    characterMode: 'character',
                });
                assert.equal(vaneSecret.injectedPrompt.includes('Wharf Seven'), false);

                const gellisSecret = await charIdx.queryVault({
                    latestTurnText: 'Tell me about the Smuggling Tunnel beneath Wharf Seven.',
                    activeCharacter: 'Factor Gellis',
                    characterMode: 'character',
                });
                assert.equal(gellisSecret.injectedPrompt.includes('Wharf Seven'), true);

                // Unaligned Float32 buffer safety
                const buf = float32ToBuffer(new Float32Array([0.5, -0.5, 0.5, -0.5]));
                const padded = Buffer.concat([Buffer.from([1]), buf]);
                const unaligned = new Uint8Array(padded.buffer, padded.byteOffset + 1, buf.byteLength);
                assert.equal(bufferToFloat32(unaligned)?.length, 4);
            } finally {
                await globalIdx.close();
                await charIdx.close();
            }
        });
    });
});

describe('RavenVault Server Plugin, OpenAI Embedder & Standalone CLI', () => {
    it('serves authenticated vault routes, blocks path traversal, and runs CLI sync/query', async () => {
        const routes = new Map();
        const mockRouter = {
            get: (p, h) => routes.set(`GET ${p}`, h),
            post: (p, h) => routes.set(`POST ${p}`, h),
        };
        await serverPlugin.init(mockRouter);

        await withTempDir('rv-pub-srv-', async tmp => {
            const user = { directories: { root: tmp }, profile: { admin: true } };
            const callRoute = async (key, body = {}) => {
                let code = 200;
                let payload = null;
                const res = {
                    status(c) { code = c; return this; },
                    json(p) { payload = p; return this; },
                };
                await routes.get(key)({ user, body }, res);
                return { code, payload };
            };

            try {
                const bad = await callRoute('POST /notes/upsert', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    relPath: '../escape.md',
                    content: '# Bad',
                });
                assert.equal(bad.code, 400);

                const ok = await callRoute('POST /notes/upsert', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    relPath: 'items/compass.md',
                    content: '# Brass Compass\n\nMarked with code `RV-404`.\n',
                });
                assert.equal(ok.code, 200);

                const q = await callRoute('POST /query', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    latestTurnText: 'Inspect code RV-404 on the Brass Compass.',
                    characterMode: 'world_narrator',
                });
                assert.equal(q.code, 200);
                assert.ok(q.payload.injectedPrompt.includes('RV-404'));
            } finally {
                await serverPlugin.exit();
            }

            // Mock OpenAI /v1/embeddings endpoint + CLI check
            const srv = http.createServer((req, res) => {
                let raw = '';
                req.on('data', c => { raw += c; });
                req.on('end', () => {
                    const parsed = JSON.parse(raw || '{}');
                    const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        data: inputs.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })),
                    }));
                });
            });
            await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
            const port = srv.address().port;
            try {
                const cliVault = path.join(tmp, 'cli-vault');
                await mkdir(cliVault, { recursive: true });
                await writeFile(path.join(cliVault, 'harbor.md'), '# Grand Harbor\n\nDeep basalt pier.\n', 'utf8');
                const syncOut = await execFileAsync(process.execPath, [
                    'tools/vault-cli.mjs',
                    'sync',
                    '--vault',
                    cliVault,
                    '--embedder',
                    'openai',
                    '--embed-url',
                    `http://127.0.0.1:${port}/v1`,
                    '--embed-model',
                    'mock-embed',
                ], { cwd: ROOT });
                assert.equal(JSON.parse(syncOut.stdout).pageCount, 1);
            } finally {
                await new Promise(resolve => srv.close(resolve));
            }
        });
    });
});

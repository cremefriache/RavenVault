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
import {
    composeMarkdownNote,
    estimateTokens,
    fallbackParseYamlStrict,
    fallbackStringifyYaml,
    inspectMarkdownNote,
    parseMarkdownNote,
    slugifyId,
} from '../core/markdown-parser.mjs';
import {
    buildSafeFts5Query,
    escapeStMacros,
    ObsidianVaultIndex,
    queryVaultNeighborsUnified,
    queryVaultsUnified,
    readVaultPageUnified,
} from '../core/vault-index.mjs';
import * as molecules from '../molecules.js';
import serverPlugin from '../server-plugin/index.mjs';
import { createVaultMcpDispatcher } from '../tools/vault-mcp.mjs';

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

    it('enforces 0-dependency YAML strict parsing/stringifying and lossless inspect/compose round-tripping', () => {
        // 1. Direct fallbackParseYamlStrict edge cases
        assert.deepEqual(
            fallbackParseYamlStrict('key:\nnextKey: val\n'),
            { key: null, nextKey: 'val' },
        );
        assert.deepEqual(
            fallbackParseYamlStrict('key:\n- alpha\n- "beta: 2"\n'),
            { key: ['alpha', 'beta: 2'] },
        );
        assert.deepEqual(
            fallbackParseYamlStrict('nested:\n  count: 4\n  flag: true\n  meta: { ok: true, items: [1, "two"] }\n'),
            { nested: { count: 4, flag: true, meta: { ok: true, items: [1, 'two'] } } },
        );
        assert.throws(() => fallbackParseYamlStrict('- topLevelItem\n'), /mapping/i);
        assert.throws(() => fallbackParseYamlStrict('title: "unclosed quote\n'), /Unclosed/i);
        assert.throws(() => fallbackParseYamlStrict("title: 'unclosed single\n"), /Unclosed/i);
        assert.throws(() => fallbackParseYamlStrict('tags: [a, b\n'), /Unclosed/i);
        assert.throws(() => fallbackParseYamlStrict('meta: { a: 1\n'), /Unclosed/i);
        assert.throws(() => fallbackParseYamlStrict('\tkey: value\n'), /Tab/i);

        // 2. Direct fallbackStringifyYaml quoting & round-trip
        const rawYamlObj = {
            id: 'page_1',
            'custom key': 'value: with # hash and [[Wikilink]]',
            escaped: 'line1\nline2\t"quoted"\\slash',
            boolWord: 'true',
            numWord: '42',
            emptyList: [],
            emptyMap: {},
            nested: { tier: 2, notes: ['a:b', 'plain'] },
        };
        const yamlStr = fallbackStringifyYaml(rawYamlObj);
        assert.ok(yamlStr.includes('"custom key":'));
        assert.ok(yamlStr.includes('emptyList: []'));
        assert.ok(yamlStr.includes('emptyMap: {}'));
        assert.deepEqual(fallbackParseYamlStrict(yamlStr), rawYamlObj);

        // 3. inspectMarkdownNote + composeMarkdownNote lossless round-trip
        const richRaw = [
            '---',
            'id: char_vane',
            'title: "Captain Vane"',
            'type: character',
            'visibility: secret',
            'known_by:',
            '  - "Factor Gellis"',
            'aliases:',
            '  - "Old Iron-Hook"',
            'tags:',
            '  - harbor',
            'located_in: "[[Saltspire Customs House]]"',
            'custom_rank: 7',
            'custom_meta:',
            '  guild: "Watch"',
            '  badges:',
            '    - brass',
            '---',
            '# Captain Vane',
            '',
            'Patrols [[Saltspire Customs House]].',
            '',
        ].join('\n');

        const inspected = inspectMarkdownNote({ relPath: 'characters/vane.md', content: richRaw });
        assert.equal(inspected.hasFrontmatter, true);
        assert.equal(inspected.yamlValid, true);
        assert.equal(inspected.properties.id, 'char_vane');
        assert.equal(inspected.properties.visibility, 'secret');
        assert.deepEqual(inspected.properties.knownBy, ['Factor Gellis']);
        assert.deepEqual(inspected.properties.relations, [{ predicate: 'located_in', target: 'Saltspire Customs House' }]);
        assert.deepEqual(inspected.properties.extraKeys, ['custom_rank', 'custom_meta']);
        assert.equal(inspected.properties.extraProperties.custom_rank, 7);
        assert.deepEqual(inspected.properties.extraProperties.custom_meta, { guild: 'Watch', badges: ['brass'] });

        const composed = composeMarkdownNote({
            existingRawContent: richRaw,
            properties: {
                ...inspected.properties,
                aliases: ['Old Iron-Hook', 'Harbor Captain'],
            },
            body: inspected.body,
        });
        assert.equal(composed.parsed.properties.id, 'char_vane');
        assert.equal(composed.parsed.properties.extraProperties.custom_rank, 7);
        assert.deepEqual(composed.parsed.properties.extraProperties.custom_meta, { guild: 'Watch', badges: ['brass'] });
        assert.deepEqual(composed.parsed.properties.aliases, ['Old Iron-Hook', 'Harbor Captain']);

        // 4. Zero-frontmatter default preservation & empty frontmatter omission
        const plainComposed = composeMarkdownNote({
            existingRawContent: '# Plain Note\n\nSimple prose.\n',
            properties: {
                title: '',
                type: 'note',
                visibility: 'public',
                knownBy: [],
                aliases: [],
                tags: [],
                relations: [],
                summary: '',
                rag: true,
                constant: false,
            },
            body: '# Plain Note\n\nUpdated prose.\n',
        });
        assert.equal(plainComposed.parsed.hasFrontmatter, false);
        assert.equal(plainComposed.content, '# Plain Note\n\nUpdated prose.\n');

        const clearedFm = composeMarkdownNote({
            existingRawContent: '---\ntitle: "Temp"\n---\n# Temp\n\nBody.\n',
            properties: {
                title: '',
                type: 'note',
                visibility: 'public',
                knownBy: [],
                aliases: [],
                tags: [],
                relations: [],
                summary: '',
                rag: true,
                constant: false,
            },
            body: '# Temp\n\nBody.\n',
        });
        assert.equal(clearedFm.parsed.hasFrontmatter, false);
        assert.equal(clearedFm.content, '# Temp\n\nBody.\n');

        // 5. Malformed YAML detection while parseMarkdownNote remains non-throwing
        const brokenNote = '---\ntitle: "Broken\nbroken_bracket: [1, 2\n---\n# Still Readable\n\nBody prose.\n';
        const brokenInspected = inspectMarkdownNote({ relPath: 'broken.md', content: brokenNote });
        assert.equal(brokenInspected.hasFrontmatter, true);
        assert.equal(brokenInspected.yamlValid, false);
        assert.ok(brokenInspected.yamlError && brokenInspected.yamlError.length > 0);
        const resilientParsed = parseMarkdownNote({ relPath: 'broken.md', content: brokenNote });
        assert.ok(resilientParsed.sections.some(s => s.rawBody.includes('Body prose.')));

        // 6. Client mirror (*Client) parity in molecules.js
        assert.deepEqual(
            molecules.fallbackParseYamlStrictClient('key:\nnextKey: val\n'),
            { key: null, nextKey: 'val' },
        );
        assert.deepEqual(
            molecules.fallbackParseYamlStrictClient('key:\n- item\n'),
            { key: ['item'] },
        );
        assert.throws(() => molecules.fallbackParseYamlStrictClient('- root\n'), /Unexpected sequence/i);
        assert.throws(() => molecules.fallbackParseYamlStrictClient('title: "unclosed\n'), /Unclosed|Malformed/i);

        const clientYaml = molecules.fallbackStringifyYamlClient({
            'x y': 'a: b # [[Link]]',
            escaped: 'one\ntwo',
        });
        assert.deepEqual(
            molecules.fallbackParseYamlStrictClient(clientYaml),
            { 'x y': 'a: b # [[Link]]', escaped: 'one\ntwo' },
        );

        const clientInspected = molecules.inspectMarkdownNoteClient({
            relPath: 'test.md',
            content: richRaw,
        });
        assert.equal(clientInspected.yamlValid, true);
        assert.equal(clientInspected.properties.id, 'char_vane');
        assert.equal(clientInspected.properties.extraProperties.custom_rank, 7);

        const clientComposed = molecules.composeMarkdownNoteClient({
            existingRawContent: '# Plain\n\nBody.\n',
            properties: { type: 'note', visibility: 'public', rag: true, constant: false },
            body: '# Plain\n\nEdited.\n',
        });
        assert.equal(clientComposed.parsed.hasFrontmatter, false);
        assert.equal(clientComposed.content, '# Plain\n\nEdited.\n');

        const outline = molecules.extractHeadingOutlineClient([
            '# Title',
            '## Subhead',
            '```md',
            '# Inside Fence',
            '```',
            '',
            '**Bold Section**',
            'Details under bold.',
        ].join('\n'));
        assert.deepEqual(
            outline.map(h => ({ level: h.level, text: h.text, isBoldHeading: h.isBoldHeading })),
            [
                { level: 1, text: 'Title', isBoldHeading: false },
                { level: 2, text: 'Subhead', isBoldHeading: false },
                { level: 2, text: 'Bold Section', isBoldHeading: true },
            ],
        );

        // 7. Gate-2 regression suite: block indicators, scientific notation, unquoted apostrophes, HR blocks, compose parity & __proto__
        const edgeObj = {
            dashListStr: '- item',
            bareDash: '-',
            questionStr: '? query',
            sciStr: '1e5',
            negSciStr: '-2.5E-3',
            apostropheScalar: "Captain Vane's coat",
        };
        const serverEdgeYaml = fallbackStringifyYaml(edgeObj);
        const clientEdgeYaml = molecules.fallbackStringifyYamlClient(edgeObj);
        assert.equal(serverEdgeYaml.includes('dashListStr: "- item"'), true);
        assert.equal(serverEdgeYaml.includes('bareDash: "-"'), true);
        assert.equal(serverEdgeYaml.includes('questionStr: "? query"'), true);
        assert.equal(serverEdgeYaml.includes('sciStr: "1e5"'), true);
        assert.equal(serverEdgeYaml.includes('negSciStr: "-2.5E-3"'), true);
        assert.deepEqual(fallbackParseYamlStrict(serverEdgeYaml), edgeObj);
        assert.deepEqual(molecules.fallbackParseYamlStrictClient(clientEdgeYaml), edgeObj);

        // Unquoted apostrophe in plain scalar + plain Markdown starting with --- + apostrophe/wikilink + blank-line HR block
        const apostropheFm = '---\nsummary: Captain Vane\'s coat\n---\nBody text.\n';
        assert.equal(inspectMarkdownNote({ content: apostropheFm }).yamlValid, true);
        assert.equal(molecules.inspectMarkdownNoteClient({ content: apostropheFm }).yamlValid, true);
        assert.equal(inspectMarkdownNote({ content: apostropheFm }).properties.summary, "Captain Vane's coat");
        assert.equal(molecules.inspectMarkdownNoteClient({ content: apostropheFm }).properties.summary, "Captain Vane's coat");

        const plainDashProse = "---\nI don't know [[Captain Vane]] yet.";
        assert.equal(inspectMarkdownNote({ content: plainDashProse }).hasFrontmatter, false);
        assert.equal(inspectMarkdownNote({ content: plainDashProse }).yamlValid, true);
        assert.equal(molecules.inspectMarkdownNoteClient({ content: plainDashProse }).hasFrontmatter, false);
        assert.equal(molecules.inspectMarkdownNoteClient({ content: plainDashProse }).yamlValid, true);

        const hrWithLeadingBlank = '---\n\nJust prose after blank line\n---';
        assert.equal(inspectMarkdownNote({ content: hrWithLeadingBlank }).hasFrontmatter, false);
        assert.equal(inspectMarkdownNote({ content: hrWithLeadingBlank }).yamlValid, true);
        assert.equal(molecules.inspectMarkdownNoteClient({ content: hrWithLeadingBlank }).hasFrontmatter, false);
        assert.equal(molecules.inspectMarkdownNoteClient({ content: hrWithLeadingBlank }).yamlValid, true);

        // composeMarkdownNoteClient vs composeMarkdownNote parity
        const parityInputs = [
            {
                existingRawContent: '---\ntitle: "Harbor"\ntype: location\n---\nOld body.\n',
                properties: {
                    title: 'Harbor',
                    type: 'note',
                    visibility: 'public',
                    knownBy: ['Factor Gellis'],
                    relations: [
                        { predicate: 'knownBy', target: 'Blocked' },
                        { predicate: 'witnesses', target: 'Blocked2' },
                        { predicate: 'located_in', target: 'Saltspire' },
                    ],
                    rag: true,
                    constant: false,
                },
                body: '\nIndented start body.\n',
            },
            {
                existingRawContent: '---\ntitle: "Clear Me"\n---\nOld body.\n',
                properties: { title: '', type: 'note', visibility: 'public', rag: true, constant: false },
                body: 'Only body left.\n',
            },
        ];
        for (const inp of parityInputs) {
            const srvOut = composeMarkdownNote(inp);
            const cliOut = molecules.composeMarkdownNoteClient(inp);
            assert.equal(cliOut.content, srvOut.content);
            assert.deepEqual(cliOut.parsed.properties, srvOut.parsed.properties);
            assert.equal(cliOut.parsed.hasFrontmatter, srvOut.parsed.hasFrontmatter);
        }

        // Prototype pollution safety (__proto__)
        const protoYaml = '__proto__:\n  polluted: true\nsafe: ok\n';
        const srvProto = fallbackParseYamlStrict(protoYaml);
        const cliProto = molecules.fallbackParseYamlStrictClient(protoYaml);
        assert.equal(Object.getPrototypeOf(srvProto), Object.prototype);
        assert.equal(Object.getPrototypeOf(cliProto), Object.prototype);
        assert.equal(({}).polluted, undefined);
        assert.equal(Object.prototype.hasOwnProperty.call(srvProto, '__proto__'), true);
        assert.equal(Object.prototype.hasOwnProperty.call(cliProto, '__proto__'), true);
        assert.deepEqual(Object.getOwnPropertyDescriptor(srvProto, '__proto__').value, { polluted: true });
        assert.deepEqual(Object.getOwnPropertyDescriptor(cliProto, '__proto__').value, { polluted: true });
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

                // /notes/inspect & /notes/compose graph routes
                const inspectSourceContent = [
                    '---',
                    'id: char_vane',
                    'title: "Captain Vane"',
                    'type: character',
                    'located_in: "[[Brass Compass]]"',
                    'custom_badge: "iron-anchor"',
                    '---',
                    '# Captain Vane',
                    '',
                    'Consults [[Brass Compass]] and seeks [[Missing Relic]].',
                    '',
                ].join('\n');
                await callRoute('POST /notes/upsert', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    relPath: 'characters/vane.md',
                    content: inspectSourceContent,
                });

                const inspVane = await callRoute('POST /notes/inspect', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    relPath: 'characters/vane.md',
                });
                assert.equal(inspVane.code, 200);
                assert.equal(inspVane.payload.ok, true);
                assert.equal(inspVane.payload.parsed.properties.id, 'char_vane');
                assert.equal(inspVane.payload.parsed.properties.extraProperties.custom_badge, 'iron-anchor');
                assert.ok(inspVane.payload.outgoingLinks.some(l => l.targetRaw === 'Brass Compass' && l.resolved === true && l.targetRelPath === 'items/compass.md'));
                assert.ok(inspVane.payload.outgoingLinks.some(l => l.targetRaw === 'Missing Relic' && l.resolved === false));
                assert.ok(inspVane.payload.vaultTargets.some(t => t.relPath === 'items/compass.md'));

                const inspCompass = await callRoute('POST /notes/inspect', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    relPath: 'items/compass.md',
                });
                assert.equal(inspCompass.code, 200);
                assert.ok(inspCompass.payload.backlinks.some(b => b.relPath === 'characters/vane.md' && b.relationType === 'located_in'));
                assert.ok(inspCompass.payload.backlinks.some(b => b.relPath === 'characters/vane.md' && b.relationType === 'mentions'));

                const inspInlineBroken = await callRoute('POST /notes/inspect', {
                    vaultId: 'default',
                    embedderMode: 'lexical',
                    relPath: 'inline-broken.md',
                    content: '---\ntitle: "Unclosed\n---\nBody.\n',
                });
                assert.equal(inspInlineBroken.code, 200);
                assert.equal(inspInlineBroken.payload.parsed.yamlValid, false);

                const composedRoute = await callRoute('POST /notes/compose', {
                    existingRawContent: inspectSourceContent,
                    properties: {
                        ...inspVane.payload.parsed.properties,
                        visibility: 'secret',
                        knownBy: ['Factor Gellis'],
                    },
                    body: '# Captain Vane\n\nUpdated body.\n',
                });
                assert.equal(composedRoute.code, 200);
                assert.equal(composedRoute.payload.ok, true);
                assert.equal(composedRoute.payload.parsed.properties.id, 'char_vane');
                assert.equal(composedRoute.payload.parsed.properties.extraProperties.custom_badge, 'iron-anchor');
                assert.equal(composedRoute.payload.parsed.properties.visibility, 'secret');

                const badCompose = await callRoute('POST /notes/compose', {
                    existingRawContent: '',
                    properties: ['not-an-object'],
                    body: 'Hi',
                });
                assert.equal(badCompose.code, 400);

                const statusRoute = await callRoute('GET /status', {});
                assert.equal(statusRoute.code, 200);
                assert.equal(statusRoute.payload.ok, true);
                assert.equal(typeof statusRoute.payload.pluginVersion, 'string');
                assert.equal(statusRoute.payload.capabilities?.agentTools, true);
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

describe('RavenVault Agentic Primitives & Read-Only MCP Dispatcher', () => {
    it('supports readVaultPageUnified, queryVaultNeighborsUnified, and createVaultMcpDispatcher with epistemic gating', async () => {
        await withTempDir('rv-pub-mcp-', async tmp => {
            const globalDir = path.join(tmp, 'global-vault');
            const charDir = path.join(tmp, 'char-vault');
            await mkdir(path.join(globalDir, 'locations'), { recursive: true });
            await mkdir(path.join(globalDir, 'secrets'), { recursive: true });
            await mkdir(path.join(globalDir, 'rules'), { recursive: true });
            await mkdir(charDir, { recursive: true });

            await writeFile(
                path.join(globalDir, 'locations', 'customs.md'),
                [
                    '---',
                    'id: loc_customs',
                    'title: "Saltspire Customs House"',
                    'type: location',
                    'aliases:',
                    '  - "Harbor Customs"',
                    'located_in: "[[Chain-Locker #14]]"',
                    '---',
                    '# Saltspire Customs House',
                    '',
                    'Requires Form-7B for {{user}} and <USER> inspections.',
                    '',
                    '## Inspection Fees',
                    'Silver ingots are weighed at Pier Three. Links to [[Smuggling Tunnel]].',
                ].join('\n'),
                'utf8',
            );
            await writeFile(
                path.join(globalDir, 'locations', 'chain-locker-14.md'),
                '---\ntitle: "Chain-Locker #14"\ntype: location\n---\n# Chain-Locker #14\n\nRusted mooring chain warehouse.\n',
                'utf8',
            );
            await writeFile(
                path.join(globalDir, 'secrets', 'tunnel.md'),
                [
                    '---',
                    'title: "Smuggling Tunnel"',
                    'type: location',
                    'visibility: secret',
                    'known_by:',
                    '  - "Factor Gellis"',
                    '---',
                    '# Smuggling Tunnel',
                    '',
                    'Hidden culvert below [[Saltspire Customs House]].',
                ].join('\n'),
                'utf8',
            );
            await writeFile(
                path.join(globalDir, 'rules', 'always-active.md'),
                '---\ntitle: "Harbor Tide Table"\nconstant: true\n---\n# Harbor Tide Table\n\nAlwaysActiveTideToken901 high tide at dawn.\n',
                'utf8',
            );
            await writeFile(
                path.join(charDir, 'gellis.md'),
                '---\ntitle: "Factor Gellis"\ntype: character\naliases:\n  - "Dockmaster Gellis"\n---\n# Factor Gellis\n\nKeeper of the harbor ledger.\n',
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
                const tiers = [
                    { tier: 'global', vaultId: 'global', index: globalIdx },
                    { tier: 'character', vaultId: 'char', index: charIdx },
                ];

                // 1. readVaultPageUnified: wikilink fragment, literal '#', macro escaping, and budget clamping
                const customsRead = await readVaultPageUnified({
                    tiers,
                    target: '[[Saltspire Customs House#Inspection Fees|Customs]]',
                    tokenBudget: 40, // clamped to 80
                });
                assert.equal(customsRead.found, true);
                assert.equal(customsRead.returnedSections, 1);
                assert.match(customsRead.sections[0].headingPath, /Inspection Fees/);
                assert.equal(customsRead.sections[0].content.includes('Pier Three'), true);

                const fullCustoms = await readVaultPageUnified({
                    tiers,
                    target: 'Harbor Customs',
                });
                assert.equal(fullCustoms.found, true);
                assert.equal(fullCustoms.sections[0].content.includes('{{'), false);
                assert.equal(fullCustoms.sections[0].content.includes('<USER>'), false);

                const hashTitleRead = await readVaultPageUnified({
                    tiers,
                    target: 'Chain-Locker #14',
                });
                assert.equal(hashTitleRead.found, true);
                assert.equal(hashTitleRead.title, 'Chain-Locker #14');

                // Strict world_narrator knowerContextText='' denial even when target names authorized knower
                const deniedSecret = await readVaultPageUnified({
                    tiers,
                    target: 'Smuggling Tunnel',
                    heading: 'Factor Gellis',
                    characterMode: 'world_narrator',
                    knowerContextText: '',
                });
                assert.deepEqual(deniedSecret, { found: false });

                const allowedSecret = await readVaultPageUnified({
                    tiers,
                    target: 'Smuggling Tunnel',
                    characterMode: 'world_narrator',
                    knowerContextText: 'Dockmaster Gellis unlatched the iron grate.',
                });
                assert.equal(allowedSecret.found, true);
                assert.ok(allowedSecret.sections[0].content.includes('Hidden culvert'));

                // 2. queryVaultNeighborsUnified: outgoing null-masking & backlink scrubbing
                const neighborsDenied = await queryVaultNeighborsUnified({
                    tiers,
                    target: 'Saltspire Customs House',
                    direction: 'both',
                    characterMode: 'world_narrator',
                    knowerContextText: '',
                });
                assert.equal(neighborsDenied.found, true);
                const chainOut = neighborsDenied.outgoingLinks.find(l => l.targetTitle === 'Chain-Locker #14');
                assert.equal(chainOut?.resolved, true);
                assert.equal(chainOut?.relationType, 'located_in');
                const secretOut = neighborsDenied.outgoingLinks.find(l => l.targetRaw === 'Smuggling Tunnel');
                assert.equal(secretOut?.resolved, false);
                assert.equal(secretOut?.targetRelPath, null);
                assert.equal(secretOut?.leadSummary, null);
                assert.equal(neighborsDenied.backlinks.some(b => b.title === 'Smuggling Tunnel'), false);

                const neighborsAllowed = await queryVaultNeighborsUnified({
                    tiers,
                    target: 'Saltspire Customs House',
                    direction: 'incoming',
                    characterMode: 'world_narrator',
                    knowerContextText: 'Factor Gellis arrives at the quay.',
                });
                assert.equal(neighborsAllowed.found, true);
                assert.equal(neighborsAllowed.outgoingLinks.length, 0);
                assert.equal(neighborsAllowed.backlinks.some(b => b.title === 'Smuggling Tunnel'), true);

                // 3. createVaultMcpDispatcher: id:0 init, notification null, read-only tools/list, tools/call & includeConstant:false
                const { dispatch } = createVaultMcpDispatcher({
                    tiers,
                    characterMode: 'world_narrator',
                    sceneText: '',
                });

                const initRes = await dispatch({
                    jsonrpc: '2.0',
                    id: 0,
                    method: 'initialize',
                    params: { protocolVersion: '2024-11-05' },
                });
                assert.equal(initRes.id, 0);
                assert.equal(initRes.result.serverInfo.name, 'ravenvault-mcp');

                const notifRes = await dispatch({
                    jsonrpc: '2.0',
                    method: 'notifications/initialized',
                });
                assert.equal(notifRes, null);

                const listRes = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
                assert.deepEqual(
                    listRes.result.tools.map(t => t.name),
                    ['vault_search', 'vault_read_page', 'vault_neighbors'],
                );
                for (const tool of listRes.result.tools) {
                    assert.equal(tool.annotations.readOnlyHint, true);
                    assert.equal(tool.annotations.destructiveHint, false);
                }

                // vault_search passes includeConstant: false (constant note not unconditionally prepended)
                const searchRes = await dispatch({
                    jsonrpc: '2.0',
                    id: 3,
                    method: 'tools/call',
                    params: {
                        name: 'vault_search',
                        arguments: { query: 'Saltspire Customs House Form-7B' },
                    },
                });
                const searchPayload = JSON.parse(searchRes.result.content[0].text);
                assert.equal(searchPayload.gatedOut, false);
                assert.equal(searchPayload.pinnedCount, 0);
                assert.equal(searchPayload.injectedPrompt.includes('AlwaysActiveTideToken901'), false);

                // vault_read_page enforces sceneText='' secret denial
                const mcpSecretRead = await dispatch({
                    jsonrpc: '2.0',
                    id: 4,
                    method: 'tools/call',
                    params: {
                        name: 'vault_read_page',
                        arguments: { target: 'Smuggling Tunnel' },
                    },
                });
                assert.deepEqual(JSON.parse(mcpSecretRead.result.content[0].text), { found: false });

                const mcpNeighbors = await dispatch({
                    jsonrpc: '2.0',
                    id: 5,
                    method: 'tools/call',
                    params: {
                        name: 'vault_neighbors',
                        arguments: { target: 'Saltspire Customs House', direction: 'outgoing' },
                    },
                });
                const neighborsPayload = JSON.parse(mcpNeighbors.result.content[0].text);
                assert.equal(neighborsPayload.found, true);
                assert.equal(neighborsPayload.outgoingLinks.some(l => l.targetRaw === 'Smuggling Tunnel' && l.resolved === false), true);

                const unknownTool = await dispatch({
                    jsonrpc: '2.0',
                    id: 6,
                    method: 'tools/call',
                    params: { name: 'vault_write_note', arguments: {} },
                });
                assert.equal(unknownTool.error?.code, -32601);
            } finally {
                await globalIdx.close();
                await charIdx.close();
            }
        });
    });
});

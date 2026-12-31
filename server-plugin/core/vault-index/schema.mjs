/**
 * RavenVault 4NF SQLite schema DDL, v1-v5 migrations, and FTS5 rowid alignment.
 */
import { augmentTextForFts5, getFtsIndexableAliases, normalizeLookupKey } from '../markdown-parser.mjs';
import { normalizeKnowerKey, SCHEMA_VERSION } from './constants.mjs';

export const REQUIRED_VAULT_TABLES_V5 = Object.freeze([
    'meta',
    'pages',
    'sections',
    'sections_fts',
    'page_aliases',
    'page_tags',
    'page_known_by',
    'page_links',
    'page_selective_rules',
    'page_secondary_keys',
]);

/**
 * Validates an existing v5 vault index opened with `{ readOnly: true }` and inspects
 * feature flags (`fts_unspaced_v1`) with strictly ZERO writes, DDL, or PRAGMA mutations.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ schemaVersion: string, hasUnspacedFts: boolean }}
 */
export function validateReadOnlyVaultSchema(db) {
    const tables = new Set(
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(r => r.name),
    );
    for (const req of REQUIRED_VAULT_TABLES_V5) {
        if (!tables.has(req)) {
            throw new Error(
                `Invalid or incompatible ObsidianVaultIndex schema in readOnly mode: missing required table '${req}'.`,
            );
        }
    }
    const verRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    if (verRow?.value !== SCHEMA_VERSION) {
        throw new Error(
            `Incompatible ObsidianVaultIndex schema_version '${verRow?.value ?? 'missing'}' in readOnly mode (expected '${SCHEMA_VERSION}').`,
        );
    }
    const unspacedRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('fts_unspaced_v1');
    return {
        schemaVersion: verRow.value,
        hasUnspacedFts: unspacedRow?.value === '1',
    };
}

export function hasCompactProjectionsTable(db) {
    if (!db) return false;
    const row = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'section_compact_projections'")
        .get();
    return Boolean(row?.ok);
}

export function initVaultSchema() {
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    `);

    const verRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    const needsSchemaMigration = !verRow || verRow.value !== SCHEMA_VERSION;

    const schemaDdl = `
        CREATE TABLE IF NOT EXISTS pages (
            page_id TEXT PRIMARY KEY,
            rel_path TEXT NOT NULL UNIQUE,
            file_sha256 TEXT NOT NULL,
            title TEXT NOT NULL,
            title_key TEXT NOT NULL,
            entity_type TEXT NOT NULL DEFAULT 'note',
            visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'secret')),
            lead_summary TEXT NOT NULL,
            rag_enabled INTEGER NOT NULL DEFAULT 1,
            is_constant INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS page_aliases (
            page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
            alias_key TEXT NOT NULL,
            alias_raw TEXT NOT NULL,
            PRIMARY KEY (page_id, alias_key)
        );

        CREATE TABLE IF NOT EXISTS page_tags (
            page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
            tag_key TEXT NOT NULL,
            tag_raw TEXT NOT NULL,
            PRIMARY KEY (page_id, tag_key)
        );

        CREATE TABLE IF NOT EXISTS page_known_by (
            page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
            knower_key TEXT NOT NULL,
            knower_raw TEXT NOT NULL,
            PRIMARY KEY (page_id, knower_key)
        );

        CREATE TABLE IF NOT EXISTS page_selective_rules (
            page_id TEXT PRIMARY KEY REFERENCES pages(page_id) ON DELETE CASCADE,
            selective_logic TEXT NOT NULL CHECK (selective_logic IN ('and_any', 'not_all', 'not_any', 'and_all'))
        );

        CREATE TABLE IF NOT EXISTS page_secondary_keys (
            page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
            secondary_key TEXT NOT NULL,
            secondary_raw TEXT NOT NULL,
            PRIMARY KEY (page_id, secondary_key)
        );

        CREATE TABLE IF NOT EXISTS sections (
            section_id TEXT PRIMARY KEY,
            page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
            section_ord INTEGER NOT NULL,
            heading_path TEXT NOT NULL,
            context_header TEXT NOT NULL,
            raw_body TEXT NOT NULL,
            token_estimate INTEGER NOT NULL,
            embedding_f32 BLOB,
            UNIQUE (page_id, section_ord)
        );

        CREATE TABLE IF NOT EXISTS section_compact_projections (
            section_id TEXT PRIMARY KEY REFERENCES sections(section_id) ON DELETE CASCADE,
            source_sha256 TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'plist_v1',
            compact_body TEXT NOT NULL,
            compact_token_estimate INTEGER NOT NULL,
            model_id TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS sections_fts USING fts5(
            section_id UNINDEXED,
            title,
            aliases,
            heading_path,
            raw_body,
            tokenize = 'porter unicode61'
        );

        CREATE TRIGGER IF NOT EXISTS trg_sections_ad AFTER DELETE ON sections BEGIN
            DELETE FROM sections_fts WHERE rowid = OLD.rowid;
        END;

        CREATE TABLE IF NOT EXISTS page_links (
            from_page_id TEXT NOT NULL REFERENCES pages(page_id) ON DELETE CASCADE,
            to_target_key TEXT NOT NULL,
            to_target_raw TEXT NOT NULL,
            relation_type TEXT NOT NULL DEFAULT 'mentions',
            source_kind TEXT NOT NULL DEFAULT 'wikilink',
            section_ord INTEGER,
            PRIMARY KEY (from_page_id, to_target_key, relation_type)
        );

        CREATE INDEX IF NOT EXISTS idx_pages_title_key ON pages(title_key);
        CREATE INDEX IF NOT EXISTS idx_pages_rag_enabled ON pages(rag_enabled);
        CREATE INDEX IF NOT EXISTS idx_pages_is_constant ON pages(is_constant);
        CREATE INDEX IF NOT EXISTS idx_pages_visibility ON pages(visibility);
        CREATE INDEX IF NOT EXISTS idx_pages_entity_type ON pages(entity_type);
        CREATE INDEX IF NOT EXISTS idx_page_aliases_key ON page_aliases(alias_key);
        CREATE INDEX IF NOT EXISTS idx_page_tags_key ON page_tags(tag_key);
        CREATE INDEX IF NOT EXISTS idx_page_known_by_key ON page_known_by(knower_key);
        CREATE INDEX IF NOT EXISTS idx_page_secondary_keys_key ON page_secondary_keys(secondary_key);
        CREATE INDEX IF NOT EXISTS idx_sections_page ON sections(page_id);
        CREATE INDEX IF NOT EXISTS idx_sections_unembedded ON sections(page_id, section_ord) WHERE embedding_f32 IS NULL;
        CREATE INDEX IF NOT EXISTS idx_links_to_target ON page_links(to_target_key);
        CREATE INDEX IF NOT EXISTS idx_links_relation_type ON page_links(relation_type);
        CREATE INDEX IF NOT EXISTS idx_links_from_rel ON page_links(from_page_id, relation_type);
    `;

    if (needsSchemaMigration) {
        this.db.exec('BEGIN IMMEDIATE;');
        try {
            this.db.exec(`
                DROP TRIGGER IF EXISTS trg_sections_ad;
                DROP TABLE IF EXISTS sections_fts;
                DROP TABLE IF EXISTS page_secondary_keys;
                DROP TABLE IF EXISTS page_selective_rules;
                DROP TABLE IF EXISTS page_known_by;
                DROP TABLE IF EXISTS page_tags;
                DROP TABLE IF EXISTS page_aliases;
                DROP TABLE IF EXISTS page_links;
                DROP TABLE IF EXISTS section_compact_projections;
                DROP TABLE IF EXISTS sections;
                DROP TABLE IF EXISTS pages;
            `);
            this.db.exec(schemaDdl);
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_rowid_aligned', '1');
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_unspaced_v1', '1');
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lookup_key_v2', '1');
            this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('selective_rules_v1', '1');
            this.db.exec('COMMIT;');
            this._bumpMutationSeq?.();
        } catch (err) {
            this.db.exec('ROLLBACK;');
            throw err;
        }
        this._hasUnspacedFts = true;
    } else {
        this.db.exec(schemaDdl);
        const alignedRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('fts_rowid_aligned');
        const unspacedRow = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('fts_unspaced_v1');
        if (!alignedRow || alignedRow.value !== '1' || !unspacedRow || unspacedRow.value !== '1') {
            this.db.exec('BEGIN IMMEDIATE;');
            try {
                this.db.exec(`
                    DROP TRIGGER IF EXISTS trg_sections_ad;
                    CREATE TRIGGER trg_sections_ad AFTER DELETE ON sections BEGIN
                        DELETE FROM sections_fts WHERE rowid = OLD.rowid;
                    END;
                    DELETE FROM sections_fts;
                `);
                const aliasesByPage = new Map();
                for (const aRow of this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all()) {
                    if (!aliasesByPage.has(aRow.page_id)) aliasesByPage.set(aRow.page_id, []);
                    aliasesByPage.get(aRow.page_id).push(aRow.alias_raw);
                }
                const selectiveByPage = new Map();
                for (const rRow of this.db.prepare('SELECT page_id, selective_logic FROM page_selective_rules').all()) {
                    selectiveByPage.set(rRow.page_id, rRow.selective_logic);
                }
                const secKeysByPage = new Map();
                for (const skRow of this.db.prepare('SELECT page_id, secondary_raw FROM page_secondary_keys ORDER BY rowid ASC').all()) {
                    if (!secKeysByPage.has(skRow.page_id)) secKeysByPage.set(skRow.page_id, []);
                    secKeysByPage.get(skRow.page_id).push(skRow.secondary_raw);
                }
                const backfillFts = this.db.prepare(`
                    INSERT INTO sections_fts (rowid, section_id, title, aliases, heading_path, raw_body)
                    VALUES (?, ?, ?, ?, ?, ?)
                `);
                const secRows = this.db.prepare(`
                    SELECT s.rowid AS sec_rowid, s.section_id, s.page_id, p.title, s.heading_path, s.raw_body
                    FROM sections s
                    JOIN pages p ON p.page_id = s.page_id
                    ORDER BY s.rowid ASC
                `).all();
                for (const sr of secRows) {
                    const aliasesJoined = getFtsIndexableAliases({
                        aliases: aliasesByPage.get(sr.page_id) ?? [],
                        selectiveLogic: selectiveByPage.get(sr.page_id) ?? 'none',
                        secondaryKeys: secKeysByPage.get(sr.page_id) ?? [],
                    }).join(' | ');
                    backfillFts.run(
                        sr.sec_rowid,
                        sr.section_id,
                        augmentTextForFts5(sr.title ?? ''),
                        augmentTextForFts5(aliasesJoined),
                        augmentTextForFts5(sr.heading_path ?? ''),
                        augmentTextForFts5(sr.raw_body ?? ''),
                    );
                }
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_rowid_aligned', '1');
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('fts_unspaced_v1', '1');
                this.db.exec('COMMIT;');
                this._bumpMutationSeq?.();
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }
        }
        this._hasUnspacedFts = true;
        const lookupKeyV2Row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('lookup_key_v2');
        if (!lookupKeyV2Row || lookupKeyV2Row.value !== '1') {
            this.db.exec('BEGIN IMMEDIATE;');
            try {
                const updTitle = this.db.prepare('UPDATE pages SET title_key = ? WHERE page_id = ?');
                for (const pRow of this.db.prepare('SELECT page_id, title, title_key FROM pages').all()) {
                    const nextTk = normalizeLookupKey(pRow.title);
                    if (nextTk !== pRow.title_key) {
                        updTitle.run(nextTk, pRow.page_id);
                    }
                }

                const aliasRows = this.db.prepare('SELECT page_id, alias_raw FROM page_aliases ORDER BY rowid ASC').all();
                if (aliasRows.length > 0) {
                    this.db.exec('DELETE FROM page_aliases;');
                    const insAlias = this.db.prepare('INSERT OR IGNORE INTO page_aliases (page_id, alias_key, alias_raw) VALUES (?, ?, ?)');
                    for (const aRow of aliasRows) {
                        const ak = normalizeLookupKey(aRow.alias_raw);
                        if (ak) insAlias.run(aRow.page_id, ak, aRow.alias_raw);
                    }
                }

                const knowerRows = this.db.prepare('SELECT page_id, knower_raw FROM page_known_by ORDER BY rowid ASC').all();
                if (knowerRows.length > 0) {
                    this.db.exec('DELETE FROM page_known_by;');
                    const insKnower = this.db.prepare('INSERT OR IGNORE INTO page_known_by (page_id, knower_key, knower_raw) VALUES (?, ?, ?)');
                    for (const kRow of knowerRows) {
                        const kk = normalizeKnowerKey(kRow.knower_raw);
                        if (kk) insKnower.run(kRow.page_id, kk, kRow.knower_raw);
                    }
                }

                const linkRows = this.db.prepare(
                    'SELECT from_page_id, to_target_raw, relation_type, source_kind, section_ord FROM page_links ORDER BY rowid ASC',
                ).all();
                if (linkRows.length > 0) {
                    this.db.exec('DELETE FROM page_links;');
                    const insLink = this.db.prepare(`
                        INSERT OR IGNORE INTO page_links (
                            from_page_id, to_target_key, to_target_raw, relation_type, source_kind, section_ord
                        ) VALUES (?, ?, ?, ?, ?, ?)
                    `);
                    for (const lRow of linkRows) {
                        const tk = normalizeLookupKey(lRow.to_target_raw);
                        if (tk) {
                            insLink.run(
                                lRow.from_page_id,
                                tk,
                                lRow.to_target_raw,
                                lRow.relation_type,
                                lRow.source_kind ?? 'wikilink',
                                lRow.section_ord,
                            );
                        }
                    }
                }

                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('lookup_key_v2', '1');
                this.db.exec('COMMIT;');
                this._bumpMutationSeq?.();
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }
        }
        const selectiveRulesV1Row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('selective_rules_v1');
        if (!selectiveRulesV1Row || selectiveRulesV1Row.value !== '1') {
            this.db.exec('BEGIN IMMEDIATE;');
            try {
                this.db.exec("UPDATE pages SET file_sha256 = '';");
                this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('selective_rules_v1', '1');
                this.db.exec('COMMIT;');
                this._bumpMutationSeq?.();
            } catch (err) {
                this.db.exec('ROLLBACK;');
                throw err;
            }
        }
    }
}

export function wipeAllTables() {
    this.db.exec(`
        DELETE FROM sections_fts;
        DELETE FROM page_secondary_keys;
        DELETE FROM page_selective_rules;
        DELETE FROM page_known_by;
        DELETE FROM page_tags;
        DELETE FROM page_aliases;
        DELETE FROM page_links;
        DELETE FROM section_compact_projections;
        DELETE FROM sections;
        DELETE FROM pages;
    `);
    this._bumpMutationSeq?.();
}

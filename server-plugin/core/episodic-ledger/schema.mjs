/**
 * RavenVault Episodic Ledger SQLite DDL, v1-v3 transactional migrations, and prepared statement catalog.
 */
import { LEDGER_SCHEMA_VERSION } from './constants.mjs';

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS branches (
    branch_id TEXT PRIMARY KEY,
    main_chat TEXT NOT NULL DEFAULT '',
    chat_name TEXT NOT NULL DEFAULT '',
    parent_branch_id TEXT REFERENCES branches(branch_id) ON DELETE SET NULL,
    fork_mes_id INTEGER,
    head_mes_id INTEGER NOT NULL DEFAULT -1,
    current_tick INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    chat_id TEXT NOT NULL DEFAULT '',
    scope_key TEXT NOT NULL DEFAULT '',
    lineage_detached INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS active_swipes (
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    mes_id INTEGER NOT NULL,
    active_swipe_id INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (branch_id, mes_id)
);

CREATE TABLE IF NOT EXISTS branch_messages (
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    mes_id INTEGER NOT NULL,
    message_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (branch_id, mes_id)
);

CREATE TABLE IF NOT EXISTS edges (
    edge_id TEXT PRIMARY KEY,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    source_mes_id INTEGER NOT NULL,
    source_swipe_id INTEGER NOT NULL DEFAULT 0,
    subject_key TEXT NOT NULL,
    subject_raw TEXT NOT NULL,
    predicate TEXT NOT NULL,
    object_key TEXT NOT NULL,
    object_raw TEXT NOT NULL,
    fact_text TEXT NOT NULL,
    edge_kind TEXT NOT NULL DEFAULT 'state' CHECK (
        edge_kind IN ('state', 'event', 'plot_thread', 'relationship', 'belief')
    ),
    valid_from_tick INTEGER NOT NULL DEFAULT 0,
    valid_until_tick INTEGER,
    story_time_label TEXT NOT NULL DEFAULT '',
    event_time_label TEXT NOT NULL DEFAULT '',
    time_epoch INTEGER NOT NULL DEFAULT 0,
    story_day INTEGER NOT NULL DEFAULT 0,
    event_day INTEGER,
    arc_id TEXT NOT NULL DEFAULT '',
    caused_by_edge_id TEXT REFERENCES edges(edge_id) ON DELETE SET NULL,
    thread_status TEXT NOT NULL DEFAULT 'none' CHECK (
        thread_status IN ('none', 'open', 'progressed', 'resolved', 'abandoned')
    ),
    base_salience REAL NOT NULL DEFAULT 0.5,
    decay_rate REAL NOT NULL DEFAULT 0.012,
    last_recalled_tick INTEGER NOT NULL DEFAULT 0,
    recall_count INTEGER NOT NULL DEFAULT 0,
    visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'scene_local', 'secret')),
    scene_location_key TEXT NOT NULL DEFAULT '',
    consolidated_at INTEGER,
    consolidated_page_rel TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 0.85,
    origin TEXT NOT NULL DEFAULT 'extracted' CHECK (origin IN ('extracted', 'manual', 'edited')),
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS edge_supersessions (
    supersession_id TEXT PRIMARY KEY,
    superseded_edge_id TEXT NOT NULL REFERENCES edges(edge_id) ON DELETE CASCADE,
    superseding_edge_id TEXT REFERENCES edges(edge_id) ON DELETE SET NULL,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    source_mes_id INTEGER NOT NULL,
    source_swipe_id INTEGER NOT NULL DEFAULT 0,
    superseded_at_tick INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT 'superseded' CHECK (
        reason IN ('superseded', 'contradicted', 'resolved', 'consolidated', 'manual')
    ),
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS edge_epistemics (
    edge_id TEXT NOT NULL REFERENCES edges(edge_id) ON DELETE CASCADE,
    holder_key TEXT NOT NULL,
    holder_raw TEXT NOT NULL,
    epistemic_state TEXT NOT NULL CHECK (
        epistemic_state IN ('direct_witness', 'present_in_scene', 'told_by', 'false_belief')
    ),
    source_entity_key TEXT NOT NULL DEFAULT '',
    source_entity_raw TEXT NOT NULL DEFAULT '',
    believed_fact_text TEXT NOT NULL DEFAULT '',
    acquired_mes_id INTEGER NOT NULL,
    acquired_swipe_id INTEGER NOT NULL DEFAULT 0,
    acquired_tick INTEGER NOT NULL DEFAULT 0,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    PRIMARY KEY (edge_id, holder_key, branch_id, acquired_mes_id, acquired_swipe_id)
);

CREATE TABLE IF NOT EXISTS edge_thread_events (
    event_id TEXT PRIMARY KEY,
    target_edge_id TEXT NOT NULL REFERENCES edges(edge_id) ON DELETE CASCADE,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    source_mes_id INTEGER NOT NULL,
    source_swipe_id INTEGER NOT NULL DEFAULT 0,
    thread_status TEXT NOT NULL CHECK (
        thread_status IN ('none', 'open', 'progressed', 'resolved', 'abandoned')
    ),
    caused_by_edge_id TEXT REFERENCES edges(edge_id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS edges_fts USING fts5(
    edge_id UNINDEXED,
    subject_raw,
    predicate,
    object_raw,
    fact_text,
    story_time_label,
    event_time_label,
    arc_id,
    tokenize = 'porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_edges_ai AFTER INSERT ON edges BEGIN
    INSERT INTO edges_fts(rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id)
    VALUES (NEW.rowid, NEW.edge_id, NEW.subject_raw, NEW.predicate, NEW.object_raw, NEW.fact_text, NEW.story_time_label, NEW.event_time_label, NEW.arc_id);
END;

CREATE TRIGGER IF NOT EXISTS trg_edges_ad AFTER DELETE ON edges BEGIN
    DELETE FROM edges_fts WHERE rowid = OLD.rowid;
END;

CREATE TRIGGER IF NOT EXISTS trg_edges_au AFTER UPDATE OF subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id ON edges BEGIN
    DELETE FROM edges_fts WHERE rowid = OLD.rowid;
    INSERT INTO edges_fts(rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id)
    VALUES (NEW.rowid, NEW.edge_id, NEW.subject_raw, NEW.predicate, NEW.object_raw, NEW.fact_text, NEW.story_time_label, NEW.event_time_label, NEW.arc_id);
END;

CREATE TABLE IF NOT EXISTS extraction_log (
    branch_id TEXT NOT NULL REFERENCES branches(branch_id) ON DELETE CASCADE,
    mes_id INTEGER NOT NULL,
    swipe_id INTEGER NOT NULL DEFAULT 0,
    content_sha256 TEXT NOT NULL,
    extracted_edge_count INTEGER NOT NULL DEFAULT 0,
    superseded_count INTEGER NOT NULL DEFAULT 0,
    time_epoch INTEGER NOT NULL DEFAULT 0,
    story_day INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'skipped', 'error')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (branch_id, mes_id, swipe_id)
);

CREATE INDEX IF NOT EXISTS idx_branches_parent ON branches(parent_branch_id);
CREATE INDEX IF NOT EXISTS idx_branches_main_chat ON branches(main_chat);
CREATE INDEX IF NOT EXISTS idx_branches_chat_id ON branches(chat_id);
CREATE INDEX IF NOT EXISTS idx_edges_branch_mes_swipe ON edges(branch_id, source_mes_id, source_swipe_id);
CREATE INDEX IF NOT EXISTS idx_edges_branch_mes_tick ON edges(branch_id, source_mes_id, valid_from_tick);
CREATE INDEX IF NOT EXISTS idx_edges_branch_clock ON edges(branch_id, source_mes_id)
    WHERE time_epoch > 0 OR story_day > 0;
CREATE INDEX IF NOT EXISTS idx_extraction_log_clock ON extraction_log(branch_id, mes_id)
    WHERE status = 'ok' AND (time_epoch > 0 OR story_day > 0);
CREATE INDEX IF NOT EXISTS idx_edges_branch_open_threads ON edges(branch_id, source_mes_id)
    WHERE thread_status IN ('open', 'progressed')
       OR (edge_kind = 'plot_thread' AND thread_status NOT IN ('resolved', 'abandoned'));
CREATE INDEX IF NOT EXISTS idx_edges_branch_salience ON edges(branch_id, base_salience DESC, source_mes_id DESC);
CREATE INDEX IF NOT EXISTS idx_edges_branch_valid_until ON edges(branch_id, valid_until_tick, source_mes_id) WHERE valid_until_tick IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_edges_branch_consolidated ON edges(branch_id, source_mes_id) WHERE consolidated_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_edges_subject_pred ON edges(subject_key, predicate);
CREATE INDEX IF NOT EXISTS idx_edges_object_pred ON edges(object_key, predicate);
CREATE INDEX IF NOT EXISTS idx_edges_arc_status ON edges(arc_id, thread_status);
CREATE INDEX IF NOT EXISTS idx_edges_valid_ticks ON edges(valid_from_tick, valid_until_tick);
CREATE INDEX IF NOT EXISTS idx_edges_visibility ON edges(visibility);
CREATE INDEX IF NOT EXISTS idx_edges_caused_by ON edges(caused_by_edge_id);
CREATE INDEX IF NOT EXISTS idx_edges_consolidated ON edges(consolidated_at);
CREATE INDEX IF NOT EXISTS idx_supersessions_target ON edge_supersessions(superseded_edge_id, branch_id, source_mes_id);
CREATE INDEX IF NOT EXISTS idx_supersessions_superseding ON edge_supersessions(superseding_edge_id) WHERE superseding_edge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_supersessions_branch_mes ON edge_supersessions(branch_id, source_mes_id, source_swipe_id);
CREATE INDEX IF NOT EXISTS idx_epistemics_holder ON edge_epistemics(holder_key, epistemic_state);
CREATE INDEX IF NOT EXISTS idx_epistemics_false_belief ON edge_epistemics(branch_id, acquired_mes_id DESC)
    WHERE epistemic_state = 'false_belief';
CREATE INDEX IF NOT EXISTS idx_epistemics_edge ON edge_epistemics(edge_id);
CREATE INDEX IF NOT EXISTS idx_epistemics_branch_mes ON edge_epistemics(branch_id, acquired_mes_id, acquired_swipe_id);
CREATE INDEX IF NOT EXISTS idx_thread_events_target ON edge_thread_events(target_edge_id, branch_id, source_mes_id);
CREATE INDEX IF NOT EXISTS idx_thread_events_caused_by ON edge_thread_events(caused_by_edge_id) WHERE caused_by_edge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_thread_events_branch_mes ON edge_thread_events(branch_id, source_mes_id, source_swipe_id);

CREATE TABLE IF NOT EXISTS edge_embeddings (
    edge_id TEXT PRIMARY KEY REFERENCES edges(edge_id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    dim INTEGER NOT NULL,
    embedding_i8 BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edge_embeddings_model_dim ON edge_embeddings(model_id, dim);
`;

export const REQUIRED_LEDGER_TABLES_V2 = Object.freeze([
    'meta',
    'branches',
    'active_swipes',
    'branch_messages',
    'edges',
    'edge_supersessions',
    'edge_epistemics',
    'edge_thread_events',
    'edges_fts',
    'extraction_log',
]);

export function validateSchemaBeforePragmasImpl() {
    const existingTables = new Set(
        this.db
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
            .all()
            .map(r => r.name),
    );
    if (existingTables.size === 0) return;

    if (!existingTables.has('meta')) {
        throw new Error(
            'Refusing to open or overwrite unrecognized SQLite database (missing meta table).',
        );
    }

    const verRow = this.db
        .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
        .get();
    const ver = verRow?.value;

    if (ver === LEDGER_SCHEMA_VERSION || ver === '2' || ver === '1') {
        if (!existingTables.has('branches') || !existingTables.has('edges')) {
            throw new Error(
                `Refusing to open incompatible SQLite database: schema_version='${ver}' is missing required ledger tables (branches, edges).`,
            );
        }
        return;
    }

    throw new Error(
        `Refusing to open or overwrite SQLite database with incompatible schema_version '${ver ?? 'missing'}' (expected '${LEDGER_SCHEMA_VERSION}' or migratable '1'/'2').`,
    );
}

export function initSchemaImpl() {
    const existingTables = new Set(
        this.db
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
            .all()
            .map(r => r.name),
    );

    // Brand-new empty SQLite database: initialize v2 schema cleanly.
    if (existingTables.size === 0) {
        this._runInTransaction(() => {
            this.db.exec(SCHEMA_DDL);
            this.db
                .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`)
                .run(LEDGER_SCHEMA_VERSION);
        });
        return;
    }

    // Non-empty database: inspect meta.schema_version WITHOUT dropping foreign tables!
    if (!existingTables.has('meta')) {
        throw new Error(
            'Refusing to open or overwrite unrecognized SQLite database (missing meta table).',
        );
    }

    const verRow = this.db
        .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
        .get();
    const ver = verRow?.value;

    if (ver === LEDGER_SCHEMA_VERSION) {
        if (!existingTables.has('branches') || !existingTables.has('edges')) {
            throw new Error(
                `Refusing to open incompatible SQLite database: schema_version='${ver}' is missing required ledger tables (branches, edges).`,
            );
        }
        const edgesDdl = this.db
            .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'edges'`)
            .get()?.sql ?? '';
        const edgeCols = new Set(
            this.db.prepare(`PRAGMA table_info(edges)`).all().map(r => r.name),
        );
        const hasAllEdgeTemporalCols = (
            edgeCols.has('event_time_label')
            && edgeCols.has('time_epoch')
            && edgeCols.has('story_day')
            && edgeCols.has('event_day')
        );
        const hasLogClockCols = existingTables.has('extraction_log') && (() => {
            const logCols = new Set(
                this.db.prepare(`PRAGMA table_info(extraction_log)`).all().map(r => r.name),
            );
            return logCols.has('time_epoch') && logCols.has('story_day');
        })();
        const hasFtsEventTimeCol = existingTables.has('edges_fts') && (() => {
            const ftsCols = new Set(
                this.db.prepare(`PRAGMA table_info(edges_fts)`).all().map(r => r.name),
            );
            return ftsCols.has('event_time_label');
        })();
        const trgAiSql = this.db
            .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_edges_ai'`)
            .get()?.sql ?? '';
        const trgAuSql = this.db
            .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_edges_au'`)
            .get()?.sql ?? '';
        if (
            edgesDdl.includes("'scene_local'")
            && hasAllEdgeTemporalCols
            && hasLogClockCols
            && hasFtsEventTimeCol
            && trgAiSql.includes('event_time_label')
            && trgAuSql.includes('event_time_label')
        ) {
            // Ensure all v3 columns/objects/indexes exist on partially initialized v3 DBs.
            this._runInTransaction(() => {
                const branchCols = new Set(
                    this.db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name),
                );
                if (!branchCols.has('chat_id')) {
                    this.db.exec(`ALTER TABLE branches ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''`);
                }
                if (!branchCols.has('scope_key')) {
                    this.db.exec(`ALTER TABLE branches ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''`);
                }
                if (!branchCols.has('lineage_detached')) {
                    this.db.exec(`ALTER TABLE branches ADD COLUMN lineage_detached INTEGER NOT NULL DEFAULT 0`);
                }
                if (!edgeCols.has('origin')) {
                    this.db.exec(`ALTER TABLE edges ADD COLUMN origin TEXT NOT NULL DEFAULT 'extracted' CHECK (origin IN ('extracted', 'manual', 'edited'))`);
                }
                if (!edgeCols.has('is_pinned')) {
                    this.db.exec(`ALTER TABLE edges ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1))`);
                }
                this.db.exec(SCHEMA_DDL);
            });
            return;
        }
    }

    if (ver === '1' || ver === '2' || ver === LEDGER_SCHEMA_VERSION) {
        if (!existingTables.has('branches') || !existingTables.has('edges')) {
            throw new Error(
                `Refusing to migrate incompatible SQLite database: schema_version='${ver}' is missing required ledger tables (branches, edges).`,
            );
        }
        // Lossless v1/v2/pre-spike-v3 -> v3 migration:
        // Set PRAGMA foreign_keys = OFF outside the transaction so DROP TABLE edges never cascades,
        // and never use ALTER TABLE edges RENAME (which rewrites child FKs in SQLite 3.50.4).
        this.db.exec('PRAGMA foreign_keys = OFF;');
        try {
            this._runInTransaction(() => {
                const branchCols = new Set(
                    this.db.prepare(`PRAGMA table_info(branches)`).all().map(r => r.name),
                );
                if (!branchCols.has('chat_id')) {
                    this.db.exec(`ALTER TABLE branches ADD COLUMN chat_id TEXT NOT NULL DEFAULT ''`);
                }
                if (!branchCols.has('scope_key')) {
                    this.db.exec(`ALTER TABLE branches ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''`);
                }
                if (!branchCols.has('lineage_detached')) {
                    this.db.exec(`ALTER TABLE branches ADD COLUMN lineage_detached INTEGER NOT NULL DEFAULT 0`);
                }

                // Upgrade existing extraction_log BEFORE SCHEMA_DDL so partial clock indexes succeed.
                if (existingTables.has('extraction_log')) {
                    const logCols = new Set(
                        this.db.prepare(`PRAGMA table_info(extraction_log)`).all().map(r => r.name),
                    );
                    if (!logCols.has('time_epoch')) {
                        this.db.exec(`ALTER TABLE extraction_log ADD COLUMN time_epoch INTEGER NOT NULL DEFAULT 0`);
                    }
                    if (!logCols.has('story_day')) {
                        this.db.exec(`ALTER TABLE extraction_log ADD COLUMN story_day INTEGER NOT NULL DEFAULT 0`);
                    }
                }

                const edgeCols = new Set(
                    this.db.prepare(`PRAGMA table_info(edges)`).all().map(r => r.name),
                );
                const eventTimeExpr = edgeCols.has('event_time_label')
                    ? `COALESCE(event_time_label, '')`
                    : `''`;
                const timeEpochExpr = edgeCols.has('time_epoch')
                    ? `COALESCE(time_epoch, 0)`
                    : `0`;
                const storyDayExpr = edgeCols.has('story_day')
                    ? `COALESCE(story_day, 0)`
                    : `0`;
                const eventDayExpr = edgeCols.has('event_day')
                    ? `event_day`
                    : `NULL`;
                const originExpr = edgeCols.has('origin')
                    ? `CASE WHEN origin IN ('extracted', 'manual', 'edited') THEN origin ELSE 'extracted' END`
                    : `'extracted'`;
                const pinnedExpr = edgeCols.has('is_pinned')
                    ? `CASE WHEN is_pinned IN (0, 1) THEN is_pinned ELSE 0 END`
                    : `0`;

                // Stage edges into a TEMP table preserving original rowid and any existing temporal/authorship columns.
                this.db.exec(`
                    DROP TABLE IF EXISTS temp.edges_migration_tmp;
                    CREATE TEMP TABLE edges_migration_tmp AS
                    SELECT rowid AS _orig_rowid,
                           edge_id, branch_id, source_mes_id, source_swipe_id,
                           subject_key, subject_raw, predicate, object_key, object_raw,
                           fact_text, edge_kind, valid_from_tick, valid_until_tick,
                           story_time_label,
                           ${eventTimeExpr} AS event_time_label,
                           ${timeEpochExpr} AS time_epoch,
                           ${storyDayExpr} AS story_day,
                           ${eventDayExpr} AS event_day,
                           arc_id, caused_by_edge_id, thread_status,
                           base_salience, decay_rate, last_recalled_tick, recall_count,
                           visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                           confidence,
                           ${originExpr} AS origin,
                           ${pinnedExpr} AS is_pinned,
                           created_at
                    FROM edges;
                `);

                // Drop triggers, FTS5 table, and old edges table.
                this.db.exec(`
                    DROP TRIGGER IF EXISTS trg_edges_ai;
                    DROP TRIGGER IF EXISTS trg_edges_ad;
                    DROP TRIGGER IF EXISTS trg_edges_au;
                    DROP TABLE IF EXISTS edges_fts;
                    DROP TABLE IF EXISTS edges;
                `);

                // Recreate v3 schema (3-way visibility CHECK, temporal/authorship columns, 8-col edges_fts, triggers, indexes).
                this.db.exec(SCHEMA_DDL);

                // Restore edges preserving exact original rowids.
                this.db.exec(`
                    INSERT INTO edges(
                        rowid, edge_id, branch_id, source_mes_id, source_swipe_id,
                        subject_key, subject_raw, predicate, object_key, object_raw,
                        fact_text, edge_kind, valid_from_tick, valid_until_tick,
                        story_time_label, event_time_label, time_epoch, story_day, event_day,
                        arc_id, caused_by_edge_id, thread_status,
                        base_salience, decay_rate, last_recalled_tick, recall_count,
                        visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                        confidence, origin, is_pinned, created_at
                    )
                    SELECT _orig_rowid,
                           edge_id, branch_id, source_mes_id, source_swipe_id,
                           subject_key, subject_raw, predicate, object_key, object_raw,
                           fact_text, edge_kind, valid_from_tick, valid_until_tick,
                           story_time_label, event_time_label, time_epoch, story_day, event_day,
                           arc_id, caused_by_edge_id, thread_status,
                           base_salience, decay_rate, last_recalled_tick, recall_count,
                           CASE WHEN visibility IN ('public', 'scene_local', 'secret') THEN visibility ELSE 'secret' END,
                           scene_location_key, consolidated_at, consolidated_page_rel,
                           confidence, origin, is_pinned, created_at
                    FROM edges_migration_tmp;
                    DROP TABLE temp.edges_migration_tmp;
                `);

                // Clear any rows added by trg_edges_ai during restore and backfill rowid-aligned 8-col edges_fts.
                this.db.exec(`
                    DELETE FROM edges_fts;
                    INSERT INTO edges_fts(rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id)
                    SELECT rowid, edge_id, subject_raw, predicate, object_raw, fact_text, story_time_label, event_time_label, arc_id
                    FROM edges;
                `);

                this.db
                    .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`)
                    .run(LEDGER_SCHEMA_VERSION);
            });
        } finally {
            this.db.exec('PRAGMA foreign_keys = ON;');
        }
        const fkViolations = this.db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
            throw new Error(
                `EpisodicLedger migration failed foreign key integrity check (${fkViolations.length} violation(s)).`,
            );
        }
        return;
    }

    // Fail closed on unrecognized/foreign schemas (e.g., Vault Index schema_version='5' or future ledger versions).
    throw new Error(
        `Refusing to open or overwrite SQLite database with incompatible schema_version '${ver ?? 'missing'}' (expected '${LEDGER_SCHEMA_VERSION}' or migratable '1'/'2').`,
    );
}

export function prepareStatementsImpl() {
    const db = this.db;
    // Keep two positional `?` binds for scopeKey when legacy v2 branches lacks scope_key.
    const branchScopeFilterSql = this._hasBranchScopeKeyCol
        ? `(? = '' OR scope_key = '' OR scope_key = ?)`
        : `(? = '' OR ? = '' OR 1 = 1)`;
    const branchDetachedFilterSql = this._hasBranchDetachedCol
        ? `AND lineage_detached = 0`
        : '';
    const readStmts = {
        getDataVersion: db.prepare(`PRAGMA data_version`),
        getBranch: db.prepare(`SELECT * FROM branches WHERE branch_id = ?`),
        getDirectChildren: db.prepare(`SELECT branch_id, fork_mes_id, head_mes_id FROM branches WHERE parent_branch_id = ?`),
        getAffectedForkChildren: db.prepare(`
            SELECT * FROM branches
            WHERE parent_branch_id = ?
              AND (fork_mes_id IS NULL OR fork_mes_id >= ? OR (? = 0 AND fork_mes_id = -1))
        `),
        findParentByChatId: this._hasBranchChatIdCol
            ? db.prepare(`
                SELECT * FROM branches
                WHERE branch_id != ?
                  AND ${branchScopeFilterSql}
                  AND chat_id != ''
                  AND (chat_id = ? OR LOWER(chat_id) = LOWER(?) OR LOWER(chat_id) = LOWER(?))
                ORDER BY created_at ASC
                LIMIT 1
            `)
            : null,
        findParentByChatName: db.prepare(`
            SELECT * FROM branches
            WHERE branch_id != ?
              AND ${branchScopeFilterSql}
              AND chat_name != ''
              AND (chat_name = ? OR LOWER(chat_name) = LOWER(?) OR LOWER(chat_name) = LOWER(?))
            ORDER BY (CASE WHEN parent_branch_id IS NULL THEN 0 ELSE 1 END) ASC, created_at ASC
            LIMIT 1
        `),
        findParentByMainChatRoot: db.prepare(`
            SELECT * FROM branches
            WHERE branch_id != ?
              AND ${branchScopeFilterSql}
              AND parent_branch_id IS NULL
              ${branchDetachedFilterSql}
              AND main_chat != ''
              AND (main_chat = ? OR LOWER(main_chat) = LOWER(?))
            ORDER BY created_at ASC
            LIMIT 1
        `),
        getBranchSwipesUpTo: db.prepare(`
            SELECT mes_id, active_swipe_id
            FROM active_swipes
            WHERE branch_id = ? AND mes_id <= ?
        `),
        getBranchSwipeAt: db.prepare(`
            SELECT active_swipe_id
            FROM active_swipes
            WHERE branch_id = ? AND mes_id = ?
        `),
        getBranchMessagesUpTo: db.prepare(`
            SELECT mes_id, message_hash, updated_at
            FROM branch_messages
            WHERE branch_id = ? AND mes_id <= ?
            ORDER BY mes_id ASC
        `),
        getBranchMessageAt: db.prepare(`
            SELECT message_hash
            FROM branch_messages
            WHERE branch_id = ? AND mes_id = ?
        `),
        getAllBranchMessages: db.prepare(`
            SELECT mes_id, message_hash, updated_at
            FROM branch_messages
            WHERE branch_id = ?
            ORDER BY mes_id ASC
        `),
        getMaxBranchMessageMesId: db.prepare(`
            SELECT MAX(mes_id) AS max_mes_id
            FROM branch_messages
            WHERE branch_id = ?
        `),
        getExtractionLog: db.prepare(`
            SELECT content_sha256, status
            FROM extraction_log
            WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?
        `),
        getExtractionLogUpTo: db.prepare(`
            SELECT * FROM extraction_log
            WHERE branch_id = ? AND mes_id <= ?
            ORDER BY mes_id ASC, swipe_id ASC
        `),
        getExtractionLogStatusUpTo: db.prepare(`
            SELECT mes_id, swipe_id, status
            FROM extraction_log
            WHERE branch_id = ? AND mes_id <= ?
            ORDER BY mes_id ASC, swipe_id ASC
        `),
        edgeExists: db.prepare(`SELECT 1 AS ok FROM edges WHERE edge_id = ?`),
        supersessionExists: db.prepare(`SELECT 1 AS ok FROM edge_supersessions WHERE supersession_id = ?`),
        threadEventExists: db.prepare(`SELECT 1 AS ok FROM edge_thread_events WHERE event_id = ?`),
        getEdgeFullById: db.prepare(`SELECT rowid AS _rowid, * FROM edges WHERE edge_id = ?`),
        getEdgeMetaById: db.prepare(`
            SELECT edge_id, branch_id, source_mes_id, source_swipe_id, valid_until_tick, arc_id, visibility, thread_status, edge_kind
                   ${this._hasEdgeOriginCol ? ', origin' : ", 'extracted' AS origin"}
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE edge_id = ?
        `),
        hasPinnedEdgeOnBranch: this._hasEdgePinnedCol
            ? db.prepare(`SELECT 1 AS ok FROM edges WHERE branch_id = ? AND is_pinned = 1 LIMIT 1`)
            : null,
        getPinnedEdgesOnBranch: this._hasEdgePinnedCol
            ? db.prepare(`
                SELECT rowid AS _rowid, * FROM edges
                WHERE branch_id = ? AND is_pinned = 1
                ORDER BY created_at ASC, rowid ASC
            `)
            : null,
        getPinnedEpistemicsOnBranch: this._hasEdgePinnedCol
            ? db.prepare(`
                SELECT ee.*, 1 AS _edge_is_pinned
                FROM edge_epistemics ee
                JOIN edges e ON e.edge_id = ee.edge_id
                WHERE ee.branch_id = ? AND e.is_pinned = 1
                  AND ee.acquired_mes_id = 0 AND ee.acquired_swipe_id = 0
                ORDER BY ee.rowid ASC
            `)
            : null,
        getMaxValidFromTickUpTo: db.prepare(`
            SELECT MAX(valid_from_tick) AS max_tick
            FROM edges
            WHERE branch_id = ? AND source_mes_id <= ?
        `),
        // Timeline scan & candidate queries (M11: deterministic rowid ASC tie-breaker)
        getEdgesInSegment: db.prepare(`
            SELECT rowid AS _rowid, * FROM edges
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY valid_from_tick ASC, source_mes_id ASC, created_at ASC, rowid ASC
        `),
        getEdgesInSegmentByRowid: db.prepare(`
            SELECT * FROM edges
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY rowid ASC
        `),
        getEdgesMetaInSegment: db.prepare(`
            SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, thread_status, edge_kind, arc_id, consolidated_at
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY source_mes_id ASC, source_swipe_id ASC, rowid ASC
        `),
        getEdgesMetaInSegmentDesc: db.prepare(`
            SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, visibility
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY source_mes_id DESC, source_swipe_id ASC, rowid DESC
        `),
        getSupersessionsInSegment: db.prepare(`
            SELECT * FROM edge_supersessions
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY rowid ASC
        `),
        getSupersessionsMetaInSegment: db.prepare(`
            SELECT superseded_edge_id, source_mes_id, source_swipe_id
            FROM edge_supersessions
            WHERE branch_id = ? AND source_mes_id <= ?
        `),
        getEpistemicsInSegment: this._hasEdgePinnedCol
            ? db.prepare(`
                SELECT ee.*, COALESCE(e.is_pinned, 0) AS _edge_is_pinned
                FROM edge_epistemics ee
                LEFT JOIN edges e ON e.edge_id = ee.edge_id
                WHERE ee.branch_id = ? AND ee.acquired_mes_id <= ?
                ORDER BY ee.rowid ASC
            `)
            : db.prepare(`
                SELECT *, 0 AS _edge_is_pinned FROM edge_epistemics
                WHERE branch_id = ? AND acquired_mes_id <= ?
                ORDER BY rowid ASC
            `),
        getThreadEventsInSegment: db.prepare(`
            SELECT rowid AS _rowid, event_id, target_edge_id, branch_id,
                   source_mes_id, source_swipe_id, thread_status, caused_by_edge_id, created_at
            FROM edge_thread_events
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY source_mes_id ASC, created_at ASC, rowid ASC
        `),
        getRecentEdgeIdsInSegment: db.prepare(`
            SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, visibility
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ? AND source_mes_id <= ?
            ORDER BY source_mes_id DESC, source_swipe_id ASC
            LIMIT 64
        `),
        getRecentActiveEdgeIdsFallback: db.prepare(`
            SELECT e.edge_id, e.source_mes_id, e.source_swipe_id, e.valid_until_tick, e.visibility
                   ${this._hasEdgePinnedCol ? ', e.is_pinned' : ', 0 AS is_pinned'}
            FROM edges e
            LEFT JOIN active_swipes sw
              ON sw.branch_id = e.branch_id AND sw.mes_id = e.source_mes_id
            WHERE e.branch_id = ?
              AND e.source_mes_id <= ?
              AND (${this._hasEdgePinnedCol ? 'e.is_pinned = 1 OR ' : ''}e.source_swipe_id = COALESCE(sw.active_swipe_id, 0))
              AND (e.valid_until_tick IS NULL OR e.valid_until_tick > ?)
            ORDER BY e.source_mes_id DESC
            LIMIT 64
        `),
        getHighSalienceEdgeIdsInSegment: db.prepare(`
            SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, visibility
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ?
              AND base_salience >= 0.7
              AND source_mes_id <= ?
            ORDER BY base_salience DESC, source_mes_id DESC
            LIMIT 48
        `),
        ftsIdsRankedFast: db.prepare(`
            SELECT edge_id, bm25(edges_fts, ${this._edgesFtsBm25Weights}) AS fts_rank
            FROM edges_fts
            WHERE edges_fts MATCH ?
            ORDER BY fts_rank ASC
            LIMIT ?
        `),
        getClockRowsFromEdgesInSegment: this._hasEdgeTemporalCols
            ? db.prepare(`
                SELECT source_mes_id AS mes_id, source_swipe_id AS swipe_id, time_epoch, story_day
                FROM edges
                WHERE branch_id = ?
                  AND source_mes_id <= ?
                  AND (time_epoch > 0 OR story_day > 0)
            `)
            : null,
        getClockRowsFromLogInSegment: this._hasLogClockCols
            ? db.prepare(`
                SELECT mes_id, swipe_id, time_epoch, story_day
                FROM extraction_log
                WHERE branch_id = ?
                  AND mes_id <= ?
                  AND status = 'ok'
                  AND (time_epoch > 0 OR story_day > 0)
            `)
            : null,
        ftsRowidsByTerm: db.prepare(`
            SELECT rowid
            FROM edges_fts
            WHERE edges_fts MATCH ?
            ORDER BY rowid ASC
        `),
        ftsCountByTerm: db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM edges_fts
            WHERE edges_fts MATCH ?
        `),
        getSegmentExpiryTicks: db.prepare(`
            SELECT DISTINCT valid_until_tick
            FROM edges
            WHERE branch_id = ?
              AND valid_until_tick IS NOT NULL
              AND source_mes_id <= ?
            ORDER BY valid_until_tick ASC
        `),
        getRestrictedTruthHoldersInSegment: db.prepare(`
            SELECT DISTINCT ee.holder_key, ee.holder_raw
            FROM edge_epistemics ee
            JOIN edges e ON e.edge_id = ee.edge_id
            WHERE ee.branch_id = ?
              AND ee.acquired_mes_id <= ?
              AND ee.epistemic_state IN ('direct_witness', 'present_in_scene', 'told_by')
              AND e.visibility != 'public'
        `),
        getEdgeIdsAtMesSwipe: db.prepare(`
            SELECT edge_id
            FROM edges
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
              ${this._hasEdgePinnedCol ? 'AND is_pinned = 0' : ''}
        `),
        getEdgeEntityMetaAtMesSwipe: db.prepare(`
            SELECT rowid AS _rowid, edge_id, subject_key, object_key, visibility, valid_until_tick
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
        `),
        getEpistemicEdgeIdsAtMesSwipes: db.prepare(`
            SELECT DISTINCT edge_id
            FROM edge_epistemics
            WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id IN (0, ?)
        `),
        countSwipeZeroInSegment: db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM edges
            WHERE branch_id = ? AND source_mes_id <= ? AND source_swipe_id = 0
        `),
        countAtMesSwipe: db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM edges
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
        `),
        countNonPinnedAtMesSwipe: db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM edges
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
              ${this._hasEdgePinnedCol ? 'AND is_pinned = 0' : ''}
        `),
        hasAnyTurnStateAtMes: db.prepare(`
            SELECT (
                EXISTS (SELECT 1 FROM edges WHERE branch_id = ? AND source_mes_id = ?)
                OR EXISTS (SELECT 1 FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ?)
                OR EXISTS (SELECT 1 FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id = ?)
                OR EXISTS (SELECT 1 FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ?)
                OR EXISTS (SELECT 1 FROM extraction_log WHERE branch_id = ? AND mes_id = ?)
            ) AS has_state
        `),
        hasAnyTurnStateAtMesSwipe: this._hasEdgeOriginCol
            ? db.prepare(`
                SELECT (
                    EXISTS (SELECT 1 FROM edges WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND origin = 'extracted')
                    OR EXISTS (SELECT 1 FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND reason != 'manual')
                    OR EXISTS (SELECT 1 FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ? AND EXISTS (SELECT 1 FROM edges e WHERE e.edge_id = edge_epistemics.edge_id AND e.origin = 'extracted'))
                    OR EXISTS (SELECT 1 FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND EXISTS (SELECT 1 FROM edges e WHERE e.edge_id = edge_thread_events.target_edge_id AND e.origin = 'extracted'))
                    OR EXISTS (SELECT 1 FROM extraction_log WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?)
                ) AS has_state
            `)
            : db.prepare(`
                SELECT (
                    EXISTS (SELECT 1 FROM edges WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?)
                    OR EXISTS (SELECT 1 FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?)
                    OR EXISTS (SELECT 1 FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?)
                    OR EXISTS (SELECT 1 FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?)
                    OR EXISTS (SELECT 1 FROM extraction_log WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?)
                ) AS has_state
            `),
        getTurnStateMesIdsUpTo: db.prepare(`
            SELECT source_mes_id AS mes_id FROM edges WHERE branch_id = ? AND source_mes_id <= ?
            UNION
            SELECT source_mes_id AS mes_id FROM edge_supersessions WHERE branch_id = ? AND source_mes_id <= ?
            UNION
            SELECT acquired_mes_id AS mes_id FROM edge_epistemics WHERE branch_id = ? AND acquired_mes_id <= ?
            UNION
            SELECT source_mes_id AS mes_id FROM edge_thread_events WHERE branch_id = ? AND source_mes_id <= ?
            UNION
            SELECT mes_id FROM extraction_log WHERE branch_id = ? AND mes_id <= ?
        `),
        getLatestExtractionLogTsUpTo: db.prepare(`
            SELECT mes_id, MAX(created_at) AS max_ts
            FROM extraction_log
            WHERE branch_id = ? AND mes_id <= ?
            GROUP BY mes_id
        `),
        getLatestEdgeTsUpTo: this._hasEdgeOriginCol
            ? db.prepare(`
                SELECT source_mes_id AS mes_id, MAX(created_at) AS max_ts
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ? AND origin = 'extracted'
                GROUP BY source_mes_id
            `)
            : db.prepare(`
                SELECT source_mes_id AS mes_id, MAX(created_at) AS max_ts
                FROM edges
                WHERE branch_id = ? AND source_mes_id <= ?
                GROUP BY source_mes_id
            `),
        isEdgeSupersededOnBranch: db.prepare(`
            SELECT 1 AS ok
            FROM edge_supersessions
            WHERE branch_id = ? AND superseded_edge_id = ?
            LIMIT 1
        `),
        getSupersessionsSingleBranchExact: db.prepare(`
            SELECT s.superseded_edge_id AS edge_id,
                   s.source_mes_id AS s_mes,
                   s.source_swipe_id AS s_swipe,
                   e.source_mes_id AS e_mes,
                   e.source_swipe_id AS e_swipe
                   ${this._hasEdgePinnedCol ? ', e.is_pinned AS e_is_pinned' : ', 0 AS e_is_pinned'}
            FROM edge_supersessions s
            JOIN edges e ON e.edge_id = s.superseded_edge_id
            WHERE s.branch_id = ?
              AND s.source_mes_id <= ?
              AND e.branch_id = ?
              AND e.source_mes_id <= ?
        `),
        getFalseBeliefsInSegment: db.prepare(`
            SELECT ee.edge_id, ee.holder_key, ee.holder_raw,
                   ee.acquired_mes_id, ee.acquired_swipe_id,
                   e.branch_id AS e_branch, e.source_mes_id AS e_mes,
                   e.source_swipe_id AS e_swipe, e.valid_until_tick AS e_until
                   ${this._hasEdgePinnedCol ? ', e.is_pinned AS e_is_pinned' : ', 0 AS e_is_pinned'}
            FROM edge_epistemics ee
            JOIN edges e ON e.edge_id = ee.edge_id
            WHERE ee.branch_id = ?
              AND ee.epistemic_state = 'false_belief'
              AND ee.acquired_mes_id <= ?
            ORDER BY ee.acquired_mes_id DESC
        `),
        getExpiredInSegment: db.prepare(`
            SELECT edge_id, source_mes_id, source_swipe_id
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ?
              AND valid_until_tick IS NOT NULL
              AND valid_until_tick <= ?
              AND source_mes_id <= ?
        `),
        getConsolidatedInSegment: db.prepare(`
            SELECT source_mes_id, source_swipe_id
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ?
              AND consolidated_at IS NOT NULL
              AND source_mes_id <= ?
        `),
        getAllOpenThreadsMetaInSegment: db.prepare(`
            SELECT edge_id, source_mes_id, source_swipe_id, valid_until_tick, arc_id, visibility, thread_status, edge_kind
                   ${this._hasEdgePinnedCol ? ', is_pinned' : ', 0 AS is_pinned'}
            FROM edges
            WHERE branch_id = ?
              AND source_mes_id <= ?
              AND (thread_status IN ('open', 'progressed')
                   OR (edge_kind = 'plot_thread' AND thread_status NOT IN ('resolved', 'abandoned')))
            ORDER BY source_mes_id DESC
        `),
        // Global stats queries
        countBranches: db.prepare(`SELECT COUNT(*) AS cnt FROM branches`),
        countTotalEdges: db.prepare(`SELECT COUNT(*) AS cnt FROM edges`),
        countConsolidatedEdges: db.prepare(`SELECT COUNT(*) AS cnt FROM edges WHERE consolidated_at IS NOT NULL`),
        countEpistemicRows: db.prepare(`SELECT COUNT(*) AS cnt FROM edge_epistemics`),
        countDistinctSupersededEdges: db.prepare(`SELECT COUNT(DISTINCT superseded_edge_id) AS cnt FROM edge_supersessions`),
        countGlobalOpenThreads: db.prepare(`
            SELECT COUNT(*) AS cnt FROM edges e
            WHERE (
                COALESCE(
                    (SELECT ev.thread_status FROM edge_thread_events ev
                     WHERE ev.target_edge_id = e.edge_id AND ev.branch_id = e.branch_id
                     ORDER BY ev.source_mes_id DESC, ev.created_at DESC, ev.rowid DESC
                     LIMIT 1),
                    e.thread_status
                ) IN ('open', 'progressed')
                OR (e.edge_kind = 'plot_thread' AND COALESCE(
                    (SELECT ev.thread_status FROM edge_thread_events ev
                     WHERE ev.target_edge_id = e.edge_id AND ev.branch_id = e.branch_id
                     ORDER BY ev.source_mes_id DESC, ev.created_at DESC, ev.rowid DESC
                     LIMIT 1),
                    e.thread_status
                ) NOT IN ('resolved', 'abandoned'))
            )
              AND NOT EXISTS (SELECT 1 FROM edge_supersessions s WHERE s.superseded_edge_id = e.edge_id)
        `),
    };

    if (this._hasEdgeEmbeddingsTable) {
        readStmts.hasEdgeEmbeddingForModel = db.prepare(
            `SELECT dim FROM edge_embeddings WHERE model_id = ? LIMIT 1`,
        );
        readStmts.hasEdgeEmbeddingForModelDim = db.prepare(
            `SELECT 1 FROM edge_embeddings WHERE model_id = ? AND dim = ? LIMIT 1`,
        );
        readStmts.getEdgeEmbeddingsByModelDim = db.prepare(
            `SELECT ee.edge_id, ee.embedding_i8, e.branch_id, e.source_mes_id, e.source_swipe_id, e.valid_until_tick`
            + `${this._hasEdgePinnedCol ? ', e.is_pinned' : ', 0 AS is_pinned'} `
            + `FROM edge_embeddings ee JOIN edges e ON e.edge_id = ee.edge_id `
            + `WHERE ee.model_id = ? AND ee.dim = ?`,
        );
        readStmts.getUnembeddedEdgesByModel = db.prepare(
            `SELECT e.edge_id, e.subject_raw, e.fact_text, e.source_mes_id, e.valid_from_tick `
            + `FROM edges e LEFT JOIN edge_embeddings ee ON ee.edge_id = e.edge_id `
            + `WHERE ee.edge_id IS NULL OR ee.model_id != ? `
            + `ORDER BY e.valid_from_tick DESC, e.source_mes_id DESC, e.edge_id ASC `
            + `LIMIT ?`,
        );
        readStmts.getUnembeddedEdgesByModelDim = db.prepare(
            `SELECT e.edge_id, e.subject_raw, e.fact_text, e.source_mes_id, e.valid_from_tick `
            + `FROM edges e LEFT JOIN edge_embeddings ee ON ee.edge_id = e.edge_id `
            + `WHERE ee.edge_id IS NULL OR ee.model_id != ? OR ee.dim != ? `
            + `ORDER BY e.valid_from_tick DESC, e.source_mes_id DESC, e.edge_id ASC `
            + `LIMIT ?`,
        );
    }

    if (this.readOnly) {
        this._stmts = readStmts;
        return;
    }

    const writeStmts = {
        insertBranch: db.prepare(`
            INSERT INTO branches(
                branch_id, main_chat, chat_name, parent_branch_id,
                fork_mes_id, head_mes_id, current_tick, created_at, updated_at,
                chat_id, scope_key, lineage_detached
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        updateBranch: db.prepare(`
            UPDATE branches
            SET main_chat = ?,
                chat_name = ?,
                parent_branch_id = ?,
                fork_mes_id = ?,
                head_mes_id = ?,
                current_tick = ?,
                updated_at = ?,
                chat_id = ?,
                scope_key = ?,
                lineage_detached = ?
            WHERE branch_id = ?
        `),
        reparentBranch: db.prepare(`
            UPDATE branches
            SET parent_branch_id = ?,
                fork_mes_id = ?,
                lineage_detached = ?,
                updated_at = ?
            WHERE branch_id = ?
        `),
        ensureBranchIgnore: db.prepare(`
            INSERT OR IGNORE INTO branches(
                branch_id, main_chat, chat_name, parent_branch_id,
                fork_mes_id, head_mes_id, current_tick, created_at, updated_at,
                chat_id, scope_key, lineage_detached
            ) VALUES (?, '', '', NULL, NULL, ?, ?, ?, ?, '', '', 0)
        `),
        advanceBranchHeadAndTick: db.prepare(`
            UPDATE branches
            SET head_mes_id = MAX(head_mes_id, ?),
                current_tick = MAX(current_tick, ?),
                updated_at = ?
            WHERE branch_id = ?
        `),
        touchBranchUpdatedAt: db.prepare(`UPDATE branches SET updated_at = ? WHERE branch_id = ?`),
        updateBranchHeadTickFork: db.prepare(`
            UPDATE branches
            SET head_mes_id = ?,
                current_tick = ?,
                fork_mes_id = ?,
                updated_at = ?
            WHERE branch_id = ?
        `),
        upsertSwipe: db.prepare(`
            INSERT INTO active_swipes(branch_id, mes_id, active_swipe_id, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(branch_id, mes_id) DO UPDATE SET
                active_swipe_id = excluded.active_swipe_id,
                updated_at = excluded.updated_at
        `),
        insertSwipeIgnore: db.prepare(`
            INSERT OR IGNORE INTO active_swipes(branch_id, mes_id, active_swipe_id, updated_at)
            VALUES (?, ?, ?, ?)
        `),
        upsertBranchMessage: db.prepare(`
            INSERT INTO branch_messages(branch_id, mes_id, message_hash, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(branch_id, mes_id) DO UPDATE SET
                message_hash = excluded.message_hash,
                updated_at = excluded.updated_at
            WHERE branch_messages.message_hash != excluded.message_hash
        `),
        deleteBranchMessageAt: db.prepare(`
            DELETE FROM branch_messages WHERE branch_id = ? AND mes_id = ?
        `),
        insertBranchMessageIgnore: db.prepare(`
            INSERT OR IGNORE INTO branch_messages(branch_id, mes_id, message_hash, updated_at)
            VALUES (?, ?, ?, ?)
        `),
        upsertExtractionLog: db.prepare(`
            INSERT INTO extraction_log(
                branch_id, mes_id, swipe_id, content_sha256,
                extracted_edge_count, superseded_count, time_epoch, story_day, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(branch_id, mes_id, swipe_id) DO UPDATE SET
                content_sha256 = excluded.content_sha256,
                extracted_edge_count = excluded.extracted_edge_count,
                superseded_count = excluded.superseded_count,
                time_epoch = excluded.time_epoch,
                story_day = excluded.story_day,
                status = excluded.status,
                created_at = excluded.created_at
        `),
        insertExtractionLogIgnore: db.prepare(`
            INSERT OR IGNORE INTO extraction_log(
                branch_id, mes_id, swipe_id, content_sha256,
                extracted_edge_count, superseded_count, time_epoch, story_day, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        insertEdge: db.prepare(`
            INSERT INTO edges(
                edge_id, branch_id, source_mes_id, source_swipe_id,
                subject_key, subject_raw, predicate, object_key, object_raw,
                fact_text, edge_kind, valid_from_tick, valid_until_tick,
                story_time_label, event_time_label, time_epoch, story_day, event_day,
                arc_id, caused_by_edge_id, thread_status,
                base_salience, decay_rate, last_recalled_tick, recall_count,
                visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                confidence, origin, is_pinned, created_at
            ) VALUES (
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, NULL, '',
                ?, ?, ?, ?
            )
        `),
        insertEdgeFull: db.prepare(`
            INSERT INTO edges(
                edge_id, branch_id, source_mes_id, source_swipe_id,
                subject_key, subject_raw, predicate, object_key, object_raw,
                fact_text, edge_kind, valid_from_tick, valid_until_tick,
                story_time_label, event_time_label, time_epoch, story_day, event_day,
                arc_id, caused_by_edge_id, thread_status,
                base_salience, decay_rate, last_recalled_tick, recall_count,
                visibility, scene_location_key, consolidated_at, consolidated_page_rel,
                confidence, origin, is_pinned, created_at
            ) VALUES (
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?, ?, ?
            )
        `),
        updateEdgeEditableById: db.prepare(`
            UPDATE edges
            SET subject_key = ?,
                subject_raw = ?,
                fact_text = ?,
                edge_kind = ?,
                thread_status = ?,
                visibility = ?,
                story_time_label = ?,
                source_mes_id = ?,
                source_swipe_id = ?,
                valid_from_tick = ?,
                origin = ?,
                is_pinned = ?,
                confidence = ?
            WHERE edge_id = ? AND branch_id = ?
        `),
        deleteEdgeByIdOnBranch: db.prepare(`DELETE FROM edges WHERE edge_id = ? AND branch_id = ?`),
        deleteThreadEventsForTargetOnBranch: db.prepare(`
            DELETE FROM edge_thread_events WHERE target_edge_id = ? AND branch_id = ?
        `),
        getEpistemicsForEdgeOnBranch: db.prepare(`
            SELECT * FROM edge_epistemics WHERE edge_id = ? AND branch_id = ? ORDER BY acquired_mes_id ASC, rowid ASC
        `),
        deleteEpistemicsForEdgeOnBranch: db.prepare(`
            DELETE FROM edge_epistemics WHERE edge_id = ? AND branch_id = ?
        `),
        deleteEpistemicExact: db.prepare(`
            DELETE FROM edge_epistemics
            WHERE edge_id = ? AND branch_id = ? AND holder_key = ?
              AND acquired_mes_id = ? AND acquired_swipe_id = ?
        `),
        deleteSupersessionsForTargetOnBranch: db.prepare(`
            DELETE FROM edge_supersessions WHERE superseded_edge_id = ? AND branch_id = ?
        `),
        clearEdgeValidUntil: db.prepare(`
            UPDATE edges SET valid_until_tick = NULL WHERE edge_id = ? AND branch_id = ? AND valid_until_tick IS NOT NULL
        `),
        setEdgeCausedBy: db.prepare(`UPDATE edges SET caused_by_edge_id = ? WHERE edge_id = ?`),
        findMatchingSupersession: db.prepare(`
            SELECT supersession_id
            FROM edge_supersessions
            WHERE branch_id = ?
              AND superseded_edge_id = ?
              AND superseding_edge_id IS ?
              AND source_mes_id = ?
              AND source_swipe_id = ?
              AND reason = ?
            LIMIT 1
        `),
        insertSupersession: db.prepare(`
            INSERT INTO edge_supersessions(
                supersession_id, superseded_edge_id, superseding_edge_id,
                branch_id, source_mes_id, source_swipe_id,
                superseded_at_tick, reason, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        upsertEpistemic: db.prepare(`
            INSERT INTO edge_epistemics(
                edge_id, holder_key, holder_raw, epistemic_state,
                source_entity_key, source_entity_raw, believed_fact_text,
                acquired_mes_id, acquired_swipe_id, acquired_tick, branch_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(edge_id, holder_key, branch_id, acquired_mes_id, acquired_swipe_id) DO UPDATE SET
                holder_raw = excluded.holder_raw,
                epistemic_state = excluded.epistemic_state,
                source_entity_key = excluded.source_entity_key,
                source_entity_raw = excluded.source_entity_raw,
                believed_fact_text = excluded.believed_fact_text,
                acquired_tick = excluded.acquired_tick
        `),
        insertEpistemicIgnore: db.prepare(`
            INSERT OR IGNORE INTO edge_epistemics(
                edge_id, holder_key, holder_raw, epistemic_state,
                source_entity_key, source_entity_raw, believed_fact_text,
                acquired_mes_id, acquired_swipe_id, acquired_tick, branch_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        insertThreadEvent: db.prepare(`
            INSERT INTO edge_thread_events(
                event_id, target_edge_id, branch_id,
                source_mes_id, source_swipe_id,
                thread_status, caused_by_edge_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `),
        markConsolidated: db.prepare(`
            UPDATE edges
            SET consolidated_at = ?, consolidated_page_rel = ?
            WHERE edge_id = ?
        `),
        bumpRecall: db.prepare(`
            UPDATE edges
            SET recall_count = recall_count + 1,
                last_recalled_tick = MAX(last_recalled_tick, ?)
            WHERE edge_id = ?
        `),
        // Prune helpers (all 7 mes-indexed tables; exempt is_pinned=1 edges and their (0,0) epistemics)
        pruneEpistemicsBeyond: db.prepare(`
            DELETE FROM edge_epistemics
            WHERE branch_id = ? AND acquired_mes_id > ?
              AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
        `),
        pruneSupersessionsBeyond: db.prepare(`DELETE FROM edge_supersessions WHERE branch_id = ? AND source_mes_id > ?`),
        pruneThreadEventsBeyond: db.prepare(`DELETE FROM edge_thread_events WHERE branch_id = ? AND source_mes_id > ?`),
        pruneEdgesBeyond: db.prepare(`DELETE FROM edges WHERE branch_id = ? AND source_mes_id > ? AND is_pinned = 0`),
        pruneSwipesBeyond: db.prepare(`DELETE FROM active_swipes WHERE branch_id = ? AND mes_id > ?`),
        pruneExtractionLogBeyond: db.prepare(`DELETE FROM extraction_log WHERE branch_id = ? AND mes_id > ?`),
        pruneBranchMessagesBeyond: db.prepare(`DELETE FROM branch_messages WHERE branch_id = ? AND mes_id > ?`),
        // Range delete helpers for mid-chat splice (all 7 mes-indexed tables; exempt is_pinned=1 edges & (0,0) epistemics)
        deleteEpistemicsRange: db.prepare(`
            DELETE FROM edge_epistemics
            WHERE branch_id = ? AND acquired_mes_id BETWEEN ? AND ?
              AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
        `),
        deleteSupersessionsRange: db.prepare(`DELETE FROM edge_supersessions WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?`),
        deleteThreadEventsRange: db.prepare(`DELETE FROM edge_thread_events WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?`),
        deleteEdgesRange: db.prepare(`DELETE FROM edges WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ? AND is_pinned = 0`),
        deleteSwipesRange: db.prepare(`DELETE FROM active_swipes WHERE branch_id = ? AND mes_id BETWEEN ? AND ?`),
        deleteExtractionLogRange: db.prepare(`DELETE FROM extraction_log WHERE branch_id = ? AND mes_id BETWEEN ? AND ?`),
        deleteBranchMessagesRange: db.prepare(`DELETE FROM branch_messages WHERE branch_id = ? AND mes_id BETWEEN ? AND ?`),
        // Extracted-only range cleanup (ambiguous duplicate-hash slots; preserves manual/edited edges, epistemics & manual supersessions)
        deleteExtractedEpistemicsRange: db.prepare(`
            DELETE FROM edge_epistemics
            WHERE branch_id = ? AND acquired_mes_id BETWEEN ? AND ?
              AND edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
        `),
        deleteExtractedSupersessionsRange: db.prepare(`
            DELETE FROM edge_supersessions
            WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?
              AND reason != 'manual'
        `),
        deleteExtractedThreadEventsRange: db.prepare(`
            DELETE FROM edge_thread_events
            WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?
              AND target_edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
        `),
        deleteExtractedEdgesRange: db.prepare(`
            DELETE FROM edges
            WHERE branch_id = ? AND source_mes_id BETWEEN ? AND ?
              AND origin = 'extracted'
        `),
        // Turn+swipe delete helpers (deleteSwipe — exempt is_pinned=1 edges & (0,0) epistemics)
        deleteEpistemicsAtTurnSwipe: db.prepare(`
            DELETE FROM edge_epistemics
            WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?
              AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
        `),
        deleteSupersessionsAtTurnSwipe: db.prepare(`DELETE FROM edge_supersessions WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`),
        deleteThreadEventsAtTurnSwipe: db.prepare(`DELETE FROM edge_thread_events WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?`),
        deleteEdgesAtTurnSwipe: db.prepare(`DELETE FROM edges WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ? AND is_pinned = 0`),
        deleteExtractionLogAtTurnSwipe: db.prepare(`DELETE FROM extraction_log WHERE branch_id = ? AND mes_id = ? AND swipe_id = ?`),
        // Extracted-only turn+swipe delete helpers (C5 atomic replacement on MESSAGE_EDITED/re-extract; preserves manual/edited edges & manual supersessions)
        deleteExtractedEpistemicsAtTurnSwipe: db.prepare(`
            DELETE FROM edge_epistemics
            WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id = ?
              AND edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
        `),
        deleteExtractedSupersessionsAtTurnSwipe: db.prepare(`
            DELETE FROM edge_supersessions
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
              AND reason != 'manual'
        `),
        deleteExtractedThreadEventsAtTurnSwipe: db.prepare(`
            DELETE FROM edge_thread_events
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
              AND target_edge_id IN (SELECT edge_id FROM edges WHERE origin = 'extracted')
        `),
        deleteExtractedEdgesAtTurnSwipe: db.prepare(`
            DELETE FROM edges
            WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id = ?
              AND origin = 'extracted'
        `),
        // Two-pass bijective mes_id down-shift helpers (all 7 mes-indexed tables; exempt is_pinned=1 & (0,0) epistemics)
        shiftEdgesMesPass1: db.prepare(`UPDATE edges SET source_mes_id = -(source_mes_id + 1) WHERE branch_id = ? AND source_mes_id >= ? AND is_pinned = 0`),
        shiftEdgesMesPass2: db.prepare(`UPDATE edges SET source_mes_id = (-source_mes_id - 1) - ? WHERE branch_id = ? AND source_mes_id < 0`),
        shiftSupersessionsMesPass1: db.prepare(`UPDATE edge_supersessions SET source_mes_id = -(source_mes_id + 1) WHERE branch_id = ? AND source_mes_id >= ?`),
        shiftSupersessionsMesPass2: db.prepare(`UPDATE edge_supersessions SET source_mes_id = (-source_mes_id - 1) - ? WHERE branch_id = ? AND source_mes_id < 0`),
        shiftEpistemicsMesPass1: db.prepare(`
            UPDATE edge_epistemics SET acquired_mes_id = -(acquired_mes_id + 1)
            WHERE branch_id = ? AND acquired_mes_id >= ?
              AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
        `),
        shiftEpistemicsMesPass2: db.prepare(`UPDATE edge_epistemics SET acquired_mes_id = (-acquired_mes_id - 1) - ? WHERE branch_id = ? AND acquired_mes_id < 0`),
        shiftThreadEventsMesPass1: db.prepare(`UPDATE edge_thread_events SET source_mes_id = -(source_mes_id + 1) WHERE branch_id = ? AND source_mes_id >= ?`),
        shiftThreadEventsMesPass2: db.prepare(`UPDATE edge_thread_events SET source_mes_id = (-source_mes_id - 1) - ? WHERE branch_id = ? AND source_mes_id < 0`),
        shiftSwipesMesPass1: db.prepare(`UPDATE active_swipes SET mes_id = -(mes_id + 1) WHERE branch_id = ? AND mes_id >= ?`),
        shiftSwipesMesPass2: db.prepare(`UPDATE active_swipes SET mes_id = (-mes_id - 1) - ? WHERE branch_id = ? AND mes_id < 0`),
        shiftExtractionLogMesPass1: db.prepare(`UPDATE extraction_log SET mes_id = -(mes_id + 1) WHERE branch_id = ? AND mes_id >= ?`),
        shiftExtractionLogMesPass2: db.prepare(`UPDATE extraction_log SET mes_id = (-mes_id - 1) - ? WHERE branch_id = ? AND mes_id < 0`),
        shiftBranchMessagesMesPass1: db.prepare(`UPDATE branch_messages SET mes_id = -(mes_id + 1) WHERE branch_id = ? AND mes_id >= ?`),
        shiftBranchMessagesMesPass2: db.prepare(`UPDATE branch_messages SET mes_id = (-mes_id - 1) - ? WHERE branch_id = ? AND mes_id < 0`),
        // Arbitrary monotonic two-pass mes_id remapping helpers (H4 LCS/anchor alignment; exempt is_pinned=1 & (0,0) epistemics)
        remapEdgesMesAtPass1: db.prepare(`UPDATE edges SET source_mes_id = ? WHERE branch_id = ? AND source_mes_id = ? AND is_pinned = 0`),
        remapEdgesMesDecodePass2: db.prepare(`UPDATE edges SET source_mes_id = (-source_mes_id - 1) WHERE branch_id = ? AND source_mes_id < 0`),
        remapSupersessionsMesAtPass1: db.prepare(`UPDATE edge_supersessions SET source_mes_id = ? WHERE branch_id = ? AND source_mes_id = ?`),
        remapSupersessionsMesDecodePass2: db.prepare(`UPDATE edge_supersessions SET source_mes_id = (-source_mes_id - 1) WHERE branch_id = ? AND source_mes_id < 0`),
        remapEpistemicsMesAtPass1: db.prepare(`
            UPDATE edge_epistemics SET acquired_mes_id = ?
            WHERE branch_id = ? AND acquired_mes_id = ?
              AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
        `),
        remapEpistemicsMesDecodePass2: db.prepare(`UPDATE edge_epistemics SET acquired_mes_id = (-acquired_mes_id - 1) WHERE branch_id = ? AND acquired_mes_id < 0`),
        remapThreadEventsMesAtPass1: db.prepare(`UPDATE edge_thread_events SET source_mes_id = ? WHERE branch_id = ? AND source_mes_id = ?`),
        remapThreadEventsMesDecodePass2: db.prepare(`UPDATE edge_thread_events SET source_mes_id = (-source_mes_id - 1) WHERE branch_id = ? AND source_mes_id < 0`),
        remapSwipesMesAtPass1: db.prepare(`UPDATE active_swipes SET mes_id = ? WHERE branch_id = ? AND mes_id = ?`),
        remapSwipesMesDecodePass2: db.prepare(`UPDATE active_swipes SET mes_id = (-mes_id - 1) WHERE branch_id = ? AND mes_id < 0`),
        remapExtractionLogMesAtPass1: db.prepare(`UPDATE extraction_log SET mes_id = ? WHERE branch_id = ? AND mes_id = ?`),
        remapExtractionLogMesDecodePass2: db.prepare(`UPDATE extraction_log SET mes_id = (-mes_id - 1) WHERE branch_id = ? AND mes_id < 0`),
        remapBranchMessagesMesAtPass1: db.prepare(`UPDATE branch_messages SET mes_id = ? WHERE branch_id = ? AND mes_id = ?`),
        remapBranchMessagesMesDecodePass2: db.prepare(`UPDATE branch_messages SET mes_id = (-mes_id - 1) WHERE branch_id = ? AND mes_id < 0`),
        // Two-pass bijective swipe_id down-shift helpers (all 5 swipe-indexed tables; exempt is_pinned=1 & (0,0) epistemics)
        shiftEdgesSwipePass1: db.prepare(`UPDATE edges SET source_swipe_id = -(source_swipe_id + 1) WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id > ? AND is_pinned = 0`),
        shiftEdgesSwipePass2: db.prepare(`UPDATE edges SET source_swipe_id = (-source_swipe_id - 1) - 1 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id < 0`),
        shiftSupersessionsSwipePass1: db.prepare(`UPDATE edge_supersessions SET source_swipe_id = -(source_swipe_id + 1) WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id > ?`),
        shiftSupersessionsSwipePass2: db.prepare(`UPDATE edge_supersessions SET source_swipe_id = (-source_swipe_id - 1) - 1 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id < 0`),
        shiftEpistemicsSwipePass1: db.prepare(`
            UPDATE edge_epistemics SET acquired_swipe_id = -(acquired_swipe_id + 1)
            WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id > ?
              AND NOT (acquired_mes_id = 0 AND acquired_swipe_id = 0 AND edge_id IN (SELECT edge_id FROM edges WHERE is_pinned = 1))
        `),
        shiftEpistemicsSwipePass2: db.prepare(`UPDATE edge_epistemics SET acquired_swipe_id = (-acquired_swipe_id - 1) - 1 WHERE branch_id = ? AND acquired_mes_id = ? AND acquired_swipe_id < 0`),
        shiftThreadEventsSwipePass1: db.prepare(`UPDATE edge_thread_events SET source_swipe_id = -(source_swipe_id + 1) WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id > ?`),
        shiftThreadEventsSwipePass2: db.prepare(`UPDATE edge_thread_events SET source_swipe_id = (-source_swipe_id - 1) - 1 WHERE branch_id = ? AND source_mes_id = ? AND source_swipe_id < 0`),
        shiftExtractionLogSwipePass1: db.prepare(`UPDATE extraction_log SET swipe_id = -(swipe_id + 1) WHERE branch_id = ? AND mes_id = ? AND swipe_id > ?`),
        shiftExtractionLogSwipePass2: db.prepare(`UPDATE extraction_log SET swipe_id = (-swipe_id - 1) - 1 WHERE branch_id = ? AND mes_id = ? AND swipe_id < 0`),
        // CoW reference remapping helpers (per branch)
        remapEdgeCausedByOnBranch: db.prepare(`UPDATE edges SET caused_by_edge_id = ? WHERE branch_id = ? AND caused_by_edge_id = ?`),
        remapSupersededOnBranch: db.prepare(`UPDATE edge_supersessions SET superseded_edge_id = ? WHERE branch_id = ? AND superseded_edge_id = ?`),
        remapSupersedingOnBranch: db.prepare(`UPDATE edge_supersessions SET superseding_edge_id = ? WHERE branch_id = ? AND superseding_edge_id = ?`),
        remapThreadTargetOnBranch: db.prepare(`UPDATE edge_thread_events SET target_edge_id = ? WHERE branch_id = ? AND target_edge_id = ?`),
        remapThreadCauseOnBranch: db.prepare(`UPDATE edge_thread_events SET caused_by_edge_id = ? WHERE branch_id = ? AND caused_by_edge_id = ?`),
        remapEpistemicEdgeOnBranch: db.prepare(`UPDATE OR REPLACE edge_epistemics SET edge_id = ? WHERE branch_id = ? AND edge_id = ?`),
    };

    if (this._hasEdgeEmbeddingsTable) {
        writeStmts.upsertEdgeEmbeddingIfExists = db.prepare(
            `INSERT OR REPLACE INTO edge_embeddings(edge_id, model_id, dim, embedding_i8) `
            + `SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM edges WHERE edge_id = ?)`,
        );
        writeStmts.deleteEdgeEmbeddingById = db.prepare(
            `DELETE FROM edge_embeddings WHERE edge_id = ?`,
        );
        writeStmts.copyEdgeEmbeddingToCow = db.prepare(
            `INSERT OR IGNORE INTO edge_embeddings(edge_id, model_id, dim, embedding_i8) `
            + `SELECT ?, model_id, dim, embedding_i8 FROM edge_embeddings WHERE edge_id = ?`,
        );
    }

    this._stmts = { ...readStmts, ...writeStmts };
}

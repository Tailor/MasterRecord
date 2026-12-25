// Ported from Entity Framework Core (dotnet/efcore, MIT) —
// Extensions/RelationalDatabaseFacadeExtensions.cs and Infrastructure/DatabaseFacade.cs.
// See THIRD-PARTY-NOTICES.md.

import { existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createDatabaseCreator } from './RelationalDatabaseCreator.js';
import { createHistoryRepository } from './HistoryRepository.js';
import Migrator from './Migrator.js';
import HistoryRow from './HistoryRow.js';
import { expressionsOf } from './indexKeys.js';
import { quoteName } from '../QueryLanguage/aliasSql.js';

const require = createRequire(import.meta.url);
let PRODUCT_VERSION = null;
try { PRODUCT_VERSION = require('../package.json').version; } catch (_) { PRODUCT_VERSION = null; }

/** One listIndexes row, fields in a fixed order. */
function indexRow(i) {
    return {
        name: String(i.name), table: String(i.table), unique: !!i.unique, columns: i.columns,
        keys: i.keys, partial: i.predicate != null, predicate: i.predicate ?? null,
        valid: i.valid !== false, ready: i.ready !== false, origin: i.origin,
    };
}

/** The WHERE text of a SQLite CREATE INDEX statement, as written. */
function sqlitePredicate(sql) {
    if (!sql) return null;
    // CREATE [UNIQUE] INDEX name ON table (cols...) WHERE predicate: the first ")" followed by WHERE closes the column list.
    const m = /\)\s*WHERE\s+([\s\S]+)$/i.exec(sql);
    return m ? m[1].trim() : null;
}

/**
 * A column default as text: quotes, PostgreSQL casts and wrapping parentheses
 * taken off a literal; NULL as null; an expression left as written.
 */
function normalizeDefault(raw, db) {
    if (raw === null || raw === undefined) return null;
    let t = String(raw).trim();
    const balanced = (x) => {
        let depth = 0;
        for (let i = 0; i < x.length; i++) {
            if (x[i] === '(') depth++;
            else if (x[i] === ')') { depth--; if (depth === 0 && i < x.length - 1) return false; }
        }
        return depth === 0;
    };
    for (let guard = 0; guard < 8; guard++) {
        const before = t;
        if (db === 'postgres') t = t.replace(/::(?:"[^"]+"|[A-Za-z_][\w ]*?)(?:\[\])?$/, '').trim();
        if (t.startsWith('(') && t.endsWith(')') && balanced(t)) t = t.slice(1, -1).trim();
        if (t === before) break;
    }
    if (/^NULL$/i.test(t)) return null;
    const quoted = /^'((?:[^']|'')*)'$/.exec(t);
    if (quoted) return quoted[1].replace(/''/g, "'");
    return t;
}

/**
 * Database-level operations for a context — EF's `context.Database`.
 *
 *   await ctx.database.ensureCreated();          // EF EnsureCreated()
 *   await ctx.database.ensureDeleted();          // EF EnsureDeleted()
 *   await ctx.database.canConnect();             // EF CanConnect()
 *   await ctx.database.getAppliedMigrations();   // EF GetAppliedMigrations()
 *   ctx.database.generateCreateScript();         // EF GenerateCreateScript()
 */
class DatabaseFacade {
    constructor(context) {
        this.context = context;
    }

    /** EF: IRelationalDatabaseCreator. */
    get databaseCreator() {
        if (!this._databaseCreator) {
            this._databaseCreator = createDatabaseCreator(this.context);
        }
        return this._databaseCreator;
    }

    /** EF: IHistoryRepository. */
    get historyRepository() {
        if (!this._historyRepository) {
            this._historyRepository = createHistoryRepository(this.context, {
                databaseCreator: this.databaseCreator,
                productVersion: PRODUCT_VERSION,
            });
        }
        return this._historyRepository;
    }

    /**
     * Ensure the database exists and, when it holds no tables, create every table
     * in the model. Returns true when anything was created (EF: EnsureCreated).
     *
     * This does NOT use migrations and never alters an existing table. Use it for
     * tests, prototypes and throwaway databases; use migrations for a database
     * whose schema has to evolve.
     */
    async ensureCreated() {
        await this._ready();
        return this.databaseCreator.ensureCreated();
    }

    /** Drop the database when it exists; true when it was dropped (EF: EnsureDeleted). */
    async ensureDeleted() {
        await this._ready();
        return this.databaseCreator.ensureDeleted();
    }

    /** Does the database contain any tables? (EF: IRelationalDatabaseCreator.HasTables) */
    async hasTables() {
        await this._ready();
        return this.databaseCreator.hasTables();
    }

    /**
     * Is there a database of this name on the server, or this file? (EF: IRelationalDatabaseCreator.Exists, 1.62.0)
     * Throws when the server cannot be asked; canConnect() says false then.
     */
    async databaseExists() {
        await this._ready();
        return this.databaseCreator.exists();
    }

    /** Is the database reachable? (EF: CanConnect) */
    async canConnect() {
        await this._ready();
        return this.databaseCreator.canConnect();
    }

    /** The DDL that ensureCreated() would run (EF: GenerateCreateScript). */
    async generateCreateScript() {
        await this._ready();
        return this.databaseCreator.generateCreateScript();
    }

    /**
     * EF's Migrator — the planner behind getMigrations/getPendingMigrations.
     * `migrationsPath` defaults to the working directory; pass one when the app
     * runs from somewhere other than the project root.
     */
    migrator(options = {}) {
        return new Migrator({ historyRepository: this.historyRepository, ...options });
    }

    /** Every migration on disk, oldest first (EF: GetMigrations). */
    getMigrations(options = {}) {
        return this.migrator(options).getMigrations();
    }

    /**
     * Migrations on disk that the database has NOT recorded as applied
     * (EF: GetPendingMigrations). A useful startup/health check: a non-empty
     * result means the schema is behind the code.
     */
    async getPendingMigrations(options = {}) {
        await this._ready();
        return this.migrator(options).getPendingMigrations();
    }

    /**
     * Apply pending migrations to the database (EF: `context.Database.Migrate()`).
     *
     *   await ctx.database.migrate();      // apply everything pending
     *   await ctx.database.migrate('0');   // revert everything
     *
     * The snapshot and migration files are discovered from the working directory;
     * pass `{ snapshot, files }` when the app runs from somewhere else. This is the
     * same Migrator the `masterrecord update-database` CLI runs.
     */
    async migrate(targetMigration = null, options = {}) {
        const migrator = await this._buildMigrator(options);
        return migrator.migrate(targetMigration);
    }

    /**
     * The SQL for pending migrations, without applying it
     * (EF: Migrator.GenerateScript). `idempotent` guards each migration so the
     * script is safe to run against any database.
     */
    async generateMigrationScript(options = {}) {
        const migrator = await this._buildMigrator(options);
        const applied = await this.getAppliedMigrations();
        return migrator.generateScript(options.from ?? null, options.to ?? null, {
            idempotent: !!options.idempotent,
            appliedMigrations: options.from === undefined ? applied : null,
        });
    }

    /**
     * Does the model have changes no migration captures yet?
     * (EF: Database.HasPendingModelChanges)
     */
    async hasPendingModelChanges(options = {}) {
        const migrator = await this._buildMigrator(options);
        return migrator.hasPendingModelChanges();
    }

    /** Build a Migrator, discovering the snapshot and migration files when not given. */
    async _buildMigrator(options = {}) {
        await this._ready();
        const { default: MigrationsAssembly } = await import('./MigrationsAssembly.js');
        const resolved = { ...options };

        if (!resolved.snapshot) {
            const fs = await import('node:fs');
            const path = await import('node:path');
            const { globSync } = await import('glob');
            const cwd = options.migrationsPath || process.cwd();
            const name = String(this.context.constructor?.name || '').toLowerCase();
            const hits = globSync(`**/*${name}_contextSnapShot.json`, {
                cwd, dot: true, windowsPathsNoEscape: true, nocase: true, ignore: ['**/node_modules/**'],
            });
            if (!hits.length) {
                throw new Error(
                    `masterrecord: could not find '${name}_contextSnapShot.json' under '${cwd}'. `
                    + `Run 'masterrecord enable-migrations ${name}' first, or pass { snapshot, files } to migrate().`);
            }
            const snapshotFile = path.resolve(cwd, hits[0]);
            resolved.snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
            if (!resolved.files) {
                const dir = path.dirname(snapshotFile);
                resolved.files = globSync('**/*_migration.js', { cwd: dir, dot: true, windowsPathsNoEscape: true })
                    .map(f => path.resolve(dir, f));
            }
        }

        return new Migrator({
            context: this.context,
            contextCtor: this.context.constructor,
            snapshot: resolved.snapshot,
            migrationsAssembly: resolved.migrationsAssembly || new MigrationsAssembly({ files: resolved.files, migrationsPath: resolved.migrationsPath }),
            historyRepository: this.historyRepository,
            databaseCreator: this.databaseCreator,
            logger: resolved.logger,
        });
    }

    // ---- Schema inspection (EF: IRelationalDatabaseCreator / DatabaseModel) ----

    __dbType() {
        const c = this.context;
        return c.isPostgres ? 'postgres' : c.isMySQL ? 'mysql' : c.isSQLite ? 'sqlite' : 'unknown';
    }

    async __rows(sql, params = []) {
        const engine = this.context._SQLEngine;
        if (typeof engine.selectRows === 'function') return engine.selectRows(sql, params);
        throw new Error('masterrecord: this engine cannot run schema reads.');
    }

    /** The tables of the current schema, sorted: ['Card', 'Order', ...]. Base tables only: no views. */
    async listTables() {
        await this._ready();
        const db = this.__dbType();
        let rows;
        if (db === 'postgres') rows = await this.__rows("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ANY(current_schemas(false)) AND table_type = 'BASE TABLE'");
        else if (db === 'mysql') rows = await this.__rows("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'");
        else rows = await this.__rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
        return rows.map(r => String(r.name ?? r.NAME)).sort();
    }

    /**
     * Every table and view of the current schema, sorted by name (1.43.0):
     * [{ name, kind }], kind one of 'table', 'view', 'materialized view'
     * (PostgreSQL) and 'foreign table' (PostgreSQL). A partitioned PostgreSQL
     * table is a 'table'. SQLite's own sqlite_* tables are left out.
     */
    async listRelations() {
        await this._ready();
        const db = this.__dbType();
        let rows;
        if (db === 'postgres') {
            rows = await this.__rows(
                "SELECT c.relname::text AS name, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' "
                + "WHEN 'f' THEN 'foreign table' ELSE 'table' END AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                + "WHERE n.nspname = ANY(current_schemas(false)) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')");
        } else if (db === 'mysql') {
            rows = await this.__rows("SELECT table_name AS name, CASE WHEN table_type = 'BASE TABLE' THEN 'table' ELSE 'view' END AS kind FROM information_schema.tables WHERE table_schema = DATABASE()");
        } else {
            rows = await this.__rows("SELECT name, type AS kind FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'");
        }
        return rows.map(r => ({ name: String(r.name ?? r.NAME), kind: String(r.kind ?? r.KIND) }))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    /** The views of the current schema, sorted (1.43.0); PostgreSQL's materialized views included. */
    async listViews() {
        return (await this.listRelations()).filter(r => r.kind === 'view' || r.kind === 'materialized view').map(r => r.name);
    }

    /** 'table', 'view', 'materialized view', 'foreign table', or null when there is no such relation (1.43.0). */
    async relationKind(name) {
        const relations = await this.listRelations();
        const wanted = String(name);
        // MySQL on macOS/Windows (lower_case_table_names 1 or 2) reports some names in lower case.
        const found = relations.find(r => r.name === wanted)
            || (this.__dbType() === 'mysql' ? relations.find(r => r.name.toLowerCase() === wanted.toLowerCase()) : null);
        return found ? found.kind : null;
    }

    /**
     * Stored routines of the current schema, sorted (1.43.0): [{ name, kind }],
     * kind 'function', 'procedure', 'aggregate' or 'window'. PostgreSQL leaves
     * out what an extension installed; MySQL lists the database's functions and
     * procedures; SQLite has no stored routines ([]).
     */
    async listRoutines() {
        await this._ready();
        const db = this.__dbType();
        if (db === 'sqlite') return [];
        let rows;
        if (db === 'postgres') {
            rows = await this.__rows(
                "SELECT p.proname::text AS name, CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' ELSE 'function' END AS kind "
                + "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ANY(current_schemas(false)) "
                + "AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')");
        } else {
            rows = await this.__rows("SELECT routine_name AS name, LOWER(routine_type) AS kind FROM information_schema.routines WHERE routine_schema = DATABASE()");
        }
        return rows.map(r => ({ name: String(r.name ?? r.NAME), kind: String(r.kind ?? r.KIND) }))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    /**
     * User-defined types of the current schema, sorted (1.43.0): PostgreSQL
     * enums, domains and ranges, [{ name, kind: 'enum' | 'domain' | 'range' }],
     * leaving out what an extension installed. [] on MySQL and SQLite, which
     * have none.
     */
    async listTypes() {
        await this._ready();
        if (this.__dbType() !== 'postgres') return [];
        const rows = await this.__rows(
            "SELECT t.typname::text AS name, CASE t.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' ELSE 'range' END AS kind "
            + "FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = ANY(current_schemas(false)) "
            + "AND t.typtype IN ('e', 'd', 'r') "
            + "AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')");
        return rows.map(r => ({ name: String(r.name), kind: String(r.kind) }))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }

    /** Does this table exist? A base table: a view of that name is not one (see relationKind). */
    async tableExists(table) {
        await this._ready();
        return this.context._SQLEngine.tableExists(String(table));
    }

    /**
     * The columns of a table, in order. [] when the table does not exist.
     *   name        the column's name
     *   type        the database's own type in lower case ('integer', 'double precision',
     *               'real', 'text', 'character varying', ...)
     *   nullable    true when it accepts NULL
     *   primaryKey  true when it is (part of) the primary key (1.43.0)
     *   default     the default as text (1.43.0): a literal's value without quotes or
     *               casts ('draft', '0', 'true'), an expression as the engine writes it
     *               (nextval('"T_id_seq"'::regclass), CURRENT_TIMESTAMP), null when
     *               there is none or it is NULL
     *   rawDefault  the engine's own text for the default, unchanged (1.43.0)
     *   maxLength   the declared length of a character column (VARCHAR(n) -> n), else null (1.43.0)
     */
    async getColumns(table) {
        await this._ready();
        const t = String(table);
        const db = this.__dbType();
        if (db === 'postgres') {
            const rows = await this.__rows(
                'SELECT c.column_name AS name, c.data_type AS type, c.is_nullable AS nullable, c.column_default AS dflt, '
                + 'c.character_maximum_length AS maxlen, EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid '
                + 'AND a.attnum = ANY(i.indkey) WHERE i.indisprimary AND i.indrelid = (quote_ident(c.table_schema) || \'.\' || quote_ident(c.table_name))::regclass '
                + 'AND a.attname = c.column_name) AS pk FROM information_schema.columns c '
                + 'WHERE c.table_schema = ANY(current_schemas(false)) AND c.table_name = $1 ORDER BY c.ordinal_position', [t]);
            return rows.map(r => ({
                name: r.name, type: String(r.type).toLowerCase(), nullable: r.nullable === 'YES',
                primaryKey: r.pk === true, default: normalizeDefault(r.dflt, 'postgres'), rawDefault: r.dflt ?? null,
                maxLength: r.maxlen == null ? null : Number(r.maxlen),
            }));
        }
        if (db === 'mysql') {
            const rows = await this.__rows(
                'SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt, column_key AS colkey, '
                + 'extra AS extra, character_maximum_length AS maxlen FROM information_schema.columns '
                + 'WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position', [t]);
            return rows.map(r => {
                const type = String(r.type ?? r.TYPE).toLowerCase();
                const dflt = r.dflt ?? r.DFLT ?? null;
                const maxlen = r.maxlen ?? r.MAXLEN;
                return {
                    name: r.name ?? r.NAME, type, nullable: (r.nullable ?? r.NULLABLE) === 'YES',
                    primaryKey: (r.colkey ?? r.COLKEY) === 'PRI',
                    default: dflt === null ? null : String(dflt), rawDefault: dflt === null ? null : String(dflt),
                    maxLength: (type === 'varchar' || type === 'char') && maxlen != null ? Number(maxlen) : null,
                };
            });
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return [];
        const rows = await this.__rows(`PRAGMA table_info("${t}")`);
        return rows.map(r => {
            const len = /^\s*(?:var)?char(?:acter)?(?:\s+varying)?\s*\(\s*(\d+)\s*\)/i.exec(String(r.type || ''));
            return {
                name: r.name, type: String(r.type || '').toLowerCase(), nullable: !r.notnull,
                primaryKey: Number(r.pk) > 0, default: normalizeDefault(r.dflt_value, 'sqlite'), rawDefault: r.dflt_value ?? null,
                maxLength: len ? Number(len[1]) : null,
            };
        });
    }

    /**
     * The indexes of the current schema (or of one table), sorted by table and
     * name; primary keys left out.
     *   name, table
     *   unique      true for a unique index
     *   columns     the indexed columns, in order (an expression has none)
     *   keys        [{ column, order: 'asc' | 'desc', collation, prefixLength }] per key
     *               (1.43.0): column null for an expression; collation null when the
     *               key uses the column's own (SQLite BINARY, PostgreSQL the column's
     *               collation), else its name; prefixLength the MySQL prefix length
     *               (KEY (name(10))), else null. An expression has a fifth field
     *               `expression`, its text as the engine keeps it (1.62.0)
     *   partial     true when the index has a predicate (1.43.0)
     *   predicate   the predicate as the engine normalized it, read-only text
     *               ('(idempotency_key IS NOT NULL)' on PostgreSQL, the WHERE text
     *               as written on SQLite), null when not partial (1.43.0)
     *   valid, ready  PostgreSQL's indisvalid / indisready (false while a
     *               CREATE INDEX CONCURRENTLY is unfinished or failed); true on
     *               SQLite and MySQL (1.43.0)
     *   origin      'constraint' when a UNIQUE constraint made it (an inline
     *               .unique(), SQLite's sqlite_autoindex_<table>_<n>, PostgreSQL's
     *               <table>_<column>_key), else 'index'. MySQL does not tell the two
     *               apart: 'index' (1.43.0)
     * An inline UNIQUE is listed on every engine since 1.43.0 (SQLite left it out
     * before). Its name differs per engine, so find it by table and columns:
     *   (await ctx.database.listIndexes('T')).find(i => i.unique && i.columns.join() === 'launch_request_key')
     */
    async listIndexes(table = null) {
        await this._ready();
        const db = this.__dbType();
        let out;
        if (db === 'postgres') {
            const rows = await this.__rows(
                "SELECT ic.relname AS name, t.relname AS tbl, ix.indisunique AS uniq, ix.indisvalid AS valid, ix.indisready AS ready, "
                + "pg_get_expr(ix.indpred, ix.indrelid) AS pred, "
                + "EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid AND con.conrelid = ix.indrelid) AS is_constraint, "
                + "array_to_string(ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY k(attnum, ord) "
                + "JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum ORDER BY k.ord), ',') AS cols, "
                + "(SELECT json_agg(json_build_object('column', a.attname, 'desc', (ix.indoption[k.ord - 1] & 1) = 1, "
                + "'collation', CASE WHEN ix.indcollation[k.ord - 1] = 0 OR a.attcollation = ix.indcollation[k.ord - 1] THEN NULL ELSE coll.collname END, "
                + "'expression', CASE WHEN k.attnum = 0 THEN pg_get_indexdef(ix.indexrelid, k.ord::int, true) END) ORDER BY k.ord) "
                + "FROM unnest(ix.indkey) WITH ORDINALITY k(attnum, ord) "
                + "LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum AND k.attnum > 0 "
                + "LEFT JOIN pg_collation coll ON coll.oid = ix.indcollation[k.ord - 1] "
                + "WHERE k.ord <= ix.indnkeyatts) AS keys "
                + "FROM pg_index ix JOIN pg_class ic ON ic.oid = ix.indexrelid JOIN pg_class t ON t.oid = ix.indrelid "
                + "JOIN pg_namespace n ON n.oid = t.relnamespace "
                + "WHERE n.nspname = ANY(current_schemas(false)) AND NOT ix.indisprimary");
            out = rows.map(r => {
                const keys = (typeof r.keys === 'string' ? JSON.parse(r.keys) : r.keys) || [];
                return indexRow({
                    name: r.name, table: r.tbl, unique: r.uniq === true, columns: String(r.cols || '').split(',').filter(Boolean),
                    keys: keys.map(k => ({ column: k.column ?? null, order: k.desc ? 'desc' : 'asc', collation: k.collation ?? null, prefixLength: null, ...(k.expression ? { expression: k.expression } : {}) })),
                    predicate: r.pred ?? null, valid: r.valid === true, ready: r.ready === true,
                    origin: r.is_constraint === true ? 'constraint' : 'index',
                });
            });
        } else if (db === 'mysql') {
            const rows = await this.__rows(
                "SELECT index_name AS name, table_name AS tbl, non_unique AS nonuniq, column_name AS col, seq_in_index AS seq, "
                + "collation AS coll, sub_part AS prefix FROM information_schema.statistics "
                + "WHERE table_schema = DATABASE() AND index_name <> 'PRIMARY' ORDER BY table_name, index_name, seq_in_index");
            const byKey = new Map();
            for (const r of rows) {
                const name = String(r.name ?? r.NAME);
                const tbl = String(r.tbl ?? r.TBL);
                const key = `${tbl}\u0000${name}`;
                if (!byKey.has(key)) byKey.set(key, { name, table: tbl, unique: true, columns: [], keys: [] });
                const idx = byKey.get(key);
                if (Number(r.nonuniq ?? r.NONUNIQ) !== 0) idx.unique = false;
                const col = r.col ?? r.COL ?? null;
                if (col != null) idx.columns.push(String(col));
                const prefix = r.prefix ?? r.PREFIX;
                idx.keys.push({ column: col == null ? null : String(col), order: (r.coll ?? r.COLL) === 'D' ? 'desc' : 'asc', collation: null, prefixLength: prefix == null ? null : Number(prefix) });
            }
            // Servers before 8.0.13 have no such keys, and no column EXPRESSION to ask.
            if ([...byKey.values()].some(i => i.keys.some(k => k.column === null))) {
                for (const r of await this.__rows("SELECT index_name AS name, table_name AS tbl, seq_in_index AS seq, expression AS expr FROM information_schema.statistics WHERE table_schema = DATABASE() AND expression IS NOT NULL")) {
                    const key = byKey.get(`${r.tbl ?? r.TBL}\u0000${r.name ?? r.NAME}`)?.keys[Number(r.seq ?? r.SEQ) - 1];
                    // The server gives it escaped: \' for a quote, \\ for a backslash.
                    if (key) key.expression = String(r.expr ?? r.EXPR).replace(/\\(.)/gs, '$1');
                }
            }
            out = [...byKey.values()].map(i => indexRow({ ...i, predicate: null, valid: true, ready: true, origin: 'index' }));
        } else {
            const tables = await this.__rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'" + (table ? ' AND name = ?' : ''), table ? [String(table)] : []);
            const sqlOf = new Map((await this.__rows("SELECT name, sql FROM sqlite_master WHERE type = 'index'")).map(r => [String(r.name), r.sql == null ? null : String(r.sql)]));
            out = [];
            for (const t of tables) {
                const tbl = String(t.name);
                for (const ix of await this.__rows('SELECT name, "unique" AS uniq, origin, partial FROM pragma_index_list(?)', [tbl])) {
                    if (ix.origin === 'pk') continue;
                    const xinfo = (await this.__rows('SELECT seqno, cid, name, "desc" AS dsc, coll, "key" AS iskey FROM pragma_index_xinfo(?) ORDER BY seqno', [String(ix.name)]))
                        .filter(k => Number(k.iskey) === 1);
                    const texts = xinfo.some(k => Number(k.cid) === -2) ? expressionsOf(sqlOf.get(String(ix.name)), 'sqlite') : [];
                    const keys = xinfo.map((k, i) => ({
                        column: Number(k.cid) === -2 || k.name == null ? null : String(k.name),
                        order: Number(k.dsc) === 1 ? 'desc' : 'asc',
                        collation: k.coll == null || String(k.coll).toUpperCase() === 'BINARY' ? null : String(k.coll),
                        prefixLength: null,
                        ...(texts[i] ? { expression: texts[i] } : {}),
                    }));
                    out.push(indexRow({
                        name: String(ix.name), table: tbl, unique: Number(ix.uniq) === 1,
                        columns: keys.map(k => k.column).filter(n => n != null), keys,
                        predicate: Number(ix.partial) === 1 ? sqlitePredicate(sqlOf.get(String(ix.name))) : null,
                        valid: true, ready: true, origin: ix.origin === 'u' ? 'constraint' : 'index',
                    }));
                }
            }
        }
        if (table) {
            const wanted = String(table);
            const own = out.filter(i => i.table === wanted);
            // MySQL on macOS/Windows keeps the name of a table in lower case once it has a unique index over an expression.
            out = own.length || db !== 'mysql' ? own : out.filter(i => i.table.toLowerCase() === wanted.toLowerCase());
        }
        return out.sort((a, b) => (a.table + a.name).localeCompare(b.table + b.name));
    }

    /**
     * Float columns of this context's model that the database still holds in a
     * 4-byte type: PostgreSQL REAL or MySQL FLOAT (masterrecord before 1.36
     * created them that way). [] on SQLite, whose REAL is already a double.
     * @returns {Promise<{ table: string, column: string }[]>}
     */
    async findNarrowFloatColumns() {
        await this._ready();
        const db = this.__dbType();
        if (db !== 'postgres' && db !== 'mysql') return [];
        const narrow = db === 'postgres' ? new Set(['real']) : new Set(['float']);
        const out = [];
        for (const entity of this.context.__entities || []) {
            const floats = Object.keys(entity).filter(k => !k.startsWith('_') && entity[k] && entity[k].type === 'float' && !entity[k].isNavigational);
            if (!floats.length) continue;
            const live = new Map((await this.getColumns(entity.__name)).map(c => [c.name, c.type]));
            for (const k of floats) {
                const column = entity[k].name || k;
                if (narrow.has(live.get(column))) out.push({ table: entity.__name, column });
            }
        }
        return out;
    }

    /**
     * Widen every column findNarrowFloatColumns() reports to a double
     * (PostgreSQL DOUBLE PRECISION, MySQL DOUBLE): one ALTER TABLE per table,
     * values kept exactly as stored. Idempotent; a no-op on SQLite.
     * @returns {Promise<{ table: string, column: string }[]>} the columns it changed
     */
    async widenFloatColumns() {
        const narrow = await this.findNarrowFloatColumns();
        const byTable = new Map();
        for (const c of narrow) byTable.set(c.table, [...(byTable.get(c.table) || []), c.column]);
        const db = this.__dbType();
        const engine = this.context._SQLEngine;
        for (const [table, columns] of byTable) {
            if (db === 'postgres') {
                const q = (n) => `"${String(n).replace(/"/g, '""')}"`;
                // via text, so 0.1 stored as REAL stays 0.1 rather than 0.100000001490116
                await engine._runWithParams(`ALTER TABLE ${q(table)} ${columns.map(c => `ALTER COLUMN ${q(c)} TYPE DOUBLE PRECISION USING ${q(c)}::text::double precision`).join(', ')}`, [], { migration: true });
            } else {
                const q = (n) => `\`${String(n).replace(/`/g, '``')}\``;
                const live = new Map((await this.getColumns(table)).map(c => [c.name, c.nullable]));
                const nul = (c) => (live.get(c) ? ' NULL' : ' NOT NULL');
                // Through text, as on PostgreSQL: FLOAT -> DOUBLE directly turns 0.1 into
                // 0.10000000149011612; FLOAT -> VARCHAR writes '0.1', and VARCHAR -> DOUBLE reads it back exactly.
                await engine._runWithParams(`ALTER TABLE ${q(table)} ${columns.map(c => `MODIFY ${q(c)} VARCHAR(64)${nul(c)}`).join(', ')}`, [], { migration: true });
                await engine._runWithParams(`ALTER TABLE ${q(table)} ${columns.map(c => `MODIFY ${q(c)} DOUBLE${nul(c)}`).join(', ')}`, [], { migration: true });
            }
        }
        return narrow;
    }

    /**
     * The database server's clock, in milliseconds since 1970 (1.45.0). Hosts
     * sharing a database can disagree about the time by seconds; a lease or a
     * due time compared with this one clock means the same on all of them.
     *
     *   const now = await ctx.database.now();
     *   const mine = await ctx.Lease.where('l => l.id == $$ && l.until <= $$', 1, now)
     *       .executeUpdate({ owner, until: now + 60000 });   // 1 for one caller, 0 for the others
     *
     * The time of this call, not of the open transaction's start: PostgreSQL
     * clock_timestamp(), MySQL SYSDATE(3), SQLite's clock (the host's).
     */
    async now() {
        await this._ready();
        const db = this.__dbType();
        const sql = db === 'postgres' ? 'SELECT CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT) AS now_ms'
            : db === 'mysql' ? 'SELECT CAST(UNIX_TIMESTAMP(SYSDATE(3)) * 1000 AS SIGNED) AS now_ms'
            : "SELECT CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER) AS now_ms";
        const rows = await this.context.query(sql);
        return Number(rows[0].now_ms);
    }

    /**
     * Hold a named lock until the current transaction ends, so two requests
     * cannot run the same critical section at once, even when there is no row
     * to lock yet (PostgreSQL pg_advisory_xact_lock). Call it inside
     * ctx.transaction(...). SQLite needs none: a write transaction already holds
     * the whole database, so it resolves at once. MySQL: GET_LOCK on the
     * transaction's connection, released when the transaction ends.
     *
     *   if (!await ctx.database.advisoryLock('nightly', { wait: 0 })) return;   // somebody else is at it (1.62.0)
     *
     * @param {string} name
     * @param {{ wait?: number }} [options] - how many milliseconds to wait for it. Without, until it is
     *   free; MySQL throws after a minute.
     * @returns {Promise<boolean>} whether the lock is held: false only with `wait`
     */
    async advisoryLock(name, { wait } = {}) {
        await this._ready();
        const key = String(name ?? '');
        if (!key) throw new TypeError('masterrecord: advisoryLock(name) needs a name.');
        if (wait !== undefined && !(Number.isFinite(wait) && wait >= 0)) throw new TypeError(`masterrecord: advisoryLock(name, { wait }) takes a number of milliseconds, got ${JSON.stringify(wait)}.`);
        const db = this.__dbType();
        if (db === 'sqlite') return true;
        const engine = this.context._SQLEngine;
        if (!engine.inTransaction()) {
            throw new Error('masterrecord: advisoryLock() holds the lock until the transaction ends; call it inside ctx.transaction(...).');
        }
        if (wait === undefined) {
            if (db === 'postgres') await engine._runWithParams('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
            else if (!await engine.advisoryLock(key, 60)) throw new Error(`masterrecord: advisoryLock('${key}') timed out after 60s.`);
            return true;
        }
        const take = db === 'mysql' ? () => engine.advisoryLock(key, 0)
            : async () => (await engine._runWithParams('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got', [key])).rows[0].got;
        for (const until = Date.now() + wait; ;) {
            if (await take()) return true;
            const left = until - Date.now();
            if (left <= 0) return false;
            await new Promise((resolve) => { setTimeout(resolve, Math.min(left, 50)); });
        }
    }

    /**
     * Rows of a table that no class describes, such as one that an older version of the app left (1.62.0). A table with
     * a class is read through it.
     *
     *   await ctx.database.rows('old_users', { columns: ['id', 'email'], where: { active: 1 }, orderBy: ['id'], take: 100 });
     *
     * @param {string} table
     * @param {object} [options]
     * @param {string[]} [options.columns]          every column when left out
     * @param {object} [options.where]              { column: value }; a list means one of them, null a row without a value
     * @param {string|string[]} [options.orderBy]   'id', or 'id desc'
     * @param {number} [options.take]
     * @returns {Promise<object[]>} the rows as the driver gives them
     */
    async rows(table, { columns, where = {}, orderBy = [], take } = {}) {
        await this._ready();
        const db = this.__dbType();
        const known = (await this.getColumns(table)).map((c) => c.name);
        if (!known.length) throw new Error(`masterrecord: rows('${table}') — there is no such table.`);
        const column = (name) => {
            if (!known.includes(name)) throw new Error(`masterrecord: rows('${table}') — '${name}' is not a column (${known.join(', ')}).`);
            return quoteName(name, db);
        };
        const params = [];
        const place = (value) => { params.push(value); return db === 'postgres' ? `$${params.length}` : '?'; };
        const conditions = Object.entries(where).map(([name, value]) => {
            if (value === undefined) throw new Error(`masterrecord: rows('${table}') — where.${name} is undefined.`);
            if (value === null) return `${column(name)} IS NULL`;
            if (!Array.isArray(value)) return `${column(name)} = ${place(value)}`;
            return value.length ? `${column(name)} IN (${value.map(place).join(', ')})` : '1 = 0';
        });
        const order = [].concat(orderBy).map((key) => {
            const [, name, desc] = /^(.*?)(\s+desc)?$/i.exec(key);
            return `${column(name)}${desc ? ' DESC' : ''}`;
        });
        if (take !== undefined && !(Number.isInteger(take) && take >= 0)) throw new TypeError(`masterrecord: rows('${table}') — take is a whole number, got ${JSON.stringify(take)}.`);
        return this.__rows(`SELECT ${columns ? columns.map(column).join(', ') : '*'} FROM ${quoteName(table, db)}`
            + (conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '') + (order.length ? ` ORDER BY ${order.join(', ')}` : '') + (take === undefined ? '' : ` LIMIT ${take}`), params);
    }

    /**
     * Whether another context works on the same database with the same connections (1.62.0): then what it does inside
     * transaction(fn) of this one is part of it.
     * @param {object} other a context
     */
    async isSameAs(other) {
        await this._ready();
        await other.database._ready();
        return Boolean(this.context._SQLEngine) && this.context._SQLEngine === other._SQLEngine;
    }

    /**
     * Lock tables until the current transaction ends (1.43.0), as LOCK TABLE
     * would. Call it inside ctx.transaction(...) (or while the connection has
     * a transaction open: see ctx.connectionInTransaction).
     *
     *   await ctx.database.lockTable(['Proof', 'ProofVersion'], { mode: 'share row exclusive' });
     *
     * mode: 'access share' | 'row share' | 'row exclusive' | 'share update exclusive'
     *       | 'share' | 'share row exclusive' | 'exclusive' | 'access exclusive'
     *       (PostgreSQL's lock modes; the default is 'access exclusive', as LOCK TABLE's)
     *
     * PostgreSQL  LOCK TABLE "a", "b" IN <MODE> MODE: held to COMMIT or ROLLBACK and
     *             conflicting with every statement or lock the mode conflicts with,
     *             whoever takes it (an advisory lock only excludes callers taking
     *             the same advisory lock).
     * SQLite      takes the database write lock now, if this transaction does not
     *             hold it yet (as BEGIN IMMEDIATE would have). When another
     *             connection has it, this waits up to the connection's `timeout`
     *             (5000 ms by default), then fails with SQLITE_BUSY; every other
     *             writer waits for this transaction in the same way.
     *             Call it before the first read of the transaction. SQLite does not
     *             wait for the write lock in a transaction that has read: then it
     *             fails with SQLITE_BUSY at once, whatever the timeout. What always
     *             waits is ctx.transaction(fn, { lock: 'immediate' }), which takes
     *             the lock at BEGIN.
     *             SQLite has one lock for the whole database, so every mode
     *             is met for writers; readers are not blocked in WAL mode, so the
     *             modes that exclude readers ('exclusive', 'access exclusive') are
     *             met only for writers there.
     * MySQL       throws: LOCK TABLES commits the open transaction in MySQL, so it
     *             cannot be taken inside one. Use advisoryLock(name), or forUpdate()
     *             on the rows the transaction reads.
     *
     * @param {string|string[]} tables
     * @param {{ mode?: string }} [options]
     */
    async lockTable(tables, options = {}) {
        await this._ready();
        const list = Array.isArray(tables) ? tables : [tables];
        if (!list.length) throw new TypeError('masterrecord: lockTable(tables) needs at least one table.');
        for (const t of list) {
            if (typeof t !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(t)) {
                throw new TypeError(`masterrecord: lockTable table names are identifiers (letters, digits, underscore), got ${JSON.stringify(t)}.`);
            }
        }
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('masterrecord: lockTable options must be an object, e.g. { mode: \'share row exclusive\' }.');
        for (const key of Object.keys(options)) if (key !== 'mode') throw new Error(`masterrecord: lockTable has no option '${key}'.`);
        const modes = ['access share', 'row share', 'row exclusive', 'share update exclusive', 'share', 'share row exclusive', 'exclusive', 'access exclusive'];
        const mode = options.mode === undefined ? 'access exclusive'
            : typeof options.mode === 'string' ? options.mode.trim().toLowerCase().replace(/[\s_-]+/g, ' ') : options.mode;
        if (!modes.includes(mode)) throw new Error(`masterrecord: unknown lockTable mode ${JSON.stringify(options.mode)} — use one of ${modes.map(m => `'${m}'`).join(', ')}.`);
        const db = this.__dbType();
        if (db === 'mysql') {
            throw new Error('masterrecord: lockTable() is not supported on MySQL — LOCK TABLES commits the open transaction there. Use ctx.database.advisoryLock(name), or forUpdate() on the rows the transaction reads.');
        }
        const engine = this.context._SQLEngine;
        if (!(engine && typeof engine.inTransaction === 'function' && engine.inTransaction())) {
            throw new Error('masterrecord: lockTable() holds the lock until the transaction ends; call it inside ctx.transaction(...).');
        }
        const mustExist = async () => {
            for (const t of list) {
                if (!(await engine.tableExists(t))) throw new Error(`masterrecord: lockTable — table '${t}' does not exist.`);
            }
        };
        if (db === 'postgres') {
            await mustExist();
            await engine._runWithParams(`LOCK TABLE ${list.map(t => `"${t}"`).join(', ')} IN ${mode.toUpperCase()} MODE`, []);
            return;
        }
        if (db === 'sqlite') {
            // The lock first, the tables after it: looking for a table is a read,
            // and after a read SQLite no longer waits for the write lock.
            // A write that changes nothing still makes SQLite take the RESERVED
            // (write) lock for the transaction; a no-op if it already holds it.
            let refused = null;
            try {
                await engine._runWithParams(`DELETE FROM "${list[0]}" WHERE 0`, []);
            } catch (err) {
                // SQLITE_ERROR: the statement does not compile, so the first name is
                // no table; mustExist() says so. Anything else, SQLITE_BUSY above
                // all, goes to the caller without a read, so that asking again in
                // this transaction still waits.
                if (err.code !== 'SQLITE_ERROR') throw err;
                refused = err;
            }
            await mustExist();
            if (refused) throw refused;
            return;
        }
        throw new Error('masterrecord: lockTable() is supported on PostgreSQL and SQLite.');
    }

    /**
     * How the database would run the reads `fn` sends through this context
     * (1.48.0): one entry per SELECT, in the order they were sent.
     *
     *   const [page] = await ctx.database.explain(() => ctx.Card.where(c => c.column_id == $$, 7).take(50).toList());
     *   page.plan   // the engine's own words, one line per step; names the index it uses, if any
     *
     * The reads run once, as usual; explaining them runs nothing more. The plan
     * is the engine's text (PostgreSQL EXPLAIN, SQLite EXPLAIN QUERY PLAN, MySQL
     * EXPLAIN FORMAT=TREE), so it differs between engines and versions.
     *
     * @param {() => any} fn
     * @returns {Promise<Array<{ sql: string, params: any[], plan: string }>>}
     */
    async explain(fn) {
        if (typeof fn !== 'function') throw new TypeError('masterrecord: explain(fn) takes a function that reads through this context.');
        await this._ready();
        const db = this.__dbType();
        const sent = [];
        const stop = this.context.on('command', ({ sql, params, error }) => {
            if (!error && /^\s*(SELECT|WITH)\b/i.test(sql)) sent.push({ sql: String(sql), params: [...(params || [])] });
        });
        try { await fn(); } finally { stop(); }
        const prefix = db === 'postgres' ? 'EXPLAIN ' : db === 'mysql' ? 'EXPLAIN FORMAT=TREE ' : 'EXPLAIN QUERY PLAN ';
        const out = [];
        for (const { sql, params } of sent) {
            const rows = await this.__rows(prefix + sql, params);
            out.push({ sql, params, plan: rows.map(r => String(r['QUERY PLAN'] ?? r.EXPLAIN ?? r.detail)).join('\n') });
        }
        return out;
    }

    /**
     * Refresh what the query planner knows about a table's contents (1.48.0):
     * ANALYZE, after loading many rows at once. Every engine also does this by
     * itself sooner or later.
     *
     * @param {string|string[]} tables
     */
    async analyze(tables) {
        await this._ready();
        const list = Array.isArray(tables) ? tables : [tables];
        for (const t of list) {
            if (typeof t !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(t)) {
                throw new TypeError(`masterrecord: analyze table names are identifiers (letters, digits, underscore), got ${JSON.stringify(t)}.`);
            }
            if (!(await this.tableExists(t))) throw new Error(`masterrecord: analyze — table '${t}' does not exist.`);
        }
        const db = this.__dbType();
        for (const t of list) {
            if (db === 'sqlite') this.context._SQLEngine.db.exec(`ANALYZE "${t}"`);
            else await this.__rows(db === 'mysql' ? `ANALYZE TABLE \`${t}\`` : `ANALYZE "${t}"`);
        }
    }

    /**
     * Read or set a SQLite pragma on this context's connection (1.48.0).
     *
     *   await ctx.database.pragma('cache_size');                         // read
     *   await ctx.database.pragma('reverse_unordered_selects', true);    // set
     *
     * A connection is shared by every context open on the same file, and so is
     * the pragma. Other engines have none: throws there.
     *
     * @param {string} name
     * @param {boolean|number|string} [value] a word or a number
     * @returns {Promise<any>} the value now in force, null for a pragma that reports none
     */
    async pragma(name, value) {
        await this._ready();
        if (this.__dbType() !== 'sqlite') throw new Error('masterrecord: pragma() is a SQLite setting; this context uses another engine.');
        if (typeof name !== 'string' || !/^[A-Za-z_]+$/.test(name)) throw new TypeError(`masterrecord: a pragma's name is letters and underscores, got ${JSON.stringify(name)}.`);
        const driver = this.context._SQLEngine.db;
        if (value !== undefined) {
            const set = typeof value === 'boolean' ? (value ? 'ON' : 'OFF') : value;
            if (!(Number.isFinite(set) || (typeof set === 'string' && /^[A-Za-z_]+$/.test(set)))) {
                throw new TypeError(`masterrecord: a pragma's value is true, false, a number or one word, got ${JSON.stringify(value)}.`);
            }
            driver.pragma(`${name} = ${set}`);
        }
        return driver.pragma(name, { simple: true }) ?? null;
    }

    /**
     * Copy this context's SQLite database into a new file while it is in use (1.62.0).
     *
     *   await ctx.database.backup('/backups/cards.sqlite3');
     *
     * The copy is one moment of the database: every change that is committed when it begins, with those that are still in the
     * `-wal` file, and nothing of a transaction that is open. Others go on reading and writing meanwhile. Copying the file
     * itself promises none of that. The other engines have their own tools (pg_dump, mysqldump): throws there.
     *
     * @param {string} file the file to make; its folder must exist, the file must not
     */
    async backup(file) {
        await this._ready();
        if (this.__dbType() !== 'sqlite') throw new Error('masterrecord: backup() copies a SQLite file; this context uses another engine. Use pg_dump or mysqldump.');
        if (typeof file !== 'string' || !file) throw new TypeError('masterrecord: backup(file) takes the path of the file to make.');
        if (existsSync(file)) throw new Error(`masterrecord: backup() does not write over a file that exists: ${file}`);
        const driver = this.context._SQLEngine.db;
        if (driver.memory) {        // only this connection has it
            if (driver.inTransaction) throw new Error('masterrecord: backup() of a database in memory goes outside a transaction.');
            await driver.backup(file);
            return;
        }
        // A connection of its own sees what is committed, not what this one is still writing.
        const source = new driver.constructor(driver.name, { readonly: true, timeout: 5000 });
        try {
            // With a WAL, a reader keeps the moment it began at: the copy need not begin again after each write of another connection.
            if (source.pragma('journal_mode', { simple: true }) === 'wal') {
                source.exec('BEGIN');
                source.pragma('schema_version');
            }
            await source.backup(file);
        } catch (error) {
            rmSync(file, { force: true });
            throw error;
        } finally {
            source.close();
        }
    }

    /**
     * How many bytes the database takes on disk, tables and indexes together (1.62.0).
     *
     * SQLite: the file without its `-wal`. PostgreSQL: the whole database, every schema of it. MySQL: what its statistics say,
     * which may lag behind (`analyze()` refreshes them).
     * @returns {Promise<number>}
     */
    async size() {
        await this._ready();
        const db = this.__dbType();
        const rows = db === 'postgres' ? await this.__rows('SELECT pg_database_size(current_database()) AS bytes')
            : db === 'mysql' ? await this.__rows('SELECT COALESCE(SUM(data_length + index_length), 0) AS bytes FROM information_schema.tables WHERE table_schema = DATABASE()')
                : await this.__rows('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()');
        return Number(rows[0].bytes);
    }

    /** Migration ids recorded as applied, oldest first (EF: GetAppliedMigrations). */
    async getAppliedMigrations() {
        await this._ready();
        const rows = await this.historyRepository.getAppliedMigrations();
        return rows.map(r => r.migrationId);
    }

    /** The full history rows — id, product version and applied timestamp. */
    async getAppliedMigrationRows() {
        await this._ready();
        return this.historyRepository.getAppliedMigrations();
    }

    /**
     * Record a migration as applied WITHOUT running it — EF's documented way to
     * bring an existing database under migration control (baselining): the
     * schema is already there, so only the history row is missing.
     */
    async baseline(migrationId) {
        await this._ready();
        if (!migrationId) throw new Error('masterrecord: baseline(migrationId) requires a migration id.');
        const applied = new Set(await this.getAppliedMigrations());
        if (applied.has(migrationId)) return false;
        await this.historyRepository.recordApplied(migrationId, PRODUCT_VERSION);
        return true;
    }

    /** The SQL that would record `migrationId` as applied (EF: GetInsertScript). */
    getBaselineScript(migrationId) {
        return this.historyRepository.getInsertScript(new HistoryRow(migrationId, PRODUCT_VERSION, new Date().toISOString()));
    }

    /**
     * Wait for the context's connection, but do NOT fail when the database simply
     * does not exist yet — that is precisely the state `ensureCreated()` exists to
     * fix, and on MySQL/Postgres the context cannot connect until the database is
     * there. Existence checks and creation run over an admin connection instead.
     */
    async _ready() {
        // ensureDeleted() closes the context, and what is asked here next needs no engine.
        if (this.context && this.context.__closed && !this.context._SQLEngine) return;
        if (this.context && this.context._initPromise) {
            try { await this.context._initPromise; } catch (_) { /* reported by the first real query */ }
        }
        if (this.context && typeof this.context._ensureReady === 'function') {
            try {
                await this.context._ensureReady();
            } catch (err) {
                const msg = String((err && err.message) || '');
                const missing = /does not exist|Unknown database/i.test(msg);
                if (!missing) throw err;
            }
        }
    }
}

export default DatabaseFacade;
export { DatabaseFacade, PRODUCT_VERSION };

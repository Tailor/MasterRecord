// Ported from Entity Framework Core (dotnet/efcore, MIT) —
// Extensions/RelationalDatabaseFacadeExtensions.cs and Infrastructure/DatabaseFacade.cs.
// See THIRD-PARTY-NOTICES.md.

import { createRequire } from 'node:module';
import { createDatabaseCreator } from './RelationalDatabaseCreator.js';
import { createHistoryRepository } from './HistoryRepository.js';
import Migrator from './Migrator.js';
import HistoryRow from './HistoryRow.js';

const require = createRequire(import.meta.url);
let PRODUCT_VERSION = null;
try { PRODUCT_VERSION = require('../package.json').version; } catch (_) { PRODUCT_VERSION = null; }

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

    /** The tables of the current schema, sorted: ['Card', 'Order', ...]. */
    async listTables() {
        await this._ready();
        const db = this.__dbType();
        let rows;
        if (db === 'postgres') rows = await this.__rows("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ANY(current_schemas(false)) AND table_type = 'BASE TABLE'");
        else if (db === 'mysql') rows = await this.__rows("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'");
        else rows = await this.__rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
        return rows.map(r => String(r.name ?? r.NAME)).sort();
    }

    /** Does this table exist? */
    async tableExists(table) {
        await this._ready();
        return this.context._SQLEngine.tableExists(String(table));
    }

    /**
     * The columns of a table, in order: [{ name, type, nullable }], where type is
     * the database's own type in lower case ('integer', 'double precision', 'real',
     * 'text', 'character varying', ...). [] when the table does not exist.
     */
    async getColumns(table) {
        await this._ready();
        const t = String(table);
        const db = this.__dbType();
        if (db === 'postgres') {
            const rows = await this.__rows('SELECT column_name AS name, data_type AS type, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = ANY(current_schemas(false)) AND table_name = $1 ORDER BY ordinal_position', [t]);
            return rows.map(r => ({ name: r.name, type: String(r.type).toLowerCase(), nullable: r.nullable === 'YES' }));
        }
        if (db === 'mysql') {
            const rows = await this.__rows('SELECT column_name AS name, data_type AS type, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position', [t]);
            return rows.map(r => ({ name: r.name ?? r.NAME, type: String(r.type ?? r.TYPE).toLowerCase(), nullable: (r.nullable ?? r.NULLABLE) === 'YES' }));
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return [];
        const rows = await this.__rows(`PRAGMA table_info("${t}")`);
        return rows.map(r => ({ name: r.name, type: String(r.type || '').toLowerCase(), nullable: !r.notnull }));
    }

    /** The indexes of the current schema (or of one table): [{ name, table, unique }], primary keys left out. */
    async listIndexes(table = null) {
        await this._ready();
        const db = this.__dbType();
        let rows;
        if (db === 'postgres') {
            rows = await this.__rows(
                "SELECT ic.relname AS name, t.relname AS tbl, ix.indisunique AS uniq, "
                + "array_to_string(ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY k(attnum, ord) "
                + "JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum ORDER BY k.ord), ',') AS cols "
                + "FROM pg_index ix JOIN pg_class ic ON ic.oid = ix.indexrelid JOIN pg_class t ON t.oid = ix.indrelid "
                + "JOIN pg_namespace n ON n.oid = t.relnamespace "
                + "WHERE n.nspname = ANY(current_schemas(false)) AND NOT ix.indisprimary");
        } else if (db === 'mysql') {
            rows = await this.__rows(
                "SELECT index_name AS name, table_name AS tbl, MIN(non_unique) = 0 AS uniq, "
                + "GROUP_CONCAT(column_name ORDER BY seq_in_index SEPARATOR ',') AS cols "
                + "FROM information_schema.statistics WHERE table_schema = DATABASE() AND index_name <> 'PRIMARY' "
                + "GROUP BY index_name, table_name");
        } else {
            rows = await this.__rows("SELECT name, tbl_name AS tbl, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'");
            for (const r of rows) {
                r.uniq = /^\s*CREATE\s+UNIQUE/i.test(String(r.sql || ''));
                const cols = await this.__rows('SELECT name FROM pragma_index_info(?) ORDER BY seqno', [String(r.name)]);
                r.cols = cols.map(c => c.name).filter(n => n != null).join(',');
            }
        }
        const out = rows.map(r => ({
            name: String(r.name ?? r.NAME),
            table: String(r.tbl ?? r.TBL),
            unique: r.uniq === true || r.uniq === 1 || r.uniq === '1' || r.uniq === 't',
            columns: String(r.cols ?? r.COLS ?? '').split(',').filter(Boolean),
        }));
        return (table ? out.filter(i => i.table === String(table)) : out).sort((a, b) => (a.table + a.name).localeCompare(b.table + b.name));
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
     * Hold a named lock until the current transaction ends, so two requests
     * cannot run the same critical section at once, even when there is no row
     * to lock yet (PostgreSQL pg_advisory_xact_lock). Call it inside
     * ctx.transaction(...). SQLite needs none: a write transaction already holds
     * the whole database, so it resolves at once. MySQL: GET_LOCK on the
     * transaction's connection, released when the transaction ends.
     */
    async advisoryLock(name) {
        await this._ready();
        const key = String(name ?? '');
        if (!key) throw new TypeError('masterrecord: advisoryLock(name) needs a name.');
        const db = this.__dbType();
        if (db === 'sqlite') return;
        const engine = this.context._SQLEngine;
        if (db === 'mysql') return engine.advisoryLock(key);
        if (db !== 'postgres') throw new Error('masterrecord: advisoryLock() is supported on PostgreSQL, MySQL and SQLite.');
        if (!(typeof engine.inTransaction === 'function' ? engine.inTransaction() : engine._txnClient)) {
            throw new Error('masterrecord: advisoryLock() holds the lock until the transaction ends; call it inside ctx.transaction(...).');
        }
        await engine._runWithParams('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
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

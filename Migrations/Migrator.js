// Ported from Entity Framework Core (dotnet/efcore, MIT) —
// Migrations/Internal/Migrator.cs. See THIRD-PARTY-NOTICES.md.

import MigrationsAssembly from './MigrationsAssembly.js';
import { createHistoryRepository } from './HistoryRepository.js';
import HistoryRow from './HistoryRow.js';
import { inBlock, PlannedSchema, planOn, statementText } from './plannedSchema.js';
import { columnChanges, otherWords } from './columnChanges.js';

/**
 * Decides which migrations to apply and which to revert (EF `Migrator`).
 *
 * This is the planning half of EF's Migrator, ported faithfully. Applying a
 * migration is still done by the `masterrecord update-database` CLI, which owns
 * the snapshot handling and the per-migration transaction; this class is what
 * answers "what is pending?" and "what would `--target X` do?".
 */
class Migrator {
    /** EF's sentinel target meaning "revert everything" (Migration.InitialDatabase). */
    static InitialDatabase = '0';

    /**
     * @param {{historyRepository?: object, migrationsAssembly?: MigrationsAssembly, migrationsPath?: string}} dependencies
     */
    constructor(dependencies = {}) {
        this.dependencies = dependencies;
        this._assembly = dependencies.migrationsAssembly
            || new MigrationsAssembly({ migrationsPath: dependencies.migrationsPath, files: dependencies.files });
        this._read = new Map();                // id -> what its up() says of columns
        this._made = new Map();                // the tables that createTable() made in this run
        this._until = new WeakMap();           // those of an earlier run: the newest migration there was then
        this._unsearched = new Set();          // those whose full-text index did not come
        this._kept = null;                     // what the database has of these: _runScript()
    }

    get migrationsAssembly() { return this._assembly; }
    get historyRepository() { return this.dependencies.historyRepository; }

    /** Every migration on disk, oldest first (EF: GetMigrations). */
    getMigrations() { return this.migrationsAssembly.migrationIds; }

    /** Migration ids recorded as applied (EF: GetAppliedMigrations). */
    async getAppliedMigrations() {
        if (!this.historyRepository) throw new Error('masterrecord: Migrator needs a historyRepository to read applied migrations.');
        const rows = await this.historyRepository.getAppliedMigrations();
        return rows.map(r => r.migrationId);
    }

    /** On disk but not recorded as applied (EF: GetPendingMigrations = GetMigrations except applied). */
    async getPendingMigrations() {
        const applied = new Set((await this.getAppliedMigrations()).map(id => id.toLowerCase()));
        return this.getMigrations().filter(id => !applied.has(id.toLowerCase()));
    }

    /**
     * EF's PopulateMigrations: split the known migrations into those to apply and
     * those to revert for a given target.
     *
     *  - no target                -> apply every unapplied migration, revert nothing
     *  - target === '0'           -> revert every applied migration, apply nothing
     *  - target === some id       -> apply unapplied migrations up to and including it,
     *                                revert applied migrations after it (newest first)
     *
     * @param {Iterable<string>} appliedMigrationEntries - ids currently in the history table
     * @param {string|null} targetMigration
     * @returns {{migrationsToApply: string[], migrationsToRevert: string[], targetMigration: string|null}}
     */
    populateMigrations(appliedMigrationEntries, targetMigration) {
        const appliedSet = new Set([...(appliedMigrationEntries || [])].map(id => String(id).toLowerCase()));
        const all = this.getMigrations();
        const applied = all.filter(id => appliedSet.has(id.toLowerCase()));
        const unapplied = all.filter(id => !appliedSet.has(id.toLowerCase()));

        const cmp = MigrationsAssembly.compareIds;

        if (targetMigration === null || targetMigration === undefined || targetMigration === '') {
            return { migrationsToApply: [...unapplied], migrationsToRevert: [], targetMigration: null };
        }

        if (String(targetMigration) === Migrator.InitialDatabase) {
            return {
                migrationsToApply: [],
                migrationsToRevert: [...applied].reverse(),
                targetMigration: null,
            };
        }

        const target = this.migrationsAssembly.getMigrationId(targetMigration);
        return {
            migrationsToApply: unapplied.filter(id => cmp(id, target) <= 0),
            migrationsToRevert: applied.filter(id => cmp(id, target) > 0).reverse(),
            targetMigration: applied.find(id => cmp(id, target) === 0) || null,
        };
    }

    /**
     * The plan for a target, read against the live history table
     * (EF: what Migrate(targetMigration) would do).
     */
    async plan(targetMigration = null) {
        return this.populateMigrations(await this.getAppliedMigrations(), targetMigration);
    }

    // ---- applying (EF: Migrator.Migrate) ---------------------------------

    get context() { return this.dependencies.context; }
    get databaseCreator() { return this.dependencies.databaseCreator; }

    _log(event, ...args) {
        const logger = this.dependencies.logger;
        if (logger && typeof logger[event] === 'function') logger[event](...args);
    }

    /**
     * The `table` object every migration's up()/down() receives: the diff between
     * the snapshot's schema and the context's current entities. EF hands the
     * migration its model; masterrecord hands it this.
     */
    async _tableObject() {
        if (this._tableObj) return this._tableObj;
        if (this.dependencies.tableObj) { this._tableObj = this.dependencies.tableObj; return this._tableObj; }
        const snapshot = this.dependencies.snapshot;
        if (!snapshot) throw new Error('masterrecord: Migrator.migrate() needs the context snapshot (or an explicit tableObj).');
        // dynamic: migrations.js -> schema.js -> context.js would close an import cycle
        const { default: Migration } = await import('./migrations.js');
        const helper = new Migration();
        const cleanEntities = helper.cleanEntities(this.context.__entities);
        this._tableObj = helper.buildUpObject(snapshot.schema, cleanEntities);
        return this._tableObj;
    }

    async _loadMigration(file) {
        const loader = this.dependencies.loadMigration;
        if (loader) return loader(file);
        const { pathToFileURL } = await import('node:url');
        const mod = await import(pathToFileURL(file).href);
        return (mod && mod.default !== undefined) ? mod.default : mod;
    }

    /** What the up() of a migration says of columns: { id, changes, words }, see columnChanges.js. */
    async _readUp(id) {
        if (!this._read.has(id)) {
            let up;
            // One that cannot be loaded says so when its turn comes. Until then nobody knows what it does.
            try { up = (await this._loadMigration(this.migrationsAssembly.getMigrationFile(id))).prototype.up; } catch { return { id, changes: [], words: null }; }
            const migration = id.replace(/\.js$/, '');
            this._read.set(id, { id: migration, changes: columnChanges(up).map(change => ({ ...change, migration })), words: otherWords(up) });
        }
        return this._read.get(id);
    }

    /**
     * What an up() has to know of the others, for a new database: there createTable() makes a table as
     * its class is today, and so as all migrations leave it. See _columnsNow() in schema.js.
     */
    _lookAhead(id) {
        // One that was made in an earlier run knows nothing of a migration that came after that: from here on it is a table as any other.
        for (const [table, made] of this._made) if (this._until.has(made) && MigrationsAssembly.compareIds(id, this._until.get(made)) > 0) this._made.delete(table);
        const knows = ({ tableName }, other) => {
            const until = this._until.get(this._made.get(String(tableName).toLowerCase()));
            return !until || MigrationsAssembly.compareIds(other, until) <= 0;
        };
        const later = () => Promise.all(this.getMigrations().filter(other => MigrationsAssembly.compareIds(other, id) > 0).map(other => this._readUp(other)));
        return {
            /** The tables that createTable() made in this run: name -> the columns that are as it made them, each with what the class says of it. In small letters. */
            made: this._made,
            /** The tables whose full-text index did not come in this run: a later migration drops its columns. In small letters. */
            unsearched: this._unsearched,
            /** What the migrations up to this one do to columns, in their order. */
            before: async () => (await Promise.all(this.getMigrations().filter(other => MigrationsAssembly.compareIds(other, id) <= 0).map(other => this._readUp(other)))).flatMap(read => read.changes),
            /** What this migration does to columns and rules: columnChanges(), each with its `migration`. */
            here: async () => (await this._readUp(id)).changes,
            /** The same for those after it, in their order. */
            changes: async () => (await later()).flatMap(read => read.changes.filter(change => knows(change, read.id))),
            /** Does this migration, or one up to `last`, name one of these in SQL of its own? Also when that is not certain. */
            names: async (names, last) => {
                const all = await later();
                return [await this._readUp(id), ...all.slice(0, all.findIndex(read => read.id === last) + 1)].some(({ words }) => !words || names.some(name => words.has(name.toLowerCase())));
            },
        };
    }

    /**
     * A new database can have its migrations in more than one run: one stops at an error, or at a target.
     * Then the next run has to know which tables createTable() made in the first, and so as their classes
     * were then: as every migration up to the newest one of that day (`until`) leaves them. It is written
     * down while there are migrations to come: this gives the SQL for what is new.
     */
    _runScript(history, id, { failed = false } = {}) {
        if (!failed && !this._isBeforeOthers(id)) return [];
        const now = new Map([...new Set([...this._made.keys(), ...this._unsearched])].map(table => [table, JSON.stringify({
            columns: this._made.has(table) ? [...this._made.get(table)] : null, unsearched: this._unsearched.has(table),
            until: this._made.has(table) ? this._until.get(this._made.get(table)) ?? this.getMigrations().at(-1) : null,
        })]));
        const kept = this._kept || new Map();
        const changes = new Map([...now].filter(([table, state]) => kept.get(table) !== state));
        for (const table of kept.keys()) if (!now.has(table)) changes.set(table, null);
        if (!changes.size) return [];
        this._kept = now;
        return history.getSaveRunScript(changes);
    }

    _isBeforeOthers(id) { return this.getMigrations().some(other => MigrationsAssembly.compareIds(other, id) > 0); }

    async _resumeRun() {
        this._made.clear();
        this._unsearched.clear();
        this._kept = await this.historyRepository.loadRun();
        if (!this._kept) return;
        const tables = new Map((await this.context.database.listTables()).map(name => [name.toLowerCase(), name]));
        for (const [table, text] of this._kept) {
            const { columns, unsearched, until } = JSON.parse(text);
            if (unsearched) this._unsearched.add(table);
            if (!columns || !tables.has(table)) continue;
            const has = new Set((await this.context._SQLEngine.getTableInfo(tables.get(table))).map(c => c.name.toLowerCase()));
            const made = new Map(columns.filter(([column]) => has.has(column)));
            this._made.set(table, made);
            this._until.set(made, until);
        }
    }

    /** Nothing is left to come: the next run starts from here. */
    async _endRun() {
        if (this._kept && !(await this.getPendingMigrations()).length) await this.context._execute(this.historyRepository.dropRunScript);
    }

    /**
     * Revert every applied migration that is newer than `targetMigration`, and its
     * record, newest first. Unlike migrate(target) it applies nothing.
     * @returns {Promise<string[]>} The migrations it reverted
     */
    async revertTo(targetMigration) {
        const { migrationsToRevert } = await this.plan(targetMigration);
        for (const id of migrationsToRevert) await this._executeMigration(id, 'down');
        return migrationsToRevert;
    }

    /**
     * Run one migration and record it, atomically where the engine allows it
     * (EF applies each migration in its own transaction; MySQL autocommits DDL).
     */
    async _executeMigration(id, direction) {
        const file = this.migrationsAssembly.getMigrationFile(id);
        if (!file) throw new Error(`masterrecord: migration '${id}' was recorded or planned but its file is missing.`);
        const MigrationCtor = await this._loadMigration(file);
        const instance = new MigrationCtor(this.dependencies.contextCtor);
        if (typeof instance[direction] !== 'function') throw new Error(`masterrecord: migration '${id}' has no ${direction}().`);
        instance._inRun = true;
        if (direction === 'up') instance._ahead = this._lookAhead(id);
        const ctx = (instance && instance.context) ? instance.context : this.context;
        const tableObj = await this._tableObject();

        this._log(direction === 'down' ? 'migrationReverting' : 'migrationApplying', id);

        // The migration runs on ITS OWN context (schema's constructor builds one), and
        // the history row must be written on that same connection — otherwise the DDL
        // and the row land in different transactions, and on SQLite the second
        // connection blocks on the first one's write lock.
        const history = (ctx === this.context)
            ? this.historyRepository
            : createHistoryRepository(ctx, { productVersion: this.historyRepository.productVersion });

        const run = async () => {
            if (direction === 'down') await instance.down(tableObj);
            else await instance.up(tableObj);
            if (typeof instance.finalize === 'function') await instance.finalize();
            if (direction === 'down') return history.recordReverted(id);
            await history.recordApplied(id);
            for (const sql of this._runScript(history, id)) await ctx._execute(sql);
        };

        let mode = 'autocommit';
        if (ctx.isMySQL || typeof ctx.transaction !== 'function') {
            // MySQL keeps what a migration did before it failed.
            try {
                await run();
            } catch (error) {
                if (direction === 'up') try { for (const sql of this._runScript(history, id, { failed: true })) await ctx._execute(sql); } catch (_) { /* the first error counts */ }
                throw error;
            }
        } else {
            // SQLite: a table rebuild inside the migration drops and recreates
            // tables, which foreign keys would veto mid-flight.
            let fkWasOn = false;
            if (ctx.isSQLite) {
                await ctx._ensureReady();
                try { fkWasOn = ctx._SQLEngine.db.pragma('foreign_keys', { simple: true }) === 1; } catch (_) { /* older driver */ }
                if (fkWasOn) { try { ctx._SQLEngine.db.pragma('foreign_keys = OFF'); } catch (_) { /* ignore */ } }
            }
            try {
                await ctx.transaction(run);
                mode = 'transaction';
            } finally {
                if (ctx.isSQLite && fkWasOn) { try { ctx._SQLEngine.db.pragma('foreign_keys = ON'); } catch (_) { /* ignore */ } }
            }
        }

        // Each migration's schema constructor opens its OWN context; release it so
        // connections do not accumulate across a batch of migrations or contexts.
        if (ctx !== this.context && typeof ctx.close === 'function') {
            try { await ctx.close(); } catch (_) { /* best-effort teardown */ }
        }

        this._log(direction === 'down' ? 'migrationReverted' : 'migrationApplied', id, mode);
        return mode;
    }

    /**
     * The SQL a migration would run, written down instead of run. This is
     * masterrecord's stand-in for EF's MigrationsSqlGenerator.
     *
     * The migration's own context gets an engine that writes nothing to the
     * database, and answers what the migration asks about tables from `plan`:
     * the tables as the statements before it leave them (plannedSchema.js).
     */
    async _captureSql(id, direction, plan) {
        const file = this.migrationsAssembly.getMigrationFile(id);
        if (!file) throw new Error(`masterrecord: migration '${id}' has no file on disk.`);
        const MigrationCtor = await this._loadMigration(file);
        const instance = new MigrationCtor(this.dependencies.contextCtor);
        instance._inRun = true;
        if (direction === 'up') instance._ahead = this._lookAhead(id);
        const mctx = (instance && instance.context) ? instance.context : this.context;
        const tableObj = await this._tableObject();
        const captured = [];
        try {
            if (typeof instance._ensureReady === 'function') await instance._ensureReady();
            else await mctx._ensureReady();
            const restore = planOn(mctx, plan, (sql, params) => captured.push(statementText(sql, params, plan.dialect)));
            try {
                if (direction === 'down') await instance.down(tableObj);
                else await instance.up(tableObj);
                if (typeof instance.finalize === 'function') await instance.finalize();
                await plan.settled();
            } finally {
                restore();
            }
        } catch (e) {
            throw new Error(`masterrecord: migration '${id}' cannot be written as a script: ${e.message}`, { cause: e });
        } finally {
            if (mctx !== this.context && typeof mctx.close === 'function') {
                try { await mctx.close(); } catch (_) { /* best-effort teardown */ }
            }
        }
        return captured;
    }

    /**
     * Generate the SQL for a migration range without applying it
     * (EF: Migrator.GenerateScript).
     *
     * `fromMigration` is the state the script assumes the database is already in:
     * omitted or '0' means an empty database, so everything is scripted. Pass
     * `options.appliedMigrations` to script against what a live database has
     * actually applied (what `masterrecord script` does — "the pending ones").
     * `options.idempotent` wraps each migration in a "only if not already applied"
     * guard; providers that cannot express that (SQLite, MySQL) refuse, as EF's
     * SQLite provider does.
     *
     * On PostgreSQL and SQLite each migration is one transaction, and none comes after one that failed:
     * psql and the sqlite3 shell go on after an error. MySQL has no transaction for its DDL, and its
     * client stops. `options.noTransactions` leaves them out, for a script that is run inside one.
     */
    async generateScript(fromMigration = null, toMigration = null, options = {}) {
        const { idempotent = false, appliedMigrations = null, noTransactions = false } = options;
        const all = this.getMigrations();

        let applied;
        if (appliedMigrations) {
            applied = [...appliedMigrations];
        } else if (!fromMigration || String(fromMigration) === Migrator.InitialDatabase) {
            applied = [];
        } else {
            const fromId = this.migrationsAssembly.getMigrationId(fromMigration);
            applied = all.filter(id => MigrationsAssembly.compareIds(id, fromId) <= 0);
        }

        const plan = this.populateMigrations(applied, toMigration);
        const lines = [];
        const fromEmpty = !appliedMigrations && (!fromMigration || String(fromMigration) === Migrator.InitialDatabase);
        await this.context._ensureReady();
        const planned = new PlannedSchema(this.context, { empty: fromEmpty });
        if (fromEmpty) {
            this._made.clear();
            this._unsearched.clear();
            this._kept = null;
        } else await this._resumeRun();

        // EF emits the history-table bootstrap when scripting from an empty database.
        if (fromEmpty || (appliedMigrations && !(await this.historyRepository.exists()))) {
            lines.push(this.historyRepository.getCreateIfNotExistsScript().replace(/;?$/, ';'));
            lines.push('');
        }

        const endIf = idempotent ? this.historyRepository.getEndIfScript() : null;

        let before = null;                     // the migration before this one in the script, and whether it is applied or reverted
        for (const [id, direction] of [...plan.migrationsToRevert.map(one => [one, 'down']), ...plan.migrationsToApply.map(one => [one, 'up'])]) {
            const isUp = direction === 'up';
            lines.push(`-- Migration: ${id}${isUp ? '' : ' (down)'}`);
            const conditions = planned.dialect === 'sqlite' && !noTransactions ? planned.since() : null;
            const captured = await this._captureSql(id, direction, planned);
            if (isUp && id === plan.migrationsToApply.at(-1)) {
                const run = this._isBeforeOthers(id) ? this._runScript(this.historyRepository, id) : this._kept ? [this.historyRepository.dropRunScript] : [];
                captured.push(...run.map(sql => `${sql};`));
            }
            // A literal INSERT, not a parameterized one: a script has to be runnable
            // as-is by a DBA, and '?' placeholders are not.
            const record = (isUp ? this.historyRepository.getInsertScript(new HistoryRow(id, this.historyRepository.productVersion, new Date().toISOString()))
                : this.historyRepository.getDeleteScript(id)).replace(/;?$/, ';');
            const statements = [
                ...(idempotent ? [isUp ? this.historyRepository.getBeginIfNotExistsScript(id) : this.historyRepository.getBeginIfExistsScript(id)] : []),
                ...(idempotent ? captured.map(inBlock) : captured), record, ...(idempotent ? [endIf] : []),
            ];
            if (noTransactions || planned.dialect === 'mysql') lines.push(...statements);
            else if (planned.dialect === 'postgres') lines.push('BEGIN;', ...(before ? [this.historyRepository.getRequireScript(before.id, before.isUp)] : []), ...statements, 'COMMIT;');
            else lines.push(...this.historyRepository.getStepScript(captured, record, [...(before ? [this.historyRepository.getAppliedCondition(before.id, before.isUp)] : []), ...await conditions()]));
            lines.push('');
            before = { id, isUp };
        }

        return { sql: lines.join('\n'), migrationsToApply: plan.migrationsToApply, migrationsToRevert: plan.migrationsToRevert };
    }

    /**
     * Does the model have changes that no migration captures yet?
     * (EF: Migrator.HasPendingModelChanges)
     */
    async hasPendingModelChanges() {
        const snapshot = this.dependencies.snapshot;
        if (!snapshot) throw new Error('masterrecord: hasPendingModelChanges() needs the context snapshot.');
        const { default: Migration } = await import('./migrations.js');
        const helper = new Migration();
        const cleanEntities = helper.cleanEntities(this.context.__entities);
        return helper.hasChanges(snapshot.schema, cleanEntities, this.context.__contextSeedData || {}, snapshot.seedData);
    }

    /**
     * Apply one migration and record it. EF has no single-migration entry point
     * (you give Migrate a target), but the CLI needs one for its targeted
     * operations — and routing them here keeps ONE execution path, so every
     * command gets the same transaction and history handling.
     */
    async applyMigration(id) {
        await this.historyRepository.createIfNotExists();
        await this._resumeRun();
        const mode = await this._executeMigration(id, 'up');
        await this._endRun();
        return mode;
    }

    /** Revert one migration and remove its history row. */
    async revertMigration(id) {
        await this.historyRepository.createIfNotExists();
        return this._executeMigration(id, 'down');
    }

    /**
     * Bring the database to `targetMigration` (EF: Migrator.Migrate).
     *
     *   migrate()          -> apply every pending migration
     *   migrate('Name')    -> migrate up or down to that migration
     *   migrate('0')       -> revert everything (EF's InitialDatabase)
     *
     * Creates the database and the history table if they are missing, then reverts
     * newest-first and applies oldest-first, recording each migration as it goes so
     * an interrupted run resumes from where it stopped.
     */
    async migrate(targetMigration = null) {
        if (this.databaseCreator && !(await this.databaseCreator.exists())) {
            await this.databaseCreator.create();
        }
        await this.historyRepository.createIfNotExists();
        await this._resumeRun();

        const plan = await this.plan(targetMigration);
        const reverted = [];
        const applied = [];

        for (const id of plan.migrationsToRevert) {
            await this._executeMigration(id, 'down');
            reverted.push(id);
        }
        for (const id of plan.migrationsToApply) {
            await this._executeMigration(id, 'up');
            applied.push(id);
        }
        await this._endRun();
        if (!applied.length && !reverted.length) this._log('migrationsNotApplied');

        return { applied, reverted, targetMigration: plan.targetMigration };
    }
}

export default Migrator;
export { Migrator };

// Ported from Entity Framework Core (dotnet/efcore, MIT) —
// Storage/RelationalDatabaseCreator.cs and the provider implementations
// (SqliteDatabaseCreator, SqlServerDatabaseCreator, NpgsqlDatabaseCreator).
// See THIRD-PARTY-NOTICES.md.

import fs from 'node:fs';

// The schema layer imports context.js, so importing it here at module scope would
// close a cycle (context -> DatabaseFacade -> creator -> schema -> context) and
// leave context.js half-initialized. It is loaded on demand instead, which also
// keeps the migrations stack (pg, mysql2) out of the runtime graph until used.
/** Database names are interpolated into DDL that cannot be parameterized. */
function assertDatabaseName(name) {
    if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
        throw new Error(`masterrecord: refusing to operate on an invalid database name '${name}'.`);
    }
    return name;
}

let _schemaCtor = null;

async function loadSchema() {
    if (!_schemaCtor) { _schemaCtor = (await import('./schema.js')).default; }
    return _schemaCtor;
}

/**
 * Creates and drops databases and their schema (EF `RelationalDatabaseCreator`).
 *
 * `ensureCreated()` is the cold-start primitive: it creates the database and,
 * when the database has NO tables at all, every table in the model. It does not
 * use migrations, and — exactly as in EF — a database created this way is not
 * expected to be updated by migrations afterwards. It never alters an existing
 * table: if the database already has any table, it does nothing.
 */
class RelationalDatabaseCreator {
    /**
     * @param {{context: object}} dependencies
     */
    constructor(dependencies) {
        this.dependencies = dependencies;
    }

    get context() { return this.dependencies.context; }

    /** A schema layer bound to the EXISTING context (no second connection). */
    async getSchema() {
        if (!this._schema) {
            const schema = await loadSchema();
            const s = Object.create(schema.prototype);
            s.context = this.context;
            s._dbEnsured = false;
            s._ready = true;
            this._schema = s;
        }
        return this._schema;
    }

    /** The entity definitions that map to tables (TPH derived types share a table). */
    get model() {
        return (this.context.__entities || []).filter(e => e && e.__name);
    }

    /** Does the database exist? (EF: Exists) */
    async exists() { throw new Error('masterrecord: RelationalDatabaseCreator.exists must be implemented by a provider.'); }

    /** Create the database, without any tables (EF: Create). */
    async create() { throw new Error('masterrecord: RelationalDatabaseCreator.create must be implemented by a provider.'); }

    /** Drop the database (EF: Delete). */
    async delete() { throw new Error('masterrecord: RelationalDatabaseCreator.delete must be implemented by a provider.'); }

    /** Does the database contain ANY tables? (EF: HasTables) */
    async hasTables() { throw new Error('masterrecord: RelationalDatabaseCreator.hasTables must be implemented by a provider.'); }

    /**
     * Create every table in the model (EF: CreateTables — the model diffed
     * against an empty database).
     */
    async createTables() {
        const schema = await this.getSchema();
        const created = [];
        for (const entity of this.model) {
            await schema.createTable(entity);
            created.push(entity.__name);
        }
        if (typeof schema.finalize === 'function') {
            await schema.finalize();
        }
        return created;
    }

    /**
     * Ensure the database exists and, when it has no tables, that the model's
     * tables exist. Returns true when anything was created (EF: EnsureCreated).
     */
    async ensureCreated() {
        let operationsPerformed = false;
        if (!(await this.exists())) {
            await this.create();
            await this.createTables();
            operationsPerformed = true;
        } else if (!(await this.hasTables())) {
            await this.createTables();
            operationsPerformed = true;
        }
        return operationsPerformed;
    }

    /** Drop the database when it exists; true when it was dropped (EF: EnsureDeleted). */
    async ensureDeleted() {
        if (await this.exists()) {
            await this.delete();
            return true;
        }
        return false;
    }

    /** The DDL that ensureCreated would run, as a script (EF: GenerateCreateScript). */
    async generateCreateScript() {
        const { PlannedSchema, planOn, statementText } = await import('./plannedSchema.js');
        await this.context._ensureReady();
        // The same calls as createTables(), on a stand-in for the context that
        // writes them down: this one goes on working meanwhile.
        const context = Object.create(this.context);
        const plan = new PlannedSchema(this.context, { empty: true });
        const statements = [];
        planOn(context, plan, (sql, params) => statements.push(statementText(sql, params, plan.dialect)));
        const schema = Object.assign(Object.create((await loadSchema()).prototype), { context, _dbEnsured: false, _ready: true });
        for (const entity of this.model) await schema.createTable(entity);
        await schema.finalize();
        await plan.settled();
        return statements.join('\n') + (statements.length ? '\n' : '');
    }

    /** True when the database is reachable (EF: CanConnect). */
    async canConnect() {
        try {
            return await this.exists();
        } catch (_) {
            return false;
        }
    }

    async _executeRows(sql) {
        const ctx = this.context;
        const engine = ctx._SQLEngine;
        if (ctx.isSQLite) return engine.db.prepare(sql).all();
        if (ctx.isMySQL) return await engine._runWithParams(sql, []);
        const r = await engine._runWithParams(sql, []);
        return r && r.rows ? r.rows : [];
    }

    async _executeScalar(sql) {
        const rows = await this._executeRows(sql);
        if (!rows || !rows.length) return null;
        const first = rows[0];
        return (first && typeof first === 'object') ? Object.values(first)[0] : first;
    }
}

/** EF: SqliteDatabaseCreator. */
class SqliteDatabaseCreator extends RelationalDatabaseCreator {
    /**
     * The database file, or null for an in-memory database. Resolved once and
     * remembered: delete() closes the connection, after which the engine can no
     * longer report its path, and exists() must still answer about the same file.
     */
    get dataSource() {
        if (this._dataSource !== undefined) return this._dataSource;
        const engine = this.context._SQLEngine;
        const name = engine && engine.db && engine.db.name ? engine.db.name : null;
        const conn = this.context._dbConfig && this.context._dbConfig.connection;
        this._dataSource = name || (typeof conn === 'string' ? conn : null);
        return this._dataSource;
    }

    /** Only an explicit in-memory database — an unknown path is NOT "in memory". */
    get isMemory() {
        const src = this.dataSource;
        return src === ':memory:' || (typeof src === 'string' && src.includes('mode=memory'));
    }

    async exists() {
        if (this.isMemory) return Boolean(this.context._SQLEngine);
        const src = this.dataSource;
        return src ? fs.existsSync(src) : false;
    }

    async create() {
        // Opening the connection makes the file. It is open since the context was
        // made, unless delete() closed it: then this context gets a new one.
        if (this.context._SQLEngine || !this.context.__sqliteOptions) return;
        this.context._openSqlite(this.context.__sqliteOptions);
        await this.context._reopened();
    }

    async hasTables() {
        const count = await this._executeScalar(
            `SELECT COUNT(*) FROM "sqlite_master" WHERE "type" = 'table' AND "rootpage" IS NOT NULL`);
        return Number(count) !== 0;
    }

    async delete() {
        const path = this.dataSource;
        if (this.isMemory) return this.context.close();      // it is gone with its connection; create() opens an empty one
        if (!path) return;
        try { await this.context.close(); } catch (_) { /* already closed */ }
        try { await this.context.constructor.closeDatabase(path); } catch (_) { /* another context is open on it */ }
        if (fs.existsSync(path)) fs.rmSync(path);
        for (const suffix of ['-wal', '-shm']) {
            if (fs.existsSync(path + suffix)) fs.rmSync(path + suffix);
        }
    }
}

/** EF: SqlServerDatabaseCreator, adapted to MySQL. */
class MySqlDatabaseCreator extends RelationalDatabaseCreator {
    get databaseName() {
        return this.context._dbConfig && this.context._dbConfig.database;
    }

    async exists() {
        const rows = await this._adminQuery(
            `SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${assertDatabaseName(this.databaseName)}'`);
        return !!(rows && rows.length);
    }

    async create() {
        const schema = await this.getSchema();
        await schema._createDatabaseFromConfig();
        await this._reconnect();
    }

    /**
     * Re-open the context's pool now that the database exists, and tell the context:
     * its original _initPromise rejected (the database was missing), or it was closed
     * by delete().
     */
    async _reconnect() {
        const schema = await this.getSchema();
        if (typeof schema._retryMySQLInit === 'function') {
            await schema._retryMySQLInit();
            await this.context._reopened();
        }
    }

    async hasTables() {
        const count = await this._executeScalar(
            `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()`);
        return Number(count) !== 0;
    }

    /**
     * Drop through an ADMIN connection with no database selected, after closing the
     * context's own pool — dropping the schema a live pool is pointed at leaves every
     * pooled connection referring to a database that no longer exists.
     */
    async delete() {
        const dbName = assertDatabaseName(this.databaseName);
        try { await this.context.close(); } catch (_) { /* already closed */ }
        await this.context.constructor._closeIdlePools('mysql', this.context._dbConfig);
        await this._adminQuery(`DROP DATABASE IF EXISTS \`${dbName}\``);
    }

    /** Run a statement on a connection that has no database selected; returns rows. */
    async _adminQuery(sql) {
        const config = this.context._dbConfig || {};
        const { default: MySQLAsyncClient } = await import('../mySQLConnect.js');
        const adminConfig = { ...config };
        delete adminConfig.database;
        delete adminConfig.type;
        const admin = new MySQLAsyncClient(adminConfig);
        await admin.connect();
        try {
            const pool = admin.getPool();
            if (!pool) return [];
            const [rows] = await pool.query(sql);
            return Array.isArray(rows) ? rows : [];
        } finally {
            await admin.close();
        }
    }
}

/** EF: NpgsqlDatabaseCreator. */
class PostgresDatabaseCreator extends RelationalDatabaseCreator {
    get databaseName() {
        return this.context._dbConfig && this.context._dbConfig.database;
    }

    async exists() {
        const rows = await this._adminQuery(
            `SELECT 1 FROM pg_database WHERE datname = '${assertDatabaseName(this.databaseName)}'`);
        return !!(rows && rows.length);
    }

    async create() {
        const schema = await this.getSchema();
        if (typeof schema._createPostgresDatabaseFromConfig === 'function') {
            await schema._createPostgresDatabaseFromConfig();
        }
        await this._reconnect();
    }

    /**
     * Re-open the context's pool now that the database exists, and tell the context:
     * its original _initPromise rejected (the database was missing), or it was closed
     * by delete().
     */
    async _reconnect() {
        const schema = await this.getSchema();
        if (typeof schema._retryPostgresInit === 'function') {
            await schema._retryPostgresInit();
            await this.context._reopened();
        }
    }

    async hasTables() {
        const count = await this._executeScalar(
            `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = current_schema()`);
        return Number(count) !== 0;
    }

    /**
     * Postgres refuses to drop the database the session is connected to
     * ("cannot drop the currently open database"), so this closes the context's
     * pool and drops from the `postgres` maintenance database, terminating any
     * other backend still attached — the same shape as EF's Npgsql provider and
     * as masterrecord's own _createPostgresDatabaseFromConfig().
     */
    async delete() {
        const dbName = assertDatabaseName(this.databaseName);
        try { await this.context.close(); } catch (_) { /* already closed */ }
        await this.context.constructor._closeIdlePools('postgres', this.context._dbConfig);
        await this._adminQuery(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
        await this._adminQuery(`DROP DATABASE IF EXISTS "${dbName}"`);
    }

    /** Run a statement on the `postgres` maintenance database. */
    async _adminQuery(sql) {
        const config = this.context._dbConfig || {};
        const { default: pg } = await import('pg');
        const adminPool = new pg.Pool({
            host: config.host || 'localhost',
            port: config.port || 5432,
            user: config.user,
            password: config.password || undefined,
            database: 'postgres',
            ssl: config.ssl || false,
        });
        try {
            const r = await adminPool.query(sql);
            return (r && r.rows) ? r.rows : [];
        } finally {
            await adminPool.end();
        }
    }
}

/** Resolve the database creator for a context's provider. */
function createDatabaseCreator(context, options = {}) {
    const dependencies = { context, ...options };
    if (context.isSQLite) return new SqliteDatabaseCreator(dependencies);
    if (context.isMySQL) return new MySqlDatabaseCreator(dependencies);
    if (context.isPostgres) return new PostgresDatabaseCreator(dependencies);
    throw new Error('masterrecord: no database creator for this provider (expected sqlite, mysql or postgres).');
}

export default RelationalDatabaseCreator;
export {
    RelationalDatabaseCreator,
    SqliteDatabaseCreator,
    MySqlDatabaseCreator,
    PostgresDatabaseCreator,
    createDatabaseCreator,
    assertDatabaseName,
};

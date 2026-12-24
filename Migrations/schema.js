// version 0.0.6
import pg from 'pg';
import MySQLAsyncClient from '../mySQLConnect.js';
import MySQLEngine from '../mySQLEngine.js';
import PostgresClient from '../postgresSyncConnect.js';
import sqliteQuery from './migrationSQLiteQuery.js';
import sqlquery from './migrationMySQLQuery.js';
import postgresQuery from './migrationPostgresQuery.js';
import { CONFIG_OF, triggerName } from '../QueryLanguage/postgresSearch.js';
import { advanceSequence } from '../QueryLanguage/postgresSequence.js';
import { _poolKey } from '../context.js';
import { wordsOf, mysqlColumnLine, mysqlDefinitionWithType, normalizeDropNotNullSpec, sqliteDropNotNull, mysqlDropNotNull, postgresDropNotNull } from './dropNotNull.js';
import { checkClause, columnOf, fieldOf, hasOwnColumn, sqliteCannotAdd } from './ddlClauses.js';
import { TEMP, sqliteTable, withColumn, withChangedColumn, rebuildStatements, runRebuild, scriptStatements, isUniqueIn, withoutColumn } from './sqliteRebuild.js';
import { checksIn, columnsOf, findChecks, hasCheck, isAuto, mysqlChecks, postgresObjects, withCheck, withNames, withoutChecks } from './checks.js';
import { sqliteForeignKeys, sqliteDropForeignKeys } from './sqliteForeignKeys.js';
import { foreignKeyOf, foreignKeysOfClass, keysIn, targetIn, withClause, withoutKeys } from './foreignKeys.js';
import { normalizeGuardSpec, createGuardStatements, dropGuardStatements, normalizeIndexPredicate, predicateSql, withColumns } from './guards.js';

const { Pool } = pg;

/** Does a column have a default, a value or an expression? */
const isDefaultOf = (column) => (column.default ?? null) !== null || !!column.defaultSql;

class schema{

    constructor(context){
        this.context = new context();
        this._dbEnsured = false;
    }

    /**
     * Wait for async database initialization (MySQL/PostgreSQL) to complete.
     * The context constructor fires off an async pool init that may not have
     * finished by the time migration methods run. This must be awaited before
     * accessing this.context._SQLEngine or this.context.db.
     *
     * For MySQL: if the init fails because the database doesn't exist yet,
     * create the database first, then retry the connection.
     */
    async _ensureReady(){
        if(this._ready){ return; }
        if(this.context && this.context._initPromise){
            try{
                await this.context._initPromise;
            }catch(err){
                const msg = err && (err.message || (err.context && err.context.originalError) || '');
                const msgStr = typeof msg === 'string' ? msg : '';
                // MySQL: "Unknown database 'X'"
                if(this.context.isMySQL && msgStr.includes('Unknown database')){
                    await this._createDatabaseFromConfig();
                    await this._retryMySQLInit();
                // PostgreSQL: 'database "X" does not exist'
                }else if(this.context.isPostgres && msgStr.includes('does not exist')){
                    await this._createPostgresDatabaseFromConfig();
                    await this._retryPostgresInit();
                }else{
                    throw err;
                }
            }
        }
        this._ready = true;
    }

    /**
     * Create MySQL database using stored config (no existing connection needed).
     * Used when the initial connection fails because the database doesn't exist.
     */
    async _createDatabaseFromConfig(){
        try{
            const config = this.context._dbConfig;
            if(!config || !config.database){ return; }
            const dbName = config.database;
            // Validate database name
            if(!/^[a-zA-Z0-9_-]+$/.test(dbName)){
                throw new Error(`Invalid database name: ${dbName}. Only alphanumeric characters, underscores, and hyphens are allowed.`);
            }
            // Connect without specifying database
            const adminConfig = { ...config };
            delete adminConfig.database;
            delete adminConfig.type;
            const admin = new MySQLAsyncClient(adminConfig);
            await admin.connect();
            const pool = admin.getPool();
            if(!pool){ return; }
            // Check and create
            const [rows] = await pool.execute(`SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?`, [dbName]);
            const exists = Array.isArray(rows) && rows.length > 0;
            if(!exists){
                await pool.execute(`CREATE DATABASE \`${dbName}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
                console.log(`[MySQL] Created database '${dbName}'`);
            }
            await admin.close();
            this._dbEnsured = true;
        }catch(err){
            console.error('[MySQL] Failed to create database:', err.message);
        }
    }

    /**
     * Retry MySQL init after database creation.
     * Re-runs __mysqlInit and stores the new promise.
     */
    async _retryMySQLInit(){
        const config = this.context._dbConfig;
        if(!config){ throw new Error('No MySQL config available for retry'); }

        // Check global pool cache first -- another context may have already retried
        const _pools = global.__MR_POOLS__;
        const key = _poolKey('mysql', config);

        if (_pools.has(key)) {
            const cached = _pools.get(key);
            cached.refCount++;
            if (cached.promise) {
                const result = await cached.promise;
                this.context._SQLEngine = result.engine;
                this.context.db = result.client;
            } else {
                this.context._SQLEngine = cached.engine;
                this.context.db = cached.client;
            }
            console.log('[MySQL] Reusing existing pool after database creation');
            return;
        }

        console.log('[MySQL] Retrying connection after database creation...');
        const client = new MySQLAsyncClient(config);
        await client.connect();
        const pool = client.getPool();
        this.context._SQLEngine = new MySQLEngine();
        this.context._SQLEngine.setDB(pool);
        this.context._SQLEngine.__name = 'mysql2';
        this.context.db = client;

        // Register in global pool cache so other contexts can reuse
        _pools.set(key, { client, engine: this.context._SQLEngine, refCount: 1, dbType: 'mysql' });
        console.log('[MySQL] Connection pool ready');
    }

    /**
     * Create PostgreSQL database using stored config (no existing connection needed).
     * Used when the initial connection fails because the database doesn't exist.
     */
    async _createPostgresDatabaseFromConfig(){
        try{
            const config = this.context._dbConfig;
            if(!config || !config.database){ return; }
            const dbName = config.database;
            // Validate database name
            if(!/^[a-zA-Z0-9_-]+$/.test(dbName)){
                throw new Error(`Invalid database name: ${dbName}. Only alphanumeric characters, underscores, and hyphens are allowed.`);
            }
            // Connect to default 'postgres' database to run CREATE DATABASE
            const adminConfig = {
                host: config.host || 'localhost',
                port: config.port || 5432,
                user: config.user,
                password: config.password,
                database: 'postgres',
                ssl: config.ssl || false
            };
            const adminPool = new Pool(adminConfig);
            // Check if database exists
            const result = await adminPool.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [dbName]);
            if(result.rows.length === 0){
                // CREATE DATABASE cannot use parameterized queries, but name is validated above
                await adminPool.query(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`);
                console.log(`[PostgreSQL] Created database '${dbName}'`);
            }
            await adminPool.end();
            this._dbEnsured = true;
        }catch(err){
            console.error('[PostgreSQL] Failed to create database:', err.message);
        }
    }

    /**
     * Retry PostgreSQL init after database creation.
     */
    async _retryPostgresInit(){
        const config = this.context._dbConfig;
        if(!config){ throw new Error('No PostgreSQL config available for retry'); }

        // Check global pool cache first -- another context may have already retried
        const _pools = global.__MR_POOLS__;
        const key = _poolKey('postgres', config);

        if (_pools.has(key)) {
            const cached = _pools.get(key);
            cached.refCount++;
            if (cached.promise) {
                const result = await cached.promise;
                this.context._SQLEngine = result.engine;
                this.context._SQLEngine.__name = 'pg';
                this.context.db = result.pool;
            } else {
                this.context._SQLEngine = cached.engine;
                this.context._SQLEngine.__name = 'pg';
                this.context.db = cached.pool;
            }
            console.log('[PostgreSQL] Reusing existing pool after database creation');
            return;
        }

        console.log('[PostgreSQL] Retrying connection after database creation...');
        const connection = new PostgresClient();
        await connection.connect(config);
        this.context._SQLEngine = connection.getEngine();
        this.context._SQLEngine.__name = 'pg';
        const pool = connection.getPool();
        this.context.db = pool;

        // Register in global pool cache so other contexts can reuse
        _pools.set(key, { pool, engine: this.context._SQLEngine, client: connection, refCount: 1, dbType: 'postgres' });
        console.log('[PostgreSQL] Connection pool ready');
    }

    async init(table){
        // Wait for async DB init (MySQL/PostgreSQL) before any operations
        await this._ensureReady();
        if(table){
            this.fullTable = table.___table;
            this._tableObj = table;
        }
    }

    /**
     * Every schema operation starts here: wait for the connection, then make
     * sure a dialect is active. A schema instance used from a script or a test
     * (outside `masterrecord update-database`) gets the same behaviour as one
     * the migration runner drives — it works, or it throws. It never logs and
     * carries on doing nothing.
     */
    async _readyFor(op){
        await this._ensureReady();
        if(!this.context || (!this.context.isSQLite && !this.context.isMySQL && !this.context.isPostgres)){
            throw new Error(`masterrecord: ${op} — no database dialect is active (the context has no database configured).`);
        }
    }

    /**
     * Make columns optional in place: drop their NOT NULL requirement and
     * change nothing else (type, default, data, other columns, indexes,
     * triggers and child rows all stay). Works on columns no model declares.
     * A column that is already nullable or does not exist is skipped.
     *
     * @param {{ tableName: string, name: string|string[], names?: string[], sqliteMethod?: 'auto'|'alter'|'schema-edit' }} spec
     * @returns {Promise<{ tableName: string, changed: string[], skipped: { name: string, reason: string }[], method: string|null }>}
     * @example await this.dropNotNull({ tableName: 'OidcClient', name: ['client_secret_hash', 'client_secret_salt'] });
     */
    async dropNotNull(spec){
        await this._readyFor('dropNotNull');
        const { tableName, names } = normalizeDropNotNullSpec(spec);
        let result;
        const planned = this.context._SQLEngine && this.context._SQLEngine.planned;
        if(planned){
            // A script: the statements only (plannedSchema.js).
            result = await planned.dropNotNull(tableName, names, (sql) => this.context._execute(sql));
        } else if(this.context.isSQLite){
            const db = this.context._SQLEngine && this.context._SQLEngine.db;
            if(!db || typeof db.prepare !== 'function'){
                throw new Error('masterrecord: dropNotNull — the SQLite connection is not open.');
            }
            result = sqliteDropNotNull(db, tableName, names, { method: (spec && spec.sqliteMethod) || 'auto' });
        } else {
            const engine = this.context._SQLEngine;
            const query = async (sql, params) => {
                const rows = await engine.query(sql, params);
                return Array.isArray(rows) ? rows : [];
            };
            const execute = (sql) => this.context._execute(sql);
            result = this.context.isMySQL
                ? await mysqlDropNotNull(query, execute, tableName, names)
                : await postgresDropNotNull(query, execute, tableName, names);
        }
        if(process.env.MR_SILENT_MIGRATIONS !== 'true'){
            const parts = [];
            if(result.changed.length) parts.push(`now optional: ${result.changed.join(', ')}`);
            for(const s of result.skipped) parts.push(`${s.name} skipped (${s.reason})`);
            console.log(`[masterrecord:migration] dropNotNull ${tableName} — ${parts.join('; ')}`);
        }
        return result;
    }
    
    // create obj to convert into create sql
    async addColumn(table){
        // Ensure the async DB init (MySQL/Postgres) has completed before we
        // read dialect flags / run DDL — matches createTable(), which always
        // did this. (addColumn/dropColumn previously skipped it.)
        await this._ensureReady();

        // FAIL LOUDLY instead of silently skipping. An older generated
        // migration re-derives its column from a live diff (`table.<col>`) at
        // apply time; when the committed snapshot is already AHEAD of THIS
        // database the diff is empty and `table` is undefined — which used to
        // hit a silent `if(table){…}` guard, mark the migration applied, and
        // never add the column. (Newer migrations bake the full spec inline,
        // so this only guards legacy/edge cases.)
        if(!table || !table.tableName || !table.name || !table.type){
            throw new Error(
                `masterrecord: addColumn received an incomplete column definition (${JSON.stringify(table)}). ` +
                `This usually means the committed snapshot is already ahead of this database, so the migration ` +
                `could not re-derive the column from the diff. Regenerate the migration (it now bakes the full ` +
                `column spec inline) or apply it against a database whose snapshot matches.`
            );
        }
        if(!this.context.isSQLite && !this.context.isMySQL && !this.context.isPostgres){
            throw new Error('masterrecord: addColumn — no database dialect is active (context not initialized).');
        }

        // Idempotency: skip if the column already exists — symmetric with
        // dropColumn's skip-if-gone and createTable's IF NOT EXISTS. None of
        // SQLite/MySQL support `ADD COLUMN IF NOT EXISTS`, so probe the live
        // schema instead. getTableInfo throws on a real introspection error
        // (1.2.0), so a genuine failure still aborts loudly; only a clean
        // "column already present" result short-circuits. This makes
        // re-running a migration safe and reduces the per-migration guards to
        // belt-and-suspenders.
        const _engine = this.context._SQLEngine;
        if (_engine && typeof _engine.getTableInfo === 'function') {
            const dbColumn = (table.relationshipType === 'belongsTo' && table.foreignKey) ? table.foreignKey : table.name;
            const existingCols = await _engine.getTableInfo(table.tableName);
            const alreadyExists = Array.isArray(existingCols) && existingCols.some(c => c && c.name === dbColumn);
            if (alreadyExists) {
                if (process.env.MR_SILENT_MIGRATIONS !== 'true') {
                    console.log(`[masterrecord:migration] addColumn skipped — ${table.tableName}.${dbColumn} already exists`);
                }
                return;
            }
            // Only for a table that this run made: on any other the column has to come, whatever happens to it later.
            if (this._madeHere(table.tableName)) {
                const now = await this._columnsNow(table.tableName, [dbColumn], [table.computedSql, table.check]);
                const later = now.name(dbColumn);
                // SQL that names it needs it. Then renameColumn() puts it in the place of the one that is there.
                if (later !== dbColumn && !(await this._ahead.names([dbColumn, later], now.renamedBy(dbColumn)))) {
                    if (process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] addColumn skipped — ${table.tableName}.${dbColumn} is there as ${later}`);
                    return;
                }
                // One that goes itself comes and goes as it did; not when what it is worked out from never comes.
                if (now.gone && now.gone.text) return now.skip('addColumn');
                table = { ...table, computedSql: now.text(table.computedSql), check: now.text(table.check) };
            }
        }

        // A new belongsTo column gets a FOREIGN KEY constraint (unless the
        // relationship is excluded from migrations). SQLite: inline REFERENCES,
        // and the table is made again for a column with a default, which SQLite
        // does not add to a table that has rows. MySQL/Postgres: ADD CONSTRAINT
        // after the column, now or deferred to finalize().
        const fkRef = foreignKeyOf(this.context.__entities, table, table.tableName);
        if (fkRef && this.context.isSQLite) {
            Object.defineProperty(table, '__fkRef', { value: fkRef, enumerable: false, writable: true, configurable: true });
        }

        if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                if(sqliteCannotAdd(table) || (fkRef && ((table.default ?? null) !== null || table.defaultSql))){
                    // The rows that are there get the value too, as on MySQL and PostgreSQL.
                    await this._sqliteRebuild(table.tableName, (sql, columns) => ({
                        create: withColumn(sql, queryBuilder.columnDefinition(table)),
                        copy: columns.filter(c => !c.hidden).map(c => ({ column: c.name, value: `[${c.name}]` })),
                    }));
                } else {
                    await this.context._execute(queryBuilder.addColum(table));
                }
            }

            if(this.context.isMySQL){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.addColum(table);
                await this.context._execute(query);
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.addColum(table);
                await this.context._execute(query);
            }

        if (fkRef && !this.context.isSQLite) {
            await this._addForeignKeyNowOrDefer(fkRef);
        }
        if (fkRef) await this._indexForeignKey(fkRef);
    }

    async dropColumn(table){
        await this._readyFor('dropColumn');
        // Fail loudly rather than silently skipping (see addColumn) — a drift
        // between the committed snapshot and this database can leave the
        // migration's re-derived `table.<col>` undefined.
        if(!table || !table.tableName || !table.name){
            throw new Error(
                `masterrecord: dropColumn received an incomplete column definition (${JSON.stringify(table)}). ` +
                `The committed snapshot may be ahead of this database. Regenerate the migration (it now bakes the ` +
                `full column spec inline) or apply it against a database whose snapshot matches.`
            );
        }
        const taker = await this._takerOf(table.tableName, table.name);
        if(taker){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] dropColumn skipped — ${table.tableName}.${table.name} is ${taker.name} already, which gets that name in ${taker.migration}`);
            return;
        }
        this._madeHere(table.tableName)?.delete(table.name.toLowerCase());
        // Works with or without init(table): the drop needs only the table and
        // column names, so a schema used from a script does the same as one the
        // migration runner drives (it used to log "Must call the addTable
        // function." and do nothing).

        // Neither SQLite nor MySQL supports `IF EXISTS` on DROP COLUMN
        // (MySQL never has — that is MariaDB syntax), so emulate it for
        // both: probe the live schema and bail out if the column is
        // already gone. Only Postgres emits the clause in its DDL.
        if(this.context.isSQLite || this.context.isMySQL){
            if (typeof this.context._SQLEngine.getTableInfo === 'function') {
                const cols = await this.context._SQLEngine.getTableInfo(table.tableName);
                const exists = Array.isArray(cols) && cols.some(c => c && (c.name === table.name || c.COLUMN_NAME === table.name));
                if (!exists) {
                    return;
                }
            }
        }

        if(this.context.isSQLite){
            // The foreign key of a belongsTo() stands in the table's text and names the column.
            await this._sqliteForeignKeysGo(table.tableName, table.name);
            // SQLite refuses to drop a column an index still covers
            // ("error in index … after drop column"). Drop those indexes
            // first, as PostgreSQL does on its own.
            if (this.context.database && typeof this.context.database.listIndexes === 'function') {
                for (const index of await this.context.database.listIndexes(table.tableName)) {
                    // An index a UNIQUE constraint made (sqlite_autoindex_*) cannot be dropped on its own.
                    // A partial index can name the column in its condition alone.
                    if (index.origin === 'index' && (index.columns.includes(table.name) || (index.predicate && wordsOf(index.predicate).has(table.name.toLowerCase())))) {
                        if (!/^[A-Za-z0-9_]+$/.test(index.name)) throw new Error(`masterrecord: cannot drop index '${index.name}'.`);
                        await this.context._execute(`DROP INDEX IF EXISTS [${index.name}]`);
                    }
                }
            }
            // Nor does it drop one that is UNIQUE in the text of the table. Without that text SQLite says so itself.
            const { sql: text } = await this._sqliteTable(table.tableName).catch(() => ({}));
            if(text && isUniqueIn(text, table.name)){
                await this._sqliteLeftOver(table.tableName);
                const stays = (c) => c.name.toLowerCase() !== table.name.toLowerCase();
                await this._sqliteRebuild(table.tableName, (sql, live) => ({
                    create: withoutColumn(sql, table.name), dropped: table.name,
                    copy: live.filter(c => stays(c) && !c.hidden).map(c => ({ column: c.name, value: `[${c.name}]` })),
                }));
            } else {
                await this.context._execute(new sqliteQuery().dropColumn(table));
            }
        }

        if(this.context.isMySQL){
            // MySQL refuses to drop a column that a foreign key needs; PostgreSQL takes the key along.
            for (const key of typeof this.context._SQLEngine.getForeignKeys === 'function' ? await this.context._SQLEngine.getForeignKeys(table.tableName) : []) {
                if (key.column.toLowerCase() === table.name.toLowerCase()) await this.dropForeignKey({ tableName: table.tableName, name: key.name });
            }
            // MySQL keeps a unique index over the columns that stay, and refuses the drop
            // when their values repeat. PostgreSQL and SQLite take such an index along.
            if (this.context.database && typeof this.context.database.listIndexes === 'function') {
                for (const index of await this._mysqlIndexes(table.tableName)) {
                    if (index.unique && index.columns.length > 1 && index.columns.includes(table.name)) await this.dropIndex({ tableName: table.tableName, indexName: index.name });
                }
            }
            var queryBuilder = new sqlquery();
            var query = queryBuilder.dropColumn(table);
            await this.context._execute(query);
        }

        if(this.context.isPostgres){
            var queryBuilder = new postgresQuery();
            var query = queryBuilder.dropColumn(table);
            await this.context._execute(query);
        }
    }
    
    async createTable(table){
        // Ensure async DB init is complete (safety net for older migrations
        // that call this.init(table) without await)
        await this._readyFor('createTable');

        if(table){
            // If table exists, run sync instead of blind create
            const tableName = table.__name;
            if(this.context._SQLEngine.tableExists && await this.context._SQLEngine.tableExists(tableName)){
                await this.syncTable(table);
            } else {
                // A declared index the engine refuses (a `where` on MySQL) fails
                // before the table is made, not after it.
                const compositeIndexes = (table.__compositeIndexes || []).map(({ name, columns, unique, where }) =>
                    ({ tableName, columns, indexName: name, unique, where }));
                for(const index of compositeIndexes){
                    const checked = this._indexWithPredicate(index);
                    if(this.context.isMySQL) new sqlquery().createCompositeIndex(checked);
                }

                await this._prepareOwnSchema(tableName);

                // Resolve FOREIGN KEY constraints for this table's belongsTo
                // columns (EF always creates FK constraints for relationships).
                // SQLite: emitted inline in CREATE TABLE (it cannot ADD
                // CONSTRAINT later). MySQL/Postgres: added AFTER the table via
                // ALTER TABLE ... ADD CONSTRAINT — immediately if the referenced
                // table already exists, otherwise deferred to finalize() (run at
                // the end of the migration) so table creation order and cycles
                // never matter.
                const foreignKeys = this._foreignKeysFor(table);
                Object.defineProperty(table, '__foreignKeys', { value: foreignKeys, enumerable: false, writable: true, configurable: true });

                if(this.context.isSQLite){
                                        var queryBuilder = new sqliteQuery();
                    var query = queryBuilder.createTable(table);
                    await this.context._execute(query);
                }

                if(this.context.isMySQL){
                                        var queryBuilder = new sqlquery();
                    var query = queryBuilder.createTable(table);
                    await this.context._execute(query);
                }

                if(this.context.isPostgres){
                                        var queryBuilder = new postgresQuery();
                    var query = queryBuilder.createTable(table);
                    await this.context._execute(query);
                }

                if(!this.context.isSQLite){
                    for(const fk of foreignKeys){
                        await this._addForeignKeyNowOrDefer(fk);
                    }
                }
                for(const fk of foreignKeys) await this._indexForeignKey(fk);

                // Create indexes for columns that have .index() defined
                for(const key of Object.keys(table)){
                    if(typeof table[key] === "object" && table[key].indexes && !key.startsWith('__')){
                        const columnName = columnOf(table[key]);
                        for(const indexName of table[key].indexes){
                            const indexInfo = {
                                tableName: tableName,
                                columnName: columnName,
                                indexName: indexName
                            };
                            await this.createIndex(indexInfo);
                        }
                    }
                }

                // Create composite indexes
                for(const index of compositeIndexes) await this.createCompositeIndex(index);

                if(this._ahead) this._ahead.made.set(tableName.toLowerCase(), new Map((await this.context._SQLEngine.getTableInfo(tableName)).map(c => [c.name.toLowerCase(), fieldOf(table, c.name)])));
            }
        }else{
            console.log("Table that you're trying to create is undefined. Please check if there are any changes that need to be made");
        }
    }

    /**
     * PostgreSQL with `schema: 'x'`: the schema is there (an open connection can
     * outlive it), and the table is made in it. Until 1.54.1 the context used the
     * one of the same name in `public`: say so when there is one, because an app
     * that kept its rows there starts with an empty table here.
     */
    async _prepareOwnSchema(tableName){
        const schemaName = this.context.isPostgres && this.context._SQLEngine.ownSchema;
        if(!schemaName) return;
        await this.context._SQLEngine.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
        if(process.env.MR_SILENT_MIGRATIONS === 'true') return;
        const found = await this.context._SQLEngine.query("SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = $1", [tableName]);
        if(found.length){
            console.log(`[masterrecord:migration] '${tableName}' is made in the schema '${schemaName}'; 'public' has a table of that name too, which this context no longer uses (searchPath: '${schemaName},public' uses it).`);
        }
    }

    // Compute diffs and apply minimal changes
    async syncTable(table){
        const engine = this.context._SQLEngine;
        const tableName = table.__name;
        const existing = engine.getTableInfo ? await engine.getTableInfo(tableName) : [];
        // Build a set of existing columns (sqlite: name, mysql: name)
        const existingNames = new Set((existing || []).map(c => (c.name || c.COLUMN_NAME))); // both engines map to name
        // Add missing columns only (safe path)
        let sqliteForceRebuild = false;
        for (var key in table) {
            // Skip metadata properties (indexes, __compositeIndexes, __name, etc.)
            if(key === 'indexes' || key.startsWith('__')) continue;
            if(typeof table[key] === 'object' && !Array.isArray(table[key])){
                const col = table[key];
                // Skip if missing name/type (not a valid column definition)
                if(!col.name || !col.type) continue;
                // Skip relationships
                if(col.type === 'hasOne' || col.type === 'hasMany' || col.type === 'hasManyThrough' || hasOwnColumn(table, key)) continue;
                const colName = (col.relationshipType === 'belongsTo' && col.foreignKey) ? col.foreignKey : col.name;
                if(!existingNames.has(colName)){
                    // add column — carry the WHOLE definition, not just the
                    // name/type. Dropping `nullable`/`unique`/`default` here
                    // made every synced column NOT NULL (columnMapping treats a
                    // missing `nullable` as false), so a later insert that left
                    // the column empty failed against a column the entity had
                    // declared optional.
                    const newCol = {
                        ...col,
                        tableName: tableName,
                        name: colName
                    };
                    // MySQL path uses addColum with realDataType
                    if(this.context.isSQLite){
                        // A generated (computed) column cannot be ADDed as STORED in
                        // SQLite — rebuild the table from the definition instead
                        // (EF's SQLite provider rebuilds for unsupported ALTERs).
                        if (col.computedSql) { sqliteForceRebuild = true; continue; }
                                                var queryBuilder = new sqliteQuery();
                        // Build a conservative column add (no NOT NULL without default)
                        const add = queryBuilder.addColum({ tableName, name: colName });
                        await this.context._execute(add);
                    }
                    if(this.context.isMySQL){
                                                var queryBuilder = new sqlquery();
                        newCol.realDataType = queryBuilder.typeManager(col.type, col.typeSize);
                        const query = queryBuilder.addColum(newCol);
                        await this.context._execute(query);
                    }
                    if(this.context.isPostgres){
                                                var queryBuilder = new postgresQuery();
                        newCol.realDataType = queryBuilder.typeManager(col.type, col.typeSize);
                        const query = queryBuilder.addColum(newCol);
                        await this.context._execute(query);
                    }
                }
            }
        }
        // Detect modifications (nullable/default/type)
        const desiredCols = [];
        for (var key in table) {
            if(key === 'indexes' || key.startsWith('__')) continue;
            if(typeof table[key] === 'object' && !Array.isArray(table[key])){
                const col = table[key];
                if(!col.name || !col.type) continue;
                if(col.type === 'hasOne' || col.type === 'hasMany' || col.type === 'hasManyThrough' || hasOwnColumn(table, key)) continue;
                const colName = (col.relationshipType === 'belongsTo' && col.foreignKey) ? col.foreignKey : col.name;
                desiredCols.push({ name: colName, col });
            }
        }

        const needRebuildSQLite = () => {
            if(!this.context.isSQLite) return false;
            if(sqliteForceRebuild) return true;
            const sqliteBuilder = new sqliteQuery();
            const byName = {};
            for(const row of existing){ byName[row.name] = row; }
            for(const d of desiredCols){
                const row = byName[d.name];
                if(!row) continue;
                const notnull = row.notnull === 1;
                const desiredNotNull = d.col.nullable === false;
                // compare default (normalize quotes)
                const exDefRaw = row.dflt_value == null ? null : String(row.dflt_value);
                let exDef = exDefRaw;
                if(typeof exDef === 'string' && exDef.length >= 2 && exDef.startsWith("'") && exDef.endsWith("'")){
                    exDef = exDef.slice(1, -1);
                }
                // defaultSql() is an expression: compare it to the stored
                // expression text (SQLite keeps it verbatim, possibly parenthesized).
                const normExpr = (s) => s == null ? null : String(s).trim().replace(/^\((.*)\)$/s, '$1').trim().toUpperCase();
                const hasDefaultSql = d.col.default == null && d.col.defaultSql != null;
                const dsDef = hasDefaultSql ? normExpr(d.col.defaultSql) : (d.col.default == null ? null : String(d.col.default));
                const exCmp = hasDefaultSql ? normExpr(exDefRaw) : exDef;
                if(desiredNotNull !== notnull) return true;
                if(exCmp !== dsDef) return true;
                // Type change at SQLite's AFFINITY level. Compare the resolved
                // SQLite type of the desired column to the existing column's
                // declared type. This catches ANY real change (integer->text,
                // float->text, …) — the previous hardcoded boolean/string/
                // integer checks missed most — while treating same-affinity
                // changes (string->text, both TEXT; int->bigint, both INTEGER)
                // as a no-op so we don't rebuild unnecessarily.
                const desiredResolved = sqliteBuilder.resolveColumnType(d.col.type).toUpperCase();
                const existingResolved = String(row.type || '').toUpperCase();
                if(existingResolved && desiredResolved !== existingResolved){
                    return true;
                }
            }
            return false;
        };

        if(this.context.isMySQL){
            // Apply MODIFY for defaults/nullability
                        var queryBuilder = new sqlquery();
            const byName = {};
            for(const row of existing){ byName[row.name || row.COLUMN_NAME] = row; }
            for(const d of desiredCols){
                const row = byName[d.name];
                if(!row) continue;
                const desiredNotNull = d.col.nullable === false;
                const existingNullable = (row.is_nullable || row.IS_NULLABLE || '').toString().toUpperCase() === 'YES';
                // default normalize
                const dsDef = d.col.default;
                let exDef2 = row.dflt_value || row.COLUMN_DEFAULT;
                if(typeof exDef2 === 'string' && exDef2.length >= 2 && exDef2.startsWith("'") && exDef2.endsWith("'")){
                    exDef2 = exDef2.slice(1, -1);
                }
                const differsNull = (desiredNotNull === true && existingNullable === true) || (desiredNotNull !== true && existingNullable === false);
                const differsDef = (dsDef ?? null) !== (exDef2 ?? null);
                if(differsNull || differsDef){
                    const type = queryBuilder.typeManager(d.col.type, d.col.typeSize);
                    const nullPart = desiredNotNull ? 'NOT NULL' : 'NULL';
                    let defPart = '';
                    if(dsDef !== undefined && dsDef !== null){
                        if(d.col.type === 'boolean'){
                            defPart = ` DEFAULT ${queryBuilder.boolType(dsDef)}`;
                        } else if(d.col.type === 'integer' || d.col.type === 'float' || d.col.type === 'decimal'){
                            defPart = ` DEFAULT ${dsDef}`;
                        } else {
                            const esc = String(dsDef).replace(/'/g, "''");
                            defPart = ` DEFAULT '${esc}'`;
                        }
                    } else {
                        defPart = ' DEFAULT NULL';
                    }
                    // Backtick-quote the identifiers so a reserved word (e.g. a
                    // column named `key`, `order`, `group`) doesn't produce a
                    // syntax error. createTable, addColumn (via the builder) and
                    // the Postgres branch below all quote; this inline MODIFY was
                    // the one path that didn't.
                    const alter = `ALTER TABLE \`${tableName}\` MODIFY COLUMN \`${d.name}\` ${type} ${nullPart}${defPart}`;
                    await this.context._execute(alter);
                }
            }
        }

        if(this.context.isPostgres){
            // Reconcile nullability and defaults, the way the MySQL branch
            // above does. Without this a column that was created NOT NULL by
            // an older sync stayed NOT NULL forever, even though the entity
            // declared it optional.
            const byName = {};
            for(const row of existing){ byName[row.name] = row; }
            for(const d of desiredCols){
                const row = byName[d.name];
                if(!row) continue;
                if(d.col.primary) continue;              // never touch the key
                const desiredNotNull = d.col.nullable === false;
                const existingNullable = String(row.is_nullable || '').toUpperCase() === 'YES';
                if(desiredNotNull && existingNullable){
                    // Only safe when no row would violate it; Postgres tells us
                    // by failing, and a failure here must not abort the deploy.
                    try {
                        await this.context._execute(`ALTER TABLE "${tableName}" ALTER COLUMN "${d.name}" SET NOT NULL`);
                    } catch (e) {
                        if(process.env.MR_SILENT_MIGRATIONS !== 'true'){
                            console.log(`[masterrecord:sync] could not set NOT NULL on ${tableName}.${d.name}: ${e.message}`);
                        }
                    }
                } else if(!desiredNotNull && !existingNullable){
                    await this.context._execute(`ALTER TABLE "${tableName}" ALTER COLUMN "${d.name}" DROP NOT NULL`);
                }
            }
        }

        if(needRebuildSQLite()){
            var queryBuilder = new sqliteQuery();

            await this._sqliteLeftOver(tableName);

            // The rebuilt table must keep its FOREIGN KEY constraints.
            Object.defineProperty(table, '__foreignKeys', { value: this._foreignKeysFor(table), enumerable: false, writable: true, configurable: true });
            await this._sqliteRebuild(tableName, (_sql, columns) => {
                const oldNames = new Set(columns.map(r => r.name));
                const newNames = new Set(desiredCols.map(d => d.name));
                return {
                    create: queryBuilder.createTable(table),
                    gone: [...oldNames].filter(name => !newNames.has(name)),
                    // Computed (generated) columns cannot be inserted into — the
                    // rebuilt table derives them again.
                    copy: desiredCols.filter(d => oldNames.has(d.name) && !d.col.computedSql).map(d => ({ column: d.name, value: this._sqliteValue(d.name, d.col) })),
                };
            });
        }
    }

    /** SQLite: a run of 1.60.1 or older that died while it made a table again. Its data is the real data. */
    async _sqliteLeftOver(tableName){
        const columns = await this.context._SQLEngine.getTableInfo(TEMP);
        if(!columns || !columns.length) return;
        const builder = new sqliteQuery();
        await this.context._execute(builder.dropTable(tableName));
        await this.context._execute(builder.renameTable({ tableName: TEMP, newName: tableName }));
    }

    /**
     * SQLite: the value that a column takes along when its table is made again. One that is
     * NOT NULL now may hold NULLs in rows written before it was required. Copying those verbatim
     * fails the constraint and costs the whole table, so they take the column's default — or a
     * typed zero value when it has none.
     */
    _sqliteValue(name, col){
        if(col.nullable !== false) return `[${name}]`;
        let fallback = col.default;
        if(fallback == null){
            const t = String(col.type || '').toLowerCase();
            fallback = col.defaultSql ? `(${col.defaultSql})`
                : (t === 'integer' || t === 'float' || t === 'decimal' || t === 'boolean') ? 0 : "''";
        } else if(typeof fallback === 'string'){
            fallback = `'${fallback.replace(/'/g, "''")}'`;
        }
        return `COALESCE([${name}], ${fallback})`;
    }

    /** SQLite: a table as it is, its text and that of its indexes and triggers. */
    async _sqliteTable(tableName){
        const engine = this.context._SQLEngine;
        return engine.planned ? engine.planned.sqliteTable(tableName) : sqliteTable(engine.db, tableName);
    }

    /**
     * SQLite: make a table again, with its indexes and triggers (sqliteRebuild.js).
     * `to(sql, columns)` gets the table as it is and says how the new one is, or null when that is the same.
     */
    async _sqliteRebuild(tableName, to){
        const engine = this.context._SQLEngine;
        const table = await this._sqliteTable(tableName);
        const wanted = to(table.sql, await engine.getTableInfo(tableName));
        if(!wanted) return;
        const { statements, lost } = rebuildStatements(tableName, table, { ...wanted, gone: wanted.dropped ? [wanted.dropped] : wanted.gone });
        // As SQLite says of any other column: the trigger would refuse every row from now on.
        const trigger = wanted.dropped && lost.find(({ type }) => type === 'trigger');
        if(trigger) throw new Error(`masterrecord: dropColumn — the trigger '${trigger.name}' uses ${tableName}.${wanted.dropped}. Drop it first: dropGuard() and dropFullTextIndex() do that for theirs.`);
        for(const { type, name } of lost){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] ${type} ${name} goes: ${tableName} no longer has a column that it uses`);
        }
        if(!engine.planned) return runRebuild(engine.db, tableName, statements, (sql) => engine._execute(sql));
        // A script: the statements only (plannedSchema.js).
        const [keys] = await engine.query('PRAGMA foreign_keys');
        const keysOn = Boolean(keys && keys.foreign_keys);
        for(const statement of [...(keysOn ? ['PRAGMA foreign_keys = OFF'] : []), ...scriptStatements(tableName, statements), ...(keysOn ? ['PRAGMA foreign_keys = ON'] : [])]) await this.context._execute(statement);
        // Does SQLite take the new table? Better an error here than in the script.
        await engine.planned.sqliteTable(tableName);
    }


    async dropTable(table){
        await this._readyFor('dropTable');
        if(table){
            if(this._ahead) this._ahead.made.delete(String(table.__name).toLowerCase());
            if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                var query = queryBuilder.dropTable(table.__name);
                await this.context._execute(query);
            }

            if(this.context.isMySQL){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.dropTable(table.__name);
                await this.context._execute(query);
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.dropTable(table.__name);
                await this.context._execute(query);
            }
        }
    }

    /** Create the database the context names, when the server does not have it. SQLite has nothing to create: its file is made on open. */
    async createDatabase(){
        return this.context && this.context.isPostgres ? this._createPostgresDatabaseFromConfig() : this._createDatabaseFromConfig();
    }

    // Alias for consistency with user expectation
    createdatabase(table){
        return this.createDatabase(table);
    }


    /**
     * Change a column to what is given: { tableName, name, type, nullable, unique, default, defaultSql,
     * computedSql, computedStored }, or the same with the column in `table`. A rule (check()) stays
     * as it is; dropCheck() and addCheck() change that.
     */
    async alterColumn(table){
        await this._readyFor('alterColumn');
        if(!table || !table.tableName || !(table.table || table).name){
            throw new Error(`masterrecord: alterColumn requires { tableName, name, type, ... } (or { tableName, table: {...} }), got ${JSON.stringify(table)}`);
        }
        // Works with or without init(table) (see dropColumn).
        const { tableName } = table;
        let column = { ...(table.table || table), tableName };
        const name = columnOf(column);
        const now = await this._columnsNow(tableName, [name], [column.computedSql]);
        if(now.gone) return now.skip('alterColumn');
        // In a new database it is as today already. What it was in between may not go with the other columns, or with its indexes.
        const made = this._madeHere(tableName)?.get(now.name(name).toLowerCase());
        const next = made && await this._later(tableName, change => ['alterColumn', 'dropColumn'].includes(change.call) && [name, now.name(name)].some(one => one.toLowerCase() === change.name.toLowerCase()));
        if(next){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] alterColumn skipped — ${next.migration} changes ${tableName}.${name} again`);
            return;
        }
        column = { ...column, name: now.name(name), ...(column.foreignKey ? { foreignKey: now.name(name) } : {}), ...(column.computedSql ? { computedSql: now.text(column.computedSql) } : {}) };

        // No migration says that a default() came before 1.60.3, and all of them say `unique: false`. So the last one
        // that changes the column takes neither away from what the class says today.
        const keepsDefault = made && isDefaultOf(made) && made.type === column.type && !isDefaultOf(column) && !column.computedSql;
        const keepsUnique = made && made.unique && column.unique === false;
        if(keepsDefault || keepsUnique){
            column = { ...column, ...(keepsDefault ? { default: made.default, defaultSql: made.defaultSql } : {}), ...(keepsUnique ? { unique: true } : {}) };
        }

        // One that is primary is unique as it is.
        if(column.primary) delete column.unique;
        const before = column.unique === undefined ? [] : await this._uniquesOver(tableName, column.name);
        if(column.unique && !before.length && !column.computedSql) await this._refuseTwice(tableName, column.name);

        if(this.context.isSQLite) await this._sqliteAlterColumn(tableName, column);
        if(this.context.isMySQL) await this._mysqlAlterColumn(tableName, column, before);
        if(this.context.isPostgres) await this._postgresAlterColumn(tableName, column);

        if(column.unique !== false || !before.length || process.env.MR_SILENT_MIGRATIONS === 'true') return;
        const [left] = await this._uniquesOver(tableName, column.name);
        if(left) console.log(`[masterrecord:migration] alterColumn — ${tableName}.${column.name} is unique still: the index ${left.name} was not made by unique()`);
    }

    /** The unique indexes of a column alone, over all of its values. */
    async _uniquesOver(tableName, column){
        if(typeof this.context.database?.listIndexes !== 'function') return [];
        const small = (word) => String(word).toLowerCase();
        const indexes = this.context.isMySQL ? await this._mysqlIndexes(tableName) : await this.context.database.listIndexes(tableName);
        return indexes.filter(index => index.unique && !index.predicate && index.keys.length === 1 && index.keys[0].prefixLength === null && small(index.keys[0].column) === small(column));
    }

    /** An error when a value is in more than one row: then the column cannot be unique. The database says so too, but not where. */
    async _refuseTwice(tableName, column){
        if(this.context._SQLEngine.planned) return;     // a script: the database that it runs on refuses
        const q = this.context.isPostgres ? (name) => `"${name}"` : (name) => `\`${name}\``;
        // PostgreSQL does not compare one JSON with another.
        const { data_type: type } = this.context.isPostgres ? (await this.context._SQLEngine.getTableInfo(tableName)).find(c => c.name === column) || {} : {};
        const value = type === 'json' ? `${q(column)}::text` : q(column);
        const [found] = await this.context.query(`SELECT COUNT(*) AS n FROM (SELECT ${value} FROM ${q(tableName)} WHERE ${q(column)} IS NOT NULL GROUP BY ${value} HAVING COUNT(*) > 1) twice`, []);
        const n = Number(found?.n);
        if(n) throw new Error(`masterrecord: alterColumn — ${tableName}.${column} cannot be unique: ${n} value${n === 1 ? '' : 's'} of it ${n === 1 ? 'is' : 'are'} in more than one row. No row was changed. Change those rows first, and run the migration again.`);
    }

    /**
     * SQLite has no ALTER COLUMN: the table is made again with the column as it is given, and all else
     * as it was. Nothing happens when that changes nothing: string and text are both TEXT. As on the
     * other databases it stays unique, and the primary key, when that is not mentioned.
     * When only the name and the type are given, the rest of the column is that of the class.
     * To make a column optional without this, use dropNotNull().
     */
    async _sqliteAlterColumn(tableName, column){
        const columns = await this.context._SQLEngine.getTableInfo(tableName);
        const isIt = (c) => c.name.toLowerCase() === column.name.toLowerCase();
        if(columns.length && !columns.some(isIt)) throw new Error(`masterrecord: alterColumn — the table '${tableName}' has no column '${column.name}'.`);
        if(column.nullable === undefined){
            const entity = (this.context.__entities || []).find(e => e && e.__name === tableName)
                || (this._tableObj && this._tableObj[tableName])
                || (this.fullTable && this.fullTable[tableName]);
            if (!entity || !entity.__name) {
                throw new Error(
                    `masterrecord: alterColumn could not resolve the full schema for table '${tableName}' ` +
                    `to rebuild it on SQLite. Ensure the context registers this entity (dbset), or say \`nullable\` too.`
                );
            }
            return this.syncTable(entity);
        }
        await this._sqliteLeftOver(tableName);
        const { check: _check, ...definition } = column;
        const stay = [...(column.unique === undefined ? ['UNIQUE'] : []), ...(column.primary === undefined ? ['PRIMARY'] : [])];
        await this._sqliteRebuild(tableName, (sql, live) => {
            const create = withChangedColumn(sql, column.name, (inKey) => new sqliteQuery().columnDefinition(definition, inKey), stay);
            if(create === sql) return null;
            return {
                create,
                // What the database works out it works out again; a column that it no longer does keeps the values.
                copy: live.filter(c => (isIt(c) ? !column.computedSql : !c.hidden)).map(c => ({ column: c.name, value: isIt(c) ? this._sqliteValue(c.name, column) : `[${c.name}]` })),
            };
        });
    }

    /**
     * MySQL: each MODIFY COLUMN … UNIQUE makes one more unique index, so it is said only when there is none.
     * And none takes it away. unique() gave the index the name of its column, which it keeps when the column
     * gets another one; an index with a name of its own is not from there, and stays.
     * When only the name and the type are given, all else that is said of the column stays as it is.
     */
    async _mysqlAlterColumn(tableName, column, uniques){
        if(column.unique === false && uniques.length){
            const small = (word) => word.toLowerCase();
            const names = await this._namesBefore(tableName, column.name);
            // First: a type such as TEXT cannot have the index.
            for(const { name } of uniques) if(names.includes(small(name).replace(/_\d+$/, '')) || names.includes(small(name))) await this.dropIndex({ tableName, indexName: name });
        }
        const builder = new sqlquery();
        const small = (word) => String(word).toLowerCase();
        const live = (await this.context._SQLEngine.getTableInfo(tableName)).find(c => small(c.name) === small(column.name));
        const isGiven = column.nullable !== undefined || isDefaultOf(column) || !!column.computedSql;
        const next = {
            ...column, unique: column.unique && !uniques.length,
            ...(live && column.nullable === undefined ? { nullable: live.is_nullable === 'YES' } : {}),
            // It is the primary key as it is, and a table has one.
            ...(live && Number(live.pk) ? { primary: false, nullable: false } : {}),
        };
        const isVirtual = Number(live?.hidden) === 2;
        if(live && isVirtual !== (!!column.computedSql && column.computedStored === false)) await this._mysqlAnotherColumn(tableName, live, next);
        else if(live && !isGiven && !live.hidden){
            const definition = mysqlDefinitionWithType(await this._mysqlDefinition(tableName, live.name), builder.typeManager(column.type, column.typeSize));
            await this.context._execute(`ALTER TABLE \`${tableName}\` MODIFY COLUMN \`${live.name}\` ${definition}${next.unique ? ' UNIQUE' : ''}`);
        } else await this.context._execute(builder.alterColumn(next));
        if(next.unique) await this._mysqlKeyIndexGoes(tableName);
    }

    /** MySQL: what stands after the name of a column in the text of its table. */
    async _mysqlDefinition(tableName, name){
        const engine = this.context._SQLEngine;
        if(engine.planned) return engine.planned.mysqlDefinition(tableName, name);
        const [row] = await engine.query(`SHOW CREATE TABLE \`${tableName}\``, []);
        const line = row && mysqlColumnLine(String(row['Create Table'] || Object.values(row)[1]), name);
        if(!line) throw new Error(`masterrecord: MySQL has no column '${name}' in the text of the table '${tableName}'.`);
        return line.definition;
    }

    /**
     * MySQL makes no column that works its value out at each reading into one that has it stored, or the other
     * way round. So another one takes its place, with the values when they are to be kept.
     */
    async _mysqlAnotherColumn(tableName, { name }, column){
        const builder = new sqlquery();
        const definition = (more = {}) => builder.columnDefinition({ ...column, check: null, ...more }).replace(/^`(?:[^`]|``)+` /, '');
        const all = (await this.context._SQLEngine.getTableInfo(tableName)).map(c => c.name);
        const before = all[all.indexOf(name) - 1];
        await this._mysqlAside(tableName, name, async () => {
            const alter = `ALTER TABLE \`${tableName}\``;
            if(column.computedSql) return this.context._execute(`${alter} DROP COLUMN \`${name}\`, ADD COLUMN \`${name}\` ${definition()} ${before ? `AFTER \`${before}\`` : 'FIRST'}`);
            await this.context._execute(`${alter} ADD COLUMN \`${TEMP}\` ${definition({ nullable: true, default: null, defaultSql: null, unique: false })} AFTER \`${name}\``);
            await this.context._execute(`UPDATE \`${tableName}\` SET \`${TEMP}\` = ${String(column.type).toLowerCase() === 'json' ? `CAST(\`${name}\` AS JSON)` : `\`${name}\``}`);
            await this.context._execute(`${alter} DROP COLUMN \`${name}\`, CHANGE COLUMN \`${TEMP}\` \`${name}\` ${definition()}`);
        }, { goes: true });
    }

    /**
     * MySQL lets go of no column that a rule or a computed column names, and renames none. So those stand
     * aside while `work` runs, with their indexes, and come back with the new name in them.
     * goes: the column itself is dropped and made again, so its own indexes too.
     */
    async _mysqlAside(tableName, column, work, { newName = column, goes = false } = {}){
        const small = (word) => String(word).toLowerCase();
        const run = (sql) => this.context._execute(sql);
        const q = (word) => `\`${word}\``;
        const all = await this.context._SQLEngine.getTableInfo(tableName);
        const names = all.map(c => c.name);
        // In the order in which they need each other.
        const computed = [];
        const texts = new Map();
        for(const c of all) if(Number(c.hidden) && small(c.name) !== small(column)) texts.set(c.name, await this._mysqlDefinition(tableName, c.name));
        for(let found = true; found;){
            found = false;
            for(const [name, text] of texts){
                const words = wordsOf(text);
                if(computed.some(c => c.name === name) || ![column, ...computed.map(c => c.name)].some(word => words.has(small(word)))) continue;
                computed.push({ name, text, before: names[names.indexOf(name) - 1] });
                found = true;
            }
        }
        const gone = new Set([...(goes ? [column] : []), ...computed.map(c => c.name)].map(small));
        const rules = (await this._checksOf(tableName)).filter(rule => columnsOf(rule.sql, names, 'mysql').some(name => name === small(column) || gone.has(name)));
        const indexes = gone.size ? (await this._mysqlIndexes(tableName)).filter(index => index.columns.some(name => gone.has(small(name)))) : [];
        const text = (sql) => withNames(sql, new Map([[small(column), newName]]), 'mysql');
        for(const rule of rules) await this._mysqlDropRule(tableName, rule);
        for(const { name } of indexes) await this.dropIndex({ tableName, indexName: name });
        for(const { name } of [...computed].reverse()) await run(`ALTER TABLE ${q(tableName)} DROP COLUMN ${q(name)}`);
        await work();
        const now = (name) => (small(name) === small(column) ? newName : name);
        for(const { name, text: definition, before } of computed) await run(`ALTER TABLE ${q(tableName)} ADD COLUMN ${q(name)} ${text(definition)} ${before ? `AFTER ${q(now(before))}` : 'FIRST'}`);
        for(const { name, unique, keys } of indexes) await run(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${q(name)} ON ${q(tableName)} (${keys.map(k => `${q(now(k.column))}${k.prefixLength ? `(${k.prefixLength})` : ''}${k.order === 'desc' ? ' DESC' : ''}`).join(', ')})`);
        for(const { name, sql } of rules) await run(new sqlquery().addCheck({ tableName, check: text(sql.replace(/^CHECK \((.*)\)$/s, '$1')), checkName: name || undefined }));
    }

    /** MySQL: drop a rule. A script does not know the name that the server gave it, when the table was renamed since: then it asks. */
    async _mysqlDropRule(tableName, { name, number }){
        if(name) return this.context._execute(new sqlquery().dropCheck({ tableName, checkName: name }));
        await this.context._execute(`SET @masterrecord_rule = (SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = '${tableName}' AND CONSTRAINT_TYPE = 'CHECK' AND CONSTRAINT_NAME REGEXP '_chk_${number}$')`);
        await this.context._execute(`SET @masterrecord_drop = CONCAT('ALTER TABLE \`${tableName}\` DROP CHECK \`', @masterrecord_rule, '\`')`);
        for(const sql of ['PREPARE masterrecord_drop FROM @masterrecord_drop', 'EXECUTE masterrecord_drop', 'DEALLOCATE PREPARE masterrecord_drop']) await this.context._execute(sql);
        await this.context._SQLEngine.planned.dropCheck(tableName, number);
    }

    /**
     * MySQL lets go of the index that it made for a foreign key, once another one serves the key. The one that
     * _mysqlIndexCanGo() made goes the same way: it has the name of the key.
     */
    async _mysqlKeyIndexGoes(tableName){
        const small = (word) => String(word).toLowerCase();
        const indexes = await this._mysqlIndexes(tableName);
        for(const key of await this.context._SQLEngine.getForeignKeys(tableName)){
            const serves = (index) => small(index.keys[0].column) === small(key.column) && index.keys[0].prefixLength === null;
            const own = indexes.find(index => small(index.name) === small(key.name) && !index.unique && index.columns.length === 1 && serves(index));
            if(own && indexes.some(index => index !== own && serves(index))) await this.context._execute(new sqlquery().dropIndex({ tableName, indexName: own.name }));
        }
    }

    /**
     * PostgreSQL has a statement for each thing that changes. The old default goes first: PostgreSQL does not
     * make another type of it. When only the name and the type are given it comes back as a value of the new
     * type. The one that numbers a key stays.
     * PostgreSQL 16 cannot give a computed column another expression, so the column goes and comes
     * back, as the last one of its table, with the indexes, rules and foreign keys that it takes along.
     */
    async _postgresAlterColumn(tableName, column){
        const engine = this.context._SQLEngine;
        const builder = new postgresQuery();
        const alter = `ALTER TABLE "${tableName}"`;
        const live = (await engine.getTableInfo(tableName)).find(c => c.name === column.name);
        const { constraints, indexes } = engine.planned ? await engine.planned.postgresObjects(tableName) : await postgresObjects((sql, params) => engine.query(sql, params), tableName);
        const over = (object) => object.columns.some(c => c.toLowerCase() === column.name.toLowerCase());
        const uniques = constraints.filter(c => c.type === 'u' && c.columns.length === 1 && over(c));
        if(!live || !column.computedSql){
            // The name that PostgreSQL gave it; one with a name of its own is not from unique().
            if(column.unique === false) for(const { name } of uniques) if(/_key\d*$/.test(name)) await this.context._execute(`${alter} DROP CONSTRAINT "${name}"`);
            if(live && live.hidden) await this.context._execute(`${alter} ALTER COLUMN "${column.name}" DROP EXPRESSION`);
            const isDefault = live && !live.hidden && live.dflt_value !== null && live.dflt_value !== undefined && !/^nextval\(/i.test(live.dflt_value);
            const isGiven = column.nullable !== undefined || isDefaultOf(column);
            const type = builder.typeManager(column.type, column.typeSize);
            const again = isDefault && !isGiven ? builder.castOf(`(${live.dflt_value})`, live.data_type, type) : null;
            // PostgreSQL would only say at the next new row that this is no value of the new type.
            if(again) await this.context.query(`SELECT CAST(${again} AS ${type}) AS value`, []);
            if(isDefault) await this.context._execute(`${alter} ALTER COLUMN "${column.name}" DROP DEFAULT`);
            // SERIAL is no type of a column that is there, but a sequence that belongs to it.
            const isNumbered = /^nextval\(/i.test(live?.dflt_value ?? '');
            const sequence = `${tableName}_${column.name}_seq`;
            if(isNumbered && column.auto === false && live.dflt_value.includes(sequence)) await this.context._execute(`DROP SEQUENCE IF EXISTS "${sequence}" CASCADE`);
            await this.context._execute(builder.alterColumn(column, live?.data_type));
            if(live && !isNumbered && column.auto === true && !isDefaultOf(column)){
                await this.context._execute(`CREATE SEQUENCE IF NOT EXISTS "${sequence}" AS ${/^bigint$/i.test(type) ? 'BIGINT' : 'INTEGER'} OWNED BY "${tableName}"."${column.name}"`);
                await this.context._execute(`${alter} ALTER COLUMN "${column.name}" SET DEFAULT nextval('"${sequence}"')`);
                await this.context._execute(`SELECT setval('"${sequence}"', COALESCE(MAX("${column.name}"), 0) + 1, false) FROM "${tableName}"`);
            }
            if(again) await this.context._execute(`${alter} ALTER COLUMN "${column.name}" SET DEFAULT ${again}`);
            if(column.unique && !uniques.length) await this.context._execute(`${alter} ADD UNIQUE ("${column.name}")`);
            return;
        }
        const { check: _check, ...definition } = { ...column, unique: column.unique ?? uniques.length > 0 };
        await this.context._execute(builder.dropColumn(column));
        await this.context._execute(builder.addColum(definition));
        for(const { name, type, sql, columns } of constraints.filter(over)){
            // UNIQUE of the column alone is part of its definition.
            if(type !== 'u' || columns.length > 1) await this.context._execute(`ALTER TABLE "${tableName}" ADD CONSTRAINT "${name}" ${sql}`);
        }
        for(const { sql } of indexes.filter(over)) await this.context._execute(sql);
    }

    // ---- Rules (CHECK) ---------------------------------------------------

    /** The rules of a table: { name, auto, sql }, and on SQLite where they stand in its text. auto: the database gave the name. */
    async _checksOf(tableName){
        const engine = this.context._SQLEngine;
        const query = (sql, params) => engine.query(sql, params);
        if(this.context.isSQLite) return checksIn((await this._sqliteTable(tableName)).sql, 'sqlite').map(rule => ({ ...rule, auto: !rule.name }));
        if(engine.planned) return engine.planned.listChecks(tableName);
        if(this.context.isMySQL) return mysqlChecks(query, tableName);
        return (await postgresObjects(query, tableName)).constraints.filter(c => c.type === 'c').map(({ name, sql }) => ({ name, sql, auto: isAuto(name, 'postgres') }));
    }

    /**
     * Give a table a rule, as check() in its class does. An error when a row breaks it.
     *
     * @param {{ tableName: string, name?: string, check: string, checkName?: string }} rule - name: the
     *   column whose rule it is; checkName: the name of the rule, or else the database gives one
     * @example await this.addCheck({ tableName: 'Order', name: 'qty', check: 'qty > 0', checkName: 'ck_order_qty' });
     */
    async addCheck(rule){
        await this._readyFor('addCheck');
        if(!rule || !rule.tableName || !rule.check) throw new Error(`masterrecord: addCheck requires { tableName, check } (and name, checkName), got ${JSON.stringify(rule)}`);
        const { tableName, checkName } = rule;
        const now = await this._columnsNow(tableName, rule.name ? [rule.name] : [], [rule.check]);
        if(now.gone) return now.skip('addCheck');
        const name = rule.name && now.name(rule.name), check = now.text(rule.check);
        const columns = (await this.context._SQLEngine.getTableInfo(tableName)).map(c => c.name);
        const rules = columns.length ? await this._checksOf(tableName) : [];
        // In a new database createTable() makes the table as its class is today. So it has the rule already, or has
        // another one of that name, or the column has a type by now that this rule does not fit.
        const isIt = (other) => !!other && !!checkName && other.toLowerCase() === checkName.toLowerCase();
        const goes = this._madeHere(tableName) || rules.some(r => isIt(r.name))
            ? await this._later(tableName, change => change.call === 'dropCheck' && (checkName ? isIt(change.checkName) : !change.checkName && change.check === rule.check)) : null;
        if(goes || hasCheck(rules, { check, checkName }, columns, this._guardDialect())){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] addCheck skipped — ${goes ? `${goes.migration} drops this rule of ${tableName} later` : `${tableName} has this rule`}: ${checkName || check}`);
            return;
        }
        if(!this.context.isSQLite) return this.context._execute((this.context.isMySQL ? new sqlquery() : new postgresQuery()).addCheck({ tableName, check, checkName }));
        await this._sqliteLeftOver(tableName);
        await this._sqliteRebuild(tableName, (sql, live) => ({
            create: withCheck(sql, name, checkClause({ check, checkName }, (n) => `[${n}]`)),
            copy: live.filter(c => !c.hidden).map(c => ({ column: c.name, value: `[${c.name}]` })),
        }));
    }

    /**
     * Take a rule from a table: by its name, or one without a name by what it says. Nothing happens
     * when the table does not have it.
     *
     * @param {{ tableName: string, name?: string, check?: string, checkName?: string }} rule - As in addCheck()
     * @example await this.dropCheck({ tableName: 'Order', checkName: 'ck_order_qty' });
     */
    async dropCheck(rule){
        await this._readyFor('dropCheck');
        if(!rule || !rule.tableName || !(rule.check || rule.checkName)) throw new Error(`masterrecord: dropCheck requires { tableName, checkName } or { tableName, name, check }, got ${JSON.stringify(rule)}`);
        const { tableName, checkName } = rule;
        const now = await this._columnsNow(tableName, rule.name ? [rule.name] : [], [rule.check]);
        const columns = (await this.context._SQLEngine.getTableInfo(tableName)).map(c => c.name);
        const wanted = { tableName, checkName, name: rule.name && now.name(rule.name), check: now.gone ? undefined : now.text(rule.check) };
        const entity = (this.context.__entities || []).find(e => e && e.__name === tableName) || {};
        const others = Object.values(entity).filter(field => field && field.check && columnOf(field) !== wanted.name).map(field => field.check);
        const found = columns.length ? findChecks(await this._checksOf(tableName), wanted, columns, this._guardDialect(), others) : [];
        if(!found.length){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] dropCheck skipped — ${tableName} has no such rule: ${checkName || rule.check}`);
            return;
        }
        if(!this.context.isSQLite){
            for(const rule of found){
                if(this.context.isMySQL) await this._mysqlDropRule(tableName, rule);
                else await this.context._execute(new postgresQuery().dropCheck({ tableName, checkName: rule.name }));
            }
            return;
        }
        await this._sqliteLeftOver(tableName);
        await this._sqliteRebuild(tableName, (sql, live) => ({
            create: withoutChecks(sql, found),
            copy: live.filter(c => !c.hidden).map(c => ({ column: c.name, value: `[${c.name}]` })),
        }));
    }

    async renameColumn(table){
        await this._readyFor('renameColumn');
        {
            if(!table || !table.tableName || !table.name || !table.newName){
                throw new Error(`masterrecord: renameColumn requires { tableName, name, newName }, got ${JSON.stringify(table)}`);
            }
            if(await this._isRenamed(table)) return;
            this._madeHere(table.tableName)?.delete(table.name.toLowerCase());
            if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                var query = queryBuilder.renameColumn(table);
                await this.context._execute(query);
            }

            if(this.context.isMySQL){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.renameColumn(table);
                await this._mysqlAside(table.tableName, table.name, () => this.context._execute(query), { newName: table.newName });
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.renameColumn(table);
                await this.context._execute(query);
            }
        }
    }

    /** The columns of a table that this run made which are still as createTable() made them, in small letters; null for any other table. */
    _madeHere(tableName){
        return (this._ahead && this._ahead.made.get(String(tableName).toLowerCase())) || null;
    }

    /** The first call of a later migration about this table that fits; null outside the migration runner. */
    async _later(tableName, fits){
        const changes = this._ahead ? await this._ahead.changes() : [];
        return changes.find(change => change.tableName.toLowerCase() === tableName.toLowerCase() && fits(change)) || null;
    }

    /**
     * The rename that gives another column this name after it is dropped, when the table has that one under it
     * already: createTable() made it as the class is today. Null for a column that has to go. When createTable()
     * made the other name too, that is another column, which comes later: see _isRenamed().
     */
    async _takerOf(tableName, name){
        const small = (word) => String(word).toLowerCase();
        const made = this._madeHere(tableName);
        if(!made?.has(small(name))) return null;
        const here = await this._ahead.here();
        const at = here.findIndex(change => change.call === 'dropColumn' && small(change.tableName) === small(tableName) && small(change.name) === small(name));
        const next = [...(at < 0 ? [] : here.slice(at + 1)), ...await this._ahead.changes()]
            .find(change => small(change.tableName) === small(tableName) && (small(change.newName) === small(name) || (change.call === 'dropColumn' && small(change.name) === small(name))));
        if(!next || next.call !== 'renameColumn') return null;
        const has = (await this.context._SQLEngine.getTableInfo(tableName)).some(c => small(c.name) === small(next.name));
        return has && !made.has(small(next.name)) ? null : next;
    }

    /**
     * Has the table this column under its new name already, or did it never come because a later
     * migration drops it? So it is in a new database: see _columnsNow(). Both can be there too, when
     * the column under its old name came by addColumn(): then the other one, which is empty, makes place.
     */
    async _isRenamed({ tableName, name, newName }){
        if(!this._ahead) return false;
        const small = (word) => String(word).toLowerCase();
        const columns = await this.context._SQLEngine.getTableInfo(tableName);
        const has = new Set(columns.map(c => small(c.name)));
        if(!has.size) return false;
        const log = (what) => { if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] renameColumn ${what}`); };
        if(has.has(small(name))){
            const made = this._madeHere(tableName);
            if(!made || !made.has(small(newName)) || !has.has(small(newName)) || small(name) === small(newName)) return false;
            // createTable() made both: `name` is another column, which comes later. Only values can be in the wrong one, when a migration of this run put rows in.
            if(made.has(small(name))){
                log(`skipped — ${tableName}.${name} is there as ${newName}`);
                const [from, to] = [name, newName].map(one => columns.find(c => small(c.name) === small(one)));
                if(!from.hidden && !to.hidden){
                    const [table, old, now] = [tableName, from.name, to.name].map(this.context.isMySQL ? word => `\`${word}\`` : word => `"${word}"`);
                    const value = this.context.isPostgres && from.data_type !== to.data_type ? `CAST(CAST(${old} AS text) AS ${to.data_type})` : old;
                    await this.context._execute(`UPDATE ${table} SET ${now} = ${value}, ${old} = NULL WHERE ${old} IS NOT NULL`);
                }
                return true;
            }
            log(`— ${tableName}.${newName} is there from createTable(), and makes place for ${name}`);
            await this.dropColumn({ tableName, name: newName });
            return false;
        }
        const now = await this._columnsNow(tableName, [newName]);
        if(now.gone) { now.skip('renameColumn'); return true; }
        if(!has.has(small(now.name(newName)))) return false;
        log(`skipped — ${tableName}.${name} is there as ${now.name(newName)}`);
        return true;
    }

    /** Rename a table: `{ tableName, newName }` (data-preserving). */
    async renameTable(spec){
        await this._readyFor('renameTable');
        if(!spec || !spec.tableName || !spec.newName){
            throw new Error(`masterrecord: renameTable requires { tableName, newName }, got ${JSON.stringify(spec)}`);
        }
        const builder = this.context.isSQLite ? new sqliteQuery() : this.context.isMySQL ? new sqlquery() : new postgresQuery();
        await this.context._execute(builder.renameTable(spec));
        const made = this._madeHere(spec.tableName);
        if(made){
            this._ahead.made.delete(spec.tableName.toLowerCase());
            this._ahead.made.set(spec.newName.toLowerCase(), made);
        }
    }

    // ---- Foreign keys (EF always creates FK constraints for relationships) ----

    /** All FK descriptors for a table definition (foreignKeys.js). */
    _foreignKeysFor(table){
        return foreignKeysOfClass(this.context.__entities, table);
    }

    /** The foreign keys that a table has: { name (or null), columns, refTable, onDelete }, and on SQLite where they stand in its text. */
    async _foreignKeysOf(tableName){
        const engine = this.context._SQLEngine;
        if(this.context.isSQLite) return keysIn((await this._sqliteTable(tableName)).sql);
        if(this.context.isMySQL) return (await engine.getForeignKeys(tableName)).map(({ name, column, refTable, onDelete }) => ({ name, columns: [column], refTable, onDelete }));
        const { constraints } = engine.planned ? await engine.planned.postgresObjects(tableName) : await postgresObjects((sql, params) => engine.query(sql, params), tableName);
        return constraints.filter(c => c.type === 'f').map(({ name, columns, sql }) => ({ name, columns, ...targetIn(sql, 'postgres') }));
    }

    /**
     * EF has an index on the column of every foreign key: without one, each deleted parent reads the whole table.
     * MySQL makes it itself.
     */
    async _indexForeignKey({ tableName, column }){
        if(!this.context.isMySQL) await this.createIndex({ tableName, columnName: column, indexName: `ix_${tableName}_${column}` });
    }

    /**
     * Give a column that is there a foreign key, as belongsTo() in its class does. An error when a row
     * points at a parent that does not exist. SQLite makes the table again for it.
     *
     * @param {{ tableName: string, column: string, refTable: string, refColumn?: string, onDelete?: string, name?: string }} fk -
     *   onDelete: 'CASCADE' (without it), 'SET NULL', 'RESTRICT' or 'NO ACTION'
     * @example await this.addForeignKey({ tableName: 'Post', column: 'author_id', refTable: 'User', onDelete: 'SET NULL' });
     */
    async addForeignKey(fk){
        await this._readyFor('addForeignKey');
        if(!fk || !fk.tableName || !fk.column || !fk.refTable) throw new Error(`masterrecord: addForeignKey requires { tableName, column, refTable } (and refColumn, onDelete, name), got ${JSON.stringify(fk)}`);
        const { tableName, refTable } = fk;
        const now = await this._columnsNow(tableName, [fk.column]);
        if(now.gone) return now.skip('addForeignKey');
        const column = now.name(fk.column);
        const key = { refColumn: 'id', onDelete: 'CASCADE', name: `fk_${tableName}_${fk.column}`, ...fk, column };
        const small = (word) => String(word).toLowerCase();
        const has = (await this._foreignKeysOf(tableName)).some(other => other.columns.length === 1 && small(other.columns[0]) === small(column) && small(other.refTable) === small(refTable) && other.onDelete === String(key.onDelete).toUpperCase());
        // In a new database the column has the key of today already, or its parent is not there any more: a later migration takes this one away.
        const goes = !has && this._madeHere(tableName)?.has(small(column))
            ? await this._later(tableName, change => ['dropForeignKey', 'dropColumn'].includes(change.call) && small(change.name) === small(fk.column)) : null;
        if(goes || has){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] addForeignKey skipped — ${goes ? `${goes.migration} changes that of ${tableName}.${column} again` : `${tableName}.${column} has it`}`);
        } else await this._addForeignKeyNowOrDefer(key);
        if(!goes) await this._indexForeignKey({ tableName, column });
    }

    /**
     * Take a foreign key away: that of a column, whatever it is called, or the one of a name. Its column
     * stays, with its values, and its index too without `withIndex`. Nothing happens when there is none.
     *
     * @param {{ tableName: string, column?: string, name?: string, withIndex?: boolean }} fk - withIndex: also the
     *   index that masterrecord or MySQL made for the key
     * @example await this.dropForeignKey({ tableName: 'Post', column: 'author_id', withIndex: true });
     */
    async dropForeignKey(fk){
        await this._readyFor('dropForeignKey');
        if(!fk || !fk.tableName || !(fk.column || fk.name)) throw new Error(`masterrecord: dropForeignKey requires { tableName, column } or { tableName, name }, got ${JSON.stringify(fk)}`);
        const { tableName } = fk;
        const small = (word) => String(word).toLowerCase();
        const now = await this._columnsNow(tableName, fk.column ? [fk.column] : []);
        const column = fk.column && now.name(fk.column);
        const found = (await this._foreignKeysOf(tableName)).filter(key => (column ? key.columns.length === 1 && small(key.columns[0]) === small(column) : key.name && small(key.name) === small(fk.name)));
        if(!found.length && process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] dropForeignKey skipped — ${tableName} has no such foreign key: ${column || fk.name}`);
        if(found.length && this.context.isSQLite){
            await this._sqliteLeftOver(tableName);
            await this._sqliteRebuild(tableName, (sql, live) => ({ create: withoutKeys(sql, found), copy: live.filter(c => !c.hidden).map(c => ({ column: c.name, value: `[${c.name}]` })) }));
        } else for(const { name } of found) await this.context._execute((this.context.isMySQL ? new sqlquery() : new postgresQuery()).dropForeignKey({ tableName, name }));
        if(!fk.withIndex) return;
        for(const { name, columns: [of] } of found){
            // It keeps its name when the column gets another one.
            const names = [`fk_${tableName}_${of}`, ...(await this._namesBefore(tableName, of)).map(one => `ix_${tableName}_${one}`), ...(name ? [name] : [])].map(small);
            const indexes = this.context.isMySQL ? await this._mysqlIndexes(tableName) : await this.context.database.listIndexes(tableName);
            for(const index of indexes){
                if(!index.unique && !index.predicate && index.columns.length === 1 && small(index.columns[0]) === small(of) && names.includes(small(index.name))) await this.dropIndex({ tableName, indexName: index.name });
            }
        }
    }

    /** The names a column has had, the one of now first. Only the migration runner knows those of before. */
    async _namesBefore(tableName, column){
        const small = (word) => String(word).toLowerCase();
        const names = [small(column)];
        for(const change of this._ahead ? (await this._ahead.before()).reverse() : []){
            if(change.call === 'renameColumn' && small(change.tableName) === small(tableName) && small(change.newName) === names.at(-1)) names.push(small(change.name));
        }
        return names;
    }

    /** An error when a row points at a parent that is not there. PostgreSQL says that itself, SQLite not at all, and MySQL not which. */
    async _refuseOrphans({ tableName, column, refTable, refColumn }){
        if(this.context.isPostgres || this.context._SQLEngine.planned) return;
        const q = (name) => `\`${name}\``;
        const [found] = await this.context.query(`SELECT COUNT(*) AS n FROM ${q(tableName)} c WHERE c.${q(column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${q(refTable)} p WHERE p.${q(refColumn)} = c.${q(column)})`, []);
        const n = Number(found?.n);
        if(n) throw new Error(`masterrecord: addForeignKey — ${n} row${n === 1 ? '' : 's'} of ${tableName} ${n === 1 ? 'has' : 'have'} a ${column} that no row of ${refTable} has. No row was changed. Change or delete them first, and run the migration again.`);
    }

    /** The statement itself, once both tables are there. */
    async _writeForeignKey(fk){
        await this._refuseOrphans(fk);
        if(!this.context.isSQLite) return this.context._execute((this.context.isMySQL ? new sqlquery() : new postgresQuery()).addForeignKey(fk), undefined, { migration: true });
        await this._sqliteLeftOver(fk.tableName);
        await this._sqliteRebuild(fk.tableName, (sql, live) => ({
            create: withClause(sql, new sqliteQuery().foreignKeyClause(fk)), key: fk,
            copy: live.filter(c => !c.hidden).map(c => ({ column: c.name, value: `[${c.name}]` })),
        }));
    }

    /** SQLite: take the foreign keys of a column out of its table, before the column goes. */
    async _sqliteForeignKeysGo(tableName, column){
        const engine = this.context._SQLEngine;
        const all = engine.planned ? await engine.planned.getForeignKeys(tableName) : sqliteForeignKeys(engine.db, tableName);
        const keys = all.filter(key => key.columns.some(c => c.toLowerCase() === column.toLowerCase()));
        if(keys.length === 0) return;
        if(!engine.planned) return sqliteDropForeignKeys(engine.db, tableName, keys);
        // A script: SQLite 3.53 and newer drop a key by its name.
        if(keys.some(key => !key.name)) throw new Error(`masterrecord: dropColumn — the foreign key of '${tableName}.${column}' has no name, and a script cannot drop it. Run the migration with update-database.`);
        for(const key of keys) await this.context._execute(`ALTER TABLE "${tableName}" DROP CONSTRAINT "${key.name}"`);
    }

    /** Add the FK now if the referenced table exists, else defer to finalize(). */
    async _addForeignKeyNowOrDefer(fk){
        const eng = this.context._SQLEngine;
        const refExists = eng && typeof eng.tableExists === 'function' ? await eng.tableExists(fk.refTable) : true;
        if(refExists){
            await this._writeForeignKey(fk);
        } else {
            this._pendingForeignKeys = this._pendingForeignKeys || [];
            this._pendingForeignKeys.push(fk);
        }
    }

    /**
     * Flush deferred FOREIGN KEY constraints. Called by the CLI after a
     * migration's up()/down() has run, so constraints whose referenced table
     * was created later in the same migration are added once both exist.
     * Throws if a referenced table still does not exist (a real model error).
     */
    async finalize(){
        const pending = this._pendingForeignKeys || [];
        this._pendingForeignKeys = [];
        if(pending.length === 0) return;
        const eng = this.context._SQLEngine;
        const missing = [];
        for(const fk of pending){
            const refExists = eng && typeof eng.tableExists === 'function' ? await eng.tableExists(fk.refTable) : true;
            if(refExists) await this._writeForeignKey(fk);
            else missing.push(fk);
        }
        if(missing.length){
            throw new Error(
                `masterrecord: cannot create FOREIGN KEY constraint(s) — referenced table(s) do not exist: ` +
                missing.map(m => `${m.tableName}.${m.column} -> ${m.refTable}(${m.refColumn})`).join(', ') +
                `. Create the referenced table first, or mark the relationship .excludeForeignKeyFromMigrations().`
            );
        }
    }

    /**
     * `where` of a partial index: a condition object (1.43.0) is checked and
     * compiled to the engine's predicate; the legacy SQL string is passed on
     * unchanged. MySQL has no partial indexes and refuses either.
     */
    _indexWithPredicate(indexInfo){
        indexInfo = this._indexKeys(indexInfo);
        const where = indexInfo.where;
        if(where === undefined || where === null || typeof where === 'string') return indexInfo;
        const name = indexInfo.indexName === true ? `${indexInfo.tableName}.${indexInfo.columnName}` : indexInfo.indexName;
        normalizeIndexPredicate(where, name);
        if(this.context.isMySQL) return indexInfo;   // the MySQL builder refuses any where, with its reason
        return { ...indexInfo, where: predicateSql(where, this._guardDialect()) };
    }

    /**
     * createCompositeIndex columns may name a sort order and a collation per
     * key (1.43.0): 'col' or { column: 'col', order: 'asc' | 'desc', collation: 'NOCASE' }.
     * Names are checked identifiers; MySQL takes order, not collation (an index
     * uses its column's collation there).
     */
    _indexKeys(indexInfo){
        if(!Array.isArray(indexInfo.columns) || !indexInfo.columns.some(c => c && typeof c === 'object')) return indexInfo;
        const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
        const dialect = this._guardDialect();
        const q = dialect === 'mysql' ? (n) => `\`${n}\`` : (n) => `"${n}"`;
        const parts = indexInfo.columns.map(c => {
            const key = typeof c === 'string' ? { column: c } : c;
            if(!key || typeof key !== 'object') throw new Error(`masterrecord: index '${indexInfo.indexName}' columns are names or { column, order, collation }.`);
            for(const k of Object.keys(key)) if(!['column', 'order', 'collation'].includes(k)) throw new Error(`masterrecord: index key has no option '${k}'.`);
            if(typeof key.column !== 'string' || !ident.test(key.column)) throw new Error(`masterrecord: index column must be an identifier, got ${JSON.stringify(key.column)}.`);
            const order = key.order === undefined ? 'asc' : String(key.order).toLowerCase();
            if(!['asc', 'desc'].includes(order)) throw new Error(`masterrecord: index key order is 'asc' or 'desc', got ${JSON.stringify(key.order)}.`);
            let sql = q(key.column);
            if(key.collation !== undefined && key.collation !== null){
                if(typeof key.collation !== 'string' || !ident.test(key.collation)) throw new Error(`masterrecord: index key collation must be an identifier, got ${JSON.stringify(key.collation)}.`);
                if(dialect === 'mysql') throw new Error('masterrecord: MySQL indexes use their column\'s collation; an index key cannot name one.');
                sql += ` COLLATE "${key.collation}"`;
            }
            if(order === 'desc') sql += ' DESC';
            return { name: key.column, sql };
        });
        return { ...indexInfo, columns: parts.map(p => p.name), columnsSql: parts.map(p => p.sql).join(', ') };
    }

    /**
     * Create a single-column index. `where` makes it partial (SQLite and
     * PostgreSQL): a condition over the row's own columns, as createGuard's
     * refuseWhen without exists — { column, isNull: false },
     * { column, equals | notEquals: value }, { all | any: [...] }, { not }.
     *
     * @example
     * await this.createIndex({ tableName: 'OrgCredit', columnName: 'idempotency_key',
     *     indexName: 'idx_org_credit_idem', unique: true,
     *     where: { column: 'idempotency_key', isNull: false } });
     */
    async createIndex(indexInfo){
        await this._readyFor('createIndex');
        if(!indexInfo || !indexInfo.tableName){
            throw new Error(`masterrecord: createIndex requires { tableName, ... }, got ${JSON.stringify(indexInfo)}`);
        }
        indexInfo = await this._indexNow(this._indexWithPredicate(indexInfo), 'createIndex');
        if(!indexInfo) return;
        {
            if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                var query = queryBuilder.createIndex(indexInfo);
                await this.context._execute(query);
            }

            if(this.context.isMySQL && await this._mysqlIndexIsNew(indexInfo)){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.createIndex(indexInfo);
                await this.context._execute(query);
                await this._mysqlKeyIndexGoes(indexInfo.tableName);
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.createIndex(indexInfo);
                await this.context._execute(query);
            }
        }
    }

    /**
     * In a new database createTable() makes a table as its class is today. So a migration does not
     * meet a column that a later one drops, and meets one that a later one renames under its new
     * name. This looks at the columns that a call names, and at those in the SQL it has:
     *   name(n), text(sql)   the same with the names the table has now
     *   gone                 set when one of them goes later: then the call has nothing to do
     *   skip(op)             says so in the log
     *   renamedBy(n)         the migration that gives it that name
     * The later name can belong to another column until then, which a migration drops or renames
     * first. Then it is not the one that is meant, and the call does what it says.
     * Any other column that is missing is a wrong name, and the database says so. Only the
     * migration runner knows what comes later.
     */
    async _columnsNow(tableName, names, texts = []){
        const small = (name) => String(name).toLowerCase();
        const called = new Map();
        const now = {
            gone: null,
            name: (name) => called.get(small(name))?.name ?? name,
            renamedBy: (name) => called.get(small(name))?.migration,
            text: (sql) => withNames(sql, new Map([...called].map(([from, to]) => [from, to.name])), this._guardDialect()),
            skip: (op) => { if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] ${op} skipped — ${tableName} has no column ${now.gone.name}: ${now.gone.migration} drops it later`); },
        };
        if(!this._ahead) return now;
        const has = new Set((await this.context._SQLEngine.getTableInfo(tableName)).map(c => small(c.name || c.COLUMN_NAME)));
        const inText = new Set(texts.filter(Boolean).flatMap(sql => [...wordsOf(sql)]).filter(word => !has.has(word)));
        const missing = [...new Set(names.map(small))].filter(name => !has.has(name));
        if(!has.size || !(missing.length || inText.size)) return now;
        const ofTable = (changes) => changes.filter(change => ['dropColumn', 'renameColumn'].includes(change.call) && small(change.tableName) === small(tableName));
        const here = ofTable(await this._ahead.here()), later = ofTable(await this._ahead.changes());
        const made = this._madeHere(tableName);
        const gone = [];
        let wrong = false;
        for(const name of new Set([...missing, ...inText])){
            // `freed`: names that another column gives up before. In this migration that may be still to come.
            const freed = new Set(here.map(change => small(change.name)));
            let at = name, renamed = null, drop = null, other = false;
            for(const change of later){
                if(small(change.name) !== small(at)) { freed.add(small(change.name)); continue; }
                if(!change.newName) { drop = change; break; }
                if(freed.has(small(change.newName))) { other = true; break; }
                at = change.newName;
                renamed = change;
            }
            if(drop) gone.push({ name, migration: drop.migration, text: !missing.includes(name) });
            else if(!other && renamed && has.has(small(at)) && (!made || made.has(small(at)))) called.set(name, { name: at, migration: renamed.migration });
            else if(missing.includes(name)) wrong = true;
        }
        if(!wrong) now.gone = gone.find(column => column.text) || gone[0] || null;
        return now;
    }

    /** An index with the names that its columns have now; null when one of them never comes. */
    async _indexNow(indexInfo, op){
        const { tableName, columnName, columns, columnsSql, where } = indexInfo;
        const now = await this._columnsNow(tableName, columns || [columnName], [where]);
        if(now.gone) return now.skip(op) ?? null;
        // In a new database a column can have a type of today that has no index: a long text or a JSON on MySQL, a
        // JSON on PostgreSQL. Then a later migration drops this one.
        const made = !this.context.isSQLite && this._madeHere(tableName);
        if(made){
            const names = (columns || [columnName]).map(one => now.name(one).toLowerCase()).filter(one => made.has(one));
            const long = (await this.context._SQLEngine.getTableInfo(tableName)).find(c => names.includes(c.name.toLowerCase()) && (this.context.isMySQL ? /text|blob|json/i : /^json$/i).test(c.data_type));
            if(long){
                if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] ${op} skipped — ${tableName}.${long.name} is ${long.data_type} already, which has no index`);
                return null;
            }
        }
        const changed = { ...indexInfo };
        if(columns) Object.assign(changed, { columns: columns.map(now.name), ...(columnsSql ? { columnsSql: now.text(columnsSql) } : {}) });
        else if(now.name(columnName) !== columnName){
            // It keeps the name it has where the column still has its old one.
            Object.assign(changed, { columnName: now.name(columnName), ...(indexInfo.indexName === true ? { indexName: `idx_${tableName}_${columnName}`.toLowerCase() } : {}) });
        }
        if(where) changed.where = now.text(where);
        // createTable() gave the name to an index over the column that takes this one's place later: it makes place.
        if(this._madeHere(tableName) && changed.indexName && typeof this.context.database?.listIndexes === 'function'){
            const small = (word) => String(word).toLowerCase();
            const name = small(changed.indexName === true ? `idx_${tableName}_${changed.columnName}` : changed.indexName);
            const over = (list) => JSON.stringify(list.map(small));
            const other = (await this.context.database.listIndexes(tableName)).find(i => i.origin === 'index' && small(i.name) === name && over(i.columns) !== over(changed.columns || [changed.columnName]));
            if(other) await this.dropIndex({ tableName, indexName: other.name });
        }
        return changed;
    }

    async dropIndex(indexInfo){
        await this._readyFor('dropIndex');
        // The name is what PostgreSQL and SQLite drop by; MySQL's DROP INDEX … ON needs
        // the table too, and so does an index named for its table and column (indexName: true).
        if(!indexInfo || (!(typeof indexInfo.indexName === 'string' && indexInfo.indexName) && !(indexInfo.tableName && indexInfo.columnName))
            || ((this.context.isMySQL || indexInfo.indexName === true) && !indexInfo.tableName)){
            throw new Error(`masterrecord: dropIndex requires { indexName } (and tableName on MySQL, or with indexName: true { tableName, columnName }), got ${JSON.stringify(indexInfo)}`);
        }
        {
            if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                var query = queryBuilder.dropIndex(indexInfo);
                await this.context._execute(query);
            }

            if(this.context.isMySQL && await this._mysqlIndexCanGo(indexInfo)){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.dropIndex(indexInfo);
                await this.context._execute(query);
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.dropIndex(indexInfo);
                await this.context._execute(query);
            }
        }
    }

    /** The indexes of a MySQL table. The server may keep its name in small letters. */
    async _mysqlIndexes(tableName){
        if(!this.context.database || typeof this.context.database.listIndexes !== 'function') return [];
        const name = String(tableName).toLowerCase();
        return (await this.context.database.listIndexes()).filter(index => index.table.toLowerCase() === name);
    }

    /**
     * MySQL has no CREATE INDEX IF NOT EXISTS: false when the table has an index of this
     * name, as the others skip it too. A new database has it already when a later migration
     * adds it: createTable() makes the table as the class is today.
     */
    async _mysqlIndexIsNew(indexInfo){
        if(indexInfo.where || !this.context.database || typeof this.context.database.listIndexes !== 'function') return true;   // the builder refuses a `where`
        const { tableName, columnName } = indexInfo;
        const name = indexInfo.indexName === true ? `idx_${tableName}_${columnName}` : indexInfo.indexName;
        const index = (await this._mysqlIndexes(tableName)).find(i => i.name.toLowerCase() === String(name).toLowerCase());
        if(index && process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] createIndex skipped — ${tableName} already has an index ${name} (${index.columns.join(', ')})`);
        return !index;
    }

    /**
     * MySQL has no DROP INDEX IF EXISTS: false when the index is gone, as after
     * a dropColumn() of its only column. And it refuses to drop the last index that a
     * foreign key can use, so that key first gets one of its own, named as MySQL would.
     */
    async _mysqlIndexCanGo(indexInfo){
        const { tableName, columnName } = indexInfo;
        const name = indexInfo.indexName === true ? `idx_${tableName}_${columnName}` : indexInfo.indexName;
        const indexes = await this._mysqlIndexes(tableName);
        const index = indexes.find(i => i.name.toLowerCase() === name.toLowerCase());
        if(!index){
            if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] dropIndex skipped — ${tableName} has no index ${name}`);
            return false;
        }
        for(const key of await this.context._SQLEngine.getForeignKeys(tableName)){
            const serves = (i) => i.keys[0].column === key.column && i.keys[0].prefixLength === null;
            if(serves(index) && !indexes.some(i => i !== index && serves(i))){
                await this.context._execute(new sqlquery().createIndex({ tableName, columnName: key.column, indexName: key.name }));
            }
        }
        return true;
    }

    /**
     * Create an index over several columns; `where` as in createIndex. A
     * column may be { column, order: 'desc', collation: 'NOCASE' } (1.43.0).
     */
    async createCompositeIndex(indexInfo){
        await this._readyFor('createCompositeIndex');
        if(!indexInfo || !indexInfo.tableName){
            throw new Error(`masterrecord: createCompositeIndex requires { tableName, ... }, got ${JSON.stringify(indexInfo)}`);
        }
        indexInfo = await this._indexNow(this._indexWithPredicate(indexInfo), 'createCompositeIndex');
        if(!indexInfo) return;
        {
            if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                var query = queryBuilder.createCompositeIndex(indexInfo);
                await this.context._execute(query);
            }

            if(this.context.isMySQL && await this._mysqlIndexIsNew(indexInfo)){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.createCompositeIndex(indexInfo);
                await this.context._execute(query);
                await this._mysqlKeyIndexGoes(indexInfo.tableName);
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.createCompositeIndex(indexInfo);
                await this.context._execute(query);
            }
        }
    }

    async dropCompositeIndex(indexInfo){
        await this._readyFor('dropCompositeIndex');
        // Dropped by name; only MySQL's DROP INDEX … ON needs the table (1.41.0 had
        // required it everywhere, which broke migrations that never passed it).
        if(!indexInfo || !indexInfo.indexName || (this.context.isMySQL && !indexInfo.tableName)){
            throw new Error(`masterrecord: dropCompositeIndex requires { indexName } (and tableName on MySQL), got ${JSON.stringify(indexInfo)}`);
        }
        {
            if(this.context.isSQLite){
                                var queryBuilder = new sqliteQuery();
                var query = queryBuilder.dropCompositeIndex(indexInfo);
                await this.context._execute(query);
            }

            if(this.context.isMySQL && await this._mysqlIndexCanGo(indexInfo)){
                                var queryBuilder = new sqlquery();
                var query = queryBuilder.dropCompositeIndex(indexInfo);
                await this.context._execute(query);
            }

            if(this.context.isPostgres){
                                var queryBuilder = new postgresQuery();
                var query = queryBuilder.dropCompositeIndex(indexInfo);
                await this.context._execute(query);
            }
        }
    }

    /**
     * Create a full-text search index on a table. The engine determines
     * the underlying implementation:
     *
     *   SQLite   → FTS5 external-content virtual table + sync triggers
     *   Postgres → tsvector column + GIN index + maintenance trigger
     *   MySQL    → FULLTEXT INDEX on the named columns
     *
     * Use the matching runtime API (e.g. `ctx.MemoryDoc.search(...)`) to
     * query the index.
     *
     * @param {object} info
     * @param {string} info.tableName
     * @param {string[]} info.columns - Columns to index, in order.
     * @param {string} [info.indexName] - Optional name override.
     * @param {string} [info.config] - Postgres-only text search config ('english' default).
     *
     * @example
     * await this.createFullTextIndex({
     *     tableName: 'MemoryDoc',
     *     columns: ['title', 'body'],
     * });
     */
    async createFullTextIndex(info){
        await this._readyFor('createFullTextIndex');
        if(!info || !info.tableName || !Array.isArray(info.columns) || info.columns.length === 0){
            throw new Error('createFullTextIndex requires { tableName, columns: [...] }');
        }
        let builder;
        if(this.context.isSQLite){ builder = new sqliteQuery(); }
        else if(this.context.isMySQL){ builder = new sqlquery(); }
        else if(this.context.isPostgres){ builder = new postgresQuery(); }
        else { throw new Error('createFullTextIndex: unsupported database engine'); }

        info = await this._searchNow(info, 'createFullTextIndex');
        if(!info) return;
        const statements = builder.createFullTextIndex(info);
        for(const stmt of statements){
            await this.context._execute(stmt);
        }
    }

    /**
     * A full-text index with the names that its columns have now, and without those that a later migration
     * drops (see _columnsNow()): MySQL takes such a column out of the index too. null when none is left.
     */
    async _searchNow(info, op){
        const table = info.tableName.toLowerCase();
        const skipped = (why) => { if(process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] ${op} skipped — ${why}`); return null; };
        if(!this._ahead) return info;
        // Only the full-text index that createFullTextIndex() did not make in this run.
        if(!Array.isArray(info.columns)) return this._ahead.unsearched.has(table) ? skipped(`${info.tableName} has no full-text index: a later migration drops its columns`) : info;
        const columns = [], gone = [];
        for(const name of info.columns){
            const now = await this._columnsNow(info.tableName, [name]);
            if(now.gone) gone.push({ name, migration: now.gone.migration }); else columns.push(now.name(name));
        }
        this._ahead.unsearched.delete(table);
        if(!columns.length){
            this._ahead.unsearched.add(table);
            return skipped(`${info.tableName} has no column ${gone.map(one => one.name).join(', ')}: ${gone[0].migration} drops it later`);
        }
        if(gone.length && process.env.MR_SILENT_MIGRATIONS !== 'true') console.log(`[masterrecord:migration] ${op} — ${info.tableName} without ${gone.map(one => `${one.name} (${one.migration} drops it later)`).join(', ')}`);
        return { ...info, columns };
    }

    /**
     * Drop the full-text search index created by createFullTextIndex.
     */
    async dropFullTextIndex(info){
        await this._readyFor('dropFullTextIndex');
        if(!info || !info.tableName){
            throw new Error('dropFullTextIndex requires { tableName }');
        }
        let builder;
        if(this.context.isSQLite){ builder = new sqliteQuery(); }
        else if(this.context.isMySQL){ builder = new sqlquery(); }
        else if(this.context.isPostgres){ builder = new postgresQuery(); }
        else { throw new Error('dropFullTextIndex: unsupported database engine'); }

        // MySQL has no IF EXISTS here: the index is gone with its last column, or never came.
        if(this.context.isMySQL && !(await this._mysqlIndexCanGo({ tableName: info.tableName, indexName: builder._ftsIndexName(info.tableName, info.indexName) }))) return;
        const statements = builder.dropFullTextIndex(info);
        for(const stmt of statements){
            await this.context._execute(stmt);
        }
    }

    /**
     * Index the rows a table already holds in the full-text index made by
     * createFullTextIndex (1.43.0). Idempotent: the result depends on the rows,
     * not on what the index held before.
     *
     *   SQLite     FTS5 'rebuild' of the external-content table (<tableName>_fts,
     *              or ftsTableName): rows written before the index existed, or
     *              while its triggers were missing, become searchable.
     *   PostgreSQL recompute the tsvector column of every row from `columns`,
     *              as createFullTextIndex does when it creates the index.
     *              `columns` is required; without `config` the index keeps its
     *              own. An index made before 1.56.0 is brought up to date: a
     *              search in some of its columns is then as quick as in all.
     *   MySQL      no-op: a FULLTEXT index covers existing rows from creation and
     *              InnoDB maintains it.
     *
     * @param {{ tableName: string, columns?: string[], ftsTableName?: string, config?: string }} info
     */
    async rebuildFullTextIndex(info){
        await this._readyFor('rebuildFullTextIndex');
        if(!info || !info.tableName){
            throw new Error('rebuildFullTextIndex requires { tableName }');
        }
        info = await this._searchNow(info, 'rebuildFullTextIndex');
        if(!info) return;
        let builder;
        if(this.context.isSQLite){ builder = new sqliteQuery(); }
        else if(this.context.isMySQL){ builder = new sqlquery(); }
        else if(this.context.isPostgres){
            builder = new postgresQuery();
            // Without a config the index keeps the one it has: in a script that of the script, or else the database's.
            const planned = this.context._SQLEngine.planned;
            const config = info.config || await planned?.searchConfig(builder._ftsTriggerFunctionName(info.tableName));
            const [index] = config || (planned && await planned.isNew(info.tableName)) ? [{ config }] : await this.context.query(CONFIG_OF, [`"${info.tableName}"`, triggerName(info.tableName)]);
            if(index && index.config){ info = { ...info, config: index.config }; }
        }
        else { throw new Error('rebuildFullTextIndex: unsupported database engine'); }
        for(const stmt of builder.rebuildFullTextIndex(info)){
            await this.context._execute(stmt);
        }
    }

    _guardDialect(){
        return this.context.isSQLite ? 'sqlite' : this.context.isMySQL ? 'mysql' : 'postgres';
    }

    /**
     * Refuse writes to a table declaratively (a row guard, compiled to each
     * engine's trigger; see Migrations/guards.js for the condition forms and
     * what is created per engine). Replaces a guard of the same name.
     *
     * @param {{ tableName: string, name: string, on?: ('insert'|'update'|'delete')[], refuseWhen: true|object, message: string }} spec
     * @example
     * await this.createGuard({
     *     tableName: 'Workspace', name: 'vf_deleted_org_guard', on: ['insert', 'update'],
     *     refuseWhen: { all: [
     *         { exists: { tableName: 'DeletedOrganization', match: { organization_id: 'organization_id' } } },
     *         { column: 'status', notEquals: 'deleted' },
     *     ] },
     *     message: 'Organization deleted',
     * });
     */
    async createGuard(spec){
        await this._readyFor('createGuard');
        const guard = normalizeGuardSpec(spec, 'createGuard');
        const dialect = this._guardDialect();
        // The table must exist: a guard on a missing table is a mistake, and
        // PostgreSQL/MySQL would fail halfway (after the function was made).
        if(!(await this.context._SQLEngine.tableExists(guard.tableName))){
            throw new Error(`masterrecord: createGuard — table '${guard.tableName}' does not exist.`);
        }
        // In a new database a column of the condition may have its later name already, or never come (see _columnsNow()).
        const named = new Map([[null, new Set()]]);
        withColumns(guard.refuseWhen, (table, name) => { if(!named.has(table)) named.set(table, new Set()); named.get(table).add(name); return name; });
        const now = new Map();
        for(const [table, names] of named) now.set(table, await this._columnsNow(table ?? guard.tableName, [...names]));
        guard.refuseWhen = withColumns(guard.refuseWhen, (table, name) => now.get(table).name(name));
        const without = [...now.values()].find(one => one.gone);
        // The one that it replaces goes all the same.
        for(const stmt of dropGuardStatements(guard, dialect)) await this._executeGuardStatement(stmt);
        if(without) return without.skip(`createGuard ${guard.name}`);
        for(const stmt of createGuardStatements(guard, dialect)) await this._executeGuardStatement(stmt);
    }

    /**
     * Drop a row guard made by createGuard (no-op when it is not there).
     * @param {{ tableName: string, name: string }} spec
     */
    async dropGuard(spec){
        await this._readyFor('dropGuard');
        const guard = normalizeGuardSpec(spec, 'dropGuard');
        const dialect = this._guardDialect();
        // PostgreSQL drops a trigger "ON table": with the table gone, the trigger
        // went with it; only the function can be left.
        const tableThere = await this.context._SQLEngine.tableExists(guard.tableName);
        for(const stmt of dropGuardStatements(guard, dialect)){
            if(dialect === 'postgres' && !tableThere && /^DROP TRIGGER/.test(stmt)) continue;
            await this._executeGuardStatement(stmt);
        }
    }

    // MySQL takes trigger DDL over the text protocol only (ER_UNSUPPORTED_PS).
    async _executeGuardStatement(stmt){
        const engine = this.context._SQLEngine;
        if(this.context.isMySQL && engine && typeof engine._executeUnprepared === 'function'){
            return engine._executeUnprepared(stmt);
        }
        return this.context._execute(stmt);
    }

    async seed(tableName, rows){
        if(!tableName || !rows){ return; }
        await this._readyFor('seed');
        const items = Array.isArray(rows) ? rows : [rows];

        // Use query builders for consistent seed data handling
        if(this.context.isSQLite){
                        var queryBuilder = new sqliteQuery();
            for(const row of items){
                // SQLite: Use INSERT OR IGNORE for idempotency
                const query = queryBuilder.insertSeedData(tableName, row);
                const idempotentQuery = query.replace(/^INSERT INTO/, 'INSERT OR IGNORE INTO');
                await this.context._execute(idempotentQuery);
            }
        }

        if(this.context.isMySQL){
                        var queryBuilder = new sqlquery();
            for(const row of items){
                // MySQL: Use INSERT IGNORE for idempotency
                const query = queryBuilder.insertSeedData(tableName, row);
                const idempotentQuery = query.replace(/^INSERT INTO/, 'INSERT IGNORE INTO');
                await this.context._execute(idempotentQuery);
            }
        }

        if(this.context.isPostgres){
                        var queryBuilder = new postgresQuery();
            for(const row of items){
                // PostgreSQL: Use INSERT ... ON CONFLICT DO NOTHING for idempotency
                // Note: This requires a unique constraint or primary key
                const query = queryBuilder.insertSeedData(tableName, row);
                const idempotentQuery = query + ' ON CONFLICT DO NOTHING';
                await this.context._execute(idempotentQuery);
            }
            await this._advanceSequences(tableName, items);
        }
    }

    /** Rows with ids of their own leave the sequence behind on PostgreSQL: the next row of the app would get an id that is there. */
    async _advanceSequences(tableName, rows){
        const given = new Set(rows.flatMap(row => Object.keys(row).filter(name => Number.isInteger(row[name]))));
        for(const { name, dflt_value } of given.size ? await this.context._SQLEngine.getTableInfo(tableName) : []){
            if(given.has(name) && /^nextval\(/i.test(dflt_value ?? '')) await this.context._execute(advanceSequence(tableName, name));
        }
    }

    /**
     * Bulk seed data insertion (more efficient for multiple rows). Rows next to
     * each other that name the same columns go in one INSERT, so every row
     * writes its own columns and the others get the column's default.
     * @param {string} tableName - Name of the table
     * @param {Array} rows - Array of data objects
     */
    async bulkSeed(tableName, rows){
        if(!tableName || !rows || rows.length === 0){ return; }
        await this._readyFor('bulkSeed');

        const columnsOf = (row) => Object.keys(row).filter(k => !k.startsWith('__')).sort().join();
        let from = 0;
        for(let at = 1; at <= rows.length; at++){
            if(at < rows.length && columnsOf(rows[at]) === columnsOf(rows[from])) continue;
            await this._insertSeeds(tableName, rows.slice(from, at));
            from = at;
        }
    }

    /** One INSERT for rows that name the same columns. */
    async _insertSeeds(tableName, rows){

        if(this.context.isSQLite){
                        var queryBuilder = new sqliteQuery();
            const query = queryBuilder.bulkInsertSeedData(tableName, rows);
            if(query){
                const idempotentQuery = query.replace(/^INSERT INTO/, 'INSERT OR IGNORE INTO');
                await this.context._execute(idempotentQuery);
            }
        }

        if(this.context.isMySQL){
                        var queryBuilder = new sqlquery();
            const query = queryBuilder.bulkInsertSeedData(tableName, rows);
            if(query){
                const idempotentQuery = query.replace(/^INSERT INTO/, 'INSERT IGNORE INTO');
                await this.context._execute(idempotentQuery);
            }
        }

        if(this.context.isPostgres){
                        var queryBuilder = new postgresQuery();
            const query = queryBuilder.bulkInsertSeedData(tableName, rows);
            if(query){
                const idempotentQuery = query + ' ON CONFLICT DO NOTHING';
                await this.context._execute(idempotentQuery);
            }
            await this._advanceSequences(tableName, rows);
        }
    }
}


export default schema;
// Version 1.0.0 - PostgreSQL connection helper for pg 8.16.3
import pg from 'pg';
import postgresEngine from './postgresEngine.js';
import tools from './Tools.js';

const { Pool } = pg;

/**
 * PostgreSQL connection manager for MasterRecord
 * Uses pg library with connection pooling
 */
class PostgresSyncConnect {
    constructor() {
        // Not to be seen in JSON or a log: the settings have the password.
        tools.note(this, { pool: null, engine: null, config: null });
    }

    /**
     * Resolve an optional Postgres schema / search_path from the connection
     * config into a safe `search_path` value (multi-schema support).
     *
     * - `config.searchPath`: explicit, comma-separated list (first entry is
     *   where new tables are created). e.g. `'tenant1,public'`.
     * - `config.schema`: that schema and no other. With `public` behind it a
     *   table missing in the schema was read, written and altered in `public`
     *   (until 1.54.1); `searchPath: 'x,public'` asks for that.
     * - neither: returns nulls → default Postgres behavior (unchanged).
     *
     * Every identifier is validated against a strict pattern because the
     * result is interpolated into a connection `options` string and a
     * `CREATE SCHEMA` statement (neither can be parameterized). An invalid
     * name throws rather than risking injection.
     *
     * @returns {{ searchPath: string|null, primarySchema: string|null }}
     */
    static resolveSearchPath(config = {}) {
        const validIdent = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
        if (config.searchPath) {
            const parts = String(config.searchPath).split(',').map(s => s.trim()).filter(Boolean);
            if (parts.length === 0) return { searchPath: null, primarySchema: null };
            for (const p of parts) {
                if (!validIdent.test(p)) {
                    throw new Error(`PostgreSQL: invalid searchPath entry '${p}' (allowed: letters, digits, underscore; must not start with a digit)`);
                }
            }
            return { searchPath: parts.join(','), primarySchema: parts[0] };
        }
        if (config.schema) {
            const s = String(config.schema).trim();
            if (!validIdent.test(s)) {
                throw new Error(`PostgreSQL: invalid schema name '${config.schema}' (allowed: letters, digits, underscore; must not start with a digit)`);
            }
            // Unquoted, PostgreSQL would look for it in lower case.
            return { searchPath: /[A-Z]/.test(s) ? `"${s}"` : s, primarySchema: s };
        }
        return { searchPath: null, primarySchema: null };
    }

    /**
     * Initialize PostgreSQL connection
     * @param {Object} config - Connection configuration
     * @param {string} config.host - Database host (default: 'localhost')
     * @param {number} config.port - Database port (default: 5432)
     * @param {string} config.database - Database name (required)
     * @param {string} config.user - Database user (required)
     * @param {string} [config.password] - Database password; a server that trusts the user, or a .pgpass file, needs none here
     * @param {number} config.max - Max pool size (default: 20)
     * @param {number} config.idleTimeoutMillis - Idle timeout (default: 30000)
     * @param {number} config.connectionTimeoutMillis - Connection timeout (default: 2000)
     */
    async connect(config) {
        if (!config.database) {
            throw new Error('PostgreSQL: database name is required');
        }
        if (!config.user) {
            throw new Error('PostgreSQL: user is required');
        }

        // Multi-schema support: resolve an optional schema / search_path.
        const { searchPath, primarySchema } = PostgresSyncConnect.resolveSearchPath(config);

        this.config = {
            host: config.host || 'localhost',
            port: config.port || 5432,
            database: config.database,
            user: config.user,
            password: config.password || undefined,
            max: config.max || 20,
            idleTimeoutMillis: config.idleTimeoutMillis || 30000,
            connectionTimeoutMillis: config.connectionTimeoutMillis || 2000,
            ssl: config.ssl || false,
            // Enable better error messages
            application_name: 'MasterRecord',
            // A connection that nobody uses does not keep the process running.
            allowExitOnIdle: true,
        };
        this.schema = primarySchema;

        // Apply the search_path to EVERY pooled connection via the libpq
        // `options` startup parameter. This is the robust, standard approach
        // (same as Knex's searchPath): introspection (current_schemas), DDL,
        // and runtime queries then all resolve to the configured schema with
        // no per-identifier qualification needed.
        if (searchPath) {
            this.config.options = `-c search_path=${searchPath}`;
        }

        // Create connection pool
        this.pool = new Pool(this.config);
        this.pool.on('error', (err) => {
            console.error('Unexpected PostgreSQL error:', err);
        });
        this.pool.on('connect', (client) => {
            console.log('New PostgreSQL client connected');
            // The pool listens to a client only while nobody has it. An error between two statements of a transaction,
            // as when the server restarts, would end the process: the next statement of the client reports it.
            client.on('error', (err) => console.error('PostgreSQL connection lost:', err.message));
        });

        // Test connection
        try {
            const client = await this.pool.connect();
            console.log(`PostgreSQL connected to ${config.database} at ${config.host}:${config.port}${primarySchema ? ` (schema: ${primarySchema})` : ''}`);
            client.release();
        } catch (err) {
            console.error('PostgreSQL connection failed:', err.message);
            throw err;
        }

        // Ensure the target schema exists so a fresh deploy self-creates it
        // before any CREATE TABLE lands in it. (search_path may reference a
        // not-yet-existing schema harmlessly; this makes it real.)
        if (primarySchema && primarySchema !== 'public') {
            try {
                // Asked first: CREATE SCHEMA IF NOT EXISTS needs the right to make schemas, also for one that is there.
                const { rowCount } = await this.pool.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [primarySchema]);
                if (rowCount === 0) await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${primarySchema}"`);
            } catch (err) {
                console.error(`PostgreSQL: failed to ensure schema "${primarySchema}" exists:`, err.message);
                // Nobody closes the pool of a connection that failed: its connections would stay open.
                const pool = this.pool;
                this.pool = null;
                await pool.end().catch(() => {});
                throw err;
            }
        }

        // Initialize engine
        this.engine = new postgresEngine();
        this.engine.setDB(this.pool, 'postgres');
        if (!config.searchPath && primarySchema !== 'public') this.engine.ownSchema = primarySchema;

        return this.pool;
    }

    /**
     * Get the SQL engine instance
     */
    getEngine() {
        if (!this.engine) {
            throw new Error('PostgreSQL not connected. Call connect() first.');
        }
        return this.engine;
    }

    /**
     * Get the connection pool
     */
    getPool() {
        if (!this.pool) {
            throw new Error('PostgreSQL not connected. Call connect() first.');
        }
        return this.pool;
    }

    /**
     * Execute raw SQL query
     * @param {string} query - SQL query with $1, $2 placeholders
     * @param {Array} params - Query parameters
     */
    async query(query, params = []) {
        if (!this.pool) {
            throw new Error('PostgreSQL not connected. Call connect() first.');
        }

        try {
            const result = await this.pool.query(query, params);
            return result;
        } catch (err) {
            console.error('PostgreSQL query error:', err);
            throw err;
        }
    }

    /**
     * Execute query in a transaction
     * @param {Function} callback - Async function that receives client
     */
    async transaction(callback) {
        if (!this.pool) {
            throw new Error('PostgreSQL not connected. Call connect() first.');
        }

        const client = await this.pool.connect();

        try {
            await client.query('BEGIN');
            const result = await callback(client);
            await client.query('COMMIT');
            return result;
        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Transaction error:', err);
            throw err;
        } finally {
            client.release();
        }
    }

    /**
     * Check if connected
     */
    isConnected() {
        return this.pool !== null;
    }

    /**
     * Get connection info
     */
    getConnectionInfo() {
        if (!this.config) {
            return null;
        }

        return {
            host: this.config.host,
            port: this.config.port,
            database: this.config.database,
            user: this.config.user,
            maxConnections: this.config.max
        };
    }

    /**
     * Close connection pool
     */
    async close() {
        if (this.pool) {
            await this.pool.end();
            console.log('PostgreSQL pool closed');
            this.pool = null;
            this.engine = null;
        }
    }

    /**
     * Health check
     */
    async healthCheck() {
        if (!this.pool) {
            return { healthy: false, error: 'Not connected' };
        }

        try {
            const result = await this.pool.query('SELECT NOW() as time, version() as version');
            return {
                healthy: true,
                serverTime: result.rows[0].time,
                version: result.rows[0].version,
                poolSize: this.pool.totalCount,
                idleCount: this.pool.idleCount,
                waitingCount: this.pool.waitingCount
            };
        } catch (err) {
            return {
                healthy: false,
                error: err.message
            };
        }
    }
}

export default PostgresSyncConnect;

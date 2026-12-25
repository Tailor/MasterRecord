// Version 1.0.0 - MySQL async connection manager using mysql2/promise
import mysql from 'mysql2/promise';
import tools from './Tools.js';

/** Let the process end while the pool has nothing to do: a connection that nobody uses, and its timer, do not keep it. */
function endsWhenIdle(pool) {
    pool.on('release', (connection) => connection.stream.unref());
    pool.on('acquire', (connection) => connection.stream.ref());
    // The driver looks for idle connections each second, with a new timer each time.
    let timer = pool.pool._removeIdleTimeoutConnectionsTimer;
    timer?.unref();
    Object.defineProperty(pool.pool, '_removeIdleTimeoutConnectionsTimer', {
        configurable: true,
        get: () => timer,
        set: (next) => { timer = next; timer?.unref(); },
    });
}

class MySQLAsyncClient {
    constructor(config) {
        // Not to be seen in JSON or a log: they have the password.
        tools.note(this, { config: {}, pool: null });
        this.config = {
            host: config.host || 'localhost',
            port: config.port || 3306,
            user: config.user,
            password: config.password,
            database: config.database,
            waitForConnections: true,
            connectionLimit: config.connectionLimit || 10,
            maxIdle: config.maxIdle ?? 2,
            idleTimeout: config.idleTimeout ?? 30000,
            queueLimit: 0,
            // A BIGINT above 2^53 comes as text: as a number it would be another one.
            supportBigNumbers: true
        };

        // Pass through SSL config for managed databases (DigitalOcean, AWS RDS, PlanetScale, etc.)
        if (config.ssl !== undefined) {
            this.config.ssl = config.ssl;
        }

        // Signing in with a password and no TLS can need the server's RSA key (MySQL 8's
        // default, caching_sha2_password). mysql2 3.26.0 and later take it from the server
        // only when told to, because somebody in between could send another key.
        for (const option of ['serverPublicKey', 'allowPublicKeyRetrieval']) {
            if (config[option] !== undefined) this.config[option] = config[option];
        }
    }

    async connect() {
        try {
            this.pool = mysql.createPool(this.config);
            endsWhenIdle(this.pool);
            // Test connection
            const connection = await this.pool.getConnection();
            console.log('[MySQL] Connection pool initialized successfully');
            connection.release();
        } catch (error) {
            console.error('[MySQL] Connection failed:', error.message);
            // A pool whose first connection failed (wrong database, refused,
            // bad credentials) still holds sockets and timers: end it, or every
            // failed connect or retry leaks one and keeps the process alive.
            if (this.pool) {
                const pool = this.pool;
                this.pool = null;
                try { await pool.end(); } catch (_) { /* already unusable */ }
            }
            throw error;
        }
    }

    getPool() {
        return this.pool;
    }

    async close() {
        if (this.pool) {
            await this.pool.end();
            console.log('[MySQL] Connection pool closed');
        }
    }
}

export default MySQLAsyncClient;

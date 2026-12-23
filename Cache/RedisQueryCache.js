import crypto from 'node:crypto';
import tools from '../Tools.js';
import { rowsToText, textToRows } from './rowText.js';

const CHANNEL = 'cache-invalidate';
const LOCAL_MS = 30000;      // how long a process trusts its own copy

/**
 * Distributed Query Cache using Redis
 * For multi-process/clustered deployments
 *
 * Make one for the process and give it to every context: it has a connection
 * of its own, on which it hears of the changes of other processes.
 *
 * It keeps the rows as the database gave them, and the query makes entities of
 * them on every read (`keepsRows`).
 *
 * Every table has a version in Redis, which a change of the table replaces, and
 * the version is part of the key under which rows are kept. So rows read before
 * a change can be stored late, but nobody asks for them any more.
 */
class RedisQueryCache {
    constructor(redisClient, options = {}) {
        this.redis = redisClient;
        this.keepsRows = true;
        this.localCache = new Map();  // L1 cache (in-memory): key -> { text, table, timestamp }
        this.localMaxSize = options.localMaxSize || 1000;
        this.versions = new Map();    // table -> { version, timestamp }: the copy of this process
        this.ttl = options.ttl || 5 * 60;  // Redis uses seconds
        this.enabled = options.enabled !== false;
        this.prefix = options.prefix || 'qcache:';

        // Subscribe to invalidation events
        this._setupInvalidationSubscription();
    }

    generateKey(query, params, tableName) {
        const hash = crypto.createHash('sha256')
            .update(tools.keyText({query, params}))
            .digest('hex');
        return `${this.prefix}${tableName}:${hash}`;
    }

    // '#' is in no table's name.
    _allKey() { return `${this.prefix}#version`; }
    _versionKey(tableName) { return `${this._allKey()}:${tableName}`; }

    /**
     * The version of a table. Ask for it before the rows are read, and give it to
     * get() and set(). null when Redis does not answer: nothing is cached then.
     */
    async stamp(tableName) {
        if (!this.enabled) return null;
        const known = this.versions.get(tableName);
        if (known && Date.now() - known.timestamp < LOCAL_MS) return known.version;
        // Kept while it is asked for, so that queries which start together ask once.
        const asked = { version: this._readVersion(tableName), timestamp: Date.now() };
        this.versions.set(tableName, asked);
        const version = await asked.version;
        asked.version = version;
        if (version === null && this.versions.get(tableName) === asked) this.versions.delete(tableName);
        return version;
    }

    async _readVersion(tableName) {
        try {
            const [all, table] = await Promise.all([this.redis.get(this._allKey()), this.redis.get(this._versionKey(tableName))]);
            return `${all || 0}.${table || 0}`;
        } catch (error) {
            console.error('[RedisQueryCache] Get error:', error);
            return null;
        }
    }

    async get(cacheKey, stamp) {
        if (!this.enabled || stamp === null) return null;
        const key = stamp === undefined ? cacheKey : `${cacheKey}:${stamp}`;

        // L1: Check local cache first (fast)
        const entry = this.localCache.get(key);
        if (entry) {
            if (Date.now() - entry.timestamp < LOCAL_MS) return textToRows(entry.text);
            this.localCache.delete(key);
        }

        // L2: Check Redis (distributed)
        try {
            const text = await this.redis.get(key);
            if (text) {
                const rows = textToRows(text);
                this._keepLocal(key, text, stamp);
                return rows;
            }
        } catch (error) {
            console.error('[RedisQueryCache] Get error:', error);
        }

        return null;
    }

    async set(cacheKey, data, tableName, stamp) {
        if (!this.enabled || stamp === null) return;
        const key = stamp === undefined ? cacheKey : `${cacheKey}:${stamp}`;

        try {
            const text = rowsToText(data);
            this._keepLocal(key, text, stamp);
            await this.redis.setex(key, this.ttl, text);
        } catch (error) {
            console.error('[RedisQueryCache] Set error:', error);
        }
    }

    _tableOf(key) { return key.slice(this.prefix.length).split(':')[0]; }

    _keepLocal(key, text, stamp) {
        const table = this._tableOf(key);
        // The table changed since the version was asked for.
        if (stamp !== undefined && this.versions.get(table)?.version !== stamp) return;
        this.localCache.delete(key);
        if (this.localCache.size >= this.localMaxSize) this.localCache.delete(this.localCache.keys().next().value);
        this.localCache.set(key, { text, table, timestamp: Date.now() });
    }

    /** Forget what this process knows of a table, or of every one. */
    _dropLocal(tableName) {
        if (tableName === undefined) {
            this.versions.clear();
            this.localCache.clear();
            return;
        }
        this.versions.delete(tableName);
        for (const [key, entry] of this.localCache) if (entry.table === tableName) this.localCache.delete(key);
    }

    /**
     * Give a table, or everything, a new version. It lives longer than any rows
     * of the version before. Sent before anything else is, so a query that this
     * process starts next already sees it.
     */
    async _newVersion(key) {
        await this.redis.setex(key, this.ttl * 2, crypto.randomUUID());
    }

    async invalidateTable(tableName) {
        try {
            this._dropLocal(tableName);
            await this._newVersion(this._versionKey(tableName));

            // The rows of the versions before, and those of a process that runs an older release.
            const keys = await this.redis.keys(`${this.prefix}${tableName}:*`);
            if (keys.length > 0) {
                await this.redis.del(...keys);
            }

            // Publish invalidation to other processes
            await this.redis.publish(CHANNEL, JSON.stringify({
                table: tableName,
                timestamp: Date.now()
            }));

        } catch (error) {
            console.error('[RedisQueryCache] Invalidate error:', error);
        }
    }

    _setupInvalidationSubscription() {
        const hear = (message) => {
            try {
                const event = JSON.parse(message);
                if (event.all) this._dropLocal();
                else this._dropLocal(event.table);
            } catch (error) {
                console.error('[RedisQueryCache] Subscription error:', error);
            }
        };

        // Subscribe to invalidation messages from other processes. ioredis gives a
        // message to on('message') and tells the callback of subscribe() that it is
        // subscribed: (error, count). Other clients give the message to the callback.
        const subscriber = this.redis.duplicate();
        if (typeof subscriber.on === 'function') {
            subscriber.on('message', (channel, message) => { if (channel === CHANNEL) hear(message); });
        }
        const subscribed = subscriber.subscribe(CHANNEL, (first) => {
            if (typeof first === 'string') hear(first);
            else if (first) console.error('[RedisQueryCache] Subscription error:', first);
        });
        if (subscribed && typeof subscribed.catch === 'function') {
            subscribed.catch((error) => console.error('[RedisQueryCache] Subscription error:', error));
        }
        this._subscriber = subscriber;
    }

    async clear() {
        try {
            this._dropLocal();
            const version = this._newVersion(this._allKey());
            const keys = (await this.redis.keys(`${this.prefix}*`)).filter(key => !this._isVersion(key));
            await version;
            if (keys.length > 0) {
                await this.redis.del(...keys);
            }
            await this.redis.publish(CHANNEL, JSON.stringify({ all: true, timestamp: Date.now() }));
        } catch (error) {
            console.error('[RedisQueryCache] Clear error:', error);
        }
    }

    _isVersion(key) { return key === this._allKey() || key.startsWith(`${this._allKey()}:`); }

    async getStats() {
        let size = 0;
        try {
            size = (await this.redis.keys(`${this.prefix}*`)).filter(key => !this._isVersion(key)).length;
        } catch (error) {
            console.error('[RedisQueryCache] GetStats error:', error);
        }
        return {
            size,
            localSize: this.localCache.size,
            enabled: this.enabled,
            ttl: this.ttl
        };
    }
}

export default RedisQueryCache;

/**
 * MasterRecord Context - Fortune 500 Production-Grade ORM
 *
 * Enterprise-level database context with:
 * - Multi-database support (PostgreSQL, MySQL, SQLite)
 * - Query result caching with automatic invalidation
 * - Entity tracking and change detection
 * - Transaction management
 * - Batch operations for performance
 * - Security hardening (SQL injection prevention, input validation)
 *
 * @version 1.1.0
 * @license MIT
 */

// Core dependencies
import util from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import modelBuilder from './Entity/entityModelBuilder.js';
import query from './QueryLanguage/queryMethods.js';
import tools from './Tools.js';
import DatabaseFacade from './Migrations/DatabaseFacade.js';
import { namesOfKeys } from './Migrations/indexKeys.js';
import SQLLiteEngine from './SQLLiteEngine.js';
import MySQLEngine from './mySQLEngine.js';
import insertManager from './insertManager.js';
import { carriedRows, deleteWaves, insertWaves, joinNewParents, tableGraph, tableOf } from './insertOrder.js';
import { fieldsToWrite, forgetParents, linkToOwner, relationOfColumn } from './parentLinks.js';
import { editsSinceSent, forgetSent } from './Entity/sentValues.js';
import deleteManager from './deleteManager.js';
import EntityTrackerModel from './Entity/entityTrackerModel.js';
import FieldTransformer from './Entity/fieldTransformer.js';
import { storedValue } from './Entity/storedValue.js';
import { ConcurrencyError } from './errors.js';
import { withRetry } from './resilience.js';
import { log } from './logging.js';
import { normalizeFault, addFault, clearFaults } from './faults.js';
import { runAs, knownInside } from './transactionFlow.js';

// The transaction scopes the running code is inside, innermost first. Contexts
// made from the same settings share one connection (engine), so work another
// context does inside transaction(fn) has to join that transaction: waiting for
// it would wait forever (1.45.0). Work that joins has a scope of its own.
//   engine, isolation
//   open     takes work
//   pending  what joined it and is not over; queue: the last of them
//   parent   the scope around it
//   done     (joined work) kept when it is over
//   others   (transaction(fn)) rows that code outside fn made pending since transaction() was called
//   loose    the scope of a beginTransaction() that is open in it
//   saving   (a save's own transaction) the context whose rows it writes
const _transactionScopes = new AsyncLocalStorage();
// Handlers of an event that a save fires while it keeps the engine lock: { engine, open, saving, __saveQueue, parent }.
// What they write must not wait for that save, which waits for them. It queues here instead (1.62.0).
const _insideSaves = new AsyncLocalStorage();
// The contexts whose 'writing' handlers are being asked in this chain of calls.
const _askingBeforeWrite = new AsyncLocalStorage();
const newScope = (engine, isolation, parent) => ({ engine, isolation, open: true, pending: new Set(), queue: null, parent, done: null, others: null, loose: null, saving: null });
/** Was the running code called from inside this scope? */
function isInScope(scope) {
    for (let at = _transactionScopes.getStore(); at; at = at.parent) if (at === scope) return true;
    return false;
}

import { globSync } from 'glob';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import MySQLAsyncClient from './mySQLConnect.js';
import PostgresClient from './postgresSyncConnect.js';
import QueryCache from './Cache/QueryCache.js';
import DependencyGraph from './Migrations/dependencyGraph.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve the consuming application's root directory (replaces the former
// `app-root-path` dependency). If masterrecord is installed under node_modules,
// the app root is the directory containing that node_modules; otherwise walk up
// from the current working directory to the nearest package.json, falling back
// to cwd. Used to locate the app's config/environments/*.json files.
function findAppRoot(){
    const marker = `${path.sep}node_modules${path.sep}`;
    const idx = __dirname.lastIndexOf(marker);
    if(idx !== -1){ return __dirname.slice(0, idx); }
    let dir = process.cwd();
    while(true){
        if(fs.existsSync(path.join(dir, 'package.json'))){ return dir; }
        const parent = path.dirname(dir);
        if(parent === dir){ return process.cwd(); }
        dir = parent;
    }
}

// ============================================================================
// GLOBAL POOL REGISTRY - One pool per database, shared across all contexts
// ============================================================================

const _pools = global.__MR_POOLS__ || (global.__MR_POOLS__ = new Map());

// ADO.NET-style connection pooling (what EF sits on top of): when a pooled
// connection's refCount reaches zero it is NOT physically closed — it is kept
// OPEN and IDLE so the next context that needs it reuses a warm connection
// (this is why EF does not reconnect on every scope/DbContext dispose). A
// background reaper physically closes connections that have been idle longer
// than the timeout, so idle connections are eventually reclaimed. Set
// MR_POOL_IDLE_MS=0 to disable retention (close immediately at refCount 0).
const _POOL_IDLE_MS = process.env.MR_POOL_IDLE_MS !== undefined && Number(process.env.MR_POOL_IDLE_MS) >= 0
    ? Number(process.env.MR_POOL_IDLE_MS)
    : 60_000;
let _poolReaper = global.__MR_POOL_REAPER__ || null;
function _ensurePoolReaper() {
    if (_poolReaper || _POOL_IDLE_MS <= 0) return;
    _poolReaper = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of _pools) {
            if (entry && !entry.promise && entry.refCount <= 0
                && entry.idleSince != null && (now - entry.idleSince) >= _POOL_IDLE_MS) {
                _pools.delete(key);
                try {
                    if (entry.engine && typeof entry.engine.close === 'function') {
                        Promise.resolve(entry.engine.close()).catch(() => {});
                    }
                } catch (_) { /* best-effort */ }
            }
        }
    }, Math.min(Math.max(_POOL_IDLE_MS, 1000), 30_000));
    if (typeof _poolReaper.unref === 'function') _poolReaper.unref();  // never keep the process alive
    global.__MR_POOL_REAPER__ = _poolReaper;
}

// Registry of live context instances so saveChanges()/close() can detect entities
// with unsaved changes that are tracked by a DIFFERENT context instance — the
// classic "saveChanges() succeeded but nothing was written" bug: you mutate an
// entity loaded by context A, then call saveChanges() on context B (a different
// instance), and B silently writes nothing because A owns the change tracking.
//
// Leak-safe: the Set holds WeakRefs, and a FinalizationRegistry prunes a WeakRef
// once its target is GC'd. Live contexts are also removed explicitly on close().
//
// The WeakRefs point at a small entry ({ dirty: <the context's dirty index> }),
// never at the context itself. Creating a WeakRef (and every deref()) adds its
// target to V8's "kept during job" list, which holds it STRONGLY until the
// current job ends. A job ends only when control returns to the event loop, so
// in a long chain of awaits that never does (synchronous SQLite, a run driven
// in microtasks) every context created stayed alive with all its dbsets (about
// 3 MB for a 311-table context), closed or not. Pinning the entry instead pins
// only the dirty index, which is empty once the context saved or closed.
//
// The global key changed with this shape (v2), so a second copy of the package
// loaded in the same process never mixes the two kinds of entry.
const _liveContexts = global.__MR_LIVE_CONTEXTS_V2__ || (global.__MR_LIVE_CONTEXTS_V2__ = new Set());
const _liveContextFinalizer = global.__MR_LIVE_CTX_FIN_V2__ || (global.__MR_LIVE_CTX_FIN_V2__ =
    new FinalizationRegistry((ref) => { _liveContexts.delete(ref); }));

function _poolKey(type, cfg) {
    if (type === 'sqlite') return `sqlite:${cfg.completeConnection || cfg.connection}${cfg.readonly ? '#readonly' : ''}`;
    const host = cfg.host || 'localhost';
    const port = cfg.port || (type === 'mysql' ? 3306 : 5432);
    let key = `${type}:${cfg.user}@${host}:${port}/${cfg.database}`;
    // Postgres: the schema / search_path is a PER-CONNECTION setting. Two contexts
    // on the SAME database but DIFFERENT schemas must NOT share a pooled connection
    // — otherwise the second context reuses the first's connection (whose
    // search_path was already set) and its CREATE TABLE / queries land in the
    // WRONG schema. This was the update-database-all cross-context bug that created
    // tables in the wrong schemas. Fold the resolved search_path into the key so
    // different-schema contexts get their own pool (same-schema contexts still
    // share one). MySQL needs nothing here — its "database" IS the schema and is
    // already in the key. (`schema: 'x'` and `searchPath: 'x'` resolve to the
    // same value, so they correctly share a pool.)
    if (type === 'postgres' || type === 'postgresql') {
        let searchPath = '';
        try {
            searchPath = (PostgresClient.resolveSearchPath(cfg).searchPath) || '';
        } catch (_) {
            // Invalid schema names are surfaced later by connect(); for keying,
            // fall back to the raw values so distinct configs still don't collide.
            searchPath = String(cfg.searchPath || cfg.schema || '');
        }
        if (searchPath) { key += `#${searchPath}`; }
    }
    return key;
}

// ----------------------------------------------------------------------------
// SQLite pooled connections and the file they were opened on
// ----------------------------------------------------------------------------
// A pooled SQLite connection stays open after the last context closes (see
// _POOL_IDLE_MS). If the file is deleted (or replaced) meanwhile, that
// connection still points at the old, unlinked file: a new context on the same
// path reused it and its first write failed with "attempt to write a readonly
// database" until the reaper closed it. Each pooled SQLite entry remembers the
// file's identity (device + inode) and is reused only while the path still
// names that file; otherwise it is retired and a fresh connection is opened.
// A retired entry still serves the contexts that hold it and is closed when
// the last of them closes.
const _retiredSqlite = global.__MR_RETIRED_SQLITE__ || (global.__MR_RETIRED_SQLITE__ = new Set());

const IN_MEMORY = ':memory:';
let _inMemory = 0;

function _sqliteFileId(file) {
    if (!file || file === IN_MEMORY || String(file).startsWith('file:')) return null;
    try { const st = fs.statSync(file); return `${st.dev}:${st.ino}`; } catch (_) { return 'missing'; }
}

// The pooled entry for `key` if it may be reused, else null (a stale entry is
// retired: closed now when idle, or when its last context closes).
function _reusableSqliteEntry(key, file) {
    const entry = _pools.get(key);
    if (!entry) return null;
    if (entry.fileId == null || entry.fileId === _sqliteFileId(file)) return entry;
    _pools.delete(key);
    if (entry.refCount > 0) {
        _retiredSqlite.add(entry);
    } else {
        try { if (entry.engine && typeof entry.engine.close === 'function') Promise.resolve(entry.engine.close()).catch(() => {}); } catch (_) { /* best-effort */ }
    }
    return null;
}

// ----------------------------------------------------------------------------
// One clean copy per row
// ----------------------------------------------------------------------------
// A tracked query returns the row as the database has it now, as a new object,
// and releases the clean copy of that row this context already holds. Without
// this a long-lived context that re-reads the same rows kept a new tracked copy
// per read, so memory grew with the number of reads instead of the number of
// distinct rows. The key is "<table>\0<primary key>".

// Entity definition -> its primary-key column names, or null when the type
// cannot be keyed (no key, or a key column that is a navigation).
const _identityColumnsCache = new WeakMap();

function _identityColumns(def) {
    let cols = _identityColumnsCache.get(def);
    if (cols !== undefined) return cols;
    cols = tools.primaryKeys(def);
    if (cols.length === 0 || cols.some(k => def[k].relationshipType === 'belongsTo')) cols = null;
    _identityColumnsCache.set(def, cols);
    return cols;
}

// One key column value as a string, or null when it cannot identify a row
// (unset, or a type with no reliable string form). Numbers and numeric strings
// map to the same text on purpose: Postgres returns BIGINT as "5" where the app
// assigned 5, and both name the same row. A column holds one type, so this
// cannot make two different rows equal.
function _identityPart(v) {
    switch (typeof v) {
        case 'string': return v === '' ? null : v;
        case 'number': return Number.isFinite(v) ? String(v) : null;
        case 'bigint': return String(v);
        case 'boolean': return v ? 'true' : 'false';
        case 'object':
            if (v === null) return null;
            if (v instanceof Date) { const t = v.getTime(); return Number.isNaN(t) ? null : `\u0001d${t}`; }
            if (ArrayBuffer.isView(v)) return `\u0001x${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')}`;
            return null;
        default: return null;
    }
}

// Identity key for one row of `def`. `read(column)` returns that column's value
// in its in-memory form. null = this row cannot be identity-resolved.
function _identityKey(def, read) {
    const cols = def ? _identityColumns(def) : null;
    if (!cols) return null;
    if (cols.length === 1) {
        const p = _identityPart(read(cols[0]));
        return p === null ? null : `${def.__name}\u0000${p}`;
    }
    const parts = new Array(cols.length);
    for (let i = 0; i < cols.length; i++) {
        const p = _identityPart(read(cols[i]));
        if (p === null) return null;
        parts[i] = p;
    }
    return `${def.__name}\u0000${JSON.stringify(parts)}`;
}

/**
 * Default size of a context's tracked set at which a one-time warning is
 * logged. Override per context with setTrackedEntityWarningThreshold(n), or
 * process-wide with MASTERRECORD_TRACKED_WARN_THRESHOLD=<n>; 0 turns it off.
 */
const DEFAULT_TRACKED_WARN_THRESHOLD = 10000;

// ============================================================================
// CONSTANTS - Extract all magic numbers for maintainability
// ============================================================================

/**
 * Maximum number of directory hops when searching for config files
 * Prevents infinite loops and excessive filesystem traversal
 */
const MAX_CONFIG_SEARCH_HOPS = 12;

/**
 * Default query cache TTL in milliseconds (5 seconds - request-scoped)
 */
const DEFAULT_CACHE_TTL_MS = 5000;

/**
 * Default maximum cache size (number of entries)
 */
const DEFAULT_CACHE_MAX_SIZE = 1000;

/**
 * Table name validation regex - prevents SQL injection
 * Allows: letters, numbers, underscores. Must start with letter or underscore.
 */
const TABLE_NAME_VALIDATION_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Supported database types
 */
const DB_TYPES = {
    SQLITE: 'sqlite',
    BETTER_SQLITE3: 'better-sqlite3',
    MYSQL: 'mysql',
    POSTGRES: 'postgres',
    POSTGRESQL: 'postgresql'
};

/**
 * Default database ports
 */
const DEFAULT_PORTS = {
    MYSQL: 3306,
    POSTGRES: 5432
};

// ============================================================================
// CUSTOM ERROR CLASSES - Professional error handling
// ============================================================================

/**
 * Base error class for MasterRecord context errors
 */
class ContextError extends Error {
    constructor(message, context = {}) {
        super(message);
        this.name = this.constructor.name;
        this.context = context;
        Error.captureStackTrace(this, this.constructor);
    }
}

/**
 * Configuration/environment file errors
 */
class ConfigurationError extends ContextError {
    constructor(message, context = {}) {
        super(message, context);
    }
}

const SHOWN_SETTINGS = new Set(['type', 'host', 'port', 'user', 'database', 'schema', 'searchPath', 'tablePrefix']);

/** Connection settings for an error, which often ends in a log: every setting by name, the values of the harmless ones only. */
function shownSettings(settings) {
    if (!settings || typeof settings !== 'object') return typeof settings;
    return Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, SHOWN_SETTINGS.has(k) || v === undefined || v === null ? v : '***']));
}

/**
 * Database connection errors
 */
class DatabaseConnectionError extends ContextError {
    constructor(message, dbType, context = {}) {
        super(message, { ...context, dbType });
    }
}

/**
 * Entity validation errors
 */
class EntityValidationError extends ContextError {
    constructor(message, entityName, context = {}) {
        super(message, { ...context, entityName });
    }
}

const ownedNames = new WeakMap();   // entity definition -> the names of its owned() fields
function ownedFields(def) {
    let names = ownedNames.get(def);
    if (!names) {
        names = Object.keys(def).filter(k => !k.startsWith('__') && def[k] && typeof def[k] === 'object' && def[k].owned);
        ownedNames.set(def, names);
    }
    return names;
}

/**
 * MasterRecord Database Context
 *
 * Manages database connections, entity registration, change tracking, and query caching.
 * Supports PostgreSQL, MySQL, and SQLite with a unified API.
 *
 * @class context
 * @example
 * class AppContext extends context {
 *     constructor() {
 *         super();
 *         this.env({ type: 'postgres', host: 'localhost', database: 'myapp' });
 *         this.dbset(User);
 *         this.dbset(Post);
 *     }
 * }
 */
class context {
    // Model validation state
    _isModelValid = {
        isValid: true,
        errors: []
    };

    // Entity collections
    __entities = [];
    __builderEntities = [];
    // Change tracking has a SINGLE source of truth: the identity map
    // (__ID -> entity). The tracked-entity LIST is a derived read-only view, so
    // the two can never desynchronise — a dual array+map registry silently lost
    // writes whenever the two disagreed (a stale/colliding id in one but not the
    // other). All mutations go through __track / __untrack / __clearTracked.
    __trackedEntitiesMap = new Map();  // __ID -> entity; the authority
    __neverSaved = new WeakSet();      // removed after add() or new(), before a save
    __savedWithOwned = new Set();      // a WeakRef to each saved row that has owned values (see _watchOwned)
    __watched = new WeakMap();         // such a row -> its WeakRef
    __holderOfOwned = new WeakMap();   // an owned value -> its row, which lives as long as the value
    // Identity index beside the map: "<table>\0<primary key>" -> the tracked
    // instance of that row a query's read replaces, or which has pending changes.
    // __identityCopies holds the row's clean copy while an instance with pending
    // changes holds the key, so that copy is released by the next read as well.
    // __identityKeys remembers which key each entity was indexed under, so it can
    // be removed even after its key value changed. All three are kept in step by
    // __track / __untrack / __clearTracked.
    __identityIndex = new Map();
    __identityCopies = new Map();
    __identityKeys = new WeakMap();
    // One-time "tracked set is large" warning (see __checkTrackedSize).
    __trackedWarnThreshold = undefined;   // undefined = not resolved yet
    __trackedWarned = false;
    // Default query tracking behavior, EF-style (QueryTrackingBehavior).
    // 'track'  — queries track their results (edits persist); the default.
    // 'no-track' — queries do NOT track (read-only; nothing retained). Set once
    //   on a long-lived/singleton context so read endpoints don't grow the
    //   tracked set; opt back in per query with .asTracking() where you update.
    __queryTrackingBehavior = 'track';
    // Dirty index (like EF Core's StateManager): the subset of tracked entities
    // that are insert/modified/delete. Entities enter it the moment a setter /
    // add() / remove() makes them dirty, and leave it when flushed or detached.
    // saveChanges() reads ONLY this set, so a flush is O(changes) — not O(total
    // tracked) — and an empty save is O(1), even with tens of thousands tracked.
    __dirtyEntities = new Set();
    // Named global query filters (EF Core HasQueryFilter / named filters in
    // EF 10): Map<tableName, Map<filterName, { expr, args }>>. Applied to every
    // query on that entity unless the query calls ignoreQueryFilters().
    __queryFilters = new Map();
    // Context-level event listeners (EF SavingChanges/SavedChanges/
    // SaveChangesFailed, ChangeTracker.Tracked/StateChanged, and a 'command'
    // observer akin to IDbCommandInterceptor): Map<event, Set<fn>>.
    __listeners = new Map();
    __relationshipModels = [];
    __contextSeedData = {};  // Store seed data by table name
    __contextSeedConfig = {  // Seed data configuration
        generateDownMigrations: false,
        downStrategy: 'delete',
        deleteByPrimaryKey: true,
        onRollbackError: 'warn',
        detectCircularDependencies: true,
        circularStrategy: 'warn',
        defaultStrategy: 'insert'  // 'insert' | 'upsert'
    };

    // Configuration
    __environment = '';
    __name = '';
    tablePrefix = '';

    // Database type flags
    isSQLite = false;
    isMySQL = false;
    isPostgres = false;

    // Async readiness flag — set by _ensureReady() after _initPromise resolves
    _ready = false;
    __closed = false;    // set by close()

    // Static shared cache - all context instances share the same cache
    static _sharedQueryCache = null;

    // Sequential ID counter for collision-safe entity tracking
    static _nextEntityId = 1;

    // Global model registry - tracks registered models per context class
    // Structure: { 'userContext': Set(['User', 'Auth', 'Settings']), 'qaContext': Set([...]) }
    // Purpose: Prevents duplicate warnings when CLI instantiates same context multiple times
    static _globalModelRegistry = {};

    /**
     * Creates a new database context instance
     *
     * @constructor
     */
    constructor() {
        // Set environment from process.env.master or default
        this.__environment = process.env.master || '';
        this.__name = this.constructor.name;
        this._SQLEngine = null;  // Will be set during database initialization
        this.__trackedEntitiesMap = new Map();  // Initialize Map for O(1) lookups

        this._registerLive();

        // Track if this is the first instance of this context class
        // Used to determine if duplicate warnings should be shown
        const globalRegistry = context._globalModelRegistry[this.__name];
        this.__isFirstInstance = !globalRegistry || globalRegistry.size === 0;

        // Initialize global model registry for this context class if not exists
        // This prevents duplicate warnings when CLI instantiates the same context multiple times
        if (!context._globalModelRegistry[this.__name]) {
            context._globalModelRegistry[this.__name] = new Set();
        }

        // Initialize shared query cache (only once across all instances)
        if (!context._sharedQueryCache) {
            const cacheConfig = {
                ttl: this._parseIntegerEnv('QUERY_CACHE_TTL', DEFAULT_CACHE_TTL_MS),
                maxSize: this._parseIntegerEnv('QUERY_CACHE_SIZE', DEFAULT_CACHE_MAX_SIZE),
                enabled: process.env.QUERY_CACHE_ENABLED !== 'false'
            };

            context._sharedQueryCache = new QueryCache(cacheConfig);
        }

        // Reference the shared cache
        this._queryCache = context._sharedQueryCache;
    }

    /**
     * Parameter placeholder accessor for TypeScript / ESLint-clean queries.
     *
     * Bare `$$` in a lambda body is a free identifier that fails static
     * analysis. Accessing `ctx.$$` (or `this.$$` from inside a context method)
     * is a valid property reference, so editors and type checkers won't flag it.
     *
     * The getter just returns the string `'$$'`. The lambda is never evaluated
     * at runtime — `.where()` / `.orderBy()` / `.and()` stringify it and treat
     * any `<ident>.$$` token (or bare `$$`) as a parameter placeholder.
     *
     * @example
     * // Bare $$ — works, but ESLint/TS flag it
     * await ctx.User.where('u => u.id == $$', 42).single();
     *
     * @example
     * // ctx.$$ — same behavior, ESLint/TS-clean
     * await ctx.User.where(u => u.id == ctx.$$, 42).single();
     */
    get $$() {
        return '$$';
    }

    /**
     * Register this instance for cross-context change-tracking detection
     * (see _liveContexts). The registry holds a WeakRef to an entry that
     * shares this context's dirty index and must never reference the context
     * itself (see _liveContexts for why); removed on close() and pruned on GC.
     */
    _registerLive() {
        if (this.__liveRef) return;
        this.__liveEntry = { dirty: this.__dirtyEntities };
        this.__liveRef = new WeakRef(this.__liveEntry);
        _liveContexts.add(this.__liveRef);
        _liveContextFinalizer.register(this.__liveEntry, this.__liveRef, this.__liveRef);
    }

    /** In JSON and in a log a context is its name: its settings have the password of the database. */
    toJSON() { return { context: this.constructor.name }; }
    [util.inspect.custom]() { return `${this.constructor.name} {}`; }

    /**
     * Ensure the database engine is initialized and ready for queries.
     *
     * If an async init is in flight (_initPromise), awaits it.
     * If _SQLEngine is still null after that, throws a clear error.
     * Subsequent calls are a single boolean check (no-op).
     *
     * @throws {DatabaseConnectionError} If the engine failed to initialize
     */
    async _ensureReady() {
        if (this._ready) return;
        if (this._initPromise) {
            await this._initPromise;
        }
        if (!this._SQLEngine && this.__closed) {
            throw new DatabaseConnectionError(
                `This context is closed (${this.constructor.name}). Make a new one for more work, or close it later.`,
                this.isMySQL ? 'MySQL' : this.isPostgres ? 'PostgreSQL' : 'SQLite'
            );
        }
        if (!this._SQLEngine) {
            const dbType = this.isMySQL ? 'MySQL' :
                           this.isPostgres ? 'PostgreSQL' :
                           this.isSQLite ? 'SQLite' : 'unknown';
            throw new DatabaseConnectionError(
                'Database engine not initialized. Ensure you have awaited env() or the appropriate use*() method before querying.',
                dbType,
                { hasInitPromise: !!this._initPromise, isSQLite: this.isSQLite, isMySQL: this.isMySQL, isPostgres: this.isPostgres }
            );
        }
        this._ready = true;
        // 'command' listeners registered before the engine was up attach now.
        if (this._hasListeners('command')) this._attachCommandObserver();
        // Faults injected before the engine was up attach now, too.
        if (this.__pendingFaults && this.__pendingFaults.length) {
            for (const p of this.__pendingFaults.splice(0)) p.attach(this._SQLEngine);
        }
    }

    /**
     * Parse integer environment variable with validation
     *
     * @private
     * @param {string} key - Environment variable name
     * @param {number} defaultValue - Default value if not set or invalid
     * @returns {number} Parsed integer or default
     */
    _parseIntegerEnv(key, defaultValue) {
        const value = process.env[key];
        if (!value) return defaultValue;

        const parsed = parseInt(value, 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue;
    }

    /**
     * Initialize SQLite database connection
     *
     * Expected configuration model:
     * {
     *     "type": "better-sqlite3",
     *     "connection": "/db/mydb.sqlite",  // or "/db/" (auto-creates <contextname>.sqlite)
     *     "password": "",
     *     "username": ""
     * }
     *
     * @private
     * @param {object} env - SQLite configuration object
     * @param {string} sqlName - SQLite driver name (e.g., 'better-sqlite3')
     * @returns {object} SQLite database instance
     * @throws {DatabaseConnectionError} If connection fails
     */
    __SQLiteInit(env, sqlName) {
        try {
            const dbAddress = env.completeConnection;

            // Validate database path
            if (!dbAddress || typeof dbAddress !== 'string') {
                throw new DatabaseConnectionError(
                    'SQLite connection path is required and must be a string',
                    DB_TYPES.SQLITE,
                    { sqlName, providedConnection: env.connection }
                );
            }

            // Create database connection with validated path
            const db = new Database(dbAddress, env);
            db.__name = sqlName;
            // Enforce FOREIGN KEY constraints (off by default in SQLite, per
            // connection). Without this, the FK clauses migrations now emit
            // would be inert. Set MR_SQLITE_FOREIGN_KEYS=off to opt out.
            if (process.env.MR_SQLITE_FOREIGN_KEYS !== 'off') {
                try { db.pragma('foreign_keys = ON'); } catch (_) { /* older driver */ }
            }
            this._SQLEngine = new SQLLiteEngine();

            return db;
        } catch (error) {
            // Preserve original error if it's already a ContextError
            if (error instanceof ContextError) {
                throw error;
            }

            // Wrap other errors with context
            throw new DatabaseConnectionError(
                `Failed to initialize SQLite database: ${error.message}`,
                DB_TYPES.SQLITE,
                {
                    sqlName,
                    originalError: error.message,
                    stack: error.stack
                }
            );
        }
    }

    /**
     * Open the SQLite file of these settings: the connection that another
     * context has on it, or a new one. Makes the folder and the file.
     *
     * @private
     * @param {object} options - The settings, with the path in completeConnection
     */
    _openSqlite(options) {
        const file = options.completeConnection;
        tools.note(this, { __sqliteOptions: options });   // ensureCreated() after ensureDeleted() opens it again
        if (!options.readonly && file !== IN_MEMORY) fs.mkdirSync(path.dirname(file), { recursive: true });

        // A database in memory belongs to its connection: every context has one of its own, until it is closed.
        const key = file === IN_MEMORY ? `sqlite:${IN_MEMORY}#${++_inMemory}` : _poolKey('sqlite', options);
        const cached = _reusableSqliteEntry(key, file);
        if (cached) {
            cached.refCount++;
            cached.idleSince = null;
            this.db = cached.db;
            this._SQLEngine = cached.engine;
            return;
        }
        this.db = this.__SQLiteInit(options, 'better-sqlite3');
        this._SQLEngine.setDB(this.db, 'better-sqlite3');
        _pools.set(key, { db: this.db, engine: this._SQLEngine, refCount: 1, dbType: 'sqlite', file, fileId: _sqliteFileId(file) });
    }

    /** The connection is there again after close(): ensureCreated() after ensureDeleted(), or a database that was missing. */
    async _reopened() {
        this._initPromise = null;   // what came of the first attempt
        this._ready = false;
        this.__closed = false;
        this._registerLive();
        await this._ensureReady();
    }

    /**
     * Initialize MySQL database connection
     *
     * Expected configuration model:
     * {
     *     "type": "mysql",
     *     "host": "localhost",
     *     "user": "me",
     *     "password": "secret",
     *     "database": "my_db"
     * }
     *
     * @private
     * @param {object} env - MySQL configuration object
     * @param {string} sqlName - MySQL driver name (e.g., 'mysql2')
     * @returns {object} MySQL connection instance
     * @throws {DatabaseConnectionError} If connection fails
     */
    async __mysqlInit(env, sqlName) {
        try {
            // Validate required MySQL configuration
            if (!env.database || typeof env.database !== 'string') {
                throw new DatabaseConnectionError(
                    'MySQL database name is required',
                    DB_TYPES.MYSQL,
                    { providedConfig: shownSettings(env) }
                );
            }

            if (!env.user || typeof env.user !== 'string') {
                throw new DatabaseConnectionError(
                    'MySQL user is required',
                    DB_TYPES.MYSQL,
                    { database: env.database }
                );
            }

            const key = _poolKey('mysql', env);
            if (_pools.has(key)) {
                const cached = _pools.get(key);
                cached.refCount++;
                if (cached.promise) {
                    // Another caller is initializing -- await the same promise
                    const result = await cached.promise;
                    this._SQLEngine = result.engine;
                    this.isMySQL = true;
                    log('debug', `[MySQL] Reusing pool for ${env.database} (refs: ${cached.refCount})`);
                    return result.client;
                }
                // Already resolved
                this._SQLEngine = cached.engine;
                this.isMySQL = true;
                log('debug', `[MySQL] Reusing pool for ${env.database} (refs: ${cached.refCount})`);
                return cached.client;
            }

            console.log('[MySQL] Initializing async connection pool...');

            // Store promise IMMEDIATELY to prevent race condition with concurrent callers
            const initPromise = (async () => {
                const client = new MySQLAsyncClient(env);
                await client.connect();
                const pool = client.getPool();
                const engine = new MySQLEngine();
                engine.setDB(pool);
                engine.__name = sqlName;
                return { client, engine };
            })();

            _pools.set(key, { promise: initPromise, refCount: 1, dbType: 'mysql' });

            let result;
            try {
                result = await initPromise;
            } catch (err) {
                // Remove failed entry so future callers can retry
                _pools.delete(key);
                throw err;
            }

            // Replace pending entry with resolved entry, preserving refCount from concurrent joiners
            const pending = _pools.get(key);
            const currentRefCount = pending ? pending.refCount : 1;
            _pools.set(key, { client: result.client, engine: result.engine, refCount: currentRefCount, dbType: 'mysql' });

            this._SQLEngine = result.engine;
            this.isMySQL = true;
            console.log('[MySQL] Connection pool ready');
            return result.client;
        } catch (error) {
            // Preserve original error if it's already a ContextError
            if (error instanceof ContextError) {
                throw error;
            }

            // Wrap other errors with context
            throw new DatabaseConnectionError(
                `Failed to initialize MySQL database: ${error.message}`,
                DB_TYPES.MYSQL,
                {
                    sqlName,
                    host: env.host,
                    database: env.database,
                    originalError: error.message,
                    stack: error.stack
                }
            );
        }
    }

    /**
     * Initialize PostgreSQL database connection (async)
     *
     * Expected configuration model:
     * {
     *     "type": "postgres",
     *     "host": "localhost",
     *     "port": 5432,
     *     "user": "me",
     *     "password": "secret",
     *     "database": "my_db"
     * }
     *
     * @private
     * @async
     * @param {object} env - PostgreSQL configuration object
     * @param {string} sqlName - PostgreSQL driver name (e.g., 'pg')
     * @returns {Promise<object>} PostgreSQL connection pool
     * @throws {DatabaseConnectionError} If connection fails
     */
    async __postgresInit(env, sqlName) {
        try {
            // Validate required PostgreSQL configuration
            if (!env.database || typeof env.database !== 'string') {
                throw new DatabaseConnectionError(
                    'PostgreSQL database name is required',
                    DB_TYPES.POSTGRES,
                    { providedConfig: shownSettings(env) }
                );
            }

            if (!env.user || typeof env.user !== 'string') {
                throw new DatabaseConnectionError(
                    'PostgreSQL user is required',
                    DB_TYPES.POSTGRES,
                    { database: env.database }
                );
            }

            const key = _poolKey('postgres', env);
            if (_pools.has(key)) {
                const cached = _pools.get(key);
                cached.refCount++;
                if (cached.promise) {
                    // Another caller is initializing -- await the same promise
                    const result = await cached.promise;
                    this._SQLEngine = result.engine;
                    this._SQLEngine.__name = sqlName;
                    log('debug', `[PostgreSQL] Reusing pool for ${env.database} (refs: ${cached.refCount})`);
                    return result.pool;
                }
                // Already resolved
                this._SQLEngine = cached.engine;
                this._SQLEngine.__name = sqlName;
                log('debug', `[PostgreSQL] Reusing pool for ${env.database} (refs: ${cached.refCount})`);
                return cached.pool;
            }

            // Store promise IMMEDIATELY to prevent race condition with concurrent callers
            const initPromise = (async () => {
                const connection = new PostgresClient();
                await connection.connect(env);
                const engine = connection.getEngine();
                engine.__name = sqlName;
                const pool = connection.getPool();
                return { pool, engine, client: connection };
            })();

            _pools.set(key, { promise: initPromise, refCount: 1, dbType: 'postgres' });

            let result;
            try {
                result = await initPromise;
            } catch (err) {
                // Remove failed entry so future callers can retry
                _pools.delete(key);
                throw err;
            }

            // Replace pending entry with resolved entry, preserving refCount from concurrent joiners
            const pending = _pools.get(key);
            const currentRefCount = pending ? pending.refCount : 1;
            _pools.set(key, { pool: result.pool, engine: result.engine, client: result.client, refCount: currentRefCount, dbType: 'postgres' });

            this._SQLEngine = result.engine;
            return result.pool;
        } catch (error) {
            // Preserve original error if it's already a ContextError
            if (error instanceof ContextError) {
                throw error;
            }

            // Wrap other errors with context
            throw new DatabaseConnectionError(
                `Failed to initialize PostgreSQL database: ${error.message}`,
                DB_TYPES.POSTGRES,
                {
                    sqlName,
                    host: env.host,
                    port: env.port,
                    database: env.database,
                    originalError: error.message,
                    stack: error.stack
                }
            );
        }
    }

    /**
     * Clear error handler state
     *
     * @private
     */
    __clearErrorHandler() {
        this._isModelValid = {
            isValid: true,
            errors: []
        };
    }

    /**
     * Find environment configuration file by traversing up the directory tree
     *
     * Searches for files matching:
     * - env.<envType>.json
     * - <envType>.json
     *
     * @private
     * @param {string} root - Starting directory
     * @param {string} rootFolderLocation - Relative or absolute folder path
     * @param {string} [envType='development'] - Environment type (development, production, etc.)
     * @returns {{file: string, rootFolder: string}} Configuration file path and root folder
     * @throws {ConfigurationError} If configuration file not found
     */
    __findSettings(root, rootFolderLocation, envType = 'development') {
        let currentRoot = root;

        // Traverse up the directory tree (max 12 hops to prevent infinite loops)
        for (let i = 0; i < MAX_CONFIG_SEARCH_HOPS; i++) {
            const rootFolder = path.isAbsolute(rootFolderLocation)
                ? rootFolderLocation
                : path.join(currentRoot, rootFolderLocation);

            // Search for environment config files with priority:
            // 1. env.<envType>.json (preferred)
            // 2. <envType>.json (fallback)
            // Note: Using separate patterns prevents matching files like "my-config.development.json"
            const patterns = [
                `${rootFolder}/**/env.${envType}.json`,
                `${rootFolder}/**/${envType}.json`
            ];

            let files = [];
            for (const pattern of patterns) {
                files = globSync(pattern, {
                    cwd: currentRoot,
                    dot: true,
                    nocase: true,
                    windowsPathsNoEscape: true
                });
                if (files && files.length > 0) break;
            }

            // Return first match
            if (files && files.length > 0) {
                const rel = files[0];
                const abs = path.isAbsolute(rel) ? rel : path.resolve(currentRoot, rel);

                // Find actual project root by looking for package.json or .git
                // This prevents duplicate paths like "app/models/components/workforce/db/"
                let projectRoot = path.dirname(abs);
                let searchDir = projectRoot;
                let foundProjectRoot = false;

                // Walk up the directory tree to find package.json or .git
                for (let j = 0; j < MAX_CONFIG_SEARCH_HOPS; j++) {
                    const hasPackageJson = fs.existsSync(path.join(searchDir, 'package.json'));
                    const hasGit = fs.existsSync(path.join(searchDir, '.git'));

                    if (hasPackageJson || hasGit) {
                        projectRoot = searchDir;
                        foundProjectRoot = true;
                        break;
                    }

                    const parent = path.dirname(searchDir);
                    if (parent === searchDir) break;  // Reached filesystem root
                    searchDir = parent;
                }

                // Fallback to currentRoot if no project markers found
                if (!foundProjectRoot) {
                    projectRoot = currentRoot;
                }

                return { file: abs, rootFolder: projectRoot };
            }

            // Move to parent directory
            const parent = path.dirname(currentRoot);
            if (parent === currentRoot || parent === '') {
                break;  // Reached filesystem root
            }
            currentRoot = parent;
        }

        // Configuration not found after exhaustive search
        throw new ConfigurationError(
            `Configuration file not found for environment '${envType}'`,
            {
                searchPath: `${rootFolderLocation}/env.${envType}.json`,
                startingDirectory: root,
                hopsAttempted: MAX_CONFIG_SEARCH_HOPS
            }
        );
    }

    /**
     * Resolve database file path (for SQLite)
     * Handles project-root relative paths and directory-based paths
     *
     * @private
     * @param {string} dbPath - Database path from config
     * @param {string} rootFolder - Project root folder
     * @param {string} contextName - Context name for default filename
     * @returns {string} Resolved absolute database path
     */
    _resolveDatabasePath(dbPath, rootFolder, contextName) {
        if (!dbPath) {
            throw new ConfigurationError('Database connection path is required for SQLite');
        }
        if (dbPath === IN_MEMORY) return dbPath;      // no file (until 1.62.0 one of that name in the project)

        // If the path is already an absolute filesystem path, use it as-is.
        // On Windows, `path.isAbsolute('C:\\foo')` → true; on POSIX,
        // `path.isAbsolute('/foo')` → true. Do NOT treat POSIX-absolute paths
        // as "project-root relative" — that used to cause the root folder to
        // be prepended to an already-absolute path, producing a doubled-up
        // path like "/Users/x/project/Users/x/project/db/...".
        if (!path.isAbsolute(dbPath)) {
            // Normalize any leading separators so `path.join` doesn't duplicate them
            const trimmed = dbPath.replace(/^[/\\]+/, '');
            dbPath = path.join(rootFolder, trimmed);
        }

        // If dbPath is a directory, append default filename
        const endsWithSep = dbPath.endsWith('/') || dbPath.endsWith('\\');
        const isDir = fs.existsSync(dbPath) && fs.statSync(dbPath).isDirectory();

        if (endsWithSep || isDir) {
            const dbName = `${contextName.toLowerCase()}.sqlite`;
            dbPath = path.join(dbPath, dbName);
        }

        return dbPath;
    }

    /**
     * Auto-detect and initialize database connection from configuration
     *
     * Supports both inline configuration and environment file paths.
     * Automatically detects database type (PostgreSQL, MySQL, SQLite).
     *
     * @param {string|object} rootFolderLocationOrConfig - Folder path for env file or inline config object
     * @returns {this|Promise<this>} Returns Promise for PostgreSQL (async), otherwise returns this
     * @throws {ConfigurationError} If configuration is invalid
     * @throws {DatabaseConnectionError} If connection fails
     *
     * @example
     * // With environment file
     * await context.env('./config/environments');
     *
     * @example
     * // With inline config
     * context.env({ type: 'sqlite', connection: './db/app.db' });
     */
    env(rootFolderLocationOrConfig) {
        try {
            // Determine environment: prefer explicit 'master' env var, then NODE_ENV
            // Schema-only CLI commands (add-migration, enable-migrations) may run without
            // an environment set — allow fallback to 'development' for those.
            // The environment name picks env.<name>.json, so only the file lookup
            // needs it: an inline config object (or a --connection override)
            // works without one (before 1.42.0 it threw "No environment specified").
            const envType = this.__environment || process.env.NODE_ENV
                || (process.env.MASTERRECORD_SCHEMA_ONLY === '1' ? 'development' : null);
            const contextName = this.__name;

            // CLI `--connection <json>` override (EF `dotnet ef ... --connection`):
            // a JSON connection config (optionally keyed by context name) that
            // replaces the env-file lookup for this process.
            const override = process.env.MASTERRECORD_CONNECTION_OVERRIDE;
            if (override) {
                let o;
                try { o = JSON.parse(override); }
                catch (e) { throw new ConfigurationError(`--connection / MASTERRECORD_CONNECTION_OVERRIDE must be a JSON object: ${e.message}`); }
                if (o && typeof o === 'object' && o[contextName] && typeof o[contextName] === 'object') o = o[contextName];
                if (!o || typeof o !== 'object') throw new ConfigurationError('--connection must be a JSON object (e.g. {"type":"sqlite","connection":"./db/"}).');
                rootFolderLocationOrConfig = o;
            }

            // The config can be supplied two ways:
            //   1. An inline config object:  this.env({ type: 'sqlite', connection: './db/' })
            //   2. A folder path to load env.<NODE_ENV>.json (keyed by context name):
            //      this.env('config/environments')
            let options;
            let rootFolder;

            if (rootFolderLocationOrConfig && typeof rootFolderLocationOrConfig === 'object') {
                // (1) Inline configuration — use it directly, no file lookup.
                options = rootFolderLocationOrConfig;
                rootFolder = process.cwd();
            } else {
                // (2) Folder path — locate and read env.<NODE_ENV>.json.
                if (!envType) {
                    throw new ConfigurationError(
                        "No environment specified. Set the 'master' or 'NODE_ENV' environment variable (e.g., master=production or NODE_ENV=development)."
                    );
                }
                // Try multiple base roots for robustness
                const candidateRoots = [process.cwd(), findAppRoot(), __dirname];
                let file = null;
                const searchErrors = [];

                // Performance: Use for...of instead of index-based loop (more readable, same speed)
                for (const candidateRoot of candidateRoots) {
                    try {
                        file = this.__findSettings(candidateRoot, rootFolderLocationOrConfig, envType);
                        if (file) break;
                    } catch (error) {
                        searchErrors.push(`${candidateRoot}: ${error.message}`);
                    }
                }

                if (!file && searchErrors.length > 0) {
                    console.log('[Context] Config search errors:', searchErrors.join('; '));
                }
                // If still not found and an absolute path was provided, try directly
                if (!file && path.isAbsolute(rootFolderLocationOrConfig)) {
                    const directFolder = rootFolderLocationOrConfig;
                    const envFileA = path.join(directFolder, `env.${envType}.json`);
                    const envFileB = path.join(directFolder, `${envType}.json`);
                    const picked = fs.existsSync(envFileA) ? envFileA : (fs.existsSync(envFileB) ? envFileB : null);

                    if (picked) {
                        // Smart root folder detection for plugin paths
                        // If the env file is in a bb-plugins/<plugin-name>/config/environments/ structure,
                        // we should set rootFolder to the project root, not the plugin's config folder
                        let detectedRoot = path.dirname(path.dirname(picked));

                        // Check if we're in a bb-plugins structure
                        const pickedParts = picked.split(path.sep);
                        const pluginsIndex = pickedParts.findIndex(part => part === 'bb-plugins');

                        if (pluginsIndex !== -1 && pluginsIndex + 3 < pickedParts.length) {
                            // We're in bb-plugins/<plugin-name>/config/environments/...
                            // Set rootFolder to the project root (parent of bb-plugins)
                            const projectRootParts = pickedParts.slice(0, pluginsIndex);
                            detectedRoot = projectRootParts.join(path.sep) || path.sep;
                        }

                        file = { file: picked, rootFolder: detectedRoot };
                    }
                }

                if (!file) {
                    throw new ConfigurationError(
                        `Environment configuration not found for '${envType}'`,
                        {
                            searchPath: rootFolderLocationOrConfig,
                            environment: envType,
                            attemptedRoots: candidateRoots
                        }
                    );
                }

                // Always use absolute file path to avoid module root ambiguity on global installs/Windows
                const settingsPath = path.isAbsolute(file.file) ? file.file : path.resolve(file.rootFolder, file.file);
                const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
                options = settings[contextName];
                rootFolder = file.rootFolder;

                if (!options || typeof options !== 'object') {
                    throw new ConfigurationError(
                        `Configuration missing settings for context '${contextName}'`,
                        {
                            configFile: settingsPath,
                            availableContexts: Object.keys(settings)
                        }
                    );
                }
            }

            const type = String(options.type || '').toLowerCase();

            // Schema-only mode: CLI commands like add-migration only need entity metadata,
            // not a live database connection. Skip DB initialization entirely.
            if (process.env.MASTERRECORD_SCHEMA_ONLY === '1') {
                this.isSQLite = (type === DB_TYPES.SQLITE || type === DB_TYPES.BETTER_SQLITE3);
                this.isMySQL = (type === DB_TYPES.MYSQL);
                this.isPostgres = (type === DB_TYPES.POSTGRES || type === DB_TYPES.POSTGRESQL);
                return this;
            }

            // SQLite initialization
            if (type === DB_TYPES.SQLITE || type === DB_TYPES.BETTER_SQLITE3) {
                this.isSQLite = true;
                this.isMySQL = false;
                this.isPostgres = false;

                // Resolve database path using extracted method
                const dbPath = this._resolveDatabasePath(options.connection, rootFolder, contextName);

                this._openSqlite({ ...options, completeConnection: dbPath });
                return this;
            }

            // MySQL initialization (async)
            if (type === DB_TYPES.MYSQL) {
                this.isMySQL = true;
                this.isSQLite = false;
                this.isPostgres = false;

                // Store config so migration schema can create the database if it doesn't exist
                tools.note(this, { _dbConfig: options });

                // MySQL is async - caller must await env()
                // Store promise so migration schema can await it
                this._initPromise = (async () => {
                    this.db = this.#guardRawDriverHandle(await this.__mysqlInit(options, 'mysql2'), 'MySQL');
                    // Note: engine is already set in __mysqlInit (uses the real pool)
                    return this;
                })();
                // Prevent unhandled rejection crash — _ensureReady() will re-throw on query
                this._initPromise.catch((err) => {
                    console.error(`[MasterRecord] Database initialization failed: ${err.message || err}`);
                });
                return this._initPromise;
            }

            // PostgreSQL initialization (async)
            if (type === DB_TYPES.POSTGRES || type === DB_TYPES.POSTGRESQL) {
                this.isPostgres = true;
                this.isMySQL = false;
                this.isSQLite = false;

                // Store config so migration schema can create the database if it doesn't exist
                tools.note(this, { _dbConfig: options });

                // PostgreSQL is async - caller must await env()
                // Store promise so migration schema can await it
                this._initPromise = (async () => {
                    this.db = this.#guardRawDriverHandle(await this.__postgresInit(options, 'pg'), 'PostgreSQL');
                    // Note: engine is already set in __postgresInit (uses the real pool)
                    return this;
                })();
                // Prevent unhandled rejection crash — _ensureReady() will re-throw on query
                this._initPromise.catch((err) => {
                    console.error(`[MasterRecord] Database initialization failed: ${err.message || err}`);
                });
                return this._initPromise;
            }

            throw new ConfigurationError(
                `Unsupported database type '${type}'`,
                {
                    providedType: options.type,
                    supportedTypes: Object.values(DB_TYPES)
                }
            );
        } catch (error) {
            // Preserve original error if it's already a ContextError
            if (error instanceof ContextError) {
                throw error;
            }

            // Wrap other errors
            throw new ConfigurationError(
                `Failed to initialize database environment: ${error.message}`,
                {
                    originalError: error.message,
                    stack: error.stack
                }
            );
        }
    }

    /**
     * Configure seed data behavior for migrations
     *
     * @param {object} config - Seed configuration options
     * @param {boolean} [config.generateDownMigrations=false] - Generate rollback logic for seed data
     * @param {string} [config.downStrategy='delete'] - Strategy for down migrations ('delete' | 'skip')
     * @param {boolean} [config.deleteByPrimaryKey=true] - Use primary key for deletion in down migrations
     * @param {string} [config.onRollbackError='warn'] - How to handle rollback errors ('warn' | 'throw' | 'ignore')
     * @returns {this} Context instance for chaining
     *
     * @example
     * context.seedConfig({
     *     generateDownMigrations: true,
     *     downStrategy: 'delete'
     * });
     */
    seedConfig(config) {
        if (config && typeof config === 'object') {
            this.__contextSeedConfig = {
                ...this.__contextSeedConfig,
                ...config
            };
        }
        return this;
    }

    /**
     * Initialize SQLite database connection using environment file
     *
     * @param {string} rootFolderLocation - Path to folder containing environment files
     * @returns {this} Context instance for chaining
     * @throws {ConfigurationError} If configuration is invalid
     * @throws {DatabaseConnectionError} If connection fails
     *
     * @example
     * context.useSqlite('./config/environments');
     */
    useSqlite(rootFolderLocation) {
        try {
            this.isSQLite = true;
            this.isMySQL = false;
            this.isPostgres = false;

            const root = process.cwd();
            const envType = this.__environment || process.env.NODE_ENV;
            if (!envType) {
                throw new ConfigurationError(
                    "No environment specified. Set the 'master' or 'NODE_ENV' environment variable (e.g., master=production or NODE_ENV=development)."
                );
            }
            const contextName = this.__name;
            const file = this.__findSettings(root, rootFolderLocation, envType);
            const settings = JSON.parse(fs.readFileSync(file.file, 'utf8'));
            const options = settings[contextName];

            if (!options || typeof options !== 'object') {
                throw new ConfigurationError(
                    `Configuration missing settings for context '${contextName}'`,
                    {
                        configFile: file.file,
                        availableContexts: Object.keys(settings)
                    }
                );
            }

            this.validateDatabaseOptions(options);

            // Resolve database path using extracted method (eliminates duplicate code)
            const dbPath = this._resolveDatabasePath(options.connection, file.rootFolder, contextName);
            this._openSqlite({ ...options, completeConnection: dbPath });
            return this;
        } catch (error) {
            // Preserve original error if it's already a ContextError
            if (error instanceof ContextError) {
                throw error;
            }

            // Wrap other errors
            throw new ConfigurationError(
                `Failed to initialize SQLite: ${error.message}`,
                {
                    rootFolderLocation,
                    originalError: error.message,
                    stack: error.stack
                }
            );
        }
    }

    /**
     * Validate and normalize database configuration options
     *
     * Performs type inference, sets defaults, and validates required fields
     *
     * @param {object} options - Database configuration options
     * @throws {ConfigurationError} If options are invalid
     */
    validateDatabaseOptions(options) {
        if (!options || typeof options !== 'object') {
            throw new ConfigurationError('Configuration object is missing or invalid');
        }

        // Normalize type — require explicit type, no silent inference
        const type = (options.type || '').toString().toLowerCase();
        if (!type) {
            throw new ConfigurationError(
                'Database type is required. Please specify type: "sqlite", "mysql", or "postgres" in your configuration.',
                { providedOptions: Object.keys(options) }
            );
        }

        // SQLite validation
        if (type === DB_TYPES.SQLITE || type === DB_TYPES.BETTER_SQLITE3) {
            if (!options.connection || typeof options.connection !== 'string' || options.connection.trim() === '') {
                throw new ConfigurationError(
                    'SQLite connection path is required',
                    { providedConnection: options.connection }
                );
            }
            // Defaults
            if (options.username === undefined) options.username = '';
            if (options.password === undefined) options.password = '';
            return;
        }

        // MySQL validation
        if (type === DB_TYPES.MYSQL) {
            // Defaults
            if (!options.host) options.host = 'localhost';
            if (options.port === undefined) options.port = DEFAULT_PORTS.MYSQL;
            if (options.password === undefined) options.password = '';

            // Required fields
            if (!options.user || options.user.toString().trim() === '') {
                throw new ConfigurationError('MySQL user is required', { host: options.host });
            }
            if (!options.database || options.database.toString().trim() === '') {
                throw new ConfigurationError('MySQL database is required', { host: options.host, user: options.user });
            }
            return;
        }

        // PostgreSQL validation
        if (type === DB_TYPES.POSTGRES || type === DB_TYPES.POSTGRESQL) {
            // Defaults
            if (!options.host) options.host = 'localhost';
            if (options.port === undefined) options.port = DEFAULT_PORTS.POSTGRES;
            if (options.password === undefined) options.password = '';

            // Required fields
            if (!options.user || options.user.toString().trim() === '') {
                throw new ConfigurationError('PostgreSQL user is required', { host: options.host });
            }
            if (!options.database || options.database.toString().trim() === '') {
                throw new ConfigurationError('PostgreSQL database is required', { host: options.host, user: options.user });
            }
            return;
        }

        throw new ConfigurationError(
            `Unsupported database type '${type}'`,
            { supportedTypes: Object.values(DB_TYPES) }
        );
    }

    /** @deprecated Use validateDatabaseOptions() */
    validateSQLiteOptions(options) {
        return this.validateDatabaseOptions(options);
    }

    /**
     * Initialize MySQL database connection using environment file
     *
     * @param {string} rootFolderLocation - Path to folder containing environment files
     * @returns {this} Context instance for chaining
     * @throws {ConfigurationError} If configuration is invalid
     * @throws {DatabaseConnectionError} If connection fails
     *
     * @example
     * context.useMySql('./config/environments');
     */
    async useMySql(rootFolderLocation) {
        try {
            this.isMySQL = true;
            this.isSQLite = false;
            this.isPostgres = false;

            const envType = this.__environment || process.env.NODE_ENV;
            if (!envType) {
                throw new ConfigurationError(
                    "No environment specified. Set the 'master' or 'NODE_ENV' environment variable (e.g., master=production or NODE_ENV=development)."
                );
            }
            const contextName = this.__name;
            const root = findAppRoot();
            const file = this.__findSettings(root, rootFolderLocation, envType);
            const settings = JSON.parse(fs.readFileSync(file.file, 'utf8'));
            const options = settings[contextName];

            if (!options || typeof options !== 'object') {
                throw new ConfigurationError(
                    `Configuration missing settings for context '${contextName}'`,
                    {
                        configFile: file.file,
                        availableContexts: Object.keys(settings)
                    }
                );
            }

            this.validateDatabaseOptions(options);
            this.db = await this.__mysqlInit(options, 'mysql2');
            // Note: engine is already set in __mysqlInit
            return this;
        } catch (error) {
            // Preserve original error if it's already a ContextError
            if (error instanceof ContextError) {
                throw error;
            }

            // Wrap other errors
            throw new ConfigurationError(
                `Failed to initialize MySQL: ${error.message}`,
                {
                    rootFolderLocation,
                    originalError: error.message,
                    stack: error.stack
                }
            );
        }
    }


    /**
     * Register an entity model with the context
     *
     * Creates a table mapping and query builder for the entity.
     * Performs input validation and SQL injection prevention.
     *
     * @param {Function|object} model - Entity class or model definition
     * @param {string} [name] - Optional custom table name (defaults to model.name)
     * @returns {object} Chainable object with seed() method
     * @throws {EntityValidationError} If model is invalid or table name contains SQL injection
     *
     * @example
     * context.dbset(User);
     * context.dbset(Post, 'blog_posts');
     * context.dbset(User).seed({ name: 'Admin', email: 'admin@example.com' });
     */
    dbset(model, name) {
        // Input validation
        if (!model) {
            throw new EntityValidationError(
                'dbset() requires a valid model',
                'Unknown',
                { providedModel: model }
            );
        }

        // dbset(Model, 'table') or dbset(Model, { table, extends, discriminator, value })
        // — `extends` maps the model as a DERIVED type of an already-registered
        // base (EF table-per-hierarchy).
        if (name && typeof name === 'object') {
            const opts = name;
            name = opts.table;
            if (opts.extends) return this.#dbsetDerived(model, opts);
        }

        const validModel = modelBuilder.create(model);
        let tableName = name !== undefined ? name : model.name;

        // Validate table name (SQL injection prevention)
        if (!tableName || typeof tableName !== 'string' || tableName.trim() === '') {
            throw new EntityValidationError(
                'Table name must be a non-empty string',
                model.name,
                { providedName: name }
            );
        }

        // Security: Validate table name format (prevents SQL injection)
        if (!TABLE_NAME_VALIDATION_REGEX.test(tableName)) {
            throw new EntityValidationError(
                `Invalid table name '${tableName}'. Must contain only alphanumeric characters and underscores, and start with a letter or underscore.`,
                model.name,
                {
                    providedName: tableName,
                    validationRegex: TABLE_NAME_VALIDATION_REGEX.toString()
                }
            );
        }

        // Apply tablePrefix if set
        if (this.tablePrefix && typeof this.tablePrefix === 'string' && this.tablePrefix.length > 0) {
            tableName = this.tablePrefix + tableName;

            // Re-validate after prefix application
            if (!TABLE_NAME_VALIDATION_REGEX.test(tableName)) {
                throw new EntityValidationError(
                    `Table name '${tableName}' (after applying prefix '${this.tablePrefix}') is invalid`,
                    model.name,
                    { tablePrefix: this.tablePrefix, originalName: name }
                );
            }
        }

        validModel.__name = tableName;
        // What the relations of other entities call it.
        Object.defineProperty(validModel, '__modelName', { value: name !== undefined ? name : model.name, enumerable: false, configurable: true });

        // Merge context-level composite indexes with entity-defined indexes
        this.#mergeCompositeIndexes(validModel, validModel.__modelName);

        // Check if model is registered in this specific instance
        const existingIndex = this.__entities.findIndex(e => e.__name === tableName);

        if (existingIndex !== -1) {
            // Model already registered in THIS instance - this is a duplicate within same constructor
            // Only warn on the first instance of this context class (subsequent instances expected to have same pattern)
            if (this.__isFirstInstance) {
                console.warn(`Warning: dbset() called multiple times for table '${tableName}' in constructor - updating existing registration`);
            }
            // Update existing registration
            this.__entities[existingIndex] = validModel;
            this.__builderEntities[existingIndex] = tools.createNewInstance(validModel, query, this);
        } else {
            // Model not registered in this instance - add it
            this.__entities.push(validModel);  // Store model object
            const buildMod = tools.createNewInstance(validModel, query, this);
            this.__builderEntities.push(buildMod);  // Store query builder entity
        }

        // Always mark model as globally seen (after handling instance registration)
        const globalRegistry = context._globalModelRegistry[this.__name];
        globalRegistry.add(tableName);

        // Use getter to return fresh query instance each time (prevents parameter accumulation)
        Object.defineProperty(this, validModel.__name, {
            get: function() {
                return tools.createNewInstance(validModel, query, this);
            },
            configurable: true,
            enumerable: true
        });

        // belongsTo() hardcodes type='integer' before the parent entity is known.
        // Now that this entity is registered, resolve its FK columns and the ones
        // already waiting for it from the parent's primary-key type. Idempotent.
        this.#resolveBelongsToTypes(validModel);

        // EF 5+ skip navigations: materialize the implicit join entity for every
        // manyToMany() this entity declares (idempotent; no-op while synthesizing).
        this.#synthesizeJoinEntities(validModel);

        // Return chainable object with seed() / queryFilter() methods
        const chain = {
            seed: (data) => this.#addSeedData(tableName, data),
            // EF: modelBuilder.Entity<T>().HasQueryFilter([name,] predicate)
            queryFilter: (...a) => { this.queryFilter(tableName, ...a); return chain; },
        };
        return chain;
    }

    // ---- Table-per-hierarchy inheritance (EF Core default inheritance mapping) -

    /**
     * `dbset(Cat, { extends: Animal })`: map a derived model onto its base's
     * table (EF TPH). The base table gains a discriminator column (default
     * name 'discriminator', values = model names, like EF) and the derived
     * model's own columns (nullable — rows of other types leave them NULL).
     * `ctx.Cat` queries the base table with the discriminator predicate
     * (always applied — it is not a query filter), inserts stamp the
     * discriminator, and rows read through `ctx.Animal` are materialized as
     * their derived type. Base-type query filters apply to derived sets.
     * Options: `discriminator` (column name), `value` (this type's value).
     */
    #dbsetDerived(model, opts) {
        const baseRef = opts.extends;
        const baseName = typeof baseRef === 'string' ? baseRef : baseRef && baseRef.name;
        const prefix = (this.tablePrefix && typeof this.tablePrefix === 'string') ? this.tablePrefix : '';
        const baseDef = this.__entities.find(e => e && (e.__name === baseName || e.__name === prefix + baseName))
            || (this.__derivedEntities || []).find(d => d.__tph && d.__tph.typeName === baseName);
        if (!baseDef) {
            throw new Error(`masterrecord: dbset(${model.name}, { extends: '${baseName}' }) — register the base entity with dbset() first (EF configures the base type before derived types).`);
        }
        const table = baseDef.__name;
        const rootDef = baseDef.__tph ? (this.__entities.find(e => e && e.__name === baseDef.__tph.base) || baseDef) : baseDef;
        const discCol = opts.discriminator || (rootDef.__tph ? rootDef.__tph.column : 'discriminator');
        if (!rootDef.__tph) {
            if (!rootDef[discCol]) {
                rootDef[discCol] = { name: discCol, type: 'string', nullable: false, unique: false, auto: false, default: rootDef.__name.startsWith(prefix) && prefix ? rootDef.__name.slice(prefix.length) : rootDef.__name,
                    cascadeOnDelete: true, lazyLoading: true, isNavigational: false, skipGetFunction: false, valueConversion: true };
            }
            Object.defineProperty(rootDef, '__tph', {
                value: { column: discCol, value: baseName, typeName: baseName, base: table, isDerived: false, derived: new Map() },
                enumerable: false, configurable: true, writable: true,
            });
        } else if (opts.discriminator && opts.discriminator !== rootDef.__tph.column) {
            throw new Error(`masterrecord: hierarchy '${table}' already uses discriminator column '${rootDef.__tph.column}'.`);
        }
        const derivedRaw = modelBuilder.create(model);
        const derivedDef = {};
        for (const k of Object.keys(baseDef)) if (!k.startsWith('__')) derivedDef[k] = baseDef[k];   // inherited columns (shared objects)
        const isRel = (c) => c && typeof c === 'object' && (c.type === 'hasOne' || c.type === 'hasMany' || c.type === 'hasManyThrough' || c.relationshipType === 'belongsTo');
        for (const k of Object.keys(derivedRaw)) {
            if (k.startsWith('__')) continue;
            const col = derivedRaw[k];
            if (!col || typeof col !== 'object') continue;
            if (col.lifecycle) { derivedDef[k] = col; continue; }
            if (derivedDef[k]) continue;                      // inherited property: the base definition wins (EF)
            if (col.primary) throw new Error(`masterrecord: derived entity ${model.name} cannot declare its own primary key — it is inherited from ${baseName}.`);
            if (!isRel(col) && !col.virtual) col.nullable = true;   // other types' rows leave it NULL
            derivedDef[k] = col;
            rootDef[k] = col;                                  // the physical column lives in the hierarchy table (migrations)
        }
        derivedDef.__name = table;
        Object.defineProperty(derivedDef, '__modelName', { value: rootDef.__modelName, enumerable: false, configurable: true });
        derivedDef.__compositeIndexes = rootDef.__compositeIndexes;
        const value = opts.value || model.name;
        Object.defineProperty(derivedDef, '__tph', {
            value: { column: rootDef.__tph.column, value, typeName: model.name, base: table, isDerived: true, derived: rootDef.__tph.derived },
            enumerable: false, configurable: true, writable: true,
        });
        rootDef.__tph.derived.set(String(value), derivedDef);
        this.__derivedEntities = this.__derivedEntities || [];
        this.__derivedEntities.push(derivedDef);
        Object.defineProperty(this, model.name, {
            get: function() { return tools.createNewInstance(derivedDef, query, this); },
            configurable: true, enumerable: true,
        });
        // The derived type's columns live on the root now.
        this.#resolveBelongsToTypes(rootDef);
        this.#synthesizeJoinEntities(rootDef);
        // A seed is written as it is: the row has to name its type.
        const typed = (row) => ({ ...row, [rootDef.__tph.column]: row[rootDef.__tph.column] ?? value });
        const chain = {
            seed: (data) => this.#addSeedData(table, Array.isArray(data) ? data.map(typed) : typed(data), typed),
            queryFilter: (...a) => { this.queryFilter(model.name, ...a); return chain; },
        };
        return chain;
    }

    // ---- Implicit many-to-many join entities (EF Core 5+ skip navigations) ---

    /**
     * For each `manyToMany()` navigation of `entity` whose join entity is not registered,
     * synthesize it exactly as a user-written model would be: an auto PK,
     * `belongsTo()` to both sides (FK constraints, ON DELETE CASCADE) and a
     * unique composite index on the two FK columns. Registered through dbset()
     * so table prefix, validation, FK type resolution, migrations and query
     * builders all see it. Idempotent.
     */
    #synthesizeJoinEntities(ent) {
        if (this.__synthesizingJoins) return;
        const prefix = (this.tablePrefix && typeof this.tablePrefix === 'string') ? this.tablePrefix : '';
        const registered = (name) => this.__entities.some(e => e && (e.__name === name || e.__name === prefix + name));
        for (const key of Object.keys(ent)) {
            const def = ent[key];
            if (key.startsWith('__') || !def || typeof def !== 'object' || !def.implicitJoin) continue;
            const joinName = def.foreignTable;
            if (!joinName || registered(joinName)) continue;
            const ownerName = (prefix && ent.__name.startsWith(prefix)) ? ent.__name.slice(prefix.length) : ent.__name;
            const targetName = def.targetTable;
            const fkOwner = def.joinForeignKey;
            const fkTarget = def.joinOtherKey;
            const ownerField = fkOwner.replace(/_id$/i, '') || ownerName.toLowerCase();
            const targetField = fkTarget.replace(/_id$/i, '') || targetName.toLowerCase();
            if (ownerField === targetField) {
                throw new Error(`masterrecord: manyToMany join '${joinName}' would have two identical fields '${ownerField}'; pass distinct { foreignKey, otherKey }.`);
            }
            const Join = { [joinName]: class { id(db) { db.integer().primary().auto(); } } }[joinName];
            Object.defineProperty(Join.prototype, ownerField, { value: function(db) { db.belongsTo(ownerName, fkOwner); }, writable: true, configurable: true, enumerable: false });
            Object.defineProperty(Join.prototype, targetField, { value: function(db) { db.belongsTo(targetName, fkTarget); }, writable: true, configurable: true, enumerable: false });
            Join.compositeIndexes = [{ columns: [fkOwner, fkTarget], unique: true, name: `ux_${joinName.toLowerCase()}_${fkOwner}_${fkTarget}` }];
            this.__synthesizingJoins = true;
            try { this.dbset(Join); } finally { this.__synthesizingJoins = false; }
            const joinDef = this.__entities.find(e => e && e.__name === prefix + joinName);
            if (joinDef) Object.defineProperty(joinDef, '__implicitJoin', { value: true, enumerable: false, configurable: true });
        }
    }

    /**
     * Resolve the two sides of a hasManyThrough / manyToMany navigation:
     * the join dbset and the join entity's belongsTo fields pointing at this
     * entity and at the target.
     */
    _joinSides(ownerDef, def) {
        const joinSet = this._dbsetByName(def.foreignTable);
        if (!joinSet) throw new Error(`masterrecord: join entity '${def.foreignTable}' is not registered on this context.`);
        const joinDef = joinSet.__entity;
        const isBt = (c) => c && typeof c === 'object' && c.relationshipType === 'belongsTo';
        const entries = Object.keys(joinDef).filter(k => !k.startsWith('__') && isBt(joinDef[k])).map(k => [k, joinDef[k]]);
        const toThisEntry = def.joinForeignKey
            ? entries.find(([, c]) => c.foreignKey === def.joinForeignKey)
            : entries.find(([, c]) => tableOf(this, c.foreignTable) === ownerDef.__name);
        const toTargetEntry = def.joinOtherKey
            ? entries.find(([, c]) => c.foreignKey === def.joinOtherKey)
            : entries.find(([, c]) => tableOf(this, c.foreignTable) !== ownerDef.__name);
        if (!toThisEntry || !toTargetEntry) throw new Error(`masterrecord: join entity '${joinDef.__name}' must declare belongsTo() to both '${ownerDef.__name}' and the target entity.`);
        const targetSet = this._dbsetByName(toTargetEntry[1].foreignTable);
        if (!targetSet) throw new Error(`masterrecord: entity '${toTargetEntry[1].foreignTable}' is not registered on this context.`);
        return { joinSet, joinDef, toThisField: toThisEntry[0], toThis: toThisEntry[1], toTargetField: toTargetEntry[0], toTarget: toTargetEntry[1], targetSet };
    }

    /** The rows of a join entity between two rows (or their keys) that the next save is to write (`state`: 'insert' or 'delete'). */
    _pendingLinks(state, joinDef, sides) {
        const points = ([field, to, pk]) => (row) => {
            if (tools.dataValue(row, field) === to) return true;
            const key = typeof to === 'object' ? tools.dataValue(to, pk) : to;
            const held = tools.foreignKeyValue(row, field);
            return key !== undefined && key !== null && typeof key !== 'function' && String(held) === String(key);
        };
        const [here, there] = sides.map(points);
        return [...this.__dirtyEntities].filter(row => row.__entity === joinDef && row.__state === state && !this.__isNeverSaved(row) && here(row) && there(row));
    }

    /**
     * EF `entry.Collection(nav).Add(item)` semantics — link `item` to `owner`
     * through a collection navigation so saveChanges() persists it:
     *  - manyToMany / hasManyThrough: a join entity row is added to the tracker
     *    (an untracked new target is added first, like EF's cascade insert);
     *  - hasMany: the child's FK is set to the owner's key (the child is added
     *    to the tracker if it is new).
     * Synchronous; nothing hits the database until saveChanges().
     */
    linkNavigation(owner, field, item) {
        if (!owner || !owner.__entity) throw new TypeError('masterrecord: linkNavigation(owner, field, item) expects a tracked owner entity.');
        const def = owner.__entity[field];
        if (!def || (def.type !== 'hasMany' && def.type !== 'hasManyThrough')) throw new Error(`masterrecord: '${field}' on ${owner.__entity.__name} is not a collection navigation.`);
        if (item === undefined || item === null) throw new TypeError('masterrecord: cannot add null/undefined to a collection navigation.');
        const ownerPkName = tools.getPrimaryKeyObject(owner.__entity) || 'id';
        const ownerKey = tools.dataValue(owner, ownerPkName);
        if (ownerKey === undefined || ownerKey === null || typeof ownerKey === 'function') {
            throw new Error(`masterrecord: ${owner.__entity.__name} has no primary key yet — save it first, or assign the collection (owner.${field} = [...]) before add().`);
        }
        if (def.type === 'hasManyThrough') {
            const { joinSet, joinDef, toThisField, toTargetField, targetSet } = this._joinSides(owner.__entity, def);
            const targetPkName = tools.getPrimaryKeyObject(targetSet.__entity) || 'id';
            // Taken away and not saved yet: the link is there still, and stays.
            const [removed] = this._pendingLinks('delete', joinDef, [[toThisField, owner, ownerPkName], [toTargetField, item, targetPkName]]);
            if (removed) {
                this.entry(removed).state = 'track';
                return removed;
            }
            let targetRef = item;
            if (typeof item === 'object') {
                const pk = tools.dataValue(item, targetPkName);
                const tracked = item.__ID != null && this.__trackedEntitiesMap.has(item.__ID);
                if ((pk === undefined || pk === null || typeof pk === 'function') && !tracked) targetSet.add(item);   // new target: insert first
                targetRef = item;                 // the join row references the entity; the engine persists its key
            }
            const row = {};
            row[toThisField] = owner;
            row[toTargetField] = targetRef;
            joinSet.add(row);
            return row;
        }
        // hasMany: set the child's FK to the owner's key; add the child if new
        const childSet = this._dbsetByName(def.foreignTable || field);
        if (!childSet) throw new Error(`masterrecord: entity '${def.foreignTable || field}' is not registered on this context.`);
        const link = linkToOwner(owner.__entity, childSet.__entity, def);
        const fkCol = link ? link.column : `${owner.__entity.__name.toLowerCase()}_id`;
        if (typeof item !== 'object') throw new TypeError(`masterrecord: ${owner.__entity.__name}.${field}.add() expects a ${childSet.__entity.__name} entity.`);
        const tracked = item.__ID != null && this.__trackedEntitiesMap.has(item.__ID);
        if (tracked && Object.getOwnPropertyDescriptor(item, fkCol) && Object.getOwnPropertyDescriptor(item, fkCol).set) item[fkCol] = ownerKey;
        else item[link ? link.field : fkCol] = ownerKey;
        if (!tracked) childSet.add(item);
        return item;
    }

    /**
     * EF `entry.Collection(nav).Remove(item)`: unlink `item` from `owner`.
     *  - manyToMany / hasManyThrough: the join row(s) are scheduled for DELETE;
     *  - hasMany: the child's FK is set to NULL when nullable, otherwise the
     *    child is scheduled for DELETE (EF deletes orphans of required relationships).
     * Resolves when the change is tracked; persisted by saveChanges().
     */
    async unlinkNavigation(owner, field, item) {
        if (!owner || !owner.__entity) throw new TypeError('masterrecord: unlinkNavigation(owner, field, item) expects a tracked owner entity.');
        const def = owner.__entity[field];
        if (!def || (def.type !== 'hasMany' && def.type !== 'hasManyThrough')) throw new Error(`masterrecord: '${field}' on ${owner.__entity.__name} is not a collection navigation.`);
        const ownerPkName = tools.getPrimaryKeyObject(owner.__entity) || 'id';
        const ownerKey = tools.dataValue(owner, ownerPkName);
        if (def.type === 'hasManyThrough') {
            const { joinSet, joinDef, toThisField, toThis, toTargetField, toTarget, targetSet } = this._joinSides(owner.__entity, def);
            const targetPkName = tools.getPrimaryKeyObject(targetSet.__entity) || 'id';
            if (item === undefined || item === null) return 0;
            // Linked and not saved yet: there is nothing to delete, the link is not written.
            const added = this._pendingLinks('insert', joinDef, [[toThisField, owner, ownerPkName], [toTargetField, item, targetPkName]]);
            for (const row of added) joinSet.remove(row);
            const targetKey = typeof item === 'object' ? tools.dataValue(item, targetPkName) : item;
            if (added.length > 0 || targetKey === undefined || targetKey === null) return added.length;
            const rows = await joinSet.where(`r => r.${toThis.foreignKey} == $$`, ownerKey).and(`r => r.${toTarget.foreignKey} == $$`, targetKey).toList();
            for (const r of rows) joinSet.remove(r);
            return rows.length;
        }
        const childSet = this._dbsetByName(def.foreignTable || field);
        const link = linkToOwner(owner.__entity, childSet.__entity, def);
        if (!item || typeof item !== 'object') return 0;
        if (link && childSet.__entity[link.field].nullable === true) {
            if (Object.getOwnPropertyDescriptor(item, link.column) && Object.getOwnPropertyDescriptor(item, link.column).set) item[link.column] = null;
            else item[link.field] = null;
        } else {
            childSet.remove(item);
        }
        return 1;
    }

    /** Give a loaded collection EF's `Add` / `Remove` (non-enumerable, JSON-safe). */
    _decorateCollection(owner, field, arr) {
        if (!Array.isArray(arr) || Object.prototype.hasOwnProperty.call(arr, 'add')) return arr;
        const ctx = this;
        Object.defineProperties(arr, {
            add: { value(item) { if (arr.includes(item)) return arr; ctx.linkNavigation(owner, field, item); if (item && typeof item === 'object') arr.push(item); return arr; }, enumerable: false, configurable: true, writable: true },
            remove: { value(item) { const i = arr.indexOf(item); if (i >= 0) arr.splice(i, 1); return ctx.unlinkNavigation(owner, field, item); }, enumerable: false, configurable: true, writable: true },
        });
        return arr;
    }

    // ---- Global query filters (EF Core HasQueryFilter / named filters) ------

    /**
     * Attach a global query filter to an entity. The predicate is a where-lambda
     * (same syntax as .where()) appended to EVERY query on that entity — toList,
     * single/first/last, count/exists, findById, executeUpdate/executeDelete —
     * unless the query opts out with .ignoreQueryFilters(). Typical uses: soft
     * delete and multi-tenancy.
     *
     * Filters are NAMED (EF 10): several can coexist on one entity and be
     * disabled selectively. Omit the name for a single unnamed filter.
     * Parameter args may be values OR functions; a function is called at query
     * time with the context, so e.g. a tenant id can come from the context
     * instance (EF filters referencing DbContext fields).
     *
     * @example
     * this.dbset(Blog)
     *     .queryFilter('softDelete', 'b => b.deletedAt == null')
     *     .queryFilter('tenant', 'b => b.tenantId == $$', (ctx) => ctx.tenantId);
     * // or: ctx.queryFilter('Blog', 'softDelete', 'b => b.deletedAt == null');
     */
    queryFilter(modelName, nameOrPredicate, predicateOrArg, ...rest) {
        let name, expr, args;
        if (typeof predicateOrArg === 'string' || typeof predicateOrArg === 'function' && typeof nameOrPredicate === 'string' && !/=>/.test(nameOrPredicate)) {
            name = String(nameOrPredicate); expr = predicateOrArg; args = rest;
        } else {
            name = '__default'; expr = nameOrPredicate; args = [predicateOrArg, ...rest].filter(a => a !== undefined);
        }
        if (typeof expr === 'function') expr = expr.toString();
        if (typeof expr !== 'string' || !/=>/.test(expr)) {
            throw new TypeError(`masterrecord: queryFilter expects a where-lambda (e.g. 'b => b.deletedAt == null'), got ${JSON.stringify(expr)}`);
        }
        if (!this.__queryFilters.has(modelName)) this.__queryFilters.set(modelName, new Map());
        this.__queryFilters.get(modelName).set(name, { expr, args });
        return this;
    }

    /** Remove a named (or the unnamed) global query filter from an entity. */
    removeQueryFilter(modelName, name = '__default') {
        for (const key of new Set([modelName, this._withoutPrefix(modelName), `${this.tablePrefix || ''}${modelName}`])) this.__queryFilters.get(key)?.delete(name);
        return this;
    }

    /** @private [{ name, expr, args }] for an entity (empty if none). */
    _queryFiltersFor(modelName) {
        const list = [];
        for (const key of new Set([modelName, this._withoutPrefix(modelName)])) {
            for (const [name, f] of this.__queryFilters.get(key) || []) list.push({ name, expr: f.expr, args: f.args });
        }
        return list;
    }

    // ---- Events / interceptors (EF SavingChanges, SavedChanges, SaveChangesFailed,
    //      ChangeTracker.Tracked / StateChanged, IDbCommandInterceptor) --------------

    /**
     * Subscribe to a context event. Events:
     *   'savingChanges'     { context, entries }          — before the flush; handlers may
     *                                                       mutate entities / mark more dirty
     *                                                       (audit columns, soft-delete); async ok
     *   'writing'           { context, kind, tables }     — awaited before each write, saveChanges() and the ones without
     *                                                       tracking; an error of the handler stops the write (1.62.0)
     *   'savedChanges'      { context, entries }          — after a successful commit
     *   'saveChangesFailed' { context, entries, error }   — before the error is rethrown
     *   'tracked'           { context, entity }           — an entity entered tracking
     *   'stateChanged'      { context, entity, state }    — an entity became dirty
     *   'command'           { sql, params, durationMs, engine, error? } — every SQL command
     * Returns an unsubscribe function.
     */
    on(event, handler) {
        if (typeof handler !== 'function') throw new TypeError('masterrecord: on(event, handler) expects a function.');
        if (!this.__listeners.has(event)) this.__listeners.set(event, new Set());
        this.__listeners.get(event).add(handler);
        if (event === 'command') this._attachCommandObserver();
        return () => this.off(event, handler);
    }

    /** Subscribe for a single invocation. */
    once(event, handler) {
        const off = this.on(event, (payload) => { off(); return handler(payload); });
        return off;
    }

    /** Unsubscribe. */
    off(event, handler) {
        const set = this.__listeners.get(event);
        if (set) set.delete(handler);
        return this;
    }

    _hasListeners(event) {
        const set = this.__listeners.get(event);
        return !!(set && set.size);
    }

    /** Fire synchronously (tracked / stateChanged / command). Listener errors are isolated. */
    _emit(event, payload) {
        const set = this.__listeners.get(event);
        if (!set || set.size === 0) return;
        for (const fn of Array.from(set)) {
            try { fn(payload); } catch (e) { console.error(`[Context] '${event}' listener threw:`, e); }
        }
    }

    /** Fire and await every listener in order (savingChanges / savedChanges / saveChangesFailed). */
    async _emitAsync(event, payload) {
        const set = this.__listeners.get(event);
        if (!set || set.size === 0) return;
        for (const fn of Array.from(set)) { await fn(payload); }
    }

    /**
     * _emitAsync() while this context keeps the engine lock: the handlers may write, and are waited for with all they began.
     * `saving`: the rows of this save are still to be written.
     * @private
     */
    async _emitInside(event, payload, saving) {
        const inside = { engine: this._SQLEngine, open: true, saving: saving ? this : null, __saveQueue: null, parent: _insideSaves.getStore() };
        try {
            await _insideSaves.run(inside, () => (event === 'writing' ? this._beforeWrite(payload.kind, payload.tables) : this._emitAsync(event, payload)));
        } finally {
            for (let last; last !== inside.__saveQueue;) { last = inside.__saveQueue; await last; }
            inside.open = false;
        }
    }

    /** Is this called from a hook or a handler of a save of this context, whose rows are not written yet? */
    _isInsideOwnSave() {
        for (const store of [_transactionScopes, _insideSaves]) {
            for (let at = store.getStore(); at; at = at.parent) if (at.open && at.saving === this) return true;
        }
        return false;
    }

    /**
     * 'writing': ask the handlers whether a write may go on. What a handler writes itself with this context asks nobody.
     * @private
     */
    async _beforeWrite(kind, tables) {
        const asking = _askingBeforeWrite.getStore() || [];
        if (asking.includes(this)) return;
        await _askingBeforeWrite.run([...asking, this], () => this._emitAsync('writing', { context: this, kind, tables }));
    }

    /** Snapshot of a change set for event payloads: [{ entity, state }]. */
    _entriesOf(entities) {
        return entities.map(e => ({ entity: e, state: e.__state, entityName: e.__entity ? e.__entity.__name : undefined }));
    }

    /** Forward engine command notifications to 'command' listeners. */
    _attachCommandObserver() {
        const eng = this._SQLEngine;
        if (!eng || typeof eng.addCommandObserver !== 'function') return;
        if (!this.__commandObserver) {
            this.__commandObserver = (info) => { if (this._hasListeners('command')) this._emit('command', info); };
        }
        eng.addCommandObserver(this.__commandObserver);
    }

    // ---- Explicit / lazy loading of navigations (EF Entry(e).Reference(n).Load() /
    //      Collection(n).Load()) — engine-agnostic and parameterized -------------

    /** The name of a model that has this table. */
    _withoutPrefix(tableName) {
        const prefix = this.tablePrefix || '';
        return prefix && String(tableName).startsWith(prefix) ? String(tableName).slice(prefix.length) : tableName;
    }

    /** Resolve a dbset by model/table name, honoring tablePrefix. */
    _dbsetByName(name) {
        if (!name) return null;
        if (this[name] && this[name].__entity) return this[name];
        const prefixed = (this.tablePrefix || '') + name;
        if (prefixed !== name && this[prefixed] && this[prefixed].__entity) return this[prefixed];
        const cap = name.charAt(0).toUpperCase() + name.slice(1);
        if (cap !== name && this[cap] && this[cap].__entity) return this[cap];
        return null;
    }

    /**
     * Load a navigation property of a tracked entity from the database and
     * cache it on the entity (EF explicit loading). Works for belongsTo,
     * hasOne, hasMany and hasManyThrough on every engine, using the normal
     * parameterized query builder. Returns the loaded value (entity, array,
     * or null).
     *
     * @example const author = await db.entry(post).load('author');
     * @example await db.loadNavigation(author, 'posts');
     */
    async loadNavigation(entity, field) {
        if (!entity || !entity.__entity) throw new TypeError('masterrecord: loadNavigation(entity, field) expects a tracked entity.');
        const def = entity.__entity[field];
        if (!def || typeof def !== 'object') throw new Error(`masterrecord: '${field}' is not a navigation of ${entity.__entity.__name}.`);
        const isRel = def.relationshipType === 'belongsTo' || def.type === 'hasOne' || def.type === 'hasMany' || def.type === 'hasManyThrough';
        if (!isRel) throw new Error(`masterrecord: '${field}' on ${entity.__entity.__name} is a column, not a navigation.`);
        const backing = (col) => tools.hasSlot(entity, '_' + col) ? tools.getSlot(entity, '_' + col) : entity[col];
        let value = null;

        if (def.relationshipType === 'belongsTo') {
            const parentSet = this._dbsetByName(def.foreignTable);
            if (!parentSet) throw new Error(`masterrecord: entity '${def.foreignTable}' (referenced by ${entity.__entity.__name}.${field}) is not registered on this context.`);
            const fkVal = backing(def.foreignKey);
            if (fkVal === undefined || fkVal === null || typeof fkVal === 'function') value = null;
            else {
                const pk = tools.getPrimaryKeyObject(parentSet.__entity) || 'id';
                value = await parentSet.where(`r => r.${pk} == $$`, fkVal).single();
            }
        } else {
            const thisPk = tools.getPrimaryKeyObject(entity.__entity) || 'id';
            const pkVal = backing(thisPk);
            if (def.type === 'hasManyThrough') {
                // through (join) table -> target table, two parameterized queries
                const { joinSet, toThis, toTarget, targetSet } = this._joinSides(entity.__entity, { ...def, foreignTable: def.foreignTable || field });
                const links = (pkVal === undefined || pkVal === null) ? [] : await joinSet.asNoTracking().where(`r => r.${toThis.foreignKey} == $$`, pkVal).toList();
                const ids = links.map(l => l[toTarget.foreignKey]).filter(v => v !== undefined && v !== null);
                if (ids.length === 0) value = [];
                else {
                    const targetPk = tools.getPrimaryKeyObject(targetSet.__entity) || 'id';
                    value = await targetSet.where(`r => $$.includes(r.${targetPk})`, ids).toList();
                }
                this._decorateCollection(entity, field, value);
            } else {
                const childSet = this._dbsetByName(def.foreignTable || field);
                if (!childSet) throw new Error(`masterrecord: entity '${def.foreignTable || field}' (referenced by ${entity.__entity.__name}.${field}) is not registered on this context.`);
                const link = linkToOwner(entity.__entity, childSet.__entity, def);
                const fkCol = link ? link.column : (def.foreignKey || `${entity.__entity.__name.toLowerCase()}_id`);
                if (pkVal === undefined || pkVal === null) value = def.type === 'hasMany' ? [] : null;
                else {
                    const q = childSet.where(`r => r.${fkCol} == $$`, pkVal);
                    value = def.type === 'hasMany' ? await q.toList() : await q.single();
                }
                if (def.type === 'hasMany') this._decorateCollection(entity, field, value);
            }
        }
        tools.setSlot(entity, '_' + field, value);
        return value;
    }

    /**
     * EF split query: load ONE navigation for MANY parents with a single
     * batched query per table (IN on the parent keys, chunked), setting each
     * parent's navigation slot. Parents whose navigation is already loaded are
     * skipped. Returns the flat list of loaded children (the next level's parents).
     * @private
     */
    async __batchLoadNavigation(parents, nav, opts = {}) {
        // EF: IgnoreQueryFilters() and AsNoTracking() on the root query apply to every included level.
        const asRoot = (set) => {
            if (opts.noTracking) set.asNoTracking(); else set.asTracking();
            const ig = opts.ignoredFilters;
            if (ig === true) return set.ignoreQueryFilters();
            if (ig instanceof Set) return set.ignoreQueryFilters([...ig]);
            return set;
        };
        const list = (parents || []).filter(p => p && p.__entity);
        if (!list.length) return [];
        const ownerDef = list[0].__entity;
        const def = ownerDef[nav];
        if (!def || typeof def !== 'object') throw new Error(`masterrecord: '${nav}' is not a navigation of ${ownerDef.__name}.`);
        const isBt = def.relationshipType === 'belongsTo';
        if (!isBt && def.type !== 'hasOne' && def.type !== 'hasMany' && def.type !== 'hasManyThrough') {
            throw new Error(`masterrecord: '${nav}' on ${ownerDef.__name} is a column, not a navigation.`);
        }
        const slotOf = (e) => tools.slotOwner(e);
        const setSlot = (e, v) => tools.setSlot(e, '_' + nav, v);
        // A row that select() or raw() read without its key would seem to have no related rows.
        const withKey = (e, key, column) => {
            if (key === undefined && e.__entity[nav]) throw new Error(`masterrecord: to include '${nav}', the query must read ${ownerDef.__name}.${column} too.`);
            return key;
        };
        const CHUNK = 500;
        const chunks = (arr) => { const out = []; for (let i = 0; i < arr.length; i += CHUNK) out.push(arr.slice(i, i + CHUNK)); return out; };
        const uniq = (arr) => [...new Set(arr.filter(v => v !== undefined && v !== null && typeof v !== 'function'))];
        const loadedOut = [];
        const pending = [];
        // opts.run (one per query): the parents whose `nav` this query has
        // already loaded. A query can reach an instance whose navigation an
        // EARLIER query loaded (with other filters); an explicit include()
        // reloads it, so the result reflects this query.
        let loadedThisRun = null;
        if (opts.run instanceof Map) {
            const runKey = `${ownerDef.__name}.${nav}`;
            loadedThisRun = opts.run.get(runKey);
            if (!loadedThisRun) { loadedThisRun = new WeakSet(); opts.run.set(runKey, loadedThisRun); }
        }
        const reloading = new Set();   // pending parents whose nav an earlier query loaded
        for (const p of list) {
            const loaded = this.isNavigationLoaded(p, nav);
            if (loaded && (!loadedThisRun || loadedThisRun.has(p))) {
                const v = slotOf(p)['_' + nav];
                if (Array.isArray(v)) loadedOut.push(...v); else if (v && typeof v === 'object') loadedOut.push(v);
            } else {
                pending.push(p);
                if (loaded) reloading.add(p);
            }
        }
        if (loadedThisRun) for (const p of pending) loadedThisRun.add(p);
        if (!pending.length) return loadedOut;

        if (isBt) {
            const parentSet = this._dbsetByName(def.foreignTable);
            if (!parentSet) throw new Error(`masterrecord: entity '${def.foreignTable}' (referenced by ${ownerDef.__name}.${nav}) is not registered on this context.`);
            const pk = tools.getPrimaryKeyObject(parentSet.__entity) || 'id';
            // On a reload the navigation slot holds the earlier result (null when
            // that query's filters hid the parent), so read the FK column itself.
            const fkOf = (p) => {
                if (reloading.has(p) && def.foreignKey) {
                    const fk = tools.dataValue(p, def.foreignKey);
                    if (fk === null || (fk !== undefined && typeof fk !== 'object' && typeof fk !== 'function')) return fk;
                }
                return tools.foreignKeyValue(p, nav);
            };
            const keys = uniq(pending.map(p => withKey(p, fkOf(p), def.foreignKey || nav)));
            const byKey = new Map();
            for (const c of chunks(keys)) for (const t of await asRoot(parentSet).where(`r => $$.includes(r.${pk})`, c).toList()) byKey.set(String(tools.dataValue(t, pk)), t);
            for (const p of pending) {
                const k = fkOf(p);
                const t = (k === undefined || k === null) ? null : (byKey.get(String(k)) || null);
                setSlot(p, t);
                if (t) loadedOut.push(t);
            }
            return loadedOut;
        }

        const thisPk = tools.getPrimaryKeyObject(ownerDef) || 'id';
        const parentKeys = uniq(pending.map(p => withKey(p, tools.dataValue(p, thisPk), thisPk)));
        if (def.type === 'hasManyThrough') {
            const { joinSet, toThis, toTarget, targetSet } = this._joinSides(ownerDef, { ...def, foreignTable: def.foreignTable || nav });
            const links = [];
            for (const c of chunks(parentKeys)) links.push(...await asRoot(joinSet).asNoTracking().where(`r => $$.includes(r.${toThis.foreignKey})`, c).toList());
            const targetPk = tools.getPrimaryKeyObject(targetSet.__entity) || 'id';
            const targetIds = uniq(links.map(l => l[toTarget.foreignKey]));
            const byId = new Map();
            for (const c of chunks(targetIds)) for (const t of await asRoot(targetSet).where(`r => $$.includes(r.${targetPk})`, c).toList()) byId.set(String(tools.dataValue(t, targetPk)), t);
            const grouped = new Map();
            for (const l of links) {
                const t = byId.get(String(l[toTarget.foreignKey]));
                if (!t) continue;
                const k = String(l[toThis.foreignKey]);
                if (!grouped.has(k)) grouped.set(k, []);
                grouped.get(k).push(t);
            }
            for (const p of pending) {
                const arr = grouped.get(String(tools.dataValue(p, thisPk))) || [];
                this._decorateCollection(p, nav, arr);
                setSlot(p, arr);
                loadedOut.push(...arr);
            }
            return loadedOut;
        }

        // hasOne / hasMany
        const childSet = this._dbsetByName(def.foreignTable || nav);
        if (!childSet) throw new Error(`masterrecord: entity '${def.foreignTable || nav}' (referenced by ${ownerDef.__name}.${nav}) is not registered on this context.`);
        const link = linkToOwner(ownerDef, childSet.__entity, def);
        const fkCol = link ? link.column : (def.foreignKey || `${ownerDef.__name.toLowerCase()}_id`);
        const children = [];
        for (const c of chunks(parentKeys)) children.push(...await asRoot(childSet).where(`r => $$.includes(r.${fkCol})`, c).toList());
        const grouped = new Map();
        for (const ch of children) {
            const fk = tools.dataValue(ch, fkCol);
            const k = String(fk !== undefined ? fk : ch[fkCol]);
            if (!grouped.has(k)) grouped.set(k, []);
            grouped.get(k).push(ch);
        }
        for (const p of pending) {
            const arr = grouped.get(String(tools.dataValue(p, thisPk))) || [];
            if (def.type === 'hasMany') { this._decorateCollection(p, nav, arr); setSlot(p, arr); loadedOut.push(...arr); }
            else { const one = arr[0] || null; setSlot(p, one); if (one) loadedOut.push(one); }
        }
        return loadedOut;
    }

    /** Has this navigation been loaded (by include() or loadNavigation())? */
    isNavigationLoaded(entity, field) {
        const v = tools.getSlot(entity, '_' + field);
        // null counts as loaded (EF: the reference was loaded and there is no related row)
        return v !== undefined && !(v && typeof v.then === 'function');
    }

    // ---- Health check (EF Database.CanConnect / ASP.NET DbContext health check) -

    /**
     * Probe the database connection: `{ healthy, engine, latencyMs, ... }` on
     * success, `{ healthy: false, engine, error }` on failure — never throws.
     * Same shape on SQLite, MySQL and Postgres (engine-specific extras such as
     * pool counters / server version are added when available).
     */
    /**
     * Database-level operations for this context — EF's `context.Database`:
     * ensureCreated / ensureDeleted / canConnect / hasTables /
     * generateCreateScript / getAppliedMigrations / baseline.
     */
    get database() {
        if (!this.__database) { this.__database = new DatabaseFacade(this); }
        return this.__database;
    }

    async healthCheck() {
        const engine = this.isSQLite ? 'sqlite' : this.isMySQL ? 'mysql' : this.isPostgres ? 'postgres' : 'unknown';
        const started = Date.now();
        try {
            await this._ensureReady();
            const eng = this._SQLEngine;
            if (!eng || typeof eng.healthCheck !== 'function') return { healthy: false, engine, error: 'engine not initialized' };
            const res = await eng.healthCheck();
            return { engine, latencyMs: Date.now() - started, ...res };
        } catch (err) {
            return { healthy: false, engine, latencyMs: Date.now() - started, error: err && err.message ? err.message : String(err) };
        }
    }

    /** EF `Database.CanConnect()`: true when a round-trip to the database succeeds. */
    async canConnect() {
        const res = await this.healthCheck();
        return res.healthy === true;
    }

    // ---- Context-level Add / Remove (EF DbContext.Add / Remove) ----------------

    /** Resolve the dbset (query builder) that owns an entity instance. */
    _dbsetFor(entity) {
        if (!entity || typeof entity !== 'object') throw new TypeError('masterrecord: expected an entity instance.');
        let name = entity.__entity && entity.__entity.__name;
        if (!name && entity.constructor && entity.constructor.name) {
            const byCtor = this.__entities.find(e => e && (e.__name === entity.constructor.name || e.__name === this.tablePrefix + entity.constructor.name));
            if (byCtor) name = byCtor.__name;
        }
        if (!name || !this.__entities.some(e => e && e.__name === name)) {
            throw new Error(`masterrecord: cannot determine which registered entity this instance belongs to (${entity.constructor && entity.constructor.name}). Register it with dbset() first.`);
        }
        return this[name];
    }

    /** EF `context.Add(entity)`: schedule an INSERT (same as ctx.<Model>.add(entity)). */
    add(entity) { this._dbsetFor(entity).add(entity); return entity; }

    /** EF `context.Remove(entity)`: schedule a DELETE (same as ctx.<Model>.remove(entity)). */
    remove(entity) { this._dbsetFor(entity).remove(entity); return entity; }

    /** EF `context.AddRange(...)` / `RemoveRange(...)`. */
    addRange(entities) { for (const e of entities || []) this.add(e); return entities; }
    removeRange(entities) { for (const e of entities || []) this.remove(e); return entities; }

    // ---- Entity entries / change-tracker introspection (EF DbContext.Entry,
    //      ChangeTracker.Entries, ChangeTracker.HasChanges) --------------------

    /** Scalar (non-navigation) column names of an entity, as stored in the DB. */
    _scalarColumns(entity) {
        const def = entity && entity.__entity;
        const out = [];
        if (!def) return out;
        for (const key of Object.keys(def)) {
            const f = def[key];
            // skip entity metadata (__name, __compositeIndexes, __foreignKeys, …) and navigations
            if (key.startsWith('__') || !f || typeof f !== 'object' || Array.isArray(f)) continue;
            if (f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough') continue;
            out.push((f.relationshipType === 'belongsTo' && f.foreignKey) ? f.foreignKey : (f.name || key));
        }
        return out;
    }

    /**
     * Entity FIELD keys the ORM may write (what `__dirtyFields` holds): excludes
     * metadata, navigations, virtual and computed (DB-generated) columns and,
     * with `{ includePrimary: false }`, the primary key. belongsTo fields are
     * returned by their field key (the engines map it to the FK column).
     */
    _scalarFields(entity, { includePrimary = false } = {}) {
        const def = entity && entity.__entity;
        const out = [];
        if (!def) return out;
        for (const key of Object.keys(def)) {
            const f = def[key];
            if (key.startsWith('__') || !f || typeof f !== 'object' || Array.isArray(f)) continue;
            if (f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough') continue;
            if (f.virtual === true || f.computedSql || f.lifecycle === true) continue;
            if (!includePrimary && f.primary === true) continue;
            out.push(key);
        }
        return out;
    }

    /**
     * EF Core's `context.Entry(entity)`: inspect and control one entity's
     * tracking state.
     *   entry.state                 'track' (unchanged) | 'modified' | 'insert' | 'delete' | 'detached'; settable
     *   entry.originalValues        values as loaded / last saved (used by concurrency checks)
     *   entry.currentValues         current stored values
     *   entry.isModified(field?)    whether a field (or the entity) has pending changes
     *   entry.reload()              overwrite with database values (resets originals)
     *   entry.getDatabaseValues()   fetch the row's current DB values without touching the entity (null if gone)
     *   entry.detach()              stop tracking
     */
    entry(entity) {
        if (!entity || !entity.__entity) throw new TypeError('masterrecord: entry(entity) expects an entity created by this ORM.');
        const ctx = this;
        const allowed = ['track', 'modified', 'insert', 'delete', 'detached'];
        return {
            entity,
            get entityName() { return entity.__entity.__name; },
            get state() {
                return ctx.__trackedEntitiesMap.has(entity.__ID) ? (entity.__state || 'track') : 'detached';
            },
            set state(s) {
                if (!allowed.includes(s)) throw new Error(`masterrecord: entry.state must be one of ${allowed.join(', ')}`);
                if (s === 'detached') { ctx.__untrack([entity]); return; }
                if (s === 'delete') ctx.__noteRemoved(entity);
                tools.note(entity, { __context: ctx, __state: s });
                if (s === 'track') {
                    tools.note(entity, { __dirtyFields: [] });
                    ctx.__dirtyEntities.delete(entity);
                    ctx.__track(entity);
                } else {
                    if (s === 'modified' && (!entity.__dirtyFields || entity.__dirtyFields.length === 0)) {
                        // Like EF's Update(): mark every writable column modified
                        // (not the PK, navigations, virtual or computed columns).
                        tools.note(entity, { __dirtyFields: ctx._scalarFields(entity) });
                    }
                    ctx.__markDirty(entity);
                }
            },
            get originalValues() { return { ...(entity.__originalValues || {}) }; },
            get currentValues() {
                const o = {};
                for (const c of ctx._scalarColumns(entity)) o[c] = ctx._backingValue(entity, c);
                return o;
            },
            isModified(field) {
                if (field === undefined) return !!(entity.__state && entity.__state !== 'track');
                return !!(entity.__dirtyFields && entity.__dirtyFields.includes(field));
            },
            reload() {
                if (typeof entity.reload !== 'function') return Promise.reject(new Error('masterrecord: this entity cannot be reloaded (no primary key / not query-built).'));
                return entity.reload();
            },
            async getDatabaseValues() {
                const keys = tools.primaryKeys(entity.__entity);
                if (!keys.length) return null;
                let q = ctx[entity.__entity.__name].asNoTracking().ignoreQueryFilters();
                for (let i = 0; i < keys.length; i++) {
                    const v = tools.dataValue(entity, keys[i]);
                    if (v === undefined || v === null) return null;
                    q = i === 0 ? q.where(`r => r.${keys[i]} == $$`, v) : q.and(`r => r.${keys[i]} == $$`, v);
                }
                const fresh = await q.single();
                if (!fresh) return null;
                const o = {};
                for (const c of ctx._scalarColumns(entity)) o[c] = ctx._backingValue(fresh, c);
                return o;
            },
            detach() { ctx.__untrack([entity]); },
            /** EF Reference(nav).Load() / Collection(nav).Load(): explicit loading. */
            load(nav) { return ctx.loadNavigation(entity, nav); },
            isLoaded(nav) { return ctx.isNavigationLoaded(entity, nav); },
            /** EF `Entry(e).Collection(nav)`: Load / IsLoaded / Add / Remove. */
            collection(nav) {
                return {
                    load: () => ctx.loadNavigation(entity, nav),
                    get isLoaded() { return ctx.isNavigationLoaded(entity, nav); },
                    add: (item) => ctx.linkNavigation(entity, nav, item),
                    remove: (item) => ctx.unlinkNavigation(entity, nav, item),
                };
            },
            /** EF `Entry(e).Reference(nav)`: Load / IsLoaded. */
            reference(nav) {
                return {
                    load: () => ctx.loadNavigation(entity, nav),
                    get isLoaded() { return ctx.isNavigationLoaded(entity, nav); },
                };
            },
        };
    }

    /** EF `ChangeTracker.HasChanges()`: are there pending inserts/updates/deletes? */
    hasChanges() {
        for (const e of this.__dirtyEntities) {
            if (e && e.__state && e.__state !== 'track' && !this.__hasNothingToDelete(e)) return true;
        }
        return false;
    }

    /** EF `ChangeTracker.Entries([T])`: entries for all tracked entities (optionally one entity type). */
    entries(modelName) {
        const out = [];
        const def = modelName ? this._dbsetByName(modelName)?.__entity : null;
        for (const e of this.__trackedEntitiesMap.values()) {
            if (!e || !e.__entity) continue;
            if (modelName && e.__entity.__name !== (def ? def.__name : modelName)) continue;
            if (def?.__tph?.isDerived && e.__entity.__tph?.typeName !== def.__tph.typeName) continue;
            out.push(this.entry(e));
        }
        return out;
    }

    // ---- Connection resiliency (EF EnableRetryOnFailure / execution strategy) ----

    /** Process-wide default retry policy (see setRetryOnFailure). `false` disables. */
    static configureRetry(options) {
        context._defaultRetry = context._normalizeRetry(options);
        return context._defaultRetry;
    }

    static _normalizeRetry(options) {
        if (options === false || options === null || options === undefined) return null;
        const o = (options === true) ? {} : options;
        return {
            maxRetries: Number.isInteger(o.maxRetries) && o.maxRetries >= 0 ? o.maxRetries : 3,
            maxDelayMs: Number(o.maxDelayMs) > 0 ? Number(o.maxDelayMs) : 2000,
            baseDelayMs: Number(o.baseDelayMs) > 0 ? Number(o.baseDelayMs) : 50,
            onRetry: typeof o.onRetry === 'function' ? o.onRetry : null,
        };
    }

    /**
     * Retry this context's operations on TRANSIENT database errors (deadlock,
     * lock timeout, dropped connection, busy SQLite) with capped exponential
     * backoff — EF Core's EnableRetryOnFailure. Applies to queries,
     * saveChanges() and executeUpdate/executeDelete. Like EF, nothing is
     * retried inside an explicit transaction (re-run the whole transaction).
     * Non-transient errors (constraints, syntax, ConcurrencyError) are never
     * retried. A 'retry' event { attempt, maxRetries, delayMs, error } fires
     * before each wait. Pass `false` to disable (also overrides a global default).
     *
     * @example db.setRetryOnFailure({ maxRetries: 5, maxDelayMs: 3000 });
     */
    setRetryOnFailure(options = {}) {
        this.__retry = context._normalizeRetry(options);
        return this;
    }

    _engineName() {
        return this.isSQLite ? 'sqlite' : this.isMySQL ? 'mysql' : this.isPostgres ? 'postgres' : undefined;
    }

    /** Run `fn` under the active retry policy (none -> once; in a user transaction -> once). */
    _execWithRetry(fn) {
        const cfg = (this.__retry !== undefined) ? this.__retry : context._defaultRetry;
        if (!cfg || this.__userTx || this._surroundingTransaction()) return this._asItself(fn);
        return withRetry(() => this._asItself(fn), {
            ...cfg,
            engine: this._engineName(),
            onRetry: (info) => {
                this._emit('retry', { context: this, ...info });
                if (cfg.onRetry) cfg.onRetry(info);
            },
        });
    }

    /**
     * Run statements as this context's own: in the transaction open on its
     * engine when this context began it or the running code was called from
     * inside it, and beside it, on another connection, when it is another
     * request's. (SQLite has one connection, so there is nothing to choose.)
     */
    _asItself(fn) {
        const txn = this._SQLEngine && this._SQLEngine._txn;
        return txn ? runAs(txn, this._isInside(txn), fn) : fn();
    }

    _isInside(txn) {
        return !!this.__userTx || knownInside(txn) === true;
    }

    /**
     * One transaction around `work`, which nobody else's statement gets into:
     * committed when it resolves, rolled back when it throws. The caller holds
     * the engine lock. What a hook writes meanwhile is part of it (1.62.0; before,
     * it waited for this transaction, which waited for the hook).
     */
    async _inOwnTransaction(work, saving = null) {
        const eng = this._SQLEngine;
        const scope = { ...newScope(eng, undefined, _transactionScopes.getStore() || null), saving };
        await eng.startTransaction();
        if (eng._txn) eng._txn.followed = true;
        try {
            const result = await runAs(eng._txn, true, () => _transactionScopes.run(scope, work));
            await this._closeScope(scope);
            await eng.endTransaction();
            return result;
        } catch (error) {
            await this._closeScope(scope);
            try { await eng.errorTransaction(); } catch (_) { /* keep the original error */ }
            throw error;
        }
    }

    // For each column of `entity` with relationshipType === 'belongsTo', copy the
    // parent's primary-key type onto the FK column, now if the parent is registered
    // and otherwise when it is. Without this, FKs to a string/uuid/bigint PK end up
    // declared INTEGER, which SQLite tolerates (dynamic typing) but Postgres and
    // MySQL reject. The column gets the parent's table too when that is called
    // otherwise than the relation says (a tablePrefix, a derived type, `belongsTo('run')`):
    // its foreign key points there.
    //
    // Runs once per registered entity and touches only that entity's columns, so
    // building a context stays linear in its tables. It used to walk every entity
    // for every dbset(): 311 tables cost CodeBook 40 ms for each context it built.
    #resolveBelongsToTypes(entity) {
        // Case-insensitive lookups — users may write
        // db.belongsTo('run') while the class is `Run`.
        const parents = this.__fkParents || (this.__fkParents = new Map());
        const waiting = this.__fkWaiting || (this.__fkWaiting = new Map());
        const primaryKeyType = (parent) => {
            for (const pKey of Object.keys(parent)) {
                const pCol = parent[pKey];
                if (pCol && typeof pCol === 'object' && pCol.primary === true && pCol.type) return pCol.type;
            }
            return null;
        };
        const assign = (columns, parent) => {
            const type = primaryKeyType(parent);
            for (const col of columns) {
                for (const column of [col, col.__keyColumn]) if (column && type && column.type !== type) column.type = type;
                if (parent.__name === col.foreignTable) delete col.parentTable; else col.parentTable = parent.__name;
            }
        };

        const types = entity.__tph ? [...entity.__tph.derived.values()].map(d => d.__tph.typeName) : [];
        const names = new Set([entity.__name, entity.__modelName, ...types].filter(Boolean).map(name => name.toLowerCase()));
        for (const name of names) parents.set(name, entity);
        for (const key of Object.keys(entity)) {
            const col = entity[key];
            if (!col || typeof col !== 'object') continue;
            if (col.relationshipType !== 'belongsTo') continue;
            if (!col.foreignTable) continue;

            const parentName = String(col.foreignTable).toLowerCase();
            if (!waiting.has(parentName)) waiting.set(parentName, []);
            waiting.get(parentName).push(col);
            const parent = parents.get(parentName);
            if (parent) assign([col], parent);
        }
        // FK columns registered before this entity, and a self-reference.
        for (const name of names) if (waiting.has(name)) assign(waiting.get(name), entity);
    }

    /**
     * Define a composite index on an entity (Option C - Context-level)
     * @param {Function|string} model - Entity class or table name
     * @param {Array<string|object>} columns - Column names, or { column, order, collation, ifNull, lower }
     * @param {Object} options - Index options { name?: string, unique?: boolean, where?: condition object }
     */
    compositeIndex(model, columns, options = {}) {
        // Resolve table name
        let tableName;
        if (typeof model === 'string') {
            tableName = model;
        } else if (typeof model === 'function') {
            tableName = model.name;
        } else {
            throw new Error('compositeIndex: model must be entity class or table name');
        }

        // Validate columns. A single column is allowed when a partial/unique
        // filter is in play (e.g. one-default-per-scope: unique on [scope_id]
        // WHERE is_default) — that's a legitimate filtered index, matching
        // EF Core's HasIndex(...).HasFilter(...).IsUnique().
        if (!Array.isArray(columns) || columns.length < 1) {
            throw new Error('compositeIndex: columns must be a non-empty array');
        }

        // Auto-generate name if not provided
        const indexName = options.name ||
            `idx_${tableName.toLowerCase()}_${namesOfKeys(columns).join('_')}`;

        const indexDef = {
            columns: columns,
            name: indexName,
            unique: options.unique || false
        };
        // Partial/filtered index predicate (Postgres/SQLite); raw SQL.
        // MySQL throws at migration time (no partial-index support).
        if (options.where) indexDef.where = options.where;

        // Store in context for later merging with entity-defined indexes
        if (!this.__contextCompositeIndexes) {
            this.__contextCompositeIndexes = {};
        }
        if (!this.__contextCompositeIndexes[tableName]) {
            this.__contextCompositeIndexes[tableName] = [];
        }

        // Check for duplicate index names
        const existing = this.__contextCompositeIndexes[tableName].find(
            idx => idx.name === indexName
        );
        if (existing) {
            console.warn(`Warning: Composite index '${indexName}' already defined on ${tableName}`);
            return;
        }

        this.__contextCompositeIndexes[tableName].push(indexDef);
    }

    /**
     * Merge context-level and entity-level composite indexes
     * @private
     * @param {Object} entityObj - Entity object with __compositeIndexes
     * @param {string} tableName - Table name
     */
    #mergeCompositeIndexes(entityObj, tableName) {
        // Start with entity-defined indexes
        const entityIndexes = entityObj.__compositeIndexes || [];

        // Add context-defined indexes
        const contextIndexes = (this.__contextCompositeIndexes &&
                               this.__contextCompositeIndexes[tableName]) || [];

        // Merge and deduplicate by name
        const allIndexes = [...entityIndexes];
        const existingNames = new Set(entityIndexes.map(idx => idx.name));

        contextIndexes.forEach(idx => {
            if (!existingNames.has(idx.name)) {
                allIndexes.push(idx);
            }
        });

        entityObj.__compositeIndexes = allIndexes;
    }

    /**
     * Add seed data for a table
     * @private
     * @param {string} tableName - Table name
     * @param {object|Array<object>} data - Seed data (single object or array)
     * @param {Function} [typed] - Gives a row of a derived type its discriminator
     * @returns {object} Chainable object with seed() method
     */
    #addSeedData(tableName, data, typed = (row) => row) {
        // Initialize seed data storage if not exists
        if (!this.__contextSeedData) {
            this.__contextSeedData = {};
        }
        if (!this.__contextSeedData[tableName]) {
            this.__contextSeedData[tableName] = [];
        }

        // Handle both single object and array of objects
        const records = Array.isArray(data) ? data : [data];

        // Attach rollback metadata if down migrations are enabled
        if (this.__contextSeedConfig.generateDownMigrations) {
            // Find primary key for this table
            const entity = this.__entities.find(e => e.__name === tableName);
            let primaryKey = 'id'; // Default
            if (entity) {
                for (const key in entity) {
                    if (entity[key] && entity[key].primary) {
                        primaryKey = key;
                        break;
                    }
                }
            }

            records.forEach(record => {
                if (record[primaryKey] !== undefined) {
                    record.__rollback = {
                        strategy: this.__contextSeedConfig.downStrategy,
                        key: primaryKey,
                        value: record[primaryKey]
                    };
                }
            });
        }

        // Apply default upsert strategy if configured
        if (this.__contextSeedConfig.defaultStrategy === 'upsert') {
            records.forEach(record => {
                if (!record.__seedStrategy) {
                    record.__seedStrategy = {
                        type: 'upsert',
                        conflictKey: 'primaryKey',
                        updateFields: null
                    };
                }
            });
        }

        // Deduplicate seed data using EF Core HasData semantics:
        // - If record with same primary key exists, update it
        // - If record doesn't exist, insert it
        // This prevents duplicate seed data when seed() is called multiple times
        const entity = this.__entities.find(e => e.__name === tableName);
        let primaryKey = 'id'; // Default
        if (entity) {
            for (const key in entity) {
                if (entity[key] && entity[key].primary) {
                    primaryKey = key;
                    break;
                }
            }
        }

        // Check if we're adding duplicate seed data
        const existingData = this.__contextSeedData[tableName];
        if (existingData.length > 0) {
            console.warn(`Warning: seed() called multiple times for table '${tableName}' - using upsert semantics (update if primary key exists, insert otherwise)`);
        }

        // Upsert each record by primary key
        const batch = records.map(newRecord => {
            const pkValue = newRecord[primaryKey];
            if (pkValue !== undefined) {
                // Find existing record with same primary key
                const existingIndex = existingData.findIndex(r => r[primaryKey] === pkValue);
                if (existingIndex !== -1) {
                    // Update existing record (merge properties)
                    return existingData[existingIndex] = { ...existingData[existingIndex], ...newRecord };
                }
            }
            // A new record, or one without a primary key value: append (insert semantics)
            existingData.push(newRecord);
            return newRecord;
        });

        // Return chainable object with seed(), when(), seedFactory(), and upsert() methods
        const chainable = {
            seed: (moreData) => this.#addSeedData(tableName, Array.isArray(moreData) ? moreData.map(typed) : typed(moreData), typed),
            seedFactory: (count, generator) => this.#seedFactory(tableName, count, generator, typed),
            when: (...envs) => {
                // Mark last batch of records with environment condition
                batch.forEach(r => {
                    r.__seedEnv = {
                        conditions: envs,
                        strategy: 'generation-time'
                    };
                });
                return chainable; // Return self for further chaining
            },
            upsert: (options = {}) => {
                // Mark last batch of records with upsert strategy
                batch.forEach(r => {
                    r.__seedStrategy = {
                        type: 'upsert',
                        conflictKey: options.conflictKey || 'primaryKey',
                        updateFields: options.updateFields || null
                    };
                });
                return chainable; // Return self for further chaining
            }
        };

        return chainable;
    }

    /**
     * Add factory-generated seed data for a table
     * @private
     * @param {string} tableName - Table name
     * @param {number} count - Number of records to generate
     * @param {Function} generator - Function that takes index and returns record object
     * @param {Function} typed - Gives a row of a derived type its discriminator
     * @returns {object} Chainable object
     */
    #seedFactory(tableName, count, generator, typed) {
        if (typeof generator !== 'function') {
            throw new Error('seedFactory requires a generator function as the second parameter');
        }

        if (typeof count !== 'number' || count < 1) {
            throw new Error('seedFactory requires a positive number as the first parameter');
        }

        // Generate records using the generator function
        const records = Array.from({ length: count }, (_, i) => {
            const record = generator(i);
            if (!record || typeof record !== 'object') {
                throw new Error(`Generator function must return an object (returned ${typeof record} for index ${i})`);
            }

            // Mark as factory-generated
            record.__seedMeta = {
                generated: true,
                index: i
            };

            return record;
        });

        // Add generated records using the existing #addSeedData method
        return this.#addSeedData(tableName, records.map(typed), typed);
    }

    /**
     * Get seed data ordered by dependency relationships
     * Uses topological sort to ensure foreign key constraints are satisfied
     * @returns {Object} Ordered seed data by table name
     */
    getOrderedSeedData() {
        if (!this.__contextSeedData || Object.keys(this.__contextSeedData).length === 0) {
            return {};
        }

        const graph = new DependencyGraph(this.__entities);
        graph.buildFromEntities();

        try {
            const orderedTables = graph.filterToSeededTables(this.__contextSeedData);
            const orderedSeedData = {};
            orderedTables.forEach(table => {
                orderedSeedData[table] = this.__contextSeedData[table];
            });
            return orderedSeedData;
        } catch (error) {
            // Handle circular dependency based on strategy
            if (this.__contextSeedConfig.circularStrategy === 'throw') {
                throw error;
            } else if (this.__contextSeedConfig.circularStrategy === 'warn') {
                console.warn(`[MasterRecord] ${error.message}, using insertion order instead`);
            }
            // Fall back to original insertion order
            return this.__contextSeedData;
        }
    }

    /**
     * Get current model validation state
     *
     * @returns {{isValid: boolean, errors: Array}} Validation state
     */
    modelState() {
        return this._isModelValid;
    }

    /**
     * Process tracked entities with batch operations
     *
     * Refactored from duplicated code in saveChanges.
     * Performance: Uses batch operations to prevent N+1 query problem (100x faster for bulk operations)
     *
     * @private
     * @param {Array<object>} tracked - Array of tracked entities
     * @param {object} unit - The save's unit of work (see _saveWithParents)
     */
    async _processTrackedEntities(tracked, unit) {
        // Group entities by state for batch operations (single pass)
        const toInsert = [];
        const toUpdate = [];
        const toDelete = [];

        // Performance: Use for...of loop (faster and more readable than index-based)
        for (const currentModel of tracked) {
            switch (currentModel.__state) {
                case 'insert':
                    toInsert.push(currentModel);
                    break;
                case 'modified':
                    if (currentModel.__dirtyFields && currentModel.__dirtyFields.length > 0) {
                        toUpdate.push(currentModel);
                    } else {
                        console.warn('[Context] Tracked entity marked as modified but has no dirty fields');
                    }
                    break;
                case 'delete':
                    toDelete.push(currentModel);
                    break;
                case 'track':
                    // Entity is tracked but unmodified - skip during saveChanges
                    break;
                default:
                    console.warn(`[Context] Unknown entity state: ${currentModel.__state}`);
            }
        }

        // Batch insert operations
        if (toInsert.length > 0) {
            await this._processBatchInserts(toInsert, unit);
        }

        // Batch update operations
        for (const row of unit.linked) if (!toUpdate.includes(row)) toUpdate.push(row);
        if (toUpdate.length > 0) {
            await this._processBatchUpdates(toUpdate, unit);
        }

        // Batch delete operations
        if (toDelete.length > 0) {
            await this._processBatchDeletes(toDelete, unit);
        }
    }

    /**
     * Run a bulk write, falling back to a per-row path if the bulk attempt
     * fails. When saveChanges() has a transaction open, the attempt is
     * bracketed by a SAVEPOINT so a failure can be rolled back to a clean
     * point before the fallback runs. Without this, Postgres marks the whole
     * transaction "aborted" after the first error and refuses every subsequent
     * statement — so the old bare try/catch fallback would have turned one
     * failed bulk into a fully failed saveChanges. Outside a transaction this
     * degrades to the previous plain try/catch.
     *
     * If the fallback itself throws, it propagates to saveChanges()'s catch,
     * which rolls back the entire transaction (true atomicity).
     *
     * @private
     */
    async _bulkWithFallback(label, attemptFn, fallbackFn){
        const eng = this._SQLEngine;
        const useSavepoint = typeof eng.inTransaction === 'function'
            && eng.inTransaction()
            && typeof eng.savepoint === 'function';

        if(!useSavepoint){
            try {
                return await attemptFn();
            } catch (error) {
                console.error(`[Context] ${label} failed, falling back to individual operations:`, error.message);
                return await fallbackFn();
            }
        }

        const sp = this._nextSavepoint('mr_sp');
        await eng.savepoint(sp);
        try {
            const result = await attemptFn();
            await eng.releaseSavepoint(sp);
            return result;
        } catch (error) {
            console.error(`[Context] ${label} failed, rolling back to savepoint and falling back:`, error.message);
            await eng.rollbackToSavepoint(sp);
            return await fallbackFn();
        }
    }

    /**
     * Detect whether a tracked entity carries child-relationship data
     * (hasMany / hasOne / hasManyThrough) that was explicitly assigned by the
     * caller. Such entities can't be expressed as a single flat row, so the
     * batch-insert path routes them through the full single-insert path (which
     * inserts the children too) instead of the flat bulk path.
     *
     * Only OWN enumerable keys are inspected so we never trigger a lazy
     * relationship getter (those live on the prototype) — an unset relationship
     * accessor is correctly treated as "no children".
     *
     * @private
     * @param {object} entity - Tracked entity
     * @returns {boolean} True if the entity has assigned child-relationship data
     */
    _batchEntityHasChildren(entity) {
        const modelEntity = entity.__entity;
        if (!modelEntity) {
            return false;
        }
        for (const key of Object.keys(entity)) {
            const def = modelEntity[key];
            if (!def) {
                continue;
            }
            if (def.type === 'hasMany' || def.type === 'hasOne' || def.type === 'hasManyThrough') {
                const value = entity[key];
                if (value !== undefined && value !== null && typeof value === 'object') {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Process batch insert operations: parents before the rows that point at them.
     *
     * @private
     * @param {Array<object>} toInsert - Entities to insert
     * @param {object} unit - The save's unit of work (see _saveWithParents)
     */
    async _processBatchInserts(toInsert, unit) {
        // Execute beforeSave hooks, of the rows a row carries too (`parent.Kids = [child]`).
        // One may give its row a new parent or a new child, which has hooks as well.
        const entities = [...toInsert];
        const carried = new Set();
        const seen = new Set();
        for (let i = 0; i < entities.length;) {
            for (; i < entities.length; i++) {
                if (!seen.has(entities[i])) {
                    seen.add(entities[i]);
                    const hook = this._runHook('beforeSave', entities[i]);
                    if (hook) await hook;
                }
                for (let more = true; more;) {
                    more = false;
                    for (const [row, def] of carriedRows(this, entities[i])) {
                        if (seen.has(row)) continue;
                        more = true;
                        seen.add(row);
                        if (this._adoptCarried(row, def)) carried.add(row);
                        const hook = this._runHook('beforeSave', row);
                        if (hook) await hook;
                    }
                }
            }
            await joinNewParents(this, entities, (parent) => {
                entities.push(parent);
                unit.joined(parent);
            }, unit.rows.keys());
        }
        for (const row of carried) unit.capture(row);

        for (const wave of insertWaves(this, entities)) {
            await this._insertWave(wave, unit);
        }
        const inserted = [...entities, ...carried];

        // Execute afterSave hooks
        for (const entity of inserted) {
            const hook = this._runHook('afterSave', entity);
            if (hook) await hook;
        }

        // Install change-tracking accessors on each inserted entity so later
        // edits are tracked: a plain `new Model()` passed to add() has ordinary
        // own-property fields, NOT the accessors a queried entity has, so without
        // this a later `row.name = 'x'` would be a silent write. Lifecycle state
        // (insert -> clean, then detached) is transitioned centrally in
        // _reconcileFlushed after the transaction commits — not here.
        const tracker = new EntityTrackerModel();
        for (const entity of inserted) {
            // An edit made during the INSERT on a row of add(): db.set() converts it, as it did what was sent.
            const edited = (editsSinceSent(entity) || []).map(e => e.field)
                .filter(f => typeof entity.__entity[f].set === 'function' && !tools.isSetterResult(entity, f));
            for (const field of edited) entity[field] = entity.__entity[field].set(entity[field]);
            try {
                tracker.attachTrackingTo(entity);
            } catch (attachErr) {
                console.error(`[Context] Could not attach change-tracking to inserted ${entity.__name || 'entity'}: ${attachErr.message}`);
            }
            // The INSERT may have just assigned the key (auto-increment, read
            // back). Index the entity under it while it is still tracked.
            if (entity.__ID != null && this.__trackedEntitiesMap.get(entity.__ID) === entity) {
                this.__indexIdentity(entity);
            }
        }
    }

    /**
     * Make a row that another one carries a row of this context, as add() does,
     * without tracking it: it is inserted with the row that carries it. False for
     * a row that is one already.
     * @private
     */
    _adoptCarried(row, def) {
        if (row.__state !== undefined && !(row.__state === 'insert' && row.__ID == null)) return false;
        tools.note(row, { __entity: def, __name: def.__name, __context: this, __state: 'insert', __dirtyFields: [] });
        return true;
    }

    /**
     * Run a lifecycle hook of a row: its own method, or the model's when the row
     * is a plain object. A promise when the row has the hook, else null: a save
     * without hooks must not wait here. On a context that two callers share, every
     * wait gives the other one time to commit between this save's statements.
     * @private
     * @returns {Promise<void>|null}
     */
    _runHook(name, row) {
        const model = row.__entity && row.__entity[name];
        const hook = typeof row[name] === 'function' ? row[name] : (model && model.lifecycle === true ? model.method : null);
        if (typeof hook !== 'function') return null;
        if (name === 'beforeSave' && row.__state === 'insert') {
            // What a new row was given, as `.new()` notes it while it is filled in.
            const has = (key) => { const v = tools.dataValue(row, key); return v !== undefined && typeof v !== 'function'; };
            const given = Object.keys(row.__entity).filter(key => {
                const f = row.__entity[key];
                if (key.startsWith('__') || !f || typeof f !== 'object' || f.lifecycle === true || f.isNavigational) return false;
                return has(key) || (f.relationshipType === 'belongsTo' && has(f.foreignKey));
            });
            tools.note(row, { __dirtyFields: given });
        }
        return (async () => { await hook.call(row); })();
    }

    /**
     * Insert rows that do not wait for each other's keys.
     *
     * @private
     * @param {Array<object>} entities - Entities to insert
     * @param {object} unit - The save's unit of work (see _saveWithParents)
     */
    async _insertWave(entities, unit) {
        entities.forEach(unit.sending);
        if (entities.length === 1) {
            // Single insert - use existing insertManager (already sets ID)
            const insert = new insertManager(this._SQLEngine, this._isModelValid, this.__entities, unit.link, unit.undo);
            await insert.init(entities[0]);
        } else {
            // Batch insert. Two write paths used to disagree: the single-insert
            // path runs each entity through insertManager (which applies .set()
            // setters, default values, auto timestamps, the parents' keys
            // and validation), while the batch path handed RAW model values
            // straight to the engine. So a label that a .set() maps to an int
            // (e.g. "operator" -> 2) reached an INTEGER column as a string, the
            // whole batch threw, and it fell back to slow per-row inserts —
            // defeating the batch optimization. We now run every batched entity
            // through the SAME normalization pipeline before building the bulk
            // INSERT, so the fast path produces identical column values.
            //
            // Entities carrying child-relationship data (hasMany / hasOne /
            // hasManyThrough) cannot be expressed as a single flat row, so they
            // go through the full single-insert path which inserts their children
            // too — otherwise the flat bulk path would silently drop them.
            const relationalEntities = [];
            const flatEntities = [];
            for (const entity of entities) {
                if (this._batchEntityHasChildren(entity)) {
                    relationalEntities.push(entity);
                } else {
                    flatEntities.push(entity);
                }
            }

            // Children-bearing entities: full single path (row + children).
            for (const entity of relationalEntities) {
                const insert = new insertManager(this._SQLEngine, this._isModelValid, this.__entities, unit.link, unit.undo);
                await insert.init(entity);
            }

            // Flat entities: normalize each, then one fast batched insert.
            if (flatEntities.length > 0) {
                await this._bulkWithFallback('Bulk insert',
                    async () => {
                        const manager = new insertManager(this._SQLEngine, this._isModelValid, this.__entities, unit.link, unit.undo);
                        const preparedModels = [];
                        for (const entity of flatEntities) {
                            preparedModels.push(await manager.prepareInsertModel(entity));
                        }

                        const results = await this._SQLEngine.bulkInsert(preparedModels);

                        // Set auto-increment IDs back on the original tracked entities
                        for (let i = 0; i < flatEntities.length; i++) {
                            const entity = flatEntities[i];
                            const result = results[i];

                            if (result && result.id) {
                                const primaryKey = tools.getPrimaryKeyObject(entity.__entity);
                                if (entity.__entity[primaryKey]?.auto === true) manager.takeGeneratedKey(entity, primaryKey, result.id);
                            }
                        }
                        await manager.readBackGenerated(flatEntities);
                    },
                    async () => {
                        // Fallback to individual inserts
                        for (const entity of flatEntities) {
                            const insert = new insertManager(this._SQLEngine, this._isModelValid, this.__entities, unit.link, unit.undo);
                            await insert.init(entity);
                        }
                    }
                );
            }
        }
    }

    /**
     * Process batch update operations
     *
     * @private
     * @param {Array<object>} entities - Entities to update
     * @param {object} unit - The save's unit of work (see _saveWithParents)
     */
    async _processBatchUpdates(entities, unit) {
        // Execute beforeSave hooks. One may give its row a new parent.
        let hooksRan = false;
        for (const entity of entities) {
            const hook = this._runHook('beforeSave', entity);
            if (hook) { hooksRan = true; await hook; }
        }
        if (hooksRan) {
            const parents = [];
            await joinNewParents(this, entities, (parent) => { parents.push(parent); unit.joined(parent); }, unit.rows.keys());
            if (parents.length > 0) await this._processBatchInserts(parents, unit);
        }

        // Each entity gets its own UPDATE (the engines' "bulk" update was a
        // per-row loop anyway) so that every statement can carry that row's
        // concurrency tokens and be checked for rows-affected individually —
        // EF's unit-of-work semantics: a concurrently modified/deleted row
        // affects 0 rows and raises ConcurrencyError, rolling the batch back.
        //
        // NOTE: the second argument to removePrimarykeyandVirtual must be
        // `__entity` (double underscore); `_entity` is undefined and would
        // strip nothing, leaving PK/virtual fields in the SET clause.
        const put = (row, column, value) => {
            const set = (given) => { if (tools.hasSlot(row, '_' + column)) tools.setSlot(row, '_' + column, given); else row[column] = given; };
            const before = this._backingValue(row, column);
            set(value);
            unit.undo.push(() => set(before));
        };
        const written = [];
        for (const currentModel of entities) {
            unit.sending(currentModel);
            const rowVersionColumn = this._rowVersionColumn(currentModel);
            // The ORM owns the rowVersion column (bumped atomically below). If the
            // app wrote to it, drop it from the SET so it is never assigned twice.
            if (rowVersionColumn && Array.isArray(currentModel.__dirtyFields)) {
                currentModel.__dirtyFields = currentModel.__dirtyFields.filter(f => f !== rowVersionColumn);
            }
            const fields = fieldsToWrite(currentModel);
            const cleanCurrentModel = tools.removePrimarykeyandVirtual(currentModel, currentModel.__entity);
            cleanCurrentModel.__dirtyFields = fields;
            const argu = this._SQLEngine._buildSQLEqualToParameterized(cleanCurrentModel);

            if (argu === -1) {
                console.warn('[Context] Entity marked for update but no changes detected');
                continue;
            }

            const primaryKey = tools.getPrimaryKeyObject(cleanCurrentModel.__entity);
            const sqlUpdate = {
                tableName: cleanCurrentModel.__entity.__name,
                arg: argu,
                primaryKey: primaryKey,
                primaryKeyValue: this._storedForm(currentModel.__entity, primaryKey, cleanCurrentModel[primaryKey]),
                // Optimistic concurrency: ORIGINAL token values into the WHERE,
                // and the rowVersion column bumped atomically in the SET.
                // (+ the remaining columns of a composite key — EF HasKey(a, b))
                concurrency: [...this._concurrencyClause(currentModel), ...this._compositeKeyClause(currentModel)],
                rowVersionColumn,
            };
            const result = await this._SQLEngine.update(sqlUpdate);
            this._assertAffected(result, currentModel, 'update');

            // Mirror the atomic `version = version + 1` onto the in-memory
            // entity so its value matches the row and the next save's WHERE
            // uses the new version.
            if (rowVersionColumn) put(currentModel, rowVersionColumn, Number(this._backingValue(currentModel, rowVersionColumn) || 0) + 1);
            written.push(currentModel);
        }
        // What the database works out from the new values.
        await new insertManager(this._SQLEngine, this._isModelValid, this.__entities, unit.link, unit.undo).readBackGenerated(written, put);

        // Execute afterSave hooks
        for (const entity of entities) {
            const hook = this._runHook('afterSave', entity);
            if (hook) await hook;
        }

        // Lifecycle state (modified -> clean, then detached) is transitioned
        // centrally in _reconcileFlushed after the transaction commits — not
        // here. Keeping it in one place, applied uniformly to inserts, updates
        // and deletes, is what prevents state-specific gaps (a delete never
        // becomes 'track', so a per-processor reset here would strand it).
    }

    /** Delete rows of one table with one statement. */
    async _deleteSet(rows) {
        const def = rows[0].__entity;
        const primaryKey = tools.getPrimaryKeyObject(def);
        const ids = rows.map(e => this._storedForm(e.__entity, primaryKey, e[primaryKey]));
        const eng = this._SQLEngine;
        const result = await eng.bulkDelete(def.__name, ids, primaryKey);
        const affected = typeof eng.affectedRows === 'function' ? eng.affectedRows(result) : ids.length;
        if (affected !== ids.length) {
            // Some rows were already gone: EF treats this as a
            // concurrency conflict (expected N, affected M).
            throw new ConcurrencyError(
                `Bulk delete of ${def.__name} expected to affect ${ids.length} row(s) but affected ${affected}. ` +
                `One or more rows were modified or deleted by another operation since they were loaded.`,
                rows, { entity: def.__name, expected: ids.length, affected, verb: 'delete' }
            );
        }
    }

    /**
     * Process batch delete operations
     *
     * @private
     * @param {Array<object>} entities - Entities to delete
     */
    async _processBatchDeletes(entities, unit) {
        // Execute beforeDelete hooks
        for (const entity of entities) {
            const hook = this._runHook('beforeDelete', entity);
            if (hook) await hook;
            unit.sending(entity);
        }

        if (entities.length === 1) {
            // Single delete - use existing deleteManager
            const deleteObject = new deleteManager(this._SQLEngine, this.__entities);
            await deleteObject.init(entities[0]);
        } else {
            // One DELETE for the rows of a table, WHERE key IN (…). Rows with a
            // concurrency token or a composite key need one each: it carries
            // the token, and one column cannot name the row. So does a row that
            // was never read or saved here: it need not be there.
            const deleted = new Set();
            const remove = (entity, done) => new deleteManager(this._SQLEngine, this.__entities, done).init(entity);   // asserts rows-affected
            let sets = [];
            const removeSets = async () => {
                const now = sets;
                sets = [];
                if (now.length === 0) return;
                await this._bulkWithFallback('Bulk delete', async () => {
                    for (const rows of now) await this._deleteSet(rows);
                }, async () => {
                    const done = new Set(deleted);
                    for (const entity of now.flat()) await remove(entity, done);
                });
                for (const entity of now.flat()) deleted.add(entity);
            };
            for (const wave of deleteWaves(this, entities)) {
                const byTable = new Map();
                for (const entity of wave) {
                    if (this._concurrencyTokenColumns(entity).length > 0 || tools.isCompositeKey(entity.__entity) || this.__isNeverSaved(entity)) {
                        await removeSets();
                        await remove(entity, deleted);
                        continue;
                    }
                    const table = `${entity.__entity.__name}::${tools.getPrimaryKeyObject(entity.__entity)}`;
                    if (!byTable.has(table)) byTable.set(table, []);
                    byTable.get(table).push(entity);
                }
                sets.push(...byTable.values());
            }
            await removeSets();
        }

        // Execute afterDelete hooks
        for (const entity of entities) {
            const hook = this._runHook('afterDelete', entity);
            if (hook) await hook;
        }
    }

    /**
     * Save all tracked entity changes to the database
     *
     * Executes INSERT, UPDATE, and DELETE operations for all tracked entities.
     * Uses transactions for SQLite. Automatically invalidates query cache for affected tables.
     *
     * @returns {boolean} True if changes were saved successfully
     * @throws {Error} If database operations fail
     *
     * @example
     * const user = db.User.new();
     * user.name = 'Alice';
     * db.saveChanges();
     */
    async saveChanges() {
        // Concurrent saveChanges() calls on a shared context are serialized.
        // The engines hold ONE open transaction (`_txn`) and the
        // tracked-entity list is shared context state, so two overlapping
        // calls used to ride the same BEGIN..COMMIT: whichever finished first
        // committed (or rolled back) BOTH callers' writes, and the other
        // caller's remaining statements fell through to autocommit on random
        // pooled connections. Under load that shows up as "the row I saved
        // (and whose id my child rows reference) is gone" — an aborted
        // sibling transaction took it down. Queuing removes the interleaving
        // while keeping each batch atomic.
        // The queue must live on whatever object owns the transaction client,
        // NOT on the context instance. MySQL/Postgres context instances built
        // from the same pooled connection all reuse ONE engine object
        // (`this._SQLEngine = cached.engine`) with a single `_txn`, so a
        // per-instance queue lets two DIFFERENT instances still ride the same
        // BEGIN..COMMIT — the exact cross-instance data loss 1.5.4 only fixed
        // for a single instance. Chaining on the engine serializes every save
        // that shares a connection. (SQLite opens its own engine per instance,
        // so its per-engine queue is naturally per-instance — correct, since
        // those connections are independent.)
        //
        // The queue is chained SYNCHRONOUSLY (no await before this point): an
        // await here would defer the assignment to a microtask, so concurrent
        // callers would all read the queue before any of them wrote it and run
        // in parallel. Only a context that is still connecting waits first: the
        // queue is on the engine, which other contexts may be using already.
        //
        // Inside a transaction the save does not queue: it is part of it, under a
        // SAVEPOINT. Whose transaction it is depends on the calling code: another
        // caller of this same context, outside transaction(fn), waits for it and
        // then has a transaction of its own (see _unitOfWork, _ownTransaction).
        //
        // Retry policy (EF EnableRetryOnFailure) wraps the whole unit of work:
        // a failed attempt rolled back and left entities dirty, so re-running
        // the flush is safe.
        if (!this._SQLEngine && this.__closed && this.__dirtyEntities.size === 0) {
            // A closed context let go of its rows: there is nothing to write, which is no error.
            this._warnForeignDirty('saveChanges()');
            return true;
        }
        if (this._isInsideOwnSave()) {
            throw new Error("masterrecord: saveChanges() from a hook or a 'savingChanges' or 'writing' handler of a save of the same context: its rows are being written. Change the rows, which this save then writes, or write others with insert() or executeUpdate().");
        }
        if (!this._SQLEngine) await this._ensureReady();
        return this._unitOfWork(() => this._execWithRetry(() => this._saveChangesExclusive()));
    }

    /**
     * Async mutex on the engine (the object that owns the transaction client):
     * serializes units of work that share a connection. Replaces the old
     * promise-chain queue with an explicit acquire/release so a user
     * transaction can HOLD the lock across multiple awaits (begin ... commit).
     */
    _withEngineLock(fn) {
        let inside = _insideSaves.getStore();
        while (inside && !(inside.open && inside.engine === this._SQLEngine)) inside = inside.parent;
        const lockHost = inside || this._SQLEngine || this;
        const prev = lockHost.__saveQueue || Promise.resolve();
        let release;
        const held = new Promise(resolve => { release = resolve; });
        // The queue never rejects: one failed unit of work must not poison the
        // ones after it. Callers still see their own rejection via `run`.
        lockHost.__saveQueue = prev.then(() => held, () => held);
        const run = prev.then(
            async () => { try { return await fn(); } finally { release(); } },
            async () => { try { return await fn(); } finally { release(); } }
        );
        return run;
    }

    /**
     * Run one unit of work on this context's connection: inside the transaction
     * the running code is in, whichever context opened it, and otherwise after
     * the units of work queued before it.
     */
    _unitOfWork(fn) {
        const scope = this._surroundingTransaction();
        return scope ? this._joinScope(scope, () => this._asItself(fn)) : this._withEngineLock(fn);
    }

    /**
     * The transaction open on this context, when the running code is in it.
     * What is called from fn is in transaction(fn), and nothing else: another
     * caller that shares the context is not. beginTransaction() has no function
     * to follow, so all that is done with the context until commit() or
     * rollback() is in that one.
     */
    _ownTransaction() {
        const tx = this.__userTx;
        return tx && tx.scope.open && (!tx.followed || isInScope(tx.scope)) ? tx : null;
    }

    /**
     * The innermost open transaction on this context's connection that the
     * running code is in, whichever context opened it; null when none.
     * Follows the async call chain, so a transaction another request has open
     * on the same connection is never found (that one is waited for).
     */
    _surroundingTransaction() {
        const own = this._ownTransaction();
        let found = null, at = _transactionScopes.getStore();
        for (; at && !(own && at === own.scope); at = at.parent) {
            if (!found && at.open && at.engine === this._SQLEngine) found = at;
        }
        if (!own) return found;
        // `at` is set when the running code is known to be inside the context's own transaction.
        let scope = (at && found) || own.scope;
        // Another context's beginTransaction() in it keeps the queue until its commit(): go inside.
        while (scope.loose) scope = scope.loose;
        return scope;
    }

    /**
     * Run `fn` inside an open transaction. Joined work runs one at a time
     * (savepoints nest, so two at once would release each other's), and the
     * transaction waits for it before it ends. `fn` gets a scope of its own, so
     * work it starts does not queue behind it. Nothing to wait for: it starts at
     * once, and takes no turn more than `fn` itself.
     */
    _joinScope(scope, fn) {
        const inner = newScope(scope.engine, scope.isolation, isInScope(scope) ? _transactionScopes.getStore() : scope);
        let over;
        inner.done = new Promise(resolve => { over = resolve; });
        const start = () => _transactionScopes.run(inner, fn);
        const run = scope.pending.size ? scope.queue.then(start) : start();
        scope.queue = inner.done;
        scope.pending.add(inner.done);
        const end = () => {
            if (inner.pending.size) return Promise.all(inner.pending).then(end);
            inner.open = false;
            scope.pending.delete(inner.done);
            over();
        };
        run.then(end, end);
        return run;
    }

    /** Let the work that joined a scope finish, then take no more. Work this is called from ends after it, so that is not waited for. */
    async _closeScope(scope) {
        const around = new Set();
        for (let at = _transactionScopes.getStore(); at; at = at.parent) around.add(at.done);
        for (;;) {
            const joined = [...scope.pending].filter(done => !around.has(done));
            if (!joined.length) break;
            await Promise.all(joined);
        }
        scope.open = false;
    }

    /** A savepoint name no other context on this connection is using. */
    _nextSavepoint(prefix) {
        const host = this._SQLEngine || this;
        host.__savepointSeq = (host.__savepointSeq || 0) + 1;
        return `${prefix}_${host.__savepointSeq}`;
    }

    // ---- Explicit transactions (EF Core: Database.BeginTransaction / savepoints) ----

    /**
     * Begin a user-controlled transaction spanning multiple saveChanges() and
     * raw queries. Holds the engine lock until commit()/rollback() so no other
     * unit of work on the shared connection can interleave. saveChanges()
     * calls made while the transaction is open run inside it (each protected
     * by a SAVEPOINT, like EF) and do NOT commit by themselves. That goes for
     * every caller of this context: when several share it, use transaction(fn).
     *
     * @example
     * await db.beginTransaction();
     * try {
     *   db.User.add(u); await db.saveChanges();
     *   db.Audit.add(a); await db.saveChanges();
     *   await db.commit();
     * } catch (e) { await db.rollback(); throw e; }
     */
    beginTransaction(options) {
        return this._begin(options, { followed: false });
    }

    /**
     * Open `tx`, for beginTransaction() and transaction(fn) (`followed`: what is
     * called from fn is in it, and nothing else).
     */
    async _begin(options, tx) {
        const txOptions = this._transactionOptions(options);
        if (this._ownTransaction()) {
            throw new Error('masterrecord: a transaction is already open on this context (nested transactions are not supported — use createSavepoint()).');
        }
        // Only await readiness if the engine isn't up yet; otherwise acquire the
        // lock SYNCHRONOUSLY below so a save issued right after this call (but
        // before the transaction began) cannot slip in ahead of it.
        if (!this._SQLEngine) await this._ensureReady();
        const eng = this._SQLEngine;
        // Inside another context's transaction on the same connection: join it. A
        // connection has one transaction, so this one is a savepoint in it: commit()
        // releases it, rollback() undoes back to it, and the rows become permanent
        // when the surrounding transaction commits.
        const outer = this._surroundingTransaction();
        if (outer && txOptions.isolation && !this.isSQLite && txOptions.isolation !== outer.isolation) {
            throw new Error(`masterrecord: cannot begin a '${txOptions.isolation}' transaction inside another context's transaction on the same connection — its isolation is set when it begins. Pass { isolation: '${txOptions.isolation}' } to the surrounding transaction.`);
        }
        if (outer && txOptions.readOnly) {
            throw new Error('masterrecord: cannot begin a read-only transaction inside another transaction on the same connection — whether it writes is set when it begins. Pass { readOnly: true } to the surrounding transaction.');
        }
        tx.outer = outer;
        tx.scope = newScope(eng, outer ? outer.isolation : txOptions.isolation, _transactionScopes.getStore() || null);
        if (tx.followed) {
            // From now on, what other callers make pending is theirs (see __enqueue).
            tx.scope.others = new Set();
            (eng.__followedScopes ||= new Set()).add(tx.scope);
        }
        // Acquire the lock and keep it until commit/rollback.
        const holding = new Promise(resolve => { tx.releaseLock = resolve; });
        await new Promise(acquired => {
            const hold = () => { acquired(); return holding; };
            (outer ? this._joinScope(outer, hold) : this._withEngineLock(hold)).catch(() => {});
        });
        try {
            if (outer) {
                tx.savepoint = this._nextSavepoint('mr_tx');
                await eng.savepoint(tx.savepoint);
            } else {
                await eng.startTransaction(txOptions);
                if (eng._txn) eng._txn.followed = tx.followed;
            }
        } catch (e) {
            this._release(tx);
            throw e;
        }
        if (outer && !tx.followed) outer.loose = tx.scope;
        this.__userTx = tx;
        return this;
    }

    /** `tx` is over: the next unit of work may begin. Code it started and that runs on writes any row again. */
    _release(tx) {
        if (tx.followed) tx.scope.engine.__followedScopes.delete(tx.scope);
        tx.scope.others = null;
        tx.releaseLock();
    }

    /**
     * Check and normalize the options of beginTransaction()/transaction(fn, options).
     * Unknown keys and values throw before anything starts.
     *
     *   isolation: 'read committed' | 'repeatable read' | 'serializable'
     *     PostgreSQL: BEGIN ISOLATION LEVEL <level>.
     *     MySQL:      SET TRANSACTION ISOLATION LEVEL <level> on the transaction's
     *                 connection, then START TRANSACTION (this transaction only).
     *     SQLite:     accepted; a SQLite transaction is always serializable, which
     *                 meets each level.
     *   readOnly: true (1.62.0)
     *     A write in it is refused by the database: BEGIN READ ONLY, START
     *     TRANSACTION READ ONLY, and PRAGMA query_only on SQLite.
     *   lock: 'write' (1.62.0)
     *     For a transaction that reads and then writes, on every engine. SQLite
     *     takes the one write lock it has now (BEGIN IMMEDIATE), so another writer
     *     waits at the begin and never fails halfway. PostgreSQL and MySQL lock
     *     rows: read them with forUpdate().
     *   lock: 'deferred' | 'immediate' | 'exclusive'   (SQLite only)
     *     BEGIN DEFERRED (the default: the write lock is taken at the first write),
     *     BEGIN IMMEDIATE (as 'write'), BEGIN EXCLUSIVE. They name what only SQLite
     *     has, so they throw on the others.
     * @returns {{ isolation?: string, readOnly?: boolean, lock?: string }}
     */
    _transactionOptions(options) {
        if (options === undefined || options === null) return {};
        if (typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('masterrecord: transaction options must be an object, e.g. { isolation: \'repeatable read\' }.');
        }
        const out = {};
        let writes = false;
        for (const key of Object.keys(options)) {
            const value = options[key];
            if (value === undefined) continue;
            if (key === 'isolation') {
                const level = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s_-]+/g, ' ') : value;
                if (!['read committed', 'repeatable read', 'serializable'].includes(level)) {
                    throw new Error(`masterrecord: unknown transaction isolation ${JSON.stringify(value)} — use 'read committed', 'repeatable read' or 'serializable'.`);
                }
                out.isolation = level;
            } else if (key === 'lock') {
                const lock = typeof value === 'string' ? value.trim().toLowerCase() : value;
                if (!['write', 'deferred', 'immediate', 'exclusive'].includes(lock)) {
                    throw new Error(`masterrecord: unknown transaction lock ${JSON.stringify(value)} — use 'write', or 'deferred', 'immediate' or 'exclusive' (SQLite).`);
                }
                if (!this.isSQLite && lock !== 'write') {
                    throw new Error(`masterrecord: transaction lock '${lock}' is SQLite only — ${this.isPostgres ? 'PostgreSQL' : 'MySQL'} locks rows as statements write them; use { lock: 'write' } with forUpdate(), { isolation: 'serializable' } or a compare-and-set update instead.`);
                }
                if (this.isSQLite) out.lock = lock === 'write' ? 'immediate' : lock;
                writes = lock === 'write' && lock;
            } else if (key === 'readOnly') {
                if (typeof value !== 'boolean') throw new Error(`masterrecord: transaction option readOnly is true or false, got ${JSON.stringify(value)}.`);
                out.readOnly = value;
            } else {
                throw new Error(`masterrecord: unknown transaction option '${key}' — use isolation, readOnly or lock.`);
            }
        }
        if (out.readOnly && (writes || (out.lock && out.lock !== 'deferred'))) throw new Error("masterrecord: a transaction with { readOnly: true } writes nothing, so it takes no { lock }.");
        return out;
    }

    /** Commit the transaction opened by beginTransaction(). */
    commit() { return this._end('commit', this._ownTransaction()); }

    /** Roll back the transaction opened by beginTransaction(). */
    rollback() { return this._end('rollback', this._ownTransaction()); }

    /** Commit or roll back `tx`, after the work that is still running in it. */
    async _end(how, tx) {
        if (!tx || tx.ending) throw new Error(`masterrecord: ${how}() called with no open transaction.`);
        tx.ending = true;
        if (tx.scope.pending.size) await this._closeScope(tx.scope);
        tx.scope.open = false;
        if (tx.outer) tx.outer.loose = null;
        const eng = tx.scope.engine;      // the context may be closed by now
        const changed = tx.savepoint ? null : eng.__changedInTransaction;
        if (changed) eng.__changedInTransaction = null;
        try {
            if (how === 'commit') await (tx.savepoint ? eng.releaseSavepoint(tx.savepoint) : eng.endTransaction());
            else await (tx.savepoint ? eng.rollbackToSavepoint(tx.savepoint) : eng.errorTransaction());
            if (changed) for (const [cache, tables] of changed) for (const table of tables) cache.invalidateTable(table);
        } finally {
            this.__userTx = null;
            this._release(tx);
        }
        return this;
    }

    /** Aliases matching common ORM naming. */
    commitTransaction() { return this.commit(); }
    rollbackTransaction() { return this.rollback(); }

    /**
     * True while a user transaction (beginTransaction/transaction(fn)) is open on
     * THIS context and the running code is in it: false for another caller that
     * shares the context, whose own transaction() waits its turn (1.54.0).
     */
    get inTransaction() { return !!this._ownTransaction(); }

    /**
     * True while a statement of this context, sent now, would run in an open
     * transaction, whoever opened it (1.43.0): its own, or another context's
     * transaction(fn) or save that this code was called from. False beside a
     * transaction of another request (1.49.0). SQLite contexts of one class
     * share one connection, so there it is true whenever that connection has a
     * transaction open. False before the context has connected.
     */
    get connectionInTransaction() {
        const eng = this._SQLEngine;
        if (!eng) return false;
        return eng._txn ? this._isInside(eng._txn) : eng.inTransaction();
    }

    /**
     * Tests: make the next matching statement on this context's connection fail
     * (1.43.0), without replacing internals. See faults.js for the options:
     *   ctx.injectFault({ op: 'addColumn', table: 'T', when: 'after', error: { message, code } })
     *   ctx.injectFault({ op: 'write', times: Infinity, error: 'must not write' })
     * Returns { hits, remaining, remove() }. ctx.clearFaults() removes them all.
     */
    injectFault(spec) {
        const fault = normalizeFault(spec);
        if (this._SQLEngine) return addFault(this._SQLEngine, fault);
        // Not connected yet: attach when the engine is up (see _ensureReady).
        let handle = null;
        let removed = false;
        (this.__pendingFaults ||= []).push({ attach: (eng) => { if (!removed) handle = addFault(eng, fault); } });
        return {
            get hits() { return fault.hits; },
            get remaining() { return fault.remaining; },
            remove: () => { removed = true; if (handle) handle.remove(); },
        };
    }

    /** Remove every fault injected on this context's connection. */
    clearFaults() {
        this.__pendingFaults = [];
        clearFaults(this._SQLEngine);
    }

    /**
     * Run `fn(ctx)` inside a transaction: begin, run, commit — or roll back if
     * `fn` throws (the error is rethrown). The recommended form. `options`
     * takes { isolation, lock } (see _transactionOptions):
     *
     *   await db.transaction(async () => { ... }, { isolation: 'repeatable read' });
     *   await fileDb.transaction(async () => { ... }, { lock: 'immediate' });   // SQLite
     *
     * Other contexts on the same connection join it: what `fn` does through
     * them (saves, insert, executeUpdate, their own transaction()) is part of
     * this transaction and is undone with it. Only code called from `fn`
     * joins; another request using the connection waits for this to end, also
     * when it uses this same context (1.54.0), and keeps the rows it adds.
     *
     * @example
     * await db.transaction(async (tx) => {
     *   tx.Account.add(a); await tx.saveChanges();
     *   await tx.execute('UPDATE ...');
     * });
     */
    async transaction(fn, options) {
        if (typeof fn !== 'function') throw new TypeError('masterrecord: transaction(fn) expects a function.');
        const tx = { followed: true };
        await this._begin(options, tx);
        try {
            let result;
            try { result = await runAs(this._SQLEngine._txn, true, () => _transactionScopes.run(tx.scope, () => fn(this))); } finally { await this._closeScope(tx.scope); }
            await this._end('commit', tx);
            return result;
        } catch (error) {
            if (!tx.ending) { try { await this._end('rollback', tx); } catch (_) { /* keep original error */ } }
            throw error;
        }
    }

    /** `fn` in a transaction of its own, or in a savepoint of the one already open here: what it did is undone if it throws. */
    async _allOrNothing(fn) {
        if (!this._ownTransaction()) return this.transaction(fn);
        const name = `all_or_nothing_${this.__savepoints = (this.__savepoints || 0) + 1}`;
        await this.createSavepoint(name);
        try {
            const result = await fn(this);
            await this.releaseSavepoint(name);
            return result;
        } catch (error) {
            try { await this.rollbackToSavepoint(name); } catch (_) { /* keep original error */ }
            throw error;
        }
    }

    /** Create a named savepoint inside the open transaction (EF CreateSavepoint). */
    async createSavepoint(name) {
        const sp = this._savepointName(name);   // validate first (fail fast)
        if (!this._ownTransaction()) throw new Error('masterrecord: createSavepoint() requires an open transaction.');
        await this._SQLEngine.savepoint(sp);
        return this;
    }

    /** Roll back to a named savepoint, keeping the transaction open (EF RollbackToSavepoint). */
    async rollbackToSavepoint(name) {
        const sp = this._savepointName(name);
        if (!this._ownTransaction()) throw new Error('masterrecord: rollbackToSavepoint() requires an open transaction.');
        await this._SQLEngine.rollbackToSavepoint(sp);
        return this;
    }

    /** Release a named savepoint (EF ReleaseSavepoint). */
    async releaseSavepoint(name) {
        const sp = this._savepointName(name);
        if (!this._ownTransaction()) throw new Error('masterrecord: releaseSavepoint() requires an open transaction.');
        await this._SQLEngine.releaseSavepoint(sp);
        return this;
    }

    /** Savepoint names are identifiers, never user input in SQL: validate strictly. */
    _savepointName(name) {
        if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) {
            throw new Error(`masterrecord: invalid savepoint name ${JSON.stringify(name)} (letters, digits, underscore; must not start with a digit).`);
        }
        return `mr_usp_${name}`;
    }

    async _saveChangesExclusive() {
        const joined = [];
        try {
            return await this._saveWithParents(joined);
        } catch (error) {
            // Nobody added these parents: only a row that still points at one brings it along again.
            this.__untrack(joined);
            throw error;
        }
    }

    /** @param {Array<object>} joined - Filled with the new parents the save brings along */
    async _saveWithParents(joined) {
        await this._ensureReady();

        // Loud guard against silent data loss across DIFFERENT context instances.
        this._warnForeignDirty('saveChanges()');

        // A save commits ONLY its own CHANGE SET — the entities that are dirty
        // (insert/modified/delete) right now — and must NEVER snapshot, process,
        // or untrack the rest of the tracked list. This is the unit-of-work
        // model real ORMs use, and it is essential on a shared/singleton context
        // serving concurrent requests:
        //   1. Read-only queries auto-track their results, so a handler that just
        //      `.toList()`s a table leaves thousands of clean entities tracked.
        //      Sweeping the whole list would do O(N) work over unrelated rows on
        //      every save.
        //   2. If a save untracked the whole list, one caller's save — even an
        //      EMPTY one with nothing dirty — would drop another in-flight
        //      caller's freshly loaded/mutated entity from tracking, and that
        //      caller's own saveChanges() would then find nothing to write and
        //      silently lose the UPDATE (returning true). Committing only the
        //      change set makes an empty save a true no-op that never touches
        //      another unit of work's entities.
        // Read ONLY the dirty index — the change set is O(changes), never
        // O(total tracked). A read-heavy context can track tens of thousands of
        // clean rows; none of them are scanned here. (Self-heals if a clean
        // entity ever lingers in the index.)
        //
        // In a transaction(fn), what other callers of this context made pending
        // since is not ours to write: a rollback would take it along, and they
        // save it themselves when it is their turn.
        const others = [];
        for (let at = _transactionScopes.getStore(); at; at = at.parent) if (at.others && at.engine === this._SQLEngine) others.push(at.others);
        const isTheirs = (e) => others.some(rows => rows.has(e));
        const theirs = new Set(others.flatMap(rows => [...rows]));

        // EF DetectChanges for owned/complex (JSON) properties: nested mutations
        // don't go through a column setter, so compare serialized values first.
        this._detectOwnedChanges(isTheirs);

        const collectChangeSet = () => {
            const cs = [];
            for (const e of this.__dirtyEntities) {
                if (e && this.__hasNothingToDelete(e)) this.__untrack([e]);
                else if (e && e.__state && e.__state !== 'track') { if (!isTheirs(e)) cs.push(e); }
                else this.__dirtyEntities.delete(e);
            }
            return cs;
        };
        let changeSet = collectChangeSet();

        if (changeSet.length === 0) {
            // Nothing dirty — O(1) no-op; do NOT touch the tracked set.
            return true;
        }

        // A new or changed row may point at a new parent nobody added (`child.Parent =
        // new Parent()`): it is saved too, as if it had been added.
        // One that another caller added stays pending when this save fails.
        const join = (parent) => { if (!theirs.has(parent)) joined.push(parent); };
        const joinParents = async () => {
            let more = false;
            await joinNewParents(this, changeSet, (parent) => { more = true; join(parent); });
            if (more) changeSet = collectChangeSet();
        };
        await joinParents();

        // EF SavingChanges: handlers run BEFORE the flush and may mutate entities
        // (audit columns), mark more entities dirty, or convert a delete into a
        // soft-delete update. Re-collect the change set afterwards so those
        // changes are included in this save.
        if (this._hasListeners('savingChanges')) {
            await this._emitInside('savingChanges', { context: this, entries: this._entriesOf(changeSet) }, true);
            changeSet = collectChangeSet();
            if (changeSet.length === 0) return true;
            await joinParents();
        }
        if (this._hasListeners('writing')) await this._emitInside('writing', { kind: 'saveChanges', tables: [...new Set(changeSet.map(e => e.__entity.__name))] }, true);

        // Snapshot the committed unit of work: for each entity in the change set,
        // capture the exact pending change we are about to flush — its mutation
        // GENERATION (version) and whether it was a delete. All post-commit
        // lifecycle transitions are driven from this snapshot in ONE place
        // (_reconcileFlushed), by ONE uniform rule, rather than being scattered
        // across the per-state batch processors — which is how a delete (never
        // reset to 'track') used to be stranded forever.
        const affectedTables = new Set();
        const deletedFrom = new Set();
        const unit = {
            /** Row -> the change this save writes. */
            rows: new Map(),
            capture: (e) => {
                unit.rows.set(e, { generation: e.__version || 0, wasDelete: e.__state === 'delete' });
                if (e.__name) affectedTables.add(e.__name);
            },
            /** A parent that a beforeSave hook brought along joins the unit of work. */
            joined: (e) => { join(e); changeSet.push(e); unit.capture(e); },
            /** The row is about to be written: what its hooks changed is part of this save. */
            sending: (e) => { const row = unit.rows.get(e); if (row) row.generation = e.__version || 0; },
            /** Saved rows that a new row carries (`parent.Kids = [savedChild]`): they are updated in this save. */
            linked: [],
            /** What takes the generated keys and the new versions off the rows again when the save fails. */
            undo: [],
            link: (e) => {
                unit.linked.push(e);
                if (!unit.rows.has(e)) { changeSet.push(e); unit.capture(e); }
            },
        };
        changeSet.forEach(unit.capture);

        try {
            // Atomicity: wrap the change set in a single transaction so a partial
            // failure rolls it back.
            if (this.isSQLite || this.isMySQL || this.isPostgres) {
                if (this._surroundingTransaction()) {
                    // Inside a user transaction (beginTransaction/transaction(fn), ours or the one we joined):
                    // do NOT begin/commit our own. Protect this flush with a
                    // SAVEPOINT so a failure rolls back only this save and
                    // leaves the outer transaction usable (EF semantics).
                    const sp = this._nextSavepoint('mr_save');
                    await this._SQLEngine.savepoint(sp);
                    try {
                        await this._processTrackedEntities(changeSet, unit);
                        this.__clearErrorHandler();
                        await this._SQLEngine.releaseSavepoint(sp);
                    } catch (error) {
                        try { await this._SQLEngine.rollbackToSavepoint(sp); } catch (_) { /* outer tx may be aborted */ }
                        throw error;
                    }
                } else {
                    await this._inOwnTransaction(async () => {
                        await this._processTrackedEntities(changeSet, unit);
                        this.__clearErrorHandler();
                    }, this);
                }
            }

            for (const tableName of affectedTables) {
                this._tableChanged(tableName);
            }
            for (const [entity, { wasDelete }] of unit.rows) if (wasDelete) this._rowsDeleted(entity.__name, deletedFrom);

            this._reconcileFlushed(unit.rows);
            if (this._hasListeners('savedChanges')) {
                await this._emitInside('savedChanges', { context: this, entries: this._entriesOf(changeSet) });
            }
            return true;
        } catch (error) {
            this.__clearErrorHandler();
            for (const takeBack of unit.undo.reverse()) takeBack();
            // The transaction rolled back, so nothing was committed. Leave the
            // change set tracked and dirty so a retry can persist it — never
            // silently drop a pending write (the caller sees the rejection).
            console.error('[Context] Failed to save changes:', error);
            if (this._hasListeners('saveChangesFailed')) {
                try { await this._emitInside('saveChangesFailed', { context: this, entries: this._entriesOf(changeSet), error }); }
                catch (e) { console.error("[Context] 'saveChangesFailed' listener threw:", e); }
            }
            throw error;
        }
    }

    /**
     * Post-commit reconciliation for a flushed unit of work — the SINGLE place
     * that transitions entity lifecycle state after a successful save. Driven by
     * the generation snapshot captured at flush time, with one uniform rule for
     * inserts, updates and deletes (no per-state special cases — that asymmetry
     * is what stranded deletes as replaying "zombies").
     *
     * For each committed entity:
     *   - Inserted: its values are compared with what the INSERT sent (see
     *     Entity/sentValues.js). What differs was changed since then and is
     *     pending, as an UPDATE of those columns.
     *   - Deleted while it was written: the delete is pending.
     *   - Re-mutated in flight (generation changed): a NEW change arrived during
     *     the async write. Leave the entity in its current pending state so the
     *     next saveChanges() persists it — never reset it, or that change is lost.
     *   - Otherwise it was fully persisted with no newer change:
     *       * insert / modified -> reset to the clean 'track' state, then detach
     *         from the unit of work (remove from tracking).
     *       * delete            -> detach from the unit of work (the row is gone;
     *         it never becomes 'track', so it is released on the delete branch).
     *
     * @param {Map<object, {generation:number, wasDelete:boolean}>} rows
     */
    _reconcileFlushed(rows) {
        const detach = [];
        for (const [entity, { generation, wasDelete }] of rows) {
            this.__neverSaved.delete(entity);
            forgetParents(entity);
            const edits = editsSinceSent(entity);
            forgetSent(entity);
            if (entity.__state === 'delete' && !wasDelete) {
                this.__markDirty(entity);
                continue;
            }
            if (edits && edits.length > 0) {
                tools.note(entity, { __state: 'modified', __dirtyFields: edits.map(e => e.field) });
                this._refreshOriginalValues(entity);
                for (const { field, column, value } of edits) entity.__originalValues[column] = this._originalForm(entity.__entity, field, value);
                this.__markDirty(entity);
                continue;
            }
            if (!edits && (entity.__version || 0) !== generation) continue;     // changed while its UPDATE ran: still pending
            if (!wasDelete) {
                tools.note(entity, { __state: 'track', __dirtyFields: [] });
                // What was just written IS the database state now: refresh the
                // original-value snapshot (EF does the same after SaveChanges),
                // so the next concurrency check compares against these values.
                this._refreshOriginalValues(entity);
            }
            detach.push(entity);
        }
        this.__untrack(detach);
        for (const entity of detach) if (entity.__state === 'track') this._watchOwned(entity);
    }

    /**
     * A change inside an owned value (`row.address.city = 'Paris'`) calls no setter that would track the row again. So a
     * row that was saved is compared before each save for as long as the app holds it or such a value of it, and no longer.
     */
    _watchOwned(entity) {
        const owned = ownedFields(entity.__entity).map(field => tools.dataValue(entity, field)).filter(value => value !== null && typeof value === 'object');
        if (owned.length === 0) return;
        for (const value of owned) this.__holderOfOwned.set(value, entity);
        const ref = new WeakRef(entity);
        this.__watched.set(entity, ref);
        this.__savedWithOwned.add(ref);
    }

    // ---- Optimistic concurrency helpers (EF Core concurrency tokens) ---------

    /** Column names on `entity` flagged as concurrency tokens (incl. rowVersion). */
    _concurrencyTokenColumns(entity) {
        const def = entity && entity.__entity;
        if (!def) return [];
        const cols = [];
        for (const key of Object.keys(def)) {
            const f = def[key];
            if (f && typeof f === 'object' && f.concurrencyToken === true && !f.__relationship) {
                cols.push(f.relationshipType === 'belongsTo' && f.foreignKey ? f.foreignKey : (f.name || key));
            }
        }
        return cols;
    }

    /** The single ORM-managed rowVersion column on `entity`, or null. */
    _rowVersionColumn(entity) {
        const def = entity && entity.__entity;
        if (!def) return null;
        for (const key of Object.keys(def)) {
            const f = def[key];
            if (f && typeof f === 'object' && f.rowVersion === true) return f.name || key;
        }
        return null;
    }

    /**
     * The concurrency WHERE additions for `entity`: each token column paired
     * with its ORIGINAL (as-loaded / as-last-saved) value. For a concurrency
     * token the application changed, the ORIGINAL still goes in the WHERE and
     * the new value in the SET — exactly EF's semantics.
     */
    _concurrencyClause(entity) {
        const cols = this._concurrencyTokenColumns(entity);
        if (cols.length === 0) return [];
        const originals = entity.__originalValues || {};
        return cols.map(column => ({
            column,
            value: Object.prototype.hasOwnProperty.call(originals, column)
                ? originals[column]
                : this._storedForm(entity.__entity, column, this._backingValue(entity, column)),
        }));
    }

    /**
     * A value of a tracked row as its column holds it, to find the row by. The
     * row keeps what was assigned to it: a Date, the number 5 in a column of
     * text, or the value a transformer takes.
     */
    _storedForm(def, column, value) {
        if (value === null || value === undefined) return value;
        const field = def[column] ? column : relationOfColumn(def, column)?.field;
        return field ? storedValue(value, def[field], def.__name, field, this.isPostgres) : value;
    }

    /** What `__originalValues` keeps of a value that was just written: of a concurrency token the stored form, as a read gives it, of an owned value its text. */
    _originalForm(def, field, value) {
        if (def[field].owned && value !== null && typeof value === 'object') return JSON.stringify(value);
        return def[field].concurrencyToken === true ? this._storedForm(def, field, value) : value;
    }

    /** Raw stored (DB-side) value of a column on a tracked entity. */
    /**
     * EF DetectChanges for owned / complex properties (`db.owned(Class)`, JSON
     * columns): a nested mutation (`user.address.city = 'Paris'`) never touches
     * the column accessor, so before each save the serialized current value is
     * compared with the loaded one and the field is marked modified when it
     * differs. Pending inserts write everything anyway and are skipped.
     */
    _detectOwnedChanges(isTheirs = () => false) {
        const asJson = (v) => (v === undefined || v === null) ? null : (typeof v === 'string' ? v : JSON.stringify(v));
        const compare = (e) => {
            if (!e || !e.__entity || e.__noTracking || e.__state === 'insert' || e.__state === 'delete' || isTheirs(e)) return;
            for (const k of ownedFields(e.__entity)) {
                if (Array.isArray(e.__dirtyFields) && e.__dirtyFields.includes(k)) continue;
                const originals = e.__originalValues;
                if (!originals || !(k in originals)) continue;
                const cur = tools.dataValue(e, k);
                if (asJson(cur) !== asJson(originals[k])) e[k] = cur;   // tracked setter → dirty + enqueued
            }
        };
        for (const e of this.__trackedEntitiesMap.values()) compare(e);
        for (const ref of [...this.__savedWithOwned]) {
            const e = ref.deref();
            if (!e) this.__savedWithOwned.delete(ref);
            else if (e.__context === this && !this.__trackedEntitiesMap.has(e.__ID)) compare(e);
        }
    }

    /**
     * Composite keys (EF HasKey(a, b)): the first key column is addressed as the
     * primary key; the remaining key columns are added to the UPDATE/DELETE
     * WHERE exactly like concurrency tokens ({ column, value }).
     */
    _compositeKeyClause(entity) {
        const def = entity && entity.__entity;
        const keys = tools.primaryKeys(def);
        if (keys.length < 2) return [];
        return keys.slice(1).map(k => {
            const f = def[k];
            const column = (f.relationshipType === 'belongsTo' && f.foreignKey) ? f.foreignKey : (f.name || k);
            return { column, value: this._storedForm(def, k, tools.dataValue(entity, k)) };
        });
    }

    _backingValue(entity, column) {
        if (tools.hasSlot(entity, '_' + column)) return tools.getSlot(entity, '_' + column);
        const v = entity[column];
        return typeof v === 'function' ? undefined : v;
    }

    /** Re-snapshot original values from the entity's current stored values. */
    _refreshOriginalValues(entity) {
        const def = entity && entity.__entity;
        if (!def) return;
        const originals = {};
        for (const key of Object.keys(def)) {
            const f = def[key];
            if (!f || typeof f !== 'object') continue;
            if (f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough') continue;
            const column = (f.relationshipType === 'belongsTo' && f.foreignKey) ? f.foreignKey : (f.name || key);
            originals[column] = this._originalForm(def, key, this._backingValue(entity, column));
        }
        Object.defineProperty(entity, '__originalValues', {
            value: originals, enumerable: false, writable: true, configurable: true,
        });
    }

    /**
     * Rows-affected guard shared by UPDATE and DELETE: EF throws
     * DbUpdateConcurrencyException whenever a statement expected to affect one
     * row affected zero — the row was concurrently modified (token mismatch) or
     * deleted. The enclosing transaction is rolled back by saveChanges().
     */
    _assertAffected(result, entity, verb) {
        const eng = this._SQLEngine;
        const affected = (eng && typeof eng.affectedRows === 'function') ? eng.affectedRows(result) : 1;
        if (affected === 0 && verb === 'delete' && this.__isNeverSaved(entity)) return;     // nobody said that the row is there
        if (affected === 0) {
            const name = entity && entity.__entity ? entity.__entity.__name : 'entity';
            const pk = entity && entity.__entity ? tools.getPrimaryKeyObject(entity.__entity) : null;
            const id = pk ? entity[pk] : undefined;
            const tokens = this._concurrencyTokenColumns(entity);
            throw new ConcurrencyError(
                `The ${verb} of ${name}${id !== undefined ? '#' + id : ''} was expected to affect 1 row but affected 0. ` +
                `The row was modified or deleted by another operation since it was loaded` +
                (tokens.length ? ` (concurrency token${tokens.length > 1 ? 's' : ''}: ${tokens.join(', ')})` : '') +
                `. Reload the entity and retry, or resolve the conflict.`,
                [entity],
                { entity: name, primaryKey: pk, id, verb, tokens }
            );
        }
        return affected;
    }

    /**
     * Remove an exact set of entities from change tracking (identity map +
     * tracked list). The caller curates the set — saveChanges passes only the
     * entities it fully flushed and that were not re-mutated in flight — so this
     * removes precisely what it is given and applies NO state test of its own
     * (a state test here is what stranded deletes, whose state stays 'delete').
     * Also used by detach()/clearChangeTracker() and attach()'s re-home path.
     */
    __untrack(batch) {
        if (!batch || !batch.length) return;
        // Remove exactly the entities passed in, from the single registry (the
        // map). The caller (saveChanges) curates this to the rows it flushed and
        // that were not re-mutated in flight, so no state test is applied here (a
        // state test is what stranded deletes, whose state stays 'delete').
        for (const e of batch) {
            if (!e) continue;
            if (e.__ID != null) this.__trackedEntitiesMap.delete(e.__ID);
            this.__dirtyEntities.delete(e);   // keep the dirty index in lockstep
            this.__unindexIdentity(e);        // and the identity index
            this.__savedWithOwned.delete(this.__watched.get(e));
        }
    }


    /**
     * Execute a raw SQL query, optionally with parameterized values
     *
     * @param {string} query - SQL query to execute
     * @param {Array} [params] - Optional array of parameter values for placeholders
     *
     * @example
     * context._execute('CREATE INDEX idx_user_email ON User(email)');
     * context._execute('UPDATE User SET name = ? WHERE id = ?', ['Alice', 1]);
     */
    _execute(query, params) {
        if (!this._SQLEngine) {
            throw new DatabaseConnectionError(
                'Cannot execute query: database engine not initialized. Ensure you have awaited env() before running queries.',
                this.isMySQL ? 'MySQL' : this.isPostgres ? 'PostgreSQL' : 'SQLite'
            );
        }
        if (params && params.length > 0) {
            return this._asItself(() => this._SQLEngine._execute(query, params));
        }
        return this._asItself(() => this._SQLEngine._execute(query));
    }

    /**
     * Engine-agnostic raw-SQL escape hatch.
     *
     * Prefer the ORM (`ctx.Model.where(...).toList()`, `.add()`,
     * `saveChanges()`) — it's portable across SQLite/MySQL/Postgres. Use this
     * only for SQL the query builder can't express. Unlike reaching into
     * `ctx.db` (which is the raw, engine-specific driver — e.g. better-sqlite3's
     * synchronous `prepare()`, which doesn't exist on mysql2/pg), `query()`
     * works the same on every engine.
     *
     * Returns an array of row objects for row-returning statements
     * (SELECT / RETURNING) on all three engines. For write statements
     * (INSERT/UPDATE/DELETE/DDL) it executes and returns the driver's write
     * result (shape varies by engine — prefer the ORM when you need a portable
     * result). Use `?` placeholders for SQLite/MySQL and `$1,$2,…` for Postgres.
     *
     * @param {string} sql - SQL with parameter placeholders
     * @param {Array} [params] - Bind values
     * @returns {Promise<Array<object>|*>}
     *
     * @example
     * const rows = await ctx.query('SELECT * FROM "User" WHERE age > $1', [25]); // pg
     * await ctx.execute('UPDATE Step SET run_id = ? WHERE id = ?', ['run_x', 1]); // sqlite/mysql
     */
    async query(sql, params = []) {
        // Honor the readiness flag rather than blindly awaiting _initPromise:
        // after the migration auto-create path swaps in a live engine, the
        // original _initPromise may be settled-rejected, and re-awaiting it
        // would throw even though the connection is healthy. _ensureReady()
        // short-circuits on _ready and validates the engine.
        await this._ensureReady();
        if (!this._SQLEngine) {
            throw new DatabaseConnectionError(
                'Cannot run query: database engine not initialized. Ensure you have awaited env() before querying.',
                this.isMySQL ? 'MySQL' : this.isPostgres ? 'PostgreSQL' : 'SQLite'
            );
        }
        return this._asItself(() => this._SQLEngine.query(sql, params || []));
    }

    /**
     * Alias of {@link query} — read naturally for write statements
     * (`await ctx.execute('UPDATE …', [...])`). Both run raw SQL on any engine.
     */
    async execute(sql, params = []) {
        return this.query(sql, params);
    }

    /**
     * Wrap a non-SQLite raw driver handle (mysql2 / pg pool) so that calling
     * a SQLite-only method on `ctx.db` fails with guidance instead of the
     * generic "X is not a function". Apps commonly reach for
     * `ctx.db.prepare()` (better-sqlite3's API); on MySQL/Postgres `ctx.db`
     * is the raw driver/pool and has no such method.
     *
     * The Proxy forwards every real pool method (bound to the real pool, so
     * driver internals keep working) and only intercepts the SQLite-specific
     * names. `ctx.db` is never used internally — the engines hold their own
     * pool reference — so this only affects user-facing access.
     * @private
     */
    #guardRawDriverHandle(pool, engineLabel) {
        if (!pool || typeof pool !== 'object') return pool;
        const sqliteOnly = new Set(['prepare', 'pragma']);
        return new Proxy(pool, {
            get(target, prop) {
                if (typeof prop === 'string' && sqliteOnly.has(prop)) {
                    throw new Error(
                        `masterrecord: ctx.db on ${engineLabel} is the raw ${engineLabel} driver, which has no .${prop}() — that's SQLite-only. ` +
                        `Use the engine-agnostic ctx.query(sql, params) / ctx.execute(sql, params), or the ORM (ctx.Model.where()…).`
                    );
                }
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
    }

    /**
     * Get query cache statistics
     *
     * Returns cache performance metrics including hit rate, size, and efficiency.
     *
     * @returns {{size: number, maxSize: number, hits: number, misses: number, hitRate: string, enabled: boolean}}
     *
     * @example
     * const stats = db.getCacheStats();
     * console.log(`Cache hit rate: ${stats.hitRate}`);
     */
    getCacheStats() {
        return this._queryCache.getStats();
    }

    /**
     * Clear query cache manually
     *
     * Removes all cached query results. Use when you need to ensure fresh data.
     *
     * @example
     * db.clearQueryCache();
     */
    clearQueryCache() {
        this._queryCache.clear();
    }

    /**
     * Rows of a table changed: drop its cached results. In an open transaction
     * they are dropped once more when it commits: until then others read, and
     * cache, the rows as they were.
     */
    _tableChanged(tableName) {
        this._queryCache.invalidateTable(tableName);
        if (!this.connectionInTransaction) return;
        const changed = this._SQLEngine.__changedInTransaction ||= new Map();
        if (!changed.has(this._queryCache)) changed.set(this._queryCache, new Set());
        changed.get(this._queryCache).add(tableName);
    }

    /** Rows of a table were deleted, and by the database the rows that point at them, or their keys: those tables changed too. */
    _rowsDeleted(tableName, seen = new Set()) {
        const { children } = tableGraph(this);
        const next = [tableName];
        while (next.length > 0) {
            const table = next.pop();
            if (seen.has(table)) continue;
            seen.add(table);
            this._tableChanged(table);
            next.push(...(children.get(table) || []));
        }
    }

    /** Names the database this context reads (the file, or the server's database and schemas) in the cache of the process, or in one that several processes share. */
    _databaseId() {
        const engine = this._SQLEngine;
        if (!engine.__databaseId) {
            for (const [key, entry] of _pools) {
                // A file at the same path can be a new one; a database in memory is nobody else's.
                if (entry.engine === engine && entry.fileId !== null) engine.__databaseId = `${key}#${entry.fileId || ''}`;
            }
            engine.__databaseId ||= crypto.randomUUID();
        }
        return engine.__databaseId;
    }

    /**
     * Bulk create multiple entities at once
     *
     * Creates multiple entity instances and saves them in a single batch operation.
     * Much faster than creating entities individually.
     *
     * @param {string} entityName - Name of the entity class (e.g., 'User')
     * @param {Array<Object>} data - Array of objects with entity properties
     * @returns {Promise<Array<Object>>} Array of created entities with IDs set
     *
     * @example
     * const users = await db.bulkCreate('User', [
     *   { name: 'Alice', email: 'alice@example.com' },
     *   { name: 'Bob', email: 'bob@example.com' },
     *   { name: 'Charlie', email: 'charlie@example.com' }
     * ]);
     * console.log(users[0].id); // IDs are automatically set
     */
    async bulkCreate(entityName, data) {
        if (!Array.isArray(data) || data.length === 0) {
            throw new Error('bulkCreate requires a non-empty array of data');
        }

        const EntityClass = this._dbsetByName(entityName);
        if (!EntityClass) {
            throw new Error(`Entity ${entityName} not found in context`);
        }

        const entities = [];
        for (const item of data) {
            const entity = EntityClass.new();
            // Copy properties from data object to entity
            for (const key in item) {
                if (Object.prototype.hasOwnProperty.call(item, key)) {
                    entity[key] = item[key];
                }
            }
            entities.push(entity);
        }

        await this.saveChanges();
        return entities;
    }

    /**
     * Bulk update multiple entities at once
     *
     * Each row gets its own values, in one transaction (the one already open,
     * if there is one) and without reading or
     * tracking a row. Rows that set the same columns share one UPDATE per 500;
     * a row given twice, or with an operation such as { increment: 1 }, has its
     * own. A row that is not there throws, and nothing is changed; with
     * { missing: 'skip' } it is left out.
     *
     * @param {string} entityName - Name of the entity class (e.g., 'User')
     * @param {Array<Object>} updates - Array of objects with id and properties to update
     * @param {Object} [options] - { missing: 'throw' | 'skip' }
     * @returns {Promise<boolean>} True if updates were successful
     *
     * @example
     * await db.bulkUpdate('User', [
     *   { id: 1, status: 'active' },
     *   { id: 2, status: 'active' },
     *   { id: 3, status: 'inactive' }
     * ]);
     */
    async bulkUpdate(entityName, updates, { missing = 'throw' } = {}) {
        if (missing !== 'throw' && missing !== 'skip') throw new Error("bulkUpdate: missing is 'throw' or 'skip'");
        const skip = missing === 'skip';
        if (!Array.isArray(updates) || updates.length === 0) {
            throw new Error('bulkUpdate requires a non-empty array of updates');
        }

        const EntityClass = this._dbsetByName(entityName);
        if (!EntityClass) {
            throw new Error(`Entity ${entityName} not found in context`);
        }

        const ids = updates.map(u => u.id).filter(id => id !== undefined);
        if (ids.length !== updates.length) {
            throw new Error('All update objects must have an id property');
        }

        const pk = tools.getPrimaryKeyObject(EntityClass.__entity) || 'id';
        await this._allOrNothing(async () => {
            for (const rows of updateBatches(updates)) {
                if (rows.length === 1) {
                    const [[id, changes]] = rows;
                    if (await this._dbsetByName(entityName).where(`r => r.${pk} == $$`, id).executeUpdate(changes) === 0 && !skip) throw new Error(`${entityName} with id ${id} not found`);
                    continue;
                }
                const ids = rows.map(([id]) => id);
                if (await this._dbsetByName(entityName).where(`r => r.${pk}.any($$)`, ids).__updateByKey(pk, rows) === ids.length || skip) continue;
                const there = new Set((await this._dbsetByName(entityName).where(`r => r.${pk}.any($$)`, ids).pluck(pk)).map(String));
                const gone = ids.find(id => !there.has(String(id)));
                if (gone !== undefined) throw new Error(`${entityName} with id ${gone} not found`);
            }
        });
        return true;
    }

    /**
     * Bulk delete multiple entities at once
     *
     * Deletes multiple entities by their IDs in a single batch operation.
     * Much faster than deleting entities individually.
     *
     * @param {string} entityName - Name of the entity class (e.g., 'User')
     * @param {Array<number|string>} ids - Array of entity IDs to delete
     * @returns {Promise<boolean>} True if deletions were successful
     *
     * @example
     * await db.bulkDelete('User', [1, 2, 3, 4, 5]);
     */
    async bulkDelete(entityName, ids) {
        if (!Array.isArray(ids) || ids.length === 0) {
            throw new Error('bulkDelete requires a non-empty array of IDs');
        }

        const EntityClass = this._dbsetByName(entityName);
        if (!EntityClass) {
            throw new Error(`Entity ${entityName} not found in context`);
        }

        // Set-based: ONE `DELETE ... WHERE pk IN (...)` (this used to findById
        // + entity.delete() per id — N SELECTs and N transactions, despite the
        // docstring). Bypasses the change tracker like EF's ExecuteDelete.
        await this._ensureReady();
        const def = EntityClass.__entity;
        const tableName = def.__name;
        if (tools.isCompositeKey(def)) {
            throw new Error(`bulkDelete() finds a row by one key, and ${entityName} has ${tools.primaryKeys(def).join(' and ')}. Use ${entityName}.where(...).executeDelete().`);
        }
        const pk = tools.getPrimaryKeyObject(def) || 'id';
        // Only rows this entity can see: of its own type, and those its query filters let through.
        if (def.__tph?.isDerived || this._queryFiltersFor(tableName).length > 0 || (def.__tph && this._queryFiltersFor(def.__tph.typeName).length > 0)) {
            return EntityClass.where(`r => r.${pk}.any($$)`, ids).executeDelete();
        }
        if (this._hasListeners('writing')) await this._beforeWrite('bulkDelete', [tableName]);
        const run = async () => {
            const result = await this._SQLEngine.bulkDelete(tableName, ids.map(id => this._storedForm(def, pk, id)), pk);
            this._rowsDeleted(tableName);
            return (typeof this._SQLEngine.affectedRows === 'function') ? this._SQLEngine.affectedRows(result) : ids.length;
        };
        return this._unitOfWork(run);
    }

    /**
     * Enable or disable query caching
     *
     * @param {boolean} enabled - True to enable caching, false to disable
     *
     * @example
     * db.setQueryCacheEnabled(false);  // Disable for testing
     */
    setQueryCacheEnabled(enabled) {
        this._queryCache.enabled = enabled;
    }

    /**
     * End request and clear query cache
     *
     * Call this at the end of each HTTP request to clear request-scoped cache.
     * Similar to Active Record's cache clearing behavior.
     *
     * @example
     * // In Express middleware
     * app.use((req, res, next) => {
     *     req.db = new AppContext();
     *     res.on('finish', () => {
     *         req.db.endRequest();  // Clears cache
     *     });
     *     next();
     * });
     */
    endRequest() {
        this.clearQueryCache();
    }

    /**
     * Close database connections and cleanup resources
     *
     * Call this when shutting down your application or after CLI operations
     * to properly close database connection pools and prevent hanging processes.
     *
     * @returns {Promise<void>|void} Promise for async databases (PostgreSQL), void for sync databases
     *
     * @example
     * // PostgreSQL (async)
     * const db = new AppContext();
     * // ... do work ...
     * await db.close();  // Close connection pool
     *
     * @example
     * // MySQL/SQLite (sync)
     * const db = new AppContext();
     * // ... do work ...
     * db.close();  // Close connections
     */
    async close() {
        // A beginTransaction() that nobody finished is taken back (EF's Dispose does the same). Left open, it would keep
        // its rows and the shared connection, and every later write would wait for it. transaction(fn) ends itself.
        const unfinished = this.__userTx;
        if (unfinished && !unfinished.followed && !unfinished.ending) {
            await this._end('rollback', unfinished).catch(() => { /* the connection is gone, and the transaction with it */ });
        }
        // Release the change tracker (EF's Dispose clears the ChangeTracker):
        // detach every tracked entity and drop the dirty index so a request-
        // scoped context frees all its entities immediately on close, instead of
        // only when the context object itself is garbage-collected. This is what
        // makes scoped contexts the bounded-memory answer.
        this.__clearTracked();
        // Whatever is asked of it from here on says that it is closed.
        this._ready = false;
        this.__closed = true;
        // Closed while it still connects, as a request that is refused at once does: the connection that is on its way
        // is taken and given back, or it would stay open with nobody to close it (1.62.0).
        if (!this._SQLEngine && this._initPromise) await this._initPromise.catch(() => { /* it never connected */ });

        // Deregister from the live-context registry so it stops appearing in
        // cross-context checks and doesn't linger until GC.
        //
        // Note: we intentionally do NOT warn about unsaved changes on close.
        // The framework can't distinguish "forgot to save" from "deliberately
        // abandoned these changes" (a legitimate pattern — load, mutate, decide
        // not to persist, dispose), so such a warning would false-positive. The
        // real bug — mutating an entity from one context and calling
        // saveChanges() on another — is caught precisely at saveChanges().
        if (this.__liveRef) {
            _liveContexts.delete(this.__liveRef);
            _liveContextFinalizer.unregister(this.__liveRef);
            this.__liveRef = null;
            this.__liveEntry = null;
        }

        // Find this instance's pool in the registry and decrement
        for (const [key, entry] of _pools) {
            // Skip pending entries -- they have no engine yet
            if (entry.promise) continue;
            if (entry.engine === this._SQLEngine) {
                entry.refCount--;
                if (entry.refCount <= 0) {
                    // ADO.NET-style: do NOT close the physical connection now.
                    // Keep it OPEN and idle so the next context reuses a warm
                    // connection (as EF does — a scoped DbContext dispose returns
                    // its connection to the pool, it is not disconnected). The
                    // reaper closes it only after it has been idle past the
                    // timeout. (MR_POOL_IDLE_MS=0 disables retention -> close now.)
                    entry.refCount = 0;
                    // A SQLite file that was deleted or replaced while open is
                    // never reused (see _reusableSqliteEntry): close it now.
                    const sqliteFileGone = entry.dbType === 'sqlite' && entry.fileId != null
                        && entry.fileId !== _sqliteFileId(entry.file);
                    if (_POOL_IDLE_MS <= 0 || sqliteFileGone || entry.file === IN_MEMORY) {
                        _pools.delete(key);
                        if (this._SQLEngine && typeof this._SQLEngine.close === 'function') {
                            await this._SQLEngine.close();
                        }
                    } else {
                        entry.idleSince = Date.now();
                        _ensurePoolReaper();
                    }
                }
                // Stop forwarding this (shared) engine's commands to a closed context.
                if (this.__commandObserver && typeof this._SQLEngine.removeCommandObserver === 'function') {
                    this._SQLEngine.removeCommandObserver(this.__commandObserver);
                }
                this._SQLEngine = null;
                this.db = null;
                return;
            }
        }

        // A SQLite connection retired because its file was deleted or replaced:
        // close it when the last context that held it closes.
        for (const entry of _retiredSqlite) {
            if (entry.engine !== this._SQLEngine) continue;
            entry.refCount--;
            if (this.__commandObserver && typeof this._SQLEngine.removeCommandObserver === 'function') {
                this._SQLEngine.removeCommandObserver(this.__commandObserver);
            }
            if (entry.refCount <= 0) {
                _retiredSqlite.delete(entry);
                if (typeof this._SQLEngine.close === 'function') await this._SQLEngine.close();
            }
            this._SQLEngine = null;
            this.db = null;
            return;
        }

        // Fallback (not in registry)
        if (this._SQLEngine && typeof this._SQLEngine.close === 'function') {
            return await this._SQLEngine.close();
        }
    }

    /**
     * Close the pooled connection of one SQLite database file for good, now,
     * instead of keeping it open and idle for the next context (MR_POOL_IDLE_MS).
     * Call it before deleting or replacing the file, or after, so the next
     * context on that path opens the file that is there then. A context still
     * open on the file is not cut off: the call throws and names how many.
     *
     * (Since 1.42.0 a pooled connection is also never reused once its path
     * names a different file, or none: deleting and recreating the file works
     * without this call; the call just frees the old connection at once.)
     *
     * @param {string} filePath - The database file (absolute, or relative to the working directory).
     * @returns {Promise<boolean>} true when a pooled connection was closed.
     * @example
     *   await ctx.close();
     *   await context.closeDatabase(file);
     *   fs.rmSync(file);
     */
    static async closeDatabase(filePath) {
        if (!filePath || typeof filePath !== 'string') {
            throw new TypeError('masterrecord: closeDatabase(filePath) expects the path of a SQLite database file.');
        }
        const target = path.resolve(filePath);
        let closed = false;
        for (const [key, entry] of Array.from(_pools)) {
            if (entry.dbType !== 'sqlite' || !entry.file || path.resolve(entry.file) !== target) continue;
            if (entry.refCount > 0) {
                throw new Error(`masterrecord: closeDatabase('${filePath}') — ${entry.refCount} open context(s) still use this database; close them first.`);
            }
            _pools.delete(key);
            if (entry.engine && typeof entry.engine.close === 'function') await entry.engine.close();
            closed = true;
        }
        for (const entry of Array.from(_retiredSqlite)) {
            if (!entry.file || path.resolve(entry.file) !== target) continue;
            if (entry.refCount > 0) {
                throw new Error(`masterrecord: closeDatabase('${filePath}') — ${entry.refCount} open context(s) still use this database; close them first.`);
            }
            _retiredSqlite.delete(entry);
        }
        return closed;
    }

    /**
     * Close the pools of a database that no context uses, before ensureDeleted() drops it: a closed context leaves its
     * pool open for the next one. On PostgreSQL every schema of the database has a pool of its own.
     */
    static async _closeIdlePools(type, config) {
        const { schema: _schema, searchPath: _searchPath, ...database } = config;
        const ofDatabase = _poolKey(type, database);
        for (const [key, entry] of Array.from(_pools)) {
            if (key !== ofDatabase && !key.startsWith(`${ofDatabase}#`)) continue;
            if (entry.promise || entry.refCount > 0) continue;
            _pools.delete(key);
            await entry.engine.close();
        }
    }

    /**
     * Close all shared connection pools, regardless of reference count.
     * Useful for graceful shutdown or test cleanup.
     *
     * @static
     * @async
     * @returns {Promise<void>}
     *
     * @example
     * // Graceful shutdown
     * process.on('SIGTERM', async () => {
     *     await context.closeAll();
     *     process.exit(0);
     * });
     */
    static async closeAll() {
        for (const [_key, entry] of _pools) {
            try {
                if (entry.promise) {
                    // Wait for pending init to complete, then close it
                    try {
                        const result = await entry.promise;
                        if (result.engine && typeof result.engine.close === 'function') {
                            await result.engine.close();
                        }
                    } catch (_initErr) {
                        // Init failed -- nothing to close
                    }
                } else if (entry.engine && typeof entry.engine.close === 'function') {
                    await entry.engine.close();
                }
            } catch (err) {
                console.error('[MasterRecord] Error closing pool:', err.message);
            }
        }
        _pools.clear();
        for (const entry of _retiredSqlite) {
            try { if (entry.engine && typeof entry.engine.close === 'function') await entry.engine.close(); }
            catch (err) { console.error('[MasterRecord] Error closing pool:', err.message); }
        }
        _retiredSqlite.clear();
        // Stop the idle-connection reaper (nothing left to reap).
        if (_poolReaper) {
            clearInterval(_poolReaper);
            _poolReaper = null;
            global.__MR_POOL_REAPER__ = null;
        }
    }

    /**
     * Get statistics about active connection pools.
     *
     * @static
     * @returns {Array<{key: string, dbType: string, refCount: number}>}
     *
     * @example
     * console.log(context.getPoolStats());
     * // [{ key: 'mysql:root@localhost:3306/mydb', dbType: 'mysql', refCount: 3 }]
     */
    static getPoolStats() {
        return Array.from(_pools.entries()).map(([key, entry]) => ({
            key, dbType: entry.dbType, refCount: entry.refCount,
            status: entry.promise ? 'pending' : 'ready'
        }));
    }

    /**
     * Attach a detached entity and mark it as modified
     *
     * Use this when an entity was loaded in a different context or passed from another service.
     * Similar to Entity Framework's context.Update() or Hibernate's session.merge()
     *
     * @param {object} entity - The detached entity to attach
     * @param {object} [changes=null] - Optional: specific fields that were modified
     * @returns {object} The attached entity
     * @throws {EntityValidationError} If entity is invalid
     *
     * @example
     * // Attach entity loaded elsewhere
     * const task = await taskService.getTask(taskId);
     * task.status = 'completed';
     * db.attach(task);  // Mark as modified
     * await db.saveChanges();
     *
     * @example
     * // Attach with specific changed fields
     * db.attach(task, { status: 'completed', updated_at: new Date() });
     * await db.saveChanges();
     */
    attach(entity, changes = null) {
        if (!entity) {
            throw new EntityValidationError(
                'Cannot attach null or undefined entity',
                'Unknown'
            );
        }

        // Ensure entity has required metadata
        if (!entity.__entity || !entity.__entity.__name) {
            throw new EntityValidationError(
                'Entity must have __entity metadata. Make sure it was loaded through MasterRecord.',
                'Unknown',
                { providedEntity: typeof entity }
            );
        }

        // An entity is tracked by exactly one context. If it's currently tracked
        // by a DIFFERENT context instance, detach it from that one first — this
        // is what makes re-homing correct (and stops the cross-context guard from
        // continuing to flag it once it's been legitimately moved here).
        const previous = entity.__context;
        if (previous && previous !== this && entity.__ID &&
            previous.__trackedEntitiesMap && previous.__trackedEntitiesMap.has(entity.__ID)) {
            previous.__trackedEntitiesMap.delete(entity.__ID);  // list view follows the map
            // Leave the old context's dirty index too: it is what the old
            // context's saveChanges() flushes and what the cross-context check reads.
            if (previous.__dirtyEntities) previous.__dirtyEntities.delete(entity);
            if (typeof previous.__unindexIdentity === 'function') previous.__unindexIdentity(entity);
        }

        // Mark entity as modified. A row that was read without tracking is
        // tracked from here on: that is what attaching it asks for.
        tools.note(entity, { __context: this, __state: 'modified', __dirtyFields: entity.__dirtyFields || [] });
        if (entity.__noTracking) entity.__noTracking = false;

        // If specific changes provided, mark only those fields as dirty
        if (changes && typeof changes === 'object') {
            // Security: Use Object.keys() instead of for...in to avoid prototype pollution
            for (const fieldName of Object.keys(changes)) {
                // A foreign key that is not a column of the model itself goes by its navigation's name.
                const relation = entity.__entity[fieldName] ? null : relationOfColumn(entity.__entity, fieldName);
                const dirtyName = relation ? relation.field : fieldName;
                if (relation && !tools.hasAccessor(entity, fieldName)) entity[dirtyName] = changes[fieldName];
                entity[fieldName] = changes[fieldName];
                if (!entity.__dirtyFields.includes(dirtyName)) {
                    entity.__dirtyFields.push(dirtyName);
                }
            }
        } else {
            // If no dirty fields yet, mark every column that can be written as dirty
            if (entity.__dirtyFields.length === 0) entity.__dirtyFields = this._scalarFields(entity);
        }

        // Attach() marks the entity modified, so it is dirty — register it in the
        // dirty index so saveChanges() actually flushes it.
        this.__markDirty(entity);

        return entity;
    }

    /**
     * Attach multiple detached entities at once
     *
     * @param {Array<object>} entities - Array of entities to attach
     * @returns {Array<object>} Array of attached entities
     * @throws {EntityValidationError} If input is not an array
     *
     * @example
     * const tasks = await taskService.getTasks();
     * tasks.forEach(t => t.status = 'completed');
     * db.attachAll(tasks);
     * await db.saveChanges();
     */
    attachAll(entities) {
        if (!Array.isArray(entities)) {
            throw new EntityValidationError(
                'attachAll() requires an array of entities',
                'Unknown',
                { providedType: typeof entities }
            );
        }

        return entities.map(entity => this.attach(entity));
    }

    /**
     * Update a detached entity by primary key
     *
     * Loads the entity, applies changes, and marks as modified.
     * Similar to Sequelize's Model.update()
     *
     * @param {string} entityName - Name of the entity class
     * @param {*} primaryKey - Primary key value
     * @param {object} changes - Fields to update
     * @returns {Promise<object>} Updated entity
     * @throws {EntityValidationError} If entity not found
     *
     * @example
     * // Update without loading first
     * await db.update('Task', { id: taskId }, { status: 'completed' });
     * await db.saveChanges();
     */
    async update(entityName, primaryKey, changes) {
        // Get entity class
        const EntityClass = this._dbsetByName(entityName);
        if (!EntityClass) {
            throw new EntityValidationError(
                `Entity '${entityName}' not found in context`,
                entityName,
                { availableEntities: Object.keys(this).filter(k => !k.startsWith('_')) }
            );
        }

        // Load entity
        const entity = await EntityClass.findById(primaryKey);
        if (!entity) {
            throw new EntityValidationError(
                `${entityName} with id ${primaryKey} not found`,
                entityName,
                { primaryKey }
            );
        }

        // Apply changes and attach
        return this.attach(entity, changes);
    }

    /**
     * Track an entity for change detection
     *
     * Performance: Uses Map for O(1) lookup instead of O(n) linear search.
     * Collision-safe sequential IDs prevent duplicate tracking.
     *
     * @private
     * @param {object} model - Entity to track
     * @returns {object} The tracked entity
     */
    /**
     * The tracked-entity list — a DERIVED view over the identity map, which is
     * the single source of truth. Rebuilt on read so it always exactly matches
     * the map (same set, no duplicates, no orphans). Never assign to this.
     */
    get __trackedEntities() {
        return Array.from(this.__trackedEntitiesMap.values());
    }

    __track(model) {
        if (!model.__ID) {
            // Every entity gets a process-unique, collision-free sequential id.
            // (Queried entities used to arrive with a random __ID from
            // buildObject, which collided as the tracked set grew and made this
            // dedup guard silently drop them — the write-loss bug.)
            tools.note(model, { __ID: `entity_${context._nextEntityId++}` });
        }
        // Idempotent: keyed by the unique __ID, so re-tracking the same object is
        // a no-op and distinct objects never collide. Map is the sole registry;
        // the list view derives from it, so they cannot desynchronise.
        const wasTracked = this.__trackedEntitiesMap.has(model.__ID);
        this.__trackedEntitiesMap.set(model.__ID, model);
        // Every path that tracks or re-tracks an entity (queries, setters,
        // add/remove, attach) comes through here, so this also picks up a key
        // that was assigned after the entity was first tracked.
        this.__indexIdentity(model);
        if (!wasTracked) {
            this._emit('tracked', { context: this, entity: model });
            this.__checkTrackedSize();
        }
        // Robustness: if the entity being tracked is ALREADY dirty, enqueue it in
        // the dirty index too. This guarantees the index is complete no matter
        // how an entity gets tracked (setter, add/remove, or a direct __track
        // after a state change) — a dirty entity can never be tracked yet missed
        // by the change set.
        if (model.__state && model.__state !== 'track' && !model.__noTracking && !this.__dirtyEntities.has(model)) {
            this.__enqueue(model);
        }
        return model;
    }

    /**
     * Put a changed entity in the dirty index, and note whose change it is: a
     * transaction(fn) writes what its own code changes, and leaves a row that
     * only other callers made pending since it was called (see _saveWithParents).
     */
    __enqueue(model) {
        const isNew = !this.__dirtyEntities.has(model);
        this.__dirtyEntities.add(model);
        const scopes = this._SQLEngine && this._SQLEngine.__followedScopes;
        if (scopes) for (const scope of scopes) {
            if (isInScope(scope)) scope.others.delete(model);
            else if (isNew) scope.others.add(model);
        }
    }

    /**
     * A row is about to be removed. When it was only added and not saved yet,
     * the next save leaves it out, unless a save that is running now still
     * inserts it (see _reconcileFlushed), or it has a key (__hasNothingToDelete).
     */
    __noteRemoved(model) {
        if (model.__state === 'insert') this.__neverSaved.add(model);
        else if (model.__state !== 'delete') this.__neverSaved.delete(model);
    }

    __isNeverSaved(model) {
        return model.__state === 'delete' && this.__neverSaved.has(model);
    }

    /**
     * Without a key no row can be meant. With one it is the row of that key, as in
     * `const t = db.Team.new(); t.id = 1; db.Team.remove(t)`: it is deleted when it is there.
     */
    __hasNothingToDelete(model) {
        if (!this.__isNeverSaved(model)) return false;
        const keys = tools.primaryKeys(model.__entity).map(k => tools.keyValue(model, k));
        return keys.length === 0 || keys.some(key => key === undefined || key === null || typeof key === 'function');
    }

    /**
     * Mark an entity dirty (insert/modified/delete): track it in the identity map
     * AND add it to the dirty index that saveChanges() reads. EVERY dirty-state
     * transition (setters, add(), remove(), delete(), attach()) funnels through
     * here, so the dirty index is complete — an entity that is dirty is always in
     * the change set and therefore always flushed.
     *
     * No-tracking entities (AsNoTracking query results) are intentionally ignored
     * — like EF, mutating a no-tracking entity does not enqueue a write. What asks
     * for one (its save() and delete(), attach(), remove()) takes the mark off first.
     */
    __markDirty(model) {
        if (!model || model.__noTracking) return model;
        // Capture BEFORE __track(): __track itself enqueues an already-dirty
        // entity into the dirty index, which would mask the transition here.
        const wasDirty = this.__dirtyEntities.has(model);
        this.__track(model);
        this.__enqueue(model);
        if (!wasDirty) this._emit('stateChanged', { context: this, entity: model, state: model.__state });
        return model;
    }

    /**
     * Find a tracked entity by ID
     *
     * @private
     * @param {string} id - Entity tracking ID
     * @returns {object|null} Tracked entity or null
     */
    __findTracked(id) {
        // Performance: O(1) Map lookup instead of O(n) array search
        if (id) {
            return this.__trackedEntitiesMap.get(id) || null;
        }
        return null;
    }

    /**
     * Clear all tracked entities
     *
     * @private
     */
    __clearTracked() {
        this.__trackedEntitiesMap.clear();  // sole registry; the list view follows
        this.__savedWithOwned.clear();
        this.__dirtyEntities.clear();
        this.__identityIndex.clear();
        this.__identityCopies.clear();
        this.__identityKeys = new WeakMap();
    }

    // ---- One clean copy per row ----------------------------------------------

    /**
     * Index a tracked entity under its type + primary key, so the next tracked
     * query that reads the same row can release it. Called from __track(). An
     * entity with no usable key yet (a pending insert with an auto key) is
     * skipped, and indexed once its key is assigned.
     *
     * A context can track two instances of one row: an instance a read replaced
     * or a save detached re-tracks itself when it is edited. Then the instance
     * with pending changes holds the key and the clean copy moves to
     * __identityCopies. Neither is lost, and the next read releases the clean one.
     * @private
     */
    __indexIdentity(model) {
        if (!model || !model.__entity) return;
        const key = (model.__noTracking || model.__noIdentity)
            ? null
            : _identityKey(model.__entity, (c) => tools.dataValue(model, c));
        const prev = this.__identityKeys.get(model);
        if (prev !== undefined && prev !== key) this.__unindexIdentity(model);
        if (key === null) return;
        const holder = this.__identityIndex.get(key);
        if (holder !== undefined && holder !== model && this.__isLiveIdentity(holder, key)) {
            const modelDirty = context._isEntityDirty(model);
            if (!modelDirty) {
                if (!context._isEntityDirty(holder)) return;
                this.__identityCopies.set(key, model);   // a clean copy beside pending changes
                this.__identityKeys.set(model, key);
                return;
            }
            if (context._isEntityDirty(holder)) return;
            this.__identityCopies.set(key, holder);      // the clean copy stays tracked
        }
        if (this.__identityCopies.get(key) === model) this.__identityCopies.delete(key);
        this.__identityIndex.set(key, model);
        this.__identityKeys.set(model, key);
    }

    /** Remove an entity from the identity index (it stays tracked). @private */
    __unindexIdentity(model) {
        if (!model || typeof model !== 'object') return;
        const key = this.__identityKeys.get(model);
        if (key === undefined) return;
        this.__identityKeys.delete(model);
        if (this.__identityCopies.get(key) === model) this.__identityCopies.delete(key);
        if (this.__identityIndex.get(key) === model) {
            this.__identityIndex.delete(key);
            // The clean copy beside it went stale when this instance was saved or
            // detached; nothing would ever read it from here (a deleted row is
            // never read again), so it goes too.
            const copy = this.__identityCopies.get(key);
            if (copy !== undefined && !context._isEntityDirty(copy)) this.__untrack([copy]);
        }
    }

    /** Is `e` still tracked here and does its current key still equal `key`? @private */
    __isLiveIdentity(e, key) {
        return e.__ID != null
            && this.__trackedEntitiesMap.get(e.__ID) === e
            && !e.__noTracking
            && _identityKey(e.__entity, (c) => tools.dataValue(e, c)) === key;
    }

    /**
     * A tracked query is about to build a new entity from `row` (a raw database row
     * of `def`): stop tracking the clean copies of that row. An older instance a
     * caller still holds keeps working: editing it tracks it again. An instance
     * with pending changes (modified, pending delete or insert) stays tracked and
     * is saved as usual.
     * @private
     */
    __releaseCleanCopy(def, row) {
        if (!row || (this.__identityIndex.size === 0 && this.__identityCopies.size === 0)) return;
        let key;
        try {
            key = _identityKey(def, (c) => FieldTransformer.fromDatabase(row[c], def[c], def.__name, c));
        } catch (_) {
            return;   // a failing transformer: let the normal build path report it
        }
        if (key === null) return;
        const holder = this.__identityIndex.get(key);
        const copy = this.__identityCopies.get(key);
        for (const e of [holder, copy]) {
            if (e === undefined) continue;
            if (!this.__isLiveIdentity(e, key)) this.__unindexIdentity(e);   // detached elsewhere, or its key changed
            else if (!context._isEntityDirty(e)) this.__untrack([e]);
        }
    }

    /**
     * Log a warning, once per context, when the tracked set reaches the
     * threshold. A context that keeps growing past this is usually a long-lived
     * context used for reads.
     * @private
     */
    __checkTrackedSize() {
        if (this.__trackedWarned) return;
        let threshold = this.__trackedWarnThreshold;
        if (threshold === undefined) {
            const env = process.env.MASTERRECORD_TRACKED_WARN_THRESHOLD;
            const n = env === undefined || env === '' ? NaN : Number(env);
            threshold = Number.isFinite(n) && n >= 0 ? n : DEFAULT_TRACKED_WARN_THRESHOLD;
            this.__trackedWarnThreshold = threshold;
        }
        if (!threshold || this.__trackedEntitiesMap.size < threshold) return;
        this.__trackedWarned = true;
        log('warn',
            `[masterrecord] WARNING: context '${this.__name}' is tracking ${this.__trackedEntitiesMap.size} entities ` +
            `(warning threshold ${threshold}). Every entity a tracked query returns stays in memory until it is ` +
            `saved, detached or the context is closed. If this context lives for the whole process, read with ` +
            `asNoTracking() (or setQueryTrackingBehavior('no-track') on the context), call clearChangeTracker() ` +
            `after read-only work, or create a context per request / unit of work (ContextPool). ` +
            `Change the threshold with setTrackedEntityWarningThreshold(n) or ` +
            `MASTERRECORD_TRACKED_WARN_THRESHOLD=<n>; 0 turns the warning off.`
        );
    }

    /**
     * Set the tracked-set size at which this context logs its one-time
     * "tracking many entities" warning (default 10,000, or
     * MASTERRECORD_TRACKED_WARN_THRESHOLD). 0, null or false turns it off.
     * Setting it re-arms the warning.
     */
    setTrackedEntityWarningThreshold(n) {
        if (n === null || n === false) n = 0;
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
            throw new TypeError(`masterrecord: setTrackedEntityWarningThreshold expects a non-negative number, got ${JSON.stringify(n)}`);
        }
        this.__trackedWarnThreshold = n;
        this.__trackedWarned = false;
        this.__checkTrackedSize();
        return this;
    }

    /**
     * Detach ALL entities from change tracking (like Hibernate's
     * `session.clear()` / EF Core's `ChangeTracker.Clear()`).
     *
     * A context is a unit of work and is safest scoped per request. If you must
     * reuse a long-lived (e.g. singleton) context, read-only queries still
     * auto-track their results: one clean copy per distinct row, which still
     * grows with every new row read — call this
     * after a read-only operation to release them and keep the tracked set
     * bounded. It drops PENDING changes too, so only call it when there is
     * nothing dirty you still intend to save.
     */
    clearChangeTracker() {
        this.__clearTracked();
        return this;
    }

    /**
     * Set the DEFAULT query tracking behavior for this context (EF Core's
     * `ChangeTracker.QueryTrackingBehavior`).
     *
     *   'no-track' — queries do NOT track their results by default, so a
     *     read-heavy / long-lived (singleton) context retains nothing from
     *     reads. Opt back into tracking per query with `.asTracking()` on the
     *     ones whose results you intend to modify and save.
     *   'track'    — the default: queries track their results so edits persist.
     *
     * This is the "not per-call-site" bound: set it once instead of adding
     * `.asNoTracking()` to every read. The definitive fix for unbounded growth
     * is still a request-scoped context; this is how to run a longer-lived one.
     */
    setQueryTrackingBehavior(behavior) {
        if (behavior !== 'track' && behavior !== 'no-track') {
            throw new Error(`masterrecord: setQueryTrackingBehavior expects 'track' or 'no-track', got ${JSON.stringify(behavior)}`);
        }
        this.__queryTrackingBehavior = behavior;
        return this;
    }

    /**
     * Reset this context's unit of work for REUSE — detach all tracked entities,
     * clear the dirty index and the query cache — WITHOUT closing the database
     * connection. This is the "return to pool" primitive behind context pooling
     * (EF Core resets a pooled DbContext's ChangeTracker on release): the
     * connection stays warm so the instance can serve the next request cheaply.
     *
     * Use `close()` to actually tear down the connection; use `reset()` to make
     * a kept-alive instance behave like a fresh per-request context.
     */
    reset() {
        this.__clearTracked();      // detach all + clear the dirty index
        this.clearQueryCache();     // drop cached query results
        this.__clearErrorHandler(); // clear any pending error handler
        return this;
    }

    /**
     * Detach a single entity from change tracking. Pending changes on it are
     * dropped and it is no longer part of any future saveChanges().
     */
    detach(entity) {
        if (entity) this.__untrack([entity]);
        return this;
    }

    // ------------------------------------------------------------------
    // Cross-context change-tracking guards (silent-data-loss prevention)
    // ------------------------------------------------------------------

    /**
     * True when an entity has unsaved changes — a pending insert, an in-place
     * modification, or a pending delete. A freshly loaded (unmutated) entity is
     * in the clean 'track' state and is NOT dirty, so read-heavy multi-context
     * usage never trips the cross-context guard.
     * @private
     */
    static _isEntityDirty(entity) {
        return !!(entity && entity.__state && entity.__state !== 'track');
    }

    /**
     * Short, human-readable identifier for an entity, used in warnings.
     * Prefers "Table#<primaryKeyValue>"; falls back to the internal tracking id.
     * @private
     */
    _describeEntity(entity) {
        const name = (entity && entity.__name) || 'Entity';
        let id = entity && entity.__ID;
        try {
            if (entity && entity.__entity) {
                const pk = tools.getPrimaryKeyObject(entity.__entity);
                if (pk && entity[pk] !== undefined && entity[pk] !== null) {
                    id = entity[pk];
                }
            }
        } catch (_) { /* fall back to __ID */ }
        return `${name}#${id === undefined || id === null ? '?' : id}`;
    }

    /**
     * Collect entities that have unsaved changes but are tracked by a DIFFERENT
     * live context instance than this one. Prunes GC'd contexts from the registry
     * as it walks it.
     * @private
     */
    _foreignDirtyEntities() {
        const foreign = [];
        for (const ref of _liveContexts) {
            const entry = ref.deref();
            if (!entry) { _liveContexts.delete(ref); continue; }  // prune dead ref
            if (entry === this.__liveEntry) { continue; }
            // The dirty index is the complete set of a context's pending changes
            // (every dirty transition goes through __markDirty / __track).
            for (const e of entry.dirty) {
                if (context._isEntityDirty(e) && !e.__noTracking) { foreign.push(e); }
            }
        }
        return foreign;
    }

    /**
     * Emit a loud warning if entities with unsaved changes are tracked by a
     * different context instance — they will NOT be persisted by `action` here.
     * This is the framework-level guard against the "saveChanges() succeeded but
     * nothing was written" class of bug. Suppressible with
     * MASTERRECORD_SILENCE_CROSS_CONTEXT=1 (e.g. for apps that intentionally run
     * multiple concurrent context instances with independent pending changes).
     * @private
     */
    _warnForeignDirty(action) {
        if (process.env.MASTERRECORD_SILENCE_CROSS_CONTEXT === '1') { return; }
        const foreign = this._foreignDirtyEntities();
        if (foreign.length === 0) { return; }
        const shown = foreign.slice(0, 10).map(e => this._describeEntity(e)).join(', ');
        const more = foreign.length > 10 ? `, +${foreign.length - 10} more` : '';
        const plural = foreign.length === 1 ? 'entity' : 'entities';
        const verb = foreign.length === 1 ? 'is' : 'are';
        console.warn(
            `[masterrecord] WARNING: ${action} on context '${this.__name}' will NOT persist ${foreign.length} ` +
            `${plural} with unsaved changes that ${verb} tracked by a DIFFERENT context instance: ${shown}${more}. ` +
            `Those changes are being silently dropped. Fix: call saveChanges() on the context that loaded them, ` +
            `use entity.save(), or re-track them here first with context.attach(entity). ` +
            `(Silence with MASTERRECORD_SILENCE_CROSS_CONTEXT=1.)`
        );
    }
}

// ============================================================================
// EXPORTS
// ============================================================================

export {
    ContextError,
    ConfigurationError,
    DatabaseConnectionError,
    EntityValidationError,
    ConcurrencyError,
    _poolKey
};
export default context;

/**
 * bulkUpdate()'s rows as [[id, changes], ...] in the order given: rows next to each other that set the same columns to
 * plain values go together, up to 500, each id once.
 */
function* updateBatches(updates) {
    let batch = [], columns = null, ids = new Set();
    const plain = (v) => v === null || typeof v !== 'object' || v instanceof Date || ArrayBuffer.isView(v);
    for (const { id, ...changes } of updates) {
        const names = Object.keys(changes);
        if (!names.length) continue;
        const key = Object.values(changes).every(plain) ? JSON.stringify(names.sort()) : null;
        if (batch.length && (key === null || key !== columns || ids.has(String(id)) || batch.length === 500)) {
            yield batch;
            batch = []; ids = new Set();
        }
        batch.push([id, changes]); ids.add(String(id)); columns = key;
    }
    if (batch.length) yield batch;
}

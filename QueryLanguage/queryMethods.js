
// version 0.0.16
import entityTrackerModel from '../Entity/entityTrackerModel.js';
import tools from '../Tools.js';
import queryScript from './queryScript.js';
import JoinQuery from './joinQuery.js';
import MySQLEngine from '../mySQLEngine.js';
import { readPicks, checkPart, pickSql, pickValue, readColumn } from './pickColumns.js';
import { keepSubquery, moveParameters } from './pendingSubqueries.js';
import { operationOf, upsertSql, SET_OPS } from './setterOps.js';
import FieldTransformer from '../Entity/fieldTransformer.js';
import insertManager from '../insertManager.js';
import { isObject, relationOfColumn } from '../parentLinks.js';

// The context an untracked insert() hands the engine: it has no tracked
// entities, so nothing pending on the real context can leak into the row.
const UNTRACKED = Object.freeze({ __trackedEntities: Object.freeze([]) });

/**
 * A row count is always an integer, on every engine.
 *
 * node-postgres returns COUNT(*) (int8) as a STRING so a count beyond 2^53 cannot
 * lose precision, and MySQL can hand back a BigInt. Passing that through made
 * `count()` engine-dependent: `n === 0` was never true on Postgres while working on
 * SQLite, and `n + 1` produced "01" instead of 1 — a bug that only shows up in
 * production. EF's CountAsync returns an int everywhere; so does this.
 * sum()/avg()/min()/max() and groupBy().aggregate() already coerced; count() did not.
 */
function toCountNumber(value) {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return value;
    if (typeof value === 'bigint') return Number(value);
    const n = Number(value);
    return Number.isNaN(n) ? value : n;
}


// Security: `.take()`/`.skip()` values are interpolated directly into
// LIMIT/OFFSET (these clauses cannot be parameterized on SQLite/MySQL/Postgres).
// Pagination values are the single most common place an application forwards
// raw user input (e.g. `?page=`, `?limit=`), so a non-numeric value here is a
// direct SQL-injection vector. Coerce to a safe, non-negative integer and throw
// loudly on anything else rather than letting it reach the SQL string.
function validateRowCount(value, method){
    if(value === null || value === undefined){
        return 0; // treated as "not set"
    }
    const n = typeof value === 'number' ? value : Number(value);
    if(!Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)){
        throw new Error(`.${method}() requires a non-negative integer, received: ${JSON.stringify(value)}`);
    }
    return n;
}

/**
 * Run a field's declared validators (db.required(), db.email(), db.minLength(), …)
 * against a value; throws `Validation failed: <message>` on the first that fails.
 * Shared by the .new() entity setters and the untracked insert().
 */
function runFieldValidators(fieldDef, value){
    if (fieldDef && fieldDef.validators && Array.isArray(fieldDef.validators)) {
        for (const validator of fieldDef.validators) {
            let isValid = true;
            const errorMsg = validator.message;

            switch (validator.type) {
                case 'required':
                    isValid = value !== null && value !== undefined && value !== '';
                    break;

                case 'email':
                    if (value) {
                        isValid = validator.pattern.test(value);
                    }
                    break;

                case 'minLength':
                    if (value && typeof value === 'string') {
                        isValid = value.length >= validator.length;
                    }
                    break;

                case 'maxLength':
                    if (value && typeof value === 'string') {
                        isValid = value.length <= validator.length;
                    }
                    break;

                case 'pattern':
                    if (value) {
                        isValid = validator.pattern.test(value);
                    }
                    break;

                case 'min':
                    if (value !== null && value !== undefined) {
                        isValid = Number(value) >= validator.min;
                    }
                    break;

                case 'max':
                    if (value !== null && value !== undefined) {
                        isValid = Number(value) <= validator.max;
                    }
                    break;

                case 'custom':
                    if (typeof validator.validator === 'function') {
                        isValid = validator.validator(value);
                    }
                    break;
            }

            if (!isValid) {
                throw new Error(`Validation failed: ${errorMsg}`);
            }
        }
    }
}

// ---- Plain rows (no entity construction) -----------------------------------
// A detached read — a select() projection under asNoTracking(), or
// toObjectList() — needs the row's values, not an entity: no change tracking,
// no accessors, no navigation getters. Building a tracked entity per row cost
// ~3 µs/row (20,000 ids: ~50 ms against ~3 ms for the driver). These helpers
// map driver rows straight to plain objects with exactly the values the entity
// path exposes: the column's fromDatabase transform (or the built-in boolean
// materialization) and then its custom get(), as the entity accessor does.

const isNavigation = (d) => !!d && typeof d === 'object'
    && (d.type === 'hasOne' || d.type === 'hasMany' || d.type === 'hasManyThrough' || d.relationshipType === 'belongsTo');

/** The value reader for one column, or null when the raw value is already it. */
function plainColumnReader(def, key, entityName) {
    const transform = FieldTransformer.hasTransformer(def);
    const customGet = (def && typeof def.get === 'function' && !def.skipGetFunction) ? def.get : null;
    const isBool = !!def && (def.type === 'boolean' || def.type === 'bool');
    if (!transform && !isBool && !customGet) return null;
    return (raw) => {
        let value;
        if (transform) {
            // Same fallback as the entity path (entityTrackerModel): a failing
            // transform logs and leaves the raw value.
            try { value = FieldTransformer.fromDatabase(raw, def, entityName, key); }
            catch (err) { console.error(`Warning: Failed to transform ${entityName}.${key} from database: ${err.message}`); value = raw; }
        } else {
            value = FieldTransformer.materialize(raw, def);
        }
        return customGet ? customGet(value) : value;
    };
}

/**
 * Rows as the entity path's enumerable view of them: every column the row has,
 * in row order (what Object.keys / spread / JSON of a projection entity give).
 * Returns undefined when a row column is a navigation (the entity path treats
 * those specially), so the caller falls back to building entities.
 */
function plainRows(rows, def) {
    if (!rows) return null;
    if (rows.length === 0) return rows;
    const keys = Object.keys(rows[0]);
    const readers = [];
    let identity = true;
    for (const key of keys) {
        const d = def[key];
        if (isNavigation(d)) return undefined;
        const r = plainColumnReader(d, key, def.__name);
        readers.push(r);
        if (r) identity = false;
    }
    const proto = Object.getPrototypeOf(rows[0]);
    if (identity && (proto === Object.prototype || proto === null)) return rows;   // the driver's rows already are the answer
    const n = keys.length;
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const o = {};
        for (let k = 0; k < n; k++) {
            const key = keys[k];
            const r = readers[k];
            o[key] = r === null ? row[key] : r(row[key]);
        }
        out[i] = o;
    }
    return out;
}

/**
 * Rows as entity.toObject() returns them: every declared non-navigation field
 * of the model, in declaration order, undefined when the query did not select
 * it. Navigations are never included (the query has no include(), so the
 * entity path never had them loaded either). Returns undefined to fall back to
 * the entity path where that cannot be reproduced exactly.
 */
function plainObjects(rows, def) {
    if (!rows || rows.length === 0) return [];
    const rowKeys = new Set(Object.keys(rows[0]));
    for (const key of rowKeys) if (isNavigation(def[key])) return undefined;
    const names = [];
    const present = [];
    const readers = [];
    for (const name in def) {
        if (name.startsWith('__')) continue;
        const d = def[name];
        if (d && (d.type === 'hasMany' || d.type === 'hasOne' || d.relationshipType === 'belongsTo')) continue;
        if (d && d.type === 'hasManyThrough') return undefined;   // toObject() exposed its navigation getter
        if (d && d.lifecycle === true) continue;                  // a hook, not data
        names.push(name);
        present.push(rowKeys.has(name));
        readers.push(plainColumnReader(d, name, def.__name));
    }
    const n = names.length;
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const o = {};
        for (let k = 0; k < n; k++) {
            const name = names[k];
            if (!present[k]) { o[name] = undefined; continue; }
            const r = readers[k];
            o[name] = r === null ? row[name] : r(row[name]);
        }
        out[i] = o;
    }
    return out;
}

class queryMethods{

    constructor(entity, context) {
        this.__entity = entity;
        this.__context = context;
        this.__queryObject = new queryScript();
        this.__useCache = false;  // Disable caching by default (opt-in with .cache())
        // Tracking follows the context's default (EF's QueryTrackingBehavior);
        // override per query with .asNoTracking() / .asTracking().
        this.__noTracking = (context && context.__queryTrackingBehavior === 'no-track');
        // Global query filters: applied once per execution unless ignored.
        this.__ignoredFilters = null;   // null = apply all; true = ignore all; Set = ignore these names
        this.__filtersApplied = false;
        // EF split query: navigation paths loaded AFTER the main query, one
        // batched (IN-list) query per level — used by thenInclude(),
        // asSplitQuery() and include() of implicit many-to-many navigations.
        this.__postIncludes = [];       // [['tags', 'category'], ['author']]
        this.__splitQuery = false;
        this.__lastSqlIncludeNav = null;
    }

    /**
     * Skip this entity's global query filters for this query (EF Core
     * IgnoreQueryFilters). With no argument ALL filters are ignored; pass an
     * array of names to ignore only those (EF 10 named filters).
     * @example db.Blog.ignoreQueryFilters().toList();              // include soft-deleted rows
     * @example db.Blog.ignoreQueryFilters(['softDelete']).toList(); // keep the tenant filter
     */
    ignoreQueryFilters(names){
        if (names === undefined || names === null || names === true) { this.__ignoredFilters = true; return this; }
        const list = Array.isArray(names) ? names : [names];
        this.__ignoredFilters = new Set(list.map(String));
        return this;
    }

    /** Append the entity's active global query filters to the WHERE (once). */
    __applyQueryFilters(){
        if (this.__filtersApplied) return;
        this.__filtersApplied = true;
        // TPH: a derived dbset always carries its discriminator predicate (EF:
        // it is part of the type mapping, NOT a query filter — IgnoreQueryFilters
        // never removes it).
        const tph = this.__entity && this.__entity.__tph;
        if (tph && tph.isDerived) {
            const hasWhere = !!(this.__queryObject.script && this.__queryObject.script.where);
            if (hasWhere) this.and(`r => r.${tph.column} == $$`, tph.value);
            else this.where(`r => r.${tph.column} == $$`, tph.value);
        }
        if (this.__ignoredFilters === true) return;
        const ctx = this.__context;
        if (!ctx || typeof ctx._queryFiltersFor !== 'function') return;
        // base-type filters apply to derived sets (EF); plus the derived type's own
        const filters = ctx._queryFiltersFor(this.__entity.__name)
            .concat(tph && tph.isDerived ? ctx._queryFiltersFor(tph.typeName) : []);
        for (const f of filters) {
            if (this.__ignoredFilters instanceof Set && this.__ignoredFilters.has(f.name)) continue;
            // Function args are resolved at query time with the context
            // (e.g. the current tenant id held on the context instance).
            const args = (f.args || []).map(a => (typeof a === 'function' ? a(ctx) : a));
            const hasWhere = !!(this.__queryObject.script && this.__queryObject.script.where);
            if (hasWhere) this.and(f.expr, ...args);
            else this.where(f.expr, ...args);
        }
    }

    /**
     * Read-only query: do NOT enter results into the change tracker (like EF
     * Core's AsNoTracking). Nothing is retained, so a read-heavy endpoint that
     * `.toList()`s a large table no longer grows the tracked set. Mutations on
     * the returned entities are not persisted (they are detached), matching EF.
     *
     * @example db.Users.asNoTracking().toList();
     */
    asNoTracking(){
        this.__noTracking = true;
        return this;
    }

    /**
     * Track this query's results even when the context defaults to no-tracking
     * (EF Core's AsTracking). Use it on the queries whose entities you intend to
     * modify and save, after setting the context to `setQueryTrackingBehavior('no-track')`.
     *
     * @example db.Users.asTracking().where(...).single();  // then edit + saveChanges()
     */
    asTracking(){
        this.__noTracking = false;
        return this;
    }

    // ---- EF Core query ergonomics: Find, Any, aggregates, ThenBy, Distinct ----

    /**
     * Find by primary key, checking the context's identity map FIRST (EF Core
     * Find/FindAsync): a tracked instance is returned without a query; otherwise
     * the row is loaded (and tracked). Returns null if not found.
     */
    async find(...ids){
        const keys = tools.primaryKeys(this.__entity);
        if (!keys.length) throw new Error(`masterrecord: find() — no primary key defined on entity '${this.__entity.__name}'`);
        const values = this.__keyValuesFromArgs(keys, ids, 'find');
        const ctx = this.__context;
        const table = this.__entity.__name;
        for (const e of ctx.__trackedEntitiesMap.values()) {
            if (e && e.__entity && e.__entity.__name === table && e.__state !== 'delete'
                && keys.every((k, i) => String(tools.dataValue(e, k)) === String(values[i]))) {
                this.__reset();
                return e;
            }
        }
        return this.findById(...values);
    }

    /** Key values from find()/findById() args: (a, b) or ({ a, b }) for composite keys. */
    __keyValuesFromArgs(keys, ids, method){
        if (keys.length === 1) {
            if (ids.length === 1 && ids[0] && typeof ids[0] === 'object' && !Array.isArray(ids[0]) && keys[0] in ids[0]) return [ids[0][keys[0]]];
            return [ids[0]];
        }
        if (ids.length === 1 && ids[0] && typeof ids[0] === 'object' && !Array.isArray(ids[0])) {
            const missing = keys.filter(k => !(k in ids[0]));
            if (missing.length) throw new Error(`masterrecord: ${method}() on '${this.__entity.__name}' needs all key values { ${keys.join(', ')} }; missing: ${missing.join(', ')}.`);
            return keys.map(k => ids[0][k]);
        }
        if (ids.length !== keys.length) throw new Error(`masterrecord: ${method}() on '${this.__entity.__name}' takes ${keys.length} key values (${keys.join(', ')}) — EF Find(a, b); received ${ids.length}.`);
        return ids;
    }

    /**
     * EF Any(): true if at least one row matches (optionally with a predicate).
     * `any('u => u.email == $$', email)` ≡ `where(...).exists()`.
     */
    async any(predicate, ...args){
        if (predicate !== undefined && predicate !== null) this.where(predicate, ...args);
        return this.exists();
    }

    /** EF Sum(): 0 for no rows. */
    async sum(field){ return this.__aggregate('SUM', field, 0); }

    /** How many different non-null values a column has among the filtered rows (COUNT(DISTINCT col)). */
    /**
     * The total length, in characters, of a text column over the filtered rows:
     * SUM(LENGTH(col)) on SQLite, SUM(CHAR_LENGTH(col)) on PostgreSQL and MySQL.
     * NULL values count as nothing; 0 for no rows.
     */
    async sumLength(field){ const n = await this.__aggregate('SUM_LENGTH', field, 0); return Number(n) || 0; }

    /**
     * The size in bytes and a slice of a binary() column, for the first row the
     * query selects (orderBy respected), without reading the whole value:
     * { size, bytes } — size is the value's full length in bytes, bytes a Buffer
     * of at most `length` bytes from `start` (0-based). null when no row matches;
     * { size: null, bytes: null } when the value is NULL.
     * SQLite LENGTH/SUBSTR over CAST(col AS BLOB); PostgreSQL OCTET_LENGTH/SUBSTRING
     * on bytea; MySQL LENGTH/SUBSTRING on BLOB.
     *
     *   const head = await db.File.where('f => f.path == $$', p).byteSlice('bytes', { length: 1048576 });
     *
     * @param {string} field
     * @param {{ start?: number, length: number }} opts
     */
    async byteSlice(field, opts = {}){
        if (!field || typeof field !== 'string') throw new TypeError('masterrecord: byteSlice(field, { length }) requires a column name.');
        const def = this.__entity[field];
        if (!def || typeof def !== 'object' || def.type === 'hasOne' || def.type === 'hasMany' || def.type === 'hasManyThrough' || def.relationshipType === 'belongsTo') {
            throw new Error(`masterrecord: byteSlice('${field}') — '${field}' is not a column of ${this.__entity.__name}.`);
        }
        const start = opts.start === undefined ? 0 : opts.start;
        const length = opts.length;
        if (!Number.isSafeInteger(start) || start < 0) throw new RangeError('masterrecord: byteSlice start must be a non-negative integer.');
        if (!Number.isSafeInteger(length) || length < 1) throw new RangeError('masterrecord: byteSlice length must be a positive integer.');
        const column = def.name || field;
        this.__applyQueryFilters();
        if (this.__queryObject.script.entityMap.length === 0) this.__queryObject.skipClause(this.__entity.__name);
        const ctx = this.__context;
        await ctx._ensureReady();
        try {
            const row = await ctx._execWithRetry(() => ctx._SQLEngine.getByteSlice(this.__queryObject, this.__entity, column, start, length));
            if (!row) return null;
            const size = row.size === null || row.size === undefined ? null : Number(row.size);
            let bytes = row.bytes === undefined ? null : row.bytes;
            // A slice past the end (or of an empty value) is empty, not NULL
            // (SQLite's SUBSTR gives NULL for an empty blob).
            if (bytes === null && size !== null) bytes = Buffer.alloc(0);
            if (bytes !== null && !Buffer.isBuffer(bytes)) {
                bytes = ArrayBuffer.isView(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Buffer.from(String(bytes), 'utf8');
            }
            return { size, bytes };
        } finally {
            this.__reset();
        }
    }

    async countDistinct(field){ const n = await this.__aggregate('COUNT_DISTINCT', field, 0); return Number(n) || 0; }
    /** EF Average(): null for no rows. */
    async avg(field){ return this.__aggregate('AVG', field, null); }
    /** EF Min(): null for no rows. */
    async min(field){ return this.__aggregate('MIN', field, null); }
    /** EF Max(): null for no rows. */
    async max(field){ return this.__aggregate('MAX', field, null); }

    async __aggregate(fn, field, emptyValue){
        // a column name, or a lambda naming one column: e => e.amount (1.44.0)
        if (typeof field === 'function' || (typeof field === 'string' && field.includes('=>'))) {
            const text = field.toString();
            const single = /^\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(text);
            if (!single || single[1] !== single[2]) throw new TypeError(`masterrecord: ${fn === 'SUM_LENGTH' ? 'sumLength' : fn.toLowerCase()}(${text}) takes a lambda that names one column, such as e => e.amount.`);
            field = single[3];
        }
        if (!field || typeof field !== 'string') throw new TypeError(`masterrecord: ${fn === 'SUM_LENGTH' ? 'sumLength' : fn.toLowerCase()}(field) requires a column name.`);
        const def = this.__entity[field];
        if (!def || typeof def !== 'object' || def.type === 'hasOne' || def.type === 'hasMany' || def.type === 'hasManyThrough') {
            throw new Error(`masterrecord: ${fn === 'SUM_LENGTH' ? 'sumLength' : fn.toLowerCase()}('${field}') — '${field}' is not a column of ${this.__entity.__name}.`);
        }
        const column = (def.relationshipType === 'belongsTo' && def.foreignKey) ? def.foreignKey : (def.name || field);
        this.__applyQueryFilters();
        if (this.__queryObject.script.entityMap.length === 0) this.__queryObject.skipClause(this.__entity.__name);
        const ctx = this.__context;
        await ctx._ensureReady();
        try {
            const v = await ctx._execWithRetry(() => ctx._SQLEngine.getAggregate(this.__queryObject, this.__entity, fn, column));
            if (v === null || v === undefined) return emptyValue;
            const n = Number(v);
            return Number.isNaN(n) ? v : n;
        } finally {
            this.__reset();
        }
    }

    /** EF Distinct(): SELECT DISTINCT over the projected columns. */
    distinct(){
        this.__queryObject.script.distinct = true;
        return this;
    }

    /**
     * Lock the rows this query reads until the transaction ends
     * (SELECT … FOR UPDATE), so two workers cannot take the same row.
     * Use it inside ctx.transaction(...) / beginTransaction(); outside one the
     * lock ends with the statement.
     *
     *   await db.transaction(async () => {
     *       const job = await db.Job.where('j => j.state == $$', 'ready')
     *           .orderBy('j => j.id').forUpdate({ skipLocked: true }).single();
     *       if (job) { job.state = 'running'; await db.saveChanges(); }
     *   });
     *
     * PostgreSQL and MySQL 8: FOR UPDATE [SKIP LOCKED | NOWAIT]; on PostgreSQL
     * only the main table is locked (FOR UPDATE OF). SQLite has no row locks:
     * a SQLite write transaction already holds the whole database, so this is
     * accepted and does nothing there.
     * noKey: PostgreSQL FOR NO KEY UPDATE — a lighter lock that still lets other
     * transactions insert rows referencing this one (FOR UPDATE on MySQL).
     * @param {{ skipLocked?: boolean, noWait?: boolean, noKey?: boolean }} [opts]
     */
    forUpdate(opts = {}){
        if (opts.skipLocked && opts.noWait) throw new Error('masterrecord: forUpdate() takes skipLocked or noWait, not both.');
        this.__queryObject.script.lock = { skipLocked: !!opts.skipLocked, noWait: !!opts.noWait, noKey: !!opts.noKey };
        return this;
    }

    /**
     * EF ThenBy / ThenByDescending: secondary sort keys after orderBy().
     * Accepts a lambda (`'u => u.name'`) or a bare column name.
     */
    thenBy(fieldOrLambda){ return this.__thenBy(fieldOrLambda, 'ASC'); }
    thenByDescending(fieldOrLambda){ return this.__thenBy(fieldOrLambda, 'DESC'); }
    __thenBy(fieldOrLambda, dir){
        const text = String(typeof fieldOrLambda === 'function' ? fieldOrLambda.toString() : fieldOrLambda).trim();
        const m = text.match(/=>\s*\w+\.(\w+)\s*;?\s*$/) || (/^\w+$/.test(text) ? [null, text] : null);
        if (!m) throw new TypeError(`masterrecord: thenBy expects a column lambda like 'u => u.name' or a column name, got ${JSON.stringify(fieldOrLambda)}`);
        const field = m[1];
        if (!this.__entity[field] || typeof this.__entity[field] !== 'object') {
            throw new Error(`masterrecord: thenBy — '${field}' is not a column of ${this.__entity.__name}.`);
        }
        const s = this.__queryObject.script;
        (s.thenBy ||= []).push({ field, dir });
        return this;
    }

    /**
     * Materialize rows as plain objects (DTO-style projection). Results are
     * not tracked. `options` are passed to entity.toObject().
     */
    async toObjectList(options){
        // Plain objects straight from the driver rows (no entity, no tracking)
        // whenever that gives exactly what entity.toObject() gave; otherwise
        // (include(), TPH, hasManyThrough) entities are built and converted.
        this.__plainMode = 'object';
        let rows;
        try { rows = await this.asNoTracking().toList(); }
        finally { this.__plainMode = null; }
        if (!rows) return [];
        return rows.map(r => (typeof r.toObject === 'function' ? r.toObject(options) : r));
    }

    // ---- Set-based writes (EF Core ExecuteUpdate / ExecuteDelete) ----------
    // One SQL statement over the rows the query selects. They bypass the
    // change tracker entirely (tracked instances are NOT refreshed — don't mix
    // them with pending tracked edits to the same rows), execute immediately,
    // and return the number of rows affected. Inside ctx.transaction() they
    // join the open transaction; otherwise each is its own autocommit statement.

    /**
     * UPDATE every row the query selects.
     * @param {Object} setters - { column: value } — values are parameterized
     *   (and run through the column's transformer); use `sql\`col + 1\`` (from
     *   `masterrecord.sql` / 'masterrecord/sql') to reference existing values
     *   (EF's SetProperty(b => b.X, b => b.X + 1)).
     * @returns {Promise<number>} rows affected
     * @example await db.Blog.where('b => b.rating < $$', 3).executeUpdate({ hidden: true, views: sql`views + 1` });
     */
    async executeUpdate(setters){
        if (!setters || typeof setters !== 'object' || Array.isArray(setters) || Object.keys(setters).length === 0) {
            throw new TypeError('masterrecord: executeUpdate(setters) expects a non-empty object of { column: value | sql`...` }.');
        }
        this.__guardExecuteQuery('executeUpdate');
        const list = [];
        for (const [col, val] of Object.entries(setters)) {
            const { f, column } = this.__writableColumn(col, 'executeUpdate');
            if (f.primary) throw new Error(`masterrecord: executeUpdate — cannot update the primary key '${col}'.`);
            const op = operationOf(val);
            if (val && typeof val === 'object' && typeof val.__rawSql === 'string') {
                list.push({ column, raw: val.__rawSql });
            } else if (op) {
                this.__checkNumericOp(op.op, f, col, 'executeUpdate');
                list.push({ column, op: op.op, value: this.__toDbValue(f, col, op.value) });
            } else {
                list.push({ column, value: this.__toDbValue(f, col, val) });
            }
        }
        return this.__runExecute(eng => eng.executeUpdate(this.__queryObject.script, this.__entity, list));
    }

    /**
     * One UPDATE that gives each row its own values: rows is [[key, { column: value }], ...], every row with the
     * same plain-value columns, the keys distinct and already in this query's where(). See context.bulkUpdate().
     */
    async __updateByKey(keyField, rows){
        this.__guardExecuteQuery('bulkUpdate');
        const key = this.__writableColumn(keyField, 'bulkUpdate').column;
        const list = Object.keys(rows[0][1]).map(col => {
            const { f, column } = this.__writableColumn(col, 'bulkUpdate');
            if (f.primary) throw new Error(`masterrecord: bulkUpdate — cannot update the primary key '${col}'.`);
            return { column, byKey: { column: key, values: rows.map(([id, values]) => [id, this.__toDbValue(f, col, values[col])]) } };
        });
        return this.__runExecute(eng => eng.executeUpdate(this.__queryObject.script, this.__entity, list));
    }

    /** { f, column } for a field name that is a real column of this entity, else a named error. */
    __writableColumn(col, method){
        const def = this.__entity;
        const f = def[col];
        if (!f || typeof f !== 'object' || f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough' || f.lifecycle === true) {
            throw new Error(`masterrecord: ${method} — '${col}' is not a column of ${def.__name}.`);
        }
        const column = (f.relationshipType === 'belongsTo' && f.foreignKey) ? f.foreignKey : (f.name || col);
        return { f, column };
    }

    /** A value as the database stores it: field transformers, and 1/0 for booleans off PostgreSQL. */
    __toDbValue(f, col, value){
        let v = value;
        if (FieldTransformer.hasTransformer(f)) v = FieldTransformer.toDatabase(v, f, this.__entity.__name, col);
        if (typeof v === 'boolean' && !this.__context.isPostgres) v = v ? 1 : 0;
        return v;
    }

    __checkNumericOp(op, f, col, method){
        if ((op === 'increment' || op === 'decrement') && !['integer', 'bigint', 'float', 'decimal'].includes(f.type)) {
            throw new Error(`masterrecord: ${method} — '${op}' needs a number column; '${col}' is ${f.type}.`);
        }
    }

    /**
     * INSERT rows, or UPDATE the row already there when a unique key matches
     * (EF's ExecuteUpsert / Prisma upsert / SQL ON CONFLICT). One statement per
     * batch, no tracker. Like executeUpdate() it writes the values as given:
     * field transformers run, db.set() does not (insert() runs it).
     *
     *   await db.Usage.upsert(
     *       { project_id: 1, window_start: hour, metric: 'tokens', value: 120 },
     *       { on: ['project_id', 'window_start', 'metric'], update: { value: 'increment' } });
     *
     * @param {object|object[]} rows   one row or many; every row has the same fields
     * @param {object} opts
     * @param {string[]} opts.on       the columns of a unique index or primary key that decide "already there"
     *                                 (MySQL uses whichever unique key matches; it is still checked here)
     * @param {string[]|object|false} [opts.update]  what an existing row gets:
     *   omitted          every inserted column but `on` takes the new value
     *   ['a', 'b']       only these take the new value
     *   { a: 'increment', b: 'max', c: 'set', d: 'ifNull' }   combine the new value with the stored one
     *   { a: { set: 0 }, b: { increment: 1 } }                  a fixed value instead of the new one
     *   false or []      keep the existing row as it is (insert only if missing)
     * @returns {Promise<number>} rows written as the database counts them (MySQL counts an updated row as 2)
     */
    async upsert(rows, opts = {}){
        const list = Array.isArray(rows) ? rows : [rows];
        if (!list.length) return 0;
        if (list.some(r => !r || typeof r !== 'object' || Array.isArray(r))) throw new TypeError('masterrecord: upsert(rows) expects an object or an array of objects.');
        const script = this.__queryObject.script;
        if (script.where || (script.and && script.and.length) || script.raw) {
            throw new Error('masterrecord: upsert() goes on the dbset itself (ctx.X.upsert(...)), not after where().');
        }
        const fields = Object.keys(list[0]);
        if (!fields.length) throw new TypeError('masterrecord: upsert() needs at least one field in each row.');
        for (const r of list) {
            const keys = Object.keys(r);
            if (keys.length !== fields.length || keys.some(k => !fields.includes(k))) {
                throw new Error(`masterrecord: upsert() — every row needs the same fields (${fields.join(', ')}).`);
            }
        }
        const cols = fields.map(k => ({ field: k, ...this.__writableColumn(k, 'upsert') }));
        const on = Array.isArray(opts.on) ? opts.on : (typeof opts.on === 'string' ? [opts.on] : null);
        if (!on || !on.length) throw new Error("masterrecord: upsert() needs { on: ['column', ...] } — the unique columns that decide whether a row is already there.");
        const conflict = on.map(k => {
            const c = cols.find(x => x.field === k);
            if (!c) throw new Error(`masterrecord: upsert() — '${k}' in on: must be one of the row's fields.`);
            return c.column;
        });
        const updates = [];
        const addUpdate = (field, spec) => {
            const c = cols.find(x => x.field === field) || { field, ...this.__writableColumn(field, 'upsert') };
            if (on.includes(field)) throw new Error(`masterrecord: upsert() — '${field}' is in on:, so it cannot also be updated.`);
            if (spec && typeof spec === 'object' && typeof spec.__rawSql === 'string') { updates.push({ column: c.column, source: 'raw', raw: spec.__rawSql }); return; }
            const fixed = operationOf(spec);
            if (fixed) {
                this.__checkNumericOp(fixed.op, c.f, field, 'upsert');
                updates.push({ column: c.column, op: fixed.op, source: 'constant', value: this.__toDbValue(c.f, field, fixed.value) });
                return;
            }
            const op = spec === true ? 'set' : spec;
            if (typeof op !== 'string' || !SET_OPS.includes(op)) {
                throw new Error(`masterrecord: upsert() — update.${field} must be one of ${SET_OPS.map(o => `'${o}'`).join(', ')}, { set: value } or sql\`...\`.`);
            }
            if (!cols.some(x => x.field === field)) throw new Error(`masterrecord: upsert() — update.${field}: '${op}' uses the new row's value, but the rows have no '${field}'. Use { ${op}: value }.`);
            this.__checkNumericOp(op, c.f, field, 'upsert');
            updates.push({ column: c.column, op, source: 'incoming' });
        };
        if (opts.update === undefined) {
            for (const c of cols) if (!on.includes(c.field) && !c.f.primary) addUpdate(c.field, 'set');
        } else if (opts.update === false) {
            // keep the existing row
        } else if (Array.isArray(opts.update)) {
            for (const k of opts.update) addUpdate(k, 'set');
        } else if (opts.update && typeof opts.update === 'object') {
            for (const [k, spec] of Object.entries(opts.update)) addUpdate(k, spec);
        } else {
            throw new TypeError('masterrecord: upsert() — update: must be a list of fields, an object, or false.');
        }
        const values = list.map(r => cols.map(c => this.__toDbValue(c.f, c.field, r[c.field] === undefined ? null : r[c.field])));
        const ctx = this.__context;
        const db = ctx.isSQLite ? 'sqlite' : ctx.isMySQL ? 'mysql' : ctx.isPostgres ? 'postgres' : null;
        if (!db) throw new Error('masterrecord: upsert() supports SQLite, MySQL and PostgreSQL.');
        // Stay well under each engine's parameter limit (SQLite 32766, PostgreSQL 65535).
        const perBatch = Math.max(1, Math.floor(30000 / cols.length));
        return this.__runExecute(async eng => {
            let written = 0;
            for (let i = 0; i < values.length; i += perBatch) {
                const { sql, params } = upsertSql(db, this.__entity.__name, cols.map(c => c.column), values.slice(i, i + perBatch), conflict, updates);
                written += eng.affectedRows(await eng._runWithParams(sql, params));
            }
            return written;
        });
    }

    /**
     * INSERT a row now, WITHOUT the change tracker (an untracked set operation,
     * like executeUpdate / executeDelete / upsert). Nothing is added to the
     * tracker and saveChanges() is not called, so other pending changes on the
     * context stay pending and unsaved, and a bad pending row elsewhere cannot
     * fail this write.
     *
     * The row goes through the same preparation as add() + saveChanges():
     * validators and .set() of the given fields, beforeSave/afterSave hooks,
     * declared defaults, created_at/updated_at, required-field checks, type
     * checks and coercion, field transformers, the TPH discriminator, and the
     * engine's own single-row INSERT.
     *
     *   const row = await db.AuditEvent.insert({ actor_id: 7, action: 'login' });
     *   row.id   // the new id
     *
     * Inside ctx.transaction() it joins the open transaction (under a savepoint,
     * so a failed insert the caller catches does not abort the transaction on
     * PostgreSQL). Database errors (unique violation, NOT NULL, …) are thrown
     * as the driver raised them.
     *
     * @param {object|object[]} rows  a plain object (or entity instance) of
     *   { column: value }; an array inserts each row in order, all or nothing
     * @returns {Promise<object|object[]>} the inserted row as stored, read back
     *   by its key — model columns only, like toObjectList() — or an array of them
     */
    async insert(rows){
        const many = Array.isArray(rows);
        const list = many ? rows : [rows];
        if (list.some(r => !r || typeof r !== 'object' || Array.isArray(r))) {
            throw new TypeError('masterrecord: insert(row) expects an object or an array of objects.');
        }
        const script = this.__queryObject.script;
        if (script.where || (script.and && script.and.length) || script.raw) {
            throw new Error('masterrecord: insert() goes on the dbset itself (ctx.X.insert(...)), not after where().');
        }
        // Every row is checked before anything is written.
        const carriers = list.map(r => this.__insertCarrier(r));
        if (!carriers.length) return [];
        const ctx = this.__context;
        return this.__runExecute(async eng => {
            const inTx = typeof eng.inTransaction === 'function' && eng.inTransaction();
            const insertAll = async () => {
                const out = [];
                for (const c of carriers) out.push(await this.__insertCarrierRow(eng, c));
                return many ? out : out[0];
            };
            if (!inTx) return carriers.length > 1 ? ctx._inOwnTransaction(insertAll) : insertAll();
            if (typeof eng.savepoint !== 'function') return insertAll();
            const sp = ctx._nextSavepoint('mr_sp');
            await eng.savepoint(sp);
            try {
                const out = await insertAll();
                await eng.releaseSavepoint(sp);
                return out;
            } catch (error) {
                try { await eng.rollbackToSavepoint(sp); } catch (_) { /* keep the original error */ }
                throw error;
            }
        });
    }

    /**
     * A detached insert carrier for one row: an own-property object shaped like
     * an added entity (what insertManager and the engines read). Refuses keys
     * that are not columns. Never tracked.
     */
    __insertCarrier(row){
        const def = this.__entity;
        const carrier = {};
        for (const key of Object.keys(row)) {
            if (key.startsWith('__')) continue;
            const value = row[key];
            if (typeof value === 'function') continue;   // an unset field of a class instance resolves to its definition method
            let field = key;
            const f = def[key];
            if (!f || typeof f !== 'object') {
                // A belongsTo foreign-key column (`author_id`) stands for its navigation (`Author`).
                const nav = Object.keys(def).find(k => !k.startsWith('__') && def[k] && def[k].relationshipType === 'belongsTo' && def[k].foreignKey === key);
                if (nav) field = nav;
                else this.__writableColumn(key, 'insert');   // throws "'x' is not a column of T"
            } else {
                this.__writableColumn(key, 'insert');
            }
            const fd = def[field];
            if (fd.relationshipType === 'belongsTo' && value && typeof value === 'object') {
                // A parent object on a belongsTo: take its key; never insert it here.
                const parentSet = this.__context && this.__context._dbsetByName(fd.foreignTable);
                const parentDef = value.__entity || (parentSet && parentSet.__entity);
                const pkVal = parentDef ? tools.dataValue(value, tools.getPrimaryKeyObject(parentDef)) : undefined;
                if (value.__state === 'insert' || pkVal === undefined || pkVal === null || typeof pkVal === 'function') {
                    throw new Error(`masterrecord: insert() — '${key}' is an unsaved ${parentDef ? parentDef.__name : fd.foreignTable}; save it first or pass its key.`);
                }
                carrier[field] = pkVal;
            } else {
                carrier[field] = value;
            }
        }
        // TPH: the row carries this set's discriminator (as add() does).
        if (def.__tph) carrier[def.__tph.column] = def.__tph.value;
        for (const [k, v] of Object.entries({ __state: 'insert', __entity: def, __context: this.__context, __name: def.__name, __dirtyFields: Object.keys(carrier) })) {
            Object.defineProperty(carrier, k, { value: v, writable: true, enumerable: false, configurable: true });
        }
        return carrier;
    }

    /** INSERT one carrier through the engine's single-row path; returns the stored row. */
    async __insertCarrierRow(eng, carrier){
        const def = this.__entity;
        const ctx = this.__context;
        const hook = (name) => (def[name] && def[name].lifecycle === true && typeof def[name].method === 'function') ? def[name].method : null;
        const beforeSave = hook('beforeSave');
        if (beforeSave) await beforeSave.call(carrier);
        // Validators and .set() of each given field, as the .new() setters apply them.
        for (const key of Object.keys(carrier)) {
            const fd = def[key];
            if (!fd || typeof fd !== 'object' || fd.lifecycle === true) continue;
            runFieldValidators(fd, carrier[key]);
            if (typeof fd.set === 'function') {
                carrier[key] = fd.set(carrier[key]);
                tools.noteSetterResult(carrier, key, carrier[key]);
            }
        }
        // Defaults, timestamps, required fields, belongsTo keys — insertManager's
        // own preparation, with a private error model (the context's modelState()
        // is not touched).
        const manager = new insertManager(eng, { isValid: true, errors: [] }, ctx.__entities);
        const clean = await manager.prepareInsertModel(carrier);
        // An unset belongsTo must not borrow the key of some tracked entity
        // (the SQLite/MySQL builders fall back to the tracker for it).
        clean.__context = UNTRACKED;
        const result = await eng.insert(clean);
        const key = {};
        for (const k of tools.primaryKeys(def)) {
            const given = clean[k];
            key[k] = (given !== undefined && given !== null && typeof given !== 'function') ? given : (def[k].auto === true ? result.id : undefined);
            carrier[k] = key[k];
        }
        const row = await this.__readInsertedRow(key) || this.__insertedFallback(clean, key);
        const afterSave = hook('afterSave');
        if (afterSave) await afterSave.call(carrier);
        return row;
    }

    /** The just-inserted row, read back by its key (no tracking, no query filters). */
    async __readInsertedRow(key){
        const keys = Object.keys(key);
        if (!keys.length || keys.some(k => key[k] === undefined || key[k] === null)) return null;
        const q = new queryMethods(this.__entity, this.__context).asNoTracking().ignoreQueryFilters();
        keys.forEach((k, i) => (i === 0 ? q.where(`r => r.${k} == $$`, key[k]) : q.and(`r => r.${k} == $$`, key[k])));
        const rows = await q.toList();
        const r = rows && rows[0];
        if (!r) return null;
        const out = typeof r.toObject === 'function' ? r.toObject({ includeRelationships: false }) : { ...r };
        // toObject() leaves out belongsTo; the row's foreign-key columns are its own columns.
        for (const [nav, f] of Object.entries(this.__entity)) {
            if (nav.startsWith('__') || !f || f.relationshipType !== 'belongsTo') continue;
            const fk = f.foreignKey || nav;
            if (!(fk in out)) out[fk] = tools.foreignKeyValue(r, nav) ?? null;
        }
        return out;
    }

    /** When the row cannot be read back (no usable key): the values written. */
    __insertedFallback(clean, key){
        const def = this.__entity;
        const out = {};
        for (const k of Object.keys(def)) {
            const f = def[k];
            if (k.startsWith('__') || !f || typeof f !== 'object' || f.lifecycle === true) continue;
            if (f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough') continue;
            if (f.relationshipType === 'belongsTo') { out[f.foreignKey || k] = tools.foreignKeyValue(clean, k) ?? null; continue; }
            if (clean[k] !== undefined && typeof clean[k] !== 'function') out[k] = clean[k];
        }
        return Object.assign(out, key);
    }

    /**
     * DELETE every row the query selects (one statement, no loading, no tracker).
     * @returns {Promise<number>} rows affected
     * @example await db.Session.where('s => s.expiresAt < $$', now).executeDelete();
     */
    async executeDelete(){
        this.__guardExecuteQuery('executeDelete');
        return this.__runExecute(eng => eng.executeDelete(this.__queryObject.script, this.__entity));
    }

    __guardExecuteQuery(name){
        const s = this.__queryObject.script;
        if (s.raw) throw new Error(`masterrecord: ${name}() cannot be combined with raw().`);
        if (s.include && s.include.length) throw new Error(`masterrecord: ${name}() does not support include() — filter on the table's own columns.`);
        // Global query filters apply to set-based writes too (EF applies them to
        // ExecuteUpdate/ExecuteDelete): a soft-delete filter keeps deleted rows
        // out of a bulk update; a tenant filter scopes a bulk delete.
        this.__applyQueryFilters();
        // Bootstrap the alias/entityMap when no clause was chained (same as count()).
        if (s.entityMap.length === 0) this.__queryObject.skipClause(this.__entity.__name);
    }

    async __runExecute(fn){
        const ctx = this.__context;
        await ctx._ensureReady();
        const run = async () => {
            const affected = await fn(ctx._SQLEngine);
            ctx._queryCache.invalidateTable(this.__entity.__name);
            return affected;
        };
        try {
            // Inside a user transaction (this context's, or the one another context
            // on the connection opened around us) it runs there; otherwise it waits
            // for the other units of work on the shared connection.
            return await ctx._unitOfWork(() => ctx._execWithRetry(run));
        } finally {
            this.__reset();
        }
    }

    /**
     * Do this query's rows replace the context's clean copy of the row? Only when
     * each row is a whole entity row: not raw() SQL, not a select() projection (a
     * partial row must not replace the entity), and not a full-text search (each
     * row carries a per-query __rank).
     */
    /**
     * Which plain-row mode (if any) this toList() runs in. Only where plain
     * objects reproduce the entity path's values exactly: no include()
     * (navigations would be loaded), no TPH (the row's type picks the model).
     */
    __plainModeFor(){
        const s = this.__queryObject.script;
        const mode = this.__plainMode === 'object' ? 'object'
            : (this.__noTracking && s.select ? 'rows' : null);
        if (!mode) return null;
        if ((s.include && s.include.length) || (this.__postIncludes && this.__postIncludes.length)) return null;
        if (this.__entity && this.__entity.__tph) return null;
        return mode;
    }

    __identityResolvable(){
        const s = this.__queryObject.script;
        return !this.__noTracking && !s.raw && !s.select && !s.search;
    }

    // build a single entity
    __singleEntityBuilder(dataModel, resolvable = this.__identityResolvable()){
        const $that = this;
        if(dataModel){
            // TPH: materialize the row as its DERIVED type when the discriminator
            // names one (EF returns Cat/Dog instances from the Animal set).
            let def = $that.__entity;
            const tph = def && def.__tph;
            if (tph && tph.derived && dataModel[tph.column] !== undefined && dataModel[tph.column] !== null) {
                const derived = tph.derived.get(String(dataModel[tph.column]));
                if (derived) def = derived;
            }
            // A query returns the row as the database has it now, as a new object.
            // The clean copy this read replaces is released, so a context holds one
            // clean copy per row however often it re-reads (memory follows the rows,
            // not the reads). An instance with pending changes stays tracked.
            if (resolvable) $that.__context.__releaseCleanCopy(def, dataModel);
            const ent = new entityTrackerModel();
            const mod = ent.build(dataModel, def, $that.__context);
            mod.__state = "track";
            if ($that.__noTracking) {
                // AsNoTracking: flag it so a later mutation won't enqueue a write
                // (__markDirty ignores no-tracking entities) and never track it.
                mod.__noTracking = true;
            } else {
                if (!resolvable) {
                    // Projection / raw / search row: tracked as before, but kept
                    // out of the identity index so it never stands in for the
                    // whole entity.
                    Object.defineProperty(mod, '__noIdentity', { value: true, enumerable: false, writable: true, configurable: true });
                }
                $that.__context.__track(mod);
            }
            return mod;
        }else{
            return null;
        }
    }

    // build multiple entities
    __multipleEntityBuilder(entityValue){
        const $that = this;
        const listArray = [];
        if(entityValue){
            const resolvable = $that.__identityResolvable();
            for(let i = 0; i < entityValue.length; i++){
                listArray.push($that.__singleEntityBuilder(entityValue[i], resolvable));
             }
             return listArray;
        }else{
            return null;
        }
    }

    __reset(){
        this.__plainMode = null;
        this.__queryObject.reset();
        this.__filtersApplied = false;
        this.__ignoredFilters = null;
        this.__postIncludes = [];
        this.__splitQuery = false;
        this.__lastSqlIncludeNav = null;
        this.__groupBy = null;
        this.__picks = null;
    }


    // do join on two tables = inner join
    // These operators are not implemented yet. They used to be empty bodies
    // returning undefined, so chaining off them threw a bare TypeError far
    // from the call site. Fail loudly and explain the alternative instead.
    /**
     * INNER JOIN another dbset or query on a pair of columns, then pick columns
     * from any table (plain rows, not tracked). See QueryLanguage/joinQuery.js.
     *
     *   await ctx.Card.where('c => c.id == $$', id)
     *       .join(ctx.Board, 'c => c.board_id', 'b => b.id')
     *       .pick('c => c.title', { room: 'b => b.room_id' })
     *       .toList();
     */
    join(other, leftKey, rightKey){
        return new JoinQuery(this).join(other, leftKey, rightKey);
    }

    /**
     * EF Core `GroupBy(x => x.status)` — group the filtered rows by one or more
     * columns, then project aggregates with `.aggregate({...})`:
     *
     *   await db.Order.where('o => o.year == $$', 2026)
     *       .groupBy('o => o.status')
     *       .aggregate({ n: 'count', total: ['sum', 'amount'], avg: ['avg', 'amount'] },
     *                  { having: { n: ['>', 1] }, orderBy: [['total', 'desc']] });
     *   // -> [{ status: 'paid', n: 12, total: 980, avg: 81.6 }, ...]
     *
     * Translates to `SELECT <groups>, <aggregates> ... GROUP BY ... [HAVING] [ORDER BY]`
     * on every engine (EF's GroupBy + Select(g => new { g.Key, g.Count(), g.Sum() })).
     * Global query filters and where()/and() apply; take()/skip() page the groups.
     */
    groupBy(...fields){
        const cols = fields.flat().map(f => this.__columnNameFrom(f, 'groupBy'));
        if (!cols.length) throw new Error('masterrecord: groupBy() requires at least one column, e.g. groupBy("o => o.status").');
        this.__groupBy = cols;
        return this;
    }

    /**
     * The `when` of a conditional aggregate: { metric: 'tokens', status: ['ok', 'warn'], gone: null }
     * -> SUM(CASE WHEN metric = ? AND status IN (?, ?) AND gone IS NULL THEN col END).
     */
    __aggregateWhen(when, alias){
        if (!when || typeof when !== 'object' || Array.isArray(when) || !Object.keys(when).length) {
            throw new Error(`masterrecord: aggregate '${alias}' — when: needs an object of { column: value }.`);
        }
        return Object.entries(when).map(([field, value]) => {
            const { f, column } = this.__writableColumn(field, `aggregate '${alias}' when`);
            if (Array.isArray(value)) {
                if (!value.length) throw new Error(`masterrecord: aggregate '${alias}' — when.${field} is an empty list.`);
                return { column, value: value.map(v => this.__toDbValue(f, field, v)) };
            }
            return { column, value: value === null || value === undefined ? null : this.__toDbValue(f, field, value) };
        });
    }

    /** Terminal for groupBy(): project aggregates per group (see groupBy()). */
    async aggregate(spec, opts = {}){
        if (!this.__groupBy || !this.__groupBy.length) throw new Error('masterrecord: aggregate() must follow groupBy().');
        if (!spec || typeof spec !== 'object' || !Object.keys(spec).length) throw new Error('masterrecord: aggregate({ alias: "count" | [fn, column] }) requires at least one aggregate.');
        const FN = { count: 'COUNT', countdistinct: 'COUNT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX' };
        const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
        const aggs = [];
        for (const [alias, def] of Object.entries(spec)) {
            if (!ident.test(alias)) throw new Error(`masterrecord: aggregate alias '${alias}' must be an identifier.`);
            if (this.__groupBy.some(g => g.column === alias)) throw new Error(`masterrecord: aggregate alias '${alias}' collides with a group column.`);
            let fn, column = null, extra = null;
            if (typeof def === 'string') { fn = def; }
            else if (Array.isArray(def)) { [fn, column, extra] = def; }
            else throw new Error(`masterrecord: aggregate '${alias}' must be 'count' or [fn, column].`);
            fn = String(fn).toLowerCase();
            if (!FN[fn]) throw new Error(`masterrecord: unknown aggregate '${fn}' for '${alias}' (count, countDistinct, sum, avg, min, max).`);
            if (fn === 'countdistinct' && !column) throw new Error(`masterrecord: aggregate '${alias}' — countDistinct needs a column: ['countDistinct', 'x => x.user_id'].`);
            if (fn !== 'count' || column) column = this.__columnNameFrom(column, 'aggregate').column;
            const when = extra && extra.when !== undefined ? this.__aggregateWhen(extra.when, alias) : null;
            if (extra && Object.keys(extra).some(k => k !== 'when')) throw new Error(`masterrecord: aggregate '${alias}' — the third element takes { when: { column: value } } only.`);
            aggs.push({ alias, fn: FN[fn], column, distinct: fn === 'countdistinct', when });
        }
        const having = [];
        for (const [alias, cond] of Object.entries(opts.having || {})) {
            const agg = aggs.find(a => a.alias === alias);
            if (!agg) throw new Error(`masterrecord: having refers to unknown aggregate '${alias}'.`);
            const [op, value] = Array.isArray(cond) ? cond : ['==', cond];
            const ops = { '==': '=', '=': '=', '!=': '<>', '<>': '<>', '>': '>', '>=': '>=', '<': '<', '<=': '<=' };
            if (!ops[op]) throw new Error(`masterrecord: having operator '${op}' not supported (==, !=, >, >=, <, <=).`);
            having.push({ agg, op: ops[op], value });
        }
        const orderBy = (opts.orderBy || []).map(o => {
            const [name, dir] = Array.isArray(o) ? o : [o, 'asc'];
            const known = aggs.some(a => a.alias === name) || this.__groupBy.some(g => g.column === name);
            if (!known) throw new Error(`masterrecord: orderBy '${name}' must be a group column or an aggregate alias.`);
            return { name, desc: String(dir).toLowerCase() === 'desc' };
        });
        this.__applyQueryFilters();
        if (this.__queryObject.script.entityMap.length === 0) this.__queryObject.skipClause(this.__entity.__name);
        const ctx = this.__context;
        await ctx._ensureReady();
        try {
            const groups = this.__groupBy;
            const rows = await ctx._execWithRetry(() => ctx._SQLEngine.getGrouped(this.__queryObject, this.__entity, groups, aggs, having, orderBy));
            return (rows || []).map(r => {
                const o = {};
                for (const g of groups) o[g.field] = r[g.column];
                for (const a of aggs) { const v = r[a.alias]; const n = Number(v); o[a.alias] = (v === null || v === undefined) ? null : (Number.isNaN(n) ? v : n); }
                return o;
            });
        } finally {
            this.__reset();
        }
    }

    /** { field, column } for a lambda ('o => o.status') or bare column name; validates it is a scalar column. */
    __columnNameFrom(query, method){
        const field = /=>/.test(String(query)) ? readColumn(query, method).field : this.__navNameFrom(query);
        const def = field ? this.__entity[field] : null;
        if (!def || typeof def !== 'object' || def.type === 'hasOne' || def.type === 'hasMany' || def.type === 'hasManyThrough') {
            throw new Error(`masterrecord: ${method}('${field}') — '${field}' is not a column of ${this.__entity.__name}.`);
        }
        const column = (def.relationshipType === 'belongsTo' && def.foreignKey) ? def.foreignKey : (def.name || field);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) throw new Error(`masterrecord: ${method} — invalid column '${column}'.`);
        return { field, column };
    }

    /**
     * The columns of each row as plain objects, not tracked: lambdas
     * ('c => c.title') or an object naming them. Of a text column it can take
     * the first characters or the length, worked out by the database, so a
     * list never loads whole texts:
     *
     *   await ctx.Card.where('c => c.board_id == $$', id).orderBy('c => c.position').take(50)
     *       .pick('c => c.id', 'c => c.title', { preview: 'c => c.story.slice(0, 300)', size: 'c => c.story.length' })
     *       .toList();
     *
     * Ends in toList(), single() or first(). After join() it takes columns of every table.
     */
    pick(...specs){
        this.__picks = readPicks(specs).map(p => {
            const { column } = this.__columnNameFrom(p.field, 'pick');
            checkPart(p.part, this.__entity[p.field], p.field);
            return { ...p, column };
        });
        return this;
    }

    /** The rows of a query with pick(). */
    async __pickedRows(){
        const ctx = this.__context, script = this.__queryObject.script;
        try {
            if (script.raw || script.select || (script.include && script.include.length) || this.__postIncludes.length || this.__useCache) {
                throw new Error('masterrecord: pick() cannot be combined with raw(), select(), include() or cache().');
            }
            await ctx._ensureReady();
            const engine = ctx._SQLEngine;
            const db = ctx.isSQLite ? 'sqlite' : ctx.isMySQL ? 'mysql' : 'postgres';
            const quote = (n) => (db === 'postgres' ? `"${n}"` : db === 'mysql' ? `\`${n}\`` : `[${n}]`);
            const alias = engine.getEntity(this.__entity.__name, script.entityMap);
            script.pick = this.__picks.map(p => `${pickSql(`${alias}.${quote(p.column)}`, p.part, db)} AS ${quote(p.name)}`).join(', ');
            const { query, params } = engine.buildQuery(script, this.__entity, ctx);
            const rows = await ctx._execWithRetry(() => engine.selectRows(query, params));
            return rows.map(r => Object.fromEntries(this.__picks.map(p => [p.name, pickValue(r[p.name], p.part, this.__entity[p.field], this.__entity.__name, p.field)])));
        } finally {
            this.__reset();
        }
    }

    /** LEFT JOIN: like join(), keeping rows with no match (the joined columns are null). */
    leftJoin(other, leftKey, rightKey){
        return new JoinQuery(this).leftJoin(other, leftKey, rightKey);
    }

    ______orderByCount(query,  ...args){
        let str = query.toString();
        str = this.__validateAndCollectParameters(str, args, 'orderByCount');
        this.__queryObject.orderByCount(str, this.__entity.__name);
        return this;
    }

    ______orderByCountDescending(query,  ...args){
        let str = query.toString();
        str = this.__validateAndCollectParameters(str, args, 'orderByCountDescending');
        this.__queryObject.orderByCountDesc(str, this.__entity.__name);
        return this;
    }

    orderBy(query,  ...args){
        let str = query.toString();
        str = this.__validateAndCollectParameters(str, args, 'orderBy');
        this.__queryObject.orderBy(str, this.__entity.__name);
        return this;
    }

    orderByDescending(query,  ...args){
        let str = query.toString();
        str = this.__validateAndCollectParameters(str, args, 'orderByDescending');
        this.__queryObject.orderByDesc(str, this.__entity.__name);
        return this;
    }

    /**
     * Enable query result caching for this query
     * Use for frequently accessed, rarely changed data (categories, settings, etc.)
     * Cache is shared across all context instances and invalidated on saveChanges()
     *
     * @example
     * // Cache this query result
     * const categories = db.Categories.cache().toList();
     *
     * // Without .cache(), always hits database (default)
     * const user = db.User.findById(1);
     */
    cache() {
        this.__useCache = true;
        return this;
    }

    raw(query){
        this.__queryObject.raw(query);
        return this;
    }

    /* WHERE and AND work together its a way to add to the WHERE CLAUSE DYNAMICALLY */
    and(query,  ...args){
        let str = query.toString();
        // Transform .includes() syntax to .any() syntax
        const transformResult = this.__transformIncludes(str, args);
        str = transformResult.query;
        args = transformResult.args;
        str = this.__validateAndCollectParameters(str, args, 'and');
        this.__queryObject.and(str, this.__entity.__name);
        return this;
    }

    where(query,  ...args){
        let str = query.toString();
        // Transform .includes() syntax to .any() syntax
        const transformResult = this.__transformIncludes(str, args);
        str = transformResult.query;
        args = transformResult.args;
        str = this.__validateAndCollectParameters(str, args, 'where');
        this.__queryObject.where(str, this.__entity.__name);
        return this;
    }

    // when you dont want to use lazy loading and want it called at that moment
    //Eagerly loading
    include(query,  ...args){
        // Implicit many-to-many (manyToMany()) and split-query mode load the
        // navigation AFTER the main query, batched per level (EF AsSplitQuery).
        const nav = this.__navNameFrom(query);
        const def = nav ? this.__entity[nav] : null;
        // EF applies global query filters to included navigations too: when the
        // target entity has active filters, load it through the split loader
        // (the dbset query applies them; ignoreQueryFilters() propagates).
        const targetOf = (d) => !d || typeof d !== 'object' ? null
            : d.relationshipType === 'belongsTo' ? d.foreignTable
            : d.type === 'hasManyThrough' ? (d.targetTable || null)
            : (d.foreignTable || nav);
        const targetHasFilters = (t) => !!(t && this.__context && typeof this.__context._queryFiltersFor === 'function' && this.__context._queryFiltersFor(t).length > 0);
        if ((def && typeof def === 'object' && def.implicitJoin) || this.__splitQuery || targetHasFilters(targetOf(def))) {
            if (args && args.length) throw new Error('masterrecord: include() parameters are not supported for split-query / many-to-many includes; filter with where() on the result or use a query filter.');
            this.__postIncludes.push([nav]);
            return this;
        }
        let str = query.toString();
        str = this.__validateAndCollectParameters(str, args, 'include');
        this.__queryObject.include(str, this.__entity.__name);
        this.__lastSqlIncludeNav = nav;
        return this;
    }

    /**
     * EF Core `ThenInclude`: load the next navigation level of the preceding
     * include() — `db.Post.include('p => p.tags').thenInclude('t => t.category')`.
     * Implemented as EF's split query: after the main query, ONE batched query
     * (IN on the parent keys) per level, on every engine, so there is no
     * cartesian explosion and no N+1. Works for belongsTo, hasOne, hasMany,
     * hasManyThrough and manyToMany at any depth; chain thenInclude() again
     * for deeper levels.
     */
    thenInclude(query){
        const nav = this.__navNameFrom(query);
        if (!nav) throw new Error('masterrecord: thenInclude() expects a navigation, e.g. thenInclude("t => t.category") or thenInclude("category").');
        if (this.__postIncludes.length) {
            this.__postIncludes[this.__postIncludes.length - 1].push(nav);
        } else if (this.__lastSqlIncludeNav) {
            // The root was an eager (SQL) include: continue from its hydrated
            // values; levels that were not hydrated are batch-loaded.
            this.__postIncludes.push([this.__lastSqlIncludeNav, nav]);
        } else {
            throw new Error('masterrecord: thenInclude() must follow include().');
        }
        return this;
    }

    /**
     * EF Core `AsSplitQuery`: load every include() of this query with a
     * separate batched query per navigation instead of one joined SQL
     * statement. Call it BEFORE include().
     */
    asSplitQuery(){
        if (this.__lastSqlIncludeNav) throw new Error('masterrecord: asSplitQuery() must be called before include().');
        this.__splitQuery = true;
        return this;
    }

    /** Navigation name from 'p => p.tags', 'p => p.tags.select(...)', or 'tags'. */
    __navNameFrom(query){
        if (query === undefined || query === null) return null;
        const s = typeof query === 'function' ? query.toString() : String(query);
        const m = s.match(/=>\s*\(?\s*[A-Za-z_$][\w$]*\s*\)?\s*\.\s*([A-Za-z_$][\w$]*)/);
        if (m) return m[1];
        const bare = s.trim().match(/^([A-Za-z_$][\w$]*)/);
        return bare ? bare[1] : null;
    }

    /** Run the split-query include paths on the materialized result (list or single). */
    async __runPostIncludes(result){
        const paths = this.__postIncludes;
        if (!paths || !paths.length) return;
        const roots = Array.isArray(result) ? result : (result ? [result] : []);
        if (!roots.length) return;
        const run = new Map();   // navigations this query has loaded (see __batchLoadNavigation)
        for (const path of paths) {
            let level = roots;
            for (const nav of path) {
                level = await this.__context.__batchLoadNavigation(level, nav, { ignoredFilters: this.__ignoredFilters, run });
                if (!level.length) break;
            }
        }
    }

    // only takes a array of selected items
    select(query,  ...args){
        let str = query.toString();
        const changed = /\.\s*[A-Za-z_$][\w$]*\s*\.\s*(length|slice|substring|substr)\b/.exec(str);
        if(changed) throw new Error(`masterrecord: select() takes columns as they are; for .${changed[1]} use pick({ name: 'c => c.col.${changed[1] === 'length' ? 'length' : 'slice(0, 300)'}' }).`);
        str = this.__validateAndCollectParameters(str, args, 'select');
        this.__queryObject.select(str, this.__entity.__name);
        return this;
    }

    /**
     * Full-text search across one or more columns.
     *
     * The schema must already have a full-text index created in a migration
     * via `schema.createFullTextIndex({ tableName, columns })`. The runtime
     * search uses FTS5 MATCH on SQLite, tsvector @@ on Postgres, and
     * MATCH AGAINST on MySQL. Each row gets a `__rank` field for ordering.
     *
     * Composes with .where(), .take(), .skip(), .orderBy(). If no .orderBy()
     * is chained, results come back ordered by rank descending.
     *
     * @param {object|string} opts - Either { in: [columns], query: 'terms' }
     *   or a bare string (which searches every column declared in the
     *   nearest createFullTextIndex — caller is responsible for matching).
     * @param {string[]} [opts.in] - Columns to search. Required.
     * @param {string} [opts.query] - Search terms.
     * @param {boolean} [opts.prefix=false] - Match words by how they begin, for a
     *   search box: 'sec rev' finds "Security review". Every word must be found.
     *   The query is plain words on every engine; signs are left out. On Postgres
     *   the index must be made with `config: 'simple'` (stemmed words cannot be
     *   matched by their beginning).
     * @param {string} [opts.config] - Postgres only: the text-search config the
     *   index was made with. Default: the database's own, or 'simple' with `prefix`.
     *
     * @example
     * await ctx.MemoryDoc
     *     .search({ in: ['title', 'body'], query: 'auth login' })
     *     .where(d => d.workspace_id == ctx.$$, wid)
     *     .take(10)
     *     .toList();
     */
    search(opts){
        let columns, query, prefix = false, config = null;
        if (typeof opts === 'string') {
            // Bare string form requires the caller to declare columns elsewhere;
            // we currently require explicit `in:` to keep the API honest.
            throw new Error('search() requires { in: [columns], query: \'terms\' }. Bare-string form is reserved for a future declarative API.');
        } else if (opts && typeof opts === 'object') {
            columns = opts.in;
            query = opts.query;
            prefix = opts.prefix ?? false;
            config = opts.config ?? null;
        }
        if (!Array.isArray(columns) || columns.length === 0) {
            throw new Error('search() requires `in: [columns]` to be a non-empty array');
        }
        if (typeof query !== 'string' || query.length === 0) {
            throw new Error('search() requires `query` to be a non-empty string');
        }
        if (typeof prefix !== 'boolean') {
            throw new Error('search() requires `prefix` to be true or false');
        }
        // The config is written into the SQL text, so it may only be a name.
        if (config !== null && !(typeof config === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(config))) {
            throw new Error('search() requires `config` to be the name of a text-search configuration');
        }

        // Stash the config on the script; engine buildQuery turns this into
        // the right FTS predicate at SQL-generation time.
        this.__queryObject.script.search = {
            columns: columns.slice(),
            query,
            // The plain words of a prefix search; each engine writes them its own way.
            prefix: prefix ? (query.normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu) || []) : null,
            config,
        };
        return this;
    }

    take(number){
        this.__queryObject.script.take = validateRowCount(number, 'take');
        return this;
    }

    skip(number){
        this.__queryObject.script.skip = validateRowCount(number, 'skip');
        return this;
    }

    
    // ------------------------------- FUNCTIONS THAT MAKE THE SQL CALL START FROM HERE ON -----------------------------------------------------
    // ---------------------------------------------------------------------------------------------------------------------------------------

    async count(query,  ...args){
        if(query){
            let str = query.toString();
            str = this.__validateAndCollectParameters(str, args, 'count');
            this.__queryObject.count(str, this.__entity.__name);
        }

        // Global query filters (soft delete / tenant) apply to counts too.
        this.__applyQueryFilters();

        // Bootstrap the entityMap if no prior clause was chained. Without
        // this, a plain `.count()` produced empty FROM/alias on SQLite and
        // silently returned 1 (the row count of a no-FROM SELECT). `.single()`
        // and `.toList()` already do this bootstrap — count() was the gap.
        if(this.__queryObject.script.entityMap.length === 0){
            this.__queryObject.skipClause(this.__entity.__name);
        }

        await this.__context._ensureReady();

        if(!(this.__context.isSQLite || this.__context.isMySQL || this.__context.isPostgres)){
            this.__reset();
            throw new Error('No database type configured. Ensure context.env() or context.useMySql()/useSqlite() has been called and awaited.');
        }

        try {
            const entityValue = await this.__context._execWithRetry(() => this.__context._SQLEngine.getCount(this.__queryObject, this.__entity, this.__context));
            const raw = (entityValue && typeof entityValue === 'object') ? entityValue[Object.keys(entityValue)[0]] : entityValue;
            return toCountNumber(raw);
        } finally {
            this.__reset();
        }
    }

    /** The name of the entity's primary key column, or null. */
    __primaryKeyName() {
        for (const fieldName in this.__entity) {
            if (this.__entity[fieldName]?.primary === true) return fieldName;
        }
        return null;
    }

    /** Whether the query says what order it wants: a sort, or a full-text search (best match first). */
    __hasOrder() {
        const s = this.__queryObject.script;
        return Boolean(s.orderBy || s.orderByDesc || (s.thenBy && s.thenBy.length) || s.search);
    }

    /**
     * The first row in the query's own order; by primary key when it has none.
     */
    async first() {
        const primaryKey = this.__primaryKeyName();
        if (primaryKey && !this.__hasOrder()) this.orderBy(`e => e.${primaryKey}`);
        this.__queryObject.script.take = 1;
        return await this.single();
    }

    /**
     * The last row in the query's own order: the same sort, turned round. By primary key when it has none.
     */
    async last() {
        const s = this.__queryObject.script;
        if (s.search && !(s.orderBy || s.orderByDesc || (s.thenBy && s.thenBy.length))) {
            this.__reset();
            throw new Error('masterrecord: last() after search() needs an orderBy(): a search has no last row of its own.');
        }
        if (this.__hasOrder()) {
            // orderBy wins when both are set, as it does in the engines.
            const ascending = s.orderBy || false;
            const descending = ascending ? false : (s.orderByDesc || false);
            s.orderBy = descending;
            s.orderByDesc = ascending;
            s.thenBy = (s.thenBy || []).map((key) => ({ ...key, dir: key.dir === 'DESC' ? 'ASC' : 'DESC' }));
        } else {
            const primaryKey = this.__primaryKeyName();
            if (primaryKey) this.orderByDescending(`e => e.${primaryKey}`);
        }
        s.take = 1;
        return await this.single();
    }

    /**
     * Check if any records match the query
     */
    async exists() {
        this.__queryObject.script.take = 1;
        const result = await this.single();
        return result !== null;
    }

    /**
     * Extract single column values as array
     */
    async pluck(fieldName) {
        if (!fieldName || typeof fieldName !== 'string') {
            throw new Error('pluck() requires a field name string');
        }

        if (!this.__entity[fieldName]) {
            throw new Error(`Field '${fieldName}' does not exist on ${this.__entity.__name}`);
        }

        // SQL projection (SELECT <field> only) with no tracking — pluck is a
        // read of one column, not a full-entity load.
        const rows = await this.asNoTracking().select(`r => r.${fieldName}`).toList();
        return rows.map(entity => entity[fieldName]);
    }

    /**
     * Transform .includes() syntax to .any() syntax
     * Converts: $$.includes(entity.field) => entity.field.any($$)
     * This allows natural JavaScript array syntax while using existing .any() infrastructure
     */
    __transformIncludes(str, args){
        // Pattern: $$.includes(entity.field) or $$.includes(entity.field.nested)
        const includesPattern = /\$\$\.includes\s*\(\s*([\w\d$_]+)\.([.\w\d_]+)\s*\)/g;

        // Use replace with a function - when using a function, return value is used literally
        const transformedStr = str.replace(includesPattern, (match, entity, field) => {
            // Transform to .any() syntax: entity.field.any($$)
            return entity + '.' + field + '.any($$)';
        });

        return { query: transformedStr, args: args };
    }

    /** True for a masterrecord query (a dbset chain such as ctx.Board.where(...)). */
    __isQueryBuilder(item){
        return !!(item && typeof item === 'object' && item.__queryObject && item.__entity && item.__context
            && typeof item.__validateAndCollectParameters === 'function');
    }

    /**
     * The SELECT of a query used as an IN subquery, its parameters moved into
     * this query's list in order (renumbered on PostgreSQL). It must select
     * exactly one column, and run on the same database. Its global query
     * filters apply; it is consumed (reset) like a query that ran.
     */
    __subquerySql(sub, methodName, dbType){
        if(sub === this){
            throw new Error(`Query argument error in ${methodName}: a query cannot be its own subquery.`);
        }
        sub.__applyQueryFilters();
        const script = sub.__queryObject.script;
        if(script.entityMap.length === 0){
            sub.__queryObject.skipClause(sub.__entity.__name);
        }
        const fields = script.select && script.select.selectFields;
        if(!fields && sub.__spent){
            throw new Error(`Query argument error in ${methodName}: this subquery was already used. A query runs once; build it again for the next one.`);
        }
        if(!fields || fields.length !== 1){
            throw new Error(`Query argument error in ${methodName}: a subquery must select exactly one column, e.g. ctx.${sub.__entity.__name}.where(...).select('x => x.id').`);
        }
        // One column: a search in a subquery says which rows, and brings no rank.
        if(script.search) script.search.ranked = false;
        const subDb = sub.__context.isSQLite ? 'sqlite' : sub.__context.isMySQL ? 'mysql' : sub.__context.isPostgres ? 'postgres' : 'unknown';
        if(subDb !== dbType){
            throw new Error(`Query argument error in ${methodName}: the subquery's context is ${subDb}, this query's is ${dbType}; both must be on the same database.`);
        }
        // The SQL is text only, so any engine of the right kind can write it. The
        // PostgreSQL one is loaded with the first connection: before that the
        // subquery is kept and written when this context is ready.
        const engine = sub.__context._SQLEngine || this.__context._SQLEngine || (dbType === 'mysql' ? new MySQLEngine() : null);
        sub.__spent = true;
        if(!engine){
            sub.__queryObject.parameters = new script.parameters.constructor();   // the kept script keeps its own values
            sub.__reset();
            return { script, entity: sub.__entity, context: sub.__context };
        }
        const { query, params } = engine.buildQuery(script, sub.__entity, sub.__context);
        let sql;
        if(dbType === 'postgres'){
            sql = moveParameters(query, params, this.__queryObject.parameters);
        } else {
            sql = String(query).replace(/\s+/g, ' ').trim();
            for(const v of params){ this.__queryObject.parameters.addParam(v, dbType); }
        }
        sub.__reset();
        return sql;
    }

    __validateAndCollectParameters(str, args, methodName){
        // Normalize `<ident>.$$` (e.g. `ctx.$$`, `this.$$`) to bare `$$` so
        // TypeScript/ESLint-clean lambdas like `(u) => u.id == ctx.$$` work
        // identically to `'u => u.id == $$'`. The lambda is never evaluated
        // at runtime — only stringified — so the property path doesn't matter.
        // Note: `$$$$` in a String.prototype.replace replacement string means
        // a literal `$$` (each `$$` escapes to a single `$`).
        str = str.replace(/[A-Za-z_$][\w$]*\.\$\$/g, '$$$$');

        // Count placeholders - support both $$ (standard) and $ (backwards compatibility)
        // Match $$ first to avoid double-counting, then match remaining single $
        let placeholderCount = 0;
        let tempStr = str;

        // Count $$ placeholders first
        const doubleDollarMatches = tempStr.match(/\$\$/g);
        if(doubleDollarMatches){
            placeholderCount += doubleDollarMatches.length;
            // Remove $$ from string to avoid double-counting
            tempStr = tempStr.replace(/\$\$/g, '');
        }

        // Count remaining single $ placeholders
        // Exclude $N (postgres placeholders like $1, $2) and $$ (already counted)
        const singleDollarMatches = tempStr.match(/\$(?!\d)/g);
        if(singleDollarMatches){
            placeholderCount += singleDollarMatches.length;
        }

        const providedCount = args ? args.length : 0;
        if(placeholderCount !== providedCount){
            const msg = `Query argument error in ${methodName}: expected ${placeholderCount} value(s) for parameter placeholders, but received ${providedCount}. Use $$ or $ for parameters.`;
            console.error(msg);
            throw new Error(msg);
        }

        // Get database type from context
        const dbType = this.__context.isSQLite ? 'sqlite' :
                      this.__context.isMySQL ? 'mysql' :
                      this.__context.isPostgres ? 'postgres' : 'unknown';

        // Replace $$ with ? placeholders and collect parameter values
        if(args){
            for(const argument in args){
                const item = args[argument];
                if(typeof item === 'undefined'){
                    const msg = `Query argument error in ${methodName}: placeholder value at index ${argument} is undefined.`;
                    console.error(msg);
                    throw new Error(msg);
                }

                // The placeholder this value fills, and whether it is the
                // argument of .any( — the only place a comma-separated string
                // means a list. Anywhere else (==, !=, .like, …) a comma is part
                // of the value: "Acme, Inc." must match "Acme, Inc.", not become
                // IN ('Acme', 'Inc.').
                const nextAt = str.includes('$$') ? str.indexOf('$$') : str.search(/\$(?!\d)/);
                const inAny = nextAt >= 0 && /\.any\(\s*$/.test(str.slice(0, nextAt));

                // A masterrecord query as the value of .any($$) is a subquery:
                // `r.board_id.any($$)` with ctx.Board.where(...).select('b => b.id')
                // becomes `board_id IN (SELECT b.id FROM Board AS b WHERE ...)`.
                if(this.__isQueryBuilder(item)){
                    if(!inAny){
                        const msg = `Query argument error in ${methodName}: a query can only be the value of .any($$) (an IN subquery), e.g. r.board_id.any($$) with ctx.Board.where(...).select('b => b.id').`;
                        console.error(msg);
                        throw new Error(msg);
                    }
                    const subqueries = this.__queryObject.script.subqueries || (this.__queryObject.script.subqueries = {});
                    const token = `__mrsub${Object.keys(subqueries).length}__`;
                    const written = this.__subquerySql(item, methodName, dbType);
                    if(typeof written === 'string') subqueries[token] = written;
                    else {
                        subqueries[token] = '';
                        keepSubquery(this.__queryObject.script, token, written);
                        this.__context.__whenReady(this.__queryObject.script);
                    }
                    if(str.includes('$$')){
                        str = str.replace(/\$\$/, token);
                    } else {
                        str = str.replace(/\$(?!\d)/, token);
                    }
                    continue;
                }

                // Check if this is an array (for IN clauses / .includes() / .any())
                let itemArray = null;
                if(Array.isArray(item)){
                    itemArray = item;
                }
                // Also handle comma-separated strings for .any() method
                else if(typeof item === 'string' && inAny && item.includes(',')){
                    // Split comma-separated string into array
                    itemArray = item.split(',').map(v => v.trim());
                }

                if(itemArray){
                    // Validate each array element
                    try {
                        for(const val of itemArray){
                            this.__queryObject.parameters.validateValue(val);
                        }
                    } catch(err) {
                        const msg = `Query argument error in ${methodName}: ${err.message}`;
                        console.error(msg);
                        throw new Error(msg);
                    }

                    // .any([]): no values. Mark the call; the parser makes it match
                    // no row (or, negated, every row). Elsewhere an empty list is an error.
                    if (itemArray.length === 0) {
                        const at = str.includes('$$') ? str.indexOf('$$') : str.search(/\$(?!\d)/);
                        if (at >= 0 && /\.any\(\s*$/.test(str.slice(0, at))) {
                            str = str.slice(0, at) + '__mrempty__' + str.slice(at + (str.startsWith('$$', at) ? 2 : 1));
                            continue;
                        }
                    }
                    // Add array parameters and get comma-separated placeholders
                    const placeholders = this.__queryObject.parameters.addParams(itemArray, dbType);
                    // Replace ONLY FIRST $$ occurrence (not all with /g flag)
                    // This ensures each parameter gets replaced in order
                    if(str.includes('$$')){
                        str = str.replace(/\$\$/, placeholders);  // ✅ No 'g' flag - replace first only
                    } else {
                        // Replace single $ but not $N (postgres placeholders)
                        str = str.replace(/\$(?!\d)/, placeholders);
                    }
                }
                else{
                    // Single value - existing logic
                    // Validate parameter value is safe
                    try {
                        this.__queryObject.parameters.validateValue(item);
                    } catch(err) {
                        const msg = `Query argument error in ${methodName}: ${err.message}`;
                        console.error(msg);
                        throw new Error(msg);
                    }

                    // Add parameter and replace placeholder
                    const placeholder = this.__queryObject.parameters.addParam(item, dbType);
                    // Replace ONLY FIRST $$ occurrence (not all with /g flag)
                    // This ensures each parameter gets replaced in order
                    if(str.includes('$$')){
                        str = str.replace(/\$\$/, placeholder);  // ✅ No 'g' flag - replace first only
                    } else {
                        // Replace single $ but not $N (postgres placeholders)
                        str = str.replace(/\$(?!\d)/, placeholder);
                    }
                }
            }
        }
        return str;
    }

    // Convenience method: Find record by primary key ID
    async findById(...ids){
        const keys = tools.primaryKeys(this.__entity);
        if (!keys.length) {
            throw new Error(`findById error: No primary key defined on entity '${this.__entity.__name}'`);
        }
        // Composite keys (EF HasKey(a, b)): findById(a, b) or findById({ a, b })
        const values = this.__keyValuesFromArgs(keys, ids, 'findById');
        let q = this;
        for (let i = 0; i < keys.length; i++) {
            q = i === 0 ? q.where(`r => r.${keys[i]} == $$`, values[i]) : q.and(`r => r.${keys[i]} == $$`, values[i]);
        }
        return await q.single();
    }

    async single(){
        this.__applyQueryFilters();   // global query filters (soft delete / tenant)
        if(!this.__context._SQLEngine) await this.__context._ensureReady();   // the cache key needs the SQL of every subquery
        // If no clauses were used before single(), seed defaults so SQL is valid
        if(this.__queryObject.script.entityMap.length === 0){
            this.__queryObject.skipClause(this.__entity.__name);
            this.__queryObject.script.take = 1;
        }
        if(this.__picks){
            this.__queryObject.script.take = 1;
            return (await this.__pickedRows())[0] ?? null;
        }

        // Generate cache key
        const tableName = this.__entity.__name;
        const queryString = JSON.stringify(this.__queryObject.script);
        const params = this.__queryObject.script.parameters ? this.__queryObject.script.parameters.getParams() : [];
        const cacheKey = this.__context._queryCache.generateKey(queryString, params, tableName);

        // Check cache first (if enabled for this query)
        if (this.__useCache) {
            // `await` so an async cache (RedisQueryCache) works: without it a
            // Promise is always truthy and `.cache()` queries returned a
            // Promise-of-entity instead of the entity.
            const cached = await this.__context._queryCache.get(cacheKey);
            if (cached) {
                this.__reset();
                // Cached entities already have methods - return directly
                return cached;
            }
        }

        // Cache miss - execute query
        await this.__context._ensureReady();
        let result = null;
        if(this.__context.isSQLite){
            var entityValue = await this.__context._execWithRetry(() => this.__context._SQLEngine.get(this.__queryObject.script, this.__entity, this.__context));
            result = this.__singleEntityBuilder(entityValue);
        }
        else if(this.__context.isMySQL){
            var entityValue = await this.__context._execWithRetry(() => this.__context._SQLEngine.get(this.__queryObject.script, this.__entity, this.__context));
            result = this.__singleEntityBuilder(entityValue);
        }
        else if(this.__context.isPostgres){
            var entityValue = await this.__context._execWithRetry(() => this.__context._SQLEngine.get(this.__queryObject.script, this.__entity, this.__context));
            result = this.__singleEntityBuilder(entityValue);
        }
        else {
            this.__reset();
            throw new Error('No database type configured. Ensure context.env() or context.useMySql()/useSqlite() has been called and awaited.');
        }

        await this.__runPostIncludes(result);   // thenInclude / split-query / many-to-many includes

        // Store in cache — but never cache a "not found" (null) result. A
        // negative result is poisoned the instant any concurrent writer inserts
        // the matching row: a reader that filled the cache with the pre-commit
        // empty would keep serving it (the writer's invalidateTable ran before
        // this set, or on a different context instance's cache entirely). This
        // is the "claimed idempotency key reads back empty" bug — re-run the
        // cheap lookup against the database instead of trusting a cached miss.
        if (this.__useCache && result) {
            this.__context._queryCache.set(cacheKey, result, tableName);
        }

        this.__reset();
        return result;
    }

    async toList(){
        this.__applyQueryFilters();   // global query filters (soft delete / tenant)
        if(!this.__context._SQLEngine) await this.__context._ensureReady();   // the cache key needs the SQL of every subquery
        if(this.__queryObject.script.entityMap.length === 0){
            this.__queryObject.skipClause( this.__entity.__name);
        }
        if(this.__picks) return this.__pickedRows();

        // Detached reads skip entity construction: toObjectList() ('object'),
        // and a select() projection under asNoTracking() ('rows').
        const plainMode = this.__plainModeFor();

        // Generate cache key
        const tableName = this.__entity.__name;
        const queryString = JSON.stringify(this.__queryObject.script) + (plainMode ? `#plain:${plainMode}` : '');
        const params = this.__queryObject.script.parameters ? this.__queryObject.script.parameters.getParams() : [];
        const cacheKey = this.__context._queryCache.generateKey(queryString, params, tableName);

        // Check cache first (if enabled for this query)
        if (this.__useCache) {
            // `await` so an async cache (RedisQueryCache) works: without it a
            // Promise is always truthy and `.cache()` queries returned a
            // Promise-of-entity instead of the entity.
            const cached = await this.__context._queryCache.get(cacheKey);
            if (cached) {
                this.__reset();
                // Cached entities already have methods - return array directly
                return cached;
            }
        }

        // Cache miss - execute query
        await this.__context._ensureReady();
        let result = [];
        if(this.__context.isSQLite || this.__context.isMySQL || this.__context.isPostgres){
            const entityValue = await this.__context._execWithRetry(() => this.__context._SQLEngine.all(this.__queryObject.script, this.__entity, this.__context));
            let plain;
            if (plainMode === 'object') plain = plainObjects(entityValue, this.__entity);
            else if (plainMode === 'rows') plain = plainRows(entityValue, this.__entity);
            result = plain !== undefined ? plain : this.__multipleEntityBuilder(entityValue);
        }
        else {
            this.__reset();
            throw new Error('No database type configured. Ensure context.env() or context.useMySql()/useSqlite() has been called and awaited.');
        }

        await this.__runPostIncludes(result);   // thenInclude / split-query / many-to-many includes

        // Store in cache — but NOT an empty result set. An empty array is
        // truthy, so the old `&& result` guard cached `[]`, which is negative
        // caching: the moment a concurrent writer inserts a matching row the
        // cached `[]` is stale, yet a reader that filled it just before the
        // writer's commit (or on a different context instance, whose cache the
        // writer's invalidateTable never touches) keeps serving empty. Skipping
        // empty sets means a "no rows yet" lookup always re-checks the database.
        if (this.__useCache && result && result.length > 0) {
            this.__context._queryCache.set(cacheKey, result, tableName);
        }

        this.__reset();
        return result;
    }

      // ------------------------------- FUNCTIONS THAT UPDATE SQL START FROM HERE  -----------------------------------------------------
    // ---------------------------------------------------------------------------------------------------------------------------------------

    // Creates a new empty entity instance ready for insertion
    // Returns an object with property setters that track changes
    new(){
        const newEntity = {
            __ID : null,   // assigned sequentially by context.__track (collision-free; a random id here could collide in the identity map)
            __dirtyFields : [],
            __state : "insert",
            __entity : this.__entity,
            __context : this.__context,
            __name : this.__entity.__name,
        };
        // Backing slots are non-enumerable own properties (see tools.slotOwner); the
        // prototype stays the shared Object.prototype so reads stay monomorphic.
        Object.defineProperty(newEntity, '__self', { value: newEntity, enumerable: false, writable: false, configurable: true });

        // Set up property setters for all entity fields
        const entity = this.__entity;
        for (const fieldName in this.__entity) {
            if(!fieldName.startsWith("__")){
                const field = this.__entity[fieldName];
                // Skip navigational properties (relationships) and lifecycle hooks
                if(!field.isNavigational && !field.lifecycle && field.type !== "hasMany" && field.type !== "hasOne" && field.type !== "hasManyThrough"){
                    (function(fname, fieldDef){
                        // The belongsTo this column is the declared foreign key of.
                        const relation = relationOfColumn(entity, fname);
                        const declaredFor = relation && relation.declared ? relation.field : null;
                        Object.defineProperty(newEntity, fname, {
                            enumerable: true,
                            configurable: true,
                            set: function(value) {
                                if (declaredFor) {
                                    // A parent instead of its key is the navigation's; a key replaces the parent given before it.
                                    if (isObject(value) && !ArrayBuffer.isView(value)) { this[declaredFor] = value; return; }
                                    tools.deleteSlot(this, '_' + declaredFor);
                                    this.__dirtyFields = this.__dirtyFields.filter(f => f !== declaredFor);
                                }
                                // Run validators before setting value
                                runFieldValidators(fieldDef, value);

                                // Apply fieldDef.set transform if the entity defines one — the
                                // tracker-entity setter (entityTrackerModel.build) already does
                                // this on UPDATE; we need the same behavior on INSERT so values
                                // normalize consistently regardless of which path created them.
                                const hasSetter = !!fieldDef && typeof fieldDef.set === 'function';
                                const stored = hasSetter ? fieldDef.set(value) : value;
                                tools.setSlot(this, "_" + fname, stored);
                                if (hasSetter) tools.noteSetterResult(this, fname, stored);   // the insert must not run it again
                                if(!this.__dirtyFields.includes(fname)){
                                    this.__dirtyFields.push(fname);
                                }
                                // After INSERT (state transitions to "track"), behave like
                                // query-loaded entities: mark modified and re-register with tracker
                                if (this.__state === 'track') {
                                    this.__state = 'modified';
                                }
                                if (this.__context && typeof this.__context.__markDirty === 'function') {
                                    this.__context.__markDirty(this);
                                } else if (this.__context && typeof this.__context.__track === 'function') {
                                    this.__context.__track(this);
                                }
                            },
                            get: function(){
                                // Apply get function if defined
                                if(fieldDef && typeof fieldDef.get === "function"){
                                    return fieldDef.get(this["_" + fname]);
                                }
                                return this["_" + fname];
                            }
                        });

                        // belongsTo declares a navigation property (e.g. `Run`)
                        // and an implicit foreign-key column (e.g. `run_id`).
                        // The loop above installs a setter for `Run`. Also
                        // install one on the FK column name so user code can
                        // do `step.run_id = 'xyz'` instead of being forced
                        // into `step.Run = 'xyz'`.
                        //
                        // Both paths must produce identical state: push the
                        // *navigation* name to `__dirtyFields` and store the
                        // value at `_<navName>`. The engine INSERT/UPDATE
                        // builders detect belongsTo by looking up that name
                        // in `__entity`; if we pushed the FK column name
                        // instead, the builder would crash on
                        // `__entity['run_id']` (no such key) when computing
                        // the SQL column type.
                        if (fieldDef && fieldDef.relationshipType === 'belongsTo' && fieldDef.foreignKey) {
                            const fkName = fieldDef.foreignKey;
                            const navName = fname;
                            // Don't clobber an explicit column declaration:
                            // some entities declare `run_id(db) { db.string() }`
                            // alongside `Run(db) { db.belongsTo('Run') }`. If
                            // that's the case, the explicit setter has already
                            // been installed by this loop on its own iteration.
                            if (!Object.prototype.hasOwnProperty.call(newEntity, fkName)) {
                                Object.defineProperty(newEntity, fkName, {
                                    enumerable: true,
                                    configurable: true,
                                    set: function(value) {
                                        tools.setSlot(this, "_" + navName, value);
                                        if (!this.__dirtyFields.includes(navName)) {
                                            this.__dirtyFields.push(navName);
                                        }
                                        if (this.__state === 'track') {
                                            this.__state = 'modified';
                                        }
                                        if (this.__context && typeof this.__context.__markDirty === 'function') {
                                            this.__context.__markDirty(this);
                                        } else if (this.__context && typeof this.__context.__track === 'function') {
                                            this.__context.__track(this);
                                        }
                                    },
                                    get: function() {
                                        // Prefer the nav-property backing
                                        // (most recently assigned). Fall back
                                        // to the FK-column backing populated
                                        // by DB hydration in
                                        // entityTrackerModel.build().
                                        const navVal = this["_" + navName];
                                        if (navVal && typeof navVal === 'object' && navVal.__entity) {
                                            // An assigned parent ENTITY: the FK column reads its key.
                                            const def = navVal.__entity;
                                            const pk = Object.keys(def).find(k => def[k] && typeof def[k] === 'object' && def[k].primary === true);
                                            return pk ? navVal[pk] : undefined;
                                        }
                                        return navVal !== undefined
                                            ? navVal
                                            : this["_" + fkName];
                                    }
                                });
                            }
                        }
                    })(fieldName, field);
                }
            }
        }

        // TPH: a new entity of a derived/base set carries its discriminator (EF)
        if (this.__entity.__tph) newEntity[this.__entity.__tph.column] = this.__entity.__tph.value;

        // Add Active Record-style .save() method
        newEntity.save = async function() {
            if (!this.__context) {
                throw new Error('Cannot save: entity is not attached to a context');
            }

            // Ensure entity is tracked
            if (!this.__context.__trackedEntitiesMap.has(this.__ID)) {
                this.__context.__track(this);
            }

            // Save all tracked changes in the context
            return await this.__context.saveChanges();
        };

        // Convert entity to plain JavaScript object
        newEntity.toObject = function(options = {}) {
            const includeRelationships = options.includeRelationships !== false;
            const depth = options.depth || 1;
            const visited = options._visited || new WeakSet();

            // Prevent circular reference infinite loops
            if (visited.has(this)) {
                return { __circular: true, __entityName: this.__name, id: this[this.__primaryKey] };
            }
            visited.add(this);

            const plain = {};

            // Iterate through entity definition
            for (const fieldName in this.__entity) {
                if (fieldName.startsWith('__')) continue;

                const fieldDef = this.__entity[fieldName];
                const isRelationship = fieldDef?.type === 'hasMany' ||
                                       fieldDef?.type === 'hasOne' ||
                                       fieldDef?.relationshipType === 'belongsTo';

                // Skip relationships in this pass
                if (!isRelationship) {
                    try {
                        plain[fieldName] = this[fieldName];
                    } catch (_e) {
                        // Skip fields that throw errors when accessed
                    }
                }
            }

            // Handle relationships recursively with depth limit and cycle detection
            if (includeRelationships && depth > 0) {
                for (const fieldName in this.__entity) {
                    const fieldDef = this.__entity[fieldName];
                    const isRelationship = fieldDef?.type === 'hasMany' ||
                                           fieldDef?.type === 'hasOne' ||
                                           fieldDef?.relationshipType === 'belongsTo';

                    if (isRelationship) {
                        try {
                            const value = this[fieldName];

                            if (Array.isArray(value)) {
                                plain[fieldName] = value.map(item => {
                                    if (item?.toObject && typeof item.toObject === 'function') {
                                        return item.toObject({
                                            depth: depth - 1,
                                            _visited: visited
                                        });
                                    }
                                    return item;
                                });
                            } else if (value?.toObject && typeof value.toObject === 'function') {
                                plain[fieldName] = value.toObject({
                                    depth: depth - 1,
                                    _visited: visited
                                });
                            }
                        } catch (_e) {
                            // Skip relationships that throw errors when accessed
                        }
                    }
                }
            }

            return plain;
        };

        // JSON.stringify compatibility
        newEntity.toJSON = function() {
            return this.toObject({ includeRelationships: false });
        };

        // Delete entity from database
        newEntity.delete = async function() {
            if (!this.__context) {
                throw new Error('Cannot delete: entity is not attached to a context');
            }

            // Mark entity for deletion — dirty, so register it in the dirty index.
            this.__state = 'delete';
            if (typeof this.__context.__markDirty === 'function') {
                this.__context.__markDirty(this);
            } else if (!this.__context.__trackedEntitiesMap.has(this.__ID)) {
                this.__context.__track(this);
            }

            // Execute delete via saveChanges
            return await this.__context.saveChanges();
        };

        // Reload entity from database
        newEntity.reload = async function() {
            if (!this.__context) {
                throw new Error('Cannot reload: entity is not attached to a context');
            }

            // Get primary key
            let primaryKey = null;
            for (const fieldName in this.__entity) {
                if (this.__entity[fieldName]?.primary === true) {
                    primaryKey = fieldName;
                    break;
                }
            }

            const primaryKeyValue = this[primaryKey];

            if (!primaryKeyValue) {
                throw new Error('Cannot reload: entity has no primary key value');
            }

            // Fetch fresh from database
            const EntityClass = this.__context[this.__name];
            // No tracking: reading the values for THIS instance must not release it
            // or track a second copy.
            const fresh = await EntityClass.asNoTracking().findById(primaryKeyValue);
            if (!fresh) {
                throw new Error(
                    `Cannot reload: ${this.__name} with ${primaryKey}=${primaryKeyValue} not found`
                );
            }

            // Copy all field values from fresh entity to this entity
            for (const fieldName in this.__entity) {
                if (fieldName.startsWith('__')) continue;

                const fieldDef = this.__entity[fieldName];
                const isRelationship = fieldDef?.type === 'hasMany' ||
                                       fieldDef?.type === 'hasOne' ||
                                       fieldDef?.relationshipType === 'belongsTo';

                // Only reload scalar fields
                if (!isRelationship) {
                    tools.setSlot(this, "_" + fieldName, tools.getSlot(fresh, "_" + fieldName));
                }
            }

            // Reset dirty fields and state
            this.__dirtyFields = [];
            this.__state = 'track';
            // Reload resets ORIGINAL values to the database state (EF Reload())
            // so the next concurrency check compares against the current row.
            if (typeof this.__context._refreshOriginalValues === 'function') {
                this.__context._refreshOriginalValues(this);
            }
            return this;
        };

        // Clone entity for duplication
        newEntity.clone = function() {
            if (!this.__context) {
                throw new Error('Cannot clone: entity is not attached to a context');
            }

            const EntityClass = this.__context[this.__name];
            const cloned = EntityClass.new();

            // Get primary key (to skip it)
            let primaryKey = null;
            for (const fieldName in this.__entity) {
                if (this.__entity[fieldName]?.primary === true) {
                    primaryKey = fieldName;
                    break;
                }
            }

            // Copy all non-primary key fields
            for (const fieldName in this.__entity) {
                if (fieldName.startsWith('__')) continue;
                if (fieldName === primaryKey) continue;

                const fieldDef = this.__entity[fieldName];
                const isRelationship = fieldDef?.type === 'hasMany' ||
                                       fieldDef?.type === 'hasOne' ||
                                       fieldDef?.relationshipType === 'belongsTo';

                if (!isRelationship) {
                    cloned[fieldName] = this[fieldName];
                }
            }

            return cloned;
        };

        // Track the entity
        this.__context.__track(newEntity);

        // Copy lifecycle hooks from entity definition to entity instance
        for (const fieldName in this.__entity) {
            const fieldDef = this.__entity[fieldName];
            if (fieldDef && fieldDef.lifecycle === true && fieldDef.method) {
                // Bind the lifecycle hook method directly to this entity instance
                newEntity[fieldName] = fieldDef.method.bind(newEntity);
            }
        }

        // Make internal metadata (`__*`) and helper/hook methods
        // non-enumerable so that `{ ...entity }` / `Object.assign` copy only
        // column values — see the matching note in entityTrackerModel.build().
        // Without this, the copied `toJSON` silently drops caller-added keys
        // on serialize and `__context` leaks (circular JSON).
        for (const key of Object.keys(newEntity)) {
            const desc = Object.getOwnPropertyDescriptor(newEntity, key);
            // Only DATA properties (internals + methods); skip accessor
            // (column) getters, which are non-configurable.
            if (!desc || !('value' in desc)) continue;
            if (key.startsWith('__') || typeof desc.value === 'function') {
                Object.defineProperty(newEntity, key, { enumerable: false });
            }
        }

        return newEntity;
    }

    add(entityValue){
        entityValue.__state = "insert";
        entityValue.__entity = this.__entity;
        entityValue.__context = this.__context;
        entityValue.__name = this.__entity.__name;
        // TPH: stamp the discriminator with this set's type value (EF)
        if (this.__entity.__tph) entityValue[this.__entity.__tph.column] = this.__entity.__tph.value;
        // An UNSET declared field still resolves to its definition method on the
        // class prototype (e.g. `apiKey(db){...}`) — a truthy function — so
        // `!entity.apiKey` never fires. Blank those so an added entity reads
        // cleanly even before save. (This is a plain own-property write, not the
        // full accessor install, which the insert path can't take pre-save; full
        // change-tracking accessors are attached after INSERT.) Relationship
        // navigation properties and lifecycle hooks are left alone.
        for (const f in this.__entity) {
            const def = this.__entity[f];
            if (def && def.lifecycle === true) continue;
            const isRel = def && (def.type === 'hasOne' || def.type === 'hasMany'
                || def.type === 'hasManyThrough' || def.relationshipType === 'belongsTo');
            if (!isRel && typeof entityValue[f] === 'function') {
                entityValue[f] = undefined;
            }
        }
        this.__context.__markDirty(entityValue);   // insert is dirty
    }

    remove(entityValue){
        entityValue.__state = "delete";
        entityValue.__entity = this.__entity;
        entityValue.__context = this.__context;
        this.__context.__markDirty(entityValue);   // delete is dirty
    }

    removeRange(entityValues){
        for (const property in entityValues) {
            const entityValue = entityValues[property];
            entityValue.__state = "delete";
            entityValue.__entity = this.__entity;
            entityValue.__context = this.__context;
            this.__context.__markDirty(entityValue);   // delete is dirty
        }
    }

    track(entityValue){
        entityValue.__state = "track";
        tools.clearAllProto(entityValue);
        entityValue.__entity = this.__entity;
        entityValue.__context = this.__context;
        this.__context.__track(entityValue);
    }
}

export default queryMethods;



// version 0.0.16
import entityTrackerModel from '../Entity/entityTrackerModel.js';
import tools from '../Tools.js';
import QueryChain from './queryChain.js';
import queryScript, { hasTake } from './queryScript.js';
import { takeQuoted, putQuotedBack } from './lambdaText.js';
import { onOneLine } from './literalSql.js';
import { aggregateValue, groupedBigints, groupedSelect, groupedTail, readAggregates, readGroupOptions } from './aggregateSql.js';
import { limitSql, otherEnd, takeNulls } from './orderSql.js';
import JoinQuery from './joinQuery.js';
import { readRowValue, onlyColumn, placed, TablesCondition } from './rowValue.js';
import { aliasSql, quoteName } from './aliasSql.js';
import { filterSql, ownParams } from './filterSql.js';
import MySQLEngine from '../mySQLEngine.js';
import { allColumns, readPicks, checkPart, pickSql, pickValue, readColumn } from './pickColumns.js';
import { keepSubquery, moveParameters, writeSubqueries } from './pendingSubqueries.js';
import { choiceOf, operationOf, RECKONING, sourceOf, upsertSql, SET_OPS, WAS_THERE } from './setterOps.js';
import FieldTransformer from '../Entity/fieldTransformer.js';
import { storedValue, comparedValue } from '../Entity/storedValue.js';
import { toObject } from '../Entity/plainObject.js';
import { reload } from '../Entity/reloadRow.js';
import insertManager from '../insertManager.js';
import { isObject, relationOfColumn } from '../parentLinks.js';

// The context an untracked insert() hands the engine: it has no tracked
// entities, so nothing pending on the real context can leak into the row.
const UNTRACKED = Object.freeze({ __trackedEntities: Object.freeze([]) });

const WHOLE_TYPES = new Set(['integer', 'int', 'bigint']);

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
    // Nothing to skip is fine. Nothing to take is a value that got lost on its
    // way: read as 0 it gave no rows, read as "no limit" it would give all.
    if(value === null || value === undefined || value === ''){
        if(method === 'skip') return 0;
        throw new Error(`.take() requires a non-negative integer, received: ${JSON.stringify(value)}. For every row, leave .take() out.`);
    }
    const n = typeof value === 'number' ? value : Number(value);
    if(!Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)){
        throw new Error(`.${method}() requires a non-negative integer, received: ${JSON.stringify(value)}`);
    }
    return n;
}

/** The lambda of orderBy(): `'name'` is `r => r.name`. */
function orderLambda(query, method){
    const text = String(query);
    if(/=>/.test(text)) return text;
    if(/^\s*[A-Za-z_]\w*\s*$/.test(text)) return `r => r.${text.trim()}`;
    throw new TypeError(`masterrecord: ${method}() takes a lambda such as r => r.name, or the name of one column, and got ${JSON.stringify(query)}.`);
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

/** Where the columns of pick() stand in the text of a query until their values have a place. */
const PICK_LIST = '__mr_pick_list__';

// ctx.X and every query made from it. A clause gives a new query and an ending
// runs a copy, so a query can be asked any number of times (see queryChain.js).
// The methods that start with __add, and everything after __run(), change the
// query they are called on: only call them on a copy nobody else has.
class queryMethods extends QueryChain {

    /** @param {queryMethods} [from] start with the clauses and settings of this one */
    constructor(entity, context, from = null) {
        super();
        this.__entity = entity;
        this.__context = context;
        this.__queryObject = new queryScript(from && from.__queryObject);
        this.__useCache = from ? from.__useCache : false;  // Disable caching by default (opt-in with .cache())
        // Tracking follows the context's default (EF's QueryTrackingBehavior);
        // override per query with .asNoTracking() / .asTracking().
        this.__noTracking = from ? from.__noTracking : (context && context.__queryTrackingBehavior === 'no-track');
        // Global query filters: applied to every run unless ignored.
        this.__ignoredFilters = from ? from.__ignoredFilters : null;   // null = apply all; true = ignore all; Set = ignore these names
        // The relations include() and thenInclude() name: loaded AFTER the main
        // query, with one batched (IN-list) query per level (EF's split query).
        this.__includes = from ? from.__includes.map(path => [...path]) : [];       // [['tags', 'category'], ['author']]
        this.__groupBy = from ? from.__groupBy : null;
        this.__picks = from ? from.__picks : null;
        this.__plainMode = null;
    }

    __copy(){ return new queryMethods(this.__entity, this.__context, this); }

    /** raw() sends its SQL as it is. What else the query asks for would be left out without a word, so it is refused. */
    __run(){
        const q = super.__run();
        const s = q.__queryObject.script;
        if (s.raw && (s.where || s.and.length || s.search)) {
            throw new Error('masterrecord: raw() sends your SQL as it is, without the conditions of the query. Write them in the SQL.');
        }
        if (s.raw && (s.orderBy || s.orderByDesc || (s.thenBy && s.thenBy.length) || hasTake(s) || s.skip)) {
            throw new Error('masterrecord: raw() sends your SQL as it is, without orderBy(), take() or skip(). Write them in the SQL.');
        }
        return q;
    }

    __notWithRaw(name){
        if (this.__queryObject.script.raw) throw new Error(`masterrecord: ${name}() cannot be combined with raw().`);
    }

    /** Whether `other`, made from this query, has the same rows: clauses only add conditions, so none was added. */
    __sameRows(other){
        const a = this.__queryObject.script, b = other.__queryObject.script;
        return a.where === b.where && a.and.length === b.and.length && a.search === b.search && a.raw === b.raw
            && this.__ignoredFilters === other.__ignoredFilters;
    }

    /** The values of a clause. A query among them is a subquery: it is used here, as it is now. */
    __values(args){
        return args.map(value => (this.__isQueryBuilder(value) || value instanceof JoinQuery ? value.__run() : value));
    }

    /** The engine, once connected, with the subqueries written that were given before it was. */
    async __ready(){
        const ctx = this.__context, { script } = this.__queryObject;
        await ctx._ensureReady();
        writeSubqueries(script, ctx._SQLEngine);
        if (script.lock && ctx.isSQLite) ctx._SQLEngine.takeWriteLock(this.__entity.__name);
        return ctx._SQLEngine;
    }

    /** How a value or a condition of a lambda is written for the rows of this table, called `alias` in the SQL (see rowValue.js). */
    __writer(engine, alias){
        const table = {
            alias,
            entity: this.__entity,
            condition: (lambda, values) => {
                const q = new queryMethods(this.__entity, this.__context);
                q.__queryObject.skipClause(this.__entity.__name, alias);
                q.__addCondition('where', lambda, values);
                return q.__conditions(engine);
            },
        };
        return { engine, db: this.__dbType(), table: () => table };
    }

    /** The conditions of this query without the word WHERE: { sql, params }. */
    __conditions(engine){
        const { script } = this.__queryObject;
        writeSubqueries(script, engine);
        const params = ownParams(script);
        return { sql: filterSql(engine, script, this.__entity, params).replace(/^WHERE\s+/i, ''), params };
    }

    __dbType(){
        const ctx = this.__context;
        return ctx.isSQLite ? 'sqlite' : ctx.isMySQL ? 'mysql' : ctx.isPostgres ? 'postgres' : 'unknown';
    }

    /** A value of a lambda, ready to be written: { value, write(engine, alias) }. A mistake in it is an error at once. */
    __rowValue(lambda, values, method, options){
        const value = readRowValue(lambda, values, method, options);
        const columns = value.columns();
        for (const { table, column } of columns) {
            if (table !== columns[0].table) throw new Error(`masterrecord: ${method}('${lambda}') names two tables, and this query has one. Use it after join().`);
            this.__columnNameFrom(column, method);
        }
        return { value, write: (engine, alias) => value.sql(this.__writer(engine, alias)) };
    }

    /**
     * Skip this entity's global query filters for this query (EF Core
     * IgnoreQueryFilters). With no argument ALL filters are ignored; pass an
     * array of names to ignore only those (EF 10 named filters).
     * @example db.Blog.ignoreQueryFilters().toList();              // include soft-deleted rows
     * @example db.Blog.ignoreQueryFilters(['softDelete']).toList(); // keep the tenant filter
     */
    ignoreQueryFilters(names){
        const all = names === undefined || names === null || names === true;
        const ignored = all ? true : new Set((Array.isArray(names) ? names : [names]).map(String));
        return this.__with(q => { q.__ignoredFilters = ignored; });
    }

    /** Append the entity's active global query filters to the WHERE: once, on the copy that runs. */
    __addQueryFilters(){
        // TPH: a derived dbset always carries its discriminator predicate (EF:
        // it is part of the type mapping, NOT a query filter — IgnoreQueryFilters
        // never removes it).
        const tph = this.__entity && this.__entity.__tph;
        // raw() sends the SQL as it was written: no condition can be added to it.
        const raw = Boolean(this.__queryObject.script.raw);
        if (tph && tph.isDerived && !raw) {
            this.__addCondition('and', `r => r.${tph.column} == $$`, [tph.value]);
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
            if (raw) {
                if (!args.length) continue;
                throw new Error(`masterrecord: ${this.__entity.__name} has the query filter '${f.name || f.expr}', and raw() sends your SQL without it. `
                    + 'Write its condition in the SQL and say so with ignoreQueryFilters() before raw().');
            }
            this.__addCondition('and', f.expr, this.__values(args));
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
        return this.__with(q => { q.__noTracking = true; });
    }

    /**
     * Track this query's results even when the context defaults to no-tracking
     * (EF Core's AsTracking). Use it on the queries whose entities you intend to
     * modify and save, after setting the context to `setQueryTrackingBehavior('no-track')`.
     *
     * @example db.Users.asTracking().where(...).single();  // then edit + saveChanges()
     */
    asTracking(){
        return this.__with(q => { q.__noTracking = false; });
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
        const q = this.__run();
        const ctx = this.__context;
        const table = this.__entity.__name;
        for (const e of ctx.__trackedEntitiesMap.values()) {
            if (e && e.__entity && e.__entity.__name === table && e.__state !== 'delete'
                && keys.every((k, i) => String(tools.dataValue(e, k)) === String(values[i]))) {
                return e;
            }
        }
        return q.__findById(keys, values);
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
        const values = this.__values(args);
        const q = this.__run();
        if (predicate !== undefined && predicate !== null) q.__addCondition('and', predicate, values);
        return q.__exists();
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
        const q = this.__run();
        q.__addQueryFilters();
        q.__nameTable();
        const engine = await q.__ready();
        const row = await q.__context._execWithRetry(() => engine.getByteSlice(q.__queryObject, q.__entity, column, start, length));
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
    }

    /** What the class says about a column: at the field of that name, or at the relation that keeps its key in it. */
    __fieldOf(name){
        return this.__entity[name] || this.__entity[relationOfColumn(this.__entity, name)?.field];
    }

    /** The table's name and alias, for a query without any clause that named it. */
    __nameTable(){
        if (this.__queryObject.script.entityMap.length === 0) this.__queryObject.skipClause(this.__entity.__name);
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
            // or a value worked out from the row: e => e.pieces * e.price (1.62.0)
            const names = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', COUNT_DISTINCT: 'countDistinct' };
            if (names[fn] && !onlyColumn(readRowValue(text, [], names[fn], { conditions: false }))) {
                const q = this.__runOnRows();
                q.__groupBy = null;
                return (await q.aggregate({ value: [names[fn], text] })).value ?? emptyValue;
            }
            const single = /^\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(text);
            if (!single || single[1] !== single[2]) throw new TypeError(`masterrecord: ${fn === 'SUM_LENGTH' ? 'sumLength' : fn.toLowerCase()}(${text}) takes a lambda that names one column, such as e => e.amount.`);
            field = single[3];
        }
        if (!field || typeof field !== 'string') throw new TypeError(`masterrecord: ${fn === 'SUM_LENGTH' ? 'sumLength' : fn.toLowerCase()}(field) requires a column name.`);
        const def = this.__fieldOf(field);
        if (!def || typeof def !== 'object' || def.type === 'hasOne' || def.type === 'hasMany' || def.type === 'hasManyThrough') {
            throw new Error(`masterrecord: ${fn === 'SUM_LENGTH' ? 'sumLength' : fn.toLowerCase()}('${field}') — '${field}' is not a column of ${this.__entity.__name}.`);
        }
        const column = (def.relationshipType === 'belongsTo' && def.foreignKey) ? def.foreignKey : (def.name || field);
        const q = this.__runOnRows();
        q.__notWithRaw(fn.toLowerCase());
        q.__addQueryFilters();
        q.__nameTable();
        const engine = await q.__ready();
        const v = await q.__context._execWithRetry(() => engine.getAggregate(q.__queryObject, q.__entity, fn, column));
        return v === null || v === undefined ? emptyValue : aggregateValue(v, fn, def);
    }

    /** EF Distinct(): SELECT DISTINCT over the projected columns. */
    distinct(){
        return this.__with(q => { q.__queryObject.script.distinct = true; });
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
     * only the main table is locked (FOR UPDATE OF). SQLite has no row locks but
     * one lock for the whole database: inside a transaction this takes it, so what
     * is read stays as it is until the transaction ends (1.62.0). SQLite waits for
     * that lock only while the transaction has read nothing yet; after a read it
     * fails with SQLITE_BUSY at once when somebody else writes.
     * noKey: PostgreSQL FOR NO KEY UPDATE — a lighter lock that still lets other
     * transactions insert rows referencing this one (FOR UPDATE on MySQL).
     * @param {{ skipLocked?: boolean, noWait?: boolean, noKey?: boolean }} [opts]
     */
    forUpdate(opts = {}){
        if (opts.skipLocked && opts.noWait) throw new Error('masterrecord: forUpdate() takes skipLocked or noWait, not both.');
        const lock = { skipLocked: !!opts.skipLocked, noWait: !!opts.noWait, noKey: !!opts.noKey };
        return this.__with(q => { q.__queryObject.script.lock = lock; });
    }

    /**
     * EF ThenBy / ThenByDescending: secondary sort keys after orderBy().
     * Takes what orderBy() takes: a lambda (`'u => u.name'`) or a bare column name, a value or a condition, and { nulls }.
     */
    thenBy(fieldOrLambda, ...args){ return this.__thenBy(fieldOrLambda, 'ASC', args); }
    thenByDescending(fieldOrLambda, ...args){ return this.__thenBy(fieldOrLambda, 'DESC', args); }
    __thenBy(fieldOrLambda, dir, args){
        const method = dir === 'ASC' ? 'thenBy' : 'thenByDescending';
        const nulls = takeNulls(args, method);
        const { value, write } = this.__rowValue(orderLambda(fieldOrLambda, method), args, method);
        const name = onlyColumn(value);
        const key = name ? { field: this.__columnNameFrom(name, method).column } : { value, write };
        return this.__with(q => { (q.__queryObject.script.thenBy ||= []).push({ ...key, dir, nulls }); });
    }

    /**
     * Materialize rows as plain objects (DTO-style projection). Results are
     * not tracked. `options` are passed to entity.toObject().
     */
    async toObjectList(options){
        // Plain objects straight from the driver rows (no entity, no tracking)
        // whenever that gives exactly what entity.toObject() gave; otherwise
        // (include(), TPH, hasManyThrough) entities are built and converted.
        const q = this.__run();
        q.__plainMode = 'object';
        q.__noTracking = true;
        const rows = await q.__toList();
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
     *   (EF's SetProperty(b => b.X, b => b.X + 1)). Or an operation (see setterOps.js):
     *   { increment: 1 }, { decrement: 5, floor: 0 }, { multiply: 4 }, { max: v }, { min: v }, { ifNull: v },
     *   { from: 'b => b.pieces * b.price' }, { when: 'b => b.tries >= 3', then: 'failed', else: 'ready' }.
     * @param {{ returning?: true|Array }} [options] - gives the rows that were changed, as they are now,
     *   with every column or with the ones named as in pick() (1.62.0)
     * @returns {Promise<number|object[]>} rows affected, or with `returning` the rows
     * @example await db.Blog.where('b => b.rating < $$', 3).executeUpdate({ hidden: true, views: sql`views + 1` });
     * @example const [job] = await db.Job.where('j => j.id == $$ && j.state == "ready"', id)
     *     .executeUpdate({ state: 'running', tries: { increment: 1 } }, { returning: ['j => j.id', 'j => j.tries'] });
     */
    async executeUpdate(setters, options = {}){
        if (!setters || typeof setters !== 'object' || Array.isArray(setters) || Object.keys(setters).length === 0) {
            throw new TypeError('masterrecord: executeUpdate(setters) expects a non-empty object of { column: value | sql`...` }.');
        }
        const q = this.__runWrite('executeUpdate');
        const picks = q.__returned(options, 'executeUpdate');
        const list = [];
        for (const [col, val] of Object.entries(setters)) {
            const { f, column } = this.__writableColumn(col, 'executeUpdate');
            if (f.primary) throw new Error(`masterrecord: executeUpdate — cannot update the primary key '${col}'.`);
            const op = operationOf(val);
            if (val && typeof val === 'object' && typeof val.__rawSql === 'string') {
                list.push({ column, raw: val.__rawSql });
            } else if (op) {
                list.push({ column, ...this.__operation(op, f, col, 'executeUpdate') });
            } else {
                const made = this.__madeFrom(val, f, col);
                const reads = made.columns.filter(name => name !== column);
                const rounded = Boolean(made.source) && WHOLE_TYPES.has(f.type) && !made.source.whole;
                list.push({ column, reads, rounded, ...made });
            }
        }
        const { script } = q.__queryObject;
        if (picks && this.__context.isMySQL) return q.__runReturning(picks, (eng, some) => eng.executeUpdate(some, q.__entity, list), 'executeUpdate');
        return q.__runExecute('executeUpdate', async eng => q.__returnedRows(await eng.executeUpdate(script, q.__entity, list, picks && q.__returningSql(picks)), picks));
    }

    /** What a column gets: { value } | { source } | { choice }, with the `columns` of the row that it is worked out from. */
    __madeFrom(val, f, col){
        const from = sourceOf(val);
        if (from) {
            const source = this.__rowValue(from[0], from.slice(1), `executeUpdate ${col}`, { conditions: false });
            return { source: { ...source, whole: this.__isWhole(source.value) }, columns: source.value.columns().map(c => this.__columnNameFrom(c.column, 'executeUpdate').column) };
        }
        const choice = choiceOf(val);
        if (choice) {
            const [lambda, ...values] = choice.when;
            const when = new TablesCondition(lambda, this.__values(values), `executeUpdate ${col}`);
            const then = this.__madeFrom(choice.then, f, col);
            const otherwise = 'else' in choice ? this.__madeFrom(choice.else, f, col) : null;
            return {
                choice: { when: { write: (engine, alias) => when.sql(this.__writer(engine, alias)) }, then, else: otherwise },
                columns: [...when.columns().map(c => this.__columnNameFrom(c.column, 'executeUpdate').column), ...then.columns, ...(otherwise ? otherwise.columns : [])],
            };
        }
        return { value: this.__toDbValue(f, col, val), columns: [] };
    }

    /** Whether a value worked out from a row is a whole number for sure. */
    __isWhole(value){
        return value.columns().every(({ column }) => WHOLE_TYPES.has(this.__fieldOf(column).type)) && !/\d\.\d/.test(value.lambda) && value.values.every(v => Number.isInteger(v));
    }

    /** An operation such as { decrement: 5, floor: 0 }, with its numbers as the column holds them. */
    __operation({ op, value, floor, ceiling }, f, col, method){
        this.__checkNumericOp(op, f, col, method);
        if (!RECKONING.includes(op)) return { op, value: this.__toDbValue(f, col, value) };
        const numbers = [value, floor, ceiling].map(v => (v === undefined || v === null ? undefined : Number(v)));
        if (value === undefined || value === null || numbers.some(Number.isNaN)) throw new TypeError(`masterrecord: ${method} — '${op}' of '${col}' needs a number, got ${JSON.stringify(value)}.`);
        // A bigint or a decimal given as a text keeps its digits; half a point on a column of whole numbers is rounded after it is added.
        const given = [value, floor, ceiling].map(v => (typeof v === 'boolean' ? Number(v) : v ?? undefined));
        return { op, value: given[0], floor: given[1], ceiling: given[2], rounded: WHOLE_TYPES.has(f.type) && numbers.some(n => n !== undefined && !Number.isInteger(n)) };
    }

    /** The columns that { returning } asks for, or null. */
    __returned(options, method){
        const { returning, ...rest } = options || {};
        if (Object.keys(rest).length) throw new Error(`masterrecord: ${method}() has no option '${Object.keys(rest)[0]}' (returning).`);
        if (returning === undefined || returning === false) return null;
        if (returning === true) return allColumns(this.__entity);
        return readPicks([].concat(returning)).map(p => {
            const { column } = this.__columnNameFrom(p.field, method);
            checkPart(p.part, this.__fieldOf(p.field), p.field);
            return { ...p, column };
        });
    }

    __returningSql(picks){
        const db = this.__dbType();
        return {
            sql: picks.map(p => `${pickSql(quoteName(p.column, db), p.part, db)} AS ${quoteName(p.name, db)}`).join(', '),
            bigints: picks.filter(p => this.__fieldOf(p.field).type === 'bigint').map(p => p.name),
        };
    }

    __returnedRows(rows, picks){
        if (!picks) return rows;
        return rows.map(r => Object.fromEntries(picks.map(p => [p.name, pickValue(r[p.name], p.part, this.__fieldOf(p.field), this.__entity.__name, p.field)])));
    }

    /**
     * { returning } on MySQL, which has no RETURNING: the rows are locked and read, then written by their keys, all in one
     * transaction. `write(engine, script)` writes the rows of `script`.
     */
    async __runReturning(picks, write, kind){
        const deletes = kind === 'executeDelete';
        const keys = tools.primaryKeys(this.__entity);
        if (!keys.length) throw new Error(`masterrecord: { returning } on MySQL needs a primary key; ${this.__entity.__name} has none.`);
        return this.__runExecute(kind, async eng => {
            const { script } = this.__queryObject;
            if (eng.planned) { await write(eng, script); return []; }
            const run = async () => {
                const { sql, bigints } = this.__returningSql(picks);
                const alias = eng.getEntity(this.__entity.__name, script.entityMap);
                const rows = (q, columns, lock) => {
                    const where = q.__conditions(eng);
                    return eng.selectRows(`SELECT ${columns} FROM ${quoteName(this.__entity.__name, 'mysql')} AS ${alias}${where.sql && ` WHERE ${where.sql}`}${lock}`, where.params, bigints);
                };
                const keyList = keys.map((k, i) => `${quoteName(this.__columnNameFrom(k, 'returning').column, 'mysql')} AS key_${i}`).join(', ');
                const found = await rows(this, deletes ? `${keyList}, ${sql}` : keyList, ' FOR UPDATE');
                const out = deletes ? found : [];
                for (let i = 0; i < found.length; i += 500) {
                    const some = this.__ofKeys(keys, found.slice(i, i + 500).map(r => keys.map((_, k) => r[`key_${k}`])), script.entityMap[0].entity);
                    await write(eng, some.__queryObject.script);
                    if (!deletes) out.push(...await rows(some, sql, ''));
                }
                return this.__returnedRows(out, picks);
            };
            return eng.inTransaction() ? run() : this.__context._inOwnTransaction(run);
        });
    }

    /** The rows with these keys, in a query whose table is called `alias`. */
    __ofKeys(keys, rows, alias){
        const q = new queryMethods(this.__entity, this.__context);
        q.__queryObject.skipClause(this.__entity.__name, alias);
        if (keys.length === 1) q.__addCondition('where', `r => r.${keys[0]}.any($$)`, [rows.map(([key]) => key)]);
        else q.__addCondition('where', `r => ${rows.map(() => `(${keys.map(key => `r.${key} == $$`).join(' && ')})`).join(' || ')}`, rows.flat());
        return q;
    }

    /**
     * One UPDATE that gives each row its own values: rows is [[key, { column: value }], ...], every row with the
     * same plain-value columns, the keys distinct and already in this query's where(). See context.bulkUpdate().
     */
    async __updateByKey(keyField, rows){
        const q = this.__runWrite('bulkUpdate');
        const key = this.__writableColumn(keyField, 'bulkUpdate').column;
        const list = Object.keys(rows[0][1]).map(col => {
            const { f, column } = this.__writableColumn(col, 'bulkUpdate');
            if (f.primary) throw new Error(`masterrecord: bulkUpdate — cannot update the primary key '${col}'.`);
            return { column, byKey: { column: key, values: rows.map(([id, values]) => [id, this.__toDbValue(f, col, values[col])]) } };
        });
        return q.__runExecute('bulkUpdate', eng => eng.executeUpdate(q.__queryObject.script, q.__entity, list));
    }

    /** { f, column } for a field name that is a real column of this entity, else a named error. */
    __writableColumn(col, method){
        const def = this.__entity;
        const f = this.__fieldOf(col);
        if (!f || typeof f !== 'object' || f.type === 'hasOne' || f.type === 'hasMany' || f.type === 'hasManyThrough' || f.lifecycle === true) {
            throw new Error(`masterrecord: ${method} — '${col}' is not a column of ${def.__name}.`);
        }
        const column = (f.relationshipType === 'belongsTo' && f.foreignKey) ? f.foreignKey : (f.name || col);
        return { f, column };
    }

    /** A value as the database stores it: field transformers, a Date's stored form, text for a column of text, and 1/0 for booleans off PostgreSQL. */
    __toDbValue(f, col, value){
        return storedValue(value, f, this.__entity.__name, col, this.__context.isPostgres);
    }

    __checkNumericOp(op, f, col, method){
        if (RECKONING.includes(op) && !['integer', 'bigint', 'float', 'decimal'].includes(f.type)) {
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
     * `returning`: true or picks, as in executeUpdate(), gives the rows that were written, in no order (1.62.0). With
     * `update: false` a row that was there is not among them: of two who ask for the same one, one gets it.
     *   const [mine] = await ctx.Lock.upsert({ key, owner }, { on: ['key'], update: false, returning: true });
     * @returns {Promise<number|object[]>} rows written as the database counts them (MySQL counts an updated row as 2), or the rows
     */
    async upsert(rows, opts = {}){
        const list = Array.isArray(rows) ? rows : [rows];
        if (!list.length) return opts.returning ? [] : 0;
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
        const picks = this.__returned({ returning: opts.returning }, 'upsert');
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
                updates.push({ column: c.column, source: 'constant', ...this.__operation(fixed, c.f, field, 'upsert') });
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
        const { __name: table } = this.__entity, columns = cols.map(c => c.column);
        if (picks && db === 'mysql') return this.__upsertReturning(picks, on, list, values.map(row => upsertSql(db, table, columns, [row], conflict, updates)));
        return this.__runExecute('upsert', async eng => {
            let written = 0;
            const rows = [], returning = picks && this.__returningSql(picks);
            for (let i = 0; i < values.length; i += perBatch) {
                const { sql, params } = upsertSql(db, table, columns, values.slice(i, i + perBatch), conflict, updates);
                if (picks) rows.push(...await eng._written(sql, params, returning));
                else written += eng.affectedRows(await eng._runWithParams(sql, params));
            }
            // Rows that came with their own ids: the next row without one must not get an id that is taken, as after insert().
            const numbered = ctx.isPostgres && cols.find((c, i) => c.f.auto === true && values.some(row => row[i] !== null));
            if (numbered) await eng._advanceSequence(this.__entity.__name, numbered.column);
            return picks ? this.__returnedRows(rows, picks) : written;
        });
    }

    /** upsert() with { returning } on MySQL, which has no RETURNING: each row on its own, then the written ones are read, in one transaction. */
    async __upsertReturning(picks, on, list, statements){
        const empty = on.find(k => list.some(row => row[k] === null || row[k] === undefined));
        if (empty) throw new Error(`masterrecord: upsert() with { returning } finds its rows by '${on.join("', '")}' on MySQL: '${empty}' needs a value in every row.`);
        return this.__runExecute('upsert', async eng => {
            const run = async () => {
                const written = [];
                for (const [i, { sql, params }] of statements.entries()) {
                    const result = await eng._runWithParams(sql, params);
                    if (Number(result.insertId) !== WAS_THERE) written.push(on.map(k => list[i][k]));
                }
                const { sql, bigints } = this.__returningSql(picks);
                const rows = [];
                for (let i = 0; i < written.length; i += 500) {
                    const some = this.__ofKeys(on, written.slice(i, i + 500), 'written_');
                    const where = some.__conditions(eng);
                    rows.push(...await eng.selectRows(`SELECT ${sql} FROM ${quoteName(this.__entity.__name, 'mysql')} AS written_ WHERE ${where.sql}`, where.params, bigints));
                }
                return this.__returnedRows(rows, picks);
            };
            return eng.inTransaction() ? run() : this.__context._inOwnTransaction(run);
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
        return this.__runExecute('insert', async eng => {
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
        const q = new queryMethods(this.__entity, this.__context);
        q.__noTracking = true;
        q.__ignoredFilters = true;
        const r = await q.__findById(keys, keys.map(k => key[k]));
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
     * @param {{ returning?: true|Array }} [options] - gives the deleted rows, as executeUpdate() gives the changed ones (1.62.0)
     * @returns {Promise<number|object[]>} rows affected, or with `returning` the rows
     * @example await db.Session.where('s => s.expiresAt < $$', now).executeDelete();
     */
    async executeDelete(options = {}){
        const q = this.__runWrite('executeDelete');
        const picks = q.__returned(options, 'executeDelete');
        if (picks && this.__context.isMySQL) return q.__runReturning(picks, (eng, some) => eng.executeDelete(some, q.__entity), 'executeDelete');
        return q.__runExecute('executeDelete', async eng => q.__returnedRows(await eng.executeDelete(q.__queryObject.script, q.__entity, picks && q.__returningSql(picks)), picks));
    }

    /** The copy that a set-based write runs. It refuses what the statement would leave out: that would reach more rows than written. */
    __runWrite(name){
        const q = this.__run();
        const s = q.__queryObject.script;
        q.__notWithRaw(name);
        if (q.__includes.length) throw new Error(`masterrecord: ${name}() does not support include() — filter on the table's own columns.`);
        if (hasTake(s) || s.skip) {
            throw new Error(`masterrecord: ${name}() writes every row the conditions match and cannot be limited with take() or skip(). Read the keys of those rows first and name them: .where('r => r.id.any($$)', ids).${name}(...).`);
        }
        if (q.__groupBy) throw new Error(`masterrecord: ${name}() cannot be combined with groupBy().`);
        // Global query filters apply to set-based writes too (EF applies them to
        // ExecuteUpdate/ExecuteDelete): a soft-delete filter keeps deleted rows
        // out of a bulk update; a tenant filter scopes a bulk delete.
        q.__addQueryFilters();
        q.__nameTable();
        return q;
    }

    async __runExecute(kind, fn){
        const ctx = this.__context;
        const engine = await this.__ready();
        if (ctx._hasListeners('writing')) await ctx._beforeWrite(kind, [this.__entity.__name]);
        const run = async () => {
            const affected = await fn(engine);
            if (kind === 'executeDelete') ctx._rowsDeleted(this.__entity.__name);
            else ctx._tableChanged(this.__entity.__name);
            return affected;
        };
        // Inside a user transaction (this context's, or the one another context
        // on the connection opened around us) it runs there; otherwise it waits
        // for the other units of work on the shared connection.
        return ctx._unitOfWork(() => ctx._execWithRetry(run));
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
        if (this.__includes.length) return null;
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
                tools.note(mod, { __noTracking: true });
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
     *
     * Or on a condition that names both tables (1.62.0):
     *   ctx.Card.join(ctx.Board, '(c, b) => c.board_id == b.id && c.room_id == b.room_id')
     */
    join(other, leftKey, ...args){
        return JoinQuery.from(this, 'JOIN', other, leftKey, args);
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
        return this.__with(q => { q.__groupBy = cols; });
    }

    /**
     * The `when` of a conditional aggregate, as a condition: a lambda, a lambda with its values
     * ['o => o.due_at < $$', now], or an object { metric: 'tokens', status: ['ok', 'warn'], gone: null }.
     * A column of the object takes a range too, in the words of an index condition (1.62.0):
     * { due_at: { atLeast: from, lessThan: to }, closed_at: { isNull: false }, kind: { notEquals: 'x' } }.
     */
    __aggregateWhen(when, method){
        if (typeof when === 'string' || typeof when === 'function' || Array.isArray(when)) {
            const [lambda, ...values] = [].concat(when);
            const condition = new TablesCondition(lambda, this.__values(values), method);
            for (const { column } of condition.columns()) this.__columnNameFrom(column, method);
            return condition;
        }
        if (!when || typeof when !== 'object' || !Object.keys(when).length) {
            throw new Error(`masterrecord: ${method} — when: needs a condition such as 'x => x.done == 1', or an object of { column: value }.`);
        }
        const words = { equals: '==', notEquals: '!=', greaterThan: '>', atLeast: '>=', lessThan: '<', atMost: '<=' };
        const parts = [], values = [];
        for (const [field, value] of Object.entries(when)) {
            const { f, column } = this.__writableColumn(field, `${method} when`);       // a relation's name stands for its key
            const said = (what) => new Error(`masterrecord: ${method} — when.${field} ${what}`);
            const compare = (test, v) => { parts.push(`x.${column}${test}`); values.push(v); };
            if (Array.isArray(value)) {
                if (!value.length) throw said('is an empty list.');
                compare('.any($$)', value.map(v => this.__toDbValue(f, field, v)));
            } else if (value && Object.getPrototypeOf(value) === Object.prototype) {
                if (!Object.keys(value).length) throw said('is an empty object.');
                for (const [word, v] of Object.entries(value)) {
                    if (word === 'isNull') {
                        if (typeof v !== 'boolean') throw said('isNull is true or false.');
                        parts.push(`x.${column} ${v ? '==' : '!='} null`);
                        continue;
                    }
                    if (!Object.hasOwn(words, word)) throw said(`has no '${word}' (${[...Object.keys(words), 'isNull'].join(', ')}).`);
                    if (v === null || v === undefined || Array.isArray(v)) throw said(`${word} takes one value; null is { isNull: true }.`);
                    compare(` ${words[word]} $$`, this.__toDbValue(f, field, v));
                }
            } else if (value === null || value === undefined) parts.push(`x.${column} == null`);
            else compare(' == $$', this.__toDbValue(f, field, value));
        }
        return new TablesCondition(`x => ${parts.join(' && ')}`, values, method);
    }

    /**
     * Aggregates per group of groupBy(), or without groupBy() one object for all rows (1.62.0):
     *
     *   await ctx.Order.where('o => o.year == $$', 2026).aggregate({ n: 'count', worth: ['sum', 'o => o.pieces * o.price'],
     *       late: ['count', null, { when: ['o => o.due_at < $$ && o.sent_at == null', now] }] });
     *   // -> { n: 12, worth: 980, late: 2 }
     */
    async aggregate(spec, opts = {}){
        const q = this.__run();
        q.__notWithRaw('aggregate');
        q.__addQueryFilters();
        q.__nameTable();
        const engine = await q.__ready();
        const { script } = q.__queryObject;
        const alias = engine.getEntity(q.__entity.__name, script.entityMap);
        const w = q.__writer(engine, alias);
        const groups = (q.__groupBy || []).map(g => ({ field: g.field, name: g.column, sql: `${alias}.${quoteName(g.column, w.db)}`, def: q.__fieldOf(g.field) }));
        const aggs = readAggregates(spec, {
            taken: groups.map(g => g.name),
            value: (column, method) => {
                const lambda = /=>/.test(String(column)) ? column : `x => x.${this.__columnNameFrom(column, method).field}`;
                const { value } = q.__rowValue(lambda, [], method, { conditions: false });
                return { value, def: value.def(w) };
            },
            when: (when, method) => q.__aggregateWhen(when, method),
        });
        const options = readGroupOptions(opts, aggs, groups.map(g => g.name), q.__context.isPostgres);
        const params = [];
        const select = groupedSelect(groups, aggs, w, params);
        const conditions = q.__conditions(engine);
        const where = conditions.sql && ` WHERE ${placed(conditions, params, w.db)}`;
        const limit = groups.length ? limitSql(hasTake(script) ? script.take : null, script.skip, w.db) : '';
        const sql = `SELECT ${select} FROM ${quoteName(q.__entity.__name, w.db)} AS ${alias}${where}${groupedTail(groups, options, w, params)}${limit}`;
        const rows = await q.__context._execWithRetry(() => engine.selectRows(sql, params, groupedBigints(groups, aggs)));
        const read = (rows || []).map(r => {
            const o = {};
            for (const g of groups) o[g.field] = FieldTransformer.materialize(r[g.name], g.def);
            for (const a of aggs) o[a.alias] = aggregateValue(r[a.alias], a.fn, a.def);
            return o;
        });
        return groups.length ? read : read[0];
    }

    /** { field, column } for a lambda ('o => o.status') or bare column name; validates it is a scalar column. */
    __columnNameFrom(query, method){
        const field = /=>/.test(String(query)) ? readColumn(query, method).field : this.__navNameFrom(query);
        const def = field ? this.__fieldOf(field) : null;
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
     * 'c => c' stands for every column. One that is named can also be a value worked out from the row, or
     * whether a condition holds, with its values behind the lambda (1.62.0):
     *
     *       .pick('c => c', { at: 'c => c.due_at ?? c.created_at', mine: ['c => c.owner_id == $$', me] })
     *
     * Ends in toList(), single() or first(). After join() it takes columns of every table.
     */
    pick(...specs){
        const picks = readPicks(specs, () => allColumns(this.__entity)).map(p => {
            if (p.value) {
                for (const { column } of p.value.columns()) this.__columnNameFrom(column, 'pick');
                return p;
            }
            const { column } = this.__columnNameFrom(p.field, 'pick');
            checkPart(p.part, this.__fieldOf(p.field), p.field);
            return { ...p, column };
        });
        return this.__with(q => { q.__picks = picks; });
    }

    /** The rows of a query with pick(). */
    async __pickedRows(){
        const ctx = this.__context, script = this.__queryObject.script;
        if (script.raw || script.select || this.__includes.length || this.__useCache) {
            throw new Error('masterrecord: pick() cannot be combined with raw(), select(), include() or cache().');
        }
        const engine = await this.__ready();
        const db = ctx.isSQLite ? 'sqlite' : ctx.isMySQL ? 'mysql' : 'postgres';
        const quote = (n) => (db === 'postgres' ? `"${n}"` : db === 'mysql' ? `\`${n}\`` : `[${n}]`);
        const alias = engine.getEntity(this.__entity.__name, script.entityMap);
        const w = this.__writer(engine, alias);
        const list = (params) => this.__picks.map(p => `${p.value ? placed(p.value.sql(w), params, db) : pickSql(`${alias}.${quote(p.column)}`, p.part, db)} AS ${quote(p.name)}`).join(', ');
        const def = (p) => (p.value ? p.value.type(w) : this.__fieldOf(p.field));
        // The values of the list stand in front of the others, and on PostgreSQL have the numbers behind theirs.
        script.pick = PICK_LIST;
        const { query, params: others } = engine.buildQuery(script, this.__entity, ctx);
        const params = db === 'postgres' ? [...others] : [];
        const sql = query.replace(PICK_LIST, () => list(params));
        if (db !== 'postgres') params.push(...others);
        const rows = await ctx._execWithRetry(() => engine.selectRows(sql, params, this.__picks.filter(p => def(p)?.type === 'bigint').map(p => p.name)));
        return rows.map(r => Object.fromEntries(this.__picks.map(p => [p.name, pickValue(r[p.name], p.part, def(p), this.__entity.__name, p.field || p.name)])));
    }

    /** LEFT JOIN: like join(), keeping rows with no match (the joined columns are null). */
    leftJoin(other, leftKey, ...args){
        return JoinQuery.from(this, 'LEFT JOIN', other, leftKey, args);
    }

    /**
     * Sort ascending. On a query that has an order already, this one takes its place.
     *
     * Rows without a value come first on SQLite and MySQL and last on PostgreSQL; with
     * { nulls: 'first' } or { nulls: 'last' } they are at the same end on all three (1.62.0).
     *
     * It also sorts by a value worked out from the row, or by whether a condition holds:
     * the rows for which it does not come first, and last with orderByDescending() (1.62.0).
     *
     * @example
     * await ctx.Task.orderBy(t => t.due_at, { nulls: 'last' }).thenBy(t => t.id).toList();
     * await ctx.Task.orderByDescending('t => t.owner_id == $$', me).thenBy('t => t.due_at ?? t.created_at').toList();
     */
    orderBy(query,  ...args){
        const nulls = takeNulls(args, 'orderBy');
        return this.__with(q => q.__addOrder('orderBy', query, args, nulls));
    }

    /** Sort descending, with { nulls } as in orderBy(). On a query that has an order already, this one takes its place. */
    orderByDescending(query,  ...args){
        const nulls = takeNulls(args, 'orderByDescending');
        return this.__with(q => q.__addOrder('orderByDescending', query, args, nulls));
    }

    __addOrder(method, query, args = [], nulls = undefined){
        const lambda = orderLambda(query, method);
        // Several columns: 'n => [n.team, n.rank]'.
        const several = /=>\s*\[/.test(lambda);
        const { value, write } = several ? {} : this.__rowValue(lambda, args, method);
        const s = this.__queryObject.script;
        s.orderNulls = nulls;
        if (s.orderBy || s.orderByDesc) { s.orderBy = s.orderByDesc = false; s.thenBy = undefined; }
        const place = method === 'orderBy' ? 'orderBy' : 'orderByDesc';
        if (several) {
            this.__queryObject[place](lambda, this.__entity.__name);
            return;
        }
        const name = onlyColumn(value);
        if (name) {
            this.__queryObject[place](`${value.names[0]} => ${value.names[0]}.${name}`, this.__entity.__name);
            return;
        }
        if (!s.entityMap.length) this.__queryObject.skipClause(this.__entity.__name, value.names[0]);
        s[place] = { value, write };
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
        return this.__with(q => { q.__useCache = true; });
    }

    raw(query){
        return this.__with(q => { q.__queryObject.raw(query); });
    }

    /* WHERE and AND work together its a way to add to the WHERE CLAUSE DYNAMICALLY */
    and(query,  ...args){
        const values = this.__values(args);
        return this.__with(q => q.__addCondition('and', query, values));
    }

    where(query,  ...args){
        const values = this.__values(args);
        return this.__with(q => q.__addCondition('where', query, values));
    }

    /**
     * The rows for which another table, query or join has a row that fits (EXISTS), or has none
     * (NOT EXISTS). The first name of the lambda is the row of this query, the others are the
     * tables of the other one:
     *
     *   await ctx.Card.whereExists(ctx.Vote.where('v => v.value > 0'),
     *       '(c, v) => v.card_id == c.id && v.user_id == c.owner_id').toList();
     *   await ctx.Card.whereNotExists(ctx.Label.join(ctx.CardLabel, 'l => l.id', 'x => x.label_id'),
     *       '(c, l, x) => x.card_id == c.id && l.name == $$', 'done').count();
     */
    whereExists(other, lambda, ...values){ return this.__whereExists('whereExists', other, lambda, values); }
    whereNotExists(other, lambda, ...values){ return this.__whereExists('whereNotExists', other, lambda, values); }

    __whereExists(method, other, lambda, args){
        if (!this.__isQueryBuilder(other) && !(other instanceof JoinQuery)) {
            throw new Error(`masterrecord: ${method}() takes a dbset, a query or a join, e.g. .${method}(ctx.Vote, '(c, v) => v.card_id == c.id').`);
        }
        this.__sameDatabase(other, method);
        const condition = new TablesCondition(lambda, this.__values(args), method);
        const rows = JoinQuery.rowsOf(other, condition, condition.names.slice(0, 1), method);
        return this.__with(q => {
            const script = q.__queryObject;
            if (!script.script.entityMap.length) script.skipClause(this.__entity.__name, condition.names[0]);
            const alias = script.script.entityMap[0].entity;
            for (const { table, column } of condition.columns()) if (table === condition.names[0]) this.__columnNameFrom(column, method);
            const token = q.__placeSubquery((engine) => rows.__existsSql(engine, condition, new Map([[condition.names[0], this.__writer(engine, aliasSql(alias)).table()]])), other.__context);
            script.exists(token, method === 'whereNotExists', this.__entity.__name);
        });
    }

    /**
     * The first `n` rows of each group, in the order of this query (by the primary key when it has
     * none): the newest message of each chat, the three largest files of each folder.
     *
     *   await ctx.Message.where('m => m.hidden == 0').orderByDescending('m => m.id').takePer(1, 'm => m.chat_id').toList();
     *
     * What follows is about these rows: where() filters them, join() joins them, count() counts them.
     */
    takePer(n, ...columns){
        const count = validateRowCount(n, 'takePer');
        const groups = columns.flat().map(c => this.__columnNameFrom(c, 'takePer').column);
        if (!groups.length) throw new Error("masterrecord: takePer(n, column) needs the column whose rows belong together, e.g. takePer(1, 'm => m.chat_id').");
        const keys = tools.primaryKeys(this.__entity);
        if (keys.length !== 1) throw new Error(`masterrecord: takePer() needs a table with one primary key column; ${this.__entity.__name} has ${keys.length}.`);
        return this.__with(q => {
            q.__notWithRaw('takePer');
            const { script } = q.__queryObject;
            if (script.search || hasTake(script) || script.skip || script.lock || script.select) throw new Error('masterrecord: takePer() goes before take(), skip(), select() and forUpdate(), and not after search().');
            if (!q.__hasOrder()) q.__orderByKey(false);
            const ranked = q.__copy();
            ranked.__addQueryFilters();
            ranked.__nameTable();
            // Of the conditions this query has only the rows that were counted; its order stays.
            const fresh = new queryMethods(q.__entity, q.__context).__queryObject;
            for (const key of ['entityMap', 'parentName', 'orderBy', 'orderByDesc', 'orderNulls', 'thenBy']) fresh.script[key] = ranked.__queryObject.script[key];
            q.__queryObject = fresh;
            const key = this.__columnNameFrom(keys[0], 'takePer').column;
            const token = q.__placeSubquery((engine) => ranked.__firstOfEach(engine, groups, count, key), q.__context);
            const { entity } = fresh.script.entityMap[0];
            fresh.where(`${entity} => ${entity}.${keys[0]}.any(${token})`, q.__entity.__name);
        });
    }

    /** The keys of the first rows of each group: { query, params }. */
    __firstOfEach(engine, groups, count, key){
        const { script } = this.__queryObject, db = this.__dbType();
        const { sql, params } = this.__conditions(engine);
        const alias = engine.getEntity(this.__entity.__name, script.entityMap);
        const column = (name) => `${alias}.${quoteName(name, db)}`;
        // The place stands in front of the conditions in the SQL, so its values go first where they go by their place.
        const own = [];
        const place = `ROW_NUMBER() OVER (PARTITION BY ${groups.map(column).join(', ')} ${engine.buildOrderBy(script, this.__entity, own)})`;
        const where = sql && ` WHERE ${placed({ sql, params }, own, db)}`;
        return {
            query: `SELECT ${quoteName(key, db)} FROM (SELECT ${column(key)}, ${place} AS place_ FROM ${quoteName(this.__entity.__name, db)} AS ${alias}${where}) AS ranked_ WHERE place_ <= ${count}`,
            params: own,
        };
    }

    __addCondition(method, query, values){
        // Transform .includes() syntax to .any() syntax
        const { query: text, args } = this.__transformIncludes(query.toString(), values);
        const str = this.__validateAndCollectParameters(text, args, method);
        // The engines write every where() and then every and(), and SQLite and MySQL bind the values by their place in
        // the SQL. So the first condition is the where(), and after an and() each one is an and(): the order written.
        const script = this.__queryObject.script;
        const place = !script.where ? 'where' : script.and.length ? 'and' : method;
        this.__queryObject[place](str, this.__entity.__name);
    }

    /**
     * EF Core `Include`: load a relation together with the rows of this query.
     * Works for belongsTo, hasOne, hasMany, hasManyThrough and manyToMany. After
     * the main query, ONE query (IN on the keys) loads the relation for all rows,
     * on every engine; the target's query filters apply. The whole relation is
     * loaded: a condition or a column list inside include() is refused.
     *
     * @example const authors = await db.Author.include(a => a.Posts).toList();
     */
    include(query, ...args){
        const nav = this.__relationFrom(query, args, 'include');
        return this.__with(q => { q.__includes.push([nav]); });
    }

    /**
     * EF Core `ThenInclude`: load the next level of the include() before it —
     * `db.Post.include('p => p.tags').thenInclude('t => t.category')`. One query
     * per level; chain thenInclude() again for deeper levels.
     */
    thenInclude(query, ...args){
        const nav = this.__relationFrom(query, args, 'thenInclude');
        return this.__with(q => {
            if (!q.__includes.length) throw new Error('masterrecord: thenInclude() must follow include().');
            q.__includes[q.__includes.length - 1].push(nav);
        });
    }

    /**
     * EF Core `AsSplitQuery`: a query per relation instead of one joined query.
     * include() always works that way, so this changes nothing; it is here for
     * code that calls it.
     */
    asSplitQuery(){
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

    /** The relation that include() or thenInclude() names: 'p => p.tags', p => p.tags or 'tags'. */
    __relationFrom(query, args, method){
        const text = String(query ?? '').trim();
        const found = text.match(/^(?:\(?\s*[A-Za-z_$][\w$]*\s*\)?\s*=>\s*[A-Za-z_$][\w$]*\s*\.\s*)?([A-Za-z_$][\w$]*)\s*(.*)$/s);
        if (!found) throw new Error(`masterrecord: ${method}() expects a relation, e.g. ${method}('p => p.tags') or ${method}('tags').`);
        if (found[2] || args.length) {
            throw new Error(`masterrecord: ${method}() loads the whole relation '${found[1]}' and takes no condition, column list or parameters. Use a query filter, or read the related rows with a query of their own; thenInclude() loads the next level.`);
        }
        return found[1];
    }

    /** What the cache key of this query needs to know about its include()s: which relations, and with which query filters. */
    __includesKey(){
        if (!this.__includes.length) return '';
        const ignored = this.__ignoredFilters instanceof Set ? [...this.__ignoredFilters].sort() : this.__ignoredFilters;
        return `#include:${JSON.stringify([this.__includes, ignored])}`;
    }

    /** Load the relations of include() and thenInclude() for the rows of this query (a list or one row). */
    async __loadIncludes(result){
        if (!this.__includes.length) return;
        const roots = Array.isArray(result) ? result : (result ? [result] : []);
        if (!roots.length) return;
        const run = new Map();   // navigations this query has loaded (see __batchLoadNavigation)
        for (const path of this.__includes) {
            let level = roots;
            for (const nav of path) {
                level = await this.__context.__batchLoadNavigation(level, nav, { ignoredFilters: this.__ignoredFilters, noTracking: this.__noTracking, run });
                if (!level.length) break;
            }
        }
    }

    // only takes a array of selected items
    select(query,  ...args){
        const values = this.__values(args);
        return this.__with(q => q.__addSelect(query, values));
    }

    __addSelect(query, args = []){
        let str = query.toString();
        const changed = /\.\s*[A-Za-z_$][\w$]*\s*\.\s*(length|slice|substring|substr)\b/.exec(str);
        if(changed) throw new Error(`masterrecord: select() takes columns as they are; for .${changed[1]} use pick({ name: 'c => c.col.${changed[1] === 'length' ? 'length' : 'slice(0, 300)'}' }).`);
        str = this.__validateAndCollectParameters(str, args, 'select');
        this.__queryObject.select(str, this.__entity.__name);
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
     * @param {object} opts
     * @param {string[]} [opts.in] - The columns to look in: all columns of the
     *   index or some of them. Required. MySQL needs a FULLTEXT index on exactly
     *   these columns.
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
        for (const name of columns) {
            if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`search() requires \`in\` to hold names of columns, received: ${JSON.stringify(name)}`);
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
        const search = {
            // Their names are written into the SQL: each must be a column of this table.
            columns: [...new Set(columns.map(name => this.__columnNameFrom(name, 'search').column))],
            query,
            // The plain words of a prefix search; each engine writes them its own way.
            prefix: prefix ? (query.normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu) || []) : null,
            config,
        };
        return this.__with(q => { q.__queryObject.script.search = search; });
    }

    take(number){
        const take = validateRowCount(number, 'take');
        return this.__with(q => { q.__queryObject.script.take = take; });
    }

    skip(number){
        const skip = validateRowCount(number, 'skip');
        return this.__with(q => { q.__queryObject.script.skip = skip; });
    }

    
    // ------------------------------- FUNCTIONS THAT MAKE THE SQL CALL START FROM HERE ON -----------------------------------------------------
    // ---------------------------------------------------------------------------------------------------------------------------------------

    /** How many rows the conditions match; take() and skip() do not count. */
    async count(query,  ...args){
        const values = this.__values(args);
        const q = this.__runOnRows();
        if (q.__queryObject.script.raw) {
            if (query) q.__notWithRaw('count(condition)');
            return q.__countRaw();
        }
        // A column, 'e => e.amount', counts the rows that have a value in it. Anything else is a condition, as in where().
        if(query && /^\s*\(?\s*[\w$]+\s*\)?\s*=>\s*[\w$]+\s*\.\s*\w+\s*;?\s*$/.test(query.toString())){
            const str = q.__validateAndCollectParameters(query.toString(), values, 'count');
            q.__queryObject.count(str, q.__entity.__name);
        }
        else if(query) q.__addCondition('and', query, values);

        // Global query filters (soft delete / tenant) apply to counts too.
        q.__addQueryFilters();
        q.__nameTable();
        const ctx = q.__context;
        const engine = await q.__ready();

        if(!(ctx.isSQLite || ctx.isMySQL || ctx.isPostgres)){
            throw new Error('No database type configured. Ensure context.env() or context.useMySql()/useSqlite() has been called and awaited.');
        }

        const entityValue = await ctx._execWithRetry(() => engine.getCount(q.__queryObject, q.__entity, ctx));
        const raw = (entityValue && typeof entityValue === 'object') ? entityValue[Object.keys(entityValue)[0]] : entityValue;
        return toCountNumber(raw);
    }

    /** raw('SELECT COUNT(*) …').count() is what that SQL counted; of any other raw() it is the number of its rows. */
    async __countRaw(){
        const script = this.__queryObject.script;
        const engine = await this.__ready();
        const rows = await this.__context._execWithRetry(() => engine.all(script, this.__entity, this.__context)) || [];
        const values = rows.length === 1 ? Object.values(rows[0]) : [];
        return values.length === 1 && /\bselect\s+\w+\s*\(/i.test(script.raw) ? toCountNumber(values[0]) : rows.length;
    }

    /** Sort by the primary key, by every column of a composite one. */
    __orderByKey(descending) {
        tools.primaryKeys(this.__entity).forEach((key, i) => {
            if (i === 0) this.__addOrder(descending ? 'orderByDescending' : 'orderBy', `e => e.${key}`);
            else (this.__queryObject.script.thenBy ||= []).push({ field: key, dir: descending ? 'DESC' : 'ASC' });
        });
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
        const q = this.__run();
        if (!q.__hasOrder()) q.__orderByKey(false);
        q.__queryObject.script.take = 1;
        return q.__single();
    }

    /**
     * The last row in the query's own order: the same sort, turned round. By primary key when it has none.
     */
    async last() {
        const q = this.__run();
        q.__notWithRaw('last');
        const s = q.__queryObject.script;
        if (s.search && !(s.orderBy || s.orderByDesc || (s.thenBy && s.thenBy.length))) {
            throw new Error('masterrecord: last() after search() needs an orderBy(): a search has no last row of its own.');
        }
        if (q.__hasOrder()) {
            const ascending = s.orderBy;
            s.orderBy = s.orderByDesc;
            s.orderByDesc = ascending;
            s.orderNulls = otherEnd(s.orderNulls);
            s.thenBy = (s.thenBy || []).map((key) => ({ ...key, dir: key.dir === 'DESC' ? 'ASC' : 'DESC', nulls: otherEnd(key.nulls) }));
        } else {
            q.__orderByKey(true);
        }
        s.take = 1;
        return q.__single();
    }

    /**
     * Check if any records match the query
     */
    async exists() {
        return this.__run().__exists();
    }

    async __exists() {
        if (this.__queryObject.script.take === 0) return false;
        this.__queryObject.script.take = 1;
        return (await this.__single()) !== null;
    }

    /**
     * Extract single column values as array
     */
    async pluck(fieldName) {
        if (!fieldName || typeof fieldName !== 'string') {
            throw new Error('pluck() requires a field name string');
        }

        const def = this.__fieldOf(fieldName);
        if (!def) {
            throw new Error(`Field '${fieldName}' does not exist on ${this.__entity.__name}`);
        }
        // Of a relation it is the key, whichever of its two names is given.
        const column = def.relationshipType === 'belongsTo' && def.foreignKey ? def.foreignKey : fieldName;

        // SQL projection (SELECT <field> only) with no tracking — pluck is a
        // read of one column, not a full-entity load.
        const q = this.__run();
        q.__noTracking = true;
        q.__addSelect(`r => r.${column}`);
        const rows = await q.__toList();
        return rows.map(entity => entity[column]);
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
     * The place of a subquery in this query's SQL. Its parameters go into this
     * query's list in order (renumbered on PostgreSQL). `write(engine)` gives its
     * { query, params }: the SQL is text only, so any engine of the right kind can
     * write it. The PostgreSQL one is loaded with the first connection: before
     * that the subquery is kept and written when this query is asked.
     */
    __placeSubquery(write, context){
        const dbType = this.__dbType();
        const { script, parameters } = this.__queryObject;
        const token = `__mrsub${Object.keys(script.subqueries).length}__`;
        const engine = context._SQLEngine || this.__context._SQLEngine || (dbType === 'mysql' ? new MySQLEngine() : null);
        if(!engine){
            script.subqueries[token] = '';
            keepSubquery(script, token, write);
            return token;
        }
        const { query, params } = write(engine);
        if(dbType === 'postgres') script.subqueries[token] = moveParameters(query, params, parameters);
        else {
            for(const v of params) parameters.addParam(v, dbType);
            script.subqueries[token] = onOneLine(query);
        }
        return token;
    }

    __sameDatabase(sub, methodName){
        const own = this.__dbType(), other = sub.__context.isSQLite ? 'sqlite' : sub.__context.isMySQL ? 'mysql' : sub.__context.isPostgres ? 'postgres' : 'unknown';
        if(own !== other) throw new Error(`Query argument error in ${methodName}: the subquery's context is ${other}, this query's is ${own}; both must be on the same database.`);
    }

    /**
     * How a query is written as an IN subquery. It must select exactly one
     * column, and run on the same database. Its global query filters apply.
     * `sub` is a copy of its own (see __values).
     */
    __subqueryWriter(sub, methodName){
        this.__sameDatabase(sub, methodName);
        // MySQL refuses a LIMIT in the subquery of an IN itself, not in a table inside it.
        const inside = (limited, written) => (limited && this.__context.isMySQL ? { ...written, query: `SELECT * FROM (${onOneLine(written.query)}) AS limited_` } : written);
        if(sub instanceof JoinQuery){
            sub.__oneColumn(methodName);
            return (engine) => { const { sql, params } = sub.__sql(engine); return inside(sub.__take !== null || sub.__skip !== null, { query: sql, params }); };
        }
        sub.__notWithRaw('any');
        sub.__addQueryFilters();
        sub.__nameTable();
        const script = sub.__queryObject.script;
        const fields = script.select && script.select.selectFields;
        if(!fields || fields.length !== 1){
            throw new Error(`Query argument error in ${methodName}: a subquery must select exactly one column, e.g. ctx.${sub.__entity.__name}.where(...).select('x => x.id').`);
        }
        // One column: a search in a subquery says which rows, and brings no rank.
        if(script.search) script.search = { ...script.search, ranked: false };
        return (engine) => {
            writeSubqueries(script, engine);
            return inside(hasTake(script) || script.skip, engine.buildQuery(script, sub.__entity, sub.__context));
        };
    }

    __validateAndCollectParameters(str, args, methodName){
        // What stands in quotes is a text: a $ in it is no placeholder.
        const { text, quoted } = takeQuoted(str);
        // Normalize `<ident>.$$` (e.g. `ctx.$$`, `this.$$`) to bare `$$` so
        // TypeScript/ESLint-clean lambdas like `(u) => u.id == ctx.$$` work
        // identically to `'u => u.id == $$'`. The lambda is never evaluated
        // at runtime — only stringified — so the property path doesn't matter.
        // Note: `$$$$` in a String.prototype.replace replacement string means
        // a literal `$$` (each `$$` escapes to a single `$`).
        str = text.replace(/[A-Za-z_$][\w$]*\.\$\$/g, '$$$$');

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
                const column = this.__columnBeside(str, nextAt);
                const compared = (value) => comparedValue(value, column, this.__context.isPostgres);

                // A masterrecord query as the value of .any($$) is a subquery:
                // `r.board_id.any($$)` with ctx.Board.where(...).select('b => b.id')
                // becomes `board_id IN (SELECT b.id FROM Board AS b WHERE ...)`.
                if(this.__isQueryBuilder(item) || item instanceof JoinQuery){
                    if(!inAny){
                        const msg = `Query argument error in ${methodName}: a query can only be the value of .any($$) (an IN subquery), e.g. r.board_id.any($$) with ctx.Board.where(...).select('b => b.id').`;
                        console.error(msg);
                        throw new Error(msg);
                    }
                    const token = this.__placeSubquery(this.__subqueryWriter(item, methodName), item.__context);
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
                    const placeholders = this.__queryObject.parameters.addParams(itemArray.map(compared), dbType);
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
                    const placeholder = this.__queryObject.parameters.addParam(compared(item), dbType);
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
        return putQuotedBack(str, quoted);
    }

    /** The definition of the column that the placeholder at `at` is compared with, `r.name == $$`, `r.name.any($$)` or `$$ == r.name`; undefined when it is none. */
    __columnBeside(str, at){
        const before = str.slice(0, at);
        const m = /\.([A-Za-z_]\w*)\s*(?:[=!]==?|[<>]=?)\s*$/.exec(before)
            // (r.scope ?? '') == $$ and r.scope ?? $$
            || /\(\s*[A-Za-z_$][\w$]*\.([A-Za-z_]\w*)\s*\?\?[^()]*\)\s*(?:[=!]==?|[<>]=?)\s*$/.exec(before)
            || /\.([A-Za-z_]\w*)\s*\?\?\s*$/.exec(before)
            || /\.([A-Za-z_]\w*)\.(?:any|like|ilike)\([^()]*$/.exec(before)
            || /^\$\$?\s*(?:[=!]==?|[<>]=?)\s*[A-Za-z_$][\w$]*\.([A-Za-z_]\w*)/.exec(str.slice(at));
        return m ? this.__fieldOf(m[1]) : undefined;
    }

    // Convenience method: Find record by primary key ID
    async findById(...ids){
        const keys = tools.primaryKeys(this.__entity);
        if (!keys.length) {
            throw new Error(`findById error: No primary key defined on entity '${this.__entity.__name}'`);
        }
        // Composite keys (EF HasKey(a, b)): findById(a, b) or findById({ a, b })
        const values = this.__keyValuesFromArgs(keys, ids, 'findById');
        return this.__run().__findById(keys, values);
    }

    __findById(keys, values){
        keys.forEach((key, i) => this.__addCondition('and', `r => r.${key} == $$`, [values[i]]));
        return this.__single();
    }

    /**
     * This query in the cache: `result` when it is there, and what the read
     * tells it. The key has the database, so contexts of two databases or
     * PostgreSQL schemas never answer each other. In an open transaction the
     * cache is left alone, both ways: the rows are not everybody's before the
     * commit. `extra` tells the shapes of a row apart.
     *
     * A cache in this process holds entities. One in Redis cannot: it holds the
     * rows of the database (`keepsRows`), and the query makes entities of them as
     * it does after a read.
     */
    async __cached(extra){
        const ctx = this.__context;
        const cache = ctx._queryCache;
        const script = this.__queryObject.script;
        const table = this.__entity.__name;
        const key = cache.generateKey(`${ctx._databaseId()}|${tools.keyText(script)}${this.__includesKey()}${extra}`,
            script.parameters ? script.parameters.getParams() : [], table);
        let shared = !ctx.connectionInTransaction;
        // Asked for before the read: when the table changes while the read is under way, its rows are not kept.
        const stamp = shared && typeof cache.stamp === 'function' ? await cache.stamp(table) : undefined;
        const keepsRows = cache.keepsRows === true;
        return {
            keepsRows,
            // `await` so an async cache (RedisQueryCache) works: without it a
            // Promise is always truthy and `.cache()` queries returned a
            // Promise-of-entity instead of the entity.
            result: shared ? await cache.get(key, stamp) : null,
            // SQLite contexts share one connection: by now somebody else's transaction can be open on it.
            reading: () => { shared = shared && !ctx.connectionInTransaction; },
            keep: (rows, result) => { if (shared && !ctx.connectionInTransaction) cache.set(key, keepsRows ? rows : result, table, stamp); },
        };
    }

    async single(){
        return this.__run().__single();
    }

    async __single(){
        this.__addQueryFilters();   // global query filters (soft delete / tenant)
        await this.__ready();   // the cache key needs the SQL of every subquery
        // If no clauses were used before single(), seed defaults so SQL is valid
        if(this.__queryObject.script.entityMap.length === 0){
            this.__queryObject.skipClause(this.__entity.__name);
            this.__queryObject.script.take = 1;
        }
        if(this.__picks){
            this.__queryObject.script.take = 1;
            return (await this.__pickedRows())[0] ?? null;
        }

        // Check cache first (if enabled for this query)
        const cache = this.__useCache ? await this.__cached('') : null;
        if (cache && cache.result) {
            if (!cache.keepsRows) return cache.result;
            const cached = this.__singleEntityBuilder(cache.result);
            await this.__loadIncludes(cached);
            return cached;
        }

        // Cache miss - execute query
        let result = null;
        let read = null;
        if(this.__context.isSQLite || this.__context.isMySQL || this.__context.isPostgres){
            read = await this.__context._execWithRetry(() => {
                if (cache) cache.reading();
                return this.__context._SQLEngine.get(this.__queryObject.script, this.__entity, this.__context);
            });
            result = this.__singleEntityBuilder(read);
        }
        else {
            throw new Error('No database type configured. Ensure context.env() or context.useMySql()/useSqlite() has been called and awaited.');
        }

        await this.__loadIncludes(result);

        // Store in cache — but never cache a "not found" (null) result. A
        // negative result is poisoned the instant any concurrent writer inserts
        // the matching row: a reader that filled the cache with the pre-commit
        // empty would keep serving it (the writer's invalidateTable ran before
        // this set, or on a different context instance's cache entirely). This
        // is the "claimed idempotency key reads back empty" bug — re-run the
        // cheap lookup against the database instead of trusting a cached miss.
        if (cache && result) cache.keep(read, result);

        return result;
    }

    async toList(){
        return this.__run().__toList();
    }

    async __toList(){
        this.__addQueryFilters();   // global query filters (soft delete / tenant)
        await this.__ready();   // the cache key needs the SQL of every subquery
        this.__nameTable();
        if(this.__picks) return this.__pickedRows();

        // Detached reads skip entity construction: toObjectList() ('object'),
        // and a select() projection under asNoTracking() ('rows').
        const plainMode = this.__plainModeFor();

        // Check cache first (if enabled for this query)
        const cache = this.__useCache ? await this.__cached(plainMode ? `#plain:${plainMode}` : '') : null;
        const build = (rows) => {
            let plain;
            if (plainMode === 'object') plain = plainObjects(rows, this.__entity);
            else if (plainMode === 'rows') plain = plainRows(rows, this.__entity);
            return plain !== undefined ? plain : this.__multipleEntityBuilder(rows);
        };
        if (cache && cache.result) {
            if (!cache.keepsRows) return cache.result;
            const cached = build(cache.result);
            await this.__loadIncludes(cached);
            return cached;
        }

        // Cache miss - execute query
        let result = [];
        let read = [];
        if(this.__context.isSQLite || this.__context.isMySQL || this.__context.isPostgres){
            read = await this.__context._execWithRetry(() => {
                if (cache) cache.reading();
                return this.__context._SQLEngine.all(this.__queryObject.script, this.__entity, this.__context);
            });
            result = build(read);
        }
        else {
            throw new Error('No database type configured. Ensure context.env() or context.useMySql()/useSqlite() has been called and awaited.');
        }

        await this.__loadIncludes(result);

        // Store in cache — but NOT an empty result set. An empty array is
        // truthy, so the old `&& result` guard cached `[]`, which is negative
        // caching: the moment a concurrent writer inserts a matching row the
        // cached `[]` is stale, yet a reader that filled it just before the
        // writer's commit (or on a different context instance, whose cache the
        // writer's invalidateTable never touches) keeps serving empty. Skipping
        // empty sets means a "no rows yet" lookup always re-checks the database.
        if (cache && result && result.length > 0) cache.keep(read, result);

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
        newEntity.toObject = toObject;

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
            this.__context.__noteRemoved(this);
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
        newEntity.reload = reload;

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
        tools.note(entityValue, { __state: 'insert', __entity: this.__entity, __context: this.__context, __name: this.__entity.__name });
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
        this.__context.__noteRemoved(entityValue);
        if (entityValue.__noTracking) entityValue.__noTracking = false;
        tools.note(entityValue, { __state: 'delete', __entity: this.__entity, __context: this.__context });
        this.__context.__markDirty(entityValue);   // delete is dirty
    }

    removeRange(entityValues){
        for (const property in entityValues) {
            this.remove(entityValues[property]);
        }
    }

    track(entityValue){
        tools.note(entityValue, { __state: 'track', __entity: this.__entity, __context: this.__context });
        this.__context.__track(entityValue);
    }
}

export default queryMethods;


// JoinQuery — INNER and LEFT joins over masterrecord queries, with a projection.
//
//   const rows = await ctx.Card.where('c => c.id == $$', id)
//       .join(ctx.Board, 'c => c.board_id', 'b => b.id')                 // INNER JOIN Board AS b ON b.id = c.board_id
//       .leftJoin(ctx.Room.where('r => r.archived == 0'), 'b => b.room_id', 'r => r.id')
//       .where('b => b.name != $$', 'Old')                                // filters the joined rows
//       .pick('c => c.id', 'c => c.title', { room: 'r => r.name' })
//       .orderBy('b => b.name').take(20)
//       .toList();
//   // -> [{ id: 7, title: 'Fix login', room: 'Ops' }, ...]   (plain rows, not tracked)
//
// Each table is named by its lambda's parameter (c, b, r). A query passed to
// join() keeps its own where()/and(): they go in that join's ON clause, so a
// LEFT JOIN still keeps the rows with no match. where()/and() on the joined
// query filter the result (WHERE). Global query filters apply to every table.
// Results are plain objects keyed by column name (or the name you give in
// pick({ name: 'x => x.col' })); integer, float, decimal and bigint columns
// come back as numbers and booleans as true/false on every engine.

import { writeSubqueries } from './pendingSubqueries.js';
import { readColumn, readPicks, checkPart, pickSql, pickValue } from './pickColumns.js';
import { filterSql, ownParams } from './filterSql.js';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The parameter of a lambda string or function: 'c => c.id' -> 'c'. */
function aliasOf(lambda, method){
    const text = String(lambda);
    const m = text.match(/^\s*(?:\(\s*([A-Za-z_$][\w$]*)\s*\)|([A-Za-z_$][\w$]*))\s*=>/);
    const alias = m && (m[1] || m[2]);
    if(!alias || !IDENT.test(alias)){
        throw new Error(`masterrecord: ${method}('${text}') needs a lambda such as 'b => b.id'.`);
    }
    return alias;
}

function isQuery(q){
    return !!(q && typeof q === 'object' && q.__queryObject && q.__entity && q.__context
        && typeof q.__validateAndCollectParameters === 'function');
}

/** A fresh, empty query on the same dbset (same entity and context). */
function freshQuery(q){
    const Q = q.constructor;
    return new Q(q.__entity, q.__context);
}

export default class JoinQuery {
    constructor(main){
        const s = main.__queryObject.script;
        if(main.__picks || s.orderBy || s.orderByDesc || s.take || s.skip || s.select || s.distinct){
            throw new Error('masterrecord: in a join, orderBy(), take(), skip(), pick(), select() and distinct() go after join(); before it they would be ignored.');
        }
        if(main.__includes.length) throw new Error('masterrecord: include() cannot be combined with join(): a join returns plain rows.');
        this.__context = main.__context;
        // parts[0] is the main table; each join adds one. A part's `query`
        // holds the conditions given before the join (WHERE for the main
        // table, ON for a joined one); `post` holds where()/and() called on
        // the join itself (WHERE).
        this.__parts = [{ query: main, alias: this.__aliasOfQuery(main), kind: 'FROM', on: null, post: null }];
        this.__picks = null;
        this.__order = [];
        this.__take = null;
        this.__skip = null;
    }

    __aliasOfQuery(q){
        const script = q.__queryObject.script;
        const mapped = (script.entityMap || []).find(m => m.entity && m.entity !== 'ran');
        return script.where || (script.and && script.and.length) ? (mapped ? mapped.entity : null) : null;
    }

    __partOf(alias, method){
        const part = this.__parts.find(p => p.alias === alias);
        if(!part){
            const known = this.__parts.map(p => p.alias).filter(Boolean).join(', ');
            throw new Error(`masterrecord: ${method} — '${alias}' is not a table of this join (tables: ${known}).`);
        }
        return part;
    }

    /** { alias, column } for 'b => b.room_id', checked against that table's columns. */
    __columnOf(lambda, method){
        return this.__resolve(readColumn(lambda, method), method);
    }

    __resolve({ alias, field }, method){
        const part = this.__partOf(alias, method);
        const { column } = part.query.__columnNameFrom(field, method);
        return { alias, column, part, field };
    }

    __add(kind, other, leftKey, rightKey){
        const method = kind === 'LEFT JOIN' ? 'leftJoin' : 'join';
        if(!isQuery(other)){
            throw new Error(`masterrecord: ${method}() takes a dbset or query, e.g. .${method}(ctx.Board, 'c => c.board_id', 'b => b.id').`);
        }
        if(other === this.__parts[0].query || this.__parts.some(p => p.query === other)){
            throw new Error(`masterrecord: ${method}() — join a fresh query each time (ctx.X or ctx.X.where(...)); this one is already in the join.`);
        }
        const leftAlias = aliasOf(leftKey, method);
        const rightAlias = aliasOf(rightKey, method);
        // The main table takes its name from the first join when it has no where() yet.
        if(this.__parts.length === 1 && !this.__parts[0].alias){
            this.__parts[0].alias = leftAlias;
        }
        if(this.__parts.some(p => p.alias === rightAlias)){
            throw new Error(`masterrecord: ${method}() — '${rightAlias}' already names a table of this join; give the new table its own letter.`);
        }
        const ownAlias = this.__aliasOfQuery(other);
        if(ownAlias && ownAlias !== rightAlias){
            throw new Error(`masterrecord: ${method}() — the joined query's conditions call it '${ownAlias}' but the join calls it '${rightAlias}'; use the same name.`);
        }
        const part = { query: other, alias: rightAlias, kind, on: null, post: null };
        this.__parts.push(part);
        const left = this.__columnOf(leftKey, method);
        const right = this.__columnOf(rightKey, method);
        if(right.alias !== rightAlias || left.alias === rightAlias){
            throw new Error(`masterrecord: ${method}() — the second key must name the new table ('${rightAlias} => …') and the first an earlier one.`);
        }
        part.on = { left, right };
        return this;
    }

    /** INNER JOIN: rows that have a match on both sides. */
    join(other, leftKey, rightKey){ return this.__add('JOIN', other, leftKey, rightKey); }

    /** LEFT JOIN: every row of the earlier tables; the joined table's columns are null without a match. */
    leftJoin(other, leftKey, rightKey){ return this.__add('LEFT JOIN', other, leftKey, rightKey); }

    /** Filter the joined rows (WHERE), e.g. .where('r => r.id == null') for rows with no match. */
    where(lambda, ...args){
        const part = this.__partOf(aliasOf(lambda, 'where'), 'where');
        const post = part.post || (part.post = freshQuery(part.query));
        const started = !!post.__queryObject.script.where;
        return (started ? post.and(lambda, ...args) : post.where(lambda, ...args)), this;
    }

    and(lambda, ...args){ return this.where(lambda, ...args); }

    /**
     * The columns of each row: lambdas ('b => b.name'), or an object naming
     * them ({ room: 'r => r.name' }). Of a text column it can take the first
     * characters or the length (see pickColumns.js). Without pick() a row has
     * every column of the main table.
     */
    pick(...specs){
        const picks = readPicks(specs).map(p => {
            const column = this.__resolve(p, 'pick');
            checkPart(p.part, column.part.query.__entity[p.field], p.field);
            return { name: p.name, ...column, text: p.part };
        });
        this.__picks = picks;
        return this;
    }

    orderBy(lambda){ this.__order = [{ ...this.__columnOf(lambda, 'orderBy'), desc: false }]; return this; }
    orderByDescending(lambda){ this.__order = [{ ...this.__columnOf(lambda, 'orderByDescending'), desc: true }]; return this; }
    thenBy(lambda){ this.__order.push({ ...this.__columnOf(lambda, 'thenBy'), desc: false }); return this; }
    thenByDescending(lambda){ this.__order.push({ ...this.__columnOf(lambda, 'thenByDescending'), desc: true }); return this; }

    take(n){ this.__take = this.__rowCount(n, 'take'); return this; }
    skip(n){ this.__skip = this.__rowCount(n, 'skip'); return this; }

    __rowCount(value, label){
        const n = typeof value === 'number' ? value : Number(value);
        if(!Number.isSafeInteger(n) || n < 0) throw new Error(`masterrecord: ${label}(${JSON.stringify(value)}) needs a non-negative integer.`);
        return n;
    }

    // ---------------------------------------------------------------- SQL

    __dbType(){
        const c = this.__context;
        return c.isSQLite ? 'sqlite' : c.isMySQL ? 'mysql' : c.isPostgres ? 'postgres' : 'unknown';
    }

    __q(name){
        const db = this.__dbType();
        if(db === 'postgres') return `"${String(name).replace(/"/g, '""')}"`;
        if(db === 'mysql') return `\`${String(name).replace(/`/g, '``')}\``;
        return `[${String(name).replace(/]/g, ']]')}]`;
    }

    /** One query's conditions as SQL without the WHERE keyword (or ''), its parameters in order. */
    __conditionsOf(q){
        if(!q) return { sql: '', params: [] };
        const script = q.__queryObject.script;
        if(!script.where && !(script.and && script.and.length) && !script.search) return { sql: '', params: [] };
        const engine = this.__context._SQLEngine;
        writeSubqueries(script, engine);
        const params = ownParams(script);
        const sql = filterSql(engine, script, q.__entity, params).replace(/^WHERE\s+/i, '');
        return { sql: sql && `(${sql})`, params };
    }

    /** Renumber $1.. of one query's SQL after the parameters already collected (PostgreSQL). */
    __place(fragment, collected){
        if(!fragment.sql) return '';
        if(this.__dbType() !== 'postgres'){
            collected.push(...fragment.params);
            return fragment.sql;
        }
        const offset = collected.length;
        collected.push(...fragment.params);
        return fragment.sql.replace(/\$(\d+)\b/g, (m, n) => `$${Number(n) + offset}`);
    }

    __columnsOf(part){
        const out = [];
        const entity = part.query.__entity;
        for(const key of Object.keys(entity)){
            if(key.startsWith('_')) continue;
            const def = entity[key];
            if(!def || typeof def !== 'object') continue;
            if(def.type === 'hasMany' || def.type === 'hasOne' || def.type === 'hasManyThrough') continue;
            if(def.lifecycle === true) continue;
            const column = (def.relationshipType === 'belongsTo' && def.foreignKey) ? def.foreignKey : def.name;
            if(!column || !IDENT.test(column)) continue;
            out.push({ name: column, alias: part.alias, column, part, field: key });
        }
        return out;
    }

    __build(select){
        for(const part of this.__parts){
            if(!part.alias) throw new Error('masterrecord: a join needs at least one join() or leftJoin().');
            // The table has the join's name in its own conditions, also when those are only a
            // search() or a query filter: a filter's own letter can be the name of another table.
            const own = part.query.__queryObject;
            if(own.script.entityMap.length === 0) own.skipClause(part.query.__entity.__name, part.alias);
            part.query.__applyQueryFilters();
        }
        const params = [];
        const pieces = [];
        const main = this.__parts[0];
        pieces.push(`FROM ${this.__q(main.query.__entity.__name)} AS ${main.alias}`);
        for(const part of this.__parts.slice(1)){
            const { left, right } = part.on;
            let on = `${right.alias}.${this.__q(right.column)} = ${left.alias}.${this.__q(left.column)}`;
            const own = this.__place(this.__conditionsOf(part.query), params);
            if(own) on += ` AND ${own}`;
            pieces.push(`${part.kind} ${this.__q(part.query.__entity.__name)} AS ${part.alias} ON ${on}`);
        }
        const where = [];
        const mainOwn = this.__place(this.__conditionsOf(main.query), params);
        if(mainOwn) where.push(mainOwn);
        for(const part of this.__parts){
            const post = this.__place(this.__conditionsOf(part.post), params);
            if(post) where.push(post);
        }
        let sql = `SELECT ${select} ${pieces.join(' ')}`;
        if(where.length) sql += ` WHERE ${where.join(' AND ')}`;
        return { sql, params };
    }

    __finish(sql){
        if(this.__order.length){
            sql += ` ORDER BY ${this.__order.map(o => `${o.alias}.${this.__q(o.column)} ${o.desc ? 'DESC' : 'ASC'}`).join(', ')}`;
        }
        const db = this.__dbType();
        if(this.__take !== null) sql += ` LIMIT ${this.__take}`;
        if(this.__skip !== null){
            if(this.__take === null && db === 'sqlite') sql += ' LIMIT -1';
            if(this.__take === null && db === 'mysql') sql += ' LIMIT 18446744073709551615';
            sql += ` OFFSET ${this.__skip}`;
        }
        return sql;
    }

    __reset(){
        for(const part of this.__parts){
            part.query.__reset();
            if(part.post) part.post.__reset();
        }
    }

    async __rows(sql, params){
        await this.__context._ensureReady();
        const engine = this.__context._SQLEngine;
        return this.__context._execWithRetry(() => engine.selectRows(sql, params));
    }

    /** The rows, as plain objects. */
    async toList(){
        try {
            await this.__context._ensureReady();   // the conditions are written by the engine
            const picks = this.__picks || this.__columnsOf(this.__parts[0]);
            const select = picks.map(p => `${pickSql(`${p.alias}.${this.__q(p.column)}`, p.text, this.__dbType())} AS ${this.__q(p.name)}`).join(', ');
            const { sql, params } = this.__build(select);
            const rows = await this.__rows(this.__finish(sql), params);
            return rows.map(r => {
                const o = {};
                for(const p of picks){
                    const entity = p.part.query.__entity;
                    o[p.name] = pickValue(r[p.name], p.text, entity[p.field], entity.__name, p.field);
                }
                return o;
            });
        } finally {
            this.__reset();
        }
    }

    /** The first row, or null. */
    async single(){
        if(this.__take === null) this.__take = 1;
        const rows = await this.toList();
        return rows.length ? rows[0] : null;
    }

    async first(){ return this.single(); }

    /** How many joined rows match (take/skip ignored). */
    async count(){
        try {
            await this.__context._ensureReady();
            const { sql, params } = this.__build('COUNT(*) AS n');
            const rows = await this.__rows(sql, params);
            return rows.length ? Number(rows[0].n) : 0;
        } finally {
            this.__reset();
        }
    }
}

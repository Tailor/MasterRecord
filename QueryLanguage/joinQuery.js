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
//
// Since 1.62.0 a condition can name several tables, in where() and in the join itself:
//
//   ctx.Card.join(ctx.Board, '(c, b) => c.board_id == b.id && c.room_id == b.room_id')
//       .where('(c, b) => c.owner_id == b.owner_id || b.open == $$', true)
//
// and the joined rows can be counted, added up and grouped (aggregate(), groupBy()), made distinct(), locked
// (forUpdate()), sorted by a value or a condition, and used as an IN subquery or by whereExists().
// Results are plain objects keyed by column name (or the name you give in
// pick({ name: 'x => x.col' })); integer, float, decimal and bigint columns
// come back as numbers and booleans as true/false on every engine.
//
// A join can be asked any number of times, like every query (see queryChain.js).

import QueryChain from './queryChain.js';
import { writeSubqueries } from './pendingSubqueries.js';
import { allColumns, readColumn, readPicks, checkPart, pickSql, pickValue } from './pickColumns.js';
import { filterSql, ownParams } from './filterSql.js';
import { aliasSql, quoteName } from './aliasSql.js';
import { limitSql, orderTerm, takeNulls } from './orderSql.js';
import { aggregateValue, groupedBigints, groupedSelect, groupedTail, readAggregates, readGroupOptions } from './aggregateSql.js';
import { namesOf, placed, readRowValue, TablesCondition } from './rowValue.js';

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

/** What join() was given, a query as it is now. */
function taken(other){
    return isQuery(other) ? other.__run() : other;
}

export default class JoinQuery extends QueryChain {
    /** `query.join(other, ...)`. Both are taken as they are now: the join has copies of its own. */
    static from(query, kind, other, leftKey, args){
        // One may be made from the other: cards.join(cards.where(...), ...) and cards.where(...).join(cards, ...).
        query.__used();
        if(isQuery(other)) other.__used();
        const joined = taken(other);
        const join = new JoinQuery(query.__run());
        join.__add(kind, joined, leftKey, args.map(taken));
        return join;
    }

    /**
     * The rows of a query or a join that `condition` looks for (whereExists). The names in `outside` are rows
     * outside; the others name the tables, in their order where they have no name yet.
     */
    static rowsOf(other, condition, outside, method){
        const rows = new JoinQuery(other instanceof JoinQuery ? other.__run() : taken(other));
        const names = condition.names.filter(name => !outside.includes(name));
        if(rows.__parts.length === 1 && !rows.__parts[0].alias) rows.__parts[0].alias = names[0] || null;
        for(const name of names) rows.__partOf(name, method);
        if(!names.length || !outside.length) throw new Error(`masterrecord: ${method}('${condition.lambda}') names the row and the table that is looked in: '(c, v) => v.card_id == c.id'.`);
        for(const { table, column } of condition.columns()) if(!outside.includes(table)) rows.__resolve({ alias: table, field: column }, method);
        return rows;
    }

    /** @param {object} main the query of the main table, or the JoinQuery to copy */
    constructor(main){
        super();
        if(main instanceof JoinQuery){
            this.__context = main.__context;
            this.__parts = main.__parts.map(part => ({ ...part }));
            this.__picks = main.__picks;
            this.__order = [...main.__order];
            this.__take = main.__take;
            this.__skip = main.__skip;
            this.__across = [...main.__across];
            this.__exists = [...main.__exists];
            this.__distinct = main.__distinct;
            this.__lock = main.__lock;
            this.__groups = main.__groups;
            return;
        }
        main.__notWithRaw('join');
        const s = main.__queryObject.script;
        if(main.__picks || main.__groupBy || s.orderBy || s.orderByDesc || s.take || s.skip || s.select || s.distinct || s.lock){
            throw new Error('masterrecord: in a join, orderBy(), take(), skip(), pick(), select(), distinct(), groupBy() and forUpdate() go after join(); before it they would be ignored.');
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
        this.__across = [];       // the conditions that name several tables (WHERE)
        this.__exists = [];       // whereExists() and whereNotExists(): { rows, condition, not }
        this.__distinct = false;
        this.__lock = null;
        this.__groups = null;
    }

    __copy(){ return new JoinQuery(this); }

    /** Whether `other`, made from this join, has the same rows: the same tables with the same conditions. */
    __sameRows(other){
        return this.__parts.length === other.__parts.length && this.__parts.every((part, i) => part.post === other.__parts[i].post)
            && this.__across.length === other.__across.length && this.__exists.length === other.__exists.length && this.__distinct === other.__distinct && (!this.__distinct || this.__picks === other.__picks);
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

    __add(kind, other, leftKey, args){
        const method = kind === 'LEFT JOIN' ? 'leftJoin' : 'join';
        if(!isQuery(other)){
            throw new Error(`masterrecord: ${method}() takes a dbset or query, e.g. .${method}(ctx.Board, 'c => c.board_id', 'b => b.id').`);
        }
        other.__notWithRaw(method);
        const names = namesOf(leftKey, method);
        if(names.length > 1) return this.__addOn(kind, method, other, new TablesCondition(leftKey, args, method));
        const [rightKey] = args;
        if(args.length !== 1) throw new Error(`masterrecord: ${method}() takes a column of each table, or one condition that names both: .${method}(ctx.Board, '(c, b) => c.board_id == b.id').`);
        const leftAlias = aliasOf(leftKey, method);
        const rightAlias = aliasOf(rightKey, method);
        // The main table takes its name from the first join when it has no where() yet.
        if(this.__parts.length === 1 && !this.__parts[0].alias){
            this.__parts[0].alias = leftAlias;
        }
        if(this.__parts.some(p => p.alias === rightAlias)){
            throw new Error(`masterrecord: ${method}() — '${rightAlias}' already names a table of this join; give the new table its own letter.`);
        }
        const part = this.__addPart(kind, method, other, rightAlias);
        const left = this.__columnOf(leftKey, method);
        const right = this.__columnOf(rightKey, method);
        if(right.alias !== rightAlias || left.alias === rightAlias){
            throw new Error(`masterrecord: ${method}() — the second key must name the new table ('${rightAlias} => …') and the first an earlier one.`);
        }
        part.on = { left, right };
    }

    __addPart(kind, method, other, alias){
        const ownAlias = this.__aliasOfQuery(other);
        if(ownAlias && ownAlias !== alias){
            throw new Error(`masterrecord: ${method}() — the joined query's conditions call it '${ownAlias}' but the join calls it '${alias}'; use the same name.`);
        }
        const part = { query: other, alias, kind, on: null, post: null };
        this.__parts.push(part);
        return part;
    }

    /** A join on a condition that names the new table and earlier ones. */
    __addOn(kind, method, other, on){
        const [first] = this.__parts;
        // The main table takes its name from the first join when it has no where() yet: it is the first one named.
        if(this.__parts.length === 1 && !first.alias) first.alias = on.names[0];
        const fresh = on.names.filter(name => !this.__parts.some(p => p.alias === name));
        if(fresh.length !== 1){
            throw new Error(`masterrecord: ${method}('${on.lambda}') names one new table beside the ones of this join (${this.__parts.map(p => p.alias).join(', ')}); `
                + (fresh.length ? `'${fresh.join("' and '")}' are new.` : 'none is new: give the new table its own letter.'));
        }
        const part = this.__addPart(kind, method, other, fresh[0]);
        this.__checkColumns(on, method);
        if(!on.columns().some(({ table }) => table === part.alias)) throw new Error(`masterrecord: ${method}('${on.lambda}') has no condition on the new table '${part.alias}'.`);
        part.on = { condition: on };
    }

    /** Every column that a value or a condition names is one of its table. */
    __checkColumns(value, method){
        for(const { table, column } of value.columns()) this.__resolve({ alias: table, field: column }, method);
    }

    /**
     * INNER JOIN: rows that have a match on both sides, on a column of each table, or on a condition
     * that names both: .join(ctx.Board, '(c, b) => c.board_id == b.id && b.open == $$', true).
     */
    join(other, leftKey, ...args){
        const joined = taken(other);
        return this.__with(j => j.__add('JOIN', joined, leftKey, args.map(taken)));
    }

    /** LEFT JOIN: every row of the earlier tables; the joined table's columns are null without a match. */
    leftJoin(other, leftKey, ...args){
        const joined = taken(other);
        return this.__with(j => j.__add('LEFT JOIN', joined, leftKey, args.map(taken)));
    }

    /**
     * Filter the joined rows (WHERE), e.g. .where('r => r.id == null') for rows with no match. It can name
     * several tables: .where('(c, b) => c.owner_id == b.owner_id || b.open == $$', true).
     */
    where(lambda, ...args){
        const values = args.map(taken);
        if(namesOf(lambda, 'where').length > 1){
            const condition = new TablesCondition(lambda, values, 'where');
            return this.__with(j => {
                for(const name of condition.names) j.__partOf(name, 'where');
                j.__checkColumns(condition, 'where');
                j.__across.push(condition);
            });
        }
        const alias = aliasOf(lambda, 'where');
        return this.__with(j => {
            const part = j.__partOf(alias, 'where');
            const post = part.post ? part.post.__copy() : freshQuery(part.query);
            post.__addCondition('and', lambda, values);
            part.post = post;
        });
    }

    and(lambda, ...args){ return this.where(lambda, ...args); }

    /**
     * Joined rows that have, or have not, a row like it in `other`, a table, a query or a join (1.62.0). The names of
     * this join are its own tables, the others those of `other`:
     *   .whereNotExists(ctx.Vote, '(c, b, v) => v.card_id == c.id && v.board_id == b.id')
     */
    whereExists(other, lambda, ...values){ return this.__whereExists('whereExists', other, lambda, values); }
    whereNotExists(other, lambda, ...values){ return this.__whereExists('whereNotExists', other, lambda, values); }

    __whereExists(method, other, lambda, args){
        if(!isQuery(other) && !(other instanceof JoinQuery)) throw new Error(`masterrecord: ${method}() takes a dbset, a query or a join, e.g. .${method}(ctx.Vote, '(c, v) => v.card_id == c.id').`);
        this.__parts[0].query.__sameDatabase(other, method);
        const condition = new TablesCondition(lambda, args.map(taken), method);
        const outside = condition.names.filter(name => this.__parts.some(part => part.alias === name));
        const rows = JoinQuery.rowsOf(other, condition, outside, method);
        return this.__with(j => {
            for(const { table, column } of condition.columns()) if(outside.includes(table)) j.__resolve({ alias: table, field: column }, method);
            j.__exists.push({ rows, condition, outside, not: method === 'whereNotExists' });
        });
    }

    /**
     * The columns of each row: lambdas ('b => b.name'), or an object naming
     * them ({ room: 'r => r.name' }). Of a text column it can take the first
     * characters or the length (see pickColumns.js). 'b => b' stands for every
     * column of a table, and one that is named can be a value of several tables:
     *   .pick('c => c', { board: 'b => b.name', at: '(c, b) => c.due_at ?? b.due_at' })     (1.62.0)
     * Without pick() a row has every column of the main table.
     */
    pick(...specs){
        return this.__with(j => {
            j.__picks = readPicks(specs, alias => allColumns(j.__partOf(alias, 'pick').query.__entity)).map(p => {
                if(p.value){
                    j.__checkColumns(p.value, 'pick');
                    return p;
                }
                const column = j.__resolve(p, 'pick');
                checkPart(p.part, column.part.query.__fieldOf(p.field), p.field);
                return { name: p.name, ...column, text: p.part };
            });
        });
    }

    /** Sort by a column of any of the tables, a value or a condition; { nulls: 'first' | 'last' } as in orderBy() of a table. */
    orderBy(lambda, ...args){ return this.__sorted(lambda, args, 'orderBy', false, true); }
    orderByDescending(lambda, ...args){ return this.__sorted(lambda, args, 'orderByDescending', true, true); }
    thenBy(lambda, ...args){ return this.__sorted(lambda, args, 'thenBy', false, false); }
    thenByDescending(lambda, ...args){ return this.__sorted(lambda, args, 'thenByDescending', true, false); }

    __sorted(lambda, args, method, desc, afresh){
        const nulls = takeNulls(args, method);
        const value = readRowValue(lambda, args, method);
        return this.__with(j => {
            j.__checkColumns(value, method);
            const key = { value, desc, nulls };
            j.__order = afresh ? [key] : [...j.__order, key];
        });
    }

    /** Each different row once: SELECT DISTINCT over what pick() names. A sort key has to be one of the picked columns. */
    distinct(){ return this.__with(j => { j.__distinct = true; }); }

    /** Lock the rows of the main table until the transaction ends (see forUpdate() of a table). */
    forUpdate(opts = {}){
        if(opts.skipLocked && opts.noWait) throw new Error('masterrecord: forUpdate() takes skipLocked or noWait, not both.');
        return this.__with(j => { j.__lock = { skipLocked: !!opts.skipLocked, noWait: !!opts.noWait, noKey: !!opts.noKey }; });
    }

    /**
     * Group the joined rows by columns of any table, for aggregate():
     *
     *   await ctx.Room.leftJoin(ctx.Card, 'r => r.id', 'c => c.room_id')
     *       .groupBy('r => r.id', { room: 'r => r.name' })
     *       .aggregate({ cards: ['count', 'c => c.id'], open: ['count', 'c => c.id', { when: 'c => c.done == 0' }], points: ['sum', 'c => c.points'] });
     *   // -> [{ id: 1, room: 'Ops', cards: 12, open: 3, points: 40 }, ...]
     */
    groupBy(...specs){
        return this.__with(j => {
            j.__groups = readPicks(specs).map(p => {
                if(p.part) throw new Error("masterrecord: groupBy() takes columns as they are, such as 'r => r.id'.");
                return { name: p.name, ...j.__resolve(p, 'groupBy') };
            });
        });
    }

    take(n){ return this.__with(j => { j.__take = j.__rowCount(n, 'take'); }); }
    skip(n){ return this.__with(j => { j.__skip = j.__rowCount(n, 'skip'); }); }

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

    __q(name){ return quoteName(name, this.__dbType()); }

    /** One query's conditions as SQL without the WHERE keyword (or ''), its parameters in order. */
    __conditionsOf(q, engine){
        if(!q) return { sql: '', params: [] };
        const script = q.__queryObject.script;
        if(!script.where && !(script.and && script.and.length) && !script.search) return { sql: '', params: [] };
        writeSubqueries(script, engine);
        const params = ownParams(script);
        const sql = filterSql(engine, script, q.__entity, params).replace(/^WHERE\s+/i, '');
        return { sql: sql && `(${sql})`, params };
    }

    /** `fragment` behind the parameters already collected; '' when it says nothing. */
    __place(fragment, collected){ return fragment.sql ? placed(fragment, collected, this.__dbType()) : ''; }

    /** How the values and conditions of lambdas are written: each name is a table of this join, or of `outside`. */
    __writer(engine, outside = null){
        return {
            engine,
            db: this.__dbType(),
            table: (name) => {
                if(outside && outside.tables.has(name)) return outside.tables.get(name);
                const part = this.__partOf(name, 'the condition');
                return {
                    alias: aliasSql(part.alias),
                    entity: part.query.__entity,
                    condition: (lambda, values) => {
                        const q = freshQuery(part.query);
                        q.__addCondition('where', lambda, values);
                        return this.__conditionsOf(q, engine);
                    },
                };
            },
        };
    }

    __columnsOf(part){ return allColumns(part.query.__entity).map(c => ({ ...c, alias: part.alias, part })); }

    /**
     * The SQL of the join up to its WHERE. The query filters and subqueries it adds go to copies of the queries in it.
     * `select(params, w)` gives what is read; its values stand in front of the others.
     */
    __build(select, engine = this.__context._SQLEngine, outside = null){
        for(const part of this.__parts){
            part.query = part.query.__copy();
            part.post = part.post && part.post.__copy();
            // The table has the join's name in its own conditions, also when those are only a
            // search() or a query filter: a filter's own letter can be the name of another table.
            const own = part.query.__queryObject;
            if(own.script.entityMap.length === 0) own.skipClause(part.query.__entity.__name, part.alias);
            part.query.__addQueryFilters();
        }
        const w = this.__writer(engine, outside);
        const params = [];
        const read = select(params, w);
        const pieces = [];
        const main = this.__parts[0];
        pieces.push(`FROM ${this.__q(main.query.__entity.__name)} AS ${aliasSql(main.alias)}`);
        for(const part of this.__parts.slice(1)){
            const { left, right, condition } = part.on;
            let on = condition ? this.__place(condition.sql(w), params)
                : `${aliasSql(right.alias)}.${this.__q(right.column)} = ${aliasSql(left.alias)}.${this.__q(left.column)}`;
            const own = this.__place(this.__conditionsOf(part.query, engine), params);
            if(own) on += ` AND ${own}`;
            pieces.push(`${part.kind} ${this.__q(part.query.__entity.__name)} AS ${aliasSql(part.alias)} ON ${on}`);
        }
        const where = [];
        const mainOwn = this.__place(this.__conditionsOf(main.query, engine), params);
        if(mainOwn) where.push(mainOwn);
        for(const part of this.__parts){
            const post = this.__place(this.__conditionsOf(part.post, engine), params);
            if(post) where.push(post);
        }
        for(const condition of [...this.__across, ...(outside ? [outside.condition] : [])]) where.push(this.__place(condition.sql(w), params));
        for(const { rows, condition, outside: names, not } of this.__exists){
            const { query, params: own } = rows.__existsSql(engine, condition, new Map(names.map(name => [name, w.table(name)])));
            where.push(`${not ? 'NOT ' : ''}EXISTS (${this.__place({ sql: query, params: own }, params)})`);
        }
        let sql = `SELECT ${read} ${pieces.join(' ')}`;
        if(where.length) sql += ` WHERE ${where.join(' AND ')}`;
        return { sql, params, w };
    }

    __column(c){ return `${aliasSql(c.alias)}.${this.__q(c.column)}`; }

    __pickList(){ return this.__picks || this.__columnsOf(this.__parts[0]); }

    /** The whole statement: { sql, params }. */
    __sql(engine = this.__context._SQLEngine){
        const db = this.__dbType();
        const select = (params, w) => (this.__distinct ? 'DISTINCT ' : '') + this.__pickList()
            .map(p => `${p.value ? placed(p.value.sql(w), params, db) : pickSql(this.__column(p), p.text, db)} AS ${this.__q(p.name)}`).join(', ');
        const { sql, params, w } = this.__build(select, engine);
        let whole = sql;
        if(this.__order.length){
            whole += ` ORDER BY ${this.__order.map(o => orderTerm(() => placed(o.value.sql(w), params, db), o.desc, o.nulls, db)).join(', ')}`;
        }
        whole += limitSql(this.__take, this.__skip, db);
        if(this.__lock && db !== 'sqlite'){
            const { noKey, skipLocked, noWait } = this.__lock;
            whole += ` FOR ${noKey && db === 'postgres' ? 'NO KEY UPDATE' : 'UPDATE'} OF ${aliasSql(this.__parts[0].alias)}${skipLocked ? ' SKIP LOCKED' : noWait ? ' NOWAIT' : ''}`;
        }
        return { sql: whole, params };
    }

    /** The rows that fit `condition` for the rows outside, whose `tables` are given by name: the query of an EXISTS. */
    __existsSql(engine, condition, tables){
        const rows = this.__copy();
        const twice = [...tables.values()].find(({ alias }) => rows.__parts.some(part => aliasSql(part.alias) === alias));
        if(twice) throw new Error(`masterrecord: '${condition.lambda}' — the row and a table that is looked in are both called '${twice.alias}' in the query; give one another name.`);
        const { sql, params } = rows.__build(() => '1', engine, { tables, condition });
        return { query: sql, params };
    }

    /** As the values of .any() a join has to give one column. */
    __oneColumn(method){
        if(this.__groups || !this.__picks || this.__picks.length !== 1){
            throw new Error(`Query argument error in ${method}: a join as a subquery must pick exactly one column, e.g. .pick('b => b.id').`);
        }
    }

    __rows(sql, params, bigints){
        const engine = this.__context._SQLEngine;
        return this.__context._execWithRetry(() => engine.selectRows(sql, params, bigints));
    }

    /** The rows, as plain objects. */
    async toList(){
        return this.__run().__toList();
    }

    async __ready(){
        await this.__context._ensureReady();   // the conditions are written by the engine
        if(this.__lock && this.__context.isSQLite) this.__context._SQLEngine.takeWriteLock(this.__parts[0].query.__entity.__name);
        return this.__context._SQLEngine;
    }

    async __toList(){
        if(this.__groups) throw new Error('masterrecord: groupBy() ends in aggregate({ … }).');
        await this.__ready();
        const picks = this.__pickList();
        const { sql, params } = this.__sql();
        const w = this.__writer(this.__context._SQLEngine);
        const types = new Map(picks.map(p => [p, p.value ? p.value.type(w) : p.part.query.__fieldOf(p.field)]));
        const rows = await this.__rows(sql, params, picks.filter(p => types.get(p)?.type === 'bigint').map(p => p.name));
        return rows.map(r => {
            const o = {};
            for(const p of picks) o[p.name] = p.value ? pickValue(r[p.name], null, types.get(p), this.__parts[0].query.__entity.__name, p.name) : this.__valueOf(r[p.name], p);
            return o;
        });
    }

    __valueOf(value, { part: { query }, text, field }){
        return pickValue(value, text, query.__fieldOf(field), query.__entity.__name, field);
    }

    /** The first row, or null. */
    async single(){
        const j = this.__run();
        if(j.__take === null) j.__take = 1;
        const rows = await j.__toList();
        return rows.length ? rows[0] : null;
    }

    async first(){ return this.single(); }

    /** Whether a joined row matches. */
    async exists(){ return (await this.count()) > 0; }

    /** How many joined rows match, and with distinct() how many different ones (take/skip ignored). */
    async count(){
        const j = this.__runOnRows();
        await j.__ready();
        if(j.__distinct){
            j.__order = []; j.__take = j.__skip = j.__lock = null;
            const { sql, params } = j.__sql();
            const rows = await j.__rows(`SELECT COUNT(*) AS n FROM (${sql}) AS distinct_`, params);
            return Number(rows[0].n);
        }
        const { sql, params } = j.__build(() => 'COUNT(*) AS n');
        const rows = await j.__rows(sql, params);
        return rows.length ? Number(rows[0].n) : 0;
    }

    /** Over the joined rows, as of a table: a column or a value, e.g. .sum('(o, p) => o.count * p.price'). */
    async sum(lambda){ return (await this.__one('sum', lambda)) ?? 0; }
    async avg(lambda){ return this.__one('avg', lambda); }
    async min(lambda){ return this.__one('min', lambda); }
    async max(lambda){ return this.__one('max', lambda); }
    async countDistinct(lambda){ return this.__one('countDistinct', lambda); }

    async __one(fn, lambda){
        const j = this.__runOnRows();
        j.__groups = null; j.__order = []; j.__take = j.__skip = null;
        return (await j.aggregate({ value: [fn, lambda] })).value;
    }

    /**
     * The groups of groupBy() with their aggregates, or without groupBy() one object for all rows. An aggregate is
     * 'count' or [fn, lambda], with { when: condition } as its third part (see aggregate() of a table); `having` and
     * `orderBy` name the aggregates and the grouped columns.
     */
    async aggregate(spec, opts = {}){
        const j = this.__run();
        if(j.__order.length || j.__distinct || j.__picks || j.__lock) throw new Error('masterrecord: aggregate() of a join takes no pick(), orderBy(), distinct() or forUpdate(); it has { orderBy } of its own.');
        const engine = await j.__ready();
        const groups = (j.__groups || []).map(g => ({ ...g, sql: j.__column(g), def: g.part.query.__fieldOf(g.field) }));
        const w = j.__writer(engine);
        const aggs = readAggregates(spec, {
            taken: groups.map(g => g.name),
            value: (lambda, method) => {
                const value = readRowValue(lambda, [], method, { conditions: false });
                j.__checkColumns(value, method);
                return { value, def: value.def(w) };
            },
            when: (when, method) => {
                const [lambda, ...values] = [].concat(when);
                const condition = new TablesCondition(lambda, values.map(taken), method);
                j.__checkColumns(condition, method);
                return condition;
            },
        });
        const options = readGroupOptions(opts, aggs, groups.map(g => g.name), j.__context.isPostgres);
        const { sql, params } = j.__build((params) => groupedSelect(groups, aggs, w, params), engine);
        const whole = sql + groupedTail(groups, options, w, params) + (groups.length ? limitSql(j.__take, j.__skip, w.db) : '');
        const rows = (await j.__rows(whole, params, groupedBigints(groups, aggs))).map(r => {
            const o = {};
            for(const g of groups) o[g.name] = j.__valueOf(r[g.name], g);
            for(const a of aggs) o[a.alias] = aggregateValue(r[a.alias], a.fn, a.def);
            return o;
        });
        return groups.length ? rows : rows[0];
    }
}

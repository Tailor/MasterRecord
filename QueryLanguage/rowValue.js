// What a lambda says of a row, or of the rows of several tables beside each other.
//
//   readRowValue('r => r.due_at ?? r.created_at')        a value, to sort by, to add up or to write
//   readRowValue('r => r.id == $$', [7])                 a condition: 1 for the rows it holds for, else 0
//   new TablesCondition('(c, b) => c.room_id == b.room_id && b.kind == $$', ['x'])
//
// They keep the lambda and its values, and are written when the query is sent: only
// then is it known what each table is called and where the values stand. `w` in
// their sql() says it:
//
//   { engine, db, table(name) -> { alias, entity, condition(lambda, values) -> { sql, params } } }
//
// sql() gives { sql, params }, the placeholders of PostgreSQL numbered from $1; placed()
// moves them behind the values that a statement has already.

import { arithSql, columnsIn, fieldOf, isPlainColumn, parseArithmetic, readSide, sideSql } from './arithSql.js';
import { collapseSpaces, groupSql, readConditions, spellOperators } from './conditionTree.js';
import { takeQuoted, putQuotedBack } from './lambdaText.js';
import { outsideTexts } from './literalSql.js';
import { comparedValue } from '../Entity/storedValue.js';
import { quoteName } from './aliasSql.js';

const HEAD = /^\s*(?:async\s+)?(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>\s*([\s\S]*?)\s*;?\s*$/;
const NAME = /^[A-Za-z_]\w*$/;
const WHOLE = new Set(['integer', 'int', 'bigint']);
const RETURNED = /^\{\s*return\s+([\s\S]*?)\s*;?\s*\}$/;

/** The parts of a lambda: { names, body, quoted }. A text in quotes is a mark in `body` (see lambdaText.js). */
function partsOf(lambda, method) {
    const { text, quoted } = takeQuoted(String(lambda));
    const m = HEAD.exec(text);
    const names = m ? (m[1] ?? m[2]).split(',').map((name) => name.trim()) : [];
    if (!m || !names.length || names.some((name) => !NAME.test(name)) || new Set(names).size !== names.length) {
        throw new Error(`masterrecord: ${method}('${lambda}') needs a lambda such as 'b => b.id' or '(c, b) => c.board_id == b.id'.`);
    }
    return { names, body: m[3].replace(RETURNED, '$1').replace(/[A-Za-z_$][\w$]*\.\$\$/g, '$$$$'), quoted };
}

/** The names of the tables of a lambda: '(c, b) => …' -> ['c', 'b']. */
export const namesOf = (lambda, method) => partsOf(lambda, method).names;

const placeholdersIn = (text) => (text.match(/\$\$/g) || []).length;

function checkValues(values, count, lambda, method) {
    if (values.length !== count) {
        throw new Error(`masterrecord: ${method}('${lambda}') has ${count} placeholder${count === 1 ? '' : 's'} ($$) and got ${values.length} value${values.length === 1 ? '' : 's'}.`);
    }
    if (values.some((value) => value === undefined)) throw new Error(`masterrecord: ${method}('${lambda}') got undefined for a placeholder.`);
}

/** `fragment` for a statement that has the values `params` already: its own go behind them. */
export function placed(fragment, params, db) {
    const offset = params.length;
    params.push(...fragment.params);
    if (db !== 'postgres' || !offset) return fragment.sql;
    return outsideTexts(fragment.sql, (part) => part.replace(/\$(\d+)\b/g, (m, n) => `$${Number(n) + offset}`));
}

/** How arithSql() writes a side: its columns by their tables, and each value into `params` as it comes. */
function sideWriter(w, params, values) {
    let next = 0;
    return {
        db: w.db,
        column: (term) => {
            const { alias, entity } = w.table(term.table);
            const def = fieldOf(entity, term.column);
            if (!def || typeof def !== 'object' || def.type === 'hasOne' || def.type === 'hasMany' || def.type === 'hasManyThrough') {
                throw new Error(`masterrecord: '${term.table}.${term.column}' is not a column of ${entity.__name}.`);
            }
            const column = def.relationshipType === 'belongsTo' && def.foreignKey ? def.foreignKey : (def.name || term.column);
            return { sql: `${alias}.${quoteName(column, w.db)}`, def };
        },
        param: (placeholder, { def, whole }) => {
            const value = comparedValue(values[next++], def, w.db === 'postgres');
            params.push(value);
            const sql = w.db === 'postgres' ? `$${params.length}` : '?';
            return whole ? w.engine._wideEnough(value, sql) : sql;
        },
    };
}

/**
 * A condition that can name several tables. The parts of it that name one table are read as every other
 * condition is, so .any(), .like(), null and subqueries mean the same here. A part that names two compares them.
 */
export class TablesCondition {
    constructor(lambda, values = [], method = 'where') {
        const { names, body, quoted } = partsOf(lambda, method);
        checkValues(values, placeholdersIn(body), lambda, method);
        this.lambda = String(lambda);
        this.names = names;
        this.quoted = quoted;
        let next = 0;
        this.parts = readConditions(collapseSpaces(spellOperators(body)), lambda).map(({ text, negate, path }) => {
            const own = values.slice(next, next += placeholdersIn(text));
            const named = names.filter((name) => new RegExp(`(?<![\\w$.])${name}\\.`).test(text));
            const part = { text, negate, path, values: own, named };
            if (named.length > 1) part.arith = parseArithmetic(text, names, quoted);
            else if (!named.length && text !== 'true' && text !== 'false') {
                throw new Error(`masterrecord: ${method}('${lambda}') — '${putQuotedBack(text, quoted)}' names no column.`);
            }
            return part;
        });
        if (!this.parts.length) throw new Error(`masterrecord: ${method}('${lambda}') has no condition.`);
    }

    /** The columns it reads, by the names in the lambda. */
    columns() {
        return this.parts.flatMap(({ text }) => [...text.matchAll(new RegExp(`(?<![\\w$.])(${this.names.join('|')})\\.([A-Za-z_]\\w*)`, 'g'))].map((m) => ({ table: m[1], column: m[2] })));
    }

    sql(w) {
        const params = [];
        const sql = groupSql(this.parts, (part) => {
            if (part.arith) {
                const own = [];
                const written = { params: own, sql: arithSql(part.arith, sideWriter(w, own, part.values)) };
                const sql = placed(written, params, w.db);
                return part.negate ? `NOT (${sql})` : sql;
            }
            if (!part.named.length) return (part.text === 'true') !== part.negate ? '(1) = (1)' : '(1) = (0)';
            const name = part.named[0];
            const text = putQuotedBack(part.text, this.quoted);
            return placed(w.table(name).condition(`${name} => ${part.negate ? `!(${text})` : text}`, part.values), params, w.db);
        });
        return { sql: this.parts.length > 1 ? `(${sql})` : sql, params };
    }

    toJSON() { return { condition: this.lambda, values: this.parts.map((part) => part.values) }; }
}

/** A value that is worked out from a row. */
class SideValue {
    constructor(lambda, values, side, names) {
        this.lambda = String(lambda);
        this.values = values;
        this.side = side;
        this.names = names;
    }

    columns() { return columnsIn(this.side).map(({ table, column }) => ({ table, column })); }

    /** What the class says of the values: of one column, or of the first choice of `a ?? b`; a sum is a number. */
    def(w) {
        const { side } = this;
        if (side.length > 1) return undefined;
        const first = side[0].first ? side[0].first[0] : side;
        return first.length === 1 && first[0].column && !first[0].length ? fieldOf(w.table(first[0].table).entity, first[0].column) : undefined;
    }

    /** What the class would say of a column of these values: that of its first column, or of a number. */
    type(w) {
        const number = () => ({ type: columnsIn(this.side).every((t) => t.length || WHOLE.has(fieldOf(w.table(t.table).entity, t.column)?.type)) && !/\d\.\d/.test(this.lambda) ? 'bigint' : 'decimal' });
        const of = (side) => {
            if (side.length > 1) return number();
            const [t] = side;
            if (t.column) return t.length ? number() : t.lower ? { type: 'string' } : fieldOf(w.table(t.table).entity, t.column);
            if (t.group) return of(t.group);
            if (t.first) return t.first.map(of).find(Boolean);
            return t.number === undefined ? undefined : number();
        };
        return of(this.side);
    }

    sql(w) {
        const params = [];
        return { sql: sideSql(this.side, sideWriter(w, params, this.values)), params };
    }

    toJSON() { return { value: this.lambda, values: this.values }; }
}

/** Whether a condition holds, as 1 or 0. */
export class ConditionValue {
    constructor(condition) { this.condition = condition; this.lambda = condition.lambda; this.names = condition.names; }

    columns() { return this.condition.columns(); }

    def() { return undefined; }

    type() { return { type: 'boolean' }; }

    sql(w) {
        const { sql, params } = this.condition.sql(w);
        return { sql: `CASE WHEN ${sql} THEN 1 ELSE 0 END`, params };
    }

    toJSON() { return this.condition; }
}

/**
 * The value of a lambda. One that compares something, or has &&, || or !, is a condition.
 * @param {object} [only]  { conditions: false } refuses a condition
 */
export function readRowValue(lambda, values = [], method = 'orderBy', { conditions = true } = {}) {
    const { names, body, quoted } = partsOf(lambda, method);
    const side = readSide(body, names, quoted);
    if (side) {
        if (!columnsIn(side).length) throw new Error(`masterrecord: ${method}('${lambda}') names no column.`);
        checkValues(values, placeholdersIn(body), lambda, method);
        return new SideValue(lambda, values, side, names);
    }
    if (!conditions) {
        throw new Error(`masterrecord: ${method}('${lambda}') takes a value: columns, their .length or .toLowerCase(), numbers and texts, joined by + - * or ??, with parentheses.`);
    }
    return new ConditionValue(new TablesCondition(lambda, values, method));
}

/** The one column that a lambda names, or null when it says more than that. */
export function onlyColumn(value) {
    return value instanceof SideValue && isPlainColumn(value.side) ? value.side[0].column : null;
}

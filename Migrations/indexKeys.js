// The keys of an index (1.62.0): a column, or what a row counts as in the index.
//
//   'name'
//   { column: 'position', order: 'desc', collation: 'NOCASE' }
//   { column: 'tenant_id', ifNull: 0 }                             COALESCE(tenant_id, 0): rows without a value count as one
//   { column: 'matter_id', ifNull: [{ column: 'person_id' }, '*'] }   the first of them that has a value
//   { column: 'name', lower: true }                                lower(name)
//
// No SQL text is taken: names are checked identifiers, values are literals masterrecord quotes.

import { tokenize, syntaxOf } from './dropNotNull.js';
import { literalSql } from './guards.js';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPTIONS = ['column', 'order', 'collation', 'ifNull', 'lower'];
const quoted = (dialect) => (dialect === 'mysql' ? (name) => `\`${name}\`` : (name) => `"${name}"`);
const nameOf = (value) => (value && typeof value === 'object' ? value.column : value);

/** The names a key has in the name masterrecord gives an index. */
export const namesOfKeys = (columns) => columns.map(nameOf);

/** What stands in for a column without a value, checked: a list of { column } and at most one literal, the last. */
function fallbacksOf(key) {
    const list = Array.isArray(key.ifNull) ? key.ifNull : [key.ifNull];
    if (!list.length) throw new Error(`masterrecord: index key '${key.column}' — ifNull is an empty list.`);
    list.forEach((one, i) => {
        if (one && typeof one === 'object') {
            if (Object.keys(one).join() !== 'column' || !IDENT.test(one.column)) throw new Error(`masterrecord: index key '${key.column}' — ifNull takes a text, a finite number, a boolean, { column }, or a list of them, got ${JSON.stringify(one)}.`);
            return;
        }
        if (!['string', 'boolean'].includes(typeof one) && !Number.isFinite(one)) throw new Error(`masterrecord: index key '${key.column}' — ifNull takes a text, a finite number, a boolean, { column }, or a list of them, got ${JSON.stringify(one)}.`);
        if (i < list.length - 1) throw new Error(`masterrecord: index key '${key.column}' — in ifNull a value is the last of the list: nothing after ${JSON.stringify(one)} would ever count.`);
    });
    return list;
}

/** One key, checked, for the engine: { names, plain, sql }. `plain` is false for one that is not a column alone. */
export function readKey(given, indexName, dialect) {
    const key = typeof given === 'string' ? { column: given } : given;
    if (!key || typeof key !== 'object') throw new Error(`masterrecord: index '${indexName}' columns are names or { column, order, collation, ifNull, lower }.`);
    for (const k of Object.keys(key)) if (!OPTIONS.includes(k)) throw new Error(`masterrecord: index key has no option '${k}'.`);
    if (typeof key.column !== 'string' || !IDENT.test(key.column)) throw new Error(`masterrecord: index column must be an identifier, got ${JSON.stringify(key.column)}.`);
    const order = key.order === undefined ? 'asc' : String(key.order).toLowerCase();
    if (!['asc', 'desc'].includes(order)) throw new Error(`masterrecord: index key order is 'asc' or 'desc', got ${JSON.stringify(key.order)}.`);
    if (key.lower !== undefined && typeof key.lower !== 'boolean') throw new Error(`masterrecord: index key lower is true or false, got ${JSON.stringify(key.lower)}.`);

    const q = quoted(dialect);
    const names = [key.column];
    let sql = q(key.column);
    if (key.ifNull !== undefined) {
        const others = fallbacksOf(key).map(one => {
            if (typeof one !== 'object') return literalSql(one, dialect);
            names.push(one.column);
            return q(one.column);
        });
        sql = `COALESCE(${[sql, ...others].join(', ')})`;
    }
    if (key.lower) sql = `lower(${sql})`;
    const plain = key.ifNull === undefined && !key.lower;
    if (!plain && dialect === 'mysql') sql = `(${sql})`;       // MySQL 8.0.13+: an expression has parentheses of its own
    if (key.collation !== undefined && key.collation !== null) {
        if (typeof key.collation !== 'string' || !IDENT.test(key.collation)) throw new Error(`masterrecord: index key collation must be an identifier, got ${JSON.stringify(key.collation)}.`);
        if (dialect === 'mysql') throw new Error('masterrecord: MySQL indexes use their column\'s collation; an index key cannot name one.');
        sql += ` COLLATE "${key.collation}"`;
    }
    if (order === 'desc') sql += ' DESC';
    return { names, plain, sql };
}

const isPunct = (t, value) => !!t && t.kind === 'punct' && t.value === value;

/** The expression of a key as its statement has it, null for a column alone. */
export function expressionIn(sql, tokens, dialect) {
    const [first, second] = tokens;
    // `name(10)` on MySQL is the start of a column: an expression has parentheses around it there.
    if (!isPunct(first, '(') && (dialect === 'mysql' || first?.quoted || !isPunct(second, '('))) return null;
    let depth = 0;
    let last = tokens.length - 1;
    for (let i = 0; i < tokens.length; i++) {
        if (isPunct(tokens[i], '(')) depth++;
        else if (isPunct(tokens[i], ')') && --depth === 0) { last = i; break; }
    }
    return sql.slice(first.start, tokens[last].end);
}

/** The expression of each key of a CREATE INDEX statement, null for a column. */
export function expressionsOf(sql, dialect) {
    let tokens;
    try { tokens = tokenize(String(sql), syntaxOf(dialect)); } catch { return []; }
    const from = tokens.findIndex(t => isPunct(t, '('));
    const keys = [[]];
    let depth = 0;
    for (const t of from < 0 ? [] : tokens.slice(from)) {
        if (isPunct(t, '(') && depth++ === 0) continue;
        if (isPunct(t, ')') && --depth === 0) break;
        if (depth === 1 && isPunct(t, ',')) keys.push([]);
        else keys.at(-1).push(t);
    }
    return keys.map(key => expressionIn(String(sql), key, dialect));
}

/** The names, in small letters, that stand in the condition and the expressions of a listed index; not those of functions. */
export function namesIn(index, dialect) {
    const names = new Set();
    for (const text of [index.predicate, ...index.keys.map(key => key.expression)].filter(Boolean)) {
        let tokens = [];
        try { tokens = tokenize(text, syntaxOf(dialect)); } catch { /* no names in what cannot be read */ }
        tokens.forEach((t, i) => { if (t.kind !== 'punct' && t.kind !== 'string' && (t.quoted || !isPunct(tokens[i + 1], '('))) names.add(String(t.value).toLowerCase()); });
    }
    return names;
}

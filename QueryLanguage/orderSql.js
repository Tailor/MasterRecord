// One sort key of an ORDER BY, the same on every engine (1.62.0).
//
// The engines do not agree on where a row without a value goes: SQLite and MySQL take NULL for the
// smallest value, PostgreSQL for the largest. `{ nulls: 'first' }` or `{ nulls: 'last' }` says it.

import { placed } from './rowValue.js';
import { quoteName } from './aliasSql.js';

/** The place that { nulls } names. */
function nullsOf(options, method) {
    if (Object.keys(options).some(key => key !== 'nulls') || !['first', 'last'].includes(options.nulls)) {
        throw new Error(`masterrecord: ${method}() takes { nulls: 'first' } or { nulls: 'last' } after the column, got ${JSON.stringify(options)}.`);
    }
    return options.nulls;
}

/** Takes the options off the end of `args`, when they end in an object, and gives the place that they name. */
export function takeNulls(args, method) {
    const last = args.at(-1);
    return last && typeof last === 'object' && Object.getPrototypeOf(last) === Object.prototype ? nullsOf(args.pop(), method) : undefined;
}

/** The other end, for a sort that is turned round. */
export const otherEnd = (nulls) => nulls && (nulls === 'first' ? 'last' : 'first');

/** A sort key as SQL; `column()` gives what it sorts by, qualified and quoted, each time that it stands in the SQL. */
export function orderTerm(column, desc, nulls, dialect) {
    const key = () => `${column()} ${desc ? 'DESC' : 'ASC'}`;
    if (!nulls) return key();
    if (dialect !== 'mysql') return `${key()} NULLS ${nulls.toUpperCase()}`;
    // MySQL has no such words. Its own order needs none, and can use an index.
    return (nulls === 'first') === !desc ? key() : `${column()} IS NULL ${nulls === 'first' ? 'DESC' : 'ASC'}, ${key()}`;
}

/**
 * The ORDER BY of a query. A key is a column, or a value worked out from the row (see rowValue.js); the values such
 * a key has go into `params`, behind the ones of the conditions.
 */
export function orderBySql(engine, query, entity, params, dialect) {
    const first = query.orderBy || query.orderByDesc;
    const alias = engine.getEntity(query.parentName, query.entityMap);
    const keys = [];
    if (first) {
        const desc = !query.orderBy;
        if (first.write) keys.push({ write: first.write, desc, nulls: query.orderNulls });
        for (const field of first.selectFields || []) {
            // Validate the field before it goes into the SQL.
            if (entity && !entity[field]) throw new Error(`Invalid ORDER BY field: ${field} not found in ${entity.__name || 'entity'}`);
            keys.push({ field, desc, nulls: query.orderNulls });
        }
    }
    for (const key of query.thenBy || []) keys.push({ ...key, desc: key.dir === 'DESC' });
    if (!keys.length) return '';
    return `ORDER BY ${keys.map((key) => {
        const sql = key.write ? () => placed(key.write(engine, alias), params, dialect) : () => `${alias}.${quoteName(key.field, dialect)}`;
        return orderTerm(sql, key.desc, key.nulls, dialect);
    }).join(', ')}`;
}

/** LIMIT and OFFSET with a space in front, or ''. Both are whole numbers, checked where they were given; null is no limit. */
export function limitSql(take, skip, dialect) {
    let sql = take === null ? '' : ` LIMIT ${Number(take)}`;
    if (!skip) return sql;
    // SQLite and MySQL know no OFFSET without a LIMIT.
    if (take === null && dialect === 'sqlite') sql = ' LIMIT -1';
    if (take === null && dialect === 'mysql') sql = ' LIMIT 18446744073709551615';
    return `${sql} OFFSET ${Number(skip)}`;
}

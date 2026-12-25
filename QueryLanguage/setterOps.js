// Update operations shared by executeUpdate() and upsert(), the same SQL on
// every engine (Prisma-style: { views: { increment: 1 } }).
//
//   set        col = v
//   increment  col = COALESCE(col, 0) + v
//   decrement  col = COALESCE(col, 0) - v
//   multiply   col = col * v
//   max        col = v when col is null or smaller, else col
//   min        col = v when col is null or larger, else col
//   ifNull     col = COALESCE(col, v)
//
// The first three take { floor } and { ceiling }: { credits: { decrement: 5, floor: 0 } }.
//
// `v` is a parameter (executeUpdate, or a constant in upsert) or the incoming
// row's value (upsert). CASE rather than GREATEST/MAX keeps NULL handling the
// same on SQLite, MySQL and PostgreSQL.
//
// executeUpdate() also works a value out from the row itself:
//
//   { total: { from: 'r => r.pieces * r.price' } }
//   { state: { when: 'r => r.tries >= 3', then: 'failed', else: 'ready' } }

export const SET_OPS = Object.freeze(['set', 'increment', 'decrement', 'multiply', 'max', 'min', 'ifNull']);

/** The operations that reckon: they need a column of numbers and can have limits. */
export const RECKONING = Object.freeze(['increment', 'decrement', 'multiply']);

/**
 * The SQL for one update operation.
 * @param {string} current  SQL for the column's current value
 * @param {string} op       one of SET_OPS
 * @param {() => string} v  returns SQL for the new value (called once per use)
 * @param {{ floor?: () => string, ceiling?: () => string }} [limits]  as `v`
 */
export function setterSql(current, op, v, { floor, ceiling } = {}){
    const reckoned = (value) => {
        if(!floor && !ceiling) return value();
        return `CASE${floor ? ` WHEN ${value()} < ${floor()} THEN ${floor()}` : ''}${ceiling ? ` WHEN ${value()} > ${ceiling()} THEN ${ceiling()}` : ''} ELSE ${value()} END`;
    };
    switch(op){
        case 'set': return v();
        case 'increment': return reckoned(() => `COALESCE(${current}, 0) + ${v()}`);
        case 'decrement': return reckoned(() => `COALESCE(${current}, 0) - ${v()}`);
        case 'multiply': return reckoned(() => `${current} * ${v()}`);
        case 'max': return `CASE WHEN ${current} IS NULL OR ${current} < ${v()} THEN ${v()} ELSE ${current} END`;
        case 'min': return `CASE WHEN ${current} IS NULL OR ${current} > ${v()} THEN ${v()} ELSE ${current} END`;
        case 'ifNull': return `COALESCE(${current}, ${v()})`;
        default: throw new Error(`masterrecord: unknown update operation '${op}' (${SET_OPS.join(', ')}).`);
    }
}

const isPlain = (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date) && typeof val.__rawSql !== 'string';
const isLambda = (val) => /=>/.test(typeof val === 'function' || typeof val === 'string' ? String(val) : '');

/** { op, value, floor, ceiling } when `val` is an operation object such as { increment: 2 }, else null. */
export function operationOf(val){
    if(!isPlain(val)) return null;
    const keys = Object.keys(val);
    const op = keys.find(key => SET_OPS.includes(key));
    const limits = keys.filter(key => key !== op);
    if(!op || limits.some(key => !RECKONING.includes(op) || (key !== 'floor' && key !== 'ceiling'))) return null;
    return { op, value: val[op], floor: val.floor, ceiling: val.ceiling };
}

/** The lambda with its values when `val` is { from: lambda } or { from: [lambda, ...values] }, else null. */
export function sourceOf(val){
    if(!isPlain(val) || Object.keys(val).length !== 1 || !('from' in val)) return null;
    const lambda = [].concat(val.from);
    return isLambda(lambda[0]) ? lambda : null;
}

/** { when: [lambda, ...values], then, else } when `val` is a choice, else null. */
export function choiceOf(val){
    if(!isPlain(val) || !('when' in val) || !('then' in val) || Object.keys(val).some(key => !['when', 'then', 'else'].includes(key))) return null;
    const when = [].concat(val.when);
    return isLambda(when[0]) ? { ...val, when } : null;
}

/**
 * MySQL writes the columns of an UPDATE one after the other, and a column that is read behind the place where it
 * is written has the new value there. The other databases read every column as it was. So on MySQL a column is
 * written after the ones that are worked out from it.
 */
function readersFirst(setters){
    const left = [...setters], out = [];
    while(left.length){
        const next = left.findIndex(s => !left.some(other => other !== s && other.reads && other.reads.includes(s.column)));
        if(next < 0) throw new Error(`masterrecord: executeUpdate() — ${left.map(s => s.column).join(' and ')} are worked out from each other. MySQL writes one after the other, so it takes two updates.`);
        out.push(...left.splice(next, 1));
    }
    return out;
}

/**
 * The SET list of an UPDATE from executeUpdate()'s setters
 * ({ column, raw } | { column, value } | { column, op, value } | { column, byKey: { column, values: [[key, value]] } }
 *  | { column, source } | { column, choice: { when, then, else } }).
 * byKey gives each row the value of its own key (bulkUpdate); ELSE keeps the
 * column's type known, which PostgreSQL needs for the parameters.
 *
 * `rounded` says that a whole number is kept where the value has a fraction.
 * @param {object} w
 * @param {string} w.db
 * @param {(c: string) => string} w.quote   quotes a column name
 * @param {(v: any, cast?: string) => string} w.place      adds a parameter, returns its placeholder
 * @param {(v: object) => string} w.write   writes a value or a condition of a lambda (see rowValue.js)
 */
export function setClause(setters, { db, quote, place, write }){
    const whole = (sql) => (db === 'sqlite' ? `CAST(ROUND(${sql}) AS INTEGER)` : sql);
    // Without the column among its results PostgreSQL would take the parameters of a CASE for texts.
    const choice = (c, col) => {
        const result = (r) => (r.choice ? choice(r.choice, col) : r.source ? write(r.source) : place(r.value));
        return `CASE${c.else ? ` WHEN 1 = 0 THEN ${col}` : ''} WHEN ${write(c.when)} THEN ${result(c.then)} ELSE ${c.else ? result(c.else) : col} END`;
    };
    return (db === 'mysql' ? readersFirst(setters) : setters).map(s => {
        const col = quote(s.column);
        if(s.raw !== undefined) return `${col} = ${s.raw}`;
        if(s.byKey) return `${col} = CASE ${quote(s.byKey.column)} ${s.byKey.values.map(([key, v]) => `WHEN ${literal(key, place)} THEN ${literal(v, place)}`).join(' ')} ELSE ${col} END`;
        if(s.choice) return `${col} = ${choice(s.choice, col)}`;
        if(s.source) return `${col} = ${s.rounded ? whole(write(s.source)) : write(s.source)}`;
        const cast = s.rounded && db === 'postgres' ? '::numeric' : '';
        const limit = (value) => (value === undefined ? undefined : () => place(value, cast));
        const sql = setterSql(col, s.op || 'set', () => place(s.value, cast), { floor: limit(s.floor), ceiling: limit(s.ceiling) });
        return `${col} = ${s.rounded ? whole(sql) : sql}`;
    }).join(', ');
}

/** A whole number as itself, anything else as a parameter: thousands of rows stay under the drivers' parameter limits. */
const literal = (v, place) => (Number.isSafeInteger(v) ? String(v) : place(v));

/**
 * INSERT … ON CONFLICT DO UPDATE / DO NOTHING (SQLite 3.24+, PostgreSQL) or
 * INSERT … ON DUPLICATE KEY UPDATE (MySQL), for upsert().
 *
 * @param {'sqlite'|'postgres'|'mysql'} db
 * @param {string} table
 * @param {string[]} columns           inserted columns, in order
 * @param {any[][]} rows               one array of values per row, in `columns` order
 * @param {string[]} conflict          the unique columns that decide "already there"
 * @param {Array<{column:string, op:string, source:'incoming'|'constant'|'raw', value?:any, raw?:string}>} updates
 *        empty = keep the row that is there (DO NOTHING)
 */
/** On MySQL the insertId of an upsert that changes nothing, when the row was there: no real id is this large. */
export const WAS_THERE = Number.MAX_SAFE_INTEGER;

export function upsertSql(db, table, columns, rows, conflict, updates){
    const quote = db === 'postgres' ? (n) => `"${String(n).replace(/"/g, '""')}"`
        : db === 'mysql' ? (n) => `\`${String(n).replace(/`/g, '``')}\``
        : (n) => `[${String(n).replace(/]/g, ']]')}]`;
    const params = [];
    const place = (v) => { params.push(v); return db === 'postgres' ? `$${params.length}` : '?'; };
    const values = rows.map(r => `(${r.map(place).join(', ')})`).join(', ');
    let sql = `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES ${values}`;
    const current = (c) => (db === 'mysql' ? quote(c) : `${quote(table)}.${quote(c)}`);
    const incoming = (c) => (db === 'mysql' ? `VALUES(${quote(c)})` : `excluded.${quote(c)}`);
    const sets = updates.map(u => {
        if(u.source === 'raw') return `${quote(u.column)} = ${u.raw}`;
        const v = u.source === 'incoming' ? () => incoming(u.column) : () => place(u.value);
        const limit = (value) => (value === undefined ? undefined : () => place(value));
        return `${quote(u.column)} = ${setterSql(current(u.column), u.op, v, { floor: limit(u.floor), ceiling: limit(u.ceiling) })}`;
    });
    if(db === 'mysql'){
        // MySQL has no DO NOTHING; setting a key column to itself changes nothing. The id it reports then says that the row was there.
        const key = quote(conflict[0]);
        sql += ` ON DUPLICATE KEY UPDATE ${sets.length ? sets.join(', ') : `${key} = IF(LAST_INSERT_ID(${WAS_THERE}), ${key}, ${key})`}`;
    } else {
        sql += ` ON CONFLICT (${conflict.map(quote).join(', ')}) ${sets.length ? `DO UPDATE SET ${sets.join(', ')}` : 'DO NOTHING'}`;
    }
    return { sql, params };
}

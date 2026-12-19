// Update operations shared by executeUpdate() and upsert(), the same SQL on
// every engine (Prisma-style: { views: { increment: 1 } }).
//
//   set        col = v
//   increment  col = COALESCE(col, 0) + v
//   decrement  col = COALESCE(col, 0) - v
//   max        col = v when col is null or smaller, else col
//   min        col = v when col is null or larger, else col
//   ifNull     col = COALESCE(col, v)
//
// `v` is a parameter (executeUpdate, or a constant in upsert) or the incoming
// row's value (upsert). CASE rather than GREATEST/MAX keeps NULL handling the
// same on SQLite, MySQL and PostgreSQL.

export const SET_OPS = Object.freeze(['set', 'increment', 'decrement', 'max', 'min', 'ifNull']);

/**
 * The SQL for one update operation.
 * @param {string} current  SQL for the column's current value
 * @param {string} op       one of SET_OPS
 * @param {() => string} v  returns SQL for the new value (called once per use)
 */
export function setterSql(current, op, v){
    switch(op){
        case 'set': return v();
        case 'increment': return `COALESCE(${current}, 0) + ${v()}`;
        case 'decrement': return `COALESCE(${current}, 0) - ${v()}`;
        case 'max': return `CASE WHEN ${current} IS NULL OR ${current} < ${v()} THEN ${v()} ELSE ${current} END`;
        case 'min': return `CASE WHEN ${current} IS NULL OR ${current} > ${v()} THEN ${v()} ELSE ${current} END`;
        case 'ifNull': return `COALESCE(${current}, ${v()})`;
        default: throw new Error(`masterrecord: unknown update operation '${op}' (${SET_OPS.join(', ')}).`);
    }
}

/** { op, value } when `val` is a one-key operation object such as { increment: 2 }, else null. */
export function operationOf(val){
    if(!val || typeof val !== 'object' || Array.isArray(val) || val instanceof Date) return null;
    if(typeof val.__rawSql === 'string') return null;
    const keys = Object.keys(val);
    if(keys.length !== 1 || !SET_OPS.includes(keys[0])) return null;
    return { op: keys[0], value: val[keys[0]] };
}

/**
 * The SET list of an UPDATE from executeUpdate()'s setters
 * ({ column, raw } | { column, value } | { column, op, value } | { column, byKey: { column, values: [[key, value]] } }).
 * byKey gives each row the value of its own key (bulkUpdate); ELSE keeps the
 * column's type known, which PostgreSQL needs for the parameters.
 * @param {(c: string) => string} quote   quotes a column name
 * @param {(v: any) => string} place      adds a parameter, returns its placeholder
 */
export function setClause(setters, quote, place){
    return setters.map(s => {
        const col = quote(s.column);
        if(s.raw !== undefined) return `${col} = ${s.raw}`;
        if(s.byKey) return `${col} = CASE ${quote(s.byKey.column)} ${s.byKey.values.map(([key, v]) => `WHEN ${literal(key, place)} THEN ${literal(v, place)}`).join(' ')} ELSE ${col} END`;
        return `${col} = ${setterSql(col, s.op || 'set', () => place(s.value))}`;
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
        return `${quote(u.column)} = ${setterSql(current(u.column), u.op, v)}`;
    });
    if(db === 'mysql'){
        // MySQL has no DO NOTHING; setting a key column to itself changes nothing.
        sql += ` ON DUPLICATE KEY UPDATE ${sets.length ? sets.join(', ') : `${quote(conflict[0])} = ${quote(conflict[0])}`}`;
    } else {
        sql += ` ON CONFLICT (${conflict.map(quote).join(', ')}) ${sets.length ? `DO UPDATE SET ${sets.join(', ')}` : 'DO NOTHING'}`;
    }
    return { sql, params };
}

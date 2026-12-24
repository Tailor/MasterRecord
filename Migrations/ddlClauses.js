/**
 * Shared DDL fragments for Entity Framework Core-style column modeling, used by
 * the SQLite / MySQL / Postgres migration query builders so all three engines
 * render identically-structured clauses:
 *
 *   EF                      masterrecord                  DDL
 *   HasDefaultValueSql   -> db.defaultSql(sql)         -> DEFAULT <expr>
 *   HasComputedColumnSql -> db.computed(sql, {stored}) -> GENERATED ALWAYS AS (<expr>) STORED|VIRTUAL
 *   HasCheckConstraint   -> db.check(sql, name)        -> [CONSTRAINT name] CHECK (<expr>)
 */

import { types } from 'node:util';
import { isoText } from '../Entity/dates.js';

/** A seed or a default as text: a Date in the form a save stores it, an object or a list as JSON. */
export const plainText = (value) => String(types.isDate(value) ? isoText(value, 'a seed') : typeof value === 'object' && !ArrayBuffer.isView(value) ? JSON.stringify(value) : value);

/** The same as the inside of a quoted SQL text. */
export const seedText = (value) => plainText(value).replace(/'/g, "''");

/** MySQL reads a backslash in a text as the beginning of a character such as \\n: one that is meant is written twice. */
export const mysqlText = (value) => seedText(value).replace(/\\/g, '\\\\');

// Defaults that may appear bare; any other expression is parenthesized
// (SQLite and MySQL require it, Postgres accepts it). MySQL additionally
// requires even CURRENT_TIMESTAMP to be parenthesized on TEXT/BLOB/JSON
// columns (expression defaults, 8.0.13+) — and masterrecord maps every
// temporal type to TEXT — so on MySQL only literals stay bare.
const LITERAL_DEFAULT = /^(NULL|TRUE|FALSE|-?\d+(\.\d+)?|'(?:[^']|'')*')$/i;
const BARE_DEFAULT = /^(CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME)$/i;

/** SQLite adds no column that is unique; and to a table with rows none whose default is an expression, or whose computed value is stored. */
export function sqliteCannotAdd(col) {
    if (col.unique) return true;
    if (col.computedSql) return col.computedStored !== false;
    if ((col.default !== undefined && col.default !== null) || !col.defaultSql) return false;
    return !LITERAL_DEFAULT.test(String(col.defaultSql).trim().replace(/^\((.*)\)$/s, '$1').trim());
}

/** @param {'sqlite'|'mysql'|'postgres'} [engine] */
export function defaultSqlClause(col, engine) {
    if (!col || col.defaultSql === undefined || col.defaultSql === null || col.defaultSql === '') return '';
    const sql = String(col.defaultSql).trim();
    const bare = LITERAL_DEFAULT.test(sql)
        || (engine !== 'mysql' && BARE_DEFAULT.test(sql))
        || (sql.startsWith('(') && sql.endsWith(')'));
    return bare ? ` DEFAULT ${sql}` : ` DEFAULT (${sql})`;
}

/** @param {'sqlite'|'mysql'|'postgres'} engine Postgres supports STORED only. */
export function computedClause(col, engine) {
    if (!col || !col.computedSql) return '';
    const stored = engine === 'postgres' ? true : col.computedStored !== false;
    return ` GENERATED ALWAYS AS (${col.computedSql}) ${stored ? 'STORED' : 'VIRTUAL'}`;
}

/** @param {(name:string)=>string} [quote] identifier quoting for the constraint name */
export function checkClause(col, quote) {
    if (!col || !col.check) return '';
    const name = col.checkName ? ` CONSTRAINT ${quote ? quote(col.checkName) : col.checkName}` : '';
    return `${name} CHECK (${col.check})`;
}

/** Reject contradictory modeling options up front, with the column named. */
export function assertDdlOptions(col) {
    if (!col || !col.computedSql) return;
    if (col.default !== undefined && col.default !== null) throw new Error(`masterrecord: column '${col.name}' cannot have both computed() and default().`);
    if (col.defaultSql !== undefined && col.defaultSql !== null) throw new Error(`masterrecord: column '${col.name}' cannot have both computed() and defaultSql().`);
    if (col.primary) throw new Error(`masterrecord: computed column '${col.name}' cannot be the primary key.`);
    if (col.auto) throw new Error(`masterrecord: computed column '${col.name}' cannot be auto-increment.`);
}

/** The length of a db.string(n) column: a whole number from 1 to 65535, else 255. */
export function stringLength(size) {
    const n = Number(size);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 255;
}

/** The size of a db.decimal(12, 2) column, as it stands in the SQL: 12,2. */
export function decimalSize(size) {
    if (!/^\d+(,\s*\d+)?$/.test(size)) throw new Error(`masterrecord: '${size}' is no size for a decimal: '12,2' is one, twelve digits of which two are decimals.`);
    return size;
}

/** The DEFAULT of a column, a value (default()) or an expression (defaultSql()). */
export function defaultClause(col, engine) {
    if ((col.default ?? null) === null) return defaultSqlClause(col, engine);
    if (/^bool/.test(col.type)) {
        const isTrue = [true, 1, '1', 'true'].includes(col.default);
        return ` DEFAULT ${engine === 'postgres' ? String(isTrue).toUpperCase() : Number(isTrue)}`;
    }
    if (['integer', 'float', 'decimal'].includes(col.type)) return ` DEFAULT ${col.default}`;
    const text = `'${engine === 'mysql' ? mysqlText(col.default) : seedText(col.default)}'`;
    // MySQL takes a value for TEXT, JSON and BLOB only as an expression.
    return ` DEFAULT ${engine === 'mysql' && !/^(string|uuid|bigint|int)$/.test(col.type) ? `(${text})` : text}`;
}

/** The rows that have no value get the default: a column that is required from now on. Null when it has none. */
export function fillEmpty(col, engine) {
    const value = defaultClause(col, engine).replace(/^ DEFAULT /, '');
    const q = (name) => (engine === 'mysql' ? `\`${name}\`` : `"${name}"`);
    return value ? `UPDATE ${q(col.tableName)} SET ${q(columnOf(col))} = ${value} WHERE ${q(columnOf(col))} IS NULL` : null;
}

/** The column a field has in the table: a belongsTo() has its value in the one of its key. */
export function columnOf(col) {
    return (col.relationshipType === 'belongsTo' && col.foreignKey) ? col.foreignKey : col.name;
}

/** What a class says of a column, by the name that it has in the table. */
export function fieldOf(entity, column) {
    return Object.entries(entity || {}).find(([key, field]) => !key.startsWith('__') && field && typeof field === 'object' && !Array.isArray(field)
        && !['hasOne', 'hasMany', 'hasManyThrough'].includes(field.type) && !hasOwnColumn(entity, key) && String(columnOf(field)).toLowerCase() === column.toLowerCase())?.[1] || {};
}

/**
 * Is this belongsTo field's foreign key declared as a column of the class too
 * (`user_id(db){ db.integer(); }` next to `User(db){ db.belongsTo('User'); }`)?
 * Then that column is the one to make, once, as it is declared.
 */
export function hasOwnColumn(table, key) {
    const col = table[key];
    return Boolean(col) && col.relationshipType === 'belongsTo' && Boolean(col.foreignKey) && col.foreignKey !== key
        && Boolean(table[col.foreignKey]) && typeof table[col.foreignKey] === 'object';
}

/**
 * Primary-key DB column names of an entity definition. More than one means a
 * composite key (EF HasKey(a, b)): the builders then emit a table-level
 * `PRIMARY KEY (a, b)` and no inline PRIMARY KEY / auto-increment.
 */
export function primaryKeyColumns(table) {
    const out = [];
    for (const key of Object.keys(table || {})) {
        if (key.startsWith('__') || key === 'indexes') continue;
        const col = table[key];
        if (!col || typeof col !== 'object' || col.primary !== true) continue;
        if (col.type === 'hasOne' || col.type === 'hasMany' || col.type === 'hasManyThrough') continue;
        out.push(columnOf(col) || key);
    }
    return out;
}

export function compositePrimaryKeyClause(table, quote) {
    const cols = primaryKeyColumns(table);
    if (cols.length < 2) return '';
    for (const key of Object.keys(table)) {
        const col = table[key];
        if (col && typeof col === 'object' && col.primary === true && col.auto) {
            throw new Error(`masterrecord: composite key on '${table.__name}' cannot include the auto-increment column '${col.name || key}' (EF: identity columns are not part of composite keys).`);
        }
    }
    const q = quote || ((n) => n);
    return `PRIMARY KEY (${cols.map(q).join(', ')})`;
}

/** True when the column's value is produced by the database (never written by the ORM). */
export function isComputedColumn(col) {
    return !!(col && typeof col === 'object' && col.computedSql);
}

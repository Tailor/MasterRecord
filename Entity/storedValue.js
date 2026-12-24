/**
 * The form a value has in its column, the same for a write and for a condition.
 *
 * The drivers send a JavaScript number as a floating point number. In a column
 * of text that is no harmless difference: SQLite stored 5 as '5.0' and found no
 * '5', and MySQL compared as numbers, so `name == 0` was true for every name
 * that does not begin with a digit. MySQL also keeps the parameter types of a
 * prepared statement, so after one number the same statement compared, and
 * stored, later texts as numbers too. So a column of text gets text.
 */
import { types } from 'node:util';
import FieldTransformer from './fieldTransformer.js';
import { isDateColumn, postgresDateText } from './dates.js';

const TEXT_COLUMNS = new Set(['string', 'text', 'mediumtext', 'longtext', 'time', 'date', 'datetime', 'timestamp', 'uuid']);

const NUMBER_COLUMNS = new Set(['integer', 'int', 'bigint', 'float', 'double', 'decimal']);

/** In a column of text a number, bigint or boolean is its text; in a column of numbers a boolean is 1 or 0. Anything else as it is. */
export function columnForm(value, fieldDef) {
    const kind = typeof value;
    if (kind !== 'number' && kind !== 'bigint' && kind !== 'boolean') return value;
    if (TEXT_COLUMNS.has(fieldDef.type)) return String(value);
    return kind === 'boolean' && NUMBER_COLUMNS.has(fieldDef.type) ? Number(value) : value;
}

/** A value as it is written: the field's transformer, then the form of the column. */
export function storedValue(value, fieldDef, entityName, fieldName, isPostgres) {
    const v = FieldTransformer.toDatabase(value, fieldDef, entityName, fieldName);
    if (isPostgres) return isDateColumn(fieldDef) ? postgresDateText(v) ?? v : columnForm(v, fieldDef);
    const text = columnForm(v, fieldDef);
    return typeof text === 'boolean' ? (text ? 1 : 0) : text;
}

/** A value of a condition in the form its column holds. The field's transformer is not applied: it is compared as given. */
export function comparedValue(value, fieldDef, isPostgres) {
    if (value === null || !fieldDef || typeof fieldDef !== 'object') return value;
    if (typeof value === 'object') return fieldDef.type === 'bigint' && types.isDate(value) ? value.getTime() : value;
    if (fieldDef.type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
    if (isPostgres && isDateColumn(fieldDef)) return postgresDateText(value) ?? value;
    return columnForm(value, fieldDef);
}

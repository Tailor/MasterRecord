/**
 * How a JavaScript Date is stored (1.55.0).
 *
 * The temporal types (time, date, datetime, timestamp) are TEXT columns on
 * every engine, so a Date has one stored form everywhere: ISO 8601 text in UTC
 * (`2026-07-01T08:00:00.000Z`). It sorts and compares by time, and
 * `new Date(text)` reads it back. Left to the drivers, SQLite stored that,
 * PostgreSQL the server's local time with its offset and MySQL local time
 * without one, and a new row stored NULL on all three.
 */
import { types } from 'node:util';

const DATE_TYPES = new Set(['date', 'datetime', 'timestamp']);
const HOLDS_NO_DATE = new Set(['integer', 'int', 'float', 'double', 'decimal', 'boolean', 'bool', 'binary', 'uuid']);

/** ISO text of a Date; a Date without a time (`new Date('x')`) throws. */
export function isoText(date, name = 'a condition') {
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid Date for ${name}: it holds no time.`);
    return date.toISOString();
}

/** `value` as a column of `fieldDef` stores it when it is a Date; anything else as it is. */
export function storedDate(value, fieldDef, entityName, fieldName) {
    if (typeof value !== 'object' || !types.isDate(value)) return value;
    const name = `${entityName}.${fieldName}`;
    const type = fieldDef && fieldDef.type;
    if (HOLDS_NO_DATE.has(type)) {
        throw new Error(`Type mismatch for ${name}: Expected ${type}, got a Date. Declare the column datetime(), or bigint() for milliseconds.`);
    }
    const text = isoText(value, name);
    if (type === 'bigint') return value.getTime();
    if (type === 'json' || type === 'jsonb') return JSON.stringify(text);
    return text;
}

/**
 * What a date(), datetime() or timestamp() column stores on PostgreSQL: a
 * number of milliseconds (also as text, the form `created_at` gets by itself)
 * as ISO text, any other text as it was given. Undefined when the value is no
 * date. The other two engines store a number as it was given.
 */
export function postgresDateText(value) {
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value;
    const isMilliseconds = typeof value === 'number' || typeof value === 'bigint' || (typeof value === 'string' && /^-?\d{11,}$/.test(value));
    const date = isMilliseconds ? new Date(Number(value)) : value;
    return types.isDate(date) && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
}

export const isDateColumn = (fieldDef) => !!fieldDef && DATE_TYPES.has(fieldDef.type);

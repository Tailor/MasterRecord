// Rows of the database as text, and back.
//
// JSON alone gives a date back as a text, bytes as an object of numbers, and
// throws on a BigInt. Here a value that JSON keeps is written as it is, and any
// other one as an array with a letter for its kind, which no column holds.

const isRow = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !ArrayBuffer.isView(value);

function encode(value) {
    switch (typeof value) {
        case 'string': case 'boolean': return value;
        case 'number': return Number.isFinite(value) ? value : ['f', String(value)];
        case 'bigint': return ['n', String(value)];
        case 'object': break;
        default: return null;
    }
    if (value === null) return null;
    if (value instanceof Date) return ['d', value.getTime()];
    if (ArrayBuffer.isView(value)) return ['b', Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')];
    return ['j', value];
}

function decode(value) {
    if (!Array.isArray(value)) return value;
    switch (value[0]) {
        case 'f': return Number(value[1]);
        case 'n': return BigInt(value[1]);
        case 'd': return new Date(value[1] ?? NaN);
        case 'b': return Buffer.from(value[1], 'base64');
        default: return value[1];
    }
}

const each = (row, change) => Object.fromEntries(Object.entries(row).map(([column, value]) => [column, change(value)]));

/** @param {object|Array} rows - One row, or a list of rows. */
export function rowsToText(rows) {
    const list = Array.isArray(rows) ? rows : [rows];
    return JSON.stringify({ list: Array.isArray(rows), rows: list.map(row => (isRow(row) ? each(row, encode) : [encode(row)])) });
}

/** New objects each time: a caller can change what it gets. */
export function textToRows(text) {
    const { list, rows } = JSON.parse(text);
    const read = rows.map(row => (Array.isArray(row) ? decode(row[0]) : each(row, decode)));
    return list ? read : read[0];
}

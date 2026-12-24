const quoted = (name) => `"${String(name).replace(/"/g, '""')}"`;
const text = (value) => `'${String(value).replace(/'/g, "''")}'`;

/**
 * The statement that moves the sequence of a column (serial or identity) up to its highest value. It does
 * nothing for a column without one, and never moves one back.
 */
export function advanceSequence(tableName, column) {
    const table = quoted(String(tableName).replace(/^"(.*)"$/, '$1'));
    return `SELECT setval(seq, top) FROM (SELECT pg_get_serial_sequence(${text(table)}, ${text(column)}) AS seq, (SELECT MAX(${quoted(column)}) FROM ${table}) AS top) s `
        + 'WHERE seq IS NOT NULL AND top > COALESCE(pg_sequence_last_value(seq::regclass), 0)';
}

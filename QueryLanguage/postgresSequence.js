const quoted = (name) => `"${String(name).replace(/"/g, '""')}"`;
const text = (value) => `'${String(value).replace(/'/g, "''")}'`;

/**
 * The statement that moves the sequence of a column (serial or identity) up to its highest value. It does
 * nothing for a column without one, and never moves one back.
 *
 * Of a sequence that gave no number yet PostgreSQL does not say where it begins (it may be 1000, after
 * ALTER SEQUENCE ... RESTART WITH). So that one gives its first number here, and gets it back when no row has it.
 */
export function advanceSequence(tableName, column) {
    const table = quoted(String(tableName).replace(/^"(.*)"$/, '$1'));
    return 'SELECT setval(seq, GREATEST(top, first, last), first IS NULL OR top >= first) FROM ('
        + 'SELECT seq, top, last, CASE WHEN last IS NULL THEN nextval(seq::regclass) END AS first FROM ('
        + `SELECT pg_get_serial_sequence(${text(table)}, ${text(column)}) AS seq, (SELECT MAX(${quoted(column)}) FROM ${table}) AS top) c, `
        + 'LATERAL (SELECT pg_sequence_last_value(seq::regclass) AS last) l WHERE seq IS NOT NULL AND (last IS NULL OR top > last)) s';
}

/**
 * Making a SQLite table again, for a change that its ALTER TABLE does not know: another
 * definition for a column, another rule, or a new column whose default is an expression or
 * whose computed value is stored.
 *
 * The table gets another name, the new one is made, the rows are copied and the old one goes.
 * What belongs to the table without standing in its text has to be made again: its indexes and
 * its triggers, and the number that AUTOINCREMENT is at. Other tables, triggers and views name
 * the table; they must not follow it to its other name, or they name a table that is gone.
 */
import { tokenize, tableDefinitions, isTableClause } from './dropNotNull.js';
import { clausesOf } from './checks.js';

/** The name of the old table while the new one is filled. */
export const TEMP = '_temp_alter_column_update';

const isWord = (t, ...words) => !!t && t.kind === 'word' && words.includes(t.value.toUpperCase());
const isName = (t) => !!t && (t.kind === 'word' || t.kind === 'ident');
const literal = (name) => `'${String(name).replace(/'/g, "''")}'`;

/** A table as SQLite has it: its text, and that of its indexes and triggers in the order they were made. An index of a UNIQUE has none. */
export function sqliteTable(db, tableName) {
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND lower(name) = lower(?)").get(tableName);
    if (!table || !table.sql) throw new Error(`masterrecord: SQLite has no table '${tableName}' to make again.`);
    return {
        sql: table.sql,
        objects: db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND lower(tbl_name) = lower(?) AND sql IS NOT NULL ORDER BY rowid").all(tableName),
    };
}

/** The text of a table with one more column, after the last one. */
export function withColumn(sql, definition) {
    const definitions = tableDefinitions(sql);
    const end = definitions.findIndex(isTableClause);
    const last = definitions.at(end < 0 ? -1 : end - 1).at(-1).end;
    return `${sql.slice(0, last)}, ${definition}${sql.slice(last)}`;
}

/** What alterColumn() never says of a column. */
const STAY = ['CHECK', 'REFERENCES', 'COLLATE'];

/**
 * The text of a table in which one column is defined anew. Its rules, its foreign key and its
 * collation stay, and the other kinds of clauses in `more`. The same text when the column is as
 * `define(inKey)` says already; inKey: the primary key is a clause of the table.
 */
export function withChangedColumn(sql, column, define, more = []) {
    const definitions = tableDefinitions(sql);
    const def = definitions.find(d => !isTableClause(d) && d[0].value.toLowerCase() === column.toLowerCase());
    if (!def) throw new Error(`no column '${column}' in ${sql}`);
    const stay = clausesOf(def).filter(clause => STAY.includes(clause.kind) || more.includes(clause.kind));
    const definition = define(definitions.some(d => isTableClause(d) && d.some((t, i) => isWord(t, 'PRIMARY') && isWord(d[i + 1], 'KEY'))));
    const spelled = (tokens) => JSON.stringify(tokens.map(t => (t.kind === 'string' ? [t.value] : t.value.toLowerCase())));
    if (spelled(def.filter((_t, i) => !stay.some(clause => i >= clause.from && i < clause.to))) === spelled(tokenize(definition))) return sql;
    const kept = stay.map(clause => ` ${sql.slice(def[clause.from].start, def[clause.to - 1].end)}`).join('');
    return `${sql.slice(0, def[0].start)}${definition}${kept}${sql.slice(def.at(-1).end)}`;
}

/** Does an index or trigger use one of these columns of its table (names in small letters)? */
function uses({ type, sql }, columns) {
    if (!columns.size) return false;
    const tokens = tokenize(sql);
    const gone = (t) => isName(t) && columns.has(t.value.toLowerCase());
    const on = tokens.findIndex(t => isWord(t, 'ON'));
    if (type === 'index') return tokens.slice(on + 2).some(gone);
    // A trigger names other tables' columns as well: those of its own are NEW.x, OLD.x and UPDATE OF x.
    return tokens.some((t, i) => gone(t) && ((tokens[i - 1]?.value === '.' && isWord(tokens[i - 2], 'NEW', 'OLD')) || (i < on && tokens.slice(0, i).some(o => isWord(o, 'OF')))));
}

/**
 * The statements that make a table again.
 *
 * @param {string} tableName
 * @param {{ sql: string, objects: object[] }} table - As sqliteTable() has it
 * @param {{ create: string, copy: { column: string, value: string }[], gone?: string[] }} to - The new
 *   table, the columns that get a value from the old one, and those the new one does not have
 * @returns {{ statements: string[], lost: object[] }} lost: the indexes and triggers over a column that is gone
 */
export function rebuildStatements(tableName, { sql, objects }, { create, copy, gone = [] }) {
    const columns = new Set(gone.map(name => name.toLowerCase()));
    const lost = objects.filter(object => uses(object, columns));
    const again = (type) => objects.filter(object => object.type === type && !lost.includes(object)).map(object => object.sql);
    const counts = tokenize(sql).some(t => isWord(t, 'AUTOINCREMENT')) && tokenize(create).some(t => isWord(t, 'AUTOINCREMENT'));
    return {
        lost,
        statements: [
            // Their names are free again before the new ones are made; and no trigger sees the copy.
            ...objects.map(({ type, name }) => `DROP ${type.toUpperCase()} IF EXISTS "${name.replace(/"/g, '""')}"`),
            // As SQLite renamed tables before 3.25: what names this table goes on naming it.
            'PRAGMA legacy_alter_table = ON',
            `ALTER TABLE "${tableName}" RENAME TO "${TEMP}"`,
            'PRAGMA legacy_alter_table = OFF',
            create,
            ...(copy.length ? [`INSERT INTO "${tableName}" (${copy.map(c => `[${c.column}]`).join(',')}) SELECT ${copy.map(c => c.value).join(',')} FROM "${TEMP}"`] : []),
            ...again('index'),
            // The number of a deleted row is not given out again.
            ...(counts ? [`DELETE FROM sqlite_sequence WHERE name = ${literal(tableName)}`, `UPDATE sqlite_sequence SET name = ${literal(tableName)} WHERE name = ${literal(TEMP)}`] : []),
            `DROP TABLE "${TEMP}"`,
            ...again('trigger'),
        ],
    };
}

/**
 * Run them, all or none. Foreign keys are off meanwhile: with the old table SQLite would delete
 * the rows that point at it. Inside a transaction it does not let go of them, so then a table that
 * others point at is refused.
 */
export function runRebuild(db, tableName, statements, execute) {
    const keysOn = db.pragma('foreign_keys', { simple: true }) === 1;
    const legacy = db.pragma('legacy_alter_table', { simple: true }) === 1;
    if (keysOn) execute('PRAGMA foreign_keys = OFF');
    try {
        if (db.pragma('foreign_keys', { simple: true }) === 1) {
            const child = db.prepare(`SELECT m.name FROM sqlite_schema m, pragma_foreign_key_list(m.name) k
                WHERE m.type = 'table' AND lower(k."table") = lower(?) AND lower(m.name) <> lower(?) LIMIT 1`).get(tableName, tableName);
            if (child) throw new Error(`masterrecord: SQLite has to make the table '${tableName}' again, which would delete the rows of '${child.name}' that point at it. Run PRAGMA foreign_keys = OFF before the transaction starts, or do this outside it.`);
        }
        db.transaction(() => { for (const statement of statements) execute(statement); })();
    } finally {
        db.pragma(`legacy_alter_table = ${legacy ? 'ON' : 'OFF'}`);
        if (keysOn) execute('PRAGMA foreign_keys = ON');
    }
}

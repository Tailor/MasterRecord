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

const isColumn = (def, column) => !isTableClause(def) && def[0].value.toLowerCase() === column.toLowerCase();
/** Is this a UNIQUE of the table over the column? */
const isUniqueOver = (def, column) => isTableClause(def) && clausesOf([null, ...def]).some(clause => clause.kind === 'UNIQUE')
    && def.slice(def.findIndex(t => isWord(t, 'UNIQUE'))).some(t => isName(t) && t.value.toLowerCase() === column.toLowerCase());

/** Is a column UNIQUE in the text of its table, alone or with others? Not what a CREATE UNIQUE INDEX says. */
export function isUniqueIn(sql, column) {
    return tableDefinitions(sql).some(def => isUniqueOver(def, column) || (isColumn(def, column) && clausesOf(def).some(clause => clause.kind === 'UNIQUE')));
}

/** The text of a table without a column, and without the UNIQUE clauses of the table that name it. */
export function withoutColumn(sql, column) {
    const definitions = tableDefinitions(sql);
    const at = definitions.findIndex(def => isColumn(def, column) || isUniqueOver(def, column));
    if (at < 0) return sql;
    // With the comma after it, or before it when it is the last one.
    const [from, to] = at + 1 < definitions.length ? [definitions[at][0].start, definitions[at + 1][0].start] : [definitions[at - 1]?.at(-1).end ?? definitions[at][0].start, definitions[at].at(-1).end];
    return withoutColumn(sql.slice(0, from) + sql.slice(to), column);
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
 * @param {{ create: string, copy: { column: string, value: string }[], gone?: string[], key?: object }} to - The new
 *   table, the columns that get a value from the old one, those the new one does not have, and a foreign key that is new
 * @returns {{ statements: string[], lost: object[] }} lost: the indexes and triggers over a column that is gone
 */
export function rebuildStatements(tableName, { sql, objects }, { create, copy, gone = [], key }) {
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
            // SQLite says nothing of a row that breaks a new foreign key.
            ...(key ? ['CREATE TEMP TABLE _temp_keys (missing INTEGER CONSTRAINT "every row has its parent" CHECK (missing = 0))',
                `INSERT INTO _temp_keys SELECT COUNT(*) FROM "${tableName}" c WHERE c."${key.column}" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "${key.refTable}" p WHERE p."${key.refColumn}" = c."${key.column}")`,
                'DROP TABLE _temp_keys'] : []),
            ...again('index'),
            // The number of a deleted row is not given out again.
            ...(counts ? [`DELETE FROM sqlite_sequence WHERE name = ${literal(tableName)}`, `UPDATE sqlite_sequence SET name = ${literal(tableName)} WHERE name = ${literal(TEMP)}`] : []),
            `DROP TABLE "${TEMP}"`,
            ...again('trigger'),
        ],
    };
}

/**
 * The same for a script. The sqlite3 shell goes on after an error, up to the statement that drops the old
 * table. So a row that the new table refuses takes all of it back, and so does one that is missing in it.
 */
export function scriptStatements(tableName, statements) {
    const all = statements.map(statement => statement.replace(/^INSERT INTO /, 'INSERT OR ROLLBACK INTO '));
    const drop = all.indexOf(`DROP TABLE "${TEMP}"`);
    all.splice(drop, 0,
        'CREATE TEMP TABLE _temp_rows (missing INTEGER CONSTRAINT "every row is copied" CHECK (missing = 0))',
        `INSERT OR ROLLBACK INTO _temp_rows SELECT (SELECT COUNT(*) FROM "${TEMP}") - (SELECT COUNT(*) FROM "${tableName}")`,
        'DROP TABLE _temp_rows');
    return [`SAVEPOINT ${TEMP}`, ...all, `RELEASE ${TEMP}`];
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

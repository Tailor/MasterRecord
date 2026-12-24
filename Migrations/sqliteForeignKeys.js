/**
 * The foreign keys in the text of a SQLite table, and taking them out.
 *
 * SQLite refuses to drop a column that a `FOREIGN KEY (…)` of its table names. A
 * `REFERENCES …` in the definition of the column goes along with it, so only the
 * former is meant here. SQLite 3.53 and newer drop one by its name; without a name,
 * or with an older SQLite, the table's text is edited as in dropNotNull.js. No row
 * is copied either way.
 */
import { tableDefinitions, sqliteCreateText, sqliteDropsConstraints, sqliteEditTable } from './dropNotNull.js';

const isWord = (t, word) => !!t && t.kind === 'word' && t.value.toUpperCase() === word;
const isPunct = (t, value) => !!t && t.kind === 'punct' && t.value === value;

/** The table-level foreign keys of a CREATE TABLE text: { name (or null), columns, start, end }. */
export function foreignKeysOf(sql) {
    const keys = [];
    for (const def of tableDefinitions(sql)) {
        const at = isWord(def[0], 'CONSTRAINT') && !def[0].quoted ? 2 : 0;
        if (!isWord(def[at], 'FOREIGN') || !isWord(def[at + 1], 'KEY') || !isPunct(def[at + 2], '(')) continue;
        const columns = def.slice(at + 3, def.findIndex((t, i) => i > at + 2 && isPunct(t, ')'))).filter(t => t.kind !== 'punct').map(t => t.value);
        keys.push({ name: at ? def[1].value : null, columns, start: def[0].start, end: def.at(-1).end });
    }
    return keys;
}

/** Those of a table in the database; none when its text cannot be read. SQLite says what it thinks of the column then. */
export function sqliteForeignKeys(db, tableName) {
    if (!db || typeof db.prepare !== 'function') return [];
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    try { return row && row.sql ? foreignKeysOf(row.sql) : []; } catch { return []; }
}

/** Take these keys, as sqliteForeignKeys() has them, out of a table. */
export function sqliteDropForeignKeys(db, tableName, keys) {
    if (keys.every(key => key.name) && sqliteDropsConstraints(db)) {
        db.transaction(() => { for (const key of keys) db.prepare(`ALTER TABLE "${tableName}" DROP CONSTRAINT "${key.name}"`).run(); })();
        return;
    }
    const columns = () => JSON.stringify(db.prepare(`PRAGMA table_xinfo("${tableName}")`).all());
    const left = () => db.prepare(`PRAGMA foreign_key_list("${tableName}")`).all().map(k => JSON.stringify([k.from, k.table, k.to, k.on_update, k.on_delete])).sort();
    const original = sqliteCreateText(db, tableName, 'dropColumn');
    const before = columns();
    const gone = keys.flatMap(key => key.columns.map(c => c.toLowerCase()));
    const expected = left().filter(k => !gone.includes(JSON.parse(k)[0].toLowerCase()));
    let edited = original;
    // From the end, so that the offsets before stay right; the comma before each goes with it.
    for (const { start, end } of [...foreignKeysOf(original)].reverse().filter(k => keys.some(key => key.start === k.start))) {
        edited = edited.slice(0, start).replace(/,\s*$/, '') + edited.slice(end);
    }
    sqliteEditTable(db, tableName, original, edited, () => {
        if (columns() !== before) throw new Error('the columns changed');
        if (JSON.stringify(left().filter(k => !gone.includes(JSON.parse(k)[0].toLowerCase()))) !== JSON.stringify(expected)) throw new Error('another foreign key changed');
        if (foreignKeysOf(sqliteCreateText(db, tableName, 'dropColumn')).some(key => key.columns.some(c => gone.includes(c.toLowerCase())))) throw new Error('the foreign key is still there');
    }, 'dropColumn');
}

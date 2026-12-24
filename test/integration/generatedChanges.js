/**
 * A project with one table whose class changes: what the migrations that add-migration writes for it
 * make of the database, forward, back, as a script and in a new database.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { project, statementsOf } from './migrationProject.js';

export const item = (fields, indexes = []) => ({
    GhItem: `class GhItem {
    static compositeIndexes = ${JSON.stringify(indexes)};
    id(db){db.integer().primary().auto();} title(db){db.string(40).nullable();} n(db){db.integer().nullable();}
    ${fields}
}`,
    GhNote: `class GhNote { id(db){db.integer().primary().auto();} Item(db){db.belongsTo('GhItem','item_id');} }`,
});
const TABLES = ['GhNote', 'GhItem', '_masterrecord_migrations'];

const family = (type) => (/int/i.test(type) ? 'integer' : /char|text/i.test(type) ? 'text' : type);

/** A project with one table, and what a test asks of its database. */
export async function start(t, eng, models) {
    const p = await project(t, eng, ['GhNote', 'GhItem'], models);
    const { db } = p, q = eng.quote;
    const columns = () => db._SQLEngine.getTableInfo('GhItem');
    Object.assign(p, {
        types: async () => Object.fromEntries((await columns()).map(c => [c.name, family(c.type || c.data_type)])),
        /** The indexes over these columns, whatever they are called, and those with a name of ours. */
        uniques: async (...names) => (await db.database.listIndexes('GhItem')).filter(i => i.unique && String(i.columns) === String(names)).length,
        named: async () => (await db.database.listIndexes('GhItem')).map(i => `${i.name}(${i.columns})${i.unique ? ' unique' : ''}`).filter(i => /^(idx|ux)_/.test(i)).sort(),
        checks: async () => (eng.name === 'sqlite' ? ((await db.query("SELECT sql FROM sqlite_schema WHERE name = 'GhItem'"))[0].sql.match(/\bCHECK\b/g) || []).length
            : Number((await db.query(eng.name === 'mysql'
                ? "SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'GhItem' AND CONSTRAINT_TYPE = 'CHECK'"
                : "SELECT COUNT(*) AS n FROM pg_constraint WHERE contype = 'c' AND conrelid = '\"GhItem\"'::regclass"))[0].n)),
        /** How long a text may be; SQLite has no lengths. */
        length: async (column) => {
            const [row] = await db.query(`SELECT CHARACTER_MAXIMUM_LENGTH AS n FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'GhItem' AND COLUMN_NAME = '${column}' AND TABLE_SCHEMA = ${eng.name === 'mysql' ? 'DATABASE()' : 'CURRENT_SCHEMA()'}`);
            return Number(row.n);
        },
        insert: (row) => db.execute(`INSERT INTO ${q('GhItem')} (${Object.keys(row).map(q)}) VALUES (${Object.values(row).map(v => (typeof v === 'string' ? `'${v}'` : v))})`),
        rows: () => db.query(`SELECT * FROM ${q('GhItem')} ORDER BY ${q('id')}`),
        remove: (title) => db.execute(`DELETE FROM ${q('GhItem')} WHERE ${q('title')} = '${title}'`),
        empty: async () => { for (const table of TABLES) await db.execute(`DROP TABLE IF EXISTS ${q(table)}`); },
        /** One migration for each of these models. */
        async migrations(...steps) {
            await p.run(['enable-migrations', 'rowContext']);
            for (const [at, model] of steps.entries()) { p.write(model); await p.run(['add-migration', `M${at + 1}`, 'rowContext']); }
        },
        async script(name) {
            const file = path.join(p.dir, name);
            await p.run(['script', 'rowContext', '-o', file]);
            try { for (const statement of statementsOf(eng, file)) await db.execute(statement); }
            catch (error) {
                // psql closes its connection after an error, and what the script had begun is undone.
                if (eng.name === 'postgres') await db.execute('ROLLBACK');
                throw error;
            }
        },
        /** Change the source of one migration. */
        edit(at, change) {
            const file = path.join(p.folder, p.files()[at]);
            const source = fs.readFileSync(file, 'utf8'), changed = change(source);
            assert.notEqual(changed, source, 'the migration is as this test expects it');
            fs.writeFileSync(file, changed);
        },
    });
    return p;
}

/**
 * One change of the class. `before` and `after`: the models. `was` and `is`: what holds in the database with
 * each of them. `takes` and `refuses` are rows; `gives` is what a new row reads that says nothing of it; `has`
 * is what the row { title: 'old', n: 5 } reads; `once` is a value that a second row may not have, `twice` one
 * that it may.
 */
export async function change(t, eng, { before, after, was, is }) {
    const q = eng.quote;
    const p = await start(t, eng, before);
    async function look(want, when) {
        const rows = await p.rows();
        assert.deepEqual(rows.map(r => [r.title, r.n]), [['old', 5]], `${when}: the rows`);
        await p.db.execute(`INSERT INTO ${q('GhNote')} (${q('item_id')}) VALUES (1)`);
        const types = await p.types();
        for (const [column, type] of Object.entries(want.types || {})) assert.equal(types[column], type, `${when}: the type of ${column}`);
        for (const [column, value] of Object.entries(want.has || {})) assert.equal(typeof value === 'number' ? Number(rows[0][column]) : rows[0][column], value, `${when}: ${column}`);
        for (const [column, count] of Object.entries(want.uniques || {})) assert.equal(await p.uniques(column), count, `${when}: unique indexes of ${column}`);
        if (eng.name !== 'sqlite') for (const [column, length] of Object.entries(want.lengths || {})) assert.equal(await p.length(column), length, `${when}: the length of ${column}`);
        if (want.columns) assert.deepEqual(await p.columns('GhItem'), want.columns, `${when}: the columns`);
        if (want.checks !== undefined) assert.equal(await p.checks(), want.checks, `${when}: the rules`);
        if (want.indexes) assert.deepEqual(await p.named(), want.indexes, `${when}: the indexes`);
        if (want.gives) {
            await p.insert({ title: 'new' });
            const row = (await p.rows()).at(-1);
            for (const [column, value] of Object.entries(want.gives)) assert.equal(typeof value === 'number' ? Number(row[column]) : row[column], value, `${when}: a new row has ${column}`);
            await p.remove('new');
        }
        if (want.twice) { for (let i = 0; i < 2; i++) await p.insert({ title: 'new', ...want.twice }); await p.remove('new'); }
        if (want.once) {
            await p.insert({ title: 'new', ...want.once });
            await assert.rejects(p.insert({ title: 'again', ...want.once }), /unique|duplicate/i, `${when}: ${JSON.stringify(want.once)} is refused the second time`);
            await p.remove('new');
        }
        for (const row of want.takes || []) { await p.insert({ title: 'new', ...row }); await p.remove('new'); }
        for (const row of want.refuses || []) await assert.rejects(p.insert({ title: 'new', ...row }), /check|unique|duplicate|foreign key/i, `${when}: ${JSON.stringify(row)} is refused`);
    }
    await p.migrations(before);
    await p.run(['update-database', 'rowContext']);
    await p.insert({ title: 'old', n: 5 });
    await look(was, 'the first migration');

    p.write(after);
    await p.run(['add-migration', 'Two', 'rowContext']);
    await p.script('two.sql');
    await look(is, 'the script');
    await p.run(['update-database-down', 'rowContext']);
    await look(was, 'down()');
    await p.run(['update-database', 'rowContext']);
    await look(is, 'up()');
    assert.match(await p.run(['add-migration', 'Three', 'rowContext']), /No changes detected/);

    await p.empty();
    await p.run(['update-database', 'rowContext']);
    await p.insert({ title: 'old', n: 5 });
    await look(is, 'a new database');
    await p.empty();
    await p.script('all.sql');
    await p.insert({ title: 'old', n: 5 });
    await look(is, 'the script for a new database');
}

/** A new database by the script and by the command; then back to the first migration, and forward. */
export async function anew(p, want, more = async () => []) {
    const state = async () => [await p.columns('GhItem'), await p.named(), ...await more()];
    await p.script('all.sql');
    assert.deepEqual(await state(), want, 'the script');
    await p.empty();
    await p.run(['update-database', 'rowContext']);
    assert.deepEqual(await state(), want, 'a new database');
    for (let at = p.files().length; at > 1; at--) await p.run(['update-database-down', 'rowContext']);
    await p.run(['update-database', 'rowContext']);
    assert.deepEqual(await state(), want, 'down and up again');
}

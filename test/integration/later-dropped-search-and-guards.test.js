/**
 * A full-text index or a guard over a column that a later migration drops or renames.
 *
 * In a new database createTable() makes a table as its class is today, so such a column is not there when
 * the index or the guard comes. Until 1.60.2 that stopped a new database: PostgreSQL and MySQL for the
 * index, MySQL for the guard. On the others it came, and refused every row until a migration took it away.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import { runner, runScript } from './migrationRunner.js';

class SgDoc {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(40).nullable(); }
    label(db) { db.string(40).nullable(); }
}
const TABLES = ['SgDoc_fts', 'SgDoc', 'SgStop', '_masterrecord_migrations'];
const id = { name: 'id', type: 'integer', primary: true, auto: true, nullable: false };
const columns = (names) => Object.fromEntries(names.map(name => [name, { name, type: 'string', typeSize: 40, nullable: true }]));
const FIND = { tableName: 'SgDoc', config: 'english' };
const guard = (refuseWhen, more = {}) => ({ tableName: 'SgDoc', name: 'sg_guard', on: ['insert'], refuseWhen, message: 'refused by sg_guard', ...more });

/**
 * `old` and `today`: the columns of the class when the first migration was made, and now. `steps`: the up() of the
 * migrations after that. `finds`: words that a search in `title` or `label` finds; `refuses`: rows that the guard refuses.
 */
const CASES = {
    'a search in two columns, and one goes': { old: ['title', 'label', 'nick'], finds: ['word', 'mark'], steps: [
        async function up() { await this.createFullTextIndex({ ...FIND, columns: ['title', 'nick', 'label'] }); await this.rebuildFullTextIndex({ ...FIND, columns: ['title', 'nick', 'label'] }); },
        async function up() { await this.dropFullTextIndex(FIND); await this.createFullTextIndex({ ...FIND, columns: ['title', 'label'] }); await this.rebuildFullTextIndex({ ...FIND, columns: ['title', 'label'] }); await this.dropColumn({ tableName: 'SgDoc', name: 'nick' }); },
    ] },
    'a search in a column that goes': { old: ['title', 'label', 'nick'], finds: [], steps: [
        async function up() { await this.createFullTextIndex({ ...FIND, columns: ['nick'] }); await this.rebuildFullTextIndex({ ...FIND, columns: ['nick'] }); },
        async function up() { await this.context.execute(`INSERT INTO ${this.context.isMySQL ? '`SgDoc`' : '"SgDoc"'} (title, label) VALUES ('word one', 'mark one')`); },
        async function up() { await this.dropFullTextIndex(FIND); await this.dropColumn({ tableName: 'SgDoc', name: 'nick' }); },
    ] },
    'a search in a column that gets another name': { old: ['title', 'nick'], finds: ['word', 'mark'], steps: [
        async function up() { await this.createFullTextIndex({ ...FIND, columns: ['title', 'nick'] }); await this.rebuildFullTextIndex({ ...FIND, columns: ['title', 'nick'] }); },
        async function up() { await this.dropFullTextIndex(FIND); await this.renameColumn({ tableName: 'SgDoc', name: 'nick', newName: 'label' }); await this.createFullTextIndex({ ...FIND, columns: ['title', 'label'] }); await this.rebuildFullTextIndex({ ...FIND, columns: ['title', 'label'] }); },
    ] },
    'a guard over a column that goes': { old: ['title', 'label', 'nick'], takes: [{ title: 'no' }], steps: [
        async function up() { await this.createGuard(guard({ any: [{ column: 'title', equals: 'never' }, { not: { column: 'nick', isNull: true } }] })); },
        async function up() { await this.context.execute(`INSERT INTO ${this.context.isMySQL ? '`SgDoc`' : '"SgDoc"'} (title, label) VALUES ('word one', 'mark one')`); },
        async function up() { await this.dropGuard(guard(true)); await this.dropColumn({ tableName: 'SgDoc', name: 'nick' }); },
    ] },
    'a guard that changes before its column goes': { old: ['title', 'label', 'nick'], takes: [{ title: 'yes' }], refuses: [{ title: 'no' }], steps: [
        async function up() { await this.createGuard(guard({ column: 'label', equals: 'yes' })); },
        async function up() { await this.createGuard(guard({ all: [{ column: 'nick', equals: 'no' }] })); },
        async function up() { await this.context.execute(`INSERT INTO ${this.context.isMySQL ? '`SgDoc`' : '"SgDoc"'} (title, label) VALUES ('word one', 'yes')`); },
        async function up() { await this.createGuard(guard({ column: 'title', equals: 'no' })); await this.dropColumn({ tableName: 'SgDoc', name: 'nick' }); },
    ] },
    'a guard that looks in another table, and columns of both get another name': { old: ['title', 'nick'], stop: ['word'], takes: [{ label: 'yes' }], refuses: [{ label: 'stop' }], steps: [
        async function up() { await this.createGuard(guard({ exists: { tableName: 'SgStop', match: { word: 'nick' } } })); },
        async function up() {
            await this.dropGuard(guard(true));
            await this.renameColumn({ tableName: 'SgDoc', name: 'nick', newName: 'label' });
            await this.renameColumn({ tableName: 'SgStop', name: 'word', newName: 'term' });
            await this.createGuard(guard({ exists: { tableName: 'SgStop', match: { term: 'label' } } }));
        },
    ] },
    'a guard that looks in a column of another table that goes': { old: ['title', 'label'], stop: ['term', 'word'], takes: [{ label: 'stop' }], steps: [
        async function up() { await this.createGuard(guard({ notExists: { tableName: 'SgStop', match: { word: 'title' } } })); },
        async function up() { await this.dropGuard(guard(true)); await this.dropColumn({ tableName: 'SgStop', name: 'word' }); },
    ] },
};

for (const eng of engines('later-dropped')) {
    const q = eng.quote;
    const open = async (t) => {
        const config = eng.target();
        class SgContext extends context { constructor() { super(); this.env(config); this.dbset(SgDoc); } }
        const db = new SgContext();
        await db._ensureReady();
        const drop = async () => {
            for (const name of TABLES) await db.execute(`DROP TABLE IF EXISTS ${q(name)}`);
            if (eng.name === 'postgres') for (const name of ['sg_guard', 'sgdoc_tsv_update']) await db.execute(`DROP FUNCTION IF EXISTS "${name}"() CASCADE`);
        };
        await drop();
        t.after(drop);
        const insert = (row) => db.execute(`INSERT INTO ${q('SgDoc')} (${Object.keys(row).map(q)}) VALUES (${Object.values(row).map(v => `'${v}'`)})`);
        return { db, drop, insert };
    };
    const first = (names, stop) => async function up() {
        await this.createTable({ __name: 'SgDoc', id, ...columns(names) });
        await this.createTable({ __name: 'SgStop', id, ...columns(stop) });
    };

    for (const [name, { old, stop = ['term'], steps, finds, takes = [], refuses = [] }] of Object.entries(CASES)) test(`[${eng.name}] ${name}`, eng.opts, async (t) => {
        const { db, drop, insert } = await open(t);
        const before = () => runner(db, [first(old, stop), ...steps]), today = () => runner(db, [first(['title', 'label'], ['term']), ...steps]);
        const look = async (when) => {
            assert.deepEqual((await db._SQLEngine.getTableInfo('SgDoc')).map(c => c.name).filter(c => c !== '__tsv').sort(), ['id', 'label', 'title'], when);
            await db.execute(`DELETE FROM ${q('SgDoc')}`);
            await insert({ title: 'word', label: 'mark' });
            if (finds) for (const word of ['word', 'mark']) {
                const found = await db.SgDoc.search({ in: ['title', 'label'], query: word }).toList().then(rows => rows.length, () => 0);
                assert.equal(found, finds.includes(word) ? 1 : 0, `${when}: a search for ${word}`);
            }
            await db.execute(`DELETE FROM ${q('SgStop')}`);
            await db.execute(`INSERT INTO ${q('SgStop')} (${q('term')}) VALUES ('stop')`);
            for (const row of takes) await insert(row);
            for (const row of refuses) await assert.rejects(insert(row), /refused by sg_guard/, `${when}: ${JSON.stringify(row)}`);
        };
        const filled = async () => { await drop(); await before().migrate('Step1'); await insert({ title: 'old one' }); };

        await filled();
        await before().migrate();
        await look('a database with rows');
        await filled();
        await runScript(db, (await before().generateScript(null, null, { appliedMigrations: await db.database.getAppliedMigrations() })).sql);
        await look('the script for a database with rows');
        await drop();
        await today().migrate();
        await look('a new database');
        await drop();
        await runScript(db, (await today().generateScript()).sql);
        await look('the script for a new database');
    });

    if (eng.name === 'mysql') test(`[${eng.name}] MySQL takes a dropped column out of a full-text index, and a new database has it so too`, eng.opts, async (t) => {
        const { db, drop } = await open(t);
        const steps = [
            async function up() { await this.createFullTextIndex({ ...FIND, columns: ['title', 'nick'] }); },
            async function up() { await this.dropColumn({ tableName: 'SgDoc', name: 'nick' }); },
        ];
        const indexes = async () => (await db.database.listIndexes('SgDoc')).map(i => `${i.name}(${i.columns})`);
        await runner(db, [first(['title', 'label', 'nick'], ['term']), ...steps]).migrate();
        const filled = await indexes();
        await drop();
        await runner(db, [first(['title', 'label'], ['term']), ...steps]).migrate();
        assert.deepEqual([filled, await indexes()], [['idx_sgdoc_fts(title)'], ['idx_sgdoc_fts(title)']]);
    });

    test(`[${eng.name}] a later change of only the type keeps what an earlier one said, in a new database too`, eng.opts, async (t) => {
        const { db, insert } = await open(t);
        await runner(db, [first(['title', 'label'], ['term']),
            async function up() { await this.alterColumn({ tableName: 'SgDoc', name: 'title', type: 'string', typeSize: 40, nullable: true, default: 'x' }); },
            async function up() { await this.alterColumn({ tableName: 'SgDoc', name: 'title', type: 'string', typeSize: 60 }); },
        ]).migrate();
        await insert({ label: 'a' });
        assert.deepEqual((await db.query(`SELECT title FROM ${q('SgDoc')}`)).map(r => r.title), ['x']);
    });

    if (eng.name === 'postgres') test(`[${eng.name}] alterColumn() takes the default away, but not the number of a key`, eng.opts, async (t) => {
        const { db, insert } = await open(t);
        await runner(db, [first(['title', 'label'], ['term']),
            async function up() { await this.alterColumn({ tableName: 'SgDoc', name: 'title', type: 'string', typeSize: 40, nullable: true, default: 'x' }); },
            // Only a name and a type: all else stays.
            async function up() { await this.alterColumn({ tableName: 'SgDoc', name: 'title', type: 'text' }); await this.alterColumn({ tableName: 'SgDoc', ...id }); },
        ]).migrate();
        for (const label of ['a', 'b']) await insert({ label });
        assert.deepEqual((await db.query('SELECT id, title FROM "SgDoc" ORDER BY id')).map(r => [r.id, r.title]), [[1, 'x'], [2, 'x']]);
    });
}

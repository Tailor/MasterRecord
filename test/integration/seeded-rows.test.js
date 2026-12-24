/**
 * What seed() and bulkSeed() write is what was given, and the next row of the app finds its place.
 *
 * Until 1.61.0
 *   - rows with ids of their own left the sequence of PostgreSQL behind: the next row got an id that was there;
 *   - an object or a list for a json() column was written as '[object Object]';
 *   - on MySQL a backslash was lost, also in a default.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import { runner, runScript } from './migrationRunner.js';

const id = { name: 'id', type: 'integer', primary: true, auto: true, nullable: false };
const PATH = "C:\\temp\\new it's";
const ROWS = [{ id: 1, name: PATH, meta: { a: "it's", b: [1, 'c\\d'] } }, { id: 5, name: 'two\nlines \\', meta: [1, 2] }];
const table = async function up() {
    await this.createTable({ __name: 'SrItem', id, name: { name: 'name', type: 'string', nullable: true, default: PATH }, meta: { name: 'meta', type: 'json', nullable: true } });
};

for (const eng of engines('seeded-rows')) {
    const T = eng.quote('SrItem');
    const open = async (t) => {
        const config = eng.target();
        class SrContext extends context { constructor() { super(); this.env(config); } }
        const db = new SrContext();
        await db._ensureReady();
        const drop = async () => { for (const name of ['SrItem', '_masterrecord_migrations']) await db.execute(`DROP TABLE IF EXISTS ${eng.quote(name)}`); };
        await drop();
        t.after(drop);
        return { db, drop };
    };

    test(`[${eng.name}] seeded rows are what was given, and the next one has an id of its own`, eng.opts, async (t) => {
        const { db, drop } = await open(t);
        for (const call of ['seed', 'bulkSeed']) for (const how of ['the command', 'the script']) {
            const ups = [table, async function up() { await this[call]('SrItem', ROWS); }, async function up() { await this.alterColumn({ tableName: 'SrItem', name: 'name', type: 'string', typeSize: 200, nullable: true, default: `${PATH}!` }); }];
            await drop();
            if (how === 'the command') await runner(db, ups).migrate();
            else await runScript(db, (await runner(db, ups).generateScript(null, null, { appliedMigrations: [] })).sql);
            for (let i = 0; i < 2; i++) await db.execute(`INSERT INTO ${T} (meta) VALUES (NULL)`);
            const rows = await db.query(`SELECT * FROM ${T} ORDER BY id`);
            const json = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
            assert.deepEqual(rows.map(r => [Number(r.id), r.name, json(r.meta)]), [...ROWS.map(r => Object.values(r)), [6, `${PATH}!`, null], [7, `${PATH}!`, null]], `${call}, ${how}`);
        }
    });
}

for (const eng of engines('seeded-rows-pg').filter(e => e.name === 'postgres')) test('[postgres] a row with an id of its own does not move the counter back', eng.opts, async () => {
    class SrRow { id(db) { db.integer().primary().auto(); } name(db) { db.string(20); } }
    const { db } = await eng.open([SrRow]);
    const row = (values) => Object.assign(db.SrRow.new(), values);
    const other = await db._SQLEngine.pool.connect();
    try {
        await other.query('BEGIN');
        for (let i = 0; i < 3; i++) await other.query(`INSERT INTO "SrRow" (name) VALUES ('open')`);   // 1 to 3, not to be seen yet
        row({ id: 100, name: 'given' });
        await db.saveChanges();
        await db.execute('DELETE FROM "SrRow" WHERE id = 100');
        row({ id: 50, name: 'given' });
        await db.saveChanges();
        await other.query('COMMIT');
    } finally { other.release(); }
    row({ name: 'next' });
    await db.saveChanges();
    assert.deepEqual((await db.query('SELECT id FROM "SrRow" ORDER BY id')).map(r => r.id), [1, 2, 3, 50, 101]);
});

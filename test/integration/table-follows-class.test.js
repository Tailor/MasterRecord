/**
 * createTable() of a table that is there already, and syncTable(): the table follows the class.
 *
 * Until 1.61.0
 *   - on MySQL a defaultSql() was taken away, a computed column became a plain one, and a number as default was set each time;
 *   - on SQLite a new column had no type and no default;
 *   - on PostgreSQL another default was not set;
 *   - a new relation had no foreign key and no index.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';
import schema from '../../Migrations/schema.js';

class SyBook { id(db) { db.integer().primary().auto(); } }
const item = (fields) => { class SyItem { id(db) { db.integer().primary().auto(); } } Object.assign(SyItem.prototype, fields); return SyItem; };
const n = (db) => { db.integer().nullable(); };
const at = (db) => { db.datetime().nullable().defaultSql('CURRENT_TIMESTAMP'); };
const twice = (db) => { db.integer().nullable().computed('n * 2'); };

/** The class before and after, a row that is written, and what it is then. `refused`: a row that is not taken any more. */
const CASES = {
    'a default that is an expression, and a computed value, stay': [{ n, at, twice }, { n(db) { db.integer().nullable().default(4); }, at, twice }, {}, (row) => [row.n, row.twice, Boolean(row.at)], [4, 8, true]],
    'another default': [{ n(db) { db.integer().nullable().default(4); }, s(db) { db.string(20).nullable(); }, at }, { n(db) { db.integer().nullable().default(5); }, s(db) { db.string(20).nullable().default("it's"); }, at }, {}, (row) => [row.n, row.s, Boolean(row.at)], [5, "it's", true]],
    'new columns': [{ n }, { n, s(db) { db.string(20).nullable().default('x'); }, on(db) { db.boolean().default(true).notNullable(); }, twice }, { n: 3 }, (row) => [row.s, Number(row.on), row.twice], ['x', 1, 6]],
    'a new relation': [{ n }, { n, Book(db) { db.belongsTo('SyBook', 'book_id').nullable(); } }, { n: 3 }, (row) => row.book_id, null, { book_id: 99 }],
    'a column is required': [{ s(db) { db.string(20).nullable(); }, n }, { s(db) { db.string(20).default('y').notNullable(); }, n }, { n: 3 }, (row) => row.s, 'y', { s: null }],
    'a column may be empty': [{ s(db) { db.string(20).notNullable(); }, n }, { s(db) { db.string(20).nullable(); }, n }, { n: 3 }, (row) => row.s, null],
    'nothing is different': [{ s(db) { db.string(20).nullable().default('5'); }, on(db) { db.boolean().default(false); }, m(db) { db.decimal(10, 2).nullable().default(1.5); }, f(db) { db.text().nullable(); }, n, at, twice }, null, { n: 1 }, (row) => [row.s, Number(row.on), Number(row.m), row.twice], ['5', 0, 1.5, 2]],
};

for (const eng of engines('table-follows')) for (const [name, [before, after, row, read, is, refused]] of Object.entries(CASES)) {
    test(`[${eng.name}] ${name}`, eng.opts, async () => {
        const q = eng.quote;
        const insert = (db, values) => {
            const names = Object.keys(values);
            const literal = (value) => (value === null ? 'NULL' : value);
            return db.execute(names.length ? `INSERT INTO ${q('SyItem')} (${names.map(q)}) VALUES (${names.map((one) => literal(values[one]))})` : `INSERT INTO ${q('SyItem')} ${eng.name === 'mysql' ? '() VALUES ()' : 'DEFAULT VALUES'}`);
        };
        const old = await eng.open([SyBook, item(before)]);
        if (!refused?.s && before.s?.toString().includes('notNullable')) await insert(old.db, { s: "'was'" }); else await insert(old.db, { });
        class Now extends context { constructor() { super(); this.env(old.config); this.dbset(SyBook); this.dbset(item(after || before)); } }
        const db = new Now();
        await db._ensureReady();
        const migration = new (class extends schema {})(Now);
        const entity = db.__entities.find((one) => one.__name === 'SyItem');
        await migration.createTable(entity);
        const statements = [];
        migration.context.on('command', (command) => { if (/^\s*(ALTER|CREATE|DROP|UPDATE)\b/i.test(command.sql)) statements.push(command.sql); });
        await insert(db, row);
        assert.deepEqual(read((await db.query(`SELECT * FROM ${q('SyItem')} ORDER BY id DESC`))[0]), is);
        assert.equal((await db.query(`SELECT id FROM ${q('SyItem')}`)).length, 2, 'the row from before is still there');
        if (refused) await assert.rejects(insert(db, refused));
        await migration.syncTable(entity);
        assert.deepEqual(statements, [], 'the second time there is nothing to change');
    });
}

for (const eng of engines('table-drifted').filter(e => e.name === 'postgres')) test('[postgres] a column of another type than its class stays as it is, and the rest follows', eng.opts, async () => {
    const { db, migration } = await eng.open([item({
        n: (d) => { d.integer().nullable().default(0); }, on: (d) => { d.boolean().default(false).notNullable(); }, s: (d) => { d.string(20).nullable().default('x'); }, must: (d) => { d.string(20).notNullable(); },
    })]);
    await db.execute('DROP TABLE "SyItem"');
    await db.execute('CREATE TABLE "SyItem" (id serial PRIMARY KEY, n boolean, "on" integer, s varchar(20), must varchar(20))');
    await db.execute('INSERT INTO "SyItem" (n) VALUES (true)');
    // In a transaction, as a migration is: no statement of it may fail.
    await db.transaction(async () => { migration.context = db; await migration.syncTable(db.__entities[0]); });
    const live = Object.fromEntries((await db._SQLEngine.getTableInfo('SyItem')).map(c => [c.name, [c.data_type, c.dflt_value, c.is_nullable]]));
    assert.deepEqual([live.n, live.on, live.s, live.must], [['boolean', null, 'YES'], ['integer', null, 'YES'], ['character varying', "'x'::character varying", 'YES'], ['character varying', null, 'YES']]);
    await db.execute('UPDATE "SyItem" SET must = \'m\', "on" = 1');
    await migration.syncTable(db.__entities[0]);
    assert.deepEqual((await db._SQLEngine.getTableInfo('SyItem')).filter(c => c.is_nullable === 'NO').map(c => c.name), ['id', 'on', 'must']);
});

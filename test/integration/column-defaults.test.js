/**
 * default() and decimal() come out as they are said, on every engine and by every way to make a column.
 *
 * Until 1.61.0
 *   - boolean().default(1) was FALSE on SQLite and PostgreSQL;
 *   - an object or a list as default was '[object Object]' or an empty text;
 *   - MySQL refused a default for text(), datetime() and json();
 *   - MySQL cut the decimals of decimal() off, and no engine heard decimal(12, 2).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { context, engines } from './tables.js';

const PATH = "C:\\temp\\new it's";
class CdItem {
    id(db) { db.integer().primary().auto(); }
    one(db) { db.boolean().nullable().default(1); }
    none(db) { db.boolean().nullable().default('0'); }
    meta(db) { db.json().nullable().default({ a: "it's", b: 'c\\d' }); }
    list(db) { db.json().nullable().default([]); }
    note(db) { db.text().nullable().default(PATH); }
    on(db) { db.datetime().nullable().default('2026-01-02'); }
    key(db) { db.uuid().nullable().default('0b9c5d3e-6a7f-4c1d-8e2b-1f3a5c7d9e0b'); }
    big(db) { db.bigint().nullable().default(12); }
    price(db) { db.decimal(12, 2).nullable().default(1.25); }
    rate(db) { db.decimal().nullable().default(0.125); }
}

for (const eng of engines('column-defaults')) test(`[${eng.name}] defaults, in a new table, a new column and a changed one`, eng.opts, async () => {
    const { db, migration } = await eng.open([CdItem]);
    const T = eng.quote('CdItem');
    const entity = db.__entities.find((one) => one.__name === 'CdItem');
    const fields = Object.values(entity).filter((field) => field?.type && field.name !== 'id');
    const json = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
    const look = async (how) => {
        await db.execute(eng.name === 'mysql' ? `INSERT INTO ${T} () VALUES ()` : `INSERT INTO ${T} DEFAULT VALUES`);
        const [row] = await db.query(`SELECT * FROM ${T} ORDER BY id DESC`);
        assert.deepEqual([Number(row.one), Number(row.none), json(row.meta), json(row.list), row.note, row.on, row.key, Number(row.big), Number(row.price), Number(row.rate)],
            [1, 0, { a: "it's", b: 'c\\d' }, [], PATH, '2026-01-02', '0b9c5d3e-6a7f-4c1d-8e2b-1f3a5c7d9e0b', 12, 1.25, 0.125], how);
    };
    await look('a new table');
    for (const field of fields) { await migration.dropColumn({ tableName: 'CdItem', name: field.name }); await migration.addColumn({ ...field, tableName: 'CdItem' }); }
    await look('a new column');
    for (const { default: _default, ...field } of fields) { await migration.alterColumn({ ...field, tableName: 'CdItem' }); await migration.alterColumn({ ...field, default: _default, tableName: 'CdItem' }); }
    await look('a changed column');
    const statements = [];
    migration.context.on('command', (command) => { if (/^\s*(ALTER|CREATE|DROP)\b/i.test(command.sql)) statements.push(command.sql); });
    await migration.syncTable(entity);
    assert.deepEqual(statements, [], 'syncTable() sees that they are there');
    // A column that is required from now on: the rows without a value get the default.
    for (const field of fields.filter((one) => one.name !== 'rate')) {
        await db.execute(`UPDATE ${T} SET ${eng.quote(field.name)} = NULL`);
        await migration.alterColumn({ ...field, nullable: false, tableName: 'CdItem' });
    }
    await look('a column that is required now');
    assert.equal((await db.query(`SELECT id FROM ${T} WHERE note = ${eng.name === 'mysql' ? `'${PATH.replace(/\\/g, '\\\\').replace("'", "''")}'` : `'${PATH.replace("'", "''")}'`}`)).length, 4, 'and so have the rows from before');
    if (eng.name === 'sqlite') return;
    await db.execute(`INSERT INTO ${T} (price, rate) VALUES (3.456, 3.456)`);
    const [row] = await db.query(`SELECT price, rate FROM ${T} ORDER BY id DESC`);
    assert.deepEqual([row.price, Number(row.rate)], ['3.46', 3.456]);
});

test('decimal() takes a precision and a scale that the servers know', () => {
    const type = (...size) => { class CdSize { id(db) { db.integer().primary(); } n(db) { db.decimal(...size); } } return new (class extends context { constructor() { super(); this.dbset(CdSize); } })().__entities[0].n.typeSize; };
    assert.deepEqual([type(), type(12, 2), type(8)], [undefined, '12,2', '8,0']);
    for (const size of [[0], [66], [10, 11], [40, 31], ['10; DROP', 2], [10, -1]]) assert.throws(() => type(...size), /decimal\(precision, scale\)/);
});

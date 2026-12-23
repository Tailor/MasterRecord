/** A column may have the name of an SQL word, on every engine. Until 1.56.0 SQLite took most of them as SQL. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class RwOwner {
    id(db) { db.integer().primary().auto(); }
    group(db) { db.string(); }
}
class RwThing {
    static compositeIndexes = [{ columns: ['order', 'from'], name: 'ix_rw_order_from' }];
    id(db) { db.integer().primary().auto(); }
    order(db) { db.integer().index(); }
    from(db) { db.string(40).nullable(); }
    to(db) { db.string().nullable(); }
    select(db) { db.boolean().default(true); }
    default(db) { db.string().default('x'); }
    Table(db) { db.belongsTo('RwOwner', 'table').nullable(); }
}
class RwPair {
    group(db) { db.integer().primary(); }
    index(db) { db.integer().primary(); }
    values(db) { db.string().nullable(); }
}

for (const eng of engines('reserved-column-names')) {
    test(`[${eng.name}] tables, queries and saves`, eng.opts, async () => {
        const { db } = await eng.open([RwOwner, RwThing, RwPair]);
        await db.RwOwner.insert({ group: 'g' });
        await db.RwThing.insert([{ order: 2, from: 'a', to: 'z', table: 1 }, { order: 1, from: 'b' }, { order: 1, from: 'a', select: false }]);
        await db.RwPair.insert([{ group: 1, index: 2, values: 'v' }, { group: 1, index: 3 }]);
        const ids = async (q) => (await q.toList()).map(r => r.id);
        const T = db.RwThing;
        assert.deepEqual((await T.findById(1)).toObject(), { id: 1, order: 2, from: 'a', to: 'z', select: true, default: 'x' });
        assert.equal((await T.findById(1)).table, 1);
        assert.deepEqual(await ids(T.where('t => t.order == $$', 1).orderBy('t => t.id')), [2, 3]);
        assert.deepEqual(await ids(T.orderBy('t => t.order').thenByDescending('t => t.from')), [2, 3, 1]);
        assert.deepEqual(await ids(T.orderByDescending('t => t.order').take(1)), [1]);
        assert.deepEqual(await ids(T.where("t => t.from == 'a' && t.order > 1")), [1]);
        assert.deepEqual(await ids(T.where('t => t.to == null').and('t => t.from.like($$)', 'b%')), [2]);
        assert.deepEqual(await ids(T.where('t => !t.to').orderBy('t => t.id')), [2, 3]);
        assert.deepEqual(await ids(T.where('t => t.order.any($$)', [2])), [1]);
        assert.deepEqual(await ids(T.where('t => t.order < t.id').orderBy('t => t.id')), [2, 3]);
        assert.deepEqual(await ids(T.where('t => t.select == false')), [3]);
        assert.deepEqual(await ids(T.where('t => t.table == $$', 1)), [1]);
        assert.deepEqual((await T.select('t => t.order').orderBy('t => t.id').toList()).map(r => r.order), [2, 1, 1]);
        assert.deepEqual((await T.orderBy('t => t.id').pluck('from')), ['a', 'b', 'a']);
        assert.equal(await T.count('t => t.to'), 1);
        assert.equal(Number(await T.sum('t => t.order')), 4);
        assert.deepEqual((await T.groupBy('t => t.order').aggregate({ n: 'count' }, { orderBy: [['order', 'asc']] })).map(r => [r.order, Number(r.n)]), [[1, 2], [2, 1]]);
        assert.equal((await db.RwPair.findById(1, 2)).values, 'v');
        assert.equal((await (await T.findById(1)).Table).group, 'g');
        assert.equal((await T.include('t => t.Table').where('t => t.id == $$', 1).single()).toObject().Table.group, 'g');
        const row = await T.findById(2);
        row.to = 'y'; row.order = 7;
        await db.saveChanges();
        await T.where('t => t.from == $$', 'b').executeUpdate({ default: 'changed' });
        assert.deepEqual((await T.findById(2)).toObject(), { id: 2, order: 7, from: 'b', to: 'y', select: true, default: 'changed' });
        await T.where('t => t.order == $$', 7).executeDelete();
        assert.equal(await T.count(), 2);
        await T.upsert({ id: 1, order: 9, from: 'u' }, { on: ['id'] });
        assert.equal((await T.findById(1)).order, 9);
    });

    test(`[${eng.name}] migrations: add, rename, index, seed and change`, eng.opts, async () => {
        const { db, migration } = await eng.open([RwOwner, RwThing]);
        const tableName = 'RwThing';
        await migration.addColumn({ tableName, name: 'where', type: 'string', nullable: true });
        await migration.renameColumn({ tableName, name: 'where', newName: 'having' });
        await migration.createIndex({ tableName, columnName: 'order', indexName: 'ix_rw_order' });
        await migration.createIndex({ tableName, columnName: 'from', indexName: true, where: eng.name === 'mysql' ? undefined : { column: 'from', isNull: false } });
        await migration.seed(tableName, { order: 1, from: 'seed', having: 'h' });
        await migration.bulkSeed(tableName, [{ order: 2, from: 'bulk' }, { order: 3, from: 'bulk' }]);
        await migration.dropIndex({ tableName, indexName: 'ix_rw_order' });
        assert.deepEqual((await db.query(`SELECT ${eng.quote('order')} FROM ${eng.quote(tableName)} ORDER BY id`)).map(r => r.order), [1, 2, 3]);
        const entity = db.__entities.find(e => e.__name === tableName);
        await migration.dropColumn({ tableName, name: 'to' });
        await migration.syncTable(entity);                      // adds "to" again
        if (eng.name === 'sqlite') {                            // makes the table anew and copies the rows
            entity.to.nullable = false;
            entity.to.default = 'none';
            await migration.syncTable(entity);
            assert.deepEqual((await db.RwThing.toList()).map(r => r.to), ['none', 'none', 'none']);
        }
        assert.equal((await db.RwThing.toList()).length, 3);
    });
    if (eng.name !== 'mysql') test(`[${eng.name}] a full-text index over such columns`, eng.opts, async () => {
        const { db, migration } = await eng.open([RwOwner, RwThing]);
        await migration.dropFullTextIndex({ tableName: 'RwThing', columns: ['from', 'to'] });
        await migration.createFullTextIndex({ tableName: 'RwThing', columns: ['from', 'to'] });
        await db.RwThing.insert([{ order: 1, from: 'hello', to: 'world' }, { order: 2, from: 'world' }]);
        assert.deepEqual((await db.RwThing.search({ in: ['from'], query: 'world' }).toList()).map(r => r.order), [2]);
        assert.equal((await db.RwThing.search({ in: ['from', 'to'], query: 'world' }).toList()).length, 2);
        await migration.rebuildFullTextIndex({ tableName: 'RwThing', columns: ['from', 'to'] });
        assert.equal(await db.RwThing.search({ in: ['from', 'to'], query: 'world' }).count(), 2);
        await migration.dropFullTextIndex({ tableName: 'RwThing', columns: ['from', 'to'] });
    });
}

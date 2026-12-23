/**
 * Tables whose name starts with a small letter: a tablePrefix, or a name given
 * to dbset(). Until 1.54.1 MySQL wrote the queries of such a table without the
 * table in them, so none of them ran.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class SlRow {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    level(db) { db.integer(); }
}
class SlNote {
    id(db) { db.integer().primary().auto(); }
    row_id(db) { db.integer(); }
}

for (const eng of engines('small-letter-tables')) {
    for (const [what, table, options] of [
        ['with a tablePrefix', 'app_SlRow', { before: (ctx) => { ctx.tablePrefix = 'app_'; } }],
        ['with a name of its own', 'sl_rows', { setup: (ctx) => { ctx.dbset(SlRow, 'sl_rows'); } }],
    ]) {
        test(`[${eng.name}] every kind of query on a table ${what}`, eng.opts, async () => {
            const { db } = await eng.open([SlRow, SlNote], options);
            const rows = () => db[table];
            await rows().insert([{ name: 'b', level: 1 }, { name: 'a', level: 2 }]);
            const added = rows().new();
            added.name = 'c';
            added.level = 3;
            await db.saveChanges();
            const names = async (q) => (await q.toList()).map(r => r.name);
            assert.deepEqual(await names(rows().orderBy(r => r.name)), ['a', 'b', 'c']);
            assert.deepEqual(await names(rows().where(r => r.level > 1).and(r => r.name != 'c')), ['a']);
            assert.equal(await rows().count(), 3);
            assert.equal(await rows().where(r => r.level > 1).count(), 2);
            assert.equal(await rows().where(r => r.level > 1).sum(r => r.level), 5);
            assert.equal((await rows().findById(added.id)).name, 'c');
            assert.equal(await rows().where(r => r.name == 'z').exists(), false);

            const first = await rows().orderBy(r => r.id).first();
            first.name = 'b, changed';
            await db.saveChanges();
            assert.equal(await rows().where(r => r.level == 2).executeUpdate({ name: 'a, changed' }), 1);
            await (await rows().findById(added.id)).delete();
            assert.deepEqual(await names(rows().orderBy(r => r.id)), ['b, changed', 'a, changed']);
            assert.equal(await rows().where(r => r.level == 1).executeDelete(), 1);
            assert.equal(await rows().count(), 1);

            const note = table === 'sl_rows' ? 'SlNote' : 'app_SlNote';
            await db[note].insert({ row_id: first.id + 1 });
            const joined = await db[note].join(rows(), 'n => n.row_id', 'r => r.id').pick('r => r.name').toList();
            assert.deepEqual(joined.map(r => r.name), ['a, changed']);
        });
    }
}

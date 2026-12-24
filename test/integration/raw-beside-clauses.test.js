/**
 * raw() sends its SQL as it is. A clause that would be left out is refused; it was dropped without a word, so
 * a where() after raw() answered every row, and sum() the whole table.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class RbCoin { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } n(db) { db.integer(); } }

for (const eng of engines('raw-beside')) {
    test(`[${eng.name}] a clause beside raw() is refused, not dropped`, eng.opts, async () => {
        const { db } = await eng.open([RbCoin]);
        await db.RbCoin.insert([{ name: 'a', n: 1 }, { name: 'b', n: 2 }, { name: 'c', n: 4 }]);
        const raw = () => db.RbCoin.raw(`SELECT * FROM ${eng.quote('RbCoin')} WHERE id < 3 ORDER BY id`);

        assert.equal((await raw().toList()).length, 2);
        assert.equal((await raw().single()).id, 1);
        assert.equal((await raw().first()).id, 1);
        assert.equal(await raw().exists(), true);
        assert.deepEqual(await raw().pluck('name'), ['a', 'b']);

        assert.equal(await raw().count(), 2, 'count() of raw() is the number of its rows');
        assert.equal(await db.RbCoin.raw(`SELECT id FROM ${eng.quote('RbCoin')} WHERE id = 3`).count(), 1);
        assert.equal(await db.RbCoin.raw(`SELECT COUNT(*) AS c FROM ${eng.quote('RbCoin')}`).count(), 3);

        for (const [what, ask] of Object.entries({
            where: () => raw().where((c) => c.id == 1).toList(),
            and: () => raw().and((c) => c.id == 1).toList(),
            orderBy: () => raw().orderByDescending((c) => c.id).toList(),
            take: () => raw().take(1).toList(),
            skip: () => raw().skip(1).toList(),
            last: () => raw().last(),
            'count(condition)': () => raw().count((c) => c.id == 1),
            sum: () => raw().sum('n'),
            max: () => raw().max('n'),
            groupBy: () => raw().groupBy((c) => c.name).aggregate({ c: 'count' }),
            join: () => raw().join(db.RbCoin, (a) => a.id, (b) => b.id).toList(),
            any: () => db.RbCoin.where((c) => c.id.any($$), raw().select((c) => c.id)).toList(),
        })) await assert.rejects(async () => ask(), /raw\(\)/, what);
    });

    test(`[${eng.name}] a subquery with take(), and exists() after take(0)`, eng.opts, async () => {
        const { db } = await eng.open([RbCoin]);
        await db.RbCoin.insert([{ name: 'a', n: 1 }, { name: 'b', n: 2 }, { name: 'c', n: 4 }]);
        const newest = db.RbCoin.where((c) => c.n > $$, 0).orderByDescending((c) => c.id).take(2).select((c) => c.id);
        const rows = await db.RbCoin.where((c) => c.id.any($$) && c.n < $$, newest, 4).toList();
        assert.deepEqual(rows.map((c) => c.name), ['b']);
        assert.equal(await db.RbCoin.take(0).exists(), false);
    });
}

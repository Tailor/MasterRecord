/**
 * A column of whole numbers beside a fraction or a number it cannot hold: a condition like any other, on PostgreSQL
 * too, where a bare parameter is taken for an INTEGER and refused.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class WnShop { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class WnSale { id(db) { db.integer().primary().auto(); } n(db) { db.integer(); } big(db) { db.bigint(); } WnShop(db) { db.belongsTo('WnShop').nullable(); } }

const FAR = 99999999999;
const ids = async (query) => (await query.orderBy((s) => s.id).toList()).map((s) => s.id);

for (const eng of engines('whole-numbers')) {
    test(`[${eng.name}] a fraction and a number beyond the column in a condition`, eng.opts, async () => {
        const { db } = await eng.open([WnShop, WnSale]);
        await db.WnShop.insert([{ name: 'a' }, { name: 'b' }]);
        await db.WnSale.insert([{ n: 1, big: 1, WnShop: 1 }, { n: 2, big: FAR, WnShop: 2 }, { n: 3, big: 3, WnShop: 1 }]);
        db.clearChangeTracker();

        assert.deepEqual(await ids(db.WnSale.where((s) => s.n > $$, 1.5)), [2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n == $$, 1.5)), []);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.big > $$, 0.5)), [1, 2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.id == $$, FAR)), []);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.id < $$, FAR)), [1, 2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.id < $$, 1e21)), [1, 2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.big == $$, FAR)), [2]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.id.any($$), [1, FAR])), [1]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n.any($$), [1, 1.5])), [1]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.wnshop_id == $$, FAR)), []);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n + $$ <= 2, 0.5)), [1]);
        await db.WnSale.insert({ n: 2147483647, big: 0 });
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n + s.id > $$, 2147483647)), [4], 'a sum that an integer cannot hold');
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n * 2 >= s.n + $$, 3)), [3, 4]);
        await db.WnSale.where((s) => s.id == 4).executeDelete();
        assert.equal(await db.WnSale.findById(FAR), null);
        assert.equal(await db.WnSale.findById(String(FAR)), null, 'an id from an address');
        assert.equal(await db.WnSale.where((s) => s.n >= $$, 1.5).count(), 2);
        assert.equal(await db.WnSale.where((s) => s.id > $$, FAR).executeUpdate({ n: 5 }), 0);
        const joined = await db.WnSale.where((s) => s.id < $$, FAR).join(db.WnShop, (s) => s.WnShop, (t) => t.id).where((t) => t.id < $$, 1.5).pick((s) => s.id).orderBy((s) => s.id).toList();
        assert.deepEqual(joined, [{ id: 1 }, { id: 3 }]);
    });

    test(`[${eng.name}] the same numbers written in the condition, in having and in when`, eng.opts, async () => {
        const { db } = await eng.open([WnShop, WnSale]);
        await db.WnShop.insert([{ name: 'a' }, { name: 'b' }]);
        await db.WnSale.insert([{ n: 1, big: 1, WnShop: 1 }, { n: 2, big: FAR, WnShop: 2 }, { n: 3, big: 3, WnShop: 1 }]);
        db.clearChangeTracker();

        assert.deepEqual(await ids(db.WnSale.where((s) => s.n >= 1.5)), [2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n < 3000000000)), [1, 2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.wnshop_id > 1.5)), [2]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.big < 99999999999999999999)), [1, 2, 3]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n >= $$, '1.5')), [2, 3], 'a fraction as text');

        const having = (cond) => db.WnSale.groupBy((s) => s.n).aggregate({ shop: ['max', (s) => s.WnShop] }, { having: { shop: cond } });
        assert.deepEqual(await having(['>', 1.5]), [{ n: 2, shop: 2 }]);
        assert.equal((await having(['<', 3000000000])).length, 3);
        const when = (cond) => db.WnSale.groupBy((s) => s.WnShop).aggregate({ c: ['count', (s) => s.id, { when: cond }] });
        assert.deepEqual((await when({ n: [1, 1.5, 3000000000] })).map((g) => g.c), [1, 0]);
        assert.deepEqual((await when({ WnShop: 1.5 })).map((g) => g.c), [0, 0]);
        assert.deepEqual((await when({ WnShop: 2 })).map((g) => g.c), [0, 1], 'the name of a relation stands for its key');
        assert.deepEqual((await when({ WnShop: { lessThan: 2 } })).map((g) => g.c), [2, 0]);
        assert.deepEqual((await when({ WnShop: null })).map((g) => g.c), [0, 0]);
    });

    test(`[${eng.name}] a number given as text beside a sum`, eng.opts, async () => {
        const { db } = await eng.open([WnShop, WnSale]);
        await db.WnSale.insert([{ n: 1, big: 1 }, { n: 2, big: 5 }]);
        db.clearChangeTracker();
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n + 1 >= $$, '3')), [2]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n + 1 == $$, '2')), [1]);
        assert.deepEqual(await ids(db.WnSale.where((s) => $$ >= s.big - 1, '2.5')), [1]);
        assert.deepEqual(await ids(db.WnSale.where((s) => s.n + $$ <= 2, 1)), [1]);
    });
}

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
}

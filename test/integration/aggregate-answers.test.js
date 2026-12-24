/**
 * What the aggregates give back: the smallest and largest text as it is stored, booleans as numbers or true and
 * false, whole numbers above 2^53 as they are, on all three engines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class AaItem {
    id(db) { db.integer().primary().auto(); }
    code(db) { db.string(); }
    stamp(db) { db.time(); }
    kind(db) { db.string(); }
    n(db) { db.integer(); }
    on(db) { db.boolean(); }
    big(db) { db.bigint(); }
}

async function seeded(eng) {
    const { db } = await eng.open([AaItem]);
    await db.AaItem.insert([
        { code: '007', stamp: 1789000000000, kind: 'a', n: 1, on: true, big: '9007199254740993' },
        { code: '100', stamp: 1789000000001, kind: 'a', n: 2, on: false, big: 5 },
        { code: '010', stamp: 1789000000002, kind: 'b', n: 2, on: true, big: 7 },
    ]);
    db.clearChangeTracker();
    return db;
}

for (const eng of engines('aggregates')) {
    test(`[${eng.name}] min() and max() of a text give the text, of milliseconds a number`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.equal(await db.AaItem.min('code'), '007');
        assert.equal(await db.AaItem.where((i) => i.kind == 'b').max('code'), '010');
        assert.equal(await db.AaItem.max('stamp'), 1789000000002);
        assert.deepEqual(await db.AaItem.groupBy((i) => i.kind).aggregate({ lo: ['min', 'code'], hi: ['max', 'stamp'] }), [
            { kind: 'a', lo: '007', hi: 1789000000001 },
            { kind: 'b', lo: '010', hi: 1789000000002 },
        ]);
    });

    test(`[${eng.name}] sum, avg, min and max of a boolean`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.equal(await db.AaItem.sum('on'), 2);
        assert.equal(await db.AaItem.min('on'), 0);
        assert.equal(await db.AaItem.max('on'), 1);
        assert.ok(Math.abs(await db.AaItem.avg('on') - 2 / 3) < 1e-12);
        assert.deepEqual(await db.AaItem.groupBy((i) => i.kind).aggregate({ s: ['sum', 'on'], m: ['max', 'on'] }, { having: { m: true } }), [
            { kind: 'a', s: 1, m: 1 },
            { kind: 'b', s: 1, m: 1 },
        ]);
    });

    test(`[${eng.name}] a boolean group is true or false`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.deepEqual(await db.AaItem.groupBy((i) => i.on).aggregate({ c: 'count' }), [{ on: false, c: 1 }, { on: true, c: 2 }]);
    });

    test(`[${eng.name}] an average is not cut to four digits`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.ok(Math.abs(await db.AaItem.avg('n') - 5 / 3) < 1e-12);
        const [all] = await db.AaItem.where((i) => i.id > 0).groupBy((i) => i.stamp).aggregate({ a: ['avg', 'n'] }, { having: { a: ['>', 1.5] }, orderBy: ['stamp'] });
        assert.equal(all.a, 2);
    });

    test(`[${eng.name}] count() takes a condition`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.equal(await db.AaItem.count((i) => i.n > 1), 2);
        assert.equal(await db.AaItem.count((i) => i.n == $$, 2), 2);
        assert.equal(await db.AaItem.where((i) => i.kind == 'a').count((i) => i.n == $$ || i.code == '010', 2), 1);
        assert.equal(await db.AaItem.count((i) => i.code.any($$), ['007', '010']), 2);
        assert.equal(await db.AaItem.count((i) => i.n), 3);
    });

    test(`[${eng.name}] having takes a fraction, a text and a boolean`, eng.opts, async () => {
        const db = await seeded(eng);
        const kinds = async (spec, having) => (await db.AaItem.groupBy((i) => i.kind).aggregate(spec, { having })).map((g) => g.kind);
        assert.deepEqual(await kinds({ c: 'count' }, { c: ['>', 1.5] }), ['a']);
        assert.deepEqual(await kinds({ s: ['sum', 'n'] }, { s: ['>', 2.5] }), ['a']);
        assert.deepEqual(await kinds({ s: ['sum', 'n'] }, { s: '3' }), ['a']);
        assert.deepEqual(await kinds({ lo: ['min', 'code'] }, { lo: '010' }), ['b']);
    });

    test(`[${eng.name}] a bigint above 2^53 is read as it is`, eng.opts, async () => {
        const db = await seeded(eng);
        assert.equal((await db.AaItem.findById(1)).big, '9007199254740993');
        assert.equal(Number((await db.AaItem.findById(2)).big), 5);
        assert.deepEqual((await db.AaItem.orderBy((i) => i.id).pluck('big')).map(String), ['9007199254740993', '5', '7']);
        assert.deepEqual(await db.AaItem.orderBy((i) => i.id).pick((i) => i.big).toList(), [{ big: '9007199254740993' }, { big: 5 }, { big: 7 }]);
        assert.equal(await db.AaItem.max('big'), '9007199254740993');
        const joined = await db.AaItem.join(db.AaItem, (a) => a.id, (b) => b.id).orderBy((a) => a.id).pick((a) => a.big).toList();
        assert.deepEqual(joined, [{ big: '9007199254740993' }, { big: 5 }, { big: 7 }]);
        assert.equal((await db.AaItem.where((i) => i.big == $$, '9007199254740993').toList()).length, 1);
    });
}

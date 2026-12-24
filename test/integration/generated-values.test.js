/**
 * What the database works out for a new row (computed(), defaultSql()) is on the row after the save: for one row, for
 * several in one save, for rows with a composite key and for one that a query filter hides. So is what it works out
 * for a changed one (computed()), which kept its old value until 1.61.0.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class GvItem {
    id(db) { db.integer().primary().auto(); }
    n(db) { db.integer().nullable(); }
    twice(db) { db.integer().computed('n * 2', { stored: true }); }
    word(db) { db.string().nullable().defaultSql("'given'"); }
    gone(db) { db.boolean().default(false); }
}
class GvSeat {
    row(db) { db.integer().primary(); }
    place(db) { db.integer().primary(); }
    sum(db) { db.integer().computed('row_no + place', { stored: true }); }
    row_no(db) { db.integer(); }
}

for (const eng of engines('generated-values')) {
    test(`[${eng.name}] computed columns and defaults of the database are read back`, eng.opts, async () => {
        const { db } = await eng.open([GvItem, GvSeat], { setup: (ctx) => ctx.queryFilter('GvItem', 'here', 'i => i.gone == false') });
        const rows = [1, 2, 3].map((n) => Object.assign(db.GvItem.new(), { n }));
        rows[1].word = 'mine';
        await db.saveChanges();
        assert.deepEqual(rows.map((r) => [r.twice, r.word]), [[2, 'given'], [4, 'mine'], [6, 'given']]);
        assert.equal(db.hasChanges(), false);

        const plain = [{ n: 4 }, { n: 5, gone: true }];
        db.GvItem.add(plain[0]); db.GvItem.add(plain[1]);
        await db.saveChanges();
        assert.deepEqual(plain.map((r) => [r.twice, r.word]), [[8, 'given'], [10, 'given']]);

        const hidden = Object.assign(db.GvItem.new(), { n: 6, gone: true });
        await db.saveChanges();
        assert.deepEqual([hidden.twice, hidden.word], [12, 'given']);
        assert.deepEqual((await db.bulkCreate('GvItem', [{ n: 7 }, { n: 8 }])).map((r) => r.twice), [14, 16]);

        const seats = [[1, 1], [1, 2]].map(([row, place]) => Object.assign(db.GvSeat.new(), { row, place, row_no: row }));
        await db.saveChanges();
        assert.deepEqual(seats.map((s) => s.sum), [2, 3]);
    });

    test(`[${eng.name}] computed columns of changed rows are read again`, eng.opts, async () => {
        const { db, Context } = await eng.open([GvItem, GvSeat], { setup: (ctx) => ctx.queryFilter('GvItem', 'here', 'i => i.gone == false') });
        for (const n of [1, 2, 3]) db.GvItem.new().n = n;
        await db.GvSeat.insert({ row: 1, place: 2, row_no: 1 });
        await db.saveChanges();
        const later = new Context();
        const rows = await later.GvItem.orderBy('i => i.id').toList(), seat = await later.GvSeat.first();
        rows[0].n = 10; rows[1].n = 20; rows[1].gone = true; rows[1].word = null; seat.row_no = 5;
        const reads = [];
        later.on('command', ({ sql }) => { if (/^\s*SELECT/i.test(sql)) reads.push(sql); });
        await later.saveChanges();
        assert.deepEqual([...rows.map((r) => r.twice), seat.sum], [20, 40, 6, 7]);
        assert.equal(rows[1].word, null, 'a default is for new rows');
        assert.equal(reads.length, 2, 'one query for the rows of a class');
        assert.equal(later.hasChanges(), false);

        // The row to remove is gone already: the save fails after the UPDATE and is undone.
        await new Context().GvItem.where('i => i.n == 3').executeDelete();
        rows[0].n = 100;
        later.GvItem.remove(rows[2]);
        await assert.rejects(() => later.saveChanges(), /concurren|affect/i);
        assert.equal(rows[0].twice, 20, 'as in the database again');
    });

    test(`[${eng.name}] one query reads them for the rows of a save`, eng.opts, async () => {
        const { db } = await eng.open([GvItem, GvSeat]);
        for (let n = 0; n < 40; n++) db.GvItem.new().n = n;
        const reads = [];
        db.on('command', ({ sql }) => { if (/^\s*SELECT/i.test(sql)) reads.push(sql); });
        await db.saveChanges();
        assert.equal(reads.length, 1);

        // A key of two parts: the other rows that share a part with these are not mixed up with them.
        const seats = [];
        for (let row = 1; row <= 6; row++) for (let place = 1; place <= 7; place++) seats.push(Object.assign(db.GvSeat.new(), { row, place, row_no: row * 100 }));
        reads.length = 0;
        await db.saveChanges();
        assert.deepEqual(seats.map((s) => s.sum), seats.map((s) => s.row * 100 + s.place));
        assert.equal(reads.length, 1);
    });
}

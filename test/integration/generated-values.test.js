/**
 * What the database works out for a new row (computed(), defaultSql()) is on the row after the save: for one row, for
 * several in one save, for rows with a composite key and for one that a query filter hides.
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

    test(`[${eng.name}] one query reads them for the rows of a save`, eng.opts, async () => {
        const { db } = await eng.open([GvItem, GvSeat]);
        for (let n = 0; n < 40; n++) db.GvItem.new().n = n;
        const reads = [];
        db.on('command', ({ sql }) => { if (/^\s*SELECT/i.test(sql)) reads.push(sql); });
        await db.saveChanges();
        assert.equal(reads.length, 1);
    });
}

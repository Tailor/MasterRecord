/** A row in which nothing is given, or only null, is saved with the defaults of its columns. Until 1.56.0: "INSERT failed: No columns to insert". */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class RnRow {
    id(db) { db.integer().primary().auto(); }
    note(db) { db.string().nullable(); }
    size(db) { db.integer().nullable(); }
}

for (const eng of engines('rows-of-nulls')) {
    test(`[${eng.name}] every way to save a new row takes one of nulls`, eng.opts, async () => {
        const { db } = await eng.open([RnRow]);
        const inserted = await db.RnRow.insert({ note: null, size: null });
        assert.equal(Number(inserted.id), 1);
        await db.RnRow.insert({ note: null });
        const one = db.RnRow.new();
        one.note = null;
        await one.save();
        assert.equal(Number(one.id), 3);
        db.RnRow.add(Object.assign(new RnRow(), { note: null }));
        await db.saveChanges();
        const several = [null, 'text', null, null].map((note) => { const row = db.RnRow.new(); row.note = note; return row; });
        await db.saveChanges();
        assert.deepEqual(several.map(r => Number(r.id)), [5, 6, 7, 8]);
        await db.RnRow.insert([{ note: null }, { note: 'last' }, { size: null }]);
        const rows = await db.RnRow.orderBy('r => r.id').toList();
        assert.deepEqual(rows.map(r => r.note), [null, null, null, null, null, 'text', null, null, null, 'last', null]);
        assert.deepEqual(new Set(rows.map(r => r.size)), new Set([null]));
    });
}

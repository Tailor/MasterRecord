/**
 * bulkSeed() writes the columns of every row. Until 1.54.1 it took the columns
 * of the first row for all: a value another row had in addition was left out
 * without an error, and a column it lacked became NULL instead of its default.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class BsRow {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    note(db) { db.string().nullable(); }
    level(db) { db.integer().default(7).nullable(); }
    at(db) { db.datetime().nullable(); }
}
const AT = new Date('2026-07-01T08:00:00.123Z');

for (const eng of engines('bulk-seed')) {
    test(`[${eng.name}] bulkSeed() writes each row's own columns, in the order given`, eng.opts, async () => {
        const { db, migration } = await eng.open([BsRow]);
        const read = async () => (await db.BsRow.orderBy('r => r.id').asNoTracking().toList()).map(({ name, note, level, at }) => ({ name, note, level, at }));
        const seeds = [
            { id: 1, name: 'first' },
            { id: 2, name: 'second', note: 'more than the first' },
            { id: 3, note: "it's in another order", name: 'third' },
            { id: 4, name: 'fourth', level: 1, at: AT },
            { id: 5, name: 'fifth' },
        ];
        const rows = [
            { name: 'first', note: null, level: 7, at: null },
            { name: 'second', note: 'more than the first', level: 7, at: null },
            { name: 'third', note: "it's in another order", level: 7, at: null },
            { name: 'fourth', note: null, level: 1, at: AT.toISOString() },
            { name: 'fifth', note: null, level: 7, at: null },
        ];
        await migration.bulkSeed('BsRow', seeds);
        assert.deepEqual(await read(), rows);
        await migration.bulkSeed('BsRow', seeds);
        assert.deepEqual(await read(), rows, 'once more: no row twice');

        await migration.seed('BsRow', { id: 6, name: 'seed()', at: AT });
        assert.equal((await db.BsRow.findById(6)).at, AT.toISOString(), 'a Date in seed()');
    });

    test(`[${eng.name}] rows that name the same columns go in one INSERT`, eng.opts, async () => {
        const { db, migration } = await eng.open([BsRow]);
        await migration._ensureReady();
        const inserts = [];
        migration.context.on('command', (c) => { if (/^\s*INSERT/i.test(c.sql)) inserts.push(c.sql); });
        await migration.bulkSeed('BsRow', Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: `row ${i}` })));
        assert.equal(inserts.length, 1);
        assert.equal(await db.BsRow.count(), 50);
    });
}

/**
 * A change inside an owned value (`row.address.city = 'Paris'`) is saved: after a read, after the row was saved
 * before, and on a row that was added, on all three engines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class Address { street(db) { db.string(); } spot(db) { db.string(); } }
class OcPerson {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    address(db) { db.owned(Address).nullable(); }
    prefs(db) { db.owned().nullable(); }
}

for (const eng of engines('owned-changes')) {
    test(`[${eng.name}] a change deep inside an owned value`, eng.opts, async () => {
        const { db, Context } = await eng.open([OcPerson]);
        await db.OcPerson.insert({ name: 'ann', address: { street: 'a', spot: { lat: 1 } }, prefs: { tags: ['x'], n: { m: 1 } } });
        const read = async () => { const p = await new Context().OcPerson.findById(1); return [p.address.spot.lat, p.prefs]; };

        const person = await db.OcPerson.findById(1);
        person.address.spot.lat = 2;
        await db.saveChanges();
        assert.deepEqual(await read(), [2, { tags: ['x'], n: { m: 1 } }]);

        person.prefs.tags.push('y');
        await db.saveChanges();
        assert.deepEqual(await read(), [2, { tags: ['x', 'y'], n: { m: 1 } }], 'a second change of the same row');

        person.name = 'eve';
        await db.saveChanges();
        person.prefs.n.m = 5;
        await db.saveChanges();
        assert.deepEqual(await read(), [2, { tags: ['x', 'y'], n: { m: 5 } }], 'after another column was saved');
        assert.equal(db.hasChanges(), false);
    });

    test(`[${eng.name}] a change inside an owned value of a row that was added`, eng.opts, async () => {
        const { db, Context } = await eng.open([OcPerson]);
        const made = db.OcPerson.new();
        made.name = 'new'; made.prefs = { tags: [] };
        const added = Object.assign(new OcPerson(), { name: 'added', prefs: [1] });
        db.OcPerson.add(added);
        await db.saveChanges();
        made.prefs.tags.push('z');
        added.prefs.push(2);
        await db.saveChanges();
        const rows = await new Context().OcPerson.orderBy((p) => p.name).toList();
        assert.deepEqual(rows.map((p) => p.prefs), [[1, 2], { tags: ['z'] }]);
    });
}

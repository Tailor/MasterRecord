/**
 * A change inside an owned value (`row.address.city = 'Paris'`) is saved: after a read, after the row was saved
 * before, and on a row that was added, on all three engines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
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

    test(`[${eng.name}] a saved row is not kept, and one that was given up is not saved`, eng.opts, async () => {
        const { db, Context } = await eng.open([OcPerson]);
        for (let i = 0; i < 20; i++) db.OcPerson.add(Object.assign(new OcPerson(), { name: `p${i}`, prefs: { n: i } }));
        await db.saveChanges();
        assert.equal(db.__trackedEntities.length, 0);

        const [first, second, third] = await db.OcPerson.orderBy((p) => p.id).take(3).toList();
        for (const person of [first, second, third]) person.name += '!';
        await db.saveChanges();
        db.detach(second);
        for (const person of [first, second, third]) person.prefs.n = 100;
        await db.saveChanges();
        const read = async () => (await new Context().OcPerson.orderBy((p) => p.id).take(3).toList()).map((p) => p.prefs.n);
        assert.deepEqual(await read(), [100, 1, 100], 'the one in the middle was detached');

        db.clearChangeTracker();
        first.prefs.n = 200;
        await db.saveChanges();
        assert.deepEqual(await read(), [100, 1, 100], 'the context has forgotten its rows');
    });

    test(`[${eng.name}] a context that lives long lets saved rows go, but not one whose owned value is still held`, eng.opts, async () => {
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc');
        const { db, Context } = await eng.open([OcPerson]);
        let prefs;
        const save = async () => {
            for (let i = 0; i < 50; i++) {
                const person = Object.assign(new OcPerson(), { name: `p${i}`, prefs: { n: i } });
                db.OcPerson.add(person);
                if (i === 7) prefs = person.prefs;
            }
            await db.saveChanges();
        };
        await save();
        for (let i = 0; i < 5; i++) { await turn(); gc(); }
        prefs.n = 'changed';
        await db.saveChanges();
        assert.ok(db.__savedWithOwned.size < 10, `${db.__savedWithOwned.size} of 50 rows are still held`);
        assert.deepEqual((await new Context().OcPerson.where("p => p.name == 'p7'").first()).prefs, { n: 'changed' });
    });
}

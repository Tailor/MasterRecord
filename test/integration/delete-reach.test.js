/**
 * How far a delete reaches: a child that was given to another parent stays, bulkDelete() keeps to the rows its
 * entity can see, and cached results of the tables behind it are dropped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class DrOwner { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } pets(db) { db.hasMany('DrPet'); } }
class DrPet { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } DrOwner(db) { db.belongsTo('DrOwner').nullable(); } }
class DrToy { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } DrPet(db) { db.belongsTo('DrPet'); } }
class DrNote { id(db) { db.integer().primary().auto(); } tenant(db) { db.integer(); } }
class DrBeast { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class DrCat { lives(db) { db.integer().nullable(); } }
class DrDog { tricks(db) { db.integer().nullable(); } }
class DrSeat { row(db) { db.integer().primary(); } place(db) { db.integer().primary(); } name(db) { db.string(); } }

for (const eng of engines('delete-reach')) {
    test(`[${eng.name}] a loaded child with another parent stays when its old parent is deleted`, eng.opts, async () => {
        const { db, Context } = await eng.open([DrOwner, DrPet, DrToy]);
        await db.DrOwner.insert([{ name: 'ann' }, { name: 'bob' }]);
        await db.DrPet.insert(['moved', 'freed', 'left'].map((name) => ({ name, DrOwner: 1 })));
        const ann = await db.DrOwner.include((o) => o.pets).findById(1);
        const pet = (name) => ann.pets.find((p) => p.name === name);
        pet('moved').DrOwner = await db.DrOwner.findById(2);
        pet('freed').DrOwner = null;
        db.remove(ann);
        await db.saveChanges();
        const pets = await new Context().DrPet.orderBy((p) => p.id).toList();
        assert.deepEqual(pets.map((p) => [p.name, p.drowner_id]), [['moved', 2], ['freed', null]]);
    });

    test(`[${eng.name}] bulkDelete() keeps to the query filters and the type of its entity`, eng.opts, async () => {
        const { db } = await eng.open([DrNote, DrBeast], {
            setup: (ctx) => {
                ctx.queryFilter('DrNote', 'tenant', 'n => n.tenant == $$', () => 1);
                ctx.dbset(DrCat, { extends: DrBeast });
                ctx.dbset(DrDog, { extends: DrBeast });
            },
        });
        await db.DrNote.insert([{ tenant: 1 }, { tenant: 2 }, { tenant: 1 }]);
        assert.equal(await db.bulkDelete('DrNote', [1, 2]), 1);
        assert.deepEqual(await db.DrNote.ignoreQueryFilters().orderBy((n) => n.id).pluck('id'), [2, 3]);

        await db.DrCat.insert({ name: 'Tom', lives: 9 });
        await db.DrDog.insert({ name: 'Rex', tricks: 2 });
        const rex = await db.DrDog.first();
        assert.equal(await db.bulkDelete('DrCat', [rex.id]), 0);
        assert.equal(await db.DrDog.count(), 1);
        assert.equal(await db.bulkDelete('DrBeast', [rex.id]), 1);
    });

    test(`[${eng.name}] a composite key: last() sorts by all of it, bulkDelete() refuses it`, eng.opts, async () => {
        const { db } = await eng.open([DrSeat]);
        await db.DrSeat.insert([{ row: 1, place: 2, name: '1-2' }, { row: 2, place: 9, name: '2-9' }, { row: 1, place: 1, name: '1-1' }, { row: 2, place: 10, name: '2-10' }]);
        assert.equal((await db.DrSeat.first()).name, '1-1');
        assert.equal((await db.DrSeat.last()).name, '2-10');
        assert.equal((await db.DrSeat.where((s) => s.row == 1).last()).name, '1-2');
        await assert.rejects(db.bulkDelete('DrSeat', [1]), /bulkDelete\(\) finds a row by one key/);
        assert.equal(await db.DrSeat.count(), 4);
    });

    test(`[${eng.name}] a delete drops the cached rows that went with it`, eng.opts, async () => {
        const { db, Context } = await eng.open([DrOwner, DrPet, DrToy]);
        const cached = async (name) => (await new Context()[name].cache().toList()).length;
        for (const remove of [
            async () => { db.remove(await db.DrOwner.first()); await db.saveChanges(); },
            () => db.DrOwner.executeDelete(),
            async () => db.bulkDelete('DrOwner', await db.DrOwner.pluck('id')),
        ]) {
            const owner = await db.DrOwner.insert({ name: 'ann' });
            const pet = await db.DrPet.insert({ name: 'Rex', DrOwner: owner.id });
            await db.DrToy.insert({ name: 'ball', DrPet: pet.id });
            assert.deepEqual([await cached('DrPet'), await cached('DrToy')], [1, 1]);
            await remove();
            assert.deepEqual([await cached('DrPet'), await cached('DrToy')], [0, 0], String(remove));
        }
    });
}

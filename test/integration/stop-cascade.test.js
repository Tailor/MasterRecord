/**
 * stopCascadeOnDelete() on hasMany() and hasOne() keeps the children.
 *
 * Until 1.56.0 it did nothing there: only the belongsTo() of the child decided.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class ScHouse {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    rooms(db) { db.hasMany('ScRoom', 'house_id').stopCascadeOnDelete(); }
    roof(db) { db.hasOne('ScRoof', 'house_id').nullable().stopCascadeOnDelete(); }
    doors(db) { db.hasMany('ScDoor', 'house_id'); }
    walls(db) { db.hasMany('ScWall', 'house_id').stopCascadeOnDelete(); }
}
const part = (name, nullable) => ({ [name]: class {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    House(db) { const key = db.belongsTo('ScHouse', 'house_id'); if (nullable) key.nullable(); }
} })[name];
const ScRoom = part('ScRoom', true), ScRoof = part('ScRoof', true), ScDoor = part('ScDoor', true), ScWall = part('ScWall', false);

for (const eng of engines('stop-cascade')) {
    const start = async () => {
        const made = await eng.open([ScHouse, ScRoom, ScRoof, ScDoor, ScWall]);
        await made.db.ScHouse.insert({ name: 'h' });
        for (const name of ['ScRoom', 'ScRoof', 'ScDoor']) await made.db[name].insert({ name, house_id: 1 });
        return made;
    };
    const keys = async (ctx, name) => (await ctx[name].toList()).map(r => r.house_id);

    test(`[${eng.name}] the database keeps the children and empties their key`, eng.opts, async () => {
        const { db, Context } = await start();
        await db.ScHouse.where('h => h.id == $$', 1).executeDelete();
        const now = new Context();
        assert.deepEqual(await keys(now, 'ScRoom'), [null]);
        assert.deepEqual(await keys(now, 'ScRoof'), [null]);
        assert.deepEqual(await keys(now, 'ScDoor'), [], 'the others go with their parent');
    });

    for (const loaded of [false, true]) test(`[${eng.name}] remove() keeps them too, with the children ${loaded ? '' : 'not '}loaded`, eng.opts, async () => {
        const { db, Context } = await start();
        const house = await db.ScHouse.findById(1);
        if (loaded) { await house.rooms; await house.roof; await house.doors; await house.walls; }
        db.ScHouse.remove(house);
        await db.saveChanges();
        const now = new Context();
        assert.equal(await now.ScHouse.count(), 0);
        assert.deepEqual(await keys(now, 'ScRoom'), [null]);
        assert.deepEqual(await keys(now, 'ScRoof'), [null]);
        assert.deepEqual(await keys(now, 'ScDoor'), []);
    });

    for (const loaded of [false, true]) test(`[${eng.name}] a parent whose children must have one is not removed, with the children ${loaded ? '' : 'not '}loaded`, eng.opts, async () => {
        const { db, Context } = await start();
        await db.ScWall.insert({ name: 'w', house_id: 1 });
        const house = await db.ScHouse.findById(1);
        if (loaded) await house.walls;
        db.ScHouse.remove(house);
        await assert.rejects(() => db.saveChanges());
        const now = new Context();
        assert.equal(await now.ScHouse.count(), 1);
        assert.deepEqual(await keys(now, 'ScWall'), [1]);
        assert.deepEqual(await keys(now, 'ScRoom'), [1]);
        assert.deepEqual(await keys(now, 'ScDoor'), [1]);
    });
}

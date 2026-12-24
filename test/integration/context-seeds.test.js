/**
 * Seeds of a context: a seed of a derived type is a row of that type, when() and upsert() are about the rows of the
 * seed() before them, and rows of a factory are the same seeds the next time.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines, context } from './tables.js';

class SdPet { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class SdCat extends SdPet { lives(db) { db.integer(); } }

const seedsOf = (define) => {
    class Ctx extends context { constructor() { super(); define(this); } }
    return new Ctx().getOrderedSeedData().SdPet;
};
const marks = (rows) => rows.map((r) => [r.id, r.name, r.__seedEnv?.conditions ?? r.__seedStrategy?.type ?? null]);

test('when() and upsert() mark the rows of the seed() before them', () => {
    assert.deepEqual(marks(seedsOf((ctx) => ctx.dbset(SdPet)
        .seed([{ id: 1, name: 'a' }, { id: 2, name: 'b' }]).seed({ id: 1, name: 'A' }).when('production'))), [[1, 'A', ['production']], [2, 'b', null]]);
    assert.deepEqual(marks(seedsOf((ctx) => ctx.dbset(SdPet)
        .seed([{ id: 1, name: 'a' }, { id: 2, name: 'b' }]).seed([{ id: 1, name: 'A' }, { id: 3, name: 'c' }]).upsert())), [[1, 'A', 'upsert'], [2, 'b', null], [3, 'c', 'upsert']]);
    assert.deepEqual(marks(seedsOf((ctx) => ctx.dbset(SdPet)
        .seed({ id: 1, name: 'a' }).seed([]).when('production'))), [[1, 'a', null]], 'an empty list marks none');
});

test('the rows of a seed factory are the same seeds at another time', async () => {
    const make = () => JSON.stringify(seedsOf((ctx) => ctx.dbset(SdPet).seed([]).seedFactory(2, (i) => ({ name: `p${i}` }))));
    const first = make();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(make(), first);
});

for (const eng of engines('context-seeds')) {
    test(`[${eng.name}] a seed of a derived type is a row of that type`, eng.opts, async () => {
        const { db, migration } = await eng.open([SdPet], {
            setup: (ctx) => ctx.dbset(SdCat, { extends: SdPet }).seed({ name: 'tom', lives: 9 }).seed([{ name: 'kit' }]).seedFactory(1, () => ({ name: 'mog' })),
        });
        await migration.seed('SdPet', [{ name: 'any' }]);
        await migration.seed('SdPet', db.getOrderedSeedData().SdPet);
        assert.deepEqual(await db.SdCat.orderBy((c) => c.name).pluck('name'), ['kit', 'mog', 'tom']);
        assert.equal(await db.SdPet.count(), 4);
    });
}

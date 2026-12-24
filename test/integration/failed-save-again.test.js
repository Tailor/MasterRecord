/**
 * A save that failed can be made again once its cause is gone: what it had put on the rows (the keys of rows that were
 * rolled back, the next version of a changed one) is taken off again, and every row and link is written once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class FsOwner {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    version(db) { db.integer().rowVersion(); }
    kids(db) { db.hasMany('FsKid'); }
    card(db) { db.hasOne('FsCard').nullable(); }
    tags(db) { db.manyToMany('FsTag'); }
}
class FsCard { id(db) { db.integer().primary().auto(); } text(db) { db.string(); } FsOwner(db) { db.belongsTo('FsOwner').nullable(); } }
class FsTag { id(db) { db.integer().primary().auto(); } label(db) { db.string(); } }
class FsKid { id(db) { db.integer().primary().auto(); } name(db) { db.string().unique(); } FsOwner(db) { db.belongsTo('FsOwner').nullable(); } }

const open = async (eng) => {
    const { db, Context } = await eng.open([FsOwner, FsCard, FsTag, FsKid]);
    await db.FsKid.insert({ name: 'taken' });
    return { db, Context, read: () => new Context() };
};
const failing = async (db) => {
    const kid = db.FsKid.new();
    kid.name = 'taken';
    await assert.rejects(db.saveChanges(), /unique|duplicate/i);
    return kid;
};

for (const eng of engines('failed-save-again')) {
    test(`[${eng.name}] new rows and their children point at the same rows when the save is made again`, eng.opts, async () => {
        const { db, read } = await open(eng);
        const owners = ['ann', 'bob', 'cat'].map((name) => Object.assign(db.FsOwner.new(), { name }));
        const kids = owners.map((owner, i) => Object.assign(db.FsKid.new(), { name: `kid of ${owner.name}`, FsOwner: owners[i] }));
        const kid = await failing(db);
        assert.deepEqual(owners.map((o) => o.id ?? null), [null, null, null], 'there is no such row');
        await read().FsOwner.insert({ name: 'came between' });
        kid.name = 'free';
        await db.saveChanges();

        const stored = new Map((await read().FsOwner.toList()).map((o) => [o.id, o.name]));
        assert.deepEqual(owners.map((o) => stored.get(o.id)), ['ann', 'bob', 'cat']);
        const saved = await read().FsKid.where((k) => k.name.like('kid of %')).orderBy((k) => k.id).toList();
        assert.deepEqual(saved.map((k) => `kid of ${stored.get(k.fsowner_id)}`), saved.map((k) => k.name));
        assert.deepEqual(kids.map((k) => k.fsowner_id), owners.map((o) => o.id));
    });

    test(`[${eng.name}] the lists of a new row are written when the save is made again`, eng.opts, async () => {
        const { db, read } = await open(eng);
        const owner = db.FsOwner.new();
        owner.name = 'ann';
        owner.kids = [{ name: 'k1' }, { name: 'k2' }];
        owner.card = { text: 'hello' };
        owner.tags = [{ label: 'x' }, { label: 'y' }];
        const kid = await failing(db);
        await read().FsOwner.insert({ name: 'came between' });
        await read().FsTag.insert([{ label: 'other' }, { label: 'another' }]);
        kid.name = 'free';
        await db.saveChanges();
        const saved = await read().FsOwner.include((o) => o.kids).include((o) => o.card).include((o) => o.tags).where((o) => o.name == 'ann').single();
        assert.deepEqual(saved.kids.map((k) => k.name).sort(), ['k1', 'k2']);
        assert.equal(saved.card.text, 'hello');
        assert.deepEqual(saved.tags.map((t) => t.label).sort(), ['x', 'y']);
        assert.deepEqual([await db.FsKid.count(), await db.FsCard.count(), await db.FsTag.count()], [4, 1, 4]);
    });

    test(`[${eng.name}] a changed row with a version can be saved again, and after that`, eng.opts, async () => {
        const { db, read } = await open(eng);
        await db.FsOwner.insert([{ name: 'ann' }, { name: 'bob' }]);
        const [ann, bob] = await db.FsOwner.orderBy((o) => o.id).toList();
        const [first, second] = await Promise.all(['a', 'b'].map((name) => db.FsKid.insert({ name })));
        const kid = await db.FsKid.findById(second.id);
        ann.name = 'anna'; bob.name = 'bobby';
        kid.name = 'a';
        await assert.rejects(db.saveChanges(), /unique|duplicate/i);
        assert.equal(first.name, 'a');
        kid.name = 'c';
        await db.saveChanges();
        assert.equal(ann.version, (await read().FsOwner.findById(ann.id)).version);
        ann.name = 'ann again';
        await db.saveChanges();
        assert.equal((await read().FsOwner.findById(ann.id)).name, 'ann again');
    });

    test(`[${eng.name}] rows that come with their keys keep them`, eng.opts, async () => {
        const { db, read } = await open(eng);
        const rows = [50, 60, 70].map((id) => Object.assign(db.FsTag.new(), { id, label: `t${id}` }));
        await db.saveChanges();
        assert.deepEqual(rows.map((r) => r.id), [50, 60, 70]);
        assert.deepEqual((await db.bulkCreate('FsTag', [{ id: 90, label: 't90' }, { id: 80, label: 't80' }])).map((r) => r.id), [90, 80]);
        rows[0].label = 'changed';
        await db.saveChanges();
        assert.deepEqual(await read().FsTag.orderBy((t) => t.id).pluck('label'), ['changed', 't60', 't70', 't80', 't90']);
    });
}

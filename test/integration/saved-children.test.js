/**
 * `parent.Kids = [kid]` with a kid that is in the database already: it gets the
 * new parent. Until 1.54.1 it was inserted once more: "duplicate key".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class ScParent {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    ScKids(db) { db.hasMany('ScKid', 'parent_id'); }
    ScBadge(db) { db.hasOne('ScBadge', 'parent_id').nullable(); }
}
class ScKid {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    ScParent(db) { db.belongsTo('ScParent', 'parent_id').nullable(); }
}
class ScBadge {
    id(db) { db.integer().primary().auto(); }
    word(db) { db.string(); }
    parent_id(db) { db.integer().nullable(); }
}

for (const eng of engines('saved-children')) {
    const start = async () => {
        const opened = await eng.open([ScParent, ScKid, ScBadge]);
        const { db, Context } = opened;
        const old = db.ScParent.new();
        old.name = 'old';
        for (const name of ['one', 'two', 'three']) {
            const kid = db.ScKid.new();
            kid.name = name;
            kid.ScParent = old;
        }
        await db.saveChanges();
        const badge = await db.ScBadge.insert({ word: 'red' });
        const kids = async () => (await new Context().ScKid.asNoTracking().orderBy(k => k.id).toList()).map(k => [k.name, k.parent_id]);
        return { ...opened, old, badge, kids };
    };

    test(`[${eng.name}] a saved row in the list of a new parent is moved to it, in the same save`, eng.opts, async () => {
        const { Context, old, badge, kids } = await start();
        const db = new Context();
        const [one, two] = await db.ScKid.orderBy(k => k.id).toList();
        two.name = 'two, renamed';
        const parent = db.ScParent.new();
        parent.name = 'new';
        const fresh = db.ScKid.new();
        fresh.name = 'fresh';
        parent.ScKids = [one, two, fresh];
        parent.ScBadge = await db.ScBadge.findById(badge.id);
        await db.saveChanges();
        assert.deepEqual(await kids(), [['one', parent.id], ['two, renamed', parent.id], ['three', old.id], ['fresh', parent.id]]);
        assert.equal((await new Context().ScBadge.findById(badge.id)).parent_id, parent.id, 'hasOne()');
        assert.equal(one.parent_id, parent.id);
        assert.equal((await one.ScParent).name, 'new');
        assert.equal(db.hasChanges(), false, 'nothing is left to save');
        assert.equal(await new Context().ScParent.count(), 2);
    });

    test(`[${eng.name}] several new parents, and a save that fails first`, eng.opts, async () => {
        const { Context, old, kids } = await start();
        const db = new Context();
        const [one, two] = await db.ScKid.orderBy(k => k.id).toList();
        const parents = [one, two].map((kid, i) => {
            const parent = db.ScParent.new();
            parent.name = `new ${i}`;
            parent.ScKids = [kid];
            return parent;
        });
        let fail = true;
        db.on('savingChanges', () => {});
        const update = db._SQLEngine.update;
        db._SQLEngine.update = function (...args) { if (fail) throw new Error('not now'); return update.apply(this, args); };
        try {
            await assert.rejects(db.saveChanges(), /not now/);
            assert.deepEqual((await kids()).map(k => k[1]), [old.id, old.id, old.id], 'rolled back');
            fail = false;
            await db.saveChanges();
        } finally { db._SQLEngine.update = update; }
        assert.deepEqual((await kids()).map(k => k[1]), [parents[0].id, parents[1].id, old.id]);
    });

    test(`[${eng.name}] a row of another context is refused, and says what to do`, eng.opts, async () => {
        const { Context, old, kids } = await start();
        const db = new Context();
        const kid = await new Context().ScKid.first();
        const parent = db.ScParent.new();
        parent.name = 'new';
        parent.ScKids = [kid];
        await assert.rejects(db.saveChanges(), /another context.*attach/s);
        db.attach(kid);
        await db.saveChanges();
        assert.deepEqual((await kids()).map(k => k[1]), [parent.id, old.id, old.id]);
    });
}

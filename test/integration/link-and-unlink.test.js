/** A link of manyToMany() that is made and taken away before the save, or the other way round: the last word counts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class LuTag { id(db) { db.integer().primary().auto(); } label(db) { db.string(); } }
class LuPost { id(db) { db.integer().primary().auto(); } title(db) { db.string(); } tags(db) { db.manyToMany('LuTag'); } }

for (const eng of engines('link-and-unlink')) {
    test(`[${eng.name}] links that change their mind before the save`, eng.opts, async () => {
        const { db, Context } = await eng.open([LuTag, LuPost]);
        await db.LuTag.insert([{ label: 'x' }, { label: 'y' }]);
        await db.LuPost.insert({ title: 'p' });
        const labels = async () => (await new Context().LuPost.include((p) => p.tags).first()).tags.map((t) => t.label).sort();
        const post = await db.LuPost.first();
        const [x, y] = await db.LuTag.orderBy((t) => t.id).toList();
        const tags = db.entry(post).collection('tags');

        tags.add(x); tags.add(y);
        assert.equal(await tags.remove(x), 1);
        await db.saveChanges();
        assert.deepEqual(await labels(), ['y'], 'made and taken away');

        await tags.remove(y);
        tags.add(y);
        await db.saveChanges();
        assert.deepEqual(await labels(), ['y'], 'taken away and made again');

        await tags.remove(y); tags.add(y); await tags.remove(y);
        tags.add(x); await tags.remove(x.id); tags.add(x.id);
        await db.saveChanges();
        assert.deepEqual(await labels(), ['x'], 'and once more');

        const made = db.LuTag.new();
        made.label = 'new';
        tags.add(made);
        assert.equal(await tags.remove(made), 1);
        const list = await db.LuPost.include((p) => p.tags).first();
        await list.tags.remove(list.tags[0]);
        await db.saveChanges();
        assert.deepEqual(await labels(), []);
        assert.equal(await db.LuTag.count(), 3);
    });
}

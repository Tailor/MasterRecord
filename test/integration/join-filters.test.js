/**
 * A query filter in a join tests its own table, whatever its letter is.
 *
 * Until 1.54.1 a filter was written with its own letter when the table had no
 * where() of its own: `b => b.tenant_id == $$` on Post, joined as `p` with a
 * Blog called `b`, tested the blog. A letter no table of the join has was an
 * SQL error.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class JfBlog {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    tenant_id(db) { db.integer(); }
}
class JfPost {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    blog_id(db) { db.integer(); }
    tenant_id(db) { db.integer(); }
}
class JfPet {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    blog_id(db) { db.integer().nullable(); }
}
class JfCat {
    lives(db) { db.integer().nullable(); }
}

const filters = (postFilter, blogFilter) => ({
    setup(db) {
        if (postFilter) db.queryFilter('JfPost', 'tenant', postFilter, () => 1);
        if (blogFilter) db.queryFilter('JfBlog', 'tenant', blogFilter, () => 1);
    },
});

/** Blog 1 is tenant 1's and has a post of each tenant; blog 2 is tenant 2's and has a post of tenant 1. */
async function fill(db) {
    await db.JfBlog.insert([{ name: 'one', tenant_id: 1 }, { name: 'two', tenant_id: 2 }]);
    await db.JfPost.insert([
        { title: 'mine', blog_id: 1, tenant_id: 1 },
        { title: 'theirs', blog_id: 1, tenant_id: 2 },
        { title: 'elsewhere', blog_id: 2, tenant_id: 1 },
    ]);
}
const titles = async (join) => (await join.toList()).map(r => r.title).sort();

for (const eng of engines('join-filters')) {
    test(`[${eng.name}] a filter with the letter of the other table tests its own table`, eng.opts, async () => {
        const { db } = await eng.open([JfBlog, JfPost], filters('b => b.tenant_id == $$', null));
        await fill(db);
        assert.deepEqual(await titles(db.JfPost.join(db.JfBlog, 'p => p.blog_id', 'b => b.id').pick('p => p.title')), ['elsewhere', 'mine'], 'the main table');
        assert.deepEqual(await titles(db.JfBlog.join(db.JfPost, 'b => b.id', 'p => p.blog_id').pick('p => p.title')), ['elsewhere', 'mine'], 'the joined table');
        assert.equal(await db.JfPost.join(db.JfBlog, 'p => p.blog_id', 'b => b.id').count(), 2, 'count()');
        assert.deepEqual(await titles(db.JfPost.ignoreQueryFilters().join(db.JfBlog, 'p => p.blog_id', 'b => b.id').pick('p => p.title')), ['elsewhere', 'mine', 'theirs']);
    });

    test(`[${eng.name}] a filter with a letter no table of the join has works too, on both sides`, eng.opts, async () => {
        const { db } = await eng.open([JfBlog, JfPost], filters('row => row.tenant_id == $$', 'row => row.tenant_id == $$'));
        await fill(db);
        const join = () => db.JfPost.join(db.JfBlog, 'p => p.blog_id', 'b => b.id').pick('p => p.title');
        assert.deepEqual(await titles(join()), ['mine']);
        assert.deepEqual(await titles(join().where("p => p.title != 'mine'")), []);
        const left = await db.JfPost.leftJoin(db.JfBlog, 'p => p.blog_id', 'b => b.id').pick('p => p.title', { blog: 'b => b.name' }).orderBy('p => p.title').toList();
        assert.deepEqual(left, [{ title: 'elsewhere', blog: null }, { title: 'mine', blog: 'one' }], 'in ON: a row with no match stays');
        // A where() of the table's own, before the join.
        assert.deepEqual(await titles(db.JfPost.where("p => p.title == 'theirs'").join(db.JfBlog, 'p => p.blog_id', 'b => b.id').pick('p => p.title')), []);
    });

    test(`[${eng.name}] a derived type in a join has only its own rows`, eng.opts, async () => {
        const { db } = await eng.open([JfBlog, JfPet], { setup: (ctx) => { ctx.dbset(JfCat, { extends: 'JfPet' }); } });
        await db.JfBlog.insert({ name: 'one', tenant_id: 1 });
        await db.JfPet.insert({ name: 'pet', blog_id: 1 });
        const cat = db.JfCat.new();
        Object.assign(cat, { name: 'cat', blog_id: 1, lives: 9 });
        await cat.save();
        const names = async (join) => (await join.pick({ title: 'c => c.name' }).toList()).map(r => r.title);
        assert.deepEqual(await names(db.JfCat.join(db.JfBlog, 'c => c.blog_id', 'r => r.id')), ['cat']);
        assert.deepEqual(await names(db.JfBlog.join(db.JfCat, 'r => r.id', 'c => c.blog_id')), ['cat']);
    });
}

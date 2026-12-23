/**
 * toObject() and JSON hold the columns and the related rows that are loaded,
 * and send no query. Until 1.54.1 a relation that was not loaded was asked for,
 * the answer was not waited for, and a manyToMany() stood in the object as a
 * Promise ({} in JSON).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class ToAuthor {
    id(db) { db.integer().primary().auto(); }
    name(db) { db.string(); }
    ToPosts(db) { db.hasMany('ToPost', 'author_id'); }
}
class ToPost {
    id(db) { db.integer().primary().auto(); }
    title(db) { db.string(); }
    ToAuthor(db) { db.belongsTo('ToAuthor', 'author_id'); }
    ToTags(db) { db.manyToMany('ToTag'); }
}
class ToTag {
    id(db) { db.integer().primary().auto(); }
    word(db) { db.string(); }
    ToPosts(db) { db.manyToMany('ToPost'); }
}

for (const eng of engines('to-object')) {
    test(`[${eng.name}] toObject() and JSON of a row whose relations are not loaded: no query, no Promise`, eng.opts, async () => {
        const { db, Context } = await eng.open([ToAuthor, ToPost, ToTag]);
        const author = db.ToAuthor.new();
        author.name = 'Ann';
        await db.saveChanges();
        const post = db.ToPost.new();
        post.title = 'First';
        post.ToAuthor = author;
        const tag = db.ToTag.new();
        tag.word = 'red';
        await db.saveChanges();

        const read = new Context();
        await read._ensureReady();
        const sent = [];
        const [row] = await read.ToPost.toList();
        const [parent] = await read.ToAuthor.toList();
        read.on('command', (c) => sent.push(c.sql));
        assert.deepEqual(row.toObject(), { id: post.id, title: 'First' });
        assert.deepEqual(JSON.parse(JSON.stringify(row)), { id: post.id, title: 'First' });
        assert.deepEqual(Object.keys(parent.toObject()), ['id', 'name']);
        assert.equal(parent.toObject().name, 'Ann');
        await new Promise(r => setTimeout(r, 50));
        assert.deepEqual(sent, []);

        assert.equal((await row.ToAuthor).name, 'Ann', 'the relation still loads when it is asked for');
        assert.equal(row.toObject().ToAuthor.name, 'Ann', 'and is in the object from then on');
    });

    test(`[${eng.name}] loaded relations are in toObject(), also manyToMany(); JSON has the columns`, eng.opts, async () => {
        const { db, Context } = await eng.open([ToAuthor, ToPost, ToTag]);
        const author = db.ToAuthor.new();
        author.name = 'Ann';
        await db.saveChanges();
        const post = db.ToPost.new();
        post.title = 'First';
        post.ToAuthor = author;
        await db.saveChanges();

        const read = await new Context().ToAuthor.include(a => a.ToPosts).toList();
        assert.deepEqual(read[0].toObject().ToPosts, [{ id: post.id, title: 'First' }]);
        const [withTags] = await new Context().ToPost.include(p => p.ToTags).include(p => p.ToAuthor).toList();
        const plain = withTags.toObject();
        assert.deepEqual(plain.ToTags, []);
        assert.equal(plain.ToAuthor.name, 'Ann');
        assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(withTags))), ['id', 'title']);
        assert.deepEqual(Object.keys(withTags.toObject({ includeRelationships: false })), ['id', 'title']);
    });

    test(`[${eng.name}] toObject() of a new row and of a saved one`, eng.opts, async () => {
        const { db } = await eng.open([ToAuthor, ToPost, ToTag]);
        const author = db.ToAuthor.new();
        author.name = 'Ann';
        assert.equal(author.toObject().name, 'Ann');
        await db.saveChanges();
        assert.equal(JSON.parse(JSON.stringify(author)).name, 'Ann');
        assert.equal(author.toObject().id, author.id);
    });

    test(`[${eng.name}] depth says how many relations deep the object goes`, eng.opts, async () => {
        const { db, Context } = await eng.open([ToAuthor, ToPost, ToTag]);
        const author = db.ToAuthor.new();
        author.name = 'Ann';
        await db.saveChanges();
        const post = db.ToPost.new();
        post.title = 'First';
        post.ToAuthor = author;
        const tag = db.ToTag.new();
        tag.word = 'red';
        await db.saveChanges();
        db.linkNavigation(post, 'ToTags', tag);
        await db.saveChanges();
        const [row] = await new Context().ToAuthor.include(a => a.ToPosts).thenInclude('p => p.ToTags').toList();
        const columns = { id: author.id, name: 'Ann' };
        const first = { id: post.id, title: 'First' };
        assert.deepEqual(row.toObject({ depth: 0 }), columns);
        assert.deepEqual(row.toObject({ depth: 1 }), { ...columns, ToPosts: [first] });
        assert.deepEqual(row.toObject(), { ...columns, ToPosts: [first] }, 'one level when nothing is said');
        assert.deepEqual(row.toObject({ depth: 2 }), { ...columns, ToPosts: [{ ...first, ToTags: [{ id: tag.id, word: 'red' }] }] });
        assert.deepEqual(row.toObject({ depth: Infinity }), row.toObject({ depth: 2 }));
    });
}

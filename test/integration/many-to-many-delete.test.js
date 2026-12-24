/**
 * Deleting a row takes its many-to-many links along, never the rows it was linked to.
 *
 * Until 1.58.0 a loaded manyToMany() or hasManyThrough() relation was deleted
 * like a hasMany(): the tags of a post went with it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engines } from './tables.js';

class MdPost { id(db) { db.integer().primary().auto(); } title(db) { db.string(); } tags(db) { db.manyToMany('MdTag'); } notes(db) { db.hasMany('MdNote', 'post_id'); } }
class MdTag { id(db) { db.integer().primary().auto(); } label(db) { db.string(); } posts(db) { db.manyToMany('MdPost'); } }
class MdNote { id(db) { db.integer().primary().auto(); } Post(db) { db.belongsTo('MdPost', 'post_id'); } }
// The same with a join entity of its own.
class MdTeam { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } people(db) { db.hasManyThrough('MdMember'); } }
class MdPerson { id(db) { db.integer().primary().auto(); } name(db) { db.string(); } }
class MdMember { id(db) { db.integer().primary().auto(); } Team(db) { db.belongsTo('MdTeam', 'team_id'); } Person(db) { db.belongsTo('MdPerson', 'person_id'); } }

for (const eng of engines('many-to-many-delete')) {
    const start = async () => {
        const made = await eng.open([MdPost, MdTag, MdNote, MdTeam, MdPerson, MdMember]);
        const { db } = made;
        await db.MdTag.insert([{ label: 'a' }, { label: 'b' }, { label: 'c' }]);
        for (const [title, tags] of [['one', [1, 2]], ['two', [2, 3]]]) {
            const post = db.MdPost.new();
            post.title = title;
            post.tags = tags;
            await db.saveChanges();
            await db.MdNote.insert({ post_id: post.id });
        }
        await db.MdPerson.insert([{ name: 'ann' }, { name: 'bob' }]);
        await db.MdTeam.insert({ name: 'red' });
        await db.MdMember.insert([{ team_id: 1, person_id: 1 }, { team_id: 1, person_id: 2 }]);
        return { ...made, db: new made.Context() };
    };
    const ids = async (set) => (await set.toList()).map(r => r.id).sort();

    const LOADS = {
        'not loaded': (db) => db.MdPost.findById(1),
        'loaded': async (db) => { const post = await db.MdPost.findById(1); assert.equal((await post.tags).length, 2); return post; },
        'loaded with include()': (db) => db.MdPost.include(p => p.tags).where(p => p.id == $$, 1).single(),
        'loaded on both sides': async (db) => { const post = await db.MdPost.findById(1); for (const tag of await post.tags) await tag.posts; return post; },
    };
    for (const [how, load] of Object.entries(LOADS)) test(`[${eng.name}] manyToMany() ${how}: only the links go`, eng.opts, async () => {
        const { db, Context } = await start();
        const post = await load(db);
        await post.notes;
        db.MdPost.remove(post);
        await db.saveChanges();
        const now = new Context();
        assert.deepEqual(await ids(now.MdPost), [2]);
        assert.deepEqual(await ids(now.MdTag), [1, 2, 3], 'no tag is deleted');
        assert.deepEqual((await now.MdPostMdTag.toList()).map(l => `${l.mdpost_id}-${l.mdtag_id}`).sort(), ['2-2', '2-3'], 'the links of the other post stay');
        assert.deepEqual(await ids(now.MdNote), [2], 'a hasMany() goes with its parent as before');
    });

    test(`[${eng.name}] a tag can still be changed after the post it was loaded with is gone`, eng.opts, async () => {
        const { db, Context } = await start();
        const post = await db.MdPost.findById(1);
        const [tag] = await post.tags;
        db.MdPost.remove(post);
        await db.saveChanges();
        tag.label = 'changed';
        await db.saveChanges();
        assert.equal((await new Context().MdTag.findById(tag.id)).label, 'changed');
    });

    test(`[${eng.name}] hasManyThrough() loaded: only the rows of the join entity go`, eng.opts, async () => {
        const { db, Context } = await start();
        const team = await db.MdTeam.findById(1);
        assert.deepEqual((await team.people).map(p => p.name).sort(), ['ann', 'bob']);
        db.MdTeam.remove(team);
        await db.saveChanges();
        const now = new Context();
        assert.equal(await now.MdTeam.count(), 0);
        assert.equal(await now.MdMember.count(), 0);
        assert.deepEqual(await ids(now.MdPerson), [1, 2]);
    });

    test(`[${eng.name}] hasManyThrough() saved with its join rows: they go with it`, eng.opts, async () => {
        const { db, Context } = await start();
        const team = db.MdTeam.new();
        team.name = 'blue';
        team.people = [{ person_id: 1 }, { person_id: 2 }];
        await db.saveChanges();
        assert.equal(await db.MdMember.count(), 4);
        db.MdTeam.remove(team);
        await db.saveChanges();
        const now = new Context();
        assert.deepEqual(await ids(now.MdTeam), [1]);
        assert.equal(await now.MdMember.count(), 2);
        assert.deepEqual(await ids(now.MdPerson), [1, 2]);
    });
}
